import { RNG } from '../rng.js';
import { WORLD, clamp, dist, dirFromInput, normalizeInput } from './common.js';

export const meta = {
  id: 'coin-grab', name: '金币大乱斗', icon: '🪙',
  desc: '在竞技场里疯狂抢金币，20 秒内抢到最多者获胜！',
  controls: 'WASD / 方向键 移动', durationMs: 20000,
};

export function createSim({ players, seed }) {
  const rng = new RNG((seed ^ 0x5151) >>> 0);
  const W = WORLD.w;
  const H = WORLD.h;
  const list = players.map((p, i) => ({
    id: p.id, isBot: !!p.isBot,
    x: 80 + (i % 4) * ((W - 160) / 3), y: 90 + Math.floor(i / 4) * ((H - 180)),
    score: 0, prev: null,
  }));
  const coins = [];
  let t = 0;
  let finished = false;
  let spawnIn = 0.2;
  let nextId = 1;

  function spawnCoin() {
    const big = rng.next() < 0.16;
    coins.push({ id: nextId++, x: 30 + rng.next() * (W - 60), y: 30 + rng.next() * (H - 60), v: big ? 3 : 1, r: big ? 12 : 8 });
  }

  return {
    id: meta.id, durationMs: meta.durationMs, world: WORLD,
    step(dt, inputs = {}) {
      if (finished) return;
      t += dt;
      for (const p of list) {
        let inp;
        if (p.isBot) {
          let target = null;
          let best = 1e9;
          for (const c of coins) {
            const d = dist(c.x, c.y, p.x, p.y) - c.v * 25;
            if (d < best) { best = d; target = c; }
          }
          inp = { left: false, right: false, up: false, down: false };
          if (target) {
            if (target.x < p.x - 4) inp.left = true; else if (target.x > p.x + 4) inp.right = true;
            if (target.y < p.y - 4) inp.up = true; else if (target.y > p.y + 4) inp.down = true;
          }
        } else {
          inp = normalizeInput(inputs[p.id]);
        }
        const { dx, dy } = dirFromInput(inp);
        p.x = clamp(p.x + dx * 235 * dt, 16, W - 16);
        p.y = clamp(p.y + dy * 235 * dt, 16, H - 16);
      }
      spawnIn -= dt;
      if (spawnIn <= 0) {
        spawnIn = Math.max(0.22, 0.5 - t * 0.012);
        if (coins.length < 16) spawnCoin();
      }
      for (let i = coins.length - 1; i >= 0; i -= 1) {
        const c = coins[i];
        for (const p of list) {
          if (dist(c.x, c.y, p.x, p.y) < c.r + 13) {
            p.score += c.v;
            coins.splice(i, 1);
            break;
          }
        }
      }
      if (t >= meta.durationMs / 1000) finished = true;
    },
    finished: () => finished,
    ranking() {
      return list.slice().sort((a, b) => b.score - a.score).map((p) => p.id);
    },
    snapshot() {
      return {
        t: +t.toFixed(2),
        players: list.map((p) => ({ id: p.id, x: +p.x.toFixed(1), y: +p.y.toFixed(1), score: p.score })),
        coins: coins.map((c) => ({ x: +c.x.toFixed(1), y: +c.y.toFixed(1), v: c.v })),
      };
    },
  };
}