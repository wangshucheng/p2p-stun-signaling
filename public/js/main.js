import { ApiClient, ApiError, apiBase } from './net/api.js';
import { PartyMesh } from './net/mesh.js';
import { InputManager } from './game/input.js';
import { OnlineHostSession, OnlineGuestSession } from './game/online-session.js';
import { Sfx } from './game/sfx.js';
import { chainPartyDefaultEnabled } from './game/chain-party-gate.js';
import { buildChainPartySessionOptions } from './game/chain-party-options.js';
import { pickRestoreSnapshot, buildHostMigrationState, chooseRestoreState } from '/shared/restore.js';
import { LADDER_RULES } from '/shared/ladder.js';
import { buildIdentityCode, formatDisplayName, normalizeIdentityName, parseIdentityCode } from '/shared/identity.js';
import { h } from './ui/dom.js';
import * as homeUi from './ui/home.js';
import * as lobbyUi from './ui/lobby.js';
import * as partyUi from './ui/party.js';
import * as replayUi from './ui/replay.js';
import * as chainUi from './ui/chain.js';
import { installRipple, installTilt, applyFxLevel, installFxGuard } from './ui/motion.js';
import { startAura } from './ui/aura.js';

const LS_ID = 'pummel-p2p.playerId';
const LS_NAME = 'pummel-p2p.name';
const LS_IDENTITY = 'pummel-p2p.identity';
const RESUME_KEY = 'pummel-p2p.session';
/** Minimum gap between host checkpoint uploads (trailing-edge throttle; pagehide flushes immediately). */
const CHECKPOINT_INTERVAL_MS = 800;

/**
 * Synchronous gate mirroring `shouldUseChainParty()` via pure `chain-party-gate.js` (zero chain runtime imports).
 */
function isChainPartyUrlEnabled() {
  return chainPartyDefaultEnabled();
}

function randomPlayerId() {
  let s = '';
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 12; i += 1) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return 'u-' + s;
}

/**
 * Application controller. Owns identity, the API client, the PartyMesh, the active session
 * and resume/migration orchestration; screens live in ui/{home,lobby,party,replay}.js.
 */
class App {
  constructor() {
    this.root = document.getElementById('app');
    this.input = new InputManager();
    this.api = new ApiClient();
    this.me = this._loadIdentity();
    this.caps = { maxPeers: 8, nameMaxLen: 24, roomNameMaxLen: 40, identityNameMax: 19 };
    this.screen = 'home';
    this.mesh = null;
    this.session = null;
    this.lobby = null;
    this.localCfg = null;
    this.chat = [];
    this.partyRaf = 0;
    this.partyEls = null;
    this.lobbyEls = null;
    this.pendingTarget = null;
    this._lastMgKey = '';
    this._mgTickKey = '';
    this._lastTickSec = -1;
    this.toastBox = null;
    this.sfx = new Sfx();
    this._resumeReq = null;
    this._hostMigrateTimer = null;
    this._checkpoint = null;
    this._chainNoticeQueue = Promise.resolve();
    this._chainResumeToken = 0;
    // Ladder settlement for the finished online match: `ladderResult` holds the server result
    // (winner +N, everyone's new totals); `_ladderReport` tracks the host's in-flight report.
    this.ladderResult = null;
    this._ladderReport = null;
    this.replay = null;
    // ?relay=1 forces all peer traffic over the server signaling relay (exercises the
    // TURN-less/symmetric-NAT fallback path without needing a real coturn instance).
    let forceRelay = !!window.__P2P_FORCE_RELAY__;
    try { forceRelay = forceRelay || new URLSearchParams(location.search).get('relay') === '1'; } catch { /* ignore */ }
    this.forceRelay = forceRelay;
    // ?icepolicy=relay (debug, requires TURN configured on the server) forces every guest
    // attempt to use iceTransportPolicy:'relay' to exercise the TURN path end-to-end.
    let forceIcePolicy = window.__P2P_FORCE_ICE_POLICY__ || null;
    try {
      if (new URLSearchParams(location.search).get('icepolicy') === 'relay') forceIcePolicy = 'relay';
    } catch { /* ignore */ }
    if (forceIcePolicy !== 'relay') forceIcePolicy = null;
    this.forceIcePolicy = forceIcePolicy;
    // ?chain=1 opts into the browser chain-miner demo: a RoomChainSession instantiates
    // MinerRuntime in the live room (4+ online peers, dev-only deterministic genesis).
    let chainMode = !!window.__P2P_CHAIN_MODE__;
    try { chainMode = chainMode || new URLSearchParams(location.search).get('chain') === '1'; } catch { /* ignore */ }
    this.chainMode = chainMode;
    // ?chain=1&duel=1 additionally lets the first two miner peers drive the two
    // deterministic dev players through a full on-chain duel to EndBlock.
    let duelMode = chainMode && !!window.__P2P_DUEL_MODE__;
    try { duelMode = duelMode || (chainMode && new URLSearchParams(location.search).get('duel') === '1'); } catch { /* ignore */ }
    this.duelMode = duelMode;
    // Explicit opt-in page demo: real local OnlineHost/GuestSession onInput records are
    // exchanged with the opponent player peer over signed __chainInput envelopes and
    // consumed by the shared duel planner. Off by default so existing ?duel=1 keeps
    // its deterministic local safe-planner behavior.
    let crossInputMode = duelMode && !!window.__P2P_CROSS_INPUT__;
    try { crossInputMode = crossInputMode || (duelMode && new URLSearchParams(location.search).get('crossInput') === '1'); } catch { /* ignore */ }
    this.crossInputMode = crossInputMode;
    // EVM settlement signing panel is explicitly opt-in because it signs with
    // dev-only keys derived from public room info: ?chain=1&duel=1&evmSign=1
    // or window.__P2P_EVM_SIGN__ = true. Never exposed by default.
    let evmSignMode = chainMode && !!window.__P2P_EVM_SIGN__;
    try { evmSignMode = evmSignMode || (chainMode && new URLSearchParams(location.search).get('evmSign') === '1'); } catch { /* ignore */ }
    this.evmSignMode = evmSignMode;
    this.chain = null;
    this.chainLoadError = null;
    this._chainToken = 0;
    this._lastChainUiTs = 0;
  }

  _loadStoredIdentity() {
    try {
      const raw = localStorage.getItem(LS_IDENTITY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') return null;
      if (typeof obj.playerId !== 'string' || !/^[A-Za-z0-9_-]{6,48}$/.test(obj.playerId)) return null;
      if (typeof obj.secret !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(obj.secret)) return null;
      return obj;
    } catch { /* storage may be unavailable or corrupt */ }
    return null;
  }

  _loadIdentity() {
    let legacyId = '';
    let savedName = '';
    try {
      legacyId = localStorage.getItem(LS_ID) || '';
      savedName = localStorage.getItem(LS_NAME) || '';
    } catch { /* storage may be unavailable */ }
    const stored = this._loadStoredIdentity();
    if (stored) {
      const name = normalizeIdentityName(stored.name) || normalizeIdentityName(savedName) || '玩家';
      const serverName = typeof stored.serverName === 'string' ? stored.serverName : name;
      const discriminator = typeof stored.discriminator === 'string' ? stored.discriminator : '';
      return {
        playerId: stored.playerId,
        secret: stored.secret,
        name,
        serverName,
        discriminator,
        displayName: formatDisplayName(name, discriminator),
        legacy: false,
      };
    }
    // Legacy local identity: upgraded to / claimed as a server identity by ensureIdentity().
    if (!/^[A-Za-z0-9_-]{6,48}$/.test(legacyId)) legacyId = randomPlayerId();
    const name = normalizeIdentityName(savedName) || ('玩家' + Math.floor(100 + Math.random() * 900));
    return { playerId: legacyId, secret: '', name, serverName: '', discriminator: '', displayName: name, legacy: true };
  }

  _persistIdentity() {
    const me = this.me;
    if (!me) return;
    try {
      if (me.secret) {
        localStorage.setItem(LS_IDENTITY, JSON.stringify({
          playerId: me.playerId,
          secret: me.secret,
          name: me.name,
          serverName: me.serverName || '',
          discriminator: me.discriminator || '',
        }));
      }
      localStorage.setItem(LS_ID, me.playerId);
      localStorage.setItem(LS_NAME, me.name);
    } catch { /* ignore */ }
  }

  /** Adopt a server identity response and persist it (`secret` is the portable device-switch key). */
  _applyIdentity(identity, secret) {
    if (!identity || typeof identity.playerId !== 'string') return this.me;
    const name = normalizeIdentityName(identity.name) || this.me.name || '玩家';
    const discriminator = typeof identity.discriminator === 'string' ? identity.discriminator : '';
    this.me = {
      playerId: identity.playerId,
      secret,
      name,
      serverName: name,
      discriminator,
      displayName: identity.displayName || formatDisplayName(name, discriminator),
      legacy: false,
    };
    this._persistIdentity();
    return this.me;
  }

  /** Ensure a server-issued identity exists and the nickname (and server #tag) is in sync. */
  async ensureIdentity() {
    if (!this.me.playerId || !this.me.secret) return this._createIdentity();
    if (this.me.name !== this.me.serverName) {
      try {
        const data = await this.api.updateIdentity({ playerId: this.me.playerId, playerSecret: this.me.secret, name: this.me.name });
        if (data && data.identity) this._applyIdentity(data.identity, this.me.secret);
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.code === 'IDENTITY_MISMATCH')) {
          this.toast('本地身份已失效，已重新分配新身份');
          return this._createIdentity();
        }
        throw err;
      }
    }
    return this.me;
  }

  async _createIdentity() {
    const legacyId = this.me && !this.me.secret ? this.me.playerId : '';
    const data = await this.api.createIdentity({ name: this.me.name, claimPlayerId: legacyId || undefined });
    return this._applyIdentity(data.identity, data.playerSecret);
  }

  /**
   * Run a request that authenticates with the local player identity. If the server no longer
   * recognizes it (redeploy / instance restart with ephemeral storage), re-issue an identity
   * (claiming the stale id when still free) and retry the request once.
   */
  async _withIdentity(fn) {
    await this.ensureIdentity();
    try {
      return await fn(this.me);
    } catch (err) {
      const stale = err instanceof ApiError && err.status === 401
        && (err.code === 'IDENTITY_MISMATCH' || err.code === 'IDENTITY_INVALID');
      if (!stale) throw err;
      const staleId = this.me && this.me.playerId ? this.me.playerId : '';
      this.toast('本地身份已失效，已重新分配新身份');
      const data = await this.api.createIdentity({ name: this.me.name, claimPlayerId: staleId || undefined });
      this._applyIdentity(data.identity, data.playerSecret);
      return fn(this.me);
    }
  }

  createRoom(body) {
    return this._withIdentity((me) => this.api.createRoom({
      ...body, name: me.name, playerId: me.playerId, playerSecret: me.secret,
    }));
  }

  joinRoom(roomId, body) {
    return this._withIdentity((me) => this.api.joinRoom(roomId, {
      ...body, name: me.name, playerId: me.playerId, playerSecret: me.secret,
    }));
  }

  /** Switch devices: import an identity code (`p2p1.<playerId>.<secret>`) issued on another device. */
  async importIdentity(code) {
    const parsed = parseIdentityCode(String(code || ''));
    if (!parsed) throw new ApiError(400, 'INVALID_IDENTITY_CODE', '身份码格式不正确，请检查后重试');
    const data = await this.api.loginIdentity({ playerId: parsed.playerId, playerSecret: parsed.secret });
    return this._applyIdentity(data.identity, parsed.secret);
  }

  identityCode() {
    if (!this.me || !this.me.secret) return '';
    try { return buildIdentityCode({ playerId: this.me.playerId, secret: this.me.secret }); } catch { return ''; }
  }

  _saveName(name) {
    const clean = normalizeIdentityName(name) || this.me.name;
    this.me.name = clean;
    // A changed nickname loses the old #tag immediately; ensureIdentity() fetches the new one.
    const sameNick = this.me.serverName && clean.toLowerCase() === this.me.serverName.toLowerCase();
    this.me.displayName = sameNick ? formatDisplayName(clean, this.me.discriminator || '') : clean;
    try { localStorage.setItem(LS_NAME, clean); } catch { /* ignore */ }
    if (this.me.secret) this._persistIdentity();
    return clean;
  }

  /* ------------------------------- infra ------------------------------- */

  toast(text) {
    if (!text) return;
    if (!this.toastBox) {
      this.toastBox = h('div', { class: 'toast-box' });
      document.body.appendChild(this.toastBox);
    }
    const el = h('div', { class: 'toast' }, text);
    this.toastBox.appendChild(el);
    while (this.toastBox.children.length > 6) this.toastBox.firstChild.remove();
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 300);
    }, 3200);
  }

  _setScreen(name) {
    this.screen = name;
    this.input.setEnabled(name === 'party');
    // Lets CSS scope ambient/board effects per screen (e.g. dim the aura in-game).
    document.body.dataset.screen = name;
  }

  _attachSession(session) {
    this.session = session;
    this.ladderResult = null;
    this._ladderReport = null;
    this._mgTickKey = '';
    this._lastTickSec = -1;
    session.on('update', () => {
      if (this.session === session && this.screen === 'party') this._renderPartyChrome();
      // Every authoritative state change (sync broadcast) also queues a throttled server checkpoint.
      // Chain-native sessions settle through ChainBank only: skip legacy checkpoint/ladder writes.
      if (this.session === session && !session.isChainNative && session.mode === 'host') {
        this._queueCheckpoint();
        this._maybeReportLadder();
      }
    });
    session.on('toast', (text) => this.toast(text));
    session.on('abort', (reason) => {
      if (this.session === session && session.isChainNative && session.phaseLabel === 'error'
        && (this.screen === 'party' || this.screen === 'lobby')) {
        this._endPartyToLobby(reason || '链对局准备失败');
      }
    });
    session.on('sfx', (events) => partyUi.playEventSfx(this, events));
    if (!session.isChainNative && session.mode === 'host' && session.state) this._queueCheckpoint(0);
    if (!session.isChainNative && session.mode === 'host') this._maybeReportLadder();
  }

  /**
   * Silently bind this player's derived chain key on the bank after joining a room.
   * Failure is non-fatal: `session/request` nudges unbound players via `chainBindNudge`.
   */
  _prebindChainKey() {
    if (!isChainPartyUrlEnabled()) return;
    const me = this.me;
    if (!me || !me.secret || !me.playerId) return;
    const api = this.api;
    Promise.resolve()
      .then(async () => {
        const [mod, keys] = await Promise.all([
          import('./game/chain-party-session.js'),
          import('/chain/keys-pure.js'),
        ]);
        const seed = mod.deriveChainSeedFromSecret(me.secret);
        let chainPubkey = '';
        try {
          const kp = keys.keyPairFromSeed(seed);
          chainPubkey = kp && kp.publicKeyHex ? kp.publicKeyHex : '';
        } finally {
          seed.fill(0);
        }
        if (!chainPubkey) return;
        await api.request('POST', '/api/chain/bank/register-key', {
          body: { playerId: me.playerId, playerSecret: me.secret, chainPubkey },
        });
      })
      .catch((err) => { console.warn('[chain] prebind failed', err && err.message ? err.message : err); });
  }

  /** Refresh the bank account view after a chain settlement (best effort UI state only). */
  _refreshChainAccount() {
    if (!this.api || typeof this.api.request !== 'function') return;
    this._lastChainAccountAt = Date.now();
    Promise.resolve()
      .then(() => this.api.request('GET', '/api/chain/bank/my-account'))
      .then((data) => {
        if (data && typeof data === 'object') this.chainAccount = data;
        if (this.screen === 'party') this._renderPartyChrome();
        else if (this.screen === 'lobby' && this.lobbyEls) this._renderLobbyPeers();
      })
      .catch(() => { /* ignore */ });
  }

  _teardownSession() {
    this._chainResumeToken += 1;
    if (this.partyRaf) { cancelAnimationFrame(this.partyRaf); this.partyRaf = 0; }
    if (this._checkpoint) {
      if (this._checkpoint.timer) clearTimeout(this._checkpoint.timer);
      this._checkpoint = null;
    }
    if (this.session) {
      try { this.session.destroy(); } catch { /* ignore */ }
      this.session = null;
    }
    this.partyEls = null;
    this.replay = null;
    this.ladderResult = null;
    this._ladderReport = null;
  }

  _teardownMesh() {
    this._chainToken += 1;
    if (this.chain) {
      try { this.chain.close(); } catch { /* ignore */ }
      this.chain = null;
    }
    this.chainLoadError = null;
    if (this.mesh) {
      try { this.mesh.stop(); } catch { /* ignore */ }
      this.mesh = null;
    }
  }

  /** Forward real party turn / minigame inputs to the room chain session (when active). */
  _recordChainPartyInput(entry) {
    if (!this.chain || typeof this.chain.recordPartyInput !== 'function') return;
    try { this.chain.recordPartyInput(entry); } catch { /* ignore */ }
  }

  /**
   * Lazily load the browser chain runtime and bind it to the live PartyMesh.
   * The token guards against a room switch / teardown while the import resolves.
   */
  _startChainSession() {
    const token = ++this._chainToken;
    this.chainLoadError = null;
    if (!this.chainMode || !this.mesh || !this.lobby) return;
    const mesh = this.mesh;
    const lobby = this.lobby;
    import('/chain/room-chain.js').then(({ RoomChainSession }) => {
      if (token !== this._chainToken || this.mesh !== mesh || this.lobby !== lobby) return;
      try {
        this.chain = new RoomChainSession({
          mesh,
          roomId: lobby.roomId,
          localPeerId: lobby.peerId,
          peers: lobby.peers,
          autoStart: true,
          autoTick: true,
          tickIntervalMs: 100,
          reliable: true,
          autoMatch: this.duelMode,
          runtimeOptions: { matchOptions: { crossPeerInput: this.crossInputMode } },
          onUpdate: () => this._renderChainStatus(),
        });
        this.chainLoadError = null;
      } catch (err) {
        console.warn('chain session init failed', err);
        this.chain = null;
        this.chainLoadError = err && err.message ? err.message : String(err);
      }
      this._renderChainStatus();
    }).catch((err) => {
      if (token !== this._chainToken) return;
      console.warn('chain module load failed', err);
      this.chainLoadError = err && err.message ? err.message : String(err);
      this._renderChainStatus();
    });
  }

  _isHost() {
    return !!(this.lobby && this.lobby.hostPeerId === this.lobby.peerId);
  }

  _clearMigrateTimer() {
    if (this._hostMigrateTimer) {
      clearTimeout(this._hostMigrateTimer);
      this._hostMigrateTimer = null;
    }
  }

  /* ---------------------------- screen delegates ---------------------------- */

  showHome() { homeUi.showHome(this); }
  _loadRooms(box) { return homeUi.loadRooms(this, box); }
  _launchLocal() { homeUi.launchLocal(this); }
  _leaveLocal() { homeUi.leaveLocal(this); }

  renderLobby() { lobbyUi.renderLobby(this); }
  _renderLobbySettings() { lobbyUi.renderLobbySettings(this); }
  _renderLobbyPeers() { lobbyUi.renderLobbyPeers(this); }
  _renderChatLog() { lobbyUi.renderChatLog(this); }
  _pushChat(msg) { lobbyUi.pushChat(this, msg); }
  _startOnlineGame() { lobbyUi.startOnlineGame(this); }
  _endPartyToLobby(message) { lobbyUi.endPartyToLobby(this, message); }
  leaveRoom() { return lobbyUi.leaveRoom(this); }
  _leaveToHome(message) { lobbyUi.leaveToHome(this, message); }

  showParty(session) { partyUi.showParty(this, session); }
  _startPartyLoop() { partyUi.startPartyLoop(this); }
  _renderPartyChrome() {
    if (this.session && this.session.isChainNative && this.screen === 'party' && this.api) {
      const now = Date.now();
      if (!this._lastChainAccountAt || now - this._lastChainAccountAt >= 5000) this._refreshChainAccount();
    }
    partyUi.renderPartyChrome(this);
  }
  _renderChainStatus() { chainUi.renderChainStatus(this); }
  _renderAction() { partyUi.renderAction(this); }
  _renderOverlays() { partyUi.renderOverlays(this); }
  _exitParty() { partyUi.exitParty(this); }
  _toggleSound(btn) { partyUi.toggleSound(this, btn); }
  _onPickItem(it) { partyUi.onPickItem(this, it); }

  _openReplay() { replayUi.openReplay(this); }
  _syncReplayBar() { replayUi.syncReplayBar(this); }
  _replayToggle() { replayUi.replayToggle(this); }
  _replayStep(delta) { replayUi.replayStep(this, delta); }
  _exitReplay() { replayUi.exitReplay(this); }
  exportReplay() { replayUi.exportReplay(this); }
  _importReplayFile(file) { return replayUi.importReplayFile(this, file); }

  /* ----------------------------- host checkpoint ----------------------------- */

  /**
   * Queue an upload of the host's latest authoritative snapshot. The server keeps it in room
   * memory (host-only read/write, cleared when the host leaves) so a reloading host can restore
   * from its own last checkpoint instead of trusting a single guest's resumeState.
   */
  _queueCheckpoint(minDelay = null) {
    const l = this.lobby;
    const s = this.session;
    if (s && s.isChainNative) return;
    if (!l || !this._isHost() || !this.api.token || !s || s.mode !== 'host' || !s.state) return;
    const cp = this._checkpoint || (this._checkpoint = { timer: null, lastAt: 0, inFlight: false, pending: false });
    cp.pending = true;
    if (cp.inFlight || cp.timer) return;
    const wait = minDelay !== null ? minDelay : Math.max(0, CHECKPOINT_INTERVAL_MS - (Date.now() - cp.lastAt));
    if (wait <= 0) { this._flushCheckpoint(false); return; }
    cp.timer = setTimeout(() => { if (this._checkpoint === cp) cp.timer = null; this._flushCheckpoint(false); }, wait);
  }

  _flushCheckpoint(keepalive) {
    const cp = this._checkpoint;
    const l = this.lobby;
    const s = this.session;
    if (s && s.isChainNative) return;
    if (!cp || !l || !s || s.mode !== 'host' || !s.state) return;
    if (!cp.pending && !keepalive) return;
    cp.pending = false;
    if (cp.timer) { clearTimeout(cp.timer); cp.timer = null; }
    cp.inFlight = true;
    cp.lastAt = Date.now();
    // JSON.stringify happens synchronously inside request(), so the snapshot is point-in-time.
    Promise.resolve(this.api.saveCheckpoint(l.roomId, s.state, { keepalive }))
      .catch(() => { /* best effort: a lost checkpoint just falls back to guest snapshots */ })
      .finally(() => {
        if (this._checkpoint !== cp) return;
        cp.inFlight = false;
        if (cp.pending) this._queueCheckpoint();
      });
  }

  /* -------------------------------- boot -------------------------------- */

  async boot() {
    // Motion is pure enhancement: boot the backdrop and input feedback before any
    // network work so the first paint is already alive. The FX budget keeps
    // decoration from starving the miner timers on heavy or chain-demo pages.
    const auraCanvas = document.getElementById('aura');
    const level = applyFxLevel();
    if (auraCanvas instanceof HTMLCanvasElement) startAura(auraCanvas, { level });
    installFxGuard({
      // A temporary boost (chain page) can lift `low` → `full`: restart the
      // backdrop on any level change so the shader actually animates again.
      now: (next) => {
        if (auraCanvas instanceof HTMLCanvasElement) startAura(auraCanvas, { level: next });
      },
    });
    chainUi.installFxBoost();
    installRipple();
    installTilt(document.body);
    window.addEventListener('pagehide', () => {
      if (!this.api.token) return;
      // A guest or host with a stored resume token keeps its seat on the server across reloads;
      // explicit "leave" (leaveRoom clears the token first) still notifies the server immediately.
      if (this._isResumable()) {
        // Flush the host's latest authoritative snapshot so the reload can restore from it.
        if (this.lobby && this._isHost() && this.session && this.session.mode === 'host') {
          this._checkpoint = this._checkpoint || { timer: null, lastAt: 0, inFlight: false, pending: true };
          this._checkpoint.pending = true;
          this._flushCheckpoint(true);
        }
        return;
      }
      this.api.beaconLeave();
    });
    document.addEventListener('pointerdown', (e) => {
      this.sfx.unlock();
      const target = e.target;
      const btn = target instanceof Element ? target.closest('button') : null;
      if (btn && !btn.disabled && !btn.classList.contains('touch-btn')) this.sfx.play('click');
    }, { passive: true });
    window.addEventListener('keydown', () => this.sfx.unlock(), { passive: true });
    try {
      const cfg = await this.api.getConfig();
      this.caps = { ...this.caps, ...cfg };
    } catch { /* offline tolerant: defaults stand */ }
    try {
      await this.ensureIdentity();
    } catch (err) { console.warn('identity bootstrap failed', err); }
    const resumed = await this._tryResume();
    if (!resumed) this.showHome();
  }

  /* --------------------------- session resume --------------------------- */

  _readResume() {
    try {
      const raw = sessionStorage.getItem(RESUME_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (obj && typeof obj.token === 'string' && typeof obj.roomCode === 'string') return obj;
    } catch { /* storage may be unavailable */ }
    return null;
  }

  _saveResume(token, roomCode, extra = {}) {
    try { sessionStorage.setItem(RESUME_KEY, JSON.stringify({ token, roomCode, ...extra })); } catch { /* ignore */ }
  }

  _patchResume(patch) {
    const saved = this._readResume();
    if (!saved || saved.token !== this.api.token) return;
    try { sessionStorage.setItem(RESUME_KEY, JSON.stringify({ ...saved, ...patch })); } catch { /* ignore */ }
  }

  _clearResume() {
    try { sessionStorage.removeItem(RESUME_KEY); } catch { /* ignore */ }
  }

  /** True for a guest or host in a room whose token can be restored after a tab reload. */
  _isResumable() {
    if (this.screen === 'home' || !this.lobby || !this.api.token) return false;
    const saved = this._readResume();
    return !!(saved && saved.token === this.api.token);
  }

  /** After a reload, restore identity from the saved token via GET /api/session. */
  async _tryResume() {
    const saved = this._readResume();
    if (!saved) return false;
    try {
      this.api.setToken(saved.token);
      const info = await this.api.session();
      if (!info || !info.ok || !info.room || !info.peerId) throw new Error('bad session response');
      // Session restore needs the saved token before _onJoined re-saves the resume entry.
      this._onJoined({ ...info, token: saved.token }, { resumed: true, wasInParty: !!saved.inParty });
      this.toast('已恢复对局连接');
      return true;
    } catch {
      this.api.setToken(null);
      this._clearResume();
      return false;
    }
  }

  /**
   * Host-only, idempotent ladder settlement. Once the authoritative state is FINISHED, map the
   * human seats (peerIds in state.players) to stable playerIds via the lobby roster and POST the
   * result. matchId = `<roomId>-<state.gameId>` survives host reload / host migration, so the
   * server awards points exactly once per game. Skipped when fewer than 2 humans are seated or
   * the champion seat is a bot / takeover. The host then broadcasts the result to every guest.
   */
  _maybeReportLadder() {
    const s = this.session;
    if (s && s.isChainNative) return;
    const l = this.lobby;
    if (!l || !s || s.mode !== 'host' || !this._isHost() || !this.api.token) return;
    if (this.caps.ladderEnabled === false) return;
    const st = s.state;
    if (!st || st.phase !== 'finished' || !st.winnerId) return;
    if (this._ladderReport && this._ladderReport.session === s) return;
    const rep = { session: s, matchId: '', status: 'pending' };
    this._ladderReport = rep;
    const seated = new Map();
    for (const p of l.peers || []) {
      if ((p.role || 'player') !== 'spectator') seated.set(p.peerId, p.playerId);
    }
    if (!seated.has(l.peerId)) seated.set(l.peerId, this.me.playerId);
    const humans = [];
    const seen = new Set();
    for (const p of st.players) {
      if (p.isBot) continue;
      const pid = seated.get(p.id);
      if (!pid || seen.has(pid)) continue;
      seen.add(pid);
      humans.push(pid);
    }
    const winnerId = seated.get(st.winnerId);
    if (humans.length < LADDER_RULES.minPlayers || !winnerId || !seen.has(winnerId)) {
      rep.status = 'skipped';
      if (this.session === s && this.screen === 'party') this._renderOverlays();
      return;
    }
    const rawId = typeof st.gameId === 'string' && st.gameId
      ? `${l.roomId}-${st.gameId}`
      : `${l.roomId}-L${st.lastEventId || 0}R${st.round || 0}-${winnerId}`;
    rep.matchId = rawId.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64);
    Promise.resolve(this.api.reportLadderResult(l.roomId, { matchId: rep.matchId, players: humans, winnerId }))
      .then((data) => {
        if (this._ladderReport !== rep) return;
        rep.status = 'done';
        this.ladderResult = data;
        if (this.mesh && this.lobby === l) {
          this.mesh.sendBroadcast({
            k: 'ladderResult',
            matchId: data.matchId,
            winnerId: data.winnerId,
            winPoints: data.winPoints,
            results: data.results,
          });
        }
        if (this.session === s && this.screen === 'party') this._renderOverlays();
      })
      .catch((err) => {
        if (this._ladderReport !== rep) return;
        rep.status = 'error';
        rep.error = err instanceof ApiError ? (err.code || 'ERROR') : 'NETWORK';
        if (this.session === s && this.screen === 'party') this._renderOverlays();
      });
  }

  /**
   * Host reloaded mid-game. Two sources are combined:
   *  1. the server-anchored checkpoint uploaded by this host session (authoritative, also works
   *     with zero guests online);
   *  2. guest `resumeState` replies collected for 900ms and ranked by pickRestoreSnapshot
   *     (consensus first, then lastEventId; structural + semantic validation in shared/restore.js).
   * chooseRestoreState prefers the checkpoint unless a snapshot backed by >= 2 distinct guests
   * is strictly ahead, so a single guest can never override the host's own checkpoint.
   */
  _resumeHostState() {
    if (!this.lobby || !this.mesh || !this._isHost()) return;
    const roomId = this.lobby.roomId;
    const nonce = 'r' + Math.random().toString(36).slice(2, 10);
    const req = { nonce, responses: [] };
    this._resumeReq = req;
    const checkpointPromise = Promise.resolve(this.api.getCheckpoint(roomId))
      .then((r) => (r && r.checkpoint && r.checkpoint.state) || null)
      .catch(() => null);
    this.mesh.sendBroadcast({ k: 'hostResume', nonce });
    this.toast('正在恢复对局状态…');
    setTimeout(async () => {
      if (this._resumeReq !== req) return;
      this._resumeReq = null;
      if (!this.lobby || this.screen === 'home' || this.session) return;
      let checkpoint = null;
      try { checkpoint = await checkpointPromise; } catch { checkpoint = null; }
      // Late state updates while awaiting the checkpoint promise are irrelevant: pick is taken now.
      const picked = pickRestoreSnapshot(req.responses);
      const chosen = chooseRestoreState({ checkpoint, consensus: picked });
      if (!chosen) {
        this.toast('未找到可恢复的对局快照，已回到大厅');
        return;
      }
      const best = chosen.state;
      try {
        const session = new OnlineHostSession({
          mesh: this.mesh,
          myPeerId: this.lobby.peerId,
          peers: this.lobby.peers,
          getInput: (scheme) => this.input.inputFor(scheme),
          onInput: (entry) => this._recordChainPartyInput(entry),
          restoreState: best,
        });
        this._attachSession(session);
        this.showParty(session);
        const mgNote = best.turn && best.turn.phase === 'minigame' ? '（当前小游戏重新开始）' : '';
        if (chosen.source === 'checkpoint') this.toast('房主重连成功，对局已从服务器检查点恢复' + mgNote);
        else if (chosen.source === 'consensus') this.toast('房主重连成功，对局已按队友共识恢复' + mgNote);
        else this.toast('房主重连成功，对局已恢复' + mgNote);
      } catch (err) {
        console.warn('host resume failed', err);
        this.toast('恢复对局失败，已回到大厅');
      }
    }, 900);
  }

  /* ------------------------------ online lobby ------------------------------ */

  _onJoined(data, { resumed = false, wasInParty = false } = {}) {
    this._resumeReq = null;
    this._clearMigrateTimer();
    this._chainResumeToken += 1;
    this.api.setToken(data.token);
    this.chat = [];
    const role = data.role || (data.peers || []).find((p) => p.peerId === data.peerId)?.role || 'player';
    this.lobby = {
      room: data.room,
      roomId: data.room.id,
      token: data.token,
      peerId: data.peerId,
      role,
      seq: data.seq,
      peers: data.peers || [],
      hostPeerId: data.hostPeerId,
      botCount: 0,
      settings: { boardId: 'town', trophiesToWin: 3, minigameEveryRounds: 1 },
      name: this.me.displayName || this.me.name,
      chainNativeSessionId: null,
    };
    // Both guests and hosts store a resume token for reload recovery (host also restores the
    // authoritative state from a guest snapshot via hostResume/resumeState).
    const isHost = data.hostPeerId === data.peerId;
    this._saveResume(data.token, data.room.id, (resumed && wasInParty) ? { inParty: true } : {});
    this._teardownMesh();
    this.mesh = new PartyMesh({
      api: this.api,
      peerId: data.peerId,
      hostPeerId: data.hostPeerId,
      peers: data.peers || [],
      forceRelay: this.forceRelay,
      forceIcePolicy: this.forceIcePolicy,
      onEvent: (type, payload) => this._onMeshEvent(type, payload),
    });
    this.mesh.setSeq(data.seq);
    this.mesh.start();
    this._startChainSession();
    this._prebindChainKey();
    this._refreshChainAccount();
    if (!isHost && data.hostPeerId && !isChainPartyUrlEnabled()) {
      // Legacy host-authoritative lobby: ask the host for a snapshot right away: harmless in a fresh lobby, and lets a
      // late joiner (spectator) or relay-only guest get state even if a peers change was missed.
      this.mesh.sendTo(data.hostPeerId, { k: 'hello' });
    }
    if (resumed) {
      if (isChainPartyUrlEnabled()) {
        const resumeToken = this._chainResumeToken;
        this._resumeChainParty().then((ok) => {
          if (ok || this.session || !this.lobby || this._chainResumeToken !== resumeToken) return;
          this._resumeLegacyAfterReload(data, isHost, wasInParty);
        }).catch((err) => {
          console.warn('chain party resume failed', err);
          if (!this.session && this.lobby && this._chainResumeToken === resumeToken) {
            this._resumeLegacyAfterReload(data, isHost, wasInParty);
          }
        });
      } else {
        this._resumeLegacyAfterReload(data, isHost, wasInParty);
      }
    }
    this.renderLobby();
  }

  /** Legacy reload recovery: host checkpoint/consensus resume or guest snapshot request. */
  _resumeLegacyAfterReload(data, isHost, wasInParty) {
    if (isHost) {
      if (wasInParty) this._resumeHostState();
    } else if (data.hostPeerId && this.mesh) {
      // Ask the host to re-send the authoritative snapshot (force-relayed so a stale DataChannel can't swallow it).
      this.mesh.sendTo(data.hostPeerId, { k: 'hello' });
    }
  }

  /**
   * After a reload, ask the bank whether this room has an active/pending chain session
   * and rejoin it through the same ChainPartySession facade (trustless replay via P2P/sync).
   * Returns true when a chain session was created and joined.
   */
  async _resumeChainParty() {
    if (!isChainPartyUrlEnabled() || !this.lobby || !this.mesh || this.session) return false;
    const lobby = this.lobby;
    const mesh = this.mesh;
    const token = this._chainResumeToken;
    let res = null;
    try {
      res = await this.api.request('GET', `/api/chain/bank/active-session?roomId=${encodeURIComponent(lobby.roomId)}`);
    } catch { return false; }
    if (this._chainResumeToken !== token || this.lobby !== lobby || this.mesh !== mesh || this.session) return false;
    const sess = res && res.session;
    if (!sess || typeof sess !== 'object') return false;
    if (sess.status !== 'active' && sess.status !== 'pending') return false;
    const sid = typeof sess.sessionIdHex === 'string' ? sess.sessionIdHex.toLowerCase() : '';
    if (!sid) return false;
    const mod = await this._importChainPartyModule();
    if (!mod) return false;
    if (this._chainResumeToken !== token || this.lobby !== lobby || this.mesh !== mesh || this.session) return false;
    if (!mod.shouldUseChainParty()) return false;
    let session = null;
    try {
      session = this._mountChainPartyFacade(mod, sid, lobby, mesh);
      await session.joinFromNotice(sid);
      return true;
    } catch (err) {
      console.warn('chain session rejoin failed', err);
      if (session && this.session === session) {
        this._teardownSession();
        if (this.lobby === lobby) this.renderLobby();
      }
      return false;
    }
  }

  async _importChainPartyModule() {
    try {
      return await import('./game/chain-party-session.js');
    } catch (err) {
      this.toast('链对局模块加载失败：' + (err && err.message ? err.message : err));
      return null;
    }
  }

  _mountChainPartyFacade(mod, sid, lobby, mesh) {
    const isHost = lobby.hostPeerId === lobby.peerId || this._isHost();
    const session = new mod.ChainPartySession(buildChainPartySessionOptions({
      mode: isHost ? 'host' : 'guest',
      mesh,
      myPeerId: lobby.peerId,
      peers: lobby.peers,
      api: this.api,
      playerId: this.me ? this.me.playerId : null,
      playerSecret: this.me && this.me.secret ? this.me.secret : null,
      roomId: lobby.roomId,
      sessionIdHex: sid,
      getInput: (scheme) => this.input.inputFor(scheme),
      autoPrepare: false,
    }));
    lobby.chainNativeSessionId = sid;
    this._attachSession(session);
    this.showParty(session);
    this._patchResume({ inParty: true });
    this._refreshChainAccount();
    return session;
  }

  /** Aggregate-only NAT path telemetry; opt-in server-side (see docs/nat-traversal-flow.md §7). */
  _reportPathMetric(ev) {
    if (!this.caps || !this.caps.pathMetricsEnabled || !ev || typeof ev !== 'object' || !ev.state) return;
    const now = Date.now();
    if (this._lastPathMetricAt && now - this._lastPathMetricAt < 1000) return;
    this._lastPathMetricAt = now;
    this.api.reportPathMetric({
      state: ev.state,
      from: ev.from,
      to: ev.to,
      reason: ev.reason,
      attemptMode: ev.attemptMode,
      natMapping: ev.natMapping,
      at: ev.at,
    }).catch(() => {});
  }

  _onMeshEvent(type, payload) {
    if (type === 'chain-bank') {
      this._handleChainBankNotice(payload);
      return;
    }
    if (type === 'path') {
      this._reportPathMetric(payload);
      return;
    }
    if (type === 'link') {
      if (!payload || !payload.open || !this.lobby || !this.mesh) return;
      if (this.session && this.session.mode === 'host') {
        // A peer's DataChannel just (re)opened: make sure it has the latest snapshot.
        this.session.resendSync();
      } else if (!this.session && !this._isHost() && this.screen === 'lobby') {
        this.mesh.sendTo(this.mesh.hostPeerId, { k: 'hello' });
      }
      return;
    }
    if (type === 'peers') {
      if (!this.lobby) return;
      const l = this.lobby;
      const prevIds = new Set(l.peers.map((p) => p.peerId));
      const prevHost = l.hostPeerId;
      l.peers = payload.peers || [];
      l.hostPeerId = payload.hostPeerId || null;
      if (this.chain && !this.chain.closed) {
        try { this.chain.reconcile(l.peers); } catch (err) { console.warn('chain reconcile failed', err); }
      }
      const newIds = new Set(l.peers.map((p) => p.peerId));
      const chainNative = !!(this.session && this.session.isChainNative);
      if (chainNative) {
        // Chain sessions follow the room host for coordination only; BFT miner liveness and
        // continuation handle failures without legacy host-authoritative migration.
        try { this.session.setHostPeerId?.(l.hostPeerId); } catch { /* ignore */ }
      }
      if (this.session && this.session.mode === 'host' && !chainNative) {
        let hadNewPeer = false;
        for (const id of newIds) if (!prevIds.has(id)) hadNewPeer = true;
        for (const id of prevIds) if (!newIds.has(id)) this.session.handlePeerLeft(id);
        if (hadNewPeer) this.session.resendSync();
      }
      if (this.screen === 'lobby') this._renderLobbyPeers();
      if (this.screen === 'party') {
        if (chainNative) return;
        const hostChanged = payload.hostChanged || (prevHost && prevHost !== l.hostPeerId);
        if (hostChanged && this.session && this.session.mode === 'guest') {
          this._onHostChangedInParty(prevHost || payload.prevHost || null);
          return;
        }
      }
      return;
    }
    if (type === 'kicked') {
      if (!this.lobby) return;
      if (payload && payload.peerId === this.lobby.peerId) {
        this._leaveToHome('你已被房主移出房间');
      } else if (this.screen === 'lobby') {
        this._renderLobbyPeers();
      }
      return;
    }
    if (type === 'fatal') {
      this._leaveToHome('与服务器的连接已失效，请重新加入房间');
      return;
    }
    if (type === 'message') {
      this._onMeshMessage(payload.from, payload.data);
    }
  }

  /**
   * The room's host left (explicit leave or timeout) while we were in the party view.
   * - New host (me): adopt my latest synced state, turn the departed host's seat into a bot
   *   and keep the game running (no more "everyone back to lobby").
   * - Other guests: stay in the party and wait briefly for the new host's sync; fall back to
   *   the lobby only if no host takes over.
   */
  _onHostChangedInParty(prevHost) {
    const l = this.lobby;
    if (!l) return;
    if (l.hostPeerId && l.hostPeerId === l.peerId) {
      const st = this.session && this.session.state;
      const migrated = st ? buildHostMigrationState(st, { departedHostId: prevHost }) : null;
      if (migrated) {
        try {
          const session = new OnlineHostSession({
            mesh: this.mesh,
            myPeerId: l.peerId,
            peers: l.peers,
            getInput: (scheme) => this.input.inputFor(scheme),
            onInput: (entry) => this._recordChainPartyInput(entry),
            restoreState: migrated,
          });
          this._attachSession(session);
          this.showParty(session);
          this._patchResume({ inParty: true });
          this.toast('原房主已离开，你已成为新房主，对局继续');
          return;
        } catch (err) {
          console.warn('host migration failed', err);
        }
      }
      this._endPartyToLobby('房主已更换，本局结束，已返回大厅');
      return;
    }
    this._clearMigrateTimer();
    this._hostMigrateTimer = setTimeout(() => {
      this._hostMigrateTimer = null;
      if (!this.lobby || this.lobby.hostPeerId === this.lobby.peerId) return;
      if (this.session && this.session.mode === 'guest' && this.screen === 'party') {
        this._endPartyToLobby('房主已更换，本局结束，已返回大厅');
      }
    }, 3000);
  }

  _onMeshMessage(from, data) {
    if (!data || typeof data !== 'object') return;
    if (data.k === 'hello') {
      // A refreshed legacy guest asks for the authoritative snapshot; relay it so a stale channel can't drop it.
      if (this.session && this.session.mode === 'host' && !this.session.isChainNative) this.session.resendSync(from);
      return;
    }
    if (data.k === 'hostResume') {
      // Legacy host reloaded and asks the room for the latest snapshot it had synced to us.
      if (this.session && !this.session.isChainNative && this.session.mode === 'guest' && this.session.state && from) {
        this.mesh.sendTo(from, { k: 'resumeState', nonce: data.nonce, state: this.session.state }, { forceRelay: true });
      }
      return;
    }
    if (data.k === 'resumeState') {
      const req = this._resumeReq;
      if (!req || data.nonce !== req.nonce || !this.lobby || !this.mesh) return;
      if (typeof from !== 'string' || !this.lobby.peers.some((p) => p.peerId === from)) return;
      // One snapshot per respondent (latest wins); validation + consensus happen in pickRestoreSnapshot.
      const idx = req.responses.findIndex((r) => r.from === from);
      const entry = { from, state: data.state };
      if (idx >= 0) req.responses[idx] = entry;
      else if (req.responses.length < 16) req.responses.push(entry);
      return;
    }
    if (data.k === 'chat') {
      if (data.from) {
        this._pushChat({ from: data.from, name: data.name, text: data.text });
        return;
      }
      if (this._isHost() && this.mesh && this.lobby) {
        const peer = this.lobby.peers.find((p) => p.peerId === from);
        const msg = { k: 'chat', from, name: peer ? peer.name : '玩家', text: String(data.text || '').slice(0, 200) };
        this.mesh.sendBroadcast(msg);
        this._pushChat(msg);
      }
      return;
    }
    if (data.k === 'ladderResult') {
      // Host-broadcast ladder settlement for the finished game (guests render it in the winner overlay).
      if (!data || !Array.isArray(data.results)) return;
      this.ladderResult = data;
      if (this.screen === 'party') this._renderOverlays();
      return;
    }
    if (data.k === 'chainBindNudge') {
      // Host could not create a chain session because some seat has no bound bank key yet.
      if (!this.session && this.screen === 'lobby') this._prebindChainKey();
      return;
    }
    if (!this.session) {
      if (data.k === 'sync' && data.state && (this.screen === 'lobby')) {
        this._startGuestSession();
        if (this.session) this.session.handleMessage(from, data);
      }
      return;
    }
    // Chain-native mesh traffic (envelopes, nudges, sync) is handled by the facade's own
    // mesh subscription; never feed it into the legacy host/guest snapshot handlers.
    if (this.session.isChainNative) return;
    if (this.session.mode === 'guest' || this.session.mode === 'host') {
      this.session.handleMessage(from, data);
      if (data.k === 'sync' && this._hostMigrateTimer && this.lobby && from === this.lobby.hostPeerId && from !== this.lobby.peerId) {
        this._clearMigrateTimer();
        this.toast('新房主已接管，对局继续');
      }
    }
  }

  _startGuestSession() {
    if (!this.lobby) return;
    if (isChainPartyUrlEnabled()) return;
    if (this.session && this.session.isChainNative) return;
    this._teardownSession();
    const session = new OnlineGuestSession({
      mesh: this.mesh,
      myPeerId: this.lobby.peerId,
      onInput: (entry) => this._recordChainPartyInput(entry),
    });
    this._attachSession(session);
    this.showParty(session);
  }

  /* --------------------------- chain-bank room notices --------------------------- */

  /**
   * Serialize server room notices for the chain-native party. Notices are lightweight
   * room messages; all setup still goes through the authenticated bank HTTP endpoints.
   */
  _handleChainBankNotice(data) {
    const lobby = this.lobby;
    const mesh = this.mesh;
    this._chainNoticeQueue = (this._chainNoticeQueue || Promise.resolve())
      .then(() => this._processChainBankNotice(data, lobby, mesh))
      .catch((err) => { console.warn('chain-bank notice failed', err); });
    return this._chainNoticeQueue;
  }

  async _processChainBankNotice(data, lobby, mesh) {
    if (!isChainPartyUrlEnabled()) return;
    if (!data || typeof data !== 'object') return;
    if (!lobby || !mesh || this.lobby !== lobby || this.mesh !== mesh) return;
    const subtype = typeof data.subtype === 'string' ? data.subtype : '';
    const sid = typeof data.sessionIdHex === 'string' ? data.sessionIdHex.toLowerCase() : '';
    if (!sid || !subtype) return;
    const session = this.session;
    if (session && session.isChainNative) {
      if (this.screen !== 'party') return;
      if (!['prepare', 'activated', 'continued', 'continue-prepare', 'settled', 'cancelled', 'expired'].includes(subtype)) return;
      const known = (session.sessionIdHex || lobby.chainNativeSessionId || '').toLowerCase();
      if (subtype === 'activated' && known && known !== sid) return;
      if (subtype === 'prepare' || subtype === 'activated') {
        // Same session prepare is idempotent; a newer prepare lets the facade re-join fresh session.
        lobby.chainNativeSessionId = sid;
      }
      const preparing = session.phaseLabel === 'preparing'
        || (session.chainStatus && session.chainStatus.phaseLabel === 'preparing');
      await session.handleBankNotice(data);
      if (subtype === 'continued') {
        const now = typeof session.sessionIdHex === 'string' ? session.sessionIdHex.toLowerCase() : '';
        if (now === sid) lobby.chainNativeSessionId = sid;
      } else if (subtype === 'settled') {
        if (data.balance !== undefined && data.balance !== null) {
          this.chainAccount = { ...(this.chainAccount || {}), balance: String(data.balance) };
        }
        this._refreshChainAccount();
      } else if (subtype === 'activated') {
        this._refreshChainAccount();
      } else if ((subtype === 'cancelled' || subtype === 'expired')
        && preparing && this.session === session && this.lobby === lobby && this.screen === 'party') {
        lobby.chainNativeSessionId = null;
        this._endPartyToLobby('链对局准备已取消或超时');
      }
      return;
    }
    if (session) return; // a legacy host/guest session is active: never mix in chain notices
    if (this.screen !== 'lobby') return;
    if (subtype === 'prepare' || subtype === 'activated') {
      await this._createChainSessionFromNotice(sid);
    }
  }

  /** Passive lobby peer: create the chain session facade and join via GET session + bank endpoints. */
  async _createChainSessionFromNotice(sid) {
    const lobby = this.lobby;
    const mesh = this.mesh;
    if (!lobby || !mesh || this.session || this.screen !== 'lobby') return;
    const mod = await this._importChainPartyModule();
    if (!mod) return;
    if (this.lobby !== lobby || this.mesh !== mesh || this.session || this.screen !== 'lobby') return;
    if (!mod.shouldUseChainParty()) return;
    let session = null;
    try {
      session = this._mountChainPartyFacade(mod, sid, lobby, mesh);
      await session.joinFromNotice(sid);
    } catch (err) {
      console.warn('chain session notice join failed', err);
      if (session && this.session === session && this.lobby === lobby && /** @type {string} */ (this.screen) === 'party') {
        lobby.chainNativeSessionId = null;
        this._endPartyToLobby('');
      }
    }
  }

  _apiError(err) {
    if (err instanceof ApiError) this.toast(err.message || err.code || '请求失败');
    else this.toast('操作失败：' + (err && err.message ? err.message : err));
  }
}

const app = new App();
window.__p2pApp = app;
app.boot().catch((err) => console.error('boot failed', err));

// re-export for debugging in console
export { app, apiBase };