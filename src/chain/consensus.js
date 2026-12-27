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
import { adaptiveWindowMs, validateChainParams } from './params.js';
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
    maxFutureCommitBufferEpochs = 1,
    canonicalCommitConvergence = false,
    followProposerHeaderImmediately = false,
    pauseViewTimeoutWithoutQuorum = false,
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
    if (!Number.isInteger(maxFutureCommitBufferEpochs) || maxFutureCommitBufferEpochs < 1 || maxFutureCommitBufferEpochs > 256) {
      throw new RangeError('maxFutureCommitBufferEpochs must be an integer in 1..256');
    }
    if (typeof canonicalCommitConvergence !== 'boolean') throw new TypeError('canonicalCommitConvergence must be a boolean');
    if (typeof followProposerHeaderImmediately !== 'boolean') throw new TypeError('followProposerHeaderImmediately must be a boolean');
    if (typeof pauseViewTimeoutWithoutQuorum !== 'boolean') throw new TypeError('pauseViewTimeoutWithoutQuorum must be a boolean');
    this.pauseViewTimeoutWithoutQuorum = pauseViewTimeoutWithoutQuorum;
    this._lastQuorumWaitGossipAt = -Infinity;
    this._hbSeenSinceStart = new Map();
    this._quorumPaused = false;
    this._lastVoteRaw = null;
    this.followProposerHeaderImmediately = followProposerHeaderImmediately;
    this.maxFutureCommitBufferEpochs = maxFutureCommitBufferEpochs;
    this.canonicalCommitConvergence = canonicalCommitConvergence;
    this._canonBroadcastKeys = new Set();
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
    const declaredPlayers = this.playerPubKeys.length;
    if (!Number.isInteger(declaredPlayers) || declaredPlayers < 1 || declaredPlayers > 8) {
      throw new Error('genesis must declare 1..8 players');
    }
    this.playerCount = declaredPlayers;
    if (new Set(this.playerPubKeys.map((k) => bytesToHex(k))).size !== this.playerCount) {
      throw new Error('genesis player pubkeys must be distinct');
    }
    this.genesisHash = blake3(genesis.preimage);
    this.totalFee = genesis.players.reduce((acc, p) => {
      const amt = BigInt(p && p.feeRecord ? p.feeRecord.amount : 0);
      if (amt < 0n) throw new RangeError('feeRecord.amount must be non-negative');
      return acc + amt;
    }, 0n);
    if (this.engine.rulesHash instanceof Uint8Array && !bytesEqual(genesis.rulesHash, this.engine.rulesHash)) {
      throw new Error('genesis rulesHash mismatch with engine');
    }

    // Clone-only state loaded from genesis initialState; miners never see card openings.
    this.coreState = this._deserializeCoreState(genesis.initialState);
    const initRoot = this._stateRootOf(this.coreState);
    if (!bytesEqual(initRoot, genesis.initialStateRoot)) throw new Error('genesis initialStateRoot mismatch');
    this.tipStateRoot = genesis.initialStateRoot.slice();
    this.tipHash = this.genesisHash;

    this.phase = PHASE.Init;
    this.epoch = 0;
    this.view = 0;
    this.chain = [];
    this.rewards = [];
    this.violations = [];
    this.playerStreaks = new Array(this.playerCount).fill(0);
    this.lastViolationEpoch = new Array(this.playerCount).fill(-Infinity);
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
    // Quorum-approved header that our local execution could not match (usually
    // because we missed a player's commit/reveal). Never confirm it with a stale
    // coreState: pull the canonical block from an approving peer instead.
    this._quorumSyncEpoch = null;
    this._quorumSyncPeers = [];
    this._quorumSyncPeerIdx = 0;
    this._quorumSyncNextAt = 0;
    this.started = false;
    this.finished = false;
    this.frozenReason = null;
    this.phaseDeadline = 0;
    this.lastHeartbeatAt = -Infinity;
    this.lastSeen = new Map();
    this._resetEpochState();
    this._resetEndBlockState();
    // Verified player txs for the next epoch, keyed by epoch (R slots each).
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


  /** Engine state-method fallbacks: PartyEngine plugs its own state hooks; Duel uses core.js. */
  _cloneCoreState(s) {
    return this.engine.cloneState ? this.engine.cloneState(s) : cloneDuelState(s);
  }

  _deserializeCoreState(bytes) {
    return this.engine.deserializeState ? this.engine.deserializeState(bytes) : deserializeCoreState(bytes);
  }

  _stateRootOf(s) {
    return this.engine.stateRoot ? this.engine.stateRoot(s) : duelStateRoot(s);
  }

  _resetEpochState() {
    const R = this.playerCount;
    this._canonPool = { epoch: this.epoch, commits: Array.from({ length: R }, () => new Map()), reveals: Array.from({ length: R }, () => new Map()) };
    if (this._canonBroadcastKeys) this._canonBroadcastKeys.clear();
    this.commits = new Array(R).fill(null);
    this.directReveals = new Array(R).fill(null);
    this.reveals = new Array(R).fill(null);
    this.revealProcessed = new Array(R).fill(false);
    this._localMissingReveal = new Array(R).fill(false);
    this._unverifiedReveals = new Array(R).fill(null);
    this.effectiveCommits = new Array(R).fill(null);
    this.effectivePayloads = new Array(R).fill(null);
    this.effectiveNonces = new Array(R).fill(EMPTY_NONCE);
    this.commitRoot = null;
    this.revealRoot = null;
    this.pendingHeader = null;
    this.pendingHeaderBytes = null;
    this.pendingHeaderHash = null;
    this.pendingExecution = null;
    this.pendingLocalOk = false;
    this.votes = new Map();
    this.observedHeader = null;
    this.gossipPending = new Map();
    this._resetQuorumBlockSync();
    // Phase-skew buffers: real timers/clocks let a peer enter the next phase (or
    // Genesis release) a few milliseconds before us. Keep bounded pre-phase inputs
    // instead of dropping them as stale, then replay them when the phase opens.
    this.earlyCommits = new Array(this.playerCount).fill(null);
    this.earlyReveals = new Array(this.playerCount).fill(null);
    this.earlyHeaderBytes = null;
    this.earlyHeaderView = -1;
    this.earlyVotes = new Map();
  }

  _resetQuorumBlockSync() {
    this._quorumSyncEpoch = null;
    this._quorumSyncPeers = [];
    this._quorumSyncPeerIdx = 0;
    this._quorumSyncNextAt = 0;
  }

  /** True when local commit/reveal inputs are incomplete and may explain a roots mismatch. */
  _localInputsIncomplete() {
    if (!this.params.commitReveal) {
      for (let pid = 0; pid < this.playerCount; pid += 1) if (!this.directReveals[pid]) return true;
      return false;
    }
    for (let pid = 0; pid < this.playerCount; pid += 1) {
      if (!this.commits[pid] || !this.revealProcessed[pid]) return true;
    }
    return false;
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
    if (this.pauseViewTimeoutWithoutQuorum) this._sendHeartbeat();
  }

  expectedProposerId(epoch = this.epoch, view = this.view) {
    return this.minerIds[(epoch + view) % this.minerIds.length];
  }

  isProposer(epoch = this.epoch, view = this.view) {
    return this.expectedProposerId(epoch, view) === this.id;
  }

  /**
   * Map a header's proposerId back to its deterministic view slot for the
   * current epoch: proposer = (epoch + view) mod minerCount. Returns -1 for
   * ids that are not seated miners.
   */
  _proposerView(proposerId) {
    const idx = this.minerIds.indexOf(proposerId);
    if (idx < 0) return -1;
    const n = this.minerIds.length;
    return ((idx - (this.epoch % n)) + n) % n;
  }

  /**
   * A peer ahead by one or more epochs is not an error: our local clock may have
   * confirmed the previous epoch after the rest of the quorum already moved on.
   * Pull the missing blocks instead of spinning through views until FrozenAudit.
   */
  _requestCatchupSync(peerId) {
    if (!this.started || this.finished) return false;
    if (this.phase === PHASE.Genesis || this.phase === PHASE.EndSettlement || this.phase === PHASE.Done) return false;
    if (this.sync && this.sync.active) return false;
    if (!Number.isInteger(peerId) || peerId === this.id || !this.minerIds.includes(peerId)) return false;
    this.requestSync(peerId, { fromEpoch: this.chain.length });
    return true;
  }

  /** Detect a signed header from a future epoch and ask its sender for missing blocks. */
  _noteAheadHeader(bytes, fromId = null) {
    if (!this.started || this.finished) return false;
    if (this.phase === PHASE.Genesis || this.phase === PHASE.EndSettlement || this.phase === PHASE.Done) return false;
    if (this.sync && this.sync.active) return false;
    let header;
    try { header = decodeBlockHeader(bytes); } catch { return false; }
    if (header.version !== PROTOCOL_VERSION || !bytesEqual(header.sessionId, this.sessionId)) return false;
    if (header.epoch <= this.epoch) return false;
    if (!this.minerIds.includes(header.proposerId)) return false;
    if (!this.verify(this.minerPubKeys[header.proposerId], headerPreimageFromBytes(bytes), header.sig)) return false;
    return this._requestCatchupSync(fromId);
  }

  /** Detect a signed vote from a future epoch and ask its sender for missing blocks. */
  _noteAheadVote(vote, fromId = null) {
    if (!this.started || this.finished) return false;
    if (this.phase === PHASE.Genesis || this.phase === PHASE.EndSettlement || this.phase === PHASE.Done) return false;
    if (this.sync && this.sync.active) return false;
    if (vote.epoch <= this.epoch) return false;
    if (!this.minerIds.includes(vote.voterId)) return false;
    if (!this.verify(this.minerPubKeys[vote.voterId], vote.preimage, vote.sig)) return false;
    return this._requestCatchupSync(fromId);
  }

  /**
   * Validate an incoming same-epoch header and determine its deterministic
   * view. View rotation is local-timeout driven and views are not carried in
   * the wire format, so a peer that has already advanced to view v+1 is
   * legitimate even if we are still in view v. Treat older views as stale and
   * follow a valid signed future-view header instead of misclassifying it as
   * a malicious wrong proposer.
   */
  _checkIncomingHeader(bytes, fromId = null) {
    let header;
    try { header = decodeBlockHeader(bytes); } catch { this.dropped.invalid += 1; return null; }
    if (header.version !== PROTOCOL_VERSION || !bytesEqual(header.sessionId, this.sessionId)) {
      this.dropped.stale += 1;
      return null;
    }
    if (header.epoch !== this.epoch) {
      if (header.epoch > this.epoch) this._noteAheadHeader(bytes, fromId);
      this.dropped.stale += 1;
      return null;
    }
    const candidateView = this._proposerView(header.proposerId);
    if (candidateView < 0 || candidateView > this.params.maxView) {
      this.divergences.push({ epoch: this.epoch, view: this.view, kind: 'cheat', reason: 'wrong_proposer' });
      this.dropped.invalid += 1;
      return null;
    }
    if (candidateView < this.view) {
      this.dropped.stale += 1;
      return null;
    }
    // Signature validity is returned rather than rejecting here: an invalid
    // signature for the current view must still enter VoteCollect and get a
    // REJECT vote (matching the malicious-proposer handling), while an invalid
    // future-view header must never advance local view.
    const sigOk = this.verify(this.minerPubKeys[header.proposerId], headerPreimageFromBytes(bytes), header.sig);
    return { header, candidateView, sigOk };
  }

  /** Abandon local pending work in an older view and follow a valid higher view. */
  _switchToView(view) {
    if (view <= this.view) return false;
    this.view = view;
    this.votes = new Map();
    this.pendingHeader = null;
    this.pendingHeaderBytes = null;
    this.pendingHeaderHash = null;
    this.pendingExecution = null;
    this._lastVoteRaw = null;
    return true;
  }

  /**
   * Adaptive window: only Wc/Wr move with observed EWMA; K is fixed from genesis.
   * Multi-party BFT sessions must never call this per node independently (windows are
   * genesis-fixed there); PartyWorkerHost leaves wcMs/wrMs untouched.
   */
  adaptWindows(ewmaOneWayMs, bounds = undefined) {
    const w = adaptiveWindowMs(ewmaOneWayMs, bounds || {});
    this.wcMs = w;
    this.wrMs = w;
    return { wcMs: w, wrMs: w };
  }

  tipHashBytes() {
    return this.tipHash;
  }

  /** Record a player violation; 5 consecutive epochs with violations flags the player for audit. */
  _noteViolation(playerId, kind, reason = null, epoch = this.epoch) {
    if (!Number.isInteger(playerId) || playerId < 0 || playerId >= this.playerCount) return;
    if (this.lastViolationEpoch[playerId] === epoch) return; // one streak increment per epoch
    if (this.lastViolationEpoch[playerId] === epoch - 1) this.playerStreaks[playerId] += 1;
    else this.playerStreaks[playerId] = 1;
    this.lastViolationEpoch[playerId] = epoch;
    const rec = { epoch, playerId, kind, reason };
    this.violations.push(rec);
    if (this.onViolation) {
      try { this.onViolation({ ...rec, minerId: this.id }); } catch { /* observer errors must not affect consensus */ }
    }
    if (this.playerStreaks[playerId] === 5) {
      const audit = { minerId: this.id, epoch, playerId, kind: 'player_audit_triggered', streak: this.playerStreaks[playerId] };
      this.faults.push(audit);
      if (this.onPlayerAudit) {
        try { this.onPlayerAudit(audit); } catch { /* observer errors must not affect consensus */ }
      }
    }
  }

  _reconcileLocalMissingReveals(payloads, epoch = this.epoch) {
    const pending = this._localMissingReveal;
    if (!pending) return;
    this._localMissingReveal = new Array(this.playerCount).fill(false);
    for (let pid = 0; pid < this.playerCount; pid += 1) {
      if (!pending[pid]) continue;
      const payload = payloads && payloads[pid];
      // Canonical non-empty payload proves the player did reveal; our local
      // window simply missed it (network lag), so do not record a false violation.
      if (payload && payload.length > 0) continue;
      this._noteViolation(pid, 'missing_reveal', null, epoch);
    }
  }

  /**
   * A reveal that does not match our empty commit slot may simply mean our miner
   * missed the player's commit during a lagging window. Defer the verdict until
   * a canonical block proves whether the player actually committed that payload:
   * matching canonical commit => network lag (no violation); otherwise invalid_reveal.
   */
  _reconcileUnverifiedReveals(commits, epoch = this.epoch) {
    const pending = this._unverifiedReveals;
    if (!pending || !pending.some(Boolean)) return;
    const remaining = new Array(this.playerCount).fill(null);
    for (let pid = 0; pid < this.playerCount; pid += 1) {
      const item = pending[pid];
      if (!item) continue;
      if (item.epoch !== epoch) { remaining[pid] = item; continue; }
      const canonicalCommit = commits && commits[pid];
      if (canonicalCommit && bytesEqual(canonicalCommit, item.commit)) continue;
      this._noteViolation(pid, 'invalid_reveal', null, epoch);
    }
    this._unverifiedReveals = remaining;
  }

  _localRevealSkips() {
    return Array.from({ length: this.playerCount }, (_, pid) => Boolean(this._localMissingReveal[pid] || this._unverifiedReveals[pid]));
  }

  _collectExecutionViolations(exec, { skipPlayers = null, skipMalformedPlayers = null, epoch = this.epoch } = {}) {
    if (!exec) return;
    const skip = (pid) => Boolean(skipPlayers && skipPlayers[pid]);
    const skipMalformed = (pid) => skip(pid) || Boolean(skipMalformedPlayers && skipMalformedPlayers[pid]);
    if (exec.inputErrors) {
      for (let pid = 0; pid < this.playerCount; pid += 1) {
        if (exec.inputErrors[pid] && !skipMalformed(pid)) this._noteViolation(pid, 'malformed_payload', exec.inputErrors[pid], epoch);
      }
    }
    if (Array.isArray(exec.results)) {
      for (const r of exec.results) {
        if (r && r.applied === 'invalid' && Number.isInteger(r.player) && r.player >= 0 && r.player < this.playerCount && !skip(r.player)) {
          this._noteViolation(r.player, 'invalid_input', r.reason || 'invalid', epoch);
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
      for (let pid = 0; pid < this.playerCount; pid += 1) {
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

  /** Count self plus miners with a verified heartbeat received since start() within the liveness window. */
  _liveMinerCountForQuorum() {
    const winMs = Math.max(800, Math.min(Number(this.params.heartbeatTimeoutMs) || 1500, 1500));
    let live = this.started ? 1 : 0;
    for (const mid of this.minerIds) {
      if (mid === this.id) continue;
      const seen = this._hbSeenSinceStart.get(mid);
      if (seen !== undefined && this.now - seen <= winMs) live += 1;
    }
    return live;
  }

  _tickQuorumLivenessWait() {
    // Fewer than QUORUM reachable miners cannot vote a view to finality anyway: hold the epoch
    // pipeline instead of closing half-populated windows or burning views. Keep signed heartbeats
    // fresh and share known commits/reveals/headers/votes so returning nodes converge immediately.
    if (this.now - this.lastHeartbeatAt >= 120) {
      this.lastHeartbeatAt = this.now;
      this._sendHeartbeat();
    }
    if (this.now - this._lastQuorumWaitGossipAt >= 200) {
      this._lastQuorumWaitGossipAt = this.now;
      const targets = this.minerIds.filter((mid) => mid !== this.id);
      const sendToAll = (bytes) => {
        if (!bytes) return;
        for (const mid of targets) this.send(bytes, { to: mid });
      };
      if (Array.isArray(this.commits)) {
        for (const c of this.commits) if (c && c.raw) sendToAll(c.raw);
      }
      if (Array.isArray(this.earlyReveals)) {
        for (const raw of this.earlyReveals) if (raw) sendToAll(raw);
      }
      if (this.phase === PHASE.VoteCollect) {
        sendToAll(this.pendingHeaderBytes);
        sendToAll(this._lastVoteRaw);
      }
    }
  }

  /**
   * Advance the wall-clock without stepping phases. Party callers use this on inbound messages
   * (MinerRuntime `syncClockOnMessage: true` or local tx injection) so a block confirmed inside
   * handleMessage starts the next epoch with a fresh `now`; disabled by default on shared runtimes.
   * @param {number} now
   */
  syncNow(now) {
    const t = Number(now);
    if (Number.isFinite(t)) this.now = Math.max(this.now, t);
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
    if (this._quorumSyncEpoch !== null) {
      if (this.chain.length > this.epoch) {
        this._resetQuorumBlockSync();
        if (this.phase !== PHASE.Done && this.phase !== PHASE.EndSettlement && this.phase !== PHASE.FrozenAudit) {
          this.epoch = this.chain.length;
          this._beginEpoch();
        }
        return;
      }
      if (!this.sync.active && this.now >= this._quorumSyncNextAt) this._tryQuorumBlockSync();
      return;
    }
    const hbIntervalMs = this.pauseViewTimeoutWithoutQuorum
      ? Math.min(120, Math.max(20, Math.floor(this.params.heartbeatTimeoutMs / 3)))
      : Math.max(20, Math.floor(this.params.heartbeatTimeoutMs / 3));
    if (this.now - this.lastHeartbeatAt >= hbIntervalMs) {
      this.lastHeartbeatAt = this.now;
      this._sendHeartbeat();
    }
    if (this.pauseViewTimeoutWithoutQuorum
      && (this.phase === PHASE.CommitWindow || this.phase === PHASE.RevealWindow
        || this.phase === PHASE.AwaitHeader || this.phase === PHASE.VoteCollect || this.phase === PHASE.Propose)) {
      if (this._liveMinerCountForQuorum() < QUORUM) {
        this._quorumPaused = true;
        this.phaseDeadline = this.now + Math.max(this.wcMs, this.params.proposeTimeoutMs || 200);
        this._tickQuorumLivenessWait();
        return;
      }
      if (this._quorumPaused) {
        this._quorumPaused = false;
        if (this.phase === PHASE.CommitWindow) this.phaseDeadline = this.now + this.wcMs;
        else if (this.phase === PHASE.RevealWindow) this.phaseDeadline = this.now + this.wrMs;
        else if (this.phase === PHASE.VoteCollect) this.phaseDeadline = this.now + this.params.voteTimeoutMs;
        else this.phaseDeadline = this.now + this.params.proposeTimeoutMs;
        this.lastHeartbeatAt = this.now;
        this._sendHeartbeat();
      }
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
      this.effectiveCommits = Array.from({ length: this.playerCount }, (_, pid) => (
        this.commits[pid] ? this.commits[pid].commit : emptyCommit(pid)
      ));
      this.commitRoot = computeCommitRoot(this.sessionId, this.epoch, this.effectiveCommits, this.playerCount);
      this.phase = PHASE.RevealWindow;
      this.phaseDeadline = this.now + this.wrMs;
      const earlyReveals = this.earlyReveals;
      this.earlyReveals = new Array(this.playerCount).fill(null);
      for (const bytes of earlyReveals) if (bytes) this._onReveal(bytes);
      return;
    }
    // Turn-based direct mode: TX_REVEAL payloads collected in the single window.
    this.effectivePayloads = Array.from({ length: this.playerCount }, (_, pid) => (
      this.directReveals[pid] ? this.directReveals[pid].payload : EMPTY_PAYLOAD
    ));
    this.effectiveNonces = Array.from({ length: this.playerCount }, (_, pid) => (
      this.directReveals[pid] ? this.directReveals[pid].nonce : EMPTY_NONCE
    ));
    this.effectiveCommits = Array.from({ length: this.playerCount }, (_, pid) => computeCommitHash(
      this.sessionId, this.epoch, pid, this.effectivePayloads[pid], this.effectiveNonces[pid],
    ));
    this.commitRoot = computeCommitRoot(this.sessionId, this.epoch, this.effectiveCommits, this.playerCount);
    this.revealRoot = computeRevealRoot(this.effectivePayloads, this.playerCount);
    this._startProposal();
  }

  _closeRevealWindow() {
    if (this.phase !== PHASE.RevealWindow) return;
    this.gossipPending.clear();
    for (let pid = 0; pid < this.playerCount; pid += 1) {
      if (!this.revealProcessed[pid]) {
        this._localMissingReveal[pid] = true;
        this.reveals[pid] = { payload: EMPTY_PAYLOAD, nonce: EMPTY_NONCE };
      } else if (!this.reveals[pid]) {
        this.reveals[pid] = { payload: EMPTY_PAYLOAD, nonce: EMPTY_NONCE };
      }
    }
    this.effectivePayloads = Array.from({ length: this.playerCount }, (_, pid) => this.reveals[pid].payload);
    this.revealRoot = computeRevealRoot(this.effectivePayloads, this.playerCount);
    this._startProposal();
  }

  _rebuildCanonicalEpochInputsFromPool() {
    if (!this.canonicalCommitConvergence || !this.params.commitReveal) return;
    const pool = this._canonPool;
    if (!pool || pool.epoch !== this.epoch) return;
    const R = this.playerCount;
    for (let pid = 0; pid < R; pid += 1) {
      const cMapRaw = pool.commits[pid];
      const rMapRaw = pool.reveals[pid];
      const cMap = cMapRaw instanceof Map ? cMapRaw : new Map();
      const rMap = rMapRaw instanceof Map ? rMapRaw : new Map();
      // Union of commit-TX hashes and reveal-derived commit hashes: reveal arriving before its
      // commit TX still contributes the exact same canonical commit hash, and fixed 64-hex lexicographic
      // sort order is identical to 32-byte unsigned lexicographic order.
      const hexSet = new Set();
      for (const k of cMap.keys()) hexSet.add(k);
      for (const k of rMap.keys()) hexSet.add(k);
      const keys = [...hexSet].sort();
      this.commits[pid] = keys.length > 0
        ? { commit: hexToBytes(keys[0]), raw: cMap.get(keys[0]) || null }
        : null;
    }
    this.effectiveCommits = Array.from({ length: R }, (_, pid) => (
      this.commits[pid] ? this.commits[pid].commit : computeCommitHash(this.sessionId, this.epoch, pid, EMPTY_PAYLOAD, EMPTY_NONCE)
    ));
    this.commitRoot = computeCommitRoot(this.sessionId, this.epoch, this.effectiveCommits, R);
    for (let pid = 0; pid < R; pid += 1) {
      const rMapRaw = pool.reveals[pid];
      const rMap = rMapRaw instanceof Map ? rMapRaw : new Map();
      const expectedCommit = this.effectiveCommits[pid];
      const expectedHex = bytesToHex(expectedCommit);
      // Look up reveal BY the chosen canonical commit hash instead of an independently selected
      // min-reveal slot: a stray smaller-hash reveal for another pair can never evict or shadow it.
      const rRaw = rMap.get(expectedHex) || null;
      let strayHex = null;
      for (const k of rMap.keys()) {
        if (k !== expectedHex) { strayHex = k; break; }
      }
      let rTx = null;
      let actual = null;
      if (rRaw) {
        try {
          rTx = decodeTxReveal(rRaw);
          actual = computeCommitHash(this.sessionId, this.epoch, pid, rTx.payload, rTx.nonce);
        } catch { rTx = null; actual = null; }
      }
      if (rTx && bytesEqual(actual, expectedCommit)) {
        this.reveals[pid] = { payload: rTx.payload.slice(), nonce: rTx.nonce.slice() };
        this.revealProcessed[pid] = true;
        this._localMissingReveal[pid] = false;
        this._unverifiedReveals[pid] = null;
      } else {
        this.reveals[pid] = { payload: EMPTY_PAYLOAD, nonce: EMPTY_NONCE };
        this.revealProcessed[pid] = false;
        this._localMissingReveal[pid] = true;
        const unverifiedCommit = strayHex ? hexToBytes(strayHex) : (actual ? actual.slice() : null);
        this._unverifiedReveals[pid] = unverifiedCommit ? { epoch: this.epoch, commit: unverifiedCommit } : null;
      }
    }
    this.effectivePayloads = Array.from({ length: R }, (_, pid) => this.reveals[pid].payload);
    this.effectiveNonces = Array.from({ length: R }, (_, pid) => this.reveals[pid].nonce);
    this.revealRoot = computeRevealRoot(this.effectivePayloads, R);
  }

  _startProposal() {
    this.votes = new Map();
    this.pendingHeader = null;
    this.pendingHeaderBytes = null;
    this.pendingHeaderHash = null;
    this.pendingExecution = null;
    this._lastVoteRaw = null;
    this._rebuildCanonicalEpochInputsFromPool();
    const earlyHeader = this.earlyHeaderBytes;
    const earlyHeaderView = this.earlyHeaderView;
    this.earlyHeaderBytes = null;
    this.earlyHeaderView = -1;
    if (this.isProposer()) {
      this.phase = PHASE.Propose;
      this._propose();
    } else {
      this.phase = PHASE.AwaitHeader;
      this.phaseDeadline = this.now + this.params.proposeTimeoutMs;
      if (earlyHeader && (earlyHeaderView < 0 || earlyHeaderView === this.view)) this._onHeader(earlyHeader);
    }
  }

  _propose() {
    let exec;
    try {
      const base = this._cloneCoreState(this.coreState);
      exec = this.engine.execute(base, { epoch: this.epoch, k: this.k, playerPayloads: this.effectivePayloads });
    } catch (err) {
      this.faults.push({ minerId: this.id, epoch: this.epoch, view: this.view, kind: 'execution_error', message: String(err && err.message ? err.message : err) });
      // Cannot propose -> remain in Propose until timeout rotates the view.
      this.phaseDeadline = this.now + this.params.proposeTimeoutMs;
      return;
    }
    this._collectExecutionViolations(exec, {
      skipPlayers: this._localRevealSkips(),
      skipMalformedPlayers: this.effectivePayloads.map((p) => !p || p.length === 0),
    });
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
    this.pendingLocalOk = true;
    this.phase = PHASE.VoteCollect;
    this.phaseDeadline = this.now + this.params.voteTimeoutMs;
    this.send(headerBytes);
    this._castVote(VOTE.APPROVE);
  }

  _rotateView(reason) {
    if (this.pauseViewTimeoutWithoutQuorum && !this.finished
      && (this.phase === PHASE.CommitWindow || this.phase === PHASE.RevealWindow
        || this.phase === PHASE.AwaitHeader || this.phase === PHASE.VoteCollect || this.phase === PHASE.Propose)
      && this._liveMinerCountForQuorum() < QUORUM) {
      this._quorumPaused = true;
      this.phaseDeadline = this.now + Math.max(40, Math.min(this.params.proposeTimeoutMs || 200, 200));
      this._tickQuorumLivenessWait();
      return false;
    }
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
    this.earlyHeaderView = -1;
    this.pendingHeader = null;
    this.pendingHeaderBytes = null;
    this.pendingHeaderHash = null;
    this.pendingExecution = null;
    this._lastVoteRaw = null;
    this._rebuildCanonicalEpochInputsFromPool();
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

  _onHeader(bytes, fromId = null) {
    const inWindow = this.phase === PHASE.CommitWindow || this.phase === PHASE.RevealWindow;
    const canProcessNow = this.phase === PHASE.AwaitHeader
      || this.phase === PHASE.Propose
      || this.phase === PHASE.VoteCollect;
    if (this.pendingHeaderBytes && bytesEqual(this.pendingHeaderBytes, bytes)) {
      this.dropped.duplicates += 1;
      return;
    }
    if (!inWindow && !canProcessNow) {
      this._noteAheadHeader(bytes, fromId);
      this.dropped.stale += 1;
      return;
    }
    const inspected = this._checkIncomingHeader(bytes, fromId);
    if (!inspected) return;
    const { header, candidateView, sigOk } = inspected;
    if (candidateView > this.view) {
      if (!sigOk) {
        this.divergences.push({ epoch: this.epoch, view: this.view, kind: 'cheat', reason: 'bad_proposer_sig', proposerId: header.proposerId });
        this.dropped.invalid += 1;
        return;
      }
      this._switchToView(candidateView);
    }
    if (inWindow) {
      if (!sigOk) {
        this.divergences.push({ epoch: this.epoch, view: this.view, kind: 'cheat', reason: 'bad_proposer_sig', proposerId: header.proposerId });
        this.dropped.invalid += 1;
        return;
      }
      // A faster proposer (possibly after an earlier view timeout) finished
      // its window and sent a header while our own window is still open.
      // Validate and hold it for _startProposal once local roots are ready.
      if (this.earlyHeaderBytes && bytesEqual(this.earlyHeaderBytes, bytes)) {
        this.dropped.duplicates += 1;
        return;
      }
      if (this.earlyHeaderBytes && this.earlyHeaderView > candidateView) {
        this.dropped.stale += 1;
        return;
      }
      if (this.followProposerHeaderImmediately && candidateView >= this.view) {
        if (candidateView > this.view) this._switchToView(candidateView);
        this.earlyHeaderBytes = bytes.slice();
        this.earlyHeaderView = candidateView;
        if (this.phase === PHASE.CommitWindow) this._closeCommitWindow();
        if (this.phase === PHASE.RevealWindow) this._closeRevealWindow();
        return;
      }
      this.earlyHeaderBytes = bytes.slice();
      this.earlyHeaderView = candidateView;
      return;
    }
    this._processHeader(bytes, header, sigOk);
  }

  _processHeader(bytes, header, sigOk = true) {
    this._rebuildCanonicalEpochInputsFromPool();
    this.pendingHeaderBytes = bytes.slice();
    this.pendingHeader = header;
    this.pendingHeaderHash = headerHash(bytes);

    const rootsMatch = bytesEqual(header.commitRoot, this.commitRoot) && bytesEqual(header.revealRoot, this.revealRoot);
    const prevOk = bytesEqual(header.prevStateRoot, this.tipStateRoot);
    let exec = null;
    let execError = null;
    try {
      exec = this.engine.execute(this._cloneCoreState(this.coreState), { epoch: this.epoch, k: this.k, playerPayloads: this.effectivePayloads });
    } catch (err) {
      execError = err;
    }
    if (exec) this._collectExecutionViolations(exec, {
      skipPlayers: this._localRevealSkips(),
      skipMalformedPlayers: this.effectivePayloads.map((p) => !p || p.length === 0),
    });
    this.pendingExecution = exec;
    const stateMatch = !!(exec && bytesEqual(exec.stateRoot, header.newStateRoot));
    const localOk = sigOk && rootsMatch && prevOk && !!exec && stateMatch;
    this.pendingLocalOk = localOk;
    this.lastRejectReason = localOk
      ? null
      : (!sigOk ? 'sig' : (!prevOk ? 'prev_root' : (!rootsMatch
        ? (!bytesEqual(header.commitRoot, this.commitRoot) ? 'commit_root' : 'reveal_root')
        : (!exec ? 'exec_error' : 'state_root'))));

    if (!localOk) {
      const missingMessages = !rootsMatch && this._localInputsIncomplete();
      const kind = classifyDivergence({
        missingMessages,
        headerValidSignature: sigOk,
        headerRootsMatchLocal: rootsMatch,
        expectedStateRoot: header.newStateRoot,
        actualStateRoot: exec ? exec.stateRoot : null,
      });
      if (execError) this.faults.push({ minerId: this.id, epoch: this.epoch, view: this.view, kind: 'execution_error', message: String(execError.message || execError) });
      let divergence = null;
      if (!sigOk || !prevOk) {
        divergence = { epoch: this.epoch, view: this.view, kind: 'cheat', reason: !sigOk ? 'bad_proposer_sig' : 'prev_root_mismatch', proposerId: header.proposerId };
      } else if (!rootsMatch) {
        // Asynchronous player tx observation: we may be missing a reveal the
        // proposer has, or hold a valid reveal the proposer/quorum missed. A
        // validly signed header is not cheat evidence; reject locally and, if
        // the quorum approves it, adopt the canonical block through SYNC below.
      } else if (kind) {
        divergence = { epoch: this.epoch, view: this.view, kind, expected: bytesToHex(header.newStateRoot), actual: exec ? bytesToHex(exec.stateRoot) : null };
      }
      if (divergence) {
        this.divergences.push(divergence);
        if (this.onDivergence) this.onDivergence(divergence);
      }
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
    if (this.pauseViewTimeoutWithoutQuorum) this._lastVoteRaw = raw;
    const decoded = decodeVote(raw);
    this.votes.set(this.id, decoded);
    this.send(raw);
    this._checkVoteOutcome(false);
  }

  _onVote(bytes, early = false, fromId = null) {
    if (this.phase !== PHASE.VoteCollect || !this.pendingHeaderBytes) {
      if (early) { this.dropped.stale += 1; return; }
      // Voter signatures are checked only after a matching header is installed,
      // except for clearly future-epoch votes which are proof that this node
      // fell behind and should pull missing blocks (same-epoch early votes are
      // buffered while we are still closing our commit/reveal window or waiting
      // for the header; _drainEarlyVotes checks headerHash and signatures once
      // the header is installed).
      let earlyVote;
      try { earlyVote = decodeVote(bytes); } catch { this.dropped.invalid += 1; return; }
      if (earlyVote.version !== PROTOCOL_VERSION || !bytesEqual(earlyVote.sessionId, this.sessionId)) {
        this.dropped.stale += 1;
        return;
      }
      if (earlyVote.epoch !== this.epoch) {
        if (earlyVote.epoch > this.epoch) this._noteAheadVote(earlyVote, fromId);
        this.dropped.stale += 1;
        return;
      }
      if (this.phase !== PHASE.CommitWindow && this.phase !== PHASE.RevealWindow && this.phase !== PHASE.AwaitHeader) {
        this.dropped.stale += 1;
        return;
      }
      if (!this.minerIds.includes(earlyVote.voterId)) { this.dropped.invalid += 1; return; }
      const previous = this.earlyVotes.get(earlyVote.voterId);
      if (previous && bytesEqual(previous, bytes)) { this.dropped.duplicates += 1; return; }
      // Keep the latest vote per voter: after a view switch an older-view
      // vote must not permanently block that voter's new-view vote.
      this.earlyVotes.set(earlyVote.voterId, bytes.slice());
      return;
    }
    let vote;
    try { vote = decodeVote(bytes); } catch { this.dropped.invalid += 1; return; }
    if (vote.version !== PROTOCOL_VERSION || !bytesEqual(vote.sessionId, this.sessionId)) {
      this.dropped.stale += 1;
      return;
    }
    if (vote.epoch !== this.epoch) {
      if (vote.epoch > this.epoch) this._noteAheadVote(vote, fromId);
      this.dropped.stale += 1;
      return;
    }
    if (!this.minerIds.includes(vote.voterId)) {
      this.dropped.invalid += 1;
      return;
    }
    if (!bytesEqual(vote.headerHash, this.pendingHeaderHash)) {
      if (early) { this.dropped.stale += 1; return; }
      // A faster peer may already be voting on a higher view's header before
      // that header reaches us. Hold the vote so a later view switch can drain
      // it once the matching header is installed, instead of dropping it as
      // invalid (which would starve quorum on lagging nodes).
      const previous = this.earlyVotes.get(vote.voterId);
      if (previous && bytesEqual(previous, bytes)) { this.dropped.duplicates += 1; return; }
      this.earlyVotes.set(vote.voterId, bytes.slice());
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
      if (this._quorumSyncEpoch === this.epoch) return;
      if (!this.pendingLocalOk) {
        // The network reached quorum on a header we could not verify locally
        // (typically missed player commits/reveals). Do not confirm with a
        // stale coreState; fetch and apply the canonical block from an approver.
        this._beginQuorumBlockSync();
        return;
      }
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

  _beginQuorumBlockSync() {
    if (this._quorumSyncEpoch === this.epoch) return;
    const peers = [];
    const addPeer = (pid) => {
      if (pid === this.id || !this.minerIds.includes(pid) || peers.includes(pid)) return;
      peers.push(pid);
    };
    if (this.pendingHeader) addPeer(this.pendingHeader.proposerId);
    for (const [vid, v] of this.votes) {
      if (v.voteType === VOTE.APPROVE) addPeer(vid);
    }
    for (const mid of this.minerIds) addPeer(mid);
    if (!peers.length) return;
    this._quorumSyncEpoch = this.epoch;
    this._quorumSyncPeers = peers;
    this._quorumSyncPeerIdx = 0;
    this._quorumSyncNextAt = this.now;
    this._tryQuorumBlockSync();
  }

  _tryQuorumBlockSync() {
    if (this._quorumSyncEpoch === null || this.finished) return;
    if (this.sync && this.sync.active) return;
    const peers = this._quorumSyncPeers;
    if (!peers || !peers.length) return;
    const peerId = peers[this._quorumSyncPeerIdx % peers.length];
    this._quorumSyncPeerIdx += 1;
    try {
      this.requestSync(peerId, { fromEpoch: this._quorumSyncEpoch });
    } catch {
      this._quorumSyncNextAt = this.now + Math.max(20, this.syncRetryMs || 100);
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
    this._reconcileLocalMissingReveals(block.payloads, confirmedEpoch);
    this._reconcileUnverifiedReveals(block.commits, confirmedEpoch);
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
      else this._onHeader(buf, fromId);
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
          this._onVote(buf, false, fromId);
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
