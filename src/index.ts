import { Engine } from './engine.js';
import { startServer } from './server.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'main' });

const engine = new Engine();
const server = startServer(engine);

await engine.start();

const shutdown = (sig: string) => {
  log.info({ sig }, 'shutting down');
  engine.stop();
  server.close();
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled rejection'));
