#!/usr/bin/env node
/**
 * Real PostgreSQL end-to-end validation (Node-only, opt-in).
 *
 * By default this script starts an ephemeral `postgres:16-alpine` Docker container on a
 * free local port and removes it on exit. To use an existing PostgreSQL instance instead,
 * set P2P_PG_E2E_HOST/PORT/USER/PASSWORD/DATABASE (no Docker needed; tables are created
 * under unique namespaces and dropped afterwards). If no external server is configured
 * and Docker is unavailable, the script prints SKIP and exits 0.
 *
 * Checks against the real server (not fake wire server / in-memory SQL clients):
 *   1. PostgresClient: SCRAM-SHA-256 login (wrong password -> 28P01 on Docker), text/JSONB
 *      decoding, SQL literal quoting, REAL constraint error fields (23505), transactions
 *      (commit/rollback/SQL-error rollback/REPEATABLE READ/read-only 25006), in-flight
 *      backend termination retry, query timeout destroy+reconnect. For the Docker
 *      container, TLS is enabled with tests/fixtures/tls certs and a real TLS 1.3
 *      handshake / CA verification / hostname mismatch rejection is exercised.
 *   2. PostgresPool: concurrent queries bounded by max with connection reuse, pooled
 *      transactions, graceful end(), idle eviction.
 *   3. PostgresRaftStorage: schema migration idempotency, meta/log/snapshot CRUD, JSONB
 *      round-trip with quotes/unicode, upsert/truncate, snapshot compaction transaction,
 *      reopen, replica isolation, raw row inspection.
 *   4. Default ledger server CLI (`chain-ledger-server.mjs`, P2P_RAFT_STORAGE=postgres):
 *      3 processes started at once against a fresh namespace over HTTP backed by one real
 *      PostgreSQL namespace - advisory-lock-serialized concurrent migration, election,
 *      TLS-verified pool connections (Docker), follower proxy, linearizable reads,
 *      explicit snapshot compaction, a stopped follower catching up via InstallSnapshot
 *      after leader log compaction, full 3-process restart from PostgreSQL, post-restart
 *      writes/snapshot, and raft-backup CLI export -> verify -> restore WAL.
 *
 * Usage:
 *   node scripts/e2e-postgres.mjs [--keep] [--image=postgres:16-alpine]
 *   npm run e2e:postgres
 *
 * Optional env: P2P_PG_E2E_IMAGE (Docker image, default postgres:16-alpine),
 *   P2P_PG_E2E_HOST/PORT/USER/PASSWORD/DATABASE (external server), P2P_PG_E2E_TIMEOUT_MS.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  PostgresClient, PostgresPool, PostgresError, sqlIdent, sqlQuote,
} from '../src/chain/postgres.js';
import { PostgresRaftStorage, RAFT_PG_SCHEMA_VERSION } from '../src/chain/raft-postgres.js';
import { LedgerHttpClient } from '../src/chain/ledger-http-client.js';
import { LedgerService } from '../src/chain/ledger.js';
import { RAFT_BACKUP_FORMAT } from '../src/chain/raft-backup.js';
import { allocPortBlock, launchClusterOnPortBlock } from '../tests/port-block.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER_SERVER = path.join(ROOT, 'scripts', 'chain-ledger-server.mjs');
const BACKUP_CLI = path.join(ROOT, 'scripts', 'chain-ledger-backup.mjs');
const TABLE_SUFFIXES = ['schema_migrations', 'meta', 'log', 'snapshot'];

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('usage: node scripts/e2e-postgres.mjs [--keep] [--image=postgres:16-alpine]');
  console.log('external server: P2P_PG_E2E_HOST/PORT/USER/PASSWORD/DATABASE');
  process.exit(0);
}
const keepContainer = argv.includes('--keep');
const imageArg = argv.find((a) => a.startsWith('--image='));
const dockerImage = imageArg ? imageArg.slice('--image='.length) : (process.env.P2P_PG_E2E_IMAGE || 'postgres:16-alpine');
const timeoutMsEnv = Number(process.env.P2P_PG_E2E_TIMEOUT_MS || 45000);
const startupTimeoutMs = Number.isFinite(timeoutMsEnv) && timeoutMsEnv > 0 ? timeoutMsEnv : 45000;

let passed = 0;
function info(message) { console.log(`[e2e-postgres] info - ${message}`); }
function ok(cond, label, detail = '') {
  if (!cond) throw new Error(`check failed: ${label}${detail ? ` (${detail})` : ''}`);
  passed += 1;
  console.log(`[e2e-postgres] ok - ${label}${detail ? ` (${detail})` : ''}`);
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function randomHex(bytes) { return crypto.randomBytes(bytes).toString('hex'); }

function childEnv(overrides) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^P2P_(LEDGER|RAFT|PG_E2E)/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...overrides };
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { lastError = err; }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function expectReject(promise, predicate, label) {
  let caught = null;
  try { await promise; } catch (err) { caught = err; }
  ok(!!caught, label, caught ? `code=${caught.code || caught.name}` : 'no error thrown');
  if (predicate) ok(predicate(caught), `${label} error matches expected shape`, `code=${caught.code || caught.name}`);
  return caught;
}

async function waitForPg(cfg, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    const client = new PostgresClient({
      ...cfg, connectTimeoutMs: 1500, queryTimeoutMs: 2000, applicationName: 'pummel-p2p-e2e-probe',
    });
    try {
      const res = await client.query('SELECT 1 AS ok');
      if (res.rows && res.rows[0] && res.rows[0].ok === '1') return;
    } catch (err) {
      lastError = err;
    } finally {
      try { await client.end(); } catch { client.destroy(); }
    }
    await sleep(300);
  }
  throw new Error(`${label} did not accept connections within ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`);
}

function enableDockerTls(container) {
  const fixturesDir = path.join(ROOT, 'tests', 'fixtures', 'tls');
  const caPath = path.join(fixturesDir, 'ca.pem');
  const certPath = path.join(fixturesDir, 'peer-a-cert.pem');
  const keyPath = path.join(fixturesDir, 'peer-a-key.pem');
  if (![caPath, certPath, keyPath].every((p) => fs.existsSync(p))) return null;
  const snippetPath = path.join(os.tmpdir(), `p2p-pg-ssl-${process.pid}-${randomHex(3)}.conf`);
  const runDocker = (args, label) => {
    const res = spawnSync('docker', args, { encoding: 'utf8', timeout: 30000 });
    if (res.status !== 0) {
      throw new Error(`docker ${label} failed: ${(res.stderr || res.stdout || '').trim()}`);
    }
  };
  try {
    fs.writeFileSync(snippetPath, "ssl = on\nssl_cert_file = 'server.crt'\nssl_key_file = 'server.key'\n");
    runDocker(['cp', certPath, `${container}:/tmp/p2p-server.crt`], 'cp cert');
    runDocker(['cp', keyPath, `${container}:/tmp/p2p-server.key`], 'cp key');
    runDocker(['cp', snippetPath, `${container}:/tmp/p2p-ssl.conf`], 'cp ssl config');
    runDocker(['exec', '-u', 'postgres', container, 'sh', '-c',
      'cd /var/lib/postgresql/data && cp /tmp/p2p-server.crt server.crt && cp /tmp/p2p-server.key server.key '
      + '&& chmod 600 server.key && cat /tmp/p2p-ssl.conf >> postgresql.conf'], 'configure TLS');
    runDocker(['restart', container], 'TLS restart');
    return { caPem: fs.readFileSync(caPath, 'utf8'), caPath };
  } finally {
    try { fs.rmSync(snippetPath, { force: true }); } catch { /* ignore */ }
  }
}

async function provisionPostgres() {
  const externalHost = process.env.P2P_PG_E2E_HOST || '';
  if (externalHost) {
    const cfg = {
      host: externalHost,
      port: Number(process.env.P2P_PG_E2E_PORT || 5432),
      user: process.env.P2P_PG_E2E_USER || 'postgres',
      password: process.env.P2P_PG_E2E_PASSWORD || '',
      database: process.env.P2P_PG_E2E_DATABASE || process.env.P2P_PG_E2E_USER || 'postgres',
    };
    info(`using external PostgreSQL at ${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database}`);
    await waitForPg(cfg, Math.min(startupTimeoutMs, 15000), 'external PostgreSQL');
    return { cfg, container: null, docker: false, tls: null };
  }

  const version = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', timeout: 10000 });
  if (version.status !== 0) {
    console.log('[e2e-postgres] SKIP: no external P2P_PG_E2E_HOST and Docker daemon is unavailable');
    return null;
  }
  // Docker has to publish a concrete port before the container exists; take one
  // from the same probed non-ephemeral band the Raft cluster block uses.
  const [port] = await allocPortBlock(1);
  const password = randomHex(18);
  const container = `p2p-pg-e2e-${process.pid}-${randomHex(3)}`;
  const user = 'p2p_e2e';
  const database = 'pummel_e2e';
  const run = spawnSync('docker', [
    'run', '-d', '--name', container,
    '-e', `POSTGRES_USER=${user}`,
    '-e', `POSTGRES_PASSWORD=${password}`,
    '-e', `POSTGRES_DB=${database}`,
    '-p', `127.0.0.1:${port}:5432`,
    dockerImage,
  ], { encoding: 'utf8', timeout: 180000 });
  if (run.status !== 0) {
    throw new Error(`docker run ${dockerImage} failed (pull the image or configure P2P_PG_E2E_HOST): ${(run.stderr || run.stdout || '').trim()}`);
  }
  const cfg = { host: '127.0.0.1', port, user, password, database };
  let tls = null;
  try {
    await waitForPg(cfg, startupTimeoutMs, `docker ${dockerImage}`);
    tls = enableDockerTls(container);
    if (tls) await waitForPg(cfg, startupTimeoutMs, `TLS-enabled docker ${dockerImage}`);
  } catch (err) {
    spawnSync('docker', ['rm', '-f', container], { encoding: 'utf8', timeout: 15000 });
    throw err;
  }
  info(`started ephemeral ${dockerImage} container ${container} on 127.0.0.1:${port}${tls ? ' (TLS enabled with tests/fixtures/tls)' : ''}`);
  return { cfg, container, docker: true, tls };
}

function stopContainer(container) {
  spawnSync('docker', ['rm', '-f', container], { encoding: 'utf8', timeout: 20000 });
}

async function dropTables(cfg, tables) {
  if (!tables.length) return;
  const client = new PostgresClient({
    ...cfg, connectTimeoutMs: 2000, queryTimeoutMs: 5000, applicationName: 'pummel-p2p-e2e-cleanup',
  });
  try {
    for (const table of tables) {
      try { await client.query(`DROP TABLE IF EXISTS ${sqlIdent(table)}`); } catch { /* best-effort cleanup */ }
    }
  } finally {
    try { await client.end(); } catch { client.destroy(); }
  }
}

// ---------------------------------------------------------------------------
// 1. PostgresClient against real PostgreSQL
// ---------------------------------------------------------------------------

async function checkClient(cfg, dockerProvisioned, ns, tables) {
  info('PostgresClient: auth, decoding, errors, transactions, retry, timeout');
  const client = new PostgresClient({ ...cfg, applicationName: 'pummel-p2p-e2e-client' });
  try {
    const infoRes = await client.query(
      "SELECT version() AS version, current_user AS usr, current_database() AS db, "
      + "current_setting('server_encoding') AS enc, 9223372036854775807::bigint AS maxbig, NULL::text AS nothing",
    );
    const row = infoRes.rows[0];
    ok(/^PostgreSQL \d+/.test(row.version), 'real PostgreSQL server answered SELECT version()', row.version.slice(0, 38));
    ok(row.usr === cfg.user && row.db === cfg.database, 'current_user/current_database match configured server', `${row.usr}@${row.db}`);
    ok(row.enc === 'UTF8', 'server encoding is UTF8', row.enc);
    ok(row.maxbig === '9223372036854775807' && row.nothing === null, 'BIGINT stays exact text and NULL decodes to null');
    ok(client.backendPid > 0 && client.serverParams.server_version, 'startup parsed BackendKeyData + ParameterStatus', `backendPid=${client.backendPid}`);

    if (dockerProvisioned) {
      const bad = new PostgresClient({ ...cfg, password: `${cfg.password}-wrong`, connectTimeoutMs: 3000 });
      const err = await expectReject(bad.query('SELECT 1'), (e) => e instanceof PostgresError && e.code === '28P01', 'wrong password rejected by real SCRAM auth');
      ok(err && err.severity === 'FATAL', 'auth error retains server severity', String(err && err.severity));
      bad.destroy();
    }

    const probeTable = `${ns}_client_probe`;
    tables.push(probeTable);
    await client.query(`CREATE TABLE ${sqlIdent(probeTable)} (id BIGINT PRIMARY KEY, note TEXT, payload JSONB, flag BOOLEAN, amount BIGINT)`);
    const tricky = "it's a \\ backslash\n中文😀";
    const payload = { a: "x'y", nested: { k: [1, 2, '中文'] }, b: true };
    const inserted = await client.query(
      `INSERT INTO ${sqlIdent(probeTable)} (id, note, payload, flag, amount) VALUES (`
      + `${sqlQuote(1)}, ${sqlQuote(tricky)}, ${sqlQuote(JSON.stringify(payload))}::jsonb, TRUE, 9007199254740993) `
      + 'RETURNING id, note, payload, flag, amount',
    );
    const got = inserted.rows[0];
    ok(got.id === '1' && got.note === tricky, 'sqlQuote preserves quotes, backslash, newline and unicode over the wire');
    ok(isDeepStrictEqual(JSON.parse(got.payload), payload), 'JSONB round-trips nested JSON payload');
    ok(got.flag === 't' && got.amount === '9007199254740993', 'boolean and >2^53 BIGINT decode as exact text');

    const dup = await expectReject(
      client.query(`INSERT INTO ${sqlIdent(probeTable)} (id, note) VALUES (1, 'dup')`),
      (e) => e instanceof PostgresError && e.code === '23505' && e.constraint === `${probeTable}_pkey` && e.table === probeTable && e.schema === 'public',
      'duplicate key yields structured 23505 PostgresError (schema/table/constraint)',
    );
    ok(typeof dup.detail === 'string' && dup.detail.includes('already exists'), 'real ErrorResponse detail field parsed', dup.detail);
    const afterErr = await client.query('SELECT 42 AS answer');
    ok(afterErr.rows[0].answer === '42', 'connection remains usable after SQL error');

    await client.transaction(async (tx) => {
      await tx.query(`INSERT INTO ${sqlIdent(probeTable)} (id, note) VALUES (2, 'tx-commit')`);
      const iso = await tx.query('SHOW transaction_isolation');
      const ro = await tx.query('SHOW transaction_read_only');
      ok(iso.rows[0].transaction_isolation === 'repeatable read' && ro.rows[0].transaction_read_only === 'off',
        'BEGIN ISOLATION LEVEL REPEATABLE READ applied on real server');
    }, { isolationLevel: 'REPEATABLE READ' });
    ok((await client.query(`SELECT id FROM ${sqlIdent(probeTable)} WHERE id = 2`)).rows.length === 1, 'transaction COMMIT persisted row');

    await expectReject(client.transaction(async (tx) => {
      await tx.query(`INSERT INTO ${sqlIdent(probeTable)} (id, note) VALUES (3, 'tx-rollback')`);
      throw new Error('intentional rollback');
    }), null, 'callback error triggers ROLLBACK');
    ok((await client.query(`SELECT id FROM ${sqlIdent(probeTable)} WHERE id = 3`)).rows.length === 0, 'rolled back row is absent');

    await expectReject(client.transaction(async (tx) => {
      await tx.query(`INSERT INTO ${sqlIdent(probeTable)} (id, note) VALUES (4, 'tx-sql-error')`);
      await tx.query(`INSERT INTO ${sqlIdent(probeTable)} (id, note) VALUES (1, 'duplicate-rolls-back-tx')`);
    }), (e) => e.code === '23505', 'SQL error inside transaction rejects with 23505');
    ok((await client.query(`SELECT id FROM ${sqlIdent(probeTable)} WHERE id = 4`)).rows.length === 0, 'transaction rolled back after SQL error');

    let readOnlyFlag = null;
    await expectReject(client.transaction(async (tx) => {
      const ro = await tx.query('SHOW transaction_read_only');
      readOnlyFlag = ro.rows[0].transaction_read_only;
      await tx.query(`INSERT INTO ${sqlIdent(probeTable)} (id, note) VALUES (5, 'read-only')`);
    }, { readOnly: true }), (e) => e.code === '25006', 'write in READ ONLY transaction rejects with SQLSTATE 25006');
    ok(readOnlyFlag === 'on', 'BEGIN READ ONLY applied on real server');
    ok((await client.query(`SELECT id FROM ${sqlIdent(probeTable)} WHERE id = 5`)).rows.length === 0, 'read-only transaction rolled back cleanly');

    // Terminate this backend while a query is in flight; retry must reconnect and re-issue.
    const killer = new PostgresClient({ ...cfg, applicationName: 'pummel-p2p-e2e-killer' });
    try {
      const victimPid = client.backendPid;
      const retriesBefore = client.stats().retries;
      const pending = client.query('SELECT pg_sleep(0.35), 7 AS n', { retries: 2, retryDelayMs: 20 });
      await sleep(60);
      const killRes = await killer.query(`SELECT pg_terminate_backend(${victimPid}) AS killed`);
      ok(killRes.rows[0].killed === 't', 'pg_terminate_backend killed in-flight backend');
      const retried = await pending;
      ok(retried.rows[0].n === '7' && client.stats().retries >= retriesBefore + 1,
        'in-flight connection loss retried on a fresh connection', `retries=${client.stats().retries - retriesBefore}`);
    } finally {
      try { await killer.end(); } catch { killer.destroy(); }
    }

    // Query timeout destroys the socket; the next query reconnects transparently.
    await expectReject(client.query('SELECT pg_sleep(0.3)', { timeoutMs: 40 }), (e) => e.code === 'POSTGRES_TIMEOUT', 'query timeout yields POSTGRES_TIMEOUT');
    ok((await client.query('SELECT 5 AS n')).rows[0].n === '5', 'automatic reconnect succeeds after query timeout');
    ok(client.stats().commits >= 1 && client.stats().rollbacks >= 2 && client.stats().statements >= 8, 'client stats track statements/transactions/rollbacks');
  } finally {
    try { await client.end(); } catch { client.destroy(); }
  }
}

// ---------------------------------------------------------------------------
// 1b. Real TLS handshake against Docker PostgreSQL (fixture CA/server cert)
// ---------------------------------------------------------------------------

async function checkTls(cfg, tlsInfo) {
  info('PostgresClient TLS: verified handshake, pg_stat_ssl, untrusted CA/hostname rejection');
  const baseTls = { ...cfg, host: '127.0.0.1', ssl: true, connectTimeoutMs: 4000, queryTimeoutMs: 4000 };
  const good = new PostgresClient({
    ...baseTls, rejectUnauthorized: true, tlsOptions: { ca: tlsInfo.caPem, servername: 'localhost' },
    applicationName: 'pummel-p2p-e2e-tls',
  });
  try {
    const res = await good.query('SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    const row = res.rows[0];
    ok(row.ssl === 't' && /^TLSv1\.[23]$/.test(row.version), 'verified TLS connection reported by pg_stat_ssl', `${row.version} ${row.cipher}`);
    ok(good.socket && good.socket.encrypted === true, 'client socket is a real TLS socket');
  } finally {
    try { await good.end(); } catch { good.destroy(); }
  }

  const noCa = new PostgresClient({
    ...baseTls, rejectUnauthorized: true, tlsOptions: { servername: 'localhost' }, applicationName: 'pummel-p2p-e2e-tls-noca',
  });
  await expectReject(noCa.query('SELECT 1'), (e) => /CERT|SIGNATURE|VERIFY/.test(String(e.code || '')),
    'untrusted server certificate rejected when no CA is provided');
  noCa.destroy();

  const wrongHost = new PostgresClient({
    ...baseTls, rejectUnauthorized: true, tlsOptions: { ca: tlsInfo.caPem, servername: 'wrong.example' },
    applicationName: 'pummel-p2p-e2e-tls-wronghost',
  });
  await expectReject(wrongHost.query('SELECT 1'), (e) => e.code === 'ERR_TLS_CERT_ALTNAME_INVALID',
    'certificate hostname mismatch rejected by checkServerIdentity');
  wrongHost.destroy();

  const insecure = new PostgresClient({
    ...baseTls, rejectUnauthorized: false, tlsOptions: { servername: 'localhost' }, applicationName: 'pummel-p2p-e2e-tls-insecure',
  });
  try {
    const res = await insecure.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    ok(res.rows[0].ssl === 't', 'rejectUnauthorized:false still completes a real TLS handshake');
  } finally {
    try { await insecure.end(); } catch { insecure.destroy(); }
  }
}

// ---------------------------------------------------------------------------
// 2. PostgresPool against real PostgreSQL
// ---------------------------------------------------------------------------

async function checkPool(cfg, probeTable) {
  info('PostgresPool: bounded concurrency, reuse, pooled transactions, idle eviction, end()');
  const pool = new PostgresPool({
    ...cfg,
    max: 3,
    idleTimeoutMs: 150,
    acquireTimeoutMs: 5000,
    connectTimeoutMs: 3000,
    queryTimeoutMs: 5000,
    applicationName: 'pummel-p2p-e2e-pool',
  });
  try {
    const pids1 = await Promise.all(Array.from({ length: 9 }, async (_, i) => {
      const res = await pool.query(`SELECT pg_backend_pid() AS pid, ${i} AS i, pg_sleep(0.04)`);
      return { pid: res.rows[0].pid, i: res.rows[0].i };
    }));
    ok(pids1.every((r, i) => r.i === String(i)), 'all concurrent pooled queries returned their own rows');
    const uniquePids = new Set(pids1.map((r) => r.pid));
    ok(uniquePids.size >= 2 && uniquePids.size <= 3, 'pool served parallel queries with bounded real backends', `backends=${uniquePids.size}`);
    const stats1 = pool.stats();
    ok(stats1.created === stats1.total && stats1.created <= 3, 'pool created at most max connections', `created=${stats1.created}`);
    ok(stats1.acquired === 9 && stats1.released === 9 && stats1.active === 0 && stats1.idle >= 1, 'pool released every lease', JSON.stringify({ acquired: stats1.acquired, idle: stats1.idle }));

    const pids2 = await Promise.all(Array.from({ length: 3 }, async () => (await pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid));
    ok(pids2.every((pid) => uniquePids.has(pid)), 'pool reused existing idle connections', `created=${pool.stats().created}`);

    await pool.transaction(async (tx) => {
      await tx.query(`INSERT INTO ${sqlIdent(probeTable)} (id, note) VALUES (10, 'pool-commit')`);
      ok((await tx.query('SHOW transaction_read_only')).rows[0].transaction_read_only === 'off', 'pool transaction runs on a dedicated backend');
    });
    ok((await pool.query(`SELECT id FROM ${sqlIdent(probeTable)} WHERE id = 10`)).rows.length === 1, 'pooled transaction committed');
    await expectReject(pool.transaction(async (tx) => {
      await tx.query(`INSERT INTO ${sqlIdent(probeTable)} (id, note) VALUES (11, 'pool-rollback')`);
      throw new Error('pool rollback');
    }), null, 'pooled callback error rolls back');
    ok((await pool.query(`SELECT id FROM ${sqlIdent(probeTable)} WHERE id = 11`)).rows.length === 0, 'pooled rollback removed row');

    await sleep(260);
    await waitFor(() => pool.stats().idle === 0 && pool.stats().total === 0, { timeoutMs: 3000, intervalMs: 30, label: 'pool idle eviction' });
    ok(true, 'idleTimeoutMs closed all idle real PG connections');
    await pool.end();
    ok(pool.stats().ended === true && pool.stats().total === 0, 'pool.end() drained and closed');
    await expectReject(pool.query('SELECT 1'), (e) => e.code === 'POOL_CLOSED', 'closed pool rejects queries with POOL_CLOSED');
  } finally {
    try { await pool.end({ force: true }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 3. PostgresRaftStorage against real PostgreSQL
// ---------------------------------------------------------------------------

async function checkStorage(cfg, ns, tables) {
  info('PostgresRaftStorage: migrations, CRUD ordering/contiguity, snapshot compaction, reopen, isolation');
  tables.push(...TABLE_SUFFIXES.map((s) => `${ns}_${s}`));
  const opts = { ...cfg, namespace: ns, queryRetries: 2, retryDelayMs: 25, applicationName: 'pummel-p2p-e2e-storage' };
  const storage = new PostgresRaftStorage({ replicaId: 'store-0', ...opts });
  let raw = null;
  try {
    const init1 = await storage.init();
    ok(init1.ok && init1.schemaVersion === RAFT_PG_SCHEMA_VERSION, 'first init() ran schema migration v1', JSON.stringify(init1.migrations));
    const storageAgain = new PostgresRaftStorage({ replicaId: 'store-0', ...opts });
    const init2 = await storageAgain.init();
    ok(init2.ok && init2.schemaVersion === 1, 'second init() is idempotent');
    await storageAgain.close();

    raw = new PostgresClient({ ...cfg, applicationName: 'pummel-p2p-e2e-storage-raw' });
    const migRows = await raw.query(`SELECT version, name FROM ${sqlIdent(`${ns}_schema_migrations`)} ORDER BY version`);
    ok(migRows.rows.length === 1 && migRows.rows[0].version === '1' && migRows.rows[0].name === 'initial_raft_tables', 'migration row recorded once in real table');

    const empty = await storage.load();
    ok(empty.currentTerm === 0 && empty.votedFor === null && empty.commitIndex === 0 && empty.log.length === 0 && empty.snapshot === null,
      'fresh storage loads empty Raft state');

    await storage.saveMeta({ currentTerm: 4, votedFor: 'cand-1', commitIndex: 0 });
    const commandA = { op: 'ledger', method: 'deposit', args: ["it's \"quoted\" \\ 中文", 123, '9007199254740993'] };
    const commandB = { op: 'ledger', method: 'requestSession', args: [{ hostPubkey: 'aa'.repeat(32), rewardBudget: 7 }] };
    const commandC = { op: 'ledger', method: 'noop', args: [] };
    await storage.appendEntries([
      { index: 1, term: 4, command: commandA },
      { index: 2, term: 4, command: commandB },
      { index: 3, term: 4, command: commandC },
    ]);
    let loaded = await storage.load();
    ok(loaded.currentTerm === 4 && loaded.votedFor === 'cand-1' && loaded.log.length === 3, 'meta + three log entries persisted');
    ok(isDeepStrictEqual(loaded.log[0].command, commandA), 'JSONB round-trip preserves quotes/backslash/unicode/large numeric strings');
    ok(isDeepStrictEqual(loaded.log[1].command, commandB), 'nested JSON command key order normalized but value-equal');

    await storage.saveMeta({ currentTerm: 5, votedFor: null, commitIndex: 3 });
    await storage.appendEntries([{ index: 2, term: 5, command: { replaced: true, notes: '覆盖' } }]);
    loaded = await storage.load();
    ok(loaded.currentTerm === 5 && loaded.votedFor === null && loaded.log[1].term === 5 && loaded.log[1].command.replaced === true,
      'upstream term/meta update and log upsert overwrite index 2');
    await storage.truncateFrom(2);
    loaded = await storage.load();
    ok(loaded.log.length === 1 && loaded.log[0].index === 1, 'truncateFrom(2) removes index >= 2');
    await storage.appendEntries([
      { index: 2, term: 5, command: commandB },
      { index: 3, term: 5, command: commandC },
      { index: 4, term: 5, command: { op: 'ledger', method: 'deposit', args: ['x'] } },
    ]);
    await storage.saveMeta({ currentTerm: 5, votedFor: null, commitIndex: 4 });
    loaded = await storage.load();
    ok(loaded.log.map((e) => e.index).join(',') === '1,2,3,4' && loaded.commitIndex === 4, 'contiguous log rebuilt after truncate+append');

    const snapData = {
      format: 'pummel-raft-ledger-snapshot', version: 1, ledgerPubkey: 'ab'.repeat(32), seq: 2,
      events: [{ type: 'account_created', note: "single ' quote", unicode: '中文😀', nested: { big: '9007199254740993' } }],
    };
    await storage.saveSnapshot({ lastIncludedIndex: 4, lastIncludedTerm: 5, data: snapData });
    loaded = await storage.load();
    ok(loaded.snapshot && loaded.snapshot.lastIncludedIndex === 4 && loaded.snapshot.lastIncludedTerm === 5 && loaded.log.length === 0,
      'saveSnapshot persisted snapshot and compacted in-memory log');
    ok(isDeepStrictEqual(loaded.snapshot.data, snapData), 'snapshot JSONB data round-trips exactly (value-equal)');
    const rawSnap = await raw.query(`SELECT last_included_index, data FROM ${sqlIdent(`${ns}_snapshot`)} WHERE replica_id = 'store-0'`);
    ok(rawSnap.rows.length === 1 && rawSnap.rows[0].last_included_index === '4', 'snapshot row visible in real table');
    const rawLog = await raw.query(`SELECT log_index FROM ${sqlIdent(`${ns}_log`)} WHERE replica_id = 'store-0' ORDER BY log_index`);
    ok(rawLog.rows.length === 0, 'snapshot compaction deleted real log rows <= lastIncludedIndex');

    await storage.appendEntries([{ index: 5, term: 5, command: { op: 'ledger', method: 'deposit', args: ['tail'] } }]);
    loaded = await storage.load();
    ok(loaded.snapshot && loaded.log.length === 1 && loaded.log[0].index === 5, 'tail log entry appended after snapshot');

    const reopened = new PostgresRaftStorage({ replicaId: 'store-0', ...opts });
    const loadedReopened = await reopened.load();
    ok(isDeepStrictEqual(loadedReopened, loaded), 'fresh storage instance reopens snapshot + tail log from real PG');
    await reopened.close();

    const other = new PostgresRaftStorage({ replicaId: 'store-1', ...opts });
    await other.init();
    await other.saveMeta({ currentTerm: 9, votedFor: 'store-1', commitIndex: 1 });
    await other.appendEntries([{ index: 1, term: 9, command: { onlyFor: 'store-1' } }]);
    const otherLoaded = await other.load();
    const ownAgain = await storage.load();
    ok(otherLoaded.currentTerm === 9 && otherLoaded.log.length === 1 && ownAgain.currentTerm === 5 && ownAgain.snapshot.lastIncludedIndex === 4,
      'replicas in the same namespace are isolated by replica_id');
    const metaRows = await raw.query(`SELECT replica_id FROM ${sqlIdent(`${ns}_meta`)} ORDER BY replica_id`);
    ok(metaRows.rows.length === 2, 'meta table holds two replica rows');
    await other.close();

    // Pool-injected storage exercises transaction() through PostgresPool.
    const pool = new PostgresPool({ ...cfg, max: 2, idleTimeoutMs: 1000, applicationName: 'pummel-p2p-e2e-storage-pool' });
    try {
      const pooled = new PostgresRaftStorage({ replicaId: 'store-2', namespace: ns, client: pool, queryRetries: 1 });
      await pooled.init();
      await pooled.saveMeta({ currentTerm: 1, votedFor: null, commitIndex: 1 });
      await pooled.appendEntries([{ index: 1, term: 1, command: { pool: true } }]);
      await pooled.saveSnapshot({ lastIncludedIndex: 1, lastIncludedTerm: 1, data: { pooled: true } });
      const pl = await pooled.load();
      ok(pl.snapshot && pl.snapshot.data.pooled === true && pl.log.length === 0, 'pool-injected storage runs transactions through PostgresPool');
      ok(pool.stats().acquired >= 5 && pool.stats().released >= 5, 'pool leases returned after storage operations', `acquired=${pool.stats().acquired}`);
      await pooled.close();
    } finally {
      await pool.end();
    }
  } finally {
    try { await storage.close(); } catch { /* ignore */ }
    if (raw) { try { await raw.end(); } catch { raw.destroy(); } }
  }
}

// ---------------------------------------------------------------------------
// 4. Default ledger server CLI: 3-node Raft on real PostgreSQL
// ---------------------------------------------------------------------------

function startLedger(env) {
  const child = spawn(process.execPath, [LEDGER_SERVER], {
    cwd: ROOT,
    env: childEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let settled = false;
  const banner = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error(`ledger server did not start: ${stdout} ${stderr}`)); }
    }, 15000);
    if (typeof timer.unref === 'function') timer.unref();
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
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function fetchHealth(url) {
  const res = await fetch(`${url}/health`);
  if (!res.ok) throw new Error(`health HTTP ${res.status}`);
  return res.json();
}

async function fetchAllHealths(ids, urls) {
  return Promise.all(ids.map(async (id) => ({ id, health: await fetchHealth(urls[id]) })));
}

async function checkRaftCluster(cfg, ns, tables, tmpDir, tlsInfo) {
  info('3-node default ledger server cluster over HTTP backed by real PostgreSQL');
  tables.push(...TABLE_SUFFIXES.map((s) => `${ns}_${s}`));
  const ids = ['pg-raft-0', 'pg-raft-1', 'pg-raft-2'];
  const adminToken = 'pg-e2e-admin-token';
  const clusterToken = 'pg-e2e-cluster-token';
  const seedHex = '5a'.repeat(32);
  const handles = new Map();
  // Assigned by the port-block launch below; later restarts reuse the winning block.
  let ports = [];
  let urls = {};
  let peersSpec = '';
  const raw = new PostgresClient({ ...cfg, applicationName: 'pummel-p2p-e2e-cluster-raw' });

  const nodeEnv = (i) => ({
    P2P_LEDGER_MODE: 'raft',
    P2P_LEDGER_HOST: '127.0.0.1',
    P2P_LEDGER_PORT: String(ports[i]),
    P2P_LEDGER_ADMIN_TOKEN: adminToken,
    P2P_LEDGER_SEED: seedHex,
    P2P_RAFT_ID: ids[i],
    P2P_RAFT_PEERS: peersSpec,
    P2P_RAFT_CLUSTER_TOKEN: clusterToken,
    P2P_RAFT_STORAGE: 'postgres',
    P2P_RAFT_NAMESPACE: ns,
    P2P_RAFT_PG_HOST: cfg.host,
    P2P_RAFT_PG_PORT: String(cfg.port),
    P2P_RAFT_PG_USER: cfg.user,
    P2P_RAFT_PG_PASSWORD: cfg.password,
    P2P_RAFT_PG_DATABASE: cfg.database,
    P2P_RAFT_PG_POOL_MAX: '3',
    P2P_RAFT_PG_POOL_IDLE_MS: '5000',
    P2P_RAFT_PG_POOL_ACQUIRE_TIMEOUT_MS: '3000',
    P2P_RAFT_PG_CONNECT_TIMEOUT_MS: '3000',
    P2P_RAFT_PG_QUERY_TIMEOUT_MS: '5000',
    P2P_RAFT_PG_QUERY_RETRIES: '2',
    P2P_RAFT_PG_RETRY_DELAY_MS: '25',
    ...(tlsInfo ? {
      P2P_RAFT_PG_SSL: 'true',
      P2P_RAFT_PG_SSL_CA: tlsInfo.caPath,
      P2P_RAFT_PG_SSL_SERVERNAME: 'localhost',
    } : {}),
    P2P_RAFT_TICK_MS: '15',
    P2P_RAFT_ELECTION_TIMEOUT_MS: '260',
    P2P_RAFT_HEARTBEAT_INTERVAL_MS: '50',
    P2P_RAFT_SNAPSHOT_INTERVAL_MS: '0',
    P2P_RAFT_RPC_TIMEOUT_MS: '1500',
    P2P_LEDGER_LINEARIZABLE_READS: '1',
    P2P_RAFT_PROXY_TO_LEADER: '1',
  });

  const startNode = async (i) => {
    const id = ids[i];
    const handle = startLedger(nodeEnv(i));
    handles.set(id, handle);
    const banner = await handle.banner;
    return banner;
  };

  const waitElected = (label) => waitFor(async () => {
    const healths = await fetchAllHealths(ids, urls);
    const leaders = healths.filter((h) => h.health.role === 'leader');
    if (leaders.length !== 1) return null;
    const leaderId = leaders[0].id;
    const ready = healths.every((h) => h.health.leaderId === leaderId
      && (h.id === leaderId ? h.health.role === 'leader' : h.health.role === 'follower'));
    return ready ? { leaderId, healths } : null;
  }, { timeoutMs: 15000, intervalMs: 60, label });

  const healthDigest = (healths) => healths.map(({ id, health: h }) => (
    `${id}:${h.role}/${h.leaderId}/a${h.accounts}/e${h.events}/c${h.commitIndex}/p${h.lastApplied}/s${h.snapshotIndex}/l${h.logLength}`
  )).join(' ');
  const waitConverged = async (predicate, label) => {
    let last = null;
    try {
      return await waitFor(async () => {
        const healths = await fetchAllHealths(ids, urls);
        last = healths;
        return healths.every((h) => predicate(h.health, h.id)) ? healths : null;
      }, { timeoutMs: 15000, intervalMs: 60, label });
    } catch (err) {
      throw new Error(`${err.message} [last: ${healthDigest(last || [])}]`);
    }
  };

  const snapshotCounts = async () => {
    const meta = await raw.query(`SELECT replica_id, current_term, commit_index FROM ${sqlIdent(`${ns}_meta`)} ORDER BY replica_id`);
    const snap = await raw.query(`SELECT replica_id, last_included_index FROM ${sqlIdent(`${ns}_snapshot`)} ORDER BY replica_id`);
    const logs = await raw.query(`SELECT replica_id, count(*)::text AS c FROM ${sqlIdent(`${ns}_log`)} GROUP BY replica_id ORDER BY replica_id`);
    const mig = await raw.query(`SELECT version, name FROM ${sqlIdent(`${ns}_schema_migrations`)} ORDER BY version`);
    return { meta: meta.rows, snap: snap.rows, logs: logs.rows, migrations: mig.rows };
  };

  try {
    // Start all three processes at once against a brand-new namespace so first-run
// migration concurrency (pg_advisory_xact_lock) is exercised against real PostgreSQL.
    // A probed port block plus bounded EADDRINUSE relaunch replaces the old
    // freePort() probes; `urls`/`peersSpec` are rebuilt for each attempt.
    const launch = await launchClusterOnPortBlock({
      count: ids.length,
      concurrent: true,
      start: (blockPorts, _attempt, i) => {
        ports = blockPorts;
        urls = Object.fromEntries(ids.map((id, k) => [id, `http://127.0.0.1:${blockPorts[k]}`]));
        peersSpec = ids.map((id) => `${id}=${urls[id]}`).join(',');
        return startLedger(nodeEnv(i));
      },
      stop: stopLedger,
    });
    launch.handles.forEach((handle, i) => handles.set(ids[i], handle));
    const banners = ids.map((id, i) => ({ id, banner: launch.banners[i] }));
    for (const { id, banner } of banners) {
      ok(banner.ok && banner.mode === 'raft' && banner.storage === 'postgres', `node ${id} started in raft+postgres mode`, `role=${banner.role}`);
      ok(banner.pgSchemaVersion === RAFT_PG_SCHEMA_VERSION && banner.pgPoolMax === 3, `node ${id} reports schema v1 and pool max 3`);
    }
    ok(banners.length === 3 && banners.every(({ banner }) => banner.ok), 'three concurrently starting nodes all passed fresh schema migration');
    const elected = await waitElected('initial 3-node election');
    const leaderId = elected.leaderId;
    ok(ids.includes(leaderId), '3-node cluster elected a single leader with all peers agreeing', leaderId);
    const followerId = ids.find((id) => id !== leaderId);
    const followerUrl = urls[followerId];
    const leaderUrl = urls[leaderId];

    // Schema and meta rows in real PG.
    const migRows = (await raw.query(`SELECT version, name FROM ${sqlIdent(`${ns}_schema_migrations`)} ORDER BY version`)).rows;
    ok(migRows.length === 1 && migRows[0].version === '1', 'shared namespace has exactly one migration row after three inits');
    const metaRows = (await raw.query(`SELECT replica_id, current_term FROM ${sqlIdent(`${ns}_meta`)} ORDER BY replica_id`)).rows;
    ok(metaRows.length === 3 && metaRows.every((r) => Number(r.current_term) >= 1), 'all three replicas persisted meta rows', JSON.stringify(metaRows.map((r) => `${r.replica_id}:t${r.current_term}`)));
    if (tlsInfo) {
      const sslStats = await waitFor(async () => {
        const res = await raw.query(
          'SELECT count(*)::text AS total, count(*) FILTER (WHERE s.ssl)::text AS encrypted '
          + 'FROM pg_stat_activity a JOIN pg_stat_ssl s ON s.pid = a.pid '
          + "WHERE a.datname = current_database() AND a.application_name = 'pummel-p2p'",
        );
        const row = res.rows[0];
        return Number(row.total) >= 3 && row.encrypted === row.total ? row : null;
      }, { timeoutMs: 5000, intervalMs: 50, label: 'TLS pool backends' });
      ok(sslStats.encrypted === sslStats.total, 'all cluster PostgresPool backends connected over verified TLS', `${sslStats.encrypted}/${sslStats.total}`);
    }

    // Follower write via server-side proxy.
    const pubA = 'a1'.repeat(32);
    const pubB = 'b2'.repeat(32);
    const pubC = 'c3'.repeat(32);
    const pubD = 'd4'.repeat(32);
    const adminHeaders = { 'content-type': 'application/json', 'x-ledger-admin-token': adminToken };
    const createA = await fetch(`${followerUrl}/accounts`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ pubkey: pubA, balance: '90' }),
    });
    const createABody = await createA.json();
    ok(createA.status === 201 && createABody.account.balance === '90', 'follower write proxied to leader creates account A', `HTTP ${createA.status}`);
    ok(createA.headers.get('x-raft-proxied-by') === followerId && createA.headers.get('x-raft-proxy-hop') === '1',
      'proxy response identifies follower and hop count', `${createA.headers.get('x-raft-proxied-by')}/${createA.headers.get('x-raft-proxy-hop')}`);

    const httpClient = new LedgerHttpClient({ baseUrl: followerUrl, adminToken });
    const createB = await httpClient.post('/accounts', { json: { pubkey: pubB, balance: '10' } });
    ok(createB.status === 201 && createB.json.account.balance === '10', 'LedgerHttpClient creates account B starting from follower', `redirects=${createB.redirects}`);

    const converged1 = await waitConverged((h) => h.accounts === 2 && h.lastApplied >= 3 && h.lastApplied === h.commitIndex, 'replication of noop + 2 accounts');
    ok(converged1.every((h) => h.health.events === 2), 'all replicas applied both ledger events', `lastApplied=${converged1[0].health.lastApplied}`);

    // Linearizable read proxied from follower.
    const leaderBeforeRead = await fetchHealth(leaderUrl);
    const readA = await fetch(`${followerUrl}/accounts/${pubA}`);
    const readABody = await readA.json();
    ok(readA.status === 200 && readABody.account.balance === '90', 'follower linearizable GET proxied to leader returns committed balance');
    ok(readA.headers.get('x-raft-proxied-by') === followerId, 'linearizable GET proxy header present');
    const leaderAfterRead = await fetchHealth(leaderUrl);
    ok(leaderAfterRead.linearizableReads > leaderBeforeRead.linearizableReads, 'linearizable read incremented leader read-index stats',
      `${leaderBeforeRead.linearizableReads}->${leaderAfterRead.linearizableReads}`);

    // Explicit snapshot via follower proxy -> leader compacts its PG log rows.
    const snap1Res = await fetch(`${followerUrl}/raft/snapshot`, { method: 'POST', headers: adminHeaders, body: '{}' });
    const snap1 = await snap1Res.json();
    ok(snap1Res.status === 200 && snap1.ok && snap1.snapshotCreated === true, 'follower-triggered snapshot creates leader snapshot', `index=${snap1.snapshotIndex}`);
    const s1 = snap1.snapshotIndex;
    ok(Number.isInteger(s1) && s1 >= 3 && snap1.logLength === 0, 'leader compacted log through snapshot index');
    await waitConverged((h, id) => (id === leaderId ? h.snapshotIndex >= s1 && h.logLength === 0 : true), 'leader snapshot health');
    const db1 = await snapshotCounts();
    ok(db1.snap.length === 1 && db1.snap[0].replica_id === leaderId && Number(db1.snap[0].last_included_index) === s1,
      'leader snapshot row persisted in real PG with matching index');
    ok(!db1.logs.some((r) => r.replica_id === leaderId), 'leader log rows deleted from real PG after snapshot compaction');

    // Stop a follower, commit another write + snapshot on leader, restart and catch up via InstallSnapshot.
    const laggingId = ids.find((id) => id !== leaderId && id !== followerId) || followerId;
    const laggingIndex = ids.indexOf(laggingId);
    const laggingUrl = urls[laggingId];
    const laggingHandle = handles.get(laggingId);
    await stopLedger(laggingHandle);
    handles.delete(laggingId);
    info(`stopped follower ${laggingId} before new write; remaining quorum continues`);
    const createC = await fetch(`${leaderUrl}/accounts`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ pubkey: pubC, balance: '30' }),
    });
    ok(createC.status === 201, '2-of-3 quorum still commits account C while follower is down', `HTTP ${createC.status}`);
    const s1p1 = s1 + 1;
    await waitFor(async () => {
      const active = ids.filter((id) => id !== laggingId);
      const hs = await fetchAllHealths(active, urls);
      return hs.every((h) => h.health.accounts === 3 && h.health.lastApplied >= s1p1 && h.health.lastApplied === h.health.commitIndex);
    }, { timeoutMs: 10000, intervalMs: 50, label: 'quorum replication of account C' });
    const snap2Res = await fetch(`${leaderUrl}/raft/snapshot`, { method: 'POST', headers: adminHeaders, body: '{}' });
    const snap2 = await snap2Res.json();
    const s2 = snap2.snapshotIndex;
    ok(snap2Res.status === 200 && snap2.snapshotCreated === true && s2 >= s1p1 && snap2.logLength === 0,
      'leader snapshot after account C compacts log while follower is offline', `index=${s2}`);
    const dbBeforeRestart = await snapshotCounts();
    const lagMetaBefore = dbBeforeRestart.meta.find((r) => r.replica_id === laggingId);
    const lagLogBefore = dbBeforeRestart.logs.find((r) => r.replica_id === laggingId);
    ok(lagMetaBefore && Number(lagMetaBefore.commit_index) < s2, 'offline follower meta row lags leader snapshot in real PG', `commitIndex=${lagMetaBefore && lagMetaBefore.commit_index}`);
    ok(lagLogBefore && Number(lagLogBefore.c) > 0, 'offline follower still has older log rows before restart', `rows=${lagLogBefore && lagLogBefore.c}`);

    const restartedBanner = await startNode(laggingIndex);
    ok(restartedBanner.ok && restartedBanner.storage === 'postgres', `restarted follower ${laggingId} loads from real PG`, `role=${restartedBanner.role}`);
    const elected2 = await waitElected('cluster leader after follower restart');
    ok(elected2.leaderId === leaderId, 'leader unchanged after lagging follower restart', leaderId);
    const caughtUp = await waitConverged((h) => h.accounts === 3 && h.lastApplied >= s2 && h.lastApplied === h.commitIndex, 'lagging follower catch-up to account C');
    const lagHealth = caughtUp.find((h) => h.id === laggingId).health;
    ok(lagHealth.snapshotIndex === s2, 'lagging follower installed leader snapshot via real PG storage', `snapshotIndex=${lagHealth.snapshotIndex}`);
    const dbAfterCatchup = await snapshotCounts();
    const lagSnapAfter = dbAfterCatchup.snap.find((r) => r.replica_id === laggingId);
    ok(lagSnapAfter && Number(lagSnapAfter.last_included_index) === s2, 'caught-up follower persisted snapshot row in its own replica_id');
    ok(!dbAfterCatchup.logs.some((r) => r.replica_id === laggingId), 'follower old log rows compacted after InstallSnapshot');
    const readC = await fetch(`${laggingUrl}/accounts/${pubC}`);
    ok(readC.status === 200 && (await readC.json()).account.balance === '30', 'caught-up follower serves account C through linearizable read');

    // Full 3-process restart from PostgreSQL.
    info('stopping all three ledger servers for full cluster restart');
    for (const id of ids) {
      await stopLedger(handles.get(id));
      handles.delete(id);
    }
    for (let i = 0; i < ids.length; i += 1) {
      const banner = await startNode(i);
      ok(banner.storage === 'postgres' && banner.pgSchemaVersion === 1, `node ${ids[i]} restarted from PostgreSQL`, `role=${banner.role}`);
    }
    const elected3 = await waitElected('leader election after full restart');
    const leader3 = elected3.leaderId;
    ok(ids.includes(leader3), 'fresh 3-process cluster re-elected a leader from persisted state', leader3);
    const follower3Url = urls[ids.find((id) => id !== leader3)];
    const afterRestart = await waitConverged((h) => h.accounts === 3 && h.events === 3 && h.lastApplied >= s2 + 1 && h.lastApplied === h.commitIndex,
      'restarted cluster replays snapshot/log and commits new-term noop');
    const restartApplied = Math.max(...afterRestart.map((h) => h.health.lastApplied));
    ok(afterRestart.every((h) => h.health.lastApplied === restartApplied && h.health.commitIndex === restartApplied),
      'restarted replicas converge on same applied index after re-election noop', `lastApplied=${restartApplied} (pre-restart snapshot=${s2})`);
    ok(afterRestart.every((h) => h.health.ledgerPubkey === elected.healths[0].health.ledgerPubkey), 'ledger identity persisted across restart');
    const readAfterRestart = await fetch(`${urls[leader3]}/accounts/${pubB}`);
    ok(readAfterRestart.status === 200 && (await readAfterRestart.json()).account.balance === '10', 'account B balance restored after full restart');

    const createD = await fetch(`${follower3Url}/accounts`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ pubkey: pubD, balance: '40' }),
    });
    ok(createD.status === 201, 'restarted cluster proxies follower write for account D', `HTTP ${createD.status}`);
    await waitConverged((h) => h.accounts === 4 && h.lastApplied === restartApplied + 1 && h.lastApplied === h.commitIndex, 'post-restart replication of account D');
    const snap3Res = await fetch(`${follower3Url}/raft/snapshot`, { method: 'POST', headers: adminHeaders, body: '{}' });
    const snap3 = await snap3Res.json();
    ok(snap3Res.status === 200 && snap3.snapshotCreated === true && snap3.snapshotIndex === restartApplied + 1 && snap3.logLength === 0,
      'post-restart follower-triggered snapshot compacts leader log again', `index=${snap3.snapshotIndex}`);

    // Backup CLI from a follower: signed manifest export, offline verify, restore WAL.
    const backupPath = path.join(tmpDir, 'pg-raft-backup.json');
    const walPath = path.join(tmpDir, 'pg-restored.wal.jsonl');
    const createdAt = '2026-12-18T00:00:00.000Z';
    const runningFollowerUrl = urls[ids.find((id) => !handles.get(id).child.killed && id !== leader3 && handles.has(id)) || ids.find((id) => id !== leader3)];
    const backupRun = spawnSync(process.execPath, [
      BACKUP_CLI, 'raft-backup', runningFollowerUrl, backupPath, `--token=${adminToken}`, `--at=${createdAt}`,
    ], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    const backupErr = backupRun.status === 0 ? '' : (backupRun.stderr || backupRun.stdout || '').trim();
    ok(backupRun.status === 0, 'raft-backup CLI from follower succeeded', backupErr);
    const backupOut = JSON.parse(backupRun.stdout);
    ok(backupOut.ok === true && backupOut.format === RAFT_BACKUP_FORMAT, 'backup CLI summary reports Raft snapshot backup format', backupOut.format);
    ok(backupOut.eventCount === 4 && backupOut.seq === 4 && fs.existsSync(backupPath), 'backup contains all 4 committed ledger events', `eventCount=${backupOut.eventCount}`);
    const manifest = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    ok(manifest.format === RAFT_BACKUP_FORMAT && manifest.createdAt === createdAt && typeof manifest.signature === 'string' && typeof manifest.digest === 'string',
      'manifest file binds createdAt, digest and Ed25519 signature', manifest.createdAt);

    const verifyRun = spawnSync(process.execPath, [BACKUP_CLI, 'verify', backupPath], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    ok(verifyRun.status === 0, 'backup verify CLI succeeds', verifyRun.status === 0 ? '' : (verifyRun.stderr || verifyRun.stdout || '').trim());
    const verifyOut = JSON.parse(verifyRun.stdout);
    ok(verifyOut.ok === true && verifyOut.format === RAFT_BACKUP_FORMAT && verifyOut.createdAt === createdAt && verifyOut.seq === 4 && verifyOut.stats.accounts === 4,
      'verified backup digest/signature/replay summary matches 4 accounts');

    const restoreRun = spawnSync(process.execPath, [
      BACKUP_CLI, 'restore', backupPath, walPath, `--seed=${seedHex}`,
    ], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    ok(restoreRun.status === 0, 'backup restore CLI writes WAL', restoreRun.status === 0 ? '' : (restoreRun.stderr || restoreRun.stdout || '').trim());
    const restoreOut = JSON.parse(restoreRun.stdout);
    ok(restoreOut.ok === true && restoreOut.seq === 4 && restoreOut.eventCount === 4, 'restore report matches 4 events');
    const restored = new LedgerService({ walPath, ledgerSeed: seedHex });
    ok(restored.getAccount(pubA).balance === 90n && restored.getAccount(pubB).balance === 10n
      && restored.getAccount(pubC).balance === 30n && restored.getAccount(pubD).balance === 40n && restored.events.length === 4,
      'restored WAL replays all four account balances from real PostgreSQL-backed Raft history');
  } finally {
    for (const handle of handles.values()) await stopLedger(handle);
    try { await raw.end(); } catch { raw.destroy(); }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  let provisioned = null;
  const tables = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-pg-e2e-'));
  const suffix = `${Date.now().toString(36)}_${randomHex(3)}`;
  const storeNs = `p2p_e2e_store_${suffix}`;
  const clusterNs = `p2p_e2e_cluster_${suffix}`;
  let exitCode = 0;
  try {
    provisioned = await provisionPostgres();
    if (!provisioned) return;
    const { cfg, container, docker: dockerProvisioned, tls: tlsInfo } = provisioned;
    info(`using PostgreSQL ${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database}${container ? ` (container ${container})` : ''}`);

    await checkClient(cfg, dockerProvisioned, storeNs, tables);
    if (tlsInfo) await checkTls(cfg, tlsInfo);
    await checkPool(cfg, `${storeNs}_client_probe`);
    await checkStorage(cfg, storeNs, tables);
    await checkRaftCluster(cfg, clusterNs, tables, tmpDir, tlsInfo);
  } catch (err) {
    exitCode = 1;
    console.error('[e2e-postgres] FAIL:', err && err.stack ? err.stack : err);
  } finally {
    if (provisioned) {
      try { await dropTables(provisioned.cfg, [...new Set(tables)]); } catch { /* best-effort */ }
      if (provisioned.container) {
        if (keepContainer) console.log(`[e2e-postgres] kept container ${provisioned.container} on 127.0.0.1:${provisioned.cfg.port}`);
        else stopContainer(provisioned.container);
      }
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  if (exitCode !== 0) {
    process.exitCode = exitCode;
    return;
  }
  if (passed > 0) console.log(`[e2e-postgres] PASS (${passed} checks)`);
}

main().catch((err) => {
  console.error('[e2e-postgres] FATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});