import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as mashRace from '../src/shared/minigames/mash-race.js';
import * as tugWar from '../src/shared/minigames/tug-war.js';
import * as meteorDodge from '../src/shared/minigames/meteor-dodge.js';
import * as coinGrab from '../src/shared/minigames/coin-grab.js';
import * as whackMole from '../src/shared/minigames/whack-mole.js';
import * as sumoPush from '../src/shared/minigames/sumo-push.js';
import * as bombPass from '../src/shared/minigames/bomb-pass.js';
import * as rpsArena from '../src/shared/minigames/rps-arena.js';
import * as speedTetris from '../src/shared/minigames/speed-tetris.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DT = 1 / 60;

const P1 = {
  'mash-race': mashRace,
  'tug-war': tugWar,
  'meteor-dodge': meteorDodge,
  'coin-grab': coinGrab,
  'whack-mole': whackMole,
  'sumo-push': sumoPush,
  'bomb-pass': bombPass,
  'rps-arena': rpsArena,
  'speed-tetris': speedTetris,
};

function makePlayers(n) {
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  return names.slice(0, n).map((id, i) => ({ id, isBot: i >= 2 }));
}

function makeInputs(f, n) {
  const out = {};
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  for (let i = 0; i < Math.min(2, n); i += 1) {
    const v = (f * 7 + i * 13) % 7;
    out[names[i]] = {
      left: (v & 1) !== 0,
      right: (v & 2) !== 0,
      up: (v & 4) !== 0,
      down: (f + i * 3) % 5 === 0,
      action: (f * 3 + i) % 4 === 0,
    };
  }
  return out;
}

for (const [id, mod] of Object.entries(P1)) {
  test(`${id}: thin createSim wrapper equals pure function path frame-by-frame`, () => {
    const players = makePlayers(4);
    const seed = 12345;
    const sim = mod.createSim({ players, seed });
    const st = mod.createState({ players, seed });
    assert.equal(typeof mod.stepState, 'function');
    assert.equal(typeof mod.isFinished, 'function');
    assert.equal(typeof mod.getRanking, 'function');
    assert.equal(typeof mod.getSnapshot, 'function');
    assert.deepStrictEqual(sim.snapshot(), mod.getSnapshot(st));

    const total = Math.ceil(mod.meta.durationMs / 1000 * 60);
    for (let f = 0; f < total; f += 1) {
      const inputs = makeInputs(f, 4);
      sim.step(DT, inputs);
      const ret = mod.stepState(st, DT, inputs);
      assert.equal(ret, st, 'stepState returns the same state object');
      assert.deepStrictEqual(sim.snapshot(), mod.getSnapshot(st), `snapshot at frame ${f}`);
      assert.equal(sim.finished(), mod.isFinished(st), `finished at frame ${f}`);
      if (sim.finished()) break;
    }
    assert.deepStrictEqual(sim.ranking(), mod.getRanking(st));
    assert.equal(JSON.stringify(sim.snapshot()), JSON.stringify(mod.getSnapshot(st)));
    const ranking = mod.getRanking(st);
    assert.deepStrictEqual(ranking.slice().sort(), players.map((p) => p.id).sort());
  });

  test(`${id}: JSON deep-copy checkpoint restore mid-run is bit-identical`, () => {
    const players = makePlayers(4);
    const seed = 12345;
    const total = Math.ceil(mod.meta.durationMs / 1000 * 60);
    const checkpoints = new Set([0, Math.floor(total / 3), Math.floor((2 * total) / 3)]);

    const plain = mod.createState({ players, seed });
    for (let f = 0; f < total; f += 1) {
      mod.stepState(plain, DT, makeInputs(f, 4));
      if (mod.isFinished(plain)) break;
    }

    let st = mod.createState({ players, seed });
    for (let f = 0; f < total; f += 1) {
      if (checkpoints.has(f)) {
        const before = JSON.stringify(mod.getSnapshot(st));
        const parsed = JSON.parse(JSON.stringify(st));
        assert.equal(JSON.stringify(mod.getSnapshot(parsed)), before, `non-JSON field at checkpoint ${f}`);
        st = parsed;
      }
      mod.stepState(st, DT, makeInputs(f, 4));
      if (mod.isFinished(st)) break;
    }
    assert.deepStrictEqual(mod.getRanking(st), mod.getRanking(plain));
    assert.equal(JSON.stringify(mod.getSnapshot(st)), JSON.stringify(mod.getSnapshot(plain)));
  });
}

for (const id of Object.keys(P1)) {
  test(`${id}: 2 players and 8 players one round stay consistent`, () => {
    const mod = P1[id];
    for (const n of [2, 8]) {
      const players = makePlayers(n);
      const sim = mod.createSim({ players, seed: 999 });
      const st = mod.createState({ players, seed: 999 });
      const total = Math.ceil(mod.meta.durationMs / 1000 * 60);
      for (let f = 0; f < total; f += 1) {
        const inputs = makeInputs(f, n);
        sim.step(DT, inputs);
        mod.stepState(st, DT, inputs);
        if (f % 50 === 0) {
          assert.deepStrictEqual(sim.snapshot(), mod.getSnapshot(st));
          assert.equal(sim.finished(), mod.isFinished(st));
        }
        if (sim.finished()) break;
      }
      assert.deepStrictEqual(sim.ranking(), mod.getRanking(st));
      const ranking = mod.getRanking(st);
      assert.equal(new Set(ranking).size, n);
    }
  });
}

test('minigames sources contain no nondeterministic or approximate math calls', () => {
  const dir = path.join(ROOT, 'src', 'shared', 'minigames');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
  assert.ok(files.length >= 11);
  const banned = /Math\.(hypot|sin|cos|tan|atan2?|asin|acos|exp|log|pow)\b|Math\.random\b|Date\.now\b|performance\.now\b/;
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const m = text.match(banned);
    assert.equal(m, null, `${f} matches banned ${m && m[0]}`);
  }
  // Chain execution path modules must also stay free of those identifiers (comments included).
  for (const rel of ['src/shared/bot-policy.js', 'src/chain/party-payload.js', 'src/chain/party-engine.js']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const m = text.match(banned);
    assert.equal(m, null, `${rel} matches banned ${m && m[0]}`);
  }
});

test('rps-arena: JSON deep-copy restore in a mid-round locked frame keeps ranking/snapshot unchanged', () => {
  const players = makePlayers(3);
  let st = rpsArena.createState({ players, seed: 4242 });
  let lockedFrame = -1;
  for (let f = 0; f < 3600; f += 1) {
    rpsArena.stepState(st, DT, makeInputs(f, 3));
    if (st.phase === 'pick' && st.list.some((p) => p.locked) && st.list.some((p) => !p.locked)) { lockedFrame = f; break; }
  }
  assert.ok(lockedFrame >= 0, 'a partial-lock frame must occur');
  const snapBefore = JSON.stringify(rpsArena.getSnapshot(st));
  const cloned = JSON.parse(JSON.stringify(st));
  assert.equal(JSON.stringify(rpsArena.getSnapshot(cloned)), snapBefore);
  assert.deepStrictEqual(rpsArena.getRanking(cloned), rpsArena.getRanking(st));
  // and the two continue identically
  for (let f = lockedFrame + 1; f < lockedFrame + 300; f += 1) {
    const inputs = makeInputs(f, 3);
    rpsArena.stepState(st, DT, inputs);
    rpsArena.stepState(cloned, DT, inputs);
  }
  assert.deepStrictEqual(rpsArena.getRanking(cloned), rpsArena.getRanking(st));
  assert.equal(JSON.stringify(rpsArena.getSnapshot(cloned)), JSON.stringify(rpsArena.getSnapshot(st)));
});

test('speed-tetris: board is a plain JSON 2D string array and survives JSON roundtrip', () => {
  const players = makePlayers(4);
  const st = speedTetris.createState({ players, seed: 777 });
  for (let f = 0; f < 240; f += 1) speedTetris.stepState(st, DT, makeInputs(f, 4));
  for (const p of st.list) {
    assert.ok(Array.isArray(p.board));
    assert.equal(p.board.length, speedTetris.TT_ROWS);
    for (const row of p.board) {
      assert.ok(Array.isArray(row));
      assert.equal(row.length, speedTetris.TT_COLS);
      for (const cell of row) assert.equal(typeof cell, 'string');
    }
  }
  const before = JSON.stringify(speedTetris.getSnapshot(st));
  const roundtrip = JSON.parse(JSON.stringify(st));
  assert.equal(JSON.stringify(speedTetris.getSnapshot(roundtrip)), before);
});

test('sumo-push: deterministic spawn slots never overlap for n = 2, 3, 5, 8', () => {
  for (const n of [2, 3, 5, 8]) {
    const players = makePlayers(n);
    const st = sumoPush.createState({ players, seed: 1 });
    const slots = new Set();
    for (let i = 0; i < n; i += 1) {
      const slot = Math.floor((i * 8) / n);
      assert.equal(slots.has(slot), false, `duplicate slot ${slot} for n=${n}`);
      slots.add(slot);
    }
    const positions = st.list.map((p) => `${p.x.toFixed(6)},${p.y.toFixed(6)}`);
    assert.equal(new Set(positions).size, n);
    for (let f = 0; f < 60; f += 1) sumoPush.stepState(st, DT, makeInputs(f, n));
    assert.equal(typeof st.t, 'number');
  }
});