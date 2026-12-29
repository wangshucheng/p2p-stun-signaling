// P0-2: static-file memory cache (mtime+size validated) and dedicated per-IP static bucket.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';

function makePublicDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-static-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'js'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'js', 'app.js'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(dir, 'styles.css'), 'body{color:#000}\n');
  return dir;
}

async function boot(t, overrides = {}) {
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-static-test-'));
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: true },
    log: { level: 'silent' },
  });
  cfg = deepMerge(cfg, overrides);
  const app = createApp(cfg, { logger: silentLogger });
  const addr = await listen(app);
  const base = `http://127.0.0.1:${addr.port}`;
  const close = () => app.close();
  t.after(close);
  return { app, base, close };
}

test('P0-2: static files are cached in memory, revalidated on mtime/size change, and ETag/304 still work', async (t) => {
  const publicDir = makePublicDir(t);
  const srv = await boot(t, { server: { publicDir } });

  const r1 = await fetch(srv.base + '/js/app.js');
  assert.equal(r1.status, 200);
  const body1 = await r1.text();
  assert.equal(body1, 'export const v = 1;\n');
  const etag1 = r1.headers.get('etag');
  assert.ok(etag1 && etag1.startsWith('"'));
  assert.equal(r1.headers.get('cache-control'), 'no-cache');

  // Second request served from the in-memory cache with the same ETag; conditional GET -> 304.
  const r2 = await fetch(srv.base + '/js/app.js');
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('etag'), etag1);
  assert.equal(await r2.text(), body1);
  const r3 = await fetch(srv.base + '/js/app.js', { headers: { 'If-None-Match': etag1 } });
  assert.equal(r3.status, 304);
  assert.equal(await r3.text(), '');

  // Size change invalidates the cached entry.
  fs.writeFileSync(path.join(publicDir, 'js', 'app.js'), 'export const v = 2;\n');
  const r4 = await fetch(srv.base + '/js/app.js');
  assert.equal(r4.status, 200);
  assert.notEqual(r4.headers.get('etag'), etag1);
  assert.equal(await r4.text(), 'export const v = 2;\n');

  // Same-size content change with a changed mtime invalidates the cached entry too.
  fs.writeFileSync(path.join(publicDir, 'js', 'app.js'), 'export const v = 3;\n');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(publicDir, 'js', 'app.js'), future, future);
  const r5 = await fetch(srv.base + '/js/app.js');
  assert.equal(r5.status, 200);
  assert.equal(await r5.text(), 'export const v = 3;\n');

  // Traversal / escape attempts are still rejected (never leak files outside the public dir).
  const r6 = await fetch(srv.base + '/js/%2e%2e%2fpackage.json');
  assert.ok(r6.status === 400 || r6.status === 403 || r6.status === 404, `expected 400/403/404, got ${r6.status}`);
  const t6 = await r6.text();
  assert.ok(!t6.includes('"name": "pummel-p2p"'), 'package.json must not be served');
});

test('P0-2: static traffic uses its own per-IP bucket (429 + Retry-After) without affecting API buckets', async (t) => {
  const publicDir = makePublicDir(t);
  const srv = await boot(t, {
    server: { publicDir },
    rateLimit: { enabled: true, static: { capacity: 2, refillPerSec: 0.001 } },
  });
  assert.equal((await fetch(srv.base + '/styles.css')).status, 200);
  assert.equal((await fetch(srv.base + '/js/app.js')).status, 200);
  const limited = await fetch(srv.base + '/styles.css');
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'RATE_LIMITED');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  // API bucket is independent from the static bucket.
  const cfg = await fetch(srv.base + '/api/config');
  assert.equal(cfg.status, 200);
});
