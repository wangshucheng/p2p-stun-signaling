/**
 * Aggregate-only NAT path metrics (docs/nat-traversal-flow.md §7).
 *
 * Clients that observe a `path` event in PartyMesh may POST a small summary to
 * `POST /api/metrics/path` when the host enables `metrics.path.enabled`. This store keeps
 * aggregate counters in memory (no room ids, no IPs, no per-event timestamp log; a bounded
 * in-memory Set of up to maxPeers reporter peerId strings is kept only to compute the `peers`
 * count and is never returned in snapshots, persisted, or transmitted) and bounds its key
 * space so a misbehaving client cannot grow memory without limit.
 */

export const PATH_STATES = Object.freeze([
  'idle',
  'direct-probing',
  'turn-probing',
  'direct',
  'turn',
  'signal-only',
]);
export const PATH_NAT_MAPPINGS = Object.freeze(['eim', 'adm', 'unknown']);
export const PATH_ATTEMPT_MODES = Object.freeze(['all', 'relay']);

const STATE_SET = new Set(PATH_STATES);
const NAT_SET = new Set(PATH_NAT_MAPPINGS);
const MODE_SET = new Set(PATH_ATTEMPT_MODES);
const MAX_REASON_LEN = 64;
const MAX_REASONS = 64;
const MAX_EVENTS_PER_REQUEST = 32;
const MAX_PEERS_DEFAULT = 5000;

function bump(obj, key) {
  obj[key] = (obj[key] || 0) + 1;
}

function parseEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'event must be an object' };
  const state = raw.state;
  if (typeof state !== 'string' || !STATE_SET.has(state)) return { error: 'invalid state' };
  const out = { state };
  for (const field of ['from', 'to']) {
    if (raw[field] === undefined || raw[field] === null) continue;
    if (typeof raw[field] !== 'string' || !STATE_SET.has(raw[field])) return { error: `invalid ${field}` };
    out[field] = raw[field];
  }
  if (raw.attemptMode !== undefined && raw.attemptMode !== null) {
    if (typeof raw.attemptMode !== 'string' || !MODE_SET.has(raw.attemptMode)) return { error: 'invalid attemptMode' };
    out.attemptMode = raw.attemptMode;
  }
  if (raw.natMapping !== undefined && raw.natMapping !== null) {
    if (typeof raw.natMapping !== 'string' || !NAT_SET.has(raw.natMapping)) return { error: 'invalid natMapping' };
    out.natMapping = raw.natMapping;
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') return { error: 'invalid reason' };
    const reason = raw.reason.trim().slice(0, MAX_REASON_LEN);
    if (reason) out.reason = reason;
  }
  if (raw.at !== undefined && raw.at !== null) {
    if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return { error: 'invalid at' };
    out.at = raw.at;
  }
  return { event: out };
}

export class PathMetrics {
  constructor({ now = () => Date.now(), maxPeers = MAX_PEERS_DEFAULT } = {}) {
    this.now = now;
    this.maxPeers = Number.isInteger(maxPeers) && maxPeers > 0 ? maxPeers : MAX_PEERS_DEFAULT;
    this._peers = new Set();
    this._stats = {
      received: 0,
      accepted: 0,
      rejected: 0,
      byState: {},
      byNatMapping: {},
      byAttemptMode: {},
      byTransition: {},
      byReason: {},
    };
    this._lastAt = null;
    this._lastAtSeen = null;
  }

  /**
   * Accept `{ events: [...] }`, `{ event: {...} }` or a single event-shaped body.
   * Returns `{ ok: true, accepted }` or `{ ok: false, error }`; all-or-nothing validation.
   */
  record(peerId, body) {
    let list;
    if (body && Array.isArray(body.events)) list = body.events;
    else if (body && body.event && typeof body.event === 'object') list = [body.event];
    else list = [body];
    if (list.length === 0) { this._stats.rejected += 1; return { ok: false, error: 'no events' }; }
    if (list.length > MAX_EVENTS_PER_REQUEST) { this._stats.rejected += 1; return { ok: false, error: 'too many events' }; }
    const parsed = [];
    for (const raw of list) {
      const res = parseEvent(raw);
      if (res.error) { this._stats.rejected += 1; return { ok: false, error: res.error }; }
      parsed.push(res.event);
    }
    if (this._stats.received + parsed.length > Number.MAX_SAFE_INTEGER - 1024) {
      // Counter overflow guard: reset counters rather than losing Number safety.
      this._stats.byState = {};
      this._stats.byNatMapping = {};
      this._stats.byAttemptMode = {};
      this._stats.byTransition = {};
      this._stats.byReason = {};
      this._stats.received = 0;
      this._stats.accepted = 0;
      this._stats.rejected = 0;
      this._lastAt = null;
    }
    if (typeof peerId === 'string' && peerId && this._peers.size < this.maxPeers) this._peers.add(peerId);
    for (const ev of parsed) {
      this._stats.received += 1;
      this._stats.accepted += 1;
      bump(this._stats.byState, ev.state);
      if (ev.natMapping) bump(this._stats.byNatMapping, ev.natMapping);
      if (ev.attemptMode) bump(this._stats.byAttemptMode, ev.attemptMode);
      if (ev.from && ev.to) bump(this._stats.byTransition, ev.from + '->' + ev.to);
      if (ev.reason) {
        const key = ev.reason in this._stats.byReason || Object.keys(this._stats.byReason).length < MAX_REASONS
          ? ev.reason
          : 'other';
        bump(this._stats.byReason, key);
      }
      if (typeof ev.at === 'number') {
        const t = Math.min(Math.max(0, Math.trunc(ev.at)), 8640000000000000);
        if (this._lastAt === null || t > this._lastAt) this._lastAt = t;
      }
    }
    this._lastAtSeen = this.now();
    return { ok: true, accepted: parsed.length };
  }

  snapshot() {
    const s = this._stats;
    return {
      enabled: true,
      peers: this._peers.size,
      received: s.received,
      accepted: s.accepted,
      rejected: s.rejected,
      byState: { ...s.byState },
      byNatMapping: { ...s.byNatMapping },
      byAttemptMode: { ...s.byAttemptMode },
      byTransition: { ...s.byTransition },
      byReason: { ...s.byReason },
      lastAt: this._lastAt,
      lastSeenAt: this._lastAtSeen ?? null,
    };
  }
}