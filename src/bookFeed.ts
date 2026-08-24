import { EventEmitter } from 'node:events';
import WebSocket, { type RawData } from 'ws';
import { config } from './config.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'book' });

// The Polymarket market WS goes SILENT if the client never pings — the socket stays
// "open" but book frames stop, so prices freeze for 10s+ without any error. Ping every
// 5s and force a reconnect if nothing arrives for STALE_MS. (Learned the hard way on a
// previous bot: stale prices drove entries against a book that had already moved.)
const PING_MS = 5_000;
const STALE_MS = 12_000;

export interface Level { price: number; size: number }

export interface Trade {
  price: number;
  size: number;
  /** Side of the AGGRESSOR: 'BUY' lifted an ask, 'SELL' hit a bid. */
  aggressor: 'BUY' | 'SELL';
  ts: number;
}

export interface Depth {
  /** price -> resting size, both sides keyed by price string at tick resolution. */
  bids: Map<number, number>;
  asks: Map<number, number>;
  bestBid: number;
  bestAsk: number;
  updatedAt: number;
}

/**
 * Maintains FULL depth (not just top-of-book) for a single outcome token, plus a stream
 * of executed trades. Both are required by the queue-aware paper fill model: depth gives
 * the size we queue behind when we post, trades tell us when that queue actually drains.
 */
export class BookFeed extends EventEmitter {
  private ws: WebSocket | null = null;
  private token = '';
  private stopping = false;
  private pingTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private lastMsgAt = 0;
  private attempts = 0;
  private depth: Depth = { bids: new Map(), asks: new Map(), bestBid: 0, bestAsk: 0, updatedAt: 0 };

  /** Point the feed at a new token (called at every window roll). */
  setToken(token: string): void {
    if (token === this.token) return;
    this.token = token;
    this.depth = { bids: new Map(), asks: new Map(), bestBid: 0, bestAsk: 0, updatedAt: 0 };
    this.emit('reset');
    this.connect();
  }

  getDepth(): Depth { return this.depth; }

  mid(): number {
    const { bestBid: b, bestAsk: a } = this.depth;
    if (b > 0 && a > 0) return (b + a) / 2;
    return a > 0 ? a : b;
  }

  spread(): number {
    const { bestBid: b, bestAsk: a } = this.depth;
    return b > 0 && a > 0 ? a - b : 0;
  }

  /** Resting size at a price on a given side, 0 if the level is empty. */
  sizeAt(side: 'BUY' | 'SELL', price: number): number {
    const m = side === 'BUY' ? this.depth.bids : this.depth.asks;
    return m.get(round(price)) ?? 0;
  }

  isFresh(maxAgeMs = STALE_MS): boolean {
    return this.depth.updatedAt > 0 && Date.now() - this.depth.updatedAt < maxAgeMs;
  }

  stop(): void {
    this.stopping = true;
    this.close();
    this.token = '';
  }

  private close(): void {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try { ws.removeAllListeners(); ws.terminate(); } catch { /* ignore */ }
  }

  private connect(): void {
    if (this.stopping || !this.token) return;
    this.close();
    const token = this.token;
    const ws = new WebSocket(config.marketWsUrl);
    this.ws = ws;

    ws.on('open', () => {
      this.attempts = 0;
      this.lastMsgAt = Date.now();
      try { ws.send(JSON.stringify({ type: 'MARKET', assets_ids: [token] })); }
      catch (err) { log.warn({ err }, 'subscribe failed'); }

      this.pingTimer = setInterval(() => {
        try { if (ws.readyState === WebSocket.OPEN) ws.send('PING'); } catch { /* ignore */ }
      }, PING_MS);

      this.watchdog = setInterval(() => {
        if (this.stopping || this.ws !== ws) return;
        if (Date.now() - this.lastMsgAt > STALE_MS) {
          log.warn({ silentMs: Date.now() - this.lastMsgAt }, 'book ws stale — reconnecting');
          this.connect();
        }
      }, PING_MS);
    });

    ws.on('message', (data: RawData) => {
      this.lastMsgAt = Date.now();
      const raw = data.toString();
      if (raw === 'PONG' || raw === 'pong') return;
      if (raw === 'PING' || raw === 'ping') {
        try { if (ws.readyState === WebSocket.OPEN) ws.send('PONG'); } catch { /* ignore */ }
        return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return; }
      const msgs = Array.isArray(parsed) ? parsed : [parsed];
      for (const m of msgs) this.handle(m as Record<string, unknown>, token);
    });

    ws.on('close', () => this.reconnect(ws));
    ws.on('error', (err) => { log.debug({ err }, 'ws error'); this.reconnect(ws); });
  }

  private reconnect(ws: WebSocket): void {
    if (this.stopping || this.ws !== ws) return;
    const delay = Math.min(10_000, 400 * 2 ** Math.min(this.attempts++, 5));
    setTimeout(() => { if (!this.stopping && this.ws === ws) this.connect(); }, delay);
  }

  private handle(m: Record<string, unknown>, token: string): void {
    const type = String(m.event_type ?? m.type ?? '');

    if (type === 'book') {
      if (String(m.asset_id ?? '') !== token) return;
      const bids = new Map<number, number>();
      const asks = new Map<number, number>();
      for (const l of asLevels(m.bids)) if (l.size > 0) bids.set(l.price, l.size);
      for (const l of asLevels(m.asks)) if (l.size > 0) asks.set(l.price, l.size);
      this.depth = { bids, asks, bestBid: maxKey(bids), bestAsk: minKey(asks), updatedAt: Date.now() };
      this.emit('snapshot', this.depth);
      this.emit('book', this.depth);
      return;
    }

    if (type === 'price_change') {
      const changes = Array.isArray(m.price_changes) ? m.price_changes : [m];
      let touched = false;
      for (const c of changes as Record<string, unknown>[]) {
        if (String(c.asset_id ?? '') !== token) continue;
        const price = round(Number(c.price));
        const size = Number(c.size);
        // The venue labels the level by the side of the resting order.
        const side = String(c.side ?? '').toUpperCase() === 'BUY' ? 'bids' : 'asks';
        if (!Number.isFinite(price) || !Number.isFinite(size)) continue;
        const book = this.depth[side];
        const prev = book.get(price) ?? 0;
        if (size <= 0) book.delete(price); else book.set(price, size);
        if (size !== prev) {
          this.emit('level', { side: side === 'bids' ? 'BUY' : 'SELL', price, prev, size });
        }
        touched = true;
      }
      if (touched) {
        this.depth.bestBid = maxKey(this.depth.bids);
        this.depth.bestAsk = minKey(this.depth.asks);
        this.depth.updatedAt = Date.now();
        this.emit('book', this.depth);
      }
      return;
    }

    if (type === 'last_trade_price') {
      if (String(m.asset_id ?? '') !== token) return;
      const price = round(Number(m.price));
      const size = Number(m.size);
      if (!Number.isFinite(price) || !(size > 0)) return;
      // Infer which side of the book the print consumed, from PRICE vs the current book.
      //
      // Do NOT use the venue's `side` field. On Polymarket two BUY orders on opposite
      // outcomes can match by minting a fresh pair, so a print tagged BUY on the Up tape
      // covers both "a taker lifted an ask" and "a taker bought Down against a resting Up
      // bid" — opposite events for us. Measured against ground truth (the target is a
      // pure maker in these same markets and books 49.5% buys):
      //     venue label              14.9%   <- unusable
      //     price vs current book    38.9%   <- best available
      //     price vs 400ms-ago book  28.0%
      // A print at or below the bid consumed a bid (we would have bought); at or above
      // the ask it consumed an ask. Prints strictly inside the spread are ambiguous and
      // are dropped rather than guessed — they cannot fill a resting order anyway.
      const { bestBid, bestAsk } = this.depth;
      let aggressor: 'BUY' | 'SELL';
      if (bestBid > 0 && price <= bestBid + 1e-9) aggressor = 'SELL';
      else if (bestAsk > 0 && price >= bestAsk - 1e-9) aggressor = 'BUY';
      else return; // inside the spread — cannot have touched our resting orders
      this.emit('trade', { price, size, aggressor, ts: Date.now() } satisfies Trade);
    }
  }
}

const round = (p: number): number => Math.round(p * 1000) / 1000;

function asLevels(raw: unknown): Level[] {
  if (!Array.isArray(raw)) return [];
  const out: Level[] = [];
  for (const r of raw as { price?: unknown; size?: unknown }[]) {
    const price = round(Number(r.price));
    const size = Number(r.size);
    if (Number.isFinite(price) && Number.isFinite(size)) out.push({ price, size });
  }
  return out;
}

function maxKey(m: Map<number, number>): number {
  let best = 0;
  for (const [p, s] of m) if (s > 0 && p > best) best = p;
  return best;
}

function minKey(m: Map<number, number>): number {
  let best = 0;
  for (const [p, s] of m) if (s > 0 && (best === 0 || p < best)) best = p;
  return best;
}
