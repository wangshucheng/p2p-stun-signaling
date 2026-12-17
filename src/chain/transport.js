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
 */
export function splitChainMessage(bytes, { msgId, chunkBytes = DEFAULT_CHUNK_BYTES } = {}) {
  const buf = toUint8(bytes, 'chain message');
  assertPositiveInt(chunkBytes, 'chunkBytes');
  if (typeof msgId !== 'string' || msgId.length < 1 || msgId.length > 128) {
    throw new TypeError('msgId must be a 1..128 character string');
  }
  const n = Math.max(1, Math.ceil(buf.length / chunkBytes));
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const start = i * chunkBytes;
    const chunk = buf.subarray(start, Math.min(buf.length, start + chunkBytes));
    out.push({
      [CHAIN_ENVELOPE_KEY]: {
        v: CHAIN_ENVELOPE_VERSION,
        id: msgId,
        i,
        n,
        len: buf.length,
        d: bytesToHex(chunk),
      },
    });
  }
  return out;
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
 *   resend `SYNC_REQ` (there is no automatic chain-layer retransmission here).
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

    const { byLogical, byPeer } = normalizePeerMap(peerIds);
    this.mesh = mesh;
    this.localId = localId;
    this.peerIds = byLogical;
    this.chunkBytes = chunkBytes;
    this.maxMessageBytes = maxMessageBytes;
    this.maxFragments = maxFragments;
    this.fragmentTtlMs = fragmentTtlMs;
    this.maxInFlight = maxInFlight;
    this.useHostBroadcast = !!useHostBroadcast;
    this.selfPeerId = byLogical.get(localId) || localPeerId || mesh.peerId || null;

    this._logicalByPeer = byPeer;
    this._onMessage = onMessage;
    this._onEvent = onEvent;
    this._now = now;
    this._tag = Math.floor(Math.random() * 0xffffffff).toString(36).padStart(7, '0');
    this._seq = 0;
    this._inbound = new Map();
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
  }

  peerIdFor(logicalId) {
    return this.peerIds.get(logicalId) || null;
  }

  /**
   * Send one chain binary message to a logical peer or broadcast to all mapped
   * peers. Returns true when every fragment was submitted without a transport
   * exception; relay fallback has no ACK, so true does not mean delivered.
   */
  send(bytes, opts = {}) {
    const buf = toUint8(bytes, 'chain message');
    const options = opts || {};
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
    this._seq += 1;
    const envelopes = splitChainMessage(buf, {
      msgId: `${this._tag}:${this._seq}`,
      chunkBytes: this.chunkBytes,
    });
    this._stats.messagesSent += 1;

    const useBroadcast = to === null
      && this.useHostBroadcast
      && typeof this.mesh.sendBroadcast === 'function'
      && this.mesh.hostPeerId
      && this.mesh.peerId === this.mesh.hostPeerId;
    if (useBroadcast) return this._enqueueBroadcast(envelopes);

    const tasks = targets.map((peerId) => this._enqueuePeer(peerId, envelopes));
    return Promise.all(tasks).then((results) => results.every(Boolean));
  }

  _track(promise) {
    const tracked = promise.catch(() => false).finally(() => {
      this._pendingTasks.delete(tracked);
    });
    this._pendingTasks.add(tracked);
    return tracked;
  }

  _enqueuePeer(peerId, envelopes) {
    const prev = this._peerQueues.get(peerId) || Promise.resolve(true);
    const run = prev.then(async () => {
      let ok = true;
      for (const env of envelopes) {
        try {
          const routedViaDc = await this.mesh.sendTo(peerId, env);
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
   * 'ignored' (not a chain envelope), 'fragment', 'duplicate', 'delivered'
   * or 'invalid'. This is public so tests and custom mesh bindings can call it
   * directly; the constructor's attach() wires it to PartyMesh events.
   */
  receive(data, fromPeerId, via = 'unknown') {
    if (!isChainEnvelope(data)) return 'ignored';
    const logicalFrom = this._logicalByPeer.get(fromPeerId);
    if (logicalFrom === undefined) {
      this._stats.invalidFragments += 1;
      return 'invalid';
    }
    const env = data[CHAIN_ENVELOPE_KEY];
    const nowMs = this._now();
    this.prune(nowMs);

    const reject = (dropKey = null) => {
      this._stats.invalidFragments += 1;
      if (dropKey && this._inbound.delete(dropKey)) this._stats.droppedMessages += 1;
      return 'invalid';
    };

    if (!env || typeof env !== 'object' || Array.isArray(env)) return reject();
    if (env.v !== CHAIN_ENVELOPE_VERSION) return reject();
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
        parts: new Array(n).fill(null),
        received: 0,
        bytes: 0,
        createdAt: nowMs,
      };
      this._inbound.set(key, entry);
    } else if (entry.n !== n || entry.len !== len) {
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
    this._stats.messagesReceived += 1;
    this._onMessage(out, logicalFrom, {
      msgId: entry.msgId,
      via,
      fromPeerId,
      chunks: entry.n,
    });
    return 'delivered';
  }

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
      inFlight: this._inbound.size,
      queuedPeers: this._peerQueues.size,
      pendingTasks: this._pendingTasks.size,
      attached: !!this._unsubscribe,
    };
  }
}