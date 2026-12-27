#!/usr/bin/env node
/**
 * Entry point for the Pummel P2P signaling server.
 *
 *   node server.js                 # uses config/default.json + config/local.json + env
 *   P2P_PORT=8080 node server.js
 */
import { loadConfig } from './src/server/config.js';
import { createApp, listen } from './src/server/http-app.js';
import { createLogger } from './src/server/logger.js';
import { fileURLToPath } from 'node:url';

export async function startServer(config = loadConfig()) {
  const logger = createLogger(config.log);
  const app = createApp(config, { logger });
  const address = await listen(app);
  const shownHost = address.address === '0.0.0.0' || address.address === '::' ? 'localhost' : address.address;
  logger.info(`pummel-p2p signaling listening on http://${shownHost}:${address.port} (ws-free HTTP long-poll, max ${config.limits.maxPeersPerRoom} peers/room)`);
  const turn = config.ice?.turn || {};
  logger.info(`ice: stun=${(config.ice?.stunUrls || []).length} turn=${turn.urls?.length ? 'configured' : 'none'}`);
  if ((turn.urls || []).length && !(turn.secret && String(turn.secret).length >= 8) && !(turn.staticUsername && turn.staticCredential)) {
    logger.warn('TURN urls are configured without a usable credential (need turn.secret >= 8 chars or staticUsername+staticCredential); TURN will not be advertised to clients');
  }
  return { ...app, address, logger };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  const { close, logger } = await startServer(config);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      logger.info(`received ${signal}, shutting down`);
      // close() stops accepting connections and flushes pending identity/ladder snapshots;
      // the unref'd timer guarantees exit even if a socket lingers.
      const force = setTimeout(() => process.exit(0), 2000);
      if (force.unref) force.unref();
      close().finally(() => process.exit(0));
    });
  }
}