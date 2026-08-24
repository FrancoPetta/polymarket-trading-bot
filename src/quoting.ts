import { config } from './config.js';

export interface QuoteLevel { side: 'BUY' | 'SELL'; price: number; size: number }

export interface QuoteInput {
  bestBid: number;
  bestAsk: number;
  /** Signed inventory in the quoted token. Positive = long. */
  position: number;
  tickSize: number;
  /** Seconds elapsed in the window, for the end-of-window flatten. */
  tSec: number;
}

/**
 * Inventory tolerance, tightened as the window runs out.
 *
 * Whatever position you are still holding at the bell stops being inventory and becomes
 * a bet on the outcome: it settles at $1 or $0. The target peaks at a median 11.6 shares
 * mid-window but ENDS at a median 4.2, so he is actively flattening rather than letting
 * the skew coast. Without this the replica ended windows at a median |position| of 20.8,
 * and its P&L was decided entirely by which way the market resolved — every window
 * short-into-Up lost $12-15, every short-into-Down won $10-13. That is a coin flip
 * wearing a market maker's clothes, and it swamped the spread capture completely.
 */
export function inventoryToleranceAt(tSec: number): number {
  const from = config.flattenFromSec;
  const end = config.quoteToSec;
  const full = config.skewOneSidedAt;
  const floor = config.flattenFloor;
  if (tSec <= from || end <= from) return full;
  const k = Math.min(1, (tSec - from) / (end - from));
  return Math.max(floor, full + (floor - full) * k);
}

/**
 * Build the desired resting ladder.
 *
 * Three rules, all measured off the target's latest configuration:
 *
 *  1. LADDER — 5 clips of 5 shares per side, starting at the touch and stepping back
 *     one level at a time. His fill distances from mid decay geometrically out to
 *     ~4.5c, which is what a 5-level ladder produces once you weight by fill
 *     probability.
 *
 *  2. WIDTH SCALES WITH THE BOOK — level spacing tracks the prevailing spread rather
 *     than a fixed number of cents. His mean |distance from mid| runs 1.81c on a 1c
 *     book but 5.81c on a 4c book.
 *
 *  3. INVENTORY SKEW — the whole ladder hangs off a reservation price shifted against
 *     inventory, `r = mid - k*position`, with k set so the shift equals a full ladder
 *     width at |position| = skewOneSidedAt. Going long therefore walks the bid away
 *     from the market while the ask stays pinned at the touch by the post-only clamp,
 *     which is precisely the asymmetry in his fills (bid -0.58c flat vs -1.25c when
 *     long 12-20; ask parked at +0.5c throughout).
 */
export function buildQuotes(inp: QuoteInput): QuoteLevel[] {
  const { bestBid, bestAsk, position, tickSize, tSec } = inp;
  if (!(bestBid > 0) || !(bestAsk > 0) || bestAsk <= bestBid) return [];

  const mid = (bestBid + bestAsk) / 2;
  const spread = bestAsk - bestBid;
  const step = Math.max(tickSize, spread * config.ladderSpreadMult);
  const levels = Math.max(1, Math.floor(config.ladderLevels));

  // Inventory skew has TWO components, because his data shows two distinct signatures
  // that a single mechanism cannot produce at once:
  //
  //  (a) a GENTLE price shift. His top-of-ladder distance from mid only moves from
  //      -0.58c flat to -1.25c when long 12-20, while the ask stays pinned near +0.5c.
  //      A shift big enough to make the book one-sided on its own would put the bid ~5c
  //      away, and he would then take essentially no buy fills at high inventory — but
  //      18.6% of his fills there are still buys. So the shift is small.
  //
  //  (b) a LEVEL TAPER. The one-sidedness in P(buy) = 0.4991 - 0.03246*pos comes from
  //      withdrawing depth on the side that would add to inventory, not from pricing it
  //      into the weeds. Levels on the adding side fall away to zero as |position|
  //      approaches skewOneSidedAt.
  //
  // Together these reproduce both his quote distances and his fill-side ratio.
  // Steer the residual toward the FAVOURITE rather than toward zero. As the window runs
  // out we increasingly want to be holding the side the market thinks is winning, because
  // (a) our residual was otherwise landing on the loser ~84% of the time, and (b) the
  // favourite is underpriced in these markets. Before flattenFromSec the target is 0 and
  // this is a pure two-sided quote; after it, the target ramps to favouriteBias.
  const ramp = config.quoteToSec > config.flattenFromSec
    ? Math.max(0, Math.min(1, (tSec - config.flattenFromSec) / (config.quoteToSec - config.flattenFromSec)))
    : 0;
  const lean = Math.max(-1, Math.min(1, (mid - 0.5) * 2));
  const targetPos = config.favouriteBias * lean * ramp;
  // Everything downstream reasons about distance from the TARGET, not from flat.
  const effPos = position - targetPos;

  const reservation = mid - config.skewPricePerShare * effPos;

  const out: QuoteLevel[] = [];
  // Everything below scales with the time-decayed tolerance so the book is driven flat
  // into the close rather than settling a directional position.
  const tol = inventoryToleranceAt(tSec);
  const shrink = tol / Math.max(1e-9, config.skewOneSidedAt);
  const hard = Math.max(config.flattenFloor, config.maxPositionHard * shrink);
  const soft = Math.max(config.flattenFloor * 0.6, config.maxPositionSoft * shrink);

  // Floor of 1: even at high inventory he keeps a token quote on the adding side —
  // 18.6% of his fills while long 12-20 are still buys — so the side is thinned, never
  // withdrawn. Only the hard cap removes it entirely.
  const taper = (adding: number): number => {
    if (adding <= 0) return levels;
    const frac = 1 - adding / Math.max(1e-9, tol);
    return Math.max(1, Math.min(levels, Math.round(levels * frac)));
  };

  // Hard cap: quote only the side that reduces inventory.
  const allowBuy = effPos < hard;
  const allowSell = effPos > -hard;
  // Buying adds when we are already long; selling adds when we are already short.
  let buyLevels = taper(effPos);
  let sellLevels = taper(-effPos);
  // Soft cap: at most one clip left on the adding side.
  if (effPos >= soft) buyLevels = Math.min(buyLevels, 1);
  if (effPos <= -soft) sellLevels = Math.min(sellLevels, 1);
  // Always keep the reducing side fully stacked.
  if (effPos > 0) sellLevels = levels;
  if (effPos < 0) buyLevels = levels;

  // Anchor each side at its most aggressive allowed price, then step OUTWARD from
  // there. Clamping every level independently would collapse the whole ladder onto the
  // touch whenever the skew pushes it past the far side — which is exactly what happens
  // to the ask once inventory goes long.
  if (allowBuy) {
    let top = roundTick(reservation - step * 0.5, tickSize);
    if (bestAsk > 0 && top >= bestAsk - 1e-9) top = roundTick(bestAsk - tickSize, tickSize);
    for (let i = 0; i < buyLevels; i++) {
      const p = roundTick(top - step * i, tickSize);
      if (p <= 0) break;
      out.push({ side: 'BUY', price: p, size: config.clipShares });
    }
  }
  if (allowSell) {
    let top = roundTick(reservation + step * 0.5, tickSize);
    if (bestBid > 0 && top <= bestBid + 1e-9) top = roundTick(bestBid + tickSize, tickSize);
    for (let i = 0; i < sellLevels; i++) {
      const p = roundTick(top + step * i, tickSize);
      if (p >= 1) break;
      out.push({ side: 'SELL', price: p, size: config.clipShares });
    }
  }

  // Collapse duplicates created by the post-only clamps.
  const seen = new Set<string>();
  return out.filter((q) => {
    const key = `${q.side}:${q.price.toFixed(4)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function roundTick(p: number, tick: number): number {
  return Math.round(Math.round(p / tick) * tick * 1e6) / 1e6;
}
