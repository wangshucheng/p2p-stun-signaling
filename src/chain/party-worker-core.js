/**
 * PartyWorkerHost: browser Web Worker-side coordinator for the chain-native party session.
 *
 * Runs entirely without `node:*`, `window` or `document`: owns the miner bus router, the local
 * miner runtimes, the player-side ChainClient + PartyPlayerDriver instances, genesis signing /
 * assembly, block relay, chain sync and settlement request assembly. Talks to the main thread
 * with plain structured-cloneable messages (`postToMain`).
 */
import { bytesToHex, hexToBytes, bytesEqual } from './bytes.js';
import { blake3 } from './blake3.js';
import { MinerBusRouter, isChainEnvelope } from './party-router.js';
import { LocalMinerSet, validateMinerSeedsMap } from './party-miner-host.js';
import { PartyPlayerDriver } from './party-player-driver.js';
import { ChainClient } from './client.js';
import {
  createPartyEngine, createInitialPartyState, serializePartyState, partyStateRoot,
  PARTY_RULES_HASH_BYTES, PARTY_DEFAULTS,
} from './party-engine.js';
import {
  encodePartyBoardPayload, encodePartyMgPayload, PARTY_OP, SHOP_CLOSE_ARG,
} from './party-payload.js';
import {
  encodeGenesis, decodeGenesis, verifyGenesis, encodeGenesisPreimage, signFeeRecord,
  decodeEndBlock, computeRewardsRoot, decodeBlockHeader, headerPreimageFromBytes, assembleGenesisFields, computeProposerRewards,
} from './protocol.js';
import { keyPairFromSeed, signBytes, verifyBytes } from './keys-pure.js';
import { makeCachedVerify } from './verify-cache.js';
import { ITEM_ORDER } from '../shared/items.js';
import { MINIGAMES, PURE_SIMS } from '../shared/minigames/index.js';
import { partyInputMask } from './party-input.js';

const LOCAL_CHAIN_PARAMS = Object.freeze({
  k: 24,
  wcMs: 300,
  wrMs: 300,
  maxView: 3,
  rewardPerEpoch: 0,
  proposeTimeoutMs: 450,
  voteTimeoutMs: 450,
  heartbeatTimeoutMs: 2000,
  commitReveal: true,
  turnBased: false,
  tExecMs: 80,
  marginMs: 30,
});

const SYNC_RESPONSE_MAX_CHARS = 24000;
const SYNC_MAX_RECORDS = 24;
const SYNC_MAX_PULL_ROUNDS = 32;
const SYNC_HEARTBEAT_INTERVAL_MS = 2000;
const DIAG_SNAPSHOT_INTERVAL_MS = 500;
const GENESIS_SIG_RESEND_MS = 500;
const SETTLE_RESEND_MS = 3000;

/** @param {number} n @returns {Uint8Array} */
function randomBytes(n) {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** @param {any} block @returns {{ epoch: number, view: number, headerHex: string, payloadsHex: string[], commitsHex: string[] }} */
function blockToRecord(block) {
  return {
    epoch: block.epoch,
    view: block.view || 0,
    headerHex: typeof block.headerHex === 'string'
      ? block.headerHex
      : bytesToHex(block.headerBytes || block.header || new Uint8Array(0)),
    payloadsHex: (block.payloads || []).map((p) => (typeof p === 'string' ? p : bytesToHex(p))),
    commitsHex: (block.commits || []).map((c) => (typeof c === 'string' ? c : bytesToHex(c || new Uint8Array(0)))),
  };
}

export class PartyWorkerHost {
  /**
   * @param {{
   *   postToMain: (msg: any) => void,
   *   clock?: () => number,
   *   verifyBase?: (pk: Uint8Array, msg: Uint8Array, sig: Uint8Array) => boolean,
   *   autoLoop?: boolean,
   * }} options
   */
  constructor({ postToMain, clock = () => (globalThis.performance ? globalThis.performance.now() : Date.now()), verifyBase = verifyBytes, autoLoop = true }) {
    if (typeof postToMain !== 'function') throw new TypeError('postToMain must be a function');
    if (typeof clock !== 'function') throw new TypeError('clock must be a function');
    this.postToMain = postToMain;
    this.clock = clock;
    this.verify = makeCachedVerify(verifyBase);
    this.router = new MinerBusRouter({ onRemoteSend: (ownerPeerId, envelope) => this._onRemoteSend(ownerPeerId, envelope) });
    this.localMiners = new LocalMinerSet({ router: this.router, verify: this.verify, clock });

    this.sessionKind = 'online';
    this.myPeerId = null;
    this.memberPeerIds = [];
    this.sessionIdHex = null;
    this.bankSessionIdHex = null;
    this._candidateSid = null;
    this.params = null;

    this.expectedGenesisHashHex = null;
    this.genesisHashHex = null;
    this.genesisFields = null;
    this.genesisPreimageHex = null;
    this._genesisPreimage = null;
    this.genesis = null;
    this.genesisBytes = null;

    this.partyEngine = null;
    this.chainClient = null;
    this.players = new Map();
    this.myPids = [];

    this.endpointMap = {};
    this.endpointOwners = {};
    this.offlinePeers = new Set();

    this._announcedStarted = false;
    this._genesisSigMap = new Map();
    this._lastGenesisSigSentAt = 0;
    this._minerKeyMismatchWarned = false;

    this._broadcastedBlockKeys = new Set();
    this._blockKeyOrder = [];
    this._lastBroadcastEndBlockHex = null;
    this.localEndBlockHex = null;
    this.remoteEndBlockHex = null;

    this.mgResult = null;
    this.bankSettled = false;
    this._settleBackoffMs = 2000;
    this.nextSettleRetryAtMs = 0;
    this.settleRequestedAt = 0;

    this.lastConfirmAtMs = 0;
    this._pullRounds = 0;
    this._lastSyncCheckAtMs = null;
    this._remoteTipEpoch = null;
    this._cendTarget = null;
    this._droppedBadSigCount = 0;
    this._unansweredPull = false;
    this._announcedStartedAtMs = null;
    this._dirty = true;
    this._lastUpdateAt = -Infinity;
    this._lastDiagSnapshotAtMs = -Infinity;
    this._destroyed = false;
    this.preparedContinue = null;
    this._timer = null;

    if (autoLoop) {
      this._timer = setInterval(() => this.pump(this.clock()), 20);
      if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    }
  }

  /** @param {any} msg */
  _post(msg) {
    if (this._destroyed) return;
    this.postToMain(msg);
  }

  /** @param {string} text */
  _toast(text) {
    this._post({ t: 'toast', text: String(text) });
  }

  _markDirty() {
    this._dirty = true;
  }

  /** @param {string} ownerPeerId @param {Record<string, any>} envelope */
  _onRemoteSend(ownerPeerId, envelope) {
    if (!ownerPeerId) return;
    this._post({ t: 'sendTo', toPeerId: ownerPeerId, msg: envelope });
  }

  /** @param {any} msg */
  handleMainMessage(msg) {
    if (this._destroyed || !msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case 'init': this._handleInit(msg); break;
      case 'assignMiners': this._handleAssignMiners(msg); break;
      case 'setGenesisContext': this._handleSetGenesisContext(msg); break;
      case 'startWithGenesis': this._handleStartWithGenesis(msg); break;
      case 'startLocal': this._handleStartLocal(msg); break;
      case 'prepareContinue': this._handlePrepareContinue(msg); break;
      case 'switchChain': this._handleSwitchChain(msg); break;
      case 'inChainEnvelope': this._handleInChainEnvelope(msg); break;
      case 'act': this._handleAct(msg); break;
      case 'signFee': this._handleSignFee(msg); break;
      case 'mgInput':
      case 'maskSample': this._handleMaskInput(msg); break;
      case 'requestSync': this._handleRequestSync(msg); break;
      case 'peerLeft': this._handlePeerLeft(msg); break;
      case 'settleResult': this._handleSettleResult(msg); break;
      case 'destroy': this._handleDestroy(); break;
      default: break;
    }
  }

  /** @param {any} msg */
  _handleInit(msg) {
    this.sessionKind = msg.sessionKind === 'local' ? 'local' : 'online';
    this.myPeerId = typeof msg.myPeerId === 'string' ? msg.myPeerId : null;
    this.memberPeerIds = Array.isArray(msg.memberPeerIds) ? msg.memberPeerIds.slice() : [];
    this.params = msg.params && typeof msg.params === 'object' ? msg.params : null;
    this.expectedGenesisHashHex = typeof msg.expectedGenesisHashHex === 'string'
      ? msg.expectedGenesisHashHex.toLowerCase()
      : null;
    this.bankSessionIdHex = typeof msg.bankSessionIdHex === 'string' ? msg.bankSessionIdHex.toLowerCase() : null;
    this.sessionIdHex = this.bankSessionIdHex || null;
    this.router.sessionIdHex = this.sessionIdHex;
    this._minerKeyMismatchWarned = false;
    this.myPids = Array.isArray(msg.myPids)
      ? msg.myPids.map((x) => Number(x)).filter((x) => Number.isInteger(x))
      : [];
    const seeds = msg.myPlayerSeeds && typeof msg.myPlayerSeeds === 'object' ? msg.myPlayerSeeds : {};
    for (const pid of this.myPids) {
      const hex = seeds[pid] !== undefined ? seeds[pid] : seeds[String(pid)];
      if (typeof hex !== 'string') continue;
      const seed = hexToBytes(hex);
      const existing = this.players.get(pid);
      if (existing && bytesEqual(existing.seed, seed)) {
        seed.fill(0);
        continue;
      }
      if (existing && existing.seed instanceof Uint8Array) existing.seed.fill(0);
      this.players.set(pid, { seed, latestMask: 0, driver: null });
    }
    this._markDirty();
  }

  /** @param {any} msg */
  _handleAssignMiners(msg) {
    const slots = Array.isArray(msg.slots) ? msg.slots : [];
    const minerSeeds = msg.minerSeeds && typeof msg.minerSeeds === 'object' && !Array.isArray(msg.minerSeeds)
      ? msg.minerSeeds : null;
    const miners = this.localMiners.assignMiners(slots, { reset: !!msg.reset, minerSeeds });
    this.endpointOwners = { ...(msg.endpointOwners || {}) };
    this.endpointMap = { ...(msg.endpointMap || {}) };
    this.router.setEndpointOwners(this.endpointOwners);
    this._post({ t: 'minerKeys', miners });
  }

  /** @param {any} msg */
  _handleSetGenesisContext(msg) {
    try {
      this._applyGenesisContext({
        genesis: msg.genesis,
        genesisHashHex: msg.genesisHashHex,
        genesisPreimageHex: msg.genesisPreimageHex,
      });
    } catch (err) {
      this._toast(`创世校验失败：${err && err.message ? err.message : err}`);
    }
  }

  /** @param {any} msg */
  _handleStartWithGenesis(msg) {
    try {
      if (typeof msg.genesisHex !== 'string') throw new Error('genesisHex required');
      const gBytes = hexToBytes(msg.genesisHex);
      const g = decodeGenesis(gBytes);
      const vg = verifyGenesis(g, this.verify, 3);
      if (!vg || !vg.ok) throw new Error('genesis signature quorum invalid');
      this._startFromFullGenesis(g, gBytes);
    } catch (err) {
      this._toast(`启动创世失败：${err && err.message ? err.message : err}`);
    }
  }

  /** @param {any} msg */
  _handleStartLocal(msg) {
    try {
      if (this.localMiners.slots.size !== 4) throw new Error('startLocal requires 4 local miner slots');
      const sessionIdBytes = randomBytes(16);
      const sessionIdHex = bytesToHex(sessionIdBytes);
      const seed = typeof msg.seedHex32 === 'string' ? hexToBytes(msg.seedHex32) : randomBytes(32);
      if (seed.length !== 32) throw new Error('seedHex32 must decode to 32 bytes');
      const roster = Array.isArray(msg.roster) ? msg.roster : null;
      const params = { ...LOCAL_CHAIN_PARAMS };
      const ps = createInitialPartyState({
        seed32: seed,
        sessionIdHex,
        roster,
        rules: { settings: msg.settings || {}, maxEpochs: msg.maxEpochs || PARTY_DEFAULTS.maxEpochs },
      });
      const humanCount = roster.filter((r) => !r.isBot).length;
      const players = [];
      for (let pid = 0; pid < humanCount; pid += 1) {
        const slot = this.players.get(pid);
        if (!slot) throw new Error(`missing local player slot ${pid}`);
        const kp = keyPairFromSeed(slot.seed);
        const rec = signFeeRecord({
          sessionId: sessionIdBytes, pubkey: kp.publicKey, playerId: pid, kind: pid === 0 ? 0 : 1, amount: 0, nonce: pid,
        }, (m) => signBytes(slot.seed, m));
        players.push({ pubkey: kp.publicKey, feeRecord: rec });
      }
      const miners = [...this.localMiners.slots.keys()].sort((a, b) => a - b).map((id) => {
        const pkHex = this.localMiners.pubkeys.get(id);
        if (!pkHex) throw new Error(`missing miner pubkey ${id}`);
        return { id, pubkey: hexToBytes(pkHex) };
      });
      const genesisFields = {
        sessionId: sessionIdBytes,
        rulesHash: PARTY_RULES_HASH_BYTES,
        players,
        miners,
        initialStateRoot: partyStateRoot(ps),
        seed,
        params,
        escrowRef: 'local-party:' + sessionIdHex,
        initialState: serializePartyState(ps),
      };
      const preimage = encodeGenesisPreimage(genesisFields);
      const minerSigs = this.localMiners.signGenesisPreimage(preimage)
        .map(({ minerId, sigHex }) => ({ minerId, sig: hexToBytes(sigHex) }));
      const gBytes = encodeGenesis({ ...genesisFields, minerSigs });
      const g = decodeGenesis(gBytes);
      const vg = verifyGenesis(g, this.verify, 3);
      if (!vg || !vg.ok) throw new Error('local genesis verification failed');
      this.sessionKind = 'local';
      this.params = params;
      this._startFromFullGenesis(g, gBytes, { skipContextBroadcast: true });
    } catch (err) {
      this._toast(`本地开局失败：${err && err.message ? err.message : err}`);
    }
  }

  _zeroPreparedContinueSeeds() {
    const prep = this.preparedContinue;
    if (prep && prep.seeds instanceof Map) {
      for (const seed of prep.seeds.values()) {
        if (seed instanceof Uint8Array) seed.fill(0);
      }
      prep.seeds.clear();
    }
    this.preparedContinue = null;
  }

  /** @param {any} msg */
  _handlePrepareContinue(msg) {
    /** @type {Map<number, Uint8Array>} */
    const localSeeds = new Map();
    try {
      const rawSlots = Array.isArray(msg.slots) ? msg.slots : [];
      const slots = rawSlots
        .map((s) => ({ id: Number(s.id), isFallback: !!s.isFallback, endpointKey: s.endpointKey }))
        .filter((s) => Number.isInteger(s.id) && typeof s.endpointKey === 'string')
        .sort((a, b) => a.id - b.id);
      const minerSeeds = validateMinerSeedsMap(msg.minerSeeds, slots) || {};
      /** @type {any[]} */
      const minersPub = [];
      for (const slot of slots) {
        const custom = minerSeeds[slot.id];
        const seed = custom !== undefined ? hexToBytes(custom.toLowerCase()) : randomBytes(32);
        const pubkeyHex = bytesToHex(keyPairFromSeed(seed).publicKey);
        localSeeds.set(slot.id, seed);
        minersPub.push({ id: slot.id, pubkeyHex, endpointKey: slot.endpointKey, isFallback: !!slot.isFallback });
      }
      const nextPrep = {
        sessionIdHex: typeof msg.sessionIdHex === 'string' ? msg.sessionIdHex.toLowerCase() : null,
        slots,
        seeds: localSeeds,
        minersPub,
        endpointOwners: { ...(msg.endpointOwners || {}) },
        endpointMap: { ...(msg.endpointMap || {}) },
      };
      this._zeroPreparedContinueSeeds();
      this.preparedContinue = nextPrep;
      this._post({ t: 'continueMinerKeys', miners: minersPub });
    } catch (err) {
      for (const seed of localSeeds.values()) seed.fill(0);
      this._toast(`续链矿工种子无效：${err && err.message ? err.message : err}`);
    }
  }

  /** @param {any} msg */
  _handleSwitchChain(msg) {
    try {
      this.localMiners.closeAll();
      const prep = this.preparedContinue;
      if (prep && prep.slots.length > 0) {
        const entries = prep.slots.map((slot) => {
          const seed = prep.seeds.get(slot.id);
          const pub = prep.minersPub.find((m) => m.id === slot.id);
          if (!seed || !pub) throw new Error(`prepared miner ${slot.id} incomplete`);
          return { slot, seed, pubkeyHex: pub.pubkeyHex };
        });
        this.localMiners.adoptPreparedMiners(entries);
        this.endpointOwners = { ...prep.endpointOwners };
        this.endpointMap = { ...prep.endpointMap };
      } else {
        this.endpointOwners = { ...(msg.endpointOwners || {}) };
        this.endpointMap = { ...(msg.endpointMap || {}) };
      }
      this.router.setEndpointOwners(this.endpointOwners);
      this.preparedContinue = null;
      if (typeof msg.myPeerId === 'string') this.myPeerId = msg.myPeerId;
      if (Array.isArray(msg.memberPeerIds)) this.memberPeerIds = msg.memberPeerIds.slice();

      this.chainClient = null;
      this.genesis = null;
      this.genesisBytes = null;
      this.genesisFields = null;
      this._genesisPreimage = null;
      this.genesisPreimageHex = null;
      this._genesisSigMap = new Map();
      this._lastGenesisSigSentAt = 0;
      this._minerKeyMismatchWarned = false;
      this._announcedStarted = false;
      this.bankSettled = false;
      this.remoteEndBlockHex = null;
      this.localEndBlockHex = null;
      this._lastBroadcastEndBlockHex = null;
      this.mgResult = null;
      this.settleRequestedAt = 0;
      this.nextSettleRetryAtMs = 0;
      this._settleBackoffMs = 2000;
      this._broadcastedBlockKeys.clear();
      this._blockKeyOrder = [];
      this.partyEngine = null;
      this._candidateSid = null;
      for (const slot of this.players.values()) {
        slot.driver = null;
        slot.latestMask = 0;
      }
      this.sessionIdHex = typeof msg.sessionIdHex === 'string' ? msg.sessionIdHex.toLowerCase() : null;
      this.router.sessionIdHex = this.sessionIdHex;
      this.expectedGenesisHashHex = typeof msg.genesisHashHex === 'string' ? msg.genesisHashHex.toLowerCase() : null;
      this._applyGenesisContext({
        genesis: msg.genesis,
        genesisHashHex: msg.genesisHashHex,
        genesisPreimageHex: msg.genesisPreimageHex,
      });
    } catch (err) {
      this._toast(`续链切换失败：${err && err.message ? err.message : err}`);
    }
  }

  /**
   * Shared by `setGenesisContext` and `switchChain`: validate the JSON genesis, create engine /
   * client / drivers, announce started and (if this page hosts miners) start gsig collection.
   * @param {{ genesis: any, genesisHashHex?: string, genesisPreimageHex?: string }} ctx
   */
  _applyGenesisContext({ genesis, genesisHashHex, genesisPreimageHex }) {
    if (!genesis || typeof genesis !== 'object') throw new Error('genesis required');
    const fields = assembleGenesisFields(genesis);
    const preimage = encodeGenesisPreimage(fields);
    const preHex = bytesToHex(preimage);
    const hashHex = bytesToHex(blake3(preimage));
    if (typeof genesisPreimageHex === 'string' && genesisPreimageHex.toLowerCase() !== preHex) {
      throw new Error('genesis preimage mismatch');
    }
    if (typeof genesisHashHex === 'string' && genesisHashHex.toLowerCase() !== hashHex) {
      throw new Error('genesis hash mismatch');
    }
    const sidHex = bytesToHex(fields.sessionId);
    const engine = createPartyEngine({ sessionId: fields.sessionId });
    const initState = engine.deserializeState(fields.initialState);
    if (!bytesEqual(partyStateRoot(initState), fields.initialStateRoot)) {
      throw new Error('initial state root mismatch');
    }
    this.partyEngine = engine;
    this.genesisFields = fields;
    this._genesisPreimage = preimage;
    this.genesisPreimageHex = preHex;
    this.genesisHashHex = hashHex;
    this.expectedGenesisHashHex = hashHex;
    this.sessionIdHex = sidHex;
    this.bankSessionIdHex = sidHex;
    this._candidateSid = null;
    this.router.sessionIdHex = sidHex;
    this.genesis = null;
    this.genesisBytes = null;
    this.chainClient = null;
    this.mgResult = null;
    this._announcedStarted = false;
    this._genesisSigMap = new Map();
    this._lastGenesisSigSentAt = 0;
    this._minerKeyMismatchWarned = false;
    this._pullRounds = 0;
    this._remoteTipEpoch = null;
    this._unansweredPull = false;
    this._lastBroadcastEndBlockHex = null;
    this.localEndBlockHex = null;
    this.remoteEndBlockHex = null;
    for (const slot of this.players.values()) {
      slot.driver = null;
      slot.latestMask = 0;
    }
    const clientGenesis = { ...fields, minerSigs: [], preimage };
    this._ensureChainClientAndDrivers(clientGenesis);
    this._announceStarted();
    this._requestChainSync();
    if (this.localMiners.slots.size > 0 && !this.localMiners.started) {
      if (this._localMinerKeysMatchGenesis()) {
        this._sendLocalGenesisSigs();
        this._tryAssembleAndStartMiners();
      } else {
        this._warnMinerKeyMismatch();
      }
    }
    this._markDirty();
  }

  _localMinerKeysMatchGenesis() {
    if (this.localMiners.slots.size === 0) return true;
    const list = (this.genesis && Array.isArray(this.genesis.miners) && this.genesis.miners.length > 0)
      ? this.genesis.miners
      : (this.genesisFields && Array.isArray(this.genesisFields.miners) ? this.genesisFields.miners : null);
    if (!list) return false;
    const byId = new Map();
    for (const m of list) {
      if (!m) continue;
      const pkHex = m.pubkey instanceof Uint8Array
        ? bytesToHex(m.pubkey).toLowerCase()
        : (typeof m.pubkeyHex === 'string' ? m.pubkeyHex.toLowerCase() : null);
      byId.set(Number(m.id), pkHex);
    }
    for (const [id, pubHex] of this.localMiners.pubkeys) {
      if (byId.get(Number(id)) !== String(pubHex).toLowerCase()) return false;
    }
    return true;
  }

  _warnMinerKeyMismatch() {
    if (this._minerKeyMismatchWarned) return;
    this._minerKeyMismatchWarned = true;
    this._toast('本页矿工密钥与创世不一致，已保持只读同步（不启动本地矿工；请在原标签页恢复会话）');
  }

  _sendLocalGenesisSigs() {
    if (!this.genesisFields || !this._genesisPreimage) return;
    if (this.localMiners.slots.size === 0) return;
    const sigs = this.localMiners.signGenesisPreimage(this._genesisPreimage);
    const targetSet = new Set();
    for (const owner of Object.values(this.endpointOwners || {})) {
      if (typeof owner === 'string' && owner && owner !== this.myPeerId) targetSet.add(owner);
    }
    const targets = [...targetSet];
    for (const { minerId, sigHex } of sigs) {
      this._genesisSigMap.set(minerId, sigHex);
      if (targets.length > 0) {
        this._post({
          t: 'sendMany',
          toPeerIds: targets,
          msg: { __pc: 1, k: 'gsig', sid: this.sessionIdHex, minerId, sigHex },
        });
      }
    }
    this._lastGenesisSigSentAt = this.clock();
  }

  _tryAssembleAndStartMiners() {
    if (this.localMiners.started || this.localMiners.slots.size === 0) return;
    if (!this.genesisFields || !this._genesisPreimage) return;
    if (this._genesisSigMap.size < 3) return;
    let gBytes;
    let g;
    try {
      const minerSigs = [...this._genesisSigMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([minerId, sigHex]) => ({ minerId, sig: hexToBytes(sigHex) }));
      gBytes = encodeGenesis({ ...this.genesisFields, minerSigs });
      g = decodeGenesis(gBytes);
    } catch (err) {
      this._toast(`创世组装失败：${err && err.message ? err.message : err}`);
      return;
    }
    const vg = verifyGenesis(g, this.verify, 3);
    if (!vg || !vg.ok) return;
    if (bytesToHex(blake3(g.preimage)) !== this.genesisHashHex) return;
    if (!bytesEqual(g.sessionId, this.genesisFields.sessionId)) return;
    this.genesis = g;
    this.genesisBytes = gBytes;
    this._startLocalMiners(g, gBytes);
    this._markDirty();
  }

  /** @param {any} g @param {Uint8Array} gBytes */
  _startLocalMiners(g, gBytes) {
    if (this.localMiners.started || this.localMiners.slots.size === 0) return;
    if (!this.genesis) this.genesis = g;
    if (!this.genesisBytes) this.genesisBytes = gBytes;
    if (!this._localMinerKeysMatchGenesis()) {
      this._warnMinerKeyMismatch();
      return;
    }
    try {
      this.localMiners.startRuntimes(g, gBytes, {
        engineFactory: () => createPartyEngine({ sessionId: g.sessionId }),
        endpointMap: this.endpointMap,
        onBlock: (b) => this._onLocalMinerBlock(b),
        onEndBlock: () => {},
      });
    } catch (err) {
      this._toast(`本地矿工启动失败：${err && err.message ? err.message : err}`);
    }
  }

  /**
   * @param {any} g
   * @param {Uint8Array} gBytes
   * @param {{ skipContextBroadcast?: boolean }} [opts]
   */
  _startFromFullGenesis(g, gBytes, opts = {}) {
    this.genesis = g;
    this.genesisBytes = gBytes;
    // Keep the genesis fields/preimage available even when starting from a full signed genesis
    // (host path), so later gsig re-requests from a reloaded miner can be answered.
    this.genesisFields = {
      sessionId: g.sessionId,
      rulesHash: g.rulesHash,
      players: g.players,
      miners: g.miners,
      initialStateRoot: g.initialStateRoot,
      seed: g.seed,
      params: g.params,
      escrowRef: g.escrowRef,
      initialState: g.initialState,
    };
    this._genesisPreimage = g.preimage;
    this.genesisPreimageHex = bytesToHex(g.preimage);
    this.genesisHashHex = bytesToHex(blake3(g.preimage));
    this.expectedGenesisHashHex = this.genesisHashHex;
    this.sessionIdHex = bytesToHex(g.sessionId);
    this._candidateSid = null;
    this._minerKeyMismatchWarned = false;
    this.router.sessionIdHex = this.sessionIdHex;
    const engineSidHex = this.partyEngine && this.partyEngine.sessionId ? bytesToHex(this.partyEngine.sessionId) : null;
    if (!this.partyEngine || engineSidHex !== this.sessionIdHex) {
      this.partyEngine = createPartyEngine({ sessionId: g.sessionId });
    }
    this._ensureChainClientAndDrivers(g);
    if (this.localMiners.slots.size > 0 && !this.localMiners.started) {
      this._startLocalMiners(g, gBytes);
    }
    this._announceStarted();
    this._markDirty();
  }

  /** @param {any} genesisObj */
  _ensureChainClientAndDrivers(genesisObj) {
    if (!this.chainClient) {
      const minerPubKeys = {};
      for (const m of genesisObj.miners || []) minerPubKeys[m.id] = m.pubkey;
      this.chainClient = new ChainClient({
        genesis: genesisObj,
        verify: this.verify,
        minerPubKeys,
        engine: this.partyEngine,
        onAnomaly: (rec) => this._toast(`链分歧：epoch ${rec && rec.epoch} ${rec && rec.reason ? rec.reason : ''}`),
      });
    }
    for (const pid of this.myPids) {
      const slot = this.players.get(pid);
      if (!slot) continue;
      if (!slot.driver) {
        const ownPid = pid;
        slot.driver = new PartyPlayerDriver({
          pid,
          seed: slot.seed,
          chainClient: this.chainClient,
          buildPayload: (epoch, psBase, d) => this._buildPlayerPayload(epoch, psBase, d),
          sendTx: (bytes, kind, meta) => this._sendPlayerTx(bytes, kind, meta, ownPid),
          params: this.params || {},
        });
      }
      if (typeof slot.driver.reset === 'function') slot.driver.reset();
    }
  }

  _announceStarted() {
    if (this._announcedStarted || !this.chainClient) return;
    this._announcedStarted = true;
    this._announcedStartedAtMs = this.clock();
    this._lastSyncCheckAtMs = this.clock();
    this._pullRounds = 0;
    this._post({
      t: 'genesisStarted',
      sessionIdHex: this.sessionIdHex,
      genesisHashHex: this.genesisHashHex || this.expectedGenesisHashHex || '',
    });
    this._lastUpdateAt = -Infinity;
    this._markDirty();
  }

  /** @param {any} msg */
  _handleInChainEnvelope(msg) {
    const fromPeerId = typeof msg.fromPeerId === 'string' ? msg.fromPeerId : null;
    const data = msg.data;
    if (!isChainEnvelope(data)) return;
    if (typeof data.sid === 'string' && typeof this.sessionIdHex === 'string' && this.sessionIdHex
      && data.sid !== this.sessionIdHex) return;
    switch (data.k) {
      case 'cfrag':
        this.router.deliverRemoteEnvelope(data);
        break;
      case 'ptx':
        if (this.localMiners.slots.size > 0 && typeof data.payloadHex === 'string') {
          try {
            this.localMiners.handleMessageBytes(hexToBytes(data.payloadHex), null);
          } catch { /* malformed payload ignored */ }
        }
        break;
      case 'gsig':
        this._handleGenesisSig(data, fromPeerId);
        break;
      case 'cblock': {
        const ep = this._recordEpoch(data.rec);
        if (ep >= 0 && (this._remoteTipEpoch === null || ep > this._remoteTipEpoch)) this._remoteTipEpoch = ep;
        if (this.chainClient) {
          this._applyClientRecord(data.rec);
        } else {
          if (!this.sessionIdHex && typeof data.sid === 'string') this._candidateSid = data.sid;
          this._requestChainSync(fromPeerId);
        }
        break;
      }
      case 'csyncReq':
        this._handleChainSyncReq(data, fromPeerId);
        break;
      case 'csyncRes':
        this._handleChainSyncRes(data, fromPeerId);
        break;
      case 'cend':
        if (typeof data.endBlockHex === 'string') {
          this.remoteEndBlockHex = data.endBlockHex;
          try {
            const dec = decodeEndBlock(hexToBytes(data.endBlockHex));
            const targetSid = String(this.sessionIdHex || data.sid || '').toLowerCase();
            if (!this._cendTarget || this._cendTarget.sidHex !== targetSid || dec.lastEpoch > this._cendTarget.lastEpoch) {
              this._cendTarget = { sidHex: targetSid, lastEpoch: dec.lastEpoch };
            }
            if (this.chainClient && this.chainClient.confirmedEpoch < dec.lastEpoch) this._requestChainSync(fromPeerId);
          } catch { /* malformed endBlockHex ignored by settle path */ }
          this._maybeRequestSettle();
        }
        break;
      default:
        break;
    }
  }

  /** @param {any} data @param {string|null} [fromPeerId] */
  _handleGenesisSig(data, fromPeerId = null) {
    if (!this.genesisFields || !this._genesisPreimage) return;
    if (!Number.isInteger(data.minerId) || typeof data.sigHex !== 'string') return;
    const miner = (this.genesisFields.miners || []).find((m) => m.id === data.minerId);
    if (!miner) return;
    let sigBytes;
    try {
      sigBytes = hexToBytes(data.sigHex);
    } catch {
      return;
    }
    if (!this.verify(miner.pubkey, this._genesisPreimage, sigBytes)) return;
    if (this.localMiners.slots.size > 0 && !this.localMiners.started && !this._localMinerKeysMatchGenesis()) {
      this._warnMinerKeyMismatch();
      return;
    }
    if (this.localMiners.started) {
      // A peer that reloaded/rejoined has lost its collected genesis signatures and is asking
      // again for quorum signatures so its local miner runtimes can (re)start. Reply once
      // (reply:true stops the two running peers from bouncing signatures back and forth).
      // Without this, a reloaded miner stays a slot without a runtime and the remaining
      // online miners lose 3-of-4 quorum as soon as any other miner tab is backgrounded.
      if (!data.reply && typeof fromPeerId === 'string' && fromPeerId && fromPeerId !== this.myPeerId
        && this.localMiners.slots.size > 0) {
        let sigs = [];
        try { sigs = this.localMiners.signGenesisPreimage(this._genesisPreimage); } catch { sigs = []; }
        for (const { minerId, sigHex } of sigs) {
          this._post({
            t: 'sendTo',
            toPeerId: fromPeerId,
            msg: { __pc: 1, k: 'gsig', sid: this.sessionIdHex, minerId, sigHex, reply: true },
          });
        }
      }
      return;
    }
    this._genesisSigMap.set(data.minerId, bytesToHex(sigBytes));
    this._tryAssembleAndStartMiners();
  }

  /** @param {number} fromEpoch */
  _recordsSince(fromEpoch) {
    /** @type {Map<number, any>} */
    const byEpoch = new Map();
    for (const rec of this.localMiners.bestChainRecords()) {
      if (rec.epoch >= fromEpoch) byEpoch.set(rec.epoch, rec);
    }
    for (const b of (this.chainClient ? this.chainClient.blocks : [])) {
      if (b.epoch >= fromEpoch) byEpoch.set(b.epoch, blockToRecord(b));
    }
    return [...byEpoch.values()].sort((a, b) => a.epoch - b.epoch).slice(0, SYNC_MAX_RECORDS);
  }

  /** @param {any} data @param {string|null} fromPeerId */
  _handleChainSyncReq(data, fromPeerId) {
    if (!fromPeerId || fromPeerId === this.myPeerId) return;
    if (!this.genesisBytes && !this.chainClient) return;
    const rawFrom = data && data.fromEpoch;
    const fromEpoch = Number.isSafeInteger(rawFrom) && rawFrom >= 0 ? rawFrom : 0;
    const genesisHex = this.genesisBytes ? bytesToHex(this.genesisBytes) : null;
    let records = this._recordsSince(fromEpoch);
    const buildMsg = (recs) => {
      const msg = { __pc: 1, k: 'csyncRes', sid: this.sessionIdHex, records: recs };
      if (genesisHex) msg.genesisHex = genesisHex;
      return msg;
    };
    let resMsg = buildMsg(records);
    while (records.length > 0 && JSON.stringify(resMsg).length > SYNC_RESPONSE_MAX_CHARS) {
      records = records.slice(0, Math.floor(records.length / 2));
      resMsg = buildMsg(records);
    }
    this._post({ t: 'sendTo', toPeerId: fromPeerId, msg: resMsg });
  }

  /** @param {any} rec */
  _recordEpoch(rec) {
    if (!rec || typeof rec !== 'object') return -1;
    if (Number.isSafeInteger(rec.epoch) && rec.epoch >= 0) return rec.epoch;
    try {
      const b = rec.headerBytes instanceof Uint8Array
        ? rec.headerBytes : hexToBytes(rec.headerHex || rec.header || '');
      return decodeBlockHeader(b).epoch;
    } catch {
      return -1;
    }
  }

  _decodeVerifiedGenesisHex(genesisHex, { toastOnMismatch = false } = {}) {
    if (typeof genesisHex !== 'string' || !genesisHex) return null;
    let gBytes;
    let g;
    try {
      gBytes = hexToBytes(genesisHex);
      g = decodeGenesis(gBytes);
    } catch {
      return null;
    }
    const vg = verifyGenesis(g, this.verify, 3);
    if (!vg || !vg.ok) return null;
    const hashHex = bytesToHex(blake3(g.preimage));
    const expected = this.expectedGenesisHashHex || this.genesisHashHex || null;
    if (expected && hashHex !== expected) {
      if (toastOnMismatch) this._toast('创世哈希与预期不符');
      return null;
    }
    const sidHex = bytesToHex(g.sessionId);
    if (this.sessionIdHex && this.sessionIdHex !== sidHex) return null;
    return { g, gBytes, hashHex };
  }

  _handleChainSyncRes(data, fromPeerId = null) {
    this._unansweredPull = false;
    const rawRecs = Array.isArray(data.records) ? data.records : [];
    const recs = rawRecs.slice(0, SYNC_MAX_RECORDS);
    let maxRecEpoch = -1;
    for (const rec of recs) {
      const ep = this._recordEpoch(rec);
      if (ep > maxRecEpoch) maxRecEpoch = ep;
    }
    const fromPeer = typeof fromPeerId === 'string' && fromPeerId && fromPeerId !== this.myPeerId ? fromPeerId : null;
    if (!this.chainClient) {
      const decoded = this._decodeVerifiedGenesisHex(data.genesisHex, { toastOnMismatch: true });
      if (!decoded) return;
      if (!this.expectedGenesisHashHex) this.expectedGenesisHashHex = decoded.hashHex;
      this._startFromFullGenesis(decoded.g, decoded.gBytes);
    } else if (typeof data.genesisHex === 'string' && (!this.genesisBytes || (this.localMiners.slots.size > 0 && !this.localMiners.started))) {
      const decoded = this._decodeVerifiedGenesisHex(data.genesisHex);
      if (decoded) {
        if (!this.genesis) this.genesis = decoded.g;
        if (!this.genesisBytes) this.genesisBytes = decoded.gBytes;
        if (this.localMiners.slots.size > 0 && !this.localMiners.started) this._startLocalMiners(decoded.g, decoded.gBytes);
      }
    }
    if (!this.chainClient) return;
    if (maxRecEpoch >= 0 && (this._remoteTipEpoch === null || maxRecEpoch > this._remoteTipEpoch)) this._remoteTipEpoch = maxRecEpoch;
    const beforeEpoch = this.chainClient.confirmedEpoch;
    let sawGap = false;
    for (const rec of recs) {
      if (this._applyClientRecord(rec, false) === 'gap') sawGap = true;
    }
    if (sawGap) {
      if (this._pullRounds < SYNC_MAX_PULL_ROUNDS) {
        this._pullRounds += 1;
        this._requestChainSync(fromPeer);
      }
      return;
    }
    if (this.chainClient.confirmedEpoch > beforeEpoch) this._pullRounds = 0;
    if (recs.length < SYNC_MAX_RECORDS) {
      if (this.chainClient.confirmedEpoch > (this._remoteTipEpoch ?? -1)) {
        this._remoteTipEpoch = this.chainClient.confirmedEpoch;
      }
      return;
    }
    if (this._pullRounds < SYNC_MAX_PULL_ROUNDS) {
      this._pullRounds += 1;
      this._requestChainSync(fromPeer);
    }
  }

  _requestChainSync(fromPeerId = null) {
    const sid = this.sessionIdHex || this._candidateSid || null;
    const fromEpoch = this.chainClient ? this.chainClient.nextEpoch : 0;
    const req = { __pc: 1, k: 'csyncReq', sid, fromEpoch };
    this._unansweredPull = true;
    if (fromPeerId && fromPeerId !== this.myPeerId) {
      this._post({ t: 'sendTo', toPeerId: fromPeerId, msg: req });
    } else {
      const targets = this.memberPeerIds.filter((p) => p && p !== this.myPeerId);
      if (targets.length > 0) this._post({ t: 'sendMany', toPeerIds: targets, msg: req });
    }
    this._markDirty();
  }

  /** @param {any} rec @param {boolean} [requestOnGap] */
  _applyClientRecord(rec, requestOnGap = true) {
    if (!this.chainClient || !rec || typeof rec !== 'object') return false;
    let record;
    try {
      const payloadSrc = Array.isArray(rec.payloadsHex) ? rec.payloadsHex : (Array.isArray(rec.payloads) ? rec.payloads : []);
      const commitsSrc = Array.isArray(rec.commitsHex) ? rec.commitsHex : (Array.isArray(rec.commits) ? rec.commits : null);
      record = {
        view: rec.view || 0,
        headerBytes: hexToBytes(rec.headerHex || rec.header || ''),
        payloads: payloadSrc.map((p) => (p instanceof Uint8Array ? p : hexToBytes(p || ''))),
        commits: commitsSrc ? commitsSrc.map((c) => (c instanceof Uint8Array ? c : hexToBytes(c || ''))) : undefined,
      };
    } catch {
      return false;
    }
    // Party-only ingress hygiene: filter bad-signature candidates at the exact next expected epoch
    // before they reach shared ChainClient mismatch/anomaly counters. Duplicate/gap heights are left
    // to ChainClient's existing cheap checks (no extra signature work on them). Signed divergence
    // (wrong prev/new state root with a valid proposer signature) still goes through ChainClient.
    const cc = this.chainClient;
    let candHdr = null;
    try {
      const decoded = decodeBlockHeader(record.headerBytes);
      if (decoded.epoch === cc.nextEpoch) candHdr = decoded;
    } catch {
      candHdr = null;
    }
    if (candHdr) {
      let sigOk = false;
      try {
        const seated = Array.isArray(cc.minerIds) && cc.minerIds.includes(candHdr.proposerId);
        const pk = seated && cc.minerPubKeys ? cc.minerPubKeys[candHdr.proposerId] : null;
        sigOk = !!(pk && this.verify(pk, headerPreimageFromBytes(record.headerBytes), candHdr.sig));
      } catch {
        sigOk = false;
      }
      if (!sigOk) {
        this._droppedBadSigCount += 1;
        return false;
      }
    }
    let res;
    try {
      res = this.chainClient.applyConfirmedBlock(record);
    } catch {
      return false;
    }
    if (Array.isArray(cc.divergences) && cc.divergences.length > 64) {
      cc.divergences.splice(0, cc.divergences.length - 64);
    }
    if (!res || res.ok === false) {
      if (res && res.gap) {
        if (requestOnGap) this._requestChainSync();
        return 'gap';
      }
      return false;
    }
    if (!res.duplicate && res.block) {
      const block = res.block;
      this.lastConfirmAtMs = this.clock();
      if (Array.isArray(block.mgResults) && block.mgResults.length > 0) {
        const lastMg = block.mgResults[block.mgResults.length - 1];
        this.mgResult = { ...lastMg, epoch: block.epoch };
      }
      for (const slot of this.players.values()) {
        if (slot.driver && typeof slot.driver.notifyConfirmedBlock === 'function') {
          slot.driver.notifyConfirmedBlock(block);
        }
      }
      this._post({ t: 'events', events: Array.isArray(block.events) ? block.events : [] });
      this._lastUpdateAt = -Infinity;
      this._markDirty();
      return true;
    }
    return false;
  }

  /** @param {any} block */
  _onLocalMinerBlock(block) {
    if (!block) return;
    const rec = blockToRecord(block);
    this._applyClientRecord(rec);
    const key = `${block.epoch}:${rec.headerHex.slice(0, 16)}`;
    if (this._broadcastedBlockKeys.has(key)) return;
    this._broadcastedBlockKeys.add(key);
    this._blockKeyOrder.push(key);
    while (this._blockKeyOrder.length > 4096) {
      const old = this._blockKeyOrder.shift();
      if (old) this._broadcastedBlockKeys.delete(old);
    }
    const targets = this.memberPeerIds.filter((p) => p && p !== this.myPeerId);
    if (targets.length > 0) {
      this._post({
        t: 'sendMany',
        toPeerIds: targets,
        msg: { __pc: 1, k: 'cblock', sid: this.sessionIdHex, rec },
      });
    }
  }

  /**
   * @param {Uint8Array} bytes
   * @param {string} kind
   * @param {any} meta
   * @param {number} pid
   */
  _sendPlayerTx(bytes, kind, meta, pid) {
    if (this.localMiners.slots.size > 0) {
      try {
        this.localMiners.handleMessageBytes(bytes, null);
      } catch { /* ignore */ }
    }
    const owners = new Set();
    for (const owner of Object.values(this.endpointOwners || {})) {
      if (typeof owner === 'string' && owner && owner !== this.myPeerId) owners.add(owner);
    }
    if (owners.size > 0) {
      this._post({
        t: 'sendMany',
        toPeerIds: [...owners],
        msg: {
          __pc: 1,
          k: 'ptx',
          sid: this.sessionIdHex,
          payloadHex: bytesToHex(bytes),
          fromPid: pid,
          txKind: kind,
          metaEpoch: meta && meta.epoch !== undefined ? meta.epoch : null,
        },
      });
    }
  }

  /** @param {number} epoch @param {any} psBase @param {any} driver */
  _buildPlayerPayload(epoch, psBase, driver) {
    const core = psBase && psBase.core ? psBase.core : null;
    const mgMode = !!(core && core.phase === 'playing' && core.turn && core.turn.phase === 'minigame');
    const k = this.params && Number.isInteger(this.params.k) ? this.params.k : 4;
    if (mgMode) {
      const slot = this.players.get(driver.pid);
      const fallback = (slot && slot.latestMask) || 0;
      const ring = Array.isArray(driver.maskRing) ? driver.maskRing : [];
      const now = this.clock();
      const masks = [];
      for (let f = 0; f < k; f += 1) {
        const target = now - (k - 1 - f) * (1000 / 60);
        let mask = fallback;
        for (let i = ring.length - 1; i >= 0; i -= 1) {
          if (ring[i].atMs <= target) {
            mask = ring[i].mask;
            break;
          }
        }
        masks.push(mask & 31);
      }
      return { payloadBytes: encodePartyMgPayload(masks, k), takenOps: null };
    }
    const pending = Array.isArray(driver.pendingBoardOps) ? driver.pendingBoardOps : [];
    const taken = pending.slice(0, 4);
    try {
      return { payloadBytes: encodePartyBoardPayload(taken), takenOps: taken };
    } catch {
      return { payloadBytes: encodePartyBoardPayload([]), takenOps: [] };
    }
  }

  /** @param {any} msg */
  _handleAct(msg) {
    const pid = Number(msg.pid);
    const slot = this.players.get(pid);
    if (!slot || !slot.driver || !this.chainClient) return;
    const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
    let opObj = null;
    if (msg.op === 'roll') {
      opObj = { op: PARTY_OP.ROLL, argA: 0, argB: 0 };
    } else if (msg.op === 'useItem') {
      const argA = ITEM_ORDER.indexOf(payload.itemId);
      if (argA < 0) return;
      let argB = 0;
      const ps = this.chainClient.confirmedState;
      if (payload.targetId !== undefined && payload.targetId !== null && ps && ps.core && Array.isArray(ps.core.players)) {
        const idx = ps.core.players.findIndex((p) => p.id === payload.targetId);
        if (idx >= 0) argB = idx;
      }
      opObj = { op: PARTY_OP.USE_ITEM, argA, argB };
    } else if (msg.op === 'shopBuy') {
      const itemId = payload.itemId;
      const argA = (itemId === null || itemId === undefined) ? SHOP_CLOSE_ARG : ITEM_ORDER.indexOf(itemId);
      if (argA !== SHOP_CLOSE_ARG && argA < 0) return;
      opObj = { op: PARTY_OP.SHOP_BUY, argA, argB: 0 };
    } else if (msg.op === 'selfHost') {
      opObj = { op: PARTY_OP.SELF_HOST, argA: 0, argB: 0 };
    }
    if (opObj && msg.op !== 'selfHost') {
      const ps = this.chainClient.confirmedState;
      if (ps && ps.core && ps.core.phase === 'playing' && ps.core.turn && ps.core.turn.phase === 'minigame') return;
    }
    if (opObj) slot.driver.enqueueBoardOps([opObj]);
  }

  /** @param {any} msg */
  _handleSignFee(msg) {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const pid = Number(msg.pid);
    const reply = (ok, extra) => {
      this._post({ t: 'feeSignResult', requestId, pid, ...extra, ok });
    };
    try {
      if (!Number.isInteger(pid) || pid < 0 || !this.myPids.includes(pid)) throw new Error('非本页真人座位，拒绝签费');
      const slot = this.players.get(pid);
      if (!slot || !(slot.seed instanceof Uint8Array) || slot.seed.length !== 32) throw new Error('本页缺少该座位的链签名私钥');
      const sidHex = typeof msg.sessionIdHex === 'string' ? msg.sessionIdHex.toLowerCase() : '';
      const ownSid = (this.sessionIdHex || this.bankSessionIdHex || '').toLowerCase();
      if (!sidHex || sidHex !== ownSid) throw new Error('费用会话 ID 与本机当前会话不一致');
      const entry = msg.entry && typeof msg.entry === 'object' ? msg.entry : {};
      const ctx = msg.context && typeof msg.context === 'object' ? msg.context : {};
      const kp = keyPairFromSeed(slot.seed);
      const pubHex = bytesToHex(kp.publicKey).toLowerCase();
      if (typeof entry.pubkeyHex !== 'string' || entry.pubkeyHex.toLowerCase() !== pubHex) {
        throw new Error('待签公钥与本座位链公钥不一致');
      }
      const expectedKind = pid === 0 ? 0 : 1;
      if (entry.kind !== expectedKind) throw new Error('feeRecord kind 与座位规则不符');
      const feeCreate = BigInt(String(ctx.feeCreate));
      const stake = BigInt(String(ctx.stakePerPlayer));
      if (feeCreate < 0n || stake < 0n) throw new Error('feeCreate/stakePerPlayer 不可为负');
      const expectedAmount = pid === 0 ? feeCreate + stake : stake;
      const amount = BigInt(String(entry.amount));
      if (amount !== expectedAmount) throw new Error('feeRecord amount 与规则金额不符');
      const nonce = Number(entry.nonce);
      if (!Number.isInteger(entry.nonce) || nonce < 0 || nonce > 0xffffffff) throw new Error('feeRecord nonce 非法');
      const nonces = ctx.expectedFeeNonces;
      if (!Array.isArray(nonces) || nonces.length <= pid) {
        throw new Error('缺少服务端期望 feeRecord nonce 列表');
      }
      const expectedNonce = nonces[pid];
      if ((typeof expectedNonce !== 'number' && typeof expectedNonce !== 'string') || String(expectedNonce).trim() === ''
        || Number(expectedNonce) !== nonce) {
        throw new Error('feeRecord nonce 与服务端期望值不符');
      }
      if (typeof ctx.initialStateHex !== 'string' || typeof ctx.initialStateRootHex !== 'string'
        || !/^[0-9a-fA-F]{64}$/.test(ctx.initialStateRootHex)) {
        throw new Error('缺少初始状态承诺参数');
      }
      const engine = createPartyEngine({ sessionId: hexToBytes(sidHex) });
      const st = engine.deserializeState(hexToBytes(ctx.initialStateHex));
      const rootHex = bytesToHex(partyStateRoot(st)).toLowerCase();
      if (rootHex !== ctx.initialStateRootHex.toLowerCase()) throw new Error('本地重算 initialStateRoot 与创世承诺不符');
      if (this.genesisFields && this.genesisFields.initialStateRoot instanceof Uint8Array
        && rootHex !== bytesToHex(this.genesisFields.initialStateRoot).toLowerCase()) {
        throw new Error('initialStateRoot 与本机创世状态承诺不符');
      }
      const rec = signFeeRecord({
        sessionId: hexToBytes(sidHex), pubkey: kp.publicKey, playerId: pid, kind: expectedKind, amount, nonce,
      }, (m) => signBytes(slot.seed, m));
      reply(true, { feeRecordHex: bytesToHex(rec.bytes) });
    } catch (err) {
      reply(false, { error: String(err && err.message ? err.message : err) });
    }
  }

  /** @param {any} msg */
  _handleMaskInput(msg) {
    const pid = Number(msg.pid);
    const slot = this.players.get(pid);
    if (!slot) return;
    let mask = 0;
    if (Number.isInteger(msg.mask) && msg.mask >= 0 && msg.mask <= 31) {
      mask = msg.mask;
    } else if (msg.input && typeof msg.input === 'object') {
      mask = partyInputMask(msg.input) & 31;
    }
    slot.latestMask = mask;
    if (slot.driver) {
      const now = this.clock();
      const rawAt = Number.isFinite(msg.atMs) ? Number(msg.atMs) : now;
      const atMs = Math.max(now - 250, Math.min(now, rawAt));
      slot.driver.pushMaskSample(mask, atMs);
    }
  }

  /** @param {any} msg */
  _handleRequestSync(msg) {
    this._pullRounds = 0;
    this._requestChainSync();
    if (typeof msg.fromPeerId === 'string' && msg.fromPeerId && msg.fromPeerId !== this.myPeerId) {
      this._handleChainSyncReq({ fromEpoch: msg.fromEpoch }, msg.fromPeerId);
    }
  }

  /** @param {any} msg */
  _handlePeerLeft(msg) {
    const peer = typeof msg.peerId === 'string' ? msg.peerId : (typeof msg.fromPeerId === 'string' ? msg.fromPeerId : null);
    if (peer) this.offlinePeers.add(peer);
    this._requestChainSync();
  }

  /** @param {any} msg */
  _handleSettleResult(msg) {
    if (msg.ok) {
      this.bankSettled = true;
      this._settleBackoffMs = 2000;
      this.nextSettleRetryAtMs = 0;
      this._post({ t: 'update', snapshot: this._buildSnapshot() });
      this._lastUpdateAt = this.clock();
      this._dirty = false;
    } else {
      this.nextSettleRetryAtMs = this.clock() + this._settleBackoffMs;
      this._settleBackoffMs = Math.min(15000, this._settleBackoffMs * 2);
      this.settleRequestedAt = 0;
    }
  }

  _handleDestroy() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._destroyed = true;
    try { this.localMiners.closeAll(); } catch { /* ignore */ }
    for (const slot of this.players.values()) {
      if (slot.seed instanceof Uint8Array) slot.seed.fill(0);
      slot.driver = null;
    }
    this.players.clear();
    this.myPids = [];
    this.chainClient = null;
    this.partyEngine = null;
    this.genesis = null;
    this.genesisBytes = null;
    this.genesisFields = null;
    this._genesisPreimage = null;
    this._genesisSigMap.clear();
    this._zeroPreparedContinueSeeds();
    this._broadcastedBlockKeys.clear();
    this._blockKeyOrder = [];
  }

  _maybeRequestSettle() {
    if (this.sessionKind === 'local' || this.bankSettled || !this.chainClient || !this.sessionIdHex) return;
    const endBlockHex = this.localEndBlockHex || this.remoteEndBlockHex;
    if (!endBlockHex) return;
    const now = this.clock();
    if (this.nextSettleRetryAtMs && now < this.nextSettleRetryAtMs) return;
    if (this.settleRequestedAt && now - this.settleRequestedAt < SETTLE_RESEND_MS) return;
    let decoded;
    try {
      decoded = decodeEndBlock(hexToBytes(endBlockHex));
    } catch {
      return;
    }
    if (bytesToHex(decoded.sessionId) !== this.sessionIdHex) return;
    const lastEpoch = decoded.lastEpoch;
    if (this.chainClient.confirmedEpoch < lastEpoch) return;
    if (this.chainClient.blocks.length < lastEpoch + 1) return;
    const blocks = this.chainClient.blocks.slice(0, lastEpoch + 1).map(blockToRecord);
    /** @type {Map<number, number>} */
    const counts = new Map();
    for (const b of this.chainClient.blocks.slice(0, lastEpoch + 1)) {
      const proposerId = b.header && Number.isInteger(b.header.proposerId) ? b.header.proposerId : null;
      if (proposerId === null) return;
      counts.set(proposerId, (counts.get(proposerId) || 0) + 1);
    }
    const rpeRaw = this.params && this.params.rewardPerEpoch !== undefined ? this.params.rewardPerEpoch : 0;
    const rewards = computeProposerRewards(counts, rpeRaw);
    let rootHex;
    try {
      rootHex = bytesToHex(computeRewardsRoot(rewards));
    } catch {
      return;
    }
    if (rootHex !== bytesToHex(decoded.rewardsRoot)) return;
    this.settleRequestedAt = now;
    this._post({
      t: 'settleRequest',
      sessionIdHex: this.sessionIdHex,
      payload: { endBlock: endBlockHex, rewards, blocks },
    });
  }

  _computeRenderView() {
    const cc = this.chainClient;
    if (!cc) {
      return {
        renderCoreState: null, mg: null, isPredicted: false, logicFrame: 0,
        finished: false, resultCode: null, winnerId: null, winnerSeat: 255,
      };
    }
    const engine = this.partyEngine;
    const blocks = cc.blocks || [];
    const lastBlock = blocks.length ? blocks[blocks.length - 1] : null;
    let ps = engine.cloneState(cc.confirmedState);
    let steps = 0;
    const core0 = ps && ps.core ? ps.core : null;
    if (core0 && core0.phase === 'playing' && core0.turn && core0.turn.phase === 'minigame' && ps.mgSim && this.myPids.length > 0) {
      const rawSteps = Math.floor((this.clock() - this.lastConfirmAtMs) / (1000 / 60));
      steps = Math.max(0, Math.min(24, Number.isFinite(rawSteps) ? rawSteps : 0));
      const pid0 = this.myPids[0];
      const slot = this.players.get(pid0);
      const mask = (slot && slot.latestMask) || 0;
      for (let i = 0; i < steps; i += 1) {
        const res = engine.applyFrame(ps, { [pid0]: mask });
        if (!res || !res.applied) break;
        ps = res.state;
      }
    }
    const core = ps && ps.core ? ps.core : null;
    let mg = null;
    if (core && core.phase === 'playing' && core.turn && core.turn.phase === 'minigame' && ps.mgSim) {
      const id = ps.mgSim.id;
      const idx = Number.isInteger(core.minigameIndex) ? core.minigameIndex : 0;
      const rawMeta = MINIGAMES[id] || null;
      // MINIGAMES entries carry a createSim() function for the engine; strip it so snapshots
      // stay structured-cloneable for Worker→main postMessage.
      const meta = rawMeta ? {
        id: rawMeta.id, name: rawMeta.name, icon: rawMeta.icon,
        desc: rawMeta.desc, controls: rawMeta.controls, durationMs: rawMeta.durationMs,
      } : null;
      const pure = PURE_SIMS[id];
      mg = { id, index: idx, meta, snapshot: pure ? pure.getSnapshot(ps.mgSim.state) : null };
    }
    const finished = !!(lastBlock && lastBlock.finished) || !!(core && core.phase === 'finished');
    let resultCode = lastBlock ? lastBlock.resultCode : null;
    if (resultCode === undefined) resultCode = null;
    return {
      renderCoreState: core,
      mg,
      isPredicted: steps > 0,
      logicFrame: ps && Number.isInteger(ps.logicFrame) ? ps.logicFrame : 0,
      finished,
      resultCode,
      winnerId: core && core.winnerId !== undefined ? core.winnerId : null,
      winnerSeat: lastBlock && Number.isInteger(lastBlock.winnerSeat) ? lastBlock.winnerSeat : 255,
    };
  }

  /** @param {{ includeMinerDebug?: boolean }} [opts] */
  _buildSnapshot(opts = {}) {
    const cc = this.chainClient;
    const rv = this._computeRenderView();
    const blocks = cc ? cc.blocks : [];
    const R = cc ? cc.playerCount : 0;
    const counts = new Array(R).fill(0);
    for (const b of blocks) {
      for (let pid = 0; pid < R; pid += 1) {
        if (b.payloads && b.payloads[pid] && b.payloads[pid].length > 0) counts[pid] += 1;
      }
    }
    const recentBlocks = blocks.slice(-32).map((b) => ({
      headerHex: bytesToHex(b.headerBytes),
      payloadsHex: (b.payloads || []).map((p) => bytesToHex(p)),
      commitsHex: (b.commits || []).map((c) => bytesToHex(c)),
    }));
    const lastBlock = blocks.length ? blocks[blocks.length - 1] : null;
    const includeMinerDebug = !opts || opts.includeMinerDebug !== false;
    let minerPhase = null;
    let frozenReason = null;
    let minerDebug = null;
    if (includeMinerDebug) {
      minerDebug = [];
      this._lastDiagSnapshotAtMs = this.clock();
    }
    for (const rt of this.localMiners.runtimes.values()) {
      if (rt && rt.node && rt.node.phase) {
        if (!minerPhase) minerPhase = rt.node.phase;
        if (!frozenReason && rt.node.frozenReason) frozenReason = rt.node.frozenReason;
        if (minerDebug) {
          minerDebug.push({
            id: rt.id, phase: rt.node.phase, view: rt.node.view, epoch: rt.node.epoch,
            chainLen: rt.node.chain.length, lastRejectReason: rt.node.lastRejectReason || null,
            frozenReason: rt.node.frozenReason || null, finished: !!rt.node.finished,
          });
        }
      }
    }
    let phaseLabel = 'preparing';
    if (cc) {
      if (rv.finished) phaseLabel = 'done';
      else if (cc.confirmedEpoch >= 0) phaseLabel = 'playing';
    }
    return {
      renderCoreState: rv.renderCoreState,
      mg: rv.mg,
      mgResult: this.mgResult,
      phaseLabel,
      epoch: cc ? cc.nextEpoch : 0,
      confirmedEpoch: cc ? cc.confirmedEpoch : -1,
      view: lastBlock ? (lastBlock.view || 0) : 0,
      minerPhase,
      frozenReason,
      ...(includeMinerDebug && minerDebug ? { minerDebug } : {}),
      isPredicted: rv.isPredicted,
      confirmedRootHex: cc ? cc.getStateRoot() : null,
      finished: rv.finished,
      resultCode: rv.resultCode,
      winnerId: rv.winnerId,
      winnerSeat: rv.winnerSeat,
      localMinerCount: this.localMiners.slots.size,
      localMinerStarted: !!this.localMiners.started,
      localMinerRuntimeCount: this.localMiners.runtimes.size,
      localIndependentMinerCount: this.localMiners.independentCount,
      localFallbackMinerCount: this.localMiners.fallbackCount,
      anomaly: cc ? !!cc.anomaly : false,
      needsSync: cc ? !!cc.needsSync : false,
      bankSettled: !!this.bankSettled,
      logicFrame: rv.logicFrame,
      confirmedNonEmptyPayloadCounts: counts,
      recentBlocks,
    };
  }

  /** @param {number} [nowMs] */
  pump(nowMs = this.clock()) {
    if (this._destroyed) return;
    this.localMiners.tick(nowMs);
    if (this.chainClient) {
      if (!this.bankSettled) {
        for (const slot of this.players.values()) {
          if (slot.driver && typeof slot.driver.tick === 'function') slot.driver.tick(nowMs);
        }
      }
      const localEnd = this.localMiners.finalEndBlockHex();
      if (localEnd) {
        this.localEndBlockHex = localEnd;
        if (localEnd !== this._lastBroadcastEndBlockHex) {
          this._lastBroadcastEndBlockHex = localEnd;
          const targets = this.memberPeerIds.filter((p) => p && p !== this.myPeerId);
          if (targets.length > 0) {
            this._post({
              t: 'sendMany',
              toPeerIds: targets,
              msg: { __pc: 1, k: 'cend', sid: this.sessionIdHex, endBlockHex: localEnd },
            });
          }
        }
      }
      this._maybeRequestSettle();
      if (this.sessionKind === 'online' && !this.bankSettled) {
        const lastBlock = this.chainClient.blocks.length ? this.chainClient.blocks[this.chainClient.blocks.length - 1] : null;
        const cc = this.chainClient;
        const cendTip = this._cendTarget && this._cendTarget.sidHex === String(this.sessionIdHex || '').toLowerCase()
          ? this._cendTarget.lastEpoch : -1;
        const targetTip = Math.max(Number.isInteger(this._remoteTipEpoch) ? this._remoteTipEpoch : -1, cendTip);
        const behindKnown = targetTip >= 0 && cc.confirmedEpoch < targetTip;
        if (!(lastBlock && lastBlock.finished && !behindKnown)) {
          const lastCheck = this._lastSyncCheckAtMs === null ? -Infinity : this._lastSyncCheckAtMs;
          if (nowMs - lastCheck >= SYNC_HEARTBEAT_INTERVAL_MS) {
            this._lastSyncCheckAtMs = nowMs;
            const minerAhead = this.localMiners.slots.size > 0 && this.localMiners.chainHeight() > cc.confirmedEpoch + 1;
            if (cc.needsSync || behindKnown || minerAhead || this._unansweredPull) {
              this._pullRounds = 0;
              this._requestChainSync();
            }
          }
        }
      }
    }
    if (this.genesisFields && this._genesisPreimage && this.localMiners.slots.size > 0
      && !this.localMiners.started && this.sessionIdHex
      && nowMs - this._lastGenesisSigSentAt >= GENESIS_SIG_RESEND_MS && this._localMinerKeysMatchGenesis()) {
      this._sendLocalGenesisSigs();
    }
    const since = nowMs - this._lastUpdateAt;
    if (this._dirty || since >= 50) {
      const wasDirty = this._dirty;
      this._lastUpdateAt = nowMs;
      this._dirty = false;
      const includeMinerDebug = wasDirty || nowMs - this._lastDiagSnapshotAtMs >= DIAG_SNAPSHOT_INTERVAL_MS;
      this._post({ t: 'update', snapshot: this._buildSnapshot({ includeMinerDebug }) });
    }
  }
}