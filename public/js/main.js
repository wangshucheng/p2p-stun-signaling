import { ApiClient, ApiError, apiBase } from './net/api.js';
import { PartyMesh } from './net/mesh.js';
import { InputManager, SCHEME_LABELS } from './game/input.js';
import { LocalSession } from './game/local-session.js';
import { OnlineHostSession, OnlineGuestSession } from './game/online-session.js';
import { drawBoard, PLAYER_COLORS, BOARD_W, BOARD_H } from './game/board-view.js';
import { drawMinigame, MG_W, MG_H } from './game/minigame-view.js';
import { Sfx } from './game/sfx.js';
import { ITEMS, ITEM_ORDER } from '/shared/items.js';
import { BOARD_IDS } from '/shared/constants.js';
import { MINIGAMES } from '/shared/minigames/index.js';

const BOARD_NAMES = { town: '欢乐小镇', volcano: '火山岛', candy: '糖果乐园', space: '太空站', pirate: '海盗湾' };
const LS_ID = 'pummel-p2p.playerId';
const LS_NAME = 'pummel-p2p.name';
const RESUME_KEY = 'pummel-p2p.session';
const CHAT_MAX = 80;

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') {
      for (const [sk, sv] of Object.entries(v)) {
        if (sk.startsWith('--')) el.style.setProperty(sk, sv);
        else el.style[sk] = sv;
      }
    } else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  return el;
}

function randomPlayerId() {
  let s = '';
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 12; i += 1) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return 'u-' + s;
}

class App {
  constructor() {
    this.root = document.getElementById('app');
    this.input = new InputManager();
    this.api = new ApiClient();
    this.me = this._loadIdentity();
    this.caps = { maxPeers: 8, nameMaxLen: 24, roomNameMaxLen: 40 };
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
    this.replay = null;
    // ?relay=1 forces all peer traffic over the server signaling relay (exercises the
    // TURN-less/symmetric-NAT fallback path without needing a real coturn instance).
    let forceRelay = !!window.__P2P_FORCE_RELAY__;
    try { forceRelay = forceRelay || new URLSearchParams(location.search).get('relay') === '1'; } catch { /* ignore */ }
    this.forceRelay = forceRelay;
  }

  _loadIdentity() {
    let playerId = '';
    let name = '';
    try {
      playerId = localStorage.getItem(LS_ID) || '';
      name = localStorage.getItem(LS_NAME) || '';
    } catch { /* storage may be unavailable */ }
    if (!/^[A-Za-z0-9_-]{6,48}$/.test(playerId)) playerId = randomPlayerId();
    if (!name) name = '玩家' + Math.floor(100 + Math.random() * 900);
    try {
      localStorage.setItem(LS_ID, playerId);
    } catch { /* ignore */ }
    return { playerId, name: name.slice(0, 24) };
  }

  _saveName(name) {
    const clean = String(name || '').replace(/[<>]/g, '').trim().slice(0, this.caps.nameMaxLen || 24);
    if (!clean) return this.me.name;
    this.me.name = clean;
    try { localStorage.setItem(LS_NAME, clean); } catch { /* ignore */ }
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
  }

  _attachSession(session) {
    this.session = session;
    this._mgTickKey = '';
    this._lastTickSec = -1;
    session.on('update', () => {
      if (this.session === session && this.screen === 'party') this._renderPartyChrome();
    });
    session.on('toast', (text) => this.toast(text));
    session.on('sfx', (events) => this._playEventSfx(events));
  }

  /** Maps authoritative game events to synthesized sounds. */
  _playEventSfx(events) {
    if (!Array.isArray(events)) return;
    for (const ev of events) {
      if (!ev || !ev.type) continue;
      switch (ev.type) {
        case 'roll': this.sfx.play('dice'); break;
        case 'coins':
          if (ev.delta > 0) this.sfx.play('coin');
          else if (ev.reason === 'buy') this.sfx.play('buy');
          break;
        case 'itemUsed':
        case 'itemGain':
        case 'itemBought':
        case 'itemStolen': this.sfx.play('item'); break;
        case 'trap':
        case 'trapPlaced':
        case 'cursed':
        case 'frozen':
        case 'skip':
        case 'turnSkipped': this.sfx.play('bad'); break;
        case 'shieldBlocked': this.sfx.play('shield'); break;
        case 'swap': this.sfx.play('warp'); break;
        case 'eventCard': this.sfx.play('event'); break;
        case 'minigameStart': this.sfx.play('start'); break;
        case 'minigameEnd': this.sfx.play('result'); break;
        case 'gameOver': this.sfx.play('win'); break;
        default: break;
      }
    }
  }

  _teardownSession() {
    if (this.partyRaf) { cancelAnimationFrame(this.partyRaf); this.partyRaf = 0; }
    if (this.session) {
      try { this.session.destroy(); } catch { /* ignore */ }
      this.session = null;
    }
    this.partyEls = null;
    this.replay = null;
  }

  _teardownMesh() {
    if (this.mesh) {
      try { this.mesh.stop(); } catch { /* ignore */ }
      this.mesh = null;
    }
  }

  _isHost() {
    return !!(this.lobby && this.lobby.hostPeerId === this.lobby.peerId);
  }

  /* -------------------------------- boot -------------------------------- */

  async boot() {
    window.addEventListener('pagehide', () => {
      if (!this.api.token) return;
      // A guest or host with a stored resume token keeps its seat on the server across reloads;
      // explicit "leave" (leaveRoom clears the token first) still notifies the server immediately.
      if (this._isResumable()) return;
      this.api.beaconLeave();
    });
    document.addEventListener('pointerdown', (e) => {
      this.sfx.unlock();
      const btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (btn && !btn.disabled && !btn.classList.contains('touch-btn')) this.sfx.play('click');
    }, { passive: true });
    window.addEventListener('keydown', () => this.sfx.unlock(), { passive: true });
    try {
      const cfg = await this.api.getConfig();
      this.caps = { ...this.caps, ...cfg };
    } catch { /* offline tolerant: defaults stand */ }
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
   * Host reloaded mid-game: ask guests for their latest authoritative snapshot (`hostResume`),
   * pick the most advanced response (`lastEventId`) and adopt it. The current minigame, if any,
   * restarts from t=0 for the same id/index while all board/turn state is preserved.
   */
  _resumeHostState() {
    if (!this.lobby || !this.mesh || !this._isHost()) return;
    const nonce = 'r' + Math.random().toString(36).slice(2, 10);
    const req = { nonce, best: null, bestScore: -1 };
    this._resumeReq = req;
    this.mesh.sendBroadcast({ k: 'hostResume', nonce });
    this.toast('正在从队友恢复对局状态…');
    setTimeout(() => {
      if (this._resumeReq !== req) return;
      this._resumeReq = null;
      if (!this.lobby || this.screen === 'home' || this.session) return;
      const best = req.best;
      if (!best) {
        this.toast('未找到可恢复的对局快照，已回到大厅');
        return;
      }
      try {
        const session = new OnlineHostSession({
          mesh: this.mesh,
          myPeerId: this.lobby.peerId,
          peers: this.lobby.peers,
          getInput: (scheme) => this.input.inputFor(scheme),
          restoreState: best,
        });
        this._attachSession(session);
        this.showParty(session);
        this.toast(best.turn && best.turn.phase === 'minigame'
          ? '房主重连成功，对局已恢复（当前小游戏重新开始）'
          : '房主重连成功，对局已恢复');
      } catch (err) {
        console.warn('host resume failed', err);
        this.toast('恢复对局失败，已回到大厅');
      }
    }, 900);
  }

  /* -------------------------------- home -------------------------------- */

  showHome() {
    this._teardownSession();
    this._teardownMesh();
    this.api.setToken(null);
    this.lobby = null;
    this.chat = [];
    this.pendingTarget = null;
    this._setScreen('home');

    const nick = h('input', { id: 'nick', maxlength: this.caps.nameMaxLen || 24, value: this.me.name, placeholder: '输入昵称' });
    const roomName = h('input', { id: 'room-name', maxlength: this.caps.roomNameMaxLen || 40, placeholder: '例如：周五派对' });
    const roomPass = h('input', { id: 'room-pass', type: 'password', maxlength: 32, placeholder: '留空则无密码' });
    const roomMax = h('select', { id: 'room-max' }, Array.from({ length: 7 }, (_, i) => {
      const v = i + 2;
      return h('option', { value: v, selected: v === 8 }, `${v} 人`);
    }));
    const joinCode = h('input', { id: 'join-code', maxlength: 32, placeholder: '输入房间码', autocomplete: 'off' });
    const joinPass = h('input', { id: 'join-pass', type: 'password', maxlength: 32, placeholder: '房间密码（如有）' });
    const humansSel = h('select', { id: 'local-humans' }, [1, 2, 3, 4].map((v) => h('option', { value: v, selected: v === 2 }, `${v} 人`)));
    const botsSel = h('select', { id: 'local-bots' }, Array.from({ length: 8 }, (_, i) => h('option', { value: i, selected: i === 2 }, `${i} 个`)));
    const boardSel = h('select', { id: 'local-board' }, BOARD_IDS.map((id) => h('option', { value: id }, BOARD_NAMES[id] || id)));
    const trophiesSel = h('select', { id: 'local-trophies' }, [2, 3, 4, 5].map((v) => h('option', { value: v, selected: v === 3 }, `${v} 座`)));
    const roomListBox = h('div', { id: 'room-list', class: 'room-list muted' }, '加载中…');

    const syncNick = () => this._saveName(nick.value);

    const screen = h('div', { class: 'home' },
      h('header', { class: 'hero' },
        h('h1', {}, '💥 揍击派对 ', h('span', { class: 'accent' }, 'P2P')),
        h('p', { class: 'tagline' }, '欢乐派对桌游 + 迷你小游戏 · 抢道具互相坑队友，主打“友尽” · 支持本地同屏与线上联机 · 最多 8 人')
      ),
      h('div', { class: 'home-grid' },
        h('section', { class: 'card' },
          h('h2', {}, '🙋 你的昵称'),
          nick,
          h('p', { class: 'muted small' }, '昵称与本地身份保存在浏览器中。线上房间通过信令服务器 + WebRTC 直连，无 TURN 时自动走信令中继。')
        ),
        h('section', { class: 'card' },
          h('h2', {}, '🏠 创建房间'),
          h('label', {}, '房间名', roomName),
          h('label', {}, '房间密码', roomPass),
          h('label', {}, '人数上限', roomMax),
          h('button', {
            class: 'btn primary', id: 'btn-create',
            onclick: async () => {
              const name = syncNick();
              try {
                const data = await this.api.createRoom({
                  name, playerId: this.me.playerId, roomName: roomName.value.trim(),
                  password: roomPass.value.trim(), maxPeers: Number(roomMax.value),
                });
                this._onJoined(data);
              } catch (err) { this._apiError(err); }
            },
          }, '创建并进入大厅')
        ),
        h('section', { class: 'card' },
          h('h2', {}, '🚪 加入房间'),
          h('label', {}, '房间码', joinCode),
          h('label', {}, '密码', joinPass),
          h('button', {
            class: 'btn primary', id: 'btn-join',
            onclick: async () => {
              const code = joinCode.value.trim().toUpperCase();
              if (!code) { this.toast('请输入房间码'); return; }
              const name = syncNick();
              try {
                const data = await this.api.joinRoom(code, { name, playerId: this.me.playerId, password: joinPass.value.trim() });
                this._onJoined(data);
              } catch (err) { this._apiError(err); }
            },
          }, '加入房间')
        ),
        h('section', { class: 'card' },
          h('h2', {}, '🎮 本地同屏'),
          h('label', {}, '人类玩家', humansSel),
          h('label', {}, '机器人数量', botsSel),
          h('label', {}, '棋盘', boardSel),
          h('label', {}, '获胜奖杯', trophiesSel),
          h('button', {
            class: 'btn primary', id: 'btn-local',
            onclick: () => {
              syncNick();
              const n = Number(humansSel.value);
              const b = Number(botsSel.value);
              if (n + b < 2) { this.toast('至少需要 2 名玩家（人类或机器人）'); return; }
              if (n + b > 8) { this.toast('最多 8 名玩家'); return; }
              const humans = [];
              for (let i = 0; i < n; i += 1) humans.push(i === 0 ? this.me.name : `玩家${i + 1}`);
              this.localCfg = {
                humans,
                bots: b,
                settings: { boardId: boardSel.value, trophiesToWin: Number(trophiesSel.value), minigameEveryRounds: 1 },
              };
              this._launchLocal();
            },
          }, '开始本地游戏'),
          h('p', { class: 'muted small' }, '2 人以上自动开始；多人同屏键位见开局提示。')
        )
      ),
      h('section', { class: 'card rooms-card' },
        h('div', { class: 'row between' },
          h('h2', {}, '🌐 公开房间'),
          h('button', { class: 'btn small', onclick: () => this._loadRooms(roomListBox) }, '刷新')
        ),
        roomListBox
      ),
      h('footer', { class: 'home-foot muted small' }, 'Pummel Party like · 零依赖 Node 信令 + 独立 STUN + coturn TURN 支持 · v2.0')
    );
    this.root.replaceChildren(screen);
    const hash = /#room=([A-Za-z0-9_-]+)/.exec(location.hash || '');
    if (hash) joinCode.value = hash[1].toUpperCase();
    this._loadRooms(roomListBox);
  }

  _apiError(err) {
    if (err instanceof ApiError) this.toast(err.message || err.code || '请求失败');
    else this.toast('操作失败：' + (err && err.message ? err.message : err));
  }

  async _loadRooms(box) {
    if (!box) return;
    box.replaceChildren(h('div', { class: 'muted' }, '加载中…'));
    try {
      const data = await this.api.listRooms();
      const rooms = data.rooms || [];
      box.replaceChildren();
      if (!rooms.length) {
        box.appendChild(h('div', { class: 'muted' }, '暂时没有公开房间，创建一个吧！'));
        return;
      }
      for (const r of rooms) {
        box.appendChild(h('div', { class: 'room-row' },
          h('span', { class: 'room-name' }, r.name),
          h('span', { class: 'room-code-chip' }, r.id),
          h('span', { class: 'muted' }, `${r.peers}/${r.maxPeers} 人`),
          r.hasPassword ? h('span', { class: 'badge warn' }, '🔒 密码') : null,
          r.full ? h('span', { class: 'badge' }, '已满') : null,
          h('button', {
            class: 'btn small' + (r.full ? '' : ' primary'), disabled: r.full,
            onclick: () => {
              const codeInput = document.getElementById('join-code');
              if (codeInput) { codeInput.value = r.id; codeInput.scrollIntoView({ block: 'center' }); codeInput.focus(); }
              this.toast(`已填入房间码 ${r.id}，输入密码后点击“加入房间”`);
            },
          }, r.full ? '已满' : '填入')
        ));
      }
    } catch (err) {
      box.replaceChildren(h('div', { class: 'muted' }, '无法获取房间列表：' + (err.message || err.code || '网络错误')));
    }
  }

  /* ------------------------------ local game ------------------------------ */

  _launchLocal() {
    this._teardownSession();
    const session = new LocalSession({
      ...this.localCfg,
      getInput: (scheme) => this.input.inputFor(scheme),
    });
    this._attachSession(session);
    this.showParty(session);
    if (this.localCfg.humans.length > 1) {
      this.toast('本地键位：' + this.localCfg.humans.map((name, i) => `P${i + 1} ${name}：${SCHEME_LABELS[i]}`).join(' ｜ '));
    } else {
      this.toast('操作：' + SCHEME_LABELS[0]);
    }
  }

  _leaveLocal() {
    this._teardownSession();
    this.localCfg = null;
    this.showHome();
  }

  /* ------------------------------ online lobby ------------------------------ */

  _onJoined(data, { resumed = false, wasInParty = false } = {}) {
    this._resumeReq = null;
    this.api.setToken(data.token);
    this.chat = [];
    this.lobby = {
      room: data.room,
      roomId: data.room.id,
      token: data.token,
      peerId: data.peerId,
      seq: data.seq,
      peers: data.peers || [],
      hostPeerId: data.hostPeerId,
      botCount: 0,
      settings: { boardId: 'town', trophiesToWin: 3, minigameEveryRounds: 1 },
      name: this.me.name,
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
      onEvent: (type, payload) => this._onMeshEvent(type, payload),
    });
    this.mesh.setSeq(data.seq);
    this.mesh.start();
    if (!isHost && data.hostPeerId) {
      // Ask the host for a snapshot right away: harmless in a fresh lobby, and lets a
      // late joiner (spectator) or relay-only guest get state even if a peers change was missed.
      this.mesh.sendTo(data.hostPeerId, { k: 'hello' });
    }
    if (resumed) {
      if (isHost) {
        if (wasInParty) this._resumeHostState();
      } else if (data.hostPeerId) {
        // Ask the host to re-send the authoritative snapshot (force-relayed so a stale DataChannel can't swallow it).
        this.mesh.sendTo(data.hostPeerId, { k: 'hello' });
      }
    }
    this.renderLobby();
  }

  _onMeshEvent(type, payload) {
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
      const newIds = new Set(l.peers.map((p) => p.peerId));
      if (this.session && this.session.mode === 'host') {
        let hadNewPeer = false;
        for (const id of newIds) if (!prevIds.has(id)) hadNewPeer = true;
        for (const id of prevIds) if (!newIds.has(id)) this.session.handlePeerLeft(id);
        if (hadNewPeer) this.session.resendSync();
      }
      if (this.screen === 'lobby') this._renderLobbyPeers();
      if (this.screen === 'party') {
        const hostChanged = payload.hostChanged || (prevHost && prevHost !== l.hostPeerId);
        if (hostChanged && this.session && this.session.mode === 'guest') {
          this._endPartyToLobby('房主已更换，本局结束，已返回大厅');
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

  _onMeshMessage(from, data) {
    if (!data || typeof data !== 'object') return;
    if (data.k === 'hello') {
      // A refreshed guest asks for the authoritative snapshot; relay it so a stale channel can't drop it.
      if (this.session && this.session.mode === 'host') this.session.resendSync(from);
      return;
    }
    if (data.k === 'hostResume') {
      // The host reloaded and asks the room for the latest snapshot it had synced to us.
      if (this.session && this.session.mode === 'guest' && this.session.state && from) {
        this.mesh.sendTo(from, { k: 'resumeState', nonce: data.nonce, state: this.session.state }, { forceRelay: true });
      }
      return;
    }
    if (data.k === 'resumeState') {
      const req = this._resumeReq;
      if (!req || data.nonce !== req.nonce || !this.lobby || !this.mesh) return;
      if (!this.lobby.peers.some((p) => p.peerId === from)) return;
      const st = data.state;
      if (OnlineHostSession.canRestore(st, this.lobby.peerId)) {
        const score = (Number(st.lastEventId) || 0) * 1000 + (Number(st.minigameIndex) || 0);
        if (!req.best || score >= req.bestScore) { req.best = st; req.bestScore = score; }
      }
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
    if (!this.session) {
      if (data.k === 'sync' && data.state && (this.screen === 'lobby')) {
        this._startGuestSession();
        if (this.session) this.session.handleMessage(from, data);
      }
      return;
    }
    if (this.session.mode === 'guest' || this.session.mode === 'host') {
      this.session.handleMessage(from, data);
    }
  }

  _startGuestSession() {
    if (!this.lobby) return;
    this._teardownSession();
    const session = new OnlineGuestSession({ mesh: this.mesh, myPeerId: this.lobby.peerId });
    this._attachSession(session);
    this.showParty(session);
  }

  _pushChat(msg) {
    const entry = { from: msg.from || '', name: msg.name || '玩家', text: String(msg.text || '').slice(0, 200) };
    this.chat.push(entry);
    if (this.chat.length > CHAT_MAX) this.chat.shift();
    if (this.screen === 'lobby' && this.lobbyEls && this.lobbyEls.chatLog) {
      const log = this.lobbyEls.chatLog;
      log.appendChild(h('div', { class: 'chat-line' + (entry.from && this.lobby && entry.from === this.lobby.peerId ? ' self' : '') },
        h('span', { class: 'chat-name' }, entry.name),
        h('span', { class: 'chat-text' }, '：' + entry.text)
      ));
      while (log.children.length > CHAT_MAX) log.firstChild.remove();
      log.scrollTop = log.scrollHeight;
    }
  }

  _renderChatLog() {
    const els = this.lobbyEls;
    if (!els || !els.chatLog) return;
    const log = els.chatLog;
    log.replaceChildren();
    for (const entry of this.chat) {
      log.appendChild(h('div', { class: 'chat-line' + (this.lobby && entry.from === this.lobby.peerId ? ' self' : '') },
        h('span', { class: 'chat-name' }, entry.name),
        h('span', { class: 'chat-text' }, '：' + entry.text)
      ));
    }
    log.scrollTop = log.scrollHeight;
  }

  renderLobby() {
    const l = this.lobby;
    if (!l) return;
    this._setScreen('lobby');
    const peersBox = h('div', { id: 'lobby-peers', class: 'peer-list' });
    const actionsBox = h('div', { id: 'lobby-actions', class: 'lobby-actions' });
    const settingsBox = h('div', { id: 'lobby-settings', class: 'settings-box' });
    const chatLog = h('div', { id: 'chat-log', class: 'chat-log' });
    const chatInput = h('input', { id: 'chat-input', maxlength: 200, placeholder: '说点什么…', autocomplete: 'off' });
    const chatForm = h('form', {
      class: 'chat-form',
      onsubmit: (e) => {
        e.preventDefault();
        const text = chatInput.value.trim();
        if (!text) return;
        chatInput.value = '';
        if (!this.mesh || !this.lobby) return;
        if (this._isHost()) {
          const msg = { k: 'chat', from: l.peerId, name: l.name, text: text.slice(0, 200) };
          this.mesh.sendBroadcast(msg);
          this._pushChat(msg);
        } else if (this.mesh.hostPeerId) {
          this.mesh.sendTo(this.mesh.hostPeerId, { k: 'chat', text: text.slice(0, 200) });
        }
      },
    }, chatInput, h('button', { class: 'btn small', type: 'submit' }, '发送'));

    const screen = h('div', { class: 'lobby' },
      h('header', { class: 'lobby-head' },
        h('button', { class: 'btn small', onclick: () => this.leaveRoom() }, '← 离开房间'),
        h('div', { class: 'room-code' },
          h('span', { class: 'muted' }, '房间码'),
          h('span', { class: 'code' }, l.roomId),
          h('button', {
            class: 'btn small',
            onclick: async () => {
              const url = location.origin + location.pathname + '#room=' + l.roomId;
              try {
                await navigator.clipboard.writeText(url);
                this.toast('邀请链接已复制：' + url);
              } catch {
                this.toast('邀请链接：' + url);
              }
            },
          }, '复制邀请链接')
        ),
        h('div', { class: 'muted small' }, l.room.name + (l.room.hasPassword ? ' · 🔒 密码房' : ''))
      ),
      h('div', { class: 'lobby-grid' },
        h('section', { class: 'card' },
          h('h2', {}, '👥 玩家'),
          peersBox,
          actionsBox
        ),
        h('section', { class: 'card' },
          h('h2', {}, '⚙️ 游戏设置'),
          settingsBox,
          h('p', { class: 'muted small' }, '规则：轮流掷骰沿棋盘前进，踩金币 / 道具箱 / 商店 / 事件 / 小游戏格；每轮结束进行小游戏，第一名 +1🏆；先拿够奖杯者获胜。')
        ),
        h('section', { class: 'card chat-card' },
          h('h2', {}, '💬 聊天'),
          chatLog,
          chatForm
        )
      )
    );
    this.root.replaceChildren(screen);
    this.lobbyEls = { peers: peersBox, actions: actionsBox, settings: settingsBox, chatLog };
    this._renderLobbyPeers();
    this._renderLobbySettings();
    this._renderChatLog();
  }

  _renderLobbySettings() {
    const l = this.lobby;
    const els = this.lobbyEls;
    if (!l || !els || !els.settings) return;
    const isHost = this._isHost();
    const boardSel = h('select', { disabled: !isHost, onchange: (e) => { l.settings.boardId = e.target.value; } },
      BOARD_IDS.map((id) => h('option', { value: id, selected: l.settings.boardId === id }, BOARD_NAMES[id] || id)));
    const trophySel = h('select', { disabled: !isHost, onchange: (e) => { l.settings.trophiesToWin = Number(e.target.value); } },
      [2, 3, 4, 5].map((v) => h('option', { value: v, selected: l.settings.trophiesToWin === v }, `${v} 座`)));
    els.settings.replaceChildren(
      h('label', {}, '棋盘', boardSel),
      h('label', {}, '获胜奖杯', trophySel),
      isHost ? null : h('p', { class: 'muted small' }, '只有房主可以修改设置并开始游戏。')
    );
  }

  _renderLobbyPeers() {
    const l = this.lobby;
    const els = this.lobbyEls;
    if (!l || !els || !els.peers) return;
    const isHost = this._isHost();
    const box = els.peers;
    box.replaceChildren();
    l.peers.forEach((p) => {
      const host = p.peerId === l.hostPeerId;
      const me = p.peerId === l.peerId;
      box.appendChild(h('div', { class: 'peer-row' },
        h('span', { class: 'avatar' }, host ? '👑' : '🙂'),
        h('span', { class: 'peer-name' }, p.name + (me ? '（你）' : '')),
        host ? h('span', { class: 'badge' }, '房主') : null,
        (!me && isHost) ? h('button', {
          class: 'btn small danger',
          onclick: async () => {
            try { await this.api.kick(l.roomId, p.peerId); } catch (err) { this._apiError(err); }
          },
        }, '踢出') : null
      ));
    });
    for (let i = 0; i < l.botCount; i += 1) {
      box.appendChild(h('div', { class: 'peer-row bot' },
        h('span', { class: 'avatar' }, '🤖'),
        h('span', { class: 'peer-name' }, `机器人${i + 1}`),
        h('span', { class: 'badge' }, '电脑'),
        isHost ? h('button', {
          class: 'btn small danger',
          onclick: () => { l.botCount -= 1; this._renderLobbyPeers(); },
        }, '移除') : null
      ));
    }
    const total = l.peers.length + l.botCount;
    const maxPeers = Math.min(l.room.maxPeers || 8, this.caps.maxPeers || 8);
    const actions = els.actions;
    actions.replaceChildren();
    if (isHost) {
      const canAddBot = total < maxPeers;
      actions.appendChild(h('div', { class: 'row gap wrap' },
        h('button', {
          class: 'btn small', disabled: !canAddBot,
          onclick: () => {
            if (l.peers.length + l.botCount >= maxPeers) return;
            l.botCount += 1;
            this._renderLobbyPeers();
          },
        }, '＋ 添加机器人'),
        h('button', {
          class: 'btn primary', disabled: total < 2,
          onclick: () => this._startOnlineGame(),
        }, `开始游戏（${total}/${maxPeers}）`)
      ));
      if (total < 2) actions.appendChild(h('p', { class: 'muted small' }, '至少需要 2 名玩家才能开始，可以添加机器人陪练。'));
      const allReady = h('p', { class: 'muted small' }, '好友可通过房间码或邀请链接加入；点击开始后所有玩家进入游戏。');
      actions.appendChild(allReady);
    } else {
      actions.appendChild(h('p', { class: 'waiting-hint' }, '⏳ 等待房主开始游戏…'));
    }
    this._renderLobbySettings();
  }

  _startOnlineGame() {
    const l = this.lobby;
    if (!l || !this._isHost() || !this.mesh) return;
    const total = l.peers.length + l.botCount;
    if (total < 2) { this.toast('至少需要 2 名玩家'); return; }
    this._teardownSession();
    const session = new OnlineHostSession({
      mesh: this.mesh,
      myPeerId: l.peerId,
      peers: l.peers,
      botCount: l.botCount,
      settings: { ...l.settings },
      getInput: (scheme) => this.input.inputFor(scheme),
    });
    this._attachSession(session);
    this.showParty(session);
    this._patchResume({ inParty: true });
  }

  _endPartyToLobby(message) {
    this._teardownSession();
    this.pendingTarget = null;
    if (this._isHost()) this._patchResume({ inParty: false });
    if (!this.lobby) { this.showHome(); return; }
    if (this.screen !== 'lobby') {
      this.renderLobby();
    } else {
      this._renderLobbyPeers();
      this._renderLobbySettings();
    }
    if (message) this.toast(message);
  }

  async leaveRoom() {
    this._teardownSession();
    this._teardownMesh();
    this._resumeReq = null;
    this._clearResume();
    this.localCfg = null;
    this.lobby = null;
    this.pendingTarget = null;
    if (this.api.token) { try { await this.api.leave(); } catch { /* ignore */ } }
    this.api.setToken(null);
    this.showHome();
  }

  _leaveToHome(message) {
    this.leaveRoom();
    if (message) this.toast(message);
  }

  /* ------------------------------ party view ------------------------------ */

  _soundButton() {
    return h('button', {
      class: 'btn small sound-btn', id: 'btn-sound', type: 'button',
      'aria-label': '音效开关', 'aria-pressed': String(!this.sfx.muted),
      onclick: () => this._toggleSound(this.partyEls ? this.partyEls.soundBtn : null),
    }, this.sfx.muted ? '🔇' : '🔊');
  }

  _toggleSound(btn) {
    const muted = this.sfx.toggleMuted();
    if (btn) {
      btn.textContent = muted ? '🔇' : '🔊';
      btn.setAttribute('aria-pressed', String(!muted));
    }
    this.toast(muted ? '音效已关闭' : '音效已开启');
  }

  _touchBtn(label, code, touch, aria, extra = '') {
    const btn = h('button', {
      type: 'button',
      class: `touch-btn ${extra}`.trim(),
      'aria-label': aria,
      'data-touch': touch,
    }, label);
    const press = (e) => {
      e.preventDefault();
      try { btn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      btn.classList.add('pressed');
      this.input.pressVirtual(code);
    };
    const release = () => {
      btn.classList.remove('pressed');
      this.input.releaseVirtual(code);
    };
    btn.addEventListener('pointerdown', press);
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('lostpointercapture', release);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    return btn;
  }

  /** Virtual D-pad + action button for touch devices (controls local P1 scheme: WASD + Space). */
  _touchControls() {
    return h('div', { class: 'touch-controls', id: 'touch-controls' },
      h('div', { class: 'touch-dpad' },
        this._touchBtn('▲', 'KeyW', 'up', '上'),
        this._touchBtn('◀', 'KeyA', 'left', '左'),
        this._touchBtn('▼', 'KeyS', 'down', '下'),
        this._touchBtn('▶', 'KeyD', 'right', '右'),
      ),
      h('div', { class: 'touch-action-wrap' },
        h('span', { class: 'touch-label muted small' }, 'P1 操作'),
        this._touchBtn('A', 'Space', 'action', '确认', 'big'),
      )
    );
  }

  showParty(session) {
    this._setScreen('party');
    this.pendingTarget = null;
    const boardCanvas = h('canvas', { id: 'board-canvas', class: 'board-canvas', width: BOARD_W, height: BOARD_H });
    const mgCanvas = h('canvas', { id: 'mg-canvas', class: 'mg-canvas', width: MG_W, height: MG_H });
    const mgOverlay = h('div', { class: 'mg-overlay hidden', id: 'mg-overlay' },
      h('div', { class: 'mg-head' },
        h('div', { class: 'mg-title', id: 'mg-title' }),
        h('div', { class: 'mg-timer', id: 'mg-timer' })
      ),
      mgCanvas,
      h('div', { class: 'mg-hint', id: 'mg-hint' })
    );
    const resultOverlay = h('div', { class: 'overlay hidden', id: 'result-overlay' });
    const winnerOverlay = h('div', { class: 'overlay winner hidden', id: 'winner-overlay' });
    const soundBtn = this._soundButton();
    const replayBtn = h('button', {
      class: 'btn small', id: 'btn-replay', type: 'button', title: '观看本局回放',
      onclick: () => this._openReplay(),
    }, '🎬 回放');
    const replayBar = h('div', { class: 'replay-bar hidden', id: 'replay-bar' },
      h('button', { class: 'btn small', id: 'replay-prev', type: 'button', onclick: () => this._replayStep(-1) }, '⏮'),
      h('button', { class: 'btn small primary', id: 'replay-play', type: 'button', onclick: () => this._replayToggle() }, '▶ 播放'),
      h('button', { class: 'btn small', id: 'replay-next', type: 'button', onclick: () => this._replayStep(1) }, '⏭'),
      h('span', { class: 'replay-info', id: 'replay-info' }),
      h('button', { class: 'btn small', id: 'replay-exit', type: 'button', onclick: () => this._exitReplay() }, '退出回放')
    );
    const screen = h('div', { class: 'party-screen' },
      h('header', { class: 'party-top' },
        h('button', { class: 'btn small', onclick: () => this._exitParty() }, '← 离开'),
        h('div', { class: 'party-title', id: 'party-title' }, '💥 揍击派对'),
        h('div', { class: 'party-round', id: 'party-round' }),
        replayBtn,
        soundBtn
      ),
      h('div', { class: 'party-main' },
        h('aside', { class: 'players-panel', id: 'players-panel' }),
        h('section', { class: 'stage' },
          h('div', { class: 'board-wrap' }, boardCanvas, mgOverlay, resultOverlay, winnerOverlay),
          replayBar,
          h('div', { class: 'action-panel', id: 'action-panel' }),
          this._touchControls()
        )
      )
    );
    this.root.replaceChildren(screen);
    this.replay = null;
    this.partyEls = {
      title: screen.querySelector('#party-title'),
      round: screen.querySelector('#party-round'),
      soundBtn,
      players: screen.querySelector('#players-panel'),
      action: screen.querySelector('#action-panel'),
      boardCanvas,
      boardCtx: boardCanvas.getContext('2d'),
      mgOverlay,
      mgCanvas,
      mgCtx: mgCanvas.getContext('2d'),
      mgTitle: screen.querySelector('#mg-title'),
      mgTimer: screen.querySelector('#mg-timer'),
      mgHint: screen.querySelector('#mg-hint'),
      resultOverlay,
      winnerOverlay,
      replayBar,
      replayPrev: screen.querySelector('#replay-prev'),
      replayPlay: screen.querySelector('#replay-play'),
      replayNext: screen.querySelector('#replay-next'),
      replayInfo: screen.querySelector('#replay-info'),
    };
    this._renderPartyChrome();
    this._startPartyLoop();
  }

  _exitParty() {
    if (this.session && this.session.mode === 'local') this._leaveLocal();
    else this.leaveRoom();
  }

  _startPartyLoop() {
    if (this.partyRaf) cancelAnimationFrame(this.partyRaf);
    const loop = (ts) => {
      if (this.screen !== 'party' || !this.session) return;
      const s = this.session;
      const els = this.partyEls;
      if (!els) return;
      const st = s.state;
      const mg = s.mg;
      if (this.replay) {
        const rp = this.replay;
        if (!rp.lastTs) rp.lastTs = ts;
        if (rp.playing && ts - rp.lastTs >= 650) {
          rp.lastTs = ts;
          if (rp.idx < rp.frames.length - 1) rp.idx += 1;
          if (rp.idx >= rp.frames.length - 1) rp.playing = false;
          this._syncReplayBar();
        }
        const frame = rp.frames[rp.idx];
        els.mgOverlay.classList.add('hidden');
        els.boardCanvas.classList.remove('dim');
        if (frame) drawBoard(els.boardCtx, frame.state, { t: ts / 1000, replay: true });
        this.partyRaf = requestAnimationFrame(loop);
        return;
      }
      if (mg) {
        els.mgOverlay.classList.remove('hidden');
        els.boardCanvas.classList.add('dim');
        const meta = mg.meta || (mg.id && MINIGAMES[mg.id]) || null;
        els.mgTitle.textContent = meta ? `${meta.icon || '🎮'} ${meta.name}` : (mg.id || '小游戏');
        let timerText = '';
        if (mg.snapshot && meta) {
          const total = meta.durationMs / 1000;
          const left = Math.max(0, total - (mg.snapshot.t || 0));
          timerText = `⏱ ${left.toFixed(1)}s`;
        }
        els.mgTimer.textContent = timerText;
        // Countdown ticks for the final 5 seconds of a minigame.
        if (meta && mg.snapshot) {
          const mgKey = `${mg.id}#${mg.index}`;
          if (mgKey !== this._mgTickKey) { this._mgTickKey = mgKey; this._lastTickSec = -1; }
          const left = Math.max(0, meta.durationMs / 1000 - (mg.snapshot.t || 0));
          const sec = Math.ceil(left);
          if (left > 0 && left <= 5 && sec !== this._lastTickSec) {
            this._lastTickSec = sec;
            this.sfx.play('tick');
          }
        }
        els.mgHint.textContent = meta ? `${meta.desc || ''} ｜ 操作：${meta.controls || ''}` : '';
        drawMinigame(els.mgCtx, mg, st, { t: ts / 1000 });
        if (s.mode === 'guest' && st) {
          const meP = st.players.find((p) => p.id === s.myPeerId);
          if (meP && !meP.isBot) {
            const inp = this.input.inputFor(0);
            const key = (inp.left ? 'L' : '') + (inp.right ? 'R' : '') + (inp.up ? 'U' : '') + (inp.down ? 'D' : '') + (inp.action ? 'A' : '');
            const changed = key !== this._lastMgKey;
            if (key || changed) {
              // edge changes bypass the 45ms throttle so a quick release is never dropped
              if (s.sendMgInput(inp, ts, changed)) this._lastMgKey = key;
            }
          }
        } else {
          this._lastMgKey = '';
        }
      } else {
        this._lastMgKey = '';
        this._mgTickKey = '';
        this._lastTickSec = -1;
        els.mgOverlay.classList.add('hidden');
        els.boardCanvas.classList.remove('dim');
        drawBoard(els.boardCtx, st, { t: ts / 1000 });
      }
      this.partyRaf = requestAnimationFrame(loop);
    };
    this.partyRaf = requestAnimationFrame(loop);
  }

  _renderPartyChrome() {
    const s = this.session;
    const els = this.partyEls;
    if (!s || !els) return;
    const st = s.state;
    if (!st) {
      els.title.textContent = '💥 揍击派对 · 等待同步…';
      els.round.textContent = '';
      return;
    }
    const spectator = s.mode === 'guest' && !!st && !st.players.some((p) => p.id === s.myPeerId);
    const modeLabel = s.mode === 'local' ? '本地同屏' : s.mode === 'host' ? '线上 · 房主' : spectator ? '线上 · 观战' : '线上 · 玩家';
    const boardName = st.board ? (BOARD_NAMES[st.board.id] || st.board.id) : '';
    els.title.textContent = `💥 揍击派对 · ${boardName} · ${modeLabel}${spectator ? ' 👁' : ''}`;
    els.round.textContent = st.phase === 'playing' ? `第 ${st.round} 轮` : st.phase === 'finished' ? '🏁 游戏结束' : '';
    this._renderPlayers(st);
    this._renderAction();
    this._renderOverlays();
  }

  _renderPlayers(st) {
    const els = this.partyEls;
    if (!els) return;
    const controlled = this.session.controlledIds();
    const box = els.players;
    box.replaceChildren();
    st.players.forEach((p, i) => {
      const color = PLAYER_COLORS[i % PLAYER_COLORS.length];
      const isCur = st.phase === 'playing' && st.currentSeat === i;
      const card = h('div', {
        class: 'pcard' + (isCur ? ' current' : '') + (p.id === st.winnerId ? ' winner' : ''),
        style: { '--c': color },
      },
        h('div', { class: 'pcard-top' },
          h('span', { class: 'pdot' }, p.isBot ? '🤖' : String(p.name || '?').slice(0, 1)),
          h('span', { class: 'pname' }, p.name + (controlled.has(p.id) ? ' ★' : '')),
          h('span', { class: 'pseat' }, '#' + (i + 1))
        ),
        h('div', { class: 'pstats' },
          h('span', { title: '奖杯' }, '🏆 ' + p.trophies),
          h('span', { title: '金币' }, '🪙 ' + p.coins),
          p.shield ? h('span', { title: '护盾生效中' }, '🛡️') : null,
          p.curse ? h('span', { title: '被诅咒：下次只能掷 1' }, '🧿') : null,
          p.skipTurns ? h('span', { title: '下回合暂停' }, '💤' + p.skipTurns) : null,
          p.bonusMove ? h('span', { title: '下次移动额外前进' }, '🚀' + p.bonusMove) : null
        ),
        h('div', { class: 'pitems' }, p.items.length
          ? p.items.map((id) => {
            const it = ITEMS[id];
            return h('span', { class: 'ichip', title: it ? `${it.name}：${it.desc}` : id }, it ? it.icon : '❔');
          })
          : h('span', { class: 'muted small' }, '无道具'))
      );
      box.appendChild(card);
    });
  }

  _renderAction() {
    const s = this.session;
    const els = this.partyEls;
    if (!s || !els) return;
    const st = s.state;
    const box = els.action;
    box.replaceChildren();
    if (!st) { box.appendChild(h('div', { class: 'action-hint' }, '正在同步游戏状态…')); return; }
    if (this.replay) {
      box.appendChild(h('div', { class: 'action-hint' }, '🎬 正在回放本局…请使用棋盘下方的回放控制条'));
      return;
    }
    const controlled = s.controlledIds();
    const cur = st.players[st.currentSeat];
    if (s.mode === 'guest' && !st.players.some((p) => p.id === s.myPeerId)) {
      box.appendChild(h('div', { class: 'action-hint spectator-hint' }, '👁 观战中：你正在观看本局，房主开始下一局后自动加入。'));
      if (cur) {
        box.appendChild(h('div', { class: 'muted small' },
          `第 ${st.round} 轮 · 轮到 ${cur.name}${st.turn.phase === 'minigame' ? ' · 🎮 小游戏进行中' : ''}${st.phase === 'finished' ? ' · 🏁 已结束' : ''}`));
      }
      return;
    }
    if (st.phase === 'finished') {
      box.appendChild(h('div', { class: 'action-hint' }, '🏁 游戏已结束'));
      return;
    }
    if (st.turn.phase === 'minigame') {
      box.appendChild(h('div', { class: 'action-hint' }, '🎮 小游戏进行中，使用你的键位操作！'));
      return;
    }
    if (!cur) return;
    const mine = controlled.has(cur.id) && !cur.isBot;
    if (!mine) {
      box.appendChild(h('div', { class: 'action-hint' }, cur.isBot ? `🤖 ${cur.name} 正在思考…` : `⏳ 等待 ${cur.name} 行动…`));
      if (cur.items.length) {
        box.appendChild(h('div', { class: 'muted small' }, '持有道具：' + cur.items.map((id) => (ITEMS[id] ? `${ITEMS[id].icon}${ITEMS[id].name}` : id)).join('、')));
      }
      return;
    }
    if (st.turn.phase === 'shop') {
      box.appendChild(h('div', { class: 'turn-banner' }, `🛒 ${cur.name} 的道具商店（金币 ${cur.coins}，背包 ${cur.items.length}/3）`));
      const grid = h('div', { class: 'shop-grid' });
      for (const id of ITEM_ORDER) {
        const it = ITEMS[id];
        const disabled = cur.coins < it.cost || cur.items.length >= 3;
        grid.appendChild(h('button', {
          class: 'shop-item', disabled,
          onclick: () => s.act('shopBuy', { itemId: id }),
        },
          h('span', { class: 'item-icon' }, it.icon),
          h('span', { class: 'item-name' }, `${it.name} · ${it.cost}🪙`),
          h('span', { class: 'item-desc' }, it.desc)
        ));
      }
      box.appendChild(grid);
      box.appendChild(h('div', { class: 'row gap' },
        h('button', { class: 'btn', onclick: () => s.act('shopBuy', { itemId: null }) }, '离开商店，继续回合 →')
      ));
      return;
    }
    if (st.turn.phase === 'roll') {
      box.appendChild(h('div', { class: 'turn-banner' }, `🎯 轮到 ${cur.name} 行动（第 ${st.round} 轮）`));
      if (this.pendingTarget) {
        const it = ITEMS[this.pendingTarget.itemId];
        const row = h('div', { class: 'target-row' },
          h('span', { class: 'target-label' }, `${it ? it.icon + it.name : '道具'} → 选择目标：`));
        for (const p of st.players) {
          if (p.id === cur.id) continue;
          row.appendChild(h('button', {
            class: 'btn small',
            onclick: () => {
              const t = this.pendingTarget;
              this.pendingTarget = null;
              if (t) this.session.act('useItem', { itemId: t.itemId, targetId: p.id });
              this._renderAction();
            },
          }, p.name + (p.shield ? ' 🛡️' : '')));
        }
        row.appendChild(h('button', { class: 'btn small', onclick: () => { this.pendingTarget = null; this._renderAction(); } }, '取消'));
        box.appendChild(row);
        return;
      }
      box.appendChild(h('div', { class: 'row gap wrap' },
        h('button', {
          class: 'btn primary big', onclick: () => { this.pendingTarget = null; s.act('roll'); },
        }, '🎲 掷骰子')
      ));
      if (!st.turn.itemUsed && cur.items.length) {
        const row = h('div', { class: 'item-row' });
        cur.items.forEach((id) => {
          const it = ITEMS[id];
          if (!it) return;
          row.appendChild(h('button', {
            class: 'item-btn', title: it.desc,
            onclick: () => this._onPickItem(it),
          },
            h('span', { class: 'item-icon' }, it.icon),
            h('span', { class: 'item-name' }, it.name),
            h('span', { class: 'item-desc' }, it.desc)
          ));
        });
        box.appendChild(h('div', { class: 'item-list' },
          h('div', { class: 'muted small' }, '使用道具（每回合限 1 次，掷骰前使用）：'),
          row
        ));
      }
      return;
    }
    box.appendChild(h('div', { class: 'action-hint' }, '结算中…'));
  }

  _onPickItem(it) {
    const s = this.session;
    if (!s) return;
    if (it.target === 'other') {
      this.pendingTarget = { itemId: it.id };
      this._renderAction();
      return;
    }
    this.pendingTarget = null;
    s.act('useItem', { itemId: it.id });
  }

  _renderOverlays() {
    const s = this.session;
    const els = this.partyEls;
    if (!s || !els) return;
    const st = s.state;
    if (this.replay) {
      els.winnerOverlay.classList.add('hidden');
      els.resultOverlay.classList.add('hidden');
      return;
    }
    const res = s.mgResult;
    const showWinner = !!(res && res.finished) || !!(st && st.phase === 'finished' && st.winnerId && !res);
    const showResult = !!(res && !res.finished);
    els.winnerOverlay.classList.toggle('hidden', !showWinner);
    els.resultOverlay.classList.toggle('hidden', !showResult);
    if (showWinner) {
      const winnerId = res && res.winnerId ? res.winnerId : st.winnerId;
      const wp = st.players.find((p) => p.id === winnerId);
      const btns = [];
      if (s.mode === 'local') {
        btns.push(h('button', { class: 'btn primary', onclick: () => this._launchLocal() }, '🔄 再来一局'));
        btns.push(h('button', { class: 'btn', onclick: () => this._leaveLocal() }, '返回主页'));
      } else if (s.mode === 'host') {
        btns.push(h('button', { class: 'btn primary', onclick: () => this._startOnlineGame() }, '🔄 再来一局'));
        btns.push(h('button', { class: 'btn', onclick: () => this.leaveRoom() }, '退出房间'));
      } else {
        btns.push(h('span', { class: 'muted small' }, '等待房主开始新一局…'));
        btns.push(h('button', { class: 'btn', onclick: () => this.leaveRoom() }, '退出房间'));
      }
      if (Array.isArray(s.replay) && s.replay.length > 1) {
        btns.push(h('button', { class: 'btn', id: 'btn-replay-win', onclick: () => this._openReplay() }, '🎬 观看回放'));
      }
      els.winnerOverlay.replaceChildren(
        h('div', { class: 'overlay-card winner-card' },
          h('div', { class: 'winner-trophy' }, '🏆'),
          h('h3', {}, `${wp ? wp.name : '冠军'} 获得最终胜利！`),
          h('p', { class: 'muted' }, wp ? `奖杯 ${wp.trophies} · 金币 ${wp.coins}` : ''),
          h('div', { class: 'row gap center' }, btns)
        )
      );
    }
    if (showResult) {
      els.resultOverlay.replaceChildren(
        h('div', { class: 'overlay-card' },
          h('h3', {}, `${res.icon || '🎮'} ${res.title} · 结算`),
          h('div', { class: 'result-list' }, (res.ranking || []).map((pid, i) => {
            const p = st.players.find((x) => x.id === pid);
            const rw = (res.rewards || []).find((r) => r.playerId === pid);
            return h('div', { class: 'result-row' + (i === 0 ? ' first' : '') },
              h('span', { class: 'rank' }, ['🥇', '🥈', '🥉'][i] || `#${i + 1}`),
              h('span', { class: 'rname' }, p ? p.name : pid),
              h('span', { class: 'reward' }, `${rw ? '+' + rw.coins + ' 🪙' : ''}${rw && rw.trophy ? ' +1 🏆' : ''}`)
            );
          })),
          h('button', { class: 'btn primary', onclick: () => s.act('dismissResult') }, '继续 ▶')
        )
      );
    }
  }

  /* ------------------------------- replay ------------------------------- */

  _openReplay() {
    const s = this.session;
    const els = this.partyEls;
    const frames = s && Array.isArray(s.replay) ? s.replay : [];
    if (!frames.length) { this.toast('暂无可回放的对局'); return; }
    this.replay = { frames: frames.slice(), idx: 0, playing: frames.length > 1, lastTs: 0 };
    if (els) {
      els.winnerOverlay.classList.add('hidden');
      els.resultOverlay.classList.add('hidden');
    }
    this._syncReplayBar();
  }

  _syncReplayBar() {
    const els = this.partyEls;
    const rp = this.replay;
    if (!els || !els.replayBar) return;
    els.replayBar.classList.toggle('hidden', !rp);
    if (!rp) return;
    const frame = rp.frames[rp.idx] || null;
    const st = frame && frame.state;
    const bits = [`🎬 回放 ${rp.idx + 1}/${rp.frames.length}`];
    if (st) bits.push(`第 ${st.round || 1} 轮`);
    if (frame && frame.label) bits.push(frame.label);
    els.replayInfo.textContent = bits.join(' · ');
    if (els.replayPlay) els.replayPlay.textContent = rp.playing ? '⏸ 暂停' : '▶ 播放';
    if (els.replayPrev) els.replayPrev.disabled = rp.idx <= 0;
    if (els.replayNext) els.replayNext.disabled = rp.idx >= rp.frames.length - 1;
  }

  _replayToggle() {
    const rp = this.replay;
    if (!rp) return;
    if (!rp.playing && rp.idx >= rp.frames.length - 1) rp.idx = 0;
    rp.playing = !rp.playing;
    rp.lastTs = 0;
    this._syncReplayBar();
  }

  _replayStep(delta) {
    const rp = this.replay;
    if (!rp) return;
    rp.playing = false;
    rp.idx = Math.max(0, Math.min(rp.frames.length - 1, rp.idx + delta));
    rp.lastTs = 0;
    this._syncReplayBar();
  }

  _exitReplay() {
    if (!this.replay) return;
    this.replay = null;
    this._syncReplayBar();
    this._renderAction();
    this._renderOverlays();
  }
}

const app = new App();
window.__p2pApp = app;
app.boot().catch((err) => console.error('boot failed', err));

// re-export for debugging in console
export { app, apiBase };