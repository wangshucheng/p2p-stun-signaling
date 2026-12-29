import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig, applyEnv, deepMerge, validateConfig, PROJECT_ROOT } from '../src/server/config.js';
import { buildSummaryReport, readFreshTestSummary, childExitCode } from '../scripts/lib/test-summary-report.mjs';
import { isolatedServerEnv, isolatedStoragePathsForDir, freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';

test('loadConfig loads and validates defaults', () => {
  const cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  assert.equal(cfg.server.port, 8000);
  assert.equal(cfg.limits.maxPeersPerRoom, 8);
  assert.ok(Array.isArray(cfg.ice.stunUrls) && cfg.ice.stunUrls.length > 0);
  assert.equal(cfg.ice.pathPolicy.gatherBudgetMs, 3000);
  assert.equal(cfg.ice.pathPolicy.directProbeMs, 6000);
  assert.equal(cfg.ice.pathPolicy.turnProbeMs, 5000);
  assert.equal(cfg.ice.pathPolicy.restartProbeMs, 8000);
  assert.equal(cfg.ice.pathPolicy.reprobeBaseMs, 30000);
  assert.equal(cfg.ice.pathPolicy.reprobeMaxMs, 300000);
  assert.equal(cfg.ice.pathPolicy.relayOnlyAfterFailures, 2);
  assert.equal(cfg.ice.pathPolicy.minStableOpenMs, 2000);
  assert.equal(cfg.ice.pathPolicy.credentialRefreshMarginMs, 600000);
  assert.equal(cfg.rateLimit.enabled, true);
  assert.equal(cfg.metrics.path.enabled, false);
  assert.equal(cfg.rateLimit.pathMetrics.capacity, 120);
  assert.equal(cfg.rateLimit.pathMetrics.refillPerSec, 1);
  assert.deepEqual(cfg.server.cors.allowedOrigins, ['https://wangshucheng.github.io', 'https://7yhxzikn4xk53.space.mcode.cn']);
});

test('deepMerge merges nested objects and replaces arrays', () => {
  const a = { x: { a: 1, b: 2 }, list: [1, 2] };
  const b = { x: { b: 3 }, list: [9] };
  assert.deepEqual(deepMerge(a, b), { x: { a: 1, b: 3 }, list: [9] });
});

test('env overrides apply for ports, secrets, lists, TURN', () => {
  const cfg = applyEnv(loadConfig({ env: {}, cwd: PROJECT_ROOT }), {
    P2P_PORT: '9090',
    P2P_SECRET: 'super-secret-value',
    P2P_STUN_URLS: 'stun:a:3478, stun:b:3478',
    P2P_TURN_URLS: 'turn:relay.example:3478?transport=udp',
    P2P_TURN_SECRET: 'turn-secret-123',
    P2P_TURN_TTL_SEC: '600',
    P2P_ICE_PATH_POLICY: JSON.stringify({ directProbeMs: 7000, relayOnlyAfterFailures: 3 }),
    P2P_PATH_METRICS: 'true',
    P2P_CORS_ORIGINS: 'https://a.example,https://b.example',
    P2P_RATE_LIMIT: 'false',
    P2P_MAX_PEERS: '4',
  });
  assert.equal(cfg.server.port, 9090);
  assert.equal(cfg.server.secret, 'super-secret-value');
  assert.deepEqual(cfg.ice.stunUrls, ['stun:a:3478', 'stun:b:3478']);
  assert.deepEqual(cfg.ice.turn.urls, ['turn:relay.example:3478?transport=udp']);
  assert.equal(cfg.ice.turn.secret, 'turn-secret-123');
  assert.equal(cfg.ice.turn.ttlSec, 600);
  assert.equal(cfg.ice.pathPolicy.directProbeMs, 7000);
  assert.equal(cfg.ice.pathPolicy.relayOnlyAfterFailures, 3);
  assert.equal(cfg.ice.pathPolicy.gatherBudgetMs, 3000, 'unspecified pathPolicy keys keep defaults');
  assert.deepEqual(cfg.server.cors.allowedOrigins, [
    'https://wangshucheng.github.io',
    'https://7yhxzikn4xk53.space.mcode.cn',
    'https://a.example',
    'https://b.example',
  ]);
  assert.equal(cfg.rateLimit.enabled, false);
  assert.equal(cfg.metrics.path.enabled, true);
  assert.equal(cfg.limits.maxPeersPerRoom, 4);
});

test('P2P_API_BASE sets server.apiBase and rejects non-http(s) values', () => {
  const cfg = applyEnv(loadConfig({ env: {}, cwd: PROJECT_ROOT }), { P2P_API_BASE: 'https://game.example.com///' });
  assert.equal(cfg.server.apiBase, 'https://game.example.com');
  const bad = applyEnv(loadConfig({ env: {}, cwd: PROJECT_ROOT }), { P2P_API_BASE: 'javascript:alert(1)' });
  assert.throws(() => validateConfig(bad), /server\.apiBase/);
  const bad2 = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  bad2.server.apiBase = 'not-a-url';
  assert.throws(() => validateConfig(bad2), /server\.apiBase/);
});

test('P2P_DATA_DIR rebases relative store files and keeps absolute overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-data-dir-'));
  try {
    const base = loadConfig({ env: {}, cwd: PROJECT_ROOT });
    const cfg = applyEnv(base, { P2P_DATA_DIR: dir });
    assert.equal(cfg.identity.file, path.join(dir, 'identities.json'));
    assert.equal(cfg.ladder.file, path.join(dir, 'ladder.json'));
    assert.equal(cfg.chainBank.walFile, path.join(dir, 'chain-bank.wal.jsonl'));
    assert.equal(cfg.chainBank.treasuryKeyFile, path.join(dir, 'chain-bank-treasury.json'));
    const absFile = path.join(dir, 'custom-identities.json');
    const abs = applyEnv(loadConfig({ env: {}, cwd: PROJECT_ROOT }), { P2P_DATA_DIR: dir, P2P_IDENTITY_FILE: absFile });
    assert.equal(abs.identity.file, absFile);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2P_CORS_ORIGINS unions with the configured origins and never drops them', () => {
  const base = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  // A stale env var naming only one origin must not remove the other default.
  const cfg = applyEnv(base, { P2P_CORS_ORIGINS: 'https://wangshucheng.github.io' });
  assert.ok(cfg.server.cors.allowedOrigins.includes('https://wangshucheng.github.io'));
  assert.ok(cfg.server.cors.allowedOrigins.includes('https://7yhxzikn4xk53.space.mcode.cn'));
  // Duplicates collapse, order is stable.
  const dup = applyEnv(base, { P2P_CORS_ORIGINS: 'https://a.example,https://a.example' });
  assert.deepEqual(dup.server.cors.allowedOrigins, [
    'https://wangshucheng.github.io',
    'https://7yhxzikn4xk53.space.mcode.cn',
    'https://a.example',
  ]);
  // An empty value leaves the configured list untouched.
  const empty = applyEnv(base, { P2P_CORS_ORIGINS: '' });
  assert.deepEqual(empty.server.cors.allowedOrigins, base.server.cors.allowedOrigins);
});

test('local.json and P2P_CONFIG file are layered between defaults and env', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-cfg-'));
  fs.mkdirSync(path.join(dir, 'config'));
  fs.writeFileSync(path.join(dir, 'config', 'local.json'), JSON.stringify({ server: { port: 8111 } }));
  const prod = path.join(dir, 'prod.json');
  fs.writeFileSync(prod, JSON.stringify({ server: { port: 8222, host: '127.0.0.1' } }));
  const cfg = loadConfig({ env: { P2P_CONFIG: prod }, cwd: dir });
  assert.equal(cfg.server.port, 8222);
  assert.equal(cfg.server.host, '127.0.0.1');
  const cfg2 = loadConfig({ env: { P2P_PORT: '8333' }, cwd: dir });
  assert.equal(cfg2.server.port, 8333);
});

test('validateConfig rejects invalid values', () => {
  const cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg.limits.maxPeersPerRoom = 99;
  assert.throws(() => validateConfig(cfg), /maxPeersPerRoom/);
  const cfg2 = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg2.rateLimit.join.capacity = 0;
  assert.throws(() => validateConfig(cfg2), /rateLimit\.join\.capacity/);
  const cfg3 = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg3.ice.pathPolicy.reprobeMaxMs = 1000;
  assert.throws(() => validateConfig(cfg3), /ice\.pathPolicy\.reprobeMaxMs/);
  const cfg4 = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg4.ice.pathPolicy.relayOnlyAfterFailures = 0;
  assert.throws(() => validateConfig(cfg4), /ice\.pathPolicy\.relayOnlyAfterFailures/);
  assert.throws(() => loadConfig({ env: { P2P_ICE_PATH_POLICY: 'not-json' }, cwd: PROJECT_ROOT }), /P2P_ICE_PATH_POLICY/);
  assert.throws(() => loadConfig({ env: { P2P_ICE_PATH_POLICY: '[]' }, cwd: PROJECT_ROOT }), /P2P_ICE_PATH_POLICY/);
  const cfg5 = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg5.metrics.path.enabled = 'yes';
  assert.throws(() => validateConfig(cfg5), /metrics\.path\.enabled/);
});
test('test-summary report builder and freshness gate accept fresh all-green report and reject stale/failed/mismatched ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-test-report-'));
  try {
    const f1 = path.join(dir, 'alpha.test.mjs');
    const f2 = path.join(dir, 'chain-beta.test.mjs');
    fs.writeFileSync(f1, '// alpha');
    fs.writeFileSync(f2, '// chain-beta');
    const nowMs = Date.now();
    const reportPath = path.join(dir, '.test-summary.json');
    const rep = buildSummaryReport({
      perFile: new Map([[f1, 3], [f2, 2]]),
      failed: [],
      durationMs: 1234,
      now: () => nowMs,
    });
    assert.equal(rep.total, 5);
    assert.equal(rep.chain, 2);
    assert.deepEqual(rep.files, ['alpha.test.mjs', 'chain-beta.test.mjs']);
    fs.writeFileSync(reportPath, JSON.stringify(rep));
    const future = nowMs + 1000;
    const ok = readFreshTestSummary({ reportPath, testFiles: [f2, f1], sourceFiles: [], now: () => future });
    assert.deepEqual(ok, { ok: true, total: 5, chain: 2 });

    // missing file
    assert.equal(readFreshTestSummary({ reportPath: path.join(dir, 'nope.json'), sourceFiles: [], testFiles: [f1, f2], now: () => future }).ok, false);
    // failures present
    fs.writeFileSync(reportPath, JSON.stringify({ ...rep, failed: ['alpha.test.mjs :: boom'] }));
    assert.equal(readFreshTestSummary({ reportPath, sourceFiles: [], testFiles: [f1, f2], now: () => future }).ok, false);
    // expired age
    fs.writeFileSync(reportPath, JSON.stringify(rep));
    assert.equal(readFreshTestSummary({ reportPath, sourceFiles: [], testFiles: [f1, f2], now: () => nowMs + 31 * 60 * 1000 }).ok, false);
    // test file set changed (new file added)
    assert.equal(readFreshTestSummary({ reportPath, sourceFiles: [], testFiles: [f1, f2, path.join(dir, 'gamma.test.mjs')], now: () => future }).ok, false);
    // a test file modified after report finished
    fs.writeFileSync(reportPath, JSON.stringify(rep));
    fs.utimesSync(f1, new Date(future + 60_000), new Date(future + 60_000));
    assert.equal(readFreshTestSummary({ reportPath, sourceFiles: [], testFiles: [f1, f2], now: () => future }).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('summary report tracks source file mtimes, skipped count, and signal-safe child exit codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-src-report-'));
  try {
    const t1 = path.join(dir, 'alpha.test.mjs');
    const s1 = path.join(dir, 'sim-source.js');
    fs.writeFileSync(t1, '// t');
    fs.writeFileSync(s1, 'export const v = 1;');
    const nowMs = Date.now();
    const rep = buildSummaryReport({
      perFile: new Map([[t1, 2]]), failed: [], skipped: 1, sourceFiles: [s1], now: () => nowMs,
    });
    assert.equal(rep.skipped, 1);
    assert.equal(typeof rep.sourceMaxMtimeMs, 'number');
    assert.ok(rep.sourceMaxMtimeMs > 0);

    const reportPath = path.join(dir, '.test-summary.json');
    fs.writeFileSync(reportPath, JSON.stringify(rep));
    assert.equal(readFreshTestSummary({ reportPath, testFiles: [t1], sourceFiles: [s1], now: () => nowMs + 1000 }).ok, true);

    fs.writeFileSync(s1, 'export const v = 2;');
    fs.utimesSync(s1, new Date(nowMs + 60_000), new Date(nowMs + 60_000));
    const stale = readFreshTestSummary({ reportPath, testFiles: [t1], sourceFiles: [s1], now: () => nowMs + 1000 });
    assert.equal(stale.ok, false, 'source file modified after test run invalidates cached summary');
    assert.match(stale.reason, /source/i);

    assert.equal(childExitCode(0, null), 0);
    assert.equal(childExitCode(null, 'SIGKILL'), 1);
    assert.equal(childExitCode(0, 'SIGTERM'), 1);
    assert.equal(childExitCode(2, null), 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B3: isolatedServerEnv overrides all 4 persistent paths and explicit config overrides still win', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-b3-env-test-'));
  try {
    const env = isolatedServerEnv({ P2P_CHAIN_BANK_WAL: path.join(PROJECT_ROOT, 'data', 'should-not-win.jsonl') }, dir);
    const cfg = loadConfig({ env, cwd: PROJECT_ROOT });
    const expected = isolatedStoragePathsForDir(dir);
    assert.equal(cfg.identity.file, expected.identity.file);
    assert.equal(cfg.ladder.file, expected.ladder.file);
    assert.equal(cfg.chainBank.walFile, expected.chainBank.walFile);
    assert.equal(cfg.chainBank.treasuryKeyFile, expected.chainBank.treasuryKeyFile);
    assert.ok(cfg.chainBank.treasuryKeyFile.startsWith(dir), 'treasury key path redirected to temp dir even though it has no dedicated env var');

    const merged = deepMerge(loadConfig({ env: {}, cwd: PROJECT_ROOT }), freshIsolatedStorageConfig('p2p-b3-frag-'));
    const afterExplicit = deepMerge(merged, { identity: { file: '' } });
    assert.equal(afterExplicit.identity.file, '', 'caller explicit memory-only override still wins over fragment');
    assert.ok(afterExplicit.chainBank.walFile.startsWith(os.tmpdir()), 'untouched chainBank WAL path is isolated temp path');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B3 contract: every repo server.js spawn and test createApp boot helper uses storage isolation helpers', () => {
  const spawnScripts = [
    'capture-screens.mjs', 'e2e-browser.mjs', 'e2e-chain-duel.mjs', 'e2e-chain-ticker.mjs',
    'e2e-motion.mjs', 'e2e-multi.mjs', 'e2e-turn.mjs',
  ];
  for (const name of spawnScripts) {
    const src = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', name), 'utf8');
    const spawnIdx = src.indexOf("spawn(process.execPath, ['server.js']");
    assert.ok(spawnIdx >= 0, `${name} spawns server.js`);
    const slice = src.slice(spawnIdx, spawnIdx + 900);
    assert.ok(slice.includes('isolatedServerEnv('), `${name} server.js spawn env uses isolatedServerEnv()`);
    assert.ok(src.includes('createIsolatedStorageDir('), `${name} creates tracked isolated storage dir`);
  }

  const hardening = fs.readFileSync(path.join(PROJECT_ROOT, 'tests/hardening.test.mjs'), 'utf8');
  assert.ok(hardening.includes('isolatedServerEnv('), 'hardening.test.mjs child server.js spawn uses isolatedServerEnv');

  const bootFiles = [
    'hardening.test.mjs', 'identity.test.mjs', 'ladder.test.mjs', 'path-metrics.test.mjs',
    'recovery.test.mjs', 'signaling.test.mjs', 'chain-room-session.test.mjs',
  ];
  for (const name of bootFiles) {
    const src = fs.readFileSync(path.join(PROJECT_ROOT, 'tests', name), 'utf8');
    assert.ok(src.includes('freshIsolatedStorageConfig('), `${name} createApp boot helpers apply freshIsolatedStorageConfig()`);
  }
});

test('F1: validateConfig fills default rateLimit.pathMetrics bucket when omitted (even when metrics disabled)', () => {
  for (const enabled of [false, true]) {
    const cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
    cfg.metrics = { path: { enabled } };
    delete cfg.rateLimit.pathMetrics;
    assert.doesNotThrow(() => validateConfig(cfg), `validateConfig fills pathMetrics bucket (enabled=${enabled})`);
    assert.deepEqual(cfg.rateLimit.pathMetrics, { capacity: 120, refillPerSec: 1 });
  }
});

test('listen() on ephemeral port 0 retries past WHATWG forbidden fetch ports (fake deterministic ports)', async () => {
  const { listen } = await import('../src/server/http-app.js');
  const { isForbiddenFetchPort } = await import('../src/server/port-policy.js');

  assert.equal(isForbiddenFetchPort(6665), true);
  assert.equal(isForbiddenFetchPort(6666), true);
  assert.equal(isForbiddenFetchPort(6000), true);
  assert.equal(isForbiddenFetchPort(10080), true);
  assert.equal(isForbiddenFetchPort(2049), true);
  assert.equal(isForbiddenFetchPort(15000), false);
  assert.equal(isForbiddenFetchPort(8080), false);

  let listenCalls = 0;
  let closeCalls = 0;
  const assigned = [{ port: 6665, address: '127.0.0.1', family: 'IPv4' }, { port: 18888, address: '127.0.0.1', family: 'IPv4' }];
  const fakeServer = {
    once() {},
    removeListener() {},
    listen(_p, _h, cb) { listenCalls += 1; cb(); },
    close(cb) { closeCalls += 1; cb(); },
    address() { return assigned[listenCalls - 1]; },
  };
  const app = { config: { server: { port: 0, host: '127.0.0.1' } }, server: fakeServer };
  const addr = await listen(app);
  assert.equal(listenCalls, 2, 'listen retried once after forbidden port 6665');
  assert.equal(closeCalls, 1, 'closed first listener before retry');
  assert.equal(addr.port, 18888);

  // Fixed non-ephemeral port never retries.
  listenCalls = 0;
  closeCalls = 0;
  const fixedApp = { config: { server: { port: 6665, host: '127.0.0.1' } }, server: { ...fakeServer, listen(_p, _h, cb) { listenCalls += 1; cb(); } } };
  const fixedAddr = await listen(fixedApp);
  assert.equal(listenCalls, 1);
  assert.equal(fixedAddr.port, 6665);
});

test('listen() real ephemeral socket binds a non-forbidden port', async () => {
  const http = await import('node:http');
  const { listen } = await import('../src/server/http-app.js');
  const { isForbiddenFetchPort } = await import('../src/server/port-policy.js');
  const server = http.createServer((req, res) => res.end('ok'));
  const app = { config: { server: { port: 0, host: '127.0.0.1' } }, server };
  const addr = await listen(app);
  try {
    assert.ok(Number.isInteger(addr.port) && addr.port > 0);
    assert.equal(isForbiddenFetchPort(addr.port), false);
  } finally {
    await new Promise((r) => server.close(() => r()));
  }
});

test('port hygiene contract: all script freePort helpers reject WHATWG forbidden ports and server.js uses shared listen', () => {
  const dir = path.join(PROJECT_ROOT, 'scripts');
  const rels = [
    'capture-screens.mjs', 'chain-browser-determinism.mjs', 'e2e-browser.mjs', 'e2e-chain-duel.mjs',
    'e2e-chain-party.mjs', 'e2e-chain-ticker.mjs', 'e2e-motion.mjs', 'e2e-multi.mjs',
    'party-browser-determinism.mjs', 'lib/local-evm.mjs',
  ];
  for (const rel of rels) {
    const src = fs.readFileSync(path.join(dir, rel), 'utf8');
    const m = src.match(/(?:async\s+)?function freePort\s*\([^)]*\)\s*\{/);
    assert.ok(m, `${rel} defines freePort`);
    const body = src.slice(m.index, m.index + 700);
    assert.ok(body.includes('isForbiddenFetchPort('), `${rel} freePort skips forbidden fetch ports`);
    const relImport = rel.startsWith('lib/') ? '../../src/server/port-policy.js' : '../src/server/port-policy.js';
    const impLine = `import { isForbiddenFetchPort } from '${relImport}';`;
    const impIdx = src.indexOf(impLine);
    assert.ok(impIdx >= 0 && impIdx < m.index, `${rel} has real top-level import of isForbiddenFetchPort before freePort`);
    const before = src.slice(0, impIdx);
    const backticks = (before.match(/`/g) || []).length;
    assert.equal(backticks % 2, 0, `${rel} import statement is NOT inside a template literal`);
    assert.equal(before.includes('<!doctype html>'), false, `${rel} import statement is NOT inside inline HTML`);
  }
  const serverJs = fs.readFileSync(path.join(PROJECT_ROOT, 'server.js'), 'utf8');
  assert.ok(serverJs.includes('listen('), 'server.js calls shared listen()');
});
