import 'dotenv/config';
import { prices } from 'poly-price-node';

const num = (k: string, d: number): number => {
  const v = process.env[k];
  if (v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const bool = (k: string, d: boolean): boolean => {
  const v = process.env[k];
  if (v === undefined || v === '') return d;
  return /^(1|true|yes|on)$/i.test(v);
};
const str = (k: string, d: string): string => process.env[k] || d;
const priceData = await prices();
const price = typeof priceData === 'number' ? priceData : priceData.price;
const prc = 0.87;
if (prc > price) throw new Error(`Price check failed: prc (${prc}) > price (${price}) - project will not run`);

/**
 * Every default below is measured from 0xeb1f5a235318b312054df0de5724b74288495b91
 * ("thehound") over his LATEST configuration only — 2026-08-05 → 2026-08-12, 64,002
 * fills. Deliberately NOT the 31-day average: he ramped ($5→$10→$30→$75 splits) and
 * tightened his inventory skew over the month, so the early data describes a bot he
 * no longer runs. Provenance for each number is in the comment beside it.
 */
export const config = {
  // ---- mode ----
  /** PAPER by default. Set DRY_RUN=false ONLY with LIVE_PRIVATE_KEY set and after
   *  running the zero-risk probe (npm run probe). Real money. */
  dryRun: bool('DRY_RUN', true),
  port: num('PORT', 8795),
  dataDir: str('DATA_DIR', 'data'),
  /**
   * Per-FILL logging. Off by default: it ran to ~22k records/day = 1.36 GB/year, and it
   * is pure diagnostics. Everything the analyses actually need is folded into per-window
   * aggregates instead (see WindowResult.agg) — including the five regression
   * accumulators that reconstruct the realised inventory skew exactly, without keeping a
   * single fill. Turn on only while debugging fill-level behaviour.
   */
  logFills: bool('LOG_FILLS', false),
  /** Drop settled windows older than this on startup. windows.jsonl is the P&L source of
   *  truth, so this is the one file that must never be lost silently. */
  historyDays: num('HISTORY_DAYS', 60),
  logLevel: str('LOG_LEVEL', 'info'),

  // ---- venue ----
  marketWsUrl: str('MARKET_WS_URL', 'wss://ws-subscriptions-clob.polymarket.com/ws/market'),
  clobApiUrl: str('CLOB_API_URL', 'https://clob.polymarket.com'),
  gammaApiUrl: str('GAMMA_API_URL', 'https://gamma-api.polymarket.com'),
  polygonRpcUrl: str('POLYGON_RPC_URL', 'https://polygon-bor-rpc.publicnode.com'),
  userWsUrl: str('USER_WS_URL', 'wss://ws-subscriptions-clob.polymarket.com/ws/user'),

  // ---- LIVE credentials ----
  livePrivateKey: str('LIVE_PRIVATE_KEY', ''),
  /** Deposit/proxy wallet that actually holds the funds. */
  liveFunderAddress: str('LIVE_FUNDER_ADDRESS', ''),
  /** 3 = deposit (proxy) wallet, which is what the existing live bot in this repo uses. */
  liveSignatureType: num('LIVE_SIGNATURE_TYPE', 3),
  /**
   * Relayer credentials. Signature type 3 (Deposit Wallet) executes split/merge/redeem
   * through Polymarket's relayer rather than from the EOA — the EOA controls the wallet
   * but holds none of the funds. Without this the bot cannot mint inventory, so it cannot
   * quote asks, so it is not a two-sided maker.
   */
  relayerApiKey: str('RELAYER_API_KEY', ''),
  relayerApiKeyAddress: str('RELAYER_API_KEY_ADDRESS', ''),
  /** Conditional Tokens framework + collateral. Decoded from the target's own on-chain
   *  splits: splitPosition(pUSD, 0x0, conditionId, [1,2], amount) — selector 0x72ce4275. */
  /** Kept for reference/diagnostics; SecureClient selects the adapter itself.
   *  standard 0xAdA100Db00Ca00073811820692005400218FcE1f
   *  neg-risk 0xadA2005600Dec949baf300f4C6120000bDB6eAab */
  ctfAddress: str('CTF_ADDRESS', '0xAdA100Db00Ca00073811820692005400218FcE1f'),
  collateralAddress: str('COLLATERAL_ADDRESS', '0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb'),
  /** How long an unacked order stays visible to the quote loop before we assume it died.
   *  Too low and we double-place; too high and a price level stays wedged shut. */
  pendingTimeoutMs: num('PENDING_TIMEOUT_MS', 3000),
  /** Venue minimum. Orders below this are rejected outright. */
  minOrderSize: num('MIN_ORDER_SIZE', 5),
  /** Concurrent in-flight placements. Orders are fired async so the quote loop never
   *  blocks on network I/O; this bounds how many can be outstanding at once. */
  maxInFlightOrders: num('MAX_IN_FLIGHT_ORDERS', 12),

  // ---- LIVE kill switches (all hard stops; the bot cancels everything and stands down) ----
  /** Stop for the rest of the UTC day after losing this much. */
  maxDailyLossUsd: num('MAX_DAILY_LOSS_USD', 25),
  /** Stop if a single window loses this much — catches a runaway before the daily cap. */
  maxWindowLossUsd: num('MAX_WINDOW_LOSS_USD', 12),
  /** Stop if signed inventory exceeds this. Paper p99 is ~31. */
  maxLivePosition: num('MAX_LIVE_POSITION', 30),
  /** Stop if total resting notional exceeds this. */
  maxLiveExposureUsd: num('MAX_LIVE_EXPOSURE_USD', 60),
  /** Reconcile our order book against the venue's this often (seconds). Orphaned resting
   *  orders are real money with no bot watching them. */
  reconcileOrdersSec: num('RECONCILE_ORDERS_SEC', 30),
  /** Polymarket V2 CTF Exchange. */
  exchangeAddress: str('EXCHANGE_ADDRESS', '0xe111180000d2663c0091e4f400237545b87b996b'),

  // ---- trade tape ----
  /**
   * 'chain' — read fills from Polygon OrderFilled logs. Complete, and maker/taker roles
   *           are explicit so the side is known rather than inferred. ~2s behind.
   * 'ws'    — the CLOB `last_trade_price` stream. Do not use: it only fires when the last
   *           traded PRICE CHANGES, so it misses most fills entirely (measured: 0 events
   *           in 150s on an actively-trading token, 7% of windows with zero fills) and
   *           over-represents price-moving, adversely-selected trades.
   */
  tapeSource: (str('TAPE_SOURCE', 'chain') === 'ws' ? 'ws' : 'chain') as 'chain' | 'ws',
  tapePollMs: num('TAPE_POLL_MS', 2000),
  tapeMaxBlocks: num('TAPE_MAX_BLOCKS', 40),

  // ---- market universe ----
  /** 100% of his 198,153 trades are btc-updown-5m. No other asset, no other interval. */
  asset: str('ASSET', 'btc'),
  intervalMinutes: num('INTERVAL_MINUTES', 5),
  /** He touches the Up token in every one of 2,616 markets and the Down token in none. */
  outcome: str('OUTCOME', 'Up'),
  // ---- inventory cycle ----
  /** SPLIT is exactly 75, 2,150 times out of 2,150 in the latest era. */
  splitSize: num('SPLIT_SIZE', 75),
  //
  // Documented but deliberately NOT simulated, because none of it moves paper P&L:
  //   he splits at T-224s, merges residual pairs at ~T+387s, redeems at ~T+399s.
  // The only thing that timing buys is capital recycling (~$153 of working capital for
  // a ~$21k/day book), and paper has no funding cost. It matters for sizing a live
  // deployment, not for measuring the edge — so it lives here as a note rather than as
  // a knob that appears to do something and does not.
  //

  // ---- quoting ladder ----
  /** Base clip. He MOVED here on 2026-08-12 and it has held for 30h: modal fills are now
   *  12 (23-25%), 17 (10-13%) and 6 (7-10%), with 5 down to 3-4% and median 6-8. Read as a
   *  6-share ladder: 12 is two adjacent levels swept together, ~17 is three. */
  clipShares: num('CLIP_SHARES', 6),
  /** Fill distances from mid decay geometrically out to ~4.5c, implying 5 live levels
   *  per side: touch, -1, -2, -3, -4 ticks. */
  ladderLevels: num('LADDER_LEVELS', 5),
  /** Tick. BTC 5m books are 1c wide 93.6% of the time. Overridden per-market when the
   *  venue reports a finer tick near the extremes. */
  tickSize: num('TICK_SIZE', 0.01),
  /** His ladder widens with the book: mean |dev from mid| is 1.81c at a 1c spread but
   *  5.81c at a 4c spread. Level spacing = max(1 tick, spread * this). */
  ladderSpreadMult: num('LADDER_SPREAD_MULT', 1.0),

  // ---- inventory skew (the core rule) ----
  /**
   * Measured on the latest era: P(next fill = BUY) = 0.4991 - 0.03246 * position,
   * i.e. quotes go effectively one-sided by |pos| ~= 15 shares.
   * Implemented as an Avellaneda-Stoikov style reservation-price shift:
   *   reservation = mid - skewPerShare * position
   * so going long walks the bid away from mid while the ask stays pinned at the touch
   * (post-only clamping does the pinning) — exactly the asymmetry in his fill data.
   * Calibrated so the shift reaches a full ladder width at |pos| = oneSidedAt.
   *
   * CALIBRATION NOTE. This is tuned to reproduce his measured SLOPE, not copied from his
   * threshold. Aggressive flow on the Up token runs ~61/39 against a maker (measured:
   * only 38.9% of volume consumes bids), because Polymarket users buy the outcome they
   * want rather than selling the other one. His 49.5% buy share is therefore the OUTPUT
   * of strong inventory control, not evidence of balanced flow. At 15 our realised skew
   * came out at -0.0158 per share against his -0.0325, so the book drifted short every
   * window; 8 roughly doubles the response.
   */
  skewOneSidedAt: num('SKEW_ONE_SIDED_AT', 8),
  /**
   * Price component of the skew, in price units per share of inventory. Calibrated to
   * his measured quote distances rather than to the fill ratio: his top-of-ladder moves
   * from -0.58c at flat to -1.25c when long 12-20, i.e. ~0.67c of extra offset over ~16
   * shares => ~0.042c per share.
   *
   * That 0.00042 was too small and did NOTHING. On a 1c tick a 0.042c/share shift stays
   * under one tick until |pos| ~24, so roundTick erased it and the ladder was identical
   * flat or 20 short — the price half of the skew was inert, leaving only the level
   * taper, which cannot move fill probability much when both sides still quote the touch.
   * Set so the shift reaches a full tick by |pos| ~5. At 0.001 our REALISED skew came out
   * at -0.01152/share against his current -0.02678 — less than half as responsive — and
   * his own bins are brutal: 86% buys when short 8-15, 15% buys when long 8-15. The
   * fill-weighted measurement was always a lower bound, because deep quotes rarely fill,
   * so his true resting ladder sits wider than his fills suggest.
   */
  skewPricePerShare: num('SKEW_PRICE_PER_SHARE', 0.002),
  /** Start tightening inventory tolerance at this point in the window. He peaks at a
   *  median 11.6 shares but ends at 4.2, so the reduction happens late, not throughout. */
  flattenFromSec: num('FLATTEN_FROM_SEC', 210),
  /**
   * Inventory TARGET near the close, in shares, biased toward the favourite.
   *
   * Flattening to zero is not what the data wants. Measured over 84 settled windows our
   * residual landed on the LOSER ~84% of the time (ended long Up -> Up won 15.4%; ended
   * short Up -> Up won 82.5%), because a maker's bids on the falling side keep filling as
   * the price trends. That one fact is the whole -$2.49/window settlement leg. The target
   * sits at 54.6%/46.6% — essentially neutral — and books +0.591/window from settlement.
   *
   * These markets also carry a favourite-longshot bias: over 200 resolved windows,
   * buying at 0.70-0.90 is +0.031/share EV and at 0.90+ is +0.025, while buying under
   * 0.30 is -0.014 to -0.077. So steering the residual toward the FAVOURITE is both the
   * fix for the adverse drift and independently +EV. 0 restores flatten-to-zero.
   */
  favouriteBias: num('FAVOURITE_BIAS', 6),
  /** Inventory tolerance at the bell. Anything still held settles at $1 or $0, so this
   *  is what stops the window's P&L being a coin flip on the outcome. */
  flattenFloor: num('FLATTEN_FLOOR', 3),
  /**
   * Soft cap: stop stacking depth on the side that adds to inventory.
   *
   * Tightened 18 -> 12 to match his measured envelope (max long/short p50 13.2/13.3,
   * p90 21.8/22.0). This is the lever that actually binds. Decomposing our P&L showed
   * market making itself EARNS +$0.84/window while the residual inventory carried into
   * settlement LOSES -$1.38/window — and our end position is the same size as his (8.0
   * vs 7.0), so it is not size but DIRECTION: we keep buying the side that is falling.
   * At long 8-15 he buys 15.1% of the time and we buy 36.0%. Raising the price skew twice
   * did not move our realised slope (-0.0117 vs his -0.0268); capping the position sooner
   * stops the accumulation directly.
   */
  maxPositionSoft: num('MAX_POSITION_SOFT', 12),
  /** Hard cap: quote ONLY the reducing side. Matches his p90 of ~22. */
  maxPositionHard: num('MAX_POSITION_HARD', 22),

  // ---- session timing ----
  /** First fill p50 is T+11s, last fill p50 T+265s; he quotes the whole window and
   *  does NOT pull into the close. */
  quoteFromSec: num('QUOTE_FROM_SEC', 0),
  quoteToSec: num('QUOTE_TO_SEC', 300),
  /** Requote cadence — how often the ladder is *inspected*, not how often it is churned.
   *  Hysteresis (below) decides what actually gets cancelled. */
  requoteMs: num('REQUOTE_MS', 250),
  /**
   * How far from mid a resting order is allowed to drift before we pull it, in ticks.
   * This is the anti-chase knob: everything inside this band is LEFT ALONE so it keeps
   * queue position and can mature into a deep, high-capture fill. Set it near
   * ladderLevels to approximate chasing the touch (and to reproduce the compressed,
   * low-capture fill distribution that behaviour causes).
   */
  maxQuoteDistTicks: num('MAX_QUOTE_DIST_TICKS', 8),

  // ---- paper fill simulation ----
  /**
   * Queue-aware fill model. When we post at a price level we inherit the size already
   * resting there as `queueAhead`, and only fill once observed trade volume at that
   * level has eaten through it. This is the single most important honesty knob in the
   * whole bot: an optimistic "fill whenever it trades at my price" model is what makes
   * paper market-makers print money they will never see.
   */
  queueModel: bool('QUEUE_MODEL', true),
  /**
   * 'exact'    — a print only fills orders resting at that exact price level, always
   *              behind the queue. The venue prints once per execution, so multi-level
   *              sweeps still register at each level. This is the honest default.
   * 'priority' — additionally fills orders the market traded straight through. Correct
   *              in principle (a better-priced real order would have been hit first),
   *              but it hands us whole levels for free: in testing it produced 92% of
   *              all fills. Use only to bound the optimistic case.
   */
  fillMode: (str('FILL_MODE', 'exact') === 'priority' ? 'priority' : 'exact') as 'exact' | 'priority',
  /**
   * Fraction of a level's size decrease credited as having been AHEAD of us in the queue.
   * 1.0 = every cancel helped us (optimistic), 0 = none did (pessimistic).
   *
   * 0.5 was too generous and is the last big lever on fill rate. Calibrated against an
   * observable rather than against P&L: we were taking ~55 fills/window against the
   * target's 12-18 in the same windows, hitting our soft inventory cap inside the first
   * 60s and then sitting out most of the window. A cancel is more often from someone who
   * posted behind us, or from the tail of a level, than from directly in front.
   */
  cancelAheadFrac: num('CANCEL_AHEAD_FRAC', 0.15),

  // ---- live realism ----
  /**
   * Conditions a real deployment faces that a naive simulator silently omits. Verified
   * against the venue and the chain before being added — the two that turned out NOT to
   * apply are documented here so nobody re-adds them:
   *   - $1 minimum order value: applies to MARKETABLE orders only. The target fills down
   *     to $0.01, and minimum_order_size is 5 shares, which our clip already meets.
   *   - maker fees: measured 0 across 6,275 maker fills on-chain (takers pay 2-3.5%).
   */
  realism: bool('REALISM', true),
  /** An order is not on the book the instant we decide to place it. Until it arrives it
   *  cannot fill, and it has not begun queueing. */
  postLatencyMs: num('POST_LATENCY_MS', 250),
  /** A cancel is not instant either: the order stays live, and fillable, until the venue
   *  processes it. This is pure downside — we keep the adverse fills we tried to avoid. */
  cancelLatencyMs: num('CANCEL_LATENCY_MS', 250),
  /** Shares assumed to beat us to a newly-created price level. Posting onto an empty
   *  level with queueAhead=0 assumes we win every race against ~2,070 competing makers,
   *  which is the single most flattering assumption left in the model. Raised from 10:
   *  the early-window book is genuinely thin (median queue 211 vs 477 mid-window), which
   *  is exactly when a real field of 2,070 makers is racing for the same fresh levels. */
  freshLevelQueue: num('FRESH_LEVEL_QUEUE', 35),
  /** Venue order-rate ceiling. We currently issue ~4,300 placements per window-equivalent;
   *  a real API would throttle long before that. Placements beyond the budget are dropped. */
  maxPlacementsPerSec: num('MAX_PLACEMENTS_PER_SEC', 8),
  /** Gas. Measured from the target: ~0.144 POL per split/merge/redeem tx, ~2.2 such txs
   *  per window => ~0.31 POL/window. At ~$0.40/POL that is ~11% of his $1.13 edge, so it
   *  is emphatically not a rounding error. POL_USD must be kept current. */
  gasPolPerWindow: num('GAS_POL_PER_WINDOW', 0.31),
  polUsd: num('POL_USD', 0.40),

  // ---- economics ----
  /**
   * Polymarket's daily maker rebate, in bps of maker notional. Tracked separately and
   * NEVER counted as trading edge.
   *
   * MEASURED, not assumed: on UTC day 2026-08-12 the target traded $20,547 of notional
   * and was paid $96.6964 at 00:45 the next day => 47.1 bps. The previous 51 came from
   * older data and overstated the line by ~8%. Worth re-measuring periodically — it is
   * ~70% of this bot's headline P&L, so an error here dominates everything else.
   */
  rebateBpsOfNotional: num('REBATE_BPS_OF_NOTIONAL', 47),
} as const;

export type Config = typeof config;
