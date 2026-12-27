import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { RoomManager } from '../src/server/rooms.js';
import { IdentityStore } from '../src/server/identity.js';
import { normalizeIpKey } from '../src/server/ip.js';
import { silentLogger } from '../src/server/logger.js';
import { freshIsolatedStorageConfig, isolatedServerEnv } from '../scripts/lib/isolated-server-storage.mjs';

const SECRET = 'test-secret-hardening-0123456789';

async function boot(overrides = {}, { clock = null } = {}) {
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-hardening-'));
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
  return { app, base: `http://127.0.0.1:${addr.port}`, cfg, close: () => app.close() };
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

test('8 players over pure-relay broadcast traffic survive 60 virtual seconds of 10 Hz minigame sync', async (t) => {
  const clock = { now: 1_000_000 };
  const { base, close } = await boot({
    server: { trustProxy: true, trustedProxyHops: 1 },
    rateLimit: { enabled: true },
  }, { clock });
  t.after(close);

  const xff = (n) => ({ 'X-Forwarded-For': `10.20.0.${n}` });
  let r = await call(base, 'POST', '/api/rooms', { headers: xff(1), body: { name: 'H', playerId: 'relay_host_01', maxPeers: 8 } });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  const host = { token: r.data.token, peerId: r.data.peerId };

  const guests = [];
  for (let i = 2; i <= 8; i += 1) {
    r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(i), body: { name: 'G' + i, playerId: 'relay_guest_' + i } });
    assert.equal(r.status, 200, `guest ${i} join: ${JSON.stringify(r.data)}`);
    guests.push({ token: r.data.token, peerId: r.data.peerId, ip: i, cursor: r.data.seq, received: 0 });
  }

  const ticks = 600; // 60s at 10 Hz
  const mgPayload = { k: 'mgsync', mg: { id: 'mashRace', index: 1, snapshot: { t: 0, players: [{ id: 'p', x: 1, y: 2, s: 3 }] } } };
  for (let tick = 0; tick < ticks; tick += 1) {
    clock.now += 100;
    // Host broadcast: ONE signal POST per tick (no `to`) fans out to all 7 guests.
    r = await call(base, 'POST', '/api/signal', { headers: xff(1), token: host.token, body: { type: 'relay', data: mgPayload } });
    assert.equal(r.status, 200, `host relay tick ${tick} got ${r.status} ${JSON.stringify(r.data)}`);

    const results = await Promise.all(guests.map(async (g) => {
      const res = await call(base, 'GET', `/api/poll?since=${g.cursor}&wait=0`, { headers: xff(g.ip), token: g.token });
      assert.equal(res.status, 200, `guest ${g.ip} poll tick ${tick} got ${res.status} ${JSON.stringify(res.data)}`);
      for (const m of res.data.messages || []) {
        if (m.type === 'relay' && m.data && m.data.k === 'mgsync') g.received += 1;
      }
      g.cursor = res.data.seq;
      return true;
    }));
    assert.equal(results.length, 7);
  }
  for (const g of guests) assert.equal(g.received, ticks, `guest ${g.ip} should receive every broadcast`);

  // Health metrics reflect the live room and never recorded a 429 during the run.
  r = await call(base, 'GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.rateLimited, 0);
  assert.equal(r.data.rooms, 1);
  assert.equal(r.data.peers, 8);
  assert.equal(r.data.players, 8);
  assert.equal(r.data.spectators, 0);
  // 600 broadcasts were sent, but history is bounded to maxHistory (500) entries
  assert.equal(r.data.historyMessages, 500);
  assert.ok(r.data.historyBytes > 0);
});

test('rate limiter returns Retry-After and health counts 429s', async (t) => {
  const clock = { now: 5_000_000 };
  const { base, close } = await boot({
    rateLimit: { enabled: true, ip: { capacity: 1000, refillPerSec: 100 }, join: { capacity: 2, refillPerSec: 0.01 } },
  }, { clock });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'rl_host_001', maxPeers: 4 } });
  const roomId = r.data.room.id;
  const j = () => call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G', playerId: 'rl_guest_0' + Math.floor(Math.random() * 1e6) } });
  assert.equal((await j()).status, 200);
  assert.equal((await j()).status, 200);
  r = await j();
  assert.equal(r.status, 429);
  assert.equal(r.data.error.code, 'RATE_LIMITED');
  assert.ok(Number(r.headers.get('retry-after')) >= 1, 'Retry-After header present');
  r = await call(base, 'GET', '/api/health');
  assert.equal(r.data.rateLimited, 1);
});

test('signal data limits: relay capped by maxRelayBytes, signaling by maxSignalBytes (UTF-8 bytes)', async (t) => {
  const { base, close } = await boot({ limits: { maxSignalBytes: 2048, maxRelayBytes: 4096, maxBodyBytes: 65536 } });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'size_host_001', maxPeers: 4 } });
  const token = r.data.token;
  // offer > 2048 bytes → 413
  r = await call(base, 'POST', '/api/signal', { token, body: { type: 'offer', data: 'x'.repeat(3000) } });
  assert.equal(r.status, 413);
  assert.equal(r.data.error.code, 'DATA_TOO_LARGE');
  // relay 3000 bytes is fine (under 4096) even though it exceeds maxSignalBytes
  r = await call(base, 'POST', '/api/signal', { token, body: { type: 'relay', data: 'x'.repeat(3000) } });
  assert.equal(r.status, 200);
  // relay > 4096 → 413
  r = await call(base, 'POST', '/api/signal', { token, body: { type: 'relay', data: 'x'.repeat(5000) } });
  assert.equal(r.status, 413);
  // multi-byte UTF-8 is measured in bytes, not UTF-16 code units: 700 CJK chars = 2100 bytes > 2048
  r = await call(base, 'POST', '/api/signal', { token, body: { type: 'offer', data: '汉'.repeat(700) } });
  assert.equal(r.status, 413);
  // small candidate passes
  r = await call(base, 'POST', '/api/signal', { token, body: { type: 'candidate', data: { c: 'x' } } });
  assert.equal(r.status, 200);
});

test('room history obeys the byte budget and evicts oldest messages first', async (t) => {
  const { base, close } = await boot({ limits: { maxHistoryBytes: 6000, maxRelayBytes: 8192, maxHistory: 500 } });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'hist_host_001', maxPeers: 4 } });
  const token = r.data.token;
  for (let i = 0; i < 6; i += 1) {
    r = await call(base, 'POST', '/api/signal', { token, body: { type: 'relay', data: 'y'.repeat(1500) } });
    assert.equal(r.status, 200);
  }
  r = await call(base, 'GET', '/api/health');
  assert.equal(r.status, 200);
  assert.ok(r.data.historyBytes <= 6000, `historyBytes ${r.data.historyBytes} must stay under budget`);
  assert.ok(r.data.historyMessages >= 2 && r.data.historyMessages <= 4, `expected eviction, got ${r.data.historyMessages} messages`);
});

test('kick ban covers identity cookie and optional IP scope; password salt is per room', async (t) => {
  const { base, close } = await boot();
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'ban_host_0001', maxPeers: 4 } });
  const roomId = r.data.room.id;
  const host = { token: r.data.token, peerId: r.data.peerId };

  // Guest joins without a cookie and receives a signed HttpOnly identity cookie.
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G', playerId: 'ban_guest_001' } });
  assert.equal(r.status, 200);
  const guest = { token: r.data.token, peerId: r.data.peerId };
  const setCookie = r.headers.get('set-cookie') || '';
  assert.match(setCookie, /p2p_cid=[a-f0-9]+\.[\w-]+; Path=\/; HttpOnly; SameSite=Lax/);
  const cookie = setCookie.split(';')[0];

  r = await call(base, 'POST', `/api/rooms/${roomId}/kick`, { token: host.token, body: { peerId: guest.peerId } });
  assert.equal(r.status, 200);

  // The kicked seat's next poll learns the reason (403 KICKED) instead of a bare 404,
  // so the guest UI shows "你已被房主移出房间" rather than a generic disconnect toast.
  r = await call(base, 'GET', '/api/poll?since=0&wait=0', { token: guest.token });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'KICKED');

  // Same playerId → banned.
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G', playerId: 'ban_guest_001' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'BANNED');
  // New playerId but same identity cookie → still banned.
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G2', playerId: 'ban_guest_002' }, headers: { Cookie: cookie } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'BANNED');
  // Different browser (no cookie, new playerId) over the same NAT IP is allowed when banByIp=false (default).
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G3', playerId: 'ban_guest_003' } });
  assert.equal(r.status, 200);
  // Unsigned/forged cookie is ignored (not treated as an existing identity).
  r = await call(base, 'POST', `/api/rooms/${roomId}/kick`, { token: host.token, body: { peerId: r.data.peerId } });
  assert.equal(r.status, 200);
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G4', playerId: 'ban_guest_004' }, headers: { Cookie: 'p2p_cid=deadbeefdeadbeef.forgedforgedforgedforg' } });
  assert.equal(r.status, 200);

  // Password salt: two rooms with the same password must not share a digest.
  const cfg = deepMerge(loadConfig({ env: {}, cwd: PROJECT_ROOT }), { server: { secret: SECRET } });
  const mgr = new RoomManager(cfg, { now: () => 1000 });
  const a = mgr.createRoom({ hostName: 'H', playerId: 'salt_host_a', password: 'same-password' });
  const b = mgr.createRoom({ hostName: 'H', playerId: 'salt_host_b', password: 'same-password' });
  assert.notEqual(a.room.passwordSalt, b.room.passwordSalt);
  assert.notEqual(a.room.passwordHash.toString('hex'), b.room.passwordHash.toString('hex'));
  assert.throws(() => mgr.joinRoom(a.room.id, { name: 'x', playerId: 'salt_guest_x', password: 'wrong' }), (e) => e.code === 'BAD_PASSWORD');
  assert.doesNotThrow(() => mgr.joinRoom(a.room.id, { name: 'x', playerId: 'salt_guest_y', password: 'same-password' }));
});

test('trustProxy uses the Nth entry from the right, ignoring client-supplied left entries', async (t) => {
  const clock = { now: 9_000_000 };
  const { base, close } = await boot({
    server: { trustProxy: true, trustedProxyHops: 1 },
    rateLimit: { enabled: true, ip: { capacity: 1000, refillPerSec: 100 }, join: { capacity: 2, refillPerSec: 0.001 } },
  }, { clock });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'proxy_host_01', maxPeers: 4 } });
  const roomId = r.data.room.id;
  const join = (xff, pid) => call(base, 'POST', `/api/rooms/${roomId}/join`, {
    headers: { 'X-Forwarded-For': xff }, body: { name: 'G', playerId: pid },
  });
  assert.equal((await join('1.1.1.1, 203.0.113.9', 'proxy_guest_01')).status, 200);
  // Rotating the spoofed left part must NOT give a fresh bucket: the rightmost (proxy-appended) entry is the key.
  assert.equal((await join('2.2.2.2, 203.0.113.9', 'proxy_guest_02')).status, 200);
  r = await join('3.3.3.3, 203.0.113.9', 'proxy_guest_03');
  assert.equal(r.status, 429, 'same real client IP must share the bucket regardless of spoofed prefix');
  // A genuinely different rightmost IP is unaffected.
  assert.equal((await join('204.0.113.10', 'proxy_guest_04')).status, 200);
});

test('spectator slots do not consume player seats; host election prefers seated players', async (t) => {
  const { base, close } = await boot({ limits: { maxPeersPerRoom: 8, defaultMaxPeers: 2, maxSpectatorsPerRoom: 2 } });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'spec_host_001', maxPeers: 2 } });
  const roomId = r.data.room.id;
  const host = { token: r.data.token, peerId: r.data.peerId };
  const join = (name, pid, spectator) => call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name, playerId: pid, spectator } });

  r = await join('G1', 'spec_guest_001', false);
  assert.equal(r.status, 200);
  assert.equal(r.data.role, 'player');
  const g1 = { token: r.data.token, peerId: r.data.peerId };

  // room is full (2/2 seats): normal join rejected, spectator join accepted
  r = await join('G2', 'spec_guest_002', false);
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'ROOM_FULL');
  r = await join('S1', 'spec_guest_003', true);
  assert.equal(r.status, 200);
  assert.equal(r.data.role, 'spectator');
  assert.equal(r.data.room.peers, 2, 'spectator must not consume a seat');
  assert.equal(r.data.room.spectators, 1);
  assert.equal(r.data.room.full, true);

  // spectator cap enforced
  r = await join('S2', 'spec_guest_004', true);
  assert.equal(r.status, 200);
  r = await join('S3', 'spec_guest_005', true);
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'SPECTATORS_FULL');

  // publicPeers exposes the role and room list separates seats from spectators
  r = await call(base, 'GET', '/api/rooms');
  const summary = r.data.rooms.find((x) => x.id === roomId);
  assert.equal(summary.peers, 2);
  assert.equal(summary.spectators, 2);
  assert.equal(summary.maxSpectators, 2);

  // host leaves → the earliest seated player (not the earlier-joined spectator) becomes host
  r = await call(base, 'POST', '/api/leave', { token: host.token });
  assert.equal(r.status, 200);
  r = await call(base, 'GET', `/api/poll?since=${g1.token ? 0 : 0}&wait=0`, { token: g1.token });
  assert.equal(r.status, 200);
  assert.equal(r.data.hostPeerId, g1.peerId);
  const s1 = r.data.peers.find((p) => p.name === 'S1');
  assert.equal(s1.role, 'spectator');

  r = await call(base, 'GET', '/api/health');
  assert.equal(r.data.players, 1);
  assert.equal(r.data.spectators, 2);
});

test('banByIp option bans the kicked peer IP without affecting other players', async (t) => {
  const { base, close } = await boot({
    server: { trustProxy: true, trustedProxyHops: 1 },
    limits: { banByIp: true },
  });
  t.after(close);
  const xff = (n) => ({ 'X-Forwarded-For': `198.51.100.${n}` });
  let r = await call(base, 'POST', '/api/rooms', { headers: xff(1), body: { name: 'H', playerId: 'ipban_host_01', maxPeers: 4 } });
  const roomId = r.data.room.id;
  const hostToken = r.data.token;
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(2), body: { name: 'A', playerId: 'ipban_guest_a' } });
  const aPeer = r.data.peerId;
  await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(3), body: { name: 'B', playerId: 'ipban_guest_b' } });

  r = await call(base, 'POST', `/api/rooms/${roomId}/kick`, { headers: xff(1), token: hostToken, body: { peerId: aPeer } });
  assert.equal(r.status, 200);

  // Kicked player: new playerId + no cookie, same IP → banned because banByIp=true
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(2), body: { name: 'A2', playerId: 'ipban_guest_a2' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'BANNED');
  // Another player on a different IP is unaffected.
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { headers: xff(4), body: { name: 'C', playerId: 'ipban_guest_c' } });
  assert.equal(r.status, 200);
});

test('IP keys: IPv4-mapped IPv6 folds to IPv4 and IPv6 aggregates to its /64 prefix', () => {
  assert.equal(normalizeIpKey('203.0.113.7'), '203.0.113.7');
  assert.equal(normalizeIpKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(normalizeIpKey('::FFFF:cb00:7107'), '203.0.113.7');
  assert.equal(normalizeIpKey(' 2001:db8:1:2::1 '), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeIpKey('2001:db8:1:2:ffff:aaaa:bbbb:cccc'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeIpKey('2001:DB8:1:2::9'), normalizeIpKey('2001:db8:1:2::1'));
  assert.notEqual(normalizeIpKey('2001:db8:1:2::1'), normalizeIpKey('2001:db8:1:3::1'));
  assert.equal(normalizeIpKey('[2001:db8::1%eth0]'), '2001:0db8:0000:0000::/64');
  assert.equal(normalizeIpKey('fe80::1%eth0'), normalizeIpKey('fe80::2'));
  assert.equal(normalizeIpKey(undefined), 'unknown');
  assert.equal(normalizeIpKey(''), 'unknown');
});

test('IPv6 rate limiting: rotating addresses inside one /64 cannot mint fresh buckets', async (t) => {
  const clock = { now: 30_000_000 };
  const { base, close } = await boot({
    server: { trustProxy: true, trustedProxyHops: 1 },
    rateLimit: { enabled: true, ip: { capacity: 1000, refillPerSec: 100 }, identity: { capacity: 2, refillPerSec: 0.0001 } },
    identity: { file: '' },
  }, { clock });
  t.after(close);
  const create = (xff) => call(base, 'POST', '/api/identity', { headers: { 'X-Forwarded-For': xff }, body: { name: 'v6' } });
  assert.equal((await create('2001:db8:aa:bb::1')).status, 201);
  assert.equal((await create('2001:db8:aa:bb:1234:5678:9abc:def0')).status, 201, 'same /64 shares the identity bucket');
  let r = await create('2001:db8:aa:bb::ffff');
  assert.equal(r.status, 429, 'third address in the same /64 is rate limited');
  assert.equal(r.data.error.code, 'RATE_LIMITED');
  assert.equal((await create('2001:db8:aa:bc::1')).status, 201, 'a different /64 has its own bucket');
  // IPv4-mapped IPv6 and plain IPv4 spellings share one key.
  assert.equal((await create('::ffff:198.51.100.5')).status, 201);
  assert.equal((await create('198.51.100.5')).status, 201);
  assert.equal((await create('::ffff:198.51.100.5')).status, 429);
});

test('unregistered (legacy) seats cannot forge 昵称#数字 tags or hide invisible characters in names', async (t) => {
  const { base, close } = await boot({ identity: { file: '' }, ladder: { file: '' } });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: '小明#1234', playerId: 'spoof_host_001', roomName: '伪装' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.peers[0].name, '小明1234', 'hashes are stripped from legacy names so tags cannot be spoofed');
  assert.ok(!r.data.peers[0].name.includes('#'));
  const roomId = r.data.room.id;
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: '小\u200b明\u202e＃9999', playerId: 'spoof_guest_02' } });
  assert.equal(r.status, 200);
  const joined = r.data.peers.find((p) => p.playerId === 'spoof_guest_02');
  assert.equal(joined.name, '小明9999', 'zero-width/bidi controls and fullwidth hash are removed');
  // A registered identity still gets the server-issued tagged display name even if a name is supplied.
  r = await call(base, 'POST', '/api/identity', { body: { name: '真小明' } });
  const real = r.data;
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: '假名#0000', playerId: real.identity.playerId, playerSecret: real.playerSecret } });
  assert.equal(r.status, 200);
  assert.equal(r.data.peers.find((p) => p.playerId === real.identity.playerId).name, real.identity.displayName);
});

test('claimPlayerId refuses a legacy id that is currently seated in a live room (pre-hijack guard)', async (t) => {
  const { base, close } = await boot({ identity: { file: '' }, ladder: { file: '' } });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: '受害者', playerId: 'legacy_victim_01' } });
  assert.equal(r.status, 201);
  // The victim's playerId is public in the room view; an attacker tries to register it while in use.
  r = await call(base, 'GET', `/api/rooms/${r.data.room.id}`);
  assert.equal(r.data.peers[0].playerId, 'legacy_victim_01');
  r = await call(base, 'POST', '/api/identity', { body: { name: '抢注者', claimPlayerId: 'legacy_victim_01' } });
  assert.equal(r.status, 201);
  assert.notEqual(r.data.identity.playerId, 'legacy_victim_01');
  assert.match(r.data.identity.playerId, /^u-[a-f0-9]{18}$/);
  // The victim is not locked out: the legacy id is still unregistered and usable.
  r = await call(base, 'POST', '/api/rooms', { body: { name: '受害者', playerId: 'legacy_victim_01' } });
  assert.equal(r.status, 201);
});

test('ladder pacing: new results need room age and per-room spacing; duplicates stay idempotent', async (t) => {
  const clock = { now: 50_000_000 };
  const { base, close } = await boot({
    ladder: { file: '', minMatchMs: 60000 },
    identity: { file: '' },
  }, { clock });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'pace_host_01', maxPeers: 4 } });
  const roomId = r.data.room.id;
  const hostToken = r.data.token;
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G', playerId: 'pace_guest_02' } });
  assert.equal(r.status, 200);
  const report = (suffix, winnerId) => call(base, 'POST', `/api/rooms/${roomId}/ladder/report`, {
    token: hostToken,
    body: { matchId: `${roomId}-${suffix}`, players: ['pace_host_01', 'pace_guest_02'], winnerId },
  });

  // A matchId from another room is rejected before any pacing check.
  r = await call(base, 'POST', `/api/rooms/${roomId}/ladder/report`, {
    token: hostToken,
    body: { matchId: 'OTHER999-g1', players: ['pace_host_01', 'pace_guest_02'], winnerId: 'pace_guest_02' },
  });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'INVALID_MATCH_ID');

  // Brand-new room: too soon for a real match to have finished.
  r = await report('g1', 'pace_guest_02');
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'MATCH_TOO_SOON');
  clock.now += 59_999;
  r = await report('g1', 'pace_guest_02');
  assert.equal(r.status, 409);
  clock.now += 1;
  r = await report('g1', 'pace_guest_02');
  assert.equal(r.status, 200);
  assert.equal(r.data.winPoints, 30);

  // Duplicate of the settled match is still answered (idempotent) even inside the cooldown.
  r = await report('g1', 'pace_guest_02');
  assert.equal(r.status, 200);
  assert.equal(r.data.duplicate, true);

  // A second new result on the same room must wait another full window.
  r = await report('g2', 'pace_host_01');
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'MATCH_TOO_SOON');
  clock.now += 60_000;
  r = await report('g2', 'pace_host_01');
  assert.equal(r.status, 200);
  assert.equal(r.data.winPoints, 30);
  r = await call(base, 'GET', '/api/ladder');
  assert.equal(r.data.totalMatches, 2);
});

test('ladder daily point cap: extra wins still count as wins but award no points until the UTC day rolls over', async (t) => {
  // 23:59 UTC: two minutes later it is the next UTC day (and well inside the 12h token TTL).
  const clock = { now: Date.UTC(2027, 0, 15, 23, 59, 0) };
  const { base, close } = await boot({
    ladder: { file: '', minMatchMs: 0, dailyPointCap: 50 },
    identity: { file: '' },
  }, { clock });
  t.after(close);
  let r = await call(base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'cap_host_0001', maxPeers: 4 } });
  const roomId = r.data.room.id;
  const hostToken = r.data.token;
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'G', playerId: 'cap_guest_002' } });
  assert.equal(r.status, 200);
  const report = (suffix) => call(base, 'POST', `/api/rooms/${roomId}/ladder/report`, {
    token: hostToken,
    body: { matchId: `${roomId}-${suffix}`, players: ['cap_host_0001', 'cap_guest_002'], winnerId: 'cap_guest_002' },
  });

  r = await report('g1');
  assert.equal(r.status, 200);
  assert.equal(r.data.winPoints, 30);
  r = await report('g2');
  assert.equal(r.data.winPoints, 20, 'second win only awards what is left of the 50-point daily cap');
  assert.equal(r.data.results.find((x) => x.isWinner).points, 50);
  r = await report('g3');
  assert.equal(r.status, 200);
  assert.equal(r.data.winPoints, 0, 'capped wins award 0');
  const capped = r.data.results.find((x) => x.isWinner);
  assert.equal(capped.delta, 0);
  assert.equal(capped.points, 50);
  assert.equal(capped.wins, 3, 'wins still count');
  assert.equal(capped.games, 3);

  r = await call(base, 'GET', '/api/ladder');
  assert.equal(r.data.rules.dailyPointCap, 50);
  assert.match(r.data.rules.text, /每天（UTC）最多获得 50 积分/);

  clock.now += 120_000; // past UTC midnight -> next UTC day
  r = await report('g4');
  assert.equal(r.status, 200);
  assert.equal(r.data.winPoints, 30, 'cap resets on the next UTC day');
  assert.equal(r.data.results.find((x) => x.isWinner).points, 80);
});

test('HTTP hardening: HSTS only over TLS, stricter CSP, bounded server timeouts, close() flushes stores', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-hardening-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const idFile = path.join(dir, 'identities.json');
  const ladderFile = path.join(dir, 'ladder.json');
  const { app, base, close } = await boot({
    server: { trustProxy: true, trustedProxyHops: 1 },
    identity: { file: idFile },
    ladder: { file: ladderFile },
  });
  assert.equal(app.server.headersTimeout, 10000);
  assert.equal(app.server.requestTimeout, 30000);
  assert.equal(app.server.keepAliveTimeout, 5000);
  assert.equal(app.server.maxHeadersCount, 100);

  let r = await call(base, 'GET', '/api/health', { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.match(r.headers.get('strict-transport-security') || '', /max-age=31536000; includeSubDomains/);
  const csp = r.headers.get('content-security-policy') || '';
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.match(csp, /default-src 'self'/);
  // Without the proxy's HTTPS marker the response is plain HTTP: no HSTS header.
  r = await call(base, 'GET', '/api/health');
  assert.equal(r.headers.get('strict-transport-security'), null);

  // A created identity is flushed by close() even if the scheduled writer had not run yet.
  r = await call(base, 'POST', '/api/identity', { body: { name: '落盘' } });
  assert.equal(r.status, 201);
  await close();
  const saved = JSON.parse(fs.readFileSync(idFile, 'utf8'));
  assert.equal(saved.identities.length, 1);
  assert.equal(saved.identities[0].playerId, r.data.identity.playerId);

  // With trustProxy off, a client-supplied X-Forwarded-Proto must not trigger HSTS.
  const direct = await boot();
  t.after(direct.close);
  r = await call(direct.base, 'GET', '/api/health', { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.equal(r.headers.get('strict-transport-security'), null);
});

test('persist coalescing: many creates in one turn produce one async snapshot write, never a sync write per request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-persist-'));
  try {
    const file = path.join(dir, 'deep', 'identities.json');
    const store = new IdentityStore({ file });
    for (let i = 0; i < 40; i += 1) store.create({ name: '批量' });
    assert.equal(fs.existsSync(file), false, 'create() does not block on a synchronous full-file write');
    await store.flush();
    assert.equal(store.persistWrites, 1, '40 mutations collapse into a single snapshot write');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).identities.length, 40);
    // Later mutations schedule another write; flush() waits for it.
    store.create({ name: '再来' });
    await store.flush();
    assert.equal(store.persistWrites, 2);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).identities.length, 41);
    assert.equal(store.persister.pending, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('health reports persistenceOk and store error codes without leaking paths, and clears on recovery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-health-persist-'));
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not-a-directory', 'utf8');
  const { app, base, close } = await boot({
    identity: { file: path.join(blocker, 'identities.json') },
    ladder: { file: path.join(blocker, 'ladder.json') },
  });
  t.after(async () => { await close(); fs.rmSync(dir, { recursive: true, force: true }); });

  let h = await call(base, 'GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.data.persistenceOk, true);
  assert.equal(h.data.persistence.identity.persistent, true);
  assert.equal(h.data.persistence.ladder.persistent, true);
  assert.equal(h.data.persistence.identity.lastErrorCode, null);

  const created = await call(base, 'POST', '/api/identity', { body: { name: 'PersistProbe' } });
  assert.equal(created.status, 201);
  app.ladder.persister.persist();
  await app.identities.flush();
  await app.ladder.flush();

  h = await call(base, 'GET', '/api/health');
  assert.equal(h.data.persistenceOk, false, 'failed disk writes degrade persistenceOk on health');
  assert.equal(typeof h.data.persistence.identity.lastErrorCode, 'string');
  assert.ok(h.data.persistence.identity.lastErrorCode.length > 0);
  assert.equal(typeof h.data.persistence.ladder.lastErrorCode, 'string');
  assert.ok(!JSON.stringify(h.data.persistence).includes(dir), 'health must not leak absolute filesystem paths');

  fs.rmSync(blocker, { force: true });
  const created2 = await call(base, 'POST', '/api/identity', { body: { name: 'PersistProbe2' } });
  assert.equal(created2.status, 201);
  app.ladder.persister.persist();
  await app.identities.flush();
  await app.ladder.flush();

  h = await call(base, 'GET', '/api/health');
  assert.equal(h.data.persistenceOk, true, 'next successful write clears lastErrorCode');
  assert.equal(h.data.persistence.identity.lastErrorCode, null);
  assert.equal(h.data.persistence.ladder.lastErrorCode, null);
  assert.ok(fs.existsSync(path.join(blocker, 'identities.json')), 'snapshot file actually written after recovery');
});

test('health treats explicitly memory-only stores as persistent:false with persistenceOk true', async (t) => {
  const { base, close } = await boot({ identity: { file: '' }, ladder: { file: '' } });
  t.after(close);
  const h = await call(base, 'GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.data.persistenceOk, true);
  assert.equal(h.data.persistence.identity.persistent, false);
  assert.equal(h.data.persistence.ladder.persistent, false);
  assert.equal(h.data.persistence.identity.lastErrorCode, null);
});

test('server startup warns when TURN urls set without usable secret (>=8 chars) or static credentials', async (t) => {
  const { spawn } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-turn-warn-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT_ROOT,
    env: isolatedServerEnv({
      ...process.env,
      P2P_HOST: '127.0.0.1', P2P_PORT: '0', P2P_SECRET: 'turn-warn-test-secret-123456',
      P2P_TURN_URLS: 'turn:127.0.0.1:3478', P2P_TURN_SECRET: 'abc', // < 8 chars -> ignored by buildIceServers
      P2P_LOG_LEVEL: 'info',
    }, dir),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  try {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (/listening on/i.test(out) && /TURN urls are configured without a usable credential/i.test(out)) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.match(out, /listening on/i, 'server started');
    assert.match(out, /TURN urls are configured without a usable credential/i, 'startup warns TURN will not be advertised when secret < 8 and no static creds');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const tm = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 2500);
      child.once('exit', () => { clearTimeout(tm); resolve(); });
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
