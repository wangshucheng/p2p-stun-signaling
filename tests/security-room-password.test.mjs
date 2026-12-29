// P1-4: per-room + per-IP password-failure backoff (5 failures / 10s -> 30s exponential, capped 300s).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';
import { RoomManager } from '../src/server/rooms.js';

function roomConfig(patch = {}) {
  return {
    rateLimit: { enabled: false },
    limits: {
      maxRooms: 20, maxRoomsPerIp: 0, anonymousRoomQuota: 0,
      defaultMaxPeers: 8, maxPeersPerRoom: 8, maxSpectatorsPerRoom: 4,
      maxHistory: 100, maxHistoryBytes: 200000, maxWaitMs: 1000,
      peerStaleMs: 45000, sweepIntervalMs: 15000, roomIdleMs: 900000,
      nameMaxLen: 24, roomNameMaxLen: 32, banMs: 600000, banByIp: false,
      passwordFailWindowMs: 10000, passwordFailThreshold: 5,
      passwordBackoffMs: 30000, passwordBackoffMaxMs: 300000,
      ...patch,
    },
  };
}

function wrongJoin(rooms, roomId, { ip = '1.1.1.1', password = '0000' } = {}) {
  try {
    rooms.joinRoom(roomId, { name: 'guesser', playerId: 'guesser-' + Math.random().toString(36).slice(2), password, ip });
    return { ok: true };
  } catch (err) {
    return { ok: false, status: err.status, code: err.code, retryAfterMs: err.retryAfterMs };
  }
}

test('password failures trip room + IP backoff with exponential growth and reset on success', () => {
  let now = 1_700_000_000_000;
  const rooms = new RoomManager(roomConfig(), { now: () => now });
  const { room } = rooms.createRoom({ name: 'host', roomName: '密码房', hostName: 'Host', playerId: 'host-1', password: '1234', ip: '9.9.9.9' });
  const id = room.id;

  for (let i = 1; i <= 4; i += 1) {
    const r = wrongJoin(rooms, id);
    assert.equal(r.status, 403, `attempt ${i}`);
    assert.equal(r.code, 'BAD_PASSWORD');
  }
  const fifth = wrongJoin(rooms, id);
  assert.equal(fifth.status, 429);
  assert.equal(fifth.code, 'PASSWORD_BACKOFF');
  assert.equal(fifth.retryAfterMs, 30000);

  // Backoff applies room-wide: even the correct password is rejected while it is active.
  const blocked = wrongJoin(rooms, id, { ip: '2.2.2.2', password: '1234' });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.code, 'PASSWORD_BACKOFF');

  // After 30s the correct password works and clears the guard.
  now += 30001;
  const ok = wrongJoin(rooms, id, { ip: '2.2.2.2', password: '1234' });
  assert.equal(ok.ok, true);
  assert.equal(rooms._passwordBackoffRemaining(room, '2.2.2.2'), 0);
  assert.equal(room.passwordGuard.strikes, 0);

  // A fresh streak after a successful join starts at the base backoff again, then escalates to 60s.
  const ip2 = '2.2.2.2';
  for (let i = 1; i <= 4; i += 1) assert.equal(wrongJoin(rooms, id, { ip: ip2 }).status, 403);
  const second = wrongJoin(rooms, id, { ip: ip2 });
  assert.equal(second.status, 429);
  assert.equal(second.retryAfterMs, 30000);
  now += 30001;
  for (let i = 1; i <= 4; i += 1) assert.equal(wrongJoin(rooms, id, { ip: ip2 }).status, 403);
  const escalated = wrongJoin(rooms, id, { ip: ip2 });
  assert.equal(escalated.status, 429);
  assert.equal(escalated.retryAfterMs, 60000);

  // Cap at passwordBackoffMaxMs after repeated escalations.
  for (let round = 0; round < 6; round += 1) {
    now += 400000;
    for (let i = 1; i <= 4; i += 1) wrongJoin(rooms, id, { ip: ip2 });
    const r = wrongJoin(rooms, id, { ip: ip2 });
    if (r.status === 429) assert.ok(r.retryAfterMs <= 300000, `backoff ${r.retryAfterMs} must be capped`);
    else break;
  }

  // Unknown room / room without a password never locks: wrong password on a public room just joins.
  const pub = rooms.createRoom({ name: 'h2', roomName: '公开房', hostName: 'Host2', playerId: 'host-2', ip: '9.9.9.8' });
  const joined = rooms.joinRoom(pub.room.id, { name: 'x', playerId: 'p-x', password: 'whatever', ip: '2.2.2.2' });
  assert.ok(joined.peer.peerId);
});

test('HTTP join returns 429 PASSWORD_BACKOFF with Retry-After header', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-pw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-pw-test-'));
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: 'test-secret-abcdefghijklmnop' },
    rateLimit: { enabled: true, join: { capacity: 60, refillPerSec: 1 }, ip: { capacity: 900, refillPerSec: 15 } },
    log: { level: 'silent' },
    identity: { file: path.join(dir, 'identity.json') },
    ladder: { file: path.join(dir, 'ladder.json'), minMatchMs: 0 },
    chainBank: { enabled: true, walFile: path.join(dir, 'chain-bank.wal.jsonl'), treasuryKeyFile: path.join(dir, 'treasury.json') },
  });
  const app = createApp(cfg, { logger: silentLogger });
  const { port } = await listen(app);
  t.after(() => app.close());
  const base = `http://127.0.0.1:${port}`;
  const post = async (p, body) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    return { status: res.status, data, retryAfter: res.headers.get('retry-after') };
  };
  const cr = await post('/api/rooms', { name: 'Host', roomName: '密码房', password: '1234', playerId: 'player_host_pw' });
  assert.equal(cr.status, 201);
  const roomId = cr.data.room.id;
  for (let i = 1; i <= 4; i += 1) {
    const r = await post(`/api/rooms/${roomId}/join`, { name: 'Guesser', password: 'wrong', playerId: 'player_guess_pw' });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, 'BAD_PASSWORD');
  }
  const fifth = await post(`/api/rooms/${roomId}/join`, { name: 'Guesser', password: 'wrong', playerId: 'player_guess_pw' });
  assert.equal(fifth.status, 429);
  assert.equal(fifth.data.error.code, 'PASSWORD_BACKOFF');
  assert.equal(fifth.retryAfter, '30');
});