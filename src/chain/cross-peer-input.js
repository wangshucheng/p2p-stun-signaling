/**
 * Browser-safe cross-peer input exchange for real Pummel inputs.
 *
 * Each duel player freezes a bounded slice of its local party-input FIFO into a
 * per-epoch bundle and exchanges signed application-layer envelopes directly
 * with the other player peer (separate from the miner gossip channel):
 *
 *   bundle (both players) -> plan (player 0) -> ack (player 1) -> go (player 0)
 *
 * Player 0 computes the joint plan id from the two frozen bundles; only after a
 * signed ack does it commit the joint plan and send go. Player 1 uses the joint
 * plan only after receiving go. Fallback rules that keep every reachable
 * payload combination legal on chain are enforced by the bridge:
 *
 * - player 0 without ack at cutoff: safe independent payload (uses its own bundle)
 * - player 1 with plan/ack but without go at cutoff: empty payload
 * - player 1 without plan at cutoff: safe independent payload
 * - any late message after the epoch decision is verified then ignored
 *
 * The exchange is clock-free (callers pass `now`), zero-dependency and
 * browser-safe. It does not guarantee delivery; bounded retransmission is driven
 * by `tick(now)` and every message is signed with the sender player key.
 */
import { blake3 } from './blake3.js';
import { canonicalJson, utf8, bytesToHex, hexToBytes } from './bytes.js';
import { verifyBytes as pureVerifyBytes } from './keys-pure.js';
import { normalizePartyInput } from './party-input.js';

export const CROSS_PEER_INPUT_KEY = '__chainInput';
export const CROSS_PEER_INPUT_VERSION = 1;
export const CROSS_PEER_INPUT_DOMAIN = 'pummel-cross-input:v1:';
export const CROSS_PEER_INPUT_PLAN_DOMAIN = 'pummel-cross-input-plan:v1:';
export const CROSS_INPUT_TYPES = Object.freeze(['bundle', 'plan', 'ack', 'go']);
export const MAX_INPUTS_PER_BUNDLE = 64;
export const MAX_CROSS_INPUT_ENVELOPE_BYTES = 16384;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isHex(str, bytesLen = null) {
  if (typeof str !== 'string' || str.length === 0 || str.length % 2 !== 0) return false;
  if (bytesLen !== null && str.length !== bytesLen * 2) return false;
  return /^[0-9a-f]+$/.test(str);
}

function isEpoch(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isPlayerId(value) {
  return value === 0 || value === 1;
}

function cloneRecord(rec) {
  if (rec.source === 'render') {
    return { source: rec.source, op: rec.op, mask: rec.mask, mgId: rec.mgId, mgIndex: rec.mgIndex };
  }
  return { source: rec.source, op: rec.op, itemId: rec.itemId, targetId: rec.targetId };
}

/** Normalize a wire record, preserving the already-normalized render bitmask form. */
function normalizeWireRecord(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.source === 'render' && raw.mask !== undefined) {
    if (!Number.isInteger(raw.mask) || raw.mask < 0 || raw.mask > 31) return null;
    const mask = raw.mask;
    const norm = normalizePartyInput({
      source: 'render',
      op: raw.op,
      mgId: raw.mgId,
      mgIndex: raw.mgIndex,
      input: {
        left: !!(mask & 1),
        right: !!(mask & 2),
        up: !!(mask & 4),
        down: !!(mask & 8),
        action: !!(mask & 16),
      },
    });
    return norm ? cloneRecord(norm) : null;
  }
  const norm = normalizePartyInput(raw);
  return norm ? cloneRecord(norm) : null;
}

/** Validate + normalize a bounded record array; returns null when malformed. */
export function sanitizeCrossInputRecords(records, maxRecords = MAX_INPUTS_PER_BUNDLE) {
  if (!Array.isArray(records) || records.length > maxRecords) return null;
  const out = [];
  for (const raw of records) {
    const rec = normalizeWireRecord(raw);
    if (!rec) return null;
    out.push(rec);
  }
  return out;
}

function sanitizeBundles(bundles, maxRecords = MAX_INPUTS_PER_BUNDLE) {
  if (!Array.isArray(bundles) || bundles.length !== 2) return null;
  const a = sanitizeCrossInputRecords(bundles[0], maxRecords);
  if (!a) return null;
  const b = sanitizeCrossInputRecords(bundles[1], maxRecords);
  if (!b) return null;
  return [a, b];
}

/** Deterministic plan id binding session, epoch and both frozen bundles. */
export function computeCrossPeerInputPlanId(sessionIdHex, epoch, bundles, maxRecords = MAX_INPUTS_PER_BUNDLE) {
  if (!isHex(sessionIdHex, 16)) throw new TypeError('sessionIdHex must be 16-byte lowercase hex');
  if (!isEpoch(epoch)) throw new RangeError('epoch must be a non-negative integer');
  const clean = sanitizeBundles(bundles, maxRecords);
  if (!clean) throw new TypeError('bundles must be two valid bounded record arrays');
  const material = `${CROSS_PEER_INPUT_PLAN_DOMAIN}${sessionIdHex}:${epoch}:${canonicalJson(clean)}`;
  return bytesToHex(blake3(utf8(material)));
}

function buildBody(fields, maxRecords, maxBytes) {
  if (!isPlainObject(fields)) throw new TypeError('fields must be an object');
  const { t, session, epoch, player } = fields;
  if (!CROSS_INPUT_TYPES.includes(t)) throw new TypeError('unsupported cross-peer input message type');
  if (!isHex(session, 16)) throw new TypeError('session must be 16-byte lowercase hex');
  if (!isEpoch(epoch)) throw new RangeError('epoch must be a non-negative integer');
  if (!isPlayerId(player)) throw new RangeError('player must be 0 or 1');
  if (maxBytes && !Number.isInteger(maxBytes)) throw new TypeError('maxBytes must be an integer');
  const common = { v: CROSS_PEER_INPUT_VERSION, t, session, epoch, player };
  if (t === 'bundle') {
    const records = sanitizeCrossInputRecords(fields.records, maxRecords);
    if (!records) throw new TypeError('bundle records must be valid and bounded');
    return { ...common, records };
  }
  if (t === 'plan') {
    if (player !== 0) throw new RangeError('plan must be sent by player 0');
    const bundles = sanitizeBundles(fields.bundles, maxRecords);
    if (!bundles) throw new TypeError('plan bundles must be two valid bounded record arrays');
    const planId = computeCrossPeerInputPlanId(session, epoch, bundles, maxRecords);
    return { ...common, bundles, planId };
  }
  if (t === 'ack') {
    if (player !== 1) throw new RangeError('ack must be sent by player 1');
    if (!isHex(fields.planId)) throw new TypeError('ack planId must be lowercase hex');
    return { ...common, planId: fields.planId };
  }
  if (player !== 0) throw new RangeError('go must be sent by player 0');
  if (!isHex(fields.planId)) throw new TypeError('go planId must be lowercase hex');
  return { ...common, planId: fields.planId };
}

function signingBytesFromBody(body) {
  return utf8(`${CROSS_PEER_INPUT_DOMAIN}${canonicalJson(body)}`);
}

/** Build + sign one cross-peer input envelope; throws on malformed fields or signature. */
export function encodeCrossPeerInputEnvelope(fields, sign, {
  maxRecords = MAX_INPUTS_PER_BUNDLE,
  maxBytes = MAX_CROSS_INPUT_ENVELOPE_BYTES,
} = {}) {
  if (typeof sign !== 'function') throw new TypeError('sign must be a function');
  const body = buildBody(fields, maxRecords, maxBytes);
  const sig = sign(signingBytesFromBody(body));
  if (!(sig instanceof Uint8Array) || sig.length !== 64) throw new TypeError('sign must return 64 bytes');
  const envelope = { [CROSS_PEER_INPUT_KEY]: { ...body, sig: bytesToHex(sig) } };
  if (utf8(JSON.stringify(envelope)).length > maxBytes) throw new RangeError('cross-peer input envelope too large');
  return envelope;
}

/** Decode + structurally validate an envelope without verifying its signature. */
export function decodeCrossPeerInputEnvelope(envelope, {
  maxRecords = MAX_INPUTS_PER_BUNDLE,
  maxBytes = MAX_CROSS_INPUT_ENVELOPE_BYTES,
} = {}) {
  try {
    if (!isPlainObject(envelope)) return null;
    const inner = envelope[CROSS_PEER_INPUT_KEY];
    if (!isPlainObject(inner)) return null;
    if (utf8(JSON.stringify(envelope)).length > maxBytes) return null;
    if (inner.v !== CROSS_PEER_INPUT_VERSION) return null;
    if (!isHex(inner.sig, 64)) return null;
    const body = buildBody(inner, maxRecords, maxBytes);
    if (body.t === 'plan' && inner.planId !== body.planId) return null;
    return { ...body, sig: inner.sig };
  } catch {
    return null;
  }
}

/** Bytes that the sender player key signs for a decoded/unsigned message body. */
export function crossPeerInputSigningBytes(message) {
  if (!isPlainObject(message)) throw new TypeError('message must be an object');
  const body = buildBody(message, MAX_INPUTS_PER_BUNDLE, 0);
  return signingBytesFromBody(body);
}

/** Decode + verify an envelope against the expected sender public key; null on any failure. */
export function verifyCrossPeerInputEnvelope(envelope, verify, publicKey, options = {}) {
  if (typeof verify !== 'function') throw new TypeError('verify must be a function');
  let pub;
  try {
    if (publicKey instanceof Uint8Array) pub = publicKey;
    else if (typeof publicKey === 'string') pub = hexToBytes(publicKey);
    else return null;
    if (pub.length !== 32) return null;
  } catch {
    return null;
  }
  const msg = decodeCrossPeerInputEnvelope(envelope, options);
  if (!msg) return null;
  try {
    const ok = verify(pub, signingBytesFromBody(buildBody(msg, options.maxRecords || MAX_INPUTS_PER_BUNDLE, 0)), hexToBytes(msg.sig));
    return ok ? msg : null;
  } catch {
    return null;
  }
}

function emptyStageCounters() {
  return { bundle: 0, plan: 0, ack: 0, go: 0 };
}

function recordsEqual(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Signed four-step input exchange state machine for one duel seat.
 * Callers drive retransmits with `tick(now)` and ask `resolve(epoch, { force })`
 * for the payload mode to sign. All messages are pure JSON envelopes.
 */
export class CrossPeerInputExchange {
  constructor({
    sessionIdHex,
    localPlayerId,
    peerPlayerId = 1 - localPlayerId,
    peerPeerId = null,
    peerPublicKeyHex,
    sign,
    verify = pureVerifyBytes,
    send,
    maxInputsPerEpoch = MAX_INPUTS_PER_BUNDLE,
    retryMs = 60,
    maxSendsPerStage = 4,
  } = {}) {
    if (!isHex(sessionIdHex, 16)) throw new TypeError('sessionIdHex must be 16-byte lowercase hex');
    if (!isPlayerId(localPlayerId)) throw new RangeError('localPlayerId must be 0 or 1');
    if (!isPlayerId(peerPlayerId) || peerPlayerId === localPlayerId) throw new RangeError('peerPlayerId must be the other player');
    if (peerPeerId !== null && (typeof peerPeerId !== 'string' || peerPeerId.length < 1)) {
      throw new TypeError('peerPeerId must be a non-empty string or null');
    }
    if (typeof sign !== 'function') throw new TypeError('sign must be a function');
    if (typeof verify !== 'function') throw new TypeError('verify must be a function');
    if (typeof send !== 'function') throw new TypeError('send must be a function');
    if (!Number.isInteger(maxInputsPerEpoch) || maxInputsPerEpoch < 1 || maxInputsPerEpoch > MAX_INPUTS_PER_BUNDLE) {
      throw new RangeError(`maxInputsPerEpoch must be an integer in 1..${MAX_INPUTS_PER_BUNDLE}`);
    }
    if (typeof retryMs !== 'number' || !Number.isFinite(retryMs) || retryMs < 0) {
      throw new RangeError('retryMs must be a finite number >= 0');
    }
    if (!Number.isInteger(maxSendsPerStage) || maxSendsPerStage < 1) {
      throw new RangeError('maxSendsPerStage must be an integer >= 1');
    }
    let pub;
    if (peerPublicKeyHex instanceof Uint8Array) pub = peerPublicKeyHex.slice();
    else if (typeof peerPublicKeyHex === 'string' && /^[0-9a-f]{64}$/.test(peerPublicKeyHex)) pub = hexToBytes(peerPublicKeyHex);
    else throw new TypeError('peerPublicKeyHex must be 32-byte lowercase hex');
    if (pub.length !== 32) throw new TypeError('peerPublicKeyHex must be 32 bytes');

    this.sessionIdHex = sessionIdHex;
    this.localPlayerId = localPlayerId;
    this.peerPlayerId = peerPlayerId;
    this.peerPeerId = peerPeerId;
    this.peerPublicKey = pub;
    this.sign = sign;
    this.verify = verify;
    this.send = send;
    this.maxInputsPerEpoch = maxInputsPerEpoch;
    this.retryMs = retryMs;
    this.maxSendsPerStage = maxSendsPerStage;
    this._states = new Map();
    this._maxEpochSeen = -1;
    this._counters = {
      sent: emptyStageCounters(),
      received: emptyStageCounters(),
      sentTotal: 0,
      receivedTotal: 0,
      retries: 0,
      rejected: 0,
      invalid: 0,
      duplicate: 0,
      conflict: 0,
      ignoredAfterDecision: 0,
      sendErrors: 0,
      freezeEpochs: 0,
      decisions: { joint: 0, empty: 0, safe: 0 },
    };
  }

  _ensureState(epoch) {
    let state = this._states.get(epoch);
    if (state) return state;
    state = {
      epoch,
      localRecords: null,
      peerRecords: null,
      planBundles: null,
      planId: null,
      planReceived: false,
      ackReceived: false,
      goReceived: false,
      planSent: false,
      ackSent: false,
      goSent: false,
      decision: null,
      stageSends: emptyStageCounters(),
      stageLastAt: { bundle: null, plan: null, ack: null, go: null },
    };
    this._states.set(epoch, state);
    if (epoch > this._maxEpochSeen) {
      this._maxEpochSeen = epoch;
      for (const key of Array.from(this._states.keys())) {
        if (key < epoch - 8) this._states.delete(key);
      }
    }
    return state;
  }

  _sendStage(state, type, fields, now, { immediate = false } = {}) {
    const stage = state.stageSends[type];
    if (stage >= this.maxSendsPerStage) return false;
    const lastAt = state.stageLastAt[type];
    if (!immediate && lastAt !== null && now - lastAt < this.retryMs) return false;
    if (stage > 0) this._counters.retries += 1;
    state.stageSends[type] = stage + 1;
    state.stageLastAt[type] = now;
    let envelope;
    try {
      envelope = encodeCrossPeerInputEnvelope(fields, this.sign, { maxRecords: this.maxInputsPerEpoch });
    } catch {
      this._counters.sendErrors += 1;
      return false;
    }
    this._counters.sent[type] += 1;
    this._counters.sentTotal += 1;
    if (type === 'plan') state.planSent = true;
    if (type === 'ack') state.ackSent = true;
    if (type === 'go') state.goSent = true;
    try {
      this.send(envelope);
    } catch {
      this._counters.sendErrors += 1;
      return false;
    }
    return true;
  }

  /** Freeze this epoch's local input slice and immediately broadcast its signed bundle. */
  freezeLocal(epoch, records = [], now = 0) {
    if (!isEpoch(epoch)) throw new RangeError('epoch must be a non-negative integer');
    const clean = sanitizeCrossInputRecords(records, this.maxInputsPerEpoch);
    if (!clean) throw new TypeError('local records must be valid and bounded');
    const state = this._ensureState(epoch);
    if (state.localRecords !== null) {
      if (!recordsEqual(state.localRecords, clean)) throw new Error('local input bundle already frozen for epoch');
      return state.localRecords.map(cloneRecord);
    }
    state.localRecords = clean;
    this._counters.freezeEpochs += 1;
    this._sendStage(state, 'bundle', {
      t: 'bundle', session: this.sessionIdHex, epoch, player: this.localPlayerId, records: clean,
    }, now, { immediate: true });
    if (this.localPlayerId === 0 && state.peerRecords !== null) this._preparePlan(state, now);
    return state.localRecords.map(cloneRecord);
  }

  _preparePlan(state, now) {
    if (this.localPlayerId !== 0) return;
    if (!state.localRecords || !state.peerRecords) return;
    if (!state.planId) {
      state.planBundles = [
        state.localRecords.map(cloneRecord),
        state.peerRecords.map(cloneRecord),
      ];
      state.planId = computeCrossPeerInputPlanId(this.sessionIdHex, state.epoch, state.planBundles, this.maxInputsPerEpoch);
    }
    if (!state.ackReceived && state.decision === null) {
      this._sendStage(state, 'plan', {
        t: 'plan', session: this.sessionIdHex, epoch: state.epoch, player: 0,
        bundles: state.planBundles, planId: state.planId,
      }, now, { immediate: true });
    }
  }

  /** Process one wire envelope from the peer player. Returns a typed result, never throws. */
  receiveEnvelope(envelope, { fromPeerId = null, now = 0 } = {}) {
    if (fromPeerId !== null && this.peerPeerId !== null && fromPeerId !== this.peerPeerId) {
      this._counters.rejected += 1;
      return { ok: false, reason: 'wrong_peer' };
    }
    const msg = verifyCrossPeerInputEnvelope(envelope, this.verify, this.peerPublicKey, {
      maxRecords: this.maxInputsPerEpoch,
    });
    if (!msg) {
      this._counters.invalid += 1;
      return { ok: false, reason: 'invalid' };
    }
    if (msg.player !== this.peerPlayerId || msg.session !== this.sessionIdHex) {
      this._counters.rejected += 1;
      return { ok: false, reason: 'identity' };
    }
    if (msg.epoch + 16 < this._maxEpochSeen) {
      this._counters.rejected += 1;
      return { ok: false, reason: 'stale_epoch' };
    }
    const state = this._ensureState(msg.epoch);
    this._counters.receivedTotal += 1;
    this._counters.received[msg.t] += 1;
    if (state.decision !== null) {
      this._counters.ignoredAfterDecision += 1;
      return { ok: true, type: msg.t, epoch: msg.epoch, ignored: true };
    }
    if (msg.t === 'bundle') {
      if (msg.player === this.localPlayerId) {
        this._counters.rejected += 1;
        return { ok: false, reason: 'own_bundle' };
      }
      if (state.peerRecords !== null) {
        if (recordsEqual(state.peerRecords, msg.records)) {
          this._counters.duplicate += 1;
          return { ok: true, type: 'bundle', epoch: state.epoch, duplicate: true };
        }
        this._counters.conflict += 1;
        return { ok: false, reason: 'bundle_conflict' };
      }
      state.peerRecords = msg.records.map(cloneRecord);
      if (this.localPlayerId === 0) this._preparePlan(state, now);
      return { ok: true, type: 'bundle', epoch: state.epoch };
    }
    if (msg.t === 'plan') {
      if (this.localPlayerId !== 1) {
        this._counters.rejected += 1;
        return { ok: false, reason: 'plan_for_coordinator' };
      }
      if (state.planReceived) {
        if (state.planId === msg.planId) {
          this._counters.duplicate += 1;
          return { ok: true, type: 'plan', epoch: state.epoch, duplicate: true };
        }
        this._counters.conflict += 1;
        return { ok: false, reason: 'plan_conflict' };
      }
      if (!state.localRecords || !recordsEqual(state.localRecords, msg.bundles[1])) {
        this._counters.rejected += 1;
        return { ok: false, reason: 'bundle_mismatch' };
      }
      state.planBundles = [msg.bundles[0].map(cloneRecord), msg.bundles[1].map(cloneRecord)];
      state.planId = msg.planId;
      state.planReceived = true;
      if (!state.goReceived) {
        this._sendStage(state, 'ack', {
          t: 'ack', session: this.sessionIdHex, epoch: state.epoch, player: 1, planId: state.planId,
        }, now, { immediate: true });
      }
      return { ok: true, type: 'plan', epoch: state.epoch };
    }
    if (msg.t === 'ack') {
      if (this.localPlayerId !== 0) {
        this._counters.rejected += 1;
        return { ok: false, reason: 'ack_for_responder' };
      }
      if (!state.planId || msg.planId !== state.planId) {
        this._counters.rejected += 1;
        return { ok: false, reason: 'plan_mismatch' };
      }
      if (state.ackReceived) {
        this._counters.duplicate += 1;
        return { ok: true, type: 'ack', epoch: state.epoch, duplicate: true };
      }
      state.ackReceived = true;
      this._sendStage(state, 'go', {
        t: 'go', session: this.sessionIdHex, epoch: state.epoch, player: 0, planId: state.planId,
      }, now, { immediate: true });
      return { ok: true, type: 'ack', epoch: state.epoch };
    }
    // go
    if (this.localPlayerId !== 1) {
      this._counters.rejected += 1;
      return { ok: false, reason: 'go_for_responder' };
    }
    if (!state.planId || !state.planReceived || msg.planId !== state.planId) {
      this._counters.rejected += 1;
      return { ok: false, reason: 'plan_mismatch' };
    }
    if (state.goReceived) {
      this._counters.duplicate += 1;
      return { ok: true, type: 'go', epoch: state.epoch, duplicate: true };
    }
    state.goReceived = true;
    return { ok: true, type: 'go', epoch: state.epoch };
  }

  /** Bounded retransmission for undelivered stages of every live epoch. */
  tick(now = 0) {
    for (const state of this._states.values()) {
      if (state.decision === 'safe' || state.decision === 'empty') continue;
      const epoch = state.epoch;
      if (this.localPlayerId === 0) {
        if (state.localRecords && !state.peerRecords && state.decision === null) {
          this._sendStage(state, 'bundle', {
            t: 'bundle', session: this.sessionIdHex, epoch, player: 0, records: state.localRecords,
          }, now);
        }
        if (!state.planId || state.decision === 'safe') continue;
        if (!state.ackReceived && state.decision === null) {
          this._sendStage(state, 'plan', {
            t: 'plan', session: this.sessionIdHex, epoch, player: 0, bundles: state.planBundles, planId: state.planId,
          }, now);
        }
        if (state.ackReceived) {
          this._sendStage(state, 'go', {
            t: 'go', session: this.sessionIdHex, epoch, player: 0, planId: state.planId,
          }, now);
        }
      } else {
        if (state.decision !== null) continue;
        if (state.localRecords && !state.planReceived) {
          this._sendStage(state, 'bundle', {
            t: 'bundle', session: this.sessionIdHex, epoch, player: 1, records: state.localRecords,
          }, now);
        }
        if (state.planReceived && !state.goReceived) {
          this._sendStage(state, 'ack', {
            t: 'ack', session: this.sessionIdHex, epoch, player: 1, planId: state.planId,
          }, now);
        }
      }
    }
  }

  /**
   * Choose this epoch's mode once handshake completes or `force` reaches cutoff.
   * Returns `{ mode: 'pending'|'joint'|'empty'|'safe', planId, bundles }`.
   */
  resolve(epoch, { force = false } = {}) {
    const state = this._states.get(epoch);
    if (!state || state.localRecords === null) {
      return { mode: force ? 'safe' : 'pending', planId: null, bundles: null };
    }
    if (state.decision !== null) {
      return {
        mode: state.decision,
        planId: state.planId,
        bundles: state.planBundles ? state.planBundles.map((list) => list.map(cloneRecord)) : null,
      };
    }
    let mode = 'pending';
    if (this.localPlayerId === 0) {
      if (state.ackReceived && state.planId && state.planBundles) mode = 'joint';
      else if (force) mode = 'safe';
    } else if (state.goReceived && state.planId && state.planBundles) {
      mode = 'joint';
    } else if (force) {
      mode = state.planReceived && state.planBundles ? 'empty' : 'safe';
    }
    if (mode !== 'pending') {
      state.decision = mode;
      this._counters.decisions[mode] += 1;
    }
    return {
      mode,
      planId: state.planId,
      bundles: state.planBundles ? state.planBundles.map((list) => list.map(cloneRecord)) : null,
    };
  }

  localRecords(epoch) {
    const state = this._states.get(epoch);
    return state && state.localRecords ? state.localRecords.map(cloneRecord) : null;
  }

  decisionFor(epoch) {
    const state = this._states.get(epoch);
    return state ? state.decision : null;
  }

  stats() {
    const c = this._counters;
    return {
      sessionIdHex: this.sessionIdHex,
      localPlayerId: this.localPlayerId,
      peerPlayerId: this.peerPlayerId,
      maxInputsPerEpoch: this.maxInputsPerEpoch,
      retryMs: this.retryMs,
      maxSendsPerStage: this.maxSendsPerStage,
      sent: { ...c.sent },
      received: { ...c.received },
      sentTotal: c.sentTotal,
      receivedTotal: c.receivedTotal,
      retries: c.retries,
      rejected: c.rejected,
      invalid: c.invalid,
      duplicate: c.duplicate,
      conflict: c.conflict,
      ignoredAfterDecision: c.ignoredAfterDecision,
      sendErrors: c.sendErrors,
      freezeEpochs: c.freezeEpochs,
      decisions: { ...c.decisions },
      activeEpochs: this._states.size,
    };
  }
}