import { RNG } from './rng.js';
import { buildBoard, advancePosition } from './board.js';
import { ITEMS, ITEM_ORDER, ITEM_HAND_LIMIT } from './items.js';
import { COIN_START, START_BONUS, PHASE, TURN_PHASE } from './constants.js';
import { MINIGAME_IDS } from './minigames/index.js';

export class GameError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

export const DEFAULT_SETTINGS = {
  boardId: 'town',
  trophiesToWin: 3,
  minigameEveryRounds: 1,
  turnTimeoutMs: 30000,
};

/** Opaque per-game id used for ladder reporting idempotency (not derived from the game RNG). */
function makeGameId() {
  const t = Date.now().toString(36).slice(-6);
  const r = Math.floor(Math.random() * 0x7fffffff).toString(36);
  return ('g' + t + r).slice(0, 24);
}

/**
 * Host-authoritative Pummel-Party-style rules engine. Pure logic, no IO, no DOM.
 *
 * Flow: lobby -> playing. Turn phases: roll -> resolving -> (shop) -> [minigame] -> next turn.
 * Every state change emits an event (for UI animation / logs) and state mutations.
 */
export class GameCore {
  constructor({ settings = {}, seed = undefined } = {}) {
    this.seed = (Number(seed) >>> 0) || ((Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0);
    this.rng = new RNG(this.seed);
    this.state = {
      phase: PHASE.LOBBY,
      gameId: null,
      settings: { ...DEFAULT_SETTINGS, ...settings },
      board: null,
      players: [],
      currentSeat: 0,
      round: 1,
      turn: { phase: TURN_PHASE.IDLE, itemUsed: false, extraRoll: false, extraRollUsed: false },
      traps: {},
      pendingMinigame: null,
      minigame: null,
      minigameIndex: 0,
      winnerId: null,
      lastEventId: 0,
    };
    this.events = [];
    this.mgQueue = [];
  }

  _emit(event) {
    this.state.lastEventId += 1;
    event.eid = this.state.lastEventId;
    this.events.push(event);
    return event;
  }

  drainEvents() {
    const out = this.events;
    this.events = [];
    return out;
  }

  addPlayer({ id, name, isBot = false }) {
    if (this.state.phase !== PHASE.LOBBY) throw new GameError('ALREADY_STARTED', 'game already started');
    if (typeof id !== 'string' || !id) throw new GameError('BAD_PLAYER', 'invalid player id');
    const existing = this.getPlayer(id);
    if (existing) return existing;
    if (this.state.players.length >= 8) throw new GameError('ROOM_FULL', 'max 8 players');
    const player = {
      id, name: String(name || '玩家').slice(0, 24), isBot: !!isBot, seat: this.state.players.length,
      pos: 0, laps: 0, coins: COIN_START, trophies: 0, items: [], shield: false, curse: false,
      skipTurns: 0, bonusMove: 0,
    };
    this.state.players.push(player);
    return player;
  }

  removePlayer(id) {
    if (this.state.phase !== PHASE.LOBBY) throw new GameError('ALREADY_STARTED', 'cannot remove players after start');
    const i = this.state.players.findIndex((p) => p.id === id);
    if (i === -1) return false;
    this.state.players.splice(i, 1);
    this.state.players.forEach((p, idx) => { p.seat = idx; });
    return true;
  }

  getPlayer(id) {
    return this.state.players.find((p) => p.id === id) || null;
  }

  get currentPlayer() {
    return this.state.players[this.state.currentSeat] || null;
  }

  snapshotState() {
    return this.state;
  }

  startGame(options = {}) {
    if (this.state.phase !== PHASE.LOBBY) throw new GameError('ALREADY_STARTED', 'game already started');
    if (this.state.players.length < 2) throw new GameError('NOT_ENOUGH_PLAYERS', 'need at least 2 players');
    this.state.gameId = (options && typeof options.gameId === 'string' && options.gameId.length > 0) ? options.gameId : makeGameId();
    this.state.board = buildBoard(this.state.settings.boardId);
    this.state.phase = PHASE.PLAYING;
    this.state.currentSeat = 0;
    this.state.round = 1;
    this.state.traps = {};
    this.state.minigame = null;
    this.state.pendingMinigame = null;
    this.state.minigameIndex = 0;
    this.state.winnerId = null;
    this.mgQueue = this.rng.shuffle(MINIGAME_IDS.slice());
    this._emit({ type: 'gameStart', boardId: this.state.board.id });
    this._startTurn();
    return this.state;
  }

  _requireTurn(playerId, expectedPhase) {
    if (this.state.phase !== PHASE.PLAYING) throw new GameError('NOT_PLAYING', 'game is not running');
    const p = this.currentPlayer;
    if (!p || p.id !== playerId) throw new GameError('NOT_YOUR_TURN', 'not your turn');
    if (this.state.turn.phase !== expectedPhase) throw new GameError('BAD_PHASE', `turn phase is ${this.state.turn.phase}, expected ${expectedPhase}`);
    return p;
  }

  _startTurn() {
    const p = this.currentPlayer;
    if (!p) return;
    if (p.skipTurns > 0) {
      p.skipTurns -= 1;
      this._emit({ type: 'turnSkipped', playerId: p.id, remaining: p.skipTurns });
      this._endTurn();
      return;
    }
    this.state.turn = { phase: TURN_PHASE.ROLL, itemUsed: false, extraRoll: false, extraRollUsed: false };
    this._emit({ type: 'turnStart', playerId: p.id, round: this.state.round });
  }

  _endTurn() {
    const p = this.currentPlayer;
    this.state.turn = { phase: TURN_PHASE.IDLE, itemUsed: false, extraRoll: false, extraRollUsed: false };
    if (p) this._emit({ type: 'turnEnd', playerId: p.id });
    const wasLastSeat = this.state.currentSeat === this.state.players.length - 1;
    const freq = Math.max(0, Number(this.state.settings.minigameEveryRounds) || 0);
    const roundTrigger = wasLastSeat && freq > 0 && this.state.round % freq === 0;
    if (this.state.pendingMinigame || roundTrigger) {
      this._beginMinigame(wasLastSeat);
      return;
    }
    this._nextTurn();
  }

  _nextTurn() {
    const n = this.state.players.length;
    this.state.currentSeat = (this.state.currentSeat + 1) % n;
    if (this.state.currentSeat === 0) this.state.round += 1;
    this._startTurn();
  }

  _beginMinigame(afterRoundEnd) {
    if (this.mgQueue.length === 0) this.mgQueue = this.rng.shuffle(MINIGAME_IDS.slice());
    const id = this.mgQueue.pop();
    this.state.minigameIndex += 1;
    this.state.pendingMinigame = null;
    this.state.minigame = { id, index: this.state.minigameIndex, afterRoundEnd: !!afterRoundEnd };
    this.state.turn = { phase: TURN_PHASE.MINIGAME, itemUsed: false, extraRoll: false, extraRollUsed: false };
    this._emit({ type: 'minigameStart', id, afterRoundEnd: !!afterRoundEnd });
  }

  rollDice(playerId) {
    const p = this._requireTurn(playerId, TURN_PHASE.ROLL);
    const cursed = p.curse;
    const dice = cursed ? 1 : this.rng.int(1, 6);
    if (cursed) p.curse = false;
    const bonus = p.bonusMove || 0;
    p.bonusMove = 0;
    const steps = dice + bonus;
    this.state.turn.phase = TURN_PHASE.RESOLVING;
    this._emit({ type: 'roll', playerId, dice, bonus, steps, cursed });
    this._moveAndResolve(p, steps, 'dice');
    return steps;
  }

  useItem(playerId, itemId, targetId) {
    const p = this._requireTurn(playerId, TURN_PHASE.ROLL);
    if (this.state.turn.itemUsed) throw new GameError('ITEM_USED', 'already used an item this turn');
    const def = ITEMS[itemId];
    if (!def) throw new GameError('BAD_ITEM', 'unknown item');
    const idx = p.items.indexOf(itemId);
    if (idx === -1) throw new GameError('NO_ITEM', 'item not in inventory');
    let target = null;
    if (def.target === 'other') {
      target = this.getPlayer(targetId);
      if (!target || target.id === p.id) throw new GameError('BAD_TARGET', 'choose another player');
    }
    p.items.splice(idx, 1);
    this.state.turn.itemUsed = true;
    this._emit({ type: 'itemUsed', playerId: p.id, itemId, targetId: target ? target.id : null });

    switch (itemId) {
      case 'rocketDice':
        p.bonusMove += 4;
        break;
      case 'banana':
        this.state.traps[p.pos] = { ownerId: p.id };
        this._emit({ type: 'trapPlaced', playerId: p.id, tile: p.pos });
        break;
      case 'stealCoins': {
        const amount = Math.min(15, Math.floor(target.coins * 0.3));
        if (amount <= 0) break;
        if (target.shield) { target.shield = false; this._emit({ type: 'shieldBlocked', playerId: target.id, effect: 'steal' }); break; }
        target.coins -= amount;
        p.coins += amount;
        this._emit({ type: 'coins', playerId: target.id, delta: -amount, reason: 'stolen', coins: target.coins });
        this._emit({ type: 'coins', playerId: p.id, delta: amount, reason: 'steal', coins: p.coins });
        break;
      }
      case 'stealItem': {
        if (!target.items.length) break;
        const i = this.rng.int(0, target.items.length - 1);
        const stolen = target.items.splice(i, 1)[0];
        if (p.items.length >= ITEM_HAND_LIMIT) {
          target.items.push(stolen);
          this._emit({ type: 'inventoryFull', playerId: p.id });
          break;
        }
        p.items.push(stolen);
        this._emit({ type: 'itemStolen', playerId: p.id, targetId: target.id, itemId: stolen });
        break;
      }
      case 'swap': {
        const tmp = p.pos;
        p.pos = target.pos;
        target.pos = tmp;
        this._emit({ type: 'swap', a: p.id, b: target.id });
        break;
      }
      case 'teleport': {
        const steps = this.rng.int(1, 6);
        this.state.turn.phase = TURN_PHASE.RESOLVING;
        this._emit({ type: 'roll', playerId: p.id, dice: steps, bonus: 0, steps, source: 'teleport' });
        this._moveAndResolve(p, steps, 'teleport');
        break;
      }
      case 'shield':
        p.shield = true;
        break;
      case 'doubleRoll':
        this.state.turn.extraRoll = true;
        break;
      case 'mischief':
        for (const o of this.state.players) if (o.id !== p.id) this._changeCoins(o, -3, 'mischief');
        break;
      case 'curse':
        target.curse = true;
        this._emit({ type: 'cursed', playerId: target.id });
        break;
      case 'freeze':
        if (target.shield) {
          target.shield = false;
          this._emit({ type: 'shieldBlocked', playerId: target.id, effect: 'freeze' });
        } else {
          target.skipTurns += 1;
          this._emit({ type: 'frozen', playerId: target.id });
        }
        break;
      case 'magnet': {
        for (const o of this.state.players) {
          if (o.id === p.id) continue;
          if (o.shield) {
            o.shield = false;
            this._emit({ type: 'shieldBlocked', playerId: o.id, effect: 'magnet' });
            continue;
          }
          const take = Math.min(2, o.coins);
          if (take <= 0) continue;
          o.coins -= take;
          p.coins += take;
          this._emit({ type: 'coins', playerId: o.id, delta: -take, reason: 'magnet', coins: o.coins });
          this._emit({ type: 'coins', playerId: p.id, delta: take, reason: 'magnet', coins: p.coins });
        }
        break;
      }
      default:
        break;
    }
    return true;
  }

  _changeCoins(p, delta, reason) {
    if (delta < 0) {
      if (p.shield) {
        p.shield = false;
        this._emit({ type: 'shieldBlocked', playerId: p.id, effect: 'coins', blocked: -delta });
        return 0;
      }
      const applied = Math.max(delta, -p.coins);
      p.coins += applied;
      this._emit({ type: 'coins', playerId: p.id, delta: applied, reason, coins: p.coins });
      return applied;
    }
    p.coins += delta;
    this._emit({ type: 'coins', playerId: p.id, delta, reason, coins: p.coins });
    return delta;
  }

  _moveAndResolve(p, steps, source) {
    const len = this.state.board.tiles.length;
    const from = p.pos;
    const { pos: to, passedStart } = advancePosition(from, steps, len);
    p.pos = to;
    if (passedStart > 0) {
      p.laps += passedStart;
      const bonus = passedStart * START_BONUS;
      p.coins += bonus;
      this._emit({ type: 'coins', playerId: p.id, delta: bonus, reason: 'lap', coins: p.coins });
    }
    this._emit({ type: 'move', playerId: p.id, from, to, steps, source });
    this._resolveTile(p, to);
  }

  _resolveTile(p, idx) {
    const tile = this.state.board.tiles[idx];
    const trap = this.state.traps[idx];
    if (trap) {
      delete this.state.traps[idx];
      if (p.shield) {
        p.shield = false;
        this._emit({ type: 'shieldBlocked', playerId: p.id, effect: 'trap' });
      } else {
        p.skipTurns += 1;
        this._emit({ type: 'trap', playerId: p.id, ownerId: trap.ownerId, skip: 1 });
      }
      this._afterLanding(p);
      return;
    }
    switch (tile.t) {
      case 'start':
        break;
      case 'bonus':
        this._changeCoins(p, tile.v || 10, 'tile');
        break;
      case 'coin':
        this._changeCoins(p, tile.delta || 0, 'tile');
        break;
      case 'chest':
        if (p.items.length < ITEM_HAND_LIMIT) {
          const itemId = this.rng.pick(ITEM_ORDER);
          p.items.push(itemId);
          this._emit({ type: 'itemGain', playerId: p.id, itemId, reason: 'chest' });
        } else {
          this._changeCoins(p, 4, 'chest-full');
        }
        break;
      case 'shop':
        this.state.turn.phase = TURN_PHASE.SHOP;
        this._emit({ type: 'shopOpen', playerId: p.id, stock: ITEM_ORDER });
        return;
      case 'minigame':
        this.state.pendingMinigame = { by: p.id };
        this._emit({ type: 'minigameTile', playerId: p.id });
        break;
      case 'warp': {
        const len = this.state.board.tiles.length;
        const w = advancePosition(p.pos, tile.delta || 0, len);
        const from = p.pos;
        p.pos = w.pos;
        this._emit({ type: 'move', playerId: p.id, from, to: p.pos, steps: tile.delta || 0, source: 'warp' });
        break;
      }
      case 'event':
        this._drawEvent(p);
        break;
      default:
        break;
    }
    this._afterLanding(p);
  }

  _afterLanding(p) {
    if (this.state.turn.phase === TURN_PHASE.SHOP) return;
    if (this.state.turn.extraRoll && !this.state.turn.extraRollUsed) {
      this.state.turn.extraRollUsed = true;
      this.state.turn.phase = TURN_PHASE.ROLL;
      this.state.turn.itemUsed = true;
      this._emit({ type: 'extraRoll', playerId: p.id });
      return;
    }
    this._endTurn();
  }

  _drawEvent(p) {
    const kind = this.rng.pick(['gift', 'tax', 'jackpot', 'item', 'swap', 'toll', 'skip']);
    this._emit({ type: 'eventCard', playerId: p.id, card: kind });
    switch (kind) {
      case 'gift':
        this._changeCoins(p, 8, 'event');
        break;
      case 'tax':
        this._changeCoins(p, -5, 'event');
        break;
      case 'jackpot':
        this._changeCoins(p, 12, 'event');
        break;
      case 'item':
        if (p.items.length < ITEM_HAND_LIMIT) {
          const itemId = this.rng.pick(ITEM_ORDER);
          p.items.push(itemId);
          this._emit({ type: 'itemGain', playerId: p.id, itemId, reason: 'event' });
        } else {
          this._changeCoins(p, 4, 'event');
        }
        break;
      case 'swap': {
        const others = this.state.players.filter((o) => o.id !== p.id);
        if (others.length) {
          const o = this.rng.pick(others);
          const tmp = p.pos;
          p.pos = o.pos;
          o.pos = tmp;
          this._emit({ type: 'swap', a: p.id, b: o.id });
        }
        break;
      }
      case 'toll':
        for (const o of this.state.players) if (o.id !== p.id) this._changeCoins(o, -2, 'toll');
        break;
      case 'skip':
        if (p.shield) {
          p.shield = false;
          this._emit({ type: 'shieldBlocked', playerId: p.id, effect: 'skip' });
        } else {
          p.skipTurns += 1;
          this._emit({ type: 'skip', playerId: p.id });
        }
        break;
      default:
        break;
    }
  }

  shopBuy(playerId, itemId) {
    const p = this._requireTurn(playerId, TURN_PHASE.SHOP);
    if (itemId === null || itemId === undefined) {
      this.state.turn.phase = TURN_PHASE.RESOLVING;
      this._emit({ type: 'shopClose', playerId: p.id });
      this._afterLanding(p);
      return true;
    }
    const def = ITEMS[itemId];
    if (!def) throw new GameError('BAD_ITEM', 'unknown item');
    if (p.items.length >= ITEM_HAND_LIMIT) throw new GameError('INVENTORY_FULL', 'inventory full (max 3)');
    if (p.coins < def.cost) throw new GameError('NOT_ENOUGH_COINS', 'not enough coins');
    p.coins -= def.cost;
    p.items.push(itemId);
    this._emit({ type: 'coins', playerId: p.id, delta: -def.cost, reason: 'buy', coins: p.coins });
    this._emit({ type: 'itemBought', playerId: p.id, itemId });
    return true;
  }

  finishMinigame(ranking) {
    if (!this.state.minigame) throw new GameError('NO_MINIGAME', 'no minigame active');
    const ids = this.state.players.map((p) => p.id);
    if (!Array.isArray(ranking) || ranking.length !== ids.length || new Set(ranking).size !== ids.length || !ranking.every((id) => ids.includes(id))) {
      throw new GameError('BAD_RANKING', 'ranking must contain every player exactly once');
    }
    const mg = this.state.minigame;
    const rewards = [];
    ranking.forEach((pid, i) => {
      const p = this.getPlayer(pid);
      const trophy = i === 0 ? 1 : 0;
      const coins = i === 0 ? 5 : i === 1 ? 3 : i === 2 ? 2 : 1;
      p.trophies += trophy;
      p.coins += coins;
      rewards.push({ playerId: pid, rank: i + 1, trophy, coins });
    });
    this._emit({ type: 'minigameEnd', id: mg.id, ranking, rewards });
    this.state.minigame = null;

    const winners = this.state.players.filter((p) => p.trophies >= this.state.settings.trophiesToWin);
    if (winners.length > 0) {
      winners.sort((a, b) => b.trophies - a.trophies || b.coins - a.coins);
      this.state.winnerId = winners[0].id;
      this.state.phase = PHASE.FINISHED;
      this.state.turn = { phase: TURN_PHASE.IDLE, itemUsed: false, extraRoll: false, extraRollUsed: false };
      this._emit({ type: 'gameOver', winnerId: this.state.winnerId });
      return { finished: true, winnerId: this.state.winnerId, rewards };
    }
    if (mg.afterRoundEnd) {
      this.state.currentSeat = 0;
      this.state.round += 1;
      this._startTurn();
    } else {
      this._nextTurn();
    }
    return { finished: false, winnerId: null, rewards };
  }
}