#!/usr/bin/env node
/**
 * Standalone ledger HTTP service.
 *
 * Default deployment mode is `raft`: a RaftLedgerReplica persisted either to Postgres
 * (when P2P_RAFT_PG_HOST is set or P2P_RAFT_STORAGE=postgres) or to a local atomic JSON
 * state file (default `file` storage under P2P_RAFT_DATA_DIR). Nodes exchange Raft RPCs
 * over HTTP POST /raft/message, followers proxy leader-bound requests to the leader's
 * HTTP endpoint (with bounded redirects), and the leader can take periodic log-compacting
 * snapshots. `P2P_LEDGER_MODE=wal` selects the legacy single-instance JSONL WAL service.
 *
 * Env (raft mode):
 *   P2P_LEDGER_MODE (default raft; wal for legacy single-instance WAL)
 *   P2P_LEDGER_PORT (default 8790), P2P_LEDGER_HOST (default 127.0.0.1)
 *   P2P_LEDGER_ADMIN_TOKEN (whitespace-only treated as unset; optional on loopback: when unset, an ephemeral per-process token is
 *     generated and printed once in the startup banner; non-loopback bind without mTLS client
 *     cert auth requires an explicit token. Admin routes require X-Ledger-Admin-Token.)
 *   P2P_LEDGER_SEED (optional 32-byte hex Ed25519 seed for ledger identity)
 *   P2P_RAFT_ID (default raft-0)
 *   P2P_RAFT_PEERS (comma list `id=http://host:port`; bare self id uses P2P_LEDGER_ADVERTISE_URL)
 *   P2P_LEDGER_ADVERTISE_URL (optional own base URL, e.g. http://10.0.0.1:8790)
 *   P2P_RAFT_CLUSTER_TOKEN (optional shared X-Raft-Cluster-Token for /raft/message)
 *   P2P_RAFT_STORAGE (file|postgres; default postgres when P2P_RAFT_PG_HOST is set else file)
 *   P2P_RAFT_DATA_DIR (default data/raft)
 *   P2P_RAFT_PG_HOST/PORT/USER/PASSWORD/DATABASE/SSL/REJECT_UNAUTHORIZED, P2P_RAFT_NAMESPACE
 *   P2P_RAFT_PG_SSL_CA/P2P_RAFT_PG_SSL_CERT/P2P_RAFT_PG_SSL_KEY/P2P_RAFT_PG_SSL_SERVERNAME
 *     (file paths / SNI host used when P2P_RAFT_PG_SSL=true)
 *   P2P_RAFT_PG_POOL_MAX (default 4), P2P_RAFT_PG_POOL_IDLE_MS (default 30000),
 *   P2P_RAFT_PG_POOL_ACQUIRE_TIMEOUT_MS (default 5000),
 *   P2P_RAFT_PG_CONNECT_TIMEOUT_MS (default 5000), P2P_RAFT_PG_QUERY_TIMEOUT_MS (default 10000),
 *   P2P_RAFT_PG_QUERY_RETRIES (default 2; connection-class errors only),
 *   P2P_RAFT_PG_RETRY_DELAY_MS (default 50)
 *   P2P_RAFT_ELECTION_TIMEOUT_MS (default 300), P2P_RAFT_HEARTBEAT_INTERVAL_MS (default 100),
 *   P2P_RAFT_TICK_MS (default 25), P2P_RAFT_READ_TIMEOUT_MS (default 2000)
 *   P2P_RAFT_SNAPSHOT_INTERVAL_MS (default 60000; 0 disables periodic snapshots)
 *   P2P_RAFT_PROXY_TO_LEADER (default true), P2P_RAFT_PROXY_MAX_REDIRECTS (default 2)
 *   P2P_RAFT_RPC_RETRIES (default 1), P2P_RAFT_RPC_RETRY_DELAY_MS (default 50),
 *   P2P_RAFT_RPC_MAX_RETRY_DELAY_MS (default 1000; connection errors/HTTP 5xx only)
 *   P2P_RAFT_PROXY_RETRIES (default 1), P2P_RAFT_PROXY_RETRY_DELAY_MS (default 50),
 *   P2P_RAFT_PROXY_MAX_RETRY_DELAY_MS (default 1000; connect errors any method,
 *     request/response errors GET/HEAD only to avoid duplicate writes)
 *   P2P_LEDGER_TLS_CERT/P2P_LEDGER_TLS_KEY/P2P_LEDGER_TLS_CA (file paths; cert+key enable
 *     HTTPS listener and outbound Raft/proxy TLS, CA verifies peers/admin clients)
 *   P2P_LEDGER_TLS_REQUEST_CERT (default false; require client certs for mTLS)
 *   P2P_LEDGER_TLS_REJECT_UNAUTHORIZED (default true; outbound server cert check and
 *     server-side client cert rejection when REQUEST_CERT=true)
 *   P2P_LEDGER_TLS_MIN_VERSION/P2P_LEDGER_TLS_MAX_VERSION (default TLSv1.3 min)
 *   P2P_LEDGER_TLS_SERVERNAME (optional outbound SNI override)
 *   P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS (optional comma-separated SHA-256 hex
 *     allowlist for mTLS client certificates; requires REQUEST_CERT=true)
 *   P2P_LEDGER_LINEARIZABLE_READS (default true in raft mode)
 */
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { LedgerService } from '../src/chain/ledger.js';
import { createLedgerHttpServer } from '../src/chain/ledger-http.js';
import { RaftLedgerReplica } from '../src/chain/raft-ledger.js';
import { FileRaftStorage } from '../src/chain/raft-file.js';
import { PostgresRaftStorage } from '../src/chain/raft-postgres.js';
import { PostgresPool } from '../src/chain/postgres.js';
import { RaftHttpTransport, parseRaftPeerList } from '../src/chain/raft-http.js';
import { hexToBytes } from '../src/chain/bytes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new RangeError(`${name} must be a boolean-like value`);
}

function readInt(name, fallback, { min = 0 } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new RangeError(`${name} must be an integer >= ${min}`);
  return n;
}

function parseSeedHex() {
  const raw = process.env.P2P_LEDGER_SEED || null;
  if (!raw) return null;
  const bytes = hexToBytes(raw);
  if (bytes.length !== 32) throw new RangeError('P2P_LEDGER_SEED must be 32-byte hex');
  return { hex: raw, bytes };
}

function readTlsFilePath(name) {
  const file = process.env[name];
  if (!file) return undefined;
  try {
    return fs.readFileSync(file);
  } catch (err) {
    throw new Error(`${name} cannot be read: ${err && err.message ? err.message : err}`);
  }
}

function buildPgTlsOptions(ssl) {
  const names = ['P2P_RAFT_PG_SSL_CA', 'P2P_RAFT_PG_SSL_CERT', 'P2P_RAFT_PG_SSL_KEY', 'P2P_RAFT_PG_SSL_SERVERNAME'];
  const anySet = names.some((name) => !!process.env[name]);
  if (!ssl) {
    if (anySet) throw new Error('P2P_RAFT_PG_SSL_CA/CERT/KEY/SERVERNAME require P2P_RAFT_PG_SSL=true');
    return null;
  }
  const out = {};
  const ca = readTlsFilePath('P2P_RAFT_PG_SSL_CA');
  const cert = readTlsFilePath('P2P_RAFT_PG_SSL_CERT');
  const key = readTlsFilePath('P2P_RAFT_PG_SSL_KEY');
  if (ca) out.ca = ca;
  if (cert) out.cert = cert;
  if (key) out.key = key;
  if (process.env.P2P_RAFT_PG_SSL_SERVERNAME) out.servername = process.env.P2P_RAFT_PG_SSL_SERVERNAME;
  return Object.keys(out).length > 0 ? out : null;
}

function buildLedgerTlsConfig() {
  const names = [
    'P2P_LEDGER_TLS_CERT', 'P2P_LEDGER_TLS_KEY', 'P2P_LEDGER_TLS_CA',
    'P2P_LEDGER_TLS_REQUEST_CERT', 'P2P_LEDGER_TLS_REJECT_UNAUTHORIZED',
    'P2P_LEDGER_TLS_MIN_VERSION', 'P2P_LEDGER_TLS_MAX_VERSION',
    'P2P_LEDGER_TLS_SERVERNAME', 'P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS',
  ];
  const anySet = names.some((name) => process.env[name] !== undefined && process.env[name] !== '');
  if (!anySet) return null;
  if (!process.env.P2P_LEDGER_TLS_CERT || !process.env.P2P_LEDGER_TLS_KEY) {
    throw new Error('P2P_LEDGER_TLS_CERT and P2P_LEDGER_TLS_KEY are required to enable TLS');
  }
  const cert = readTlsFilePath('P2P_LEDGER_TLS_CERT');
  const key = readTlsFilePath('P2P_LEDGER_TLS_KEY');
  const ca = readTlsFilePath('P2P_LEDGER_TLS_CA');
  const requestCert = readBool('P2P_LEDGER_TLS_REQUEST_CERT', false);
  const rejectUnauthorized = readBool('P2P_LEDGER_TLS_REJECT_UNAUTHORIZED', true);
  const minVersion = process.env.P2P_LEDGER_TLS_MIN_VERSION || 'TLSv1.3';
  const maxVersion = process.env.P2P_LEDGER_TLS_MAX_VERSION || undefined;
  const servername = process.env.P2P_LEDGER_TLS_SERVERNAME || undefined;
  const serverTls = { key, cert, requestCert, rejectUnauthorized, minVersion };
  const outboundTls = { key, cert, rejectUnauthorized, minVersion };
  if (ca) { serverTls.ca = ca; outboundTls.ca = ca; }
  if (maxVersion) { serverTls.maxVersion = maxVersion; outboundTls.maxVersion = maxVersion; }
  if (servername) outboundTls.servername = servername;
  let allowedClientFingerprints = null;
  const rawFp = process.env.P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS || '';
  if (rawFp.trim()) {
    allowedClientFingerprints = rawFp.split(',').map((s) => s.trim()).filter(Boolean);
    if (!allowedClientFingerprints.length) throw new Error('P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS is empty');
    if (!requestCert) throw new Error('P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS requires P2P_LEDGER_TLS_REQUEST_CERT=true');
  }
  return { serverTls, outboundTls, allowedClientFingerprints };
}

function logBanner(payload) {
  console.log(JSON.stringify(payload));
}

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return Boolean(m) && m.slice(1).every((n) => Number(n) <= 255);
}

function assertAdminBindingAllowed({ host, explicitAdminToken, tlsConfig }) {
  if (isLoopbackHost(host) || explicitAdminToken) return;
  const mtls = Boolean(tlsConfig && tlsConfig.serverTls.requestCert && tlsConfig.serverTls.rejectUnauthorized !== false && tlsConfig.serverTls.ca);
  if (mtls) return;
  throw new Error(`refusing to bind non-loopback host '${host}' with a generated ephemeral admin token; set P2P_LEDGER_ADMIN_TOKEN (and share it across Raft nodes for proxied admin writes) or enable mTLS with explicit P2P_LEDGER_TLS_CA`);
}

function adminBannerFields({ adminToken, explicitAdminToken }) {
  if (explicitAdminToken) return { adminTokenSet: true, adminTokenSource: 'env' };
  return {
    adminTokenSet: false,
    adminTokenSource: 'generated-ephemeral',
    adminToken,
    adminTokenNotice: 'ephemeral admin token for this process only; set P2P_LEDGER_ADMIN_TOKEN to pin a persistent token and share it across Raft nodes when proxying admin writes',
  };
}

/**
 * The port actually bound, which differs from the requested one when the caller
 * asked for `0` and let the OS pick. Callers that spawn this CLI have no race-free
 * way to pick a free port themselves, so the banner is the source of truth.
 */
function boundPort(server, requestedPort) {
  const addr = typeof server.address === 'function' ? server.address() : null;
  if (addr && typeof addr === 'object' && Number.isInteger(addr.port)) return addr.port;
  return requestedPort;
}

/**
 * Report a listen failure (typically EADDRINUSE when another process grabbed the
 * port) as one structured line instead of an uncaught exception stack, then exit
 * non-zero. Test harnesses and supervisors match on the `error` code to tell a
 * port collision (safe to relaunch on a fresh port block) from a config error.
 */
function failOnListenError(server, mode) {
  server.once('error', (err) => {
    console.error(JSON.stringify({
      ok: false,
      service: 'pummel-chain-ledger',
      mode,
      error: err && err.code ? err.code : 'LISTEN_ERROR',
      message: String(err && err.message ? err.message : err),
    }));
    process.exit(1);
  });
}

async function startWalMode({ port, host, adminToken, explicitAdminToken, seedHex }) {
  const tlsConfig = buildLedgerTlsConfig();
  assertAdminBindingAllowed({ host, explicitAdminToken, tlsConfig });
  const walPath = process.env.P2P_LEDGER_WAL || path.join(ROOT, 'data', 'ledger.wal.jsonl');
  const ledger = new LedgerService({ walPath, ledgerSeed: seedHex });
  const server = createLedgerHttpServer({
    ledger,
    adminToken,
    tls: tlsConfig ? tlsConfig.serverTls : null,
    allowedClientFingerprints: tlsConfig ? tlsConfig.allowedClientFingerprints : null,
  });
  failOnListenError(server, 'wal');
  server.listen(port, host, () => {
    logBanner({
      ok: true, service: 'pummel-chain-ledger', mode: 'wal', host, port: boundPort(server, port),
      scheme: tlsConfig ? 'https' : 'http',
      tls: Boolean(tlsConfig),
      mtls: Boolean(tlsConfig && tlsConfig.serverTls.requestCert),
      walPath, ...adminBannerFields({ adminToken, explicitAdminToken }),
      ledgerPubkey: ledger.ledgerKey.publicKeyHex,
      events: ledger.events.length,
    });
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function startRaftMode({ port, host, adminToken, explicitAdminToken, seed }) {
  const id = process.env.P2P_RAFT_ID || 'raft-0';
  const advertiseUrl = process.env.P2P_LEDGER_ADVERTISE_URL || null;
  const { ids: peers, urls: peerUrls } = parseRaftPeerList(process.env.P2P_RAFT_PEERS || '', {
    selfId: id, selfUrl: advertiseUrl,
  });
  const tlsConfig = buildLedgerTlsConfig();
  assertAdminBindingAllowed({ host, explicitAdminToken, tlsConfig });
  if (tlsConfig) {
    for (const [peerId, peerUrl] of Object.entries(peerUrls)) {
      if (!peerUrl.startsWith('https://')) throw new Error(`P2P_LEDGER_TLS_CERT/KEY requires https peer URL for ${peerId}`);
    }
    if (advertiseUrl && !advertiseUrl.startsWith('https://')) {
      throw new Error('P2P_LEDGER_TLS_CERT/KEY requires https P2P_LEDGER_ADVERTISE_URL');
    }
  }
  const clusterToken = process.env.P2P_RAFT_CLUSTER_TOKEN || '';
  const pgHost = process.env.P2P_RAFT_PG_HOST || '';
  const storageMode = (process.env.P2P_RAFT_STORAGE || (pgHost ? 'postgres' : 'file')).toLowerCase();
  const dataDir = process.env.P2P_RAFT_DATA_DIR || path.join(ROOT, 'data', 'raft');
  const electionTimeoutMs = readInt('P2P_RAFT_ELECTION_TIMEOUT_MS', 300, { min: 1 });
  const heartbeatIntervalMs = readInt('P2P_RAFT_HEARTBEAT_INTERVAL_MS', 100, { min: 1 });
  const tickMs = readInt('P2P_RAFT_TICK_MS', 25, { min: 1 });
  const readTimeoutMs = readInt('P2P_RAFT_READ_TIMEOUT_MS', 2000, { min: 1 });
  const snapshotIntervalMs = readInt('P2P_RAFT_SNAPSHOT_INTERVAL_MS', 60000, { min: 0 });
  const proxyMaxRedirects = readInt('P2P_RAFT_PROXY_MAX_REDIRECTS', 2, { min: 0 });
  const proxyTimeoutMs = readInt('P2P_RAFT_PROXY_TIMEOUT_MS', 5000, { min: 1 });
  const raftRpcTimeoutMs = readInt('P2P_RAFT_RPC_TIMEOUT_MS', 2000, { min: 1 });
  const rpcRetries = readInt('P2P_RAFT_RPC_RETRIES', 1, { min: 0 });
  const rpcRetryDelayMs = readInt('P2P_RAFT_RPC_RETRY_DELAY_MS', 50, { min: 0 });
  const rpcMaxRetryDelayMs = readInt('P2P_RAFT_RPC_MAX_RETRY_DELAY_MS', 1000, { min: 0 });
  if (rpcMaxRetryDelayMs < rpcRetryDelayMs) throw new RangeError('P2P_RAFT_RPC_MAX_RETRY_DELAY_MS must be >= P2P_RAFT_RPC_RETRY_DELAY_MS');
  const proxyRetries = readInt('P2P_RAFT_PROXY_RETRIES', 1, { min: 0 });
  const proxyRetryDelayMs = readInt('P2P_RAFT_PROXY_RETRY_DELAY_MS', 50, { min: 0 });
  const proxyMaxRetryDelayMs = readInt('P2P_RAFT_PROXY_MAX_RETRY_DELAY_MS', 1000, { min: 0 });
  if (proxyMaxRetryDelayMs < proxyRetryDelayMs) throw new RangeError('P2P_RAFT_PROXY_MAX_RETRY_DELAY_MS must be >= P2P_RAFT_PROXY_RETRY_DELAY_MS');
  const maxRaftBodyBytes = readInt('P2P_RAFT_MAX_BODY_BYTES', 16 * 1024 * 1024, { min: 1024 });
  const linearizableReads = readBool('P2P_LEDGER_LINEARIZABLE_READS', true);
  const proxyToLeader = readBool('P2P_RAFT_PROXY_TO_LEADER', true);

  let storage;
  let pgPool = null;
  let pgPoolMax = null;
  if (storageMode === 'postgres') {
    if (!pgHost) throw new Error('P2P_RAFT_STORAGE=postgres requires P2P_RAFT_PG_HOST');
    const pgSsl = readBool('P2P_RAFT_PG_SSL', false);
    const tlsOptions = buildPgTlsOptions(pgSsl);
    const pgPoolMaxValue = readInt('P2P_RAFT_PG_POOL_MAX', 4, { min: 1 });
    pgPool = new PostgresPool({
      max: pgPoolMaxValue,
      idleTimeoutMs: readInt('P2P_RAFT_PG_POOL_IDLE_MS', 30000, { min: 0 }),
      acquireTimeoutMs: readInt('P2P_RAFT_PG_POOL_ACQUIRE_TIMEOUT_MS', 5000, { min: 1 }),
      host: pgHost,
      port: readInt('P2P_RAFT_PG_PORT', 5432, { min: 1 }),
      user: process.env.P2P_RAFT_PG_USER || 'postgres',
      password: process.env.P2P_RAFT_PG_PASSWORD || '',
      database: process.env.P2P_RAFT_PG_DATABASE || null,
      ssl: pgSsl,
      rejectUnauthorized: readBool('P2P_RAFT_PG_REJECT_UNAUTHORIZED', true),
      tlsOptions,
      connectTimeoutMs: readInt('P2P_RAFT_PG_CONNECT_TIMEOUT_MS', 5000, { min: 1 }),
      queryTimeoutMs: readInt('P2P_RAFT_PG_QUERY_TIMEOUT_MS', 10000, { min: 1 }),
    });
    pgPoolMax = pgPool.max;
    storage = new PostgresRaftStorage({
      replicaId: id,
      namespace: process.env.P2P_RAFT_NAMESPACE || 'pummel_raft',
      client: pgPool,
      queryRetries: readInt('P2P_RAFT_PG_QUERY_RETRIES', 2, { min: 0 }),
      retryDelayMs: readInt('P2P_RAFT_PG_RETRY_DELAY_MS', 50, { min: 0 }),
    });
    try {
      await storage.init();
    } catch (err) {
      try { await pgPool.end({ force: true }); } catch {}
      throw err;
    }
  } else if (storageMode === 'file') {
    const safeId = id.replace(/[^A-Za-z0-9_.-]/g, '_');
    storage = new FileRaftStorage(path.join(dataDir, `${safeId}.json`));
  } else {
    throw new Error(`unsupported P2P_RAFT_STORAGE: ${storageMode}`);
  }

  const needsTransport = peers.length > 1;
  let transport = null;
  if (needsTransport) {
    for (const peerId of peers) {
      if (peerId !== id && !peerUrls[peerId]) throw new Error(`missing peer URL for ${peerId}`);
    }
    transport = new RaftHttpTransport({
      selfId: id,
      peerUrls,
      token: clusterToken,
      timeoutMs: raftRpcTimeoutMs,
      tls: tlsConfig ? tlsConfig.outboundTls : null,
      retries: rpcRetries,
      retryDelayMs: rpcRetryDelayMs,
      maxRetryDelayMs: rpcMaxRetryDelayMs,
    });
  }

  const replica = new RaftLedgerReplica({
    id,
    peers,
    storage,
    send: transport ? (to, message) => transport.send(to, message) : null,
    ledgerSeed: seed ? seed.bytes : null,
    electionTimeoutMs,
    electionJitterMs: electionTimeoutMs,
    heartbeatIntervalMs,
    maxAppendEntries: 128,
    readTimeoutMs,
  });
  await replica.init();
  await replica.start();
  if (peers.length === 1) {
    // Single-node cluster: make leadership immediate so the server is usable on first request.
    await replica.tick(Date.now() + electionTimeoutMs + electionTimeoutMs + 5);
  }

  const server = createLedgerHttpServer({
    ledger: replica,
    adminToken,
    linearizableReads,
    peerUrls,
    proxyToLeader,
    selfId: id,
    proxyTimeoutMs,
    proxyMaxRedirects,
    clusterToken,
    maxRaftBodyBytes,
    tls: tlsConfig ? tlsConfig.serverTls : null,
    outboundTls: tlsConfig ? tlsConfig.outboundTls : null,
    allowedClientFingerprints: tlsConfig ? tlsConfig.allowedClientFingerprints : null,
    proxyRetries,
    proxyRetryDelayMs,
    proxyMaxRetryDelayMs,
  });

  let ticking = false;
  let lastTickError = null;
  const tickTimer = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try { await replica.tick(); } catch (err) { lastTickError = String(err && err.message ? err.message : err); } finally { ticking = false; }
  }, tickMs);
  tickTimer.unref();

  let snapshotTimer = null;
  let snapshotRunning = false;
  let lastSnapshotError = null;
  let snapshotsCreated = 0;
  if (snapshotIntervalMs > 0) {
    snapshotTimer = setInterval(async () => {
      if (snapshotRunning || !replica.raft.stats().initialized) return;
      snapshotRunning = true;
      try {
        const out = await replica.snapshot();
        if (out && out.snapshotCreated) snapshotsCreated += 1;
      } catch (err) {
        lastSnapshotError = String(err && err.message ? err.message : err);
      } finally { snapshotRunning = false; }
    }, snapshotIntervalMs);
    snapshotTimer.unref();
  }

  failOnListenError(server, 'raft');
  server.listen(port, host, () => {
    logBanner({
      ok: true,
      service: 'pummel-chain-ledger',
      mode: 'raft',
      host,
      port: boundPort(server, port),
      scheme: tlsConfig ? 'https' : 'http',
      tls: Boolean(tlsConfig),
      mtls: Boolean(tlsConfig && tlsConfig.serverTls.requestCert),
      tlsMinVersion: tlsConfig ? tlsConfig.serverTls.minVersion : null,
      clientCertAllowlist: tlsConfig && tlsConfig.allowedClientFingerprints ? tlsConfig.allowedClientFingerprints.length : 0,
      rpcRetries,
      proxyRetries,
      ...adminBannerFields({ adminToken, explicitAdminToken }),
      raftId: id,
      peers,
      peerUrls,
      storage: storageMode,
      pgPoolMax,
      pgSchemaVersion: storage.schemaVersion || null,
      role: replica.role,
      leaderId: replica.leaderId,
      ledgerPubkey: replica.ledger.stats().ledgerPubkey,
      events: replica.seq,
      snapshotIntervalMs,
      linearizableReads,
      proxyToLeader,
    });
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(tickTimer);
    if (snapshotTimer) clearInterval(snapshotTimer);
    const finish = async () => {
      try { await replica.close(); } catch {}
      try { if (typeof storage.close === 'function') await storage.close(); } catch {}
      try { if (pgPool) await pgPool.end({ force: true }); } catch {}
      process.exit(0);
    };
    server.close(() => { finish(); });
    setTimeout(() => { finish(); }, 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  void lastTickError;
  void lastSnapshotError;
  void snapshotsCreated;
}

async function main() {
  const mode = String(process.env.P2P_LEDGER_MODE || 'raft').trim().toLowerCase();
  const port = Number(process.env.P2P_LEDGER_PORT || 8790);
  const host = process.env.P2P_LEDGER_HOST || '127.0.0.1';
  const explicitAdminToken = typeof process.env.P2P_LEDGER_ADMIN_TOKEN === 'string' && process.env.P2P_LEDGER_ADMIN_TOKEN.trim().length > 0;
  const adminToken = explicitAdminToken ? process.env.P2P_LEDGER_ADMIN_TOKEN : crypto.randomBytes(24).toString('hex');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('P2P_LEDGER_PORT must be 0..65535');
  const seed = parseSeedHex();
  if (mode === 'wal') {
    await startWalMode({ port, host, adminToken, explicitAdminToken, seedHex: seed ? seed.hex : null });
  } else if (mode === 'raft') {
    await startRaftMode({ port, host, adminToken, explicitAdminToken, seed });
  } else {
    throw new Error(`unsupported P2P_LEDGER_MODE: ${mode}`);
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err && err.code ? err.code : 'ERROR', message: String(err && err.message ? err.message : err) }));
  process.exit(1);
});