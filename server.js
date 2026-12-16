'use strict';

/**
 * P2P signaling server.
 *
 * Provides HTTP-based WebRTC signaling (join / signal / long-poll / leave) and serves
 * the browser test page. No external dependencies, Node.js 20 compatible.
 *
 * Delivery model: every room keeps a short message history and each peer polls with a
 * `since` cursor, so a long-poll that the gateway times out never loses a message.
 *
 * Signaling state is kept in process memory, so this service is designed for a single
 * instance. Room state is disposable: a restart simply drops pending sessions.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '0.0.0.0';

const MAX_PEERS = 2;
const MAX_WAIT_MS = 8000;
const MAX_HISTORY = 500;
const MAX_BODY_BYTES = 64 * 1024;

// A peer refreshing its long-poll at most every MAX_WAIT_MS is alive; anything silent
// for longer is a closed tab or a dropped network path.
const PEER_STALE_MS = 45000;
const SWEEP_INTERVAL_MS = 15000;
const ROOM_IDLE_MS = 15 * 60 * 1000;

const ROOM_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SIGNAL_TYPES = new Set(['offer', 'answer', 'candidate', 'reset', 'relay', 'bye']);

const DEFAULT_STUN = 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302';
const STUN_URLS = (process.env.STUN_URLS || DEFAULT_STUN)
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

// Optional TURN relay. STUN alone cannot connect two peers that both sit behind
// symmetric NAT; point these at your own TURN service to make that case work.
const TURN_URLS = (process.env.TURN_URLS || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);
const TURN_USERNAME = process.env.TURN_USERNAME || '';
const TURN_CREDENTIAL = process.env.TURN_CREDENTIAL || '';

function buildIceServers() {
  const servers = [];
  if (STUN_URLS.length > 0) servers.push({ urls: STUN_URLS });
  if (TURN_URLS.length > 0 && TURN_USERNAME) {
    servers.push({ urls: TURN_URLS, username: TURN_USERNAME, credential: TURN_CREDENTIAL });
  }
  return servers;
}

const INDEX_HTML = path.join(__dirname, 'index.html');

/** roomId -> { createdAt, updatedAt, seq, history: Message[], peers: Map<peerId, peer> } */
const rooms = new Map();

function touch(room) {
  room.updatedAt = Date.now();
}

function peerIds(room) {
  return [...room.peers.keys()];
}

function wakePeer(peer) {
  if (!peer.waiter) return;
  const waiter = peer.waiter;
  peer.waiter = null;
  clearTimeout(waiter.timer);
  waiter.reply();
}

function addMessage(room, from, to, type, data) {
  room.seq += 1;
  const message = { seq: room.seq, from, to: to || null, type, data: data === undefined ? null : data, ts: Date.now() };
  room.history.push(message);
  if (room.history.length > MAX_HISTORY) room.history.shift();
  touch(room);
  for (const peer of room.peers.values()) wakePeer(peer);
  return message;
}

function removePeer(roomId, peerId) {
  const room = rooms.get(roomId);
  if (!room) return;
  const peer = room.peers.get(peerId);
  if (!peer) return;
  if (peer.waiter) {
    clearTimeout(peer.waiter.timer);
    peer.waiter = null;
  }
  room.peers.delete(peerId);
  touch(room);
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  });
  res.end(body);
}

function fail(res, status, code, message) {
  json(res, status, { ok: false, error: { code, message } });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function handleJoin(body) {
  const roomId = String(body.room || '').trim();
  if (!ROOM_ID_RE.test(roomId)) {
    return { status: 400, payload: { ok: false, error: { code: 'INVALID_ROOM', message: 'room must be 1-32 chars of A-Z a-z 0-9 _ -' } } };
  }

  let room = rooms.get(roomId);
  if (!room) {
    room = { createdAt: Date.now(), updatedAt: Date.now(), seq: 0, history: [], peers: new Map() };
    rooms.set(roomId, room);
  }
  if (room.peers.size >= MAX_PEERS) {
    return {
      status: 409,
      payload: {
        ok: false,
        error: { code: 'ROOM_FULL', message: 'room already has 2 peers; a closed tab is cleaned up automatically after 45s' },
      },
    };
  }

  const peerId = 'p' + crypto.randomBytes(4).toString('hex');
  const others = peerIds(room);
  room.peers.set(peerId, { joinedAt: Date.now(), lastSeen: Date.now(), waiter: null });
  touch(room);
  addMessage(room, peerId, null, 'peer-joined', { peerId });

  return {
    status: 200,
    payload: {
      ok: true,
      room: roomId,
      peerId,
      peers: others,
      seq: room.seq,
      role: others.length === 0 ? 'offerer' : 'answerer',
    },
  };
}

function handleSignal(body) {
  const roomId = String(body.room || '');
  const from = String(body.from || '');
  const type = String(body.type || '');
  const room = rooms.get(roomId);
  const sender = room && room.peers.get(from);

  if (!room || !sender) {
    return { status: 404, payload: { ok: false, error: { code: 'PEER_GONE', message: 'room or peer not found, re-join required' } } };
  }
  if (!SIGNAL_TYPES.has(type)) {
    return { status: 400, payload: { ok: false, error: { code: 'INVALID_TYPE', message: 'unsupported signal type' } } };
  }

  sender.lastSeen = Date.now();
  const to = body.to ? String(body.to) : null;
  if (to && !room.peers.has(to)) {
    return { status: 409, payload: { ok: false, error: { code: 'PEER_NOT_FOUND', message: 'target peer is no longer in the room' } } };
  }
  const message = addMessage(room, from, to, type, body.data);

  return { status: 200, payload: { ok: true, seq: message.seq, broadcast: !to } };
}

function handlePoll(req, res, url) {
  const roomId = String(url.searchParams.get('room') || '');
  const peerId = String(url.searchParams.get('peer') || '');
  const wait = Math.min(Math.max(Number(url.searchParams.get('wait') || 0), 0), MAX_WAIT_MS);
  const sinceParam = Number(url.searchParams.get('since'));
  const room = rooms.get(roomId);
  const peer = room && room.peers.get(peerId);

  if (!room || !peer) {
    return fail(res, 404, 'PEER_GONE', 'room or peer not found, re-join required');
  }

  // Without a cursor only new messages are returned; a reconnecting client keeps its
  // last seen seq and therefore never loses a message.
  const cursor = Number.isFinite(sinceParam) && sinceParam > 0 ? sinceParam : room.seq;
  peer.lastSeen = Date.now();
  touch(room);

  const reply = () => {
    if (res.writableEnded) return;
    const messages = room.history.filter(
      (m) => m.seq > cursor && m.from !== peerId && (!m.to || m.to === peerId)
    );
    json(res, 200, { ok: true, messages, peers: peerIds(room), seq: room.seq });
  };

  if (peer.waiter) {
    clearTimeout(peer.waiter.timer);
    peer.waiter = null;
  }

  const pending = room.history.some((m) => m.seq > cursor && m.from !== peerId && (!m.to || m.to === peerId));
  if (pending || wait === 0) {
    reply();
    return undefined;
  }

  const waiter = {
    reply,
    timer: setTimeout(() => {
      if (peer.waiter === waiter) peer.waiter = null;
      reply();
    }, wait),
  };
  peer.waiter = waiter;

  res.on('close', () => {
    if (peer.waiter === waiter) {
      clearTimeout(waiter.timer);
      peer.waiter = null;
    }
  });
  return undefined;
}

function handleLeave(body) {
  const roomId = String(body.room || '');
  const peerId = String(body.from || body.peer || '');
  const room = rooms.get(roomId);
  if (room && room.peers.has(peerId)) {
    addMessage(room, peerId, null, 'bye', { reason: 'left' });
    removePeer(roomId, peerId);
    if (room.peers.size === 0) rooms.delete(roomId);
  }
  return { status: 200, payload: { ok: true } };
}

function listRooms() {
  const items = [];
  for (const [roomId, room] of rooms) {
    if (room.peers.size === 0) continue;
    items.push({
      room: roomId,
      peers: room.peers.size,
      maxPeers: MAX_PEERS,
      full: room.peers.size >= MAX_PEERS,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
    });
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return items.slice(0, 100);
}

function sendHtml(req, res) {
  fs.readFile(INDEX_HTML, (err, buf) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('index.html not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const route = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'content-type',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    });
    res.end();
    return;
  }

  try {
    if ((route === '/' || route === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendHtml(req, res);
    }
    if (route === '/healthz') {
      return json(res, 200, { ok: true, rooms: rooms.size, uptime_s: Math.round(process.uptime()) });
    }
    if (route === '/api/ice' && req.method === 'GET') {
      return json(res, 200, {
        ok: true,
        iceServers: buildIceServers(),
        stunUrls: STUN_URLS,
        turnUrls: TURN_URLS,
        hasTurn: TURN_URLS.length > 0 && Boolean(TURN_USERNAME),
      });
    }
    if (route === '/api/poll' && req.method === 'GET') {
      return handlePoll(req, res, url);
    }
    if (route === '/api/join' && req.method === 'POST') {
      const result = handleJoin(await readJsonBody(req));
      return json(res, result.status, result.payload);
    }
    if (route === '/api/signal' && req.method === 'POST') {
      const result = handleSignal(await readJsonBody(req));
      return json(res, result.status, result.payload);
    }
    if (route === '/api/leave' && req.method === 'POST') {
      const result = handleLeave(await readJsonBody(req));
      return json(res, result.status, result.payload);
    }
    if (route === '/api/rooms' && req.method === 'GET') {
      return json(res, 200, { ok: true, rooms: listRooms(), maxPeers: MAX_PEERS });
    }
    return fail(res, 404, 'NOT_FOUND', 'unknown route: ' + route);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    return fail(res, status, status === 500 ? 'INTERNAL' : 'BAD_REQUEST', err && err.message ? err.message : 'internal error');
  }
});

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [roomId, room] of rooms) {
    for (const [peerId, peer] of [...room.peers.entries()]) {
      if (now - peer.lastSeen > PEER_STALE_MS) {
        console.log('evict stale peer ' + peerId + ' in room ' + roomId);
        addMessage(room, peerId, null, 'bye', { reason: 'timeout' });
        removePeer(roomId, peerId);
      }
    }
    if (room.peers.size === 0 && now - room.updatedAt > ROOM_IDLE_MS) rooms.delete(roomId);
  }
}, SWEEP_INTERVAL_MS);
sweeper.unref();

server.keepAliveTimeout = 65000;

server.on('error', (err) => {
  console.error('server error:', err && err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('signaling server listening on ' + HOST + ':' + PORT);
  console.log('stun urls: ' + (STUN_URLS.join(', ') || '(none)'));
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
