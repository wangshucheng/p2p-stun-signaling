/**
 * Player-side chain client: only verifies the main chain (no block production, no voting).
 *
 * For each confirmed header: replay the epoch's payloads from the last confirmed state, compare
 * new_state_root. On mismatch: roll back to the previous confirmed state and retry; after
 * `mismatchThreshold` (default 5) consecutive mismatches: mark anomaly and trigger audit.
 * Local prediction is allowed while unconfirmed and is discarded/rebased on confirmation.
 *
 * `applyVerifiedBlockToState(stateObj, record, verifyFn, engine)` is the pure shared core used
 * both by ChainClient and by server-side ChainBank replay (no `node:*` imports here).
 */
import { bytesToHex, hexToBytes, bytesEqual } from './bytes.js';
import { blake3 } from './blake3.js';
import {
  decodeBlockHeader, headerHash, headerPreimageFromBytes, PROTOCOL_VERSION, computeRevealRoot, computeCommitRoot,
} from './protocol.js';
import {
  cloneDuelState, deserializeCoreState, duelStateRoot, applyDuelFrame,
} from './core.js';
import { defaultEngine } from './consensus.js';

const emptyInput = () => new Uint8Array(0);

function cloneStateFor(engine, state) {
  return engine && engine.cloneState ? engine.cloneState(state) : cloneDuelState(state);
}

function stateRootFor(engine, state) {
  return engine && engine.stateRoot ? engine.stateRoot(state) : duelStateRoot(state);
}

function recordMismatch(stateObj, epoch, reason, detail) {
  stateObj.consecutiveMismatches += 1;
  const rec = { epoch, reason, ...detail, consecutive: stateObj.consecutiveMismatches };
  stateObj.divergences.push(rec);
  if (stateObj.consecutiveMismatches >= stateObj.mismatchThreshold && !stateObj.anomaly) {
    stateObj.anomaly = true;
    stateObj.auditTriggered = true;
    if (stateObj.onAnomaly) stateObj.onAnomaly(rec);
  }
}

/**
 * Verify and apply one confirmed block record to a plain state object.
 *
 * stateObj fields: { sessionId, playerCount, k, minerIds, minerPubKeys, confirmedState,
 *   confirmedEpoch, confirmedTipHash, confirmedStateRoot, blocks, consecutiveMismatches,
 *   anomaly, auditTriggered, needsSync, mismatchThreshold, onAnomaly?, divergences,
 *   predictedState?, predictedDirty? }
 * record: { epoch, view?, headerBytes|headerHex, payloads:[Uint8Array|hex,...], commits? }
 */
export function applyVerifiedBlockToState(stateObj, record, verifyFn, engine) {
  const headerBytes = record.headerBytes || hexToBytes(record.headerHex || record.header);
  let header;
  try { header = decodeBlockHeader(headerBytes); } catch (err) {
    return { ok: false, error: `bad header: ${err.message}` };
  }
  if (header.version !== PROTOCOL_VERSION || !bytesEqual(header.sessionId, stateObj.sessionId)) {
    return { ok: false, error: 'wrong session/version' };
  }
  if (header.epoch <= stateObj.confirmedEpoch) {
    return { ok: true, duplicate: true, epoch: stateObj.confirmedEpoch };
  }
  if (header.epoch > stateObj.confirmedEpoch + 1) {
    stateObj.needsSync = true;
    return { ok: false, gap: true, error: `gap: expected epoch ${stateObj.confirmedEpoch + 1}, got ${header.epoch}` };
  }
  const playerCount = stateObj.playerCount;
  if (!Number.isInteger(playerCount) || playerCount < 1 || playerCount > 8) {
    return { ok: false, error: 'invalid playerCount' };
  }
  const view = record.view || 0;
  // Proposer rotation is verified cryptographically: any seated miner's fresh signature is
  // accepted (view is local timeout metadata and is not bound in the header preimage).
  const seated = Array.isArray(stateObj.minerIds) && stateObj.minerIds.includes(header.proposerId);
  const pk = seated && stateObj.minerPubKeys ? stateObj.minerPubKeys[header.proposerId] : null;
  const sigOk = !verifyFn ? seated : (seated && pk ? verifyFn(pk, headerPreimageFromBytes(headerBytes), header.sig) : false);
  if (!sigOk) {
    recordMismatch(stateObj, header.epoch, 'invalid_header_signature_or_proposer', {
      actual: bytesToHex(header.newStateRoot),
    });
    return { ok: false, mismatch: true, reason: 'invalid signature/proposer', anomaly: stateObj.anomaly };
  }
  if (!bytesEqual(header.prevStateRoot, stateObj.confirmedStateRoot)) {
    recordMismatch(stateObj, header.epoch, 'prev_state_root_mismatch', {
      expected: bytesToHex(stateObj.confirmedStateRoot), actual: bytesToHex(header.newStateRoot),
    });
    return { ok: false, mismatch: true, reason: 'prev root mismatch', anomaly: stateObj.anomaly };
  }
  // O(1) length bound before hex regex / hashing: this function is shared by the party engine
  // (canonical payloads ≤ max(13, k+1) bytes) and the duel engine (Merkle-proof actions), and the
  // gossip layer never accepts a reveal payload larger than 16 KiB — anything above can never
  // match revealRoot in any engine, so reject it before touching the bytes.
  const maxPayloadBytes = 16384;
  if (!Array.isArray(record.payloads) || record.payloads.length !== playerCount
    || !record.payloads.every((p) => (p instanceof Uint8Array)
      ? p.length <= maxPayloadBytes
      : (typeof p === 'string' && (p.length & 1) === 0 && p.length / 2 <= maxPayloadBytes && /^(?:[0-9a-fA-F]{2})*$/.test(p)))) {
    recordMismatch(stateObj, header.epoch, 'reveal_root_mismatch', { expected: bytesToHex(header.revealRoot), actual: null });
    return { ok: false, mismatch: true, reason: 'reveal root mismatch', anomaly: stateObj.anomaly };
  }
  let payloads;
  try {
    payloads = record.payloads.map((p) => (p instanceof Uint8Array ? p : hexToBytes(p)));
  } catch {
    recordMismatch(stateObj, header.epoch, 'reveal_root_mismatch', { expected: bytesToHex(header.revealRoot), actual: null });
    return { ok: false, mismatch: true, reason: 'reveal root mismatch', anomaly: stateObj.anomaly };
  }
  const commitsShapeOk = Array.isArray(record.commits) && record.commits.length === playerCount
    && record.commits.every((c) => (c instanceof Uint8Array && c.length === 32)
      || (typeof c === 'string' && /^[0-9a-fA-F]{64}$/.test(c)));
  if (!commitsShapeOk) {
    recordMismatch(stateObj, header.epoch, 'commit_root_mismatch', { expected: bytesToHex(header.commitRoot), actual: null });
    return { ok: false, mismatch: true, reason: 'commit root mismatch', anomaly: stateObj.anomaly };
  }
  const commits = record.commits.map((c) => (c instanceof Uint8Array ? c : hexToBytes(c)));
  const cr = computeCommitRoot(stateObj.sessionId, header.epoch, commits, playerCount);
  if (!bytesEqual(cr, header.commitRoot)) {
    recordMismatch(stateObj, header.epoch, 'commit_root_mismatch', { expected: bytesToHex(header.commitRoot), actual: bytesToHex(cr) });
    return { ok: false, mismatch: true, reason: 'commit root mismatch', anomaly: stateObj.anomaly };
  }
  const rr = computeRevealRoot(payloads, playerCount);
  if (!bytesEqual(rr, header.revealRoot)) {
    recordMismatch(stateObj, header.epoch, 'reveal_root_mismatch', { expected: bytesToHex(header.revealRoot), actual: bytesToHex(rr) });
    return { ok: false, mismatch: true, reason: 'reveal root mismatch', anomaly: stateObj.anomaly };
  }
  let exec;
  try {
    exec = engine.execute(cloneStateFor(engine, stateObj.confirmedState), {
      epoch: header.epoch, k: stateObj.k, playerPayloads: payloads,
    });
  } catch (err) {
    recordMismatch(stateObj, header.epoch, 'execution_error', { reason: String(err.message || err) });
    return { ok: false, mismatch: true, reason: 'execution error', anomaly: stateObj.anomaly };
  }
  if (!bytesEqual(exec.stateRoot, header.newStateRoot)) {
    // Roll back to the last confirmed state and retry; state is untouched.
    if ('predictedState' in stateObj) {
      stateObj.predictedState = cloneStateFor(engine, stateObj.confirmedState);
      stateObj.predictedDirty = false;
    }
    recordMismatch(stateObj, header.epoch, 'state_root_mismatch', {
      expected: bytesToHex(header.newStateRoot), actual: bytesToHex(exec.stateRoot),
    });
    return { ok: false, mismatch: true, reason: 'state root mismatch', anomaly: stateObj.anomaly };
  }
  // Confirm and rebase: discard prediction, advance confirmed state.
  stateObj.confirmedState = exec.state;
  stateObj.confirmedEpoch = header.epoch;
  stateObj.confirmedTipHash = headerHash(headerBytes).slice();
  stateObj.confirmedStateRoot = header.newStateRoot.slice();
  stateObj.consecutiveMismatches = 0;
  if ('predictedState' in stateObj) {
    stateObj.predictedState = cloneStateFor(engine, stateObj.confirmedState);
    stateObj.predictedDirty = false;
  }
  stateObj.needsSync = false;
  const winnerSeat = typeof exec.winnerSeat === 'number' ? exec.winnerSeat : 255;
  const block = {
    epoch: header.epoch,
    view,
    headerBytes: headerBytes.slice(),
    header,
    hash: stateObj.confirmedTipHash.slice(),
    payloads,
    commits,
    stateRoot: header.newStateRoot.slice(),
    finished: !!exec.finished,
    winner: exec.winner,
    winnerSeat,
    resultCode: exec.resultCode,
    events: exec.events === undefined ? null : exec.events,
    mgResults: exec.mgResults === undefined ? null : exec.mgResults,
  };
  stateObj.blocks.push(block);
  return { ok: true, block, finished: !!exec.finished, winner: exec.winner, winnerSeat, resultCode: exec.resultCode };
}

export class ChainClient {
  constructor({
    genesis, verify, minerPubKeys = null, engine = defaultEngine,
    mismatchThreshold = 5, onAnomaly = null,
  }) {
    this.genesis = genesis;
    this.verify = verify;
    this.engine = engine;
    this.sessionId = genesis.sessionId;
    this.playerCount = Array.isArray(genesis.players) && genesis.players.length ? genesis.players.length : 2;
    this.minerPubKeys = minerPubKeys || {};
    if (!this.minerPubKeys || !Object.keys(this.minerPubKeys).length) {
      for (const m of genesis.miners || []) this.minerPubKeys[m.id] = m.pubkey;
    }
    this.minerIds = genesis.miners.map((m) => m.id);
    this.mismatchThreshold = mismatchThreshold;
    this.onAnomaly = onAnomaly;
    this.k = genesis.params.k;
    this.genesisHash = blake3(genesis.preimage);
    this.initialState = engine.deserializeState ? engine.deserializeState(genesis.initialState) : deserializeCoreState(genesis.initialState);
    this.confirmedState = cloneStateFor(engine, this.initialState);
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
    return applyVerifiedBlockToState(this, record, this.verify, this.engine);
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

  /** Local prediction for rendering; does not touch confirmed state. Duel engine only. */
  predict(frameInputs, { epoch = this.confirmedEpoch + 1, frame = 0 } = {}) {
    const base = this.predictedState ? cloneStateFor(this.engine, this.predictedState) : cloneStateFor(this.engine, this.confirmedState);
    let res = { applied: false };
    if (this.engine === defaultEngine) res = applyDuelFrame(base, frameInputs, { epoch, frame });
    this.predictedState = base;
    this.predictedDirty = true;
    return { applied: res.applied, state: base, stateRoot: bytesToHex(stateRootFor(this.engine, base)) };
  }

  rollbackToLastConfirmed() {
    this.predictedState = cloneStateFor(this.engine, this.confirmedState);
    this.predictedDirty = false;
    return { state: this.predictedState, stateRoot: this.getStateRoot(), epoch: this.confirmedEpoch };
  }

  getRenderState() {
    const hasPrediction = !!this.predictedState && this.predictedDirty;
    return {
      state: hasPrediction ? this.predictedState : this.confirmedState,
      isPredicted: hasPrediction,
      confirmedRoot: this.getStateRoot(),
      predictedRoot: hasPrediction ? bytesToHex(stateRootFor(this.engine, this.predictedState)) : null,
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