/**
 * Compare this paper run against the target's measured behaviour.
 *
 * Benchmarks are 0xeb1f's LATEST configuration only (2026-08-05 → 08-12, 64,002 fills),
 * because he ramped and re-tuned through the month and the earlier data describes a bot
 * he no longer runs.
 *
 *   npx tsx src/scripts/validate.ts [data/windows.jsonl]
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WindowResult } from '../engine.js';

const file = process.argv[2] ?? path.join('data', 'windows.jsonl');
if (!fs.existsSync(file)) {
  console.error(`no results yet at ${file}`);
  process.exit(1);
}
const rows: WindowResult[] = fs
  .readFileSync(file, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l) as WindowResult);

if (!rows.length) { console.error('no windows recorded'); process.exit(1); }

const settled = rows.filter((r) => r.winner !== null);
const n = settled.length;
const pnls = settled.map((r) => r.pnl).sort((a, b) => a - b);
const mean = pnls.reduce((a, b) => a + b, 0) / (n || 1);
const sd = n > 1 ? Math.sqrt(pnls.reduce((a, b) => a + (b - mean) ** 2, 0) / n) : 0;
const q = (p: number) => pnls[Math.min(pnls.length - 1, Math.max(0, Math.floor(p * pnls.length)))] ?? 0;
const sum = (f: (r: WindowResult) => number) => settled.reduce((a, r) => a + f(r), 0);

const fillsPerWindow = sum((r) => r.fills) / (n || 1);
const buyShares = sum((r) => r.buyShares);
const sellShares = sum((r) => r.sellShares);
const buyPct = (100 * buyShares) / Math.max(1e-9, buyShares + sellShares);
const maxLong = settled.map((r) => r.maxLong).sort((a, b) => a - b);
const maxShort = settled.map((r) => -r.maxShort).sort((a, b) => a - b);
const pct = (arr: number[], p: number) => arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] ?? 0;

interface Row { metric: string; ours: string; target: string; note: string }
const table: Row[] = [
  { metric: 'windows settled', ours: String(n), target: '329 / 30h', note: '' },
  { metric: 'fills per window', ours: fillsPerWindow.toFixed(1), target: '18 (p50)', note: 'queue position' },
  { metric: '% buy shares', ours: buyPct.toFixed(1) + '%', target: '50.1%', note: 'two-sided symmetry' },
  { metric: 'turnover / window', ours: '$' + (sum((r) => r.turnover) / (n || 1)).toFixed(1), target: '$78', note: '' },
  { metric: 'max long p50', ours: pct(maxLong, 0.5).toFixed(1), target: '13.2', note: '' },
  { metric: 'max long p90', ours: pct(maxLong, 0.9).toFixed(1), target: '21.8', note: '' },
  { metric: 'max short p50', ours: pct(maxShort, 0.5).toFixed(1), target: '13.3', note: '' },
  { metric: 'mean P&L / window', ours: '$' + mean.toFixed(3), target: '$3.108', note: '' },
  { metric: 'median P&L / window', ours: '$' + q(0.5).toFixed(2), target: '$2.15', note: '' },
  { metric: 'win rate', ours: (100 * pnls.filter((x) => x > 0).length / (n || 1)).toFixed(1) + '%', target: '69.6%', note: '' },
  { metric: 'sd / window', ours: '$' + sd.toFixed(2), target: '$5.87', note: '' },
  { metric: 't-stat', ours: n > 1 && sd > 0 ? (mean / (sd / Math.sqrt(n))).toFixed(2) : '–', target: '6.9', note: 'needs ~500+ windows' },
];

const w = [22, 12, 12, 18];
const line = (c: string[]) => c.map((s, i) => s.padEnd(w[i]!)).join('').trimEnd();
console.log(`\nhound-mm-bot — paper vs target   (${n} settled windows)\n`);
console.log(line(['METRIC', 'OURS', 'TARGET', 'BINDS ON']));
console.log('-'.repeat(w.reduce((a, b) => a + b, 0)));
for (const r of table) console.log(line([r.metric, r.ours, r.target, r.note]));

const tradePnl = sum((r) => r.pnl);
const rebate = sum((r) => r.rebate);
console.log(`\ntrading P&L  $${tradePnl.toFixed(2)}`);
console.log(`rebate (est) $${rebate.toFixed(2)}   [target: 32% of his total profit]`);
console.log(`all-in       $${(tradePnl + rebate).toFixed(2)}`);
if (n < 100) {
  console.log(`\nNOTE: ${n} windows is far too few to judge the edge. His own per-window sd is`);
  console.log('$3.96 against a $1.13 mean, so ~500 windows (~2 days) are needed for a t-stat');
  console.log('that means anything. Treat everything above as a wiring check, not a result.');
}
