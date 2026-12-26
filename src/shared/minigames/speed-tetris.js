import { RNG } from '../rng.js';
import { WORLD, edge, normalizeInput, survivalRanking } from './common.js';

export const meta = {
  id: 'speed-tetris', name: '方块对决', icon: '🧱',
  desc: '每人一块棋盘，消行就给随机对手塞垃圾行，90 秒后消行最多者胜！',
  controls: '← → 移动，↑ 旋转，↓ 软降，空格/Enter 硬降', durationMs: 90000,
};

export const TT_COLS = 10;
export const TT_ROWS = 20;
const SHAPES = {
  I: [[0, 0, 0, 0], [1, 1, 1, 1], [0, 0, 0, 0], [0, 0, 0, 0]],
  O: [[1, 1], [1, 1]],
  T: [[0, 1, 0], [1, 1, 1], [0, 0, 0]],
  S: [[0, 1, 1], [1, 1, 0], [0, 0, 0]],
  Z: [[1, 1, 0], [0, 1, 1], [0, 0, 0]],
  J: [[1, 0, 0], [1, 1, 1], [0, 0, 0]],
  L: [[0, 0, 1], [1, 1, 1], [0, 0, 0]],
};
const TYPES = Object.keys(SHAPES);
const SCORE_TABLE = [0, 100, 300, 500, 800];

function rotate(m) {
  const rows = m.length;
  const cols = m[0].length;
  const out = [];
  for (let c = 0; c < cols; c += 1) {
    const row = [];
    for (let r = rows - 1; r >= 0; r -= 1) row.push(m[r][c]);
    out.push(row);
  }
  return out;
}

function emptyBoard() {
  const b = [];
  for (let r = 0; r < TT_ROWS; r += 1) b.push(new Array(TT_COLS).fill('.'));
  return b;
}

function aliveList(state) {
  return state.list.filter((p) => p.alive);
}

function collide(p, m, px, py) {
  for (let r = 0; r < m.length; r += 1) {
    for (let c = 0; c < m[r].length; c += 1) {
      if (!m[r][c]) continue;
      const bx = px + c;
      const by = py + r;
      if (bx < 0 || bx >= TT_COLS || by >= TT_ROWS) return true;
      if (by >= 0 && p.board[by][bx] !== '.') return true;
    }
  }
  return false;
}

// Heuristic placement search: try every rotation and column, score by
// cleared lines, holes, aggregate height and surface bumpiness.
function bestPlacement(p) {
  let best = null;
  let m = p.piece.m;
  for (let rot = 0; rot < 4; rot += 1) {
    for (let x = -2; x < TT_COLS; x += 1) {
      if (collide(p, m, x, 0)) continue;
      let y = 0;
      while (!collide(p, m, x, y + 1)) y += 1;
      let bad = false;
      const sim = p.board.map((row) => row.slice());
      for (let r = 0; r < m.length && !bad; r += 1) {
        for (let c = 0; c < m[r].length; c += 1) {
          if (!m[r][c]) continue;
          const by = y + r;
          const bx = x + c;
          if (by < 0) { bad = true; break; }
          sim[by][bx] = 'B';
        }
      }
      if (bad) continue;
      let cleared = 0;
      for (let r = 0; r < TT_ROWS; r += 1) {
        if (sim[r].every((v) => v !== '.')) cleared += 1;
      }
      const heights = new Array(TT_COLS).fill(0);
      let holes = 0;
      for (let c = 0; c < TT_COLS; c += 1) {
        let seen = false;
        for (let r = 0; r < TT_ROWS; r += 1) {
          if (sim[r][c] !== '.') { if (!seen) { seen = true; heights[c] = TT_ROWS - r; } } else if (seen) holes += 1;
        }
      }
      let agg = 0;
      let bump = 0;
      for (let c = 0; c < TT_COLS; c += 1) {
        agg += heights[c];
        if (c > 0) bump += Math.abs(heights[c] - heights[c - 1]);
      }
      const score = cleared * 14 - holes * 5 - agg * 0.45 - bump * 0.5;
      if (!best || score > best.score) best = { rot, x, score };
    }
    m = rotate(m);
  }
  return best || { rot: p.piece.rot || 0, x: p.piece.x };
}

function eliminate(state, p, reason) {
  if (!p.alive) return;
  p.alive = false;
  p.deathReason = reason;
  state.eliminated.push(p.id);
  if (aliveList(state).length <= 1) state.finished = true;
}

function spawn(state, rng, p) {
  const type = rng.pick(TYPES);
  const m = SHAPES[type].map((row) => row.slice());
  p.piece = { type, m, x: Math.floor((TT_COLS - m[0].length) / 2), y: 0, rot: 0 };
  if (collide(p, p.piece.m, p.piece.x, p.piece.y)) { eliminate(state, p, 'topout'); return; }
  if (p.isBot) { p.plan = bestPlacement(p); p.botNextAt = state.t + 0.05; }
}

function addGarbage(state, rng, p, count) {
  if (!p.alive) return;
  for (let i = 0; i < count; i += 1) {
    p.board.shift();
    const row = new Array(TT_COLS).fill('G');
    row[rng.int(0, TT_COLS - 1)] = '.';
    p.board.push(row);
  }
  if (p.piece) {
    let guard = 0;
    while (collide(p, p.piece.m, p.piece.x, p.piece.y) && guard < 4) { p.piece.y -= 1; guard += 1; }
    if (collide(p, p.piece.m, p.piece.x, p.piece.y)) eliminate(state, p, 'garbage');
  }
}

function lockPiece(state, rng, p) {
  if (!p.alive || !p.piece) return;
  const { m, type, x, y } = p.piece;
  for (let r = 0; r < m.length; r += 1) {
    for (let c = 0; c < m[r].length; c += 1) {
      if (!m[r][c]) continue;
      const by = y + r;
      const bx = x + c;
      if (by < 0) { eliminate(state, p, 'topout'); return; }
      if (by < TT_ROWS && bx >= 0 && bx < TT_COLS) p.board[by][bx] = type;
    }
  }
  const kept = p.board.filter((row) => !row.every((v) => v !== '.'));
  const cleared = TT_ROWS - kept.length;
  if (cleared > 0) {
    while (kept.length < TT_ROWS) kept.unshift(new Array(TT_COLS).fill('.'));
    p.board = kept;
    p.lines += cleared;
    p.score += SCORE_TABLE[cleared] || 800;
    const others = state.list.filter((o) => o.alive && o !== p);
    if (others.length) addGarbage(state, rng, others[rng.int(0, others.length - 1)], Math.min(2, cleared));
  }
  spawn(state, rng, p);
}

function rotatePiece(p) {
  const rotated = rotate(p.piece.m);
  for (const kick of [0, -1, 1, -2, 2]) {
    if (!collide(p, rotated, p.piece.x + kick, p.piece.y)) {
      p.piece.m = rotated;
      p.piece.x += kick;
      p.piece.rot = ((p.piece.rot || 0) + 1) % 4;
      return true;
    }
  }
  return false;
}

function handleHuman(state, rng, p, inp) {
  if (!p.piece) return;
  if (edge(inp, p.prev, 'left') && !collide(p, p.piece.m, p.piece.x - 1, p.piece.y)) p.piece.x -= 1;
  if (edge(inp, p.prev, 'right') && !collide(p, p.piece.m, p.piece.x + 1, p.piece.y)) p.piece.x += 1;
  if (edge(inp, p.prev, 'up')) rotatePiece(p);
  if (edge(inp, p.prev, 'down')) {
    if (!collide(p, p.piece.m, p.piece.x, p.piece.y + 1)) p.piece.y += 1;
    else lockPiece(state, rng, p);
  }
  if (edge(inp, p.prev, 'action')) {
    let guard = 0;
    while (p.piece && !collide(p, p.piece.m, p.piece.x, p.piece.y + 1) && guard < 30) { p.piece.y += 1; guard += 1; }
    lockPiece(state, rng, p);
  }
  p.prev = inp;
}

function handleBot(state, rng, p) {
  if (!p.piece) return;
  if (state.t < p.botNextAt) return;
  p.botNextAt = state.t + 0.07;
  const plan = p.plan || (p.plan = bestPlacement(p));
  if (p.piece.rot !== plan.rot) {
    if (!rotatePiece(p)) plan.rot = p.piece.rot;
    return;
  }
  if (p.piece.x < plan.x) {
    if (!collide(p, p.piece.m, p.piece.x + 1, p.piece.y)) p.piece.x += 1;
    else plan.x = p.piece.x;
    return;
  }
  if (p.piece.x > plan.x) {
    if (!collide(p, p.piece.m, p.piece.x - 1, p.piece.y)) p.piece.x -= 1;
    else plan.x = p.piece.x;
    return;
  }
  let guard = 0;
  while (p.piece && !collide(p, p.piece.m, p.piece.x, p.piece.y + 1) && guard < 30) { p.piece.y += 1; guard += 1; }
  lockPiece(state, rng, p);
}

export function createState({ players, seed }) {
  const rng = new RNG((seed ^ 0x7e7e7e) >>> 0);
  const list = players.map((p) => ({
    id: p.id, isBot: !!p.isBot,
    board: emptyBoard(), piece: null, score: 0, lines: 0,
    alive: true, dropAcc: 0, prev: null, botNextAt: 0, botTargetX: 4,
  }));
  const state = { list, eliminated: [], t: 0, finished: false, rngS: 0 };
  for (const p of list) spawn(state, rng, p);
  state.rngS = rng.s;
  return state;
}

export function stepState(state, dt, inputs = {}) {
  if (state.finished) return state;
  const rng = new RNG(1);
  rng.s = state.rngS;
  state.t += dt;
  const t = state.t;
  const dropEvery = Math.max(0.22, 0.55 - t * 0.004);
  for (const p of state.list) {
    if (!p.alive) continue;
    if (p.isBot) handleBot(state, rng, p);
    else handleHuman(state, rng, p, normalizeInput(inputs[p.id]));
    if (!p.alive || !p.piece) continue;
    p.dropAcc += dt;
    while (p.dropAcc >= dropEvery && p.alive && p.piece) {
      p.dropAcc -= dropEvery;
      if (!collide(p, p.piece.m, p.piece.x, p.piece.y + 1)) p.piece.y += 1;
      else lockPiece(state, rng, p);
    }
  }
  if (t >= meta.durationMs / 1000 || aliveList(state).length <= 1) state.finished = true;
  state.rngS = rng.s;
  return state;
}

export function isFinished(state) { return state.finished; }

export function getRanking(state) {
  const aliveIds = aliveList(state).sort((a, b) => b.lines - a.lines || b.score - a.score).map((p) => p.id);
  return survivalRanking(state.list.map((p) => p.id), state.eliminated, aliveIds);
}

export function getSnapshot(state) {
  return {
    t: +state.t.toFixed(2),
    players: state.list.map((p) => {
      const cells = [];
      if (p.alive && p.piece) {
        const { m, x, y } = p.piece;
        for (let r = 0; r < m.length; r += 1) {
          for (let c = 0; c < m[r].length; c += 1) if (m[r][c]) cells.push(x + c, y + r);
        }
      }
      return {
        id: p.id, alive: p.alive, lines: p.lines, score: p.score,
        board: p.alive ? p.board.map((row) => row.join('')).join('') : '',
        piece: p.alive ? { t: p.piece ? p.piece.type : null, cells } : null,
        reason: p.deathReason || null,
      };
    }),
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