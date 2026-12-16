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
  return { ...app, address, logger };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  const { server, logger } = await startServer(config);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      logger.info(`received ${signal}, shutting down`);
      try { server.close(); } catch { /* ignore */ }
      setTimeout(() => process.exit(0), 300).unref();
    });
  }
}