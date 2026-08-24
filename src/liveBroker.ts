import { EventEmitter } from 'node:events';
import { config } from './config.js';
import type { BookFeed } from './bookFeed.js';
import type { Fill } from './paperBroker.js';
import { LiveClob } from './liveClob.js';
import { UserFeed, type UserFill } from './userFeed.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'livebroker' });

interface LiveOrder {
  id: string; side: 'BUY' | 'SELL'; price: number; size: number;
  placedAt: number; cancelling: boolean;
}

/**
 * Real-money broker. Deliberately exposes the SAME surface as PaperBroker —
 * `place/cancel/cancelAll/open/openAt` plus a `fill` event — so the engine, quoting
 * ladder, inventory skew and settlement logic are byte-identical between paper and live.
 * The only difference is that orders leave the building.
 *
 * Every order is post-only GTC (see LiveClob). Fills arrive from the authenticated user
 * websocket in ~100-200ms rather than the paper bot's 2-6s chain-tape lag, which is the
 * one respect in which live should behave BETTER than the simulation.
 */
export class LiveBroker extends EventEmitter {
  private orders = new Map<string, LiveOrder>();
  /**
   * Orders sent but not yet acknowledged, keyed side:price.
   *
   * Without this the bot double-places. `place()` is async so an order only lands in
   * `orders` after the venue acks (~100-300ms), but the quote loop runs every 250ms and
   * decides what to place by looking at `open()`. The pending order is invisible, so the
   * next pass sends it again — several times over, across ten ladder levels. That also
   * silently defeats the exposure kill switch, which is computed from `open()`.
   */
  private pending = new Map<string, number>();
  private tokenId = '';
  private placing = 0;
  private placeTimes: number[] = [];
  private static key(side: 'BUY' | 'SELL', price: number): string { return `${side}:${price.toFixed(4)}`; }
  stats = {
    placed: 0, cancelled: 0, filled: 0, filledShares: 0,
    rejectedPostOnly: 0, throttled: 0, placeErrors: 0,
    // kept for API-shape parity with the paper broker's dashboard
    queueBlocked: 0, queueBlockedShares: 0, throughFills: 0, throughShares: 0,
    filledInFlight: 0, filledAfterCancel: 0, filledAfterCancelShares: 0, rejectedOnArrival: 0,
    mktBuyTrades: 0, mktSellTrades: 0, mktBuyShares: 0, mktSellShares: 0,
  };

  constructor(private readonly book: BookFeed, readonly clob: LiveClob, readonly user: UserFeed) {
    super();
    this.user.on('fill', (f: UserFill) => this.onUserFill(f));
  }

  setToken(tokenId: string): void { this.tokenId = tokenId; }

  /** Acked orders PLUS in-flight ones, so the quote loop never re-sends a pending order
   *  and the exposure kill switch counts money that is already committed. */
  open(): LiveOrder[] {
    const live = [...this.orders.values()].filter((o) => !o.cancelling);
    const now = Date.now();
    for (const [k, at] of this.pending) {
      // Stale pending entries would wedge a price level shut; expire them.
      if (now - at > config.pendingTimeoutMs) { this.pending.delete(k); continue; }
      const [side, px] = k.split(':') as ['BUY' | 'SELL', string];
      live.push({ id: `pending:${k}`, side, price: Number(px), size: config.clipShares,
                  placedAt: at, cancelling: false });
    }
    return live;
  }

  openAt(side: 'BUY' | 'SELL', price: number): LiveOrder | undefined {
    if (this.pending.has(LiveBroker.key(side, price))) {
      return { id: 'pending', side, price, size: config.clipShares, placedAt: Date.now(), cancelling: false };
    }
    for (const o of this.orders.values()) {
      if (!o.cancelling && o.side === side && Math.abs(o.price - price) < 1e-9) return o;
    }
    return undefined;
  }

  /** Fire-and-forget so the quoting loop is never blocked on network I/O. */
  place(side: 'BUY' | 'SELL', price: number, size: number): LiveOrder | null {
    if (!(size > 0) || !this.tokenId) return null;
    const now = Date.now();
    this.placeTimes = this.placeTimes.filter((t) => now - t < 1000);
    if (this.placeTimes.length >= config.maxPlacementsPerSec) { this.stats.throttled++; return null; }
    if (this.placing >= config.maxInFlightOrders) { this.stats.throttled++; return null; }

    // Local post-only guard as well as the venue's. Cheaper to not send it at all.
    const d = this.book.getDepth();
    if (side === 'BUY' && d.bestAsk > 0 && price >= d.bestAsk - 1e-9) return null;
    if (side === 'SELL' && d.bestBid > 0 && price <= d.bestBid + 1e-9) return null;

    const key = LiveBroker.key(side, price);
    if (this.pending.has(key)) return null;   // already in flight at this level
    this.placeTimes.push(now);
    this.placing++;
    this.pending.set(key, now);
    void this.clob.place(this.tokenId, side, price, size)
      .then((o) => {
        if (!o) { this.stats.rejectedPostOnly++; return; }
        this.orders.set(o.id, { id: o.id, side, price, size, placedAt: now, cancelling: false });
        this.stats.placed++;
      })
      .catch((e) => { this.stats.placeErrors++; log.debug({ err: (e as Error)?.message }, 'place failed'); })
      .finally(() => { this.placing--; this.pending.delete(key); });
    return null; // the engine reads open()/openAt(); pending orders are visible there
  }

  cancel(id: string): void {
    const o = this.orders.get(id);
    if (!o || o.cancelling) return;
    o.cancelling = true;
    this.stats.cancelled++;
    void this.clob.cancel(id).finally(() => { this.orders.delete(id); });
  }

  cancelAll(): void {
    const ids = [...this.orders.keys()];
    if (!ids.length) return;
    for (const o of this.orders.values()) o.cancelling = true;
    this.stats.cancelled += ids.length;
    void this.clob.cancelMany(ids).finally(() => { for (const id of ids) this.orders.delete(id); });
  }

  /** Pull EVERYTHING off the book, venue-side. Kill switch and shutdown only. */
  async panicCancelAll(): Promise<void> {
    this.orders.clear();
    await this.clob.cancelAll();
  }

  private onUserFill(f: UserFill): void {
    if (this.tokenId && f.tokenId && f.tokenId !== this.tokenId) return;
    const o = f.orderId ? this.orders.get(f.orderId) : undefined;
    if (o) {
      o.size -= f.size;
      if (o.size <= 1e-9) this.orders.delete(o.id);
    }
    this.stats.filled++;
    this.stats.filledShares += f.size;
    const fill: Fill = {
      orderId: f.orderId || 'unknown',
      side: f.side, price: f.price, size: f.size, ts: f.ts,
      mid: this.book.mid(),
      queueAtPost: 0,
      restMs: o ? f.ts - o.placedAt : 0,
    };
    this.emit('fill', fill);
  }

  /** Reconcile our view against the venue's. Drift here means orphaned resting orders,
   *  which is real money exposed with no bot watching it. */
  async reconcileOrders(): Promise<{ ours: number; venue: number; orphans: number }> {
    const venue = await this.clob.openOrders();
    const mine = new Set(this.orders.keys());
    const orphans = venue.filter((v) => !mine.has(v.id));
    if (orphans.length) {
      log.warn({ orphans: orphans.length }, 'orphaned resting orders at venue — cancelling');
      await this.clob.cancelMany(orphans.map((o) => o.id));
    }
    return { ours: mine.size, venue: venue.length, orphans: orphans.length };
  }
}
