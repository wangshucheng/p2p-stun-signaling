import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FileRaftStorage } from '../src/chain/raft-file.js';
import { MemoryRaftStorage } from '../src/chain/raft.js';
import { RaftError } from '../src/chain/raft.js';
import { RaftLedgerReplica } from '../src/chain/raft-ledger.js';
import { RaftHttpTransport, parseRaftPeerList } from '../src/chain/raft-http.js';
import { LedgerHttpClient, createLedgerHttpClient } from '../src/chain/ledger-http-client.js';
import { createLedgerHttpServer } from '../src/chain/ledger-http.js';
import {
  RAFT_BACKUP_FORMAT, createRaftSnapshotBackup, computeRaftBackupDigest,
  verifyRaftSnapshotBackup, restoreRaftSnapshotBackup,
} from '../src/chain/raft-backup.js';
import { LedgerService } from '../src/chain/ledger.js';
import { bytesToHex } from '../src/chain/bytes.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER_SERVER = path.join(REPO_ROOT, 'scripts', 'chain-ledger-server.mjs');
const BACKUP_CLI = path.join(REPO_ROOT, 'scripts', 'chain-ledger-backup.mjs');

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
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
  const res = await fetch(`${url}/health`);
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
  const proxied = await fetch(`${proxyUrl}/accounts`, {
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
  const forbidden = await fetch(`${proxyUrl}/accounts`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: createBody,
  });
  assert.equal(forbidden.status, 403);

  // Proxy disabled: returns 421 with both leader id and leader URL.
  const denied = await fetch(`${directUrl}/accounts`, {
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
  const notRaft = await fetch(`${proxyUrl}/raft/snapshot`, {
    method: 'POST', headers: { 'x-ledger-admin-token': 'secret' },
  });
  assert.equal(notRaft.status, 400);
  assert.equal((await notRaft.json()).error.code, 'NOT_RAFT');
  const noAdmin = await fetch(`${proxyUrl}/raft/backup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noAdmin.status, 403);

  // Raft RPC route auth/validation.
  const badRpc = await fetch(`${proxyUrl}/raft/message`, {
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
    const port1 = await freePort();
    const first = startLedger({ ...baseEnv, P2P_LEDGER_PORT: String(port1) });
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
    const url1 = `http://127.0.0.1:${port1}`;

    const created = await fetch(`${url1}/accounts`, {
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

    const port2 = await freePort();
    const second = startLedger({ ...baseEnv, P2P_LEDGER_PORT: String(port2), P2P_RAFT_SNAPSHOT_INTERVAL_MS: '0' });
    handles.push(second);
    const banner2 = await second.banner;
    assert.equal(banner2.mode, 'raft');
    assert.equal(banner2.role, 'leader');
    const url2 = `http://127.0.0.1:${port2}`;
    const got = await fetch(`${url2}/accounts/${pub}`);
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
  const dataDir = path.join(dir, 'raft');
  const seedHex = '33'.repeat(32);
  const adminToken = 'cluster-admin';
  const clusterToken = 'cluster-secret';
  const ports = [await freePort(), await freePort(), await freePort()];
  const ids = ['raft-0', 'raft-1', 'raft-2'];
  const urls = Object.fromEntries(ids.map((id, i) => [id, `http://127.0.0.1:${ports[i]}`]));
  const peersSpec = ids.map((id) => `${id}=${urls[id]}`).join(',');
  const handles = [];
  try {
    for (let i = 0; i < ids.length; i += 1) {
      const handle = startLedger({
        P2P_LEDGER_MODE: 'raft',
        P2P_LEDGER_HOST: '127.0.0.1',
        P2P_LEDGER_PORT: String(ports[i]),
        P2P_LEDGER_ADMIN_TOKEN: adminToken,
        P2P_LEDGER_SEED: seedHex,
        P2P_RAFT_ID: ids[i],
        P2P_RAFT_PEERS: peersSpec,
        P2P_RAFT_CLUSTER_TOKEN: clusterToken,
        P2P_RAFT_STORAGE: 'file',
        P2P_RAFT_DATA_DIR: dataDir,
        P2P_RAFT_TICK_MS: '15',
        P2P_RAFT_ELECTION_TIMEOUT_MS: '220',
        P2P_RAFT_HEARTBEAT_INTERVAL_MS: '40',
        P2P_RAFT_SNAPSHOT_INTERVAL_MS: '0',
        P2P_RAFT_PROXY_TO_LEADER: '0',
        P2P_RAFT_RPC_TIMEOUT_MS: '1500',
      });
      handles.push(handle);
      await handle.banner;
    }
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
    const badRpc = await fetch(`${urls[leaderId]}/raft/message`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: followerId, message: { type: 'request_vote' } }),
    });
    assert.equal(badRpc.status, 403);
    const goodTokenBadBody = await fetch(`${urls[leaderId]}/raft/message`, {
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

function bannerPubkey(healths) {
  return healths[0].health.ledgerPubkey;
}