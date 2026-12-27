import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROJECT_ROOT, resolveProjectPath, DEFAULT_CHAIN_BANK_CONFIG } from './config.js';
import { isForbiddenFetchPort } from './port-policy.js';
import { ChainBank } from './chain-bank.js';
import { LedgerError } from '../chain/ledger.js';
import { createLogger } from './logger.js';
import { signToken, verifyToken, bearerFromHeader } from './auth.js';
import { TokenBucketLimiter, buildLimiterConfig } from './rate-limit.js';
import { buildIceServers, isTurnConfigured } from './turn.js';
import { RoomManager, RoomError, normalizeRoomId, ROOM_ID_RE } from './rooms.js';
import { LadderStore, parseLadderReport } from './ladder.js';
import { IdentityStore } from './identity.js';
import { PathMetrics } from './path-metrics.js';
import { normalizeIpKey } from './ip.js';
import { LADDER_RULES, LADDER_TIERS, describeLadderRules } from '../shared/ladder.js';
import { IDENTITY_NAME_MAX, IDENTITY_PLAYER_ID_RE, buildIdentityCode, normalizeIdentityName, parseIdentityCode, stripInvisibleChars } from '../shared/identity.js';
import { BROWSER_CHAIN_FILES } from '../shared/browser-chain-files.js';

export const APP_VERSION = '2.0.0';

const PLAYER_ID_RE = /^[A-Za-z0-9_-]{6,48}$/;
const NAME_MAX_DEFAULT = 24;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function base64Etag(buf) {
  return '"' + crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20) + '"';
}

const CID_COOKIE = 'p2p_cid';
const CID_MAX_AGE_SEC = 30 * 24 * 3600;

function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    const val = part.slice(i + 1).trim();
    if (key && !(key in out)) out[key] = val;
  }
  return out;
}

function signCid(secret, cid) {
  const mac = crypto.createHmac('sha256', secret).update('cid:' + cid).digest('base64url').slice(0, 22);
  return cid + '.' + mac;
}

function verifyCid(secret, value) {
  if (typeof value !== 'string' || value.length > 128) return null;
  const i = value.indexOf('.');
  if (i <= 0) return null;
  const cid = value.slice(0, i);
  const mac = value.slice(i + 1);
  if (!/^[a-f0-9]{16,64}$/.test(cid)) return null;
  const expected = signCid(secret, cid).slice(i + 1);
  const a = Buffer.from(mac, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return cid;
}

export function createApp(config, { logger, now = () => Date.now(), secret } = {}) {
  const log = logger || createLogger(config.log);
  const tokenSecret = secret || config.server.secret || crypto.randomBytes(32).toString('hex');
  if (!secret && (!config.server.secret || config.server.secret.length < 8)) {
    log.warn('server.secret is empty: generated an ephemeral secret (tokens invalidate on restart). Set P2P_SECRET in production.');
  }
  const publicDir = resolveProjectPath(PROJECT_ROOT, config.server.publicDir);
  const sharedDir = resolveProjectPath(PROJECT_ROOT, config.server.sharedDir);
  const chainDir = resolveProjectPath(PROJECT_ROOT, config.server.chainDir || 'src/chain');
  const rooms = new RoomManager(config, { now, logger: log });
  const ladderFile = config.ladder.file ? resolveProjectPath(PROJECT_ROOT, config.ladder.file) : '';
  const ladder = config.ladder.enabled === false ? null : new LadderStore({
    file: ladderFile,
    now,
    maxPlayers: config.ladder.maxPlayers,
    maxMatches: config.ladder.maxMatches,
    dailyPointCap: config.ladder.dailyPointCap,
    logger: log,
  });
  const identityFile = config.identity.file ? resolveProjectPath(PROJECT_ROOT, config.identity.file) : '';
  const identities = new IdentityStore({
    file: identityFile,
    now,
    maxIdentities: config.identity.maxIdentities,
    logger: log,
  });
  const pathMetrics = config.metrics?.path?.enabled === true ? new PathMetrics({ now }) : null;
  const limiter = new TokenBucketLimiter({ now });
  limiter.configure(buildLimiterConfig(config.rateLimit));
  const startedAt = now();
  let rateLimitedTotal = 0;
  const allowedOrigins = new Set(config.server.cors.allowedOrigins || []);

  function sendJson(req, res, status, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      ...extraHeaders,
    };
    res.writeHead(status, headers);
    res.end(req && req.method === 'HEAD' ? undefined : body);
  }

  function sendError(req, res, status, code, message, extraHeaders = {}, details = undefined) {
    /** @type {any} */
    const error = { code, message };
    if (details !== undefined) error.details = details;
    sendJson(req, res, status, { ok: false, error }, extraHeaders);
  }

  function getIp(req) {
    let raw = req.socket.remoteAddress || 'unknown';
    if (config.server.trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.length) {
        // With N trusted proxies appended by the edge, the client address is the Nth entry
        // from the right; entries further left are client-supplied and spoofable.
        const hops = Math.max(1, Number(config.server.trustedProxyHops) || 1);
        const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length) raw = parts[Math.max(0, parts.length - hops)];
      }
    }
    // Canonical key: IPv4-mapped IPv6 folds to IPv4 and IPv6 aggregates to its /64, so rotating
    // addresses inside one delegated prefix cannot mint fresh rate-limit / ban buckets.
    return normalizeIpKey(raw);
  }

  /** True only when the request reached us over TLS (directly or via a trusted proxy). */
  function isHttpsRequest(req) {
    if (req.socket.encrypted) return true;
    if (!config.server.trustProxy) return false;
    return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  }

  /** Stable, server-signed browser identity (HttpOnly cookie); used as an extra ban key. */
  function resolveCid(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    const existing = verifyCid(tokenSecret, cookies[CID_COOKIE]);
    if (existing) return existing;
    const cid = crypto.randomBytes(8).toString('hex');
    // A cross-origin frontend (API on another site) only receives the cookie when it is
    // SameSite=None; Secure and the fetch used credentials:'include' (CORS echoes the origin
    // plus Access-Control-Allow-Credentials). Same-origin keeps the stricter Lax default.
    let crossSite = false;
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin) {
      try { crossSite = new URL(origin).host !== String(req.headers.host || ''); } catch { crossSite = false; }
    }
    const https = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
    const secure = https || crossSite ? '; Secure' : '';
    const sameSite = crossSite ? 'None' : 'Lax';
    res.setHeader('Set-Cookie', `${CID_COOKIE}=${signCid(tokenSecret, cid)}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${CID_MAX_AGE_SEC}${secure}`);
    return cid;
  }

  function readJsonBody(req, { allowPlain = false, maxBytes = config.limits.maxBodyBytes } = {}) {
    return new Promise((resolve, reject) => {
      let size = 0;
      let failed = false;
      const chunks = [];
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      const accepted = ct.includes('application/json') || (allowPlain && (ct.includes('text/plain') || ct === ''));
      if (!accepted) { reject(new RoomError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')); req.resume(); return; }
      req.on('data', (chunk) => {
        if (failed) return;
        size += chunk.length;
        if (size > maxBytes) {
          failed = true;
          chunks.length = 0;
          reject(new RoomError(413, 'BODY_TOO_LARGE', 'request body too large'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (failed) return;
        if (chunks.length === 0) { resolve({}); return; }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            reject(new RoomError(400, 'BAD_REQUEST', 'JSON body must be an object'));
            return;
          }
          resolve(parsed);
        } catch {
          reject(new RoomError(400, 'BAD_REQUEST', 'invalid JSON body'));
        }
      });
      req.on('error', (err) => { if (!failed) reject(err); });
    });
  }

  /** Verify bearer token and resolve the live room + peer. */
  function authenticate(req, { body = null } = {}) {
    const token = bearerFromHeader(req.headers.authorization) || (body && typeof body.token === 'string' ? body.token : null);
    if (!token) throw new RoomError(401, 'UNAUTHORIZED', 'missing bearer token');
    const payload = verifyToken(tokenSecret, token, now());
    if (!payload) throw new RoomError(401, 'UNAUTHORIZED', 'invalid or expired token');
    const room = rooms.getRoom(payload.room);
    const peer = room && room.peers.get(payload.sub);
    if (!room || !peer) {
      // A kicked seat still holds a valid token for a few seconds; report the kick so the
      // client can show "被房主移出房间" instead of a generic reconnect error.
      const kickedUntil = room ? room.kicked.get(payload.sub) : 0;
      if (kickedUntil && kickedUntil > now()) throw new RoomError(403, 'KICKED', 'you were removed from the room by the host');
      throw new RoomError(404, 'PEER_GONE', 'room or peer not found, re-join required');
    }
    if (peer.playerId !== payload.playerId) throw new RoomError(401, 'UNAUTHORIZED', 'token does not match peer identity');
    return { payload, room, peer };
  }

  /**
   * Consume one token from `bucket`. `key` defaults to the client IP (unauthenticated routes);
   * authenticated routes pass `peer:<peerId>` so players behind the same NAT never share
   * steady-state poll/signal budgets.
   */
  function checkRate(req, res, bucket, key = null) {
    if (!config.rateLimit.enabled) return true;
    const result = limiter.consume(bucket, key || getIp(req));
    if (result.allowed) return true;
    rateLimitedTotal += 1;
    const retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    sendError(req, res, 429, 'RATE_LIMITED', 'too many requests, slow down', { 'Retry-After': String(retryAfter) });
    return false;
  }

  const peerKey = (peer) => 'peer:' + peer.peerId;

  /**
   * Authenticate a bearer token. Invalid/missing tokens are charged to the per-IP `ip` bucket
   * before the 401/404 is returned, so token guessing is still rate limited; valid traffic is
   * NOT charged to the shared IP bucket (each authenticated endpoint uses the peer-keyed buckets).
   * Returns null when a 429 response was already sent.
   */
  function authenticateForApi(req, res, { body = null } = {}) {
    try {
      return authenticate(req, { body });
    } catch (err) {
      if (!checkRate(req, res, 'ip')) return null;
      throw err;
    }
  }

  function issueToken(room, peer) {
    return signToken(tokenSecret, { sub: peer.peerId, room: room.id, playerId: peer.playerId, name: peer.name }, config.server.tokenTtlSec, now());
  }

  function validatePlayerId(playerId) {
    if (typeof playerId !== 'string' || !PLAYER_ID_RE.test(playerId)) {
      throw new RoomError(400, 'INVALID_PLAYER_ID', 'playerId must be 6-48 chars of A-Z a-z 0-9 _ -');
    }
    return playerId;
  }

  /**
   * Free-form seat/room name for legacy (unregistered) callers. Strips `#`/`＃` and invisible
   * format chars so an unregistered player can never forge the `昵称#四位数字` shape that is
   * reserved for server-issued identities (registered seats use the server displayName).
   */
  function validateName(name, { fallback = '玩家' } = {}) {
    const max = config.limits.nameMaxLen || NAME_MAX_DEFAULT;
    let n = stripInvisibleChars(name).normalize('NFC').replace(/[\u0000-\u001f\u007f<>#＃]/g, '').trim().slice(0, max);
    if (!n) n = fallback;
    return n;
  }

  function tokenFromBearer(req, body) {
    return bearerFromHeader(req.headers.authorization) || (body && typeof body.token === 'string' ? body.token : null);
  }

  /* ------------------------------ identity ------------------------------ */

  /**
   * Issue a new server identity: generated playerId, 256-bit secret (returned once), and a
   * server-assigned 4-digit discriminator unique per nickname (`昵称#1234`). A legacy client
   * may ask to keep an old local playerId via `claimPlayerId`, only while that id is unused,
   * has no ladder record, and is not currently seated in any live room: claiming an id that
   * someone is using right now would lock that player out on their next join (pre-hijack).
   * Otherwise the claim is ignored and a fresh playerId is issued.
   */
  async function handleIdentityCreate(req, res) {
    if (!checkRate(req, res, 'ip')) return;
    if (!checkRate(req, res, 'identity')) return;
    const body = await readJsonBody(req);
    const name = normalizeIdentityName(body.name) || '玩家';
    let claimId = null;
    if (typeof body.claimPlayerId === 'string' && IDENTITY_PLAYER_ID_RE.test(body.claimPlayerId)) {
      const taken = identities.has(body.claimPlayerId)
        || Boolean(ladder && ladder.players.has(body.claimPlayerId))
        || rooms.isPlayerIdActive(body.claimPlayerId);
      if (!taken) claimId = body.claimPlayerId;
    }
    const created = identities.create({ name, playerId: claimId });
    log.info(`identity created ${created.identity.playerId} (${created.identity.displayName})${claimId ? ' [legacy claim]' : ''}`);
    sendJson(req, res, 201, {
      ok: true,
      identity: created.identity,
      playerSecret: created.playerSecret,
      identityCode: buildIdentityCode({ playerId: created.identity.playerId, secret: created.playerSecret }),
    });
  }

  /** Restore an identity on another device from its portable identity code (or playerId + secret). */
  async function handleIdentityLogin(req, res) {
    if (!checkRate(req, res, 'ip')) return;
    if (!checkRate(req, res, 'identity')) return;
    const body = await readJsonBody(req);
    let playerId = typeof body.playerId === 'string' ? body.playerId : '';
    let secret = typeof body.playerSecret === 'string' ? body.playerSecret : '';
    if (typeof body.code === 'string') {
      const parsed = parseIdentityCode(body.code);
      if (parsed) { playerId = parsed.playerId; secret = parsed.secret; }
    }
    const rec = playerId && secret ? identities.authenticate(playerId, secret) : null;
    if (!rec) throw new RoomError(401, 'IDENTITY_INVALID', 'identity code is invalid');
    sendJson(req, res, 200, { ok: true, identity: identities.view(rec) });
  }

  /** Authenticated rename: keeps the discriminator for the same nickname, allocates a new one otherwise. */
  async function handleIdentityUpdate(req, res) {
    if (!checkRate(req, res, 'ip')) return;
    if (!checkRate(req, res, 'identity')) return;
    const body = await readJsonBody(req);
    const playerId = typeof body.playerId === 'string' ? body.playerId : '';
    const rec = identities.authenticate(playerId, typeof body.playerSecret === 'string' ? body.playerSecret : '');
    if (!rec) throw new RoomError(401, 'IDENTITY_MISMATCH', 'player identity could not be verified');
    if (body.name === undefined) {
      sendJson(req, res, 200, { ok: true, identity: identities.view(rec) });
      return;
    }
    const name = normalizeIdentityName(body.name);
    if (!name) throw new RoomError(400, 'INVALID_NAME', 'name must contain at least one visible character');
    const updated = identities.setName(rec.playerId, name);
    const view = identities.view(updated);
    if (ladder) ladder.rename(updated.playerId, view.displayName);
    sendJson(req, res, 200, { ok: true, identity: view });
  }

  /**
   * Resolve the identity a room create/join should seat. A registered playerId MUST present its
   * secret; an unknown legacy playerId without a secret still gets a plain untagged seat so old
   * clients/tests keep working. A registered id can therefore never be impersonated by copying it.
   */
  function resolvePeerIdentity(body, fallbackName) {
    const playerId = validatePlayerId(body.playerId);
    const secret = typeof body.playerSecret === 'string' ? body.playerSecret : '';
    if (secret) {
      const rec = identities.authenticate(playerId, secret);
      if (!rec) throw new RoomError(401, 'IDENTITY_MISMATCH', 'player identity could not be verified');
      return { playerId, name: identities.view(rec).displayName, identity: rec };
    }
    if (identities.has(playerId)) {
      throw new RoomError(401, 'IDENTITY_MISMATCH', 'playerId is registered: playerSecret is required');
    }
    return { playerId, name: fallbackName, identity: null };
  }

  /* ----------------------------- API handlers ----------------------------- */

  async function handleCreateRoom(req, res) {
    if (!checkRate(req, res, 'ip')) return;
    if (!checkRate(req, res, 'roomCreate')) return;
    const body = await readJsonBody(req);
    const hostName = validateName(body.name, { fallback: '房主' });
    const ident = resolvePeerIdentity(body, hostName);
    const roomName = validateName(body.roomName, { fallback: ident.name + '的派对' });
    const password = typeof body.password === 'string' ? body.password.slice(0, 32) : '';
    const maxPeers = body.maxPeers === undefined ? undefined : Number(body.maxPeers);
    const cid = resolveCid(req, res);
    const { room, peer } = rooms.createRoom({
      name: roomName, roomName, hostName: ident.name, playerId: ident.playerId,
      isPublic: body.public !== false,
      password,
      maxPeers: maxPeers === undefined ? undefined : Math.floor(maxPeers),
      cid,
      ip: getIp(req),
    });
    const token = issueToken(room, peer);
    log.info(`room created ${room.id} by ${peer.name} (${peer.peerId})`);
    sendJson(req, res, 201, {
      ok: true,
      room: rooms.roomSummary(room),
      peerId: peer.peerId,
      role: peer.role,
      token,
      peers: rooms.publicPeers(room),
      hostPeerId: room.hostPeerId,
      seq: room.seq,
      expiresIn: config.server.tokenTtlSec,
    });
  }

  async function handleJoinRoom(req, res, roomId) {
    if (!checkRate(req, res, 'ip')) return;
    if (!checkRate(req, res, 'join')) return;
    const body = await readJsonBody(req);
    const fallbackName = validateName(body.name, { fallback: '玩家' });
    const ident = resolvePeerIdentity(body, fallbackName);
    const password = typeof body.password === 'string' ? body.password : '';
    const spectator = body.spectator === true || body.spectator === 'true';
    const cid = resolveCid(req, res);
    const { room, peer } = rooms.joinRoom(roomId, { name: ident.name, playerId: ident.playerId, password, spectator, ip: getIp(req), cid });
    const token = issueToken(room, peer);
    log.info(`peer joined room ${room.id}: ${peer.name} (${peer.peerId})`);
    sendJson(req, res, 200, {
      ok: true,
      room: rooms.roomSummary(room),
      peerId: peer.peerId,
      role: peer.role,
      token,
      peers: rooms.publicPeers(room),
      hostPeerId: room.hostPeerId,
      seq: room.seq,
      expiresIn: config.server.tokenTtlSec,
    });
  }

  async function handleSignal(req, res) {
    const body = await readJsonBody(req);
    const auth = authenticateForApi(req, res, { body });
    if (!auth) return;
    const { room, peer } = auth;
    if (!checkRate(req, res, 'signal', peerKey(peer))) return;
    const type = String(body.type || '');
    const to = body.to ? String(body.to) : null;
    if (body.data !== undefined && body.data !== null) {
      const bytes = Buffer.byteLength(JSON.stringify(body.data), 'utf8');
      const limit = type === 'relay' ? config.limits.maxRelayBytes : config.limits.maxSignalBytes;
      if (bytes > limit) throw new RoomError(413, 'DATA_TOO_LARGE', `signal data too large (${bytes} > ${limit} bytes)`);
    }
    const message = rooms.signal(room, peer.peerId, type, to, body.data === undefined ? null : body.data);
    peer.lastSeen = now();
    sendJson(req, res, 200, { ok: true, seq: message.seq, broadcast: !to });
  }

  async function handleLeave(req, res) {
    const body = await readJsonBody(req, { allowPlain: true });
    const auth = authenticateForApi(req, res, { body });
    if (!auth) return;
    const { room, peer } = auth;
    if (!checkRate(req, res, 'ip', peerKey(peer))) return;
    rooms.leave(room.id, peer.peerId, 'left');
    sendJson(req, res, 200, { ok: true });
  }

  async function handleKick(req, res, roomId) {
    const body = await readJsonBody(req);
    const auth = authenticateForApi(req, res, { body });
    if (!auth) return;
    const { room, peer } = auth;
    if (!checkRate(req, res, 'ip', peerKey(peer))) return;
    if (room.id !== normalizeRoomId(roomId)) throw new RoomError(403, 'FORBIDDEN', 'token is for another room');
    // authenticate ignores player-level; rooms.kick verifies host identity
    rooms.kick(room.id, peer.peerId, String(body.peerId || ''));
    sendJson(req, res, 200, { ok: true });
  }

  async function handlePatchRoom(req, res, roomId) {
    const body = await readJsonBody(req);
    const auth = authenticateForApi(req, res, { body });
    if (!auth) return;
    const { room, peer } = auth;
    if (!checkRate(req, res, 'ip', peerKey(peer))) return;
    if (room.id !== normalizeRoomId(roomId)) throw new RoomError(403, 'FORBIDDEN', 'token is for another room');
    const patch = {};
    if (body.name !== undefined) patch.name = validateName(body.name, { fallback: room.name });
    if (body.isPublic !== undefined) patch.isPublic = Boolean(body.isPublic);
    if (body.phase !== undefined) patch.phase = String(body.phase);
    const updated = rooms.updateRoom(room.id, peer.peerId, patch);
    sendJson(req, res, 200, { ok: true, room: rooms.roomSummary(updated) });
  }

  /** Host uploads its latest authoritative snapshot (throttled client-side; memory only). */
  async function handleSaveCheckpoint(req, res, roomId) {
    const body = await readJsonBody(req);
    const auth = authenticateForApi(req, res, { body });
    if (!auth) return;
    const { room, peer } = auth;
    if (room.id !== normalizeRoomId(roomId)) throw new RoomError(403, 'FORBIDDEN', 'token is for another room');
    const k = peerKey(peer);
    if (!checkRate(req, res, 'ip', k)) return;
    if (!checkRate(req, res, 'checkpoint', k)) return;
    const saved = rooms.saveCheckpoint(room.id, peer.peerId, body.state);
    sendJson(req, res, 200, { ok: true, ...saved });
  }

  function handleGetCheckpoint(req, res, roomId) {
    const auth = authenticateForApi(req, res);
    if (!auth) return;
    const { room, peer } = auth;
    if (room.id !== normalizeRoomId(roomId)) throw new RoomError(403, 'FORBIDDEN', 'token is for another room');
    if (!checkRate(req, res, 'ip', peerKey(peer))) return;
    const cp = rooms.getCheckpoint(room.id, peer.peerId);
    if (!cp) throw new RoomError(404, 'NO_CHECKPOINT', 'no checkpoint saved for this host session');
    sendJson(req, res, 200, { ok: true, checkpoint: { state: cp.state, savedAt: cp.savedAt, lastEventId: cp.lastEventId } });
  }

  function handlePoll(req, res, url) {
    const auth = authenticateForApi(req, res);
    if (!auth) return;
    const { room, peer } = auth;
    const k = peerKey(peer);
    if (!checkRate(req, res, 'ip', k)) return;
    if (!checkRate(req, res, 'poll', k)) return;
    const hasSince = url.searchParams.has('since');
    const since = Number(url.searchParams.get('since'));
    const wait = Number(url.searchParams.get('wait') || 0);
    rooms.poll(room.id, peer.peerId, { since, hasSince, wait }, res, (r, status, payload) => sendJson(req, r, status, payload));
  }

  function handleIce(req, res) {
    const auth = authenticateForApi(req, res);
    if (!auth) return;
    const { payload, peer } = auth;
    const k = peerKey(peer);
    if (!checkRate(req, res, 'ip', k)) return;
    if (!checkRate(req, res, 'ice', k)) return;
    const iceServers = buildIceServers(config.ice, { userId: payload.playerId, nowMs: now() });
    const turn = config.ice.turn || {};
    sendJson(req, res, 200, {
      ok: true,
      iceServers,
      stunUrls: config.ice.stunUrls || [],
      turnUrls: turn.urls || [],
      hasTurn: isTurnConfigured(turn),
      ttlSec: turn.ttlSec || 3600,
      pathPolicy: config.ice.pathPolicy,
    });
  }

  /**
   * Aggregate-only NAT path telemetry (default off). Auth + per-peer buckets keep it from
   * becoming an anonymous write endpoint; stores fixed-enum counters plus bounded reason strings in memory (bounded reporter-count set, never returned in snapshots).
   */
  async function handlePathMetrics(req, res) {
    if (!pathMetrics) {
      if (!checkRate(req, res, 'ip')) return;
      return sendError(req, res, 503, 'PATH_METRICS_DISABLED', 'path metrics aggregation is disabled');
    }
    const auth = authenticateForApi(req, res);
    if (!auth) return;
    const k = peerKey(auth.peer);
    if (!checkRate(req, res, 'ip', k)) return;
    if (!checkRate(req, res, 'pathMetrics', k)) return;
    const body = await readJsonBody(req);
    const result = pathMetrics.record(auth.peer.peerId, body);
    if (!result.ok) return sendError(req, res, 400, 'BAD_METRIC', result.error);
    sendJson(req, res, 200, { ok: true, accepted: result.accepted, totals: pathMetrics.snapshot() });
  }

  /* ------------------------------- ladder ------------------------------- */

  function handleLadderList(req, res, url) {
    if (!checkRate(req, res, 'ip')) return;
    if (!ladder) return sendError(req, res, 503, 'LADDER_DISABLED', 'ladder is disabled');
    const rawLimit = Number(url.searchParams.get('limit'));
    const cap = Math.min(config.ladder.leaderboardLimit, config.ladder.defaultLimit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), config.ladder.leaderboardLimit)
      : cap;
    const board = ladder.leaderboard(limit);
    sendJson(req, res, 200, {
      ok: true,
      players: board.players,
      total: board.total,
      totalMatches: board.totalMatches,
      rules: {
        ...LADDER_RULES,
        dailyPointCap: ladder.dailyPointCap,
        tiers: LADDER_TIERS.map((t) => ({ id: t.id, name: t.name, icon: t.icon, min: t.min })),
        text: describeLadderRules({ dailyPointCap: ladder.dailyPointCap }),
      },
    });
  }

  function handleLadderPlayer(req, res, playerId) {
    if (!checkRate(req, res, 'ip')) return;
    if (!ladder) return sendError(req, res, 503, 'LADDER_DISABLED', 'ladder is disabled');
    sendJson(req, res, 200, { ok: true, player: ladder.profile(playerId) });
  }

  /** Host submits the finished online match; winner earns ladder points, matchId makes it idempotent. */
  async function handleLadderReport(req, res, roomId) {
    const body = await readJsonBody(req);
    const auth = authenticateForApi(req, res, { body });
    if (!auth) return;
    const { room, peer } = auth;
    if (room.id !== normalizeRoomId(roomId)) throw new RoomError(403, 'FORBIDDEN', 'token is for another room');
    const k = peerKey(peer);
    if (!checkRate(req, res, 'ip', k)) return;
    if (!checkRate(req, res, 'ladder', k)) return;
    if (!ladder) throw new RoomError(503, 'LADDER_DISABLED', 'ladder is disabled');
    if (room.hostPeerId !== peer.peerId) throw new RoomError(403, 'NOT_HOST', 'only the host can report a match result');
    const report = parseLadderReport(body, room, { minPlayers: LADDER_RULES.minPlayers, maxPlayers: config.limits.maxPeersPerRoom });
    // A new match result must respect a per-room pacing window (`ladder.minMatchMs`): the room
    // must be old enough for a real match to have been played, and two new results cannot be
    // settled back-to-back on the same room. Idempotent duplicates skip the window.
    if (!ladder.hasMatch(report.matchId)) {
      const minMatchMs = Math.max(0, Number(config.ladder.minMatchMs) || 0);
      if (minMatchMs > 0) {
        const anchor = Math.max(room.createdAt || 0, room.lastLadderAt || 0);
        const readyAt = anchor + minMatchMs;
        if (anchor > 0 && now() < readyAt) {
          throw new RoomError(409, 'MATCH_TOO_SOON', `match result reported too soon; retry in ${Math.ceil((readyAt - now()) / 1000)}s`);
        }
      }
    }
    const result = ladder.recordMatch({ matchId: report.matchId, roomId: room.id, players: report.players, winnerId: report.winnerId });
    if (!result.duplicate) room.lastLadderAt = now();
    log.info(`ladder match ${room.id} winner=${result.winnerId} +${result.winPoints}${result.duplicate ? ' (duplicate)' : ''}`);
    sendJson(req, res, 200, { ok: true, ...result });
  }

  /* ----------------------------- chain bank ----------------------------- */

  let chainBankSingleton = null;

  /** Lazily construct the single ChainBank (WAL + treasury key file) on first chain-bank request. */
  function getChainBank() {
    if (config.chainBank && config.chainBank.enabled === false) {
      throw new RoomError(503, 'CHAIN_BANK_DISABLED', 'chain bank is disabled');
    }
    if (!chainBankSingleton) {
      const cb = { ...DEFAULT_CHAIN_BANK_CONFIG, ...(config.chainBank || {}) };
      const cfg = { ...config, chainBank: cb };
      const walPath = cb.walFile ? resolveProjectPath(PROJECT_ROOT, cb.walFile) : '';
      const treasuryKeyFile = cb.treasuryKeyFile ? resolveProjectPath(PROJECT_ROOT, cb.treasuryKeyFile) : '';
      chainBankSingleton = new ChainBank({
        config: cfg, walPath, treasuryKeyFile, now, identity: identities, ladder,
        logger: log,
        onRoomEvent: (roomId, type, payload) => {
          const room = rooms.getRoom(roomId);
          if (room) rooms.addMessage(room, null, null, type, payload);
        },
      });
      chainBankSingleton.start();
    }
    return chainBankSingleton;
  }

  /** Translate ChainBank / ledger error shapes into RoomError so the router emits its JSON error format. */
  function mapChainBankError(err) {
    if (err instanceof RoomError) return err;
    if (err && typeof err.status === 'number') {
      return new RoomError(err.status, err.code || 'BANK_ERROR', err.message, err.details);
    }
    if (err instanceof LedgerError || (err && typeof err.code === 'string')) {
      const code = err.code || 'BANK_ERROR';
      let status = 400;
      if (['ALREADY_SETTLED', 'KEY_ALREADY_BOUND', 'SESSION_EXISTS', 'FEE_ALREADY_SUBMITTED', 'MINER_KEY_LOCKED',
        'INSUFFICIENT_BALANCE', 'BAD_STATUS', 'ALREADY_CONTINUED', 'ROOM_CHAIN_SESSION_ACTIVE', 'KEY_REBIND_BLOCKED'].includes(code)) status = 409;
      else if (code === 'BAD_FEE_SIG') status = 401;
      return new RoomError(status, code, err.message);
    }
    return err;
  }

  /** Reject cross-room access: the chain session must belong to the caller's room (anti-IDOR). */
  function requireBankSession(bank, id, room) {
    const info = bank.getSessionJson(id);
    if (info.roomId !== room.id) throw new RoomError(403, 'SESSION_ROOM_MISMATCH', 'chain session belongs to another room');
    return info;
  }

  /** Dispatch `/api/chain/bank/*`. Returns true when the response was handled. */
  async function handleChainBank(req, res, url, route) {
    const method = req.method || 'GET';
    const prefix = '/api/chain/bank';

    if (route === prefix + '/account' && method === 'GET') {
      if (!checkRate(req, res, 'ip')) return true;
      const bank = getChainBank();
      sendJson(req, res, 200, bank.accountView(url.searchParams.get('playerId') || ''));
      return true;
    }
    if (route === prefix + '/my-account' && method === 'GET') {
      const auth = authenticateForApi(req, res);
      if (!auth) return true;
      const { peer } = auth;
      if (!checkRate(req, res, 'ip', peerKey(peer))) return true;
      sendJson(req, res, 200, getChainBank().accountView(peer.playerId));
      return true;
    }
    if (route === prefix + '/active-session' && method === 'GET') {
      if (!checkRate(req, res, 'ip')) return true;
      const roomId = url.searchParams.get('roomId') || '';
      if (typeof roomId !== 'string' || !roomId || roomId.length > 64) {
        throw new RoomError(400, 'BAD_ROOM_ID', 'roomId must be a non-empty string of at most 64 chars');
      }
      sendJson(req, res, 200, getChainBank().activeSessionForRoom(roomId));
      return true;
    }
    if (route === prefix + '/register-key' && method === 'POST') {
      const body = await readJsonBody(req);
      const auth = authenticateForApi(req, res, { body });
      if (!auth) return true;
      if (typeof body.playerId !== 'string' || auth.peer.playerId !== body.playerId) {
        throw new RoomError(401, 'UNAUTHORIZED', 'token does not match playerId');
      }
      const playerId = body.playerId;
      const playerSecret = typeof body.playerSecret === 'string' ? body.playerSecret : '';
      const rec = identities.authenticate(playerId, playerSecret);
      if (!rec) throw new RoomError(401, 'UNAUTHORIZED', 'invalid player credentials');
      if (!checkRate(req, res, 'ip')) return true;
      if (!checkRate(req, res, 'chainBank', 'bind:' + playerId)) return true;
      const bank = getChainBank();
      const result = bank.bindKey({ playerId, playerSecret, chainPubkey: body.chainPubkey });
      sendJson(req, res, 200, {
        ok: true, duplicate: result.duplicate, rebound: result.rebound, chainPubkey: result.chainPubkey,
        welcomeGranted: result.welcomeGranted, balance: result.balance,
        account: { playerId, chainPubkey: result.chainPubkey, bound: true, balance: result.balance },
      });
      return true;
    }
    if (route === prefix + '/faucet' && method === 'POST') {
      const auth = authenticateForApi(req, res);
      if (!auth) return true;
      const { peer } = auth;
      if (!checkRate(req, res, 'chainBank', peerKey(peer))) return true;
      sendJson(req, res, 200, getChainBank().claimDailyFaucet(peer.playerId));
      return true;
    }
    if (route === prefix + '/session/request' && method === 'POST') {
      const body = await readJsonBody(req);
      const auth = authenticateForApi(req, res, { body });
      if (!auth) return true;
      const { room, peer } = auth;
      if (!checkRate(req, res, 'ip', peerKey(peer))) return true;
      if (!checkRate(req, res, 'chainBank', peerKey(peer))) return true;
      if (room.hostPeerId !== peer.peerId) throw new RoomError(403, 'NOT_HOST', 'only the host can request a chain session');
      const onlinePeers = [...room.peers.values()].map((p) => ({
        peerId: p.peerId, playerId: p.playerId, role: p.role || 'player', name: p.name,
      }));
      const result = getChainBank().createSessionRequest({
        roomId: room.id, onlinePeers, hostPlayerId: peer.playerId, hostPeerId: peer.peerId,
        seatPlayerIds: body.seatPlayerIds, botCount: Number(body.botCount === undefined ? 0 : body.botCount),
        settings: body.settings || {}, profile: body.profile || 'online',
        stakePerPlayer: body.stakePerPlayer === undefined ? undefined : Number(body.stakePerPlayer),
      });
      sendJson(req, res, 200, result);
      return true;
    }

    const sm = /^\/api\/chain\/bank\/session\/([0-9a-fA-F]{32})(?:\/([a-z-]+))?$/.exec(route);
    if (sm) {
      const id = sm[1].toLowerCase();
      const sub = sm[2] || null;
      if (sub === null && method === 'GET') {
        if (!checkRate(req, res, 'ip')) return true;
        sendJson(req, res, 200, getChainBank().getSessionJson(id));
        return true;
      }
      if (sub === 'blocks' && method === 'GET') {
        if (!checkRate(req, res, 'ip')) return true;
        const rawFrom = url.searchParams.get('fromEpoch');
        const fromEpoch = rawFrom === null || rawFrom === '' ? 0 : Number(rawFrom);
        sendJson(req, res, 200, getChainBank().getVerifiedBlocks(id, fromEpoch));
        return true;
      }
      if (sub && method === 'POST') {
        const cb = config.chainBank || {};
        const maxBytes = sub === 'settle' ? (cb.maxSettleBodyBytes || 8388608)
          : sub === 'sync-blocks' ? (cb.maxSyncBodyBytes || 2097152) : config.limits.maxBodyBytes;
        const body = await readJsonBody(req, { maxBytes });
        const auth = authenticateForApi(req, res, { body });
        if (!auth) return true;
        const { room, peer } = auth;
        const bank = getChainBank();
        requireBankSession(bank, id, room);
        switch (sub) {
          case 'miner-key':
            if (!checkRate(req, res, 'ip', peerKey(peer))) return true;
            sendJson(req, res, 200, bank.submitMinerKey({
              sessionIdHex: id, peerId: peer.peerId, minerId: Number(body.minerId), pubkeyHex: body.pubkeyHex,
              phase: body.phase === 'continue' ? 'continue' : 'initial',
            }));
            return true;
          case 'submit-fee':
            if (!checkRate(req, res, 'ip', peerKey(peer))) return true;
            sendJson(req, res, 200, bank.submitFee({
              sessionIdHex: id, playerId: peer.playerId, pid: Number(body.pid), feeRecordHex: body.feeRecordHex,
            }));
            return true;
          case 'activate':
            if (!checkRate(req, res, 'ip', peerKey(peer))) return true;
            sendJson(req, res, 200, bank.activateSessionIfReady(id));
            return true;
          case 'cancel':
            if (!checkRate(req, res, 'ip', peerKey(peer))) return true;
            sendJson(req, res, 200, bank.cancelSession({
              sessionIdHex: id, requesterPeerId: peer.peerId, hostPeerId: room.hostPeerId,
              reason: typeof body.reason === 'string' ? body.reason : 'cancelled',
            }));
            return true;
          case 'settle':
            if (!checkRate(req, res, 'chainBank', peerKey(peer))) return true;
            sendJson(req, res, 200, bank.settleSessionWithReplay({
              sessionIdHex: id, endBlockHex: body.endBlock, rewards: body.rewards, blocks: body.blocks,
            }));
            return true;
          case 'sync-blocks':
            if (!checkRate(req, res, 'ip', peerKey(peer))) return true;
            sendJson(req, res, 200, bank.submitBlocks({ sessionIdHex: id, blocks: body.blocks }));
            return true;
          case 'continue':
            if (!checkRate(req, res, 'ip', peerKey(peer))) return true;
            sendJson(req, res, 200, bank.continueSession({
              sessionIdHex: id, requesterPeerId: peer.peerId, hostPeerId: room.hostPeerId,
            }));
            return true;
          case 'continue-prepare':
            if (!checkRate(req, res, 'ip', peerKey(peer))) return true;
            sendJson(req, res, 200, bank.continuePrepare({
              sessionIdHex: id, onlinePeerIds: [...room.peers.keys()], requesterPeerId: peer.peerId, hostPeerId: room.hostPeerId,
            }));
            return true;
          default:
            break;
        }
      }
    }
    sendError(req, res, 404, 'NOT_FOUND', 'unknown route: ' + route);
    return true;
  }

  /* ------------------------------- static ------------------------------- */

  async function serveStatic(req, res, url) {
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return sendError(req, res, 400, 'BAD_REQUEST', 'bad path'); }
    let filePath = null;
    if (pathname === '/' || pathname === '/index.html') filePath = path.join(publicDir, 'index.html');
    else if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    else if (pathname.startsWith('/shared/')) filePath = path.join(sharedDir, pathname.slice('/shared/'.length));
    else if (pathname.startsWith('/chain/')) {
      const name = pathname.slice('/chain/'.length);
      // Only browser-safe chain modules are published; Node-only ledger/key files stay private.
      if (!BROWSER_CHAIN_FILES.includes(name)) return sendError(req, res, 404, 'NOT_FOUND', 'file not found');
      filePath = path.join(chainDir, name);
    }
    else if (pathname.startsWith('/js/') || pathname === '/styles.css' || pathname === '/config.js') filePath = path.join(publicDir, pathname.slice(1));
    if (!filePath) return false;
    const resolved = path.resolve(filePath);
    const inPublic = resolved === publicDir || resolved.startsWith(publicDir + path.sep);
    const inShared = resolved === sharedDir || resolved.startsWith(sharedDir + path.sep);
    const inChain = resolved === chainDir || resolved.startsWith(chainDir + path.sep);
    if (!inPublic && !inShared && !inChain) return sendError(req, res, 403, 'FORBIDDEN', 'forbidden path');
    if (pathname.includes('..') || pathname.includes('\u0000')) return sendError(req, res, 400, 'BAD_REQUEST', 'bad path');
    let stat;
    try { stat = await fsp.stat(resolved); } catch { return sendError(req, res, 404, 'NOT_FOUND', 'file not found'); }
    if (!stat.isFile()) return sendError(req, res, 404, 'NOT_FOUND', 'file not found');
    let buf;
    try { buf = await fsp.readFile(resolved); } catch { return sendError(req, res, 404, 'NOT_FOUND', 'file not found'); }
    const etag = base64Etag(buf);
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); res.end(); return true; }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
      'ETag': etag,
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
    return true;
  }

  /* ------------------------------- router ------------------------------- */

  const server = http.createServer(async (req, res) => {
    const t0 = now();
    try {
      const host = req.headers.host || 'localhost';
      let url;
      try { url = new URL(req.url, 'http://' + host); } catch { return sendError(req, res, 400, 'BAD_REQUEST', 'bad url'); }
      const route = url.pathname;
      const origin = req.headers.origin;
      res.originAllowed = origin && allowedOrigins.has(origin) ? origin : null;

      // Global security headers
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
      // HSTS only on responses that actually travelled over TLS (proxies terminate TLS upstream).
      if (isHttpsRequest(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      if (res.originAllowed) {
        res.setHeader('Access-Control-Allow-Origin', res.originAllowed);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,OPTIONS');
      }
      if (config.server.securityHeaders !== false) {
        const connect = ["'self'", ...(config.server.csp.connectSrc || [])].join(' ');
        res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src ${connect}; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
      }

      if (req.method === 'OPTIONS') {
        if (origin && !res.originAllowed) return sendError(req, res, 403, 'CORS_FORBIDDEN', 'origin not allowed');
        res.writeHead(204); res.end(); return;
      }

      if (route.startsWith('/api/')) {
        // Unauthenticated endpoints are limited per IP. Authenticated endpoints authenticate
        // first and then consume peer-keyed buckets (invalid tokens are still charged to the
        // per-IP bucket inside authenticateForApi).
        if (route === '/api/health' && req.method === 'GET') {
          if (!checkRate(req, res, 'ip')) return;
          const stats = rooms.stats();
          const storeHealth = (store) => (store && store.persister ? {
            persistent: Boolean(store.file),
            pending: Boolean(store.persister.pending),
            writes: Number(store.persister.writes || 0),
            lastErrorCode: store.persister.lastErrorCode || null,
          } : null);
          const persistIdentity = storeHealth(identities);
          const persistLadder = storeHealth(ladder);
          const persistenceOk = [persistIdentity, persistLadder].every((s) => !s || s.lastErrorCode === null);
          return sendJson(req, res, 200, {
            ok: true, app: 'pummel-p2p', version: APP_VERSION,
            uptimeSec: Math.round((now() - startedAt) / 1000),
            rooms: rooms.size,
            peers: stats.peers,
            players: stats.players,
            spectators: stats.spectators,
            activePolls: stats.waiters,
            historyMessages: stats.historyMessages,
            historyBytes: stats.historyBytes,
            checkpoints: stats.checkpoints,
            ladderPlayers: ladder ? ladder.size : 0,
            ladderMatches: ladder ? ladder.matchCount : 0,
            rateLimited: rateLimitedTotal,
            persistenceOk,
            persistence: { identity: persistIdentity, ladder: persistLadder },
          });
        }
        if (route === '/api/config' && req.method === 'GET') {
          if (!checkRate(req, res, 'ip')) return;
          return sendJson(req, res, 200, {
            ok: true, app: 'pummel-p2p', version: APP_VERSION,
            maxPeers: config.limits.maxPeersPerRoom,
            minPeers: config.limits.minPeersPerRoom,
            nameMaxLen: config.limits.nameMaxLen || NAME_MAX_DEFAULT,
            roomNameMaxLen: config.limits.roomNameMaxLen,
            maxWaitMs: config.limits.maxWaitMs,
            maxBodyBytes: config.limits.maxBodyBytes,
            ladderEnabled: Boolean(ladder),
            identityNameMax: IDENTITY_NAME_MAX,
            pathMetricsEnabled: Boolean(pathMetrics),
          });
        }
        if (route === '/api/identity' && req.method === 'POST') return await handleIdentityCreate(req, res);
        if (route === '/api/identity' && req.method === 'PATCH') return await handleIdentityUpdate(req, res);
        if (route === '/api/identity/login' && req.method === 'POST') return await handleIdentityLogin(req, res);
        if (route === '/api/rooms' && req.method === 'GET') {
          if (!checkRate(req, res, 'ip')) return;
          return sendJson(req, res, 200, { ok: true, rooms: rooms.listRooms(), maxPeers: config.limits.maxPeersPerRoom });
        }
        if (route === '/api/rooms' && req.method === 'POST') return await handleCreateRoom(req, res);

        let m = /^\/api\/rooms\/([A-Za-z0-9_-]{1,32})\/join$/.exec(route);
        if (m && req.method === 'POST') {
          const roomId = normalizeRoomId(m[1]);
          if (!ROOM_ID_RE.test(roomId)) return sendError(req, res, 400, 'INVALID_ROOM', 'invalid room id');
          return await handleJoinRoom(req, res, roomId);
        }
        m = /^\/api\/rooms\/([A-Za-z0-9_-]{1,32})\/kick$/.exec(route);
        if (m && req.method === 'POST') return await handleKick(req, res, m[1]);
        m = /^\/api\/rooms\/([A-Za-z0-9_-]{1,32})\/checkpoint$/.exec(route);
        if (m && req.method === 'PUT') return await handleSaveCheckpoint(req, res, m[1]);
        if (m && req.method === 'GET') return handleGetCheckpoint(req, res, m[1]);
        m = /^\/api\/rooms\/([A-Za-z0-9_-]{1,32})$/.exec(route);
        if (m && req.method === 'GET') {
          if (!checkRate(req, res, 'ip')) return;
          const room = rooms.getRoom(m[1]);
          if (!room) return sendError(req, res, 404, 'ROOM_NOT_FOUND', 'room not found');
          return sendJson(req, res, 200, { ok: true, room: rooms.roomSummary(room), peers: rooms.publicPeers(room), hostPeerId: room.hostPeerId });
        }
        if (m && req.method === 'PATCH') return await handlePatchRoom(req, res, m[1]);

        if (route === '/api/ladder' && req.method === 'GET') return handleLadderList(req, res, url);
        m = /^\/api\/ladder\/player\/([A-Za-z0-9_-]{6,48})$/.exec(route);
        if (m && req.method === 'GET') return handleLadderPlayer(req, res, m[1]);
        m = /^\/api\/rooms\/([A-Za-z0-9_-]{1,32})\/ladder\/report$/.exec(route);
        if (m && req.method === 'POST') return await handleLadderReport(req, res, m[1]);

        if (route === '/api/signal' && req.method === 'POST') return await handleSignal(req, res);
        if (route === '/api/poll' && req.method === 'GET') return handlePoll(req, res, url);
        if (route === '/api/leave' && req.method === 'POST') return await handleLeave(req, res);
        if (route === '/api/ice' && req.method === 'GET') return handleIce(req, res);
        if (route === '/api/metrics/path' && req.method === 'POST') return await handlePathMetrics(req, res);
        // Session resume: lets a refreshed guest validate its stored token and restore peer identity.
        if (route === '/api/session' && req.method === 'GET') {
          const auth = authenticateForApi(req, res);
          if (!auth) return;
          const { room, peer } = auth;
          if (!checkRate(req, res, 'ip', peerKey(peer))) return;
          peer.lastSeen = now();
          return sendJson(req, res, 200, {
            ok: true,
            room: rooms.roomSummary(room),
            peerId: peer.peerId,
            role: peer.role,
            peers: rooms.publicPeers(room),
            hostPeerId: room.hostPeerId,
            seq: room.seq,
            expiresIn: config.server.tokenTtlSec,
          });
        }
        if (route.startsWith('/api/chain/bank/')) {
          try {
            return await handleChainBank(req, res, url, route);
          } catch (err) {
            throw mapChainBankError(err);
          }
        }
        return sendError(req, res, 404, 'NOT_FOUND', 'unknown route: ' + route);
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        const handled = await serveStatic(req, res, url);
        if (handled !== false) return;
      }
      if (!res.writableEnded) sendError(req, res, 404, 'NOT_FOUND', 'not found');
    } catch (err) {
      if (res.headersSent || res.writableEnded) { try { res.end(); } catch { /* ignore */ } return; }
      if (err instanceof RoomError) return sendError(req, res, err.status, err.code, err.message, {}, err.details);
      log.error('request failed:', err && err.stack ? err.stack : err);
      sendError(req, res, 500, 'INTERNAL', 'internal server error');
    } finally {
      if (logLevelDebug(log)) log.debug(`${req.method} ${req.url} ${res.statusCode} ${now() - t0}ms`);
    }
  });

  // Slowloris / slow-body hardening: bounded header and whole-request time, short idle keep-alive.
  // Long-poll waits are responses (max 8s), not request upload time, so 30s never cuts them off.
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 100;

  rooms.startSweeper();

  function close() {
    if (chainBankSingleton) {
      chainBankSingleton.stop();
      chainBankSingleton = null;
    }
    return Promise.all([
      identities.flush(),
      ladder ? ladder.flush() : Promise.resolve(),
      new Promise((resolve) => {
        rooms.close();
        limiter.close();
        server.close(() => resolve());
        // Do not wait forever for keep-alive / long-poll sockets.
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
    ]).then(() => undefined);
  }

  return {
    server, rooms, limiter, config, ladder, identities, close, log,
    get pathMetrics() { return pathMetrics; },
    get chainBank() { return chainBankSingleton; },
  };
}

function logLevelDebug(log) {
  return Boolean(log && log.debugEnabled);
}

export async function listen(app, { port, host } = {}) {
  const p = port === undefined ? app.config.server.port : port;
  const h = host === undefined ? app.config.server.host : host;
  const isEphemeral = Number(p) === 0;
  for (let attempt = 0; ; attempt += 1) {
    const addr = await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(p, h, () => {
        app.server.removeListener('error', reject);
        resolve(app.server.address());
      });
    });
    if (!isEphemeral || !addr || !isForbiddenFetchPort(addr.port) || attempt >= 19) return addr;
    await new Promise((resolve) => app.server.close(() => resolve()));
  }
}