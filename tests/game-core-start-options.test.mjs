import test from 'node:test';
import assert from 'node:assert/strict';

import { GameCore } from '../src/shared/game-core.js';

function started(seed, options) {
  const core = new GameCore({ seed });
  core.addPlayer({ id: 'a', name: 'A' });
  core.addPlayer({ id: 'b', name: 'B' });
  core.startGame(options);
  return core;
}

test('startGame({ gameId }) uses the explicit id', () => {
  const core = started(11, { gameId: 'gtest123' });
  assert.equal(core.state.gameId, 'gtest123');
});

test('startGame() without options still generates a fresh opaque game id', () => {
  const core = started(11);
  assert.equal(typeof core.state.gameId, 'string');
  assert.ok(core.state.gameId.length > 0);
  assert.match(core.state.gameId, /^g[a-z0-9]+$/);
});

test('startGame options with empty/non-string gameId fall back to generated id', () => {
  for (const bad of [{ gameId: '' }, { gameId: 42 }, { gameId: null }, {}]) {
    const core = started(11, bad);
    assert.match(core.state.gameId, /^g[a-z0-9]+$/);
    assert.notEqual(core.state.gameId, '');
  }
});