import { GameCore } from '/shared/game-core.js';
import { createMinigame, MINIGAMES } from '/shared/minigames/index.js';
import { ITEMS } from '/shared/items.js';
import { formatEvent } from './events-text.js';

const BLANK = { left: false, right: false, up: false, down: false, action: false };
const REPLAY_MAX = 600;

function makeListeners() {
  return { update: [], toast: [], sfx: [] };
}

function fire(list, ...args) {
  for (const fn of list) {
    try { fn(...args); } catch (err) { console.error(err); }
  }
}

/**
 * Hot-seat session: 1-4 humans share one screen and keyboard; bots fill the rest.
 * Owns the GameCore, runs minigame sims on requestAnimationFrame and drives bot turns.
 */
export class LocalSession {
  constructor({ humans = ['玩家1'], bots = 0, settings = {}, seed, getInput } = {}) {
    this.mode = 'local';
    this.core = new GameCore({ settings, seed });
    this.humanIds = [];
    humans.forEach((name, i) => {
      const id = 'h' + (i + 1);
      this.core.addPlayer({ id, name: name || '玩家' + (i + 1) });
      this.humanIds.push(id);
    });
    for (let i = 0; i < bots; i += 1) this.core.addPlayer({ id: 'b' + (i + 1), name: '机器人' + (i + 1), isBot: true });
    this.getInput = getInput || (() => BLANK);
    this.listeners = makeListeners();
    this.sim = null;
    this.mgId = null;
    this.mgMeta = null;
    this.mgIndex = 0;
    this.mgResult = null;
    this._mgControl = new Map();
    this._raf = 0;
    this._last = 0;
    this._botTimer = null;
    this._destroyed = false;
    this.onMgTick = null;
    this.replay = [];
    if (this.core.state.players.length >= 2) {
      try { this.core.startGame(); } catch (err) { console.error(err); }
    }
    this._afterMutation();
  }

  get state() { return this.core.state; }

  get mg() {
    if (!this.sim) return null;
    return { id: this.mgId, index: this.mgIndex, meta: this.mgMeta, snapshot: this.sim.snapshot() };
  }

  controlledIds() { return new Set(this.humanIds); }

  on(event, fn) {
    if (this.listeners[event]) this.listeners[event].push(fn);
  }

  _emitUpdate() { if (!this._destroyed) fire(this.listeners.update); }
  _emitToast(text) { if (text && !this._destroyed) fire(this.listeners.toast, text); }
  _emitSfx(events) { if (events && events.length && !this._destroyed) fire(this.listeners.sfx, events); }

  act(op, payload = {}) {
    if (op === 'dismissResult') {
      this.mgResult = null;
      this._emitUpdate();
      return;
    }
    const cur = this.core.currentPlayer;
    if (!cur || cur.isBot) return;
    try {
      if (op === 'roll') this.core.rollDice(cur.id);
      else if (op === 'useItem') this.core.useItem(cur.id, payload.itemId, payload.targetId);
      else if (op === 'shopBuy') this.core.shopBuy(cur.id, payload.itemId);
      else return;
    } catch (err) {
      this._emitToast(err.message || String(err));
      return;
    }
    this._afterMutation();
  }

  _recordReplay(label = '') {
    const st = this.core.state;
    const last = this.replay[this.replay.length - 1];
    if (last && last.state.lastEventId === st.lastEventId && last.state.phase === st.phase) {
      if (label && !last.label) last.label = String(label).slice(0, 90);
      return;
    }
    this.replay.push({ state: JSON.parse(JSON.stringify(st)), label: String(label || '').slice(0, 90) });
    while (this.replay.length > REPLAY_MAX) this.replay.shift();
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
    if (state.phase === 'playing' && state.turn.phase === 'minigame' && state.minigame && !this.sim) this._startMinigame();
    this._scheduleBot();
    this._emitUpdate();
  }

  _startMinigame() {
    const mg = this.core.state.minigame;
    if (!mg) return;
    const meta = MINIGAMES[mg.id];
    this.mgId = mg.id;
    this.mgMeta = meta;
    this.mgIndex = mg.index;
    const seed = (this.core.rng.int(1, 0x7fffffff)) >>> 0;
    this.sim = createMinigame(mg.id, {
      players: this.core.state.players.map((p) => ({ id: p.id, isBot: p.isBot })),
      seed,
    });
    this._mgControl = new Map();
    this.core.state.players.forEach((p) => {
      if (p.isBot) return;
      const hi = this.humanIds.indexOf(p.id);
      this._mgControl.set(p.id, (hi < 0 ? 0 : hi) % 4);
    });
    this._last = performance.now();
    this._loop();
  }

  _loop() {
    if (this._destroyed || !this.sim) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - this._last) / 1000);
    this._last = now;
    const inputs = {};
    for (const [id, scheme] of this._mgControl) inputs[id] = this.getInput(scheme);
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
    if (typeof this.onMgTick === 'function' && this.sim) {
      try { this.onMgTick(this.sim.snapshot()); } catch (err) { console.error(err); }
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
    this.listeners = makeListeners();
  }
}