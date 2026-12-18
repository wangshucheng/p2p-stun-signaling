/**
 * Minimal zero-dependency HTTP front for LedgerService (single-instance + WAL deployment).
 * JSON only. Admin endpoints require X-Ledger-Admin-Token.
 */
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { bytesToHex, hexToBytes } from './bytes.js';
import { LedgerError } from './ledger.js';
import { RaftError } from './raft.js';
import {
  httpRequestWithRetry, normalizeHttpBaseUrl, normalizeRetryOptions, normalizeTlsClientOptions,
} from './ledger-http-client.js';
import { createRaftSnapshotBackup } from './raft-backup.js';

const MAX_BODY = 1024 * 1024;
const DEFAULT_MAX_RAFT_BODY = 16 * 1024 * 1024;
const DEFAULT_PROXY_REDIRECT_LIMIT = 2;
const TLS_SERVER_KEYS = new Set(['key', 'cert', 'ca', 'requestCert', 'rejectUnauthorized', 'minVersion', 'maxVersion', 'passphrase']);
const TLS_VERSION_ORDER = new Map([['TLSv1.2', 0], ['TLSv1.3', 1]]);
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;

function isPemArg(value) {
  if (typeof value === 'string') return value.length > 0;
  if (Buffer.isBuffer(value)) return value.length > 0;
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((item) => (typeof item === 'string' && item.length > 0) || (Buffer.isBuffer(item) && item.length > 0));
  }
  return false;
}

function normalizeServerTlsOptions(tls) {
  if (tls === null || tls === undefined) return null;
  if (typeof tls !== 'object' || Array.isArray(tls)) throw new TypeError('tls options must be an object');
  for (const key of Object.keys(tls)) {
    if (!TLS_SERVER_KEYS.has(key)) throw new TypeError(`unsupported server tls option: ${key}`);
  }
  if (!isPemArg(tls.key)) throw new TypeError('server tls.key is required');
  if (!isPemArg(tls.cert)) throw new TypeError('server tls.cert is required');
  const out = { key: tls.key, cert: tls.cert };
  if (tls.ca !== undefined) {
    if (!isPemArg(tls.ca)) throw new TypeError('server tls.ca must be a non-empty string, Buffer, or array');
    out.ca = tls.ca;
  }
  if (tls.passphrase !== undefined) {
    if (typeof tls.passphrase !== 'string') throw new TypeError('server tls.passphrase must be a string');
    out.passphrase = tls.passphrase;
  }
  if (tls.requestCert !== undefined) {
    if (typeof tls.requestCert !== 'boolean') throw new TypeError('server tls.requestCert must be boolean');
    out.requestCert = tls.requestCert;
  } else {
    out.requestCert = false;
  }
  if (tls.rejectUnauthorized !== undefined) {
    if (typeof tls.rejectUnauthorized !== 'boolean') throw new TypeError('server tls.rejectUnauthorized must be boolean');
    out.rejectUnauthorized = tls.rejectUnauthorized;
  } else {
    out.rejectUnauthorized = true;
  }
  const minVersion = tls.minVersion === undefined ? 'TLSv1.3' : tls.minVersion;
  if (!TLS_VERSION_ORDER.has(minVersion)) throw new TypeError('server tls.minVersion must be TLSv1.2 or TLSv1.3');
  out.minVersion = minVersion;
  if (tls.maxVersion !== undefined) {
    if (!TLS_VERSION_ORDER.has(tls.maxVersion)) throw new TypeError('server tls.maxVersion must be TLSv1.2 or TLSv1.3');
    if (TLS_VERSION_ORDER.get(minVersion) > TLS_VERSION_ORDER.get(tls.maxVersion)) {
      throw new RangeError('server tls.minVersion must be <= tls.maxVersion');
    }
    out.maxVersion = tls.maxVersion;
  }
  return out;
}

function normalizeFingerprintSet(value) {
  if (value === null || value === undefined) return null;
  let entries;
  if (Array.isArray(value)) entries = value;
  else if (value instanceof Set) entries = [...value];
  else throw new TypeError('allowedClientFingerprints must be an array or Set of SHA-256 fingerprints');
  if (!entries.length) throw new RangeError('allowedClientFingerprints must not be empty');
  const out = new Set();
  for (const raw of entries) {
    if (typeof raw !== 'string') throw new TypeError('client fingerprint must be a SHA-256 hex string');
    const fp = raw.replace(/:/g, '').trim().toLowerCase();
    if (!FINGERPRINT_RE.test(fp)) throw new TypeError(`invalid SHA-256 fingerprint: ${raw}`);
    out.add(fp);
  }
  return out;
}

function peerCertificateFingerprint(req) {
  const socket = req && req.socket;
  if (!socket || typeof socket.getPeerCertificate !== 'function') return null;
  let cert;
  try { cert = socket.getPeerCertificate(); } catch { cert = null; }
  if (!cert || !Buffer.isBuffer(cert.raw) || !cert.raw.length) return null;
  return crypto.createHash('sha256').update(cert.raw).digest('hex');
}

function secureTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readRawBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new LedgerError('BODY_TOO_LARGE', 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(chunks.length ? Buffer.concat(chunks).toString('utf8') : ''));
    req.on('error', reject);
  });
}

function parseJsonBody(rawText) {
  if (!rawText) return {};
  try {
    const obj = JSON.parse(rawText);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new LedgerError('BAD_REQUEST', 'JSON object expected');
    }
    return obj;
  } catch (err) {
    if (err instanceof LedgerError) throw err;
    throw new LedgerError('BAD_REQUEST', 'invalid JSON');
  }
}

function normalizePeerUrlMap(peerUrls) {
  if (peerUrls === null || peerUrls === undefined) return {};
  if (typeof peerUrls !== 'object' || Array.isArray(peerUrls)) throw new TypeError('peerUrls must be an object map');
  const out = {};
  for (const [id, url] of Object.entries(peerUrls)) {
    if (typeof id !== 'string' || !id) throw new TypeError('peerUrls keys must be non-empty strings');
    out[id] = normalizeHttpBaseUrl(url);
  }
  return out;
}

function feeRecordFromBody(body) {
  const rec = body.feeRecord || body;
  const bytes = rec.bytes ? (typeof rec.bytes === 'string' ? hexToBytes(rec.bytes) : new Uint8Array(rec.bytes)) : null;
  return {
    pubkey: rec.pubkey || null,
    kind: Number(rec.kind),
    amount: rec.amount,
    nonce: Number(rec.nonce),
    sig: rec.sig ? (typeof rec.sig === 'string' ? hexToBytes(rec.sig) : new Uint8Array(rec.sig)) : null,
    bytes,
  };
}

async function proxyToLeaderRequest({
  initialBaseUrl, method, pathWithQuery, rawBody, incomingHeaders,
  timeoutMs, hopsUsed, maxRedirects, peerUrls, maxResponseBytes,
  tls, retries, retryDelayMs, maxRetryDelayMs,
}) {
  let baseUrl = normalizeHttpBaseUrl(initialBaseUrl);
  let hop = hopsUsed;
  const seen = new Set();
  for (;;) {
    if (hop >= maxRedirects) return null;
    const suffix = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;
    const targetUrl = `${baseUrl.replace(/\/+$/, '')}${suffix}`;
    if (seen.has(targetUrl)) return null;
    seen.add(targetUrl);
    const fwdHeaders = { 'X-Raft-Proxy-Hop': String(hop + 1) };
    if (incomingHeaders['content-type']) fwdHeaders['Content-Type'] = incomingHeaders['content-type'];
    if (incomingHeaders['x-ledger-admin-token']) fwdHeaders['X-Ledger-Admin-Token'] = incomingHeaders['x-ledger-admin-token'];
    const out = await httpRequestWithRetry(targetUrl, {
      method,
      headers: fwdHeaders,
      body: rawBody && rawBody.length ? rawBody : null,
      timeoutMs,
      maxResponseBytes,
      tls,
    }, { retries, retryDelayMs, maxRetryDelayMs });
    const res = out.res;
    if (res.status === 421) {
      const text = res.body.toString('utf8');
      let parsed = null;
      if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
      const leaderId = res.headers['x-raft-leader'] || (parsed && parsed.error && parsed.error.leaderId) || null;
      const hint = res.headers['x-raft-leader-url'] || (parsed && parsed.error && parsed.error.leaderUrl)
        || (leaderId ? peerUrls[leaderId] : null);
      if (hint && hop + 1 < maxRedirects) {
        let nextBase = null;
        try { nextBase = normalizeHttpBaseUrl(String(hint)); } catch { nextBase = null; }
        const downgrade = Boolean(nextBase) && !nextBase.startsWith('https://')
          && (Boolean(tls) || baseUrl.startsWith('https://'));
        if (nextBase && !downgrade && nextBase !== baseUrl) {
          baseUrl = nextBase;
          hop += 1;
          continue;
        }
      }
    }
    return { status: res.status, headers: res.headers, body: res.body, hops: hop + 1, attempts: out.attempts };
  }
}

function relayProxyResponse(res, result, selfId) {
  const passthrough = {
    'content-type': 'Content-Type',
    'cache-control': 'Cache-Control',
    'x-raft-leader': 'X-Raft-Leader',
    'x-raft-leader-url': 'X-Raft-Leader-Url',
  };
  for (const [from, to] of Object.entries(passthrough)) {
    if (result.headers[from]) res.setHeader(to, result.headers[from]);
  }
  if (selfId) res.setHeader('X-Raft-Proxied-By', selfId);
  res.setHeader('X-Raft-Proxy-Hop', String(result.hops));
  res.writeHead(result.status);
  res.end(result.body);
}

export function createLedgerHttpServer({
  ledger,
  adminToken = '',
  linearizableReads = false,
  peerUrls = null,
  proxyToLeader = true,
  selfId = null,
  proxyTimeoutMs = 5000,
  proxyMaxRedirects = DEFAULT_PROXY_REDIRECT_LIMIT,
  clusterToken = '',
  maxRaftBodyBytes = DEFAULT_MAX_RAFT_BODY,
  tls = null,
  outboundTls = null,
  allowedClientFingerprints = null,
  proxyRetries = 0,
  proxyRetryDelayMs = 50,
  proxyMaxRetryDelayMs = 1000,
} = {}) {
  if (!ledger) throw new Error('ledger required');
  if (typeof linearizableReads !== 'boolean') throw new TypeError('linearizableReads must be boolean');
  if (typeof proxyToLeader !== 'boolean') throw new TypeError('proxyToLeader must be boolean');
  if (selfId !== null && (typeof selfId !== 'string' || !selfId)) throw new TypeError('selfId must be a non-empty string or null');
  if (!Number.isFinite(proxyTimeoutMs) || proxyTimeoutMs <= 0) throw new RangeError('proxyTimeoutMs must be > 0');
  if (!Number.isInteger(proxyMaxRedirects) || proxyMaxRedirects < 0) throw new RangeError('proxyMaxRedirects must be an integer >= 0');
  if (typeof clusterToken !== 'string') throw new TypeError('clusterToken must be a string');
  if (!Number.isInteger(maxRaftBodyBytes) || maxRaftBodyBytes < 1) throw new RangeError('maxRaftBodyBytes must be an integer >= 1');
  if (typeof adminToken !== 'string') throw new TypeError('adminToken must be a string');
  const serverTls = normalizeServerTlsOptions(tls);
  const allowedClientFingerprintSet = normalizeFingerprintSet(allowedClientFingerprints);
  if (allowedClientFingerprintSet && (!serverTls || !serverTls.requestCert)) {
    throw new TypeError('allowedClientFingerprints requires server tls with requestCert=true');
  }
  let clientTls = normalizeTlsClientOptions(outboundTls);
  if (!clientTls && serverTls) {
    const derived = {
      key: serverTls.key, cert: serverTls.cert, minVersion: serverTls.minVersion, rejectUnauthorized: true,
    };
    if (serverTls.ca !== undefined) derived.ca = serverTls.ca;
    if (serverTls.maxVersion !== undefined) derived.maxVersion = serverTls.maxVersion;
    if (serverTls.passphrase !== undefined) derived.passphrase = serverTls.passphrase;
    clientTls = normalizeTlsClientOptions(derived);
  }
  const proxyRetry = normalizeRetryOptions({
    retries: proxyRetries, retryDelayMs: proxyRetryDelayMs, maxRetryDelayMs: proxyMaxRetryDelayMs,
  });
  const normalizedPeerUrls = normalizePeerUrlMap(peerUrls);
  if ((serverTls || clientTls) && Object.values(normalizedPeerUrls).some((url) => !url.startsWith('https://'))) {
    throw new TypeError('tls requires https peerUrls');
  }
  const useLinearizableReads = linearizableReads && typeof ledger.linearizableRead === 'function';
  const readLedger = (method, args) => {
    if (useLinearizableReads) return ledger.linearizableRead(method, args);
    return ledger[method](...args);
  };
  const handler = async (req, res) => {
    let rawBody = null;
    try {
      if (allowedClientFingerprintSet) {
        const fp = peerCertificateFingerprint(req);
        const authorized = Boolean(req.socket && /** @type {any} */ (req.socket).authorized === true);
        if (!authorized || !fp || !allowedClientFingerprintSet.has(fp)) {
          sendJson(res, 403, { ok: false, error: { code: 'CLIENT_CERT_FORBIDDEN', message: 'allowed client certificate required' } });
          return;
        }
      }
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method || 'GET';
      const isRaftRpc = method === 'POST' && path === '/raft/message';
      if (method !== 'GET' && method !== 'HEAD') {
        rawBody = await readRawBody(req, isRaftRpc ? maxRaftBodyBytes : MAX_BODY);
      }
      const readJson = () => parseJsonBody(rawBody || '');

      if (isRaftRpc) {
        if (clusterToken && !secureTokenEqual(String(req.headers['x-raft-cluster-token'] || ''), clusterToken)) {
          sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'cluster token required' } });
          return;
        }
        if (typeof ledger.handleMessage !== 'function') {
          sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'raft RPC not enabled' } });
          return;
        }
        const body = readJson();
        const from = body.from;
        const message = body.message;
        if (typeof from !== 'string' || !from || !message || typeof message !== 'object' || Array.isArray(message)) {
          sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: 'from and message are required' } });
          return;
        }
        await ledger.handleMessage(from, message);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && path === '/health') {
        sendJson(res, 200, { ok: true, service: 'pummel-chain-ledger', ...ledger.stats() });
        return;
      }
      const adminCheck = () => {
        if (!adminToken) return true;
        return secureTokenEqual(String(req.headers['x-ledger-admin-token'] || ''), adminToken);
      };
      if (method === 'POST' && (path === '/raft/snapshot' || path === '/raft/backup')) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        if (typeof ledger.snapshot !== 'function' || !ledger.raft) {
          sendJson(res, 400, { ok: false, error: { code: 'NOT_RAFT', message: 'ledger is not a Raft replica' } });
          return;
        }
        if (!ledger.isLeader) {
          throw new RaftError('NOT_LEADER', `not leader (leaderId=${ledger.leaderId})`, { leaderId: ledger.leaderId });
        }
        if (path === '/raft/snapshot') {
          const out = await ledger.snapshot();
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
        const body = readJson();
        const backup = await createRaftSnapshotBackup({ replica: ledger, createdAt: body.createdAt || null });
        sendJson(res, 200, { ok: true, backup });
        return;
      }
      if (method === 'POST' && path === '/accounts') {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const account = await ledger.createAccount(body.pubkey, {
          balance: body.balance || 0,
          staked: body.staked || 0,
          reputation: body.reputation || 0,
        });
        sendJson(res, 201, { ok: true, account: { ...account, balance: account.balance.toString(), staked: account.staked.toString() } });
        return;
      }
      const mAccount = path.match(/^\/accounts\/([0-9a-fA-F]{64})$/);
      if (method === 'GET' && mAccount) {
        const account = await readLedger('getAccount', [mAccount[1]]);
        if (!account) { sendJson(res, 404, { ok: false, error: { code: 'NO_ACCOUNT', message: 'not found' } }); return; }
        sendJson(res, 200, { ok: true, account: { ...account, balance: account.balance.toString(), staked: account.staked.toString() } });
        return;
      }
      if (method === 'POST' && path === '/sessions') {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const out = await ledger.requestSession({
          hostPubkey: body.hostPubkey, rulesHash: body.rulesHash,
          rewardBudget: body.rewardBudget || 0, feeCreate: body.feeCreate ?? 10, feeJoin: body.feeJoin ?? 5,
          escrowRef: body.escrowRef || '',
        });
        sendJson(res, 201, out);
        return;
      }
      const mSession = path.match(/^\/sessions\/([0-9a-fA-F]{32})$/);
      if (method === 'GET' && mSession) {
        const s = await readLedger('getSession', [mSession[1]]);
        if (!s) { sendJson(res, 404, { ok: false, error: { code: 'NO_SESSION', message: 'not found' } }); return; }
        sendJson(res, 200, { ok: true, session: s });
        return;
      }
      const mActivate = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/activate$/);
      if (method === 'POST' && mActivate) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const players = (body.players || []).map((p) => ({
          playerId: Number(p.playerId), pubkey: p.pubkey, feeRecord: feeRecordFromBody(p),
        }));
        const out = await ledger.activateSession(mActivate[1], {
          players, miners: body.miners, params: body.params || null,
          genesisHash: body.genesisHash || null, initialStateRoot: body.initialStateRoot || null,
        });
        sendJson(res, 200, out);
        return;
      }
      const mViolation = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/violations$/);
      if (method === 'POST' && mViolation) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const out = await ledger.markPlayerViolation(mViolation[1], {
          playerId: body.playerId, kind: body.kind, epoch: body.epoch ?? null, evidence: body.evidence ?? null,
        });
        sendJson(res, 200, out);
        return;
      }
      const mBind = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/bind-genesis$/);
      if (method === 'POST' && mBind) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const out = await ledger.bindGenesis(mBind[1], { genesisHash: body.genesisHash, initialStateRoot: body.initialStateRoot });
        sendJson(res, 200, out);
        return;
      }
      const mCancel = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/cancel$/);
      if (method === 'POST' && mCancel) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const out = await ledger.cancelSession(mCancel[1], { reason: body.reason, nowMs: body.nowMs });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && path === '/maintenance/expire-sessions') {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const out = await ledger.expireSessions({
          nowMs: body.nowMs, pendingTtlMs: body.pendingTtlMs, activeTtlMs: body.activeTtlMs,
        });
        sendJson(res, 200, out);
        return;
      }
      const mArb = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration$/);
      if (method === 'GET' && mArb) {
        const session = await readLedger('getSession', [mArb[1]]);
        if (!session) { sendJson(res, 404, { ok: false, error: { code: 'NO_SESSION', message: 'not found' } }); return; }
        const arbitration = await readLedger('getArbitration', [mArb[1]]);
        if (!arbitration) { sendJson(res, 404, { ok: false, error: { code: 'NO_ARBITRATION', message: 'not found' } }); return; }
        sendJson(res, 200, { ok: true, arbitration });
        return;
      }
      const mArbOpen = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration\/open$/);
      if (method === 'POST' && mArbOpen) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const out = await ledger.openArbitration(mArbOpen[1], { reason: body.reason, nowMs: body.nowMs });
        sendJson(res, 200, out);
        return;
      }
      const mArbPropose = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration\/propose$/);
      if (method === 'POST' && mArbPropose) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const out = await ledger.proposeArbitration(mArbPropose[1], {
          allocations: body.allocations, resolution: body.resolution,
          timelockMs: body.timelockMs, nowMs: body.nowMs,
        });
        sendJson(res, 200, out);
        return;
      }
      const mArbFinalize = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration\/finalize$/);
      if (method === 'POST' && mArbFinalize) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const out = await ledger.finalizeArbitration(mArbFinalize[1], { nowMs: body.nowMs });
        sendJson(res, 200, out);
        return;
      }
      const mArbCancel = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration\/cancel$/);
      if (method === 'POST' && mArbCancel) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const out = await ledger.cancelArbitration(mArbCancel[1], { reason: body.reason, nowMs: body.nowMs });
        sendJson(res, 200, out);
        return;
      }
      const mSettle = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/settle$/);
      if (method === 'POST' && mSettle) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = readJson();
        const endBlock = typeof body.endBlock === 'string' ? hexToBytes(body.endBlock) : body.endBlock;
        const out = await ledger.settleSession(mSettle[1], { endBlock, rewards: body.rewards || [], headers: body.headers || [] });
        sendJson(res, 200, out);
        return;
      }
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'unknown route' } });
    } catch (err) {
      const code = err && err.code ? err.code : 'INTERNAL_ERROR';
      if (code === 'NOT_LEADER' && proxyToLeader && err.leaderId) {
        const leaderId = err.leaderId;
        const targetBase = normalizedPeerUrls[leaderId] || null;
        const incomingHop = Number(req.headers['x-raft-proxy-hop']) || 0;
        if (targetBase && leaderId !== selfId
          && incomingHop < proxyMaxRedirects && (req.method || 'GET') && ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes((req.method || 'GET').toUpperCase())) {
          try {
            const proxied = await proxyToLeaderRequest({
              initialBaseUrl: targetBase,
              method: (req.method || 'GET').toUpperCase(),
              pathWithQuery: req.url || '/',
              rawBody,
              incomingHeaders: req.headers,
              timeoutMs: proxyTimeoutMs,
              hopsUsed: incomingHop,
              maxRedirects: proxyMaxRedirects,
              peerUrls: normalizedPeerUrls,
              maxResponseBytes: maxRaftBodyBytes,
              tls: clientTls,
              retries: proxyRetry.retries,
              retryDelayMs: proxyRetry.retryDelayMs,
              maxRetryDelayMs: proxyRetry.maxRetryDelayMs,
            });
            if (proxied) {
              relayProxyResponse(res, proxied, selfId);
              return;
            }
          } catch (proxyErr) {
            sendJson(res, 502, {
              ok: false,
              error: {
                code: 'LEADER_PROXY_FAILED',
                message: String(proxyErr && proxyErr.message ? proxyErr.message : proxyErr),
                attempts: Number(proxyErr && proxyErr.attempts) || 1,
              },
            });
            return;
          }
        }
      }
      const status = ['BAD_REQUEST', 'BAD_AMOUNT', 'BAD_FIELD', 'BAD_FEE_RECORD', 'BAD_FEE_SIG', 'BAD_PLAYERS', 'BAD_MINERS', 'BAD_PUBKEY', 'BAD_VIOLATION', 'BAD_ALLOCATION', 'BAD_END_BLOCK_SIGS', 'BAD_RESULT', 'FEES_MISMATCH', 'REWARDS_ROOT_MISMATCH', 'INSUFFICIENT_ESCROW', 'CHAIN_DISCONTINUITY', 'BAD_HEADER', 'BAD_HEADER_SIG', 'GENESIS_NOT_BOUND', 'BAD_HOST', 'SESSION_MISMATCH'].includes(code) ? 400
        : (code === 'BODY_TOO_LARGE' ? 413
          : (code === 'NO_SESSION' || code === 'NO_ACCOUNT' || code === 'NO_ARBITRATION' ? 404
            : (code === 'ALREADY_SETTLED' || code === 'BAD_STATUS' || code === 'ACCOUNT_EXISTS'
              || code === 'NOT_AUDIT_FROZEN' || code === 'ARBITRATION_PROPOSED'
              || code === 'TIMELOCK_ACTIVE' || code === 'ALREADY_FINALIZED' ? 409
              : (code === 'INSUFFICIENT_BALANCE' || code === 'INSUFFICIENT_STAKE' ? 402
                : (code === 'NOT_LEADER' ? 421
                  : (code === 'NOT_READY' || code === 'CLOSED' ? 503
                    : (code === 'READ_TIMEOUT' ? 504 : 500)))))));
      if (status === 500 && !err.code) console.error('[ledger-http]', err);
      const errorBody = { code, message: String(err && err.message ? err.message : err) };
      if (err && code === 'NOT_LEADER' && err.leaderId) {
        res.setHeader('X-Raft-Leader', String(err.leaderId));
        errorBody.leaderId = err.leaderId;
        const leaderUrl = normalizedPeerUrls[err.leaderId];
        if (leaderUrl && typeof leaderUrl === 'string') {
          res.setHeader('X-Raft-Leader-Url', leaderUrl);
          errorBody.leaderUrl = leaderUrl;
        }
      }
      sendJson(res, status, { ok: false, error: errorBody });
    }
  };
  return serverTls ? https.createServer(serverTls, handler) : http.createServer(handler);
}

export function normalizePubkeyHex(pubkey) {
  return pubkey instanceof Uint8Array ? bytesToHex(pubkey) : String(pubkey).toLowerCase();
}