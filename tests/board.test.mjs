import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBoard, advancePosition, BOARD_DEFS } from '../src/shared/board.js';
import { ITEMS, ITEM_ORDER } from '../src/shared/items.js';
import { TILE_META, COIN_START } from '../src/shared/constants.js';

test('boards are deterministic, cyclic and use known tile types', () => {
  assert.equal(BOARD_DEFS.length, 5);
  for (const def of BOARD_DEFS) {
    const a = buildBoard(def.id);
    const b = buildBoard(def.id);
    assert.deepEqual(a, b);
    assert.equal(a.tiles.length, def.length);
    assert.equal(a.tiles[0].t, 'start');
    for (const tile of a.tiles) {
      assert.ok(TILE_META[tile.t], 'unknown tile ' + tile.t);
      if (tile.t === 'minigame') { /* ok */ }
    }
    assert.ok(a.tiles.filter((t) => t.t === 'minigame').length >= 3);
    assert.ok(a.tiles.filter((t) => t.t === 'shop').length >= 2);
  }
  assert.deepEqual(buildBoard('nonexistent'), buildBoard('town'));
});

test('advancePosition handles forward wrap, exact lap and backward moves', () => {
  assert.deepEqual(advancePosition(34, 4, 36), { pos: 2, passedStart: 1 });
  assert.deepEqual(advancePosition(10, 2, 36), { pos: 12, passedStart: 0 });
  assert.deepEqual(advancePosition(0, 36, 36), { pos: 0, passedStart: 1 });
  assert.deepEqual(advancePosition(2, -5, 36), { pos: 33, passedStart: 0 });
});

test('items catalog is complete and consistent', () => {
  assert.equal(ITEM_ORDER.length, 12);
  for (const id of ITEM_ORDER) {
    const it = ITEMS[id];
    assert.equal(it.id, id);
    assert.ok(it.name && it.desc && it.icon);
    assert.ok(it.cost > 0);
    assert.ok(['self', 'other', 'all-others'].includes(it.target));
  }
  assert.ok(ITEMS.freeze && ITEMS.magnet);
  assert.ok(COIN_START > 0);
});