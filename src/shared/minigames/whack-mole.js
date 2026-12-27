import { RNG } from '../rng.js';
import { WORLD, clamp, edge, normalizeInput } from './common.js';

export const meta = {
  id: 'whack-mole', name: '打地鼠大乱斗', icon: '🔨',
  desc: '在自己的 3×3 地洞里敲打冒头的地鼠，金地鼠双倍分数，20 秒内敲中最多者获胜！',
  controls: 'WASD / 方向键 移动准星，空格 / Enter 敲击', durationMs: 20000,
};

const G = 3;

export function createState({ players, seed }) {
  const rng = new RNG((seed ^ 0x7171) >>> 0);
  const list = players.map((p, i) => ({
    id: p.id, isBot: !!p.isBot, cx: 1, cy: 1, score: 0, prev: null,
    hole: -1, golden: false, activeLeft: 0, nextIn: 0.25 + rng.next() * 0.5 + i * 0.03,
    botHitAt: 0, botMoveIn: 0,
  }));
  return { list, t: 0, finished: false, rngS: rng.s };
}

function cellOf(p) { return p.cy * G + p.cx; }

function hit(p) {
  p.score += p.golden ? 2 : 1;
  p.hole = -1;
  p.golden = false;
  p.activeLeft = 0;
}

function spawn(state, rng, p) {
  p.hole = rng.int(0, G * G - 1);
  p.golden = rng.next() < 0.14;
  p.activeLeft = 0.85 + rng.next() * 0.45;
  if (p.isBot) {
    const hx = p.hole % G;
    const hy = Math.floor(p.hole / G);
    p.botHitAt = state.t + 0.2 + (Math.abs(hx - p.cx) + Math.abs(hy - p.cy)) * 0.085 + rng.next() * 0.3;
    p.botMoveIn = 0;
  }
}

function stepBot(state, rng, p, dt) {
  if (p.hole < 0) {
    p.nextIn -= dt;
    if (p.nextIn <= 0) spawn(state, rng, p);
    return;
  }
  p.activeLeft -= dt;
  if (p.activeLeft <= 0) {
    p.hole = -1;
    p.golden = false;
    p.nextIn = 0.3 + rng.next() * 0.4;
    return;
  }
  const hx = p.hole % G;
  const hy = Math.floor(p.hole / G);
  p.botMoveIn -= dt;
  if (p.botMoveIn <= 0 && (p.cx !== hx || p.cy !== hy)) {
    if (p.cx !== hx) p.cx += Math.sign(hx - p.cx);
    else if (p.cy !== hy) p.cy += Math.sign(hy - p.cy);
    p.botMoveIn = 0.075;
  }
  if (p.cx === hx && p.cy === hy && p.hole >= 0 && state.t >= p.botHitAt) hit(p);
}

export function stepState(state, dt, inputs = {}) {
  if (state.finished) return state;
  const rng = new RNG(1);
  rng.s = state.rngS;
  const list = state.list;
  state.t += dt;
  const t = state.t;
  for (const p of list) {
    if (p.isBot) { stepBot(state, rng, p, dt); continue; }
    const inp = normalizeInput(inputs[p.id]);
    if (p.hole >= 0) {
      p.activeLeft -= dt;
      if (p.activeLeft <= 0) {
        p.hole = -1;
        p.golden = false;
        p.nextIn = 0.25 + rng.next() * 0.35;
      }
    } else {
      p.nextIn -= dt;
      if (p.nextIn <= 0) spawn(state, rng, p);
    }
    if (edge(inp, p.prev, 'left')) p.cx = clamp(p.cx - 1, 0, G - 1);
    if (edge(inp, p.prev, 'right')) p.cx = clamp(p.cx + 1, 0, G - 1);
    if (edge(inp, p.prev, 'up')) p.cy = clamp(p.cy - 1, 0, G - 1);
    if (edge(inp, p.prev, 'down')) p.cy = clamp(p.cy + 1, 0, G - 1);
    if (edge(inp, p.prev, 'action') && p.hole >= 0 && cellOf(p) === p.hole) hit(p);
    p.prev = inp;
  }
  if (t >= meta.durationMs / 1000) state.finished = true;
  state.rngS = rng.s;
  return state;
}

export function isFinished(state) { return state.finished; }

export function getRanking(state) {
  return state.list.slice().sort((a, b) => b.score - a.score).map((p) => p.id);
}

export function getSnapshot(state) {
  return {
    t: +state.t.toFixed(2),
    players: state.list.map((p) => ({
      id: p.id, cx: p.cx, cy: p.cy, score: p.score,
      hole: p.hole, golden: p.golden && p.hole >= 0,
    })),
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