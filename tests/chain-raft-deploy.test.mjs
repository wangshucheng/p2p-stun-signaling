import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FileRaftStorage } from '../src/chain/raft-file.js';
import { MemoryRaftStorage } from '../src/chain/raft.js';
import { RaftError } from '../src/chain/raft.js';
import { RaftLedgerReplica } from '../src/chain/raft-ledger.js';
import { RaftHttpTransport, parseRaftPeerList } from '../src/chain/raft-http.js';
import {
  LedgerHttpClient, createLedgerHttpClient, httpRequest, httpRequestWithRetry, normalizeTlsClientOptions,
} from '../src/chain/ledger-http-client.js';
import { createLedgerHttpServer } from '../src/chain/ledger-http.js';
import { certificateFingerprint } from '../src/chain/tls-mesh.js';
import {
  RAFT_BACKUP_FORMAT, createRaftSnapshotBackup, computeRaftBackupDigest,
  verifyRaftSnapshotBackup, restoreRaftSnapshotBackup,
} from '../src/chain/raft-backup.js';
import { LedgerService } from '../src/chain/ledger.js';
import { bytesToHex } from '../src/chain/bytes.js';
import { fetchWithRetry } from './chain-helpers.mjs';
import { allocPortBlock, launchClusterOnPortBlock } from './port-block.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER_SERVER = path.join(REPO_ROOT, 'scripts', 'chain-ledger-server.mjs');
const BACKUP_CLI = path.join(REPO_ROOT, 'scripts', 'chain-ledger-backup.mjs');
const TLS_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'tls');
const TLS_CA_PATH = path.join(TLS_DIR, 'ca.pem');
const TLS_CA = fs.readFileSync(TLS_CA_PATH, 'utf8');
const tlsCertPath = (name) => path.join(TLS_DIR, `${name}-cert.pem`);
const tlsKeyPath = (name) => path.join(TLS_DIR, `${name}-key.pem`);
const tlsCertPem = (name) => fs.readFileSync(tlsCertPath(name), 'utf8');
const tlsKeyPem = (name) => fs.readFileSync(tlsKeyPath(name), 'utf8');
const tlsFingerprint = (name) => certificateFingerprint(tlsCertPem(name));
const tlsClientOptions = (name, extra = {}) => ({
  ca: TLS_CA, cert: tlsCertPem(name), key: tlsKeyPem(name), minVersion: 'TLSv1.3', ...extra,
});
const tlsServerOptions = (name, extra = {}) => ({
  key: tlsKeyPem(name), cert: tlsCertPem(name), ca: TLS_CA,
  requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3', ...extra,
});

// Single-process fixtures pass `P2P_LEDGER_PORT=0` and read the bound port back
// from the startup banner, so they never race with another suite allocating
// loopback ports. Cases that genuinely need a port number before the server
// exists — multi-node clusters (every peer URL must be known before the first
// process boots) and "the target is not up yet" retry tests — allocate from
// ./port-block.mjs instead; clusters additionally relaunch on a fresh block if
// a node still reports EADDRINUSE.

function listenServer(server, scheme = 'http') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve(`${scheme}://127.0.0.1:${port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function requestJson(url, { method = 'GET', headers = {}, body = null, tls: tlsOptions = null } = {}) {
  const res = await httpRequest(url, { method, headers, body, tls: tlsOptions, timeoutMs: 5000 });
  const text = res.body.toString('utf8');
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch { json = null; } }
  return { status: res.status, headers: res.headers, text, json };
}

async function fetchHealthTls(url, certName = 'peer-d') {
  const res = await requestJson(`${url}/health`, { tls: tlsClientOptions(certName) });
  if (res.status !== 200) throw new Error(`health HTTP ${res.status}`);
  return res.json;
}

function startLedger(env) {
  const child = spawn(process.execPath, [LEDGER_SERVER], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let settled = false;
  const banner = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error(`ledger server did not start: ${stdout} ${stderr}`)); }
    }, 10000);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const line = stdout.split('\n').find((l) => l.trim());
      if (line && !settled && line.trim().startsWith('{')) {
        clearTimeout(timer);
        try { settled = true; resolve(JSON.parse(line)); } catch (err) { settled = true; reject(err); }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(new Error(`ledger server exited early (${code}): ${stderr} ${stdout}`)); }
    });
  });
  return { child, banner, getStderr: () => stderr };
}

async function stopLedger(handle) {
  const { child } = handle;
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { lastError = err; }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function fetchHealth(url) {
  const res = await fetchWithRetry(`${url}/health`);
  if (!res.ok) throw new Error(`health HTTP ${res.status}`);
  return res.json();
}

test('FileRaftStorage persists meta/log/snapshot atomically and rejects corrupt files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-raft-file-'));
  try {
    const file = path.join(dir, 'raft.json');
    const storage = new FileRaftStorage(file);
    await storage.saveMeta({ currentTerm: 2, votedFor: 'solo', commitIndex: 1 });
    await storage.appendEntries([{ index: 1, term: 1, command: { n: 1 } }]);
    await storage.saveSnapshot({ lastIncludedIndex: 1, lastIncludedTerm: 1, data: { items: [1] } });
    const loaded = await new FileRaftStorage(file).load();
    assert.equal(loaded.currentTerm, 2);
    assert.equal(loaded.votedFor, 'solo');
    assert.equal(loaded.commitIndex, 1);
    assert.deepEqual(loaded.log, []);
    assert.deepEqual(loaded.snapshot, { lastIncludedIndex: 1, lastIncludedTerm: 1, data: { items: [1] } });

    await storage.appendEntries([{ index: 2, term: 2, command: { n: 2 } }]);
    const reopened = await new FileRaftStorage(file).load();
    assert.deepEqual(reopened.log.map((e) => e.index), [2]);
    await storage.truncateFrom(2);
    assert.deepEqual((await new FileRaftStorage(file).load()).log, []);

    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{ not json');
    assert.throws(() => new FileRaftStorage(bad), (err) => err.code === 'BAD_STORAGE');
    assert.throws(() => new FileRaftStorage(''), /filePath/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseRaftPeerList validates peer specs and RaftHttpTransport rejects missing peer URLs', async () => {
  assert.deepEqual(parseRaftPeerList('', { selfId: 'solo' }), { ids: ['solo'], urls: {} });
  assert.deepEqual(parseRaftPeerList('', { selfId: 'solo', selfUrl: 'http://127.0.0.1:9000/' }), {
    ids: ['solo'], urls: { solo: 'http://127.0.0.1:9000' },
  });
  assert.deepEqual(parseRaftPeerList('a=http://127.0.0.1:1/,b=http://127.0.0.1:2', { selfId: 'a' }), {
    ids: ['a', 'b'], urls: { a: 'http://127.0.0.1:1', b: 'http://127.0.0.1:2' },
  });
  assert.deepEqual(parseRaftPeerList('a,b=http://127.0.0.1:2', { selfId: 'a', selfUrl: 'http://127.0.0.1:1' }).urls, {
    a: 'http://127.0.0.1:1', b: 'http://127.0.0.1:2',
  });
  assert.throws(() => parseRaftPeerList('a=http://x,b', { selfId: 'a' }), /missing a URL/);
  assert.throws(() => parseRaftPeerList('a=http://x,a=http://y', { selfId: 'a' }), /duplicate/);
  assert.throws(() => parseRaftPeerList('b=http://x', { selfId: 'a' }), /include selfId/);
  assert.throws(() => parseRaftPeerList('bad id=http://x', { selfId: 'bad id' }), /selfId/);

  const transport = new RaftHttpTransport({ selfId: 'a', peerUrls: { b: 'http://127.0.0.1:1' } });
  await assert.rejects(() => transport.send('missing', { type: 'x' }), (err) => err.code === 'NO_PEER_URL');
  await assert.rejects(() => transport.send('b', null), (err) => err.code === 'BAD_MESSAGE');
  assert.equal(transport.stats().failures, 2);
});

test('Raft snapshot backup signs, verifies, replays tail log and restores a WAL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-raft-backup-'));
  try {
    const seed = new Uint8Array(32).fill(4);
    const storage = new MemoryRaftStorage();
    const replica = new RaftLedgerReplica({
      id: 'solo', peers: ['solo'], storage, ledgerSeed: seed,
      random: () => 0.1, electionTimeoutMs: 100, heartbeatIntervalMs: 20,
    });
    await replica.init(0);
    await replica.tick(500);
    assert.equal(replica.isLeader, true);
    const alice = new Uint8Array(32).fill(5);
    await replica.createAccount(alice, { balance: 100n });
    await replica.deposit(alice, 25n);
    assert.equal(replica.raft.lastApplied, 3);

    const first = await createRaftSnapshotBackup({ replica, createdAt: '2026-02-03T04:05:06.000Z' });
    assert.equal(first.format, RAFT_BACKUP_FORMAT);
    assert.equal(first.version, 1);
    assert.equal(first.createdAt, '2026-02-03T04:05:06.000Z');
    assert.equal(first.lastIncludedIndex, 3);
    assert.equal(first.logEntries, 0);
    assert.equal(first.seq, 2);
    assert.equal(first.eventCount, 2);
    assert.match(first.digest, /^[0-9a-f]{64}$/);
    assert.match(first.signature, /^[0-9a-f]{128}$/);
    assert.equal(first.ledgerPubkey, replica.ledger.stats().ledgerPubkey);
    assert.equal(first.stats.accounts, 1);

    // Write one more committed entry after the snapshot so the backup carries a tail log.
    await replica.deposit(alice, 5n);
    assert.equal(replica.raft.snapshotIndex, 3);
    assert.equal(replica.raft.log.length, 1);
    const withTail = await createRaftSnapshotBackup({ replica, takeSnapshot: false });
    assert.equal(withTail.lastIncludedIndex, 3);
    assert.equal(withTail.logEntries, 1);
    assert.equal(withTail.committedLogEntries, 1);
    assert.equal(withTail.seq, 3);
    assert.equal(withTail.eventCount, 3);

    const file = path.join(dir, 'raft-backup.json');
    fs.writeFileSync(file, JSON.stringify(withTail, null, 2));
    const summary = verifyRaftSnapshotBackup(file, { ledgerSeed: seed });
    assert.equal(summary.ok, true);
    assert.equal(summary.format, RAFT_BACKUP_FORMAT);
    assert.equal(summary.seq, 3);
    assert.equal(summary.eventCount, 3);
    assert.equal(summary.logEntries, 1);
    assert.equal(summary.stats.accounts, 1);
    assert.equal(summary.stats.ledgerPubkey, replica.ledger.stats().ledgerPubkey);
    assert.throws(() => verifyRaftSnapshotBackup(file, { ledgerSeed: new Uint8Array(32).fill(9) }),
      (err) => err.code === 'SEED_MISMATCH');

    const walPath = path.join(dir, 'restored.wal.jsonl');
    const restored = restoreRaftSnapshotBackup({ backupPath: file, walPath, ledgerSeed: seed });
    assert.equal(restored.ok, true);
    assert.equal(restored.seq, 3);
    assert.equal(restored.eventCount, 3);
    const ledger = new LedgerService({ walPath, ledgerSeed: seed });
    assert.equal(ledger.getAccount(alice).balance, 130n);
    assert.equal(ledger.events.length, 3);
    assert.throws(() => restoreRaftSnapshotBackup({ backupPath: file, walPath, ledgerSeed: seed }),
      (err) => err.code === 'WAL_EXISTS');
    assert.equal(restoreRaftSnapshotBackup({ backupPath: file, walPath, overwrite: true, ledgerSeed: seed }).ok, true);

    // Digest tampering without re-signing is rejected.
    const tamperedDigest = JSON.parse(JSON.stringify(withTail));
    tamperedDigest.log[0].term += 1;
    fs.writeFileSync(path.join(dir, 'bad-digest.json'), JSON.stringify(tamperedDigest));
    assert.throws(() => verifyRaftSnapshotBackup(path.join(dir, 'bad-digest.json')),
      (err) => err.code === 'RAFT_BACKUP_DIGEST_MISMATCH');

    // Recomputing the digest without the ledger key still fails signature verification.
    const tamperedSigned = JSON.parse(JSON.stringify(withTail));
    tamperedSigned.snapshot.data.events[0].balance = '999999';
    tamperedSigned.digest = computeRaftBackupDigest(tamperedSigned);
    fs.writeFileSync(path.join(dir, 'bad-sig.json'), JSON.stringify(tamperedSigned));
    assert.throws(() => verifyRaftSnapshotBackup(path.join(dir, 'bad-sig.json')),
      (err) => err.code === 'RAFT_BACKUP_SIGNATURE_INVALID');

    // Broken log continuity is rejected even before replay.
    const broken = JSON.parse(JSON.stringify(first));
    broken.log = [{ index: 5, term: 1, command: { noop: true } }];
    fs.writeFileSync(path.join(dir, 'broken.json'), JSON.stringify(broken));
    assert.throws(() => verifyRaftSnapshotBackup(path.join(dir, 'broken.json')),
      (err) => err.code === 'RAFT_BACKUP_INVALID');
    await replica.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LedgerHttpClient follows bounded 421 leader hints, 307 redirects and stops loops', async (t) => {
  const leader = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, method: req.method, url: req.url,
        token: req.headers['x-ledger-admin-token'] || null,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
  });
  const leaderUrl = await listenServer(leader);
  const follower = http.createServer((req, res) => {
    res.writeHead(421, {
      'content-type': 'application/json',
      'x-raft-leader': 'leader-1',
      'x-raft-leader-url': leaderUrl,
    });
    res.end(JSON.stringify({ ok: false, error: { code: 'NOT_LEADER', leaderId: 'leader-1', leaderUrl } }));
  });
  const followerUrl = await listenServer(follower);
  const noUrlFollower = http.createServer((req, res) => {
    res.writeHead(421, { 'content-type': 'application/json', 'x-raft-leader': 'leader-1' });
    res.end(JSON.stringify({ ok: false, error: { code: 'NOT_LEADER', leaderId: 'leader-1' } }));
  });
  const noUrlFollowerUrl = await listenServer(noUrlFollower);
  const redirector = http.createServer((req, res) => {
    res.writeHead(307, { location: `${leaderUrl}/redirected` });
    res.end();
  });
  const redirectorUrl = await listenServer(redirector);
  let hops = 0;
  const counter = http.createServer((req, res) => {
    hops += 1;
    res.writeHead(307, { location: `/hop-${hops}` });
    res.end();
  });
  const counterUrl = await listenServer(counter);
  t.after(async () => {
    await Promise.all([leader, follower, noUrlFollower, redirector, counter].map(closeServer));
  });

  const client = createLedgerHttpClient({ baseUrl: followerUrl, adminToken: 'adm' });
  const got = await client.get(`/accounts/${'11'.repeat(32)}`);
  assert.equal(got.status, 200);
  assert.equal(got.redirects, 1);
  assert.equal(got.leaderId, 'leader-1');
  assert.ok(got.url.startsWith(leaderUrl));
  assert.equal(got.json.url, `/accounts/${'11'.repeat(32)}`);
  assert.equal(got.json.token, 'adm');

  const posted = await client.post('/accounts', { json: { pubkey: '22'.repeat(32), balance: '7' } });
  assert.equal(posted.status, 200);
  assert.equal(posted.json.method, 'POST');
  assert.match(posted.json.body, /22{32}/);

  const mapped = await new LedgerHttpClient({ baseUrl: noUrlFollowerUrl, peerUrls: { 'leader-1': leaderUrl } }).get('/health');
  assert.equal(mapped.status, 200);
  assert.equal(mapped.redirects, 1);
  assert.equal(mapped.json.url, '/health');

  const followed = await new LedgerHttpClient({ baseUrl: redirectorUrl }).get('/anything');
  assert.equal(followed.status, 200);
  assert.equal(followed.redirects, 1);
  assert.equal(followed.json.url, '/redirected');

  const limited = await new LedgerHttpClient({ baseUrl: counterUrl, maxRedirects: 2 });
  const stopped = await limited.get('/start');
  assert.equal(stopped.status, 307);
  assert.equal(stopped.redirects, 2);
  assert.equal(hops, 3);

  const none = await new LedgerHttpClient({ baseUrl: followerUrl, maxRedirects: 0 }).get('/health');
  assert.equal(none.status, 421);
  assert.equal(none.redirects, 0);

  assert.throws(() => new LedgerHttpClient({ baseUrl: 'ftp://x' }), /protocol/);
  assert.throws(() => new LedgerHttpClient({ baseUrl: followerUrl, maxRedirects: -1 }), /maxRedirects/);
});

test('httpRequest and LedgerHttpClient enforce TLS/mTLS, safe retries and HTTPS downgrade refusal', async (t) => {
  const tlsServer = createLedgerHttpServer({
    ledger: { stats: () => ({ role: 'leader' }) },
    adminToken: 'secret',
    clusterToken: 'cluster-secret',
    tls: tlsServerOptions('peer-a'),
    allowedClientFingerprints: [tlsFingerprint('peer-a'), tlsFingerprint('peer-d')],
  });
  const tlsUrl = await listenServer(tlsServer, 'https');
  const { port: tlsPort } = tlsServer.address();

  let getHits = 0;
  const flakyGetServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      getHits += 1;
      if (getHits === 1) { req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hits: getHits }));
    });
  });
  const flakyGetUrl = await listenServer(flakyGetServer);

  let postHits = 0;
  const flakyPostServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      postHits += 1;
      if (postHits === 1) { req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hits: postHits }));
    });
  });
  const flakyPostUrl = await listenServer(flakyPostServer);

  let downgradeHits = 0;
  const downgradeTarget = http.createServer((req, res) => {
    downgradeHits += 1;
    res.writeHead(200);
    res.end('{}');
  });
  const downgradeTargetUrl = await listenServer(downgradeTarget);
  const downgradeTlsServer = https.createServer(tlsServerOptions('peer-a'), (req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/r307') {
        res.writeHead(307, { location: `${downgradeTargetUrl}/stolen` });
        res.end();
        return;
      }
      res.writeHead(421, {
        'content-type': 'application/json',
        'x-raft-leader-url': downgradeTargetUrl,
      });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_LEADER', leaderId: 'leader', leaderUrl: downgradeTargetUrl } }));
    });
  });
  const downgradeTlsUrl = await listenServer(downgradeTlsServer, 'https');

  const [latePort] = await allocPortBlock(1);
  let lateServer = null;
  let lateTimer = null;
  t.after(async () => {
    if (lateTimer) clearTimeout(lateTimer);
    await Promise.all([
      tlsServer, flakyGetServer, flakyPostServer, downgradeTarget, downgradeTlsServer,
      ...(lateServer ? [lateServer] : []),
    ].map(closeServer));
  });

  const protocol = await new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port: tlsPort, ...tlsClientOptions('peer-a') }, () => {
      const p = socket.getProtocol();
      socket.end();
      resolve(p);
    });
    socket.once('error', reject);
  });
  assert.equal(protocol, 'TLSv1.3');

  const ok = await requestJson(`${tlsUrl}/health`, { tls: tlsClientOptions('peer-a') });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);

  await assert.rejects(
    () => httpRequest(`${tlsUrl}/health`, { tls: { cert: tlsCertPem('peer-a'), key: tlsKeyPem('peer-a') } }),
    (err) => /^(UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|ERR_TLS_)/.test(String(err.code || ''))
      || /unable to verify|self-signed/i.test(err.message),
  );
  let tlsErrorAttempts = 0;
  await assert.rejects(
    () => httpRequestWithRetry(`${tlsUrl}/health`, {
      tls: { cert: tlsCertPem('peer-a'), key: tlsKeyPem('peer-a'), minVersion: 'TLSv1.3' },
    }, { retries: 3, retryDelayMs: 1, idempotent: true }),
    (err) => { tlsErrorAttempts = err.attempts; return true; },
  );
  assert.equal(tlsErrorAttempts, 1);
  await assert.rejects(
    () => httpRequest(`${tlsUrl}/health`, { tls: tlsClientOptions('peer-a', { servername: 'wrong.example' }) }),
    (err) => err.code === 'ERR_TLS_CERT_ALTNAME_INVALID',
  );
  const unlisted = await requestJson(`${tlsUrl}/health`, { tls: tlsClientOptions('peer-e') });
  assert.equal(unlisted.status, 403);
  assert.equal(unlisted.json.error.code, 'CLIENT_CERT_FORBIDDEN');
  await assert.rejects(() => httpRequest(`${tlsUrl}/health`, { tls: { ca: TLS_CA, minVersion: 'TLSv1.3' } }));

  assert.throws(() => normalizeTlsClientOptions({ minVersion: 'TLSv1.1' }), /minVersion/);
  assert.throws(() => normalizeTlsClientOptions({ nope: true }), /unsupported/);
  assert.throws(() => normalizeTlsClientOptions({ minVersion: 'TLSv1.3', maxVersion: 'TLSv1.2' }), /minVersion/);
  assert.throws(() => new LedgerHttpClient({ baseUrl: 'http://127.0.0.1:1', tls: tlsClientOptions('peer-a') }), /https/);
  assert.throws(() => new LedgerHttpClient({
    baseUrl: tlsUrl, peerUrls: { other: 'http://127.0.0.1:1' }, tls: tlsClientOptions('peer-a'),
  }), /https/);
  assert.throws(() => new RaftHttpTransport({
    selfId: 'a', peerUrls: { b: 'http://127.0.0.1:1' }, tls: tlsClientOptions('peer-a'),
  }), /https/);
  assert.throws(() => createLedgerHttpServer({
    ledger: { stats: () => ({}) }, tls: tlsServerOptions('peer-a'), peerUrls: { other: 'http://127.0.0.1:1' },
  }), /https/);
  assert.throws(() => createLedgerHttpServer({
    ledger: { stats: () => ({}) }, tls: tlsServerOptions('peer-a', { requestCert: false }),
    allowedClientFingerprints: [tlsFingerprint('peer-a')],
  }), /requestCert/);

  const tlsClient = new LedgerHttpClient({ baseUrl: tlsUrl, tls: tlsClientOptions('peer-a') });
  const tlsHealth = await tlsClient.get('/health');
  assert.equal(tlsHealth.status, 200);
  assert.equal(tlsHealth.attempts, 1);
  assert.equal(tlsHealth.json.ok, true);
  assert.deepEqual(tlsClient.stats(), { requests: 1, attempts: 1, retries: 0, failures: 0, redirects: 0, lastError: null });

  const retryGetClient = new LedgerHttpClient({ baseUrl: flakyGetUrl, retries: 1, retryDelayMs: 5, maxRetryDelayMs: 10 });
  const retriedGet = await retryGetClient.get('/flaky');
  assert.equal(retriedGet.status, 200);
  assert.equal(retriedGet.attempts, 2);
  assert.equal(getHits, 2);
  assert.deepEqual(retryGetClient.stats(), { requests: 1, attempts: 2, retries: 1, failures: 0, redirects: 0, lastError: null });

  const retryPostClient = new LedgerHttpClient({ baseUrl: flakyPostUrl, retries: 2, retryDelayMs: 5 });
  await assert.rejects(() => retryPostClient.post('/write', { json: { a: 1 } }));
  assert.equal(postHits, 1);
  assert.equal(retryPostClient.stats().attempts, 1);
  assert.equal(retryPostClient.stats().retries, 0);
  assert.equal(retryPostClient.stats().failures, 1);

  const lateServerPromise = new Promise((resolve, reject) => {
    lateTimer = setTimeout(() => {
      lateServer = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
        });
      });
      lateServer.once('error', reject);
      lateServer.listen(latePort, '127.0.0.1', resolve);
    }, 30);
  });
  const retryConnectClient = new LedgerHttpClient({
    baseUrl: `http://127.0.0.1:${latePort}`, retries: 2, retryDelayMs: 60, maxRetryDelayMs: 60,
  });
  const connectedLater = await retryConnectClient.post('/late', { json: { a: 1 } });
  assert.equal(connectedLater.status, 200);
  assert.equal(connectedLater.attempts, 2);
  assert.equal(retryConnectClient.stats().retries, 1);
  await lateServerPromise;

  const downgradeClient = new LedgerHttpClient({ baseUrl: downgradeTlsUrl, tls: tlsClientOptions('peer-a'), maxRedirects: 3 });
  const r307 = await downgradeClient.get('/r307');
  assert.equal(r307.status, 307);
  assert.equal(r307.redirects, 0);
  const r421 = await downgradeClient.get('/r421');
  assert.equal(r421.status, 421);
  assert.equal(r421.redirects, 0);
  await assert.rejects(
    () => httpRequest(`${downgradeTargetUrl}/plain`, { tls: tlsClientOptions('peer-a') }),
    (err) => err.code === 'TLS_REQUIRES_HTTPS',
  );
  assert.equal(downgradeHits, 0);
});

test('RaftHttpTransport and HTTPS follower proxy enforce mTLS, bounded retries and safe write retry policy', async (t) => {
  const rpcMessages = [];
  const leaderLedger = {
    stats: () => ({ role: 'leader' }),
    async createAccount(pubkey, opts) {
      return { pubkey, balance: BigInt(opts.balance || 0), staked: 0n, reputation: 0 };
    },
    async handleMessage(from, message) {
      rpcMessages.push({ from, message });
    },
  };
  const followerLedger = {
    stats: () => ({ role: 'follower' }),
    async createAccount() { throw new RaftError('NOT_LEADER', 'not leader', { leaderId: 'leader' }); },
    async getAccount() { throw new RaftError('NOT_LEADER', 'not leader', { leaderId: 'leader' }); },
  };
  const leaderServer = createLedgerHttpServer({
    ledger: leaderLedger,
    adminToken: 'secret',
    clusterToken: 'ct',
    tls: tlsServerOptions('peer-a'),
    allowedClientFingerprints: [tlsFingerprint('peer-b'), tlsFingerprint('peer-d')],
  });
  const leaderUrl = await listenServer(leaderServer, 'https');
  const followerServer = createLedgerHttpServer({
    ledger: followerLedger,
    adminToken: 'secret',
    clusterToken: 'ct',
    selfId: 'follower',
    peerUrls: { leader: leaderUrl },
    proxyToLeader: true,
    tls: tlsServerOptions('peer-b'),
    outboundTls: tlsClientOptions('peer-b'),
    allowedClientFingerprints: [tlsFingerprint('peer-d')],
    proxyRetries: 2,
    proxyRetryDelayMs: 5,
    proxyMaxRetryDelayMs: 10,
  });
  const followerUrl = await listenServer(followerServer, 'https');

  let retryHits = 0;
  const flakyRpcServer = https.createServer(tlsServerOptions('peer-a'), (req, res) => {
    retryHits += 1;
    req.resume();
    req.on('end', () => {
      if (retryHits === 1) { req.socket.destroy(); return; }
      if (retryHits === 2) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"ok":false}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const flakyRpcUrl = await listenServer(flakyRpcServer, 'https');

  let proxyPostHits = 0;
  let proxyGetHits = 0;
  const proxyLeaderServer = https.createServer(tlsServerOptions('peer-a', { requestCert: false }), (req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'POST') {
        proxyPostHits += 1;
        req.socket.destroy();
        return;
      }
      proxyGetHits += 1;
      if (proxyGetHits === 1) { req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        account: { pubkey: 'aa'.repeat(32), balance: '1', staked: '0', reputation: 0 },
      }));
    });
  });
  const proxyLeaderUrl = await listenServer(proxyLeaderServer, 'https');
  const retryFollowerServer = createLedgerHttpServer({
    ledger: followerLedger,
    adminToken: 'secret',
    selfId: 'follower-retry',
    peerUrls: { leader: proxyLeaderUrl },
    proxyToLeader: true,
    tls: tlsServerOptions('peer-b'),
    outboundTls: tlsClientOptions('peer-b'),
    allowedClientFingerprints: [tlsFingerprint('peer-d')],
    proxyRetries: 2,
    proxyRetryDelayMs: 5,
    proxyMaxRetryDelayMs: 10,
  });
  const retryFollowerUrl = await listenServer(retryFollowerServer, 'https');
  t.after(async () => {
    await Promise.all([leaderServer, followerServer, flakyRpcServer, proxyLeaderServer, retryFollowerServer].map(closeServer));
  });

  const mtlsClient = new LedgerHttpClient({
    baseUrl: followerUrl, tls: tlsClientOptions('peer-d'), adminToken: 'secret', retries: 1, retryDelayMs: 5,
  });
  const created = await mtlsClient.post('/accounts', { json: { pubkey: '11'.repeat(32), balance: '7' } });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.headers['x-raft-proxied-by'], 'follower');
  assert.equal(created.headers['x-raft-proxy-hop'], '1');
  assert.equal(created.json.account.balance, '7');
  assert.equal(created.attempts, 1);

  const transport = new RaftHttpTransport({
    selfId: 'follower', peerUrls: { leader: leaderUrl }, token: 'ct',
    tls: tlsClientOptions('peer-b'), retries: 2, retryDelayMs: 5, maxRetryDelayMs: 10,
  });
  const sentStatus = await transport.send('leader', { type: 'heartbeat', term: 1 });
  assert.equal(sentStatus, 200);
  assert.deepEqual(rpcMessages, [{ from: 'follower', message: { type: 'heartbeat', term: 1 } }]);
  assert.equal(transport.stats().tls, true);
  assert.equal(transport.stats().attempts, 1);

  const badToken = new RaftHttpTransport({
    selfId: 'follower', peerUrls: { leader: leaderUrl }, token: 'wrong',
    tls: tlsClientOptions('peer-b'), retries: 2, retryDelayMs: 5,
  });
  await assert.rejects(
    () => badToken.send('leader', { type: 'heartbeat' }),
    (err) => err.code === 'RAFT_RPC_HTTP_ERROR' && err.status === 403 && err.attempts === 1,
  );
  assert.equal(badToken.stats().attempts, 1);
  assert.equal(badToken.stats().retries, 0);
  assert.equal(badToken.stats().failures, 1);
  assert.equal(badToken.stats().lastStatus, 403);

  const unlisted = new RaftHttpTransport({
    selfId: 'follower', peerUrls: { leader: leaderUrl }, token: 'ct',
    tls: tlsClientOptions('peer-e'), retries: 2, retryDelayMs: 5,
  });
  await assert.rejects(
    () => unlisted.send('leader', { type: 'heartbeat' }),
    (err) => err.code === 'RAFT_RPC_HTTP_ERROR' && err.status === 403 && err.attempts === 1,
  );

  const untrusted = new RaftHttpTransport({
    selfId: 'follower', peerUrls: { leader: leaderUrl }, token: 'ct',
    tls: { cert: tlsCertPem('peer-b'), key: tlsKeyPem('peer-b'), minVersion: 'TLSv1.3' },
    retries: 2, retryDelayMs: 5,
  });
  await assert.rejects(() => untrusted.send('leader', { type: 'heartbeat' }));
  assert.equal(untrusted.stats().attempts, 1);
  assert.equal(untrusted.stats().retries, 0);
  assert.equal(untrusted.stats().failures, 1);

  const flakyTransport = new RaftHttpTransport({
    selfId: 'node', peerUrls: { leader: flakyRpcUrl }, token: 'ct',
    tls: tlsClientOptions('peer-b'), retries: 2, retryDelayMs: 5, maxRetryDelayMs: 10,
  });
  const flakyStatus = await flakyTransport.send('leader', { type: 'request_vote', term: 2 });
  assert.equal(flakyStatus, 200);
  assert.equal(retryHits, 3);
  const flakyStats = flakyTransport.stats();
  assert.equal(flakyStats.sent, 1);
  assert.equal(flakyStats.attempts, 3);
  assert.equal(flakyStats.retries, 2);
  assert.equal(flakyStats.failures, 0);

  const retryClient = new LedgerHttpClient({
    baseUrl: retryFollowerUrl, tls: tlsClientOptions('peer-d'), adminToken: 'secret',
  });
  const postFailed = await retryClient.post('/accounts', { json: { pubkey: '22'.repeat(32), balance: '3' } });
  assert.equal(postFailed.status, 502);
  assert.equal(postFailed.json.error.code, 'LEADER_PROXY_FAILED');
  assert.equal(postFailed.json.error.attempts, 1);
  assert.equal(proxyPostHits, 1);
  const getOk = await retryClient.get(`/accounts/${'22'.repeat(32)}`);
  assert.equal(getOk.status, 200, getOk.text);
  assert.equal(getOk.json.account.balance, '1');
  assert.equal(proxyGetHits, 2);
});

test('ledger HTTP server proxies follower writes to leader and exposes bounded 421 leader URLs', async (t) => {
  const alice = '11'.repeat(32);
  const leaderLedger = {
    stats: () => ({ role: 'leader' }),
    async createAccount(pubkey, opts) {
      return { pubkey, balance: BigInt(opts.balance || 0), staked: 0n, reputation: 0 };
    },
  };
  const leaderServer = createLedgerHttpServer({ ledger: leaderLedger, adminToken: 'secret' });
  const leaderUrl = await listenServer(leaderServer);
  const followerLedger = {
    stats: () => ({ role: 'follower' }),
    async createAccount() { throw new RaftError('NOT_LEADER', 'not leader', { leaderId: 'leader' }); },
  };
  const proxyServer = createLedgerHttpServer({
    ledger: followerLedger, adminToken: 'secret', selfId: 'follower',
    peerUrls: { leader: leaderUrl }, proxyToLeader: true,
  });
  const proxyUrl = await listenServer(proxyServer);
  const directServer = createLedgerHttpServer({
    ledger: followerLedger, adminToken: 'secret', selfId: 'follower',
    peerUrls: { leader: leaderUrl }, proxyToLeader: false,
  });
  const directUrl = await listenServer(directServer);
  t.after(async () => { await Promise.all([leaderServer, proxyServer, directServer].map(closeServer)); });

  const createBody = JSON.stringify({ pubkey: alice, balance: '7' });
  const proxied = await fetchWithRetry(`${proxyUrl}/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ledger-admin-token': 'secret' },
    body: createBody,
  });
  assert.equal(proxied.status, 201);
  assert.equal(proxied.headers.get('x-raft-proxied-by'), 'follower');
  assert.equal(proxied.headers.get('x-raft-proxy-hop'), '1');
  const proxiedBody = await proxied.json();
  assert.equal(proxiedBody.ok, true);
  assert.equal(proxiedBody.account.balance, '7');

  // Admin token is enforced locally before proxying.
  const forbidden = await fetchWithRetry(`${proxyUrl}/accounts`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: createBody,
  });
  assert.equal(forbidden.status, 403);

  // Proxy disabled: returns 421 with both leader id and leader URL.
  const denied = await fetchWithRetry(`${directUrl}/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ledger-admin-token': 'secret' },
    body: createBody,
  });
  assert.equal(denied.status, 421);
  assert.equal(denied.headers.get('x-raft-leader'), 'leader');
  assert.equal(denied.headers.get('x-raft-leader-url'), leaderUrl);
  const deniedBody = await denied.json();
  assert.equal(deniedBody.error.code, 'NOT_LEADER');
  assert.equal(deniedBody.error.leaderId, 'leader');
  assert.equal(deniedBody.error.leaderUrl, leaderUrl);

  // Raft snapshot/backup routes require a Raft replica and admin token.
  const notRaft = await fetchWithRetry(`${proxyUrl}/raft/snapshot`, {
    method: 'POST', headers: { 'x-ledger-admin-token': 'secret' },
  });
  assert.equal(notRaft.status, 400);
  assert.equal((await notRaft.json()).error.code, 'NOT_RAFT');
  const noAdmin = await fetchWithRetry(`${proxyUrl}/raft/backup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noAdmin.status, 403);

  // Raft RPC route auth/validation.
  const badRpc = await fetchWithRetry(`${proxyUrl}/raft/message`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: 'x', message: {} }),
  });
  assert.equal(badRpc.status, 404);
});

test('default ledger server CLI runs Raft on file storage, auto-snapshots and recovers after restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-raft-cli-'));
  const dataDir = path.join(dir, 'raft-data');
  const seedHex = '11'.repeat(32);
  const pub = '22'.repeat(32);
  const baseEnv = {
    P2P_LEDGER_MODE: '',
    P2P_LEDGER_HOST: '127.0.0.1',
    P2P_LEDGER_ADMIN_TOKEN: 'raft-cli-token',
    P2P_LEDGER_SEED: seedHex,
    P2P_RAFT_ID: 'raft-0',
    P2P_RAFT_PEERS: '',
    P2P_RAFT_STORAGE: 'file',
    P2P_RAFT_DATA_DIR: dataDir,
    P2P_RAFT_TICK_MS: '10',
    P2P_RAFT_ELECTION_TIMEOUT_MS: '100',
    P2P_RAFT_HEARTBEAT_INTERVAL_MS: '20',
    P2P_RAFT_SNAPSHOT_INTERVAL_MS: '120',
  };
  const handles = [];
  try {
    const first = startLedger({ ...baseEnv, P2P_LEDGER_PORT: '0' });
    handles.push(first);
    const banner = await first.banner;
    assert.equal(banner.ok, true);
    assert.equal(banner.service, 'pummel-chain-ledger');
    assert.equal(banner.mode, 'raft');
    assert.equal(banner.storage, 'file');
    assert.equal(banner.raftId, 'raft-0');
    assert.equal(banner.role, 'leader');
    assert.equal(banner.linearizableReads, true);
    assert.equal(banner.proxyToLeader, true);
    assert.equal(banner.snapshotIntervalMs, 120);
    assert.ok(Number.isInteger(banner.port) && banner.port > 0, 'banner must report the bound port');
    const url1 = `http://127.0.0.1:${banner.port}`;

    const created = await fetchWithRetry(`${url1}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ledger-admin-token': 'raft-cli-token' },
      body: JSON.stringify({ pubkey: pub, balance: '42' }),
    });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).account.balance, '42');
    const health = await waitFor(async () => {
      const h = await fetchHealth(url1);
      return h.snapshotIndex >= 2 && h.logLength === 0 ? h : null;
    }, { label: 'periodic Raft snapshot' });
    assert.equal(health.role, 'leader');
    assert.ok(health.snapshotIndex >= 2);
    assert.ok(fs.existsSync(path.join(dataDir, 'raft-0.json')));
    await stopLedger(first);
    handles.pop();

    const second = startLedger({ ...baseEnv, P2P_LEDGER_PORT: '0', P2P_RAFT_SNAPSHOT_INTERVAL_MS: '0' });
    handles.push(second);
    const banner2 = await second.banner;
    assert.equal(banner2.mode, 'raft');
    assert.equal(banner2.role, 'leader');
    assert.ok(Number.isInteger(banner2.port) && banner2.port > 0, 'banner must report the bound port');
    const url2 = `http://127.0.0.1:${banner2.port}`;
    const got = await fetchWithRetry(`${url2}/accounts/${pub}`);
    assert.equal(got.status, 200);
    assert.equal((await got.json()).account.balance, '42');
    const h2 = await fetchHealth(url2);
    assert.ok(h2.snapshotIndex >= 2);
    assert.equal(h2.accounts, 1);
  } finally {
    for (const h of handles) await stopLedger(h);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3-node Raft deployment over HTTP: transport, 421 auto redirect, backup CLI verify/restore', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-raft-3node-'));
  const seedHex = '33'.repeat(32);
  const adminToken = 'cluster-admin';
  const clusterToken = 'cluster-secret';
  const ids = ['raft-0', 'raft-1', 'raft-2'];
  const handles = [];
  try {
    const cluster = await launchClusterOnPortBlock({
      count: ids.length,
      start: (ports, attempt, i) => startLedger({
        P2P_LEDGER_MODE: 'raft',
        P2P_LEDGER_HOST: '127.0.0.1',
        P2P_LEDGER_PORT: String(ports[i]),
        P2P_LEDGER_ADMIN_TOKEN: adminToken,
        P2P_LEDGER_SEED: seedHex,
        P2P_RAFT_ID: ids[i],
        P2P_RAFT_PEERS: ids.map((id, k) => `${id}=http://127.0.0.1:${ports[k]}`).join(','),
        P2P_RAFT_CLUSTER_TOKEN: clusterToken,
        P2P_RAFT_STORAGE: 'file',
        P2P_RAFT_DATA_DIR: path.join(dir, `raft-try${attempt}`),
        P2P_RAFT_TICK_MS: '15',
        // Generous election/heartbeat margins so a busy CI runner cannot force a mid-test
        // re-election (which would legitimately reject an in-flight follower proxy write).
        P2P_RAFT_ELECTION_TIMEOUT_MS: '600',
        P2P_RAFT_HEARTBEAT_INTERVAL_MS: '80',
        P2P_RAFT_SNAPSHOT_INTERVAL_MS: '0',
        P2P_RAFT_PROXY_TO_LEADER: '0',
        P2P_RAFT_RPC_TIMEOUT_MS: '1500',
      }),
      stop: stopLedger,
    });
    handles.push(...cluster.handles);
    const urls = Object.fromEntries(ids.map((id, i) => [id, `http://127.0.0.1:${cluster.ports[i]}`]));
    const elected = await waitFor(async () => {
      const healths = await Promise.all(ids.map(async (id) => ({ id, health: await fetchHealth(urls[id]) })));
      const leader = healths.find((h) => h.health.role === 'leader');
      if (!leader) return null;
      const ready = healths.every((h) => h.health.leaderId === leader.id && (h.id === leader.id ? h.health.role === 'leader' : h.health.role === 'follower'));
      return ready ? { leader, healths } : null;
    }, { label: '3-node leader election', timeoutMs: 10000 });
    const leaderId = elected.leader.id;
    const followerId = ids.find((id) => id !== leaderId);
    const followerUrl = urls[followerId];
    const leaderUrl = urls[leaderId];
    assert.notEqual(followerUrl, leaderUrl);
    assert.ok(elected.leader.health.raft.peers.length === 3);

    // Client starting at a follower follows the 421 leader-url hint to the leader.
    const pubA = '44'.repeat(32);
    const pubB = '55'.repeat(32);
    const client = new LedgerHttpClient({ baseUrl: followerUrl, adminToken });
    const createA = await client.post('/accounts', { json: { pubkey: pubA, balance: '90' } });
    assert.equal(createA.status, 201, createA.text);
    assert.equal(createA.redirects, 1);
    assert.equal(createA.leaderId, leaderId);
    assert.ok(createA.url.startsWith(leaderUrl));
    assert.equal(createA.json.account.balance, '90');
    const createB = await client.post('/accounts', { json: { pubkey: pubB, balance: '10' } });
    assert.equal(createB.status, 201, createB.text);

    const snap = await client.post('/raft/snapshot', { json: {} });
    assert.equal(snap.status, 200, snap.text);
    assert.equal(snap.json.ok, true);
    assert.equal(snap.json.snapshotCreated, true);
    assert.ok(snap.json.snapshotIndex >= 3);
    assert.equal(snap.json.logLength, 0);
    await waitFor(async () => {
      const h = await fetchHealth(leaderUrl);
      return h.snapshotIndex === snap.json.snapshotIndex && h.accounts === 2 ? h : null;
    }, { label: 'leader snapshot health' });

    // Backup CLI starts at a follower without --peers; 421 auto-redirect reaches the leader.
    const backupPath = path.join(dir, 'raft-backup.json');
    const backupRun = spawnSync(process.execPath, [
      BACKUP_CLI, 'raft-backup', followerUrl, backupPath, `--token=${adminToken}`, '--at=2026-03-04T05:06:07.000Z',
    ], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(backupRun.status, 0, backupRun.stderr || backupRun.stdout);
    const backupOut = JSON.parse(backupRun.stdout);
    assert.equal(backupOut.ok, true);
    assert.equal(backupOut.format, RAFT_BACKUP_FORMAT);
    assert.equal(backupOut.redirects, 1);
    assert.equal(backupOut.eventCount, 2);
    assert.equal(backupOut.seq, 2);
    assert.ok(fs.existsSync(backupPath));

    const verifyRun = spawnSync(process.execPath, [BACKUP_CLI, 'verify', backupPath], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(verifyRun.status, 0, verifyRun.stderr || verifyRun.stdout);
    const verifyOut = JSON.parse(verifyRun.stdout);
    assert.equal(verifyOut.ok, true);
    assert.equal(verifyOut.format, RAFT_BACKUP_FORMAT);
    assert.equal(verifyOut.createdAt, '2026-03-04T05:06:07.000Z');
    assert.equal(verifyOut.seq, 2);
    assert.equal(verifyOut.stats.accounts, 2);
    assert.equal(verifyOut.events, undefined, 'verify summary must not dump events');

    const walPath = path.join(dir, 'restored.wal.jsonl');
    const restoreRun = spawnSync(process.execPath, [
      BACKUP_CLI, 'restore', backupPath, walPath, `--seed=${seedHex}`,
    ], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(restoreRun.status, 0, restoreRun.stderr || restoreRun.stdout);
    const restoreOut = JSON.parse(restoreRun.stdout);
    assert.equal(restoreOut.ok, true);
    assert.equal(restoreOut.seq, 2);
    const restored = new LedgerService({ walPath, ledgerSeed: seedHex });
    assert.equal(restored.getAccount(pubA).balance, 90n);
    assert.equal(restored.getAccount(pubB).balance, 10n);
    assert.equal(restored.events.length, 2);

    // Cross-node HTTP Raft RPC rejects a bad/missing cluster token.
    const badRpc = await fetchWithRetry(`${urls[leaderId]}/raft/message`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: followerId, message: { type: 'request_vote' } }),
    });
    assert.equal(badRpc.status, 403);
    const goodTokenBadBody = await fetchWithRetry(`${urls[leaderId]}/raft/message`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-raft-cluster-token': clusterToken }, body: JSON.stringify({}),
    });
    assert.equal(goodTokenBadBody.status, 400);

    // All three nodes answer stats with shared Raft identity.
    const healths = await Promise.all(ids.map((id) => fetchHealth(urls[id])));
    for (const h of healths) {
      assert.equal(h.service, 'pummel-chain-ledger');
      assert.equal(h.ledgerPubkey, bannerPubkey(elected.healths));
      assert.equal(h.raft.peers.length, 3);
    }
  } finally {
    for (const h of handles) await stopLedger(h);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3-node Raft deployment over HTTPS mTLS: CLI TLS env, proxy, backup CLI and client-cert auth', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-raft-3node-tls-'));
  const seedHex = '66'.repeat(32);
  const adminToken = 'tls-admin';
  const clusterToken = 'tls-cluster';
  const ids = ['raft-0', 'raft-1', 'raft-2'];
  const certNames = { 'raft-0': 'peer-a', 'raft-1': 'peer-b', 'raft-2': 'peer-c' };
  const allowlist = ['peer-a', 'peer-b', 'peer-c', 'peer-d'].map(tlsFingerprint).join(',');
  const handles = [];
  try {
    const cluster = await launchClusterOnPortBlock({
      count: ids.length,
      start: (ports, attempt, i) => {
        const id = ids[i];
        const certName = certNames[id];
        return startLedger({
          P2P_LEDGER_MODE: 'raft',
          P2P_LEDGER_HOST: '127.0.0.1',
          P2P_LEDGER_PORT: String(ports[i]),
          P2P_LEDGER_ADMIN_TOKEN: adminToken,
          P2P_LEDGER_SEED: seedHex,
          P2P_RAFT_ID: id,
          P2P_RAFT_PEERS: ids.map((peerId, k) => `${peerId}=https://127.0.0.1:${ports[k]}`).join(','),
          P2P_RAFT_CLUSTER_TOKEN: clusterToken,
          P2P_RAFT_STORAGE: 'file',
          P2P_RAFT_DATA_DIR: path.join(dir, `raft-try${attempt}`),
          P2P_RAFT_TICK_MS: '15',
          // Generous election/heartbeat margins so a busy CI runner cannot force a mid-test
          // re-election (which would legitimately reject an in-flight follower proxy write).
          P2P_RAFT_ELECTION_TIMEOUT_MS: '600',
          P2P_RAFT_HEARTBEAT_INTERVAL_MS: '80',
          P2P_RAFT_SNAPSHOT_INTERVAL_MS: '0',
          P2P_RAFT_PROXY_TO_LEADER: '1',
          P2P_RAFT_RPC_TIMEOUT_MS: '1500',
          P2P_RAFT_RPC_RETRIES: '2',
          P2P_RAFT_RPC_RETRY_DELAY_MS: '10',
          P2P_RAFT_RPC_MAX_RETRY_DELAY_MS: '50',
          P2P_RAFT_PROXY_RETRIES: '2',
          P2P_RAFT_PROXY_RETRY_DELAY_MS: '10',
          P2P_RAFT_PROXY_MAX_RETRY_DELAY_MS: '50',
          P2P_LEDGER_TLS_CERT: tlsCertPath(certName),
          P2P_LEDGER_TLS_KEY: tlsKeyPath(certName),
          P2P_LEDGER_TLS_CA: TLS_CA_PATH,
          P2P_LEDGER_TLS_REQUEST_CERT: '1',
          P2P_LEDGER_TLS_REJECT_UNAUTHORIZED: '1',
          P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS: allowlist,
        });
      },
      stop: stopLedger,
    });
    handles.push(...cluster.handles);
    const urls = Object.fromEntries(ids.map((id, i) => [id, `https://127.0.0.1:${cluster.ports[i]}`]));
    for (const banner of cluster.banners) {
      assert.equal(banner.scheme, 'https');
      assert.equal(banner.tls, true);
      assert.equal(banner.mtls, true);
      assert.equal(banner.tlsMinVersion, 'TLSv1.3');
      assert.equal(banner.clientCertAllowlist, 4);
      assert.equal(banner.rpcRetries, 2);
      assert.equal(banner.proxyRetries, 2);
      assert.ok(Object.values(banner.peerUrls).every((u) => u.startsWith('https://')));
    }
    const elected = await waitFor(async () => {
      const healths = await Promise.all(ids.map(async (id) => ({ id, health: await fetchHealthTls(urls[id]) })));
      const leader = healths.find((h) => h.health.role === 'leader');
      if (!leader) return null;
      const ready = healths.every((h) => h.health.leaderId === leader.id
        && (h.id === leader.id ? h.health.role === 'leader' : h.health.role === 'follower'));
      return ready ? { leader, healths } : null;
    }, { label: '3-node TLS leader election', timeoutMs: 10000 });
    const leaderId = elected.leader.id;
    const followerId = ids.find((id) => id !== leaderId);
    const leaderUrl = urls[leaderId];
    const followerUrl = urls[followerId];
    assert.notEqual(followerUrl, leaderUrl);

    const pubA = '77'.repeat(32);
    const pubB = '88'.repeat(32);
    const client = new LedgerHttpClient({
      baseUrl: followerUrl, adminToken, tls: tlsClientOptions('peer-d'), retries: 1, retryDelayMs: 20,
    });
    const createA = await client.post('/accounts', { json: { pubkey: pubA, balance: '90' } });
    assert.equal(createA.status, 201, createA.text);
    assert.equal(createA.headers['x-raft-proxied-by'], followerId);
    assert.equal(createA.headers['x-raft-proxy-hop'], '1');
    assert.equal(createA.json.account.balance, '90');
    const getA = await client.get(`/accounts/${pubA}`);
    assert.equal(getA.status, 200, getA.text);
    assert.equal(getA.headers['x-raft-proxied-by'], followerId);
    assert.equal(getA.json.account.balance, '90');
    const createB = await client.post('/accounts', { json: { pubkey: pubB, balance: '10' } });
    assert.equal(createB.status, 201, createB.text);

    await assert.rejects(() => httpRequest(`${leaderUrl}/health`, { tls: { ca: TLS_CA, minVersion: 'TLSv1.3' } }));
    const unlisted = await requestJson(`${leaderUrl}/health`, { tls: tlsClientOptions('peer-e') });
    assert.equal(unlisted.status, 403);
    assert.equal(unlisted.json.error.code, 'CLIENT_CERT_FORBIDDEN');

    const badRpc = await requestJson(`${leaderUrl}/raft/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: followerId, message: { type: 'request_vote' } }),
      tls: tlsClientOptions('peer-d'),
    });
    assert.equal(badRpc.status, 403);
    const goodTokenBadBody = await requestJson(`${leaderUrl}/raft/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-raft-cluster-token': clusterToken },
      body: '{}',
      tls: tlsClientOptions('peer-d'),
    });
    assert.equal(goodTokenBadBody.status, 400);

    const backupPath = path.join(dir, 'tls-raft-backup.json');
    const backupRun = spawnSync(process.execPath, [
      BACKUP_CLI, 'raft-backup', followerUrl, backupPath,
      `--token=${adminToken}`, '--at=2026-06-07T08:09:10.000Z',
      `--tls-ca=${TLS_CA_PATH}`, `--tls-cert=${tlsCertPath('peer-d')}`, `--tls-key=${tlsKeyPath('peer-d')}`,
    ], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(backupRun.status, 0, backupRun.stderr || backupRun.stdout);
    const backupOut = JSON.parse(backupRun.stdout);
    assert.equal(backupOut.ok, true);
    assert.equal(backupOut.format, RAFT_BACKUP_FORMAT);
    assert.equal(backupOut.eventCount, 2);
    assert.equal(backupOut.attempts, 1);
    assert.ok(fs.existsSync(backupPath));

    const verifyRun = spawnSync(process.execPath, [BACKUP_CLI, 'verify', backupPath], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(verifyRun.status, 0, verifyRun.stderr || verifyRun.stdout);
    const verifyOut = JSON.parse(verifyRun.stdout);
    assert.equal(verifyOut.ok, true);
    assert.equal(verifyOut.createdAt, '2026-06-07T08:09:10.000Z');
    assert.equal(verifyOut.stats.accounts, 2);

    const walPath = path.join(dir, 'tls-restored.wal.jsonl');
    const restoreRun = spawnSync(process.execPath, [
      BACKUP_CLI, 'restore', backupPath, walPath, `--seed=${seedHex}`,
    ], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(restoreRun.status, 0, restoreRun.stderr || restoreRun.stdout);
    const restored = new LedgerService({ walPath, ledgerSeed: seedHex });
    assert.equal(restored.getAccount(pubA).balance, 90n);
    assert.equal(restored.getAccount(pubB).balance, 10n);

    const [tlsPort, peerPort] = await allocPortBlock(2);
    const badPeerUrl = spawnSync(process.execPath, [LEDGER_SERVER], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        P2P_LEDGER_MODE: 'raft',
        P2P_LEDGER_PORT: String(tlsPort),
        P2P_LEDGER_HOST: '127.0.0.1',
        P2P_RAFT_ID: 'raft-0',
        P2P_RAFT_STORAGE: 'file',
        P2P_RAFT_DATA_DIR: path.join(dir, 'bad-tls'),
        P2P_RAFT_PEERS: `raft-0=http://127.0.0.1:${tlsPort},raft-1=http://127.0.0.1:${peerPort}`,
        P2P_LEDGER_TLS_CERT: tlsCertPath('peer-a'),
        P2P_LEDGER_TLS_KEY: tlsKeyPath('peer-a'),
      },
    });
    assert.notEqual(badPeerUrl.status, 0, badPeerUrl.stdout);
    assert.match(`${badPeerUrl.stderr} ${badPeerUrl.stdout}`, /requires https peer URL/);

    const missingKey = spawnSync(process.execPath, [LEDGER_SERVER], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        P2P_LEDGER_MODE: 'wal',
        P2P_LEDGER_PORT: String(tlsPort),
        P2P_LEDGER_WAL: path.join(dir, 'x.wal.jsonl'),
        P2P_LEDGER_TLS_CERT: tlsCertPath('peer-a'),
      },
    });
    assert.notEqual(missingKey.status, 0, missingKey.stdout);
    assert.match(`${missingKey.stderr} ${missingKey.stdout}`, /P2P_LEDGER_TLS_CERT and P2P_LEDGER_TLS_KEY are required/);
  } finally {
    for (const h of handles) await stopLedger(h);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function bannerPubkey(healths) {
  return healths[0].health.ledgerPubkey;
}
test('ledger CLI prints a usable ephemeral admin token only when generated and never logs an explicit token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-admin-token-'));
  const handles = [];
  try {
    const walHandle = startLedger({
      P2P_LEDGER_MODE: 'wal',
      P2P_LEDGER_HOST: '127.0.0.1',
      P2P_LEDGER_PORT: '0',
      P2P_LEDGER_ADMIN_TOKEN: '',
      P2P_LEDGER_WAL: path.join(dir, 'gen.wal.jsonl'),
    });
    handles.push(walHandle);
    const wb = await walHandle.banner;
    assert.equal(wb.ok, true);
    assert.equal(wb.mode, 'wal');
    assert.equal(wb.adminTokenSet, false);
    assert.equal(wb.adminTokenSource, 'generated-ephemeral');
    assert.match(String(wb.adminToken || ''), /^[0-9a-f]{48}$/);
    assert.equal(typeof wb.adminTokenNotice, 'string');
    const walUrl = `http://127.0.0.1:${wb.port}`;
    const denied = await requestJson(`${walUrl}/accounts`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pubkey: 'ab'.repeat(32), balance: '100' }),
    });
    assert.equal(denied.status, 403);
    const allowed = await requestJson(`${walUrl}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ledger-admin-token': wb.adminToken },
      body: JSON.stringify({ pubkey: 'ab'.repeat(32), balance: '100' }),
    });
    assert.equal(allowed.status, 201, `generated token authorizes admin writes: ${allowed.text}`);
    await stopLedger(walHandle);

    const explicit = 'explicit-admin-secret-9f8e7d6c5b4a';
    const raftHandle = startLedger({
      P2P_LEDGER_MODE: 'raft',
      P2P_LEDGER_HOST: '127.0.0.1',
      P2P_LEDGER_PORT: '0',
      P2P_LEDGER_ADMIN_TOKEN: explicit,
      P2P_RAFT_DATA_DIR: path.join(dir, 'raft-data'),
      P2P_RAFT_PEERS: '',
      P2P_RAFT_STORAGE: 'file',
      P2P_RAFT_TICK_MS: '10',
      P2P_RAFT_ELECTION_TIMEOUT_MS: '80',
      P2P_RAFT_HEARTBEAT_INTERVAL_MS: '20',
      P2P_RAFT_SNAPSHOT_INTERVAL_MS: '0',
    });
    handles.push(raftHandle);
    const rb = await raftHandle.banner;
    assert.equal(rb.ok, true);
    assert.equal(rb.mode, 'raft');
    assert.equal(rb.adminTokenSet, true);
    assert.equal(rb.adminTokenSource, 'env');
    assert.equal(rb.adminToken, undefined);
    assert.ok(!JSON.stringify(rb).includes(explicit), 'explicit admin token never appears in startup logs');
    await stopLedger(raftHandle);
  } finally {
    for (const h of handles) await stopLedger(h);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger CLI refuses non-loopback bind with generated ephemeral admin token before touching storage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-nonloop-admin-'));
  try {
    const walPath = path.join(dir, 'sub', 'ledger.wal.jsonl');
    const child = spawn(process.execPath, [LEDGER_SERVER], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        P2P_LEDGER_MODE: 'wal',
        P2P_LEDGER_HOST: '0.0.0.0',
        P2P_LEDGER_PORT: '0',
        P2P_LEDGER_ADMIN_TOKEN: '',
        P2P_LEDGER_WAL: walPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    let exitedEarly = true;
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        exitedEarly = false;
        try { child.kill('SIGKILL'); } catch {}
      }, 3000);
      child.once('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(exitedEarly, true, `must exit promptly instead of listening on 0.0.0.0 without explicit admin token; stdout=${stdout} stderr=${stderr}`);
    assert.notEqual(code, 0, `must exit non-zero instead of listening without auth on 0.0.0.0; stdout=${stdout} stderr=${stderr}`);
    assert.match(stderr, /non-loopback|P2P_LEDGER_ADMIN_TOKEN/);
    assert.equal(fs.existsSync(walPath), false, 'refuses before creating WAL files');

    const allowed = startLedger({
      P2P_LEDGER_MODE: 'wal',
      P2P_LEDGER_HOST: '0.0.0.0',
      P2P_LEDGER_PORT: '0',
      P2P_LEDGER_ADMIN_TOKEN: 'explicit-nonloop-token-123456',
      P2P_LEDGER_WAL: path.join(dir, 'ok.wal.jsonl'),
    });
    try {
      const b = await allowed.banner;
      assert.equal(b.ok, true);
      assert.equal(b.adminTokenSource, 'env');
      assert.equal(b.adminToken, undefined);
      const health = await requestJson(`http://127.0.0.1:${b.port}/health`);
      assert.equal(health.status, 200);
    } finally {
      await stopLedger(allowed);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger CLI treats whitespace-only P2P_LEDGER_ADMIN_TOKEN as unset and issues usable ephemeral token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ws-token-'));
  const h = startLedger({
    P2P_LEDGER_MODE: 'wal', P2P_LEDGER_HOST: '127.0.0.1', P2P_LEDGER_PORT: '0',
    P2P_LEDGER_ADMIN_TOKEN: '   ', P2P_LEDGER_WAL: path.join(dir, 'ws.wal.jsonl'),
  });
  try {
    const b = await h.banner;
    assert.equal(b.adminTokenSource, 'generated-ephemeral');
    assert.equal(b.adminTokenSet, false);
    assert.match(String(b.adminToken || ''), /^[0-9a-f]{48}$/);
    const res = await requestJson(`http://127.0.0.1:${b.port}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ledger-admin-token': b.adminToken },
      body: JSON.stringify({ pubkey: 'cd'.repeat(32), balance: '50' }),
    });
    assert.equal(res.status, 201, `generated token works: ${res.text}`);
  } finally {
    await stopLedger(h);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger CLI non-loopback mTLS exemption requires explicit CA when no explicit admin token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-nonloop-mtls-'));
  const baseEnv = {
    ...process.env,
    P2P_LEDGER_MODE: 'wal', P2P_LEDGER_HOST: '0.0.0.0', P2P_LEDGER_PORT: '0',
    P2P_LEDGER_ADMIN_TOKEN: '',
    P2P_LEDGER_TLS_CERT: tlsCertPath('peer-a'), P2P_LEDGER_TLS_KEY: tlsKeyPath('peer-a'),
    P2P_LEDGER_TLS_REQUEST_CERT: 'true', P2P_LEDGER_TLS_REJECT_UNAUTHORIZED: 'true',
    P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS: '',
  };
  const runBounded = (extraEnv) => new Promise((resolve, reject) => {
    const walPath = path.join(dir, `wal-${Math.random().toString(16).slice(2)}.jsonl`);
    const child = spawn(process.execPath, [LEDGER_SERVER], {
      cwd: REPO_ROOT, env: { ...baseEnv, P2P_LEDGER_WAL: walPath, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    let exitedEarly = true;
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    const timer = setTimeout(() => { exitedEarly = false; try { child.kill('SIGKILL'); } catch {} }, 2000);
    child.once('exit', (code) => { clearTimeout(timer); resolve({ code, exitedEarly, stdout, stderr, walPath }); });
    child.once('error', reject);
  });
  try {
    const noCa = await runBounded({ P2P_LEDGER_TLS_CA: '' });
    assert.equal(noCa.exitedEarly, true, `server must exit on its own (not be killed after listening); stderr=${noCa.stderr}`);
    assert.notEqual(noCa.code, 0, 'system-root CA (no explicit P2P_LEDGER_TLS_CA) must not qualify for non-loopback mTLS exemption');
    assert.match(noCa.stderr, /non-loopback|P2P_LEDGER_TLS_CA|CA/);

    const fpNoCa = await runBounded({ P2P_LEDGER_TLS_CA: '', P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS: tlsFingerprint('peer-d') });
    assert.equal(fpNoCa.exitedEarly, true, 'fingerprints without explicit CA must also exit promptly instead of listening');
    assert.notEqual(fpNoCa.code, 0);

    const withCa = startLedger({
      P2P_LEDGER_MODE: 'wal', P2P_LEDGER_HOST: '0.0.0.0', P2P_LEDGER_PORT: '0', P2P_LEDGER_ADMIN_TOKEN: '',
      P2P_LEDGER_TLS_CERT: tlsCertPath('peer-a'), P2P_LEDGER_TLS_KEY: tlsKeyPath('peer-a'),
      P2P_LEDGER_TLS_CA: TLS_CA_PATH, P2P_LEDGER_TLS_REQUEST_CERT: 'true', P2P_LEDGER_TLS_REJECT_UNAUTHORIZED: 'true',
      P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS: '',
      P2P_LEDGER_WAL: path.join(dir, 'with-ca.wal.jsonl'),
    });
    try {
      const b = await withCa.banner;
      assert.equal(b.ok, true);
      assert.equal(b.adminTokenSource, 'generated-ephemeral');
    } finally {
      await stopLedger(withCa);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
