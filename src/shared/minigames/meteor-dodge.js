import { RNG } from '../rng.js';
import { WORLD, clamp, dist, normalizeInput, survivalRanking } from './common.js';

export const meta = {
  id: 'meteor-dodge', name: '陨石躲避', icon: '☄️',
  desc: '躲开从天而降的陨石！3 条命，坚持到最后！',
  controls: '← → 或 A D 移动躲避', durationMs: 30000,
};

export function createState({ players, seed }) {
  const rng = new RNG((seed ^ 0x77aa11) >>> 0);
  const W = WORLD.w;
  const GROUND_Y = 392;
  const n = players.length;
  const list = players.map((p, i) => ({
    id: p.id, isBot: !!p.isBot,
    x: n === 1 ? W / 2 : 70 + i * ((W - 140) / (n - 1)),
    y: GROUND_Y, lives: 3, eliminatedAt: null, prev: null,
  }));
  return {
    list, meteors: [], eliminated: [], t: 0, finished: false, spawnIn: 0.7, nextId: 1, rngS: rng.s,
  };
}

function aliveList(state) {
  return state.list.filter((p) => p.eliminatedAt === null);
}

export function stepState(state, dt, inputs = {}) {
  if (state.finished) return state;
  const rng = new RNG(1);
  rng.s = state.rngS;
  const W = WORLD.w;
  const H = WORLD.h;
  const list = state.list;
  const meteors = state.meteors;
  state.t += dt;
  const t = state.t;
  for (const p of list) {
    if (p.eliminatedAt !== null) continue;
    let moveLeft = false;
    let moveRight = false;
    if (p.isBot) {
      let threat = null;
      let best = 1e9;
      for (const m of meteors) {
        if (m.y < p.y + 30 && Math.abs(m.x - p.x) < 150) {
          const d = dist(m.x, m.y, p.x, p.y);
          if (d < best) { best = d; threat = m; }
        }
      }
      if (threat) {
        if (p.x <= threat.x) moveLeft = true; else moveRight = true;
        if (p.x < 40) { moveLeft = false; moveRight = true; }
        if (p.x > W - 40) { moveRight = false; moveLeft = true; }
      } else if (Math.abs(p.x - W / 2) > 130) {
        if (p.x < W / 2) moveRight = true; else moveLeft = true;
      }
    } else {
      const inp = normalizeInput(inputs[p.id]);
      moveLeft = inp.left;
      moveRight = inp.right;
    }
    const dx = (moveRight ? 1 : 0) - (moveLeft ? 1 : 0);
    p.x = clamp(p.x + dx * 310 * dt, 22, W - 22);
  }

  state.spawnIn -= dt;
  if (state.spawnIn <= 0) {
    state.spawnIn = Math.max(0.2, 0.52 - t * 0.011);
    meteors.push({ id: state.nextId++, x: 30 + rng.next() * (W - 60), y: -24, vy: 230 + rng.next() * 170, r: 12 + rng.next() * 10 });
  }
  for (let i = meteors.length - 1; i >= 0; i -= 1) {
    const m = meteors[i];
    m.y += m.vy * dt;
    if (m.y > H + 40) { meteors.splice(i, 1); continue; }
    for (const p of list) {
      if (p.eliminatedAt !== null) continue;
      if (dist(m.x, m.y, p.x, p.y) < m.r + 13) {
        p.lives -= 1;
        meteors.splice(i, 1);
        if (p.lives <= 0) { p.eliminatedAt = t; state.eliminated.push(p.id); }
        break;
      }
    }
  }
  const alive = aliveList(state);
  if (t >= meta.durationMs / 1000 || alive.length <= 1) state.finished = true;
  state.rngS = rng.s;
  return state;
}

export function isFinished(state) { return state.finished; }

export function getRanking(state) {
  const aliveIds = aliveList(state).sort((a, b) => b.lives - a.lives || b.x - a.x).map((p) => p.id);
  return survivalRanking(state.list.map((p) => p.id), state.eliminated, aliveIds);
}

export function getSnapshot(state) {
  return {
    t: +state.t.toFixed(2),
    players: state.list.map((p) => ({ id: p.id, x: +p.x.toFixed(1), y: p.y, lives: p.lives, out: p.eliminatedAt !== null })),
    meteors: state.meteors.map((m) => ({ x: +m.x.toFixed(1), y: +m.y.toFixed(1), r: +m.r.toFixed(1) })),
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