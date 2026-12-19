/**
 * PoA proposer + BFT vote miner state machine (N=4, f=1, QUORUM=3, MAX_VIEW from genesis).
 *
 * Flow per epoch:
 *   CommitWindow -> RevealWindow -> Propose/AwaitHeader -> VoteCollect -> CONFIRM | view+1
 *   view > MAX_VIEW -> FrozenAudit (EndBlock result=1; confirmed epoch rewards still paid)
 *   core finished -> EndSettlement (EndBlock with >=3 miner signatures) -> Done
 *
 * Turn-based fast path (params.turnBased && !params.commitReveal): TX_REVEAL is accepted
 * directly in a single input window (no hash commit + second reveal window), cutting roughly
 * Wc + Wr + RTT from the epoch.
 *
 * Pure JS, no timers: callers drive time with tick(now) and route raw message bytes through
 * handleMessage(bytes, fromId). All signatures use Ed25519 callbacks supplied by the caller.
 */
import {
  MSG, PROTOCOL_VERSION, VOTE, END_RESULT, SYNC_SUBTYPE, BLOCK_HEADER_SIZE,
  encodeBlockHeaderPreimage, signBlockHeader, decodeBlockHeader, headerHash, headerPreimageFromBytes,
  encodeVotePreimage, encodeVote, decodeVote,
  decodeTxCommit, decodeTxReveal, computeCommitHash, computeCommitRoot, computeRevealRoot,
  EMPTY_PAYLOAD, EMPTY_NONCE,
  decodeEndBlock, encodeEndBlock, encodeEndBlockPreimage, verifyEndBlock, computeRewardsRoot,
  encodeSyncReq, encodeSyncResp, decodeSync, MAX_SYNC_PAGE_BLOCKS,
  signHeartbeat, decodeHeartbeat,
  fixed16, fixed32, bytesToHex, hexToBytes, bytesEqual,
} from './protocol.js';
import { blake3 } from './blake3.js';
import { cloneDuelState, deserializeCoreState, executeDuelEpoch, duelStateRoot } from './core.js';
import { validateChainParams } from './params.js';
import {
  FinalityOutbox, DEFAULT_FINALITY_RETRY_MS, DEFAULT_FINALITY_MAX_ATTEMPTS,
  finalityStorageKey as defaultFinalityStorageKey,
} from './finality-outbox.js';
import {
  QUORUM, MINER_COUNT, PHASE, PHASE_NAME, defaultEngine,
  aggregateRewards, classifyDivergence,
  DEFAULT_SYNC_PAGE_SIZE, DEFAULT_SYNC_MAX_RETRIES, DEFAULT_SYNC_RETRY_MS, DEFAULT_SYNC_MAX_PAGES,
} from './consensus-config.js';
import { ConsensusFinalityMixin } from './consensus-finality.js';

export {
  QUORUM, MINER_COUNT, PHASE, PHASE_NAME, defaultEngine, aggregateRewards, classifyDivergence,
  DEFAULT_SYNC_PAGE_SIZE, DEFAULT_SYNC_MAX_RETRIES, DEFAULT_SYNC_RETRY_MS, DEFAULT_SYNC_MAX_PAGES,
} from './consensus-config.js';

export class MinerNode extends ConsensusFinalityMixin {
  constructor({
    id, sign, verify, genesis, send = () => {}, now = 0, engine = defaultEngine,
    observeOnly = false, onBlock = null, onEndBlock = null, onDivergence = null,
    onViolation = null, onPlayerAudit = null,
    syncPageSize = DEFAULT_SYNC_PAGE_SIZE, syncMaxRetries = DEFAULT_SYNC_MAX_RETRIES,
    syncRetryMs = DEFAULT_SYNC_RETRY_MS, syncMaxPages = DEFAULT_SYNC_MAX_PAGES,
    finalityPush = true, finalityRetryMs = DEFAULT_FINALITY_RETRY_MS,
    finalityMaxAttempts = DEFAULT_FINALITY_MAX_ATTEMPTS,
    finalityStorage = null, finalityStorageKey = null,
    startBarrier = false, barrierSettleMs = 120,
    barrierHeartbeatMs = 50, barrierTimeoutMs = 1500,
  }) {
    super();
    if (!genesis) throw new Error('genesis required');
    if (!Number.isInteger(syncPageSize) || syncPageSize < 1 || syncPageSize > MAX_SYNC_PAGE_BLOCKS) {
      throw new RangeError(`syncPageSize must be an integer in 1..${MAX_SYNC_PAGE_BLOCKS}`);
    }
    if (!Number.isInteger(syncMaxRetries) || syncMaxRetries < 0) throw new RangeError('syncMaxRetries must be a non-negative integer');
    if (!Number.isInteger(syncRetryMs) || syncRetryMs < 1) throw new RangeError('syncRetryMs must be a positive integer');
    if (!Number.isInteger(syncMaxPages) || syncMaxPages < 1) throw new RangeError('syncMaxPages must be a positive integer');
    if (typeof finalityPush !== 'boolean') throw new TypeError('finalityPush must be a boolean');
    if (!Number.isInteger(finalityRetryMs) || finalityRetryMs < 1) throw new RangeError('finalityRetryMs must be a positive integer');
    if (!Number.isInteger(finalityMaxAttempts) || finalityMaxAttempts < 1) throw new RangeError('finalityMaxAttempts must be a positive integer');
    if (finalityStorage !== null && (typeof finalityStorage !== 'object'
      || typeof finalityStorage.getItem !== 'function' || typeof finalityStorage.setItem !== 'function')) {
      throw new TypeError('finalityStorage must provide getItem/setItem');
    }
    if (finalityStorageKey !== null && (typeof finalityStorageKey !== 'string' || !finalityStorageKey.length)) {
      throw new TypeError('finalityStorageKey must be a non-empty string or null');
    }
    if (typeof startBarrier !== 'boolean') throw new TypeError('startBarrier must be a boolean');
    if (!Number.isInteger(barrierSettleMs) || barrierSettleMs < 0) throw new RangeError('barrierSettleMs must be a non-negative integer');
    if (!Number.isInteger(barrierHeartbeatMs) || barrierHeartbeatMs < 1) throw new RangeError('barrierHeartbeatMs must be a positive integer');
    if (!Number.isInteger(barrierTimeoutMs) || barrierTimeoutMs < 1) throw new RangeError('barrierTimeoutMs must be a positive integer');
    this.id = id;
    this.sign = sign;
    this.verify = verify;
    this.genesis = genesis;
    this.send = send;
    this.now = now;
    this.engine = engine;
    this.observeOnly = observeOnly;
    this.onBlock = onBlock;
    this.onEndBlock = onEndBlock;
    this.onDivergence = onDivergence;
    this.onViolation = onViolation;
    this.onPlayerAudit = onPlayerAudit;
    this.syncPageSize = syncPageSize;
    this.syncMaxRetries = syncMaxRetries;
    this.syncRetryMs = syncRetryMs;
    this.syncMaxPages = syncMaxPages;
    this.finalityPush = finalityPush;
    this.finalityRetryMs = finalityRetryMs;
    this.finalityMaxAttempts = finalityMaxAttempts;
    this.finalityStorage = finalityStorage;
    this.finalityStorageKey = finalityStorageKey;
    this.finalityOutbox = null;
    this.finalityPushes = 0;
    this.finalityAcksSent = 0;
    this.finalityAcksReceived = 0;
    this.startBarrier = startBarrier;
    this.barrierSettleMs = barrierSettleMs;
    this.barrierHeartbeatMs = barrierHeartbeatMs;
    this.barrierTimeoutMs = barrierTimeoutMs;
    this.genesisSeen = new Set();
    this.genesisReleaseAt = null;
    this.genesisDeadline = 0;
    this.genesisLastHeartbeatAt = -Infinity;

    this.sessionId = fixed16(genesis.sessionId, 'sessionId');
    this.params = { ...genesis.params };
    const errs = validateChainParams(this.params);
    if (errs.length) throw new Error(`invalid genesis params: ${errs.join('; ')}`);
    this.k = this.params.k;
    this.wcMs = this.params.wcMs;
    this.wrMs = this.params.wrMs;
    this.minerIds = genesis.miners.map((m) => m.id);
    if (this.minerIds.length !== MINER_COUNT || new Set(this.minerIds).size !== MINER_COUNT) {
      throw new Error('genesis must declare exactly 4 distinct miners');
    }
    if (!this.minerIds.includes(id)) throw new Error(`miner id ${id} not in genesis miner list`);
    this.minerPubKeys = {};
    for (const m of genesis.miners) this.minerPubKeys[m.id] = m.pubkey;
    this.playerPubKeys = genesis.players.map((p) => p.pubkey);
    if (this.playerPubKeys.length !== 2) throw new Error('genesis must declare exactly 2 players');
    this.genesisHash = blake3(genesis.preimage);
    this.totalFee = genesis.players.reduce((acc, p) => acc + BigInt(p.feeRecord.amount), 0n);

    // Clone-only state loaded from genesis initialState; miners never see card openings.
    this.coreState = deserializeCoreState(genesis.initialState);
    const initRoot = duelStateRoot(this.coreState);
    if (!bytesEqual(initRoot, genesis.initialStateRoot)) throw new Error('genesis initialStateRoot mismatch');
    this.tipStateRoot = genesis.initialStateRoot.slice();
    this.tipHash = this.genesisHash;

    this.phase = PHASE.Init;
    this.epoch = 0;
    this.view = 0;
    this.chain = [];
    this.rewards = [];
    this.violations = [];
    this.playerStreaks = [0, 0];
    this.lastViolationEpoch = [-Infinity, -Infinity];
    this.faults = [];
    this.divergences = [];
    this.dropped = { duplicates: 0, invalid: 0, stale: 0, late: 0 };
    this.gossipRelayed = 0;
    this.gossipRetransmits = 0;
    this.gossipPending = new Map();
    this.finalityResends = 0;
    this.syncRequests = 0;
    this.syncResponses = 0;
    this.syncRetries = 0;
    this.syncFailures = 0;
    this._lastSyncReqMeta = null;
    this.sync = this._emptySyncState();
    this.started = false;
    this.finished = false;
    this.frozenReason = null;
    this.phaseDeadline = 0;
    this.lastHeartbeatAt = -Infinity;
    this.lastSeen = new Map();
    this._resetEpochState();
    this._resetEndBlockState();
    // Verified player txs for the next epoch, keyed by epoch ([2] slots each).
    // Promoted into earlyCommits/earlyReveals when the local epoch advances.
    this._nextCommits = new Map();
    this._nextReveals = new Map();
    // FrozenAudit catch-up recovery: request SYNC from the peer that proved a newer
    // quorum-signed tip; arm recovery accounting only when SYNC actually advances.
    this.frozenRecoveryRequests = 0;
    this.frozenRecoveries = 0;
    this._frozenRecoveryArmed = false;
    this._frozenRecoveryPendingPeer = null;
  }


  _resetEpochState() {
    this.commits = [null, null];
    this.directReveals = [null, null];
    this.reveals = [null, null];
    this.revealProcessed = [false, false];
    this.effectiveCommits = [null, null];
    this.effectivePayloads = [null, null];
    this.effectiveNonces = [EMPTY_NONCE, EMPTY_NONCE];
    this.commitRoot = null;
    this.revealRoot = null;
    this.pendingHeader = null;
    this.pendingHeaderBytes = null;
    this.pendingHeaderHash = null;
    this.pendingExecution = null;
    this.votes = new Map();
    this.observedHeader = null;
    this.gossipPending = new Map();
    // Phase-skew buffers: real timers/clocks let a peer enter the next phase (or
    // Genesis release) a few milliseconds before us. Keep bounded pre-phase inputs
    // instead of dropping them as stale, then replay them when the phase opens.
    this.earlyCommits = [null, null];
    this.earlyReveals = [null, null];
    this.earlyHeaderBytes = null;
    this.earlyVotes = new Map();
  }

  _resetEndBlockState() {
    this.endBlockBase = null;
    this.endBlockSigs = new Map();
    this.endBlockFinal = null;
    this.endBlockFinalDecoded = null;
  }

  start(now = this.now) {
    if (this.started) return;
    this.now = now;
    this.started = true;
    this.lastHeartbeatAt = now;
    for (const mid of this.minerIds) if (mid !== this.id) this.lastSeen.set(mid, now);
    if (this.startBarrier) {
      // Genesis quorum barrier: exchange short-interval heartbeats with peers and
      // release the first CommitWindow together, so timers started on different
      // browser pages do not drift by a whole Wc/Wr window before epoch 0.
      this.phase = PHASE.Genesis;
      this.genesisSeen = new Set([this.id]);
      this.genesisReleaseAt = null;
      this.genesisDeadline = now + this.barrierTimeoutMs;
      this.genesisLastHeartbeatAt = now;
      this._sendHeartbeat();
      return;
    }
    this.phase = PHASE.Genesis;
    this._beginEpoch();
  }

  expectedProposerId(epoch = this.epoch, view = this.view) {
    return this.minerIds[(epoch + view) % this.minerIds.length];
  }

  isProposer(epoch = this.epoch, view = this.view) {
    return this.expectedProposerId(epoch, view) === this.id;
  }

  /** Adaptive window: only Wc/Wr move with observed EWMA; K is fixed from genesis. */
  adaptWindows(ewmaOneWayMs) {
    const w = Math.max(20, Math.min(150, Math.round(ewmaOneWayMs * 1.5)));
    this.wcMs = w;
    this.wrMs = w;
    return { wcMs: w, wrMs: w };
  }

  tipHashBytes() {
    return this.tipHash;
  }

  /** Record a player violation; 5 consecutive epochs with violations flags the player for audit. */
  _noteViolation(playerId, kind, reason = null) {
    if (playerId !== 0 && playerId !== 1) return;
    if (this.lastViolationEpoch[playerId] === this.epoch) return; // one streak increment per epoch
    if (this.lastViolationEpoch[playerId] === this.epoch - 1) this.playerStreaks[playerId] += 1;
    else this.playerStreaks[playerId] = 1;
    this.lastViolationEpoch[playerId] = this.epoch;
    const rec = { epoch: this.epoch, playerId, kind, reason };
    this.violations.push(rec);
    if (this.onViolation) {
      try { this.onViolation({ ...rec, minerId: this.id }); } catch { /* observer errors must not affect consensus */ }
    }
    if (this.playerStreaks[playerId] === 5) {
      const audit = { minerId: this.id, epoch: this.epoch, playerId, kind: 'player_audit_triggered', streak: this.playerStreaks[playerId] };
      this.faults.push(audit);
      if (this.onPlayerAudit) {
        try { this.onPlayerAudit(audit); } catch { /* observer errors must not affect consensus */ }
      }
    }
  }

  _collectExecutionViolations(exec) {
    if (!exec) return;
    if (exec.inputErrors) {
      for (let pid = 0; pid < 2; pid += 1) {
        if (exec.inputErrors[pid]) this._noteViolation(pid, 'malformed_payload', exec.inputErrors[pid]);
      }
    }
    if (Array.isArray(exec.results)) {
      for (const r of exec.results) {
        if (r && r.applied === 'invalid' && (r.player === 0 || r.player === 1)) {
          this._noteViolation(r.player, 'invalid_input', r.reason || 'invalid');
        }
      }
    }
  }

  stats() {
    const fs = this.finalityOutbox ? this.finalityOutbox.stats() : null;
    return {
      id: this.id,
      phase: this.phase,
      phaseName: PHASE_NAME[this.phase],
      epoch: this.epoch,
      view: this.view,
      chainLen: this.chain.length,
      tipHash: bytesToHex(this.tipHash),
      stateRoot: bytesToHex(this.tipStateRoot),
      rewards: aggregateRewards(this.rewards),
      violations: this.violations.length,
      faults: this.faults.length,
      divergences: this.divergences.length,
      dropped: { ...this.dropped },
      gossipRelayed: this.gossipRelayed,
      gossipRetransmits: this.gossipRetransmits,
      finalityResends: this.finalityResends,
      finalityPush: this.finalityPush,
      finalityStarted: Boolean(this.finalityOutbox),
      finalityPushes: this.finalityPushes,
      finalityAcksSent: this.finalityAcksSent,
      finalityAcksReceived: this.finalityAcksReceived,
      finalityDelivered: fs ? fs.delivered : 0,
      finalityPending: fs ? fs.pending : 0,
      finalityExhausted: fs ? fs.exhausted : 0,
      syncActive: this.sync.active,
      syncAwaiting: this.sync.awaiting,
      syncRequests: this.syncRequests,
      syncResponses: this.syncResponses,
      syncRetries: this.syncRetries,
      syncPages: this.sync.pages,
      syncFailures: this.syncFailures,
      frozenReason: this.frozenReason,
      frozenRecoveryRequests: this.frozenRecoveryRequests,
      frozenRecoveries: this.frozenRecoveries,
      frozenRecoveryPending: this._frozenRecoveryArmed || this._frozenRecoveryPendingPeer !== null,
      endBlock: this.endBlockFinal ? bytesToHex(this.endBlockFinal) : null,
    };
  }

  // -------------------------------------------------------------------------
  // Epoch lifecycle
  // -------------------------------------------------------------------------

  _beginEpoch() {
    const genesisEarly = this.phase === PHASE.Genesis;
    const earlyCommits = genesisEarly ? this.earlyCommits : null;
    const earlyReveals = genesisEarly ? this.earlyReveals : null;
    const nextCommits = this._nextCommits.get(this.epoch) || null;
    const nextReveals = this._nextReveals.get(this.epoch) || null;
    for (const key of [...this._nextCommits.keys()]) if (key <= this.epoch) this._nextCommits.delete(key);
    for (const key of [...this._nextReveals.keys()]) if (key <= this.epoch) this._nextReveals.delete(key);
    this._resetEpochState();
    this.view = 0;
    this.phase = PHASE.CommitWindow;
    this.phaseDeadline = this.now + this.wcMs;
    const bufferedCommits = earlyCommits || nextCommits;
    if (bufferedCommits) {
      for (const bytes of bufferedCommits) if (bytes) this._onCommit(bytes);
    }
    const bufferedReveals = earlyReveals || nextReveals;
    if (bufferedReveals && this.params.commitReveal) {
      for (let pid = 0; pid < 2; pid += 1) {
        if (bufferedReveals[pid]) this.earlyReveals[pid] = bufferedReveals[pid];
      }
    }
  }

  _tickGenesis() {
    if (this.phase !== PHASE.Genesis) return;
    if (this.now - this.genesisLastHeartbeatAt >= this.barrierHeartbeatMs) {
      this.genesisLastHeartbeatAt = this.now;
      this._sendHeartbeat();
    }
    if (this.genesisReleaseAt === null) {
      const allSeen = this.genesisSeen.size >= this.minerIds.length;
      const quorumSeen = this.genesisSeen.size >= QUORUM;
      const timedOut = this.now >= this.genesisDeadline;
      if (allSeen || timedOut) {
        const settle = (allSeen || quorumSeen) ? this.barrierSettleMs : 0;
        this.genesisReleaseAt = this.now + settle;
      }
    }
    if (this.genesisReleaseAt !== null && this.now >= this.genesisReleaseAt) {
      this._beginEpoch();
    }
  }

  tick(now) {
    this.now = Math.max(this.now, now);
    if (!this.started) return;
    if (this.phase === PHASE.Genesis) {
      this._tickGenesis();
      return;
    }
    if (this.finished) {
      if (this.finalityOutbox) this.finalityOutbox.tick(this.now);
      return;
    }
    if (this.sync.active && this.sync.awaiting) {
      this._maybeRetrySync();
      return;
    }
    if (this.now - this.lastHeartbeatAt >= Math.max(20, Math.floor(this.params.heartbeatTimeoutMs / 3))) {
      this.lastHeartbeatAt = this.now;
      this._sendHeartbeat();
    }
    if (this.phase === PHASE.CommitWindow || this.phase === PHASE.RevealWindow) this._retransmitGossip();
    if (this.phase === PHASE.CommitWindow && this.now >= this.phaseDeadline) {
      this._closeCommitWindow();
    }
    if (this.phase === PHASE.RevealWindow && this.now >= this.phaseDeadline) {
      this._closeRevealWindow();
    }
    if (this.phase === PHASE.AwaitHeader && this.now >= this.phaseDeadline) {
      this._rotateView('proposer_timeout');
    }
    if (this.phase === PHASE.VoteCollect && this.now >= this.phaseDeadline) {
      this._checkVoteOutcome(true);
    }
  }

  _closeCommitWindow() {
    if (this.phase !== PHASE.CommitWindow) return;
    this.gossipPending.clear();
    if (this.params.commitReveal) {
      const emptyCommit = (pid) => computeCommitHash(this.sessionId, this.epoch, pid, EMPTY_PAYLOAD, EMPTY_NONCE);
      this.effectiveCommits = [0, 1].map((pid) => (this.commits[pid] ? this.commits[pid].commit : emptyCommit(pid)));
      this.commitRoot = computeCommitRoot(this.sessionId, this.epoch, this.effectiveCommits);
      this.phase = PHASE.RevealWindow;
      this.phaseDeadline = this.now + this.wrMs;
      const earlyReveals = this.earlyReveals;
      this.earlyReveals = [null, null];
      for (const bytes of earlyReveals) if (bytes) this._onReveal(bytes);
      return;
    }
    // Turn-based direct mode: TX_REVEAL payloads collected in the single window.
    this.effectivePayloads = [0, 1].map((pid) => (this.directReveals[pid] ? this.directReveals[pid].payload : EMPTY_PAYLOAD));
    this.effectiveNonces = [0, 1].map((pid) => (this.directReveals[pid] ? this.directReveals[pid].nonce : EMPTY_NONCE));
    this.effectiveCommits = [0, 1].map((pid) => computeCommitHash(this.sessionId, this.epoch, pid, this.effectivePayloads[pid], this.effectiveNonces[pid]));
    this.commitRoot = computeCommitRoot(this.sessionId, this.epoch, this.effectiveCommits);
    this.revealRoot = computeRevealRoot(this.effectivePayloads);
    this._startProposal();
  }

  _closeRevealWindow() {
    if (this.phase !== PHASE.RevealWindow) return;
    this.gossipPending.clear();
    for (let pid = 0; pid < 2; pid += 1) {
      if (!this.revealProcessed[pid]) {
        this._noteViolation(pid, 'missing_reveal');
        this.reveals[pid] = { payload: EMPTY_PAYLOAD, nonce: EMPTY_NONCE };
      } else if (!this.reveals[pid]) {
        this.reveals[pid] = { payload: EMPTY_PAYLOAD, nonce: EMPTY_NONCE };
      }
    }
    this.effectivePayloads = [0, 1].map((pid) => this.reveals[pid].payload);
    this.revealRoot = computeRevealRoot(this.effectivePayloads);
    this._startProposal();
  }

  _startProposal() {
    this.votes = new Map();
    this.pendingHeader = null;
    this.pendingHeaderBytes = null;
    this.pendingHeaderHash = null;
    this.pendingExecution = null;
    const earlyHeader = this.earlyHeaderBytes;
    this.earlyHeaderBytes = null;
    if (this.isProposer()) {
      this.phase = PHASE.Propose;
      this._propose();
    } else {
      this.phase = PHASE.AwaitHeader;
      this.phaseDeadline = this.now + this.params.proposeTimeoutMs;
      if (earlyHeader) this._onHeader(earlyHeader);
    }
  }

  _propose() {
    let exec;
    try {
      const base = cloneDuelState(this.coreState);
      exec = this.engine.execute(base, { epoch: this.epoch, k: this.k, playerPayloads: this.effectivePayloads });
    } catch (err) {
      this.faults.push({ minerId: this.id, epoch: this.epoch, view: this.view, kind: 'execution_error', message: String(err && err.message ? err.message : err) });
      // Cannot propose -> remain in Propose until timeout rotates the view.
      this.phaseDeadline = this.now + this.params.proposeTimeoutMs;
      return;
    }
    this._collectExecutionViolations(exec);
    const fields = {
      version: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      epoch: this.epoch,
      prevStateRoot: this.tipStateRoot,
      commitRoot: this.commitRoot,
      revealRoot: this.revealRoot,
      newStateRoot: exec.stateRoot,
      proposerId: this.id,
    };
    const headerBytes = signBlockHeader(fields, this.sign);
    const decoded = decodeBlockHeader(headerBytes);
    const hash = headerHash(headerBytes);
    this.pendingHeader = { ...fields, sig: decoded.sig };
    this.pendingHeaderBytes = headerBytes;
    this.pendingHeaderHash = hash;
    this.pendingExecution = exec;
    this.phase = PHASE.VoteCollect;
    this.phaseDeadline = this.now + this.params.voteTimeoutMs;
    this.send(headerBytes);
    this._castVote(VOTE.APPROVE);
  }

  _rotateView(reason) {
    const oldView = this.view;
    this.faults.push({ minerId: this.expectedProposerId(), epoch: this.epoch, view: oldView, kind: reason });
    if (oldView + 1 > this.params.maxView) {
      this._freeze(`max_view_exceeded:${reason}`);
      return;
    }
    this.view = oldView + 1;
    this.votes = new Map();
    this.earlyVotes = new Map();
    this.earlyHeaderBytes = null;
    this.pendingHeader = null;
    this.pendingHeaderBytes = null;
    this.pendingHeaderHash = null;
    this.pendingExecution = null;
    if (this.isProposer()) {
      this.phase = PHASE.Propose;
      this._propose();
    } else {
      this.phase = PHASE.AwaitHeader;
      this.phaseDeadline = this.now + this.params.proposeTimeoutMs;
    }
  }

  _freeze(reason) {
    if (this.phase === PHASE.FrozenAudit || this.phase === PHASE.Done || this.finished) return;
    this.phase = PHASE.FrozenAudit;
    this.frozenReason = reason;
    this._nextCommits.clear();
    this._nextReveals.clear();
    this._startEndBlock(END_RESULT.AUDIT_FREEZE);
  }

  // -------------------------------------------------------------------------
  // Header / votes
  // -------------------------------------------------------------------------

  _onHeader(bytes) {
    if (this.phase !== PHASE.AwaitHeader) {
      if (this.pendingHeaderBytes && bytesEqual(this.pendingHeaderBytes, bytes)) {
        this.dropped.duplicates += 1;
        return;
      }
      if (this.phase === PHASE.RevealWindow || this.phase === PHASE.CommitWindow) {
        // A faster proposer may finish its window and send the header while our
        // own window (commit or reveal) is still open. Validate and hold it for
        // _startProposal once our local commit/reveal roots are ready.
        let early;
        try { early = decodeBlockHeader(bytes); } catch { this.dropped.invalid += 1; return; }
        if (early.version !== PROTOCOL_VERSION || !bytesEqual(early.sessionId, this.sessionId) || early.epoch !== this.epoch) {
          this.dropped.stale += 1;
          return;
        }
        if (early.proposerId !== this.expectedProposerId()) {
          this.divergences.push({ epoch: this.epoch, view: this.view, kind: 'cheat', reason: 'wrong_proposer' });
          this.dropped.invalid += 1;
          return;
        }
        if (!this.verify(this.minerPubKeys[early.proposerId], headerPreimageFromBytes(bytes), early.sig)) {
          this.divergences.push({ epoch: this.epoch, view: this.view, kind: 'cheat', reason: 'bad_proposer_sig', proposerId: early.proposerId });
          this.dropped.invalid += 1;
          return;
        }
        if (this.earlyHeaderBytes && bytesEqual(this.earlyHeaderBytes, bytes)) {
          this.dropped.duplicates += 1;
          return;
        }
        this.earlyHeaderBytes = bytes.slice();
        return;
      }
      this.dropped.stale += 1;
      return;
    }
    let header;
    try { header = decodeBlockHeader(bytes); } catch { this.dropped.invalid += 1; return; }
    if (header.version !== PROTOCOL_VERSION || !bytesEqual(header.sessionId, this.sessionId) || header.epoch !== this.epoch) {
      this.dropped.stale += 1;
      return;
    }
    const expectedProposer = this.expectedProposerId();
    if (header.proposerId !== expectedProposer) {
      this.divergences.push({ epoch: this.epoch, view: this.view, kind: 'cheat', reason: 'wrong_proposer' });
      this.dropped.invalid += 1;
      return;
    }
    this.pendingHeaderBytes = bytes.slice();
    this.pendingHeader = header;
    this.pendingHeaderHash = headerHash(bytes);

    const sigOk = this.verify(this.minerPubKeys[header.proposerId], headerPreimageFromBytes(bytes), header.sig);
    const rootsMatch = bytesEqual(header.commitRoot, this.commitRoot) && bytesEqual(header.revealRoot, this.revealRoot);
    const prevOk = bytesEqual(header.prevStateRoot, this.tipStateRoot);
    let exec = null;
    let execError = null;
    try {
      exec = this.engine.execute(cloneDuelState(this.coreState), { epoch: this.epoch, k: this.k, playerPayloads: this.effectivePayloads });
    } catch (err) {
      execError = err;
    }
    if (exec) this._collectExecutionViolations(exec);
    this.pendingExecution = exec;
    const stateMatch = !!(exec && bytesEqual(exec.stateRoot, header.newStateRoot));
    const localOk = sigOk && rootsMatch && prevOk && !!exec && stateMatch;

    if (!localOk) {
      const kind = classifyDivergence({
        missingMessages: false,
        headerValidSignature: sigOk,
        headerRootsMatchLocal: rootsMatch,
        expectedStateRoot: header.newStateRoot,
        actualStateRoot: exec ? exec.stateRoot : null,
      });
      if (execError) this.faults.push({ minerId: this.id, epoch: this.epoch, view: this.view, kind: 'execution_error', message: String(execError.message || execError) });
      if (!sigOk || !rootsMatch || !prevOk) {
        this.divergences.push({ epoch: this.epoch, view: this.view, kind: 'cheat', reason: !sigOk ? 'bad_proposer_sig' : (!rootsMatch ? 'tx_roots_mismatch' : 'prev_root_mismatch'), proposerId: header.proposerId });
      } else if (kind) {
        this.divergences.push({ epoch: this.epoch, view: this.view, kind, expected: bytesToHex(header.newStateRoot), actual: exec ? bytesToHex(exec.stateRoot) : null });
      }
      if (this.onDivergence) this.onDivergence(this.divergences[this.divergences.length - 1]);
    }

    this.phase = PHASE.VoteCollect;
    this.phaseDeadline = this.now + this.params.voteTimeoutMs;
    if (!this.observeOnly) this._castVote(localOk ? VOTE.APPROVE : VOTE.REJECT);
    this._drainEarlyVotes();
  }

  _drainEarlyVotes() {
    if (!this.earlyVotes || this.earlyVotes.size === 0) return;
    const buffered = [...this.earlyVotes.values()];
    this.earlyVotes = new Map();
    const epoch = this.epoch;
    for (const bytes of buffered) {
      if (this.phase !== PHASE.VoteCollect || this.epoch !== epoch) break;
      this._onVote(bytes, true);
    }
  }

  _castVote(voteType) {
    if (this.observeOnly) return;
    if (!this.pendingHeaderHash || this.votes.has(this.id)) return;
    const fields = {
      version: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      epoch: this.epoch,
      headerHash: this.pendingHeaderHash,
      voterId: this.id,
      voteType,
    };
    const sig = this.sign(encodeVotePreimage(fields));
    const raw = encodeVote({ ...fields, sig });
    const decoded = decodeVote(raw);
    this.votes.set(this.id, decoded);
    this.send(raw);
    this._checkVoteOutcome(false);
  }

  _onVote(bytes, early = false) {
    if (this.phase !== PHASE.VoteCollect || !this.pendingHeaderBytes) {
      if (!early && (this.phase === PHASE.CommitWindow || this.phase === PHASE.RevealWindow || this.phase === PHASE.AwaitHeader)) {
        // Buffer votes for the current epoch while we are still closing our
        // commit/reveal window or waiting for the header; _drainEarlyVotes
        // checks headerHash and signatures once the header is installed.
        let earlyVote;
        try { earlyVote = decodeVote(bytes); } catch { this.dropped.invalid += 1; return; }
        if (earlyVote.version !== PROTOCOL_VERSION || !bytesEqual(earlyVote.sessionId, this.sessionId) || earlyVote.epoch !== this.epoch) {
          this.dropped.stale += 1;
          return;
        }
        if (!this.minerIds.includes(earlyVote.voterId)) { this.dropped.invalid += 1; return; }
        if (this.earlyVotes.has(earlyVote.voterId)) { this.dropped.duplicates += 1; return; }
        this.earlyVotes.set(earlyVote.voterId, bytes.slice());
        return;
      }
      this.dropped.stale += 1;
      return;
    }
    let vote;
    try { vote = decodeVote(bytes); } catch { this.dropped.invalid += 1; return; }
    if (vote.version !== PROTOCOL_VERSION || !bytesEqual(vote.sessionId, this.sessionId) || vote.epoch !== this.epoch) {
      this.dropped.stale += 1;
      return;
    }
    if (!this.minerIds.includes(vote.voterId)) {
      this.dropped.invalid += 1;
      return;
    }
    if (!bytesEqual(vote.headerHash, this.pendingHeaderHash)) {
      if (early) this.dropped.stale += 1;
      else this.dropped.invalid += 1;
      return;
    }
    if (this.votes.has(vote.voterId)) { this.dropped.duplicates += 1; return; }
    if (!this.verify(this.minerPubKeys[vote.voterId], vote.preimage, vote.sig)) {
      this.dropped.invalid += 1;
      this.divergences.push({ epoch: this.epoch, view: this.view, kind: 'cheat', reason: `bad_vote_sig:${vote.voterId}` });
      return;
    }
    this.votes.set(vote.voterId, vote);
    this._checkVoteOutcome(false);
  }

  _countVotes() {
    let approve = 0;
    let reject = 0;
    for (const v of this.votes.values()) {
      if (v.voteType === VOTE.APPROVE) approve += 1;
      else reject += 1;
    }
    return { approve, reject, total: this.votes.size };
  }

  _checkVoteOutcome(timedOut) {
    if (this.phase !== PHASE.VoteCollect || !this.pendingHeader) return;
    const { approve, reject, total } = this._countVotes();
    if (approve >= QUORUM) {
      this._confirmPendingBlock();
      return;
    }
    if (total >= this.minerIds.length && approve < QUORUM) {
      // 2:2 deadlock or explicit majority rejection: rotate, never force-confirm.
      this._rotateView(reject >= 2 ? 'rejected' : 'no_quorum');
      return;
    }
    if (timedOut) {
      this._rotateView(approve < QUORUM ? 'vote_timeout' : 'unknown');
      return;
    }
  }

  _confirmPendingBlock() {
    const header = this.pendingHeader;
    const headerBytes = this.pendingHeaderBytes;
    const hash = this.pendingHeaderHash;
    const exec = this.pendingExecution;
    let execState = null;
    let finished = false;
    let resultCode = END_RESULT.NORMAL;
    let winner = null;
    if (exec && bytesEqual(exec.stateRoot, header.newStateRoot)) {
      execState = exec.state;
      finished = !!exec.finished;
      resultCode = exec.resultCode === null || exec.resultCode === undefined ? END_RESULT.NORMAL : exec.resultCode;
      winner = exec.winner;
    } else {
      this.divergences.push({ epoch: this.epoch, view: this.view, kind: 'determinism_bug', reason: 'quorum_header_differs_from_local_exec' });
    }
    const block = {
      epoch: this.epoch,
      view: this.view,
      headerBytes: headerBytes.slice(),
      header,
      hash: hash.slice(),
      stateRoot: header.newStateRoot.slice(),
      payloads: this.effectivePayloads.map((p) => p.slice()),
      commits: this.effectiveCommits.map((c) => c.slice()),
      commitRoot: this.commitRoot.slice(),
      revealRoot: this.revealRoot.slice(),
      resultCode,
      winner,
    };
    this.chain.push(block);
    this.tipHash = hash.slice();
    this.tipStateRoot = header.newStateRoot.slice();
    if (execState) this.coreState = execState;
    this.rewards.push({ minerId: header.proposerId, epoch: this.epoch, amount: BigInt(this.params.rewardPerEpoch) });
    const confirmedEpoch = this.epoch;
    void confirmedEpoch;
    if (this.onBlock) this.onBlock(block);

    this._resetEpochState();
    if (finished) {
      this.finalResult = { finished: true, resultCode, winner };
      this.phase = PHASE.EndSettlement;
      this._startEndBlock(resultCode);
    } else {
      this.epoch += 1;
      this._beginEpoch();
    }
  }

  // -------------------------------------------------------------------------
  // Message entry point
  // -------------------------------------------------------------------------

  handleMessage(bytes, fromId = null) {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!buf.length) return;
    if (buf.length < 2) { this.dropped.invalid += 1; return; }
    // BLOCK_HEADER has no type byte (offset 0 is version); length + version identifies it.
    if (buf.length === BLOCK_HEADER_SIZE && buf[0] === PROTOCOL_VERSION) {
      if (this.finished) this.dropped.late += 1;
      else this._onHeader(buf);
      return;
    }
    const type = buf[1];
    try {
      if (this.finished) {
        // Post-finality control plane: keep serving finality to lagging peers, accept
        // heartbeats for liveness accounting, and ignore everything else as late.
        switch (type) {
          case MSG.SYNC: {
            const msg = decodeSync(buf);
            if (msg.subtype === SYNC_SUBTYPE.REQ) this._onSyncReq(msg, fromId);
            else if (msg.subtype === SYNC_SUBTYPE.RESP) this.dropped.late += 1;
            else this.dropped.invalid += 1;
            break;
          }
          case MSG.END_BLOCK:
            this._onEndBlock(buf, fromId);
            break;
          case MSG.HEARTBEAT:
            this._onHeartbeat(buf);
            break;
          case MSG.TX_COMMIT:
          case MSG.TX_REVEAL:
          case MSG.VOTE:
            this.dropped.late += 1;
            break;
          default:
            this.dropped.invalid += 1;
        }
        return;
      }
      switch (type) {
        case MSG.TX_COMMIT:
          this._onCommit(buf);
          break;
        case MSG.TX_REVEAL:
          this._onReveal(buf);
          break;
        case MSG.VOTE:
          this._onVote(buf);
          break;
        case MSG.SYNC: {
          const msg = decodeSync(buf);
          if (msg.subtype === SYNC_SUBTYPE.REQ) this._onSyncReq(msg, fromId);
          else if (msg.subtype === SYNC_SUBTYPE.RESP) this._onSyncResp(msg, fromId);
          break;
        }
        case MSG.END_BLOCK:
          this._onEndBlock(buf, fromId);
          break;
        case MSG.HEARTBEAT:
          this._onHeartbeat(buf);
          break;
        default:
          this.dropped.invalid += 1;
      }
    } catch (err) {
      this.dropped.invalid += 1;
      this.faults.push({ minerId: this.id, epoch: this.epoch, view: this.view, kind: 'message_error', message: String(err && err.message ? err.message : err) });
    }
  }
}

export { encodeBlockHeaderPreimage };
