/**
 * Player-side chain client: only verifies the main chain (no block production, no voting).
 *
 * For each confirmed header: replay the epoch's payloads from the last confirmed state, compare
 * new_state_root. On mismatch: roll back to the previous confirmed state and retry; after
 * `mismatchThreshold` (default 5) consecutive mismatches: mark anomaly and trigger audit.
 * Local prediction is allowed while unconfirmed and is discarded/rebased on confirmation.
 */
import { bytesToHex, hexToBytes, bytesEqual } from './bytes.js';
import { blake3 } from './blake3.js';
import {
  decodeBlockHeader, headerHash, headerPreimageFromBytes, PROTOCOL_VERSION, computeRevealRoot, computeCommitRoot,
} from './protocol.js';
import {
  cloneDuelState, deserializeCoreState, executeDuelEpoch, duelStateRoot, applyDuelFrame,
} from './core.js';
import { defaultEngine } from './consensus.js';

const emptyInput = () => new Uint8Array(0);

export class ChainClient {
  constructor({
    genesis, verify, minerPubKeys = null, engine = defaultEngine,
    mismatchThreshold = 5, onAnomaly = null,
  }) {
    this.genesis = genesis;
    this.verify = verify;
    this.engine = engine;
    this.sessionId = genesis.sessionId;
    this.minerPubKeys = minerPubKeys || {};
    if (!this.minerPubKeys || !Object.keys(this.minerPubKeys).length) {
      for (const m of genesis.miners || []) this.minerPubKeys[m.id] = m.pubkey;
    }
    this.minerIds = genesis.miners.map((m) => m.id);
    this.mismatchThreshold = mismatchThreshold;
    this.onAnomaly = onAnomaly;
    this.k = genesis.params.k;
    this.genesisHash = blake3(genesis.preimage);
    this.initialState = deserializeCoreState(genesis.initialState);
    this.confirmedState = cloneDuelState(this.initialState);
    this.confirmedEpoch = -1; // last confirmed epoch
    this.confirmedTipHash = this.genesisHash;
    this.confirmedStateRoot = genesis.initialStateRoot.slice();
    this.blocks = [];
    this.consecutiveMismatches = 0;
    this.anomaly = false;
    this.auditTriggered = false;
    this.divergences = [];
    this.needsSync = false;
    this.predictedState = null;
    this.predictedDirty = false;
  }

  get nextEpoch() {
    return this.confirmedEpoch + 1;
  }

  getStateRoot() {
    return bytesToHex(this.confirmedStateRoot);
  }

  /**
   * Apply one confirmed block record:
   * { epoch, view?, headerBytes|headerHex, payloads:[Uint8Array|hex, ...], commits? }
   */
  applyConfirmedBlock(record) {
    const headerBytes = record.headerBytes || hexToBytes(record.headerHex || record.header);
    let header;
    try { header = decodeBlockHeader(headerBytes); } catch (err) {
      return { ok: false, error: `bad header: ${err.message}` };
    }
    if (header.version !== PROTOCOL_VERSION || !bytesEqual(header.sessionId, this.sessionId)) {
      return { ok: false, error: 'wrong session/version' };
    }
    if (header.epoch <= this.confirmedEpoch) {
      return { ok: true, duplicate: true, epoch: this.confirmedEpoch };
    }
    if (header.epoch > this.confirmedEpoch + 1) {
      this.needsSync = true;
      return { ok: false, gap: true, error: `gap: expected epoch ${this.confirmedEpoch + 1}, got ${header.epoch}` };
    }
    const view = record.view || 0;
    const proposer = this.minerIds[(header.epoch + view) % this.minerIds.length];
    const sigOk = !this.verify || !this.minerPubKeys[header.proposerId]
      ? true
      : this.verify(this.minerPubKeys[header.proposerId], headerPreimageFromBytes(headerBytes), header.sig);
    if (!sigOk || header.proposerId !== proposer) {
      this._recordMismatch(header.epoch, 'invalid_header_signature_or_proposer', {
        actual: bytesToHex(header.newStateRoot),
      });
      return { ok: false, mismatch: true, reason: 'invalid signature/proposer', anomaly: this.anomaly };
    }
    if (!bytesEqual(header.prevStateRoot, this.confirmedStateRoot)) {
      this._recordMismatch(header.epoch, 'prev_state_root_mismatch', {
        expected: this.getStateRoot(), actual: bytesToHex(header.newStateRoot),
      });
      return { ok: false, mismatch: true, reason: 'prev root mismatch', anomaly: this.anomaly };
    }
    const payloads = [0, 1].map((pid) => {
      const p = record.payloads ? record.payloads[pid] : null;
      if (p instanceof Uint8Array) return p;
      if (typeof p === 'string') return hexToBytes(p);
      return new Uint8Array(0);
    });
    if (record.commits) {
      const commits = [0, 1].map((pid) => {
        const c = record.commits[pid];
        return c instanceof Uint8Array ? c : hexToBytes(c || '');
      });
      if (commits[0].length === 32 && commits[1].length === 32) {
        const cr = computeCommitRoot(this.sessionId, header.epoch, commits);
        if (!bytesEqual(cr, header.commitRoot)) {
          this._recordMismatch(header.epoch, 'commit_root_mismatch', { expected: bytesToHex(header.commitRoot), actual: bytesToHex(cr) });
          return { ok: false, mismatch: true, reason: 'commit root mismatch', anomaly: this.anomaly };
        }
      }
    }
    const rr = computeRevealRoot(payloads);
    if (!bytesEqual(rr, header.revealRoot)) {
      this._recordMismatch(header.epoch, 'reveal_root_mismatch', { expected: bytesToHex(header.revealRoot), actual: bytesToHex(rr) });
      return { ok: false, mismatch: true, reason: 'reveal root mismatch', anomaly: this.anomaly };
    }
    let exec;
    try {
      exec = this.engine.execute(cloneDuelState(this.confirmedState), {
        epoch: header.epoch, k: this.k, playerPayloads: payloads,
      });
    } catch (err) {
      this._recordMismatch(header.epoch, 'execution_error', { reason: String(err.message || err) });
      return { ok: false, mismatch: true, reason: 'execution error', anomaly: this.anomaly };
    }
    if (!bytesEqual(exec.stateRoot, header.newStateRoot)) {
      // Roll back to the last confirmed state and retry; state is untouched.
      this.predictedState = cloneDuelState(this.confirmedState);
      this.predictedDirty = false;
      this._recordMismatch(header.epoch, 'state_root_mismatch', {
        expected: bytesToHex(header.newStateRoot), actual: bytesToHex(exec.stateRoot),
      });
      return { ok: false, mismatch: true, reason: 'state root mismatch', anomaly: this.anomaly };
    }
    // Confirm and rebase: discard prediction, advance confirmed state.
    this.confirmedState = exec.state;
    this.confirmedEpoch = header.epoch;
    this.confirmedTipHash = headerHash(headerBytes).slice();
    this.confirmedStateRoot = header.newStateRoot.slice();
    this.consecutiveMismatches = 0;
    this.predictedState = cloneDuelState(this.confirmedState);
    this.predictedDirty = false;
    this.needsSync = false;
    const block = {
      epoch: header.epoch, view, headerBytes: headerBytes.slice(), header, hash: this.confirmedTipHash.slice(),
      payloads, stateRoot: header.newStateRoot.slice(), finished: !!exec.finished, winner: exec.winner,
      resultCode: exec.resultCode,
    };
    this.blocks.push(block);
    return { ok: true, block, finished: !!exec.finished, winner: exec.winner, resultCode: exec.resultCode };
  }

  _recordMismatch(epoch, reason, detail) {
    this.consecutiveMismatches += 1;
    const rec = { epoch, reason, ...detail, consecutive: this.consecutiveMismatches };
    this.divergences.push(rec);
    if (this.consecutiveMismatches >= this.mismatchThreshold && !this.anomaly) {
      this.anomaly = true;
      this.auditTriggered = true;
      if (this.onAnomaly) this.onAnomaly(rec);
    }
  }

  /** Catch up from a list of confirmed block records; stops at gaps/mismatches. */
  syncFromBlocks(records) {
    const applied = [];
    for (const rec of records) {
      const res = this.applyConfirmedBlock(rec);
      if (res.ok && !res.duplicate) applied.push(res.block);
      else if (!res.ok) return { ok: false, applied, error: res.error || res.reason || null, mismatch: !!res.mismatch, gap: !!res.gap, anomaly: this.anomaly };
      if (res.finished) return { ok: true, applied, finished: true };
    }
    return { ok: true, applied, needsSync: this.needsSync };
  }

  /** Local prediction for rendering; does not touch confirmed state. */
  predict(frameInputs, { epoch = this.confirmedEpoch + 1, frame = 0 } = {}) {
    const base = this.predictedState ? cloneDuelState(this.predictedState) : cloneDuelState(this.confirmedState);
    const res = applyDuelFrame(base, frameInputs, { epoch, frame });
    this.predictedState = base;
    this.predictedDirty = true;
    return { applied: res.applied, state: base, stateRoot: bytesToHex(duelStateRoot(base)) };
  }

  rollbackToLastConfirmed() {
    this.predictedState = cloneDuelState(this.confirmedState);
    this.predictedDirty = false;
    return { state: this.predictedState, stateRoot: this.getStateRoot(), epoch: this.confirmedEpoch };
  }

  getRenderState() {
    const hasPrediction = !!this.predictedState && this.predictedDirty;
    return {
      state: hasPrediction ? this.predictedState : this.confirmedState,
      isPredicted: hasPrediction,
      confirmedRoot: this.getStateRoot(),
      predictedRoot: hasPrediction ? bytesToHex(duelStateRoot(this.predictedState)) : null,
    };
  }

  exportCheckpoint() {
    return {
      sessionId: bytesToHex(this.sessionId),
      epoch: this.confirmedEpoch,
      tipHash: bytesToHex(this.confirmedTipHash),
      stateRoot: this.getStateRoot(),
      consecutiveMismatches: this.consecutiveMismatches,
      anomaly: this.anomaly,
    };
  }
}

export { emptyInput };