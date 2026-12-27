import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { GameCore } from '../src/shared/game-core.js';
import { chooseRestoreState, pickRestoreSnapshot } from '../src/shared/restore.js';
import { buildReplayExport, parseReplayImport } from '../src/shared/replay.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';

const SECRET = 'test-secret-recovery-0123456789';

async function boot(overrides = {}, { clock = null } = {}) {
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-recovery-'));
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: false },
    log: { level: 'silent' },
  });
  cfg = deepMerge(cfg, overrides);
  const opts = { logger: silentLogger };
  if (clock) opts.now = () => clock.now;
  const app = createApp(cfg, opts);
  const addr = await listen(app);
  return { app, base: `http://127.0.0.1:${addr.port}`, close: () => app.close() };
}

async function call(base, method, path, { token, body, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.Authorization = 'Bearer ' + token;
  let payload;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + path, { method, headers: h, body: payload });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

function makeState() {
  const core = new GameCore({ settings: { boardId: 'town', minigameEveryRounds: 1, trophiesToWin: 3 }, seed: 7 });
  core.addPlayer({ id: 'peer_a', name: 'A' });
  core.addPlayer({ id: 'peer_b', name: 'B' });
  core.startGame();
  core.drainEvents();
  return JSON.parse(JSON.stringify(core.state));
}

test('host checkpoint: host-only save/read, size limit, and cleared when the host leaves', async (t) => {
  const { base, close } = await boot({ limits: { maxCheckpointBytes: 8192 } });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'ckpt_host_001', maxPeers: 4 } });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  const host = { token: r.data.token, peerId: r.data.peerId };
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G', playerId: 'ckpt_guest_01' } });
  assert.equal(r.status, 200);
  const guest = { token: r.data.token, peerId: r.data.peerId };

  // No checkpoint yet → 404 NO_CHECKPOINT for the host.
  r = await call(base, 'GET', `/api/rooms/${roomId}/checkpoint`, { token: host.token });
  assert.equal(r.status, 404);
  assert.equal(r.data.error.code, 'NO_CHECKPOINT');

  const state = makeState();
  r = await call(base, 'PUT', `/api/rooms/${roomId}/checkpoint`, { token: host.token, body: { state } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.bytes > 0);
  assert.equal(r.data.lastEventId, state.lastEventId);

  r = await call(base, 'GET', `/api/rooms/${roomId}/checkpoint`, { token: host.token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.checkpoint.state, state);
  assert.equal(r.data.checkpoint.lastEventId, state.lastEventId);

  // Guests can neither read nor overwrite the checkpoint.
  r = await call(base, 'GET', `/api/rooms/${roomId}/checkpoint`, { token: guest.token });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'NOT_HOST');
  r = await call(base, 'PUT', `/api/rooms/${roomId}/checkpoint`, { token: guest.token, body: { state } });
  assert.equal(r.status, 403);

  // Oversized state and malformed bodies are rejected.
  r = await call(base, 'PUT', `/api/rooms/${roomId}/checkpoint`, { token: host.token, body: { state: { blob: 'x'.repeat(9000) } } });
  assert.equal(r.status, 413);
  assert.equal(r.data.error.code, 'CHECKPOINT_TOO_LARGE');
  r = await call(base, 'PUT', `/api/rooms/${roomId}/checkpoint`, { token: host.token, body: {} });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'BAD_STATE');

  r = await call(base, 'GET', '/api/health');
  assert.equal(r.data.checkpoints, 1);

  // Host leaves explicitly → server elects the guest as new host and discards the old checkpoint.
  r = await call(base, 'POST', '/api/leave', { token: host.token });
  assert.equal(r.status, 200);
  r = await call(base, 'GET', `/api/rooms/${roomId}`, {});
  assert.equal(r.status, 200);
  assert.equal(r.data.hostPeerId, guest.peerId);
  r = await call(base, 'GET', `/api/rooms/${roomId}/checkpoint`, { token: guest.token });
  assert.equal(r.status, 404);
  assert.equal(r.data.error.code, 'NO_CHECKPOINT');
});

test('chooseRestoreState: checkpoint beats a single guest, only a >=2-guest consensus that is ahead overrides it', () => {
  const cp = makeState();
  cp.lastEventId = 10;
  const single = makeState();
  single.lastEventId = 999;
  single.players[0].coins = 99999;
  const singlePick = pickRestoreSnapshot([{ from: 'g1', state: single }]);
  assert.equal(singlePick.count, 1);
  let chosen = chooseRestoreState({ checkpoint: cp, consensus: singlePick });
  assert.equal(chosen.source, 'checkpoint');
  assert.equal(chosen.state.lastEventId, 10);
  assert.equal(chosen.state.players[0].coins, cp.players[0].coins);

  // Two distinct guests agreeing on a strictly newer state override the (slightly older) checkpoint.
  const newer = makeState();
  newer.lastEventId = 12;
  const consPick = pickRestoreSnapshot([{ from: 'g1', state: newer }, { from: 'g2', state: JSON.parse(JSON.stringify(newer)) }]);
  assert.equal(consPick.count, 2);
  chosen = chooseRestoreState({ checkpoint: cp, consensus: consPick });
  assert.equal(chosen.source, 'consensus');
  assert.equal(chosen.state.lastEventId, 12);

  // Consensus that is not ahead (same/older lastEventId) does not replace the checkpoint.
  const older = makeState();
  older.lastEventId = 8;
  const olderPick = pickRestoreSnapshot([{ from: 'g1', state: older }, { from: 'g2', state: JSON.parse(JSON.stringify(older)) }]);
  assert.equal(chooseRestoreState({ checkpoint: cp, consensus: olderPick }).source, 'checkpoint');

  // Legacy fallback without a valid checkpoint; zero sources → null.
  assert.equal(chooseRestoreState({ checkpoint: null, consensus: singlePick }).source, 'guest');
  assert.equal(chooseRestoreState({ checkpoint: { hacked: true }, consensus: singlePick }).source, 'guest');
  assert.equal(chooseRestoreState({ checkpoint: null, consensus: null }), null);
});

test('replay import validates format, version, frame count and every frame state', () => {
  const a = makeState();
  const b = makeState();
  b.lastEventId += 1;
  b.players[0].coins += 5;
  const payload = buildReplayExport([
    { state: a, label: '开局' },
    { state: b, label: 'x'.repeat(120) },
  ], { exportedAt: '2026-12-17T00:00:00.000Z', mode: 'host', room: 'ABC123' });

  const ok = parseReplayImport(JSON.stringify(payload));
  assert.equal(ok.ok, true);
  assert.equal(ok.replay.frameCount, 2);
  assert.equal(ok.replay.boardId, 'town');
  assert.equal(ok.replay.mode, 'host');
  assert.equal(ok.replay.room, 'ABC123');
  assert.equal(ok.replay.frames[1].label.length, 90, 'labels are clipped on import');
  assert.deepEqual(ok.replay.frames[0].state, a);

  // Accepts an already-parsed object as well.
  assert.equal(parseReplayImport(payload).ok, true);

  const badJson = parseReplayImport('not json');
  assert.equal(badJson.ok, false);
  const empty = parseReplayImport('');
  assert.equal(empty.ok, false);
  const wrongFormat = parseReplayImport({ ...payload, format: 'other.replay' });
  assert.equal(wrongFormat.ok, false);
  const wrongVersion = parseReplayImport({ ...payload, version: 2 });
  assert.equal(wrongVersion.ok, false);
  const noFrames = parseReplayImport({ ...payload, frames: [] });
  assert.equal(noFrames.ok, false);
  const tooMany = parseReplayImport({ ...payload, frames: new Array(601).fill(payload.frames[0]) });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /帧数过多/);
  assert.equal(parseReplayImport(null).ok, false);

  // Hand-crafted file with an impossible frame state is rejected (semantic validation).
  const tampered = JSON.parse(JSON.stringify(payload));
  tampered.frames[1].state.turn.phase = 'bogus';
  const badFrame = parseReplayImport(tampered);
  assert.equal(badFrame.ok, false);
  assert.match(badFrame.error, /第 2 帧/);

  // Size cap is enforced before parsing.
  const huge = parseReplayImport(JSON.stringify(payload), { maxBytes: 16 });
  assert.equal(huge.ok, false);
  assert.match(huge.error, /过大/);
});

test('banByIp=auto bans the target IP only when no other current member shares it; config accepts auto/true/false', async (t) => {
  assert.equal(loadConfig({ env: {}, cwd: PROJECT_ROOT }).limits.banByIp, 'auto');
  assert.equal(loadConfig({ env: { P2P_BAN_BY_IP: 'auto' }, cwd: PROJECT_ROOT }).limits.banByIp, 'auto');
  assert.equal(loadConfig({ env: { P2P_BAN_BY_IP: '0' }, cwd: PROJECT_ROOT }).limits.banByIp, false);
  assert.equal(loadConfig({ env: { P2P_BAN_BY_IP: '1' }, cwd: PROJECT_ROOT }).limits.banByIp, true);

  const { base, close } = await boot({ server: { trustProxy: true, trustedProxyHops: 1 } });
  t.after(close);
  const xff = (n) => ({ 'X-Forwarded-For': `198.51.100.${n}` });
  let r = await call(base, 'POST', '/api/rooms', { headers: xff(1), body: { name: 'H', playerId: 'autoban_host_1', maxPeers: 6 } });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  const hostToken = r.data.token;

  // Unique-IP guest: kicked → new playerId, no cookie, same IP is banned via the ip key.
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(2), body: { name: 'A', playerId: 'autoban_guest_a' } });
  const aPeer = r.data.peerId;
  r = await call(base, 'POST', `/api/rooms/${roomId}/kick`, { headers: xff(1), token: hostToken, body: { peerId: aPeer } });
  assert.equal(r.status, 200);
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(2), body: { name: 'A2', playerId: 'autoban_guest_a2' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'BANNED');

  // Two guests share a NAT IP: kicking one must NOT add an IP ban (the other is still in the room).
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(4), body: { name: 'C', playerId: 'autoban_guest_c' } });
  const cPeer = r.data.peerId;
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(4), body: { name: 'D', playerId: 'autoban_guest_d' } });
  assert.equal(r.status, 200);
  r = await call(base, 'POST', `/api/rooms/${roomId}/kick`, { headers: xff(1), token: hostToken, body: { peerId: cPeer } });
  assert.equal(r.status, 200);
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(4), body: { name: 'E', playerId: 'autoban_guest_e' } });
  assert.equal(r.status, 200, 'shared NAT peer must not be caught by the kicked member\'s ban');
});

test('cross-origin API gets credentialed CORS and a SameSite=None; Secure identity cookie', async (t) => {
  const { base, close } = await boot({ server: { cors: { allowedOrigins: ['https://game.example.com'] } } });
  t.after(close);
  const origin = 'https://game.example.com';
  let r = await call(base, 'POST', '/api/rooms', {
    headers: { Origin: origin },
    body: { name: 'H', playerId: 'cors_host_0001', maxPeers: 4 },
  });
  assert.equal(r.status, 201);
  assert.equal(r.headers.get('access-control-allow-origin'), origin);
  assert.equal(r.headers.get('access-control-allow-credentials'), 'true');
  const cookie = r.headers.get('set-cookie') || '';
  assert.match(cookie, /p2p_cid=[a-f0-9]+\.[\w-]+; Path=\/; HttpOnly; SameSite=None; Max-Age=\d+; Secure/);

  // Preflight for the checkpoint PUT route advertises PUT + credentials.
  r = await call(base, 'OPTIONS', '/api/rooms/ABCD/checkpoint', { headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT' } });
  assert.equal(r.status, 204);
  assert.match(r.headers.get('access-control-allow-methods') || '', /PUT/);
  assert.equal(r.headers.get('access-control-allow-credentials'), 'true');

  // Same-origin requests keep the stricter Lax cookie.
  r = await call(base, 'POST', '/api/rooms', { body: { name: 'H2', playerId: 'cors_host_0002', maxPeers: 4 } });
  assert.match(r.headers.get('set-cookie') || '', /SameSite=Lax/);
});

test('same-NAT peers get independent per-peer poll/signal buckets (pure-relay 10 Hz traffic, no 429)', async (t) => {
  const clock = { now: 20_000_000 };
  // A tiny shared per-IP bucket: if authenticated traffic were still charged to the NAT IP,
  // 40 ticks x 5 requests = 200 would blow far past 100 + 2/s refill. Peer buckets carry it instead.
  const { base, close } = await boot({ rateLimit: { enabled: true, ip: { capacity: 100, refillPerSec: 2 } } }, { clock });
  t.after(close);

  // No trustProxy: every request comes from the same socket IP (one NAT).
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'nat_host_0001', maxPeers: 4 } });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  const host = { token: r.data.token, peerId: r.data.peerId };
  const guests = [];
  for (let i = 1; i <= 2; i += 1) {
    r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G' + i, playerId: 'nat_guest_00' + i } });
    assert.equal(r.status, 200);
    guests.push({ token: r.data.token, peerId: r.data.peerId, cursor: r.data.seq, received: 0 });
  }
  const payload = { k: 'mgsync', mg: { id: 'mashRace', index: 1, snapshot: { t: 0 } } };
  const ticks = 40; // 4 virtual seconds at 10 Hz (200 requests from one NAT IP)
  for (let tick = 0; tick < ticks; tick += 1) {
    clock.now += 100;
    r = await call(base, 'POST', '/api/signal', { token: host.token, body: { type: 'relay', data: payload } });
    assert.equal(r.status, 200, `host broadcast tick ${tick}: ${JSON.stringify(r.data)}`);
    await Promise.all(guests.map(async (g) => {
      const poll = await call(base, 'GET', `/api/poll?since=${g.cursor}&wait=0`, { token: g.token });
      assert.equal(poll.status, 200, `guest poll tick ${tick}: ${JSON.stringify(poll.data)}`);
      for (const m of poll.data.messages || []) {
        if (m.type === 'relay' && m.data && m.data.k === 'mgsync') g.received += 1;
      }
      g.cursor = poll.data.seq;
      const sig = await call(base, 'POST', '/api/signal', { token: g.token, body: { type: 'relay', to: host.peerId, data: { k: 'mgInput', mgIndex: 1, input: { action: true } } } });
      assert.equal(sig.status, 200, `guest signal tick ${tick}: ${JSON.stringify(sig.data)}`);
    }));
  }
  for (const g of guests) assert.equal(g.received, ticks, 'each guest receives every host broadcast');
  r = await call(base, 'GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.rateLimited, 0, 'no request was rejected: buckets are per peer, not per NAT IP');
  assert.equal(r.data.players, 3);
});