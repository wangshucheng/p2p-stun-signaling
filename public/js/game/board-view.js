import { TILE_META } from '/shared/constants.js';
import { clamp01, easeOutCubic, hopOffset } from './fx-math.js';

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

/* Deterministic star field: same layout every frame, only the twinkle phase moves. */
const STARS = Array.from({ length: 54 }, (_, i) => {
  const a = Math.sin((i + 1) * 127.1) * 43758.5453;
  const b = Math.sin((i + 1) * 311.7) * 24634.6345;
  const c = Math.sin((i + 1) * 74.7) * 56445.2345;
  return {
    x: (a - Math.floor(a)) * BOARD_W,
    y: (b - Math.floor(b)) * BOARD_H,
    r: 0.6 + (c - Math.floor(c)) * 1.5,
    phase: (c - Math.floor(c)) * Math.PI * 2,
  };
});

/**
 * Where a token should be drawn this frame: either snapped to its tile or
 * mid-hop between two tiles while a `fx.moves[seat]` entry is live.
 */
export function visualSeat(pos, move, pts, nowMs) {
  const base = pts[pos];
  if (!base) return null;
  if (!move || !Number.isFinite(move.t0)) {
    return { x: base.x, y: base.y, hop: 0, moving: false, seg: -1, local: 0 };
  }
  const dur = Math.max(1, move.dur);
  const k = (nowMs - move.t0) / dur;
  if (k >= 1 || k < 0) return { x: base.x, y: base.y, hop: 0, moving: false, seg: -1, local: 0 };
  const total = Math.max(1, move.steps | 0);
  const n = pts.length;
  const seg = Math.min(total - 1, Math.floor(clamp01(k) * total));
  const local = clamp01(k) * total - seg;
  const a = pts[(move.from + seg) % n];
  const b = pts[(move.from + seg + 1) % n];
  if (!a || !b) return { x: base.x, y: base.y, hop: 0, moving: false, seg: -1, local: 0 };
  const e = easeOutCubic(local);
  const hop = hopOffset(local, 16);
  return {
    x: a.x + (b.x - a.x) * e,
    y: a.y + (b.y - a.y) * e - hop,
    hop,
    moving: true,
    seg,
    local,
  };
}

export function drawBoard(ctx, state, opts = {}) {
  const W = BOARD_W;
  const H = BOARD_H;
  const t = opts.t || 0;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : t * 1000;
  const fx = opts.fx || null;
  ctx.clearRect(0, 0, W, H);
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#141a36');
  bg.addColorStop(0.5, '#1b2148');
  bg.addColorStop(1, '#201a3c');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Twinkling star field (replaces the flat dot grid; same visual budget).
  for (const star of STARS) {
    const tw = 0.18 + 0.30 * (0.5 + 0.5 * Math.sin(t * 1.5 + star.phase));
    ctx.beginPath();
    ctx.arc(star.x, star.y, star.r, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(255,255,255,${tw.toFixed(3)})`;
    ctx.fill();
  }

  if (!state || !state.board) {
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.font = 'bold 24px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('等待游戏开始…', W / 2, H / 2);
    return;
  }

  // Short damped shake for traps/steals — applied to the board contents only so the
  // background gradient never exposes a blank edge.
  let sx = 0;
  let sy = 0;
  const shake = opts.shake;
  if (shake && Number.isFinite(shake.t0) && nowMs - shake.t0 < 460) {
    const k = clamp01((nowMs - shake.t0) / 460);
    const decay = 1 - k;
    const amp = (Number.isFinite(shake.amp) ? shake.amp : 9) * decay;
    sx = Math.sin(k * 48) * amp;
    sy = Math.cos(k * 39) * amp * 0.55;
  }
  ctx.save();
  ctx.translate(sx, sy);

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
  // Negative offset scrolls the dashes forward along the route.
  ctx.lineDashOffset = -((nowMs * 0.02) % 16);
  ctx.strokeStyle = 'rgba(255,255,255,0.22)';
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineDashOffset = 0;

  const cur = state.phase === 'playing' || state.phase === 'finished' ? state.players[state.currentSeat] : null;

  // Halo behind the tile the active player stands on.
  if (cur && state.phase === 'playing') {
    const cpt = pts[cur.pos];
    if (cpt) {
      const halo = ctx.createRadialGradient(cpt.x, cpt.y, cpt.size * 0.4, cpt.x, cpt.y, cpt.size * 3.2);
      const pulse = 0.16 + 0.06 * Math.sin(t * 3);
      halo.addColorStop(0, `rgba(255,225,150,${pulse.toFixed(3)})`);
      halo.addColorStop(1, 'rgba(255,225,150,0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cpt.x, cpt.y, cpt.size * 3.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Landing rings (expanding, from recent moves).
  if (fx && Array.isArray(fx.landings)) {
    for (const landing of fx.landings) {
      if (!landing) continue;
      const age = nowMs - landing.t0;
      if (!(age >= 0) || age > 620) continue;
      const pt = pts[landing.pos];
      if (!pt) continue;
      const k = clamp01(age / 620);
      const radius = pt.size + 6 + easeOutCubic(k) * pt.size * 2.1;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255,255,255,${((1 - k) * 0.55).toFixed(3)})`;
      ctx.lineWidth = 2.5 * (1 - k) + 0.5;
      ctx.stroke();
    }
  }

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

  const colors = opts.colors || PLAYER_COLORS;
  const seats = state.players.map((p, i) => ({
    p,
    i,
    vis: visualSeat(p.pos, fx && fx.moves ? fx.moves[i] : null, pts, nowMs),
  })).filter((s) => s.vis);

  // Group *static* tokens sharing a tile so they fan out instead of overlapping.
  const groups = new Map();
  for (const seat of seats) {
    if (!seat.vis || seat.vis.moving) continue;
    const arr = groups.get(seat.p.pos) || [];
    arr.push(seat);
    groups.set(seat.p.pos, arr);
  }
  for (const [pos, arr] of groups) {
    arr.forEach((seat, k) => {
      const pt = pts[pos];
      if (!pt) return;
      if (arr.length > 1) {
        const ang = -Math.PI / 2 + (k / arr.length) * Math.PI * 2;
        seat.vis.x += Math.cos(ang) * pt.size * 0.5;
        seat.vis.y += Math.sin(ang) * pt.size * 0.5;
      }
    });
  }

  // Draw the active player last so their token is never hidden.
  const ordered = seats.slice().sort((a, b) => {
    const ac = state.phase === 'playing' && state.currentSeat === a.i ? 1 : 0;
    const bc = state.phase === 'playing' && state.currentSeat === b.i ? 1 : 0;
    return ac - bc;
  });

  for (const { p, i, vis } of ordered) {
    const pt = pts[p.pos];
    if (!pt) continue;
    const color = colors[i % colors.length];
    const isCur = state.phase === 'playing' && state.currentSeat === i;
    const r = Math.max(10, Math.min(14, pt.size * 0.62));

    // Motion trail + ground shadow sell the hop without extra sprites.
    if (vis.moving) {
      for (let s = 1; s <= 3; s += 1) {
        ctx.beginPath();
        ctx.arc(vis.x, vis.y + s * 4, r * (1 - s * 0.18), 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.14 * (1 - s / 4);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }
    const shadowScale = 1 - Math.min(0.5, vis.hop / 40);
    ctx.beginPath();
    ctx.ellipse(vis.x, vis.y + r * 1.05 + vis.hop * 0.35, r * 0.85 * shadowScale, r * 0.3 * shadowScale, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fill();

    if (isCur) {
      ctx.beginPath();
      ctx.arc(vis.x, vis.y, r + 5 + Math.sin(t * 6) * 2, 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(vis.x, vis.y, r + 9 + Math.sin(t * 6 + 1) * 2.5, 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.28;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    ctx.arc(vis.x, vis.y, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.stroke();
    ctx.fillStyle = '#0b1024';
    ctx.font = `bold ${Math.round(r * 0.95)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.isBot ? '🤖' : String(p.name || '?').slice(0, 1), vis.x, vis.y + 1);
    // name label
    ctx.font = 'bold 10px sans-serif';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(5,8,20,0.9)';
    const label = shortName(p.name) + (p.id === state.winnerId ? ' 👑' : '');
    ctx.strokeText(label, vis.x, vis.y + r + 12);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, vis.x, vis.y + r + 12);
  }
  ctx.restore();
}