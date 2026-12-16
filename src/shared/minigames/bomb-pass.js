import { RNG } from '../rng.js';
import { WORLD, clamp, dist, dirFromInput, normalizeInput, survivalRanking } from './common.js';

export const meta = {
  id: 'bomb-pass', name: '传递炸弹', icon: '💣',
  desc: '炸弹在谁手里爆炸谁出局！靠近别人把炸弹塞给他！',
  controls: 'WASD / 方向键 移动，碰到别人即传递', durationMs: 45000,
};

export function createSim({ players, seed }) {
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
  const eliminated = [];
  let t = 0;
  let finished = false;
  let holderId = list[rng.int(0, n - 1)].id;
  let fuse = 5 + rng.next() * 3;
  let passLockFrom = null;
  let passLockUntil = 0;

  const aliveList = () => list.filter((p) => p.alive);
  const byId = (id) => list.find((p) => p.id === id);

  function newBomb() {
    const alive = aliveList();
    const pick = alive[rng.int(0, alive.length - 1)];
    holderId = pick.id;
    fuse = 4 + rng.next() * 3.5;
    passLockFrom = null;
  }

  return {
    id: meta.id, durationMs: meta.durationMs, world: WORLD,
    step(dt, inputs = {}) {
      if (finished) return;
      t += dt;
      const holder = holderId ? byId(holderId) : null;
      for (const p of list) {
        if (!p.alive) continue;
        let inp;
        if (p.isBot) {
          inp = { left: false, right: false, up: false, down: false };
          const isHolder = holderId === p.id;
          let tx = W / 2;
          let ty = H / 2;
          if (isHolder) {
            let target = null;
            let best = 1e9;
            for (const o of aliveList()) {
              if (o === p) continue;
              const d = dist(o.x, o.y, p.x, p.y);
              if (d < best) { best = d; target = o; }
            }
            if (target) { tx = target.x; ty = target.y; }
          } else if (holder) {
            const dx = p.x - holder.x;
            const dy = p.y - holder.y;
            const d = Math.hypot(dx, dy) || 1;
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
        fuse -= dt;
        // Transfer on contact.
        for (const o of aliveList()) {
          if (o === holder) continue;
          if (passLockFrom === o.id && t < passLockUntil) continue;
          if (dist(o.x, o.y, holder.x, holder.y) < 32) {
            holderId = o.id;
            passLockFrom = holder.id;
            passLockUntil = t + 0.55;
            break;
          }
        }
        if (fuse <= 0 && holderId === holder.id) {
          holder.alive = false;
          eliminated.push(holder.id);
          if (aliveList().length > 1) newBomb();
          else { holderId = null; finished = true; }
        }
      }
      if (t >= meta.durationMs / 1000 || aliveList().length <= 1) finished = true;
    },
    finished: () => finished,
    ranking() {
      const aliveIds = aliveList().map((p) => p.id);
      return survivalRanking(list.map((p) => p.id), eliminated, aliveIds);
    },
    snapshot() {
      const holder = holderId ? byId(holderId) : null;
      return {
        t: +t.toFixed(2),
        holderId,
        fuse: Math.max(0, +fuse.toFixed(1)),
        players: list.map((p) => ({ id: p.id, x: +p.x.toFixed(1), y: +p.y.toFixed(1), alive: p.alive, hasBomb: p.id === holderId })),
        bomb: holder ? { x: +holder.x.toFixed(1), y: +holder.y.toFixed(1) } : null,
      };
    },
  };
}