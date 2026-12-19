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

export function createSim({ players, seed }) {
  const rng = new RNG((seed ^ 0x1212) >>> 0);
  const list = players.map((p) => ({
    id: p.id, isBot: !!p.isBot, cursor: 0, locked: false, move: null, score: 0, prev: null,
    botLockAt: 0,
  }));
  let t = 0;
  let round = 1;
  let phase = 'pick';
  let timer = PICK_SEC;
  let finished = false;

  function scheduleBots() {
    for (const p of list) {
      if (p.isBot) p.botLockAt = t + 0.5 + rng.next() * 1.8;
    }
  }
  scheduleBots();

  function resolveRound() {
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
    phase = 'reveal';
    timer = REVEAL_SEC;
  }

  return {
    id: meta.id, durationMs: meta.durationMs, world: WORLD,
    step(dt, inputs = {}) {
      if (finished) return;
      t += dt;
      timer -= dt;
      if (phase === 'pick') {
        for (const p of list) {
          if (p.locked) continue;
          if (p.isBot) {
            if (t >= p.botLockAt) {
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
        if (list.every((p) => p.locked) || timer <= 0) resolveRound();
      } else if (timer <= 0) {
        if (round >= ROUNDS) { finished = true; return; }
        round += 1;
        phase = 'pick';
        timer = PICK_SEC;
        for (const p of list) { p.locked = false; p.move = null; }
        scheduleBots();
      }
    },
    finished: () => finished,
    ranking() {
      return list.slice().sort((a, b) => b.score - a.score).map((p) => p.id);
    },
    snapshot() {
      return {
        t: +t.toFixed(2), round, rounds: ROUNDS, phase, timeLeft: Math.max(0, +timer.toFixed(1)),
        players: list.map((p) => ({
          id: p.id, cursor: p.cursor, locked: p.locked,
          move: phase === 'reveal' ? p.move : null, score: p.score,
        })),
      };
    },
  };
}