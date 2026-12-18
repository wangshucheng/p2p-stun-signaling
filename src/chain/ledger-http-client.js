/**
 * Zero-dependency Node HTTP helper + ledger HTTP client with automatic leader redirect.
 *
 * `httpRequest` performs one HTTP(S) request with timeout/response-size limits and
 * optional TLS client options (`ca`/`cert`/`key`/`servername`/`rejectUnauthorized`/
 * `minVersion`/`maxVersion`/`checkServerIdentity`/`passphrase`). TLS defaults to a
 * minimum of TLSv1.3 and requires HTTPS URLs when supplied.
 * `httpRequestWithRetry` adds bounded retries: connection-phase errors are retried
 * for any method (nothing was sent yet), while request/response-phase errors are
 * retried only for idempotent methods (GET/HEAD by default) to avoid duplicate
 * non-idempotent writes. TLS certificate/auth failures and oversized responses are
 * never retried.
 * `LedgerHttpClient` retries idempotently against the leader advertised by a 421
 * response (`X-Raft-Leader-Url`, `error.leaderUrl`, or a caller-supplied peerUrls
 * map) and follows standard 307/308 Location redirects with a bounded hop count,
 * loop detection, and HTTPS downgrade refusal. Node-only; not part of the browser
 * allowlist.
 */
import http from 'node:http';
import https from 'node:https';

export const DEFAULT_HTTP_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_HTTP_RETRY_DELAY_MS = 50;
export const DEFAULT_HTTP_MAX_RETRY_DELAY_MS = 1000;
export const TLS_DEFAULT_MIN_VERSION = 'TLSv1.3';
const TLS_VERSION_ORDER = new Map([['TLSv1.2', 0], ['TLSv1.3', 1]]);
const TLS_CLIENT_KEYS = new Set([
  'ca', 'cert', 'key', 'servername', 'rejectUnauthorized', 'minVersion', 'maxVersion',
  'checkServerIdentity', 'passphrase',
]);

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

function isPemArg(value) {
  if (typeof value === 'string') return value.length > 0;
  if (Buffer.isBuffer(value)) return value.length > 0;
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((item) => (typeof item === 'string' && item.length > 0) || (Buffer.isBuffer(item) && item.length > 0));
  }
  return false;
}

/**
 * Validate and normalize outbound TLS options for `https.request`.
 * Returns `null` when `tls` is null/undefined. Defaults to TLSv1.3 minimum and
 * certificate verification enabled.
 */
export function normalizeTlsClientOptions(tls) {
  if (tls === null || tls === undefined) return null;
  if (typeof tls !== 'object' || Array.isArray(tls)) throw new TypeError('tls options must be an object');
  for (const key of Object.keys(tls)) {
    if (!TLS_CLIENT_KEYS.has(key)) throw new TypeError(`unsupported tls option: ${key}`);
  }
  const out = {};
  for (const field of ['ca', 'cert', 'key']) {
    if (tls[field] !== undefined) {
      if (!isPemArg(tls[field])) throw new TypeError(`tls.${field} must be a non-empty string, Buffer, or array`);
      out[field] = tls[field];
    }
  }
  if (tls.servername !== undefined) {
    if (typeof tls.servername !== 'string' || !tls.servername.trim()) throw new TypeError('tls.servername must be a non-empty string');
    out.servername = tls.servername.trim();
  }
  if (tls.passphrase !== undefined) {
    if (typeof tls.passphrase !== 'string') throw new TypeError('tls.passphrase must be a string');
    out.passphrase = tls.passphrase;
  }
  if (tls.rejectUnauthorized !== undefined) {
    if (typeof tls.rejectUnauthorized !== 'boolean') throw new TypeError('tls.rejectUnauthorized must be boolean');
    out.rejectUnauthorized = tls.rejectUnauthorized;
  } else {
    out.rejectUnauthorized = true;
  }
  const minVersion = tls.minVersion === undefined ? TLS_DEFAULT_MIN_VERSION : tls.minVersion;
  if (!TLS_VERSION_ORDER.has(minVersion)) throw new TypeError('tls.minVersion must be TLSv1.2 or TLSv1.3');
  out.minVersion = minVersion;
  if (tls.maxVersion !== undefined) {
    if (!TLS_VERSION_ORDER.has(tls.maxVersion)) throw new TypeError('tls.maxVersion must be TLSv1.2 or TLSv1.3');
    if (TLS_VERSION_ORDER.get(minVersion) > TLS_VERSION_ORDER.get(tls.maxVersion)) {
      throw new RangeError('tls.minVersion must be <= tls.maxVersion');
    }
    out.maxVersion = tls.maxVersion;
  }
  if (tls.checkServerIdentity !== undefined) {
    if (typeof tls.checkServerIdentity !== 'function') throw new TypeError('tls.checkServerIdentity must be a function');
    out.checkServerIdentity = tls.checkServerIdentity;
  }
  return out;
}

export function normalizeRetryOptions({ retries = 0, retryDelayMs = DEFAULT_HTTP_RETRY_DELAY_MS, maxRetryDelayMs = DEFAULT_HTTP_MAX_RETRY_DELAY_MS } = {}) {
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError('retries must be an integer >= 0');
  if (typeof retryDelayMs !== 'number' || !Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new RangeError('retryDelayMs must be a finite number >= 0');
  }
  if (typeof maxRetryDelayMs !== 'number' || !Number.isFinite(maxRetryDelayMs) || maxRetryDelayMs < retryDelayMs) {
    throw new RangeError('maxRetryDelayMs must be a finite number >= retryDelayMs');
  }
  return { retries, retryDelayMs, maxRetryDelayMs };
}

const NON_RETRYABLE_TLS_RE = /^(ERR_TLS_|ERR_SSL_|ERR_OSSL_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|CERT_|HOSTNAME_MISMATCH)/;

export function isRetryableHttpError(err, { idempotent = false } = {}) {
  if (!err) return false;
  const code = String(err.code || '');
  const message = String(err.message || '');
  if (code === 'RESPONSE_TOO_LARGE' || code.startsWith('BAD_') || code === 'TLS_REQUIRES_HTTPS') return false;
  if (NON_RETRYABLE_TLS_RE.test(code)) return false;
  if (/certificate|self[- ]signed|altname|does not match|unable to verify/i.test(message) && !/timeout/i.test(message)) return false;
  if (err.phase === 'connect') return true;
  if (!idempotent) return false;
  if (err.phase === 'request' || err.phase === 'response') return true;
  if (code === 'HTTP_TIMEOUT' || ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND'].includes(code)) return true;
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function httpRequest(url, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_HTTP_RESPONSE_BYTES,
  tls = null,
} = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch {
      const err = new TypeError(`invalid URL: ${url}`);
      err.code = 'BAD_URL';
      reject(err);
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      const err = new TypeError(`unsupported URL protocol: ${parsed.protocol}`);
      err.code = 'BAD_PROTOCOL';
      reject(err);
      return;
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      const err = new RangeError('timeoutMs must be > 0');
      err.code = 'BAD_TIMEOUT';
      reject(err);
      return;
    }
    if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1) {
      const err = new RangeError('maxResponseBytes must be an integer >= 1');
      err.code = 'BAD_MAX_RESPONSE';
      reject(err);
      return;
    }
    let tlsOptions;
    try {
      tlsOptions = normalizeTlsClientOptions(tls);
    } catch (err) {
      reject(err);
      return;
    }
    if (tlsOptions && parsed.protocol !== 'https:') {
      const err = new TypeError('tls options require an https URL');
      err.code = 'TLS_REQUIRES_HTTPS';
      reject(err);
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
    let connected = false;
    let gotResponse = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const annotate = (err, phase, code) => {
      const e = err instanceof Error ? err : new Error(String(err));
      if (phase && !e.phase) e.phase = phase;
      if (code && !e.code) e.code = code;
      return e;
    };
    const errorPhase = () => (gotResponse ? 'response' : (connected ? 'request' : 'connect'));
    let req;
    try {
      const requestOptions = { method: String(method || 'GET').toUpperCase(), headers: reqHeaders };
      if (tlsOptions) {
        // Per-request TLS socket: do not reuse global keep-alive sockets, which could
        // bypass per-call client certificates or CA options across clients.
        Object.assign(requestOptions, tlsOptions);
        requestOptions.agent = false;
      }
      req = transport.request(parsed, requestOptions, (res) => {
        gotResponse = true;
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxResponseBytes) {
            const err = new RangeError(`response exceeds ${maxResponseBytes} bytes`);
            err.code = 'RESPONSE_TOO_LARGE';
            err.phase = 'response';
            finish(reject, err);
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish(resolve, { status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on('error', (err) => finish(reject, annotate(err, 'response')));
      });
    } catch (err) {
      reject(annotate(err, 'connect'));
      return;
    }
    req.on('socket', (socket) => {
      if (!socket.connecting) {
        connected = true;
        return;
      }
      const event = parsed.protocol === 'https:' ? 'secureConnect' : 'connect';
      socket.once(event, () => { connected = true; });
    });
    req.setTimeout(timeoutMs, () => {
      const err = new Error(`request timeout after ${timeoutMs}ms`);
      err.code = 'HTTP_TIMEOUT';
      err.phase = errorPhase();
      req.destroy(err);
    });
    req.on('error', (err) => finish(reject, annotate(err, errorPhase())));
    if (payload) req.write(payload);
    req.end();
  });
}

export async function httpRequestWithRetry(url, options = {}, retryOptions = {}) {
  const { retries, retryDelayMs, maxRetryDelayMs } = normalizeRetryOptions(retryOptions);
  const method = String(options.method || 'GET').toUpperCase();
  const idempotent = retryOptions.idempotent === undefined ? (method === 'GET' || method === 'HEAD') : Boolean(retryOptions.idempotent);
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const res = await httpRequest(url, options);
      return { res, attempts: attempt };
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      e.attempts = attempt;
      if (attempt > retries || !isRetryableHttpError(e, { idempotent })) throw e;
      if (retryDelayMs > 0) {
        const delay = Math.min(maxRetryDelayMs, retryDelayMs * (2 ** (attempt - 1)));
        await sleep(delay);
      }
    }
  }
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
    tls = null,
    retries = 0,
    retryDelayMs = DEFAULT_HTTP_RETRY_DELAY_MS,
    maxRetryDelayMs = DEFAULT_HTTP_MAX_RETRY_DELAY_MS,
  } = {}) {
    this.baseUrl = normalizeHttpBaseUrl(baseUrl);
    this.peerUrls = normalizePeerUrls(peerUrls);
    this.tls = normalizeTlsClientOptions(tls);
    if (this.tls) {
      if (!this.baseUrl.startsWith('https://')) throw new TypeError('tls options require an https baseUrl');
      for (const [id, url] of Object.entries(this.peerUrls)) {
        if (!url.startsWith('https://')) throw new TypeError(`tls options require an https peerUrl (${id})`);
      }
    }
    if (typeof adminToken !== 'string') throw new TypeError('adminToken must be a string');
    this.adminToken = adminToken;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be > 0');
    if (!Number.isInteger(maxRedirects) || maxRedirects < 0) throw new RangeError('maxRedirects must be an integer >= 0');
    if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1) throw new RangeError('maxResponseBytes must be an integer >= 1');
    const retry = normalizeRetryOptions({ retries, retryDelayMs, maxRetryDelayMs });
    this.timeoutMs = timeoutMs;
    this.maxRedirects = maxRedirects;
    this.maxResponseBytes = maxResponseBytes;
    this.retriesLimit = retry.retries;
    this.retryDelayMs = retry.retryDelayMs;
    this.maxRetryDelayMs = retry.maxRetryDelayMs;
    this._stats = { requests: 0, attempts: 0, retries: 0, failures: 0, redirects: 0, lastError: null };
  }

  _join(base, path) {
    if (/^https?:\/\//i.test(path)) return path;
    const suffix = path.startsWith('/') ? path : `/${path}`;
    return `${base.replace(/\/+$/, '')}${suffix}`;
  }

  /**
   * Send a request, following bounded leader hints/redirects. Returns the final
   * response with parsed JSON (when possible), redirect count, HTTP attempt count
   * and final URL. Retries are bounded and safe: connect-phase failures retry for
   * any method, while request/response-phase failures retry only for GET/HEAD.
   */
  async request(method, requestPath, { body = null, json, headers = {} } = {}) {
    const httpMethod = String(method || 'GET').toUpperCase();
    const idempotent = httpMethod === 'GET' || httpMethod === 'HEAD';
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
    let attempts = 0;
    let knownLeaderId = null;
    this._stats.requests += 1;
    try {
      for (;;) {
        let res;
        try {
          const out = await httpRequestWithRetry(currentUrl, {
            method: httpMethod, headers: reqHeaders, body: payload,
            timeoutMs: this.timeoutMs, maxResponseBytes: this.maxResponseBytes, tls: this.tls,
          }, {
            retries: this.retriesLimit, retryDelayMs: this.retryDelayMs,
            maxRetryDelayMs: this.maxRetryDelayMs, idempotent,
          });
          res = out.res;
          attempts += out.attempts;
          this._stats.attempts += out.attempts;
          this._stats.retries += Math.max(0, out.attempts - 1);
        } catch (err) {
          const used = Number(err && err.attempts) || 1;
          attempts += used;
          this._stats.attempts += used;
          this._stats.retries += Math.max(0, used - 1);
          if (err && typeof err === 'object') err.attempts = attempts;
          throw err;
        }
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
          const currentHttps = currentUrl.startsWith('https://');
          const downgrade = !normalized.startsWith('https://') && (Boolean(this.tls) || currentHttps);
          if (!downgrade && !visited.has(normalized)) {
            visited.add(normalized);
            redirects += 1;
            this._stats.redirects += 1;
            currentUrl = normalized;
            continue;
          }
        }
        return {
          status: res.status, headers: res.headers, text, json: parsed, body: text,
          url: currentUrl, redirects, attempts, leaderId: knownLeaderId || leaderId,
        };
      }
    } catch (err) {
      this._stats.failures += 1;
      this._stats.lastError = String(err && err.message ? err.message : err);
      throw err;
    }
  }

  stats() {
    return { ...this._stats };
  }

  get(requestPath, opts = {}) { return this.request('GET', requestPath, opts); }
  post(requestPath, opts = {}) { return this.request('POST', requestPath, opts); }
}

export function createLedgerHttpClient(options = {}) {
  return new LedgerHttpClient(options);
}