import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROJECT_ROOT, resolveProjectPath } from './config.js';
import { createLogger } from './logger.js';
import { signToken, verifyToken, bearerFromHeader } from './auth.js';
import { TokenBucketLimiter, buildLimiterConfig } from './rate-limit.js';
import { buildIceServers, isTurnConfigured } from './turn.js';
import { RoomManager, RoomError, normalizeRoomId, ROOM_ID_RE } from './rooms.js';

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

export function createApp(config, { logger, now = () => Date.now(), secret } = {}) {
  const log = logger || createLogger(config.log);
  const tokenSecret = secret || config.server.secret || crypto.randomBytes(32).toString('hex');
  if (!secret && (!config.server.secret || config.server.secret.length < 8)) {
    log.warn('server.secret is empty: generated an ephemeral secret (tokens invalidate on restart). Set P2P_SECRET in production.');
  }
  const publicDir = resolveProjectPath(PROJECT_ROOT, config.server.publicDir);
  const sharedDir = resolveProjectPath(PROJECT_ROOT, config.server.sharedDir);
  const rooms = new RoomManager(config, { now, logger: log });
  const limiter = new TokenBucketLimiter({ now });
  limiter.configure(buildLimiterConfig(config.rateLimit));
  const startedAt = now();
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

  function sendError(req, res, status, code, message, extraHeaders = {}) {
    sendJson(req, res, status, { ok: false, error: { code, message } }, extraHeaders);
  }

  function getIp(req) {
    if (config.server.trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.length) return xff.split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }

  function readJsonBody(req, { allowPlain = false } = {}) {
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
        if (size > config.limits.maxBodyBytes) {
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
    if (!room || !peer) throw new RoomError(404, 'PEER_GONE', 'room or peer not found, re-join required');
    if (peer.playerId !== payload.playerId) throw new RoomError(401, 'UNAUTHORIZED', 'token does not match peer identity');
    return { payload, room, peer };
  }

  function checkRate(req, res, bucket) {
    if (!config.rateLimit.enabled) return true;
    const result = limiter.consume(bucket, getIp(req));
    if (result.allowed) return true;
    const retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    sendError(req, res, 429, 'RATE_LIMITED', 'too many requests, slow down', { 'Retry-After': String(retryAfter) });
    return false;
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

  function validateName(name, { fallback = '玩家' } = {}) {
    const max = config.limits.nameMaxLen || NAME_MAX_DEFAULT;
    let n = String(name === undefined || name === null ? '' : name).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
    if (!n) n = fallback;
    return n;
  }

  function tokenFromBearer(req, body) {
    return bearerFromHeader(req.headers.authorization) || (body && typeof body.token === 'string' ? body.token : null);
  }

  /* ----------------------------- API handlers ----------------------------- */

  async function handleCreateRoom(req, res) {
    if (!checkRate(req, res, 'roomCreate')) return;
    const body = await readJsonBody(req);
    const hostName = validateName(body.name, { fallback: '房主' });
    const playerId = validatePlayerId(body.playerId);
    const roomName = validateName(body.roomName, { fallback: hostName + '的派对' });
    const password = typeof body.password === 'string' ? body.password.slice(0, 32) : '';
    const maxPeers = body.maxPeers === undefined ? undefined : Number(body.maxPeers);
    const { room, peer } = rooms.createRoom({
      name: roomName, roomName, hostName, playerId,
      isPublic: body.public !== false,
      password,
      maxPeers: maxPeers === undefined ? undefined : Math.floor(maxPeers),
    });
    const token = issueToken(room, peer);
    log.info(`room created ${room.id} by ${peer.name} (${peer.peerId})`);
    sendJson(req, res, 201, {
      ok: true,
      room: rooms.roomSummary(room),
      peerId: peer.peerId,
      token,
      peers: rooms.publicPeers(room),
      hostPeerId: room.hostPeerId,
      seq: room.seq,
      expiresIn: config.server.tokenTtlSec,
    });
  }

  async function handleJoinRoom(req, res, roomId) {
    if (!checkRate(req, res, 'join')) return;
    const body = await readJsonBody(req);
    const name = validateName(body.name, { fallback: '玩家' });
    const playerId = validatePlayerId(body.playerId);
    const password = typeof body.password === 'string' ? body.password : '';
    const { room, peer } = rooms.joinRoom(roomId, { name, playerId, password });
    const token = issueToken(room, peer);
    log.info(`peer joined room ${room.id}: ${peer.name} (${peer.peerId})`);
    sendJson(req, res, 200, {
      ok: true,
      room: rooms.roomSummary(room),
      peerId: peer.peerId,
      token,
      peers: rooms.publicPeers(room),
      hostPeerId: room.hostPeerId,
      seq: room.seq,
      expiresIn: config.server.tokenTtlSec,
    });
  }

  async function handleSignal(req, res) {
    if (!checkRate(req, res, 'signal')) return;
    const body = await readJsonBody(req);
    const { room, peer } = authenticate(req, { body });
    const type = String(body.type || '');
    const to = body.to ? String(body.to) : null;
    if (body.data !== undefined && body.data !== null) {
      const raw = JSON.stringify(body.data);
      if (raw.length > config.limits.maxBodyBytes) throw new RoomError(413, 'DATA_TOO_LARGE', 'signal data too large');
    }
    const message = rooms.signal(room, peer.peerId, type, to, body.data === undefined ? null : body.data);
    peer.lastSeen = now();
    sendJson(req, res, 200, { ok: true, seq: message.seq, broadcast: !to });
  }

  async function handleLeave(req, res) {
    const body = await readJsonBody(req, { allowPlain: true });
    const { room, peer } = authenticate(req, { body });
    rooms.leave(room.id, peer.peerId, 'left');
    sendJson(req, res, 200, { ok: true });
  }

  async function handleKick(req, res, roomId) {
    const body = await readJsonBody(req);
    const { room, peer } = authenticate(req, { body });
    if (room.id !== normalizeRoomId(roomId)) throw new RoomError(403, 'FORBIDDEN', 'token is for another room');
    // authenticate ignores player-level; rooms.kick verifies host identity
    rooms.kick(room.id, peer.peerId, String(body.peerId || ''));
    sendJson(req, res, 200, { ok: true });
  }

  async function handlePatchRoom(req, res, roomId) {
    const body = await readJsonBody(req);
    const { room, peer } = authenticate(req, { body });
    if (room.id !== normalizeRoomId(roomId)) throw new RoomError(403, 'FORBIDDEN', 'token is for another room');
    const patch = {};
    if (body.name !== undefined) patch.name = validateName(body.name, { fallback: room.name });
    if (body.isPublic !== undefined) patch.isPublic = Boolean(body.isPublic);
    if (body.phase !== undefined) patch.phase = String(body.phase);
    const updated = rooms.updateRoom(room.id, peer.peerId, patch);
    sendJson(req, res, 200, { ok: true, room: rooms.roomSummary(updated) });
  }

  function handlePoll(req, res, url) {
    if (!checkRate(req, res, 'poll')) return;
    const { room, peer } = authenticate(req);
    const hasSince = url.searchParams.has('since');
    const since = Number(url.searchParams.get('since'));
    const wait = Number(url.searchParams.get('wait') || 0);
    rooms.poll(room.id, peer.peerId, { since, hasSince, wait }, res, (r, status, payload) => sendJson(req, r, status, payload));
  }

  function handleIce(req, res) {
    if (!checkRate(req, res, 'ice')) return;
    const { payload } = authenticate(req);
    const iceServers = buildIceServers(config.ice, { userId: payload.playerId, nowMs: now() });
    const turn = config.ice.turn || {};
    sendJson(req, res, 200, {
      ok: true,
      iceServers,
      stunUrls: config.ice.stunUrls || [],
      turnUrls: turn.urls || [],
      hasTurn: isTurnConfigured(turn),
      ttlSec: turn.ttlSec || 3600,
    });
  }

  /* ------------------------------- static ------------------------------- */

  async function serveStatic(req, res, url) {
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return sendError(req, res, 400, 'BAD_REQUEST', 'bad path'); }
    let filePath = null;
    if (pathname === '/' || pathname === '/index.html') filePath = path.join(publicDir, 'index.html');
    else if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    else if (pathname.startsWith('/shared/')) filePath = path.join(sharedDir, pathname.slice('/shared/'.length));
    else if (pathname.startsWith('/js/') || pathname === '/styles.css' || pathname === '/config.js') filePath = path.join(publicDir, pathname.slice(1));
    if (!filePath) return false;
    const resolved = path.resolve(filePath);
    const inPublic = resolved === publicDir || resolved.startsWith(publicDir + path.sep);
    const inShared = resolved === sharedDir || resolved.startsWith(sharedDir + path.sep);
    if (!inPublic && !inShared) return sendError(req, res, 403, 'FORBIDDEN', 'forbidden path');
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
      if (res.originAllowed) {
        res.setHeader('Access-Control-Allow-Origin', res.originAllowed);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,OPTIONS');
      }
      if (config.server.securityHeaders !== false) {
        const connect = ["'self'", ...(config.server.csp.connectSrc || [])].join(' ');
        res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src ${connect}; frame-ancestors 'none'; base-uri 'none'`);
      }

      if (req.method === 'OPTIONS') {
        if (origin && !res.originAllowed) return sendError(req, res, 403, 'CORS_FORBIDDEN', 'origin not allowed');
        res.writeHead(204); res.end(); return;
      }

      if (route.startsWith('/api/')) {
        if (!checkRate(req, res, 'ip')) return;
        if (route === '/api/health' && req.method === 'GET') {
          return sendJson(req, res, 200, { ok: true, app: 'pummel-p2p', version: APP_VERSION, uptimeSec: Math.round((now() - startedAt) / 1000), rooms: rooms.size });
        }
        if (route === '/api/config' && req.method === 'GET') {
          return sendJson(req, res, 200, {
            ok: true, app: 'pummel-p2p', version: APP_VERSION,
            maxPeers: config.limits.maxPeersPerRoom,
            minPeers: config.limits.minPeersPerRoom,
            nameMaxLen: config.limits.nameMaxLen || NAME_MAX_DEFAULT,
            roomNameMaxLen: config.limits.roomNameMaxLen,
            maxWaitMs: config.limits.maxWaitMs,
            maxBodyBytes: config.limits.maxBodyBytes,
          });
        }
        if (route === '/api/rooms' && req.method === 'GET') {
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
        m = /^\/api\/rooms\/([A-Za-z0-9_-]{1,32})$/.exec(route);
        if (m && req.method === 'GET') {
          const room = rooms.getRoom(m[1]);
          if (!room) return sendError(req, res, 404, 'ROOM_NOT_FOUND', 'room not found');
          return sendJson(req, res, 200, { ok: true, room: rooms.roomSummary(room), peers: rooms.publicPeers(room), hostPeerId: room.hostPeerId });
        }
        if (m && req.method === 'PATCH') return await handlePatchRoom(req, res, m[1]);

        if (route === '/api/signal' && req.method === 'POST') return await handleSignal(req, res);
        if (route === '/api/poll' && req.method === 'GET') return handlePoll(req, res, url);
        if (route === '/api/leave' && req.method === 'POST') return await handleLeave(req, res);
        if (route === '/api/ice' && req.method === 'GET') return handleIce(req, res);
        // Session resume: lets a refreshed guest validate its stored token and restore peer identity.
        if (route === '/api/session' && req.method === 'GET') {
          const { room, peer } = authenticate(req);
          peer.lastSeen = now();
          return sendJson(req, res, 200, {
            ok: true,
            room: rooms.roomSummary(room),
            peerId: peer.peerId,
            peers: rooms.publicPeers(room),
            hostPeerId: room.hostPeerId,
            seq: room.seq,
            expiresIn: config.server.tokenTtlSec,
          });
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
      if (err instanceof RoomError) return sendError(req, res, err.status, err.code, err.message);
      log.error('request failed:', err && err.stack ? err.stack : err);
      sendError(req, res, 500, 'INTERNAL', 'internal server error');
    } finally {
      if (logLevelDebug(log)) log.debug(`${req.method} ${req.url} ${res.statusCode} ${now() - t0}ms`);
    }
  });

  rooms.startSweeper();

  function close() {
    return new Promise((resolve) => {
      rooms.close();
      limiter.close();
      server.close(() => resolve());
      // Do not wait forever for keep-alive / long-poll sockets.
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }

  return { server, rooms, limiter, config, close, log };
}

function logLevelDebug(log) {
  return Boolean(log && log.debugEnabled);
}

export function listen(app, { port, host } = {}) {
  const p = port === undefined ? app.config.server.port : port;
  const h = host === undefined ? app.config.server.host : host;
  return new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(p, h, () => {
      app.server.removeListener('error', reject);
      resolve(app.server.address());
    });
  });
}