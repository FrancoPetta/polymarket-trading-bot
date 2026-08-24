import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import type { Engine } from './engine.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'server' });
const here = path.dirname(fileURLToPath(import.meta.url));

export function startServer(engine: Engine): http.Server {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/api/state') {
      const d = engine.book.getDepth();
      const recent = engine.results.slice(-60).reverse();
      const pnls = engine.results.map((r) => r.pnl);
      const mean = pnls.length ? pnls.reduce((a, b) => a + b, 0) / pnls.length : 0;
      const sd = pnls.length > 1
        ? Math.sqrt(pnls.reduce((a, b) => a + (b - mean) ** 2, 0) / pnls.length)
        : 0;
      const resolved = engine.results.filter((r) => r.winner !== null);
      // Cumulative settled P&L curve, for the dashboard sparkline.
      let run = 0;
      const curve = resolved.slice(-300).map((r) => { run += r.pnl; return +run.toFixed(2); });
      const live = engine.liveMtm;

      const body = {
        mode: config.dryRun ? 'PAPER' : 'LIVE',
        status: engine.status,
        market: engine.market
          ? {
            slug: engine.market.slug,
            tSec: Math.round(Date.now() / 1000 - engine.market.windowStart),
            bestBid: d.bestBid, bestAsk: d.bestAsk, mid: engine.book.mid(),
            spread: +(engine.book.spread() * 100).toFixed(1),
          }
          : null,
        pnl: {
          trading: +engine.totals.pnl.toFixed(2),
          rebate: +engine.totals.rebate.toFixed(2),
          allIn: +(engine.totals.pnl + engine.totals.rebate).toFixed(2),
          // The headline number: everything earned so far, including the window still
          // open. `allIn` deliberately excludes the open window (it is not realised yet),
          // so on its own it under-reports whenever a window is live — which is ~always.
          total: +(engine.totals.pnl + engine.totals.rebate + (live ?? 0)).toFixed(2),
          live: live === null ? null : +live.toFixed(2),
          settledWindows: engine.totals.windows,
          unresolved: engine.totals.unresolved,
          perWindow: engine.totals.windows ? +(engine.totals.pnl / engine.totals.windows).toFixed(3) : 0,
          curve,
          gas: +engine.results.filter((r)=>r.winner!==null).reduce((a,r)=>a+(r.gas??0),0).toFixed(2),
          realism: config.realism,
        },
        position: +engine.position.toFixed(2),
        pairs: engine.pairs,
        // queueAhead is a paper-only concept — live orders sit in a real queue we can't see.
        openOrders: engine.broker.open().map((o) => ({
          side: o.side, price: o.price, size: o.size,
          queueAhead: 'queueAhead' in o ? +o.queueAhead.toFixed(1) : -1,
        })).sort((a, b) => b.price - a.price),
        halted: engine.halted,
        brokerStats: engine.broker.stats,
        tapeStats: engine.tape ? { source: 'chain', ...engine.tape.stats } : { source: 'ws' },
        totals: {
          ...engine.totals,
          meanPerWindow: +mean.toFixed(3),
          sdPerWindow: +sd.toFixed(2),
          tStat: pnls.length > 1 && sd > 0 ? +(mean / (sd / Math.sqrt(pnls.length))).toFixed(2) : 0,
          winRate: engine.totals.windows ? +(100 * engine.totals.wins / engine.totals.windows).toFixed(1) : 0,
        },
        recentWindows: recent,
        recentFills: engine.recentFills.slice(0, 40),
        config: {
          splitSize: config.splitSize, clipShares: config.clipShares,
          ladderLevels: config.ladderLevels, skewOneSidedAt: config.skewOneSidedAt,
          maxPositionSoft: config.maxPositionSoft, maxPositionHard: config.maxPositionHard,
          queueModel: config.queueModel, cancelAheadFrac: config.cancelAheadFrac,
        },
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }

    const file = path.join(here, 'public', 'index.html');
    try {
      const html = fs.readFileSync(file);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch {
      res.writeHead(404); res.end('not found');
    }
  });

  server.listen(config.port, () => log.info({ port: config.port }, 'dashboard listening'));
  return server;
}
