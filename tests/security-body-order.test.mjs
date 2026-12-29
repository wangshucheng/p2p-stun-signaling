// P0-1: header-first authentication and O(1) Content-Length prechecks on body-bearing routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';

async function boot(overrides = {}) {
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-body-order-'));
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: true },
    log: { level: 'silent' },
  });
  cfg = deepMerge(cfg, overrides);
  const app = createApp(cfg, { logger: silentLogger });
  const addr = await listen(app);
  const port = addr.port;
  const base = `http://127.0.0.1:${port}`;
  return { app, base, port, close: () => app.close() };
}

/** Raw HTTP/1.1 exchange: writes `reqText` (headers only unless extraChunks given) and waits for a
 *  complete response (or timeout). Never sends a body unless the caller provides chunks. */
function rawExchange(port, reqText, { extraChunks = [], timeoutMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let raw = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      socket.destroy();
      reject(new Error(`timeout waiting for response; got ${JSON.stringify(raw)}`));
    }, timeoutMs);
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const idx = raw.indexOf('\r\n\r\n');
      const head = raw.slice(0, idx);
      const body = raw.slice(idx + 4);
      const statusLine = head.split('\r\n')[0] || '';
      const status = Number((/^HTTP\/1\.1 (\d{3})/.exec(statusLine) || [])[1] || 0);
      const headers = {};
      for (const line of head.split('\r\n').slice(1)) {
        const ci = line.indexOf(':');
        if (ci > 0) headers[line.slice(0, ci).trim().toLowerCase()] = line.slice(ci + 1).trim();
      }
      let data = null;
      try { data = body ? JSON.parse(body) : null; } catch { /* ignore */ }
      socket.destroy();
      resolve({ status, headers, raw, data });
    };
    const maybeDone = () => {
      const idx = raw.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const clMatch = /content-length:\s*(\d+)/i.exec(raw.slice(0, idx));
      const cl = clMatch ? Number(clMatch[1]) : 0;
      if (Buffer.byteLength(raw.slice(idx + 4)) >= cl) finish();
    };
    socket.on('connect', () => {
      socket.write(reqText);
      for (const chunk of extraChunks) socket.write(chunk);
    });
    socket.on('data', (chunk) => { raw += chunk.toString('utf8'); maybeDone(); });
    socket.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function jsonCall(base, method, pathname, { token, body } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let payload;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + pathname, { method, headers: h, body: payload });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data, headers: res.headers };
}

test('P0-1: unauthenticated / bad-token / oversized-declared bodies are rejected before any body byte is sent', async (t) => {
  const srv = await boot();
  t.after(() => srv.close());
  const cr = await jsonCall(srv.base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'player_body_host', maxPeers: 4 } });
  assert.equal(cr.status, 201);
  const token = cr.data.token;

  // 1) No Authorization header + 8 MB declared body: 401 immediately (no body sent, no waiting).
  const r1 = await rawExchange(srv.port,
    'POST /api/signal HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 8388608\r\n\r\n');
  assert.equal(r1.status, 401);
  assert.equal(r1.data.error.code, 'UNAUTHORIZED');
  assert.match(String(r1.headers.connection || ''), /close/i);

  // 2) Invalid bearer token + 8 MB declared body: 401 with Connection: close, body never read.
  const r2 = await rawExchange(srv.port,
    'POST /api/signal HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer invalid.token.value\r\nContent-Type: application/json\r\nContent-Length: 8388608\r\n\r\n');
  assert.equal(r2.status, 401);
  assert.match(String(r2.headers.connection || ''), /close/i);

  // 3) Valid bearer token + declared body over the 64 KiB global limit: 413 before reading.
  const r3 = await rawExchange(srv.port,
    `POST /api/signal HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 70000\r\n\r\n`);
  assert.equal(r3.status, 413);
  assert.equal(r3.data.error.code, 'BODY_TOO_LARGE');
  assert.match(String(r3.headers.connection || ''), /close/i);

  // 4) Chunked (no Content-Length) legacy body.token attempt: 401 immediately, nothing read.
  const r4 = await rawExchange(srv.port,
    'POST /api/leave HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n');
  assert.equal(r4.status, 401);
  assert.equal(r4.data.error.code, 'UNAUTHORIZED');
  assert.match(String(r4.headers.connection || ''), /close/i);

  // 5) Authenticated chunked body overflowing the 64 KiB limit: 413 once exceeded, connection closed.
  const chunk = 'x'.repeat(32 * 1024);
  const frame = `${(32 * 1024).toString(16)}\r\n${chunk}\r\n`;
  const r5 = await rawExchange(srv.port,
    `POST /api/signal HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`,
    { extraChunks: [frame, frame, frame] });
  assert.equal(r5.status, 413);
  assert.equal(r5.data.error.code, 'BODY_TOO_LARGE');
  assert.match(String(r5.headers.connection || ''), /close/i);

  // 6) Legacy body.token fallback still works for small declared bodies (backward compatible).
  const legacy = await jsonCall(srv.base, 'POST', '/api/leave', { body: { token } });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.data.ok, true);
});
