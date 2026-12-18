/**
 * Browser-safe on-chain duel player bridge.
 *
 * DuelPlayer: one on-chain player's local state machine. It keeps a verified
 * ChainClient, plans its own K-frame payload from the public duel state using
 * the deterministic planner (or an injected planner), and signs TX_COMMIT /
 * TX_REVEAL with the player's key.
 *
 * DuelMatchBridge: runs inside the first two miner peers of a RoomChainSession
 * when autoMatch is enabled. It watches the local MinerNode phase, submits the
 * player's signed transactions through the mesh (bounded retries while the
 * corresponding window is still open), verifies every confirmed block locally,
 * and packages the final EndBlock + rewards + header chain into a JSON-safe
 * settlement payload that the Node ledger can settle.
 *
 * SECURITY NOTE (dev/demo): when used from RoomChainSession, player keys and the
 * deal seed are derived from public room information. This is a reference bridge
 * for the demo, not a trustless wagering client.
 */
import { blake3 } from './blake3.js';
import { bytesToHex, hexToBytes, utf8, bytesEqual, canonicalJson, concatBytes, u32LE } from './bytes.js';
import { signBytes as pureSignBytes, verifyBytes as pureVerifyBytes } from './keys-pure.js';
import { createDeckOpenings, emptyPlayerPayload, duelStateRoot } from './core.js';
import { merkleProofFromNodes } from './state.js';
import { planEpochPayloads } from './planner.js';
import {
  planEpochPayloadsWithPartyInputs,
  planEpochPayloadsWithSharedInputs,
  accumulateInputUsage,
  emptyInputUsage,
} from './planner.js';
import { CrossPeerInputExchange, MAX_INPUTS_PER_BUNDLE } from './cross-peer-input.js';
import {
  PROTOCOL_VERSION,
  computeCommitHash,
  signTxCommit,
  signTxReveal,
  decodeEndBlock,
  verifyEndBlock,
} from './protocol.js';
import { ChainClient } from './client.js';
import { aggregateRewards, PHASE, PHASE_NAME } from './consensus.js';

export const SETTLEMENT_PAYLOAD_VERSION = 1;
export const CROSS_INPUT_TRANSCRIPT_VERSION = 1;
export const CROSS_INPUT_TRANSCRIPT_DOMAIN = 'pummel-cross-input-transcript:v1:';
export const MAX_CROSS_TRANSCRIPT_ENTRIES = 128;
const ZERO_TRANSCRIPT_DIGEST = '00'.repeat(32);

function normalizeUsageForTranscript(usage) {
  const u = usage || {};
  const bySource = u.bySource || {};
  const byOp = u.byOp || {};
  return {
    localFrames: u.localFrames || 0,
    realFrames: u.realFrames || 0,
    fallbackFrames: u.fallbackFrames || 0,
    consumed: u.consumed || 0,
    bySource: { turn: bySource.turn || 0, render: bySource.render || 0 },
    byOp: {
      roll: byOp.roll || 0,
      useItem: byOp.useItem || 0,
      shopBuy: byOp.shopBuy || 0,
      mgInput: byOp.mgInput || 0,
    },
  };
}

/** Digest of both players' encoded K-frame payloads for one joint epoch. */
export function digestJointPayloadPair(payloads) {
  if (!Array.isArray(payloads) || payloads.length !== 2
    || !(payloads[0] instanceof Uint8Array) || !(payloads[1] instanceof Uint8Array)) {
    throw new TypeError('payloads must be two Uint8Array entries');
  }
  const bytes = concatBytes(
    utf8(`${CROSS_INPUT_TRANSCRIPT_DOMAIN}payload:`),
    u32LE(payloads[0].length), payloads[0],
    u32LE(payloads[1].length), payloads[1],
  );
  return bytesToHex(blake3(bytes));
}

/** Chain a transcript entry into the rolling joint transcript digest. */
export function updateJointTranscriptDigest(prevDigestHex, entry) {
  const prev = isHex(prevDigestHex, 32) ? prevDigestHex : ZERO_TRANSCRIPT_DIGEST;
  return bytesToHex(blake3(utf8(`${CROSS_INPUT_TRANSCRIPT_DOMAIN}${prev}:${canonicalJson(entry)}`)));
}

function seedFromKeyPair(keyPair) {
  if (!keyPair || typeof keyPair !== 'object') throw new TypeError('keyPair must be an object');
  const raw = keyPair.seed !== undefined ? keyPair.seed : keyPair.privateKey;
  if (raw instanceof Uint8Array) {
    if (raw.length !== 32) throw new RangeError('keyPair seed must be 32 bytes');
    return raw;
  }
  if (typeof raw === 'string' && /^[0-9a-fA-F]{64}$/.test(raw)) return raw;
  throw new TypeError('keyPair must include a 32-byte seed (or pass a sign callback)');
}

function isHex(str, bytesLen = null) {
  if (typeof str !== 'string' || str.length === 0 || str.length % 2 !== 0) return false;
  if (bytesLen !== null && str.length !== bytesLen * 2) return false;
  return /^[0-9a-f]+$/.test(str);
}

/** Build the leaf→opening map used by the deterministic planner from a 32-byte deal seed. */
export function buildLeafOpenings(dealSeed) {
  if (!(dealSeed instanceof Uint8Array) || dealSeed.length !== 32) {
    throw new TypeError('dealSeed must be 32 bytes');
  }
  const deck = createDeckOpenings(dealSeed);
  const map = new Map();
  for (let i = 0; i < deck.leaves.length; i += 1) {
    const o = deck.openings[i];
    map.set(bytesToHex(deck.leaves[i]), {
      index: i,
      cardId: o.cardId,
      nonce: o.nonce,
      proof: merkleProofFromNodes(deck.leaves, i),
    });
  }
  return map;
}

/** One player's key-holding, chain-verifying local duel client. */
export class DuelPlayer {
  constructor({
    genesis,
    playerId,
    keyPair = null,
    sign = null,
    verify = pureVerifyBytes,
    dealSeed = null,
    leafOpenings = null,
    planner = planEpochPayloads,
    partyInputFeed = null,
    nonceFor = null,
    mismatchThreshold = 5,
    onAnomaly = null,
  } = {}) {
    if (!genesis || typeof genesis !== 'object' || !genesis.sessionId || !genesis.params) {
      throw new TypeError('genesis is required');
    }
    if (playerId !== 0 && playerId !== 1) throw new RangeError('playerId must be 0 or 1');
    if (typeof verify !== 'function') throw new TypeError('verify must be a function');
    if (typeof planner !== 'function') throw new TypeError('planner must be a function');
    if (nonceFor !== null && typeof nonceFor !== 'function') throw new TypeError('nonceFor must be a function or null');
    if (onAnomaly !== null && typeof onAnomaly !== 'function') throw new TypeError('onAnomaly must be a function or null');
    if (partyInputFeed !== null && partyInputFeed !== undefined
      && (typeof partyInputFeed !== 'object' || typeof partyInputFeed.takeOne !== 'function')) {
      throw new TypeError('partyInputFeed must expose takeOne() or be null');
    }

    let effectiveSign = sign;
    if (effectiveSign !== null && effectiveSign !== undefined) {
      if (typeof effectiveSign !== 'function') throw new TypeError('sign must be a function');
    } else if (keyPair !== null && keyPair !== undefined) {
      const seed = seedFromKeyPair(keyPair);
      effectiveSign = (message) => pureSignBytes(seed, message);
    } else {
      throw new TypeError('sign function or keyPair is required');
    }

    let openings = leafOpenings;
    if (openings === null || openings === undefined) {
      if (dealSeed === null || dealSeed === undefined) {
        throw new TypeError('dealSeed or leafOpenings is required');
      }
      openings = buildLeafOpenings(dealSeed);
    }
    if (!(openings instanceof Map)) throw new TypeError('leafOpenings must be a Map');

    this.playerId = playerId;
    this.genesis = genesis;
    this.sessionId = genesis.sessionId;
    this.sessionIdHex = bytesToHex(genesis.sessionId);
    this.k = genesis.params.k;
    this.sign = effectiveSign;
    this.verify = verify;
    this.planner = planner;
    this.partyInputFeed = partyInputFeed || null;
    this.inputUsage = emptyInputUsage();
    this.nonceFor = nonceFor;
    this.leafOpenings = openings;
    this.client = new ChainClient({
      genesis, verify, mismatchThreshold, onAnomaly,
    });
    this.minerPubKeys = {};
    for (const m of genesis.miners || []) this.minerPubKeys[m.id] = m.pubkey;

    this._plans = new Map();
    this.blocksApplied = 0;
    this.blocksDuplicate = 0;
    this.mismatches = 0;
    this.commitsBuilt = 0;
    this.revealsBuilt = 0;
    this.endBlockBytes = null;
    this.endBlockDecoded = null;
    this.endBlockCheck = null;
    this.errors = 0;
    this.lastError = null;
  }

  get nextEpoch() {
    return this.client.nextEpoch;
  }

  getStateRootHex() {
    return this.client.getStateRoot();
  }

  _defaultNonce(epoch) {
    return blake3(utf8(`pummel-duel:nonce:v1:${this.sessionIdHex}:${epoch}:${this.playerId}`)).slice(0, 16);
  }

  /** Plan this player's payload + nonce for `epoch` from the confirmed local state. */
  planEpoch(epoch) {
    if (!Number.isInteger(epoch) || epoch < 0) throw new RangeError('epoch must be a non-negative integer');
    const cached = this._plans.get(epoch);
    if (cached) return { epoch, payload: cached.payload.slice(), nonce: cached.nonce.slice(), commit: cached.commit.slice() };
    if (epoch !== this.client.nextEpoch) {
      throw new Error(`epoch must equal nextEpoch (${this.client.nextEpoch}), got ${epoch}`);
    }
    let plan;
    if (this.partyInputFeed && this.planner === planEpochPayloads) {
      plan = planEpochPayloadsWithPartyInputs(this.client.confirmedState, this.k, this.leafOpenings, {
        playerId: this.playerId,
        takeInput: () => this.partyInputFeed.takeOne(),
      });
      if (plan.inputUsage) accumulateInputUsage(this.inputUsage, plan.inputUsage);
    } else {
      plan = this.planner(this.client.confirmedState, this.k, this.leafOpenings);
    }
    if (!plan || !Array.isArray(plan.payloads) || !(plan.payloads[this.playerId] instanceof Uint8Array)) {
      throw new Error('planner must return payloads[0] and payloads[1] as Uint8Array');
    }
    const payload = plan.payloads[this.playerId].slice();
    let nonce;
    if (this.nonceFor) {
      const custom = this.nonceFor({ epoch, playerId: this.playerId, sessionId: this.sessionId });
      if (!(custom instanceof Uint8Array) || custom.length !== 16) {
        throw new Error('nonceFor must return 16 bytes');
      }
      nonce = custom.slice();
    } else {
      nonce = this._defaultNonce(epoch);
    }
    const commit = computeCommitHash(this.sessionId, epoch, this.playerId, payload, nonce);
    this._plans.set(epoch, { epoch, payload, nonce, commit });
    return { epoch, payload: payload.slice(), nonce: nonce.slice(), commit: commit.slice() };
  }

  _planFor(epoch) {
    if (!this._plans.has(epoch)) this.planEpoch(epoch);
    return this._plans.get(epoch);
  }

  /** Signed TX_COMMIT bytes for `epoch` (plans the epoch on first use). */
  makeCommit(epoch) {
    const plan = this._planFor(epoch);
    const bytes = signTxCommit({
      version: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      epoch,
      playerId: this.playerId,
      commit: plan.commit,
    }, this.sign);
    this.commitsBuilt += 1;
    return bytes;
  }

  /** Signed TX_REVEAL bytes for `epoch` (plans the epoch on first use). */
  makeReveal(epoch) {
    const plan = this._planFor(epoch);
    const bytes = signTxReveal({
      version: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      epoch,
      playerId: this.playerId,
      payload: plan.payload,
      nonce: plan.nonce,
    }, this.sign);
    this.revealsBuilt += 1;
    return bytes;
  }

  /** Verify + apply one confirmed block from the miner node. */
  applyBlock(block) {
    if (!block || !(block.headerBytes instanceof Uint8Array)) {
      this.errors += 1;
      this.lastError = 'block missing headerBytes';
      return { ok: false, error: this.lastError };
    }
    const res = this.client.applyConfirmedBlock({
      epoch: block.epoch,
      view: block.view || 0,
      headerBytes: block.headerBytes,
      payloads: block.payloads,
      commits: block.commits,
    });
    if (res.ok) {
      if (res.duplicate) this.blocksDuplicate += 1;
      else this.blocksApplied += 1;
    } else {
      this.mismatches += 1;
      this.lastError = res.reason || res.error || 'block verification failed';
    }
    return res;
  }

  /** Verify an EndBlock's quorum signatures and bind it to this session. */
  applyEndBlock(bytes) {
    let raw;
    try {
      raw = bytes instanceof Uint8Array ? bytes : hexToBytes(bytes);
      const decoded = decodeEndBlock(raw);
      if (decoded.version !== PROTOCOL_VERSION || !bytesEqual(decoded.sessionId, this.sessionId)) {
        this.errors += 1;
        this.lastError = 'EndBlock session/version mismatch';
        return { ok: false, error: this.lastError };
      }
      const check = verifyEndBlock(decoded, this.minerPubKeys, this.verify, 3);
      if (!check.ok) {
        this.errors += 1;
        this.lastError = check.error || 'invalid EndBlock signatures';
        return { ok: false, error: this.lastError };
      }
      this.endBlockBytes = raw.slice();
      this.endBlockDecoded = decoded;
      this.endBlockCheck = { ok: true, valid: check.valid };
      return { ok: true, valid: check.valid, decoded };
    } catch (err) {
      this.errors += 1;
      this.lastError = err && err.message ? err.message : String(err);
      return { ok: false, error: this.lastError };
    }
  }

  stats() {
    return {
      playerId: this.playerId,
      k: this.k,
      confirmedEpoch: this.client.confirmedEpoch,
      nextEpoch: this.nextEpoch,
      stateRootHex: this.client.getStateRoot(),
      blocksApplied: this.blocksApplied,
      blocksDuplicate: this.blocksDuplicate,
      mismatches: this.mismatches,
      commitsBuilt: this.commitsBuilt,
      revealsBuilt: this.revealsBuilt,
      endBlockReady: !!this.endBlockBytes,
      endBlockValidSigs: this.endBlockCheck ? this.endBlockCheck.valid : 0,
      errors: this.errors,
      lastError: this.lastError,
      inputUsage: {
        ...this.inputUsage,
        bySource: { ...this.inputUsage.bySource },
        byOp: { ...this.inputUsage.byOp },
      },
    };
  }
}

/**
 * JSON-safe settlement payload derived from a final miner EndBlock + rewards + headers.
 * `decodeSettlementPayload` turns it back into LedgerService.settleSession arguments.
 */
export function buildSettlementPayload({
  sessionIdHex,
  endBlockBytes,
  rewards,
  headers = [],
  winner = null,
  resultCode = null,
}) {
  if (!isHex(sessionIdHex, 16)) throw new TypeError('sessionIdHex must be 16-byte lowercase hex');
  if (!(endBlockBytes instanceof Uint8Array)) throw new TypeError('endBlockBytes must be a Uint8Array');
  const decoded = decodeEndBlock(endBlockBytes);
  if (bytesToHex(decoded.sessionId) !== sessionIdHex) throw new Error('EndBlock session mismatch');
  if (!Array.isArray(rewards)) throw new TypeError('rewards must be an array');
  const normalizedRewards = rewards.map((r) => {
    const minerId = Number(r.minerId);
    const epochs = Number(r.epochs);
    if (!Number.isInteger(minerId) || minerId < 0 || minerId > 255) throw new RangeError('bad reward minerId');
    if (!Number.isInteger(epochs) || epochs < 0) throw new RangeError('bad reward epochs');
    return { minerId, epochs, amount: String(r.amount) };
  }).sort((a, b) => a.minerId - b.minerId);
  if (!Array.isArray(headers)) throw new TypeError('headers must be an array');
  const headersHex = headers.map((h) => {
    const raw = h instanceof Uint8Array ? h : hexToBytes(h);
    if (raw.length === 0) throw new RangeError('empty header');
    return bytesToHex(raw);
  });
  return {
    version: SETTLEMENT_PAYLOAD_VERSION,
    sessionIdHex,
    endBlockHex: bytesToHex(endBlockBytes),
    rewards: normalizedRewards,
    headersHex,
    lastEpoch: decoded.lastEpoch,
    result: decoded.result,
    winner: winner === undefined ? null : winner,
    resultCode: resultCode === undefined ? null : resultCode,
  };
}

/** Decode a JSON settlement payload into LedgerService.settleSession arguments. */
export function decodeSettlementPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('settlement payload must be an object');
  }
  if (payload.version !== SETTLEMENT_PAYLOAD_VERSION) throw new Error('unsupported settlement payload version');
  if (!isHex(payload.sessionIdHex, 16)) throw new TypeError('sessionIdHex must be 16-byte lowercase hex');
  if (!isHex(payload.endBlockHex)) throw new TypeError('endBlockHex must be lowercase hex');
  if (!Array.isArray(payload.rewards)) throw new TypeError('rewards must be an array');
  const rewards = payload.rewards.map((r) => {
    if (!r || typeof r !== 'object') throw new TypeError('reward entry must be an object');
    const minerId = Number(r.minerId);
    const epochs = Number(r.epochs);
    if (!Number.isInteger(minerId) || minerId < 0 || minerId > 255) throw new RangeError('bad reward minerId');
    if (!Number.isInteger(epochs) || epochs < 0) throw new RangeError('bad reward epochs');
    if (typeof r.amount !== 'string' || !/^\d+$/.test(r.amount)) throw new TypeError('reward amount must be a decimal string');
    return { minerId, epochs, amount: BigInt(r.amount) };
  });
  if (!Array.isArray(payload.headersHex)) throw new TypeError('headersHex must be an array');
  const headers = payload.headersHex.map((h) => {
    if (!isHex(h)) throw new TypeError('header hex invalid');
    return hexToBytes(h);
  });
  return {
    sessionIdHex: payload.sessionIdHex,
    endBlock: hexToBytes(payload.endBlockHex),
    rewards,
    headers,
    lastEpoch: payload.lastEpoch,
    result: payload.result,
    winner: payload.winner === undefined ? null : payload.winner,
    resultCode: payload.resultCode === undefined ? null : payload.resultCode,
  };
}

/**
 * Drives one deterministic on-chain player from a live MinerNode: submits commit/reveal
 * in the local node's windows with bounded retries, verifies blocks/EndBlock, and
 * exposes a settlement payload once the match finishes.
 */
export class DuelMatchBridge {
  constructor({
    descriptor,
    localPeerId,
    playerId,
    node,
    sendTx,
    verify = pureVerifyBytes,
    planner = planEpochPayloads,
    partyInputFeed = null,
    nonceFor = null,
    retryMs = 90,
    maxPhaseSends = 4,
    maxEpochs = 80,
    mismatchThreshold = 5,
    crossPeerInput = false,
    sendInput = null,
    inputRetryMs = 60,
    inputCommitReserveMs = 500,
    maxInputsPerEpoch = MAX_INPUTS_PER_BUNDLE,
    inputMaxSends = 4,
    txDelivered = null,
  } = {}) {
    if (!descriptor || !descriptor.ready || !descriptor.genesis) throw new TypeError('ready room chain descriptor is required');
    if (typeof localPeerId !== 'string' || localPeerId.length < 1) throw new TypeError('localPeerId is required');
    if (playerId !== 0 && playerId !== 1) throw new RangeError('playerId must be 0 or 1');
    if (playerId !== descriptor.playerForPeer(localPeerId)) {
      throw new Error('localPeerId does not own this player seat');
    }
    if (!node || typeof node.handleMessage !== 'function') throw new TypeError('node is required');
    if (typeof sendTx !== 'function') throw new TypeError('sendTx must be a function');
    if (typeof retryMs !== 'number' || !Number.isFinite(retryMs) || retryMs < 0) {
      throw new RangeError('retryMs must be a finite number >= 0');
    }
    if (!Number.isInteger(maxPhaseSends) || maxPhaseSends < 1) throw new RangeError('maxPhaseSends must be >= 1');
    if (!Number.isInteger(maxEpochs) || maxEpochs < 1) throw new RangeError('maxEpochs must be >= 1');
    if (partyInputFeed !== null && partyInputFeed !== undefined
      && (typeof partyInputFeed !== 'object' || typeof partyInputFeed.takeOne !== 'function')) {
      throw new TypeError('partyInputFeed must expose takeOne() or be null');
    }
    if (typeof crossPeerInput !== 'boolean') throw new TypeError('crossPeerInput must be a boolean');
    if (txDelivered !== null && txDelivered !== undefined && typeof txDelivered !== 'function') {
      throw new TypeError('txDelivered must be a function or null');
    }
    if (crossPeerInput) {
      if (typeof sendInput !== 'function') throw new TypeError('sendInput must be a function when crossPeerInput is enabled');
      if (typeof inputRetryMs !== 'number' || !Number.isFinite(inputRetryMs) || inputRetryMs < 0) {
        throw new RangeError('inputRetryMs must be a finite number >= 0');
      }
      if (typeof inputCommitReserveMs !== 'number' || !Number.isFinite(inputCommitReserveMs) || inputCommitReserveMs < 0) {
        throw new RangeError('inputCommitReserveMs must be a finite number >= 0');
      }
      if (!Number.isInteger(maxInputsPerEpoch) || maxInputsPerEpoch < 1 || maxInputsPerEpoch > MAX_INPUTS_PER_BUNDLE) {
        throw new RangeError(`maxInputsPerEpoch must be an integer in 1..${MAX_INPUTS_PER_BUNDLE}`);
      }
      if (!Number.isInteger(inputMaxSends) || inputMaxSends < 1) throw new RangeError('inputMaxSends must be >= 1');
    }

    this.descriptor = descriptor;
    this.localPeerId = localPeerId;
    this.playerId = playerId;
    this.node = node;
    this.sendTx = sendTx;
    this.sendInput = sendInput;
    this.retryMs = retryMs;
    this.maxPhaseSends = maxPhaseSends;
    this.maxEpochs = maxEpochs;
    this.crossPeerInput = crossPeerInput;
    this.inputRetryMs = inputRetryMs;
    this.inputCommitReserveMs = inputCommitReserveMs;
    this.maxInputsPerEpoch = maxInputsPerEpoch;
    this.inputMaxSends = inputMaxSends;
    this.txDelivered = txDelivered || null;
    this.partyInputFeed = partyInputFeed || null;
    this._crossInput = null;
    this._epochModes = new Map();
    this._crossPlanningEpoch = null;
    this.crossJointEpochs = 0;
    this.crossEmptyEpochs = 0;
    this.crossSafeEpochs = 0;
    this._lastCrossMode = null;
    this._crossLeftover = [];
    this._crossRecoveredEpochs = new Set();
    this._prefetchedEpochs = new Set();
    this._plannedCrossEpochs = new Set();
    this._salvagedEpochs = new Set();
    this._unusedPrefetchedSalvaged = false;
    this._jointTranscriptDigest = null;
    this._jointTranscriptEntries = [];
    this._transcriptEpochs = new Set();
    this._inputWindows = {
      frozenEpochs: 0,
      frozenRecords: 0,
      frozenBySource: { turn: 0, render: 0 },
      frozenByOp: { roll: 0, useItem: 0, shopBuy: 0, mgInput: 0 },
      plannedEpochs: 0,
      jointWithInput: 0,
      jointWithTurn: 0,
      jointWithRender: 0,
      jointConsumed: 0,
      jointConsumedBySource: { turn: 0, render: 0 },
      leftoverCarried: 0,
      leftoverMax: 0,
    };
    const keyPair = descriptor.keyPairForPlayer(playerId);
    if (crossPeerInput) {
      const peerId = 1 - playerId;
      const peer = Array.isArray(descriptor.players)
        ? descriptor.players.find((p) => p && p.id === peerId)
        : null;
      if (!peer || typeof peer.publicKeyHex !== 'string') {
        throw new Error('descriptor is missing the other player public key');
      }
      this._crossInput = new CrossPeerInputExchange({
        sessionIdHex: descriptor.sessionIdHex,
        localPlayerId: playerId,
        peerPlayerId: peerId,
        peerPeerId: peer.peerId || null,
        peerPublicKeyHex: peer.publicKeyHex,
        sign: (message) => pureSignBytes(seedFromKeyPair(keyPair), message),
        verify,
        send: (envelope) => {
          const pending = sendInput(envelope);
          if (pending === false) throw new Error('sendInput returned false');
        },
        maxInputsPerEpoch,
        retryMs: inputRetryMs,
        maxSendsPerStage: inputMaxSends,
      });
    }
    const effectivePlanner = crossPeerInput
      ? (state, k, leafOpenings) => this._planCrossEpoch(state, k, leafOpenings)
      : planner;
    this.player = new DuelPlayer({
      genesis: descriptor.genesis,
      playerId,
      keyPair,
      verify,
      dealSeed: descriptor.dealSeed,
      planner: effectivePlanner,
      partyInputFeed,
      nonceFor,
      mismatchThreshold,
    });
    this._appliedChainLen = 0;
    this._commit = null;
    this._reveal = null;
    this._direct = null;
    this._skippedRevealEpochs = new Set();
    this._endBlockApplied = false;
    this.blocksSeen = 0;
    this.blocksApplied = 0;
    this.mismatches = 0;
    this.commitEpochs = 0;
    this.revealEpochs = 0;
    this.commitTxSends = 0;
    this.revealTxSends = 0;
    this.txRetries = 0;
    this.txConfirmed = 0;
    this.revealsSkipped = 0;
    this.errors = 0;
    this.lastError = null;
    this.finished = false;
    this.settlement = null;
    this._sendError = null;
  }

  _recordError(err) {
    this.errors += 1;
    this.lastError = err && err.message ? err.message : String(err);
  }

  _syncBlocks() {
    const chain = Array.isArray(this.node.chain) ? this.node.chain : [];
    while (this._appliedChainLen < chain.length) {
      const block = chain[this._appliedChainLen];
      this.blocksSeen += 1;
      const res = this.player.applyBlock(block);
      this._appliedChainLen += 1;
      if (!res || !res.ok) {
        this.mismatches += 1;
        this._recordError(res && (res.reason || res.error) ? (res.reason || res.error) : 'block verification failed');
        continue;
      }
      if (!res.duplicate) this.blocksApplied += 1;
    }
  }

  _syncEndBlock() {
    const raw = this.node.endBlockFinal;
    if (!raw || this._endBlockApplied) return;
    const res = this.player.applyEndBlock(raw);
    if (!res.ok) {
      this._recordError(res.error || 'EndBlock verification failed');
      return;
    }
    this._endBlockApplied = true;
    const lastEpoch = res.decoded.lastEpoch;
    const finalResult = this.node.finalResult || {};
    this.settlement = buildSettlementPayload({
      sessionIdHex: this.descriptor.sessionIdHex,
      endBlockBytes: raw,
      rewards: aggregateRewards(this.node.rewards || []),
      headers: (this.node.chain || []).map((b) => b.headerBytes),
      winner: finalResult.winner === undefined ? null : finalResult.winner,
      resultCode: finalResult.resultCode === undefined ? null : finalResult.resultCode,
    });
    this.settlement.lastEpoch = lastEpoch;
    this.finished = true;
  }

  _send(kind, state, now) {
    if (this.txDelivered) {
      let delivered = false;
      try {
        delivered = !!this.txDelivered(state.bytes);
      } catch (err) {
        this._recordError(err);
      }
      if (delivered) {
        if (!state.confirmed) {
          state.confirmed = true;
          this.txConfirmed += 1;
        }
        return;
      }
    }
    if (state.sends >= this.maxPhaseSends) return;
    if (now >= this.node.phaseDeadline) return;
    if (state.lastAt !== null && now - state.lastAt < this.retryMs) return;
    const isRetry = state.lastAt !== null;
    state.lastAt = now;
    state.sends += 1;
    if (isRetry) this.txRetries += 1;
    if (kind === 'commit') {
      if (!isRetry) this.commitEpochs += 1;
      this.commitTxSends += 1;
    } else {
      if (!isRetry) this.revealEpochs += 1;
      this.revealTxSends += 1;
    }
    try {
      const pending = this.sendTx(state.bytes, { epoch: state.epoch, playerId: this.playerId, kind });
      if (pending && typeof pending.catch === 'function') {
        pending.catch((err) => { this._sendError = err && err.message ? err.message : String(err); });
      }
    } catch (err) {
      this._recordError(err);
    }
  }

  _setCrossLeftover(records) {
    this._crossLeftover = records.map((rec) => ({ ...rec }));
  }

  _recoverCrossEpoch(epoch) {
    if (!this._crossInput) return;
    if (this._crossRecoveredEpochs.has(epoch)) return;
    this._crossRecoveredEpochs.add(epoch);
    const local = this._crossInput.localRecords(epoch);
    if (!local || local.length === 0) return;
    // Preserve FIFO order and keep every unconsumed record; overflow stays queued for later windows.
    this._crossLeftover = [...local.map((rec) => ({ ...rec })), ...this._crossLeftover];
    for (const key of Array.from(this._crossRecoveredEpochs)) {
      if (key < epoch - 8) this._crossRecoveredEpochs.delete(key);
    }
  }

  _inputWindowStats() {
    const w = this._inputWindows;
    return {
      frozenEpochs: w.frozenEpochs,
      frozenRecords: w.frozenRecords,
      frozenBySource: { ...w.frozenBySource },
      frozenByOp: { ...w.frozenByOp },
      plannedEpochs: w.plannedEpochs,
      jointWithInput: w.jointWithInput,
      jointWithTurn: w.jointWithTurn,
      jointWithRender: w.jointWithRender,
      jointConsumed: w.jointConsumed,
      jointConsumedBySource: { ...w.jointConsumedBySource },
      leftoverCarried: w.leftoverCarried,
      leftoverMax: w.leftoverMax,
    };
  }

  _countFrozenWindow(records) {
    const w = this._inputWindows;
    w.frozenEpochs += 1;
    w.frozenRecords += records.length;
    for (const rec of records) {
      if (rec.source === 'turn' || rec.source === 'render') {
        w.frozenBySource[rec.source] += 1;
      }
      if (rec.op && Object.prototype.hasOwnProperty.call(w.frozenByOp, rec.op)) {
        w.frozenByOp[rec.op] += 1;
      }
    }
  }

  _prepareCrossEpoch(epoch, now) {
    if (!this._crossInput) return;
    if (this._crossInput.localRecords(epoch) === null) {
      const carried = this._crossLeftover.length;
      if (carried > 0) {
        this._inputWindows.leftoverCarried += carried;
        if (carried > this._inputWindows.leftoverMax) this._inputWindows.leftoverMax = carried;
      }
      const fromLeftover = this._crossLeftover.slice(0, this.maxInputsPerEpoch);
      this._crossLeftover = this._crossLeftover.slice(fromLeftover.length);
      let records = fromLeftover;
      const need = this.maxInputsPerEpoch - records.length;
      if (need > 0 && this.partyInputFeed && typeof this.partyInputFeed.take === 'function') {
        records = records.concat(this.partyInputFeed.take(need));
      }
      this._crossInput.freezeLocal(epoch, records, now);
      this._countFrozenWindow(records);
    }
    for (const key of Array.from(this._epochModes.keys())) {
      if (key < epoch - 8) this._epochModes.delete(key);
    }
  }

  _decideCrossMode(epoch, now) {
    const protocol = this._crossInput;
    let res = protocol.resolve(epoch, { force: false });
    if (res.mode !== 'pending') return res;
    const cutoff = this.node.phaseDeadline - this.inputCommitReserveMs;
    if (now >= cutoff || this.node.phase !== PHASE.CommitWindow) {
      res = protocol.resolve(epoch, { force: true });
    }
    return res;
  }

  _recordJointTranscript(epoch, state, plan, decided) {
    if (this._transcriptEpochs.has(epoch)) return;
    if (!decided || !isHex(decided.planId, 32)) {
      throw new Error('joint epoch is missing its plan id');
    }
    const usages = plan.inputUsageByPlayer.map(normalizeUsageForTranscript);
    const entry = {
      epoch,
      planId: decided.planId,
      stateRootBefore: bytesToHex(duelStateRoot(state)),
      stateRootAfter: bytesToHex(duelStateRoot(plan.nextState)),
      payloadDigest: digestJointPayloadPair(plan.payloads),
      consumed: [usages[0].consumed, usages[1].consumed],
      bySource: [usages[0].bySource, usages[1].bySource],
      byOp: [usages[0].byOp, usages[1].byOp],
    };
    this._transcriptEpochs.add(epoch);
    this._jointTranscriptDigest = updateJointTranscriptDigest(
      this._jointTranscriptDigest || ZERO_TRANSCRIPT_DIGEST,
      entry,
    );
    this._jointTranscriptEntries.push(entry);
    if (this._jointTranscriptEntries.length > MAX_CROSS_TRANSCRIPT_ENTRIES) {
      this._jointTranscriptEntries.shift();
    }
    const w = this._inputWindows;
    const turn = usages[0].bySource.turn + usages[1].bySource.turn;
    const render = usages[0].bySource.render + usages[1].bySource.render;
    const total = usages[0].consumed + usages[1].consumed;
    w.jointConsumed += total;
    w.jointConsumedBySource.turn += turn;
    w.jointConsumedBySource.render += render;
    if (total > 0) w.jointWithInput += 1;
    if (turn > 0) w.jointWithTurn += 1;
    if (render > 0) w.jointWithRender += 1;
  }

  _planCrossEpoch(state, k, leafOpenings) {
    const epoch = this._crossPlanningEpoch;
    const decided = this._epochModes.get(epoch);
    if (!decided || decided.mode === 'pending') {
      throw new Error('cross-peer input mode is not decided for this epoch');
    }
    if (!this._plannedCrossEpochs.has(epoch)) {
      this._inputWindows.plannedEpochs += 1;
    }
    this._plannedCrossEpochs.add(epoch);
    this._lastCrossMode = decided.mode;
    const ownRecords = (decided.bundles && decided.bundles[this.playerId])
      ? decided.bundles[this.playerId]
      : (this._crossInput.localRecords(epoch) || []);
    if (decided.mode === 'joint') {
      const plan = planEpochPayloadsWithSharedInputs(state, k, leafOpenings, {
        inputsByPlayer: decided.bundles,
      });
      const usage = plan.inputUsageByPlayer[this.playerId];
      accumulateInputUsage(this.player.inputUsage, usage);
      this._setCrossLeftover(ownRecords.slice(usage.consumed));
      this.crossJointEpochs += 1;
      this._recordJointTranscript(epoch, state, plan, decided);
      return plan;
    }
    if (decided.mode === 'empty') {
      this._setCrossLeftover(ownRecords);
      this.crossEmptyEpochs += 1;
      return {
        payloads: [emptyPlayerPayload(k), emptyPlayerPayload(k)],
        nextState: state,
        frames: [[], []],
        inputUsageByPlayer: [emptyInputUsage(), emptyInputUsage()],
      };
    }
    this.crossSafeEpochs += 1;
    const records = ownRecords;
    let cursor = 0;
    const plan = planEpochPayloadsWithPartyInputs(state, k, leafOpenings, {
      playerId: this.playerId,
      takeInput: () => (cursor < records.length ? records[cursor++] : null),
    });
    if (plan.inputUsage) accumulateInputUsage(this.player.inputUsage, plan.inputUsage);
    this._setCrossLeftover(records.slice(plan.inputUsage ? plan.inputUsage.consumed : cursor));
    return plan;
  }

  /** Feed one signed cross-peer input envelope received from the opponent player peer. */
  receiveInputEnvelope(envelope, fromPeerId, now = this.node.now) {
    if (!this._crossInput) return false;
    try {
      const res = this._crossInput.receiveEnvelope(envelope, { fromPeerId, now });
      return !!res.ok;
    } catch (err) {
      this._recordError(err);
      return false;
    }
  }

  _ensureCrossPlan(epoch, now) {
    if (!this._crossInput) return true;
    this._prepareCrossEpoch(epoch, now);
    this._prefetchedEpochs.add(epoch);
    const decided = this._decideCrossMode(epoch, now);
    if (decided.mode === 'pending') {
      this._crossInput.tick(now);
      return false;
    }
    this._epochModes.set(epoch, decided);
    return true;
  }

  _ensureCrossPrefetch(epoch, now) {
    if (!this._crossInput) return;
    if (epoch < 0 || epoch >= this.maxEpochs) return;
    if (this._crossInput.localRecords(epoch) === null) this._prepareCrossEpoch(epoch, now);
    if (this._crossInput.localRecords(epoch) !== null) this._prefetchedEpochs.add(epoch);
    this._crossInput.tick(now);
  }

  _salvageUnusedPrefetched() {
    if (!this._crossInput || this._unusedPrefetchedSalvaged) return;
    this._unusedPrefetchedSalvaged = true;
    for (const epoch of this._prefetchedEpochs) {
      if (this._plannedCrossEpochs.has(epoch)) continue;
      if (this._crossRecoveredEpochs.has(epoch) || this._salvagedEpochs.has(epoch)) continue;
      this._salvagedEpochs.add(epoch);
      const records = this._crossInput.localRecords(epoch);
      if (records && records.length > 0) {
        this._crossLeftover = [...this._crossLeftover, ...records.map((r) => ({ ...r }))];
        if (this._crossLeftover.length > this._inputWindows.leftoverMax) {
          this._inputWindows.leftoverMax = this._crossLeftover.length;
        }
      }
    }
  }

  /** Advance the player bridge using the local node's current phase and confirmed chain. */
  tick(now = this.node.now) {
    try {
      this._syncBlocks();
      this._syncEndBlock();
      if (this.finished) {
        this._salvageUnusedPrefetched();
        return this.stats();
      }
      if (this.mismatches > 0) return this.stats();
      const phase = this.node.phase;
      const epoch = this.node.epoch;
      const commitReveal = !!(this.descriptor.params && this.descriptor.params.commitReveal);
      if (epoch >= this.maxEpochs) return this.stats();
      if (this._crossInput && commitReveal) {
        if (phase === PHASE.Genesis) {
          this._ensureCrossPrefetch(epoch, now);
        } else if (phase === PHASE.Propose || phase === PHASE.AwaitHeader || phase === PHASE.VoteCollect) {
          this._ensureCrossPrefetch(epoch + 1, now);
        }
      }

      if (commitReveal) {
        if (phase === PHASE.CommitWindow) {
          if (!this._ensureCrossPlan(epoch, now)) return this.stats();
          if (!this._commit || this._commit.epoch !== epoch) {
            this._crossPlanningEpoch = epoch;
            this.player.planEpoch(epoch);
            const bytes = this.player.makeCommit(epoch);
            this._commit = { epoch, bytes, sends: 0, lastAt: null, confirmed: false };
          }
          this._send('commit', this._commit, now);
        } else if (phase === PHASE.RevealWindow) {
          if (!this._commit || this._commit.epoch !== epoch) {
            this._recoverCrossEpoch(epoch);
            if (!this._skippedRevealEpochs.has(epoch)) {
              this._skippedRevealEpochs.add(epoch);
              this.revealsSkipped += 1;
            }
          } else {
            if (!this._reveal || this._reveal.epoch !== epoch) {
              const bytes = this.player.makeReveal(epoch);
              this._reveal = { epoch, bytes, sends: 0, lastAt: null, confirmed: false };
            }
            this._send('reveal', this._reveal, now);
          }
          this._ensureCrossPrefetch(epoch + 1, now);
        }
      } else if (phase === PHASE.CommitWindow) {
        if (!this._ensureCrossPlan(epoch, now)) return this.stats();
        if (!this._direct || this._direct.epoch !== epoch) {
          this._crossPlanningEpoch = epoch;
          this.player.planEpoch(epoch);
          const bytes = this.player.makeReveal(epoch);
          this._direct = { epoch, bytes, sends: 0, lastAt: null, confirmed: false };
        }
        this._send('reveal', this._direct, now);
      }
    } catch (err) {
      this._recordError(err);
    }
    return this.stats();
  }

  /** Snapshot of the joint-input transcript used to verify both players planned identical epochs. */
  transcript() {
    return {
      version: CROSS_INPUT_TRANSCRIPT_VERSION,
      digest: this._jointTranscriptDigest,
      jointEpochs: this._jointTranscriptEntries.length,
      entries: this._jointTranscriptEntries.map((e) => ({
        epoch: e.epoch,
        planId: e.planId,
        stateRootBefore: e.stateRootBefore,
        stateRootAfter: e.stateRootAfter,
        payloadDigest: e.payloadDigest,
        consumed: e.consumed.slice(),
        bySource: e.bySource.map((s) => ({ ...s })),
        byOp: e.byOp.map((o) => ({ ...o })),
      })),
      inputWindows: this._inputWindowStats(),
    };
  }

  settlementPayload() {
    return this.settlement;
  }

  stats() {
    const m = this.player.stats();
    const nodeStats = this.node && typeof this.node.stats === 'function' ? this.node.stats() : {};
    return {
      playerId: this.playerId,
      localPeerId: this.localPeerId,
      phase: this.node.phase,
      phaseName: PHASE_NAME[this.node.phase] || String(this.node.phase),
      epoch: this.node.epoch,
      chainLen: Array.isArray(this.node.chain) ? this.node.chain.length : 0,
      blocksSeen: this.blocksSeen,
      blocksApplied: this.blocksApplied,
      mismatches: this.mismatches,
      commitEpochs: this.commitEpochs,
      revealEpochs: this.revealEpochs,
      commitTxSends: this.commitTxSends,
      revealTxSends: this.revealTxSends,
      txRetries: this.txRetries,
      txConfirmed: this.txConfirmed,
      revealsSkipped: this.revealsSkipped,
      errors: this.errors,
      lastError: this.lastError,
      sendError: this._sendError,
      finished: this.finished,
      settlementReady: !!this.settlement,
      lastEpoch: this.settlement ? this.settlement.lastEpoch : null,
      rewardTotal: this.settlement
        ? this.settlement.rewards.reduce((sum, r) => sum + BigInt(r.amount), 0n).toString()
        : null,
      winner: this.settlement ? this.settlement.winner : null,
      resultCode: this.settlement ? this.settlement.resultCode : null,
      result: this.settlement ? this.settlement.result : null,
      partyInputFrames: m.inputUsage.realFrames,
      partyInputFallbackFrames: m.inputUsage.fallbackFrames,
      partyInputConsumed: m.inputUsage.consumed,
      partyInputBySource: { ...m.inputUsage.bySource },
      partyInputByOp: { ...m.inputUsage.byOp },
      crossPeerInputEnabled: !!this._crossInput,
      crossPeerInput: this._crossInput ? this._crossInput.stats() : null,
      crossPeerModes: {
        joint: this.crossJointEpochs,
        empty: this.crossEmptyEpochs,
        safe: this.crossSafeEpochs,
      },
      crossPeerLastMode: this._lastCrossMode,
      crossInputLeftover: this._crossLeftover.length,
      crossPeerTranscript: {
        version: CROSS_INPUT_TRANSCRIPT_VERSION,
        digest: this._jointTranscriptDigest,
        jointEpochs: this._jointTranscriptEntries.length,
        lastEpoch: this._jointTranscriptEntries.length
          ? this._jointTranscriptEntries[this._jointTranscriptEntries.length - 1].epoch
          : null,
      },
      inputWindows: this._inputWindowStats(),
      player: m,
      node: nodeStats,
    };
  }
}