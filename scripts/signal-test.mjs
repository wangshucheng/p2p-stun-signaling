#!/usr/bin/env node
/**
 * End-to-end signaling smoke test.
 *
 * Default: boots an in-process server on an ephemeral port (zero setup).
 *   node scripts/signal-test.mjs
 * Against a running server:
 *   node scripts/signal-test.mjs --base https://your-server.example
 *
 * Exercises: health, config, room create/join, authenticated poll/signal,
 * targeted + broadcast relay, ICE/TURN payload, leave. Exits non-zero on failure.
 */
import { loadConfig } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';

function parseArgs(argv) {
  const out = { base: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base' && argv[i + 1]) { out.base = argv[i + 1].replace(/\/+$/, ''); i += 1; }
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(base, method, path, { token, body, rawBody } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  let payload;
  if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  else if (rawBody !== undefined) { payload = rawBody; headers['Content-Type'] = 'application/json'; }
  const res = await fetch(base + path, { method, headers, body: payload });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data, headers: res.headers };
}

let passed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { console.error(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); throw new Error('smoke test failed: ' + name); }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let app = null;
  let base = args.base;
  if (!base) {
    const config = loadConfig({ env: { P2P_RATE_LIMIT: '0', P2P_LOG_LEVEL: 'error', P2P_SECRET: 'smoke-test-secret-0123456789' } });
    app = createApp(config, { logger: silentLogger });
    const addr = await listen(app, { port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${addr.port}`;
    console.log(`[signal-test] in-process server at ${base}`);
  } else {
    console.log(`[signal-test] target ${base}`);
  }

  try {
    let r = await call(base, 'GET', '/api/health');
    check('GET /api/health', r.status === 200 && r.data.ok === true, `status=${r.status}`);

    r = await call(base, 'GET', '/api/config');
    check('GET /api/config', r.status === 200 && r.data.maxPeers === 8, `status=${r.status}`);

    r = await call(base, 'GET', '/api/poll');
    check('poll without token is rejected', r.status === 401, `status=${r.status}`);

    r = await call(base, 'POST', '/api/rooms', { body: { name: 'Host', playerId: 'smoke_host_01', roomName: 'smoke', password: 'pw', maxPeers: 4 } });
    check('create password room', r.status === 201 && r.data.room.hasPassword === true, `status=${r.status} ${JSON.stringify(r.data)}`);
    const room = r.data.room; const host = r.data;

    r = await call(base, 'POST', `/api/rooms/${room.id}/join`, { body: { name: 'Guest', playerId: 'smoke_guest_02', password: 'wrong' } });
    check('join with wrong password rejected', r.status === 403 && r.data.error.code === 'BAD_PASSWORD', `status=${r.status}`);

    r = await call(base, 'POST', `/api/rooms/${room.id}/join`, { body: { name: 'Guest', playerId: 'smoke_guest_02', password: 'pw' } });
    check('join with password', r.status === 200 && r.data.peers.length === 2, `status=${r.status}`);
    const guest = r.data;

    r = await call(base, 'GET', `/api/poll?since=${host.seq}&wait=0`, { token: host.token });
    check('host sees peer-joined', r.status === 200 && r.data.messages.some((m) => m.type === 'peer-joined' && m.data.peerId === guest.peerId), `status=${r.status}`);
    host.seq = r.data.seq;

    r = await call(base, 'POST', '/api/signal', { token: guest.token, body: { type: 'offer', to: host.peerId, data: { sdp: 'fake-offer' } } });
    check('guest sends targeted offer', r.status === 200 && r.data.broadcast === false, `status=${r.status}`);

    r = await call(base, 'GET', `/api/poll?since=${host.seq}&wait=2000`, { token: host.token });
    check('host receives offer via cursor', r.status === 200 && r.data.messages.some((m) => m.type === 'offer' && m.from === guest.peerId), `status=${r.status}`);
    host.seq = r.data.seq;

    const pending = call(base, 'GET', `/api/poll?since=${guest.seq}&wait=3000`, { token: guest.token });
    await sleep(80);
    r = await call(base, 'POST', '/api/signal', { token: host.token, body: { type: 'relay', data: { kind: 'chat', text: 'hello' } } });
    check('host broadcasts relay', r.status === 200 && r.data.broadcast === true, `status=${r.status}`);
    const got = await pending;
    check('guest long-poll woken by broadcast', got.status === 200 && got.data.messages.some((m) => m.type === 'relay' && m.data && m.data.text === 'hello'), `status=${got.status}`);

    r = await call(base, 'GET', '/api/ice', { token: guest.token });
    check('ICE endpoint returns servers', r.status === 200 && Array.isArray(r.data.iceServers) && r.data.iceServers.length >= 1 && 'hasTurn' in r.data, `status=${r.status}`);

    r = await call(base, 'POST', '/api/leave', { token: guest.token, rawBody: JSON.stringify({ token: guest.token }) });
    check('guest leaves (text/plain friendly)', r.status === 200, `status=${r.status}`);

    r = await call(base, 'GET', `/api/poll?since=${host.seq}&wait=0`, { token: host.token });
    check('host sees peer-left', r.status === 200 && r.data.messages.some((m) => m.type === 'peer-left' && m.data.peerId === guest.peerId), `status=${r.status}`);

    r = await call(base, 'POST', '/api/leave', { token: host.token, body: {} });
    check('host leaves', r.status === 200, `status=${r.status}`);

    console.log(`[signal-test] PASS (${passed} checks)`);
  } finally {
    if (app) await app.close();
  }
}

main().catch((err) => {
  console.error('[signal-test] FAILED:', err.message);
  process.exitCode = 1;
});