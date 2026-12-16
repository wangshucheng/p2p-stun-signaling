import { RNG, hashString } from './rng.js';

export const BOARD_DEFS = [
  { id: 'town', name: '欢乐小镇', length: 36, desc: '节奏明快的新手棋盘' },
  { id: 'volcano', name: '火山岛', length: 44, desc: '更长的路线，更多事件与传送门' },
  { id: 'candy', name: '糖果乐园', length: 40, desc: '金币丰厚、商店密集' },
  { id: 'space', name: '太空站', length: 48, desc: '传送门与命运事件密集，最长路线' },
  { id: 'pirate', name: '海盗湾', length: 42, desc: '金币、宝箱与风暴事件遍地' },
];

const COIN_DELTAS = [-8, -6, -5, -4, -3, 3, 4, 5, 6, 8, 10];
const WARP_DELTAS = [-5, -3, -3, 3, 5, 5];

/** Build a deterministic board layout from its id (tiles are cyclic; index 0 is START). */
export function buildBoard(boardId) {
  const def = BOARD_DEFS.find((b) => b.id === boardId) || BOARD_DEFS[0];
  const rng = new RNG(hashString('board:' + def.id));
  const len = def.length;
  const tiles = [{ t: 'start' }];
  const shopPositions = new Set();
  for (const frac of [0.25, 0.7]) {
    let pos = Math.max(1, Math.round(len * frac));
    while (pos % 6 === 0 || shopPositions.has(pos)) pos = (pos % (len - 1)) + 1;
    shopPositions.add(pos);
  }
  for (let i = 1; i < len; i += 1) {
    if (i % 6 === 0) { tiles.push({ t: 'minigame' }); continue; }
    if (shopPositions.has(i)) { tiles.push({ t: 'shop' }); continue; }
    const roll = rng.next();
    if (def.id === 'candy') {
      if (roll < 0.42) tiles.push({ t: 'coin', delta: rng.pick(COIN_DELTAS.filter((d) => d > 0)) });
      else if (roll < 0.62) tiles.push({ t: 'chest' });
      else if (roll < 0.78) tiles.push({ t: 'event' });
      else if (roll < 0.88) tiles.push({ t: 'bonus', v: 10 });
      else if (roll < 0.95) tiles.push({ t: 'warp', delta: rng.pick(WARP_DELTAS) });
      else tiles.push({ t: 'coin', delta: rng.pick(COIN_DELTAS.filter((d) => d < 0)) });
    } else if (def.id === 'space') {
      if (roll < 0.2) tiles.push({ t: 'warp', delta: rng.pick(WARP_DELTAS) });
      else if (roll < 0.42) tiles.push({ t: 'event' });
      else if (roll < 0.58) tiles.push({ t: 'coin', delta: rng.pick(COIN_DELTAS) });
      else if (roll < 0.72) tiles.push({ t: 'chest' });
      else if (roll < 0.84) tiles.push({ t: 'bonus', v: 10 });
      else if (roll < 0.94) tiles.push({ t: 'coin', delta: rng.pick(COIN_DELTAS.filter((d) => d > 0)) });
      else tiles.push({ t: 'coin', delta: -7 });
    } else if (def.id === 'pirate') {
      if (roll < 0.32) tiles.push({ t: 'coin', delta: rng.pick(COIN_DELTAS) });
      else if (roll < 0.5) tiles.push({ t: 'chest' });
      else if (roll < 0.64) tiles.push({ t: 'event' });
      else if (roll < 0.78) tiles.push({ t: 'bonus', v: 12 });
      else if (roll < 0.9) tiles.push({ t: 'warp', delta: rng.pick(WARP_DELTAS) });
      else tiles.push({ t: 'coin', delta: -5 });
    } else if (def.id === 'volcano') {
      if (roll < 0.3) tiles.push({ t: 'event' });
      else if (roll < 0.55) tiles.push({ t: 'coin', delta: rng.pick(COIN_DELTAS) });
      else if (roll < 0.72) tiles.push({ t: 'warp', delta: rng.pick(WARP_DELTAS) });
      else if (roll < 0.85) tiles.push({ t: 'chest' });
      else if (roll < 0.93) tiles.push({ t: 'bonus', v: 10 });
      else tiles.push({ t: 'coin', delta: -6 });
    } else {
      if (roll < 0.42) tiles.push({ t: 'coin', delta: rng.pick(COIN_DELTAS) });
      else if (roll < 0.62) tiles.push({ t: 'event' });
      else if (roll < 0.78) tiles.push({ t: 'chest' });
      else if (roll < 0.88) tiles.push({ t: 'bonus', v: 10 });
      else if (roll < 0.95) tiles.push({ t: 'warp', delta: rng.pick(WARP_DELTAS) });
      else tiles.push({ t: 'coin', delta: -4 });
    }
  }
  return { id: def.id, name: def.name, desc: def.desc, tiles };
}

/** Move `steps` tiles (may be negative) around a cyclic board. */
export function advancePosition(pos, steps, length) {
  if (steps >= 0) {
    const raw = pos + steps;
    return { pos: raw % length, passedStart: Math.floor(raw / length) };
  }
  const raw = ((pos + steps) % length + length) % length;
  return { pos: raw, passedStart: 0 };
}