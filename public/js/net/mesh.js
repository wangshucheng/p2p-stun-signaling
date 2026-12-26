import { ApiError } from './api.js';

/** Default interval for ICE path re-probing when a peer falls back to relay/TURN. */
export const DEFAULT_ICE_REPROBE_MS = 30000;
export const DEFAULT_RECONNECT_MIN_MS = 250;
export const DEFAULT_RECONNECT_MAX_MS = 5000;
export const DEFAULT_RECONNECT_JITTER = 0.2;

/**
 * Inspect an `RTCPeerConnection.getStats()` report and return true when the selected
 * (nominated/succeeded) candidate pair uses a TURN relay candidate on either side.
 * Accepts a browser RTCStatsReport (forEach/get) or a plain Map.
 */
export function candidatePairIsRelay(stats) {
  if (!stats) return false;
  /** @type {Map<string, any>} */
  const reports = new Map();
  if (typeof stats.forEach === 'function') {
    stats.forEach((report, id) => {
      if (report) reports.set(String(id ?? report.id ?? ''), report);
    });
  } else if (stats instanceof Map) {
    for (const [id, report] of stats) reports.set(String(id), report);
  } else if (typeof stats === 'object') {
    for (const [id, report] of Object.entries(stats)) reports.set(String(id), report);
  }
  let pair = null;
  for (const report of reports.values()) {
    if (report && report.type === 'transport' && report.selectedCandidatePairId) {
      const selected = reports.get(String(report.selectedCandidatePairId));
      if (selected) { pair = selected; break; }
    }
  }
  if (!pair) {
    for (const report of reports.values()) {
      if (!report || report.type !== 'candidate-pair') continue;
      if (report.nominated === true) { pair = report; break; }
      if (!pair && report.state === 'succeeded') pair = report;
    }
  }
  if (!pair) return false;
  const local = reports.get(String(pair.localCandidateId ?? ''));
  const remote = reports.get(String(pair.remoteCandidateId ?? ''));
  return !!((local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay'));
}

/**
 * Decide how one broadcast should be delivered to `targets`.
 * - Targets with an open DataChannel get the message directly.
 * - If every target must use the relay, ONE server-side broadcast (`relay` without `to`)
 *   replaces N targeted POSTs, which keeps the signaling rate independent of room size.
 * - If only some targets need the relay, send targeted relays just to those (a broadcast
 *   would duplicate the message to the already-served DataChannel peers).
 */
export function planBroadcast(targets, isOpen, { forceRelay = false } = {}) {
  const dcTargets = [];
  const relayTargets = [];
  for (const id of targets) {
    if (!forceRelay && isOpen(id)) dcTargets.push(id);
    else relayTargets.push(id);
  }
  const relayBroadcast = relayTargets.length > 0 && relayTargets.length === targets.length;
  return { dcTargets, relayTargets: relayBroadcast ? [] : relayTargets, relayBroadcast };
}

/**
 * Star-topology WebRTC mesh on top of the long-poll signaling server.
 *
 * - The room host is the hub. Every guest keeps one RTCPeerConnection + reliable
 *   ordered DataChannel to the host ("party"), created by an offer from the guest.
 * - When a DataChannel is not open yet (or ICE fails on restrictive networks),
 *   messages transparently fall back to `relay` signaling messages through the
 *   server, so the game never stalls even without TURN.
 * - Handles join/leave/kick/host-change notifications from the poll stream.
 */
export class PartyMesh {
  constructor({
    api,
    peerId,
    hostPeerId = null,
    peers = [],
    onEvent = (type = '', payload = null) => {},
    forceRelay = false,
    iceReprobeMs = DEFAULT_ICE_REPROBE_MS,
    reconnect = true,
    reconnectMinMs = DEFAULT_RECONNECT_MIN_MS,
    reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
    reconnectJitter = DEFAULT_RECONNECT_JITTER,
    random = Math.random,
  }) {
    this.api = api;
    this.peerId = peerId;
    this.hostPeerId = hostPeerId || null;
    this.peers = peers.map((p) => ({ ...p }));
    this.onEvent = onEvent;
    /** @type {Set<(type: string, payload: any) => void>} */
    this.listeners = new Set();
    this.forceRelay = !!forceRelay;
    const rawProbe = /** @type {any} */ (iceReprobeMs);
    const probeMs = rawProbe === false ? 0 : rawProbe;
    if (typeof probeMs !== 'number') throw new TypeError('iceReprobeMs must be a number or false');
    if (!Number.isFinite(probeMs) || probeMs < 0) throw new RangeError('iceReprobeMs must be finite and >= 0');
    this.iceReprobeMs = probeMs;
    if (typeof reconnect !== 'boolean') throw new TypeError('reconnect must be a boolean');
    if (typeof reconnectMinMs !== 'number' || !Number.isFinite(reconnectMinMs) || reconnectMinMs < 0) {
      throw new RangeError('reconnectMinMs must be a finite number >= 0');
    }
    if (typeof reconnectMaxMs !== 'number' || !Number.isFinite(reconnectMaxMs) || reconnectMaxMs < reconnectMinMs) {
      throw new RangeError('reconnectMaxMs must be finite and >= reconnectMinMs');
    }
    if (typeof reconnectJitter !== 'number' || !Number.isFinite(reconnectJitter) || reconnectJitter < 0 || reconnectJitter > 1) {
      throw new RangeError('reconnectJitter must be a finite number in 0..1');
    }
    if (typeof random !== 'function') throw new TypeError('random must be a function');
    this.reconnect = reconnect;
    this.reconnectMinMs = reconnectMinMs;
    this.reconnectMaxMs = reconnectMaxMs;
    this.reconnectJitter = reconnectJitter;
    this._random = random;
    this.relayTx = 0;
    this.relayRx = 0;
    this.iceReprobeTicks = 0;
    this.iceReprobeOffers = 0;
    this.iceReprobeRestarts = 0;
    this.iceReprobeSkips = 0;
    this.iceReprobeErrors = 0;
    this.reconnectScheduled = 0;
    this.reconnectTicks = 0;
    this.reconnectOffers = 0;
    this.reconnectSuccesses = 0;
    this.reconnectCancels = 0;
    this.reconnectLastReason = null;
    this.reconnectLastDelayMs = null;
    this.links = new Map();
    this.seq = 0;
    this.running = false;
    this._abort = null;
    this._icePromise = null;
    this._offerInFlight = new Set();
    /** @type {any} */
    this._reprobeTimer = null;
    this._reprobeInFlight = false;
    this._renegotiating = new Set();
    /** @type {any} */
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._reconnectPeerId = null;
  }

  setSeq(seq) { this.seq = Number(seq) || 0; }

  /**
   * Add an extra event listener without replacing the constructor's onEvent.
   * Returns an unsubscribe function. Listener failures are isolated.
   * @param {(type: string, payload: any) => void} listener
   */
  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  _emit(type, payload) {
    if (typeof this.onEvent === 'function') {
      try { this.onEvent(type, payload); } catch (err) { console.error('PartyMesh listener failed:', err); }
    }
    for (const listener of [...this.listeners]) {
      try { listener(type, payload); } catch (err) { console.error('PartyMesh listener failed:', err); }
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    // Kick off the link / first offer immediately instead of waiting for the first long-poll to return.
    this._applyTopology(this.peers, this.hostPeerId);
    // A (re)started host may be a refreshed tab whose old peer connections are gone.
    // Tell guests to drop their stale links and renegotiate right away.
    if (!this.forceRelay && this.hostPeerId && this.hostPeerId === this.peerId && this.peers.some((p) => p.peerId !== this.peerId)) {
      this.api.signal({ type: 'reset', data: { reason: 'host-restarted' } }).catch(() => {});
    }
    this._startReprobeTimer();
    this._loop();
  }

  stop() {
    this.running = false;
    this._stopReprobeTimer();
    this._clearReconnect({ countCancel: false, resetAttempts: true });
    this._reprobeInFlight = false;
    this._renegotiating.clear();
    if (this._abort) this._abort.abort();
    this._abort = null;
    for (const id of [...this.links.keys()]) this._dropLink(id);
  }

  /* ------------------------------ auto reconnect ------------------------------ */

  _reconnectDelayMs(attemptIndex) {
    const base = Math.min(this.reconnectMaxMs, this.reconnectMinMs * (2 ** Math.min(Math.max(0, attemptIndex), 30)));
    const raw = Number(this._random());
    const normalized = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
    const jitter = (normalized * 2 - 1) * this.reconnectJitter;
    return Math.max(0, Math.min(this.reconnectMaxMs, Math.round(base * (1 + jitter))));
  }

  _clearReconnect({ countCancel = true, resetAttempts = false } = {}) {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
      if (countCancel) this.reconnectCancels += 1;
    }
    if (resetAttempts) {
      this._reconnectAttempts = 0;
      this._reconnectPeerId = null;
    }
  }

  /** Arm one jittered exponential-backoff reconnect timer for the guest->host link. */
  _scheduleReconnect(peerId, reason = 'link-failed') {
    if (!this.reconnect || !this.running || this.forceRelay) return false;
    if (!peerId || peerId === this.peerId || peerId !== this.hostPeerId) return false;
    if (!this.peers.some((p) => p.peerId === peerId)) return false;
    if (this._reconnectTimer) return false;
    const delay = this._reconnectDelayMs(this._reconnectAttempts);
    this._reconnectPeerId = peerId;
    this.reconnectLastReason = reason;
    this.reconnectLastDelayMs = delay;
    this.reconnectScheduled += 1;
    /** @type {any} */
    const timer = setTimeout(() => this._onReconnectTick(), delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this._reconnectTimer = timer;
    return true;
  }

  _onReconnectTick() {
    this._reconnectTimer = null;
    if (!this.running || this.forceRelay) return;
    const peerId = this._reconnectPeerId;
    if (!peerId || peerId !== this.hostPeerId || peerId === this.peerId) return;
    if (!this.peers.some((p) => p.peerId === peerId)) {
      this._clearReconnect({ countCancel: false, resetAttempts: true });
      return;
    }
    if (this.isOpen(peerId)) {
      this._clearReconnect({ countCancel: false, resetAttempts: true });
      return;
    }
    this._reconnectAttempts += 1;
    this.reconnectTicks += 1;
    this.reconnectOffers += 1;
    const reason = this.reconnectLastReason || 'link-failed';
    this._offerToHost({ reconnect: true }).then((offered) => {
      if (!offered && this.running && this.hostPeerId === peerId && !this.isOpen(peerId)) {
        this._scheduleReconnect(peerId, reason);
      }
    }).catch(() => {});
    // Watchdog: if this attempt neither opens nor reports failure promptly, try again with backoff.
    this._scheduleReconnect(peerId, reason);
  }

  /* ------------------------------ ICE re-probing ------------------------------ */

  _startReprobeTimer() {
    if (this._reprobeTimer || !this.running || this.forceRelay || this.iceReprobeMs <= 0) return;
    /** @type {any} */
    const timer = setInterval(() => this._onReprobeTick(), this.iceReprobeMs);
    this._reprobeTimer = timer;
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  _stopReprobeTimer() {
    if (!this._reprobeTimer) return;
    clearInterval(this._reprobeTimer);
    this._reprobeTimer = null;
  }

  _onReprobeTick() {
    if (!this.running || this._reprobeInFlight) return;
    this.iceReprobeTicks += 1;
    this._reprobeInFlight = true;
    this._maybeReprobeIce()
      .catch(() => { this.iceReprobeErrors += 1; })
      .finally(() => { this._reprobeInFlight = false; });
  }

  /**
   * Periodic direct-path re-probe (default every 30s, guests only):
   * - no open DataChannel to the host (relay fallback): issue a fresh direct offer;
   * - open DataChannel selected through a TURN relay candidate: in-place ICE restart
   *   (does not drop the existing DataChannel or emit link-down);
   * - already direct / not applicable: skip and count.
   * @returns {Promise<{action: string}>}
   */
  async _maybeReprobeIce() {
    const hostId = this.hostPeerId;
    if (!this.running || this.forceRelay || !hostId || hostId === this.peerId) {
      this.iceReprobeSkips += 1;
      return { action: 'skip' };
    }
    const link = this.links.get(hostId);
    const open = !!(link && link.dc && link.dc.readyState === 'open');
    if (!open) {
      if (this._offerInFlight.has(hostId)) {
        this.iceReprobeSkips += 1;
        return { action: 'busy' };
      }
      this.iceReprobeOffers += 1;
      this._offerToHost();
      return { action: 'offer' };
    }
    let isRelay = false;
    try {
      isRelay = candidatePairIsRelay(await link.pc.getStats());
    } catch {
      this.iceReprobeErrors += 1;
      return { action: 'error' };
    }
    link.relayCandidate = isRelay;
    if (!isRelay) {
      this.iceReprobeSkips += 1;
      return { action: 'direct' };
    }
    if (this._renegotiating.has(hostId)) {
      this.iceReprobeSkips += 1;
      return { action: 'busy' };
    }
    this._renegotiating.add(hostId);
    this.iceReprobeRestarts += 1;
    try {
      if (this.links.get(hostId) !== link || !this.running) return { action: 'stale' };
      if (typeof link.pc.restartIce === 'function') link.pc.restartIce();
      const offer = await link.pc.createOffer({ iceRestart: true });
      if (this.links.get(hostId) !== link || !this.running) return { action: 'stale' };
      await link.pc.setLocalDescription(offer);
      await this.api.signal({ type: 'offer', to: hostId, data: { sdp: link.pc.localDescription, iceRestart: true } });
      return { action: 'restart' };
    } catch {
      this.iceReprobeErrors += 1;
      if (this.running && this.links.get(hostId) === link) {
        // Fall back to a full offer so a failed in-place restart still has a path to recover.
        this.iceReprobeOffers += 1;
        this._offerToHost();
      }
      return { action: 'error' };
    } finally {
      this._renegotiating.delete(hostId);
    }
  }

  async _rtcConfig() {
    if (!this._icePromise) {
      this._icePromise = this.api.ice()
        .then((r) => ({ iceServers: r.iceServers || [], hasTurn: !!r.hasTurn }))
        .catch(() => ({ iceServers: [], hasTurn: false }));
    }
    return this._icePromise;
  }

  async _loop() {
    while (this.running) {
      let ac = null;
      try {
        ac = new AbortController();
        this._abort = ac;
        const data = await this.api.poll(this.seq, 20000, ac.signal);
        if (!this.running) break;
        this.seq = data.seq;
        this._applyTopology(data.peers || [], data.hostPeerId || null);
        for (const msg of data.messages || []) this._dispatch(msg);
      } catch (err) {
        if (!this.running) break;
        if (err && err.name === 'AbortError') continue;
        // 403 KICKED: the host removed this seat. Surface it as a kick, not a stale room.
        if (err instanceof ApiError && err.status === 403 && err.code === 'KICKED') {
          this.running = false;
          this._clearReconnect({ countCancel: false, resetAttempts: true });
          this._emit('kicked', { peerId: this.peerId, reason: 'kicked' });
          break;
        }
        if (err instanceof ApiError && (err.status === 401 || err.status === 404)) {
          this.running = false;
          this._emit('fatal', { err });
          break;
        }
        // 429: honor Retry-After instead of hammering the limiter; the cursor keeps missed messages.
        const backoffMs = err instanceof ApiError && err.status === 429
          ? Math.min(5000, Math.max(500, (Number(err.retryAfterSec) || 1) * 1000))
          : 1500;
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    }
  }

  _applyTopology(peers, hostPeerId) {
    const prevHost = this.hostPeerId;
    this.peers = peers.map((p) => ({ ...p }));
    const hostChanged = hostPeerId !== this.hostPeerId;
    this.hostPeerId = hostPeerId;
    if (hostChanged || !this.hostPeerId || this.hostPeerId === this.peerId) {
      this._clearReconnect({ countCancel: hostChanged, resetAttempts: true });
    }
    const ids = new Set(this.peers.map((p) => p.peerId));
    for (const id of [...this.links.keys()]) if (!ids.has(id)) this._dropLink(id);
    this._emit('peers', { peers: this.peers, hostPeerId: this.hostPeerId, hostChanged, prevHost });
    if (this.running && !this.forceRelay && this.hostPeerId && this.hostPeerId !== this.peerId) {
      if (!this.links.has(this.hostPeerId) && !this._reconnectTimer) this._offerToHost();
    }
  }

  _dispatch(msg) {
    const { type, from, data } = msg;
    switch (type) {
      case 'peer-left':
        if (data && data.peerId) {
          if (data.peerId === this.hostPeerId) this._clearReconnect({ resetAttempts: true });
          this._dropLink(data.peerId);
          this._emit('peer-left', { peerId: data.peerId });
        }
        break;
      case 'kicked':
        if (data && data.peerId === this.peerId) {
          this._clearReconnect({ countCancel: false, resetAttempts: true });
          this._emit('kicked', data);
        } else if (data && data.peerId) {
          if (data.peerId === this.hostPeerId) this._clearReconnect({ resetAttempts: true });
          this._dropLink(data.peerId);
          this._emit('peer-left', { peerId: data.peerId, reason: 'kicked' });
        }
        break;
      case 'offer': this._onOffer(from, data); break;
      case 'answer': this._onAnswer(from, data); break;
      case 'candidate': this._onCandidate(from, data); break;
      case 'reset':
      case 'bye':
        if (from === this.hostPeerId) this._clearReconnect({ resetAttempts: true });
        this._dropLink(from);
        this._emit(type, { peerId: from });
        // The host restarted (e.g. page reload): guests immediately offer a fresh connection.
        if (type === 'reset' && !this.forceRelay && from === this.hostPeerId && this.peerId !== this.hostPeerId && this.running) {
          this._offerToHost();
        }
        break;
      case 'chain-bank':
        // Server room-level ChainBank lifecycle notice (prepare/activated/continued/settled/...).
        // Payload is lightweight; Session/App owns validation and dispatch.
        this._emit('chain-bank', data || {});
        break;
      case 'relay':
        this.relayRx += 1;
        this._emit('message', { from, data, via: 'relay' });
        break;
      default: break;
    }
  }

  /* ------------------------------ WebRTC ------------------------------ */

  _newLink(remoteId, cfg) {
    const pc = new RTCPeerConnection(cfg);
    const link = { remoteId, pc, dc: null, pending: [], open: false, relayCandidate: false };
    pc.onicecandidate = (e) => {
      if (!e.candidate || !this.running) return;
      const cand = typeof e.candidate.toJSON === 'function' ? e.candidate.toJSON() : e.candidate;
      this.api.signal({ type: 'candidate', to: remoteId, data: cand }).catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if ((pc.connectionState === 'failed' || pc.connectionState === 'closed')
        && this.links.get(remoteId) === link) {
        const state = pc.connectionState;
        this._dropLink(remoteId);
        this._scheduleReconnect(remoteId, `pc-${state}`);
      }
    };
    this.links.set(remoteId, link);
    return link;
  }

  _bindDc(link, dc) {
    link.dc = dc;
    dc.onopen = () => {
      link.open = true;
      if (link.remoteId === this.hostPeerId) {
        const recovered = this._reconnectAttempts > 0 || this._reconnectPeerId === link.remoteId;
        this._clearReconnect({ countCancel: false, resetAttempts: true });
        if (recovered) {
          this.reconnectSuccesses += 1;
          this._emit('reconnect', { peerId: link.remoteId });
        }
      }
      this._emit('link', { peerId: link.remoteId, open: true });
    };
    dc.onclose = () => {
      link.open = false;
      this._emit('link', { peerId: link.remoteId, open: false });
      if (this.links.get(link.remoteId) === link) {
        this._dropLink(link.remoteId);
        this._scheduleReconnect(link.remoteId, 'dc-closed');
      }
    };
    dc.onmessage = (e) => {
      let data;
      try { data = JSON.parse(e.data); } catch { return; }
      this._emit('message', { from: link.remoteId, data, via: 'dc' });
    };
  }

  _dropLink(peerId) {
    const link = this.links.get(peerId);
    this._renegotiating.delete(peerId);
    if (!link) return;
    this.links.delete(peerId);
    try {
      if (link.dc) { link.dc.onopen = null; link.dc.onclose = null; link.dc.onmessage = null; }
      link.pc.onicecandidate = null;
      link.pc.onconnectionstatechange = null;
      link.pc.ondatachannel = null;
      link.pc.close();
    } catch { /* ignore */ }
    if (link.open) this._emit('link', { peerId, open: false });
  }

  async _flushPending(link) {
    while (link.pending.length) {
      const cand = link.pending.shift();
      try { await link.pc.addIceCandidate(cand); } catch { /* ignore */ }
    }
  }

  async _offerToHost({ reconnect = false } = {}) {
    const hostId = this.hostPeerId;
    if (!hostId || hostId === this.peerId) return false;
    if (this._offerInFlight.has(hostId)) return false;
    this._offerInFlight.add(hostId);
    if (!reconnect && this._reconnectTimer) {
      this._clearReconnect({ countCancel: true, resetAttempts: true });
    }
    try {
      this._dropLink(hostId);
      const cfg = await this._rtcConfig();
      if (!this.running || this.hostPeerId !== hostId) return false;
      const link = this._newLink(hostId, cfg);
      const dc = link.pc.createDataChannel('party', { ordered: true });
      this._bindDc(link, dc);
      const offer = await link.pc.createOffer();
      await link.pc.setLocalDescription(offer);
      await this.api.signal({ type: 'offer', to: hostId, data: { sdp: link.pc.localDescription } });
      return true;
    } catch {
      /* relay fallback still works; retry the WebRTC path with backoff */
      this._scheduleReconnect(hostId, 'offer-failed');
      return false;
    } finally {
      this._offerInFlight.delete(hostId);
    }
  }

  async _onOffer(from, data) {
    if (!data || !data.sdp) return;
    // In-place ICE restart from an existing peer: renegotiate SDP on the current
    // RTCPeerConnection so an open DataChannel is preserved across the re-probe.
    if (data.iceRestart) {
      const existing = this.links.get(from);
      if (existing && existing.pc && existing.pc.remoteDescription) {
        try {
          await existing.pc.setRemoteDescription(data.sdp);
          await this._flushPending(existing);
          const restartAnswer = await existing.pc.createAnswer();
          await existing.pc.setLocalDescription(restartAnswer);
          await this.api.signal({ type: 'answer', to: from, data: { sdp: existing.pc.localDescription, iceRestart: true } });
          return;
        } catch { /* fall through to a fresh link */ }
      }
    }
    try {
      this._dropLink(from);
      const cfg = await this._rtcConfig();
      const link = this._newLink(from, cfg);
      link.pc.ondatachannel = (e) => this._bindDc(link, e.channel);
      await link.pc.setRemoteDescription(data.sdp);
      await this._flushPending(link);
      const answer = await link.pc.createAnswer();
      await link.pc.setLocalDescription(answer);
      await this.api.signal({ type: 'answer', to: from, data: { sdp: link.pc.localDescription } });
    } catch { /* ignore */ }
  }

  async _onAnswer(from, data) {
    const link = this.links.get(from);
    if (!link || !data || !data.sdp) return;
    if (link.pc.signalingState !== 'have-local-offer') return;
    try {
      await link.pc.setRemoteDescription(data.sdp);
      await this._flushPending(link);
    } catch { /* ignore */ }
  }

  _onCandidate(from, data) {
    const link = this.links.get(from);
    if (!link || !data) return;
    if (link.pc.remoteDescription && link.pc.remoteDescription.type) {
      link.pc.addIceCandidate(data).catch(() => {});
    } else {
      link.pending.push(data);
    }
  }

  /* ------------------------------ sending ------------------------------ */

  isOpen(peerId) {
    const link = this.links.get(peerId);
    return !!(link && link.dc && link.dc.readyState === 'open');
  }

  /** Send one relay signaling message; retries once on 429 honoring Retry-After. */
  async _relaySend(payload) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.api.signal(payload);
        this.relayTx += 1;
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 429 && attempt === 0) {
          const retryMs = Math.min(2000, Math.max(100, (Number(err.retryAfterSec) || 1) * 1000));
          await new Promise((r) => setTimeout(r, retryMs));
          if (!this.running) return false;
          continue;
        }
        if (err instanceof ApiError && (err.status === 409 || err.status === 404) && payload.to) this._dropLink(payload.to);
        return false;
      }
    }
    return false;
  }

  /**
   * Sends to a single peer over DataChannel, falling back to signaling relay.
   * `forceRelay` skips the DataChannel (used to resend state to a peer whose old channel may be stale).
   * Resolves true when handed to the DataChannel, false when sent over relay or dropped.
   */
  async sendTo(peerId, data, { forceRelay = false } = {}) {
    if (!peerId || peerId === this.peerId) return false;
    if (!this.forceRelay && !forceRelay) {
      const link = this.links.get(peerId);
      if (link && link.dc && link.dc.readyState === 'open') {
        try {
          link.dc.send(JSON.stringify(data));
          return true;
        } catch { /* fall through to relay */ }
      }
    }
    await this._relaySend({ type: 'relay', to: peerId, data });
    return false;
  }

  /** Lightweight diagnostics used by the browser E2E tests. */
  stats() {
    let open = 0;
    let relayCandidateLinks = 0;
    for (const link of this.links.values()) {
      if (link.dc && link.dc.readyState === 'open') open += 1;
      if (link.relayCandidate) relayCandidateLinks += 1;
    }
    return {
      forceRelay: this.forceRelay,
      links: this.links.size,
      open,
      relayTx: this.relayTx,
      relayRx: this.relayRx,
      iceReprobeMs: this.iceReprobeMs,
      iceReprobeTicks: this.iceReprobeTicks,
      iceReprobeOffers: this.iceReprobeOffers,
      iceReprobeRestarts: this.iceReprobeRestarts,
      iceReprobeSkips: this.iceReprobeSkips,
      iceReprobeErrors: this.iceReprobeErrors,
      reconnect: this.reconnect,
      reconnectMinMs: this.reconnectMinMs,
      reconnectMaxMs: this.reconnectMaxMs,
      reconnectJitter: this.reconnectJitter,
      reconnectScheduled: this.reconnectScheduled,
      reconnectTicks: this.reconnectTicks,
      reconnectOffers: this.reconnectOffers,
      reconnectSuccesses: this.reconnectSuccesses,
      reconnectCancels: this.reconnectCancels,
      reconnectAttempts: this._reconnectAttempts,
      reconnectPending: !!this._reconnectTimer,
      reconnectLastReason: this.reconnectLastReason,
      reconnectLastDelayMs: this.reconnectLastDelayMs,
      relayCandidateLinks,
    };
  }

  /**
   * Sends to every other peer. Host fans out over open DataChannels and collapses the
   * relay fallback into ONE broadcast `/api/signal` message; guests just talk to the host.
   */
  sendBroadcast(data) {
    const targets = this.peers.map((p) => p.peerId).filter((id) => id !== this.peerId);
    if (this.hostPeerId && this.peerId !== this.hostPeerId) {
      if (targets.includes(this.hostPeerId)) this.sendTo(this.hostPeerId, data);
      return;
    }
    if (!targets.length) return;
    const plan = planBroadcast(targets, (id) => this.isOpen(id), { forceRelay: this.forceRelay });
    for (const id of plan.dcTargets) {
      const link = this.links.get(id);
      try {
        link.dc.send(JSON.stringify(data));
      } catch {
        this._relaySend({ type: 'relay', to: id, data });
      }
    }
    if (plan.relayBroadcast) {
      this._relaySend({ type: 'relay', data });
      return;
    }
    for (const id of plan.relayTargets) this._relaySend({ type: 'relay', to: id, data });
  }
}