import { EventEmitter } from 'node:events';
import { config } from './config.js';
import type { Trade } from './bookFeed.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'tape' });

/** V2 CTF Exchange `OrderFilled(orderHash, maker, taker, makerAssetId, takerAssetId,
 *  makerAmountFilled, takerAmountFilled, fee)` — maker/taker are indexed topics 2/3. */
const ORDER_FILLED = '0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee';

interface RpcLog { address: string; topics: string[]; data: string; transactionHash: string; logIndex: string; blockNumber: string }

/**
 * The authoritative trade tape, read from Polygon logs.
 *
 * Replaces the CLOB websocket's `last_trade_price`, which is NOT a trade feed: it fires
 * when the last traded PRICE CHANGES, so a run of trades at one price emits nothing.
 * Measured live, that stream went completely silent for 150s on a token the target was
 * actively filling in — 7% of our windows got zero fills — and, worse, the trades it does
 * report are disproportionately the price-MOVING ones, i.e. exactly the informed flow.
 * Simulating fills off it means sampling only the adverse trades.
 *
 * On-chain solves both problems at once: every fill is present, and which side was
 * consumed is read rather than inferred, retiring the aggressor guesswork that caused an
 * earlier systematic short bias.
 *
 * The subtlety is WHICH token to watch — see setTokens(). Every resting order on this
 * exchange is a bid, so the side is determined by which token's bid was consumed, not by
 * any maker/taker "sold" flag (that shape never appears in the logs).
 *
 * Cost is ~2s of block latency. For queue simulation that is acceptable — arguably
 * realistic, since it delays our queue drain rather than accelerating it.
 */
export class ChainTape extends EventEmitter {
  private upHex = '';
  private downHex = '';
  private lastBlock = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private inFlight = false;
  private seen = new Set<string>();
  stats = { polls: 0, rpcErrors: 0, logs: 0, emitted: 0, behindBlocks: 0 };

  /**
   * BOTH legs are required, and this is the crux of the whole tape.
   *
   * On the V2 exchange every resting order is a BID — nothing is ever recorded as
   * selling a token. A taker who SELLS Up hits a maker's Up bid (prints on Up). A taker
   * who BUYS Up is matched against a maker's DOWN bid, minting a fresh pair, so it
   * prints on DOWN. Selling Up is mechanically identical to buying Down.
   *
   * Measured over 5,406 exchange logs: Up appeared as the maker's received asset 850
   * times and as the maker's given asset ZERO times; Down likewise 752 / 0. So watching
   * only the Up token sees bid-consuming flow and nothing else — which is exactly why
   * the tape reported a 100%/0% aggressor split across 588 trades.
   */
  setTokens(upToken: string, downToken: string): void {
    const hex = (t: string) => { try { return BigInt(t).toString(16).padStart(64, '0'); } catch { return ''; } };
    this.upHex = hex(upToken);
    this.downHex = hex(downToken);
    if (!this.upHex || !this.downHex) log.warn({ upToken, downToken }, 'bad token id');
    this.seen.clear();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.poll(); }, config.tapePollMs);
    void this.poll();
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  private async rpc<T>(method: string, params: unknown[]): Promise<T | null> {
    try {
      const res = await fetch(config.polygonRpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(config.tapePollMs * 4),
      });
      const j = (await res.json()) as { result?: T; error?: { message: string } };
      if (j.error) { this.stats.rpcErrors++; return null; }
      return j.result ?? null;
    } catch { this.stats.rpcErrors++; return null; }
  }

  private async poll(): Promise<void> {
    if (this.stopping || this.inFlight || !this.upHex || !this.downHex) return;
    this.inFlight = true;
    try {
      const head = await this.rpc<string>('eth_blockNumber', []);
      if (!head) return;
      const latest = parseInt(head, 16);
      if (!this.lastBlock) { this.lastBlock = latest - 1; }
      if (latest <= this.lastBlock) return;
      // Never ask for a huge span after a stall — public RPCs reject wide ranges.
      const from = Math.max(this.lastBlock + 1, latest - config.tapeMaxBlocks);
      this.stats.behindBlocks = latest - from;
      const logs = await this.rpc<RpcLog[]>('eth_getLogs', [{
        fromBlock: '0x' + from.toString(16),
        toBlock: '0x' + latest.toString(16),
        address: config.exchangeAddress,
        topics: [ORDER_FILLED],
      }]);
      if (!Array.isArray(logs)) return;
      this.lastBlock = latest;
      this.stats.polls++;
      this.stats.logs += logs.length;

      for (const l of logs) {
        const key = `${l.transactionHash}:${l.logIndex}`;
        if (this.seen.has(key)) continue;
        const d = l.data.replace(/^0x/, '');
        const w = (i: number) => d.slice(i * 64, i * 64 + 64);
        const got = w(1);
        const isUp = got === this.upHex;
        const isDown = got === this.downHex;
        if (!isUp && !isDown) continue;   // different market
        this.seen.add(key);

        // Maker gave a2 (cash), received a3 (tokens) — every fill is a maker BUY.
        const cash = Number(BigInt('0x' + w(2))) / 1e6;
        const size = Number(BigInt('0x' + w(3))) / 1e6;
        if (!(size > 0) || !(cash > 0)) continue;
        const raw = cash / size;
        if (!(raw > 0) || raw >= 1) continue;

        // Normalise everything onto the Up price scale, which is what we quote.
        //   Up bid consumed   -> a taker SOLD Up  -> fills OUR bid.
        //   Down bid consumed -> a taker BOUGHT Up -> fills OUR ask, at 1 - downPrice.
        const price = isUp ? raw : 1 - raw;
        const aggressor: 'BUY' | 'SELL' = isUp ? 'SELL' : 'BUY';
        this.stats.emitted++;
        this.emit('trade', { price, size, aggressor, ts: Date.now() } satisfies Trade);
      }
      if (this.seen.size > 20_000) this.seen.clear();
    } finally {
      this.inFlight = false;
    }
  }
}
