/**
 * Chain-native Party UI session facade.
 *
 * Owns one dedicated browser Worker (Chain Worker) per session, relays mesh
 * envelopes, prepares/joins a ChainBank party session, feeds local inputs and
 * exposes the same UI surface as LocalSession / OnlineHostSession /
 * OnlineGuestSession (`state`, `mg`, `mgResult`, `controlledIds()`, `act()`,
 * `sendMgInput()`, `on('update'|'toast'|'sfx')`, `replay`, `destroy()`).
 *
 * Pure browser-safe module: chain imports use relative `../../chain/...` specifiers
 * (browser URL `<base>/js/game/` + `../../chain/` = `<base>/chain/` in dev and on static
 * subpaths without needing build-site rewriting; tsc resolves them via rootDirs to
 * `types/chain/*.d.ts`). `/shared/...` imports use root-absolute (build-site rewrites).
 */
import { appendReplayFrame, REPLAY_MAX_FRAMES } from '/shared/replay.js';
import { partyInputMask } from '../../chain/party-input.js';
import { keyPairFromSeed } from '../../chain/keys-pure.js';
import { blake3 } from '../../chain/blake3.js';
import { utf8, bytesToHex, hexToBytes, concatBytes } from '../../chain/bytes.js';
import { decodeBlockHeader } from '../../chain/protocol.js';
import { makeEndpointKey, isChainEnvelope } from '../../chain/party-router.js';
import { ITEM_ORDER } from '/shared/items.js';
import { chainPartyDefaultEnabled } from './chain-party-gate.js';

/** @typedef {{ id: number, ownerPeerId?: string, isFallback?: boolean, endpointKey: string }} MinerSlot */

/** @typedef {{ update: Function[], toast: Function[], sfx: Function[], abort: Function[] }} SessionListeners */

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

const LOCAL_CHAIN_ROOT_KEY = 'pummel_local_chain_root_v1';
const MINER_SEED_STORAGE_PREFIX = 'pummel_miner_seeds_v1:';
const BIND_NUDGE_RETRY_MS = 800;
const BIND_NUDGE_TIMEOUT_MS = 12000;
const MG_INPUT_THROTTLE_MS = 45;

/**
 * Decide whether the default chain-native party flow should be used.
 * `?chain=1` (legacy chain demo) and `?chain=0` (legacy host-authoritative path)
 * both disable it, as does `localStorage.pummel_chain_disabled === '1'`.
 * @param {{ search?: string, storage?: Storage | null }} [opts]
 * @returns {boolean}
 */
export function shouldUseChainParty({ search, storage } = {}) {
  return chainPartyDefaultEnabled({ search, storage });
}

export { chainPartyDefaultEnabled };

/**
 * Derive the per-identity 32-byte Ed25519 chain seed from the login playerSecret.
 * @param {string} playerSecret
 * @returns {Uint8Array}
 */
export function deriveChainSeedFromSecret(playerSecret) {
  return blake3(concatBytes(utf8('pummel-chain.identity.v1\n'), utf8(String(playerSecret))));
}

/** @param {any} timer */
function unrefTimer(timer) {
  try {
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch { /* ignore */ }
  return timer;
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** @param {any} r */
function mgResultKeyOf(r) {
  if (!r || typeof r !== 'object') return '';
  const idx = r.index !== undefined ? r.index : (r.epoch !== undefined ? 'e' + r.epoch : '');
  const ranking = Array.isArray(r.ranking) ? r.ranking.join(',') : '';
  return `${r.id || ''}|${idx}|${ranking}`;
}

/**
 * @typedef {Object} ChainPartySessionOptions
 * @property {'local'|'host'|'guest'} mode
 * @property {any} [mesh]
 * @property {string | null} [myPeerId]
 * @property {any[]} [peers]
 * @property {number} [botCount]
 * @property {any} [localCfg]
 * @property {Record<string, any>} [settings]
 * @property {((scheme: number) => any) | null} [getInput]
 * @property {any} [api]
 * @property {string | null} [playerId]
 * @property {string | null} [playerSecret]
 * @property {string | null} [roomId]
 * @property {string | null} [sessionIdHex]
 * @property {boolean} [autoPrepare]
 * @property {any} [WorkerCtor]
 * @property {Storage | null} [storage]
 * @property {Storage | null} [sessionStorage]
 */

export class ChainPartySession {
  /** @param {ChainPartySessionOptions} [options] */
  constructor({
    mode,
    mesh = null,
    myPeerId = null,
    peers = [],
    botCount = 0,
    localCfg = null,
    settings = {},
    getInput = null,
    api = null,
    playerId = null,
    playerSecret = null,
    roomId = null,
    sessionIdHex = null,
    autoPrepare = true,
    WorkerCtor = null,
    storage = undefined,
    sessionStorage = undefined,
  } = /** @type {any} */ ({})) {
    this.mode = mode === 'local' ? 'local' : (mode === 'host' ? 'host' : 'guest');
    this.sourceMode = this.mode;
    this.isChainNative = true;
    this.myPeerId = typeof myPeerId === 'string' && myPeerId ? myPeerId : null;
    this.currentHostPeerId = this.mode === 'host' ? this.myPeerId : null;
    this._mesh = mesh || null;
    this._peers = Array.isArray(peers) ? peers : [];
    this.botCount = Number.isFinite(Number(botCount)) ? Number(botCount) : 0;
    this.localCfg = localCfg || null;
    const localSettings = localCfg && typeof localCfg === 'object' && localCfg.settings && typeof localCfg.settings === 'object'
      ? localCfg.settings : {};
    const topSettings = settings && typeof settings === 'object' ? settings : {};
    this.settings = { ...(this.mode === 'local' ? localSettings : {}), ...topSettings };
    this.getInput = typeof getInput === 'function' ? getInput : (() => null);
    this.api = api || null;
    this.playerId = typeof playerId === 'string' && playerId ? playerId : null;
    this.playerSecret = typeof playerSecret === 'string' && playerSecret ? playerSecret : null;
    this.roomId = typeof roomId === 'string' && roomId ? roomId : null;
    this.sessionIdHex = typeof sessionIdHex === 'string' && sessionIdHex ? sessionIdHex.toLowerCase() : null;
    this.autoPrepare = autoPrepare !== false;

    if (storage === undefined) {
      try {
        this.storage = typeof localStorage !== 'undefined' ? localStorage : null;
      } catch {
        this.storage = null;
      }
    } else {
      this.storage = storage || null;
    }
    if (sessionStorage !== undefined) {
      this._sessionStorage = sessionStorage || null;
    } else {
      try {
        this._sessionStorage = typeof globalThis.sessionStorage !== 'undefined' ? globalThis.sessionStorage : null;
      } catch {
        this._sessionStorage = null;
      }
    }

    this._destroyed = false;
    /** @type {SessionListeners} */
    this.listeners = { update: [], toast: [], sfx: [], abort: [] };
    /** @type {any} */
    this._snapshot = null;
    /** @type {any[]} */
    this.replay = [];
    this.phaseLabel = this.mode === 'local' ? 'playing' : 'preparing';
    /** @type {{ phaseLabel: string, confirmedEpoch: number, logicFrame: number, independentMiners: number, fallbackMiners: number, totalMiners: number, playerPool: string, bankSettled: boolean, anomaly: boolean, needsSync: boolean, feeSignedCount: number, feeRequiredCount: number, minerKeyCount: number, minerKeyTotal: number, continuing: boolean, stalled: boolean, prepareReason: string | null, settlement: any }} */
    this.chainStatus = {
      phaseLabel: this.phaseLabel,
      confirmedEpoch: -1,
      logicFrame: 0,
      independentMiners: 0,
      fallbackMiners: 0,
      totalMiners: 4,
      playerPool: '0',
      bankSettled: false,
      anomaly: false,
      needsSync: false,
      feeSignedCount: 0,
      feeRequiredCount: 0,
      minerKeyCount: 0,
      minerKeyTotal: 4,
      continuing: false,
      stalled: false,
      prepareReason: null,
      settlement: null,
    };

    /** @type {MinerSlot[]} */
    this.minerSlots = [];
    /** @type {any[]} */
    this.feePlan = [];
    this._plan = null;
    this._rawSession = null;
    this._playerPool = '0';
    this._seatPlayerIds = [];
    this._myPids = [];
    /** @type {number[]} */
    this._myPids = [];
    this._memberPeerIds = [];
    this._localMinerPubkeys = [];
    /** @type {Set<number>} */
    this._reportedMinerIds = new Set();
    /** @type {Set<number>} */
    this._reportedContinueMinerIds = new Set();
    /** @type {Set<string>} */
    this._minerKeyInFlight = new Set();
    this._feeSubmittedPid = null;
    this._feeSubmittingPid = null;
    this._feeSignRequests = new Map();
    this._feeSignSeq = 0;
    this._keyRegistered = false;
    this._keyPromise = null;
    this._myChainSeed = null;
    this._myChainKey = null;
    this._localChainSeeds = null;
    this._localR = 0;
    this._localBotCount = 0;
    this._localTotalN = 0;
    this._mgResultOverride = null;
    this._dismissedMgResultKey = null;
    this._lastReplayEpoch = -1;
    this._lastSyncedEpoch = -1;
    this._lastUploadAtMs = 0;
    this._syncUploadInFlight = null;
    this._prevConfirmedEpochSeen = -1;
    this._lastConfirmedAtMs = 0;
    this._lastContinueAttemptAt = 0;
    this._continuing = false;
    /** @type {any} */
    this._continuePollTimer = null;
    this._continuePollTicks = 0;
    this._continuePollBusy = false;
    this._preparedContinueKey = null;
    this._genesisSentSid = null;
    this._activationPromise = null;
    this._joinPromise = null;
    this._joinTarget = null;
    this._joinedSid = null;
    this._lastMgSentAt = 0;
    this._endpointOwners = {};
    this._endpointMap = {};
    this._bankSettled = false;
    this._lastSnapshotAtMs = 0;
    this.settlementInfo = null;
    this._settledNotice = null;
    this._balanceAtStart = null;
    this._feeFaucetTried = false;
    this._aborted = false;
    this._prepPollInFlight = false;
    /** @type {any} */
    this._mgTimer = null;
    /** @type {any} */
    this._statusTimer = null;
    /** @type {any} */
    this._meshUnsub = null;
    this._WorkerCtor = WorkerCtor;

    /** @type {any} */
    this.worker = null;
    try {
      this.worker = this._WorkerCtor
        ? new this._WorkerCtor()
        : new Worker(new URL('../chain-party-worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = (/** @type {any} */ ev) => {
        const data = ev && ev.data !== undefined ? ev.data : ev;
        this._onWorkerMessage(data);
      };
    } catch (err) {
      this.worker = null;
      this._emit('toast', '无法创建链 Worker：' + (err && err.message ? err.message : err));
      this.phaseLabel = 'error';
    }

    if (this._mesh && typeof this._mesh.subscribe === 'function') {
      this._meshUnsub = this._mesh.subscribe((/** @type {string} */ type, /** @type {any} */ payload) => {
        this._onMeshEvent(type, payload);
      });
    }

    if (this.mode === 'local') {
      this._startLocal();
    } else {
      const statusTimer = setInterval(() => { this._autoContinueTick(); this._pollPreparationProgress(); }, 2000);
      unrefTimer(statusTimer);
      this._statusTimer = statusTimer;
      this._ready = this._bootstrapOnline().catch((err) => {
        if (this._destroyed) return null;
        this._emit('toast', '链对局准备失败：' + (err && err.message ? err.message : err));
        this.phaseLabel = 'error';
        this.chainStatus.phaseLabel = 'error';
        this._emit('update');
        return null;
      });
    }
    if (!this._ready) this._ready = Promise.resolve();
  }

  /** @type {Promise<any>} */
  _ready;

  /** Wait for the initial online bootstrap (request/join) to settle. */
  ready() { return this._ready || Promise.resolve(); }

  /* ------------------------------- public getters ------------------------------- */

  get state() {
    return this._snapshot && this._snapshot.renderCoreState ? this._snapshot.renderCoreState : null;
  }

  get mg() {
    return this._snapshot && this._snapshot.mg ? this._snapshot.mg : null;
  }

  get mgResult() {
    return this._mgResultEffective();
  }

  /* ------------------------------- events ------------------------------- */

  /**
   * @param {'update'|'toast'|'sfx'|'abort'} event
   * @param {Function} fn
   * @returns {() => void}
   */
  on(event, fn) {
    const list = this.listeners[event];
    if (!list || typeof fn !== 'function') return () => {};
    list.push(fn);
    return () => { this.off(event, fn); };
  }

  /** @param {'update'|'toast'|'sfx'|'abort'} event @param {Function} fn */
  off(event, fn) {
    const list = this.listeners[event];
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }

  /** @param {'update'|'toast'|'sfx'|'abort'} event @param {...any} args */
  _emit(event, ...args) {
    const list = this.listeners[event];
    if (!list || list.length === 0) return;
    for (const fn of [...list]) {
      try { fn(...args); } catch (err) { console.error(err); }
    }
  }

  /* ------------------------------- worker IO ------------------------------- */

  /** @param {any} msg */
  _post(msg) {
    if (this._destroyed || !this.worker || typeof this.worker.postMessage !== 'function') return;
    try {
      this.worker.postMessage(msg);
    } catch (err) {
      this._emit('toast', '链 Worker 消息发送失败：' + (err && err.message ? err.message : err));
    }
  }

  /** @param {string} peerId @param {any} msg */
  _meshSendTo(peerId, msg) {
    if (!peerId || !this._mesh || typeof this._mesh.sendTo !== 'function') return;
    try {
      const ret = this._mesh.sendTo(peerId, msg);
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch { /* ignore */ }
  }

  /** @param {any} msg */
  _onWorkerMessage(msg) {
    if (this._destroyed || !msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case 'update': this._handleWorkerUpdate(msg.snapshot || null); break;
      case 'events': this._emit('sfx', Array.isArray(msg.events) ? msg.events : []); break;
      case 'toast': this._emit('toast', String(msg.text || '')); break;
      case 'minerKeys':
        this._localMinerPubkeys = Array.isArray(msg.miners) ? msg.miners : [];
        if (this.mode !== 'local') this._submitMinerKeys(this._localMinerPubkeys, 'initial');
        break;
      case 'continueMinerKeys':
        if (this.mode !== 'local') this._submitMinerKeys(Array.isArray(msg.miners) ? msg.miners : [], 'continue');
        break;
      case 'sendTo':
        if (msg.toPeerId && msg.toPeerId !== this.myPeerId) this._meshSendTo(msg.toPeerId, msg.msg);
        break;
      case 'sendMany': {
        const ids = Array.isArray(msg.toPeerIds) ? msg.toPeerIds : [];
        const seen = new Set();
        for (const pid of ids) {
          if (!pid || typeof pid !== 'string' || pid === this.myPeerId || seen.has(pid)) continue;
          seen.add(pid);
          this._meshSendTo(pid, msg.msg);
        }
        break;
      }
      case 'genesisStarted':
        this.phaseLabel = 'playing';
        this.chainStatus.phaseLabel = 'playing';
        if (!this._lastConfirmedAtMs) this._lastConfirmedAtMs = Date.now();
        this._emit('update');
        break;
      case 'settleRequest': this._handleSettleRequest(msg); break;
      case 'feeSignResult': this._onFeeSignResult(msg); break;
      default: break;
    }
  }

  /** @param {any} snap */
  _handleWorkerUpdate(snap) {
    if (snap && typeof snap === 'object' && snap.minerDebug === undefined && this._snapshot && Array.isArray(this._snapshot.minerDebug)) {
      snap = { ...snap, minerDebug: this._snapshot.minerDebug };
    }
    this._snapshot = snap;
    if (snap && typeof snap === 'object') {
      if (snap.phaseLabel === 'done') this.phaseLabel = 'done';
      else if (this.phaseLabel === 'preparing' && snap.phaseLabel === 'playing') this.phaseLabel = 'playing';
      if (snap.bankSettled) this._bankSettled = true;
      const confirmed = Number.isInteger(snap.confirmedEpoch) ? snap.confirmedEpoch : -1;
      this.chainStatus.confirmedEpoch = confirmed;
      this.chainStatus.logicFrame = Number.isInteger(snap.logicFrame) ? snap.logicFrame : 0;
      this.chainStatus.anomaly = !!snap.anomaly;
      this.chainStatus.needsSync = !!snap.needsSync;
      this.chainStatus.bankSettled = !!this._bankSettled || !!snap.bankSettled;
      this.chainStatus.playerPool = this._playerPool || this.chainStatus.playerPool;
      this.chainStatus.continuing = !!this._continuing;
      this.chainStatus.stalled = this.phaseLabel === 'playing' && !this._bankSettled
        && (snap.needsSync === true || (this._lastConfirmedAtMs > 0 && Date.now() - this._lastConfirmedAtMs >= 8000));
      if (this.minerSlots && this.minerSlots.length > 0) {
        this._updateChainStatusFromSlots();
      } else {
        this.chainStatus.independentMiners = Number.isInteger(snap.localIndependentMinerCount) ? snap.localIndependentMinerCount : 0;
        this.chainStatus.fallbackMiners = Number.isInteger(snap.localFallbackMinerCount) ? snap.localFallbackMinerCount : 0;
      }
      this.chainStatus.phaseLabel = this.phaseLabel;
      if (confirmed >= 0) {
        if (confirmed > this._prevConfirmedEpochSeen) {
          this._prevConfirmedEpochSeen = confirmed;
          this._lastConfirmedAtMs = Date.now();
        }
        if (confirmed > this._lastReplayEpoch && snap.renderCoreState) {
          this._lastReplayEpoch = confirmed;
          appendReplayFrame(this.replay, snap.renderCoreState, 'epoch ' + confirmed, REPLAY_MAX_FRAMES);
        }
        if (this.mode !== 'local' && Array.isArray(snap.recentBlocks) && snap.recentBlocks.length > 0) {
          this._maybeUploadSyncBlocks(snap);
        }
      }
      this._lastSnapshotAtMs = Date.now();
    }
    this._emit('update');
  }

  /** @param {string} sid @param {any} [data] */
  async _applyBankSettled(sid, data = {}) {
    if (this._destroyed || !sid || (this.sessionIdHex && this.sessionIdHex !== sid)) return;
    this._bankSettled = true;
    this.chainStatus.bankSettled = true;
    this.phaseLabel = 'done';
    this.chainStatus.phaseLabel = 'done';
    const noticeData = { ...(data || {}) };
    if (noticeData.poolPayouts === undefined && data && data.settlement && Array.isArray(data.settlement.poolPayouts)) {
      noticeData.poolPayouts = data.settlement.poolPayouts;
    }
    this._settledNotice = { ...(this._settledNotice || {}), ...noticeData };
    this._post({ t: 'settleResult', sessionIdHex: sid, ok: true });
    await this._loadSettlementInfo(sid, this._settledNotice);
    this._emit('update');
  }

  /** @param {any} msg */
  _handleSettleRequest(msg) {
    if (this.mode === 'local' || !this.api || !this.sessionIdHex) return;
    const sid = typeof msg.sessionIdHex === 'string' ? msg.sessionIdHex.toLowerCase() : this.sessionIdHex;
    if (sid !== this.sessionIdHex) return;
    if (this._settleInFlight) return;
    this._settleInFlight = true;
    Promise.resolve()
      .then(() => this.api.request('POST', `/api/chain/bank/session/${encodeURIComponent(sid)}/settle`, { body: msg.payload }))
      .then(async (res) => {
        if (this._destroyed || this.sessionIdHex !== sid) return;
        const settledOnServer = !!(res && ((res.session && res.session.status === 'settled') || res.status === 'settled' || (res.ok === true && res.settlement)));
        if (settledOnServer) {
          const noticeData = res.settlement && typeof res.settlement === 'object' ? { ...res.settlement } : {};
          if (res.ladderRecorded !== undefined) noticeData.ladderRecorded = res.ladderRecorded;
          if (res.ladderSkipped !== undefined) noticeData.ladderSkipped = res.ladderSkipped;
          if (res.result !== undefined && noticeData.result === undefined) noticeData.result = res.result;
          if (res.winnerSeat !== undefined && noticeData.winnerSeat === undefined) noticeData.winnerSeat = res.winnerSeat;
          await this._applyBankSettled(sid, noticeData);
        } else {
          this.phaseLabel = 'settling';
          this.chainStatus.phaseLabel = 'settling';
          this._post({ t: 'settleResult', sessionIdHex: sid, ok: true });
          this._emit('update');
        }
      })
      .catch(() => {
        if (!this._destroyed) this._post({ t: 'settleResult', sessionIdHex: sid, ok: false });
      })
      .finally(() => { this._settleInFlight = false; });
  }

  /* ------------------------------- mesh bridge ------------------------------- */

  /** @param {string} type @param {any} payload */
  _onMeshEvent(type, payload) {
    if (this._destroyed) return;
    if (type === 'message') {
      const p = payload || {};
      const data = p.data;
      if (data && data.k === 'chainBindNudge') {
        this.handleMessage(p.from || null, data);
        return;
      }
      if (isChainEnvelope(data)) {
        this._post({ t: 'inChainEnvelope', fromPeerId: typeof p.from === 'string' ? p.from : '', data });
      }
      return;
    }
    if (type === 'peer-left') {
      const pid = payload && payload.peerId;
      if (pid) this.handlePeerLeft(pid);
    }
  }

  /* ------------------------------- chain keys ------------------------------- */

  /** Build local same-device chain seeds for pids 0..R-1 from pummel_local_chain_root_v1. */
  _buildLocalChainSeeds() {
    let rootHex = null;
    try {
      if (this.storage && typeof this.storage.getItem === 'function') rootHex = this.storage.getItem(LOCAL_CHAIN_ROOT_KEY);
    } catch { rootHex = null; }
    if (typeof rootHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(rootHex)) {
      const raw = new Uint8Array(32);
      const c = globalThis.crypto;
      if (!c || typeof c.getRandomValues !== 'function') throw new Error('crypto.getRandomValues unavailable');
      c.getRandomValues(raw);
      rootHex = bytesToHex(raw);
      try {
        if (this.storage && typeof this.storage.setItem === 'function') this.storage.setItem(LOCAL_CHAIN_ROOT_KEY, rootHex);
      } catch { /* ignore */ }
    }
    const rootBytes = hexToBytes(rootHex.toLowerCase());
    /** @type {Map<number, Uint8Array>} */
    const seeds = new Map();
    for (let pid = 0; pid < this._localR; pid += 1) {
      const seed = blake3(concatBytes(utf8('pummel-chain.local-slot.v1\n'), rootBytes, Uint8Array.of(pid)));
      seeds.set(pid, seed);
    }
    return seeds;
  }

  /**
   * Ensure this page's chain identity public key is bound on the bank.
   * Only the public key / binding promise is cached; the derived seed is zeroized immediately.
   * @returns {Promise<{ publicKeyHex: string } | null>}
   */
  _ensureMyChainKey() {
    if (this.mode === 'local') return Promise.resolve(null);
    if (this._keyPromise) return this._keyPromise;
    this._keyPromise = (async () => {
      if (!this.playerSecret) throw new Error('需要先注册身份（缺少 playerSecret）');
      if (!this.playerId) throw new Error('缺少玩家身份（playerId）');
      const seed = deriveChainSeedFromSecret(this.playerSecret);
      let publicKeyHex = '';
      try {
        publicKeyHex = keyPairFromSeed(seed).publicKeyHex;
      } finally {
        seed.fill(0);
      }
      if (!this._keyRegistered) {
        if (!this.api || typeof this.api.request !== 'function') throw new Error('缺少服务端 API');
        await this.api.request('POST', '/api/chain/bank/register-key', {
          body: {
            playerId: this.playerId,
            playerSecret: this.playerSecret,
            chainPubkey: publicKeyHex,
          },
        });
        this._keyRegistered = true;
      }
      this._myChainPubkeyHex = publicKeyHex;
      return { publicKeyHex };
    })().catch((err) => {
      this._keyPromise = null;
      throw err;
    });
    return this._keyPromise;
  }

  /* ------------------------------- local start ------------------------------- */

  _startLocal() {
    const cfg = this.localCfg && typeof this.localCfg === 'object' ? this.localCfg : {};
    let humans = Array.isArray(cfg.humans) ? cfg.humans.slice(0, 4) : [];
    if (humans.length === 0) humans = ['玩家1'];
    const R = humans.length;
    let bots = Number.isFinite(Number(cfg.bots)) ? Math.max(0, Math.trunc(Number(cfg.bots))) : 0;
    let N = R + bots;
    if (N < 2) { bots += 2 - N; N = 2; }
    if (N > 8) { bots -= N - 8; N = 8; }
    this._localR = R;
    this._localBotCount = bots;
    this._localTotalN = N;

    /** @type {Array<{ id: string, name: string, isBot: boolean }>} */
    const roster = [];
    for (let h = 0; h < R; h += 1) {
      const rawName = humans[h] === undefined || humans[h] === null ? '' : String(humans[h]);
      roster.push({ id: 'h' + (h + 1), name: (rawName || ('玩家' + (h + 1))).slice(0, 24), isBot: false });
    }
    for (let s = R; s < N; s += 1) {
      roster.push({ id: 'bot:' + s, name: '机器人' + (s - R + 1), isBot: true });
    }

    const seeds = this._buildLocalChainSeeds();
    /** @type {Record<string, string>} */
    const myPlayerSeeds = {};
    try {
      for (let pid = 0; pid < R; pid += 1) {
        const seed = seeds.get(pid);
        if (!seed) throw new Error('missing local chain seed for pid ' + pid);
        myPlayerSeeds[String(pid)] = bytesToHex(seed);
      }
    } finally {
      for (const seed of seeds.values()) seed.fill(0);
    }
    this._myPids = [];
    for (let pid = 0; pid < R; pid += 1) this._myPids.push(pid);

    const hostId = this.myPeerId || 'local';
    this._memberPeerIds = this.myPeerId ? [this.myPeerId] : [];
    this._post({
      t: 'init',
      sessionKind: 'local',
      myPids: [...this._myPids],
      myPlayerSeeds,
      memberPeerIds: [...this._memberPeerIds],
      myPeerId: hostId,
      params: { ...LOCAL_CHAIN_PARAMS },
    });

    /** @type {MinerSlot[]} */
    const slots = [];
    /** @type {Record<string, string>} */
    const endpointMap = {};
    /** @type {Record<string, string>} */
    const endpointOwners = {};
    for (let id = 0; id < 4; id += 1) {
      const endpointKey = makeEndpointKey({ ownerPeerId: hostId, hostPeerId: hostId, minerId: id, isFallback: true });
      slots.push({ id, isFallback: true, endpointKey });
      endpointMap[String(id)] = endpointKey;
      endpointOwners[endpointKey] = hostId;
    }
    this.minerSlots = slots;
    this._endpointMap = endpointMap;
    this._endpointOwners = endpointOwners;
    this._updateChainStatusFromSlots();
    this._post({ t: 'assignMiners', slots, endpointMap, endpointOwners });

    const seedBytes = new Uint8Array(32);
    const c = globalThis.crypto;
    if (!c || typeof c.getRandomValues !== 'function') throw new Error('crypto.getRandomValues unavailable');
    c.getRandomValues(seedBytes);
    this._post({
      t: 'startLocal',
      seedHex32: bytesToHex(seedBytes),
      roster,
      settings: { ...this.settings },
    });

    this.phaseLabel = 'playing';
    this.chainStatus.phaseLabel = 'playing';
    this._ensureInputTimer();
  }

  /* ------------------------------- online bootstrap ------------------------------- */

  /** @returns {Promise<any>} */
  _bootstrapOnline() {
    if (this.sessionIdHex) return this._joinExistingSession(this.sessionIdHex);
    if (this.mode === 'host' && this.autoPrepare) return this._startOnlineHostPrepare();
    return Promise.resolve(null);
  }

  /** @param {any} err */
  _errorText(err) {
    return err && err.message ? err.message : String(err);
  }

  _broadcastBindNudge() {
    if (this._mesh && typeof this._mesh.sendBroadcast === 'function') {
      try { this._mesh.sendBroadcast({ k: 'chainBindNudge' }); } catch { /* ignore */ }
    }
  }

  /** @returns {Promise<string | null>} */
  async _lookupActiveSessionId() {
    if (!this.api || !this.roomId) return null;
    try {
      const res = await this.api.request('GET', `/api/chain/bank/active-session?roomId=${encodeURIComponent(this.roomId)}`);
      const s = res && res.session;
      if (s && typeof s.sessionIdHex === 'string' && (s.status === 'pending' || s.status === 'active')) {
        return s.sessionIdHex.toLowerCase();
      }
    } catch { /* ignore */ }
    return null;
  }

  /** @returns {string[]} */
  _buildSeatPlayerIds() {
    const hostPid = this.playerId || '';
    const others = new Set();
    for (const p of this._peers) {
      if (!p || typeof p !== 'object') continue;
      if (p.role === 'spectator') continue;
      if (typeof p.playerId !== 'string' || !p.playerId) continue;
      if (p.playerId === hostPid) continue;
      others.add(p.playerId);
    }
    const sorted = [...others].sort();
    return hostPid ? [hostPid, ...sorted] : sorted;
  }

  /** @returns {Promise<any>} */
  async _startOnlineHostPrepare() {
    if (!this.api || typeof this.api.request !== 'function') throw new Error('缺少服务端 API');
    const existingSid = await this._lookupActiveSessionId();
    if (existingSid) return this._joinExistingSession(existingSid);
    await this._ensureMyChainKey();
    const seatPlayerIds = this._buildSeatPlayerIds();
    const deadline = Date.now() + BIND_NUDGE_TIMEOUT_MS;
    for (;;) {
      if (this._destroyed) return null;
      try {
        const res = await this.api.request('POST', '/api/chain/bank/session/request', {
          body: { seatPlayerIds, botCount: this.botCount, settings: { ...this.settings } },
        });
        if (res && typeof res.sessionIdHex === 'string') {
          return await this._joinExistingSession(res.sessionIdHex);
        }
        throw new Error('session/request 响应缺少 sessionIdHex');
      } catch (err) {
        const code = err && err.code;
        if (code === 'PLAYER_KEY_NOT_BOUND') {
          this._broadcastBindNudge();
          if (Date.now() >= deadline) throw err;
          await sleep(BIND_NUDGE_RETRY_MS);
          continue;
        }
        if (code === 'ROOM_CHAIN_SESSION_ACTIVE') {
          const sid = await this._lookupActiveSessionId();
          if (sid) return this._joinExistingSession(sid);
        }
        throw err;
      }
    }
  }

  /** @returns {string[]} */
  _collectMemberPeerIds() {
    const set = new Set();
    for (const p of this._peers) {
      if (p && typeof p.peerId === 'string' && p.peerId) set.add(p.peerId);
    }
    if (this.myPeerId) set.add(this.myPeerId);
    return [...set];
  }

  /** @param {any} json */
  _absorbSessionJson(json) {
    if (!json || typeof json !== 'object') return;
    if (typeof json.sessionIdHex === 'string' && json.sessionIdHex) this.sessionIdHex = json.sessionIdHex.toLowerCase();
    if (Array.isArray(json.minerSlots)) this.minerSlots = json.minerSlots;
    const plan = json.plan && typeof json.plan === 'object' ? json.plan : null;
    if (plan) {
      this._plan = plan;
      if (Array.isArray(plan.feePlan)) this.feePlan = plan.feePlan;
      if (Array.isArray(plan.seatPlayerIds)) this._seatPlayerIds = plan.seatPlayerIds.slice();
    }
    const sess = json.session && typeof json.session === 'object' ? json.session : null;
    if (sess) this._rawSession = sess;
    if (sess && sess.playerPool !== undefined) {
      this._playerPool = String(sess.playerPool);
    } else if (sess && sess.stakePerPlayer !== undefined && this._seatPlayerIds.length > 0) {
      this._playerPool = String(Number(sess.stakePerPlayer) * this._seatPlayerIds.length);
    }
    this.chainStatus.playerPool = this._playerPool || this.chainStatus.playerPool;
    if (plan) {
      const seatTotal = Array.isArray(plan.seatPlayerIds) ? plan.seatPlayerIds.length
        : (Array.isArray(plan.feePlan) ? plan.feePlan.length : 0);
      if (seatTotal > 0) this.chainStatus.feeRequiredCount = seatTotal;
      if (Array.isArray(plan.feeSubmittedPids)) this.chainStatus.feeSignedCount = plan.feeSubmittedPids.length;
      else if (Array.isArray(plan.feeRecords)) this.chainStatus.feeSignedCount = plan.feeRecords.filter(Boolean).length;
      if (Array.isArray(plan.minerKeySubmittedIds)) this.chainStatus.minerKeyCount = plan.minerKeySubmittedIds.length;
      else if (Array.isArray(plan.pendingMinerIds)) this.chainStatus.minerKeyCount = Math.max(0, 4 - plan.pendingMinerIds.length);
      this.chainStatus.minerKeyTotal = 4;
    }
    this._updateChainStatusFromSlots();
  }

  async _pollPreparationProgress() {
    if (this._destroyed || this.mode === 'local' || !this.api || !this.sessionIdHex) return;
    if (this._bankSettled || this.phaseLabel === 'done' || this.phaseLabel === 'error' || this._prepPollInFlight) return;
    if (this.phaseLabel !== 'preparing' && this.phaseLabel !== 'playing' && this.phaseLabel !== 'settling') return;
    this._prepPollInFlight = true;
    const sid = this.sessionIdHex;
    try {
      const json = await this.api.request('GET', `/api/chain/bank/session/${encodeURIComponent(sid)}`);
      if (this._destroyed || this.sessionIdHex !== sid || !json || typeof json !== 'object') return;
      this._absorbSessionJson(json);
      const status = String(json.status || (json.session && json.session.status) || '');
      if (status === 'settled' && !this._bankSettled) {
        const noticeData = json.settlement && typeof json.settlement === 'object' ? { ...json.settlement } : {};
        if (json.ladderRecorded !== undefined) noticeData.ladderRecorded = json.ladderRecorded;
        if (json.ladderSkipped !== undefined) noticeData.ladderSkipped = json.ladderSkipped;
        await this._applyBankSettled(sid, noticeData);
        return;
      }
      if (status === 'active' && this.phaseLabel === 'preparing') {
        await this._activateJoin();
      } else if (status === 'cancelled' && this.phaseLabel === 'preparing') {
        this._emit('toast', '链对局已取消或过期，积分已按规则退回');
        this.phaseLabel = 'error';
        this.chainStatus.phaseLabel = 'error';
      }
      this._emit('update');
    } catch { /* transient poll failure; retried on next status tick */ } finally {
      this._prepPollInFlight = false;
    }
  }

  _updateChainStatusFromSlots() {
    const slots = Array.isArray(this.minerSlots) ? this.minerSlots : [];
    if (slots.length === 0) return;
    let independent = 0;
    let fallback = 0;
    for (const s of slots) {
      if (!s || typeof s !== 'object') continue;
      if (s.isFallback) fallback += 1;
      else independent += 1;
    }
    this.chainStatus.independentMiners = independent;
    this.chainStatus.fallbackMiners = fallback;
    this.chainStatus.totalMiners = slots.length;
  }

  /** @param {any[]} minerSlots */
  _buildMinerAssignment(minerSlots) {
    /** @type {MinerSlot[]} */
    const localSlots = [];
    /** @type {Record<string, string>} */
    const endpointMap = {};
    /** @type {Record<string, string>} */
    const endpointOwners = {};
    const hostId = this.currentHostPeerId || this.myPeerId || 'local';
    for (const raw of Array.isArray(minerSlots) ? minerSlots : []) {
      if (!raw || typeof raw !== 'object') continue;
      const id = Number(raw.id);
      if (!Number.isInteger(id)) continue;
      const fallback = !!raw.isFallback;
      let endpointKey = typeof raw.endpointKey === 'string' && raw.endpointKey ? raw.endpointKey : '';
      if (!endpointKey) {
        endpointKey = makeEndpointKey({
          ownerPeerId: raw.ownerPeerId,
          minerId: id,
          isFallback: fallback,
          hostPeerId: hostId,
          continuationGen: Number(raw.continuationGen) || 0,
        });
      }
      endpointMap[String(id)] = endpointKey;
      if (typeof raw.ownerPeerId === 'string' && raw.ownerPeerId) endpointOwners[endpointKey] = raw.ownerPeerId;
      if (this.myPeerId && raw.ownerPeerId === this.myPeerId) {
        localSlots.push({ id, isFallback: fallback, endpointKey });
      }
    }
    return { slots: localSlots, endpointMap, endpointOwners };
  }

  _minerSeedStoreKey(sid) {
    return `${MINER_SEED_STORAGE_PREFIX}${String(sid || '').toLowerCase()}:${this.myPeerId || ''}`;
  }

  _continueSeedStoreKey() {
    return `pummel_continue_miner_seeds_v1:${this.myPeerId || ''}`;
  }

  _readMinerSeedMap(raw) {
    try {
      const obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
      return {};
    }
  }

  /**
   * Return { [minerId]: hexSeed } for locally hosted miner slots, reusing this tab's persisted
   * seeds for THIS sessionId first. Continuation pre-registered endpointKeys (stored explicitly by
   * `persistContinuation: true`) may be recovered on a reloaded continued session; fresh initial
   * slots of a different sessionId never reuse an old session's initial miner seed.
   * Seeds only travel main -> Worker and are never sent to HTTP or mesh peers.
   */
  _getOrCreateMinerSeeds(sid, localSlots, { persistContinuation = false } = {}) {
    const out = {};
    const own = (() => {
      try {
        const st = this._sessionStorage;
        if (st && typeof st.getItem === 'function') return this._readMinerSeedMap(st.getItem(this._minerSeedStoreKey(sid)));
      } catch { /* ignore */ }
      return {};
    })();
    const contOwn = (() => {
      try {
        const st = this._sessionStorage;
        if (st && typeof st.getItem === 'function') return this._readMinerSeedMap(st.getItem(this._continueSeedStoreKey()));
      } catch { /* ignore */ }
      return {};
    })();
    const nextMap = { ...own };
    const nextCont = { ...contOwn };
    for (const slot of Array.isArray(localSlots) ? localSlots : []) {
      const id = Number(slot && slot.id);
      const ep = slot && slot.endpointKey;
      if (!Number.isInteger(id) || typeof ep !== 'string' || !ep) continue;
      const validHex = (v) => (typeof v === 'string' && /^[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() : null);
      let hex = validHex(own[ep]) || validHex(contOwn[ep]);
      if (!hex) {
        const raw = new Uint8Array(32);
        globalThis.crypto.getRandomValues(raw);
        hex = bytesToHex(raw);
        raw.fill(0);
      }
      out[String(id)] = hex;
      nextMap[ep] = hex;
      if (persistContinuation) nextCont[ep] = hex;
    }
    try {
      if (this._sessionStorage && typeof this._sessionStorage.setItem === 'function') {
        this._sessionStorage.setItem(this._minerSeedStoreKey(sid), JSON.stringify(nextMap));
        if (persistContinuation) {
          const trimmed = Object.fromEntries(Object.entries(nextCont).slice(-64));
          this._sessionStorage.setItem(this._continueSeedStoreKey(), JSON.stringify(trimmed));
        }
      }
    } catch { /* sessionStorage may be full/disabled: Worker still gets seeds for this page */ }
    return out;
  }

  /**
   * Join an existing chain session (host after request, guest/spectator via notice).
   * @param {string | any | null} [arg]
   * @returns {Promise<any>}
   */
  _joinExistingSession(arg = null) {
    let sid = null;
    if (typeof arg === 'string' && arg) sid = arg.toLowerCase();
    else if (arg && typeof arg === 'object' && typeof arg.sessionIdHex === 'string') sid = arg.sessionIdHex.toLowerCase();
    else if (typeof this.sessionIdHex === 'string' && this.sessionIdHex) sid = this.sessionIdHex;
    if (!sid || !this.api) return Promise.resolve();
    if (this._joinedSid === sid) return Promise.resolve();
    if (this._joinTarget === sid && this._joinPromise) return this._joinPromise;
    this._joinTarget = sid;
    let p;
    p = this._doJoinExistingSession(sid).finally(() => {
      if (this._joinPromise === p) {
        this._joinPromise = null;
        this._joinTarget = null;
      }
    });
    this._joinPromise = p;
    return p;
  }

  /** @param {string} sid */
  async _doJoinExistingSession(sid) {
    if (!this.api) return;
    const json = await this.api.request('GET', `/api/chain/bank/session/${encodeURIComponent(sid)}`);
    if (this._destroyed) return;
    this._absorbSessionJson(json);
    const ownSid = this.sessionIdHex || sid;
    this.sessionIdHex = ownSid;
    await this._ensureMyChainKey();
    if (this._destroyed) return;
    const plan = this._plan || {};
    const seatIds = Array.isArray(plan.seatPlayerIds) ? plan.seatPlayerIds : [];
    const idx = this.playerId ? seatIds.indexOf(this.playerId) : -1;
    const myPids = idx >= 0 ? [idx] : [];
    /** @type {Record<string, string>} */
    const myPlayerSeeds = {};
    if (idx >= 0 && this.playerSecret) {
      const seed = deriveChainSeedFromSecret(this.playerSecret);
      try { myPlayerSeeds[String(idx)] = bytesToHex(seed); } finally { seed.fill(0); }
    }
    this._myPids = myPids;
    this._memberPeerIds = this._collectMemberPeerIds();
    const params = plan.params || json.params || null;
    const expected = typeof json.genesisHashHex === 'string' ? json.genesisHashHex.toLowerCase() : null;
    this._post({
      t: 'init',
      sessionKind: 'online',
      myPids: [...myPids],
      myPlayerSeeds,
      memberPeerIds: [...this._memberPeerIds],
      myPeerId: this.myPeerId,
      params,
      expectedGenesisHashHex: expected,
      bankSessionIdHex: ownSid,
    });
    const assignment = this._buildMinerAssignment(this.minerSlots);
    this._endpointMap = assignment.endpointMap;
    this._endpointOwners = assignment.endpointOwners;
    this._post({
      t: 'assignMiners',
      slots: assignment.slots,
      endpointMap: assignment.endpointMap,
      endpointOwners: assignment.endpointOwners,
      minerSeeds: this._getOrCreateMinerSeeds(ownSid, assignment.slots),
    });
    this._joinedSid = ownSid;
    this._ensureInputTimer();
    await this._submitMyFee(json);
    if (json && json.session && json.session.status === 'active') {
      await this._activateJoin();
    }
  }

  /** @param {any} json */
  async _submitMyFee(json) {
    if (!this.api || this.mode === 'local') return;
    if (!this.sessionIdHex || !this._myPids || this._myPids.length === 0) return;
    const pid = this._myPids[0];
    const plan = (json && json.plan) || this._plan || {};
    const submitted = Array.isArray(plan.feeSubmittedPids) ? plan.feeSubmittedPids.map((x) => Number(x)) : [];
    if (submitted.includes(pid)) return;
    if (this._feeSubmittedPid === pid || this._feeSubmittingPid === pid) return;
    const entry = (Array.isArray(plan.feePlan) ? plan.feePlan : []).find((e) => e && Number(e.pid) === pid);
    if (!entry) {
      this._emit('toast', '链会话费用参数缺失，无法签名');
      return;
    }
    const sid = this.sessionIdHex;
    if (typeof entry.sessionIdHex === 'string' && entry.sessionIdHex.toLowerCase() !== sid) {
      this._emit('toast', '链会话费用记录会话号不一致，已拒绝签名');
      return;
    }
    const sess = (json && json.session) || this._rawSession || {};
    const meta = sess.meta && typeof sess.meta === 'object' ? sess.meta : {};
    const context = {
      feeCreate: sess.feeCreate !== undefined ? String(sess.feeCreate) : String(meta.feeCreate ?? ''),
      stakePerPlayer: sess.stakePerPlayer !== undefined ? String(sess.stakePerPlayer) : String(meta.stakePerPlayer ?? ''),
      expectedFeeNonces: Array.isArray(sess.expectedFeeNonces) ? sess.expectedFeeNonces.slice() : null,
      initialStateHex: plan.initialStateHex || meta.initialStateHex || sess.initialStateHex || null,
      initialStateRootHex: plan.initialStateRootHex || meta.initialStateRootHex || sess.initialStateRoot || null,
    };
    this._feeSubmittingPid = pid;
    try {
      const canProceed = await this._ensureFeeBalanceReady(entry);
      if (!canProceed || this._destroyed) return;
      const feeRecordHex = await this._requestWorkerFeeSign({
        pid,
        sessionIdHex: sid,
        entry: {
          pubkeyHex: typeof entry.pubkeyHex === 'string' ? entry.pubkeyHex.toLowerCase() : '',
          kind: Number(entry.kind), amount: String(entry.amount), nonce: Number(entry.nonce),
        },
        context,
      });
      if (this._destroyed) return;
      const res = await this.api.request('POST', `/api/chain/bank/session/${encodeURIComponent(sid)}/submit-fee`, {
        body: { pid, feeRecordHex },
      });
      this._feeSubmittedPid = pid;
      if (res && res.activated === true) {
        this._activateJoin();
      } else if (res && res.reason) {
        this.chainStatus.prepareReason = String(res.reason);
        if (res.reason === 'INSUFFICIENT_BALANCE') {
          this._emit('toast', '费用已提交但激活未完成：积分不足（INSUFFICIENT_BALANCE），请领取每日水龙头或补充积分');
        }
        this._emit('update');
      }
    } catch (err) {
      if (!this._destroyed) this._emit('toast', '费用签名上报失败：' + this._errorText(err));
    } finally {
      if (this._feeSubmittingPid === pid) this._feeSubmittingPid = null;
    }
  }

  async _ensureFeeBalanceReady(entry) {
    if (!this.api || !this.playerId || !entry || entry.amount === undefined || entry.amount === null) return true;
    let needed;
    try { needed = BigInt(String(entry.amount)); } catch { return true; }
    const readBalance = async () => {
      try {
        const r = await this.api.request('GET', `/api/chain/bank/account?playerId=${encodeURIComponent(this.playerId)}`);
        if (r && r.balance !== undefined && r.balance !== null && /^\d+$/.test(String(r.balance))) return String(r.balance);
      } catch { /* fall through: bank activation remains authoritative */ }
      return null;
    };
    let cur = await readBalance();
    if (cur !== null && this._balanceAtStart === null) this._balanceAtStart = cur;
    if (cur !== null && BigInt(cur) < needed) {
      if (!this._feeFaucetTried) {
        this._feeFaucetTried = true;
        try { await this.api.request('POST', '/api/chain/bank/faucet'); } catch { /* faucet error handled by balance re-check */ }
      }
      cur = await readBalance();
    }
    if (cur !== null && BigInt(cur) < needed) {
      await this._abortPreparation(`积分不足：支付链会话质押/手续费需 ${needed.toString()} 积分，当前 ${cur} 积分（每日水龙头已领取或不足），请补充积分后重试`);
      return false;
    }
    return true;
  }

  async _abortPreparation(reason) {
    if (this._aborted || this._destroyed) return;
    this._aborted = true;
    const text = String(reason || '链对局准备失败');
    this.phaseLabel = 'error';
    this.chainStatus.phaseLabel = 'error';
    this.chainStatus.prepareReason = text;
    if (this.mode === 'host' && this.api && this.sessionIdHex) {
      try {
        await this.api.request('POST', `/api/chain/bank/session/${encodeURIComponent(this.sessionIdHex)}/cancel`, { body: { reason: 'insufficient_balance' } });
      } catch { /* best-effort server pending cancellation */ }
    }
    if (this._destroyed) return;
    this._emit('toast', text);
    this._emit('abort', text);
    this._emit('update');
  }

  _requestWorkerFeeSign(payload) {
    if (this._destroyed) return Promise.reject(new Error('会话已销毁'));
    if (!this.worker || typeof this.worker.postMessage !== 'function') return Promise.reject(new Error('链 Worker 不可用'));
    const requestId = `fee-${++this._feeSignSeq}-${Date.now().toString(36)}`;
    return new Promise((resolve, reject) => {
      const timer = unrefTimer(setTimeout(() => {
        if (this._feeSignRequests.delete(requestId)) reject(new Error('链 Worker 签费超时'));
      }, 15000));
      this._feeSignRequests.set(requestId, { resolve, reject, timer });
      this._post({ t: 'signFee', requestId, ...payload });
    });
  }

  /** @param {any} msg */
  _onFeeSignResult(msg) {
    const id = msg && typeof msg.requestId === 'string' ? msg.requestId : '';
    const pending = id ? this._feeSignRequests.get(id) : null;
    if (!pending) return;
    this._feeSignRequests.delete(id);
    clearTimeout(pending.timer);
    if (msg.ok && typeof msg.feeRecordHex === 'string' && /^[0-9a-fA-F]{218}$/.test(msg.feeRecordHex)) {
      pending.resolve(msg.feeRecordHex.toLowerCase());
    } else {
      pending.reject(new Error(String(msg.error || 'Worker 拒绝签署费用记录')));
    }
  }

  /**
   * @param {any[]} miners
   * @param {'initial'|'continue'} phase
   */
  _submitMinerKeys(miners, phase) {
    if (!this.api || this.mode === 'local') return;
    const sid = this.sessionIdHex;
    if (!sid) return;
    const reported = phase === 'continue' ? this._reportedContinueMinerIds : this._reportedMinerIds;
    for (const m of Array.isArray(miners) ? miners : []) {
      if (!m || typeof m !== 'object') continue;
      const id = Number(m.id);
      if (!Number.isInteger(id) || typeof m.pubkeyHex !== 'string' || !m.pubkeyHex) continue;
      const dedupe = `${phase}:${id}`;
      if (reported.has(id) || this._minerKeyInFlight.has(dedupe)) continue;
      this._minerKeyInFlight.add(dedupe);
      const body = phase === 'continue'
        ? { minerId: id, pubkeyHex: m.pubkeyHex, phase: 'continue' }
        : { minerId: id, pubkeyHex: m.pubkeyHex };
      Promise.resolve()
        .then(() => this.api.request('POST', `/api/chain/bank/session/${encodeURIComponent(sid)}/miner-key`, { body }))
        .then((res) => {
          reported.add(id);
          if (phase === 'initial' && res && res.activated === true) this._activateJoin();
        })
        .catch((err) => {
          this._emit('toast', '矿工公钥上报失败：' + this._errorText(err));
        })
        .finally(() => { this._minerKeyInFlight.delete(dedupe); });
    }
  }

  /** Fetch the active session and hand genesis context to the Worker (idempotent). */
  _activateJoin() {
    if (this._destroyed || this.mode === 'local' || !this.sessionIdHex || !this.api) return Promise.resolve();
    const sid = this.sessionIdHex;
    if (this._genesisSentSid === sid) return Promise.resolve();
    if (this._activationPromise) return this._activationPromise;
    let p;
    p = (async () => {
      try {
        const json = await this.api.request('GET', `/api/chain/bank/session/${encodeURIComponent(sid)}`);
        if (this._destroyed || this.sessionIdHex !== sid) return;
        if (!json || json.status !== 'active' || !json.genesis) return;
        this._absorbSessionJson(json);
        this._post({
          t: 'setGenesisContext',
          genesis: json.genesis,
          genesisHashHex: typeof json.genesisHashHex === 'string' ? json.genesisHashHex.toLowerCase() : null,
          genesisPreimageHex: typeof json.genesisPreimageHex === 'string' ? json.genesisPreimageHex.toLowerCase() : null,
        });
        this._genesisSentSid = sid;
      } catch (err) {
        this._emit('toast', '加入已激活链会话失败：' + this._errorText(err));
      }
    })().finally(() => {
      if (this._activationPromise === p) this._activationPromise = null;
    });
    this._activationPromise = p;
    return p;
  }

  /* ------------------------------- chain-bank notices ------------------------------- */

  /**
   * Public entry for a passively-created session: pull GET /session/:id and join.
   * @param {string} sessionIdHex
   */
  joinFromNotice(sessionIdHex) {
    if (this._destroyed || !sessionIdHex) return Promise.resolve();
    return this._joinExistingSession(String(sessionIdHex));
  }

  /** @param {any} data */
  async handleBankNotice(data) {
    if (this._destroyed || !data || typeof data !== 'object') return;
    if (this.mode === 'local') return;
    const subtype = data.subtype;
    const sid = typeof data.sessionIdHex === 'string' ? data.sessionIdHex.toLowerCase() : '';
    if (!sid) return;
    try {
      if (subtype === 'prepare') {
        if (!this.sessionIdHex) { await this._joinExistingSession(sid); return; }
        if (this.sessionIdHex !== sid && this.phaseLabel === 'preparing') await this._joinExistingSession(sid);
        return;
      }
      if (subtype === 'activated') {
        if (!this.sessionIdHex) { await this._joinExistingSession(sid); return; }
        if (this.sessionIdHex !== sid) {
          if (this.phaseLabel === 'preparing') await this._joinExistingSession(sid);
          return;
        }
        await this._activateJoin();
        return;
      }
      if (subtype === 'continue-prepare') {
        if (this.sessionIdHex !== sid) return;
        await this._onContinuePrepareNotice(sid);
        return;
      }
      if (subtype === 'continued') {
        const oldSid = typeof data.oldSessionIdHex === 'string' ? data.oldSessionIdHex.toLowerCase() : null;
        if (this.sessionIdHex === sid) return;
        const involved = !this.sessionIdHex || (oldSid !== null && oldSid === this.sessionIdHex) || this._continuing === true;
        if (!involved) return;
        await this._onContinuedNotice(sid);
        return;
      }
      if (subtype === 'settled') {
        if (this.sessionIdHex && this.sessionIdHex !== sid) return;
        await this._applyBankSettled(sid, data);
        return;
      }
      if (subtype === 'cancelled' || subtype === 'expired') {
        if (this.sessionIdHex && this.sessionIdHex !== sid) return;
        this._emit('toast', '链对局已取消或过期，积分已按规则退回');
        this.phaseLabel = 'error';
        this.chainStatus.phaseLabel = 'error';
        this._emit('update');
      }
    } catch (err) {
      this._emit('toast', '处理链房间通知失败：' + this._errorText(err));
    }
  }

  async _loadSettlementInfo(sid, notice) {
    const prev = this.settlementInfo || {};
    let json = null;
    let myAcct = null;
    if (this.api && typeof this.api.request === 'function') {
      try { json = await this.api.request('GET', `/api/chain/bank/session/${encodeURIComponent(sid)}`); } catch { json = null; }
      if (this._destroyed || this.sessionIdHex !== sid) return;
      try { myAcct = await this.api.request('GET', '/api/chain/bank/my-account'); } catch { myAcct = null; }
    }
    const sess = (json && json.session) || this._rawSession || {};
    const stl = (json && json.settlement) || {};
    const plan = (json && json.plan) || this._plan || {};
    const result = Number(notice && notice.result !== undefined ? notice.result
      : (stl.result !== undefined ? stl.result : (sess.result !== undefined ? sess.result : (prev.result ?? 0))));
    const winnerSeat = notice && notice.winnerSeat !== undefined && notice.winnerSeat !== null ? Number(notice.winnerSeat)
      : (stl.winnerSeat !== undefined && stl.winnerSeat !== null ? Number(stl.winnerSeat) : (prev.winnerSeat ?? null));
    const noticePool = notice && Array.isArray(notice.poolPayouts) && notice.poolPayouts.length > 0 ? notice.poolPayouts : null;
    const poolPayouts = noticePool || (Array.isArray(stl.poolPayouts) && stl.poolPayouts.length ? stl.poolPayouts
      : (Array.isArray(sess.poolPayouts) && sess.poolPayouts.length ? sess.poolPayouts : (prev.poolPayouts || [])));
    const seatPks = Array.isArray(sess.seatPubkeys) && sess.seatPubkeys.length ? sess.seatPubkeys
      : (sess.meta && Array.isArray(sess.meta.seatPubkeys) ? sess.meta.seatPubkeys : []);
    const seatPlayerIds = Array.isArray(plan.seatPlayerIds) && plan.seatPlayerIds.length ? plan.seatPlayerIds : this._seatPlayerIds;
    const roster = Array.isArray(plan.roster) && plan.roster.length ? plan.roster
      : (sess.meta && Array.isArray(sess.meta.roster) ? sess.meta.roster : []);
    const feePlan = Array.isArray(plan.feePlan) ? plan.feePlan : [];
    const R = seatPlayerIds.length || feePlan.length || (prev.humanPayouts ? prev.humanPayouts.length : 0);
    const humanPayouts = [];
    for (let seat = 0; seat < R; seat += 1) {
      const pk = seatPks[seat] || (feePlan[seat] && feePlan[seat].pubkeyHex) || null;
      const hit = pk ? poolPayouts.find((x) => x && x.pubkey && String(x.pubkey).toLowerCase() === String(pk).toLowerCase()) : null;
      humanPayouts.push({
        seat,
        name: roster[seat] && roster[seat].name ? String(roster[seat].name) : `玩家${seat + 1}`,
        pubkey: pk,
        amount: hit ? String(hit.amount) : '0',
      });
    }
    const credits = Array.isArray(stl.credits) ? stl.credits : (Array.isArray(prev.minerRewards) ? prev.minerRewards : []);
    const isFreeze = result === 1;
    const minerRewards = credits.map((c, i) => ({
      minerId: Number.isInteger(Number(c.minerId)) ? Number(c.minerId) : i,
      epochs: c.epochs !== undefined ? Number(c.epochs) : 0,
      amount: isFreeze ? '0' : String(c.amount !== undefined ? c.amount : '0'),
    }));
    const platformFee = stl.platformFee !== undefined && stl.platformFee !== null ? String(stl.platformFee)
      : (sess.feeCreate !== undefined && sess.feeCreate !== null ? String(sess.feeCreate) : String(prev.platformFee ?? '0'));
    const noticeLad = notice && typeof notice.ladderRecorded === 'boolean' ? notice.ladderRecorded : undefined;
    const jsonLad = json && typeof json.ladderRecorded === 'boolean' ? json.ladderRecorded
      : (stl && typeof stl.ladderRecorded === 'boolean' ? stl.ladderRecorded : undefined);
    const ladderRecorded = noticeLad !== undefined ? noticeLad
      : (jsonLad !== undefined ? jsonLad : prev.ladderRecorded === true);
    const noticeSkip = notice && notice.ladderSkipped !== undefined ? notice.ladderSkipped : undefined;
    const jsonSkip = json && json.ladderSkipped !== undefined ? json.ladderSkipped
      : (stl && stl.ladderSkipped !== undefined ? stl.ladderSkipped : undefined);
    const ladderSkipped = noticeSkip !== undefined && noticeSkip !== null ? String(noticeSkip)
      : (jsonSkip !== undefined && jsonSkip !== null ? String(jsonSkip) : (prev.ladderSkipped !== undefined ? prev.ladderSkipped : null));
    const balanceBefore = this._balanceAtStart !== null ? String(this._balanceAtStart) : (prev.balanceBefore ?? null);
    const balanceAfter = myAcct && myAcct.balance !== undefined && myAcct.balance !== null ? String(myAcct.balance) : (prev.balanceAfter ?? null);
    let balanceDelta = null;
    if (balanceBefore !== null && balanceAfter !== null) {
      try { balanceDelta = (BigInt(balanceAfter) - BigInt(balanceBefore)).toString(); } catch { balanceDelta = null; }
    }
    this.settlementInfo = {
      result, winnerSeat, poolPayouts: poolPayouts.map((p) => ({ pubkey: p.pubkey, amount: String(p.amount) })),
      humanPayouts, minerRewards, platformFee, ladderRecorded, ladderSkipped, balanceBefore, balanceAfter, balanceDelta,
    };
    this.chainStatus.settlement = this.settlementInfo;
  }

  /** @param {string} sid */
  async _onContinuePrepareNotice(sid) {
    if (!this.api) return;
    const json = await this.api.request('GET', `/api/chain/bank/session/${encodeURIComponent(sid)}`);
    if (this._destroyed || this.sessionIdHex !== sid) return;
    const summary = json && json.continuePlanSummary;
    if (!summary || !Array.isArray(summary.minerSlots)) return;
    this._handleContinuePrepareData(summary.minerSlots);
    if (this._continuing || (this.myPeerId && this.currentHostPeerId === this.myPeerId)) {
      this._continuing = true;
      this._startContinuePolling();
    }
  }

  /**
   * @param {any[]} minerSlots
   */
  _handleContinuePrepareData(minerSlots) {
    if (!Array.isArray(minerSlots) || minerSlots.length === 0) return;
    const key = minerSlots
      .map((s) => (s ? `${s.id}:${s.endpointKey}:${s.ownerPeerId}` : ''))
      .join('|');
    if (this._preparedContinueKey === key) return;
    this._preparedContinueKey = key;
    const assignment = this._buildMinerAssignment(minerSlots);
    const localSlots = assignment.slots;
    this._post({
      t: 'prepareContinue',
      sessionIdHex: this.sessionIdHex,
      slots: localSlots,
      endpointOwners: assignment.endpointOwners,
      endpointMap: assignment.endpointMap,
      minerSeeds: this._getOrCreateMinerSeeds(this.sessionIdHex, localSlots, { persistContinuation: true }),
    });
  }

  _startContinuePolling() {
    if (this._continuePollTimer) return;
    this._continuePollTicks = 0;
    this._continuePollTimer = unrefTimer(setInterval(() => { this._continuePollTick(); }, 1000));
    this._continuePollTick();
  }

  _stopContinuePolling() {
    if (this._continuePollTimer) {
      clearInterval(this._continuePollTimer);
      this._continuePollTimer = null;
    }
    this._continuePollTicks = 0;
  }

  async _continuePollTick() {
    if (this._destroyed || !this.api || !this.sessionIdHex) { this._stopContinuePolling(); return; }
    if (this._continuePollBusy) return;
    if (!this.currentHostPeerId || this.currentHostPeerId !== this.myPeerId) return;
    this._continuePollBusy = true;
    try {
      const sid = this.sessionIdHex;
      const json = await this.api.request('GET', `/api/chain/bank/session/${encodeURIComponent(sid)}`);
      if (this._destroyed || this.sessionIdHex !== sid) { this._stopContinuePolling(); return; }
      if (json && json.session && json.session.continuedToSessionId) { this._stopContinuePolling(); return; }
      const summary = json && json.continuePlanSummary;
      if (summary && Array.isArray(summary.missingMinerIds) && summary.missingMinerIds.length === 0) {
        this._stopContinuePolling();
        const res = await this.api.request('POST', `/api/chain/bank/session/${encodeURIComponent(sid)}/continue`, { body: {} });
        if (res && typeof res.sessionIdHex === 'string') {
          await this._switchToContinuedJson(res, res.sessionIdHex);
          this._continuing = false;
        }
        return;
      }
      this._continuePollTicks += 1;
      if (this._continuePollTicks > 30) {
        this._stopContinuePolling();
        this._continuing = false;
        this._emit('toast', '续链超时：未能在 30 秒内凑齐新矿工公钥');
      }
    } catch {
      this._continuePollTicks += 1;
      if (this._continuePollTicks > 30) {
        this._stopContinuePolling();
        this._continuing = false;
        this._emit('toast', '续链超时：未能在 30 秒内凑齐新矿工公钥');
      }
    } finally {
      this._continuePollBusy = false;
    }
  }

  /** @param {string} newSid */
  async _onContinuedNotice(newSid) {
    if (!this.api) return;
    if (this.phaseLabel === 'preparing' && !this.sessionIdHex) {
      await this._joinExistingSession(newSid);
      return;
    }
    const json = await this.api.request('GET', `/api/chain/bank/session/${encodeURIComponent(newSid)}`);
    if (this._destroyed || this.sessionIdHex === newSid) return;
    await this._switchToContinuedJson(json, newSid);
  }

  /**
   * @param {any} json
   * @param {string} newSid
   */
  async _switchToContinuedJson(json, newSid) {
    if (!json || typeof json !== 'object') return;
    const sid = (typeof json.sessionIdHex === 'string' ? json.sessionIdHex : newSid).toLowerCase();
    this._absorbSessionJson(json);
    this.sessionIdHex = sid;
    this._genesisSentSid = sid;
    this._reportedContinueMinerIds.clear();
    this._minerKeyInFlight.clear();
    this._preparedContinueKey = null;
    this._lastReplayEpoch = -1;
    this._lastSyncedEpoch = -1;
    this._lastUploadAtMs = 0;
    this._prevConfirmedEpochSeen = -1;
    this._lastConfirmedAtMs = Date.now();
    this._continuing = false;
    this._stopContinuePolling();
    const assignment = this._buildMinerAssignment(this.minerSlots);
    this._endpointMap = assignment.endpointMap;
    this._endpointOwners = assignment.endpointOwners;
    this._post({
      t: 'switchChain',
      sessionIdHex: sid,
      genesis: json.genesis,
      genesisHashHex: typeof json.genesisHashHex === 'string' ? json.genesisHashHex.toLowerCase() : null,
      genesisPreimageHex: typeof json.genesisPreimageHex === 'string' ? json.genesisPreimageHex.toLowerCase() : null,
      endpointMap: assignment.endpointMap,
      endpointOwners: assignment.endpointOwners,
      myPeerId: this.myPeerId,
      memberPeerIds: [...this._memberPeerIds],
    });
    this.chainStatus.phaseLabel = this.phaseLabel;
    this._emit('update');
  }

  /* ------------------------------- auto sync / continue ------------------------------- */

  /** @param {any} snap */
  _maybeUploadSyncBlocks(snap) {
    if (this._destroyed || this.mode === 'local' || !this.sessionIdHex || !this.api) return;
    if (this._syncUploadInFlight) return;
    const confirmed = Number.isInteger(snap.confirmedEpoch) ? snap.confirmedEpoch : -1;
    const now = Date.now();
    const advancedEnough = confirmed - this._lastSyncedEpoch >= 10;
    const staleEnough = this._lastUploadAtMs > 0 && now - this._lastUploadAtMs >= 5000;
    if (!advancedEnough && !staleEnough) return;
    this._uploadSyncBlocks(snap);
  }

  /**
   * @param {any} snap
   * @returns {Promise<void>}
   */
  _uploadSyncBlocks(snap) {
    if (this._destroyed || this.mode === 'local' || !this.api || !this.sessionIdHex) return Promise.resolve();
    if (this._syncUploadInFlight) return this._syncUploadInFlight;
    const recent = snap && Array.isArray(snap.recentBlocks) ? snap.recentBlocks : [];
    if (recent.length === 0) return Promise.resolve();
    /** @type {Array<{ headerHex: string, payloadsHex: string[], commitsHex: string[] }>} */
    const blocks = [];
    let maxEpoch = this._lastSyncedEpoch;
    for (const rb of recent) {
      if (!rb || typeof rb.headerHex !== 'string') continue;
      let epoch = -1;
      try { epoch = decodeBlockHeader(hexToBytes(rb.headerHex)).epoch; } catch { continue; }
      if (epoch <= this._lastSyncedEpoch) continue;
      blocks.push({ headerHex: rb.headerHex, payloadsHex: Array.isArray(rb.payloadsHex) ? rb.payloadsHex : [], commitsHex: Array.isArray(rb.commitsHex) ? rb.commitsHex : [] });
      if (epoch > maxEpoch) maxEpoch = epoch;
      if (blocks.length >= 32) break;
    }
    if (blocks.length === 0) return Promise.resolve();
    const sid = this.sessionIdHex;
    const p = Promise.resolve()
      .then(() => this.api.request('POST', `/api/chain/bank/session/${encodeURIComponent(sid)}/sync-blocks`, { body: { blocks } }))
      .then(() => {
        if (maxEpoch > this._lastSyncedEpoch) this._lastSyncedEpoch = maxEpoch;
        this._lastUploadAtMs = Date.now();
      })
      .catch(() => { /* retry on a later update */ })
      .finally(() => { if (this._syncUploadInFlight === p) this._syncUploadInFlight = null; });
    this._syncUploadInFlight = p;
    return p;
  }

  /** Called by the 2s status timer: detect chain stall and let the current host auto-continue. */
  _autoContinueTick() {
    if (this._destroyed || this.mode === 'local' || !this.api || !this.sessionIdHex) return;
    if (this.phaseLabel !== 'playing' || this._continuing) return;
    if (!this.myPeerId || this.currentHostPeerId !== this.myPeerId) return;
    const now = Date.now();
    if (!this._lastConfirmedAtMs || now - this._lastConfirmedAtMs < 18000) return;
    if (this._lastContinueAttemptAt && now - this._lastContinueAttemptAt < 60000) return;
    this._triggerAutoContinue();
  }

  async _triggerAutoContinue() {
    if (this._destroyed || this._continuing || this.mode === 'local' || !this.api || !this.sessionIdHex) return;
    this._continuing = true;
    this._lastContinueAttemptAt = Date.now();
    try {
      await this._uploadSyncBlocks(this._snapshot);
    } catch { /* ignore */ }
    if (this._destroyed) return;
    try {
      const sid = this.sessionIdHex;
      const res = await this.api.request('POST', `/api/chain/bank/session/${encodeURIComponent(sid)}/continue-prepare`, { body: {} });
      if (this._destroyed || this.sessionIdHex !== sid) return;
      if (res && Array.isArray(res.minerSlots)) this._handleContinuePrepareData(res.minerSlots);
      this._startContinuePolling();
    } catch (err) {
      this._continuing = false;
      this._emit('toast', '自动续链准备失败：' + this._errorText(err));
    }
  }

  /* ------------------------------- input sampling ------------------------------- */

  _ensureInputTimer() {
    if (this._mgTimer || this._destroyed) return;
    this._mgTimer = unrefTimer(setInterval(() => { this._sampleInputs(); }, 16));
  }

  _now() {
    try {
      if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') return performance.now();
    } catch { /* ignore */ }
    return Date.now();
  }

  _sampleInputs() {
    if (this._destroyed) return;
    if (this.mode === 'local') {
      const now = this._now();
      for (let pid = 0; pid < this._localR; pid += 1) {
        let inp = null;
        try { inp = this.getInput(pid % 4); } catch { inp = null; }
        this._post({ t: 'maskSample', pid, mask: partyInputMask(inp) & 31, atMs: now });
      }
      return;
    }
    const pids = this._myPids || [];
    if (pids.length === 0) return;
    const now = this._now();
    for (let i = 0; i < pids.length; i += 1) {
      let inp = null;
      try { inp = this.getInput(i); } catch { inp = null; }
      if (!inp || typeof inp !== 'object') continue;
      this._post({ t: 'maskSample', pid: pids[i], mask: partyInputMask(inp) & 31, atMs: now });
    }
  }

  /**
   * Guest/host minigame input sample (throttled ~45ms unless forced).
   * @param {any} input
   * @param {number} [now]
   * @param {boolean} [force]
   * @returns {boolean}
   */
  sendMgInput(input, now = 0, force = false) {
    if (this._destroyed || this.mode === 'local' || !input || typeof input !== 'object') return false;
    if (!this._snapshot || !this._snapshot.mg) return false;
    const pids = this._myPids || [];
    if (pids.length === 0) return false;
    const ts = Number.isFinite(now) && now > 0 ? now : this._now();
    if (!force && ts - this._lastMgSentAt < MG_INPUT_THROTTLE_MS) return false;
    this._lastMgSentAt = ts;
    this._post({ t: 'maskSample', pid: pids[0], mask: partyInputMask(input) & 31, atMs: ts });
    return true;
  }

  /* ------------------------------- session UI API ------------------------------- */

  /** @returns {Set<string>} */
  controlledIds() {
    const out = new Set();
    const st = this.state;
    if (this.mode === 'local') {
      const R = this._localR || 4;
      if (st && Array.isArray(st.players)) {
        for (let seat = 0; seat < Math.min(R, st.players.length); seat += 1) {
          const p = st.players[seat];
          if (p && !p.isBot) out.add(p.id);
        }
      } else {
        for (let h = 0; h < R; h += 1) out.add('h' + (h + 1));
      }
      return out;
    }
    if (!this.myPeerId || !st || !Array.isArray(st.players)) return out;
    for (let seat = 0; seat < st.players.length; seat += 1) {
      const p = st.players[seat];
      if (p && p.id === this.myPeerId && !p.isBot) {
        out.add(this.myPeerId);
        break;
      }
    }
    return out;
  }

  _mgResultEffective() {
    const r = this._snapshot && this._snapshot.mgResult ? this._snapshot.mgResult : null;
    if (!r || typeof r !== 'object') return null;
    if (this._mgResultOverride !== null && this._mgResultOverride !== undefined) {
      return this._mgResultOverride;
    }
    const key = mgResultKeyOf(r);
    if (this._dismissedMgResultKey && key === this._dismissedMgResultKey) return null;
    return r;
  }

  _dismissResult() {
    const r = this._snapshot && this._snapshot.mgResult ? this._snapshot.mgResult : null;
    if (r && typeof r === 'object') this._dismissedMgResultKey = mgResultKeyOf(r);
    this._emit('update');
    return true;
  }

  /**
   * Forward a UI action to the chain driver (local hot-seat maps current seat; online uses myPids[0]).
   * @param {string} op
   * @param {Record<string, any>} [payload]
   * @returns {boolean}
   */
  act(op, payload = {}) {
    if (this._destroyed) return false;
    if (op === 'dismissResult') return this._dismissResult();
    const opName = String(op || '');
    if (opName !== 'roll' && opName !== 'useItem' && opName !== 'shopBuy' && opName !== 'selfHost') return false;
    const st = this.state;
    if (!st || st.phase !== 'playing') return false;
    if (opName !== 'selfHost' && st.turn && st.turn.phase === 'minigame') return false;
    let pid = -1;
    if (this.mode === 'local') {
      const seat = st.currentSeat;
      const R = this._localR || 0;
      if (Number.isInteger(seat) && seat >= 0 && seat < R && Array.isArray(st.players) && st.players[seat] && !st.players[seat].isBot) {
        pid = seat;
      }
    } else if (this._myPids && this._myPids.length > 0) {
      const cand = this._myPids[0];
      if (Number.isInteger(cand) && cand >= 0 && Array.isArray(st.players) && st.players[cand]
        && !st.players[cand].isBot && this.controlledIds().has(st.players[cand].id)) {
        pid = cand;
      }
    }
    if (!Number.isInteger(pid) || pid < 0) return false;
    if (opName === 'useItem') {
      const itemId = payload && payload.itemId;
      if (ITEM_ORDER.indexOf(itemId) < 0) return false;
    } else if (opName === 'shopBuy') {
      const itemId = payload ? payload.itemId : null;
      if (itemId !== null && itemId !== undefined && ITEM_ORDER.indexOf(itemId) < 0) return false;
    }
    this._post({ t: 'act', pid, op: opName, payload: payload && typeof payload === 'object' ? { ...payload } : {} });
    return true;
  }

  /**
   * Main-thread mesh/control message hook: only `chainBindNudge` is recognized.
   * @param {string | null} _from
   * @param {any} data
   */
  handleMessage(_from, data) {
    if (this._destroyed || !data || typeof data !== 'object') return;
    if (data.k !== 'chainBindNudge') return;
    this._ensureMyChainKey().catch((err) => {
      this._emit('toast', '链身份绑定失败：' + this._errorText(err));
    });
  }

  /** @param {string | null} [fromPeerId] */
  resendSync(fromPeerId = null) {
    if (this._destroyed) return;
    this._post({ t: 'requestSync', fromPeerId });
  }

  requestChainSync() { this.resendSync(null); }

  /** @param {string} peerId */
  handlePeerLeft(peerId) {
    if (this._destroyed || !peerId) return;
    this._memberPeerIds = this._memberPeerIds.filter((p) => p !== peerId);
    this._post({ t: 'peerLeft', peerId });
  }

  /** @param {string | null} id */
  setHostPeerId(id) {
    if (typeof id === 'string' && id) this.currentHostPeerId = id;
  }

  debugStats() {
    const snap = this._snapshot;
    return {
      mode: this.mode,
      isChainNative: true,
      sessionIdHex: this.sessionIdHex,
      phaseLabel: this.phaseLabel,
      confirmedEpoch: snap && Number.isInteger(snap.confirmedEpoch) ? snap.confirmedEpoch : -1,
      logicFrame: snap && Number.isInteger(snap.logicFrame) ? snap.logicFrame : 0,
      confirmedRootHex: snap ? (snap.confirmedRootHex || null) : null,
      nonEmptyPayloadCounts: snap && Array.isArray(snap.confirmedNonEmptyPayloadCounts) ? snap.confirmedNonEmptyPayloadCounts : [],
      bankSettled: !!(this._bankSettled || (snap && snap.bankSettled)),
      localMinerCount: snap && Number.isInteger(snap.localMinerCount) ? snap.localMinerCount : 0,
      localMinerStarted: !!(snap && snap.localMinerStarted),
      localMinerRuntimeCount: snap && Number.isInteger(snap.localMinerRuntimeCount) ? snap.localMinerRuntimeCount : 0,
      minerDebug: snap && Array.isArray(snap.minerDebug) ? snap.minerDebug : [],
      minerSlots: this.minerSlots,
    };
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    for (const p of this._feeSignRequests.values()) {
      clearTimeout(p.timer);
      try { p.reject(new Error('链会话已销毁')); } catch { /* ignore */ }
    }
    this._feeSignRequests.clear();
    this._myChainSeed = null;
    this._myChainKey = null;
    this._localChainSeeds = null;
    this._myChainPubkeyHex = null;
    this.playerSecret = null;
    if (this._mgTimer) { clearInterval(this._mgTimer); this._mgTimer = null; }
    if (this._statusTimer) { clearInterval(this._statusTimer); this._statusTimer = null; }
    this._stopContinuePolling();
    if (this._meshUnsub) {
      try { this._meshUnsub(); } catch { /* ignore */ }
      this._meshUnsub = null;
    }
    const worker = this.worker;
    try {
      if (worker && typeof worker.postMessage === 'function') worker.postMessage({ t: 'destroy' });
    } catch { /* ignore */ }
    // Give the Worker event loop a turn to run _handleDestroy (seed zeroization) + self.close();
    // keep terminate() only as a delayed fallback so it cannot drop the queued destroy message.
    const terminateWorker = () => {
      try { if (worker && typeof worker.terminate === 'function') worker.terminate(); } catch { /* ignore */ }
    };
    if (worker) {
      try {
        unrefTimer(setTimeout(terminateWorker, 50));
      } catch {
        terminateWorker();
      }
    }
    this.listeners = { update: [], toast: [], sfx: [], abort: [] };
  }
}