import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PURE_SIMS, MINIGAME_IDS } from '../src/shared/minigames/index.js';
import { chooseBoardBotOps, BOT_OP } from '../src/shared/bot-policy.js';
import { ITEM_ORDER, ITEMS } from '../src/shared/items.js';
import { RNG } from '../src/shared/rng.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeCore(over = {}) {
  return {
    phase: 'playing',
    currentSeat: 0,
    turn: { phase: 'shop', itemUsed: false },
    players: [
      { id: 'p0', isBot: false, coins: 50, items: ['rocketDice'] },
      { id: 'p1', isBot: true, coins: 5, items: [] },
      { id: 'p2', isBot: true, coins: 5, items: [] },
      { id: 'p3', isBot: true, coins: 5, items: [] },
    ],
    ...over,
  };
}

function seqRng(values) {
  let i = 0;
  return {
    calls: 0,
    next() { const v = values[Math.min(i, values.length - 1)]; i += 1; this.calls += 1; return v; },
    int(min, max) { this.calls += 1; return min; },
  };
}

test('PURE_SIMS covers exactly MINIGAME_IDS with 5 pure functions and no createSim', () => {
  assert.deepStrictEqual(Object.keys(PURE_SIMS).sort(), [...MINIGAME_IDS].sort());
  assert.equal(MINIGAME_IDS.length, 9);
  for (const id of MINIGAME_IDS) {
    const entry = PURE_SIMS[id];
    assert.deepStrictEqual(Object.keys(entry).sort(), ['createState', 'getRanking', 'getSnapshot', 'isFinished', 'stepState']);
    for (const fn of Object.values(entry)) assert.equal(typeof fn, 'function');
    assert.equal('createSim' in entry, false);
  }
});

test('chooseBoardBotOps: shop phase buys with rng<0.75 then always closes', () => {
  const cheapIdx = ITEM_ORDER.findIndex((id) => ITEMS[id].cost <= 50);
  const ops = chooseBoardBotOps(makeCore(), seqRng([0.1, 0]));
  assert.deepStrictEqual(ops, [
    { op: BOT_OP.SHOP_BUY, argA: cheapIdx, argB: 0 },
    { op: BOT_OP.SHOP_BUY, argA: 255, argB: 0 },
  ]);
  // rng >= 0.75 -> close only
  const closeOnly = chooseBoardBotOps(makeCore(), seqRng([0.9]));
  assert.deepStrictEqual(closeOnly, [{ op: BOT_OP.SHOP_BUY, argA: 255, argB: 0 }]);
  // full hand -> no buy attempt, close only
  const full = chooseBoardBotOps(makeCore({
    players: [{ id: 'p0', isBot: false, coins: 50, items: ['rocketDice', 'banana', 'shield'] }, { id: 'p1', isBot: true, coins: 5, items: [] }],
  }), seqRng([0.1]));
  assert.deepStrictEqual(full, [{ op: BOT_OP.SHOP_BUY, argA: 255, argB: 0 }]);
  // no affordable items -> no buy op, just close
  const poor = chooseBoardBotOps(makeCore({
    players: [{ id: 'p0', isBot: false, coins: 0, items: [] }, { id: 'p1', isBot: true, coins: 5, items: [] }],
  }), seqRng([0.1]));
  assert.deepStrictEqual(poor, [{ op: BOT_OP.SHOP_BUY, argA: 255, argB: 0 }]);
});

test('chooseBoardBotOps: roll phase uses item with rng<0.55 then rolls', () => {
  const rocketIdx = ITEM_ORDER.indexOf('rocketDice');
  const core = makeCore({ turn: { phase: 'roll', itemUsed: false } });
  const ops = chooseBoardBotOps(core, seqRng([0.2, 0]));
  assert.deepStrictEqual(ops, [
    { op: BOT_OP.USE_ITEM, argA: rocketIdx, argB: 0 },
    { op: BOT_OP.ROLL, argA: 0, argB: 0 },
  ]);
  const noUse = chooseBoardBotOps(core, seqRng([0.9]));
  assert.deepStrictEqual(noUse, [{ op: BOT_OP.ROLL, argA: 0, argB: 0 }]);

  // target:'other' item picks another seat index (argB !== 0 when curSeat = 0)
  const otherCore = makeCore({
    turn: { phase: 'roll', itemUsed: false },
    players: [
      { id: 'p0', isBot: false, coins: 50, items: ['stealCoins'] },
      { id: 'p1', isBot: true, coins: 5, items: [] },
      { id: 'p2', isBot: true, coins: 5, items: [] },
    ],
  });
  const otherOps = chooseBoardBotOps(otherCore, seqRng([0.1, 0, 0.7]));
  assert.equal(otherOps[0].op, BOT_OP.USE_ITEM);
  assert.equal(otherOps[0].argA, ITEM_ORDER.indexOf('stealCoins'));
  assert.notEqual(otherOps[0].argB, 0);
  assert.equal(otherOps[1].op, BOT_OP.ROLL);

  // itemUsed or empty hand -> just roll
  const used = chooseBoardBotOps(makeCore({ turn: { phase: 'roll', itemUsed: true } }), seqRng([0.1]));
  assert.deepStrictEqual(used, [{ op: BOT_OP.ROLL, argA: 0, argB: 0 }]);
  const emptyHand = chooseBoardBotOps(makeCore({
    turn: { phase: 'roll', itemUsed: false },
    players: [{ id: 'p0', isBot: false, coins: 50, items: [] }, { id: 'p1', isBot: true, coins: 5, items: [] }],
  }), seqRng([0.1]));
  assert.deepStrictEqual(emptyHand, [{ op: BOT_OP.ROLL, argA: 0, argB: 0 }]);
});

test('chooseBoardBotOps: other phases return [] and output shape is deterministic under RNG(777)', () => {
  assert.deepStrictEqual(chooseBoardBotOps(makeCore({ phase: 'finished' }), new RNG(1)), []);
  assert.deepStrictEqual(chooseBoardBotOps(makeCore({ turn: { phase: 'minigame', itemUsed: false } }), new RNG(1)), []);
  assert.deepStrictEqual(chooseBoardBotOps(makeCore({ currentSeat: 9 }), new RNG(1)), []);
  assert.deepStrictEqual(chooseBoardBotOps(null, new RNG(1)), []);

  for (const phase of ['shop', 'roll']) {
    const core = makeCore({ turn: { phase, itemUsed: false } });
    const a = chooseBoardBotOps(core, new RNG(777));
    const b = chooseBoardBotOps(core, new RNG(777));
    assert.deepStrictEqual(a, b);
    assert.ok(a.length <= 4);
    for (const op of a) {
      assert.deepStrictEqual(Object.keys(op).sort(), ['argA', 'argB', 'op']);
      assert.ok(Number.isInteger(op.op) && Number.isInteger(op.argA) && Number.isInteger(op.argB));
      if (op.op === BOT_OP.SHOP_BUY) assert.ok(op.argA === 255 || (op.argA >= 0 && op.argA <= 11));
      else assert.ok(op.argA >= 0 && op.argA <= 11, `argA ${op.argA}`);
    }
  }
});

test('bot-policy.js stays free of Math.random/Date.now and chain/node imports', () => {
  const text = fs.readFileSync(path.join(ROOT, 'src', 'shared', 'bot-policy.js'), 'utf8');
  assert.equal(/Math\.random|Date\.now/.test(text), false);
  assert.equal(/from\s+['"](node:|.*src\/chain|\.\.\/chain)/.test(text), false);
  assert.equal(/Math\.(hypot|sin|cos|tan|atan2?|asin|acos|exp|log|pow)\b/.test(text), false);
  // BOT_OP values agree with party-payload PARTY_OP (checked in later task too)
  assert.deepStrictEqual(BOT_OP, Object.freeze({ ROLL: 1, USE_ITEM: 2, SHOP_BUY: 3 }));
});