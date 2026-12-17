import test from 'node:test';
import assert from 'node:assert/strict';
import { GameCore } from '../src/shared/game-core.js';
import { PHASE, TURN_PHASE } from '../src/shared/constants.js';
import { isValidRestoreState, pickRestoreSnapshot, buildHostMigrationState, canonicalJson } from '../src/shared/restore.js';

function freshCore(players = 2) {
  const core = new GameCore({ settings: { boardId: 'town', minigameEveryRounds: 1, trophiesToWin: 3 }, seed: 7 });
  for (let i = 0; i < players; i += 1) core.addPlayer({ id: 'peer_' + 'abcdefgh'[i], name: 'P' + i });
  core.startGame();
  core.drainEvents();
  return core;
}

const realState = () => JSON.parse(JSON.stringify(freshCore().state));

test('isValidRestoreState accepts a real GameCore state (with and without hostId)', () => {
  const st = realState();
  assert.equal(isValidRestoreState(st), true);
  assert.equal(isValidRestoreState(st, 'peer_a'), true);
  // hostId must be one of the seats when provided
  assert.equal(isValidRestoreState(st, 'peer_zzz'), false);
  // JSON round-trip preserves validity
  assert.equal(isValidRestoreState(JSON.parse(JSON.stringify(st)), 'peer_a'), true);
});

test('isValidRestoreState rejects semantic tampering that structural checks would miss', () => {
  const cases = [
    ['bogus phase', (s) => { s.phase = 'hacked'; }],
    ['unknown board id', (s) => { s.settings.boardId = 'nope'; }],
    ['trophiesToWin out of range', (s) => { s.settings.trophiesToWin = 999; }],
    ['minigameEveryRounds out of range', (s) => { s.settings.minigameEveryRounds = 999; }],
    ['tampered board tile', (s) => { s.board.tiles[3] = { t: 'coin', delta: 9999 }; }],
    ['board id mismatch', (s) => { s.board.id = 'space'; }],
    ['out-of-range position', (s) => { s.players[0].pos = s.board.tiles.length + 5; }],
    ['negative position', (s) => { s.players[0].pos = -1; }],
    ['huge trophies', (s) => { s.players[0].trophies = 1e9; }],
    ['huge coins', (s) => { s.players[0].coins = 1e12; }],
    ['non-integer coins', (s) => { s.players[0].coins = 1.5; }],
    ['unknown item id', (s) => { s.players[0].items = ['fakeItem']; }],
    ['too many items', (s) => { s.players[0].items = ['banana', 'banana', 'banana', 'banana']; }],
    ['bad seat index', (s) => { s.players[1].seat = 5; }],
    ['duplicate player id', (s) => { s.players[1].id = s.players[0].id; }],
    ['bogus turn phase', (s) => { s.turn.phase = 'bogus'; }],
    ['idle while playing', (s) => { s.turn.phase = TURN_PHASE.IDLE; }],
    ['resolving while playing', (s) => { s.turn.phase = TURN_PHASE.RESOLVING; }],
    ['minigame phase without minigame', (s) => { s.turn.phase = TURN_PHASE.MINIGAME; s.minigame = null; }],
    ['minigame object while rolling', (s) => { s.minigame = { id: 'mashRace', index: 1, afterRoundEnd: false }; }],
    ['unknown minigame id', (s) => { s.turn.phase = TURN_PHASE.MINIGAME; s.minigame = { id: 'nope', index: 1, afterRoundEnd: false }; }],
    ['bad current seat', (s) => { s.currentSeat = 9; }],
    ['bad round', (s) => { s.round = 0; }],
    ['bad lastEventId', (s) => { s.lastEventId = -3; }],
    ['trap index out of range', (s) => { s.traps = { 9999: { ownerId: 'peer_a' } }; }],
    ['bad trap key', (s) => { s.traps = { '../x': { ownerId: 'peer_a' } }; }],
    ['pendingMinigame by unknown player', (s) => { s.pendingMinigame = { by: 'ghost' }; }],
    ['winnerId unknown', (s) => { s.phase = PHASE.FINISHED; s.winnerId = 'ghost'; }],
    ['playing with finished turn fields', (s) => { s.phase = PHASE.FINISHED; s.turn.phase = TURN_PHASE.IDLE; s.turn.itemUsed = true; s.winnerId = null; }],
  ];
  for (const [name, mutate] of cases) {
    const st = realState();
    mutate(st);
    assert.equal(isValidRestoreState(st), false, `expected rejection for: ${name}`);
  }
});

test('isValidRestoreState accepts shop phase and finished phase', () => {
  const shop = realState();
  shop.turn.phase = TURN_PHASE.SHOP;
  assert.equal(isValidRestoreState(shop), true);

  const fin = realState();
  fin.phase = PHASE.FINISHED;
  fin.turn = { phase: TURN_PHASE.IDLE, itemUsed: false, extraRoll: false, extraRollUsed: false };
  fin.winnerId = 'peer_a';
  fin.minigame = null;
  fin.pendingMinigame = null;
  assert.equal(isValidRestoreState(fin), true);
});

test('pickRestoreSnapshot prefers consensus over a single inflated lastEventId', () => {
  const honest = realState();
  honest.lastEventId = 12;
  const liar = realState();
  liar.lastEventId = 999999;
  liar.players[0].coins = 999999; // valid-looking but different content
  assert.equal(isValidRestoreState(liar), true);

  const picked = pickRestoreSnapshot([
    { from: 'g1', state: honest },
    { from: 'g2', state: JSON.parse(JSON.stringify(honest)) },
    { from: 'g3', state: liar },
  ], { hostId: 'peer_a' });
  assert.ok(picked);
  assert.equal(picked.state.lastEventId, 12);
  assert.equal(picked.state.players[0].coins, honest.players[0].coins);
  assert.equal(picked.count, 2);
  assert.deepEqual(picked.supporters.sort(), ['g1', 'g2']);

  // duplicate responses from the same peer do not count twice
  const pickedDup = pickRestoreSnapshot([
    { from: 'g1', state: honest },
    { from: 'g1', state: liar },
    { from: 'g2', state: honest },
  ], { hostId: 'peer_a' });
  assert.equal(pickedDup.state.lastEventId, 12);
  assert.equal(pickedDup.count, 2);
});

test('pickRestoreSnapshot filters invalid snapshots and handles ties / empty input', () => {
  const a = realState();
  a.lastEventId = 5;
  const b = realState();
  b.lastEventId = 9;
  const bad = realState();
  bad.turn.phase = 'bogus';

  assert.equal(pickRestoreSnapshot([{ from: 'g1', state: bad }], { hostId: 'peer_a' }), null);
  assert.equal(pickRestoreSnapshot([], { hostId: 'peer_a' }), null);
  assert.equal(pickRestoreSnapshot(null), null);
  // no majority → higher lastEventId wins
  const picked = pickRestoreSnapshot([{ from: 'g1', state: a }, { from: 'g2', state: b }], { hostId: 'peer_a' });
  assert.equal(picked.state.lastEventId, 9);
  // hostId mismatch (host not seated) filters everything
  assert.equal(pickRestoreSnapshot([{ from: 'g1', state: a }], { hostId: 'peer_zzz' }), null);
});

test('buildHostMigrationState hands the departed host seat to a bot without mutating the input', () => {
  const st = realState();
  const before = canonicalJson(st);
  const migrated = buildHostMigrationState(st, { departedHostId: 'peer_a' });
  assert.ok(migrated);
  const bot = migrated.players.find((p) => p.id === 'peer_a');
  assert.equal(bot.isBot, true);
  assert.match(bot.name, /托管/);
  assert.equal(canonicalJson(st), before, 'input state must stay untouched');
  assert.equal(isValidRestoreState(migrated), true);
  // the new host does not need a seat (spectator promoted to host still gets a valid state)
  assert.equal(buildHostMigrationState(st, { departedHostId: 'ghost' }).players.every((p) => !p.isBot || p.id !== 'ghost'), true);
  assert.equal(buildHostMigrationState({ phase: 'bogus' }, {}), null);
});

test('a full 8-player sync message fits comfortably inside the default relay byte budget', () => {
  const core = new GameCore({ settings: { boardId: 'town', minigameEveryRounds: 1, trophiesToWin: 3 }, seed: 11 });
  for (let i = 0; i < 8; i += 1) core.addPlayer({ id: 'peer_' + 'abcdefgh'[i], name: '玩家' + i });
  core.startGame();
  core.drainEvents();
  const state = JSON.parse(JSON.stringify(core.state));
  assert.equal(isValidRestoreState(state), true);
  // wrap in the guest-resume envelope too (the largest relay payload the client sends)
  const resumeBytes = Buffer.byteLength(JSON.stringify({ k: 'resumeState', nonce: 'r12345678', state }), 'utf8');
  const syncBytes = Buffer.byteLength(JSON.stringify({ k: 'sync', state }), 'utf8');
  assert.ok(syncBytes < 32768, `sync too large: ${syncBytes}`);
  assert.ok(resumeBytes < 32768, `resumeState too large: ${resumeBytes}`);
});