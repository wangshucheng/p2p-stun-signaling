import { WORLD, dist, dirFromInput, normalizeInput, survivalRanking } from './common.js';

export const meta = {
  id: 'sumo-push', name: '相扑推挤', icon: '🤼',
  desc: '把对手挤下不断缩小的擂台，最后留在台上的人获胜！',
  controls: 'WASD / 方向键 移动，撞击对手', durationMs: 24000,
};

const CX = WORLD.w / 2;
const CY = WORLD.h / 2;
const R0 = 232;
const R_MIN = 118;
const R = 17;

// Integer compass directions -> unit vectors computed once with exact operations only.
const SPAWN_DIRS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const SPAWN_UNITS = SPAWN_DIRS.map(([dx, dy]) => {
  const len = Math.sqrt(dx * dx + dy * dy);
  return [dx / len, dy / len];
});

function arenaR(t) {
  return Math.max(R_MIN, R0 - ((R0 - R_MIN) * t) / (meta.durationMs / 1000));
}

function aliveList(state) {
  return state.list.filter((p) => p.alive);
}

export function createState({ players }) {
  const n = players.length;
  const list = players.map((p, i) => {
    const slot = Math.floor((i * 8) / n);
    const ux = SPAWN_UNITS[slot][0];
    const uy = SPAWN_UNITS[slot][1];
    return {
      id: p.id, isBot: !!p.isBot,
      x: CX + ux * R0 * 0.62, y: CY + uy * R0 * 0.62,
      alive: true, prev: null,
    };
  });
  return { list, eliminated: [], t: 0, finished: false };
}

export function stepState(state, dt, inputs = {}) {
  if (state.finished) return state;
  const list = state.list;
  state.t += dt;
  const curR = arenaR(state.t);
  for (const p of list) {
    if (!p.alive) continue;
    let inp;
    if (p.isBot) {
      let target = null;
      let best = 1e9;
      for (const o of list) {
        if (o === p || !o.alive) continue;
        const d = dist(o.x, o.y, p.x, p.y);
        if (d < best) { best = d; target = o; }
      }
      inp = { left: false, right: false, up: false, down: false };
      const dc = dist(p.x, p.y, CX, CY);
      if (dc > curR * 0.8) {
        if (p.x > CX + 8) inp.left = true; else if (p.x < CX - 8) inp.right = true;
        if (p.y > CY + 8) inp.up = true; else if (p.y < CY - 8) inp.down = true;
      } else if (target) {
        if (target.x < p.x - 4) inp.left = true; else if (target.x > p.x + 4) inp.right = true;
        if (target.y < p.y - 4) inp.up = true; else if (target.y > p.y + 4) inp.down = true;
      }
    } else {
      inp = normalizeInput(inputs[p.id]);
    }
    const { dx, dy } = dirFromInput(inp);
    p.x += dx * 195 * dt;
    p.y += dy * 195 * dt;
  }
  // Pairwise separation (pushes both; the one driving forward wins ground).
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (!a.alive) continue;
    for (let j = i + 1; j < list.length; j += 1) {
      const b = list[j];
      if (!b.alive) continue;
      const d = dist(a.x, a.y, b.x, b.y);
      if (d < R * 2) {
        const nx = d > 0.01 ? (b.x - a.x) / d : 1;
        const ny = d > 0.01 ? (b.y - a.y) / d : 0;
        const push = (R * 2 - d) / 2 + 0.4;
        a.x -= nx * push; a.y -= ny * push;
        b.x += nx * push; b.y += ny * push;
      }
    }
  }
  for (const p of list) {
    if (!p.alive) continue;
    if (dist(p.x, p.y, CX, CY) > curR) { p.alive = false; state.eliminated.push(p.id); }
  }
  if (aliveList(state).length <= 1 || state.t >= meta.durationMs / 1000) state.finished = true;
  return state;
}

export function isFinished(state) { return state.finished; }

export function getRanking(state) {
  const aliveIds = aliveList(state)
    .sort((a, b) => dist(a.x, a.y, CX, CY) - dist(b.x, b.y, CX, CY))
    .map((p) => p.id);
  return survivalRanking(state.list.map((p) => p.id), state.eliminated, aliveIds);
}

export function getSnapshot(state) {
  return {
    t: +state.t.toFixed(2),
    cx: CX, cy: CY, r: +arenaR(state.t).toFixed(1),
    players: state.list.map((p) => ({ id: p.id, x: +p.x.toFixed(1), y: +p.y.toFixed(1), alive: p.alive })),
  };
}

export function createSim({ players }) {
  const state = createState({ players });
  return {
    id: meta.id, durationMs: meta.durationMs, world: WORLD,
    step(dt, inputs = {}) { stepState(state, dt, inputs); },
    finished() { return isFinished(state); },
    ranking() { return getRanking(state); },
    snapshot() { return getSnapshot(state); },
  };
}