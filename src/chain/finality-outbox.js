/**
 * Done-finality outbox: proactive, bounded, persistent finality push queue.
 *
 * A miner that reaches Done pushes its final EndBlock to every other miner as a
 * targeted unicast. Delivery is confirmed either by a signed Done heartbeat
 * whose tipHash matches our final tip, or by receiving a finalized EndBlock for
 * the same result from that peer. Pending peers are retried every `retryMs`
 * up to `maxAttempts`; a later reconnect can reset a peer via retryPeer().
 *
 * State is JSON-serializable and can be mirrored to any synchronous
 * getItem/setItem storage (browser localStorage or a test adapter), so a
 * restored node can resume without restarting already-exhausted attempts.
 */
import { bytesToHex } from './bytes.js';

export const FINALITY_OUTBOX_VERSION = 1;
export const DEFAULT_FINALITY_RETRY_MS = 120;
export const DEFAULT_FINALITY_MAX_ATTEMPTS = 4;
export const FINALITY_STORAGE_PREFIX = 'pummel.finality.v1';

export function finalityStorageKey(sessionId, minerId = null) {
  const sid = typeof sessionId === 'string' ? sessionId : bytesToHex(sessionId);
  if (minerId === null || minerId === undefined) return `${FINALITY_STORAGE_PREFIX}:${sid}`;
  return `${FINALITY_STORAGE_PREFIX}:${sid}:miner-${minerId}`;
}

export class FinalityOutbox {
  constructor({
    sessionId, endBlock, tipHash = null, peers = [], send,
    now = 0, retryMs = DEFAULT_FINALITY_RETRY_MS, maxAttempts = DEFAULT_FINALITY_MAX_ATTEMPTS,
    storage = null, storageKey = null, onEvent = null,
  }) {
    if (!(sessionId instanceof Uint8Array) || sessionId.length !== 16) {
      throw new TypeError('sessionId must be 16 bytes');
    }
    if (!(endBlock instanceof Uint8Array) || endBlock.length === 0) {
      throw new TypeError('endBlock must be non-empty bytes');
    }
    if (tipHash !== null && tipHash !== undefined && (!(tipHash instanceof Uint8Array) || tipHash.length !== 32)) {
      throw new TypeError('tipHash must be 32 bytes or null');
    }
    if (!Array.isArray(peers) || peers.length === 0) throw new TypeError('peers must be a non-empty array');
    const seen = new Set();
    for (const peerId of peers) {
      const valid = Number.isInteger(peerId) || (typeof peerId === 'string' && peerId.length > 0);
      if (!valid) throw new TypeError('peer id must be an integer or non-empty string');
      if (seen.has(peerId)) throw new RangeError(`duplicate peer id ${peerId}`);
      seen.add(peerId);
    }
    if (typeof send !== 'function') throw new TypeError('send callback required');
    if (!Number.isFinite(now) || now < 0) throw new RangeError('now must be a non-negative finite number');
    if (!Number.isInteger(retryMs) || retryMs < 1) throw new RangeError('retryMs must be a positive integer');
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new RangeError('maxAttempts must be a positive integer');
    if (storage !== null && (typeof storage !== 'object' || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function')) {
      throw new TypeError('storage must provide getItem/setItem');
    }
    if (storageKey !== null && (typeof storageKey !== 'string' || !storageKey.length)) {
      throw new TypeError('storageKey must be a non-empty string or null');
    }
    if (onEvent !== null && typeof onEvent !== 'function') throw new TypeError('onEvent must be a function or null');

    this.sessionId = sessionId.slice();
    this.sessionIdHex = bytesToHex(this.sessionId);
    this.endBlock = endBlock.slice();
    this.endBlockHex = bytesToHex(this.endBlock);
    this.tipHash = tipHash ? tipHash.slice() : null;
    this.tipHashHex = this.tipHash ? bytesToHex(this.tipHash) : null;
    this.send = send;
    this.now = now;
    this.retryMs = retryMs;
    this.maxAttempts = maxAttempts;
    this.storage = storage;
    this.storageKey = storage ? (storageKey || finalityStorageKey(this.sessionId)) : null;
    this.onEvent = onEvent;
    this.createdAt = now;
    this.updatedAt = now;
    this.started = false;
    this.restored = false;
    this.sendErrors = 0;
    this.persistenceErrors = 0;
    this.attempts = 0;
    this.retries = 0;
    this.peers = new Map();
    for (const peerId of peers) {
      this.peers.set(peerId, {
        peerId,
        attempts: 0,
        lastSentAt: null,
        nextAttemptAt: now,
        delivered: false,
        deliveredAt: null,
        exhausted: false,
      });
    }
    this._restoreFromStorage();
  }

  _emit(event) {
    if (!this.onEvent) return;
    try { this.onEvent(event); } catch { /* observers must not break delivery */ }
  }

  _restoreFromStorage() {
    if (!this.storage) return false;
    let raw;
    try { raw = this.storage.getItem(this.storageKey); } catch {
      this.persistenceErrors += 1;
      return false;
    }
    if (raw === null || raw === undefined) return false;
    let snap;
    try { snap = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch {
      this.persistenceErrors += 1;
      return false;
    }
    if (!snap || typeof snap !== 'object') return false;
    if (snap.version !== FINALITY_OUTBOX_VERSION || snap.sessionId !== this.sessionIdHex
      || snap.endBlock !== this.endBlockHex || (snap.tipHash ?? null) !== this.tipHashHex) {
      return false;
    }
    if (!Array.isArray(snap.peers)) return false;
    const saved = new Map();
    for (const entry of snap.peers) {
      if (entry && typeof entry === 'object' && this.peers.has(entry.peerId)) saved.set(entry.peerId, entry);
    }
    for (const [peerId, peer] of this.peers) {
      const e = saved.get(peerId);
      if (!e) continue;
      if (Number.isInteger(e.attempts) && e.attempts >= 0) peer.attempts = e.attempts;
      peer.lastSentAt = Number.isFinite(e.lastSentAt) ? e.lastSentAt : null;
      peer.delivered = e.delivered === true;
      peer.deliveredAt = peer.delivered ? (Number.isFinite(e.deliveredAt) ? e.deliveredAt : this.now) : null;
      peer.exhausted = !peer.delivered && (e.exhausted === true || peer.attempts >= this.maxAttempts);
      if (peer.delivered || peer.exhausted) {
        peer.nextAttemptAt = null;
      } else if (Number.isFinite(e.nextAttemptAt)) {
        peer.nextAttemptAt = e.nextAttemptAt;
      } else {
        peer.nextAttemptAt = this.now;
      }
    }
    if (Number.isFinite(snap.createdAt)) this.createdAt = snap.createdAt;
    if (Number.isFinite(snap.updatedAt)) this.updatedAt = snap.updatedAt;
    if (Number.isInteger(snap.attempts) && snap.attempts >= 0) this.attempts = snap.attempts;
    if (Number.isInteger(snap.retries) && snap.retries >= 0) this.retries = snap.retries;
    this.restored = true;
    return true;
  }

  _persist() {
    if (!this.storage) return;
    try {
      this.storage.setItem(this.storageKey, this.serialize());
    } catch {
      this.persistenceErrors += 1;
    }
  }

  snapshot() {
    return {
      version: FINALITY_OUTBOX_VERSION,
      sessionId: this.sessionIdHex,
      endBlock: this.endBlockHex,
      tipHash: this.tipHashHex,
      retryMs: this.retryMs,
      maxAttempts: this.maxAttempts,
      attempts: this.attempts,
      retries: this.retries,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      peers: this.peerStates(),
    };
  }

  serialize() {
    return JSON.stringify(this.snapshot());
  }

  peerStates() {
    return [...this.peers.values()].map((p) => ({
      peerId: p.peerId,
      attempts: p.attempts,
      lastSentAt: p.lastSentAt,
      nextAttemptAt: p.nextAttemptAt,
      delivered: p.delivered,
      deliveredAt: p.deliveredAt,
      exhausted: p.exhausted,
    }));
  }

  start(now = this.now) {
    if (!Number.isFinite(now) || now < 0) throw new RangeError('now must be a non-negative finite number');
    this.now = Math.max(this.now, now);
    if (this.started) return 0;
    this.started = true;
    const sent = this._sendAttempts(this.now);
    if (!sent) this._persist();
    return sent;
  }

  tick(now = this.now) {
    if (!Number.isFinite(now) || now < 0) return 0;
    this.now = Math.max(this.now, now);
    if (!this.started) return 0;
    return this._sendAttempts(this.now);
  }

  _sendAttempts(now) {
    let sent = 0;
    for (const peer of this.peers.values()) {
      if (peer.delivered || peer.exhausted) continue;
      if (peer.nextAttemptAt === null || now < peer.nextAttemptAt) continue;
      const isRetry = peer.attempts > 0;
      peer.attempts += 1;
      peer.lastSentAt = now;
      this.attempts += 1;
      if (isRetry) this.retries += 1;
      if (peer.attempts >= this.maxAttempts) {
        peer.exhausted = true;
        peer.nextAttemptAt = null;
      } else {
        peer.nextAttemptAt = now + this.retryMs;
      }
      let ok = true;
      try {
        this.send(this.endBlock.slice(), { to: peer.peerId });
      } catch {
        ok = false;
        this.sendErrors += 1;
      }
      this.updatedAt = now;
      this._persist();
      this._emit({
        type: isRetry ? 'retry' : 'push',
        peerId: peer.peerId,
        attempt: peer.attempts,
        exhausted: peer.exhausted,
        ok,
        now,
      });
      sent += 1;
    }
    return sent;
  }

  ack(peerId, now = this.now) {
    const peer = this.peers.get(peerId);
    if (!peer || peer.delivered) return false;
    peer.delivered = true;
    peer.deliveredAt = Number.isFinite(now) ? now : this.now;
    peer.exhausted = false;
    peer.nextAttemptAt = null;
    this.updatedAt = peer.deliveredAt;
    this._persist();
    this._emit({ type: 'delivered', peerId, now: peer.deliveredAt });
    return true;
  }

  /** Reset one undelivered peer after reconnect and attempt one fresh bounded cycle. */
  retryPeer(peerId, now = this.now) {
    if (!Number.isFinite(now) || now < 0) return 0;
    const peer = this.peers.get(peerId);
    if (!peer || peer.delivered) return 0;
    this.now = Math.max(this.now, now);
    peer.attempts = 0;
    peer.exhausted = false;
    peer.nextAttemptAt = this.now;
    this.updatedAt = this.now;
    if (!this.started) {
      this._persist();
      return 0;
    }
    return this._sendAttempts(this.now);
  }

  isDelivered(peerId) {
    const peer = this.peers.get(peerId);
    return Boolean(peer && peer.delivered);
  }

  stats() {
    let delivered = 0;
    let pending = 0;
    let exhausted = 0;
    for (const peer of this.peers.values()) {
      if (peer.delivered) delivered += 1;
      else if (peer.exhausted) exhausted += 1;
      else pending += 1;
    }
    return {
      version: FINALITY_OUTBOX_VERSION,
      started: this.started,
      restored: this.restored,
      totalPeers: this.peers.size,
      delivered,
      pending,
      exhausted,
      attempts: this.attempts,
      retries: this.retries,
      sendErrors: this.sendErrors,
      persistenceErrors: this.persistenceErrors,
      bytes: this.endBlock.length,
      storageKey: this.storageKey,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }
}