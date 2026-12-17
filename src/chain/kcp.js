/**
 * Zero-dependency, browser-safe KCP-style reliable datagram transport.
 *
 * This is a compact message-oriented ARQ layer (KCP1 wire format) that runs on
 * top of any unreliable datagram primitive (`sendDatagram(to, bytes)` +
 * `receive(from, bytes)`): sliding send window, per-segment ACK, RTT/RTO
 * estimation, automatic retransmission, duplicate suppression, fragmentation
 * and ordered message delivery. It is deliberately not a TLS/QUIC stack and
 * does not implement congestion control beyond a fixed window.
 *
 * `KcpMesh` adapts the sessions to the minimal PartyMesh surface used by
 * `MeshChainTransport` / `MinerRuntime`: `sendTo(peerId, jsonData)`,
 * `subscribe(listener)`, `tick(now)` and inbound `receive(fromPeerId, bytes)`.
 * Chain messages still carry their own Ed25519 signatures; KCP only supplies
 * transport-level delivery/ACK/retransmit.
 */
import { utf8, fromUtf8 } from './bytes.js';

export const KCP_MAGIC = 0x4b435031; // "KCP1"
export const KCP_VERSION = 1;
export const KCP_HEADER_BYTES = 28;
export const KCP_TYPE_DATA = 1;
export const KCP_TYPE_ACK = 2;

export const DEFAULT_KCP_MTU = 1200;
export const DEFAULT_KCP_WINDOW = 32;
export const DEFAULT_KCP_RTO_MS = 120;
export const DEFAULT_KCP_MIN_RTO_MS = 40;
export const DEFAULT_KCP_MAX_RTO_MS = 5000;
export const DEFAULT_KCP_MAX_RETRIES = 12;
export const DEFAULT_KCP_MAX_MESSAGE_BYTES = 256 * 1024;
export const DEFAULT_KCP_MAX_FRAGMENTS = 256;
export const DEFAULT_KCP_MAX_REASSEMBLY = 64;
export const DEFAULT_KCP_MAX_SEEN_SEGMENTS = 8192;

function toUint8(bytes, label = 'bytes') {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError(`${label} must be a Uint8Array`);
}

function assertIntInRange(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in ${min}..${max}`);
  }
}

function assertFiniteNumber(value, name, min, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a finite number in ${min}..${max}`);
  }
}

function normalizeNow(now) {
  if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) {
    throw new RangeError('now must be a finite number >= 0');
  }
  return now;
}

function concatChunks(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Deterministic conversation id for a pair of peer ids (same on both ends). */
export function kcpConversationId(a, b) {
  const pair = [String(a), String(b)].sort().join('\u0000');
  let h = 0x811c9dc5;
  for (let i = 0; i < pair.length; i += 1) {
    h ^= pair.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h === 0 ? 1 : h;
}

/** Encode one KCP1 segment (DATA or ACK). Pure helper used by KcpSession and tests. */
export function encodeKcpSegment({
  type,
  conv,
  seq = 0,
  ack = 0,
  msgId = 0,
  fragIndex = 0,
  fragCount = 0,
  payload = new Uint8Array(0),
}) {
  if (type !== KCP_TYPE_DATA && type !== KCP_TYPE_ACK) throw new RangeError('invalid KCP segment type');
  if (!Number.isInteger(conv) || conv < 1 || conv > 0xffffffff) throw new RangeError('conv must be a uint32 >= 1');
  assertIntInRange(seq, 'seq', 0, 0xffffffff);
  assertIntInRange(ack, 'ack', 0, 0xffffffff);
  assertIntInRange(msgId, 'msgId', 0, 0xffffffff);
  assertIntInRange(fragIndex, 'fragIndex', 0, 0xffff);
  assertIntInRange(fragCount, 'fragCount', 0, 0xffff);
  const body = toUint8(payload, 'KCP payload');
  if (body.length > 0xffff) throw new RangeError('KCP payload too large for one segment');
  const out = new Uint8Array(KCP_HEADER_BYTES + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, KCP_MAGIC, false);
  view.setUint8(4, KCP_VERSION);
  view.setUint8(5, type);
  view.setUint32(6, conv, false);
  view.setUint32(10, seq, false);
  view.setUint32(14, ack, false);
  view.setUint32(18, msgId, false);
  view.setUint16(22, fragIndex, false);
  view.setUint16(24, fragCount, false);
  view.setUint16(26, body.length, false);
  out.set(body, KCP_HEADER_BYTES);
  return out;
}

/** Decode one KCP1 segment strictly; returns null on malformed/truncated input. */
export function decodeKcpSegment(datagram) {
  let raw;
  try { raw = toUint8(datagram, 'KCP datagram'); } catch { return null; }
  if (raw.length < KCP_HEADER_BYTES) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (view.getUint32(0, false) !== KCP_MAGIC) return null;
  if (view.getUint8(4) !== KCP_VERSION) return null;
  const type = view.getUint8(5);
  if (type !== KCP_TYPE_DATA && type !== KCP_TYPE_ACK) return null;
  const conv = view.getUint32(6, false);
  if (conv === 0) return null;
  const seq = view.getUint32(10, false);
  const ack = view.getUint32(14, false);
  const msgId = view.getUint32(18, false);
  const fragIndex = view.getUint16(22, false);
  const fragCount = view.getUint16(24, false);
  const dataLen = view.getUint16(26, false);
  if (raw.length !== KCP_HEADER_BYTES + dataLen) return null;
  if (type === KCP_TYPE_DATA) {
    if (seq === 0 || fragCount === 0 || fragIndex >= fragCount) return null;
  } else if (dataLen !== 0) {
    return null;
  }
  const payload = raw.slice(KCP_HEADER_BYTES);
  return { type, conv, seq, ack, msgId, fragIndex, fragCount, payload };
}

/**
 * One point-to-point reliable KCP session.
 * `output(datagram)` is called synchronously whenever a DATA/ACK segment is
 * emitted; `onMessage(bytes)` fires once per complete message in send order.
 */
export class KcpSession {
  constructor({
    conv = 1,
    output = () => {},
    onMessage = () => {},
    onGiveUp = null,
    now = () => Date.now(),
    mtu = DEFAULT_KCP_MTU,
    windowSize = DEFAULT_KCP_WINDOW,
    rtoMs = DEFAULT_KCP_RTO_MS,
    minRtoMs = DEFAULT_KCP_MIN_RTO_MS,
    maxRtoMs = DEFAULT_KCP_MAX_RTO_MS,
    maxRetries = DEFAULT_KCP_MAX_RETRIES,
    maxMessageBytes = null,
    maxFragments = DEFAULT_KCP_MAX_FRAGMENTS,
    maxReassembly = DEFAULT_KCP_MAX_REASSEMBLY,
    maxSeenSegments = DEFAULT_KCP_MAX_SEEN_SEGMENTS,
  } = {}) {
    assertIntInRange(conv, 'conv', 1, 0xffffffff);
    if (typeof output !== 'function') throw new TypeError('output must be a function');
    if (typeof onMessage !== 'function') throw new TypeError('onMessage must be a function');
    if (onGiveUp !== null && onGiveUp !== undefined && typeof onGiveUp !== 'function') {
      throw new TypeError('onGiveUp must be a function or null');
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    if (!Number.isInteger(mtu) || mtu < KCP_HEADER_BYTES + 16 || mtu > 0xffff) {
      throw new RangeError('mtu must be an integer in 44..65535');
    }
    assertIntInRange(windowSize, 'windowSize', 1, 1024);
    assertFiniteNumber(rtoMs, 'rtoMs', 1, 600000);
    assertFiniteNumber(minRtoMs, 'minRtoMs', 1, 600000);
    assertFiniteNumber(maxRtoMs, 'maxRtoMs', minRtoMs, 600000);
    assertIntInRange(maxRetries, 'maxRetries', 0, 64);
    assertIntInRange(maxFragments, 'maxFragments', 1, 1024);
    assertIntInRange(maxReassembly, 'maxReassembly', 1, 1024);
    assertIntInRange(maxSeenSegments, 'maxSeenSegments', 16, 65536);

    const segmentPayload = mtu - KCP_HEADER_BYTES;
    const capacity = segmentPayload * maxFragments;
    let resolvedMaxMessageBytes;
    if (maxMessageBytes === null || maxMessageBytes === undefined) {
      resolvedMaxMessageBytes = Math.min(DEFAULT_KCP_MAX_MESSAGE_BYTES, capacity);
    } else {
      assertIntInRange(maxMessageBytes, 'maxMessageBytes', 1, 0xffff * 128);
      if (maxMessageBytes > capacity) {
        throw new RangeError('maxMessageBytes must not exceed segmentPayload * maxFragments');
      }
      resolvedMaxMessageBytes = maxMessageBytes;
    }

    this.conv = conv;
    this.output = output;
    this.onMessage = onMessage;
    this.onGiveUp = onGiveUp || null;
    this.now = now;
    this.mtu = mtu;
    this.segmentPayload = segmentPayload;
    this.windowSize = windowSize;
    this.minRtoMs = minRtoMs;
    this.maxRtoMs = maxRtoMs;
    this.maxRetries = maxRetries;
    this.maxMessageBytes = resolvedMaxMessageBytes;
    this.maxFragments = maxFragments;
    this.maxReassembly = maxReassembly;
    this.maxSeenSegments = maxSeenSegments;

    this._baseRtoMs = rtoMs;
    this._srttMs = null;
    this._rttvarMs = 0;
    this.rtoMs = rtoMs;
    this._nextSeq = 1;
    this._nextMsgId = 1;
    this._nextDeliverMsgId = 1;
    this._pending = [];
    this._inflight = new Map();
    this._seenSeqs = new Set();
    this._reassembly = new Map();
    this._completed = new Map();
    this._stats = {
      messagesSent: 0,
      messagesDelivered: 0,
      segmentsSent: 0,
      segmentsRetransmitted: 0,
      segmentsAcked: 0,
      segmentsReceived: 0,
      duplicateSegments: 0,
      acksSent: 0,
      acksReceived: 0,
      unknownAcks: 0,
      invalidSegments: 0,
      droppedSegments: 0,
      droppedMessages: 0,
      timeouts: 0,
      sendErrors: 0,
      callbackErrors: 0,
    };
  }

  _emit(datagram) {
    try {
      this.output(datagram);
      return true;
    } catch {
      this._stats.sendErrors += 1;
      return false;
    }
  }

  _makeData(entry) {
    return encodeKcpSegment({
      type: KCP_TYPE_DATA,
      conv: this.conv,
      seq: entry.seq,
      ack: 0,
      msgId: entry.msgId,
      fragIndex: entry.fragIndex,
      fragCount: entry.fragCount,
      payload: entry.payload,
    });
  }

  _emitAck(seq) {
    const datagram = encodeKcpSegment({ type: KCP_TYPE_ACK, conv: this.conv, ack: seq });
    this._stats.acksSent += 1;
    this._emit(datagram);
  }

  _pump(now) {
    while (this._inflight.size < this.windowSize && this._pending.length > 0) {
      const next = this._pending.shift();
      const seq = this._nextSeq;
      this._nextSeq = seq >= 0xffffffff ? 1 : seq + 1;
      const entry = {
        ...next,
        seq,
        firstSentAt: now,
        lastSentAt: now,
        retransmits: 0,
      };
      this._inflight.set(seq, entry);
      this._stats.segmentsSent += 1;
      this._emit(this._makeData(entry));
    }
  }

  /** Queue one message and flush up to the send window immediately. */
  send(bytes, now = this.now()) {
    const ts = normalizeNow(now);
    const raw = toUint8(bytes, 'KCP message');
    if (raw.length > this.maxMessageBytes) throw new RangeError('KCP message exceeds maxMessageBytes');
    const fragCount = Math.max(1, Math.ceil(raw.length / this.segmentPayload));
    if (fragCount > this.maxFragments) throw new RangeError('KCP message exceeds maxFragments');
    const msgId = this._nextMsgId;
    this._nextMsgId = msgId >= 0xffffffff ? 1 : msgId + 1;
    for (let fragIndex = 0; fragIndex < fragCount; fragIndex += 1) {
      const start = fragIndex * this.segmentPayload;
      const end = Math.min(raw.length, start + this.segmentPayload);
      this._pending.push({
        msgId,
        fragIndex,
        fragCount,
        payload: raw.slice(start, end),
      });
    }
    this._stats.messagesSent += 1;
    this._pump(ts);
    return msgId;
  }

  _updateRtt(sample, now) {
    const rtt = Math.max(0, now - sample.firstSentAt);
    if (this._srttMs === null) {
      this._srttMs = rtt;
      this._rttvarMs = rtt / 2;
    } else {
      this._rttvarMs = 0.75 * this._rttvarMs + 0.25 * Math.abs(this._srttMs - rtt);
      this._srttMs = 0.875 * this._srttMs + 0.125 * rtt;
    }
    const candidate = Math.round(this._srttMs + Math.max(20, 4 * this._rttvarMs));
    this.rtoMs = Math.max(this.minRtoMs, Math.min(this.maxRtoMs, candidate));
  }

  /** Process one inbound datagram. Returns true when it was a valid segment. */
  input(datagram, now = this.now()) {
    const ts = normalizeNow(now);
    const seg = decodeKcpSegment(datagram);
    if (!seg || seg.conv !== this.conv) {
      this._stats.invalidSegments += 1;
      return false;
    }
    this._stats.segmentsReceived += 1;
    if (seg.type === KCP_TYPE_ACK) {
      this._stats.acksReceived += 1;
      const entry = this._inflight.get(seg.ack);
      if (!entry) {
        this._stats.unknownAcks += 1;
        return true;
      }
      this._inflight.delete(seg.ack);
      this._stats.segmentsAcked += 1;
      if (entry.retransmits === 0) this._updateRtt(entry, ts);
      this._pump(ts);
      return true;
    }

    // Always ACK DATA (including duplicates) so a lost ACK recovers quickly.
    this._emitAck(seg.seq);
    if (this._seenSeqs.has(seg.seq)) {
      this._stats.duplicateSegments += 1;
      return true;
    }
    if (seg.msgId < this._nextDeliverMsgId) {
      // Stale segment from an already delivered message: ACK only.
      this._stats.duplicateSegments += 1;
      return true;
    }
    this._seenSeqs.add(seg.seq);
    while (this._seenSeqs.size > this.maxSeenSegments) {
      this._seenSeqs.delete(this._seenSeqs.values().next().value);
    }

    let slot = this._reassembly.get(seg.msgId);
    if (!slot) {
      if (this._reassembly.size + this._completed.size >= this.maxReassembly) {
        this._stats.droppedSegments += 1;
        this._stats.droppedMessages += 1;
        return true;
      }
      slot = { fragCount: seg.fragCount, frags: new Array(seg.fragCount).fill(null), received: 0 };
      this._reassembly.set(seg.msgId, slot);
    } else if (slot.fragCount !== seg.fragCount) {
      this._stats.droppedSegments += 1;
      return true;
    }
    if (slot.frags[seg.fragIndex]) {
      this._stats.duplicateSegments += 1;
      return true;
    }
    slot.frags[seg.fragIndex] = seg.payload;
    slot.received += 1;
    if (slot.received !== slot.fragCount) return true;

    this._reassembly.delete(seg.msgId);
    const total = slot.frags.reduce((sum, part) => sum + part.length, 0);
    const full = concatChunks(slot.frags, total);
    this._completed.set(seg.msgId, full);
    this._drainDeliver();
    return true;
  }

  _drainDeliver() {
    while (this._completed.has(this._nextDeliverMsgId)) {
      const msgId = this._nextDeliverMsgId;
      const bytes = this._completed.get(msgId);
      this._completed.delete(msgId);
      this._nextDeliverMsgId += 1;
      this._stats.messagesDelivered += 1;
      try {
        this.onMessage(bytes);
      } catch {
        this._stats.callbackErrors += 1;
      }
    }
  }

  /** Retransmit unacknowledged segments whose RTO expired. */
  tick(now = this.now()) {
    const ts = normalizeNow(now);
    for (const entry of [...this._inflight.values()]) {
      if (ts - entry.lastSentAt < this.rtoMs) continue;
      if (entry.retransmits >= this.maxRetries) {
        this._inflight.delete(entry.seq);
        this._stats.timeouts += 1;
        this._stats.droppedMessages += 1;
        if (this.onGiveUp) {
          try {
            this.onGiveUp({ seq: entry.seq, msgId: entry.msgId, retransmits: entry.retransmits });
          } catch {
            this._stats.callbackErrors += 1;
          }
        }
        continue;
      }
      entry.retransmits += 1;
      entry.lastSentAt = ts;
      this._stats.segmentsRetransmitted += 1;
      this._emit(this._makeData(entry));
    }
    this._pump(ts);
    return this.stats();
  }

  stats() {
    return {
      ...this._stats,
      conv: this.conv,
      mtu: this.mtu,
      windowSize: this.windowSize,
      rtoMs: this.rtoMs,
      minRtoMs: this.minRtoMs,
      maxRtoMs: this.maxRtoMs,
      maxRetries: this.maxRetries,
      maxMessageBytes: this.maxMessageBytes,
      maxFragments: this.maxFragments,
      srttMs: this._srttMs,
      inFlight: this._inflight.size,
      pendingSegments: this._pending.length,
      incompleteMessages: this._reassembly.size,
      completedOutOfOrder: this._completed.size,
      seenSegments: this._seenSeqs.size,
    };
  }
}

/**
 * PartyMesh-compatible adapter backed by KCP sessions over an injectable
 * datagram network. `sendDatagram(toPeerId, bytes)` is called synchronously
 * for every DATA/ACK segment; the owner feeds inbound datagrams back with
 * `receive(fromPeerId, bytes)` and drives retransmissions with `tick(now)`.
 */
export class KcpMesh {
  constructor({
    localPeerId,
    peerIds = [],
    sendDatagram,
    now = () => Date.now(),
    sessionOptions = {},
    autoOpen = false,
  } = {}) {
    if (typeof localPeerId !== 'string' || localPeerId.length < 1) {
      throw new TypeError('localPeerId must be a non-empty string');
    }
    if (!Array.isArray(peerIds)) throw new TypeError('peerIds must be an array');
    if (typeof sendDatagram !== 'function') throw new TypeError('sendDatagram must be a function');
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    if (!sessionOptions || typeof sessionOptions !== 'object' || Array.isArray(sessionOptions)) {
      throw new TypeError('sessionOptions must be an object');
    }
    if (typeof autoOpen !== 'boolean') throw new TypeError('autoOpen must be a boolean');
    const peers = [...new Set(peerIds.map((p) => {
      if (typeof p !== 'string' || p.length < 1) throw new TypeError('peerIds entries must be non-empty strings');
      return p;
    }))].filter((p) => p !== localPeerId);

    this.peerId = localPeerId;
    this.hostPeerId = null;
    this.now = now;
    this._sendDatagram = sendDatagram;
    this._listeners = new Set();
    this._openPeers = new Set();
    this._closed = false;
    this._stats = { invalidPayloads: 0, sendErrors: 0, messagesReceived: 0, linksOpened: 0 };
    this.sessions = new Map();
    for (const peerId of peers) {
      const conv = kcpConversationId(localPeerId, peerId);
      this.sessions.set(peerId, new KcpSession({
        ...sessionOptions,
        conv,
        now: () => this.now(),
        output: (bytes) => this._rawSend(peerId, bytes),
        onMessage: (bytes) => this._onSessionMessage(peerId, bytes),
      }));
    }
    if (autoOpen) for (const peerId of peers) this.openPeer(peerId);
  }

  _rawSend(peerId, bytes) {
    if (this._closed) return;
    try {
      this._sendDatagram(peerId, bytes);
    } catch {
      this._stats.sendErrors += 1;
    }
  }

  _emit(type, payload) {
    for (const listener of [...this._listeners]) {
      try { listener(type, payload); } catch { /* listener errors stay isolated */ }
    }
  }

  _onSessionMessage(peerId, bytes) {
    this._openLink(peerId);
    let data;
    try {
      data = JSON.parse(fromUtf8(bytes));
    } catch {
      this._stats.invalidPayloads += 1;
      return;
    }
    if (!data || typeof data !== 'object') {
      this._stats.invalidPayloads += 1;
      return;
    }
    this._stats.messagesReceived += 1;
    this._emit('message', { from: peerId, data, via: 'kcp' });
  }

  _openLink(peerId) {
    if (!this.sessions.has(peerId) || this._openPeers.has(peerId)) return;
    this._openPeers.add(peerId);
    this._stats.linksOpened += 1;
    this._emit('link', { peerId, open: true });
  }

  /** Emit link open (e.g. after an external handshake/roster update). */
  openPeer(peerId) {
    if (!this.sessions.has(peerId)) return false;
    this._openLink(peerId);
    return true;
  }

  /** Emit link down for a peer; pending KCP segments still retry until closed. */
  markPeerDown(peerId) {
    if (!this._openPeers.has(peerId)) return false;
    this._openPeers.delete(peerId);
    this._emit('link', { peerId, open: false });
    return true;
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  }

  sendTo(peerId, data) {
    if (this._closed || !this.sessions.has(peerId)) return Promise.resolve(false);
    let bytes;
    try {
      bytes = utf8(JSON.stringify(data));
    } catch {
      this._stats.invalidPayloads += 1;
      return Promise.resolve(false);
    }
    try {
      const session = this.sessions.get(peerId);
      session.send(bytes, this.now());
      return Promise.resolve(true);
    } catch {
      this._stats.sendErrors += 1;
      return Promise.resolve(false);
    }
  }

  /** Feed one datagram received from `fromPeerId`. */
  receive(fromPeerId, bytes, now = this.now()) {
    if (this._closed) return false;
    const session = this.sessions.get(fromPeerId);
    if (!session) return false;
    const ok = session.input(bytes, now);
    if (ok) this._openLink(fromPeerId);
    return ok;
  }

  tick(now = this.now()) {
    if (this._closed) return this.stats();
    for (const session of this.sessions.values()) session.tick(now);
    return this.stats();
  }

  close() {
    this._closed = true;
    this._openPeers.clear();
    this._listeners.clear();
  }

  stats() {
    const totals = {
      sessions: this.sessions.size,
      linksOpen: this._openPeers.size,
      invalidPayloads: this._stats.invalidPayloads,
      sendErrors: this._stats.sendErrors,
      messagesReceived: this._stats.messagesReceived,
      messagesSent: 0,
      messagesDelivered: 0,
      segmentsSent: 0,
      segmentsRetransmitted: 0,
      segmentsAcked: 0,
      segmentsReceived: 0,
      duplicateSegments: 0,
      acksSent: 0,
      acksReceived: 0,
      invalidSegments: 0,
      timeouts: 0,
      inFlight: 0,
      pendingSegments: 0,
    };
    const perPeer = {};
    for (const [peerId, session] of this.sessions) {
      const s = session.stats();
      perPeer[peerId] = {
        rtoMs: s.rtoMs,
        srttMs: s.srttMs,
        inFlight: s.inFlight,
        pendingSegments: s.pendingSegments,
        segmentsRetransmitted: s.segmentsRetransmitted,
        segmentsAcked: s.segmentsAcked,
      };
      for (const key of [
        'messagesSent', 'messagesDelivered', 'segmentsSent', 'segmentsRetransmitted',
        'segmentsAcked', 'segmentsReceived', 'duplicateSegments', 'acksSent', 'acksReceived',
        'invalidSegments', 'timeouts', 'inFlight', 'pendingSegments',
      ]) totals[key] += s[key];
    }
    return { ...totals, perPeer };
  }
}