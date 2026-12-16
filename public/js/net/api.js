export class ApiError extends Error {
  constructor(status, code, message, data) {
    super(message || code || 'request failed');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data || null;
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

  async request(method, path, { body, token, signal, rawBody, headers = {}, keepToken = true } = {}) {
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
      res = await fetch(this.base + path, { method, headers: h, body: payload, signal });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new ApiError(0, 'NETWORK', '无法连接服务器，请检查网络后重试');
    }
    let data = null;
    const text = await res.text().catch(() => '');
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (!res.ok) {
      const e = (data && data.error) || {};
      throw new ApiError(res.status, e.code || 'HTTP_' + res.status, e.message || res.statusText || '请求失败', data);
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

  poll(since, waitMs, signal) {
    return this.request('GET', `/api/poll?since=${encodeURIComponent(since)}&wait=${encodeURIComponent(waitMs)}`, { signal });
  }
  signal(body) { return this.request('POST', '/api/signal', { body }); }
  ice() { return this.request('GET', '/api/ice'); }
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