import { blake3 } from './blake3.js';
import { bytesToHex, utf8 } from './bytes.js';
import { keyPairFromSeed, makeSigner, verifyBytes as pureVerifyBytes } from './keys-pure.js';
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

export const ROOM_CHAIN_MINERS = 4;
export const ROOM_CHAIN_DOMAIN = 'pummel-chain.room.v1';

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
      keyPairForMiner: () => { throw new Error('room chain session is not ready'); },
    };
  }

  const sessionId = roomChainSeed(roomId, 'session').subarray(0, 16);
  const seed = roomChainSeed(roomId, 'seed');
  const dealSeed = roomChainSeed(roomId, 'deal');
  const rulesHash = blake3(utf8('pummel-chain.rules.duel.v1'));
  const playerKeys = [0, 1].map((i) => keyPairFromSeed(roomChainSeed(roomId, `player:${i}`)));
  const minerKeys = minerPeers.map((peerId, i) => keyPairFromSeed(roomChainSeed(roomId, `miner:${i}:${peerId}`)));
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
  }));
  const players = playerKeys.map((kp, id) => ({ id, publicKeyHex: kp.publicKeyHex }));

  return {
    ready: true,
    devOnly: true,
    roomId,
    peerIds: sortedPeers,
    minerPeers,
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
    params = DEFAULT_CHAIN_PARAMS,
    autoStart = true,
    autoTick = false,
    tickIntervalMs = 100,
    reliable = true,
    runtimeOptions = {},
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
    if (!runtimeOptions || typeof runtimeOptions !== 'object' || Array.isArray(runtimeOptions)) {
      throw new TypeError('runtimeOptions must be an object');
    }
    if (typeof clock !== 'function') throw new TypeError('clock must be a function');
    if (onUpdate !== null && typeof onUpdate !== 'function') throw new TypeError('onUpdate must be a function or null');

    this.mesh = mesh;
    this.roomId = roomId;
    this.localPeerId = localPeerId;
    this.params = params;
    this.autoStart = autoStart;
    this.autoTick = autoTick;
    this.tickIntervalMs = tickIntervalMs;
    this.reliable = reliable;
    this.runtimeOptions = runtimeOptions;
    this.clock = clock;
    this.onUpdate = onUpdate;
    this._userOnEvent = typeof runtimeOptions.onEvent === 'function' ? runtimeOptions.onEvent : null;

    this.closed = false;
    this.state = 'idle';
    this.reason = '';
    this.lastError = null;
    this.lastEvent = null;
    this.localMinerId = null;
    this.descriptor = null;
    this.runtime = null;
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

    this.reconcile(peers);
    this._initializing = false;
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
        nodeOptions: { ...(this.runtimeOptions.nodeOptions || {}) },
        onEvent: (type, payload) => this._handleRuntimeEvent(type, payload),
      });
      this.runtime = runtime;
      this.runtimeCreates += 1;
      if (this.autoStart) {
        runtime.start();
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
      return `⛓ 链演示：矿工 #${this.localMinerId} · ${phase} · 链高 ${node.chainLen || 0}`;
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
      sessionIdHex: d && d.ready ? d.sessionIdHex : null,
      genesisHashHex: d && d.ready ? d.genesisHashHex : null,
      miners: d && d.ready ? d.miners.map((m) => ({ ...m, local: m.id === this.localMinerId })) : [],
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