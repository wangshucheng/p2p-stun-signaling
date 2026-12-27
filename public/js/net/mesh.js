import { ApiError } from './api.js';

/** Default interval for ICE path re-probing when a peer falls back to relay/TURN. */
export const DEFAULT_ICE_REPROBE_MS = 30000;
export const DEFAULT_RECONNECT_MIN_MS = 250;
export const DEFAULT_RECONNECT_MAX_MS = 5000;
export const DEFAULT_RECONNECT_JITTER = 0.2;

/**
 * Client-side defaults for the NAT traversal path policy (docs/nat-traversal-flow.md).
 * The server may override these per deployment via `GET /api/ice` -> `pathPolicy`;
 * explicit PartyMesh constructor options win over both.
 */
export const DEFAULT_PATH_POLICY = Object.freeze({
  gatherBudgetMs: 3000,
  directProbeMs: 6000,
  turnProbeMs: 5000,
  restartProbeMs: 8000,
  reprobeMaxMs: 300000,
  relayOnlyAfterFailures: 2,
  minStableOpenMs: 2000,
  credentialRefreshMarginMs: 600000,
});

const NUMERIC_POLICY_KEYS = [
  'gatherBudgetMs',
  'directProbeMs',
  'turnProbeMs',
  'restartProbeMs',
  'reprobeMaxMs',
  'minStableOpenMs',
  'credentialRefreshMarginMs',
];

function unrefTimer(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

/** Normalize RTCStatsReport (browser) / Map / plain object into a Map<id, report>. */
function statsReports(stats) {
  /** @type {Map<string, any>} */
  const reports = new Map();
  if (!stats) return reports;
  if (typeof stats.forEach === 'function') {
    stats.forEach((report, id) => {
      if (report) reports.set(String(id ?? report.id ?? ''), report);
    });
  } else if (stats instanceof Map) {
    for (const [id, report] of stats) reports.set(String(id), report);
  } else if (typeof stats === 'object') {
    for (const [id, report] of Object.entries(stats)) reports.set(String(id), report);
  }
  return reports;
}

/** Pick the selected (transport.selectedCandidatePairId) or nominated/succeeded candidate pair. */
function pickSelectedPair(reports) {
  for (const report of reports.values()) {
    if (report && report.type === 'transport' && report.selectedCandidatePairId) {
      const selected = reports.get(String(report.selectedCandidatePairId));
      if (selected) return selected;
    }
  }
  let pair = null;
  for (const report of reports.values()) {
    if (!report || report.type !== 'candidate-pair') continue;
    if (report.nominated === true) return report;
    if (!pair && report.state === 'succeeded') pair = report;
  }
  return pair;
}

function candidateFamily(candidate) {
  const addr = candidate && (candidate.address || candidate.ip);
  if (typeof addr !== 'string' || !addr) return 'unknown';
  if (/^::ffff:\d{1,3}(\.\d{1,3}){3}$/i.test(addr)) return 'ipv4';
  if (addr.includes(':')) return 'ipv6';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(addr)) return 'ipv4';
  return 'unknown';
}

function isGlobalIpv6(address) {
  if (typeof address !== 'string' || !address.includes(':')) return false;
  const normalized = address.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (normalized === '::1' || normalized.startsWith('::ffff:')) return false;
  if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) return false;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return false;
  const first = normalized[0];
  return first === '2' || first === '3'; // 2000::/3 global unicast
}

/**
 * Describe the selected (nominated/succeeded) candidate pair: candidate types, address
 * family, protocol, whether either side is a TURN relay candidate and which side.
 * Accepts a browser RTCStatsReport or a plain Map. Returns null when no pair is found.
 */
export function candidatePairPath(stats) {
  const reports = statsReports(stats);
  if (reports.size === 0) return null;
  const pair = pickSelectedPair(reports);
  if (!pair) return null;
  const local = reports.get(String(pair.localCandidateId ?? ''));
  const remote = reports.get(String(pair.remoteCandidateId ?? ''));
  const localType = (local && local.candidateType) || 'unknown';
  const remoteType = (remote && remote.candidateType) || 'unknown';
  const isRelay = localType === 'relay' || remoteType === 'relay';
  let family = candidateFamily(local);
  if (family === 'unknown') family = candidateFamily(remote);
  const protocol = String((local && local.protocol) || (remote && remote.protocol) || pair.protocol || 'unknown').toLowerCase();
  const path = {
    localType,
    remoteType,
    family,
    protocol,
    isRelay,
    relaySide: localType === 'relay' ? 'local' : (remoteType === 'relay' ? 'remote' : null),
  };
  if (Number.isFinite(pair.bytesSent)) path.bytesSent = pair.bytesSent;
  if (Number.isFinite(pair.bytesReceived)) path.bytesReceived = pair.bytesReceived;
  return path;
}

/**
 * Inspect an `RTCPeerConnection.getStats()` report and return true when the selected
 * (nominated/succeeded) candidate pair uses a TURN relay candidate on either side.
 * Accepts a browser RTCStatsReport (forEach/get) or a plain Map.
 */
export function candidatePairIsRelay(stats) {
  const path = candidatePairPath(stats);
  return !!(path && path.isRelay);
}

/**
 * Summarize locally gathered candidates from getStats(): counts per candidate type and
 * address family. `globalIpv6` is true when a global-unicast IPv6 candidate exists.
 */
export function summarizeIceStats(stats) {
  const reports = statsReports(stats);
  const summary = { host: 0, srflx: 0, prflx: 0, relay: 0, ipv4: 0, ipv6: 0, total: 0, globalIpv6: false };
  for (const report of reports.values()) {
    if (!report || report.type !== 'local-candidate') continue;
    summary.total += 1;
    const type = String(report.candidateType || '');
    if (type === 'host' || type === 'srflx' || type === 'prflx' || type === 'relay') summary[type] += 1;
    const family = candidateFamily(report);
    if (family === 'ipv4') summary.ipv4 += 1;
    else if (family === 'ipv6') {
      summary.ipv6 += 1;
      if (isGlobalIpv6(report.address)) summary.globalIpv6 = true;
    }
  }
  return summary;
}

/**
 * Best-effort NAT mapping-behavior fingerprint from local srflx candidates.
 * Group srflx endpoints by base (relatedAddress:relatedPort) and address family:
 *  - >=2 distinct mapped ports for one base -> 'adm' (symmetric-NAT trait: per-destination ports)
 *  - one mapping per base and >=2 distinct STUN destinations configured -> 'eim'
 *  - otherwise 'unknown'
 * Heuristic only: it influences attempt ordering, never correctness.
 */
export function inferNatBehaviorByFamily(stats, { stunUrlCount = 1 } = {}) {
  const reports = statsReports(stats);
  /** @type {Map<string, { family: string, endpoints: Set<string> }>} */
  const groups = new Map();
  for (const report of reports.values()) {
    if (!report || report.type !== 'local-candidate' || report.candidateType !== 'srflx') continue;
    if (!report.address) continue;
    const port = Number(report.port);
    if (!Number.isFinite(port)) continue;
    const family = candidateFamily(report) === 'ipv6' ? 'ipv6' : 'ipv4';
    const baseAddr = String(report.relatedAddress || report.address || '');
    const basePort = report.relatedPort === undefined || report.relatedPort === null ? '' : String(report.relatedPort);
    const key = `${family}|${baseAddr}|${basePort}`;
    let group = groups.get(key);
    if (!group) { group = { family, endpoints: new Set() }; groups.set(key, group); }
    group.endpoints.add(`${String(report.address)}:${port}`);
  }
  const out = { ipv4: 'unknown', ipv6: 'unknown' };
  for (const group of groups.values()) {
    if (group.endpoints.size >= 2) out[group.family] = 'adm';
  }
  if (Number(stunUrlCount) >= 2) {
    for (const family of ['ipv4', 'ipv6']) {
      if (out[family] === 'adm') continue;
      const endpoints = new Set();
      let seen = false;
      for (const group of groups.values()) {
        if (group.family !== family) continue;
        seen = true;
        for (const endpoint of group.endpoints) endpoints.add(endpoint);
      }
      // One external mapping for every srflx of this family across distinct STUN
      // destinations is the endpoint-independent mapping (EIM) fingerprint.
      if (seen && endpoints.size === 1) out[family] = 'eim';
    }
  }
  return out;
}

/** Overall NAT mapping fingerprint: 'adm' if any family looks symmetric, else 'eim' or 'unknown'. */
export function inferNatBehavior(stats, opts = {}) {
  const byFamily = inferNatBehaviorByFamily(stats, opts);
  if (byFamily.ipv4 === 'adm' || byFamily.ipv6 === 'adm') return 'adm';
  if (byFamily.ipv4 === 'eim' || byFamily.ipv6 === 'eim') return 'eim';
  return 'unknown';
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
 * - Each guest attempt has an explicit deadline (directProbeMs / turnProbeMs); no
 *   timer may preempt an in-flight attempt. After repeated failures with TURN
 *   configured the next attempt is relay-only (iceTransportPolicy: 'relay');
 *   after 3 consecutive failures retries back off from iceReprobeMs up to
 *   reprobeMaxMs. See docs/nat-traversal-flow.md.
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
    iceReprobeMs = undefined,
    iceReprobeBackoff = true,
    reconnect = true,
    reconnectMinMs = DEFAULT_RECONNECT_MIN_MS,
    reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
    reconnectJitter = DEFAULT_RECONNECT_JITTER,
    random = Math.random,
    forceIcePolicy = null,
    // Path policy overrides (see DEFAULT_PATH_POLICY)
    gatherBudgetMs = undefined,
    directProbeMs = undefined,
    turnProbeMs = undefined,
    restartProbeMs = undefined,
    reprobeMaxMs = undefined,
    relayOnlyAfterFailures = undefined,
    minStableOpenMs = undefined,
    credentialRefreshMarginMs = undefined,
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
    this._iceReprobeExplicit = rawProbe !== undefined;
    const probeMs = rawProbe === undefined ? DEFAULT_ICE_REPROBE_MS : (rawProbe === false ? 0 : rawProbe);
    if (typeof probeMs !== 'number') throw new TypeError('iceReprobeMs must be a number or false');
    if (!Number.isFinite(probeMs) || probeMs < 0) throw new RangeError('iceReprobeMs must be finite and >= 0');
    this.iceReprobeMs = probeMs;
    if (typeof iceReprobeBackoff !== 'boolean') throw new TypeError('iceReprobeBackoff must be a boolean');
    this.iceReprobeBackoff = iceReprobeBackoff;
    if (forceIcePolicy !== null && forceIcePolicy !== undefined && forceIcePolicy !== 'relay') {
      throw new RangeError("forceIcePolicy must be 'relay' or null");
    }
    this.forceIcePolicy = forceIcePolicy || null;
    /** @type {Record<string, number>} */
    const overrides = {};
    for (const [key, value] of Object.entries({
      gatherBudgetMs,
      directProbeMs,
      turnProbeMs,
      restartProbeMs,
      reprobeMaxMs,
      minStableOpenMs,
      credentialRefreshMarginMs,
    })) {
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new RangeError(`${key} must be a finite number >= 0`);
      }
      overrides[key] = value;
    }
    if (relayOnlyAfterFailures !== undefined) {
      if (!Number.isInteger(relayOnlyAfterFailures) || relayOnlyAfterFailures < 1) {
        throw new RangeError('relayOnlyAfterFailures must be an integer >= 1');
      }
      overrides.relayOnlyAfterFailures = relayOnlyAfterFailures;
    }
    this._optionPolicy = overrides;
    /** @type {Record<string, number> | null} */
    this._serverPolicy = null;
    if (typeof reconnect !== 'boolean') throw new TypeError('reconnect must be a boolean');
    if (typeof reconnectMinMs !== 'number' || !Number.isFinite(reconnectMinMs) || reconnectMinMs < 0) {
      throw new RangeError('reconnectMinMs must be a finite number >= 0');
    }
    if (typeof reconnectMaxMs !== 'number' || !Number.isFinite(reconnectMaxMs) || reconnectMaxMs < reconnectMinMs) {
      throw new RangeError('reconnectMaxMs must be a finite number >= reconnectMinMs');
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
    // NAT traversal path state / metrics
    this.pathState = 'idle';
    this.consecutiveFailures = 0;
    this.attempts = 0;
    this.attemptTimeouts = 0;
    this.attemptFailures = 0;
    this.attemptCancels = 0;
    this.relayOnlyAttempts = 0;
    this.restarts = 0;
    this.restartTimeouts = 0;
    this.candidateSignalErrors = 0;
    this.turnCredentialRefreshCount = 0;
    this.turnUnavailable = false;
    this.hasTurn = false;
    this.hasIpv6 = false;
    this.natMapping = 'unknown';
    this.natMappingByFamily = { ipv4: 'unknown', ipv6: 'unknown' };
    /** @type {{host:number,srflx:number,prflx:number,relay:number,ipv4:number,ipv6:number,total:number,globalIpv6:boolean} | null} */
    this.candidates = null;
    /** @type {any} */
    this.lastPair = null;
    /** @type {{fetchedAt:number,ttlSec:number,hasTurn:boolean,stunUrls:string[]}|null} */
    this._iceMeta = null;
    this._needsCredentialRefresh = false;
    this._currentAttemptMode = null;
    this._onlineHandler = null;
    this._visibilityHandler = null;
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

  /** Resolved path policy: built-in defaults <- /api/ice.pathPolicy <- constructor options. */
  _policy() {
    return { ...DEFAULT_PATH_POLICY, ...(this._serverPolicy || {}), ...this._optionPolicy };
  }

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
    if (typeof globalThis.addEventListener === 'function' && !this._onlineHandler) {
      this._onlineHandler = () => this._onNetworkOnline();
      globalThis.addEventListener('online', this._onlineHandler);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !this._visibilityHandler) {
      this._visibilityHandler = () => { if (document.visibilityState === 'visible') this._onNetworkOnline(); };
      document.addEventListener('visibilitychange', this._visibilityHandler);
    }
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
    if (this._onlineHandler && typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('online', this._onlineHandler);
      this._onlineHandler = null;
    }
    if (this._visibilityHandler && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this._visibilityHandler);
      this._visibilityHandler = null;
    }
    this._clearReconnect({ countCancel: false, resetAttempts: true });
    this._reprobeInFlight = false;
    this._renegotiating.clear();
    if (this._abort) this._abort.abort();
    this._abort = null;
    for (const id of [...this.links.keys()]) this._dropLink(id);
    this.pathState = 'idle';
  }

  /* ------------------------------ path state ------------------------------ */

  _computePathState() {
    if (this.forceRelay) return 'idle';
    const hostId = this.hostPeerId;
    if (!hostId || hostId === this.peerId) return 'idle';
    const link = this.links.get(hostId);
    if (!link) return this.running ? 'signal-only' : 'idle';
    const open = !!(link.dc && link.dc.readyState === 'open');
    if (open) return link.relayCandidate ? 'turn' : 'direct';
    if (link.attempt && !link.attempt.settled) return link.attempt.mode === 'relay' ? 'turn-probing' : 'direct-probing';
    return 'signal-only';
  }

  _updatePathState(reason = null) {
    const next = this._computePathState();
    if (next === this.pathState) return next;
    const prev = this.pathState;
    this.pathState = next;
    this._emit('path', {
      state: next,
      from: prev,
      to: next,
      reason,
      attemptMode: this._currentAttemptMode,
      natMapping: this.natMapping,
      at: Date.now(),
    });
    return next;
  }

  _resetFailureState() {
    this.consecutiveFailures = 0;
    this.turnUnavailable = false;
    this._needsCredentialRefresh = false;
  }

  /* ------------------------------ auto reconnect ------------------------------ */

  _reconnectDelayMs(attemptIndex) {
    const base = Math.min(this.reconnectMaxMs, this.reconnectMinMs * (2 ** Math.min(Math.max(0, attemptIndex), 30)));
    const raw = Number(this._random());
    const normalized = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
    const jitter = (normalized * 2 - 1) * this.reconnectJitter;
    return Math.max(0, Math.min(this.reconnectMaxMs, Math.round(base * (1 + jitter))));
  }

  /** Slow-retry delay: iceReprobeMs * 2^(failures-3), capped at reprobeMaxMs. */
  _slowReprobeDelayMs() {
    const policy = this._policy();
    const base = this.iceReprobeMs > 0 ? this.iceReprobeMs : DEFAULT_ICE_REPROBE_MS;
    const maxMs = Math.max(base, Number(policy.reprobeMaxMs) || base);
    const step = Math.max(0, Math.min(30, this.consecutiveFailures - 3));
    return Math.min(maxMs, Math.round(base * (2 ** step)));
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

  /** Arm one jittered exponential-backoff (or slow-tier) reconnect timer for the guest->host link. */
  _scheduleReconnect(peerId, reason = 'link-failed') {
    if (!this.reconnect || !this.running || this.forceRelay) return false;
    if (!peerId || peerId === this.peerId || peerId !== this.hostPeerId) return false;
    if (!this.peers.some((p) => p.peerId === peerId)) return false;
    if (this._reconnectTimer) return false;
    const slow = this.consecutiveFailures >= 3 && this.iceReprobeBackoff;
    const delay = slow ? this._slowReprobeDelayMs() : this._reconnectDelayMs(this._reconnectAttempts);
    this._reconnectPeerId = peerId;
    this.reconnectLastReason = reason;
    this.reconnectLastDelayMs = delay;
    this.reconnectScheduled += 1;
    const timer = setTimeout(() => this._onReconnectTick(), delay);
    unrefTimer(timer);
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
    // Defensive: never preempt an in-flight attempt before its own deadline.
    const existing = this.links.get(peerId);
    if (existing && existing.attempt && !existing.attempt.settled && Date.now() < existing.attempt.deadlineAt) {
      this._scheduleReconnect(peerId, this.reconnectLastReason || 'link-failed');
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
    // No unconditional watchdog re-arm: a successful offer is governed by its attempt
    // deadline (fail -> _scheduleReconnect), never by a timer that would drop the link.
  }

  _onNetworkOnline() {
    if (!this.running || this.forceRelay) return;
    this._resetFailureState();
    const hostId = this.hostPeerId;
    if (!hostId || hostId === this.peerId) return;
    if (this.isOpen(hostId)) return;
    const link = this.links.get(hostId);
    if (link && link.attempt && !link.attempt.settled) return; // keep an in-flight probe alive
    this._clearReconnect({ countCancel: false, resetAttempts: true });
    this._offerToHost();
  }

  /* ------------------------------ ICE re-probing ------------------------------ */

  _startReprobeTimer() {
    if (this._reprobeTimer || !this.running || this.forceRelay || this.iceReprobeMs <= 0) return;
    const timer = setInterval(() => this._onReprobeTick(), this.iceReprobeMs);
    this._reprobeTimer = timer;
    unrefTimer(timer);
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

  _clearRestartState(link) {
    if (!link) return;
    if (link.restartTimer) { clearTimeout(link.restartTimer); link.restartTimer = null; }
    link.restartUntil = 0;
  }

  _armRestartCheck(link) {
    const policy = this._policy();
    if (link.restartTimer) clearTimeout(link.restartTimer);
    const timer = setTimeout(() => { this._checkRestartOutcome(link); }, policy.restartProbeMs);
    unrefTimer(timer);
    link.restartTimer = timer;
  }

  async _checkRestartOutcome(link) {
    if (!link) return;
    link.restartTimer = null;
    if (!this.running || this.links.get(link.remoteId) !== link) return;
    try {
      const stats = await link.pc.getStats();
      if (!this.running || this.links.get(link.remoteId) !== link) return;
      const path = candidatePairPath(stats);
      if (path) this._applyPairPath(link, path);
      if (path && !path.isRelay) {
        this._updatePathState('restart-direct');
      } else {
        this.restartTimeouts += 1;
        this._updatePathState('restart-still-relay');
      }
    } catch {
      this.restartTimeouts += 1;
    }
  }

  _applyPairPath(link, path) {
    if (!link || !path) return;
    link.pairPath = path;
    link.relayCandidate = !!path.isRelay;
    this.lastPair = { ...path };
    if (!path.isRelay) this._clearRestartState(link);
  }

  async _refreshLinkPath(link) {
    if (!link || this.links.get(link.remoteId) !== link) return;
    try {
      const stats = await link.pc.getStats();
      if (!this.running || this.links.get(link.remoteId) !== link) return;
      const path = candidatePairPath(stats);
      if (path) this._applyPairPath(link, path);
      this._updatePathState(path ? (path.isRelay ? 'pair-relay' : 'pair-direct') : 'pair-unknown');
    } catch { /* best effort */ }
  }

  /**
   * Periodic direct-path re-probe (default every iceReprobeMs, guests only):
   * - an in-flight attempt or a pending retry timer is never preempted (skip);
   * - no link / attempt / pending timer: issue one fresh direct offer;
   * - open DataChannel selected through a TURN relay candidate: in-place ICE restart
   *   (does not drop the existing DataChannel or emit link-down), gated by restartProbeMs;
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
      if (link && link.attempt && !link.attempt.settled) {
        this.iceReprobeSkips += 1;
        return { action: 'busy' };
      }
      if (this._reconnectTimer) {
        this.iceReprobeSkips += 1;
        return { action: 'waiting' };
      }
      this.iceReprobeOffers += 1;
      this._offerToHost();
      return { action: 'offer' };
    }
    let isRelay = false;
    try {
      const stats = await link.pc.getStats();
      if (!this.running || this.links.get(hostId) !== link) {
        this.iceReprobeSkips += 1;
        return { action: 'stale' };
      }
      const path = candidatePairPath(stats);
      if (path) this._applyPairPath(link, path);
      isRelay = !!(path && path.isRelay);
    } catch {
      this.iceReprobeErrors += 1;
      return { action: 'error' };
    }
    link.relayCandidate = isRelay;
    this._updatePathState(isRelay ? 'pair-relay' : 'pair-direct');
    if (!isRelay) {
      this._clearRestartState(link);
      this.iceReprobeSkips += 1;
      return { action: 'direct' };
    }
    if (this._renegotiating.has(hostId)) {
      this.iceReprobeSkips += 1;
      return { action: 'busy' };
    }
    const policy = this._policy();
    if (link.restartUntil && Date.now() < link.restartUntil) {
      this.iceReprobeSkips += 1;
      return { action: 'busy' };
    }
    this._renegotiating.add(hostId);
    this.iceReprobeRestarts += 1;
    this.restarts += 1;
    link.restartUntil = Date.now() + policy.restartProbeMs;
    this._armRestartCheck(link);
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
      this._clearRestartState(link);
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

  /* ------------------------------ ICE config / policy ------------------------------ */

  _sanitizePolicy(raw) {
    if (!raw || typeof raw !== 'object') return null;
    /** @type {Record<string, number>} */
    const out = {};
    for (const key of NUMERIC_POLICY_KEYS) {
      if (Number.isFinite(raw[key]) && raw[key] >= 0) out[key] = Math.floor(raw[key]);
    }
    if (Number.isInteger(raw.relayOnlyAfterFailures) && raw.relayOnlyAfterFailures >= 1) out.relayOnlyAfterFailures = raw.relayOnlyAfterFailures;
    if (Number.isInteger(raw.reprobeBaseMs) && raw.reprobeBaseMs >= 0) out.reprobeBaseMs = raw.reprobeBaseMs;
    return Object.keys(out).length ? out : null;
  }

  _applyServerPolicy(policy) {
    this._serverPolicy = policy;
    if (!this._iceReprobeExplicit && Number.isFinite(policy.reprobeBaseMs) && policy.reprobeBaseMs !== this.iceReprobeMs) {
      const prev = this.iceReprobeMs;
      this.iceReprobeMs = policy.reprobeBaseMs;
      if (this.running && (prev > 0 || this.iceReprobeMs > 0)) {
        this._stopReprobeTimer();
        this._startReprobeTimer();
      }
    }
  }

  _stunDestinationCount() {
    const urls = Array.isArray(this._iceMeta && this._iceMeta.stunUrls) ? this._iceMeta.stunUrls : [];
    const hosts = new Set();
    for (const url of urls) {
      const m = /^stuns?:([^:?/]+)(?::\d+)?/i.exec(String(url).trim());
      if (m) hosts.add(m[1].toLowerCase());
    }
    return hosts.size;
  }

  /**
   * Fetch ICE servers (cached, but re-fetched when TURN credentials approach their TTL
   * or a caller forces a refresh after a TURN-less candidate gathering with TURN configured).
   */
  async _rtcConfig({ force = false } = {}) {
    const now = Date.now();
    const policy = this._policy();
    const meta = this._iceMeta;
    let nearExpiry = false;
    if (meta && meta.ttlSec > 0) {
      const remainingMs = meta.ttlSec * 1000 - (now - meta.fetchedAt);
      if (meta.hasTurn && remainingMs < policy.credentialRefreshMarginMs) nearExpiry = true;
    }
    if (force || !this._icePromise || nearExpiry) {
      const hadCached = !!this._icePromise;
      this._icePromise = this.api.ice()
        .then((r) => {
          const servers = Array.isArray(r && r.iceServers) ? r.iceServers : [];
          const hasTurn = !!(r && r.hasTurn);
          let stunUrls = Array.isArray(r && r.stunUrls) ? r.stunUrls.filter(Boolean) : [];
          if (!stunUrls.length) {
            for (const server of servers) {
              if (!server || server.username || server.credential) continue;
              const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
              for (const url of urls) if (typeof url === 'string' && /^stuns?:/i.test(url)) stunUrls.push(url);
            }
          }
          this._iceMeta = {
            fetchedAt: Date.now(),
            ttlSec: Number(r && r.ttlSec) > 0 ? Number(r.ttlSec) : 0,
            hasTurn,
            stunUrls,
          };
          this.hasTurn = hasTurn;
          if (hadCached) this.turnCredentialRefreshCount += 1;
          const serverPolicy = this._sanitizePolicy(r && r.pathPolicy);
          if (serverPolicy) this._applyServerPolicy(serverPolicy);
          // Fresh credentials make TURN worth another try; keep failure counters so
          // escalation to relay-only is not undone by the refresh itself.
          this.turnUnavailable = false;
          this._needsCredentialRefresh = false;
          return { iceServers: servers, hasTurn };
        })
        .catch(() => {
          this._icePromise = null;
          this.hasTurn = false;
          return { iceServers: [], hasTurn: false };
        });
    }
    return this._icePromise;
  }

  _nextAttemptMode() {
    const policy = this._policy();
    if (this.forceIcePolicy === 'relay' && this.hasTurn) return 'relay';
    if (!this.hasTurn || this.turnUnavailable) return 'all';
    if (this.consecutiveFailures >= policy.relayOnlyAfterFailures) return 'relay';
    return 'all';
  }

  /* ------------------------------ attempt lifecycle ------------------------------ */

  _armAttempt(link, mode) {
    const policy = this._policy();
    const now = Date.now();
    const deadlineMs = mode === 'relay' ? policy.turnProbeMs : policy.directProbeMs;
    const attempt = {
      mode,
      startedAt: now,
      deadlineAt: now + deadlineMs,
      settled: false,
      gatherDone: false,
      gatherTimer: null,
      deadlineTimer: null,
    };
    link.attempt = attempt;
    this.attempts += 1;
    this._currentAttemptMode = mode;
    this._updatePathState('attempt-start');
    attempt.gatherTimer = unrefTimer(setTimeout(() => { this._collectAttemptDiagnostics(link); }, policy.gatherBudgetMs));
    attempt.deadlineTimer = unrefTimer(setTimeout(() => { this._onAttemptDeadline(link); }, deadlineMs));
  }

  _clearAttemptTimers(link) {
    const attempt = link && link.attempt;
    if (!attempt) return;
    if (attempt.gatherTimer) { clearTimeout(attempt.gatherTimer); attempt.gatherTimer = null; }
    if (attempt.deadlineTimer) { clearTimeout(attempt.deadlineTimer); attempt.deadlineTimer = null; }
  }

  _clearLinkTimers(link) {
    if (!link) return;
    this._clearAttemptTimers(link);
    if (link.stableTimer) { clearTimeout(link.stableTimer); link.stableTimer = null; }
    if (link.restartTimer) { clearTimeout(link.restartTimer); link.restartTimer = null; }
  }

  async _collectAttemptDiagnostics(link) {
    if (!link || this.links.get(link.remoteId) !== link) return;
    const attempt = link.attempt;
    if (attempt) {
      if (attempt.gatherTimer) { clearTimeout(attempt.gatherTimer); attempt.gatherTimer = null; }
      attempt.gatherDone = true;
    }
    try {
      const stats = await link.pc.getStats();
      if (this.links.get(link.remoteId) !== link) return;
      const summary = summarizeIceStats(stats);
      this.candidates = summary;
      this.hasIpv6 = !!summary.globalIpv6;
      const stunCount = this._stunDestinationCount();
      this.natMappingByFamily = inferNatBehaviorByFamily(stats, { stunUrlCount: stunCount });
      this.natMapping = inferNatBehavior(stats, { stunUrlCount: stunCount });
      // Only all-mode attempts can reveal stale TURN credentials via missing relay
      // candidates; a relay-only attempt already knows TURN itself is not working.
      if (link.mode !== 'relay' && this._iceMeta && this._iceMeta.hasTurn && summary.relay === 0) {
        this._needsCredentialRefresh = true;
      }
      const open = !!(link.dc && link.dc.readyState === 'open');
      const path = candidatePairPath(stats);
      if (path && open) this._applyPairPath(link, path);
      if (open) this._updatePathState('gather-done');
    } catch { /* best effort */ }
  }

  _onAttemptDeadline(link) {
    if (!this.running) return;
    if (this.links.get(link.remoteId) !== link) return;
    const attempt = link.attempt;
    if (!attempt || attempt.settled) return;
    this._failAttempt(link, 'attempt-timeout', { timeout: true });
  }

  _failAttempt(link, reason, { timeout = false, countFailure = true } = {}) {
    if (!link || this.links.get(link.remoteId) !== link) return false;
    const remoteId = link.remoteId;
    const attempt = link.attempt;
    if (attempt) {
      attempt.settled = true;
      this._clearAttemptTimers(link);
    }
    if (timeout) this.attemptTimeouts += 1;
    if (countFailure) {
      this.attemptFailures += 1;
      this.consecutiveFailures += 1;
      if (attempt && attempt.mode === 'relay') this.turnUnavailable = true;
    }
    this._dropLink(remoteId, { reason });
    this._updatePathState(reason);
    if (this.reconnect && !this.forceRelay) this._scheduleReconnect(remoteId, reason);
    return true;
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
      if (hostChanged) this._resetFailureState();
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
        if (from === this.hostPeerId) {
          this._clearReconnect({ resetAttempts: true });
          this._resetFailureState();
        }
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

  _newLink(remoteId, cfg, { mode = 'all' } = {}) {
    const rtcConfig = { iceServers: cfg && Array.isArray(cfg.iceServers) ? cfg.iceServers : [] };
    if (mode === 'relay') rtcConfig.iceTransportPolicy = 'relay';
    const pc = new RTCPeerConnection(rtcConfig);
    const link = {
      remoteId,
      pc,
      dc: null,
      pending: [],
      open: false,
      relayCandidate: false,
      pairPath: null,
      attempt: null,
      mode,
      stableTimer: null,
      stableOpen: false,
      restartTimer: null,
      restartUntil: 0,
    };
    pc.onicecandidate = (e) => {
      if (!e.candidate || !this.running) return;
      const cand = typeof e.candidate.toJSON === 'function' ? e.candidate.toJSON() : e.candidate;
      this._signalCandidate(remoteId, cand).catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if ((state === 'failed' || state === 'closed') && this.links.get(remoteId) === link) {
        this._failAttempt(link, `pc-${state}`);
      }
    };
    this.links.set(remoteId, link);
    return link;
  }

  /** Send one candidate; retries once on 429 honoring Retry-After (bounded). */
  async _signalCandidate(remoteId, cand) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.api.signal({ type: 'candidate', to: remoteId, data: cand });
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 429 && attempt === 0) {
          const retryMs = Math.min(2000, Math.max(100, (Number(err.retryAfterSec) || 1) * 1000));
          await new Promise((r) => setTimeout(r, retryMs));
          if (!this.running) return false;
          continue;
        }
        this.candidateSignalErrors += 1;
        return false;
      }
    }
    return false;
  }

  _bindDc(link, dc) {
    link.dc = dc;
    dc.onopen = () => {
      link.open = true;
      if (link.attempt) {
        link.attempt.settled = true;
        this._clearAttemptTimers(link);
        link.attempt = null;
      }
      const policy = this._policy();
      const finalizeStable = () => {
        if (this.links.get(link.remoteId) !== link || !link.open) return;
        if (!link.dc || link.dc.readyState !== 'open') return;
        link.stableOpen = true;
        this.consecutiveFailures = 0;
        this.turnUnavailable = false;
      };
      if (policy.minStableOpenMs <= 0) {
        finalizeStable();
      } else {
        link.stableTimer = unrefTimer(setTimeout(finalizeStable, policy.minStableOpenMs));
      }
      this._collectAttemptDiagnostics(link);
      this._refreshLinkPath(link);
      if (link.remoteId === this.hostPeerId) {
        const recovered = this._reconnectAttempts > 0 || this._reconnectPeerId === link.remoteId;
        this._clearReconnect({ countCancel: false, resetAttempts: true });
        if (recovered) {
          this.reconnectSuccesses += 1;
          this._emit('reconnect', { peerId: link.remoteId });
        }
      }
      this._updatePathState('link-open');
      this._emit('link', { peerId: link.remoteId, open: true });
    };
    dc.onclose = () => {
      link.open = false;
      this._emit('link', { peerId: link.remoteId, open: false });
      if (this.links.get(link.remoteId) === link) {
        this._failAttempt(link, 'dc-closed');
      }
    };
    dc.onmessage = (e) => {
      let data;
      try { data = JSON.parse(e.data); } catch { return; }
      this._emit('message', { from: link.remoteId, data, via: 'dc' });
    };
  }

  _dropLink(peerId, { reason = 'link-dropped' } = {}) {
    const link = this.links.get(peerId);
    this._renegotiating.delete(peerId);
    if (!link) return;
    if (link.attempt && !link.attempt.settled) this.attemptCancels += 1;
    this.links.delete(peerId);
    this._clearLinkTimers(link);
    try {
      if (link.dc) { link.dc.onopen = null; link.dc.onclose = null; link.dc.onmessage = null; }
      link.pc.onicecandidate = null;
      link.pc.onconnectionstatechange = null;
      link.pc.ondatachannel = null;
      link.pc.close();
    } catch { /* ignore */ }
    if (link.open) this._emit('link', { peerId, open: false });
    this._updatePathState(reason);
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
    let link = null;
    try {
      this._dropLink(hostId);
      const cfg = await this._rtcConfig({ force: this._needsCredentialRefresh });
      if (!this.running || this.hostPeerId !== hostId) return false;
      const mode = this._nextAttemptMode();
      if (mode === 'relay') this.relayOnlyAttempts += 1;
      link = this._newLink(hostId, cfg, { mode });
      const dc = link.pc.createDataChannel('party', { ordered: true });
      this._bindDc(link, dc);
      const offer = await link.pc.createOffer();
      await link.pc.setLocalDescription(offer);
      this._armAttempt(link, mode);
      await this.api.signal({ type: 'offer', to: hostId, data: { sdp: link.pc.localDescription } });
      return true;
    } catch {
      /* relay fallback still works; retry the WebRTC path with backoff */
      if (link && this.links.get(hostId) === link) this._failAttempt(link, 'offer-failed', { countFailure: false });
      else this._scheduleReconnect(hostId, 'offer-failed');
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
    const slowTier = this.consecutiveFailures >= 3 && this.iceReprobeBackoff;
    const relayPair = !!(this.lastPair && this.lastPair.isRelay);
    return {
      forceRelay: this.forceRelay,
      links: this.links.size,
      open,
      relayTx: this.relayTx,
      relayRx: this.relayRx,
      iceReprobeMs: this.iceReprobeMs,
      iceReprobeBackoff: this.iceReprobeBackoff,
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
      // NAT traversal path state / observations
      pathState: this.pathState,
      consecutiveFailures: this.consecutiveFailures,
      reprobeDelayMs: slowTier ? this._slowReprobeDelayMs() : this.iceReprobeMs,
      natMapping: this.natMapping,
      natMappingByFamily: { ...this.natMappingByFamily },
      candidates: this.candidates ? { ...this.candidates } : null,
      lastPair: this.lastPair ? { ...this.lastPair } : null,
      hasTurn: this.hasTurn,
      hasIpv6: this.hasIpv6,
      turnRelayLinks: relayCandidateLinks,
      turnBytesSent: relayPair ? (Number(this.lastPair.bytesSent) || 0) : 0,
      turnBytesReceived: relayPair ? (Number(this.lastPair.bytesReceived) || 0) : 0,
      turnCredentialAgeSec: this._iceMeta ? Math.max(0, Math.floor((Date.now() - this._iceMeta.fetchedAt) / 1000)) : null,
      turnCredentialRefreshCount: this.turnCredentialRefreshCount,
      turnUnavailable: this.turnUnavailable,
      attempts: this.attempts,
      attemptTimeouts: this.attemptTimeouts,
      attemptFailures: this.attemptFailures,
      attemptCancels: this.attemptCancels,
      relayOnlyAttempts: this.relayOnlyAttempts,
      restarts: this.restarts,
      restartTimeouts: this.restartTimeouts,
      candidateSignalErrors: this.candidateSignalErrors,
      pathPolicy: this._policy(),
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