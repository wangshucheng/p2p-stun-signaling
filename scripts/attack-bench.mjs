#!/usr/bin/env node
/**
 * P2 attack-cost regression benchmark (`npm run bench:attack`).
 *
 * Boots a local in-process app and runs 8 attack-cost vectors with threshold assertions
 * (plan §4 targets, with a local-loopback floor where network round-trip dominates).
 * Exits non-zero on any regression. No external dependencies, no production data touched.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { freshIsolatedStorageConfig } from './lib/isolated-server-storage.mjs';
import { LedgerService } from '../src/chain/ledger.js';
import { ChainBank } from '../src/server/chain-bank.js';
import { RoomManager } from '../src/server/rooms.js';
import { IdentityStore } from '../src/server/identity.js';
import { LadderStore } from '../src/server/ladder.js';

const SECRET = 'attack-bench-secret-0123456789';
const results = [];

function medianMs(fn, runs = 30) {
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn(i);
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

function record(id, metric, valueMs, thresholdMs, detail) {
  const ok = Number.isFinite(valueMs) && valueMs <= thresholdMs;
  results.push({ id, metric, value: valueMs, threshold: thresholdMs, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${metric}: ${valueMs.toFixed(3)}ms (limit ${thresholdMs}ms)${detail ? ' — ' + detail : ''}`);
}

function rawExchange(port, reqText, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let raw = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      socket.destroy();
      reject(new Error('rawExchange timeout'));
    }, timeoutMs);
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const idx = raw.indexOf('\r\n\r\n');
      const head = raw.slice(0, idx);
      const status = Number((/^HTTP\/1\.1 (\d{3})/.exec(head.split('\r\n')[0] || '') || [])[1] || 0);
      socket.destroy();
      resolve({ status, head });
    };
    socket.on('connect', () => socket.write(reqText));
    socket.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      const idx = raw.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const cl = /content-length:\s*(\d+)/i.exec(raw.slice(0, idx));
      const need = cl ? Number(cl[1]) : 0;
      if (raw.length >= raw.indexOf('\r\n\r\n') + 4 + need) finish();
    });
    socket.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Sequential keep-alive HTTP/1.1 requests on one socket; returns per-request latencies (ms). */
function rawKeepAliveSeries(port, reqText, count, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setNoDelay(true);
    let buf = Buffer.alloc(0);
    const times = [];
    let start = 0;
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; socket.destroy(); reject(new Error('rawKeepAliveSeries timeout')); } }, timeoutMs);
    const send = () => { start = performance.now(); socket.write(reqText); };
    const onData = (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = buf.subarray(0, idx).toString('utf8');
        const m = /content-length:\s*(\d+)/i.exec(head);
        const need = m ? Number(m[1]) : 0;
        if (buf.length < idx + 4 + need) return;
        buf = buf.subarray(idx + 4 + need);
        times.push(performance.now() - start);
        if (times.length >= count) {
          done = true;
          clearTimeout(timer);
          socket.end();
          resolve(times);
          return;
        }
        send();
      }
    };
    socket.on('connect', send);
    socket.on('data', onData);
    socket.on('error', (err) => { if (!done) { done = true; clearTimeout(timer); reject(err); } });
  });
}

async function main() {
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-attack-bench-'));
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: true },
    log: { level: 'silent' },
  });
  const app = createApp(cfg, { logger: silentLogger });
  const addr = await listen(app);
  const port = addr.port;
  const base = `http://127.0.0.1:${port}`;
  try {
    // --- A: static assets served from memory cache (warm, keep-alive keep socket RTT low) ---
    const warm = await fetch(base + '/');
    await warm.arrayBuffer();
    const staticTimes = await rawKeepAliveSeries(port, 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n', 30);
    staticTimes.sort((a, b) => a - b);
    const staticP50 = staticTimes[Math.floor(staticTimes.length / 2)];
    record('A', 'static GET / (warm keep-alive, p50)', staticP50, 5, 'handler target 0.03ms; loopback floor applies');

    // --- B: unauthenticated 8 MiB settle body — headers only, 401 before reading body ---
    const unauthTimes = [];
    for (let i = 0; i < 12; i += 1) {
      const t0 = performance.now();
      const r = await rawExchange(port,
        'POST /api/chain/bank/session/0123456789abcdef0123456789abcdef/settle HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 8388608\r\n\r\n');
      unauthTimes.push(performance.now() - t0);
      if (r.status !== 401 && r.status !== 429) throw new Error(`B expected 401, got ${r.status}`);
    }
    unauthTimes.sort((a, b) => a - b);
    record('B', 'unauth 8 MiB settle (headers only, p50)', unauthTimes[Math.floor(unauthTimes.length / 2)], 10, '401 before body read');

    // Room/token for authenticated junk vector.
    const cr = await fetch(base + '/api/rooms', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'H', playerId: 'bench_host_0001', maxPeers: 4 }),
    });
    const crData = await cr.json();
    if (!cr.ok || !crData.token) throw new Error(`room create failed: ${cr.status}`);
    // --- C: authenticated junk settle — known session precheck rejects before reading 4 MiB body ---
    const junkTimes = [];
    for (let i = 0; i < 12; i += 1) {
      const t0 = performance.now();
      const r = await rawExchange(port,
        `POST /api/chain/bank/session/0123456789abcdef0123456789abcdef/settle HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${crData.token}\r\nContent-Type: application/json\r\nContent-Length: 4194304\r\n\r\n`);
      junkTimes.push(performance.now() - t0);
      if (r.status !== 404 && r.status !== 400) throw new Error(`C expected 404 NO_SESSION, got ${r.status}`);
    }
    junkTimes.sort((a, b) => a - b);
    record('C', 'auth junk 4 MiB settle (session precheck, p50)', junkTimes[Math.floor(junkTimes.length / 2)], 10, 'NO_SESSION before body read');

    // Health snapshot must expose the new read-only observability fields.
    const healthRes = await fetch(base + '/api/health');
    const health = await healthRes.json();
    const requiredHealth = ['eventLoopDelayP99Ms', 'walBytes', 'sessions', 'walSessions', 'verifiedPrefixBytes', 'limiterBuckets', 'early401', 'early413', 'budget429'];
    const missing = requiredHealth.filter((k) => !(k in health));
    if (missing.length) throw new Error('health missing fields: ' + missing.join(','));
    if (!(health.early401 >= 12)) throw new Error(`health.early401 expected >=12, got ${health.early401}`);
    console.log(`INFO health: ${JSON.stringify(Object.fromEntries(requiredHealth.map((k) => [k, health[k]])))}`);

    // --- D: WAL compaction boundedness (100 events -> compact -> 0-byte WAL, snapshot reload identical) ---
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-attack-bench-direct-'));
    try {
      const walPath = path.join(tmpRoot, 'ledger.wal.jsonl');
      const ledger = new LedgerService({ walPath });
      const pk = 'a'.repeat(64);
      ledger.createAccount(pk, { balance: 1000n });
      for (let i = 0; i < 100; i += 1) ledger.deposit(pk, 1n);
      const walBefore = fs.statSync(walPath).size;
      const seqBefore = ledger.seq;
      const compact = ledger.compact();
      const walAfter = fs.statSync(walPath).size;
      const reloaded = new LedgerService({ walPath });
      const okD = compact.ok && walBefore > 1000 && walAfter === 0 && reloaded.seq === seqBefore && reloaded.getAccount(pk).balance === 1100n;
      results.push({ id: 'D', metric: 'WAL compaction (100 events)', value: walAfter, threshold: 0, ok: okD });
      console.log(`${okD ? 'PASS' : 'FAIL'} D WAL compaction: ${walBefore}B -> ${walAfter}B, snapshot=${compact.snapshotBytes}B, reload seq=${reloaded.seq}`);

      // --- F: active-session lookup with 25k sessions in memory (room index, O(1)) ---
      const bankCfg = deepMerge({ ...cfg }, freshIsolatedStorageConfig('p2p-attack-bench-bank-'));
      const bank = new ChainBank({
        config: bankCfg,
        ledger: new LedgerService({ walPath: null }),
        treasuryKeyFile: path.join(tmpRoot, 'treasury.json'),
        identity: new IdentityStore({ file: '', now: () => 1_700_000_000_000 }),
        logger: silentLogger,
      });
      const benchSid = 'f'.repeat(32);
      for (let i = 0; i < 25000; i += 1) {
        const sid = i.toString(16).padStart(32, '0');
        bank.ledger.sessions.set(sid, {
          sessionIdHex: sid, status: i === 0 ? 'active' : 'settled', kind: 'party', createdAtSeq: i + 1,
          meta: { roomId: i === 0 ? 'room-bench' : 'room-other' },
        });
      }
      bank.ledger.sessions.set(benchSid, { sessionIdHex: benchSid, status: 'active', kind: 'party', createdAtSeq: 1, meta: { roomId: 'room-bench' } });
      bank.roomBlocking.set('room-bench', new Set([benchSid]));
      const lookupMs = medianMs(() => {
        const sid = bank._findRoomBlockingSessionId('room-bench');
        if (sid !== benchSid) throw new Error('unexpected active session');
      }, 200);
      record('F', 'active-session lookup @25k sessions', lookupMs, 0.05, 'room index O(1)');

      // --- G: identity discriminator allocation @30k identities (name index) ---
      const idFile = path.join(tmpRoot, 'identities.json');
      const identities = [];
      const NAMES = 3000;
      for (let i = 0; i < NAMES * 10; i += 1) {
        identities.push({
          playerId: `u-${i.toString(16).padStart(18, '0')}`,
          name: `玩家${i % NAMES}`,
          discriminator: String(1000 + Math.floor(i / NAMES)),
          secretHash: 'a'.repeat(64), createdAt: 1, updatedAt: 1,
        });
      }
      fs.writeFileSync(idFile, JSON.stringify({ version: 1, savedAt: 1, identities }));
      const idStore = new IdentityStore({ file: idFile, now: () => 1 });
      const idMs = medianMs(() => { idStore.create({ name: '玩家7' }); }, 20);
      record('G', 'identity.create @30k identities', idMs, 5, 'discriminator Set index');
      idStore._persist();
      await idStore.flush();

      // --- H: ladder profile @5000 players (sorted/rank cache) ---
      const ladder = new LadderStore({ file: '', now: () => 1_700_000_000_000 });
      for (let i = 0; i < 5000; i += 1) {
        ladder.players.set(`p-${String(i).padStart(5, '0')}`, {
          playerId: `p-${String(i).padStart(5, '0')}`, name: `P${i}`, points: i, wins: 0, games: 0,
          streak: 0, bestStreak: 0, dayKey: '', dayPoints: 0, createdAt: 1, updatedAt: 1,
        });
      }
      ladder.profile('p-00010');
      const ladderMs = medianMs(() => ladder.profile('p-00010'), 200);
      record('H', 'ladder.profile @5k players', ladderMs, 0.5, 'rank cache');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // --- E: room quota — per-IP concurrent hosting cap (2), third room rejected 429 ROOM_QUOTA ---
    const rooms = new RoomManager({
      rateLimit: { enabled: true },
      limits: {
        maxRooms: 20, maxRoomsPerIp: 2, anonymousRoomQuota: 0,
        defaultMaxPeers: 8, maxPeersPerRoom: 8, maxSpectatorsPerRoom: 4,
        maxHistory: 100, maxHistoryBytes: 200000, maxWaitMs: 1000,
        peerStaleMs: 45000, sweepIntervalMs: 15000, roomIdleMs: 900000,
        nameMaxLen: 24, roomNameMaxLen: 32, banMs: 600000, banByIp: false,
      },
    }, { now: () => 1000 });
    rooms.createRoom({ name: 'h1', roomName: 'r1', hostName: 'H1', playerId: 'bench-h1', ip: '7.7.7.7' });
    rooms.createRoom({ name: 'h2', roomName: 'r2', hostName: 'H2', playerId: 'bench-h2', ip: '7.7.7.7' });
    let quotaStatus = 0;
    try {
      rooms.createRoom({ name: 'h3', roomName: 'r3', hostName: 'H3', playerId: 'bench-h3', ip: '7.7.7.7' });
    } catch (err) {
      quotaStatus = err.status;
    }
    const okE = quotaStatus === 429;
    results.push({ id: 'E', metric: '3rd room per IP', value: quotaStatus, threshold: 429, ok: okE });
    console.log(`${okE ? 'PASS' : 'FAIL'} E room quota: 3rd room/IP status=${quotaStatus} (expected 429 ROOM_QUOTA)`);
  } finally {
    await app.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} attack-cost vectors passed`);
  if (failed.length) {
    console.error('FAILED: ' + failed.map((f) => f.id).join(', '));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});