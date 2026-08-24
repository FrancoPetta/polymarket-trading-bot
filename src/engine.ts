import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { BookFeed } from './bookFeed.js';
import { PaperBroker, type Fill } from './paperBroker.js';
import { ChainTape } from './chainTape.js';
import { LiveClob } from './liveClob.js';
import { LiveBroker } from './liveBroker.js';
import { UserFeed } from './userFeed.js';
import { Ctf } from './ctf.js';
import { buildQuotes } from './quoting.js';
import { resolveMarketRetry, shiftSlug, windowSlug, type UpDownMarket } from './markets.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'engine' });

export interface WindowResult {
  slug: string;
  windowStart: number;
  fills: number;
  buyShares: number;
  sellShares: number;
  turnover: number;
  tradeCash: number;
  splitCost: number;
  mergeProceeds: number;
  redeemProceeds: number;
  /** Full cash P&L: trading + split + merge + redeem. */
  pnl: number;
  maxLong: number;
  maxShort: number;
  finalPos: number;
  winner: 'Up' | 'Down' | null;
  rebate: number;
  /** Gas charged for this window's split/merge/redeem. */
  gas: number;
  /** Everything a later reconcile needs to finish an unresolved window exactly. */
  conditionId: string;
  upLeft: number;
  downLeft: number;
  /** Cash P&L excluding the redemption leg. */
  pnlExRedeem: number;
  /**
   * Per-fill statistics collapsed into ~12 numbers, so the diagnostics survive without
   * storing every fill. sN..sPosSq are the accumulators for the realised inventory-skew
   * regression P(buy) = a + b*position — summing them across any set of windows
   * reproduces the exact same slope the raw fill tape would give.
   */
  agg: {
    avgBuyPx: number; avgSellPx: number;
    timing: number[];            // fills per 60s bucket
    meanEdgeC: number;           // mean cents inside mid
    meanQueueAtPost: number; meanRestMs: number;
    sN: number; sPos: number; sBuy: number; sPosBuy: number; sPosSq: number;
  };
}

/** Everything that belongs to ONE window. Kept off `this` so a window can settle in the
 *  background while the next one is already quoting — the target mints for window N+1
 *  while N is still live, so the two genuinely overlap. */
interface Win {
  market: UpDownMarket;
  position: number;
  pairs: number;
  cash: number;
  turnover: number;
  maxLong: number;
  maxShort: number;
  fills: Fill[];
  splitCost: number;
  /** Running per-fill accumulators — see WindowResult.agg. */
  acc: { bq: number; bc: number; sq: number; sc: number; timing: number[]; edge: number;
         queue: number; rest: number; n: number;
         sPos: number; sBuy: number; sPosBuy: number; sPosSq: number };
}

export class Engine {
  readonly book = new BookFeed();
  /** Paper detects fills from the chain tape; live gets them from the user websocket in
   *  ~200ms, so live neither needs nor wants the tape driving fills. */
  readonly tape = config.dryRun && config.tapeSource === 'chain' ? new ChainTape() : null;
  live: { clob: LiveClob; user: UserFeed; ctf: Ctf } | null = null;
  /** Paper and live expose the same surface, so every line of strategy below is shared. */
  broker: PaperBroker | LiveBroker = new PaperBroker(this.book, this.tape ?? undefined);
  /** Set when a kill switch fires — the bot cancels everything and stands down. */
  halted: string | null = null;
  private dayKey = '';
  private dayPnl = 0;

  private win: Win | null = null;
  private nextMarket: UpDownMarket | null = null;

  results: WindowResult[] = [];
  recentFills: (Fill & { slug: string })[] = [];
  totals = { pnl: 0, rebate: 0, fills: 0, turnover: 0, windows: 0, wins: 0, unresolved: 0 };
  status = 'starting';
  settling = 0;

  private quoteTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor() {
    this.broker.on('fill', (f: Fill) => this.onFill(f));
  }

  get market(): UpDownMarket | null { return this.win?.market ?? null; }
  get position(): number { return this.win?.position ?? 0; }
  get pairs(): number { return this.win?.pairs ?? 0; }

  /**
   * Mark-to-market P&L of the window currently being quoted.
   *
   * Holdings are `pairs + position` Up and `pairs` Down, so at a mid of m the book is
   * worth (pairs+position)*m + pairs*(1-m) = pairs + position*m. The split cost of
   * `pairs` dollars is already inside `cash`, so those cancel and the live P&L is simply
   * the trading cash plus the position marked at mid. Zero at window open, as it should
   * be — minting a pair is value-neutral.
   */
  get liveMtm(): number | null {
    const win = this.win;
    if (!win) return null;
    const mid = this.book.mid();
    if (!(mid > 0)) return null;
    const tradeCash = win.cash + win.splitCost;
    return tradeCash + win.position * mid;
  }

  /** Rehydrate totals from disk so a restart does not silently reset the P&L shown on
   *  the dashboard to zero — which is exactly what it used to do. */
  private loadHistory(): void {
    const file = path.join(config.dataDir, 'windows.jsonl');
    if (!fs.existsSync(file)) return;
    // Append-only log: a window may appear twice (original, then reconciled). Last wins.
    const bySlug = new Map<string, WindowResult>();
    let lines = 0;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      lines++;
      try { const r = JSON.parse(line) as WindowResult; bySlug.set(r.slug, r); } catch { /* skip */ }
    }
    // Drop history beyond the retention window, then rewrite the file compacted. Without
    // this the log keeps every reconcile duplicate forever — it was already 2x its useful
    // size. windows.jsonl is the P&L source of truth, so the rewrite is atomic.
    const cutoff = Date.now() / 1000 - config.historyDays * 86400;
    const keep = [...bySlug.values()].filter((r) => r.windowStart >= cutoff)
      .sort((a, b) => a.windowStart - b.windowStart);
    if (keep.length !== lines) {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, keep.map((r) => JSON.stringify(r)).join('\n') + '\n');
      fs.renameSync(tmp, file);
      log.info({ was: lines, now: keep.length, dropped: lines - keep.length }, 'compacted history');
    }
    for (const r of keep) this.applyResult(r);
    this.results.sort((a, b) => a.windowStart - b.windowStart);
    if (this.results.length > 5000) this.results = this.results.slice(-5000);
    log.info({ windows: bySlug.size, unresolved: this.totals.unresolved, pnl: +this.totals.pnl.toFixed(2) }, 'loaded history');
  }

  /** Fold one window result into results + totals. */
  private applyResult(r: WindowResult): void {
    this.results.push(r);
    this.totals.fills += r.fills;
    this.totals.turnover += r.turnover;
    if (r.winner !== null) {
      this.totals.pnl += r.pnl;
      this.totals.rebate += r.rebate;
      this.totals.windows++;
      if (r.pnl > 0) this.totals.wins++;
    } else {
      this.totals.unresolved++;
    }
  }

  /**
   * Finish windows whose outcome had not published by the time we settled them.
   *
   * The old code polled for a fixed stretch and, on a miss, wrote the window off with
   * winner=null and no redemption leg — permanently. That silently discarded 31% of the
   * sample. Re-checking proved the venue DID publish every one of them; we simply gave up
   * too early. A real bot must never lose a settlement, so unresolved windows are now
   * retried indefinitely on a slow timer and the corrected record is appended (history
   * load dedupes by slug, last wins).
   */
  private async reconcile(): Promise<void> {
    const pending = this.results.filter((r) => r.winner === null && r.conditionId);
    if (!pending.length) return;
    for (const r of pending.slice(0, 12)) {
      const winner = await this.fetchWinner(r.conditionId);
      if (!winner) continue;
      const redeem = winner === 'Up' ? Math.max(0, r.upLeft) : Math.max(0, r.downLeft);
      r.winner = winner;
      r.redeemProceeds = redeem;
      r.pnl = r.pnlExRedeem + redeem;
      this.totals.unresolved--;
      this.totals.pnl += r.pnl;
      this.totals.rebate += r.rebate;
      this.totals.windows++;
      if (r.pnl > 0) this.totals.wins++;
      this.append('windows.jsonl', { ...r, ts: Date.now(), reconciled: true });
      log.info({ slug: r.slug, winner, pnl: +r.pnl.toFixed(2) }, 'window reconciled');
    }
  }

  private async fetchWinner(conditionId: string): Promise<'Up' | 'Down' | null> {
    try {
      const res = await fetch(`${config.clobApiUrl}/markets/${conditionId}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'hound-mm-bot' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      const j = (await res.json()) as { tokens?: { outcome: string; winner?: boolean }[] };
      const w = (j.tokens ?? []).find((t) => t.winner === true);
      if (!w) return null;
      return w.outcome.toLowerCase() === config.outcome.toLowerCase() ? 'Up' : 'Down';
    } catch { return null; }
  }

  async start(): Promise<void> {
    if (!config.dryRun) {
      const clob = await LiveClob.create();
      const user = new UserFeed();
      user.start(clob.creds, []);
      // Sig type 3: funds live in the Deposit Wallet, so split/merge/redeem go through
      // the relayer with the same CLOB credentials.
      const depositWallet = config.liveFunderAddress || clob.address;
      const ctf = await Ctf.create(clob.creds, depositWallet);
      const lb = new LiveBroker(this.book, clob, user);
      this.live = { clob, user, ctf };
      this.broker = lb;
      lb.on('fill', (f: Fill) => this.onFill(f));
      // Anything resting from a previous run is money nobody is watching.
      await clob.cancelAll();
      setInterval(() => { void lb.reconcileOrders(); }, config.reconcileOrdersSec * 1000);
      log.warn({
        mode: 'LIVE', wallet: clob.address, port: config.port,
        maxDailyLoss: config.maxDailyLossUsd, maxPosition: config.maxLivePosition,
        maxExposure: config.maxLiveExposureUsd,
      }, 'LIVE MODE ARMED — real money');
    } else {
      log.info({ mode: 'PAPER', port: config.port }, 'hound-mm-bot starting');
    }
    this.loadHistory();
    void this.loop();
    this.quoteTimer = setInterval(() => this.requote(), config.requoteMs);
    this.reconcileTimer = setInterval(() => { void this.reconcile(); }, 60_000);
  }

  stop(): void {
    this.stopping = true;
    if (this.quoteTimer) clearInterval(this.quoteTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.book.stop();
    this.tape?.stop();
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      try {
        const slug = windowSlug(config.asset, config.intervalMinutes);
        const ws = Number(slug.slice(slug.lastIndexOf('-') + 1));
        const elapsed = Date.now() / 1000 - ws;

        // Too late to be a useful maker here — wait for the next open.
        if (elapsed > config.quoteToSec - 20) { await sleep(1500); continue; }

        const market =
          this.nextMarket?.slug === slug ? this.nextMarket : await resolveMarketRetry(slug, 6, 1500);
        this.nextMarket = null;
        if (!market) {
          log.warn({ slug }, 'market not indexed — skipping window');
          await sleep(5000);
          continue;
        }
        await this.runWindow(market);
      } catch (err) {
        log.error({ err }, 'window loop error');
        await sleep(2000);
      }
    }
  }

  private async runWindow(market: UpDownMarket): Promise<void> {
    this.broker.cancelAll();
    this.book.setToken(market.quoteToken);
    if (this.tape) { this.tape.setTokens(market.upToken, market.downToken); this.tape.start(); }
    // Roll the daily P&L bucket that feeds the daily-loss kill switch.
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.dayKey) { this.dayKey = today; this.dayPnl = 0; }

    // SPLIT: mint the pair inventory that makes a two-sided quote possible at all.
    // You cannot rest an ask on a token you do not hold. Paper simulates this; LIVE has to
    // actually mint, and must wait for the receipt — quoting an ask against inventory that
    // has not landed just gets the order rejected.
    let pairs = config.splitSize;
    if (this.live) {
      (this.broker as LiveBroker).setToken(market.quoteToken);
      this.live.user.setMarkets([market.upToken, market.downToken]);
      const ok = await this.live.ctf.split(market.conditionId, config.splitSize);
      if (!ok) {
        pairs = 0;
        log.error({ slug: market.slug }, 'split failed — quoting BID-ONLY this window');
      }
    }

    const win: Win = {
      market,
      position: 0,
      pairs,
      cash: -(this.live ? (pairs > 0 ? config.splitSize : 0) : config.splitSize),
      turnover: 0,
      maxLong: 0,
      maxShort: 0,
      fills: [],
      splitCost: this.live ? (pairs > 0 ? config.splitSize : 0) : config.splitSize,
      acc: { bq:0, bc:0, sq:0, sc:0, timing:[0,0,0,0,0], edge:0, queue:0, rest:0, n:0,
             sPos:0, sBuy:0, sPosBuy:0, sPosSq:0 },
    };
    this.win = win;
    this.status = `quoting ${market.slug}`;
    log.info({ slug: market.slug }, 'window open');

    const endMs = (market.windowStart + config.quoteToSec) * 1000;
    let prefetched = false;
    while (!this.stopping && Date.now() < endMs) {
      // Resolve the next window's market ahead of time so we can quote from T+0 rather
      // than losing the first seconds to an API round-trip.
      if (!prefetched && Date.now() > endMs - 45_000) {
        prefetched = true;
        const nslug = shiftSlug(market.slug, 1, config.intervalMinutes);
        void resolveMarketRetry(nslug, 3, 2000).then((m) => { if (m) this.nextMarket = m; });
      }
      await sleep(200);
    }

    this.broker.cancelAll();
    this.win = null;
    // Settle in the background: the next window opens immediately.
    this.settling++;
    void this.settle(win).finally(() => { this.settling--; });
  }

  /**
   * Hard stops. Any trip cancels everything and stands the bot down for the session —
   * deliberately not auto-resuming, because every one of these means the bot is doing
   * something it was not designed to do, and the right response is a human looking at it.
   */
  private killCheck(win: Win): boolean {
    if (this.halted) return true;
    if (config.dryRun) return false;
    let reason: string | null = null;
    const mtm = this.liveMtm ?? 0;
    if (Math.abs(win.position) > config.maxLivePosition) reason = `position ${win.position.toFixed(1)} > ${config.maxLivePosition}`;
    else if (mtm < -config.maxWindowLossUsd) reason = `window loss ${mtm.toFixed(2)} < -${config.maxWindowLossUsd}`;
    else if (this.dayPnl < -config.maxDailyLossUsd) reason = `daily loss ${this.dayPnl.toFixed(2)} < -${config.maxDailyLossUsd}`;
    else {
      const exposure = this.broker.open().reduce((a, o) => a + o.price * o.size, 0);
      if (exposure > config.maxLiveExposureUsd) reason = `resting exposure $${exposure.toFixed(0)} > $${config.maxLiveExposureUsd}`;
    }
    if (!reason) return false;
    this.halted = reason;
    this.status = `HALTED: ${reason}`;
    log.error({ reason }, 'KILL SWITCH TRIPPED — cancelling all orders and standing down');
    const lb = this.broker as LiveBroker;
    if (typeof lb.panicCancelAll === 'function') void lb.panicCancelAll();
    return true;
  }

  private requote(): void {
    const win = this.win;
    if (!win || this.stopping) return;
    if (this.killCheck(win)) { this.broker.cancelAll(); return; }
    const t = Date.now() / 1000 - win.market.windowStart;
    if (t < config.quoteFromSec || t > config.quoteToSec) { this.broker.cancelAll(); return; }
    if (!this.book.isFresh()) return;

    const d = this.book.getDepth();
    // Near expiry the token pins to an extreme and ONE SIDE OF THE BOOK EMPTIES. Bailing
    // out here meant we stopped quoting entirely for the last stretch of most windows:
    // our last fill landed at a median 204s against the target's 265-289s, so we were
    // sitting out roughly the final third — and his final minute alone is ~10% of his
    // fills. A one-sided book is not a reason to stop making a market; it is a reason to
    // quote the side that exists, where there is no competition at all.
    const tick = win.market.tickSize;
    const bb = d.bestBid > 0 ? d.bestBid : Math.max(tick, d.bestAsk - tick);
    const ba = d.bestAsk > 0 ? d.bestAsk : Math.min(1 - tick, d.bestBid + tick);
    if (!(bb > 0) || !(ba > 0) || ba <= bb) return;

    const want = buildQuotes({
      bestBid: bb,
      bestAsk: ba,
      position: win.position,
      tickSize: win.market.tickSize,
      tSec: t,
    });

    // --- Requote with hysteresis: do NOT chase the touch. ---
    //
    // Cancelling every level the moment the desired price moves a tick pins us
    // permanently at the touch and throws away queue position on every requote. Measured
    // against his real tape, that produced 79.5% of our fills at the touch versus his
    // 39.5%, almost no "run over" fills (0.4% vs his 15.7%), and a third of his spread
    // capture — because an order that never rests never becomes the deep, high-capture
    // fill that pays for market making.
    //
    // So a resting order is left alone unless it would cross or has drifted out of
    // usable range; we only add the levels we are missing, nearest the touch first.
    const mid = (bb + ba) / 2;
    const step = Math.max(tick, (ba - bb) * config.ladderSpreadMult);
    const maxDist = config.maxQuoteDistTicks * Math.max(tick, step);

    for (const o of this.broker.open()) {
      const crosses =
        (o.side === 'BUY' && d.bestAsk > 0 && o.price >= d.bestAsk - 1e-9) ||
        (o.side === 'SELL' && d.bestBid > 0 && o.price <= d.bestBid + 1e-9);
      void 0;
      if (crosses || Math.abs(o.price - mid) > maxDist) this.broker.cancel(o.id);
    }

    const bySide: Record<'BUY' | 'SELL', typeof want> = { BUY: [], SELL: [] };
    for (const q of want) bySide[q.side].push(q);

    for (const side of ['BUY', 'SELL'] as const) {
      const cap = bySide[side].length;
      let live = this.broker.open().filter((o) => o.side === side);
      // Over cap (the taper tightened) — drop the furthest from mid, keeping the ones
      // closest to the money and their queue position.
      if (live.length > cap) {
        live.sort((a, b) => Math.abs(b.price - mid) - Math.abs(a.price - mid));
        for (const o of live.slice(0, live.length - cap)) this.broker.cancel(o.id);
        live = this.broker.open().filter((o) => o.side === side);
      }
      // Never offer more than we can deliver: minted pairs plus any long position.
      let sellBudget = side === 'SELL'
        ? Math.max(0, win.pairs + win.position) - live.reduce((a, o) => a + o.size, 0)
        : Infinity;

      const wanted = [...bySide[side]].sort(
        (a, b) => Math.abs(a.price - mid) - Math.abs(b.price - mid),
      );
      for (const q of wanted) {
        if (live.length >= cap) break;
        if (live.some((o) => Math.abs(o.price - q.price) < 1e-9)) continue;
        if (side === 'SELL') {
          if (sellBudget < q.size) continue;
          sellBudget -= q.size;
        }
        const placed = this.broker.place(q.side, q.price, q.size);
        if (placed) live.push(placed);
      }
    }
  }

  private onFill(f: Fill): void {
    const win = this.win;
    if (!win) return;
    const signed = f.side === 'BUY' ? 1 : -1;
    // --- fold this fill into the window aggregates (replaces per-fill storage) ---
    const a = win.acc;
    const posBefore = win.position;
    const isBuy = signed > 0 ? 1 : 0;
    a.n++; a.sPos += posBefore; a.sBuy += isBuy;
    a.sPosBuy += posBefore * isBuy; a.sPosSq += posBefore * posBefore;
    if (signed > 0) { a.bq += f.size; a.bc += f.price * f.size; }
    else { a.sq += f.size; a.sc += f.price * f.size; }
    a.edge += (signed > 0 ? f.mid - f.price : f.price - f.mid) * 100 * f.size;
    a.queue += f.queueAtPost; a.rest += f.restMs;
    const tb = Math.min(4, Math.max(0, Math.floor((f.ts / 1000 - win.market.windowStart) / 60)));
    a.timing[tb] = (a.timing[tb] ?? 0) + 1;
    win.position += signed * f.size;
    win.cash -= signed * f.price * f.size;
    win.turnover += f.price * f.size;
    win.maxLong = Math.max(win.maxLong, win.position);
    win.maxShort = Math.min(win.maxShort, win.position);
    win.fills.push(f);
    // Fill-level log — opt-in only; the aggregates above carry the analyses.
    if (config.logFills) this.append('fills.jsonl', {
      ts: f.ts,
      slug: win.market.slug,
      tSec: Math.round(f.ts / 1000 - win.market.windowStart),
      side: f.side,
      price: f.price,
      size: f.size,
      mid: f.mid,
      queueAtPost: +f.queueAtPost.toFixed(1),
      restMs: f.restMs,
      posAfter: +win.position.toFixed(3),
    });
    this.recentFills.unshift({ ...f, slug: win.market.slug });
    if (this.recentFills.length > 200) this.recentFills.length = 200;
    this.totals.fills++;
    this.totals.turnover += f.price * f.size;
  }

  /**
   * Settle: merge whatever pairs survive, redeem the rest against the real outcome.
   * Holding `pairs` minted of each token plus a traded position of `position` Up:
   *   Up held = pairs + position, Down held = pairs.
   * min(Up, Down) merges back at $1/pair; the remainder pays $1 if it is the winner.
   */
  private async settle(win: Win): Promise<void> {
    const upHeld = win.pairs + win.position;
    const downHeld = win.pairs;
    const mergeable = Math.max(0, Math.min(upHeld, downHeld));
    win.cash += mergeable;
    // LIVE: the pair must actually be burned back into collateral, and the winner claimed.
    // Skipping this would strand real capital in expired positions every single window.
    if (this.live && win.pairs > 0) {
      if (mergeable > 0) await this.live.ctf.merge(win.market.conditionId, mergeable);
    }

    const upLeft = upHeld - mergeable;
    const downLeft = downHeld - mergeable;

    const winner = await this.resolveWinner(win.market);
    let redeem = 0;
    if (winner === 'Up') redeem = Math.max(0, upLeft);
    else if (winner === 'Down') redeem = Math.max(0, downLeft);
    // Guard: selling more than we held would be a quoting bug — book it as a loss
    // rather than letting it silently manufacture cash.
    if (upLeft < -1e-6) redeem += upLeft;
    win.cash += redeem;
    // LIVE: claim the resolved side. Safe to call even with nothing owed.
    if (this.live && winner !== null && (upLeft > 0 || downLeft > 0)) {
      await this.live.ctf.redeem(win.market.conditionId);
    }

    const rebate = (win.turnover * config.rebateBpsOfNotional) / 10_000;
    // Gas is a real, fixed cost per window (split + merge + redeem), measured from the
    // target at ~0.31 POL/window. Fixed per window means it does NOT scale down with
    // size — at half his clip it eats ~22% of the edge, which sets a floor on viable size.
    const gas = config.realism ? config.gasPolPerWindow * config.polUsd : 0;
    win.cash -= gas;
    const r: WindowResult = {
      slug: win.market.slug,
      windowStart: win.market.windowStart,
      fills: win.fills.length,
      buyShares: win.fills.filter((f) => f.side === 'BUY').reduce((a, f) => a + f.size, 0),
      sellShares: win.fills.filter((f) => f.side === 'SELL').reduce((a, f) => a + f.size, 0),
      turnover: win.turnover,
      tradeCash: win.cash + win.splitCost - mergeable - redeem,
      splitCost: win.splitCost,
      mergeProceeds: mergeable,
      redeemProceeds: redeem,
      pnl: win.cash,
      gas,
      agg: {
        avgBuyPx: win.acc.bq ? +(win.acc.bc / win.acc.bq).toFixed(5) : 0,
        avgSellPx: win.acc.sq ? +(win.acc.sc / win.acc.sq).toFixed(5) : 0,
        timing: win.acc.timing,
        meanEdgeC: win.acc.bq + win.acc.sq ? +(win.acc.edge / (win.acc.bq + win.acc.sq)).toFixed(3) : 0,
        meanQueueAtPost: win.acc.n ? +(win.acc.queue / win.acc.n).toFixed(1) : 0,
        meanRestMs: win.acc.n ? Math.round(win.acc.rest / win.acc.n) : 0,
        sN: win.acc.n, sPos: +win.acc.sPos.toFixed(2), sBuy: win.acc.sBuy,
        sPosBuy: +win.acc.sPosBuy.toFixed(2), sPosSq: +win.acc.sPosSq.toFixed(2),
      },
      conditionId: win.market.conditionId,
      upLeft, downLeft,
      pnlExRedeem: win.cash - redeem,
      maxLong: win.maxLong,
      maxShort: win.maxShort,
      finalPos: win.position,
      winner,
      rebate,
    };
    this.results.push(r);
    if (this.results.length > 5000) this.results.shift();
    // Only count a window once the venue has told us who won. An unresolved window has
    // had its redemption leg skipped, so booking it would understate P&L by whatever was
    // left unredeemed — a small, silent, one-directional bias. Better to drop it.
    if (winner !== null) {
      this.dayPnl += r.pnl;
      this.totals.pnl += r.pnl;
      this.totals.rebate += rebate;
      this.totals.windows++;
      if (r.pnl > 0) this.totals.wins++;
    } else {
      this.totals.unresolved++;
    }

    log.info(
      {
        slug: r.slug, fills: r.fills, pnl: +r.pnl.toFixed(2), winner,
        pos: +r.finalPos.toFixed(1), turnover: +r.turnover.toFixed(0),
        cum: +this.totals.pnl.toFixed(2),
      },
      'window settled',
    );
    this.append('windows.jsonl', { ...r, ts: Date.now() });
  }

  /** Winner from the venue's own resolution — never inferred from a spot feed, which is
   *  how a previous bot booked phantom wins off provisional prices.
   *
   *  Resolution lands around T+390s (the target merges at T+387s and redeems at T+399s),
   *  and we start polling at T+300s, so the window has to cover at least ~2 minutes. Poll
   *  for 5 to leave room for a slow oracle rather than booking a phantom `null`. */
  private async resolveWinner(market: UpDownMarket): Promise<'Up' | 'Down' | null> {
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${config.clobApiUrl}/markets/${market.conditionId}`, {
          headers: { Accept: 'application/json', 'User-Agent': 'hound-mm-bot' },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const j = (await res.json()) as { tokens?: { token_id: string; outcome: string; winner?: boolean }[] };
          const w = (j.tokens ?? []).find((t) => t.winner === true);
          if (w) return w.outcome.toLowerCase() === config.outcome.toLowerCase() ? 'Up' : 'Down';
        }
      } catch { /* retry */ }
      await sleep(5000);
    }
    log.warn({ slug: market.slug }, 'winner unresolved — booked without redemption');
    return null;
  }

  private append(file: string, obj: unknown): void {
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      fs.appendFileSync(path.join(config.dataDir, file), JSON.stringify(obj) + '\n');
    } catch (err) {
      log.warn({ err, file }, 'append failed');
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
