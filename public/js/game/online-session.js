import { GameCore } from '/shared/game-core.js';
import { createMinigame, MINIGAMES } from '/shared/minigames/index.js';
import { ITEMS } from '/shared/items.js';
import { isValidRestoreState } from '/shared/restore.js';
import { appendReplayFrame, REPLAY_MAX_FRAMES } from '/shared/replay.js';
import { shouldSendMgInput } from '/shared/mg-input.js';
import { formatEvent } from './events-text.js';

const BLANK = { left: false, right: false, up: false, down: false, action: false };
function mgMask(input) {
  if (!input || typeof input !== 'object') return 0;
  return (input.left ? 1 : 0) | (input.right ? 2 : 0) | (input.up ? 4 : 0)
    | (input.down ? 8 : 0) | (input.action ? 16 : 0);
}
/** Snapshot broadcast cadence while a minigame runs. 10 Hz stays inside the poll/signal rate budget on the relay path. */
export const MG_SYNC_INTERVAL_MS = 100;

export { isValidRestoreState };

function fire(list, ...args) {
  for (const fn of list) {
    try { fn(...args); } catch (err) { console.error(err); }
  }
}

/**
 * Online host session: the host runs the authoritative GameCore + minigame sims,
 * accepts `intent` / `mgInput` messages from guests and broadcasts `sync` /
 * `mgsync` snapshots over the PartyMesh (DataChannel when open, relay otherwise).
 */
export class OnlineHostSession {
  constructor({ mesh = null, myPeerId = null, peers = [], botCount = 0, settings = {}, getInput = undefined, restoreState = null, onInput = null } = {}) {
    if (onInput !== null && typeof onInput !== 'function') throw new TypeError('onInput must be a function or null');
    this.mode = 'host';
    this.mesh = mesh;
    this.myPeerId = myPeerId;
    this.getInput = getInput || (() => BLANK);
    this.onInput = onInput;
    this._lastLocalMgKey = '';
    this.core = new GameCore({ settings });
    if (restoreState) {
      // Host reloaded mid-game: adopt the latest authoritative snapshot handed back by a guest.
      this.core.state = JSON.parse(JSON.stringify(restoreState));
    } else {
      for (const peer of peers) this.core.addPlayer({ id: peer.peerId, name: peer.name });
      for (let i = 0; i < botCount; i += 1) this.core.addPlayer({ id: 'b' + (i + 1), name: '机器人' + (i + 1), isBot: true });
    }
    this.listeners = { update: [], toast: [], sfx: [] };
    this.sim = null;
    this.mgId = null;
    this.mgMeta = null;
    this.mgIndex = 0;
    this.mgResult = null;
    this.guestInputs = new Map();
    this._pendingEvents = [];
    this._raf = 0;
    this._last = 0;
    this._mgBroadcastAt = 0;
    this._mgSyncIntervalMs = MG_SYNC_INTERVAL_MS;
    this._botTimer = null;
    this._destroyed = false;
    this._hasBotControl = false;
    this.replay = [];
    if (!restoreState) {
      try {
        if (this.core.state.players.length >= 2) this.core.startGame();
      } catch (err) {
        console.error('startGame failed', err);
        this._emitToast(err.message || '无法开始游戏');
      }
    }
    // Broadcast the restored snapshot immediately; if a minigame was in flight a fresh sim
    // for the same id/index starts from t=0 (the core state itself is preserved).
    this._afterMutation();
  }

  static canRestore(state, hostId = null) { return isValidRestoreState(state, hostId); }

  get state() { return this.core.state; }

  get mg() {
    if (!this.sim) return null;
    return { id: this.mgId, index: this.mgIndex, meta: this.mgMeta, snapshot: this.sim.snapshot() };
  }

  controlledIds() { return new Set([this.myPeerId]); }

  on(event, fn) {
    if (this.listeners[event]) this.listeners[event].push(fn);
  }

  _emitUpdate() { if (!this._destroyed) fire(this.listeners.update); }
  _emitToast(text) { if (text && !this._destroyed) fire(this.listeners.toast, text); }
  _emitSfx(events) { if (events && events.length && !this._destroyed) fire(this.listeners.sfx, events); }

  _noteInput(entry) {
    if (!this.onInput) return;
    try { this.onInput(entry); } catch { /* input hooks must never break gameplay */ }
  }

  _makeSync(events) {
    const state = JSON.parse(JSON.stringify(this.core.state));
    const mg = this.sim ? { id: this.mgId, index: this.mgIndex, snapshot: this.sim.snapshot() } : null;
    return { k: 'sync', state, events, mg };
  }

  _broadcastSync() {
    const events = this._pendingEvents;
    this._pendingEvents = [];
    this.mesh.sendBroadcast(this._makeSync(events));
  }

  /**
   * Re-send the full snapshot (a peer just joined or a refreshed guest sent `hello`).
   * With `peerId` it goes to that peer via signaling relay so a stale DataChannel cannot swallow it.
   */
  resendSync(peerId = null) {
    if (this._destroyed) return;
    const msg = this._makeSync([]);
    if (peerId) this.mesh.sendTo(peerId, msg, { forceRelay: true });
    else this.mesh.sendBroadcast(msg);
  }

  /** Local UI action (host's own player). */
  act(op, payload = {}) {
    if (op === 'dismissResult') {
      this.mgResult = null;
      this._emitUpdate();
      return;
    }
    this._applyAs(this.myPeerId, op, payload, true);
  }

  _applyAs(peerId, op, payload = {}, fromLocal = false) {
    try {
      if (op === 'roll') this.core.rollDice(peerId);
      else if (op === 'useItem') this.core.useItem(peerId, payload.itemId, payload.targetId);
      else if (op === 'shopBuy') this.core.shopBuy(peerId, payload.itemId);
      else return false;
    } catch (err) {
      const msg = err.message || '操作失败';
      if (fromLocal) this._emitToast(msg);
      else this.mesh.sendTo(peerId, { k: 'error', message: msg });
      return false;
    }
    if (peerId === this.myPeerId) {
      this._noteInput({ source: 'turn', op, itemId: payload.itemId, targetId: payload.targetId });
    }
    this._afterMutation();
    return true;
  }

  handleMessage(from, data) {
    if (!data || typeof data !== 'object' || this._destroyed) return;
    if (data.k === 'intent') {
      this._applyAs(from, data.op, data, false);
    } else if (data.k === 'mgInput') {
      if (data.mgIndex === this.mgIndex && this.core.getPlayer(from)) this.guestInputs.set(from, data.input || BLANK);
    }
  }

  handlePeerLeft(peerId) {
    const p = this.core.getPlayer(peerId);
    if (!p || p.isBot) return;
    if (this.core.state.phase !== 'playing') return;
    p.isBot = true;
    p.name = (p.name + '(托管)').slice(0, 24);
    this.guestInputs.delete(peerId);
    this._afterMutation();
  }

  _recordReplay(label = '') {
    appendReplayFrame(this.replay, this.core.state, label, REPLAY_MAX_FRAMES);
  }

  _afterMutation() {
    const state = this.core.state;
    const events = this.core.drainEvents();
    const labels = [];
    for (const ev of events) {
      const text = formatEvent(state, ev);
      if (text) labels.push(text);
      this._emitToast(text);
    }
    if (events.length) this._emitSfx(events);
    this._recordReplay(labels.join('；'));
    this._pendingEvents.push(...events);
    if (state.phase === 'playing' && state.turn.phase === 'minigame' && state.minigame && !this.sim) this._startMinigame();
    this._scheduleBot();
    this._broadcastSync();
    this._emitUpdate();
  }

  _startMinigame() {
    const mg = this.core.state.minigame;
    if (!mg) return;
    const meta = MINIGAMES[mg.id];
    this.mgId = mg.id;
    this.mgMeta = meta;
    this.mgIndex = mg.index;
    this.guestInputs.clear();
    this._lastLocalMgKey = '';
    const seed = (this.core.rng.int(1, 0x7fffffff)) >>> 0;
    this.sim = createMinigame(mg.id, {
      players: this.core.state.players.map((p) => ({ id: p.id, isBot: p.isBot })),
      seed,
    });
    this._last = performance.now();
    this._mgBroadcastAt = 0;
    this._loop();
  }

  _loop() {
    if (this._destroyed || !this.sim) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - this._last) / 1000);
    this._last = now;
    const inputs = {};
    const me = this.core.state.players.find((p) => p.id === this.myPeerId);
    if (me && !me.isBot) {
      const localInput = this.getInput(0);
      inputs[this.myPeerId] = localInput;
      const key = `${this.mgIndex}:${mgMask(localInput)}`;
      if (key !== this._lastLocalMgKey) {
        this._lastLocalMgKey = key;
        this._noteInput({ source: 'render', op: 'mgInput', mgId: this.mgId, mgIndex: this.mgIndex, input: localInput });
      }
    }
    for (const [id, inp] of this.guestInputs) inputs[id] = inp;
    let acc = dt;
    while (acc > 1e-4 && this.sim && !this.sim.finished()) {
      const step = Math.min(1 / 60, acc);
      this.sim.step(step, inputs);
      acc -= step;
    }
    if (this.sim && this.sim.finished()) {
      this._finishMinigame();
      return;
    }
    if (now - this._mgBroadcastAt > this._mgSyncIntervalMs && this.sim) {
      this._mgBroadcastAt = now;
      this.mesh.sendBroadcast({ k: 'mgsync', mg: { id: this.mgId, index: this.mgIndex, snapshot: this.sim.snapshot() } });
    }
    this._raf = requestAnimationFrame(() => this._loop());
  }

  _finishMinigame() {
    const sim = this.sim;
    if (!sim) return;
    const ranking = sim.ranking();
    const id = this.mgId;
    const meta = this.mgMeta;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    this.sim = null;
    this.mgId = null;
    this.mgMeta = null;
    this.guestInputs.clear();
    let res = null;
    try { res = this.core.finishMinigame(ranking); } catch (err) { console.error('finishMinigame failed', err); }
    this.mgResult = {
      id,
      title: meta ? meta.name : id,
      icon: meta ? meta.icon : '🎮',
      ranking,
      rewards: res ? res.rewards : [],
      finished: !!(res && res.finished),
      winnerId: res ? res.winnerId : null,
    };
    this._afterMutation();
  }

  _scheduleBot() {
    if (this._botTimer) { clearTimeout(this._botTimer); this._botTimer = null; }
    const st = this.core.state;
    if (this._destroyed || st.phase !== 'playing' || this.sim) return;
    if (st.turn.phase !== 'roll' && st.turn.phase !== 'shop') return;
    const cur = this.core.currentPlayer;
    if (!cur || !cur.isBot) return;
    this._botTimer = setTimeout(() => {
      this._botTimer = null;
      this._botAction();
    }, st.turn.phase === 'shop' ? 1100 : 1000);
  }

  _botAction() {
    if (this._destroyed) return;
    const cur = this.core.currentPlayer;
    const st = this.core.state;
    if (!cur || !cur.isBot || st.phase !== 'playing' || this.sim) return;
    try {
      if (st.turn.phase === 'shop') {
        const affordable = Object.keys(ITEMS).filter((id) => ITEMS[id].cost <= cur.coins);
        if (cur.items.length < 3 && affordable.length && Math.random() < 0.75) {
          const pick = affordable[Math.floor(Math.random() * affordable.length)];
          this.core.shopBuy(cur.id, pick);
        }
        if (this.core.state.turn.phase === 'shop') this.core.shopBuy(cur.id, null);
      } else if (st.turn.phase === 'roll') {
        if (!st.turn.itemUsed && cur.items.length && Math.random() < 0.55) {
          const itemId = cur.items[Math.floor(Math.random() * cur.items.length)];
          const def = ITEMS[itemId];
          if (def) {
            if (def.target === 'other') {
              const others = st.players.filter((p) => p.id !== cur.id);
              if (others.length) this.core.useItem(cur.id, itemId, others[Math.floor(Math.random() * others.length)].id);
            } else {
              this.core.useItem(cur.id, itemId);
            }
          }
        }
        const nowCur = this.core.currentPlayer;
        if (nowCur && nowCur.id === cur.id && this.core.state.turn.phase === 'roll') this.core.rollDice(cur.id);
      }
    } catch (err) {
      console.warn('bot action failed', err);
    }
    this._afterMutation();
  }

  destroy() {
    this._destroyed = true;
    if (this._botTimer) { clearTimeout(this._botTimer); this._botTimer = null; }
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
    this.sim = null;
    this.listeners = { update: [], toast: [], sfx: [] };
  }
}

/**
 * Online guest session: renders host snapshots, sends intents + minigame input.
 */
export class OnlineGuestSession {
  constructor({ mesh = null, myPeerId = null, onInput = null } = {}) {
    if (onInput !== null && typeof onInput !== 'function') throw new TypeError('onInput must be a function or null');
    this.mode = 'guest';
    this.mesh = mesh;
    this.myPeerId = myPeerId;
    this.onInput = onInput;
    this._lastLocalMgKey = '';
    this.state = null;
    this.mg = null;
    this.mgResult = null;
    this.listeners = { update: [], toast: [], sfx: [] };
    this._destroyed = false;
    this._lastInputSent = 0;
    this.replay = [];
  }

  _recordReplay(label = '') {
    const st = this.state;
    if (!st) return;
    appendReplayFrame(this.replay, st, label, REPLAY_MAX_FRAMES);
  }

  on(event, fn) {
    if (this.listeners[event]) this.listeners[event].push(fn);
  }

  _emitUpdate() { if (!this._destroyed) fire(this.listeners.update); }
  _emitToast(text) { if (text && !this._destroyed) fire(this.listeners.toast, text); }
  _emitSfx(events) { if (events && events.length && !this._destroyed) fire(this.listeners.sfx, events); }

  _noteInput(entry) {
    if (!this.onInput) return;
    try { this.onInput(entry); } catch { /* input hooks must never break gameplay */ }
  }

  controlledIds() { return new Set([this.myPeerId]); }

  act(op, payload = {}) {
    if (op === 'dismissResult') {
      this.mgResult = null;
      this._emitUpdate();
      return;
    }
    const host = this.mesh.hostPeerId;
    if (!host) return;
    if (op === 'roll') this.mesh.sendTo(host, { k: 'intent', op: 'roll' });
    else if (op === 'useItem') this.mesh.sendTo(host, { k: 'intent', op: 'useItem', itemId: payload.itemId, targetId: payload.targetId });
    else if (op === 'shopBuy') this.mesh.sendTo(host, { k: 'intent', op: 'shopBuy', itemId: payload.itemId });
    else return;
    this._noteInput({ source: 'turn', op, itemId: payload.itemId, targetId: payload.targetId });
  }

  /**
   * Called from the render loop while a minigame is running.
   * Held keys are throttled (~22 Hz); `force` bypasses the throttle so a
   * press/release edge is sent immediately and can never be swallowed
   * (otherwise a release within 45 ms of the previous frame would be lost
   * and the host would keep the stale key state).
   * Returns true when the packet was actually handed to the mesh.
   */
  sendMgInput(input, now = 0, force = false) {
    if (!this.mg || !this.mesh.hostPeerId) return false;
    if (!shouldSendMgInput(this._lastInputSent, now, force)) return false;
    this._lastInputSent = now;
    this.mesh.sendTo(this.mesh.hostPeerId, { k: 'mgInput', mgIndex: this.mg.index, input: input || BLANK });
    const key = `${this.mg.index}:${mgMask(input)}`;
    if (key !== this._lastLocalMgKey) {
      this._lastLocalMgKey = key;
      this._noteInput({ source: 'render', op: 'mgInput', mgId: this.mg.id, mgIndex: this.mg.index, input: input || BLANK });
    }
    return true;
  }

  handleMessage(from, data) {
    if (!data || typeof data !== 'object' || this._destroyed) return;
    if (data.k === 'sync') {
      const wasFinished = !!(this.state && this.state.phase === 'finished');
      const prevMgIndex = this.mg ? this.mg.index : 0;
      this.state = data.state;
      if (data.mg) {
        this.mg = {
          id: data.mg.id,
          index: data.mg.index,
          meta: MINIGAMES[data.mg.id] || null,
          snapshot: data.mg.snapshot,
        };
      } else {
        this.mg = null;
      }
      if (wasFinished && data.state && data.state.phase === 'playing') {
        this.mgResult = null;
        this.mg = null;
      }
      const events = data.events || [];
      const labels = [];
      for (const ev of events) {
        const text = formatEvent(this.state, ev);
        if (text) { labels.push(text); this._emitToast(text); }
        if (ev.type === 'minigameEnd') {
          const meta = MINIGAMES[ev.id];
          this.mgResult = {
            id: ev.id,
            title: meta ? meta.name : ev.id,
            icon: meta ? meta.icon : '🎮',
            ranking: ev.ranking || [],
            rewards: ev.rewards || [],
            finished: false,
            winnerId: null,
          };
        }
        if (ev.type === 'gameOver' && this.mgResult) {
          this.mgResult.finished = true;
          this.mgResult.winnerId = ev.winnerId;
        }
      }
      if (events.length) this._emitSfx(events);
      this._recordReplay(labels.join('；'));
      // A sync without minigameEnd but with a cleared minigame clears stale mg
      if (!data.mg && prevMgIndex) { /* keep mgResult for overlay */ }
      this._emitUpdate();
    } else if (data.k === 'mgsync') {
      if (this.mg && data.mg && data.mg.index === this.mg.index) {
        this.mg = { ...this.mg, snapshot: data.mg.snapshot };
      }
    } else if (data.k === 'error') {
      this._emitToast(data.message || '操作失败');
    }
  }

  destroy() {
    this._destroyed = true;
    this.listeners = { update: [], toast: [], sfx: [] };
  }
}