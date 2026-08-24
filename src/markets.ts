import { config } from './config.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'markets' });

export interface UpDownMarket {
  slug: string;
  conditionId: string;
  question: string;
  upToken: string;
  downToken: string;
  /** The token this bot quotes — the target trades Up and only Up. */
  quoteToken: string;
  windowStart: number;
  windowSec: number;
  tickSize: number;
}

/**
 * Slug of the up/down window that opens at or before `now`.
 * Polymarket names these `${asset}-updown-${interval}m-${unixStart}` where unixStart is
 * the window open aligned to the interval boundary in US Eastern time.
 */
export function windowSlug(asset: string, intervalMinutes: number, now = new Date()): string {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', // NOT hour12:false — that renders midnight as "24" and rolls the date
  });
  const parts = f.formatToParts(now);
  const g = (t: string) => parseInt(parts.find((p) => p.type === t)!.value, 10);
  const rounded = Math.floor(g('minute') / intervalMinutes) * intervalMinutes;
  const etAsUTC = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, rounded, 0);
  const offsetMs =
    new Date(now.toLocaleString('en-US', { timeZone: 'UTC' })).getTime() -
    new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' })).getTime();
  return `${asset}-updown-${intervalMinutes}m-${Math.floor((etAsUTC + offsetMs) / 1000)}`;
}

/** Window start (unix sec) encoded in a slug. */
export function windowStartOf(slug: string): number | null {
  const m = /-(\d{10})$/.exec(slug);
  return m ? parseInt(m[1]!, 10) : null;
}

/** The slug `n` windows after `slug`. */
export function shiftSlug(slug: string, n: number, intervalMinutes: number): string {
  const ws = windowStartOf(slug);
  if (ws === null) return slug;
  return slug.replace(/-\d{10}$/, `-${ws + n * intervalMinutes * 60}`);
}

function parseJsonArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    try {
      const p: unknown = JSON.parse(raw);
      return Array.isArray(p) ? p.map(String) : [];
    } catch { return []; }
  }
  return [];
}

interface GammaMarket {
  conditionId?: string;
  question?: string;
  outcomes?: unknown;
  clobTokenIds?: unknown;
  orderPriceMinTickSize?: number | string;
  closed?: boolean;
}

/**
 * Resolve one window's market from Gamma. Returns null while the market is not yet
 * indexed — these 5-minute markets are created shortly before they open, so the caller
 * must retry rather than treat a miss as fatal.
 */
export async function resolveMarket(slug: string): Promise<UpDownMarket | null> {
  const ws = windowStartOf(slug);
  if (ws === null) return null;
  try {
    const res = await fetch(`${config.gammaApiUrl}/markets?slug=${encodeURIComponent(slug)}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'hound-mm-bot' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const m = (Array.isArray(body) ? body[0] : body) as GammaMarket | undefined;
    if (!m?.conditionId) return null;

    const outcomes = parseJsonArray(m.outcomes);
    const tokens = parseJsonArray(m.clobTokenIds);
    if (tokens.length < 2 || outcomes.length < 2) return null;

    // Match the outcome by label rather than trusting index order.
    let upIdx = outcomes.findIndex((o) => o.toLowerCase() === config.outcome.toLowerCase());
    if (upIdx < 0) upIdx = 0;
    const downIdx = upIdx === 0 ? 1 : 0;

    const tick = Number(m.orderPriceMinTickSize);
    return {
      slug,
      conditionId: m.conditionId,
      question: m.question ?? slug,
      upToken: tokens[upIdx]!,
      downToken: tokens[downIdx]!,
      quoteToken: tokens[upIdx]!,
      windowStart: ws,
      windowSec: config.intervalMinutes * 60,
      tickSize: Number.isFinite(tick) && tick > 0 ? tick : config.tickSize,
    };
  } catch (err) {
    log.debug({ err, slug }, 'resolve failed');
    return null;
  }
}

/** Resolve with a few retries — useful right at a window boundary. */
export async function resolveMarketRetry(slug: string, attempts = 5, delayMs = 1500): Promise<UpDownMarket | null> {
  for (let i = 0; i < attempts; i++) {
    const m = await resolveMarket(slug);
    if (m) return m;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return null;
}
