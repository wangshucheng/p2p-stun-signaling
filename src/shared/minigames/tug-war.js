import { RNG } from '../rng.js';
import { WORLD, edge, normalizeInput } from './common.js';

export const meta = {
  id: 'tug-war', name: '拔河大乱斗', icon: '🪢',
  desc: '左右交替猛按，把绳子从巨怪手里拉过来！拉过终点立即获胜，结束时按贡献排名。',
  controls: '← → 交替猛按', durationMs: 15000,
};

const TAP_GAIN = 0.045;

export function createSim({ players, seed }) {
  const rng = new RNG((seed ^ 0x3131) >>> 0);
  const list = players.map((p) => ({
    id: p.id, isBot: !!p.isBot, taps: 0, last: null, prev: null, botIn: 0.1 + rng.next() * 0.35,
  }));
  let t = 0;
  let rope = 0;
  let finished = false;
  const dur = meta.durationMs / 1000;

  function tap(p, side) {
    if (p.last !== null && p.last === side) return false;
    p.last = side;
    p.taps += 1;
    rope = Math.min(1, rope + TAP_GAIN);
    return true;
  }

  return {
    id: meta.id, durationMs: meta.durationMs, world: WORLD,
    step(dt, inputs = {}) {
      if (finished) return;
      t += dt;
      for (const p of list) {
        if (p.isBot) {
          p.botIn -= dt;
          if (p.botIn <= 0) {
            p.botIn = 0.32 + rng.next() * 0.34;
            tap(p, p.last === 'L' ? 'R' : 'L');
          }
        } else {
          const inp = normalizeInput(inputs[p.id]);
          if (edge(inp, p.prev, 'left')) tap(p, 'L');
          if (edge(inp, p.prev, 'right')) tap(p, 'R');
          p.prev = inp;
        }
      }
      const progress = Math.min(1, t / dur);
      const bossPull = 0.1 + progress * 0.22;
      rope = Math.max(-1, rope - bossPull * dt);
      if (rope >= 1 || rope <= -1 || t >= dur) finished = true;
    },
    finished: () => finished,
    ranking() {
      return list.slice().sort((a, b) => b.taps - a.taps).map((p) => p.id);
    },
    snapshot() {
      const progress = Math.min(1, t / dur);
      return {
        t: +t.toFixed(2),
        rope: +rope.toFixed(3),
        bossPull: +(0.1 + progress * 0.22).toFixed(2),
        players: list.map((p) => ({ id: p.id, taps: p.taps })),
      };
    },
  };
}