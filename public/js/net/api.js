export class ApiError extends Error {
  constructor(status, code, message, data) {
    super(message || code || 'request failed');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data || null;
    /** Seconds from the Retry-After header on 429 responses, or 0. @type {number} */
    this.retryAfterSec = 0;
  }
}

export function clientConfig() {
  return (typeof window !== 'undefined' && window.__P2P_CONFIG__) || {};
}

export function apiBase() {
  return String(clientConfig().apiBase || '').replace(/\/+$/, '');
}

export class ApiClient {
  constructor({ base = apiBase(), token = null } = {}) {
    this.base = base;
    this.token = token;
  }

  setToken(token) {
    this.token = token || null;
  }

  async request(method, path, { body = undefined, token = undefined, signal = undefined, rawBody = undefined, headers = {}, keepToken = true, keepalive = false } = {}) {
    /** @type {Record<string, string>} */
    const h = { ...headers };
    const tok = token !== undefined ? token : (keepToken ? this.token : null);
    if (tok) h.Authorization = 'Bearer ' + tok;
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      if (!h['Content-Type']) h['Content-Type'] = 'text/plain';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    let res;
    try {
      // 'include' lets a cross-origin frontend (allowedOrigins + Allow-Credentials) receive and
      // send the signed p2p_cid identity cookie; same-origin behaves identically.
      res = await fetch(this.base + path, { method, headers: h, body: payload, signal, credentials: 'include', keepalive });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new ApiError(0, 'NETWORK', '无法连接服务器，请检查网络后重试');
    }
    let data = null;
    const text = await res.text().catch(() => '');
    let parsed = false;
    if (text) { try { data = JSON.parse(text); parsed = true; } catch { data = null; } }
    if (!res.ok) {
      const e = (data && data.error) || {};
      const err = new ApiError(res.status, e.code || 'HTTP_' + res.status, e.message || res.statusText || '请求失败', data);
      const retryAfter = Number(res.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterSec = retryAfter;
      throw err;
    }
    if (!parsed || data === null) {
      // A 2xx body that is not a JSON object means we are not talking to the signaling API:
      // a static host answers /api/* with its SPA fallback page (index.html) when apiBase is
      // empty or points at the wrong origin. Fail with a readable error instead of handing
      // callers a null payload they would dereference ("Cannot read properties of null").
      throw new ApiError(res.status, 'INVALID_RESPONSE',
        '服务器返回了非 JSON 响应（apiBase 配置可能不正确）');
    }
    return data;
  }

  health() { return this.request('GET', '/api/health', { token: null }); }
  getConfig() { return this.request('GET', '/api/config', { token: null }); }
  listRooms() { return this.request('GET', '/api/rooms', { token: null }); }
  getRoom(roomId) { return this.request('GET', '/api/rooms/' + encodeURIComponent(roomId), { token: null }); }

  createRoom(body) { return this.request('POST', '/api/rooms', { body, token: null }); }
  joinRoom(roomId, body) { return this.request('POST', '/api/rooms/' + encodeURIComponent(roomId) + '/join', { body, token: null }); }
  patchRoom(roomId, body) { return this.request('PATCH', '/api/rooms/' + encodeURIComponent(roomId), { body }); }
  kick(roomId, peerId) { return this.request('POST', '/api/rooms/' + encodeURIComponent(roomId) + '/kick', { body: { peerId } }); }

  /** Host-only: upload the latest authoritative snapshot (server-anchored restore checkpoint). */
  saveCheckpoint(roomId, state, opts = {}) {
    return this.request('PUT', '/api/rooms/' + encodeURIComponent(roomId) + '/checkpoint', { body: { state }, keepalive: !!opts.keepalive });
  }
  /** Host-only: read back the checkpoint saved by this host session (404 NO_CHECKPOINT when none). */
  getCheckpoint(roomId) {
    return this.request('GET', '/api/rooms/' + encodeURIComponent(roomId) + '/checkpoint');
  }

  /** Create a server-issued identity (昵称#四位数字) + one-time secret / portable identity code. */
  createIdentity(body) { return this.request('POST', '/api/identity', { body, token: null }); }
  /** Restore an identity on another device from its identity code (contains playerId + secret). */
  loginIdentity(body) { return this.request('POST', '/api/identity/login', { body, token: null }); }
  /** Authenticated rename: keeps the #tag for the same nickname, allocates a new one otherwise. */
  updateIdentity(body) { return this.request('PATCH', '/api/identity', { body, token: null }); }

  /** Public ladder leaderboard (top players, totals and rule text). */
  getLadder(limit) {
    const q = limit ? `?limit=${encodeURIComponent(limit)}` : '';
    return this.request('GET', '/api/ladder' + q, { token: null });
  }
  /** Public ladder profile for one playerId (zeroed unranked card when unknown). */
  getLadderPlayer(playerId) {
    return this.request('GET', '/api/ladder/player/' + encodeURIComponent(playerId), { token: null });
  }
  /** Host-only: report a finished online match; the champion earns ladder points (idempotent per matchId). */
  reportLadderResult(roomId, body) {
    return this.request('POST', '/api/rooms/' + encodeURIComponent(roomId) + '/ladder/report', { body });
  }

  poll(since, waitMs, signal) {
    return this.request('GET', `/api/poll?since=${encodeURIComponent(since)}&wait=${encodeURIComponent(waitMs)}`, { signal });
  }
  signal(body) { return this.request('POST', '/api/signal', { body }); }
  ice() { return this.request('GET', '/api/ice'); }
  /** Opt-in aggregate NAT path telemetry (only when /api/config says pathMetricsEnabled). */
  reportPathMetric(event) { return this.request('POST', '/api/metrics/path', { body: { event } }); }
  session() { return this.request('GET', '/api/session'); }
  leave() {
    const token = this.token;
    if (!token) return Promise.resolve(null);
    this.token = null;
    return this.request('POST', '/api/leave', { body: { token }, token: null }).catch(() => null);
  }

  /** Fire-and-forget leave that survives page unload (text/plain avoids preflight). */
  beaconLeave() {
    const token = this.token;
    if (!token || typeof navigator === 'undefined' || !navigator.sendBeacon) return false;
    try {
      const blob = new Blob([JSON.stringify({ token })], { type: 'text/plain' });
      return navigator.sendBeacon(this.base + '/api/leave', blob);
    } catch {
      return false;
    }
  }
}