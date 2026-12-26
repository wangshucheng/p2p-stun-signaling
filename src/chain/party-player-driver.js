/**
 * PartyPlayerDriver: browser-safe player transaction driver for the chain-native party.
 *
 * Each player packs deterministic payload bytes for the next epoch, derives a deterministic
 * 16-byte nonce, and emits signed TX_COMMIT / TX_REVEAL envelopes on a fixed retry cadence.
 * Plans are frozen per epoch (never changing payload/nonce mid-epoch) and unincorporated board
 * ops are returned to the head of the pending queue when the confirmed block did not include
 * our payload (for example when a reveal was lost or timed out).
 */
import { blake3 } from './blake3.js';
import { utf8, bytesToHex, bytesEqual } from './bytes.js';
import { signBytes } from './keys-pure.js';
import { computeCommitHash, signTxCommit, signTxReveal } from './protocol.js';

/**
 * Retries of the same frozen commit/reveal pair continue while the epoch stays unconfirmed
 * (until chainClient.nextEpoch advances, a finished block is observed, or an optional explicit
 * retryWindowMs / maxCommitSends / maxRevealSends cap is hit). Miners whose CommitWindow opens
 * late (page reload / quorum pause / catch-up skew) still receive every player's frozen commit
 * and reveal instead of deadlocking on emptyCommit after an arbitrary wall-clock cutoff.
 *
 * @param {{ sessionId: Uint8Array, epoch: number, playerId: number, payloadBytes: Uint8Array, seed: Uint8Array, nonce16?: Uint8Array|null }} args
 * @returns {{ nonce: Uint8Array, commit32: Uint8Array, commitTxBytes: Uint8Array, revealTxBytes: Uint8Array }}
 */
export function computePartyTxPair({ sessionId, epoch, playerId, payloadBytes, seed, nonce16 = null }) {
  const payload = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(0);
  let nonce;
  if (nonce16 instanceof Uint8Array && nonce16.length === 16) {
    nonce = nonce16.slice();
  } else {
    const tag = utf8(`pummel.party.nonce.v1:${bytesToHex(sessionId)}:${epoch}:${playerId}`);
    nonce = blake3(tag).slice(0, 16);
  }
  const commit32 = computeCommitHash(sessionId, epoch, playerId, payload, nonce);
  const sign = (message) => signBytes(seed, message);
  const commitTxBytes = signTxCommit({ sessionId, epoch, playerId, commit: commit32 }, sign);
  const revealTxBytes = signTxReveal({ sessionId, epoch, playerId, payload, nonce }, sign);
  return { nonce, commit32, commitTxBytes, revealTxBytes };
}

/**
 * @typedef {{
 *   pid: number,
 *   seed: Uint8Array,
 *   chainClient: any,
 *   buildPayload: (epoch: number, psBase: any, driver: PartyPlayerDriver) => { payloadBytes?: Uint8Array, takenOps?: any[] | null },
 *   sendTx: (txBytes: Uint8Array, kind: 'commit' | 'reveal', meta: { epoch: number, playerId: number }) => void,
 *   params: { wcMs: number, wrMs?: number, k?: number },
 *   retryIntervalMs?: number,
 *   revealIntervalMs?: number,
 *   retryWindowMs?: number | null,
 *   maxCommitSends?: number | null,
 *   revealDelayMs?: number | null,
 *   maxRevealSends?: number | null,
 * }} PartyPlayerDriverOptions
 */
export class PartyPlayerDriver {
  /** @param {PartyPlayerDriverOptions} options */
  constructor({
    pid, seed, chainClient, buildPayload, sendTx, params,
    retryIntervalMs = 60, revealIntervalMs = 90, retryWindowMs = null, maxCommitSends = null, revealDelayMs = null, maxRevealSends = null,
  }) {
    this.pid = pid;
    this.seed = seed;
    this.chainClient = chainClient;
    this.buildPayload = buildPayload;
    this.sendTx = sendTx;
    this.params = params;
    this.retryIntervalMs = Number.isFinite(Number(retryIntervalMs)) && Number(retryIntervalMs) > 0 ? Number(retryIntervalMs) : 60;
    this.revealIntervalMs = Number.isFinite(Number(revealIntervalMs)) && Number(revealIntervalMs) >= 10 ? Number(revealIntervalMs) : 90;
    this.retryWindowMs = Number.isFinite(Number(retryWindowMs)) && Number(retryWindowMs) > 0
      ? Math.trunc(Number(retryWindowMs)) : Infinity;
    this.maxCommitSends = Number.isFinite(Number(maxCommitSends)) && Number(maxCommitSends) > 0 ? Number(maxCommitSends) : null;
    this.revealDelayMs = revealDelayMs;
    this.maxRevealSends = Number.isFinite(Number(maxRevealSends)) && Number(maxRevealSends) > 0 ? Number(maxRevealSends) : null;
    /** @type {any[]} */
    this.pendingBoardOps = [];
    /** @type {Array<{ atMs: number, mask: number }>} */
    this.maskRing = [];
    this.finished = false;
    /** @type {number|null} */
    this._plannedEpoch = null;
    /** @type {{ nonce: Uint8Array, commit32: Uint8Array, commitTxBytes: Uint8Array, revealTxBytes: Uint8Array } | null} */
    this._pair = null;
    /** @type {Uint8Array|null} */
    this._lastPayloadBytes = null;
    /** @type {any[]} */
    this._takenOps = [];
    this._commitFirstAt = 0;
    /** @type {number|null} */
    this._lastCommitAt = null;
    this._commitSends = 0;
    this._revealSends = 0;
    /** @type {number|null} */
    this._lastRevealAt = null;
  }

  get nextEpoch() {
    return this.chainClient.nextEpoch;
  }

  /** @param {any[]} ops */
  enqueueBoardOps(ops) {
    if (!Array.isArray(ops)) return;
    for (const op of ops) this.pendingBoardOps.push(op);
    if (this.pendingBoardOps.length > 16) {
      this.pendingBoardOps.splice(0, this.pendingBoardOps.length - 16);
    }
  }

  /**
   * @param {number} mask
   * @param {number} atMs
   */
  pushMaskSample(mask, atMs) {
    if (!Number.isInteger(mask) || mask < 0 || mask > 31) return;
    this.maskRing.push({ atMs, mask });
    if (this.maskRing.length > 32) this.maskRing.splice(0, this.maskRing.length - 32);
  }

  /** @param {number} nowMs */
  tick(nowMs) {
    if (this.finished) return;
    const blocks = this.chainClient.blocks || [];
    if (blocks.length && blocks[blocks.length - 1] && blocks[blocks.length - 1].finished) {
      this.finished = true;
      return;
    }
    const epoch = this.chainClient.nextEpoch;
    if (this._plannedEpoch !== epoch) {
      const built = this.buildPayload(epoch, this.chainClient.confirmedState, this) || {};
      const payloadBytes = built.payloadBytes instanceof Uint8Array ? built.payloadBytes : new Uint8Array(0);
      const takenOps = Array.isArray(built.takenOps) ? built.takenOps : [];
      if (takenOps.length > 0) {
        const isPrefix = takenOps.length <= this.pendingBoardOps.length
          && takenOps.every((x, i) => this.pendingBoardOps[i] === x);
        if (isPrefix) this.pendingBoardOps.splice(0, takenOps.length);
      }
      this._pair = computePartyTxPair({
        sessionId: this.chainClient.sessionId,
        epoch,
        playerId: this.pid,
        payloadBytes,
        seed: this.seed,
      });
      this._lastPayloadBytes = payloadBytes;
      this._plannedEpoch = epoch;
      this._takenOps = takenOps;
      this._commitFirstAt = nowMs;
      this._lastCommitAt = null;
      this._commitSends = 0;
      this._revealSends = 0;
      this._lastRevealAt = null;
    }
    const pair = this._pair;
    if (!pair) return;
    const wcMs = Number(this.params && this.params.wcMs) || 0;
    if (nowMs - this._commitFirstAt < this.retryWindowMs
      && (this.maxCommitSends === null || this._commitSends < this.maxCommitSends)
      && (this._lastCommitAt === null || nowMs - this._lastCommitAt >= this.retryIntervalMs)) {
      this.sendTx(pair.commitTxBytes.slice(), 'commit', { epoch, playerId: this.pid });
      this._commitSends += 1;
      this._lastCommitAt = nowMs;
    }
    const revealDelay = this.revealDelayMs !== null
      ? this.revealDelayMs
      : Math.max(30, Math.round(wcMs * 0.55));
    if (nowMs - this._commitFirstAt >= revealDelay && nowMs - this._commitFirstAt < this.retryWindowMs
      && (this.maxRevealSends === null || this._revealSends < this.maxRevealSends)
      && (this._lastRevealAt === null || nowMs - this._lastRevealAt >= this.revealIntervalMs)) {
      this.sendTx(pair.revealTxBytes.slice(), 'reveal', { epoch, playerId: this.pid });
      this._revealSends += 1;
      this._lastRevealAt = nowMs;
    }
  }

  /**
   * Reconcile a confirmed block with the frozen plan: if the block's payload for our seat matches
   * the planned payload the ops are consumed; otherwise requeue the taken ops at the queue head.
   * @param {any} block
   */
  notifyConfirmedBlock(block) {
    if (!block || block.epoch !== this._plannedEpoch) return;
    const payloads = block.payloads;
    const payload = payloads ? payloads[this.pid] : undefined;
    const matched = payload instanceof Uint8Array && this._lastPayloadBytes instanceof Uint8Array
      && bytesEqual(payload, this._lastPayloadBytes);
    if (!matched && this._takenOps.length > 0) {
      this.pendingBoardOps = this._takenOps.concat(this.pendingBoardOps).slice(0, 16);
    }
    this._plannedEpoch = null;
  }

  reset() {
    this._plannedEpoch = null;
    this._pair = null;
    this._takenOps = [];
    this._lastPayloadBytes = null;
    this._commitFirstAt = 0;
    this._lastCommitAt = null;
    this._commitSends = 0;
    this._revealSends = 0;
    this._lastRevealAt = null;
    this.finished = false;
  }
}