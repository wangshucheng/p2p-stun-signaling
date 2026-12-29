import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { PathMetrics } from '../src/server/path-metrics.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';

async function boot(overrides = {}) {
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-path-metrics-'));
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

test('PathMetrics aggregates fixed-enum counters and bounds key space', () => {
  let clock = 5000;
  const m = new PathMetrics({ now: () => clock });

  let r = m.record('peer-a', {
    state: 'direct',
    from: 'direct-probing',
    to: 'direct',
    attemptMode: 'all',
    natMapping: 'eim',
    reason: 'dc-open',
    at: 1234,
  });
  assert.deepEqual(r, { ok: true, accepted: 1 });
  let snap = m.snapshot();
  assert.equal(snap.peers, 1);
  assert.equal(snap.accepted, 1);
  assert.equal(snap.rejected, 0);
  assert.equal(snap.byState.direct, 1);
  assert.equal(snap.byNatMapping.eim, 1);
  assert.equal(snap.byAttemptMode.all, 1);
  assert.equal(snap.byTransition['direct-probing->direct'], 1);
  assert.equal(snap.byReason['dc-open'], 1);
  assert.equal(snap.lastAt, 1234);
  assert.equal(snap.lastSeenAt, 5000);

  // {events:[...]} batch accepted for a second peer; attemptMode/natMapping optional.
  clock = 6000;
  r = m.record('peer-b', {
    events: [
      { state: 'turn', from: 'turn-probing', to: 'turn', attemptMode: 'relay', natMapping: 'adm', reason: 'dc-open', at: 2000 },
      { state: 'signal-only', from: 'direct-probing', to: 'signal-only', reason: 'attempt-timeout' },
    ],
  });
  assert.deepEqual(r, { ok: true, accepted: 2 });
  snap = m.snapshot();
  assert.equal(snap.peers, 2);
  assert.equal(snap.accepted, 3);
  assert.equal(snap.byState.turn, 1);
  assert.equal(snap.byState['signal-only'], 1);
  assert.equal(snap.byNatMapping.adm, 1);
  assert.equal(snap.byAttemptMode.relay, 1);
  assert.equal(snap.byReason['dc-open'], 2);
  assert.equal(snap.byReason['attempt-timeout'], 1);
  assert.equal(snap.lastAt, 2000);
  assert.equal(snap.lastSeenAt, 6000);

  // Invalid inputs are rejected all-or-nothing and counted.
  const before = JSON.stringify(m.snapshot());
  for (const bad of [
    { state: 'bogus' },
    { state: 'direct', natMapping: 'cone' },
    { state: 'direct', from: 'nope' },
    { state: 'direct', attemptMode: 'udp' },
    { state: 'direct', at: 'now' },
    { state: 'direct', reason: 7 },
    null,
    [],
    {},
    { events: [] },
    { events: Array.from({ length: 33 }, () => ({ state: 'direct' })) },
    { events: [{ state: 'direct' }, { state: 'bogus' }] },
  ]) {
    const res = m.record('peer-x', bad);
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.ok(res.error);
  }
  snap = m.snapshot();
  const beforeObj = JSON.parse(before);
  assert.equal(snap.accepted, beforeObj.accepted);
  assert.equal(snap.byState.direct, beforeObj.byState.direct);
  assert.equal(snap.rejected, 12);
  assert.equal(snap.peers, 2, 'rejected requests never register peers');

  // Distinct reason keys are capped (overflow folds into "other"); reason is truncated to 64 chars.
  const longReason = 'r'.repeat(100);
  assert.equal(m.record('peer-c', { state: 'direct', reason: longReason }).ok, true);
  snap = m.snapshot();
  assert.equal(snap.byReason['r'.repeat(64)], 1);
  for (let i = 0; i < 80; i += 1) m.record('peer-c', { state: 'direct', reason: 'reason-' + i });
  snap = m.snapshot();
  const reasonKeys = Object.keys(snap.byReason);
  assert.ok(reasonKeys.length <= 65, `reason keys bounded, got ${reasonKeys.length}`);
  assert.equal(snap.byReason.other, 19, 'first 61 new reasons fill the 64-key cap, the rest fold into other');

  // Peer set is bounded and counters still advance for overflow peers.
  const small = new PathMetrics({ maxPeers: 2 });
  for (const p of ['p1', 'p2', 'p3', 'p4']) small.record(p, { state: 'direct' });
  assert.equal(small.snapshot().peers, 2);
  assert.equal(small.snapshot().byState.direct, 4);
});

test('POST /api/metrics/path is opt-in, authenticated, per-peer rate limited, and validated', async (t) => {
  // Default: disabled → 503 and /api/config advertises false.
  const offSrv = await boot();
  t.after(() => offSrv.close());
  let r = await call(offSrv.base, 'POST', '/api/rooms', { body: { name: 'H', roomName: 'metrics-off', maxPeers: 4, playerId: 'player_host_m1' } });
  assert.equal(r.status, 201);
  const offRoom = r.data.room.id;
  let offToken = r.data.token;
  r = await call(offSrv.base, 'GET', '/api/config');
  assert.equal(r.data.pathMetricsEnabled, false);
  r = await call(offSrv.base, 'POST', '/api/metrics/path', { token: offToken, body: { state: 'direct' } });
  assert.equal(r.status, 503);
  assert.equal(r.data.error.code, 'PATH_METRICS_DISABLED');
  r = await call(offSrv.base, 'POST', `/api/rooms/${offRoom}/join`, { body: { name: 'B', playerId: 'player_guest_m2' } });
  assert.equal(r.status, 200);

  // Enabled with a tiny per-peer bucket (2 tokens).
  const srv = await boot({
    metrics: { path: { enabled: true } },
    rateLimit: { enabled: true, pathMetrics: { capacity: 2, refillPerSec: 0.001 } },
  });
  t.after(() => srv.close());
  r = await call(srv.base, 'GET', '/api/config');
  assert.equal(r.data.pathMetricsEnabled, true);

  r = await call(srv.base, 'POST', '/api/rooms', { body: { name: 'H', roomName: 'metrics-on', maxPeers: 4, playerId: 'player_host_m3' } });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  const A = { peerId: r.data.peerId, token: r.data.token };
  // Registered identity B gets its own heavy-bucket budget independent of A's shared anonymous IP bucket.
  r = await call(srv.base, 'POST', '/api/identity', { body: { name: 'Bee' } });
  assert.equal(r.status, 201);
  const bIdentity = { playerId: r.data.identity.playerId, secret: r.data.playerSecret };
  r = await call(srv.base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'B', playerId: bIdentity.playerId, playerSecret: bIdentity.secret } });
  assert.equal(r.status, 200);
  const B = { peerId: r.data.peerId, token: r.data.token };

  // Missing/invalid token → 401 (not an anonymous write endpoint).
  r = await call(srv.base, 'POST', '/api/metrics/path', { body: { state: 'direct' } });
  assert.equal(r.status, 401);
  assert.equal(r.data.error.code, 'UNAUTHORIZED');

  // Valid event from A.
  r = await call(srv.base, 'POST', '/api/metrics/path', {
    token: A.token,
    body: { state: 'direct', from: 'direct-probing', to: 'direct', attemptMode: 'all', natMapping: 'eim', reason: 'dc-open', at: 1000 },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.accepted, 1);
  assert.equal(r.data.totals.accepted, 1);
  assert.equal(r.data.totals.byState.direct, 1);
  assert.equal(r.data.totals.peers, 1);

  // Invalid body from A → 400 BAD_METRIC (second token consumed).
  r = await call(srv.base, 'POST', '/api/metrics/path', { token: A.token, body: { state: 'warp' } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'BAD_METRIC');
  assert.equal(srv.app.pathMetrics.snapshot().rejected, 1);

  // Third request from A → 429 (per-peer pathMetrics bucket) with Retry-After.
  r = await call(srv.base, 'POST', '/api/metrics/path', { token: A.token, body: { state: 'direct' } });
  assert.equal(r.status, 429);
  assert.equal(r.data.error.code, 'RATE_LIMITED');
  assert.ok(Number(r.headers.get('retry-after')) >= 1);

  // Peer B is a registered identity with its own heavy bucket and can still submit a batch.
  r = await call(srv.base, 'POST', '/api/metrics/path', {
    token: B.token,
    body: { events: [
      { state: 'turn-probing', attemptMode: 'relay', natMapping: 'adm' },
      { state: 'signal-only', from: 'turn-probing', to: 'signal-only', reason: 'attempt-timeout' },
    ] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.accepted, 2);
  assert.equal(r.data.totals.accepted, 3);
  assert.equal(r.data.totals.peers, 2);
  assert.equal(r.data.totals.byState['turn-probing'], 1);
  assert.equal(r.data.totals.byState['signal-only'], 1);
  assert.equal(r.data.totals.byAttemptMode.relay, 1);
  assert.equal(r.data.totals.byNatMapping.adm, 1);
  assert.equal(r.data.totals.byTransition['turn-probing->signal-only'], 1);
  assert.equal(r.data.totals.byReason['attempt-timeout'], 1);
  // No identifying fields leak into the aggregate snapshot.
  assert.ok(!JSON.stringify(r.data.totals).includes(A.peerId));
  assert.ok(!JSON.stringify(r.data.totals).includes(B.peerId));
});
test('F1: PathMetrics constructor initializes _lastAtSeen, keeps peerIds out of snapshot and bounds byReason keys', () => {
  const pm = new PathMetrics({ now: () => 12345 });
  assert.ok(Object.prototype.hasOwnProperty.call(pm, '_lastAtSeen'), '_lastAtSeen explicitly initialized in constructor');
  assert.equal(pm.snapshot().lastSeenAt, null);

  assert.equal(pm.record('peer-secret-A', { state: 'turn', reason: 'r0' }).ok, true);
  assert.equal(pm.record('peer-secret-B', { state: 'direct' }).ok, true);
  for (let i = 0; i < 80; i += 1) pm.record('peer-secret-A', { state: 'idle', reason: 'custom-reason-' + i });
  const snap = pm.snapshot();
  assert.equal(snap.peers, 2, 'distinct reporter count preserved');
  assert.equal(JSON.stringify(snap).includes('peer-secret'), false, 'no peerId strings appear in snapshot payload');
  assert.equal(snap.lastSeenAt, 12345);
  const reasonKeys = Object.keys(snap.byReason);
  assert.ok(reasonKeys.length <= 65 && snap.byReason.other > 0, `byReason bounded to MAX_REASONS + other (got ${reasonKeys.length} keys)`);
});

test('F1 docs/comments: path metrics docs and code comments match bounded aggregate implementation', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const read = (rel) => fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');

  const pmSrc = read('src/server/path-metrics.js');
  const httpSrc = read('src/server/http-app.js');
  assert.equal(pmSrc.includes('no room/peer ids'), false, 'path-metrics.js comment must not claim zero peer ids when _peers set stores them in memory');
  assert.equal(httpSrc.includes('only fixed-enum counters are stored'), false, 'http-app path metrics comment must not claim only fixed enums when byReason accepts strings');

  const protocol = read('docs/protocol.md');
  const configRow = protocol.split('\n').find((l) => l.startsWith('| `GET /api/config`'));
  assert.ok(configRow && configRow.includes('pathMetricsEnabled'), 'protocol.md /api/config row lists pathMetricsEnabled');

  const metricsRow = protocol.split('\n').find((l) => l.startsWith('| `POST /api/metrics/path`'));
  assert.ok(metricsRow, 'protocol.md has /api/metrics/path row');
  assert.equal(metricsRow.includes('`totals` 为固定枚举聚合计数'), false, 'metrics row must not claim byReason is fixed enum');
  for (const field of ['byReason', 'other', 'received', 'accepted', 'rejected', 'lastSeenAt']) {
    assert.ok(metricsRow.includes(field), `metrics row documents field/behavior ${field}`);
  }
});
