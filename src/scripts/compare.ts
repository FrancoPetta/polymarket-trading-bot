/**
 * Diff this paper run against the target wallet's REAL tape, window by window.
 *
 * Both are quoting the same markets at the same time, so any structural divergence is a
 * bug in our replica rather than a difference in conditions. That makes this the sharpest
 * test available — much stronger than comparing against his historical averages.
 *
 *   npx tsx src/scripts/compare.ts [minutes=90]
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

const TARGET = process.env.TARGET_WALLET ?? '0xeb1f5a235318b312054df0de5724b74288495b91';
const minutes = Number(process.argv[2] ?? 90);

interface OurFill { ts: number; slug: string; tSec: number; side: 'BUY' | 'SELL'; price: number; size: number; mid: number; posAfter: number }
interface TargetEvent { timestamp: number; type: string; side?: string; price?: number; size?: number; usdcSize?: number; slug?: string; outcome?: string }

const fillsFile = path.join(config.dataDir, 'fills.jsonl');
if (!fs.existsSync(fillsFile)) { console.error(`no fills yet at ${fillsFile}`); process.exit(1); }

const ours: OurFill[] = fs.readFileSync(fillsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as OurFill);
const cutoff = Date.now() / 1000 - minutes * 60;
const oursRecent = ours.filter((f) => f.ts / 1000 >= cutoff);
if (!oursRecent.length) { console.error(`no fills in the last ${minutes} min`); process.exit(1); }

const ourSlugs = [...new Set(oursRecent.map((f) => f.slug))].sort();
const start = Math.min(...oursRecent.map((f) => Math.floor(f.ts / 1000))) - 600;
const end = Math.floor(Date.now() / 1000);

// --- pull the target's real activity over the same span ---
const UA = { 'User-Agent': 'hound-mm-bot/compare', Accept: 'application/json' };
const events: TargetEvent[] = [];
for (let off = 0; off <= 5000; off += 500) {
  const url = `https://data-api.polymarket.com/activity?user=${TARGET}&limit=500&offset=${off}&start=${start}&end=${end}&sortBy=TIMESTAMP&sortDirection=ASC`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) break;
  const rows = (await res.json()) as TargetEvent[];
  events.push(...rows);
  if (rows.length < 500) break;
}
const theirTrades = events.filter((e) => e.type === 'TRADE');
const wsOf = (s: string | undefined) => { const m = /-(\d{10})$/.exec(String(s)); return m ? Number(m[1]) : null; };

// Only compare windows BOTH of us traded — anything else is a coverage question, not a
// behavioural one, and is reported separately below.
const theirSlugs = new Set(theirTrades.map((t) => String(t.slug)));
const shared = ourSlugs.filter((s) => theirSlugs.has(s));

const stat = (rows: { side: string; price: number; size: number }[]) => {
  const b = rows.filter((r) => r.side === 'BUY');
  const s = rows.filter((r) => r.side === 'SELL');
  const wavg = (a: typeof rows) => (a.length ? a.reduce((x, r) => x + r.price * r.size, 0) / a.reduce((x, r) => x + r.size, 0) : NaN);
  return {
    n: rows.length,
    buyPct: rows.length ? (100 * b.length) / rows.length : NaN,
    shares: rows.reduce((x, r) => x + r.size, 0),
    notional: rows.reduce((x, r) => x + r.price * r.size, 0),
    avgBuy: wavg(b), avgSell: wavg(s),
    capture: (wavg(s) - wavg(b)) * 100,
  };
};

const oursShared = oursRecent.filter((f) => shared.includes(f.slug));
const theirsShared = theirTrades.filter((t) => shared.includes(String(t.slug)))
  .map((t) => ({ side: String(t.side), price: Number(t.price), size: Number(t.size), tSec: t.timestamp - (wsOf(t.slug) ?? 0) }));

const O = stat(oursShared);
const T = stat(theirsShared);

const f = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');
const row = (label: string, o: string, t: string, note = '') =>
  console.log(label.padEnd(26) + o.padStart(11) + t.padStart(13) + (note ? '   ' + note : ''));

console.log(`\n=== PAPER vs TARGET — ${shared.length} shared windows, last ${minutes} min ===\n`);
console.log('METRIC'.padEnd(26) + 'OURS'.padStart(11) + 'TARGET'.padStart(13));
console.log('-'.repeat(62));
row('fills', String(O.n), String(T.n));
row('fills / window', f(O.n / shared.length, 1), f(T.n / shared.length, 1));
// Fill COUNT is a misleading comparison whenever our clip differs from his — he moved to
// 12-17 share clips while we quote 5, which inflates our count ~2.4x for identical
// volume. Shares and notional are the like-for-like measures.
const shRatio = T.shares > 0 ? O.shares / T.shares : NaN;
row('shares / window', f(O.shares / shared.length, 0), f(T.shares / shared.length, 0),
  Number.isFinite(shRatio) ? `ratio ${f(shRatio, 2)}x` + (shRatio > 2 ? '  <-- we over-fill' : shRatio < 0.5 ? '  <-- we under-fill' : '') : '');
row('notional / window $', f(O.notional / shared.length, 1), f(T.notional / shared.length, 1));
row('% buy', f(O.buyPct, 1), f(T.buyPct, 1));
row('avg buy price', f(O.avgBuy, 4), f(T.avgBuy, 4));
row('avg sell price', f(O.avgSell, 4), f(T.avgSell, 4));
row('spread capture (c)', f(O.capture, 2), f(T.capture, 2), O.capture < 0 ? '<-- NEGATIVE EDGE' : '');

// --- clip sizes ---
const clip = (rows: { size: number }[]) => {
  const c = new Map<number, number>();
  for (const r of rows) c.set(r.size, (c.get(r.size) ?? 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
    .map(([k, v]) => `${k}:${((100 * v) / rows.length).toFixed(0)}%`).join(' ');
};
console.log('\nclip sizes');
console.log('  ours  ', clip(oursShared));
console.log('  target', clip(theirsShared));

// --- timing within the window ---
const buckets = [[0, 60], [60, 120], [120, 180], [180, 240], [240, 301]] as const;
console.log('\nfill timing within window (% of fills)');
console.log('  bucket        ours   target');
for (const [lo, hi] of buckets) {
  const o = oursShared.filter((x) => x.tSec >= lo && x.tSec < hi).length;
  const t = theirsShared.filter((x) => x.tSec >= lo && x.tSec < hi).length;
  console.log(`  ${String(lo).padStart(3)}-${String(hi).padEnd(3)}s   ${f((100 * o) / Math.max(1, O.n), 1).padStart(6)}  ${f((100 * t) / Math.max(1, T.n), 1).padStart(6)}`);
}

// --- price level vs mid (ours only; the target's needs a book snapshot we don't keep) ---
const dev = oursShared.map((x) => (x.side === 'BUY' ? x.mid - x.price : x.price - x.mid) * 100).sort((a, b) => a - b);
if (dev.length) {
  const p = (q: number) => dev[Math.floor(q * dev.length)] ?? 0;
  console.log(`\nour fill distance from mid (cents, +ve = passive): p25 ${f(p(0.25))} p50 ${f(p(0.5))} p75 ${f(p(0.75))}`);
  console.log('  target reference: ~+0.5c at the touch on a 1c book');
}

// --- coverage ---
const missed = [...theirSlugs].filter((s) => !ourSlugs.includes(s));
console.log(`\ncoverage: we traded ${ourSlugs.length} windows, target traded ${theirSlugs.size}, shared ${shared.length}`);
if (missed.length) console.log(`  windows he traded and we did not: ${missed.length}${missed.length <= 6 ? ' (' + missed.join(', ') + ')' : ''}`);

// --- per-window side-by-side ---
console.log('\nper-window');
console.log('  window        ourFills  tgtFills   ourBuy%  tgtBuy%   ourCapture  tgtCapture');
for (const s of shared.slice(-12)) {
  const o = stat(oursShared.filter((x) => x.slug === s));
  const t = stat(
    theirTrades.filter((z) => String(z.slug) === s)
      .map((z) => ({ side: String(z.side), price: Number(z.price), size: Number(z.size) })),
  );
  console.log(
    `  ${s.replace('btc-updown-5m-', '')}  ${String(o.n).padStart(8)}  ${String(t.n).padStart(8)}   ` +
    `${f(o.buyPct, 0).padStart(6)}  ${f(t.buyPct, 0).padStart(7)}   ` +
    `${f(o.capture, 2).padStart(10)}  ${f(t.capture, 2).padStart(10)}`,
  );
}
console.log('');
