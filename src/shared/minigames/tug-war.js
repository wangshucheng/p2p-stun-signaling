import { RNG } from '../rng.js';
import { WORLD, edge, normalizeInput } from './common.js';

export const meta = {
  id: 'tug-war', name: '拔河大乱斗', icon: '🪢',
  desc: '左右交替猛按，把绳子从巨怪手里拉过来！拉过终点立即获胜，结束时按贡献排名。',
  controls: '← → 交替猛按', durationMs: 15000,
};

const TAP_GAIN = 0.045;

export function createState({ players, seed }) {
  const rng = new RNG((seed ^ 0x3131) >>> 0);
  const list = players.map((p) => ({
    id: p.id, isBot: !!p.isBot, taps: 0, last: null, prev: null, botIn: 0.1 + rng.next() * 0.35,
  }));
  return { list, t: 0, rope: 0, finished: false, rngS: rng.s };
}

function tap(state, p, side) {
  if (p.last !== null && p.last === side) return false;
  p.last = side;
  p.taps += 1;
  state.rope = Math.min(1, state.rope + TAP_GAIN);
  return true;
}

export function stepState(state, dt, inputs = {}) {
  if (state.finished) return state;
  const rng = new RNG(1);
  rng.s = state.rngS;
  state.t += dt;
  const list = state.list;
  for (const p of list) {
    if (p.isBot) {
      p.botIn -= dt;
      if (p.botIn <= 0) {
        p.botIn = 0.32 + rng.next() * 0.34;
        tap(state, p, p.last === 'L' ? 'R' : 'L');
      }
    } else {
      const inp = normalizeInput(inputs[p.id]);
      if (edge(inp, p.prev, 'left')) tap(state, p, 'L');
      if (edge(inp, p.prev, 'right')) tap(state, p, 'R');
      p.prev = inp;
    }
  }
  const dur = meta.durationMs / 1000;
  const progress = Math.min(1, state.t / dur);
  const bossPull = 0.1 + progress * 0.22;
  state.rope = Math.max(-1, state.rope - bossPull * dt);
  if (state.rope >= 1 || state.rope <= -1 || state.t >= dur) state.finished = true;
  state.rngS = rng.s;
  return state;
}

export function isFinished(state) { return state.finished; }

export function getRanking(state) {
  return state.list.slice().sort((a, b) => b.taps - a.taps).map((p) => p.id);
}

export function getSnapshot(state) {
  const dur = meta.durationMs / 1000;
  const progress = Math.min(1, state.t / dur);
  return {
    t: +state.t.toFixed(2),
    rope: +state.rope.toFixed(3),
    bossPull: +(0.1 + progress * 0.22).toFixed(2),
    players: state.list.map((p) => ({ id: p.id, taps: p.taps })),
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