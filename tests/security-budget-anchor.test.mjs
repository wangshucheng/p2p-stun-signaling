// P0-3: heavy-endpoint budgets anchored to registered identities / IP, room pool quotas,
// and connection caps (global, per-IP direct sockets, maxRequestsPerSocket).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';

function tmpDir(t, prefix = 'p2p-budget-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function boot(t, overrides = {}) {
  const dir = tmpDir(t);
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-budget-test-'));
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: true },
    log: { level: 'silent' },
    identity: { file: path.join(dir, 'identity.json') },
    ladder: { file: path.join(dir, 'ladder.json'), minMatchMs: 0 },
    chainBank: { enabled: true, walFile: path.join(dir, 'chain-bank.wal.jsonl'), treasuryKeyFile: path.join(dir, 'treasury.json') },
  });
  cfg = deepMerge(cfg, overrides);
  const app = createApp(cfg, { logger: silentLogger });
  const addr = await listen(app);
  const port = addr.port;
  const base = `http://127.0.0.1:${port}`;
  const close = () => app.close();
  t.after(close);
  return { app, base, port, close };
}

async function call(base, method, pathname, { token, body, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.Authorization = 'Bearer ' + token;
  let payload;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + pathname, { method, headers: h, body: payload });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

function waitForClose(socket, ms = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => done(false), ms);
    socket.once('close', () => done(true));
    socket.once('error', () => done(true));
  });
}

test('P0-3: heavy bucket is keyed by registered identity; anonymous seats share the per-IP budget', async (t) => {
  const srv = await boot(t, { rateLimit: { enabled: true, chainBank: { capacity: 2, refillPerSec: 0.001 } } });
  const idA = await call(srv.base, 'POST', '/api/identity', { body: { name: '甲' } });
  assert.equal(idA.status, 201);
  const A = { playerId: idA.data.identity.playerId, secret: idA.data.playerSecret };
  const cr = await call(srv.base, 'POST', '/api/rooms', { body: { name: 'Host', playerId: A.playerId, playerSecret: A.secret, roomName: '预算测试' } });
  assert.equal(cr.status, 201);
  const roomId = cr.data.room.id;
  const tokenA = cr.data.token;

  // Host (registered identity A): 2 tokens, then 429 on the heavy chainBank bucket.
  const a1 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: tokenA, body: {} });
  const a2 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: tokenA, body: {} });
  assert.notEqual(a1.status, 429);
  assert.notEqual(a2.status, 429);
  const a3 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: tokenA, body: {} });
  assert.equal(a3.status, 429);
  assert.equal(a3.data.error.code, 'RATE_LIMITED');

  // Registered identity C has its own budget: passes the bucket (fails host check 403), then 429.
  const idC = await call(srv.base, 'POST', '/api/identity', { body: { name: '丙' } });
  assert.equal(idC.status, 201);
  const C = { playerId: idC.data.identity.playerId, secret: idC.data.playerSecret };
  const jrC = await call(srv.base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'C', playerId: C.playerId, playerSecret: C.secret } });
  assert.equal(jrC.status, 200);
  const c1 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: jrC.data.token, body: {} });
  assert.equal(c1.status, 403);
  assert.equal(c1.data.error.code, 'NOT_HOST');
  const c2 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: jrC.data.token, body: {} });
  assert.equal(c2.status, 403);
  const c3 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: jrC.data.token, body: {} });
  assert.equal(c3.status, 429);

  // Anonymous seats on the same IP share one budget; re-joining to mint a new peerId cannot refresh it.
  const jrD = await call(srv.base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'D', playerId: 'anon_guest_one' } });
  assert.equal(jrD.status, 200);
  const d1 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: jrD.data.token, body: {} });
  assert.equal(d1.status, 403);
  const d2 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: jrD.data.token, body: {} });
  assert.equal(d2.status, 403);
  const d3 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: jrD.data.token, body: {} });
  assert.equal(d3.status, 429);

  const jrE = await call(srv.base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'E', playerId: 'anon_guest_two' } });
  assert.equal(jrE.status, 200);
  const e1 = await call(srv.base, 'POST', '/api/chain/bank/session/request', { token: jrE.data.token, body: {} });
  assert.equal(e1.status, 429, 'fresh anonymous peerId on the same IP must not get a fresh heavy budget');
});

test('P0-3: per-IP room quota (429 ROOM_QUOTA) and anonymous room pool (503 ROOM_LIMIT); registered hosts keep the reserved pool', async (t) => {
  const srv = await boot(t, {
    server: { trustProxy: true, trustedProxyHops: 1 },
    limits: { maxRoomsPerIp: 2, anonymousRoomQuota: 2, maxRooms: 10 },
  });
  const ff = (ip) => ({ 'X-Forwarded-For': ip });
  const anonRoom = (ip, pid) => call(srv.base, 'POST', '/api/rooms', { headers: ff(ip), body: { name: 'H', playerId: pid } });

  assert.equal((await anonRoom('198.51.100.1', 'anon_host_one')).status, 201);
  assert.equal((await anonRoom('198.51.100.1', 'anon_host_two')).status, 201);
  const third = await anonRoom('198.51.100.1', 'anon_host_three');
  assert.equal(third.status, 429);
  assert.equal(third.data.error.code, 'ROOM_QUOTA');
  const otherIp = await anonRoom('198.51.100.2', 'anon_host_four');
  assert.equal(otherIp.status, 503);
  assert.equal(otherIp.data.error.code, 'ROOM_LIMIT');

  // Registered host bypasses the anonymous pool reservation (still subject to per-IP room quota).
  const idR = await call(srv.base, 'POST', '/api/identity', { headers: ff('198.51.100.3'), body: { name: '注册房主' } });
  assert.equal(idR.status, 201);
  const reg = await call(srv.base, 'POST', '/api/rooms', {
    headers: ff('198.51.100.3'),
    body: { name: 'R', playerId: idR.data.identity.playerId, playerSecret: idR.data.playerSecret },
  });
  assert.equal(reg.status, 201);
  const reg2 = await call(srv.base, 'POST', '/api/rooms', {
    headers: ff('198.51.100.3'),
    body: { name: 'R', playerId: idR.data.identity.playerId, playerSecret: idR.data.playerSecret },
  });
  assert.equal(reg2.status, 201);
  const reg3 = await call(srv.base, 'POST', '/api/rooms', {
    headers: ff('198.51.100.3'),
    body: { name: 'R', playerId: idR.data.identity.playerId, playerSecret: idR.data.playerSecret },
  });
  assert.equal(reg3.status, 429);
  assert.equal(reg3.data.error.code, 'ROOM_QUOTA');
});

test('P0-3: room quotas follow the rateLimit switch (P2P_RATE_LIMIT=false turns both off)', async (t) => {
  const srv = await boot(t, {
    rateLimit: { enabled: false },
    limits: { maxRoomsPerIp: 1, anonymousRoomQuota: 1, maxRooms: 10 },
  });
  for (const pid of ['anon_host_x1', 'anon_host_x2', 'anon_host_x3']) {
    const r = await call(srv.base, 'POST', '/api/rooms', { body: { name: 'H', playerId: pid } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  }
});

test('P0-3: direct deployments cap concurrent sockets per IP; trustProxy hands that to the reverse proxy', async (t) => {
  const srv = await boot(t, { server: { maxConnectionsPerIp: 3 }, rateLimit: { enabled: false } });
  assert.equal(srv.app.server.maxConnections, 4096);
  assert.equal(srv.app.server.maxRequestsPerSocket, 1000);

  const open = () => new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port: srv.port });
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
  const held = [await open(), await open(), await open()];
  t.after(() => { for (const s of held) s.destroy(); });

  // 4th concurrent socket from the same IP is destroyed by the server.
  const extra = net.connect({ host: '127.0.0.1', port: srv.port });
  const closed = await waitForClose(extra, 1500);
  assert.equal(closed, true, '4th socket must be closed by the per-IP connection cap');
  extra.destroy();

  // Closing one held socket frees a slot.
  held[0].destroy();
  await new Promise((r) => setTimeout(r, 100));
  const again = await open();
  t.after(() => again.destroy());
  const resp = await new Promise((resolve, reject) => {
    let raw = '';
    const timer = setTimeout(() => reject(new Error('timeout')), 1500);
    again.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.includes('\r\n\r\n')) { clearTimeout(timer); resolve(raw); }
    });
    again.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
  });
  assert.match(resp, /^HTTP\/1\.1 200 /);
});

test('P0-3: with trustProxy enabled the Node per-IP socket cap is inert (proxy addresses are shared)', async (t) => {
  const srv = await boot(t, { server: { trustProxy: true, maxConnectionsPerIp: 1 }, rateLimit: { enabled: false } });
  const s1 = net.connect({ host: '127.0.0.1', port: srv.port });
  const s2 = net.connect({ host: '127.0.0.1', port: srv.port });
  t.after(() => { s1.destroy(); s2.destroy(); });
  await new Promise((resolve, reject) => { let n = 0; const done = () => { n += 1; if (n === 2) resolve(); }; s1.once('connect', done); s2.once('connect', done); s1.once('error', reject); s2.once('error', reject); });
  let s2Closed = false;
  s2.once('close', () => { s2Closed = true; });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(s2Closed, false, 'per-IP socket cap must be disabled behind a trusted proxy');
});