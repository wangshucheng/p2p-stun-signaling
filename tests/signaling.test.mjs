import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';

async function boot(overrides = {}) {
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-signaling-'));
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: false },
    log: { level: 'silent' },
  });
  cfg = deepMerge(cfg, overrides);
  const app = createApp(cfg, { logger: silentLogger });
  const addr = await listen(app);
  const base = `http://127.0.0.1:${addr.port}`;
  return { app, base, close: () => app.close() };
}

async function call(base, method, path, { token, body, rawBody, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.Authorization = 'Bearer ' + token;
  let payload;
  if (rawBody !== undefined) payload = rawBody;
  else if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + path, { method, headers: h, body: payload });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('full room lifecycle: auth, 8-seat limit, targeted signal, cursor replay, kick, host change', async (t) => {
  const { base, app, close } = await boot();
  t.after(close);

  // health / config
  let r = await call(base, 'GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  r = await call(base, 'GET', '/api/config');
  assert.equal(r.data.maxPeers, 8);

  // create room (host)
  r = await call(base, 'POST', '/api/rooms', { body: { name: '房主', roomName: '测试派对', public: true, maxPeers: 8, playerId: 'player_host_01' } });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  const host = { peerId: r.data.peerId, token: r.data.token };
  assert.equal(r.data.hostPeerId, host.peerId);
  assert.equal(r.data.seq, 0);
  assert.ok(r.data.token.split('.').length === 3);

  // room list never leaks tokens or internal fields
  r = await call(base, 'GET', '/api/rooms');
  assert.equal(r.data.rooms.length, 1);
  assert.equal(r.data.rooms[0].id, roomId);
  assert.ok(!JSON.stringify(r.data).includes(r.data.rooms[0].id + '.') && !JSON.stringify(r.data).includes('token'));

  // invalid create rejected
  r = await call(base, 'POST', '/api/rooms', { body: { name: 'x', playerId: 'bad id!' } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'INVALID_PLAYER_ID');

  // join guests
  const join = async (name, playerId, password) => call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name, playerId, password } });
  const b = await join('小红', 'player_guest_02');
  assert.equal(b.status, 200);
  assert.equal(b.data.peers.length, 2);
  assert.equal(b.data.hostPeerId, host.peerId);
  const c = await join('小刚', 'player_guest_03');
  assert.equal(c.status, 200);
  const d = await join('小美', 'player_guest_04');
  assert.equal(d.status, 200);

  // 9th peer rejected (8 peers total: host + 3 + 4 more)
  for (let i = 5; i <= 8; i += 1) {
    const extra = await join('玩家' + i, 'player_guest_0' + i);
    assert.equal(extra.status, 200);
  }
  const full = await join('第九人', 'player_guest_09');
  assert.equal(full.status, 409);
  assert.equal(full.data.error.code, 'ROOM_FULL');
});

test('auth, signaling, cursor replay, kick/ban, leave and host migration', async (t) => {
  const { base, close } = await boot();
  t.after(close);

  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', roomName: 'signaling', maxPeers: 4, playerId: 'player_host_11' } });
  const roomId = r.data.room.id;
  const host = { peerId: r.data.peerId, token: r.data.token };
  const joinA = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'A', playerId: 'player_guest_12' } });
  const joinB = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'B', playerId: 'player_guest_13' } });
  const A = { peerId: joinA.data.peerId, token: joinA.data.token, seq: joinA.data.seq };
  const B = { peerId: joinB.data.peerId, token: joinB.data.token, seq: joinB.data.seq };

  // unauthorized
  r = await call(base, 'GET', '/api/poll?wait=0');
  assert.equal(r.status, 401);
  assert.equal(r.data.error.code, 'UNAUTHORIZED');
  r = await call(base, 'POST', '/api/signal', { body: { type: 'relay', data: 1 } });
  assert.equal(r.status, 401);
  r = await call(base, 'GET', '/api/ice', { token: 'v1.bad.token' });
  assert.equal(r.status, 401);
  // consume A's pending peer-joined for B so the next poll is a true long-poll
  let syncA = await call(base, 'GET', `/api/poll?since=${A.seq}&wait=0`, { token: A.token });
  assert.ok(syncA.data.messages.some((m) => m.type === 'peer-joined' && m.data.peerId === B.peerId));
  A.seq = syncA.data.seq;
  // own signal does not echo back to the sender
  r = await call(base, 'POST', '/api/signal', { token: A.token, body: { type: 'relay', data: 1 } });
  assert.equal(r.status, 200);
  syncA = await call(base, 'GET', `/api/poll?since=${A.seq}&wait=0`, { token: A.token });
  assert.ok(!syncA.data.messages.some((m) => m.from === A.peerId));
  A.seq = syncA.data.seq;

  // long-poll wakes on broadcast
  const pollA = call(base, 'GET', `/api/poll?since=${A.seq}&wait=3000`, { token: A.token });
  await sleep(60);
  r = await call(base, 'POST', '/api/signal', { token: host.token, body: { type: 'relay', data: { kind: 'chat', text: 'hi' } } });
  assert.equal(r.status, 200);
  assert.equal(r.data.broadcast, true);
  const polledA = await pollA;
  assert.equal(polledA.status, 200);
  const chatMsg = polledA.data.messages.find((m) => m.type === 'relay' && m.data && m.data.text === 'hi');
  assert.ok(chatMsg, 'broadcast relay delivered to A');
  assert.equal(chatMsg.from, host.peerId);
  assert.ok(polledA.data.peers.length === 3);
  A.seq = polledA.data.seq;

  // sender never receives its own broadcast; B has the message replayed via cursor
  const selfPoll = await call(base, 'GET', `/api/poll?since=${A.seq - 1}&wait=0`, { token: host.token });
  assert.ok(!selfPoll.data.messages.some((m) => m.type === 'relay' && m.data && m.data.text === 'hi'));
  const replayB = await call(base, 'GET', `/api/poll?since=${B.seq}&wait=0`, { token: B.token });
  assert.ok(replayB.data.messages.some((m) => m.type === 'relay' && m.data && m.data.text === 'hi'));
  B.seq = replayB.data.seq;

  // targeted message only reaches the target
  r = await call(base, 'POST', '/api/signal', { token: host.token, body: { type: 'relay', to: B.peerId, data: { secret: 'only-b' } } });
  assert.equal(r.status, 200);
  assert.equal(r.data.broadcast, false);
  const targetedB = await call(base, 'GET', `/api/poll?since=${B.seq}&wait=0`, { token: B.token });
  assert.ok(targetedB.data.messages.some((m) => m.data && m.data.secret === 'only-b'));
  B.seq = targetedB.data.seq;
  const pollA0 = await call(base, 'GET', `/api/poll?since=${A.seq}&wait=0`, { token: A.token });
  assert.ok(!pollA0.data.messages.some((m) => m.data && m.data.secret === 'only-b'));
  A.seq = pollA0.data.seq;

  // invalid signal inputs
  r = await call(base, 'POST', '/api/signal', { token: host.token, body: { type: 'bogus', data: null } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'INVALID_TYPE');
  r = await call(base, 'POST', '/api/signal', { token: host.token, body: { type: 'relay', to: 'p00000000', data: 1 } });
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'PEER_NOT_FOUND');
  r = await call(base, 'POST', '/api/signal', { token: host.token, body: { type: 'relay', to: host.peerId, data: 1 } });
  assert.equal(r.status, 400);

  // room patch authorization
  r = await call(base, 'PATCH', `/api/rooms/${roomId}`, { token: A.token, body: { phase: 'playing' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'NOT_HOST');
  r = await call(base, 'PATCH', `/api/rooms/${roomId}`, { token: host.token, body: { phase: 'playing' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.room.phase, 'playing');

  // replace in-flight waiter with a new poll: old response must finish promptly
  const stalePoll = call(base, 'GET', `/api/poll?since=${A.seq}&wait=4000`, { token: A.token });
  await sleep(80);
  const freshPoll = call(base, 'GET', `/api/poll?since=${A.seq}&wait=0`, { token: A.token });
  const [staleRes, freshRes] = await Promise.all([stalePoll, freshPoll]);
  assert.equal(staleRes.status, 200);
  assert.equal(freshRes.status, 200);

  // kick: pending poll of the kicked peer gets 'kicked', subsequent polls are gone, rejoin banned
  const pendingB = call(base, 'GET', `/api/poll?since=${B.seq}&wait=3000`, { token: B.token });
  await sleep(60);
  r = await call(base, 'POST', `/api/rooms/${roomId}/kick`, { token: host.token, body: { peerId: B.peerId } });
  assert.equal(r.status, 200);
  const kickedPoll = await pendingB;
  assert.ok(kickedPoll.data.messages.some((m) => m.type === 'kicked'));
  r = await call(base, 'GET', `/api/poll?since=${B.seq}&wait=0`, { token: B.token });
  // Within the tombstone window the kicked seat is told why (403 KICKED) instead of a
  // generic 404, so the UI can distinguish "被移出" from "房间没了".
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'KICKED');
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'B', playerId: 'player_guest_13' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'BANNED');
  r = await call(base, 'POST', '/api/rooms/' + roomId + '/kick', { token: A.token, body: { peerId: host.peerId } });
  assert.equal(r.status, 403);

  // leave: remaining peer sees peer-left
  r = await call(base, 'POST', '/api/leave', { token: A.token, body: {} });
  assert.equal(r.status, 200);
  const hostAfterLeave = await call(base, 'GET', `/api/poll?since=${A.seq}&wait=0`, { token: host.token });
  assert.ok(hostAfterLeave.data.messages.some((m) => m.type === 'peer-left' && m.data.peerId === A.peerId));
  assert.equal(hostAfterLeave.data.peers.length, 1);

  // host migration: C joins, host leaves, C becomes host and can patch
  const joinC = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'C', playerId: 'player_guest_14' } });
  const C = { peerId: joinC.data.peerId, token: joinC.data.token, seq: joinC.data.seq };
  r = await call(base, 'POST', '/api/leave', { token: host.token, body: {} });
  assert.equal(r.status, 200);
  const cPoll = await call(base, 'GET', `/api/poll?since=${C.seq}&wait=0`, { token: C.token });
  const hostChanged = cPoll.data.messages.find((m) => m.type === 'host-changed');
  assert.ok(hostChanged);
  assert.equal(hostChanged.data.hostPeerId, C.peerId);
  assert.equal(cPoll.data.hostPeerId, C.peerId);
  r = await call(base, 'PATCH', `/api/rooms/${roomId}`, { token: C.token, body: { phase: 'lobby' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.room.phase, 'lobby');

  // leave beacon-style (text/plain body with token)
  r = await call(base, 'POST', '/api/leave', { rawBody: JSON.stringify({ token: C.token }), headers: { 'Content-Type': 'text/plain;charset=UTF-8' } });
  assert.equal(r.status, 200);
  // room is deleted once empty
  r = await call(base, 'GET', `/api/rooms/${roomId}`);
  assert.equal(r.status, 404);
});

test('password rooms, ICE with ephemeral TURN, CORS, body limits, static safety', async (t) => {
  const { base, close } = await boot({
    server: { cors: { allowedOrigins: ['https://allowed.example'] }, csp: { connectSrc: ['https://api.example'] } },
    limits: { maxBodyBytes: 2048 },
    ice: { stunUrls: ['stun:stun.example:3478'], turn: { urls: ['turn:relay.example:3478'], secret: 'turn-shared-secret-123', ttlSec: 300, staticUsername: '', staticCredential: '' } },
  });
  t.after(close);

  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', roomName: '有密码的房间', password: 's3cret', maxPeers: 2, playerId: 'player_host_21' } });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  assert.equal(r.data.room.hasPassword, true);
  assert.ok(!('passwordHash' in r.data.room));
  const hostToken = r.data.token;

  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'A', playerId: 'player_guest_22' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'BAD_PASSWORD');
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'A', playerId: 'player_guest_22', password: 'nope' } });
  assert.equal(r.status, 403);
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'A', playerId: 'player_guest_22', password: 's3cret' } });
  assert.equal(r.status, 200);

  // ICE requires auth and hands out short-lived TURN credentials
  r = await call(base, 'GET', '/api/ice');
  assert.equal(r.status, 401);
  r = await call(base, 'GET', '/api/ice', { token: hostToken });
  assert.equal(r.status, 200);
  assert.equal(r.data.hasTurn, true);
  assert.equal(r.data.iceServers.length, 2);
  assert.equal(r.data.pathPolicy.directProbeMs, 6000);
  assert.equal(r.data.pathPolicy.turnProbeMs, 5000);
  assert.equal(r.data.pathPolicy.reprobeBaseMs, 30000);
  assert.equal(r.data.pathPolicy.relayOnlyAfterFailures, 2);
  const turnEntry = r.data.iceServers[1];
  assert.equal(turnEntry.urls[0], 'turn:relay.example:3478');
  assert.match(turnEntry.username, /^\d+:player_host_21$/);
  assert.ok(turnEntry.credential.length > 10);
  assert.ok(!JSON.stringify(r.data).includes('turn-shared-secret-123'));

  // CORS allowlist
  r = await call(base, 'GET', '/api/health', { headers: { Origin: 'https://evil.example' } });
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  r = await call(base, 'OPTIONS', '/api/signal', { headers: { Origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
  r = await call(base, 'GET', '/api/health', { headers: { Origin: 'https://allowed.example' } });
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://allowed.example');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(r.headers.get('content-security-policy').includes('connect-src'));

  // body limits & media type
  r = await call(base, 'POST', '/api/rooms', { rawBody: JSON.stringify({ name: 'x', playerId: 'player_host_23', roomName: 'a'.repeat(5000) }), headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 413);
  r = await call(base, 'POST', '/api/rooms', { rawBody: 'name=x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.status, 415);

  // unknown routes and path traversal
  r = await call(base, 'GET', '/api/nope');
  assert.equal(r.status, 404);
  for (const p of ['/js/..%2f..%2fserver.js', '/shared/..%2f..%2fpackage.json', '/js/%2e%2e/%2e%2e/package.json']) {
    const res = await fetch(base + p);
    assert.ok([400, 403, 404].includes(res.status), `traversal blocked for ${p}, got ${res.status}`);
  }
  // static assets & security headers
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  const shared = await fetch(base + '/shared/constants.js');
  assert.equal(shared.status, 200);
  assert.match(shared.headers.get('content-type'), /javascript/);
  assert.equal(shared.headers.get('x-frame-options'), 'DENY');
});

test('local frontend can target a remote API: loopback CORS, injected config.js and CSP connect-src', async (t) => {
  const { base, close } = await boot({
    server: { apiBase: 'https://online.example', cors: { allowedOrigins: ['https://allowed.example'], allowLocalhost: true } },
  });
  t.after(close);

  for (const origin of ['http://localhost:8000', 'http://127.0.0.1:5173', 'http://[::1]:8000']) {
    const r = await call(base, 'GET', '/api/health', { headers: { Origin: origin } });
    assert.equal(r.headers.get('access-control-allow-origin'), origin);
    assert.equal(r.headers.get('access-control-allow-credentials'), 'true');
  }
  let r = await call(base, 'OPTIONS', '/api/rooms', { headers: { Origin: 'http://localhost:8000' } });
  assert.equal(r.status, 204);
  r = await call(base, 'GET', '/api/health', { headers: { Origin: 'http://localhost.evil.example' } });
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  r = await call(base, 'GET', '/config.js');
  assert.equal(r.status, 200);
  assert.match(String(r.data), /apiBase: "https:\/\/online\.example"/);
  r = await call(base, 'GET', '/');
  assert.match(r.headers.get('content-security-policy'), /connect-src 'self' https:\/\/online\.example/);

  // allowLocalhost:false keeps loopback origins out of CORS
  const strict = await boot({
    server: { apiBase: '', cors: { allowedOrigins: ['https://allowed.example'], allowLocalhost: false } },
  });
  t.after(strict.close);
  r = await call(strict.base, 'GET', '/api/health', { headers: { Origin: 'http://localhost:8000' } });
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  r = await call(strict.base, 'GET', '/config.js');
  assert.match(String(r.data), /apiBase: ''/);
});

test('session resume endpoint validates tokens and restores peer identity', async (t) => {
  const { base, close } = await boot();
  t.after(close);

  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', roomName: 'resume', maxPeers: 4, playerId: 'player_host_41' } });
  const roomId = r.data.room.id;
  const host = { peerId: r.data.peerId, token: r.data.token };
  const join = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G', playerId: 'player_guest_42' } });
  const guest = { peerId: join.data.peerId, token: join.data.token };

  // unauthenticated / forged tokens are rejected
  r = await call(base, 'GET', '/api/session');
  assert.equal(r.status, 401);
  assert.equal(r.data.error.code, 'UNAUTHORIZED');
  r = await call(base, 'GET', '/api/session', { token: 'v1.bad.sig' });
  assert.equal(r.status, 401);

  // create some history, then validate the guest token
  r = await call(base, 'POST', '/api/signal', { token: host.token, body: { type: 'relay', to: guest.peerId, data: { x: 1 } } });
  assert.equal(r.status, 200);
  r = await call(base, 'GET', '/api/session', { token: guest.token });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.room.id, roomId);
  assert.equal(r.data.peerId, guest.peerId);
  assert.equal(r.data.hostPeerId, host.peerId);
  assert.equal(r.data.peers.length, 2);
  assert.equal(r.data.expiresIn, 43200);
  assert.ok(r.data.seq >= 2, 'seq is the room cursor so a resumed client skips old history');
  assert.ok(!JSON.stringify(r.data).includes(guest.token));

  // polling from the returned cursor does not replay old messages
  const pollNow = await call(base, 'GET', `/api/poll?since=${r.data.seq}&wait=0`, { token: guest.token });
  assert.equal(pollNow.status, 200);
  assert.equal(pollNow.data.messages.length, 0);

  // a relay addressed to the same peer still delivers after "reload" (same peerId/token)
  r = await call(base, 'POST', '/api/signal', { token: host.token, body: { type: 'relay', to: guest.peerId, data: { k: 'sync', resumed: true } } });
  assert.equal(r.status, 200);
  const pollAfter = await call(base, 'GET', `/api/poll?since=${pollNow.data.seq}&wait=0`, { token: guest.token });
  assert.ok(pollAfter.data.messages.some((m) => m.type === 'relay' && m.data && m.data.resumed === true));

  // explicit leave invalidates resume
  r = await call(base, 'POST', '/api/leave', { token: guest.token, body: {} });
  assert.equal(r.status, 200);
  r = await call(base, 'GET', '/api/session', { token: guest.token });
  assert.equal(r.status, 404);
  assert.equal(r.data.error.code, 'PEER_GONE');

  // host token resumes with its seat intact
  r = await call(base, 'GET', '/api/session', { token: host.token });
  assert.equal(r.status, 200);
  assert.equal(r.data.peerId, host.peerId);
  assert.equal(r.data.peers.length, 1);
  assert.equal(r.data.hostPeerId, host.peerId);
});

test('rate limiting returns 429 with Retry-After and per-route buckets', async (t) => {
  const { base, close } = await boot({
    rateLimit: {
      enabled: true,
      ip: { capacity: 1000, refillPerSec: 100 },
      roomCreate: { capacity: 2, refillPerSec: 0.01 },
      join: { capacity: 2, refillPerSec: 0.01 },
      poll: { capacity: 100, refillPerSec: 100 },
      signal: { capacity: 100, refillPerSec: 100 },
      ice: { capacity: 100, refillPerSec: 100 },
    },
  });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', roomName: 'rl', password: 'pw', maxPeers: 2, playerId: 'player_host_31' } });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  for (let i = 0; i < 2; i += 1) {
    r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'A', playerId: 'player_guest_32', password: 'bad' } });
    assert.equal(r.status, 403);
  }
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'A', playerId: 'player_guest_32', password: 'bad' } });
  assert.equal(r.status, 429);
  assert.equal(r.data.error.code, 'RATE_LIMITED');
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  // other buckets unaffected
  r = await call(base, 'GET', '/api/health');
  assert.equal(r.status, 200);
});