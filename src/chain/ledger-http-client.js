/**
 * Zero-dependency Node HTTP helper + ledger HTTP client with automatic leader redirect.
 *
 * `httpRequest` performs one HTTP(S) request with timeout/response-size limits.
 * `LedgerHttpClient` retries idempotently against the leader advertised by a 421
 * response (`X-Raft-Leader-Url`, `error.leaderUrl`, or a caller-supplied peerUrls
 * map) and follows standard 307/308 Location redirects with a bounded hop count
 * and loop detection. Node-only; not part of the browser allowlist.
 */
import http from 'node:http';
import https from 'node:https';

export const DEFAULT_HTTP_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;

export function normalizeHttpBaseUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('baseUrl must be a non-empty string');
  let parsed;
  try { parsed = new URL(value.trim()); } catch { throw new TypeError(`invalid URL: ${value}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.search || parsed.hash) throw new TypeError('baseUrl must not contain query or hash');
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function httpRequest(url, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_HTTP_RESPONSE_BYTES,
} = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch { reject(new TypeError(`invalid URL: ${url}`)); return; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new TypeError(`unsupported URL protocol: ${parsed.protocol}`));
      return;
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      reject(new RangeError('timeoutMs must be > 0'));
      return;
    }
    if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1) {
      reject(new RangeError('maxResponseBytes must be an integer >= 1'));
      return;
    }
    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : String(body), 'utf8');
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
        reqHeaders['Content-Length'] = String(payload.length);
      }
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    let req;
    try {
      req = transport.request(parsed, { method: String(method || 'GET').toUpperCase(), headers: reqHeaders }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxResponseBytes) {
            finish(reject, new RangeError(`response exceeds ${maxResponseBytes} bytes`));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish(resolve, { status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on('error', (err) => finish(reject, err));
      });
    } catch (err) {
      reject(err);
      return;
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`request timeout after ${timeoutMs}ms`));
    });
    req.on('error', (err) => finish(reject, err));
    if (payload) req.write(payload);
    req.end();
  });
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function normalizePeerUrls(peerUrls) {
  if (peerUrls === null || peerUrls === undefined) return {};
  if (typeof peerUrls !== 'object' || Array.isArray(peerUrls)) throw new TypeError('peerUrls must be an object map');
  const out = {};
  for (const [id, url] of Object.entries(peerUrls)) {
    if (typeof id !== 'string' || !id) throw new TypeError('peerUrls keys must be non-empty strings');
    out[id] = normalizeHttpBaseUrl(url);
  }
  return out;
}

export class LedgerHttpClient {
  constructor({
    baseUrl,
    peerUrls = {},
    adminToken = '',
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    maxRedirects = 3,
    maxResponseBytes = DEFAULT_MAX_HTTP_RESPONSE_BYTES,
  } = {}) {
    this.baseUrl = normalizeHttpBaseUrl(baseUrl);
    this.peerUrls = normalizePeerUrls(peerUrls);
    if (typeof adminToken !== 'string') throw new TypeError('adminToken must be a string');
    this.adminToken = adminToken;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be > 0');
    if (!Number.isInteger(maxRedirects) || maxRedirects < 0) throw new RangeError('maxRedirects must be an integer >= 0');
    if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1) throw new RangeError('maxResponseBytes must be an integer >= 1');
    this.timeoutMs = timeoutMs;
    this.maxRedirects = maxRedirects;
    this.maxResponseBytes = maxResponseBytes;
  }

  _join(base, path) {
    if (/^https?:\/\//i.test(path)) return path;
    const suffix = path.startsWith('/') ? path : `/${path}`;
    return `${base.replace(/\/+$/, '')}${suffix}`;
  }

  /**
   * Send a request, following bounded leader hints/redirects. Returns the final
   * response with parsed JSON (when possible), redirect count and final URL.
   */
  async request(method, requestPath, { body = null, json, headers = {} } = {}) {
    const httpMethod = String(method || 'GET').toUpperCase();
    const reqHeaders = { ...headers };
    let payload = null;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      if (!hasHeader(reqHeaders, 'content-type')) reqHeaders['Content-Type'] = 'application/json';
    } else if (body !== null && body !== undefined) {
      payload = Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body);
    }
    if (this.adminToken && !hasHeader(reqHeaders, 'x-ledger-admin-token')) {
      reqHeaders['X-Ledger-Admin-Token'] = this.adminToken;
    }
    let currentUrl = this._join(this.baseUrl, requestPath);
    const visited = new Set([currentUrl]);
    let redirects = 0;
    let knownLeaderId = null;
    for (;;) {
      const res = await httpRequest(currentUrl, {
        method: httpMethod, headers: reqHeaders, body: payload,
        timeoutMs: this.timeoutMs, maxResponseBytes: this.maxResponseBytes,
      });
      const text = res.body.toString('utf8');
      let parsed = null;
      if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
      const leaderId = res.headers['x-raft-leader'] || (parsed && parsed.error && parsed.error.leaderId) || null;
      if (leaderId) knownLeaderId = leaderId;
      const headerLeaderUrl = res.headers['x-raft-leader-url'] || (parsed && parsed.error && parsed.error.leaderUrl) || null;
      const leaderUrl = headerLeaderUrl || (leaderId ? this.peerUrls[leaderId] : null);
      let nextUrl = null;
      if (res.status === 421 && leaderUrl) {
        try {
          const parsedCurrent = new URL(currentUrl);
          const base = normalizeHttpBaseUrl(String(leaderUrl));
          nextUrl = this._join(base, parsedCurrent.pathname + parsedCurrent.search);
        } catch { nextUrl = null; }
      } else if ((res.status === 307 || res.status === 308) && res.headers.location) {
        try { nextUrl = new URL(String(res.headers.location), currentUrl).toString(); } catch { nextUrl = null; }
      }
      if (nextUrl && redirects < this.maxRedirects) {
        const normalized = new URL(nextUrl).toString();
        if (!visited.has(normalized)) {
          visited.add(normalized);
          redirects += 1;
          currentUrl = normalized;
          continue;
        }
      }
      return { status: res.status, headers: res.headers, text, json: parsed, body: text, url: currentUrl, redirects, leaderId: knownLeaderId || leaderId };
    }
  }

  get(requestPath, opts = {}) { return this.request('GET', requestPath, opts); }
  post(requestPath, opts = {}) { return this.request('POST', requestPath, opts); }
}

export function createLedgerHttpClient(options = {}) {
  return new LedgerHttpClient(options);
}