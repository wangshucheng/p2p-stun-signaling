import { TILE_META } from '/shared/constants.js';

export const PLAYER_COLORS = ['#ff7a9c', '#4aa8ff', '#3ddc97', '#ffd166', '#c792ea', '#ffb454', '#7aa2f7', '#f07178'];
export const BOARD_W = 900;
export const BOARD_H = 560;

const layoutCache = new Map();

/** Places n tiles evenly around the perimeter of a cols×rows grid. */
export function computeBoardLayout(n) {
  const key = n;
  if (layoutCache.has(key)) return layoutCache.get(key);
  const W = BOARD_W;
  const H = BOARD_H;
  let best = null;
  for (let cols = 5; cols <= 18; cols += 1) {
    for (let rows = 4; rows <= 12; rows += 1) {
      const per = 2 * (cols + rows) - 4;
      if (per < n) continue;
      const waste = per - n;
      const cw = (W - 90) / cols;
      const ch = (H - 90) / rows;
      const diff = Math.abs(cw - ch);
      const score = waste * 500 + diff;
      if (!best || score < best.score) best = { cols, rows, per, score };
    }
  }
  if (!best) best = { cols: 18, rows: 12, per: 2 * 30 - 4 };
  const { cols, rows } = best;
  const cells = [];
  for (let c = 0; c < cols; c += 1) cells.push([c, 0]);
  for (let r = 1; r < rows; r += 1) cells.push([cols - 1, r]);
  for (let c = cols - 2; c >= 0; c -= 1) cells.push([c, rows - 1]);
  for (let r = rows - 2; r >= 1; r -= 1) cells.push([0, r]);
  const per = cells.length;
  const padX = 46;
  const padY = 44;
  const cw = (W - padX * 2) / cols;
  const ch = (H - padY * 2) / rows;
  const size = Math.max(13, Math.min(22, Math.min(cw, ch) * 0.33));
  const points = [];
  for (let i = 0; i < n; i += 1) {
    const idx = Math.min(per - 1, Math.floor((i * per) / n));
    const [c, r] = cells[idx];
    points.push({
      x: padX + (c + 0.5) * cw,
      y: padY + (r + 0.5) * ch,
      size,
      cellW: cw,
      cellH: ch,
    });
  }
  const layout = { n, points, W, H };
  layoutCache.set(key, layout);
  return layout;
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function shortName(name) {
  const s = String(name || '?');
  return s.length > 4 ? s.slice(0, 4) : s;
}

export function drawBoard(ctx, state, opts = {}) {
  const W = BOARD_W;
  const H = BOARD_H;
  const t = opts.t || 0;
  ctx.clearRect(0, 0, W, H);
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#141a36');
  bg.addColorStop(0.5, '#1b2148');
  bg.addColorStop(1, '#201a3c');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  // subtle dot grid
  ctx.fillStyle = 'rgba(255,255,255,0.035)';
  for (let y = 20; y < H; y += 36) {
    for (let x = 20 + ((y / 36) % 2) * 18; x < W; x += 36) ctx.fillRect(x, y, 2, 2);
  }
  if (!state || !state.board) {
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.font = 'bold 24px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('等待游戏开始…', W / 2, H / 2);
    return;
  }
  const layout = computeBoardLayout(state.board.tiles.length);
  const pts = layout.points;

  // path between tiles
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
  ctx.lineWidth = Math.max(18, Math.min(34, layout.points[0].cellW * 0.42));
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(255,255,255,0.07)';
  ctx.stroke();
  ctx.lineWidth = 3;
  ctx.setLineDash([2, 14]);
  ctx.strokeStyle = 'rgba(255,255,255,0.22)';
  ctx.stroke();
  ctx.setLineDash([]);

  const cur = state.phase === 'playing' || state.phase === 'finished' ? state.players[state.currentSeat] : null;

  state.board.tiles.forEach((tile, i) => {
    const pt = pts[i];
    if (!pt) return;
    const meta = TILE_META[tile.t] || TILE_META.start;
    const isCurTile = cur && cur.pos === i && state.phase === 'playing';
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, pt.size + (isCurTile ? 3 + Math.sin(t * 5) * 1.2 : 0), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(13,18,40,0.94)';
    ctx.fill();
    ctx.lineWidth = tile.t === 'start' || tile.t === 'minigame' ? 3 : 2;
    ctx.strokeStyle = meta.color;
    ctx.stroke();
    ctx.font = `${Math.round(pt.size * 0.92)}px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff';
    ctx.fillText(meta.icon, pt.x, pt.y + 1);
    // small tile index
    ctx.font = '9px sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.fillText(String(i), pt.x, pt.y - pt.size - 5);
  });

  // traps
  for (const [idxStr, trap] of Object.entries(state.traps || {})) {
    if (!trap) continue;
    const pt = pts[Number(idxStr)];
    if (!pt) continue;
    ctx.font = `${Math.round(pt.size * 0.8)}px "Segoe UI Emoji", "Apple Color Emoji", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('🍌', pt.x + pt.size * 0.72, pt.y - pt.size * 0.72);
  }

  // players grouped by tile
  const byTile = new Map();
  state.players.forEach((p, i) => {
    const arr = byTile.get(p.pos) || [];
    arr.push({ p, i });
    byTile.set(p.pos, arr);
  });
  const colors = opts.colors || PLAYER_COLORS;
  for (const [pos, arr] of byTile) {
    const pt = pts[pos];
    if (!pt) continue;
    arr.forEach(({ p, i }, k) => {
      const n = arr.length;
      let px = pt.x;
      let py = pt.y;
      if (n > 1) {
        const ang = -Math.PI / 2 + (k / n) * Math.PI * 2;
        px += Math.cos(ang) * pt.size * 0.5;
        py += Math.sin(ang) * pt.size * 0.5;
      }
      const color = colors[i % colors.length];
      const isCur = state.phase === 'playing' && state.currentSeat === i;
      const r = Math.max(10, Math.min(14, pt.size * 0.62));
      if (isCur) {
        ctx.beginPath();
        ctx.arc(px, py, r + 4 + Math.sin(t * 6) * 1.5, 0, Math.PI * 2);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.stroke();
      ctx.fillStyle = '#0b1024';
      ctx.font = `bold ${Math.round(r * 0.95)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(p.isBot ? '🤖' : String(p.name || '?').slice(0, 1), px, py + 1);
      // name label
      ctx.font = 'bold 10px sans-serif';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(5,8,20,0.9)';
      const label = shortName(p.name) + (p.id === state.winnerId ? ' 👑' : '');
      ctx.strokeText(label, px, py + r + 12);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, px, py + r + 12);
    });
  }
}