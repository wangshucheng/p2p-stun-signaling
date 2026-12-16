import { RNG } from '../rng.js';
import { WORLD, clamp, dist, normalizeInput, survivalRanking } from './common.js';

export const meta = {
  id: 'meteor-dodge', name: '陨石躲避', icon: '☄️',
  desc: '躲开从天而降的陨石！3 条命，坚持到最后！',
  controls: '← → 或 A D 移动躲避', durationMs: 30000,
};

export function createSim({ players, seed }) {
  const rng = new RNG((seed ^ 0x77aa11) >>> 0);
  const W = WORLD.w;
  const H = WORLD.h;
  const GROUND_Y = 392;
  const n = players.length;
  const list = players.map((p, i) => ({
    id: p.id, isBot: !!p.isBot,
    x: n === 1 ? W / 2 : 70 + i * ((W - 140) / (n - 1)),
    y: GROUND_Y, lives: 3, eliminatedAt: null, prev: null,
  }));
  const meteors = [];
  const eliminated = [];
  let t = 0;
  let finished = false;
  let spawnIn = 0.7;
  let nextId = 1;

  const alive = () => list.filter((p) => p.eliminatedAt === null);

  return {
    id: meta.id, durationMs: meta.durationMs, world: WORLD,
    step(dt, inputs = {}) {
      if (finished) return;
      t += dt;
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

      spawnIn -= dt;
      if (spawnIn <= 0) {
        spawnIn = Math.max(0.2, 0.52 - t * 0.011);
        meteors.push({ id: nextId++, x: 30 + rng.next() * (W - 60), y: -24, vy: 230 + rng.next() * 170, r: 12 + rng.next() * 10 });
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
            if (p.lives <= 0) { p.eliminatedAt = t; eliminated.push(p.id); }
            break;
          }
        }
      }
      if (t >= meta.durationMs / 1000 || alive().length <= 1 || alive().length === 0) finished = true;
    },
    finished: () => finished,
    ranking() {
      const aliveIds = alive().sort((a, b) => b.lives - a.lives || b.x - a.x).map((p) => p.id);
      return survivalRanking(list.map((p) => p.id), eliminated, aliveIds);
    },
    snapshot() {
      return {
        t: +t.toFixed(2),
        players: list.map((p) => ({ id: p.id, x: +p.x.toFixed(1), y: p.y, lives: p.lives, out: p.eliminatedAt !== null })),
        meteors: meteors.map((m) => ({ x: +m.x.toFixed(1), y: +m.y.toFixed(1), r: +m.r.toFixed(1) })),
      };
    },
  };
}