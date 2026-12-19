import { blake3 } from './blake3.js';
import { bytesToHex, hexToBytes, utf8 } from './bytes.js';
import { keyPairFromSeed, makeSigner, verifyBytes as pureVerifyBytes } from './keys-pure.js';
import { addressFromPrivateKey, SECP256K1_N } from './secp256k1.js';
import { DEFAULT_CHAIN_PARAMS, validateChainParams } from './params.js';
import {
  createDeckOpenings,
  createInitialDuelState,
  duelStateRoot,
  serializeCoreState,
} from './core.js';
import {
  PROTOCOL_VERSION,
  collectGenesisSigs,
  decodeGenesis,
  encodeGenesis,
  signFeeRecord,
  verifyGenesis,
} from './protocol.js';
import { MinerRuntime } from './miner-runtime.js';
import {
  decodePlayerTxEnvelope,
  encodePlayerTxEnvelope,
  hasPlayerTxAckEnvelope,
  decodePlayerTxAckEnvelope,
  encodePlayerTxAck,
  parsePlayerTxHeader,
} from './player-envelope.js';
import { DuelMatchBridge } from './duel-match.js';
import { PartyInputFeed } from './party-input.js';
import { CROSS_PEER_INPUT_KEY } from './cross-peer-input.js';

export const ROOM_CHAIN_MINERS = 4;
export const ROOM_CHAIN_DOMAIN = 'pummel-chain.room.v1';
/**
 * Room demo duel params: wide commit/reveal windows (Wc=2400ms, Wr=1200ms) so
 * 100ms browser ticks, real game UI setup/rendering stalls (~1s on the host),
 * cross-peer input handshakes and PartyMesh direct/relay jitter still land
 * player transactions inside the active window. Used automatically by
 * RoomChainSession when autoMatch=true and no explicit params were supplied.
 */
export const ROOM_DUEL_PARAMS = Object.freeze({
  ...DEFAULT_CHAIN_PARAMS,
  k: 4,
  wcMs: 2400,
  wrMs: 1200,
  proposeTimeoutMs: 600,
  voteTimeoutMs: 600,
  heartbeatTimeoutMs: 3000,
  commitReveal: true,
  turnBased: false,
});

function normalizePeerIds(peers) {
  if (!Array.isArray(peers)) throw new TypeError('peerIds must be an array');
  const unique = new Set();
  for (const entry of peers) {
    const peerId = typeof entry === 'string' ? entry : (entry && typeof entry === 'object' ? entry.peerId : null);
    if (typeof peerId !== 'string' || peerId.length < 1) {
      throw new TypeError('peerIds entries must be non-empty strings or objects with peerId');
    }
    unique.add(peerId);
  }
  return [...unique].sort();
}

/** Deterministic dev-only 32-byte seed bound to roomId and label. */
export function roomChainSeed(roomId, label) {
  if (typeof roomId !== 'string' || roomId.length < 1) throw new TypeError('roomId must be a non-empty string');
  if (typeof label !== 'string' || label.length < 1) throw new TypeError('label must be a non-empty string');
  return blake3(utf8(`${ROOM_CHAIN_DOMAIN}:${roomId}:${label}`));
}

const SETTLE_KEY_CACHE = new Map();
const SETTLE_KEY_CACHE_LIMIT = 512;

/**
 * Deterministic dev-only secp256k1 settlement private key for a miner seat
 * (0x + 64 hex). Uses its own domain label so it never shares material with
 * the Ed25519 miner/player keys. PoC only: every room peer can re-derive it.
 */
export function roomChainSettleKey(roomId, minerId, peerId = '', attempt = 0) {
  if (typeof roomId !== 'string' || roomId.length < 1) throw new TypeError('roomId must be a non-empty string');
  if (!Number.isInteger(minerId) || minerId < 0 || minerId >= ROOM_CHAIN_MINERS) {
    throw new RangeError(`miner id must be an integer in 0..${ROOM_CHAIN_MINERS - 1}`);
  }
  for (let i = attempt; i < attempt + 8; i += 1) {
    const digest = blake3(utf8(`${ROOM_CHAIN_DOMAIN}:${roomId}:settle:${minerId}:${peerId}:${i}`));
    const scalar = BigInt('0x' + bytesToHex(digest)) % SECP256K1_N;
    if (scalar !== 0n) return '0x' + scalar.toString(16).padStart(64, '0');
  }
  throw new Error('failed to derive settle key');
}

/** Cached derive: private key hex + EVM address for (roomId, minerId, peerId). */
function deriveSettleKey(roomId, minerId, peerId) {
  const cacheKey = `${roomId}\u0000${minerId}\u0000${peerId}`;
  const cached = SETTLE_KEY_CACHE.get(cacheKey);
  if (cached) return cached;
  const privateKeyHex = roomChainSettleKey(roomId, minerId, peerId);
  const entry = { privateKeyHex, address: addressFromPrivateKey(privateKeyHex) };
  if (SETTLE_KEY_CACHE.size >= SETTLE_KEY_CACHE_LIMIT) SETTLE_KEY_CACHE.clear();
  SETTLE_KEY_CACHE.set(cacheKey, entry);
  return entry;
}

/**
 * Build a deterministic browser-safe demo chain session for a game room.
 *
 * SECURITY NOTE: this is a reference/dev integration for the browser demo. All
 * miner/player private keys are derived from the public roomId and sorted peer
 * list, so any room member can reconstruct them. Never use this for real funds
 * or trustless sessions; production key provisioning stays external.
 *
 * The 4 miner seats are the first 4 peerIds in lexicographic order, so every
 * client in the room derives identical genesis bytes and miner mapping without
 * an extra ledger service. Fewer than 4 peers yields `ready: false`.
 */
export function buildRoomChainSession({
  roomId,
  peerIds,
  params = DEFAULT_CHAIN_PARAMS,
  escrowRef = 'room-dev-escrow',
} = {}) {
  if (typeof roomId !== 'string' || roomId.length < 1) throw new TypeError('roomId must be a non-empty string');
  if (typeof escrowRef !== 'string') throw new TypeError('escrowRef must be a string');
  const sortedPeers = normalizePeerIds(peerIds);
  const pErrs = validateChainParams(params);
  if (pErrs.length) throw new Error(`invalid params: ${pErrs.join('; ')}`);
  const normalizedParams = {
    ...params,
    rewardPerEpoch: Number(params.rewardPerEpoch),
    tExecMs: params.tExecMs === undefined ? 10 : params.tExecMs,
    marginMs: params.marginMs === undefined ? 20 : params.marginMs,
  };
  const minerPeers = sortedPeers.slice(0, ROOM_CHAIN_MINERS);
  const ready = minerPeers.length === ROOM_CHAIN_MINERS;
  if (!ready) {
    return {
      ready: false,
      devOnly: true,
      roomId,
      peerIds: sortedPeers,
      minerPeers,
      playerPeers: [],
      sessionId: null,
      sessionIdHex: null,
      seed: null,
      dealSeed: null,
      rulesHash: null,
      initialStateRoot: null,
      initialStateRootHex: null,
      genesisFields: null,
      genesisBytes: null,
      genesis: null,
      genesisHashHex: null,
      players: [],
      miners: [],
      params: normalizedParams,
      escrowRef,
      minerForPeer: () => -1,
      playerForPeer: () => -1,
      settleAddressForMiner: () => { throw new Error('room chain session is not ready'); },
      keyPairForMiner: () => { throw new Error('room chain session is not ready'); },
      keyPairForPlayer: () => { throw new Error('room chain session is not ready'); },
      settleKeyForMiner: () => { throw new Error('room chain session is not ready'); },
    };
  }

  const sessionId = roomChainSeed(roomId, 'session').subarray(0, 16);
  const seed = roomChainSeed(roomId, 'seed');
  const dealSeed = roomChainSeed(roomId, 'deal');
  const rulesHash = blake3(utf8('pummel-chain.rules.duel.v1'));
  const playerKeys = [0, 1].map((i) => keyPairFromSeed(roomChainSeed(roomId, `player:${i}`)));
  const minerKeys = minerPeers.map((peerId, i) => keyPairFromSeed(roomChainSeed(roomId, `miner:${i}:${peerId}`)));
  const minerSettleKeys = minerPeers.map((peerId, i) => deriveSettleKey(roomId, i, peerId));
  const playerSigners = playerKeys.map((kp) => makeSigner(kp));
  const minerSigners = minerKeys.map((kp) => makeSigner(kp));

  const deck = createDeckOpenings(dealSeed);
  const initialState = createInitialDuelState({ sessionId, seed, deck });
  const initialStateBytes = serializeCoreState(initialState);
  const initialStateRoot = duelStateRoot(initialState);

  const feeRecords = playerKeys.map((kp, i) => signFeeRecord({
    sessionId,
    playerId: i,
    pubkey: kp.publicKey,
    kind: i === 0 ? 0 : 1,
    amount: i === 0 ? 10n : 5n,
    nonce: i + 1,
  }, playerSigners[i].sign));

  const genesisFields = {
    version: PROTOCOL_VERSION,
    sessionId,
    rulesHash,
    players: playerKeys.map((kp, i) => ({ pubkey: kp.publicKey, feeRecord: feeRecords[i] })),
    miners: minerKeys.map((kp, i) => ({ id: i, pubkey: kp.publicKey })),
    initialStateRoot,
    seed,
    params: normalizedParams,
    escrowRef,
    initialState: initialStateBytes,
  };
  const minerSigs = collectGenesisSigs(
    genesisFields,
    minerSigners.map((signer, i) => ({ id: i, sign: signer.sign })),
  );
  const genesisBytes = encodeGenesis({ ...genesisFields, minerSigs });
  const genesis = decodeGenesis(genesisBytes);
  const gcheck = verifyGenesis(genesis, pureVerifyBytes, 3);
  if (!gcheck.ok) throw new Error(`genesis verification failed: ${gcheck.error}`);

  const miners = minerPeers.map((peerId, id) => ({
    id,
    peerId,
    publicKeyHex: minerKeys[id].publicKeyHex,
    // secp256k1 settlement address for PummelSettlement validators[valEpoch][id]
    settleAddress: minerSettleKeys[id].address,
  }));
  // The two deterministic dev players are driven by the first two miner seats
  // (lexicographically smallest peerIds), so every room peer agrees on ownership.
  const playerPeers = minerPeers.slice(0, 2);
  const players = playerKeys.map((kp, id) => ({ id, publicKeyHex: kp.publicKeyHex, peerId: playerPeers[id] }));

  return {
    ready: true,
    devOnly: true,
    roomId,
    peerIds: sortedPeers,
    minerPeers,
    playerPeers,
    sessionId,
    sessionIdHex: bytesToHex(sessionId),
    seed,
    dealSeed,
    rulesHash,
    initialStateRoot,
    initialStateRootHex: bytesToHex(initialStateRoot),
    genesisFields,
    genesisBytes,
    genesis,
    genesisHashHex: bytesToHex(blake3(genesis.preimage)),
    players,
    miners,
    params: normalizedParams,
    escrowRef,
    minerForPeer(peerId) {
      return minerPeers.indexOf(peerId);
    },
    playerForPeer(peerId) {
      return playerPeers.indexOf(peerId);
    },
    settleAddressForMiner(id) {
      if (!Number.isInteger(id) || id < 0 || id >= ROOM_CHAIN_MINERS) {
        throw new RangeError(`miner id must be an integer in 0..${ROOM_CHAIN_MINERS - 1}`);
      }
      return minerSettleKeys[id].address;
    },
    /** Dev-only secp256k1 settlement key for a miner seat: { privateKey (32B), privateKeyHex, address }. */
    settleKeyForMiner(id) {
      if (!Number.isInteger(id) || id < 0 || id >= ROOM_CHAIN_MINERS) {
        throw new RangeError(`miner id must be an integer in 0..${ROOM_CHAIN_MINERS - 1}`);
      }
      const entry = minerSettleKeys[id];
      return { privateKey: hexToBytes(entry.privateKeyHex), privateKeyHex: entry.privateKeyHex, address: entry.address };
    },
    keyPairForPlayer(id) {
      if (!Number.isInteger(id) || id < 0 || id >= 2) {
        throw new RangeError('player id must be an integer in 0..1');
      }
      return keyPairFromSeed(roomChainSeed(roomId, `player:${id}`));
    },
    keyPairForMiner(id) {
      if (!Number.isInteger(id) || id < 0 || id >= ROOM_CHAIN_MINERS) {
        throw new RangeError(`miner id must be an integer in 0..${ROOM_CHAIN_MINERS - 1}`);
      }
      return keyPairFromSeed(roomChainSeed(roomId, `miner:${id}:${minerPeers[id]}`));
    },
  };
}

/**
 * Lifecycle glue that instantiates one browser MinerRuntime for the local peer
 * when it occupies one of the 4 deterministic room miner seats. It binds to a
 * live PartyMesh (via MeshChainTransport inside MinerRuntime), reconciles on
 * peer roster changes by rebuilding when the top-4 miner roster changes, and
 * closes the runtime/timer when the room is left.
 */
export class RoomChainSession {
  constructor({
    mesh,
    roomId,
    localPeerId,
    peers = [],
    params = null,
    autoStart = true,
    autoTick = false,
    tickIntervalMs = 100,
    reliable = true,
    autoMatch = false,
    runtimeOptions = {},
    txAckMinPeers = 1,
    clock = () => Date.now(),
    onUpdate = null,
  } = {}) {
    if (!mesh || typeof mesh.sendTo !== 'function') throw new TypeError('mesh.sendTo is required');
    if (typeof roomId !== 'string' || roomId.length < 1) throw new TypeError('roomId must be a non-empty string');
    if (typeof localPeerId !== 'string' || localPeerId.length < 1) throw new TypeError('localPeerId must be a non-empty string');
    if (typeof autoStart !== 'boolean') throw new TypeError('autoStart must be a boolean');
    if (typeof autoTick !== 'boolean') throw new TypeError('autoTick must be a boolean');
    if (typeof tickIntervalMs !== 'number' || !Number.isFinite(tickIntervalMs) || tickIntervalMs < 1) {
      throw new RangeError('tickIntervalMs must be a finite number >= 1');
    }
    if (typeof reliable !== 'boolean') throw new TypeError('reliable must be a boolean');
    if (typeof autoMatch !== 'boolean') throw new TypeError('autoMatch must be a boolean');
    if (!runtimeOptions || typeof runtimeOptions !== 'object' || Array.isArray(runtimeOptions)) {
      throw new TypeError('runtimeOptions must be an object');
    }
    if (!Number.isInteger(txAckMinPeers) || txAckMinPeers < 1 || txAckMinPeers > ROOM_CHAIN_MINERS - 1) {
      throw new RangeError(`txAckMinPeers must be an integer in 1..${ROOM_CHAIN_MINERS - 1}`);
    }
    if (typeof clock !== 'function') throw new TypeError('clock must be a function');
    if (onUpdate !== null && typeof onUpdate !== 'function') throw new TypeError('onUpdate must be a function or null');

    this.mesh = mesh;
    this.roomId = roomId;
    this.localPeerId = localPeerId;
    this.params = params === null || params === undefined
      ? (autoMatch ? ROOM_DUEL_PARAMS : DEFAULT_CHAIN_PARAMS)
      : params;
    this.autoStart = autoStart;
    this.autoTick = autoTick;
    this.tickIntervalMs = tickIntervalMs;
    this.reliable = reliable;
    this.autoMatch = autoMatch;
    this.txAckMinPeers = txAckMinPeers;
    this.runtimeOptions = runtimeOptions;
    this.clock = clock;
    this.onUpdate = onUpdate;
    this._userOnEvent = typeof runtimeOptions.onEvent === 'function' ? runtimeOptions.onEvent : null;
    this._userOnTick = typeof runtimeOptions.onTick === 'function' ? runtimeOptions.onTick : null;
    this.partyInputFeed = new PartyInputFeed();

    this.closed = false;
    this.state = 'idle';
    this.reason = '';
    this.lastError = null;
    this.lastEvent = null;
    this.localMinerId = null;
    this.descriptor = null;
    this.runtime = null;
    this._matchBridge = null;
    this._matchFinishedNotified = false;
    this._lastTickUiKey = null;
    this._meshUnsubscribe = null;
    this.peerIds = [];
    this._rosterKey = null;
    this._builtReady = false;
    this._initializing = true;
    this.builds = 0;
    this.rebuilds = 0;
    this.runtimeCreates = 0;
    this.runtimeCloses = 0;
    this.events = 0;
    this.errors = 0;
    this.callbackErrors = 0;
    this.playerTxBroadcasts = 0;
    this.playerTxNetworkSends = 0;
    this.playerTxSendFailures = 0;
    this.playerTxSuppressed = 0;
    this.playerTxLocalAccepted = 0;
    this.playerTxConfirmed = 0;
    this.playerTxsReceived = 0;
    this.playerTxsInvalid = 0;
    this.playerTxInjects = 0;
    this.playerTxAcksSent = 0;
    this.playerTxAckSendFailures = 0;
    this.playerTxAcksReceived = 0;
    this.playerTxAcksInvalid = 0;
    this.playerTxAcksIgnored = 0;
    this.playerTxAckDuplicates = 0;
    this._playerTxStates = new Map();
    this.inputEnvelopesSent = 0;
    this.inputEnvelopeNetworkSends = 0;
    this.inputEnvelopeSendFailures = 0;
    this.inputEnvelopesReceived = 0;
    this.inputEnvelopesInvalid = 0;

    if (typeof mesh.subscribe === 'function') {
      const off = mesh.subscribe((type, payload) => this._onMeshEnvelope(type, payload));
      this._meshUnsubscribe = typeof off === 'function' ? off : null;
    }

    this.reconcile(peers);
    this._initializing = false;
  }

  _onMeshEnvelope(type, payload) {
    if (type !== 'message' || !payload || !payload.data) return;
    const data = payload.data;
    if (!data || typeof data !== 'object') return;
    if (hasPlayerTxAckEnvelope(data)) {
      this._onPlayerTxAck(payload);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(data, CROSS_PEER_INPUT_KEY)) {
      this._onInputEnvelope(payload);
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(data, '__chainTx')) return;
    const bytes = decodePlayerTxEnvelope(data);
    if (!bytes) {
      this.playerTxsInvalid += 1;
      return;
    }
    const from = payload.from;
    if (typeof from !== 'string' || !this.peerIds.includes(from)) {
      this.playerTxsInvalid += 1;
      return;
    }
    this.playerTxsReceived += 1;
    this._injectPlayerTx(bytes, from);
  }

  _onPlayerTxAck(payload) {
    const from = payload && payload.from;
    if (typeof from !== 'string' || !this.peerIds.includes(from) || from === this.localPeerId) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    const ack = decodePlayerTxAckEnvelope(payload.data);
    if (!ack || !this.descriptor || !this.descriptor.ready) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    const localPlayerId = this.descriptor.playerForPeer(this.localPeerId);
    if (localPlayerId < 0 || ack.playerId !== localPlayerId || ack.sessionIdHex !== this.descriptor.sessionIdHex) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    const miner = this.descriptor.miners.find((m) => m.id === ack.minerId);
    if (!miner || miner.peerId !== from || ack.minerId === this.localMinerId) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    const state = this._playerTxStates.get(ack.txHashHex);
    if (!state) {
      this.playerTxAcksIgnored += 1;
      return;
    }
    if (state.sessionIdHex !== ack.sessionIdHex || state.epoch !== ack.epoch
      || state.playerId !== ack.playerId || state.kind !== ack.kind) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    if (state.ackedMiners.has(ack.minerId)) {
      this.playerTxAckDuplicates += 1;
      return;
    }
    state.ackedMiners.add(ack.minerId);
    this.playerTxAcksReceived += 1;
    if (this._maybeConfirmPlayerTx(state)) {
      if (this.runtime && this.runtime.node && this._matchBridge) {
        try {
          this._matchBridge.tick(this.runtime.node.now);
        } catch (err) {
          this.errors += 1;
          this.lastError = err && err.message ? err.message : String(err);
        }
      }
      this._notify();
    }
  }

  _sendPlayerTxAck(fromPeerId, header, bytes) {
    if (!this.descriptor || !this.descriptor.ready || this.localMinerId === null) return;
    let envelope;
    try {
      envelope = encodePlayerTxAck({
        sessionIdHex: header.sessionIdHex,
        epoch: header.epoch,
        playerId: header.playerId,
        kind: header.kind,
        txHashHex: bytesToHex(blake3(bytes)),
        minerId: this.localMinerId,
      });
    } catch {
      return;
    }
    this.playerTxAcksSent += 1;
    try {
      const pending = this.mesh.sendTo(fromPeerId, envelope);
      if (pending === false) {
        this.playerTxAckSendFailures += 1;
      } else if (pending && typeof pending.catch === 'function') {
        pending.catch(() => { this.playerTxAckSendFailures += 1; });
      }
    } catch {
      this.playerTxAckSendFailures += 1;
    }
  }

  _injectPlayerTx(bytes, fromPeerId = null) {
    if (!this.runtime || !this.runtime.started || this.runtime.closed) return { accepted: false };
    const header = parsePlayerTxHeader(bytes);
    const node = this.runtime.node;
    const before = node.dropped;
    const beforeInvalid = before ? before.invalid : 0;
    const beforeStale = before ? before.stale : 0;
    const beforeLate = before ? before.late : 0;
    this.playerTxInjects += 1;
    try {
      node.handleMessage(bytes, null);
    } catch (err) {
      this.errors += 1;
      this.lastError = err && err.message ? err.message : String(err);
      return { accepted: false };
    }
    const after = node.dropped || {};
    const rejected = ((after.invalid || 0) - beforeInvalid)
      + ((after.stale || 0) - beforeStale)
      + ((after.late || 0) - beforeLate);
    if (!header || rejected !== 0) return { accepted: false };
    if (this.descriptor && this.descriptor.ready && header.sessionIdHex !== this.descriptor.sessionIdHex) {
      return { accepted: false };
    }
    if (typeof fromPeerId === 'string' && fromPeerId !== this.localPeerId) {
      this._sendPlayerTxAck(fromPeerId, header, bytes);
    }
    return { accepted: true };
  }

  _maybeConfirmPlayerTx(state) {
    if (!state || state.confirmed) return false;
    if (!state.localAccepted || state.ackedMiners.size < this.txAckMinPeers) return false;
    state.confirmed = true;
    this.playerTxConfirmed += 1;
    return true;
  }

  _prunePlayerTxStates(currentEpoch) {
    for (const [key, state] of this._playerTxStates) {
      if (currentEpoch - state.epoch > 8) this._playerTxStates.delete(key);
    }
    while (this._playerTxStates.size > 128) {
      const oldest = this._playerTxStates.keys().next().value;
      this._playerTxStates.delete(oldest);
    }
  }

  _isPlayerTxDelivered(bytes) {
    if (!(bytes instanceof Uint8Array)) return false;
    try {
      const state = this._playerTxStates.get(bytesToHex(blake3(bytes)));
      return !!(state && state.confirmed);
    } catch {
      return false;
    }
  }

  /**
   * Broadcast a signed player transaction envelope to all four miners on first
   * attempt, then only to peers whose ACK has not arrived. Once the local miner
   * accepted it and at least `txAckMinPeers` remote miners acknowledged, later
   * bridge retries are suppressed. ACKs are unsigned delivery hints, so a forged
   * or lost ACK can never bypass node verification; lost ACKs fall back to the
   * same bounded retry schedule.
   */
  _sendPlayerTx(bytes) {
    let envelope;
    try {
      envelope = encodePlayerTxEnvelope(bytes);
    } catch (err) {
      this.errors += 1;
      this.lastError = err && err.message ? err.message : String(err);
      return false;
    }
    const header = parsePlayerTxHeader(bytes);
    let state = null;
    if (header && this.descriptor && this.descriptor.ready && header.sessionIdHex === this.descriptor.sessionIdHex) {
      const key = bytesToHex(blake3(bytes));
      state = this._playerTxStates.get(key);
      if (!state) {
        state = {
          key,
          sessionIdHex: header.sessionIdHex,
          epoch: header.epoch,
          playerId: header.playerId,
          kind: header.kind,
          localAccepted: false,
          ackedMiners: new Set(),
          confirmed: false,
        };
        this._playerTxStates.set(key, state);
        this._prunePlayerTxStates(header.epoch);
      }
      if (state.confirmed) {
        this.playerTxSuppressed += 1;
        return true;
      }
    }
    this.playerTxBroadcasts += 1;
    const targets = this.descriptor && this.descriptor.ready ? this.descriptor.minerPeers : [];
    for (const peerId of targets) {
      if (peerId === this.localPeerId) {
        if (state && state.localAccepted) continue;
        const injected = this._injectPlayerTx(bytes, null);
        if (state && injected && injected.accepted) {
          state.localAccepted = true;
          this.playerTxLocalAccepted += 1;
          this._maybeConfirmPlayerTx(state);
        }
        continue;
      }
      if (state) {
        const miner = this.descriptor.miners.find((m) => m.peerId === peerId);
        if (miner && state.ackedMiners.has(miner.id)) continue;
      }
      this.playerTxNetworkSends += 1;
      try {
        const pending = this.mesh.sendTo(peerId, envelope);
        if (pending === false) {
          this.playerTxSendFailures += 1;
        } else if (pending && typeof pending.catch === 'function') {
          pending.catch(() => { this.playerTxSendFailures += 1; });
        }
      } catch {
        this.playerTxSendFailures += 1;
      }
    }
    return true;
  }

  _onInputEnvelope(payload) {
    const from = payload.from;
    if (!this._matchBridge || !this.descriptor || typeof from !== 'string' || !this.peerIds.includes(from)) {
      this.inputEnvelopesInvalid += 1;
      return;
    }
    const localPlayerId = this.descriptor.playerForPeer(this.localPeerId);
    if (localPlayerId < 0) {
      this.inputEnvelopesInvalid += 1;
      return;
    }
    const opponent = this.descriptor.players[1 - localPlayerId];
    if (!opponent || opponent.peerId !== from) {
      this.inputEnvelopesInvalid += 1;
      return;
    }
    this.inputEnvelopesReceived += 1;
    const accepted = this._matchBridge.receiveInputEnvelope(payload.data, from);
    if (!accepted) {
      this.inputEnvelopesInvalid += 1;
      return;
    }
    if (this.runtime && this.runtime.node) {
      try {
        this._matchBridge.tick(this.runtime.node.now);
      } catch (err) {
        this.errors += 1;
        this.lastError = err && err.message ? err.message : String(err);
      }
    }
  }

  /** Send one signed cross-peer input envelope only to the opponent player peer. */
  _sendInputEnvelope(envelope) {
    if (this.closed || !this.descriptor || !this.descriptor.ready) return false;
    const localPlayerId = this.descriptor.playerForPeer(this.localPeerId);
    if (localPlayerId < 0) return false;
    const opponent = this.descriptor.players[1 - localPlayerId];
    if (!opponent || typeof opponent.peerId !== 'string') return false;
    this.inputEnvelopesSent += 1;
    this.inputEnvelopeNetworkSends += 1;
    try {
      const pending = this.mesh.sendTo(opponent.peerId, envelope);
      if (pending === false) {
        this.inputEnvelopeSendFailures += 1;
        return false;
      }
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => { this.inputEnvelopeSendFailures += 1; });
      }
      return true;
    } catch {
      this.inputEnvelopeSendFailures += 1;
      return false;
    }
  }

  _handleRuntimeTick(t) {
    if (this._userOnTick) {
      try { this._userOnTick(t); } catch { this.callbackErrors += 1; }
    }
    let mustNotify = false;
    if (this._matchBridge) {
      try {
        this._matchBridge.tick(t);
      } catch (err) {
        this.errors += 1;
        this.lastError = err && err.message ? err.message : String(err);
      }
      if (this._matchBridge.finished && !this._matchFinishedNotified) {
        this._matchFinishedNotified = true;
        mustNotify = true;
      }
    }
    // Keep the lobby/party badge in sync with consensus progress (phase,
    // epoch, chain height, Done) without reacting to every unchanged 100ms tick.
    if (this.runtime && this.runtime.node) {
      const n = this.runtime.node;
      const m = this._matchBridge ? this._matchBridge.stats() : null;
      const uiKey = `${n.epoch}:${n.phase}:${n.chain.length}:${n.finished ? 1 : 0}`
        + `:${m ? `${m.finished ? 1 : 0}:${m.errors}:${m.lastError || ''}:${m.txConfirmed}:${m.inputWindows ? m.inputWindows.plannedEpochs : 0}:${m.crossPeerTranscript ? m.crossPeerTranscript.digest || '' : ''}` : ''}`;
      if (uiKey !== this._lastTickUiKey) {
        this._lastTickUiKey = uiKey;
        mustNotify = true;
      }
    }
    if (mustNotify) this._notify();
  }

  settlementPayload() {
    return this._matchBridge ? this._matchBridge.settlementPayload() : null;
  }

  /** Record a real local Pummel turn/render input for upcoming on-chain duel frames. */
  recordPartyInput(input) {
    if (this.closed) return null;
    return this.partyInputFeed.record(input);
  }

  partyInputStats() {
    return this.partyInputFeed.stats();
  }

  /** Per-epoch joint input transcript + digest for cross-end consistency verification. */
  crossInputTranscript() {
    if (!this._matchBridge || typeof this._matchBridge.transcript !== 'function') return null;
    return this._matchBridge.transcript();
  }

  _notify() {
    if (!this.onUpdate || this._initializing) return;
    try {
      this.onUpdate(this);
    } catch {
      this.callbackErrors += 1;
    }
  }

  _teardownRuntime() {
    this._matchBridge = null;
    this._matchFinishedNotified = false;
    this._lastTickUiKey = null;
    this._playerTxStates.clear();
    if (!this.runtime) return;
    const runtime = this.runtime;
    this.runtime = null;
    try { runtime.close(); } catch { this.errors += 1; }
    this.runtimeCloses += 1;
  }

  _handleRuntimeEvent(type, payload) {
    this.events += 1;
    this.lastEvent = {
      type,
      peerId: payload && payload.peerId !== undefined ? payload.peerId : null,
      runtimeAction: payload && payload.runtimeAction ? payload.runtimeAction : null,
    };
    if (this._userOnEvent) {
      try { this._userOnEvent(type, payload); } catch { this.callbackErrors += 1; }
    }
    this._notify();
  }

  /** Reconcile against the room's current peer list; rebuilds only when top-4 miner roster changes. */
  reconcile(peers) {
    if (this.closed) return this.stats();
    const normalized = normalizePeerIds(peers);
    const previousPeers = this.peerIds;
    const peersChanged = normalized.length !== previousPeers.length
      || normalized.some((peerId, i) => peerId !== previousPeers[i]);
    const nextRoster = normalized.length >= ROOM_CHAIN_MINERS
      ? normalized.slice(0, ROOM_CHAIN_MINERS).join('\u0000')
      : '';
    this.peerIds = normalized;
    if (nextRoster === this._rosterKey) {
      if (peersChanged) this._notify();
      return this.stats();
    }
    this._rosterKey = nextRoster;
    this._teardownRuntime();
    this.partyInputFeed.clear();
    this.localMinerId = null;
    this.lastError = null;
    this.lastEvent = null;

    if (nextRoster === '') {
      this.descriptor = null;
      this.state = 'waiting';
      this.reason = `需要 ${ROOM_CHAIN_MINERS} 名在线玩家（当前 ${normalized.length}）`;
      this._notify();
      return this.stats();
    }

    try {
      const descriptor = buildRoomChainSession({ roomId: this.roomId, peerIds: normalized, params: this.params });
      this.descriptor = descriptor;
      this.builds += 1;
      if (this._builtReady) this.rebuilds += 1;
      this._builtReady = true;
      const minerId = descriptor.minerForPeer(this.localPeerId);
      if (minerId < 0) {
        this.state = 'observer';
        this.reason = '本机不在按 peerId 排序的 4 个矿工席位内';
        this._notify();
        return this.stats();
      }
      this.localMinerId = minerId;
      const runtime = new MinerRuntime({
        ...this.runtimeOptions,
        id: minerId,
        genesis: descriptor.genesis,
        keyPair: descriptor.keyPairForMiner(minerId),
        mesh: this.mesh,
        peerIds: Object.fromEntries(descriptor.miners.map((m) => [m.id, m.peerId])),
        localPeerId: this.localPeerId,
        clock: this.clock,
        autoTick: this.autoTick,
        tickIntervalMs: this.tickIntervalMs,
        replayPeerUpOnStart: true,
        transportOptions: {
          reliable: this.reliable,
          ...(this.runtimeOptions.transportOptions || {}),
        },
        nodeOptions: { startBarrier: true, ...(this.runtimeOptions.nodeOptions || {}) },
        onEvent: (type, payload) => this._handleRuntimeEvent(type, payload),
        onTick: (t) => this._handleRuntimeTick(t),
      });
      this.runtime = runtime;
      this.runtimeCreates += 1;
      const localPlayerId = descriptor.playerForPeer(this.localPeerId);
      if (this.autoMatch && localPlayerId >= 0) {
        const matchOptions = this.runtimeOptions.matchOptions && typeof this.runtimeOptions.matchOptions === 'object'
          ? this.runtimeOptions.matchOptions
          : {};
        this._matchBridge = new DuelMatchBridge({
          ...matchOptions,
          descriptor,
          localPeerId: this.localPeerId,
          playerId: localPlayerId,
          node: runtime.node,
          sendTx: (bytes) => this._sendPlayerTx(bytes),
          sendInput: (envelope) => this._sendInputEnvelope(envelope),
          txDelivered: (bytes) => this._isPlayerTxDelivered(bytes),
          partyInputFeed: matchOptions.partyInputFeed || this.partyInputFeed,
          verify: this.runtimeOptions.verify || pureVerifyBytes,
        });
      }
      if (this.autoStart) {
        runtime.start();
        if (this._matchBridge) this._matchBridge.tick(runtime.node.now);
        this.state = 'active';
        this.reason = `矿工 #${minerId} 运行中`;
      } else {
        this.state = 'ready';
        this.reason = '运行时已创建，等待 start()';
      }
    } catch (err) {
      this._teardownRuntime();
      this.descriptor = null;
      this.state = 'error';
      this.errors += 1;
      this.lastError = err && err.message ? err.message : String(err);
      this.reason = '初始化失败：' + this.lastError;
    }
    this._notify();
    return this.stats();
  }

  /** Start a runtime created with autoStart=false. */
  start(now = undefined) {
    if (this.closed) throw new Error('room chain session is closed');
    if (!this.runtime || this.runtime.started) return false;
    this.runtime.start(now);
    if (this._matchBridge) this._matchBridge.tick(this.runtime.node.now);
    this.state = 'active';
    this.reason = `矿工 #${this.localMinerId} 运行中`;
    this._notify();
    return true;
  }

  /** Manually drive one runtime tick (autoTick=false or tests). */
  tick(now = undefined) {
    if (this.closed || !this.runtime || !this.runtime.started) return false;
    this.runtime.tick(now);
    return true;
  }

  close() {
    if (this.closed) return false;
    this.closed = true;
    if (this._meshUnsubscribe) {
      try { this._meshUnsubscribe(); } catch { /* ignore */ }
      this._meshUnsubscribe = null;
    }
    this._teardownRuntime();
    this.descriptor = null;
    this.localMinerId = null;
    this.state = 'closed';
    this.reason = '已停止';
    this._notify();
    return true;
  }

  summary() {
    if (this.state === 'closed') return '⛓ 链演示：已停止';
    if (this.state === 'waiting') {
      return `⛓ 链演示：等待 ${ROOM_CHAIN_MINERS} 名在线玩家（${this.peerIds.length}/${ROOM_CHAIN_MINERS}）`;
    }
    if (this.state === 'observer') return '⛓ 链演示：观察者（4 名矿工已就位）';
    if (this.state === 'error') return `⛓ 链演示异常：${this.lastError || '未知错误'}`;
    if (this.state === 'ready') return `⛓ 链演示：矿工 #${this.localMinerId} 已就绪`;
    if (this.state === 'active' && this.runtime) {
      const node = this.runtime.stats().node || {};
      const phase = node.phaseName || String(node.phase || '同步中');
      const localPlayerId = this.descriptor ? this.descriptor.playerForPeer(this.localPeerId) : -1;
      const seat = localPlayerId >= 0 ? `矿工 #${this.localMinerId}/玩家 #${localPlayerId}` : `矿工 #${this.localMinerId}`;
      const match = this._matchBridge ? this._matchBridge.stats() : null;
      const chainLen = node.chainLen || 0;
      const cross = match && match.crossPeerInputEnabled
        ? ` · 跨端输入 联合${match.crossPeerModes.joint}/空${match.crossPeerModes.empty}/安全${match.crossPeerModes.safe}`
        : '';
      if (match && match.finished) {
        const who = match.winner === 0 || match.winner === 1 ? `玩家 #${match.winner + 1} 获胜` : '平局/无胜者';
        return `⛓ 链演示：${seat} · 对局结束（${who}） · 链高 ${chainLen}${cross}`;
      }
      if (match && match.errors > 0) {
        return `⛓ 链演示：${seat} · 对局异常：${match.lastError || '未知错误'} · 链高 ${chainLen}${cross}`;
      }
      if (match && chainLen > 0) {
        return `⛓ 链演示：${seat} · ${phase} · 对局中 · 链高 ${chainLen}${cross}`;
      }
      return `⛓ 链演示：${seat} · ${phase} · 链高 ${chainLen}${cross}`;
    }
    return '⛓ 链演示：等待初始化';
  }

  stats() {
    const d = this.descriptor;
    return {
      state: this.state,
      reason: this.reason,
      roomId: this.roomId,
      localPeerId: this.localPeerId,
      peerIds: this.peerIds.slice(),
      peerCount: this.peerIds.length,
      requiredPeers: ROOM_CHAIN_MINERS,
      localMinerId: this.localMinerId,
      ready: !!(d && d.ready),
      devOnly: true,
      autoStart: this.autoStart,
      autoTick: this.autoTick,
      tickIntervalMs: this.tickIntervalMs,
      reliable: this.reliable,
      autoMatch: this.autoMatch,
      txAckMinPeers: this.txAckMinPeers,
      localPlayerId: d && d.ready && d.playerForPeer(this.localPeerId) >= 0 ? d.playerForPeer(this.localPeerId) : null,
      playerPeers: d && d.ready ? d.playerPeers.slice() : [],
      sessionIdHex: d && d.ready ? d.sessionIdHex : null,
      genesisHashHex: d && d.ready ? d.genesisHashHex : null,
      miners: d && d.ready ? d.miners.map((m) => ({ ...m, local: m.id === this.localMinerId })) : [],
      playerTx: {
        broadcasts: this.playerTxBroadcasts,
        networkSends: this.playerTxNetworkSends,
        sendFailures: this.playerTxSendFailures,
        suppressed: this.playerTxSuppressed,
        localAccepted: this.playerTxLocalAccepted,
        confirmed: this.playerTxConfirmed,
        acksSent: this.playerTxAcksSent,
        ackSendFailures: this.playerTxAckSendFailures,
        acksReceived: this.playerTxAcksReceived,
        acksInvalid: this.playerTxAcksInvalid,
        acksIgnored: this.playerTxAcksIgnored,
        ackDuplicates: this.playerTxAckDuplicates,
        ackMinPeers: this.txAckMinPeers,
        received: this.playerTxsReceived,
        invalid: this.playerTxsInvalid,
        injected: this.playerTxInjects,
      },
      inputEnvelopes: {
        sent: this.inputEnvelopesSent,
        networkSends: this.inputEnvelopeNetworkSends,
        sendFailures: this.inputEnvelopeSendFailures,
        received: this.inputEnvelopesReceived,
        invalid: this.inputEnvelopesInvalid,
      },
      match: this._matchBridge ? this._matchBridge.stats() : null,
      builds: this.builds,
      rebuilds: this.rebuilds,
      runtimeCreates: this.runtimeCreates,
      runtimeCloses: this.runtimeCloses,
      events: this.events,
      errors: this.errors,
      callbackErrors: this.callbackErrors,
      lastError: this.lastError,
      lastEvent: this.lastEvent ? { ...this.lastEvent } : null,
      runtime: this.runtime ? this.runtime.stats() : null,
    };
  }
}