import { RNG } from '../rng.js';
import { WORLD, edge, normalizeInput } from './common.js';

export const meta = {
  id: 'mash-race', name: '极速冲刺', icon: '🏃',
  desc: '左右键交替猛按，最先冲过终点线！',
  controls: '交替按 ← → 或 A D', durationMs: 15000,
};

export function createState({ players, seed }) {
  const rng = new RNG((seed ^ 0x1a2b3c) >>> 0);
  const list = players.map((p, i) => ({
    id: p.id, isBot: !!p.isBot, x: 0, lane: i, finishedAt: null,
    lastSide: null, prev: null, botNextAt: 0.4 + rng.next() * 0.4,
  }));
  return { list, t: 0, finished: false, finishOrder: 0, rngS: rng.s };
}

export function stepState(state, dt, inputs = {}) {
  if (state.finished) return state;
  const rng = new RNG(1);
  rng.s = state.rngS;
  const list = state.list;
  state.t += dt;
  const t = state.t;
  for (const p of list) {
    if (p.finishedAt !== null) continue;
    if (p.isBot) {
      if (t >= p.botNextAt) {
        p.botNextAt = t + 0.12 + rng.next() * 0.12;
        p.x = Math.min(100, p.x + 1.05 + rng.next() * 0.3);
      }
    } else {
      const inp = normalizeInput(inputs[p.id]);
      if (edge(inp, p.prev, 'left') || edge(inp, p.prev, 'right')) {
        const side = inp.left ? 'left' : 'right';
        p.x = Math.min(100, p.x + (p.lastSide === side ? 0.45 : 1.4));
        p.lastSide = side;
      }
      p.prev = inp;
    }
    if (p.x >= 100) { p.finishedAt = t; state.finishOrder += 1; }
  }
  if (t >= meta.durationMs / 1000 || state.finishOrder === list.length) state.finished = true;
  state.rngS = rng.s;
  return state;
}

export function isFinished(state) { return state.finished; }

export function getRanking(state) {
  const list = state.list;
  const done = list.filter((p) => p.finishedAt !== null).sort((a, b) => a.finishedAt - b.finishedAt).map((p) => p.id);
  const rest = list.filter((p) => p.finishedAt === null).sort((a, b) => b.x - a.x).map((p) => p.id);
  return done.concat(rest);
}

export function getSnapshot(state) {
  return {
    t: +state.t.toFixed(2),
    players: state.list.map((p) => ({ id: p.id, x: +p.x.toFixed(1), lane: p.lane, done: p.finishedAt !== null })),
  };
}

export function createSim({ players, seed }) {
  const state = createState({ players, seed });
  return {
    id: meta.id, durationMs: meta.durationMs, world: WORLD,
    step(dt, inputs = {}) { stepState(state, dt, inputs); },
    finished() { return isFinished(state); },
    ranking() { return getRanking(state); },
    snapshot() { return getSnapshot(state); },
  };
}