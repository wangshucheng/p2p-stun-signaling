import { PLAYER_COLORS } from './board-view.js';
import { MINIGAMES } from '/shared/minigames/index.js';

export const MG_W = 800;
export const MG_H = 450;

const RPS_MOVES = ['rock', 'scissors', 'paper'];
const RPS_ICON = { rock: '✊', scissors: '✌️', paper: '✋' };
const TETRIS_COLORS = { I: '#4aa8ff', O: '#ffd166', T: '#c792ea', S: '#3ddc97', Z: '#ff7a9c', J: '#7aa2f7', L: '#ffb454', G: '#6b7280' };

function metaOf(state, id) {
  let idx = state && state.players ? state.players.findIndex((p) => p.id === id) : -1;
  if (idx < 0) idx = 0;
  const p = state && state.players ? state.players[idx] : null;
  return { idx, name: p ? p.name : id, color: PLAYER_COLORS[idx % PLAYER_COLORS.length] };
}

function bg(ctx, c1, c2) {
  const g = ctx.createLinearGradient(0, 0, 0, MG_H);
  g.addColorStop(0, c1);
  g.addColorStop(1, c2);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, MG_W, MG_H);
}

function circle(ctx, x, y, r, fill, stroke, lw = 2) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.lineWidth = lw; ctx.strokeStyle = stroke; ctx.stroke(); }
}

function label(ctx, text, x, y, color = '#fff', size = 12, align = 'center') {
  ctx.font = `bold ${size}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(5,8,20,0.85)';
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

function rr(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawMashRace(ctx, snap, state) {
  bg(ctx, '#1a2247', '#2a1f45');
  const ps = snap.players;
  const n = ps.length;
  const laneH = Math.min(64, (MG_H - 50) / n);
  const top = (MG_H - laneH * n) / 2;
  const x0 = 62;
  const trackW = MG_W - x0 - 28;
  ps.forEach((p, i) => {
    const m = metaOf(state, p.id);
    const y = top + (p.lane ?? i) * laneH + laneH / 2;
    rr(ctx, x0, y - 14, trackW, 28, 14);
    ctx.fillStyle = 'rgba(255,255,255,0.07)';
    ctx.fill();
    rr(ctx, x0, y - 14, Math.max(6, trackW * Math.min(1, p.x / 100)), 28, 14);
    ctx.fillStyle = m.color + '66';
    ctx.fill();
    // finish line
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    for (let k = 0; k < 4; k += 1) ctx.fillRect(x0 + trackW - 4, y - 14 + k * 7, 4, 4);
    const px = x0 + trackW * Math.min(1, p.x / 100);
    circle(ctx, px, y, 13, m.color, '#fff', 2);
    ctx.font = '15px "Segoe UI Emoji", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.done ? '🏁' : '🏃', px, y + 1);
    label(ctx, m.name, x0 + 2, y - 22, m.color, 12, 'left');
    label(ctx, p.done ? '完成!' : Math.round(p.x) + '%', MG_W - 8, y, '#fff', 11, 'right');
  });
}

function drawMeteorDodge(ctx, snap, state) {
  bg(ctx, '#0d1330', '#1c1035');
  // deterministic stars
  for (let i = 0; i < 60; i += 1) {
    const sx = (i * 127) % MG_W;
    const sy = (i * 71) % 360;
    ctx.fillStyle = `rgba(255,255,255,${0.12 + ((i * 37) % 30) / 100})`;
    ctx.fillRect(sx, sy, 2, 2);
  }
  ctx.fillStyle = '#1f3b2e';
  ctx.fillRect(0, 392, MG_W, MG_H - 392);
  ctx.fillStyle = '#2f5a44';
  ctx.fillRect(0, 392, MG_W, 4);
  for (const mt of snap.meteors) {
    const g = ctx.createRadialGradient(mt.x - mt.r * 0.3, mt.y - mt.r * 0.3, 1, mt.x, mt.y, mt.r);
    g.addColorStop(0, '#ffe6a3');
    g.addColorStop(0.5, '#ff9d3c');
    g.addColorStop(1, '#c2410c');
    circle(ctx, mt.x, mt.y, mt.r, g, 'rgba(255,120,40,0.5)', 2);
    ctx.strokeStyle = 'rgba(255,170,90,0.45)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(mt.x + mt.r * 0.5, mt.y - mt.r * 0.6);
    ctx.lineTo(mt.x + mt.r * 0.9, mt.y - mt.r * 2.6);
    ctx.stroke();
  }
  for (const p of snap.players) {
    const m = metaOf(state, p.id);
    if (p.out) {
      ctx.globalAlpha = 0.45;
      circle(ctx, p.x, p.y, 13, '#555', '#999', 2);
      ctx.globalAlpha = 1;
      label(ctx, '💀', p.x, p.y, '#fff', 15);
      continue;
    }
    circle(ctx, p.x, p.y, 13, m.color, '#fff', 2);
    label(ctx, m.name, p.x, p.y - 26, m.color, 11);
    let hearts = '';
    for (let i = 0; i < p.lives; i += 1) hearts += '❤';
    label(ctx, hearts || ' ', p.x, p.y + 25, '#ff6b81', 11);
  }
}

function drawCoinGrab(ctx, snap, state) {
  bg(ctx, '#141c3a', '#1d2a4d');
  ctx.strokeStyle = 'rgba(255,255,255,0.05)';
  ctx.lineWidth = 1;
  for (let x = 0; x < MG_W; x += 40) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, MG_H); ctx.stroke(); }
  for (let y = 0; y < MG_H; y += 40) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(MG_W, y); ctx.stroke(); }
  for (const c of snap.coins) {
    const r = c.v >= 3 ? 12 : 8;
    circle(ctx, c.x, c.y, r + 3, 'rgba(255,209,102,0.18)');
    circle(ctx, c.x, c.y, r, '#ffd166', '#b8860b', 2);
    ctx.fillStyle = '#b8860b';
    ctx.font = `bold ${Math.round(r * 1.1)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('$', c.x, c.y + 1);
    if (c.v >= 3) label(ctx, '★', c.x, c.y - r - 8, '#ffd166', 10);
  }
  for (const p of snap.players) {
    const m = metaOf(state, p.id);
    circle(ctx, p.x, p.y, 14, m.color, '#fff', 2);
    label(ctx, m.name, p.x, p.y - 24, m.color, 11);
    label(ctx, '🪙 ' + p.score, p.x, p.y + 25, '#ffd166', 11);
  }
}

function drawSumoPush(ctx, snap, state) {
  bg(ctx, '#131313', '#1e1a33');
  circle(ctx, snap.cx, snap.cy, snap.r + 10, 'rgba(122,162,247,0.12)');
  const g = ctx.createRadialGradient(snap.cx, snap.cy, 10, snap.cx, snap.cy, snap.r);
  g.addColorStop(0, '#3b4a86');
  g.addColorStop(1, '#232c55');
  circle(ctx, snap.cx, snap.cy, snap.r, g, '#7aa2f7', 4);
  // inner ring warning
  ctx.beginPath();
  ctx.arc(snap.cx, snap.cy, snap.r * 0.55, 0, Math.PI * 2);
  ctx.setLineDash([6, 8]);
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.setLineDash([]);
  for (const p of snap.players) {
    if (!p.alive) continue;
    const m = metaOf(state, p.id);
    ctx.beginPath();
    ctx.arc(p.x, p.y, 17, 0, Math.PI * 2);
    ctx.fillStyle = m.color;
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    label(ctx, m.name, p.x, p.y - 27, m.color, 11);
  }
}

function drawBombPass(ctx, snap, state) {
  bg(ctx, '#241424', '#3a1421');
  for (const p of snap.players) {
    if (!p.alive) continue;
    const m = metaOf(state, p.id);
    if (p.hasBomb) {
      const pulse = 22 + Math.sin(snap.t * 12) * 3;
      circle(ctx, p.x, p.y, 20, 'rgba(255,70,70,0.22)', 'rgba(255,90,90,0.8)', 2);
      ctx.globalAlpha = 0.35 + Math.sin(snap.t * 12) * 0.1;
      circle(ctx, p.x, p.y, pulse, 'rgba(255,60,60,0.2)');
      ctx.globalAlpha = 1;
    }
    circle(ctx, p.x, p.y, 13, m.color, '#fff', 2);
    label(ctx, m.name, p.x, p.y - 24, m.color, 11);
  }
  if (snap.bomb) {
    ctx.font = '22px "Segoe UI Emoji", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('💣', snap.bomb.x, snap.bomb.y - 30);
  }
  // fuse bar
  const bw = 240;
  const bx = (MG_W - bw) / 2;
  rr(ctx, bx - 6, 10, bw + 12, 22, 11);
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.fill();
  const frac = Math.max(0, Math.min(1, snap.fuse / 7));
  if (frac > 0) {
    rr(ctx, bx, 14, Math.max(4, bw * frac), 14, 7);
    ctx.fillStyle = frac < 0.3 ? '#ff4d4f' : '#ffb454';
    ctx.fill();
  }
  label(ctx, `引线 ${snap.fuse.toFixed(1)}s`, MG_W / 2, 21, '#fff', 12);
}

function drawRpsArena(ctx, snap, state) {
  bg(ctx, '#161d3d', '#231a3f');
  label(ctx, `第 ${snap.round} / ${snap.rounds} 轮`, MG_W / 2, 24, '#fff', 18);
  label(ctx, snap.phase === 'pick' ? `选择中… ${snap.timeLeft.toFixed(1)}s` : '揭晓！', MG_W / 2, 48, snap.phase === 'pick' ? '#ffd166' : '#3ddc97', 14);
  const ps = snap.players;
  const n = ps.length;
  const cols = Math.min(4, n);
  const rows = Math.ceil(n / cols);
  const gap = 12;
  const cardW = Math.min(172, (MG_W - 80 - gap * (cols - 1)) / cols);
  const cardH = Math.min(160, (MG_H - 90 - gap * (rows - 1)) / rows);
  const totalW = cols * cardW + (cols - 1) * gap;
  const x0 = (MG_W - totalW) / 2;
  const y0 = 66;
  ps.forEach((p, i) => {
    const m = metaOf(state, p.id);
    const cx = x0 + (i % cols) * (cardW + gap);
    const cy = y0 + Math.floor(i / cols) * (cardH + gap);
    rr(ctx, cx, cy, cardW, cardH, 14);
    ctx.fillStyle = p.locked ? 'rgba(255,255,255,0.1)' : 'rgba(255,255,255,0.05)';
    ctx.fill();
    ctx.lineWidth = p.locked ? 2.5 : 1.5;
    ctx.strokeStyle = p.locked ? m.color : 'rgba(255,255,255,0.18)';
    ctx.stroke();
    label(ctx, m.name, cx + cardW / 2, cy + 20, m.color, 13);
    const midY = cy + cardH * 0.5;
    if (snap.phase === 'reveal' && p.move) {
      ctx.font = `${Math.round(cardH * 0.36)}px "Segoe UI Emoji", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(RPS_ICON[p.move] || '❔', cx + cardW / 2, midY);
    } else if (p.locked) {
      label(ctx, '🔒', cx + cardW / 2, midY, '#fff', Math.round(cardH * 0.3));
    } else {
      ctx.globalAlpha = 0.55;
      ctx.font = `${Math.round(cardH * 0.32)}px "Segoe UI Emoji", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(RPS_ICON[RPS_MOVES[p.cursor]] || '❔', cx + cardW / 2, midY);
      ctx.globalAlpha = 1;
      // cursor arrows
      label(ctx, '◀', cx + 16, midY, '#ffd166', 14);
      label(ctx, '▶', cx + cardW - 16, midY, '#ffd166', 14);
    }
    label(ctx, `⭐ ${p.score}`, cx + cardW / 2, cy + cardH - 16, '#ffd166', 13);
  });
}

function drawSpeedTetris(ctx, snap, state) {
  bg(ctx, '#0f1428', '#171b33');
  const ps = snap.players;
  const n = ps.length;
  const cols = Math.min(4, n);
  const rows = Math.ceil(n / cols);
  const cellW = MG_W / cols;
  const cellH = MG_H / rows;
  ps.forEach((p, i) => {
    const m = metaOf(state, p.id);
    const ox = (i % cols) * cellW;
    const oy = Math.floor(i / cols) * cellH;
    const cw = Math.floor((cellW - 16) / 10);
    const chh = Math.floor((cellH - 30) / 20);
    const cs = Math.max(4, Math.min(cw, chh));
    const bx = ox + (cellW - cs * 10) / 2;
    const by = oy + 24;
    label(ctx, `${m.name} · 消行 ${p.lines}`, ox + cellW / 2, oy + 12, m.color, 12);
    if (!p.alive) {
      rr(ctx, bx - 2, by - 2, cs * 10 + 4, cs * 20 + 4, 4);
      ctx.fillStyle = 'rgba(0,0,0,0.4)';
      ctx.fill();
      label(ctx, '💀 出局', ox + cellW / 2, oy + cellH / 2, '#ff7a9c', 16);
      return;
    }
    if (typeof p.board === 'string' && p.board.length === 200) {
      for (let r = 0; r < 20; r += 1) {
        for (let c = 0; c < 10; c += 1) {
          const ch = p.board[r * 10 + c];
          if (ch === '.') {
            ctx.fillStyle = 'rgba(255,255,255,0.035)';
            ctx.fillRect(bx + c * cs, by + r * cs, cs - 1, cs - 1);
          } else {
            ctx.fillStyle = TETRIS_COLORS[ch] || '#888';
            ctx.fillRect(bx + c * cs, by + r * cs, cs - 1, cs - 1);
          }
        }
      }
    }
    if (p.piece && p.piece.cells) {
      ctx.fillStyle = TETRIS_COLORS[p.piece.t] || '#fff';
      for (let k = 0; k + 1 < p.piece.cells.length; k += 2) {
        const x = p.piece.cells[k];
        const y = p.piece.cells[k + 1];
        if (y < 0) continue;
        ctx.fillRect(bx + x * cs, by + y * cs, cs - 1, cs - 1);
        ctx.fillStyle = 'rgba(255,255,255,0.35)';
        ctx.fillRect(bx + x * cs, by + y * cs, cs - 1, 2);
        ctx.fillStyle = TETRIS_COLORS[p.piece.t] || '#fff';
      }
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(bx - 2, by - 2, cs * 10 + 4, cs * 20 + 4);
  });
}

function drawWhackMole(ctx, snap, state) {
  bg(ctx, '#14241a', '#1d3325');
  const ps = snap.players;
  const n = ps.length;
  const cols = Math.min(4, Math.max(1, n));
  const rows = Math.ceil(n / cols);
  const cellW = MG_W / cols;
  const cellH = MG_H / rows;
  ps.forEach((p, i) => {
    const m = metaOf(state, p.id);
    const ox = (i % cols) * cellW;
    const oy = Math.floor(i / cols) * cellH;
    const gridSize = Math.min(cellW - 22, cellH - 52);
    const cell = gridSize / 3;
    const bx = ox + (cellW - gridSize) / 2;
    const by = oy + 36;
    label(ctx, `${m.name} · 🔨 ${p.score}`, ox + cellW / 2, oy + 15, m.color, 12);
    for (let gy = 0; gy < 3; gy += 1) {
      for (let gx = 0; gx < 3; gx += 1) {
        const idx = gy * 3 + gx;
        const x = bx + gx * cell;
        const y = by + gy * cell;
        const pad = Math.max(2, cell * 0.08);
        rr(ctx, x + pad, y + pad, cell - pad * 2, cell - pad * 2, 7);
        ctx.fillStyle = 'rgba(0,0,0,0.35)';
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.stroke();
        label(ctx, '🕳', x + cell / 2, y + cell / 2 + 1, '#6b7280', Math.max(10, Math.round(cell * 0.34)));
        if (p.hole === idx) {
          ctx.globalAlpha = p.golden ? 0.4 : 0.24;
          circle(ctx, x + cell / 2, y + cell / 2, cell * 0.42, p.golden ? '#ffd166' : '#a3e635');
          ctx.globalAlpha = 1;
          label(ctx, p.golden ? '🌟' : '🐹', x + cell / 2, y + cell / 2 + 1, '#fff', Math.round(cell * 0.48));
        }
        if (p.cx === gx && p.cy === gy) {
          ctx.lineWidth = 3;
          ctx.strokeStyle = m.color;
          rr(ctx, x + pad, y + pad, cell - pad * 2, cell - pad * 2, 7);
          ctx.stroke();
          circle(ctx, x + cell * 0.82, y + cell * 0.18, Math.max(3, cell * 0.07), m.color, '#fff', 1);
        }
      }
    }
  });
}

function drawTugWar(ctx, snap, state) {
  bg(ctx, '#221528', '#301a1d');
  label(ctx, snap.rope > 0.05 ? '玩家队占优！' : snap.rope < -0.05 ? '巨怪正在发力！' : '势均力敌！', MG_W / 2, 26, '#fff', 16);
  const y = 185;
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  ctx.fillRect(80, y - 4, MG_W - 160, 8);
  ctx.fillStyle = 'rgba(255,255,255,0.25)';
  for (let k = 0; k <= 10; k += 1) ctx.fillRect(80 + ((MG_W - 160) * k) / 10 - 1, y - 12, 2, 24);
  const cx = MG_W / 2 + snap.rope * 280;
  ctx.font = '64px "Segoe UI Emoji", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('👹', 96, y);
  label(ctx, '巨怪', 96, y + 48, '#ff7a9c', 12);
  ctx.strokeStyle = '#c8a165';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(128, y);
  ctx.lineTo(cx, y);
  ctx.stroke();
  ctx.strokeStyle = '#f4d58d';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(128, y);
  ctx.lineTo(cx, y);
  ctx.stroke();
  ctx.fillStyle = '#ff4d4f';
  ctx.fillRect(cx - 2, y - 26, 4, 52);
  ctx.beginPath();
  ctx.moveTo(cx + 2, y - 26);
  ctx.lineTo(cx + 30, y - 18);
  ctx.lineTo(cx + 2, y - 10);
  ctx.closePath();
  ctx.fill();
  const ps = snap.players;
  const n = ps.length;
  const baseX = MG_W - 92;
  ps.forEach((p, i) => {
    const m = metaOf(state, p.id);
    const py = y - 96 + (n === 1 ? 96 : (i / (n - 1)) * 192);
    const px = baseX - (i % 2) * 24;
    ctx.strokeStyle = m.color + '88';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(Math.min(cx + 40, baseX - 76), y);
    ctx.stroke();
    circle(ctx, px, py, 12, m.color, '#fff', 2);
    label(ctx, m.name, px - 18, py - 5, m.color, 11, 'right');
    label(ctx, `${p.taps} 次`, px - 18, py + 10, '#ffd166', 10, 'right');
  });
  const bw = 360;
  const bx = (MG_W - bw) / 2;
  const by = 392;
  rr(ctx, bx, by, bw, 16, 8);
  ctx.fillStyle = 'rgba(0,0,0,0.4)';
  ctx.fill();
  const pos = Math.max(0, Math.min(1, (snap.rope + 1) / 2));
  circle(ctx, bx + bw * pos, by + 8, 9, '#ffd166', '#fff', 2);
  label(ctx, '← 巨怪', bx - 10, by + 8, '#ff7a9c', 11, 'right');
  label(ctx, '玩家 →', bx + bw + 10, by + 8, '#3ddc97', 11, 'left');
  label(ctx, `巨怪拉力 ${snap.bossPull}/s`, MG_W / 2, by - 18, 'rgba(255,255,255,0.6)', 11);
}

const RENDERERS = {
  'mash-race': drawMashRace,
  'meteor-dodge': drawMeteorDodge,
  'coin-grab': drawCoinGrab,
  'sumo-push': drawSumoPush,
  'bomb-pass': drawBombPass,
  'rps-arena': drawRpsArena,
  'speed-tetris': drawSpeedTetris,
  'whack-mole': drawWhackMole,
  'tug-war': drawTugWar,
};

export function drawMinigame(ctx, mg, state, opts = {}) {
  ctx.clearRect(0, 0, MG_W, MG_H);
  if (!mg || !mg.snapshot) {
    bg(ctx, '#0f1428', '#171b33');
    label(ctx, '加载小游戏…', MG_W / 2, MG_H / 2, '#fff', 20);
    return;
  }
  const fn = RENDERERS[mg.id];
  if (fn) {
    fn(ctx, mg.snapshot, state, opts);
  } else {
    bg(ctx, '#0f1428', '#171b33');
    label(ctx, mg.id, MG_W / 2, MG_H / 2, '#fff', 20);
  }
}

export function minigameInfo(id) {
  return MINIGAMES[id] || null;
}