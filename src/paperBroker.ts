import { EventEmitter } from 'node:events';
import { config } from './config.js';
import type { BookFeed, Trade } from './bookFeed.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'broker' });

export interface PaperOrder {
  id: string;
  side: 'BUY' | 'SELL';
  price: number;
  /** Shares still working. */
  size: number;
  /** Shares resting ahead of us at this price level. Drains before we fill. */
  queueAhead: number;
  placedAt: number;
  /** Size the level had when we joined — used to bound queueAhead as the level shrinks. */
  levelSizeAtPost: number;
  /** Wall-clock at which the order is actually resting on the venue and can fill. */
  liveAt: number;
  /** Set when we ask to cancel; the order stays fillable until the venue processes it. */
  cancelAt: number | null;
  /** True once the venue has accepted it (post-only check passed on arrival). */
  arrived: boolean;
}

export interface Fill {
  orderId: string;
  side: 'BUY' | 'SELL';
  price: number;
  size: number;
  ts: number;
  /** Book mid at the moment of the fill, for edge/adverse-selection accounting. */
  mid: number;
  /** Size resting ahead of us when we joined this level. ~0 means we posted onto a
   *  fresh/empty level and the model handed us front-of-queue — the single most
   *  optimistic assumption left, since in reality several makers race for a new level
   *  and the fastest wins it. Logged so over-filling can be traced to it. */
  queueAtPost: number;
  /** ms the order rested before filling. */
  restMs: number;
}

let seq = 0;

/**
 * A market-maker fill simulator that models QUEUE POSITION.
 *
 * Why this matters more than anything else here: on a book that is 1c wide with
 * thousands of shares resting at the touch, "would my order have filled?" is almost
 * entirely a question of how much size sat in front of it. A simulator that fills you
 * whenever the market prints at your price will show a beautiful, entirely fictional
 * edge. So:
 *
 *   - posting at a level inherits that level's current size as `queueAhead`
 *   - only observed TRADE volume at that level drains the queue
 *   - cancels drain it only partially (`cancelAheadFrac`), since we cannot see whether
 *     a cancel came from in front of us or behind
 *   - we fill only after the queue is gone
 *
 * Two biases remain and cannot be removed in paper:
 *   1. Our virtual order never absorbs flow that really went to someone else, so the
 *      rest of the book behaves as if we were not there.
 *   2. Price priority: if the market trades THROUGH our price, we assume we would have
 *      been hit first. That is correct in principle and optimistic in practice, because
 *      a real order of ours might have stopped the move.
 */
export class PaperBroker extends EventEmitter {
  private orders = new Map<string, PaperOrder>();
  private book: BookFeed;
  /** Diagnostics: how much of our would-be volume died in the queue. */
  stats = {
    placed: 0, cancelled: 0, filled: 0, filledShares: 0,
    queueBlocked: 0, queueBlockedShares: 0,
    /** Fills granted purely by price priority, because the market printed THROUGH our
     *  resting price. These are the most optimistic fills in the model — a real order
     *  of ours might have absorbed the move instead of being skipped past — so they are
     *  counted separately to keep the paper result auditable. */
    throughFills: 0, throughShares: 0,
    /** Every market trade we observe, by aggressor. A two-sided maker facing balanced
     *  flow should fill roughly evenly; if the tape itself is one-sided then ending each
     *  window short is the market's doing, not a quoting bug. */
    mktBuyTrades: 0, mktSellTrades: 0, mktBuyShares: 0, mktSellShares: 0,
    /** Realism accounting: what the live-condition model cost us. */
    throttled: 0, filledInFlight: 0, filledAfterCancel: 0, filledAfterCancelShares: 0,
    /** Post-only orders the venue would have REJECTED because the book moved through our
     *  price between deciding and arriving. Measured live at ~7.2% of placements. */
    rejectedOnArrival: 0,
  };

  /** `tape` supplies executions. When present it replaces the book's own trade stream —
   *  see ChainTape for why the websocket stream is unusable as a tape. */
  constructor(book: BookFeed, tape?: EventEmitter) {
    super();
    this.book = book;
    if (tape) tape.on('trade', (t: Trade) => this.onTrade(t));
    else book.on('trade', (t: Trade) => this.onTrade(t));
    book.on('level', (e: { side: 'BUY' | 'SELL'; price: number; prev: number; size: number }) => this.onLevel(e));
    book.on('snapshot', () => this.onSnapshot());
    book.on('reset', () => this.cancelAll());
  }

  open(): PaperOrder[] { return [...this.orders.values()].filter((o) => o.cancelAt === null); }

  openAt(side: 'BUY' | 'SELL', price: number): PaperOrder | undefined {
    for (const o of this.orders.values()) if (o.side === side && near(o.price, price)) return o;
    return undefined;
  }

  private placeTimes: number[] = [];

  place(side: 'BUY' | 'SELL', price: number, size: number): PaperOrder | null {
    if (!(size > 0)) return null;
    const now = Date.now();
    if (config.realism) {
      // Venue order-rate ceiling. Without this we issue thousands of placements a window,
      // which no real API would accept.
      this.placeTimes = this.placeTimes.filter((t) => now - t < 1000);
      if (this.placeTimes.length >= config.maxPlacementsPerSec) { this.stats.throttled++; return null; }
      this.placeTimes.push(now);
    }
    const d = this.book.getDepth();
    // Post-only: never place a bid at/above the best ask or an ask at/below the best bid.
    // The target never once appears in a taker slot, so an order that would cross is a
    // bug in our quoting, not a trade to simulate.
    if (side === 'BUY' && d.bestAsk > 0 && price >= d.bestAsk - 1e-9) return null;
    if (side === 'SELL' && d.bestBid > 0 && price <= d.bestBid + 1e-9) return null;

    const levelSize = this.book.sizeAt(side, price);
    // Joining an empty level does NOT mean we are first — competing makers race for new
    // levels and the fastest wins. Assume some of them beat us.
    const queue = config.queueModel
      ? (config.realism ? Math.max(levelSize, config.freshLevelQueue) : levelSize)
      : 0;
    const o: PaperOrder = {
      id: `o${++seq}`,
      side,
      price,
      size,
      queueAhead: queue,
      placedAt: now,
      levelSizeAtPost: levelSize,
      liveAt: now + (config.realism ? config.postLatencyMs : 0),
      cancelAt: null,
      arrived: !config.realism,
    };
    this.orders.set(o.id, o);
    this.stats.placed++;
    return o;
  }

  cancel(id: string): void {
    const o = this.orders.get(id);
    if (!o) return;
    if (!config.realism) { this.orders.delete(id); this.stats.cancelled++; return; }
    // The venue has not processed it yet — it stays live, and fillable, meanwhile.
    if (o.cancelAt === null) { o.cancelAt = Date.now() + config.cancelLatencyMs; this.stats.cancelled++; }
  }

  cancelAll(): void {
    this.stats.cancelled += this.orders.size;
    this.orders.clear();
  }

  /**
   * A level shrank. We cannot see whether the departing size was ahead of or behind us,
   * so credit only `cancelAheadFrac` of it against our queue.
   *
   * The clamp below is `e.size`, NOT `e.size - o.size`. Our order is virtual and is not
   * part of the venue's reported level size, so subtracting our own size understates the
   * queue — and because levels flicker constantly (thousands of price_change frames a
   * minute), that version collapsed queueAhead to zero on any transient dip and
   * teleported us to the front. It silently overrode cancelAheadFrac and was the cause
   * of a ~3x over-fill against the target's real tape.
   */
  private onLevel(e: { side: 'BUY' | 'SELL'; price: number; prev: number; size: number }): void {
    if (!config.queueModel) return;
    if (e.size >= e.prev) return;
    const removed = e.prev - e.size;
    for (const o of this.orders.values()) {
      if (o.side !== e.side || !near(o.price, e.price) || o.queueAhead <= 0) continue;
      o.queueAhead = Math.max(0, o.queueAhead - removed * config.cancelAheadFrac);
      // Can't have more ahead of us than is actually resting at the level.
      o.queueAhead = Math.min(o.queueAhead, Math.max(0, e.size));
    }
  }

  /** Reconcile against a full snapshot: `price_change` frames are lossy, so without this
   *  a queue can drift away from what the book actually shows. */
  private onSnapshot(): void {
    if (!config.queueModel) return;
    for (const o of this.orders.values()) {
      const levelSize = this.book.sizeAt(o.side, o.price);
      o.queueAhead = Math.min(o.queueAhead, Math.max(0, levelSize));
    }
  }

  /**
   * Drain queues and fill against an observed print.
   *
   * Default (`FILL_MODE=exact`): a print only touches orders resting at THAT price
   * level, and always has to chew through `queueAhead` first. The venue emits a
   * `last_trade_price` per execution, so a sweep across four levels shows up as prints
   * at each of those levels — which means the exact-level rule already captures sweeps
   * without needing a price-priority shortcut.
   *
   * `FILL_MODE=priority` additionally fills orders the print traded straight through, on
   * the theory that a real order at a better price would have been hit first. That is
   * true in principle, but it hands us the entire level for free and in testing it
   * accounted for ~92% of all fills — i.e. it manufactures the result. Off by default.
   */
  private onTrade(t: Trade): void {
    if (t.aggressor === 'BUY') { this.stats.mktBuyTrades++; this.stats.mktBuyShares += t.size; }
    else { this.stats.mktSellTrades++; this.stats.mktSellShares += t.size; }
    // A taker SELL hits bids; a taker BUY lifts asks.
    const ourSide: 'BUY' | 'SELL' = t.aggressor === 'SELL' ? 'BUY' : 'SELL';
    const priority = config.fillMode === 'priority';
    const nowMs = Date.now();
    if (config.realism) {
      const dd = this.book.getDepth();
      for (const [id, o] of [...this.orders]) {
        // Cancel has been processed by the venue.
        if (o.cancelAt !== null && nowMs >= o.cancelAt) { this.orders.delete(id); continue; }
        // POST-ONLY REJECTION AT ARRIVAL. We check crossing when we decide to place, but
        // the venue checks when the order lands. Measured on the live book, the far side
        // moves through our intended price within 250ms about 7.2% of the time — those
        // orders never rest, and pretending they do overstates our quoting presence.
        if (!o.arrived && nowMs >= o.liveAt) {
          const crosses =
            (o.side === 'BUY' && dd.bestAsk > 0 && o.price >= dd.bestAsk - 1e-9) ||
            (o.side === 'SELL' && dd.bestBid > 0 && o.price <= dd.bestBid + 1e-9);
          if (crosses) { this.orders.delete(id); this.stats.rejectedOnArrival++; continue; }
          o.arrived = true;
        }
      }
    }
    const eligible = [...this.orders.values()]
      .filter((o) => {
        if (o.side !== ourSide) return false;
        // Not on the book yet — cannot fill.
        if (config.realism && nowMs < o.liveAt) { this.stats.filledInFlight++; return false; }
        if (near(o.price, t.price)) return true;
        if (!priority) return false;
        return ourSide === 'BUY' ? o.price > t.price : o.price < t.price;
      })
      .sort((a, b) => (ourSide === 'BUY' ? b.price - a.price : a.price - b.price));
    if (!eligible.length) return;

    let remaining = t.size;
    const mid = this.book.mid();
    for (const o of eligible) {
      if (remaining <= 1e-9) break;
      const through = ourSide === 'BUY' ? o.price > t.price + 1e-9 : o.price < t.price - 1e-9;
      if (config.queueModel && o.queueAhead > 0) {
        const eaten = Math.min(remaining, o.queueAhead);
        o.queueAhead -= eaten;
        remaining -= eaten;
        this.stats.queueBlocked++;
        this.stats.queueBlockedShares += eaten;
        if (remaining <= 1e-9) break;
      }
      const qty = Math.min(remaining, o.size);
      if (qty <= 1e-9) continue;
      o.size -= qty;
      remaining -= qty;
      this.stats.filled++;
      this.stats.filledShares += qty;
      if (through) { this.stats.throughFills++; this.stats.throughShares += qty; }
      if (o.cancelAt !== null) { this.stats.filledAfterCancel++; this.stats.filledAfterCancelShares += qty; }
      const fill: Fill = {
        orderId: o.id, side: o.side, price: o.price, size: qty, ts: t.ts, mid,
        queueAtPost: o.levelSizeAtPost, restMs: t.ts - o.placedAt,
      };
      if (o.size <= 1e-9) this.orders.delete(o.id);
      this.emit('fill', fill);
    }
  }
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;
