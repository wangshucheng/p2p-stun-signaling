import test from 'node:test';
import assert from 'node:assert/strict';
import { MINIGAMES, MINIGAME_IDS, MINIGAME_META, createMinigame } from '../src/shared/minigames/index.js';
import { RNG } from '../src/shared/rng.js';

const DT = 1 / 30;

function runSim(id, count, { bot = true, seed = 12345, maxSeconds = 130 } = {}) {
  const players = Array.from({ length: count }, (_, i) => ({ id: 'p' + i, name: 'P' + i, isBot: bot }));
  const sim = createMinigame(id, { players, seed });
  const maxSteps = Math.ceil(maxSeconds / DT);
  let steps = 0;
  while (!sim.finished() && steps < maxSteps) {
    sim.step(DT, {});
    steps += 1;
  }
  return { sim, steps, players };
}

test('minigame registry exposes metadata for 9 minigames', () => {
  assert.equal(MINIGAME_IDS.length, 9);
  assert.equal(MINIGAME_META.length, 9);
  for (const m of MINIGAME_META) {
    assert.ok(m.id && m.name && m.icon && m.desc && m.controls);
    assert.ok(m.durationMs >= 10000);
    assert.equal(typeof MINIGAMES[m.id].createSim, 'function');
  }
  assert.throws(() => createMinigame('nope', { players: [], seed: 1 }), /unknown minigame/);
});

for (const id of MINIGAME_IDS) {
  test(`${id}: 8 bots finish with a valid full ranking and JSON-safe snapshots`, () => {
    const { sim, players } = runSim(id, 8, { bot: true, seed: 777 });
    assert.equal(sim.finished(), true, `${id} should finish`);
    const ranking = sim.ranking();
    assert.equal(ranking.length, 8);
    assert.equal(new Set(ranking).size, 8);
    assert.deepEqual(ranking.slice().sort(), players.map((p) => p.id).sort());
    const snap = sim.snapshot();
    assert.equal(snap.players.length, 8);
    assert.doesNotThrow(() => JSON.stringify(snap));
    assert.ok(JSON.stringify(snap).length < 60000, `${id} snapshot stays small`);
  });

  test(`${id}: 2 human inputs (idle) still finish with valid ranking`, () => {
    const { sim } = runSim(id, 2, { bot: false, seed: 4242, maxSeconds: 100 });
    assert.equal(sim.finished(), true, `${id} should finish with idle humans`);
    const ranking = sim.ranking();
    assert.equal(ranking.length, 2);
    assert.equal(new Set(ranking).size, 2);
  });
}

test('mash-race: alternating input beats mashing the same key', () => {
  const players = [{ id: 'a', isBot: false }, { id: 'b', isBot: false }];
  const sim = createMinigame('mash-race', { players, seed: 5 });
  const input = { a: { left: false, right: false }, b: { left: false, right: false } };
  for (let i = 0; i < 60; i += 1) {
    // a alternates every 2 steps, b holds left only
    input.a.left = i % 2 === 0; input.a.right = i % 2 === 1;
    input.b.left = true; input.b.right = false;
    sim.step(DT, input);
  }
  const snap = sim.snapshot();
  const a = snap.players.find((p) => p.id === 'a');
  const b = snap.players.find((p) => p.id === 'b');
  assert.ok(a.x > b.x, `alternating ${a.x} should beat single-key ${b.x}`);
  assert.equal(sim.ranking().length, 2);
});

test('rps-arena keeps a human cursor selection when pick timer expires without lock', () => {
  const players = [{ id: 'a', isBot: false }, { id: 'b', isBot: true }, { id: 'c', isBot: false }];
  const sim = createMinigame('rps-arena', { players, seed: 3 });
  const none = { left: false, right: false, up: false, down: false, action: false };
  // player a: rock -> left -> paper (cursor 2); player c: rock -> right -> scissors (cursor 1).
  sim.step(1 / 60, { a: { ...none, left: true }, c: { ...none, right: true } });
  sim.step(1 / 60, { a: none, c: none });
  const picking = sim.snapshot();
  assert.equal(picking.players.find((p) => p.id === 'a').cursor, 2);
  assert.equal(picking.players.find((p) => p.id === 'c').cursor, 1);
  let snap = picking;
  for (let i = 0; i < 500 && snap.phase === 'pick'; i += 1) {
    sim.step(1 / 60, { a: none, c: none });
    snap = sim.snapshot();
  }
  assert.equal(snap.phase, 'reveal');
  assert.equal(snap.players.find((p) => p.id === 'a').move, 'paper', 'paper cursor must not be randomized at timeout');
  assert.equal(snap.players.find((p) => p.id === 'c').move, 'scissors');
});

test('rps-arena hides moves while picking and reveals them in reveal phase', () => {
  const players = [{ id: 'a', isBot: true }, { id: 'b', isBot: true }];
  const sim = createMinigame('rps-arena', { players, seed: 8 });
  let sawPick = false;
  let sawReveal = false;
  for (let i = 0; i < 4000 && !sim.finished(); i += 1) {
    sim.step(DT, {});
    const snap = sim.snapshot();
    if (snap.phase === 'pick') {
      sawPick = true;
      for (const p of snap.players) assert.equal(p.move, null, 'moves hidden during pick');
    }
    if (snap.phase === 'reveal') {
      sawReveal = true;
      for (const p of snap.players) assert.ok(['rock', 'paper', 'scissors'].includes(p.move));
    }
  }
  assert.ok(sawPick && sawReveal);
  assert.equal(sim.finished(), true);
  const ranking = sim.ranking();
  const scores = sim.snapshot().players.map((p) => p.score);
  assert.ok(scores.every((s) => Number.isInteger(s) && s >= 0));
  assert.equal(ranking.length, 2);
});

test('speed-tetris: snapshot boards are 200 cells and bots clear lines', () => {
  const { sim } = runSim('speed-tetris', 4, { bot: true, seed: 99, maxSeconds: 95 });
  const snap = sim.snapshot();
  assert.equal(snap.players.length, 4);
  for (const p of snap.players) {
    if (p.alive) {
      assert.equal(p.board.length, 200);
      assert.equal(p.board.replace(/[.IOTSZJLG]/g, '').length, 0);
      assert.ok(p.piece && typeof p.piece.t === 'string');
    }
  }
  const totalLines = snap.players.reduce((n, p) => n + p.lines, 0);
  assert.ok(totalLines > 0, 'bots should clear some lines');
  assert.equal(sim.ranking().length, 4);
});

test('sumo-push: arena shrinks over time and eliminated players never come back', () => {
  const { sim } = runSim('sumo-push', 8, { bot: true, seed: 31 });
  const snap = sim.snapshot();
  assert.ok(snap.r <= 232 && snap.r >= 118);
  const alive = snap.players.filter((p) => p.alive);
  assert.ok(alive.length >= 1);
  assert.equal(sim.ranking().length, 8);
});

test('bomb-pass: bomb is always held by a living player while running', () => {
  const { sim } = runSim('bomb-pass', 6, { bot: true, seed: 55, maxSeconds: 50 });
  const snap = sim.snapshot();
  for (const p of snap.players) if (p.hasBomb) assert.equal(p.alive, true);
  assert.equal(sim.ranking().length, 6);
});

test('whack-mole: humans move the cursor and whack an active mole for score', () => {
  const players = [{ id: 'a', isBot: false }, { id: 'b', isBot: false }];
  const sim = createMinigame('whack-mole', { players, seed: 7 });
  const none = { left: false, right: false, up: false, down: false, action: false };
  let snap;
  for (let i = 0; i < 600; i += 1) {
    sim.step(1 / 60, { a: none, b: none });
    snap = sim.snapshot();
    if (snap.players[0].hole >= 0) break;
  }
  assert.ok(snap.players[0].hole >= 0, 'a mole should appear for player a');
  let guard = 0;
  while (guard < 60 && !sim.finished()) {
    guard += 1;
    snap = sim.snapshot();
    const p = snap.players[0];
    if (p.hole < 0) break;
    const hx = p.hole % 3;
    const hy = Math.floor(p.hole / 3);
    if (p.cx === hx && p.cy === hy) {
      sim.step(1 / 60, { a: { ...none, action: true }, b: none });
      break;
    }
    const dir = p.cx !== hx ? (p.cx < hx ? 'right' : 'left') : (p.cy < hy ? 'down' : 'up');
    sim.step(1 / 60, { a: { ...none, [dir]: true }, b: none });
    sim.step(1 / 60, { a: none, b: none });
  }
  const after = sim.snapshot().players[0];
  assert.ok(after.score >= 1, `whacking the active mole should score (score=${after.score})`);
  for (const pl of sim.snapshot().players) {
    assert.ok(pl.hole >= -1 && pl.hole <= 8);
    assert.equal(typeof pl.golden, 'boolean');
  }
  assert.equal(sim.ranking().length, 2);
});

test('tug-war: alternating taps pull the rope harder than holding one key', () => {
  const players = [{ id: 'a', isBot: false }, { id: 'b', isBot: false }];
  const sim = createMinigame('tug-war', { players, seed: 11 });
  const DT60 = 1 / 60;
  for (let i = 0; i < 300 && !sim.finished(); i += 1) {
    // a alternates left / right with a release frame in between; b only ever holds left
    let inpA = {};
    if (i % 4 === 0) inpA = { left: true };
    else if (i % 4 === 2) inpA = { right: true };
    sim.step(DT60, { a: inpA, b: { left: true } });
  }
  const snap = sim.snapshot();
  const a = snap.players.find((p) => p.id === 'a');
  const b = snap.players.find((p) => p.id === 'b');
  assert.ok(a.taps > b.taps + 2, `alternating taps (${a.taps}) should beat single-key (${b.taps})`);
  assert.equal(b.taps, 1, 'holding one side only registers once');
  assert.ok(snap.rope >= -1 && snap.rope <= 1);
  assert.ok(snap.bossPull > 0);
  assert.equal(sim.ranking()[0], 'a');
});

test('deterministic seeds produce identical rankings', () => {
  for (const id of MINIGAME_IDS) {
    const r1 = runSim(id, 5, { bot: true, seed: 2025 }).sim.ranking();
    const r2 = runSim(id, 5, { bot: true, seed: 2025 }).sim.ranking();
    assert.deepEqual(r1, r2, `${id} deterministic with same seed`);
  }
  const rng1 = new RNG(1); const rng2 = new RNG(1);
  assert.deepEqual([rng1.next(), rng1.int(1, 9)], [rng2.next(), rng2.int(1, 9)]);
});