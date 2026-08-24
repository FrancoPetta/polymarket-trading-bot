import { EventEmitter } from 'node:events';
import WebSocket, { type RawData } from 'ws';
import type { ApiKeyCreds } from '@polymarket/clob-client-v2';
import { config } from './config.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'userfeed' });
const PING_MS = 5_000;
const STALE_MS = 20_000;

export interface UserFill {
  orderId: string;
  tokenId: string;
  side: 'BUY' | 'SELL';
  price: number;
  size: number;
  ts: number;
}

/**
 * Authenticated user websocket — our own fills and order state, pushed in ~100-200ms.
 *
 * This is the single biggest latency win in live mode. The paper bot detects fills from
 * the on-chain tape, which runs 2-6s behind (poll interval plus block time). During that
 * gap the quoting loop requotes 8-24 times against a STALE position: it keeps quoting as
 * if flat while already long. That almost certainly explains why the paper bot's realised
 * inventory skew sat at -0.0117 against the target's -0.0268 and would not respond to
 * three separate attempts at tuning it — the controller was being fed a delayed sensor.
 *
 * Live has no such excuse: the venue tells us the instant we fill.
 */
export class UserFeed extends EventEmitter {
  private ws: WebSocket | null = null;
  private creds: ApiKeyCreds | null = null;
  private markets: string[] = [];
  private stopping = false;
  private pingTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private lastMsgAt = 0;
  private attempts = 0;
  stats = { fills: 0, reconnects: 0, lastFillAt: 0 };

  start(creds: ApiKeyCreds, markets: string[]): void {
    this.creds = creds;
    this.markets = markets;
    this.connect();
  }

  /** Track a new market (called on each window roll). */
  setMarkets(markets: string[]): void {
    const next = Array.from(new Set(markets.filter(Boolean)));
    if (next.length === this.markets.length && next.every((m, i) => m === this.markets[i])) return;
    this.markets = next;
    this.connect();
  }

  stop(): void {
    this.stopping = true;
    this.close();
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
    if (this.stopping || !this.creds) return;
    this.close();
    const ws = new WebSocket(config.userWsUrl);
    this.ws = ws;

    ws.on('open', () => {
      this.attempts = 0;
      this.lastMsgAt = Date.now();
      try {
        ws.send(JSON.stringify({
          type: 'USER',
          markets: this.markets,
          auth: { apiKey: this.creds!.key, secret: this.creds!.secret, passphrase: this.creds!.passphrase },
        }));
        log.info({ markets: this.markets.length }, 'user feed subscribed');
      } catch (err) { log.warn({ err }, 'user subscribe failed'); }

      this.pingTimer = setInterval(() => {
        try { if (ws.readyState === WebSocket.OPEN) ws.send('PING'); } catch { /* ignore */ }
      }, PING_MS);
      this.watchdog = setInterval(() => {
        if (this.stopping || this.ws !== ws) return;
        if (Date.now() - this.lastMsgAt > STALE_MS) {
          log.warn({ silentMs: Date.now() - this.lastMsgAt }, 'user feed stale — reconnecting');
          this.stats.reconnects++;
          this.connect();
        }
      }, PING_MS);
    });

    ws.on('message', (data: RawData) => {
      this.lastMsgAt = Date.now();
      const raw = data.toString();
      if (raw === 'PONG' || raw === 'pong') return;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return; }
      for (const m of (Array.isArray(parsed) ? parsed : [parsed])) this.handle(m as Record<string, unknown>);
    });

    ws.on('close', () => this.reconnect(ws));
    ws.on('error', (err) => { log.debug({ err }, 'user ws error'); this.reconnect(ws); });
  }

  private reconnect(ws: WebSocket): void {
    if (this.stopping || this.ws !== ws) return;
    this.stats.reconnects++;
    const delay = Math.min(8_000, 300 * 2 ** Math.min(this.attempts++, 5));
    setTimeout(() => { if (!this.stopping && this.ws === ws) this.connect(); }, delay);
  }

  private handle(m: Record<string, unknown>): void {
    const type = String(m.event_type ?? m.type ?? '');
    // A `trade` is our fill. `order` carries resting-order state changes (placed/cancelled).
    if (type === 'trade') {
      const size = Number(m.size ?? m.matched_amount ?? 0);
      const price = Number(m.price ?? 0);
      if (!(size > 0) || !(price > 0)) return;
      const sideRaw = String(m.side ?? '').toUpperCase();
      const fill: UserFill = {
        orderId: String(m.order_id ?? m.orderID ?? m.taker_order_id ?? ''),
        tokenId: String(m.asset_id ?? m.market ?? ''),
        side: sideRaw === 'SELL' ? 'SELL' : 'BUY',
        price, size, ts: Date.now(),
      };
      this.stats.fills++;
      this.stats.lastFillAt = fill.ts;
      this.emit('fill', fill);
      return;
    }
    if (type === 'order') {
      this.emit('order', {
        id: String(m.id ?? m.orderID ?? ''),
        status: String(m.status ?? m.type ?? ''),
        sizeMatched: Number(m.size_matched ?? 0),
      });
    }
  }
}
