/**
 * Does our skew rule reproduce the target's measured quote asymmetry?
 *
 * His fills (Aug 2-4, the only span with 1 Hz book recordings) show, by position bucket:
 *   position   bid dist from mid   ask dist from mid
 *   -20..-12       -0.21c              +0.61c
 *    -2..+2        -0.58c              +0.44c
 *   +12..+20       -1.25c              +0.50c
 *
 * The signature to reproduce is the ASYMMETRY: as he gets long the bid walks away from
 * mid while the ask stays pinned near the touch. If our ladder reproduces that shape,
 * the skew implementation matches his behaviour rather than just his average.
 *
 *   npx tsx src/scripts/skewcheck.ts
 */
import { buildQuotes } from '../quoting.js';
import { config } from '../config.js';

const bestBid = 0.50;
const bestAsk = 0.51;
const mid = (bestBid + bestAsk) / 2;
const tick = 0.01;

console.log(`\nskew check — book ${bestBid}/${bestAsk}, mid ${mid}, tick ${tick}`);
console.log(`config: levels=${config.ladderLevels} clip=${config.clipShares} oneSidedAt=${config.skewOneSidedAt} soft=${config.maxPositionSoft} hard=${config.maxPositionHard}\n`);
console.log('  pos   nBid  nAsk   topBid  topAsk   bidDist  askDist   (cents from mid)');
console.log('  ' + '-'.repeat(72));

const targets: Record<string, [number, number]> = {
  '-16': [-0.21, 0.61],
  '0': [-0.58, 0.44],
  '16': [-1.25, 0.50],
};

for (const pos of [-30, -20, -16, -10, -5, 0, 5, 10, 16, 20, 30]) {
  const q = buildQuotes({ bestBid, bestAsk, position: pos, tickSize: tick, tSec: 60 });
  const bids = q.filter((x) => x.side === 'BUY').map((x) => x.price).sort((a, b) => b - a);
  const asks = q.filter((x) => x.side === 'SELL').map((x) => x.price).sort((a, b) => a - b);
  const topBid = bids[0];
  const topAsk = asks[0];
  const bidDist = topBid === undefined ? NaN : (topBid - mid) * 100;
  const askDist = topAsk === undefined ? NaN : (topAsk - mid) * 100;
  const t = targets[String(pos)];
  const note = t ? `   target ${t[0].toFixed(2)} / ${t[1].toFixed(2)}` : '';
  console.log(
    `  ${String(pos).padStart(4)}  ${String(bids.length).padStart(4)}  ${String(asks.length).padStart(4)}   ` +
    `${topBid === undefined ? '  --  ' : topBid.toFixed(3)}   ${topAsk === undefined ? '  --  ' : topAsk.toFixed(3)}   ` +
    `${Number.isNaN(bidDist) ? '  --  ' : bidDist.toFixed(2).padStart(6)}   ${Number.isNaN(askDist) ? '  --  ' : askDist.toFixed(2).padStart(6)}${note}`,
  );
}

console.log('\nWhat to look for:');
console.log('  * ask distance stays flat near +0.5c across all positions (pinned at the touch)');
console.log('  * bid distance grows steadily more negative as position goes long');
console.log('  * both sides still quoted until the hard cap, never cancelled outright');
console.log('  * the ladder never collapses to a single level (that was a real bug once)\n');

// A crossing quote would make us a taker, and the target is a taker exactly 0% of the time.
let crossed = 0;
for (let pos = -40; pos <= 40; pos++) {
  for (const q of buildQuotes({ bestBid, bestAsk, position: pos, tickSize: tick, tSec: 60 })) {
    if (q.side === 'BUY' && q.price >= bestAsk) crossed++;
    if (q.side === 'SELL' && q.price <= bestBid) crossed++;
  }
}
console.log(crossed === 0 ? 'post-only: OK — no crossing quote at any position' : `POST-ONLY VIOLATION: ${crossed} crossing quotes`);
