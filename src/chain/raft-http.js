/**
 * Cross-node HTTP transport for Raft RPC messages (Node-only).
 *
 * Each replica exposes POST /raft/message on its ledger HTTP server. `RaftHttpTransport`
 * implements the `send(to, message)` callback expected by RaftNode by posting JSON
 * `{from, message}` to the target peer's base URL. Delivery is best-effort: Raft's own
 * retries (heartbeats/AppendEntries conflicts) recover lost messages. An optional shared
 * `token` is sent as `X-Raft-Cluster-Token` for simple peer authentication; this is not
 * TLS. Not part of the browser allowlist.
 */
import { httpRequest } from './ledger-http-client.js';

const RAFT_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function normalizeRaftPeerUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('peer URL must be a non-empty string');
  let parsed;
  try { parsed = new URL(value.trim()); } catch { throw new TypeError(`invalid peer URL: ${value}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`unsupported peer URL protocol: ${parsed.protocol}`);
  }
  if (parsed.search || parsed.hash) throw new TypeError('peer URL must not contain query or hash');
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * Parse a comma-separated peer spec (`id=url,id=url`). A bare `id` is allowed only
 * for the local replica when `selfUrl` is supplied. Empty spec yields a single-node
 * cluster containing `selfId`.
 */
export function parseRaftPeerList(spec, { selfId = null, selfUrl = null } = {}) {
  if (selfId === null && (typeof spec !== 'string' || !spec.trim())) {
    throw new TypeError('selfId or peer spec is required');
  }
  if (selfId !== null && (typeof selfId !== 'string' || !RAFT_ID_RE.test(selfId))) {
    throw new TypeError('selfId must match [A-Za-z0-9_.:-]{1,64}');
  }
  const normalizedSelfUrl = selfUrl ? normalizeRaftPeerUrl(selfUrl) : null;
  const entries = typeof spec === 'string' ? spec.split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (!entries.length) {
    if (!selfId) throw new TypeError('selfId is required for single-node peer list');
    const urls = normalizedSelfUrl ? { [selfId]: normalizedSelfUrl } : {};
    return { ids: [selfId], urls };
  }
  const ids = [];
  const urls = {};
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    let id;
    let rawUrl;
    if (eq < 0) {
      id = entry;
      rawUrl = id === selfId ? normalizedSelfUrl : null;
      if (!rawUrl) throw new TypeError(`peer ${id} is missing a URL (use id=http://host:port)`);
    } else {
      id = entry.slice(0, eq).trim();
      rawUrl = entry.slice(eq + 1).trim();
      if (!id || !RAFT_ID_RE.test(id)) throw new TypeError(`invalid peer id: ${id}`);
      if (!rawUrl) throw new TypeError(`peer ${id} is missing a URL`);
    }
    if (Object.prototype.hasOwnProperty.call(urls, id)) throw new RangeError(`duplicate peer id: ${id}`);
    ids.push(id);
    urls[id] = normalizeRaftPeerUrl(rawUrl);
  }
  if (selfId && !ids.includes(selfId)) throw new RangeError('peer list must include selfId');
  return { ids, urls };
}

export class RaftHttpTransport {
  constructor({
    selfId,
    peerUrls = {},
    token = '',
    timeoutMs = 2000,
    maxResponseBytes = 1024 * 1024,
  } = {}) {
    if (typeof selfId !== 'string' || !RAFT_ID_RE.test(selfId)) {
      throw new TypeError('selfId must match [A-Za-z0-9_.:-]{1,64}');
    }
    if (!peerUrls || typeof peerUrls !== 'object' || Array.isArray(peerUrls)) {
      throw new TypeError('peerUrls must be an object map');
    }
    this.selfId = selfId;
    this.peerUrls = {};
    for (const [id, url] of Object.entries(peerUrls)) {
      if (typeof id !== 'string' || !RAFT_ID_RE.test(id)) throw new TypeError(`invalid peer id: ${id}`);
      this.peerUrls[id] = normalizeRaftPeerUrl(url);
    }
    if (typeof token !== 'string') throw new TypeError('token must be a string');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be > 0');
    if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1) throw new RangeError('maxResponseBytes must be an integer >= 1');
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    this.sent = 0;
    this.failures = 0;
    this.lastError = null;
    this.send = this.send.bind(this);
  }

  async send(to, message) {
    const base = this.peerUrls[to];
    if (!base) {
      this.failures += 1;
      this.lastError = `no peer URL for ${to}`;
      const err = new Error(this.lastError);
      err.code = 'NO_PEER_URL';
      throw err;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.failures += 1;
      this.lastError = 'message must be an object';
      const err = new Error(this.lastError);
      err.code = 'BAD_MESSAGE';
      throw err;
    }
    const headers = { 'Content-Type': 'application/json' };
    if (this.token) headers['X-Raft-Cluster-Token'] = this.token;
    this.sent += 1;
    try {
      const res = await httpRequest(`${base}/raft/message`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ from: this.selfId, message }),
        timeoutMs: this.timeoutMs,
        maxResponseBytes: this.maxResponseBytes,
      });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`raft RPC to ${to} failed with HTTP ${res.status}`);
      }
      return res.status;
    } catch (err) {
      this.failures += 1;
      this.lastError = String(err && err.message ? err.message : err);
      throw err;
    }
  }

  stats() {
    return {
      selfId: this.selfId,
      peers: Object.keys(this.peerUrls),
      sent: this.sent,
      failures: this.failures,
      lastError: this.lastError,
    };
  }
}