# Polymarket market maket trading bot  @thehound

A market-making bot for Polymarket's BTC 5-minute Up/Down binary markets.

It quotes both sides of a short-dated binary book as a pure maker, earns the spread on
matched pairs, and manages the inventory it accumulates so that as little as possible is
still held when the market settles.

The bot was built by reverse-engineering a profitable on-chain market maker (`0xeb1f…`,
"thehound") from its trade history, then reproducing its measured quote distances, fill-side
ratios, and inventory behaviour.

> **Status: paper only.** Treat paper results as an upper bound, never as a forecast — see
> [Known limitations](#known-limitations) before risking money. Everything below describes a
> working system, not a profitable one.

---

## Table of contents

- [The market](#the-market)
- [Strategy](#strategy)
  - [Where the money comes from](#where-the-money-comes-from)
  - [Worked example: one matched pair](#worked-example-one-matched-pair)
  - [Everything is a bid](#everything-is-a-bid)
  - [The quote ladder](#the-quote-ladder)
  - [Inventory skew](#inventory-skew)
  - [The two-phase window](#the-two-phase-window)
  - [The residual problem](#the-residual-problem)
  - [Regime gate](#regime-gate)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Safety systems](#safety-systems)
- [Operational tooling](#operational-tooling)
- [Measured results](#measured-results)
- [Known limitations](#known-limitations)

---

## The market

Polymarket lists a fresh binary market every 5 minutes: *will BTC be higher or lower at the
end of this window than at the start?* Each market has two tokens, **Up** and **Down**.

The core identity that everything else rests on:

```
1 Up  +  1 Down  =  $1.00   guaranteed, whichever way the market resolves
```

The winning token redeems for $1.00, the loser for $0.00. So if you hold one of each, you
hold exactly a dollar, with no exposure to the outcome at all.

Fees are asymmetric and this drives the whole design:

| Order type | Fee |
|---|---|
| Maker (rests on the book) | **0** |
| Taker (crosses the spread) | `0.07 x p x (1-p)` — about **1.75c/share** at p = 0.50 |

Since 2026-08-07 these markets settle against a **Chainlink TWAP stream** (30s for 5-minute
markets), named per market in its description — not against a spot print.

---

## Strategy

### Where the money comes from

The bot is not predicting BTC. It has no directional view whatsoever.

It rests buy orders slightly below the market and sell orders slightly above it, on both
tokens, and profits when both sides fill. The profit on a completed round trip is the gap
between what it paid and what it received.

The single number that matters is **pair cost**:

```
pairCost = avgBuyPrice + (1 - avgSellPrice)
profit   = matchedPairs x (1 - pairCost)
```

If `pairCost` is 0.95, every matched pair earns 5c. If it's 0.99, every pair earns 1c — and
1c is less than the adverse selection a live maker actually pays, which makes calm markets a
guaranteed slow loss. This is why the [regime gate](#regime-gate) exists.

### Worked example: one matched pair

Suppose the Up token's book shows `bid 0.47 / ask 0.53`.

```
1. Bot rests a BUY of Up at 0.47.  Someone sells into it.
   -> holds 1 Up, paid $0.47

2. Bot rests a SELL of Up at 0.53.  Someone buys from it.
   -> holds 0 Up, received $0.53

   Round trip:  +$0.06 on $0.47 committed.  No fee — both sides were maker orders.
```

Now the version that goes wrong, and which the rest of the design exists to prevent:

```
1. Bot rests a BUY of Up at 0.47.  It fills.
   -> holds 1 Up, paid $0.47

2. BTC falls. Nobody wants Up any more. The sell at 0.53 never fills.
   The window ends. Down wins.

   -> the Up token redeems for $0.00.   Loss: -$0.47
```

**One unsold share can wipe out eight good round trips.** That asymmetry is the central
problem in this strategy, not the spread capture.

### Everything is a bid

Polymarket's exchange has a property that simplifies the implementation enormously: because
`Up + Down = $1`, selling Up at price `p` is economically identical to buying Down at `(1-p)`.

```
SELL 5 Up @ 0.53      ==      BUY 5 Down @ 0.47
```

In `USE_SPLIT=false` mode (the default), **every order the bot places on the wire is a bid.**
There is no minting, no `split`/`merge` against the CTF contract, and no gas beyond the
trades themselves.

The bot keeps its books in "Up terms" throughout — a positive position means long Up, a
negative position means long Down (equivalently, short Up). `liveBroker` translates to the
correct token at the wire.

One important consequence: a "sell" can be executed two ways, and they are **not** equivalent
for cash flow.

| Route | Mechanism | Cash effect |
|---|---|---|
| Sell inventory you hold | rest an ask on the Up book | **frees** capital |
| Bid the other leg | rest a bid on the Down book | **commits** capital |

Both close the position. The first recycles the same dollars all window; the second consumes
the per-market budget twice over. The bot prefers selling held inventory and falls back to
bidding the other leg only when it holds nothing to sell.

### The quote ladder

Each requote (every 250 ms) the bot builds a desired ladder and diffs it against what's
resting, cancelling and placing only the difference.

Three rules, all calibrated against the target's measured behaviour:

**1. Ladder depth.** `LADDER_LEVELS` clips of `CLIP_SHARES` shares per side, stepping away
from the touch one level at a time.

**2. Width scales with the book.** Level spacing tracks the prevailing spread rather than a
fixed number of cents — the target's mean distance from mid runs 1.81c on a 1c book but
5.81c on a 4c book.

**3. Asymmetric offsets.** The buy side sits *further* from the market than the sell side:

```
buy  price = reservation - step x BUY_OFFSET_MULT     (0.75 — further out)
sell price = reservation + step x SELL_OFFSET_MULT    (0.25 — closer in)
```

Selling is the binding constraint: only held inventory can be sold, ~61% of aggressive flow
lifts asks, and accumulating faster than you can offload just manufactures the residual risk
the whole design exists to avoid.

### Inventory skew

The ladder does not hang off the mid — it hangs off a **reservation price** shifted against
current inventory:

```
reservation = mid - SKEW_PRICE_PER_SHARE x position
```

Going long walks the bid away from the market while the ask stays pinned near the touch, so
the book naturally leans toward reducing whatever you're holding.

**Worked example** — `mid = 0.50`, `spread = 2c`, `CLIP_SHARES = 5`, `LADDER_LEVELS = 2`:

```
Flat (position 0), reservation = 0.500
    BUY  5 @ 0.485      SELL 5 @ 0.505
    BUY  5 @ 0.465      SELL 5 @ 0.525

Long 8 Up, reservation = 0.500 - 0.002 x 8 = 0.484
    BUY  5 @ 0.469      SELL 5 @ 0.489     <- whole ladder shifted down
    (buy side tapered to 1 level by the soft cap)   SELL 5 @ 0.509
```

Skew has two components, because a single mechanism cannot produce both observed signatures
at once:

- **A gentle price shift.** The target's top-of-ladder distance only moves from -0.58c when
  flat to -1.25c when long 12-20. A shift large enough to make the book one-sided on its own
  would put the bid ~5c away, and he would take no buy fills at high inventory — but 18.6%
  of his fills there are still buys. So the shift is small.
- **A level taper.** The one-sidedness comes from *withdrawing depth* on the adding side, not
  from pricing it into the weeds. Levels fall away as inventory approaches `SKEW_ONE_SIDED_AT`,
  with a floor of one level so the side is thinned, never fully removed.

### The two-phase window

The 300-second window is split:

```
0 - 170s     ACCUMULATE   quote both sides, build and recycle inventory
170s         buying stops  (BUY_UNTIL_SEC)
170 - 300s   OFFLOAD      sell only what is held; cross the book to clear the rest
```

The reasoning: only held inventory can be sold, and a maker ask fills on someone else's
schedule. Anything bought late has no runway to find a buyer and simply becomes a $1/share
coin flip at settlement. Stopping purchases early *guarantees* time to get flat rather than
hoping for it.

During the offload phase the bot never opens a fresh short — sell size is capped at inventory
actually held. Without that cap, the resting ladder keeps selling after the position reaches
zero, goes short, and rebuilds exactly the settlement risk the offload phase just paid to
remove.

### The residual problem

Whatever is still held at the bell stops being inventory and becomes a bet: it settles at
$1.00 or $0.00.

The bot attacks this three ways:

1. **Tightening tolerance.** Inventory limits ramp down from `SKEW_ONE_SIDED_AT` to
   `FLATTEN_FLOOR` as the window closes.
2. **A chasing ask.** Unsold inventory is re-priced every `SELL_REPRICE_AFTER_SEC` toward the
   market, floored at cost + `MIN_SELL_EDGE_CENTS`. Past
   `FLATTEN_FLOOR_BELOW_COST_FROM_SEC` the cost floor is dropped entirely — an unsold share
   at settlement is far worse than one sold at a small loss.
3. **A taker flatten.** From `FLATTEN_TAKER_FROM_SEC` the bot crosses the book to close what
   remains, paying ~1.75c/share plus spread to retire a ~50c/share coin flip.

**The taker flatten is honest about its own limits, and this is the most important thing to
understand about the strategy.** It frequently cannot execute:

```
holding the WINNING side  ->  book is deep    ->  exit works
holding the LOSING side   ->  book is EMPTY   ->  "no orders found to match with FAK order"
```

Nobody bids for a share about to be worth zero, and below $1 of order value the venue rejects
the order outright. So the exit is **selective**: it removes winners from your inventory and
leaves losers behind — not because the market is adversarial, but because the flatten quietly
succeeds on all the winners and only the losers survive to settlement.

A guaranteed exit does not exist on this venue. The only real control over residual risk is
**not accumulating the position in the first place** — smaller clips, fewer levels, earlier
cutoff.

### Regime gate

`MIN_RANGE_CENTS` (live default: 3) requires the mid to have moved at least N cents over the
last `RANGE_WINDOW_SEC` before the bot quotes at all.

At the touch, `pairCost = 1 - spread`. A 1c spread offers 1c per pair, which live adverse
selection (measured 2-3c) swallows whole. Calm windows are not low-profit; they are
*negative*. Observing the market is always free — only acting on it is gated.

---

## Architecture

```
                     Binance / Chainlink TWAP           Polymarket CLOB
                              |                          |          |
                              v                          v          v
                        markets.ts               bookFeed.ts   userFeed.ts
                    (window discovery,          (order book,    (our fills)
                     token ids, TWAP name)       REST + WS)
                              |                          |          |
                              +--------------+-----------+----------+
                                             v
                                        engine.ts
                          (window lifecycle, position, P&L, kill switches,
                           chain reconciliation, settlement)
                                             |
                              +--------------+--------------+
                              v                             v
                        quoting.ts                    paperBroker.ts
                    (ladder construction,          liveBroker.ts / liveClob.ts
                     skew, taper, caps)              (order placement, flatten)
                                                            |
                                                     chainPosition.ts / ctf.ts
                                                    (on-chain truth, redemption)
```

| Module | Responsibility |
|---|---|
| `engine.ts` | Window lifecycle, position and cash ledger, kill switches, settlement, reconciliation |
| `quoting.ts` | Pure function: book state + inventory -> desired ladder. No I/O, fully testable |
| `bookFeed.ts` | Order book. **REST-authoritative** (400ms poll) with WS for latency; WS depth is ignored while REST is healthy |
| `userFeed.ts` | Our fills, via the authenticated user WS. Subscribes by `conditionId`, extracts only our own `maker_orders[]` slice, dedupes on `tradeId:makerOrderId` |
| `liveBroker.ts` | Live order placement, cancel/replace diffing, inventory-aware sell routing, flatten |
| `paperBroker.ts` | Simulated fills with queue modelling, latency, and taker fees on flatten |
| `chainPosition.ts` | On-chain ERC1155 balances — the authority the engine reconciles against |
| `ctf.ts` | Split / merge / redeem via the relayer (`@polymarket/client`, signature type 3) |
| `server.ts` + `public/` | Live dashboard: P&L, fills, position, strategy scorecard |

**Why the book feed is REST-authoritative:** the market WS was observed silently lagging 6c
while its freshness check still reported healthy, and freezing for 10+ seconds without a
keepalive PING. Layering WS deltas onto REST snapshots produced crossed books (bid 0.38 /
ask 0.35), so REST is now the sole source of depth.

---

## Quick start

Requires Node 18+ and a `.env` (copy `.env.example`).

```bash
npm install
npm run typecheck
```

### Paper

```bash
./run.sh start            # PAPER, :8796, data/
./run.sh paper3           # PAPER, no-split variant, :8799, data-paper3/
./run.sh status
./run.sh stop
```

Dashboard at `http://localhost:8796`.

### Live preflight

Never arm live without these two steps:

```bash
npx tsx src/scripts/audit.ts     # invariant check — limits, settlement identity, venue rules
./run.sh probe                   # zero-risk live preflight; places nothing fillable
```

### Live

Live refuses to start without an explicit confirmation, so it can never be armed by a stray
restart, a shell-history recall, or a supervisor loop:

```bash
I_UNDERSTAND_THIS_IS_REAL_MONEY=yes ./run.sh live
./run.sh stop-live
```

Dashboard at `http://localhost:8797`. **This trades real money.**

`run.sh` is scoped by pidfile and verifies `/proc/<pid>/cwd` before killing anything — other
bots in this repo share the exact same `tsx src/index.ts` command line, so a broad
`pkill -f` would take them all down.

---

## Configuration

All settings are environment variables with defaults in `src/config.ts`, which carries the
full reasoning for each value. The ones that matter most:

### Strategy

| Variable | Default | Meaning |
|---|---|---|
| `ASSET` / `INTERVAL_MINUTES` | `btc` / `5` | Market series to trade |
| `USE_SPLIT` | `false` | `false` = every order is a bid, no minting |
| `CLIP_SHARES` | `6` | Shares per ladder level (venue minimum is 5) |
| `LADDER_LEVELS` | `2` | Levels per side. `LEVELS x CLIP` can fill at once |
| `LADDER_SPREAD_MULT` | `1.0` | Level spacing as a multiple of the book spread |
| `BUY_OFFSET_MULT` | `0.75` | How far out the buy side sits |
| `SELL_OFFSET_MULT` | `0.25` | How far out the sell side sits |
| `SKEW_PRICE_PER_SHARE` | `0.002` | Reservation shift per share of inventory |
| `SKEW_ONE_SIDED_AT` | `8` | Inventory at which the adding side is fully tapered |
| `MIN_RANGE_CENTS` | `0` (live: `3`) | Minimum recent mid movement before quoting |

### Window timing

| Variable | Default | Meaning |
|---|---|---|
| `QUOTE_FROM_SEC` / `QUOTE_TO_SEC` | `0` / `300` | Quoting window |
| `BUY_UNTIL_SEC` | `170` | Buying stops; offload phase begins |
| `FLATTEN_FROM_SEC` | `170` | Flattening begins |
| `FLATTEN_TAKER_FROM_SEC` | `170` | Crossing begins (equal = no maker grace period) |
| `FLATTEN_COOLDOWN_SEC` | `8` | Minimum gap between crossings |
| `FLATTEN_FLOOR_BELOW_COST_FROM_SEC` | `270` | Ask may price below cost basis after this |
| `SELL_REPRICE_AFTER_SEC` | `20` | Chase interval for unsold inventory |

### Risk

| Variable | Default | Meaning |
|---|---|---|
| `MAX_POSITION_SOFT` / `_HARD` | `2` / `5` | Strategy inventory limits |
| `MAX_LIVE_POSITION` | `12` | Safety halt threshold |
| `MAX_WINDOW_LOSS_USD` | `8` | Window-level halt |
| `MAX_DAILY_LOSS_USD` | `25` | Session halt, and the equity drawdown cap |
| `MAX_SPEND_PER_MARKET_USD` | `75` | Hard capital ceiling per window |
| `RECONCILE_QUIET_SEC` | `20` | Quiet period before an on-chain balance is believed |

> **Sizing interacts with the safety cap.** `LADDER_LEVELS x CLIP_SHARES` shares can fill in a
> single sweep before the bot can cancel. With `2 x 5 = 10`, a position starting at +3 can
> reach 13 and trip a `MAX_LIVE_POSITION` of 12 through no malfunction at all. Either raise
> the cap to reflect true maximum exposure, or reduce `LADDER_LEVELS` — the latter also
> halves the residual you can be left holding.

---

## Safety systems

**Two-tier kill switch.** Window-level breaches (position, window loss, exposure) halt the
current window and resume at the next one. Session-level breaches (daily loss, equity
drawdown) stand the bot down entirely.

**The halt flattens on its way out.** Standing down used to cancel every order and stop,
which pins whatever is held and carries it into settlement. The window that trips the kill
switch is the one holding the most risk, so cancelling its orders removed the only mechanism
still reducing that risk. Flattening only ever *reduces* exposure, so it runs after a halt.

**Equity drawdown requires two readings.** Equity is cash plus tokens gathered over several
RPC calls; mid-settlement the tokens are burned while the payout has not landed, so a reading
in that gap reports a hole that does not exist. A real drawdown survives to the next reading;
a settlement artifact does not.

**Persistence across restarts.** Daily P&L (`daypnl.json`) and the equity baseline
(`equity-baseline.json`) are written to disk. Held in memory, every restart handed the bot a
fresh $25 of budget.

**Chain reconciliation with a quiet period.** On-chain balances are authoritative but they
lag — an ERC1155 balance only changes once a trade *settles*, seconds after the engine books
the fill. The reconciler refuses to read while a flatten is in flight or within
`RECONCILE_QUIET_SEC` of any fill, requires the same-sign disagreement twice, and applies the
result as a **delta** so fills that landed mid-RPC survive the correction.

**Startup guard.** The bot refuses to start when `CLIP_SHARES < MIN_ORDER_SIZE`, since every
order would be rejected by the venue.

**Venue rules enforced before sending.** Marketable orders need price in `0.01-0.99`, value
`>= $1`, and at most 2dp on dollars / 4dp on shares. Size is floored to held quantity, never
rounded up, and the bot **never pads size to reach the $1 minimum** — padding replaces a
small residual with a larger opposite one.

---

## Operational tooling

| Script | Purpose |
|---|---|
| `src/scripts/audit.ts` | Pre-arm invariant check: limit ordering, settlement identity, the four flatten venue rules, persistence, regime gate |
| `src/scripts/probe.ts` | Zero-risk live preflight. Places nothing fillable; verifies auth, signing, and venue acceptance |
| `src/scripts/sweep.ts` | Scans recent windows for unredeemed tokens and redeems them, without arming trading |
| `src/scripts/compareLivePaper.ts` | Side-by-side live vs paper with issue detection |
| `src/scripts/validate.ts` | Replays recorded windows against the quoting logic |
| `src/scripts/skewcheck.ts` | Measures realised inventory skew against the target's |

Per-window results are appended to `<DATA_DIR>/windows.jsonl` — one JSON record per window
with fills, turnover, `finalPos`, `pnlExRedeem`, `redeemProceeds`, `winner`, and an `agg`
block of quote statistics.

> **Reading `windows.jsonl` correctly:** a window whose winner is not yet known is written
> provisionally and **rewritten** once resolved, so the same `slug` can appear twice. Keep the
> last record per slug. And `pnlExRedeem` excludes the value of inventory still held, so it is
> negative by construction for any window ending long — it is a cash-flow figure, not
> "trading profit".

---

## Measured results

Paper only. Reported honestly, because the numbers are the point.

| Configuration | Windows | P&L / window |
|---|---|---|
| No-split, maker-only exit | 67 | **+$3.05** |
| No-split, taker flatten from 170s | 12 | **+$0.31** |

The taker flatten costs ~90% of paper's edge, for two measured reasons: the bot goes silent
after 180s once inventory is cleared (0% of fills land in the last two minutes), and crossing
the spread raises `pairCost` from 0.9535 to 0.9956 — collapsing edge per pair from 4.65c to
0.44c.

## Known limitations

1. **No demonstrated edge at live fill rates.** Paper fills whenever the price touches a
   quote; a real book fills only when someone chooses to trade against you, behind everyone
   already in the queue. Queue position is the binding constraint. Treat paper results as an
   upper bound, never as a forecast.
2. **The exit cannot be guaranteed.** Losing inventory is unsellable at any price because the
   book empties. No amount of repricing, chasing, or fee-paying changes this.
3. **Reporting understates losses.** Flatten cost and churn do not reach the window ledger,
   so `cumPnl` reads better than the wallet does. Trust the on-chain equity figure, not
   `cumPnl`.
4. **Winner resolution sometimes fails.** Gamma `outcomePrices` is the primary source with the
   CLOB as backstop, but windows still settle as `winner: null` and are booked without their
   redemption leg. `reconcile()` retries every 60s.
5. **Redeem calls frequently error** with "No market found for condition". These are benign —
   the position resolves to cash on its own — but they make the logs noisy.
6. **Single asset / interval.** Only one market series per process. Running BTC and ETH means
   two processes with separate ports and data directories.

---

## Development

```bash
npm run typecheck                  # tsc --noEmit — must be clean before any run
npx tsx src/scripts/audit.ts       # invariants — must pass before arming live
```

`src/config.ts` is the design document. Nearly every constant carries a comment explaining
what was measured, what was tried, and what broke — including the live incidents that
produced each guard. Read it before changing a value.
