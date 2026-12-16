import crypto from 'node:crypto';

/**
 * TURN support with two credential modes:
 *  1. coturn `use-auth-secret` (REST API style): username = "<expiry>:<userId>",
 *     credential = base64(HMAC-SHA1(secret, username)). Short-lived, per-peer.
 *  2. Static username/credential passthrough for managed TURN providers.
 */
export function makeEphemeralTurnCredential(secret, ttlSec, userId, nowMs = Date.now()) {
  const expiry = Math.floor(nowMs / 1000) + ttlSec;
  const username = `${expiry}:${userId}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential, ttlSec, expiresAt: expiry };
}

export function isTurnConfigured(turnCfg) {
  if (!turnCfg || !Array.isArray(turnCfg.urls) || turnCfg.urls.length === 0) return false;
  const dynamic = Boolean(turnCfg.secret && String(turnCfg.secret).length >= 8);
  const statik = Boolean(turnCfg.staticUsername && turnCfg.staticCredential);
  return dynamic || statik;
}

/**
 * Build the ICE server list for a specific peer (userId). Never leaks the TURN secret.
 */
export function buildIceServers(iceCfg, { userId = 'anon', nowMs = Date.now() } = {}) {
  const servers = [];
  const stunUrls = (iceCfg.stunUrls || []).filter(Boolean);
  if (stunUrls.length) servers.push({ urls: stunUrls });
  const turn = iceCfg.turn || {};
  const urls = (turn.urls || []).filter(Boolean);
  if (urls.length) {
    if (turn.secret && String(turn.secret).length >= 8) {
      const { username, credential } = makeEphemeralTurnCredential(turn.secret, Number(turn.ttlSec) || 3600, userId, nowMs);
      servers.push({ urls, username, credential });
    } else if (turn.staticUsername && turn.staticCredential) {
      servers.push({ urls, username: turn.staticUsername, credential: turn.staticCredential });
    }
  }
  return servers;
}