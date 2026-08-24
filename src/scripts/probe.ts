/**
 * ZERO-RISK live preflight. Run this before ever setting DRY_RUN=false.
 *
 * It authenticates, derives the L2 API key, and rests ONE post-only GTC buy at half the
 * best ask — a price that cannot cross, so it can never fill — then cancels it. That
 * exercises the entire live path (signing, signature type, funder wallet, post-only
 * acceptance, cancel) without risking a cent.
 *
 *   npx tsx src/scripts/probe.ts
 */
import { config } from '../config.js';
import { LiveClob } from '../liveClob.js';
import { resolveMarketRetry, windowSlug } from '../markets.js';

const line = (s = '') => console.log(s);

line('\n=== LIVE PREFLIGHT (no fillable order is ever placed) ===\n');

if (!config.livePrivateKey) {
  line('  FAIL  LIVE_PRIVATE_KEY is not set.');
  line('        Set it in .env along with LIVE_FUNDER_ADDRESS before running live.\n');
  process.exit(1);
}

const slug = windowSlug(config.asset, config.intervalMinutes);
const market = await resolveMarketRetry(slug, 5, 1500);
if (!market) { line(`  FAIL  could not resolve current market (${slug})\n`); process.exit(1); }
line(`  market      ${market.slug}`);
line(`  up token    ${market.upToken.slice(0, 18)}…`);

let clob: LiveClob;
try {
  clob = await LiveClob.create();
} catch (e) {
  line(`\n  FAIL  auth: ${(e as Error).message}\n`);
  process.exit(1);
}
line(`  wallet      ${clob.address}`);
line(`  funder      ${config.liveFunderAddress || '(none — signing as EOA)'}`);
line(`  sig type    ${config.liveSignatureType}`);

const r = await clob.probe(market.upToken);
line('');
if (r.ok) {
  line(`  PASS  ${r.detail}`);
  line('');
  line('  The full live path works: auth, signing, post-only acceptance, cancel.');
  line('  Remaining checks before arming:');
  line('    1. the funder wallet holds pUSD to trade with');
  line('    2. it holds POL for gas (~0.31 POL per window)');
  line(`    3. you accept the kill switches: daily -$${config.maxDailyLossUsd}, ` +
       `window -$${config.maxWindowLossUsd}, position ${config.maxLivePosition}, ` +
       `exposure $${config.maxLiveExposureUsd}`);
  line('');
  line('  Then: ./run.sh live');
} else {
  line(`  FAIL  ${r.detail}`);
  line('');
  line('  Common causes: wrong LIVE_SIGNATURE_TYPE (3 = deposit/proxy wallet),');
  line('  wrong LIVE_FUNDER_ADDRESS, or the key not being enabled for trading.');
}
line('');
process.exit(r.ok ? 0 : 1);
