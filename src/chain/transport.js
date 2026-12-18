import { bytesEqual, bytesToHex, hexToBytes } from './bytes.js';

/**
 * Envelope key reserved for chain messages inside PartyMesh JSON payloads.
 * Game protocol messages use `k` and never collide with this key.
 */
export const CHAIN_ENVELOPE_KEY = '__chainMsg';
export const CHAIN_ENVELOPE_VERSION = 1;

export const DEFAULT_CHUNK_BYTES = 2048;
export const DEFAULT_MAX_MESSAGE_BYTES = 256 * 1024;
export const DEFAULT_MAX_FRAGMENTS = 128;
export const DEFAULT_FRAGMENT_TTL_MS = 30000;
export const DEFAULT_MAX_IN_FLIGHT = 64;
export const DEFAULT_ACK_TIMEOUT_MS = 200;
export const DEFAULT_ACK_MAX_RETRIES = 3;
export const DEFAULT_MAX_DELIVERED_IDS = 256;
export const DEFAULT_RELIABLE_MAX_PENDING = 64;
export const DEFAULT_DELIVERED_ID_TTL_MS = 30000;
export const DEFAULT_RELAY_FALLBACK_ON_RETRY = true;

function toUint8(bytes, label = 'bytes') {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError(`${label} must be a Uint8Array`);
}

function assertPositiveInt(value, name, min = 1) {
  if (!Number.isInteger(value) || value < min) throw new RangeError(`${name} must be an integer >= ${min}`);
}

/**
 * True for any object carrying our envelope key, including malformed payloads
 * (so the receiver can count and reject them instead of silently ignoring).
 */
export function isChainEnvelope(data) {
  return !!(data && typeof data === 'object' && !Array.isArray(data)
    && Object.prototype.hasOwnProperty.call(data, CHAIN_ENVELOPE_KEY));
}

/**
 * Split one opaque byte message into JSON-safe hex envelopes.
 * Each envelope fits well below the default signaling relay byte limit.
 * An empty byte array produces one valid empty fragment.
 * When `ack` is true every fragment carries `a: 1`, asking the receiver to
 * send a transport-level ACK envelope after delivering the complete message.
 */
export function splitChainMessage(bytes, { msgId, chunkBytes = DEFAULT_CHUNK_BYTES, ack = false } = {}) {
  const buf = toUint8(bytes, 'chain message');
  assertPositiveInt(chunkBytes, 'chunkBytes');
  if (typeof msgId !== 'string' || msgId.length < 1 || msgId.length > 128) {
    throw new TypeError('msgId must be a 1..128 character string');
  }
  if (typeof ack !== 'boolean') throw new TypeError('ack must be a boolean');
  const n = Math.max(1, Math.ceil(buf.length / chunkBytes));
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const start = i * chunkBytes;
    const chunk = buf.subarray(start, Math.min(buf.length, start + chunkBytes));
    const env = {
      v: CHAIN_ENVELOPE_VERSION,
      id: msgId,
      i,
      n,
      len: buf.length,
      d: bytesToHex(chunk),
    };
    if (ack) env.a = 1;
    out.push({ [CHAIN_ENVELOPE_KEY]: env });
  }
  return out;
}

function ackEnvelope(msgId) {
  return {
    [CHAIN_ENVELOPE_KEY]: {
      v: CHAIN_ENVELOPE_VERSION,
      t: 'ack',
      id: msgId,
    },
  };
}

function normalizePeerMap(peerIds) {
  if (!Array.isArray(peerIds) && (!peerIds || typeof peerIds !== 'object')) {
    throw new TypeError('peerIds must be an array or an object mapping logical ids to mesh peerIds');
  }
  const entries = Array.isArray(peerIds)
    ? peerIds.map((peerId, index) => [index, peerId])
    : Object.entries(peerIds);
  const byLogical = new Map();
  const byPeer = new Map();
  for (const [rawKey, peerId] of entries) {
    if (peerId === null || peerId === undefined || peerId === '') continue;
    if (typeof peerId !== 'string') throw new TypeError('peerIds values must be strings');
    const logical = Array.isArray(peerIds)
      ? rawKey
      : (/^\d+$/.test(rawKey) ? Number(rawKey) : rawKey);
    if (byPeer.has(peerId)) throw new Error(`duplicate mesh peerId in mapping: ${peerId}`);
    byLogical.set(logical, peerId);
    byPeer.set(peerId, logical);
  }
  return { byLogical, byPeer };
}

/**
 * Adapter that carries lockstep chain binary messages over an existing PartyMesh
 * DataChannel / relay transport. It is a pure application layer:
 *
 * - `send(bytes, { to })` maps logical miner ids to mesh peerIds and pushes
 *   hex fragments through `mesh.sendTo(peerId, envelope)` in order per peer.
 * - `send(bytes)` broadcasts: the room host uses `mesh.sendBroadcast` once per
 *   fragment; guests fan out targeted `sendTo` calls to every mapped peer
 *   (a guest's PartyMesh.sendBroadcast only reaches the host).
 * - `receive(data, fromPeerId, via)` validates and reassembles fragments with
 *   strict bounds on fragment count, message bytes, in-flight buffers and TTL.
 *   Unknown/malformed/conflicting fragments are counted and dropped.
 * - Link close, reset/bye/peer-left clear incomplete buffers and emit
 *   `peer-down`; a later link open emits `peer-up` so the chain layer can
 *   resend `SYNC_REQ`.
 * - Optional reliable mode (`reliable` constructor option or per-send override)
 *   marks fragments with `a:1`; the receiver emits a small ACK envelope after a
 *   complete delivery and suppresses duplicate retransmissions using a bounded
 *   delivered-id cache. The sender retries pending per-peer messages with
 *   `ackTimeoutMs` / `ackMaxRetries` bounds when `prune(now)` runs; peer-down or
 *   detach cancels pending entries. ACKs are advisory application-layer
 *   envelopes (not signed, not a QUIC replacement) and stay opt-in so legacy
 *   peers and deterministic tests remain unchanged.
 */
export class MeshChainTransport {
  constructor({
    mesh,
    localId,
    peerIds = [],
    localPeerId = null,
    onMessage = () => {},
    onEvent = () => {},
    chunkBytes = DEFAULT_CHUNK_BYTES,
    maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
    maxFragments = DEFAULT_MAX_FRAGMENTS,
    fragmentTtlMs = DEFAULT_FRAGMENT_TTL_MS,
    maxInFlight = DEFAULT_MAX_IN_FLIGHT,
    reliable = false,
    ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS,
    ackMaxRetries = DEFAULT_ACK_MAX_RETRIES,
    maxDeliveredIds = DEFAULT_MAX_DELIVERED_IDS,
    reliableMaxPending = DEFAULT_RELIABLE_MAX_PENDING,
    deliveredIdTtlMs = DEFAULT_DELIVERED_ID_TTL_MS,
    relayFallbackOnRetry = DEFAULT_RELAY_FALLBACK_ON_RETRY,
    now = () => Date.now(),
    useHostBroadcast = true,
    autoAttach = true,
  } = {}) {
    if (!mesh || typeof mesh.sendTo !== 'function') throw new TypeError('mesh.sendTo is required');
    if (typeof localId !== 'string' && typeof localId !== 'number') throw new TypeError('localId must be a string or number');
    if (typeof onMessage !== 'function' || typeof onEvent !== 'function') throw new TypeError('callbacks must be functions');
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    assertPositiveInt(chunkBytes, 'chunkBytes');
    assertPositiveInt(maxMessageBytes, 'maxMessageBytes');
    assertPositiveInt(maxFragments, 'maxFragments');
    assertPositiveInt(maxInFlight, 'maxInFlight');
    if (!Number.isFinite(fragmentTtlMs) || fragmentTtlMs < 0) throw new RangeError('fragmentTtlMs must be >= 0');
    if (maxMessageBytes > chunkBytes * maxFragments) {
      throw new RangeError('maxMessageBytes must not exceed chunkBytes * maxFragments');
    }
    if (typeof reliable !== 'boolean') throw new TypeError('reliable must be a boolean');
    if (typeof ackTimeoutMs !== 'number' || !Number.isFinite(ackTimeoutMs) || ackTimeoutMs < 1) {
      throw new RangeError('ackTimeoutMs must be a finite number >= 1');
    }
    if (!Number.isInteger(ackMaxRetries) || ackMaxRetries < 0 || ackMaxRetries > 32) {
      throw new RangeError('ackMaxRetries must be an integer in 0..32');
    }
    if (!Number.isInteger(maxDeliveredIds) || maxDeliveredIds < 1) {
      throw new RangeError('maxDeliveredIds must be an integer >= 1');
    }
    if (!Number.isInteger(reliableMaxPending) || reliableMaxPending < 1) {
      throw new RangeError('reliableMaxPending must be an integer >= 1');
    }
    if (typeof deliveredIdTtlMs !== 'number' || !Number.isFinite(deliveredIdTtlMs) || deliveredIdTtlMs < 0) {
      throw new RangeError('deliveredIdTtlMs must be a finite number >= 0');
    }
    if (typeof relayFallbackOnRetry !== 'boolean') {
      throw new TypeError('relayFallbackOnRetry must be a boolean');
    }

    const { byLogical, byPeer } = normalizePeerMap(peerIds);
    this.mesh = mesh;
    this.localId = localId;
    this.peerIds = byLogical;
    this.chunkBytes = chunkBytes;
    this.maxMessageBytes = maxMessageBytes;
    this.maxFragments = maxFragments;
    this.fragmentTtlMs = fragmentTtlMs;
    this.maxInFlight = maxInFlight;
    this.reliable = reliable;
    this.ackTimeoutMs = ackTimeoutMs;
    this.ackMaxRetries = ackMaxRetries;
    this.maxDeliveredIds = maxDeliveredIds;
    this.reliableMaxPending = reliableMaxPending;
    this.deliveredIdTtlMs = deliveredIdTtlMs;
    this.relayFallbackOnRetry = relayFallbackOnRetry;
    this.useHostBroadcast = !!useHostBroadcast;
    this.selfPeerId = byLogical.get(localId) || localPeerId || mesh.peerId || null;

    this._logicalByPeer = byPeer;
    this._onMessage = onMessage;
    this._onEvent = onEvent;
    this._now = now;
    this._tag = Math.floor(Math.random() * 0xffffffff).toString(36).padStart(7, '0');
    this._seq = 0;
    this._inbound = new Map();
    this._reliable = new Map();
    this._delivered = new Map();
    this._peerQueues = new Map();
    this._broadcastQueue = null;
    this._pendingTasks = new Set();
    this._downPeers = new Set();
    this._unsubscribe = null;
    this._stats = {
      messagesSent: 0,
      messagesReceived: 0,
      chunksSent: 0,
      chunksReceived: 0,
      dcChunks: 0,
      relayChunks: 0,
      broadcastCalls: 0,
      duplicates: 0,
      invalidFragments: 0,
      droppedMessages: 0,
      expiredIncomplete: 0,
      evictedIncomplete: 0,
      resetIncomplete: 0,
      sendErrors: 0,
      unknownTargets: 0,
      peerResets: 0,
      reliableRequests: 0,
      reliableAcked: 0,
      reliableTimedOut: 0,
      reliableCancelled: 0,
      reliableRejected: 0,
      reliableRelayFallbacks: 0,
      retransmitMessages: 0,
      retransmitFragments: 0,
      duplicateDelivered: 0,
      acksSent: 0,
      acksReceived: 0,
      unknownAcks: 0,
    };

    if (autoAttach) this.attach();
  }

  attach() {
    if (this._unsubscribe) return this._unsubscribe;
    if (typeof this.mesh.subscribe !== 'function') return null;
    this._unsubscribe = this.mesh.subscribe((type, payload) => this._onMeshEvent(type, payload));
    return this._unsubscribe;
  }

  detach() {
    if (!this._unsubscribe) return;
    try { this._unsubscribe(); } catch { /* ignore */ }
    this._unsubscribe = null;
    this._cancelReliable(null);
  }

  peerIdFor(logicalId) {
    return this.peerIds.get(logicalId) || null;
  }

  /**
   * Send one chain binary message to a logical peer or broadcast to all mapped
   * peers. Returns true when every fragment was submitted without a transport
   * exception. Without reliable mode there is no ACK, so true does not mean
   * delivered; with reliable mode ACKs and bounded retries are handled by
   * prune(now) and reflected in stats().
   */
  send(bytes, opts = {}) {
    const buf = toUint8(bytes, 'chain message');
    const options = opts || {};
    if (options.reliable !== undefined && typeof options.reliable !== 'boolean') {
      throw new TypeError('reliable must be a boolean');
    }
    const reliable = options.reliable === undefined ? this.reliable : options.reliable;
    const to = options.to === undefined || options.to === null ? null : options.to;
    if (buf.length > this.maxMessageBytes) {
      this._stats.droppedMessages += 1;
      return Promise.resolve(false);
    }

    let targets;
    if (to !== null) {
      const pid = this.peerIds.get(to);
      if (!pid || pid === this.selfPeerId) {
        this._stats.unknownTargets += 1;
        return Promise.resolve(false);
      }
      targets = [pid];
    } else {
      targets = [...this.peerIds.values()].filter((pid) => pid !== this.selfPeerId);
      if (targets.length === 0) return Promise.resolve(false);
    }

    const chunkCount = Math.max(1, Math.ceil(buf.length / this.chunkBytes));
    if (chunkCount > this.maxFragments) {
      this._stats.droppedMessages += 1;
      return Promise.resolve(false);
    }
    if (reliable && this._reliable.size + targets.length > this.reliableMaxPending) {
      this._stats.reliableRejected += 1;
      return Promise.resolve(false);
    }
    let nowMs = 0;
    if (reliable) {
      nowMs = this._now();
      if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0) {
        throw new RangeError('now() must return a finite number >= 0');
      }
    }
    this._seq += 1;
    const msgId = `${this._tag}:${this._seq}`;
    const envelopes = splitChainMessage(buf, {
      msgId,
      chunkBytes: this.chunkBytes,
      ack: reliable,
    });
    this._stats.messagesSent += 1;
    if (reliable) {
      for (const peerId of targets) {
        this._reliable.set(this._reliableKey(peerId, msgId), {
          meshPeerId: peerId,
          logicalTo: this._logicalByPeer.get(peerId),
          msgId,
          envelopes,
          attempts: 1,
          retries: 0,
          nextRetryAt: nowMs + this.ackTimeoutMs,
        });
        this._stats.reliableRequests += 1;
      }
    }

    const useBroadcast = to === null
      && this.useHostBroadcast
      && typeof this.mesh.sendBroadcast === 'function'
      && this.mesh.hostPeerId
      && this.mesh.peerId === this.mesh.hostPeerId;
    if (useBroadcast) return this._enqueueBroadcast(envelopes);

    const tasks = targets.map((peerId) => this._enqueuePeer(peerId, envelopes));
    return Promise.all(tasks).then((results) => results.every(Boolean));
  }

  _reliableKey(meshPeerId, msgId) {
    return `${meshPeerId}\u0000${msgId}`;
  }

  _cancelReliable(meshPeerId) {
    let cancelled = 0;
    if (meshPeerId === null) {
      cancelled = this._reliable.size;
      this._reliable.clear();
    } else {
      for (const [key, entry] of [...this._reliable]) {
        if (entry.meshPeerId === meshPeerId) {
          this._reliable.delete(key);
          cancelled += 1;
        }
      }
    }
    this._stats.reliableCancelled += cancelled;
    return cancelled;
  }

  _sendAck(meshPeerId, msgId) {
    try {
      const pending = this.mesh.sendTo(meshPeerId, ackEnvelope(msgId));
      this._stats.acksSent += 1;
      if (pending && typeof pending.then === 'function') {
        pending.then(() => {}, () => { this._stats.sendErrors += 1; });
      }
    } catch {
      this._stats.sendErrors += 1;
    }
  }

  _track(promise) {
    const tracked = promise.catch(() => false).finally(() => {
      this._pendingTasks.delete(tracked);
    });
    this._pendingTasks.add(tracked);
    return tracked;
  }

  _enqueuePeer(peerId, envelopes, sendOptions = null) {
    const prev = this._peerQueues.get(peerId) || Promise.resolve(true);
    const run = prev.then(async () => {
      let ok = true;
      for (const env of envelopes) {
        try {
          const routedViaDc = sendOptions
            ? await this.mesh.sendTo(peerId, env, sendOptions)
            : await this.mesh.sendTo(peerId, env);
          this._stats.chunksSent += 1;
          if (routedViaDc === true) this._stats.dcChunks += 1;
          else this._stats.relayChunks += 1;
        } catch {
          this._stats.sendErrors += 1;
          ok = false;
        }
      }
      return ok;
    });
    const tracked = this._track(run.then((value) => {
      if (this._peerQueues.get(peerId) === tracked) this._peerQueues.delete(peerId);
      return value;
    }));
    this._peerQueues.set(peerId, tracked);
    return tracked;
  }

  _enqueueBroadcast(envelopes) {
    const prev = this._broadcastQueue || Promise.resolve(true);
    const run = prev.then(async () => {
      let ok = true;
      for (const env of envelopes) {
        try {
          const result = this.mesh.sendBroadcast(env);
          if (result && typeof result.then === 'function') await result;
          this._stats.chunksSent += 1;
          this._stats.broadcastCalls += 1;
        } catch {
          this._stats.sendErrors += 1;
          ok = false;
        }
      }
      return ok;
    });
    const tracked = this._track(run.then((value) => {
      if (this._broadcastQueue === tracked) this._broadcastQueue = null;
      return value;
    }));
    this._broadcastQueue = tracked;
    return tracked;
  }

  /** Wait until all currently queued send tasks settle. */
  async flush() {
    while (this._pendingTasks.size > 0) {
      await Promise.all([...this._pendingTasks].map((p) => p.catch(() => false)));
    }
  }

  /**
   * Feed one mesh message into the adapter. Returns:
   * 'ignored' (not a chain envelope), 'fragment', 'duplicate', 'delivered',
   * 'ack' (a transport-level ACK envelope) or 'invalid'. This is public so
   * tests and custom mesh bindings can call it directly; the constructor's
   * attach() wires it to PartyMesh events.
   */
  receive(data, fromPeerId, via = 'unknown') {
    if (!isChainEnvelope(data)) return 'ignored';
    const logicalFrom = this._logicalByPeer.get(fromPeerId);
    if (logicalFrom === undefined) {
      this._stats.invalidFragments += 1;
      return 'invalid';
    }
    const rawEnv = data[CHAIN_ENVELOPE_KEY];
    const reject = (dropKey = null) => {
      this._stats.invalidFragments += 1;
      if (dropKey && this._inbound.delete(dropKey)) this._stats.droppedMessages += 1;
      return 'invalid';
    };

    // ACK control envelopes are checked before prune() so an ACK arriving at
    // the retry boundary settles the pending entry instead of triggering a retry.
    if (rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)
      && rawEnv.v === CHAIN_ENVELOPE_VERSION && rawEnv.t === 'ack') {
      const keys = Object.keys(rawEnv);
      if (keys.some((k) => k !== 'v' && k !== 't' && k !== 'id')) return reject();
      const ackId = rawEnv.id;
      if (typeof ackId !== 'string' || ackId.length < 1 || ackId.length > 128) return reject();
      const ackKey = this._reliableKey(fromPeerId, ackId);
      if (this._reliable.has(ackKey)) {
        this._reliable.delete(ackKey);
        this._stats.acksReceived += 1;
        this._stats.reliableAcked += 1;
      } else {
        this._stats.unknownAcks += 1;
      }
      return 'ack';
    }

    const env = rawEnv;
    const nowMs = this._now();
    this.prune(nowMs);

    if (!env || typeof env !== 'object' || Array.isArray(env)) return reject();
    if (env.v !== CHAIN_ENVELOPE_VERSION) return reject();
    if (env.t !== undefined) return reject();
    if (env.a !== undefined && env.a !== 1) return reject();
    const wantsAck = env.a === 1;
    const { id, i, n, len, d } = env;
    if (typeof id !== 'string' || id.length < 1 || id.length > 128) return reject();
    if (!Number.isInteger(n) || n < 1 || n > this.maxFragments) return reject();
    if (!Number.isInteger(i) || i < 0 || i >= n) return reject();
    if (!Number.isInteger(len) || len < 0 || len > this.maxMessageBytes) return reject();
    if (typeof d !== 'string' || d.length % 2 !== 0 || d.length / 2 > this.chunkBytes) return reject();
    if (/[^0-9a-f]/.test(d)) return reject();
    let chunk;
    try { chunk = hexToBytes(d); } catch { return reject(); }
    if (chunk.length > this.chunkBytes || chunk.length > len) return reject();
    if (len === 0) {
      if (!(n === 1 && i === 0 && chunk.length === 0)) return reject();
    } else if (chunk.length === 0) {
      return reject();
    }

    const key = `${fromPeerId}\u0000${id}`;
    let entry = this._inbound.get(key);
    if (!entry) {
      if (this._inbound.size >= this.maxInFlight) {
        let oldestKey = null;
        let oldestAt = Infinity;
        for (const [k, candidate] of this._inbound) {
          if (candidate.createdAt < oldestAt) {
            oldestAt = candidate.createdAt;
            oldestKey = k;
          }
        }
        if (oldestKey !== null) {
          this._inbound.delete(oldestKey);
          this._stats.evictedIncomplete += 1;
          this._stats.droppedMessages += 1;
        }
      }
      entry = {
        fromPeerId,
        msgId: id,
        n,
        len,
        ack: wantsAck,
        parts: new Array(n).fill(null),
        received: 0,
        bytes: 0,
        createdAt: nowMs,
      };
      this._inbound.set(key, entry);
    } else if (entry.n !== n || entry.len !== len || entry.ack !== wantsAck) {
      return reject(key);
    }

    const existing = entry.parts[i];
    if (existing) {
      if (bytesEqual(existing, chunk)) {
        this._stats.duplicates += 1;
        return 'duplicate';
      }
      return reject(key);
    }
    if (entry.bytes + chunk.length > entry.len) return reject(key);
    entry.parts[i] = chunk;
    entry.received += 1;
    entry.bytes += chunk.length;
    this._stats.chunksReceived += 1;
    if (entry.received < entry.n) return 'fragment';

    this._inbound.delete(key);
    if (entry.bytes !== entry.len) {
      this._stats.invalidFragments += 1;
      this._stats.droppedMessages += 1;
      return 'invalid';
    }
    const out = new Uint8Array(entry.len);
    let offset = 0;
    for (let index = 0; index < entry.n; index += 1) {
      const part = entry.parts[index];
      if (!part) {
        this._stats.invalidFragments += 1;
        this._stats.droppedMessages += 1;
        return 'invalid';
      }
      out.set(part, offset);
      offset += part.length;
    }
    if (offset !== entry.len) {
      this._stats.invalidFragments += 1;
      this._stats.droppedMessages += 1;
      return 'invalid';
    }
    if (entry.ack) {
      const deliveredKey = this._reliableKey(fromPeerId, entry.msgId);
      const seenAt = this._delivered.get(deliveredKey);
      if (seenAt !== undefined && nowMs - seenAt <= this.deliveredIdTtlMs) {
        this._stats.duplicateDelivered += 1;
        this._sendAck(fromPeerId, entry.msgId);
        return 'duplicate';
      }
      if (seenAt !== undefined) this._delivered.delete(deliveredKey);
      this._delivered.set(deliveredKey, nowMs);
      while (this._delivered.size > this.maxDeliveredIds) {
        const oldest = this._delivered.keys().next().value;
        this._delivered.delete(oldest);
      }
      this._sendAck(fromPeerId, entry.msgId);
    }
    this._stats.messagesReceived += 1;
    this._onMessage(out, logicalFrom, {
      msgId: entry.msgId,
      via,
      fromPeerId,
      chunks: entry.n,
    });
    return 'delivered';
  }

  /**
   * Expire incomplete inbound buffers and delivered-id cache entries, and run
   * bounded reliable retransmissions/timeouts. Returns expired fragment count.
   */
  prune(nowMs = this._now()) {
    let expired = 0;
    for (const [key, entry] of [...this._inbound]) {
      if (nowMs - entry.createdAt > this.fragmentTtlMs) {
        this._inbound.delete(key);
        expired += 1;
      }
    }
    if (expired > 0) {
      this._stats.expiredIncomplete += expired;
      this._stats.droppedMessages += expired;
    }
    for (const [key, seenAt] of [...this._delivered]) {
      if (nowMs - seenAt > this.deliveredIdTtlMs) this._delivered.delete(key);
    }
    for (const [key, entry] of [...this._reliable]) {
      if (!(nowMs >= entry.nextRetryAt)) continue;
      if (entry.retries >= this.ackMaxRetries) {
        this._reliable.delete(key);
        this._stats.reliableTimedOut += 1;
        continue;
      }
      entry.retries += 1;
      entry.attempts += 1;
      entry.nextRetryAt = nowMs + this.ackTimeoutMs;
      this._stats.retransmitMessages += 1;
      this._stats.retransmitFragments += entry.envelopes.length;
      if (this.relayFallbackOnRetry) {
        // A DataChannel can look open locally while its peer never receives
        // (half-open SCTP or a stalled page). Retries bypass that path through
        // the mesh's relay route; duplicate suppression keeps delivery single.
        this._stats.reliableRelayFallbacks += 1;
        this._enqueuePeer(entry.meshPeerId, entry.envelopes, { forceRelay: true });
      } else {
        this._enqueuePeer(entry.meshPeerId, entry.envelopes);
      }
    }
    return expired;
  }

  /** Drop every incomplete inbound message from one mesh peer. */
  clearPeer(peerId) {
    let cleared = 0;
    for (const [key, entry] of [...this._inbound]) {
      if (entry.fromPeerId === peerId) {
        this._inbound.delete(key);
        cleared += 1;
      }
    }
    if (cleared > 0) {
      this._stats.resetIncomplete += cleared;
      this._stats.droppedMessages += cleared;
    }
    return cleared;
  }

  _markPeerDown(meshPeerId, reason) {
    if (meshPeerId === this.selfPeerId) return;
    const logical = this._logicalByPeer.get(meshPeerId);
    if (logical === undefined) return;
    const cleared = this.clearPeer(meshPeerId);
    this._cancelReliable(meshPeerId);
    if (this._downPeers.has(meshPeerId)) return;
    this._downPeers.add(meshPeerId);
    this._stats.peerResets += 1;
    this._onEvent('peer-down', { peerId: logical, meshPeerId, reason, cleared });
  }

  _markPeerUp(meshPeerId) {
    if (meshPeerId === this.selfPeerId) return;
    const logical = this._logicalByPeer.get(meshPeerId);
    if (logical === undefined) return;
    this._downPeers.delete(meshPeerId);
    this._onEvent('peer-up', { peerId: logical, meshPeerId, via: 'dc' });
  }

  _onMeshEvent(type, payload) {
    if (type === 'message') {
      if (!payload) return;
      this.receive(payload.data, payload.from, payload.via || 'unknown');
      return;
    }
    if (type === 'link' && payload) {
      if (payload.open) this._markPeerUp(payload.peerId);
      else this._markPeerDown(payload.peerId, 'link-closed');
      return;
    }
    if ((type === 'reset' || type === 'bye' || type === 'peer-left' || type === 'kicked') && payload && payload.peerId) {
      this._markPeerDown(payload.peerId, type);
    }
  }

  stats() {
    return {
      ...this._stats,
      reliable: this.reliable,
      ackTimeoutMs: this.ackTimeoutMs,
      ackMaxRetries: this.ackMaxRetries,
      relayFallbackOnRetry: this.relayFallbackOnRetry,
      inFlight: this._inbound.size,
      queuedPeers: this._peerQueues.size,
      pendingTasks: this._pendingTasks.size,
      pendingReliable: this._reliable.size,
      deliveredCache: this._delivered.size,
      attached: !!this._unsubscribe,
    };
  }
}