import { RNG } from '../rng.js';
import { WORLD, edge, normalizeInput } from './common.js';

export const meta = {
  id: 'rps-arena', name: '猜拳大乱斗', icon: '✊',
  desc: '5 轮同时出拳：每赢一名对手得 1 分，总分最高者胜！',
  controls: '← → 选择，空格/Enter 锁定', durationMs: 60000,
};

const MOVES = ['rock', 'scissors', 'paper'];
const BEATS = { rock: 'scissors', scissors: 'paper', paper: 'rock' };
const ROUNDS = 5;
const PICK_SEC = 7;
const REVEAL_SEC = 1.6;

function scheduleBots(state, rng) {
  for (const p of state.list) {
    if (p.isBot) p.botLockAt = state.t + 0.5 + rng.next() * 1.8;
  }
}

function resolveRound(state, rng) {
  const list = state.list;
  for (const p of list) {
    if (!p.locked) {
      // Humans who ran out the clock keep the move their cursor was showing;
      // only bots (or stale bot seats) get a fresh random pick here.
      if (p.isBot) p.cursor = rng.int(0, 2);
      p.move = MOVES[p.cursor];
      p.locked = true;
    }
  }
  for (const a of list) {
    for (const b of list) {
      if (a !== b && BEATS[a.move] === b.move) a.score += 1;
    }
  }
  state.phase = 'reveal';
  state.timer = REVEAL_SEC;
}

export function createState({ players, seed }) {
  const rng = new RNG((seed ^ 0x1212) >>> 0);
  const list = players.map((p) => ({
    id: p.id, isBot: !!p.isBot, cursor: 0, locked: false, move: null, score: 0, prev: null,
    botLockAt: 0,
  }));
  const state = { list, t: 0, round: 1, phase: 'pick', timer: PICK_SEC, finished: false, rngS: 0 };
  scheduleBots(state, rng);
  state.rngS = rng.s;
  return state;
}

export function stepState(state, dt, inputs = {}) {
  if (state.finished) return state;
  const rng = new RNG(1);
  rng.s = state.rngS;
  const list = state.list;
  state.t += dt;
  state.timer -= dt;
  if (state.phase === 'pick') {
    for (const p of list) {
      if (p.locked) continue;
      if (p.isBot) {
        if (state.t >= p.botLockAt) {
          p.cursor = rng.int(0, 2);
          p.move = MOVES[p.cursor];
          p.locked = true;
        }
      } else {
        const inp = normalizeInput(inputs[p.id]);
        if (edge(inp, p.prev, 'left')) p.cursor = (p.cursor + 2) % 3;
        if (edge(inp, p.prev, 'right')) p.cursor = (p.cursor + 1) % 3;
        if (edge(inp, p.prev, 'action')) { p.move = MOVES[p.cursor]; p.locked = true; }
        p.prev = inp;
      }
    }
    if (list.every((p) => p.locked) || state.timer <= 0) resolveRound(state, rng);
  } else if (state.timer <= 0) {
    if (state.round >= ROUNDS) { state.finished = true; state.rngS = rng.s; return state; }
    state.round += 1;
    state.phase = 'pick';
    state.timer = PICK_SEC;
    for (const p of list) { p.locked = false; p.move = null; }
    scheduleBots(state, rng);
  }
  state.rngS = rng.s;
  return state;
}

export function isFinished(state) { return state.finished; }

export function getRanking(state) {
  return state.list.slice().sort((a, b) => b.score - a.score).map((p) => p.id);
}

export function getSnapshot(state) {
  return {
    t: +state.t.toFixed(2), round: state.round, rounds: ROUNDS, phase: state.phase,
    timeLeft: Math.max(0, +state.timer.toFixed(1)),
    players: state.list.map((p) => ({
      id: p.id, cursor: p.cursor, locked: p.locked,
      move: state.phase === 'reveal' ? p.move : null, score: p.score,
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