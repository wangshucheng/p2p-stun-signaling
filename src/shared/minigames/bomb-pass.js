import { RNG } from '../rng.js';
import { WORLD, clamp, dist, dirFromInput, normalizeInput, survivalRanking } from './common.js';

export const meta = {
  id: 'bomb-pass', name: '传递炸弹', icon: '💣',
  desc: '炸弹在谁手里爆炸谁出局！靠近别人把炸弹塞给他！',
  controls: 'WASD / 方向键 移动，碰到别人即传递', durationMs: 45000,
};

function aliveList(state) {
  return state.list.filter((p) => p.alive);
}

function byId(state, id) {
  return state.list.find((p) => p.id === id);
}

function newBomb(state, rng) {
  const alive = aliveList(state);
  const pick = alive[rng.int(0, alive.length - 1)];
  state.holderId = pick.id;
  state.fuse = 4 + rng.next() * 3.5;
  state.passLockFrom = null;
}

export function createState({ players, seed }) {
  const rng = new RNG((seed ^ 0xbeef) >>> 0);
  const W = WORLD.w;
  const H = WORLD.h;
  const n = players.length;
  const list = players.map((p, i) => ({
    id: p.id, isBot: !!p.isBot,
    x: 90 + (i % 4) * ((W - 180) / 3),
    y: 90 + Math.floor(i / 4) * ((H - 180)),
    alive: true, prev: null,
  }));
  const state = {
    list, eliminated: [], t: 0, finished: false,
    holderId: list[rng.int(0, n - 1)].id,
    fuse: 5 + rng.next() * 3,
    passLockFrom: null, passLockUntil: 0,
    rngS: rng.s,
  };
  return state;
}

export function stepState(state, dt, inputs = {}) {
  if (state.finished) return state;
  const rng = new RNG(1);
  rng.s = state.rngS;
  const W = WORLD.w;
  const H = WORLD.h;
  const list = state.list;
  state.t += dt;
  const holder = state.holderId ? byId(state, state.holderId) : null;
  for (const p of list) {
    if (!p.alive) continue;
    let inp;
    if (p.isBot) {
      inp = { left: false, right: false, up: false, down: false };
      const isHolder = state.holderId === p.id;
      let tx = W / 2;
      let ty = H / 2;
      if (isHolder) {
        let target = null;
        let best = 1e9;
        for (const o of aliveList(state)) {
          if (o === p) continue;
          const d = dist(o.x, o.y, p.x, p.y);
          if (d < best) { best = d; target = o; }
        }
        if (target) { tx = target.x; ty = target.y; }
      } else if (holder) {
        const dx = p.x - holder.x;
        const dy = p.y - holder.y;
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        tx = p.x + (dx / d) * 260;
        ty = p.y + (dy / d) * 260;
        if (tx < 40 || tx > W - 40 || ty < 40 || ty > H - 40) { tx = W / 2; ty = H / 2; }
      }
      if (tx < p.x - 5) inp.left = true; else if (tx > p.x + 5) inp.right = true;
      if (ty < p.y - 5) inp.up = true; else if (ty > p.y + 5) inp.down = true;
    } else {
      inp = normalizeInput(inputs[p.id]);
    }
    const { dx, dy } = dirFromInput(inp);
    p.x = clamp(p.x + dx * 215 * dt, 16, W - 16);
    p.y = clamp(p.y + dy * 215 * dt, 16, H - 16);
  }

  if (holder && holder.alive) {
    state.fuse -= dt;
    // Transfer on contact.
    for (const o of aliveList(state)) {
      if (o === holder) continue;
      if (state.passLockFrom === o.id && state.t < state.passLockUntil) continue;
      if (dist(o.x, o.y, holder.x, holder.y) < 32) {
        state.holderId = o.id;
        state.passLockFrom = holder.id;
        state.passLockUntil = state.t + 0.55;
        break;
      }
    }
    if (state.fuse <= 0 && state.holderId === holder.id) {
      holder.alive = false;
      state.eliminated.push(holder.id);
      if (aliveList(state).length > 1) newBomb(state, rng);
      else { state.holderId = null; state.finished = true; }
    }
  }
  if (state.t >= meta.durationMs / 1000 || aliveList(state).length <= 1) state.finished = true;
  state.rngS = rng.s;
  return state;
}

export function isFinished(state) { return state.finished; }

export function getRanking(state) {
  const aliveIds = aliveList(state).map((p) => p.id);
  return survivalRanking(state.list.map((p) => p.id), state.eliminated, aliveIds);
}

export function getSnapshot(state) {
  const holder = state.holderId ? byId(state, state.holderId) : null;
  return {
    t: +state.t.toFixed(2),
    holderId: state.holderId,
    fuse: Math.max(0, +state.fuse.toFixed(1)),
    players: state.list.map((p) => ({ id: p.id, x: +p.x.toFixed(1), y: +p.y.toFixed(1), alive: p.alive, hasBomb: p.id === state.holderId })),
    bomb: holder ? { x: +holder.x.toFixed(1), y: +holder.y.toFixed(1) } : null,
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