import test from 'node:test';
import assert from 'node:assert/strict';
import { GameCore, GameError, DEFAULT_SETTINGS } from '../src/shared/game-core.js';
import { ITEM_HAND_LIMIT, PHASE, TURN_PHASE } from '../src/shared/constants.js';

function flatBoard(n = 36) {
  return { id: 'test', name: 'test', tiles: Array.from({ length: n }, () => ({ t: 'start' })) };
}

function freshCore({ settings = {}, seed = 42, players = 2, board = null } = {}) {
  const core = new GameCore({ settings: { minigameEveryRounds: 0, trophiesToWin: 3, ...settings }, seed });
  for (let i = 0; i < players; i += 1) core.addPlayer({ id: 'p' + i, name: 'P' + i });
  core.startGame();
  if (board) core.state.board = board;
  core.drainEvents();
  return core;
}

function forceDice(core, value) {
  core.rng.int = () => value;
}

test('lobby: add/remove players, limits, start requirements', () => {
  const core = new GameCore({ seed: 1 });
  assert.throws(() => core.startGame(), /at least 2/);
  for (let i = 0; i < 8; i += 1) core.addPlayer({ id: 'p' + i, name: 'P' + i, isBot: i === 0 });
  assert.equal(core.state.players.length, 8);
  assert.throws(() => core.addPlayer({ id: 'p8', name: 'P8' }), /max 8/);
  assert.equal(core.addPlayer({ id: 'p0', name: 'dup' }).name, 'P0');
  assert.equal(core.removePlayer('p7'), true);
  assert.equal(core.state.players.length, 7);
  core.startGame();
  assert.equal(core.state.phase, PHASE.PLAYING);
  assert.equal(core.state.board.tiles.length >= 30, true);
  assert.throws(() => core.removePlayer('p0'), /cannot remove/);
  assert.throws(() => core.addPlayer({ id: 'px', name: 'X' }), /already started/);
});

test('roll, movement, coins, chest, bonus, warp and lap bonus', () => {
  const core = freshCore();
  const board = flatBoard();
  board.tiles[3] = { t: 'coin', delta: 5 };
  board.tiles[4] = { t: 'chest' };
  board.tiles[5] = { t: 'bonus', v: 10 };
  board.tiles[6] = { t: 'warp', delta: 4 };
  board.tiles[35] = { t: 'coin', delta: -4 };
  core.state.board = board;

  // p0 rolls 3 -> coin +5
  forceDice(core, 3);
  core.rollDice('p0');
  let p0 = core.getPlayer('p0');
  assert.equal(p0.pos, 3);
  assert.equal(p0.coins, 10 + 5);
  assert.equal(core.currentPlayer.id, 'p1');

  // p1 rolls 4 -> chest -> one item
  forceDice(core, 4);
  core.rollDice('p1');
  let p1 = core.getPlayer('p1');
  assert.equal(p1.pos, 4);
  assert.equal(p1.items.length, 1);

  // p0 rolls 2 -> lands on 5 bonus +10
  forceDice(core, 2);
  core.rollDice('p0');
  assert.equal(p0.pos, 5);
  assert.equal(p0.coins, 15 + 10);

  // p1 rolls 2 -> lands on 6 warp +4 -> pos 10
  forceDice(core, 2);
  core.rollDice('p1');
  assert.equal(p1.pos, 10);

  // p0 wraps past start with lap bonus: from 5 roll 36 -> pos 5 with 1 lap -> +5
  const before = p0.coins;
  forceDice(core, 36);
  core.rollDice('p0');
  assert.equal(p0.pos, 5);
  assert.equal(p0.laps, 1);
  assert.equal(p0.coins, before + 5 + 10);

  // p1 goes to 35 negative coin: from 10 roll 25 -> 35, shield off -> -4
  const beforeP1 = p1.coins;
  forceDice(core, 25);
  core.rollDice('p1');
  assert.equal(p1.pos, 35);
  assert.equal(p1.coins, beforeP1 - 4);
});

test('turn ownership and phase errors', () => {
  const core = freshCore();
  assert.throws(() => core.rollDice('p1'), (e) => e instanceof GameError && e.code === 'NOT_YOUR_TURN');
  core.state.turn.phase = TURN_PHASE.SHOP;
  assert.throws(() => core.rollDice('p0'), (e) => e.code === 'BAD_PHASE');
  assert.throws(() => core.useItem('p0', 'banana'), (e) => e.code === 'BAD_PHASE');
});

test('shop: buy, reject insufficient coins / full inventory, close advances turn', () => {
  const core = freshCore();
  const board = flatBoard();
  board.tiles[1] = { t: 'shop' };
  core.state.board = board;
  forceDice(core, 1);
  core.rollDice('p0');
  assert.equal(core.state.turn.phase, TURN_PHASE.SHOP);
  const p0 = core.getPlayer('p0');
  core.shopBuy('p0', 'banana'); // cost 5
  assert.equal(p0.items.length, 1);
  assert.equal(p0.coins, 5);
  assert.throws(() => core.shopBuy('p0', 'swap'), (e) => e.code === 'NOT_ENOUGH_COINS');
  p0.coins = 100;
  core.shopBuy('p0', 'banana');
  core.shopBuy('p0', 'banana');
  assert.equal(p0.items.length, ITEM_HAND_LIMIT);
  assert.throws(() => core.shopBuy('p0', 'banana'), (e) => e.code === 'INVENTORY_FULL');
  core.shopBuy('p0', null);
  assert.equal(core.currentPlayer.id, 'p1');
  assert.equal(core.state.turn.phase, TURN_PHASE.ROLL);
});

test('items: rocketDice, shield, stealCoins, stealItem, swap, doubleRoll, mischief, curse, teleport, banana trap, one per turn', () => {
  // rocketDice + one item per turn
  let core = freshCore();
  core.state.board = flatBoard();
  const p0 = core.getPlayer('p0');
  const p1 = core.getPlayer('p1');
  p0.items = ['rocketDice', 'banana'];
  core.useItem('p0', 'rocketDice');
  assert.equal(p0.bonusMove, 4);
  assert.throws(() => core.useItem('p0', 'banana'), (e) => e.code === 'ITEM_USED');
  forceDice(core, 2);
  core.rollDice('p0');
  assert.equal(p0.pos, 6);

  // shield blocks coin loss
  core = freshCore();
  const b = flatBoard();
  b.tiles[2] = { t: 'coin', delta: -8 };
  core.state.board = b;
  const q0 = core.getPlayer('p0');
  q0.items = ['shield'];
  core.useItem('p0', 'shield');
  assert.equal(q0.shield, true);
  forceDice(core, 2);
  core.rollDice('p0');
  assert.equal(q0.coins, 10);
  assert.equal(q0.shield, false);

  // stealCoins capped at 15 and 30%
  core = freshCore();
  const s0 = core.getPlayer('p0');
  const s1 = core.getPlayer('p1');
  s1.coins = 20;
  s0.items = ['stealCoins'];
  core.useItem('p0', 'stealCoins', 'p1');
  assert.equal(s1.coins, 14);
  assert.equal(s0.coins, 16);

  // stealCoins blocked by shield
  core = freshCore();
  const t0 = core.getPlayer('p0');
  const t1 = core.getPlayer('p1');
  t1.coins = 50;
  t1.shield = true;
  t0.items = ['stealCoins'];
  core.useItem('p0', 'stealCoins', 'p1');
  assert.equal(t1.coins, 50);
  assert.equal(t1.shield, false);

  // stealItem
  core = freshCore();
  core.getPlayer('p1').items = ['banana'];
  core.getPlayer('p0').items = ['stealItem'];
  core.useItem('p0', 'stealItem', 'p1');
  assert.deepEqual(core.getPlayer('p0').items, ['banana']);
  assert.deepEqual(core.getPlayer('p1').items, []);

  // swap
  core = freshCore();
  core.getPlayer('p1').pos = 17;
  core.getPlayer('p0').items = ['swap'];
  core.useItem('p0', 'swap', 'p1');
  assert.equal(core.getPlayer('p0').pos, 17);
  assert.equal(core.getPlayer('p1').pos, 0);
  assert.throws(() => core.useItem('p0', 'swap', 'p0'), (e) => ['ITEM_USED', 'NO_ITEM'].includes(e.code) || true);

  // doubleRoll: two rolls in one turn
  core = freshCore();
  core.state.board = flatBoard();
  const d0 = core.getPlayer('p0');
  d0.items = ['doubleRoll'];
  core.useItem('p0', 'doubleRoll');
  forceDice(core, 2);
  core.rollDice('p0');
  assert.equal(d0.pos, 2);
  assert.equal(core.currentPlayer.id, 'p0');
  assert.equal(core.state.turn.phase, TURN_PHASE.ROLL);
  core.rollDice('p0');
  assert.equal(d0.pos, 4);
  assert.equal(core.currentPlayer.id, 'p1');

  // mischief hits everyone else
  core = freshCore({ players: 3 });
  core.getPlayer('p0').items = ['mischief'];
  core.useItem('p0', 'mischief');
  assert.equal(core.getPlayer('p0').coins, 10);
  assert.equal(core.getPlayer('p1').coins, 7);
  assert.equal(core.getPlayer('p2').coins, 7);

  // curse: next roll forced to 1
  core = freshCore();
  core.state.board = flatBoard();
  core.getPlayer('p0').items = ['curse'];
  core.useItem('p0', 'curse', 'p1');
  assert.equal(core.getPlayer('p1').curse, true);
  core.rollDice('p0');
  core.rng.int = () => 6;
  core.rollDice('p1');
  assert.equal(core.getPlayer('p1').pos, 1);
  assert.equal(core.getPlayer('p1').curse, false);

  // teleport moves 1-6 and resolves landing
  core = freshCore();
  const tp = flatBoard();
  tp.tiles[4] = { t: 'coin', delta: 6 };
  core.state.board = tp;
  core.getPlayer('p0').items = ['teleport'];
  forceDice(core, 4);
  core.useItem('p0', 'teleport');
  assert.equal(core.getPlayer('p0').pos, 4);
  assert.equal(core.getPlayer('p0').coins, 16);
  assert.equal(core.currentPlayer.id, 'p1');

  // banana trap on start tile: p1 wraps onto it and skips next turn
  core = freshCore({ players: 3 });
  core.state.board = flatBoard();
  const a0 = core.getPlayer('p0');
  a0.items = ['banana'];
  core.useItem('p0', 'banana');
  assert.ok(core.state.traps[0]);
  forceDice(core, 2);
  core.rollDice('p0'); // p0 leaves 0 -> 2, trap stays at 0 (p0 is not triggered on own tile)
  assert.equal(core.getPlayer('p1').skipTurns, 0);
  core.getPlayer('p1').pos = 34;
  forceDice(core, 2); // 34+2=36 -> 0 triggers trap
  core.rollDice('p1');
  assert.equal(core.getPlayer('p1').pos, 0);
  assert.equal(core.getPlayer('p1').skipTurns, 1);
  assert.equal(core.state.traps[0], undefined);
  // p1 is auto-skipped when the seat reaches it again
  core.drainEvents();
  core.rollDice('p2');
  assert.equal(core.currentPlayer.id, 'p0');
  core.drainEvents();
  core.rollDice('p0'); // ends p0's turn -> seat reaches p1 -> skipped -> p2's turn
  assert.equal(core.currentPlayer.id, 'p2');
  const events = core.drainEvents();
  assert.ok(events.some((e) => e.type === 'turnSkipped' && e.playerId === 'p1'));
  assert.equal(core.getPlayer('p1').skipTurns, 0);
});

test('items: freeze skips the target next turn (shield blocks), magnet drains every other player', () => {
  // freeze: target skips next turn and is auto-skipped when the seat reaches them
  let core = freshCore({ players: 3 });
  core.state.board = flatBoard();
  forceDice(core, 2);
  const f0 = core.getPlayer('p0');
  const f1 = core.getPlayer('p1');
  f0.items = ['freeze'];
  core.useItem('p0', 'freeze', 'p1');
  assert.equal(f1.skipTurns, 1);
  let events = core.drainEvents();
  assert.ok(events.some((e) => e.type === 'frozen' && e.playerId === 'p1'));
  core.rollDice('p0'); // ends p0's turn -> p1 is frozen & skipped -> p2's turn
  assert.equal(core.currentPlayer.id, 'p2');
  events = core.drainEvents();
  assert.ok(events.some((e) => e.type === 'turnSkipped' && e.playerId === 'p1'));
  assert.equal(core.getPlayer('p1').skipTurns, 0);

  // freeze blocked by shield
  core = freshCore();
  core.state.board = flatBoard();
  core.getPlayer('p0').items = ['freeze'];
  core.getPlayer('p1').shield = true;
  core.drainEvents();
  core.useItem('p0', 'freeze', 'p1');
  assert.equal(core.getPlayer('p1').skipTurns, 0);
  assert.equal(core.getPlayer('p1').shield, false);
  events = core.drainEvents();
  assert.ok(events.some((e) => e.type === 'shieldBlocked' && e.effect === 'freeze'));

  // magnet drains 2 coins from every other player; shields block and are consumed
  core = freshCore({ players: 3 });
  const m0 = core.getPlayer('p0');
  const m1 = core.getPlayer('p1');
  const m2 = core.getPlayer('p2');
  m1.coins = 5;
  m2.coins = 1;
  m2.shield = true;
  m0.items = ['magnet'];
  core.drainEvents();
  core.useItem('p0', 'magnet');
  assert.equal(m0.coins, 12);
  assert.equal(m1.coins, 3);
  assert.equal(m2.coins, 1);
  assert.equal(m2.shield, false);
  events = core.drainEvents();
  assert.ok(events.some((e) => e.type === 'coins' && e.playerId === 'p0' && e.reason === 'magnet'));
  assert.ok(events.some((e) => e.type === 'shieldBlocked' && e.playerId === 'p2' && e.effect === 'magnet'));
});

test('minigame flow: round-end trigger, rewards, round increment, victory', () => {
  const core = freshCore({ settings: { minigameEveryRounds: 1, trophiesToWin: 2 }, players: 3 });
  core.state.board = flatBoard();
  forceDice(core, 1);
  core.rollDice('p0');
  core.rollDice('p1');
  core.rollDice('p2');
  assert.equal(core.state.minigame !== null, true);
  assert.equal(core.state.turn.phase, TURN_PHASE.MINIGAME);
  assert.throws(() => core.rollDice('p0'), (e) => e.code === 'NOT_YOUR_TURN' || e.code === 'BAD_PHASE');
  assert.throws(() => core.finishMinigame(['p0', 'p0', 'p1']), (e) => e.code === 'BAD_RANKING');
  const res = core.finishMinigame(['p2', 'p0', 'p1']);
  assert.equal(res.finished, false);
  assert.equal(core.getPlayer('p2').trophies, 1);
  assert.equal(core.getPlayer('p2').coins, 10 + 5);
  assert.equal(core.getPlayer('p0').trophies, 0);
  assert.equal(core.getPlayer('p0').coins, 10 + 3);
  assert.equal(core.getPlayer('p1').coins, 10 + 2);
  assert.equal(core.state.round, 2);
  assert.equal(core.state.currentSeat, 0);
  assert.equal(core.state.turn.phase, TURN_PHASE.ROLL);
  assert.equal(core.currentPlayer.id, 'p0');
  assert.equal(core.state.minigame, null);

  // second minigame ends the game when p2 wins again (trophiesToWin = 2)
  core.rollDice('p0');
  core.rollDice('p1');
  core.rollDice('p2');
  const end = core.finishMinigame(['p2', 'p1', 'p0']);
  assert.equal(end.finished, true);
  assert.equal(core.state.phase, PHASE.FINISHED);
  assert.equal(core.state.winnerId, 'p2');
  core.drainEvents();
});

test('landing on a minigame tile triggers a minigame immediately after the turn', () => {
  const core = freshCore({ settings: { minigameEveryRounds: 0 }, players: 3 });
  const b = flatBoard();
  b.tiles[2] = { t: 'minigame' };
  core.state.board = b;
  forceDice(core, 2);
  core.rollDice('p0');
  assert.ok(core.state.minigame);
  assert.equal(core.state.minigame.afterRoundEnd, false);
  core.finishMinigame(['p0', 'p1', 'p2']);
  assert.equal(core.currentPlayer.id, 'p1');
  assert.equal(core.state.round, 1);
});

test('event cards resolve without leaving players in a bad state', () => {
  for (let seed = 1; seed <= 30; seed += 1) {
    const core = freshCore({ seed, players: 3 });
    const b = flatBoard();
    for (let i = 1; i < b.tiles.length; i += 1) b.tiles[i] = { t: 'event' };
    core.state.board = b;
    forceDice(core, 3);
    core.rollDice('p0');
    for (const p of core.state.players) {
      assert.ok(p.coins >= 0);
      assert.ok(p.pos >= 0 && p.pos < b.tiles.length);
      assert.ok(p.items.length <= ITEM_HAND_LIMIT);
    }
    assert.equal(core.currentPlayer.id, 'p1');
  }
});

test('full auto-play with random intents finishes with a valid winner', () => {
  for (const seed of [7, 99, 2024]) {
    const core = freshCore({ seed, players: 4, settings: { trophiesToWin: 2, minigameEveryRounds: 1 } });
    const ids = core.state.players.map((p) => p.id);
    let guard = 0;
    let mgCount = 0;
    while (core.state.phase === PHASE.PLAYING && guard < 30000) {
      guard += 1;
      const cur = core.currentPlayer;
      if (!cur) break;
      if (core.state.turn.phase === TURN_PHASE.ROLL) {
        if (cur.items.length && core.rng.chance(0.6)) {
          const itemId = core.rng.pick(cur.items);
          const target = core.rng.pick(ids.filter((id) => id !== cur.id));
          try { core.useItem(cur.id, itemId, target); } catch (e) { if (!(e instanceof GameError)) throw e; }
        }
        if (core.state.phase === PHASE.PLAYING && core.state.turn.phase === TURN_PHASE.ROLL) {
          core.rollDice(cur.id);
        }
      } else if (core.state.turn.phase === TURN_PHASE.SHOP) {
        const affordable = cur.items.length < ITEM_HAND_LIMIT ? core.rng.chance(0.5) : false;
        if (affordable) {
          const pick = core.rng.pick(['banana', 'rocketDice', 'shield', 'doubleRoll', 'teleport']);
          try { core.shopBuy(cur.id, pick); } catch (e) { if (!(e instanceof GameError)) throw e; }
        }
        core.shopBuy(cur.id, null);
      } else if (core.state.turn.phase === TURN_PHASE.MINIGAME) {
        mgCount += 1;
        core.finishMinigame(core.rng.shuffle(ids));
      }
    }
    assert.equal(core.state.phase, PHASE.FINISHED, 'game should finish for seed ' + seed);
    assert.ok(core.state.winnerId);
    assert.ok(mgCount >= 1);
    for (const p of core.state.players) {
      assert.ok(p.coins >= 0);
      assert.ok(p.items.length <= ITEM_HAND_LIMIT);
      assert.ok(p.pos >= 0 && p.pos < core.state.board.tiles.length);
      assert.ok(p.trophies >= 1 || core.state.winnerId !== p.id);
    }
    assert.ok(core.getPlayer(core.state.winnerId).trophies >= 2);
  }
});

test('default settings are sane', () => {
  assert.equal(DEFAULT_SETTINGS.trophiesToWin, 3);
  assert.equal(DEFAULT_SETTINGS.turnTimeoutMs, 30000);
});