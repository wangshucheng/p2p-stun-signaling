/**
 * DOM motion toolkit — zero dependency, no innerHTML, reduced-motion aware.
 *
 * Everything here is progressive enhancement: if `Element.animate` or WebGL is
 * unavailable the UI still renders, it just moves less. Board-canvas motion lives
 * in game/board-view.js and shares the maths in game/fx-math.js.
 */
import { h } from './dom.js';
import {
  clamp01, easeOutCubic, staggerDelay, dicePips, diceFaceRotation,
  parseFxLevel, resolveFxLevel, degradeFxLevel, recoverFxLevel,
  parseBoostMs, canBoostFx, FX_BOOST_MS_DEFAULT,
} from '../game/fx-math.js';

const CONFETTI_COLORS = ['#ff7a9c', '#4aa8ff', '#3ddc97', '#ffd166', '#c792ea', '#ffb454'];

let fxLevelCache = null;

/** Shared FX runtime: the frame guard and the temporary boost coordinate through it. */
const fxRt = {
  guard: null, // { ceiling, frames, onLevel, raf, running, count, started, prev }
  boost: null, // { baseline, until, timer, tickTimer, onTick, onChange }
};

function reduced() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/**
 * Current effect budget: `full` (default), `low` (entrances only, ambient loops
 * and the backdrop freeze) or `off`. Reads `?fx=` first, then reduced motion,
 * then the chain demo page — see `resolveFxLevel` in game/fx-math.js.
 */
export function fxLevel() {
  if (fxLevelCache) return fxLevelCache;
  const search = typeof location === 'undefined' ? '' : location.search;
  const explicit = parseFxLevel(search);
  const chainPage = /[?&]chain=1/.test(String(search));
  fxLevelCache = resolveFxLevel({ explicit, reducedMotion: reduced(), chainPage });
  return fxLevelCache;
}

/** Publishes the level to CSS (`html[data-fx]`) and returns it. */
export function applyFxLevel(level = fxLevel()) {
  if (typeof document === 'undefined') return level;
  fxLevelCache = level;
  document.documentElement.dataset.fx = level;
  return level;
}

/**
 * Whether this page should offer the temporary boost control, and for how long
 * (`?fxboost=<ms>`, default 8s). Only the implicit chain-page `low` budget
 * qualifies: explicit `?fx=` choices and reduced motion are never overridden.
 */
export function fxBoostConfig(search = typeof location === 'undefined' ? '' : location.search) {
  const raw = String(search || '');
  return {
    allowed: canBoostFx({ level: fxLevel(), explicit: parseFxLevel(raw), reducedMotion: reduced() }),
    ms: parseBoostMs(raw, FX_BOOST_MS_DEFAULT),
  };
}

function guardStop(guard) {
  guard.running = false;
  if (guard.raf) cancelAnimationFrame(guard.raf);
  guard.raf = 0;
}

function guardStart(guard) {
  if (!guard || guard.running) return;
  guard.running = true;
  guard.count = 0;
  guard.started = 0;
  guard.prev = 0;
  guard.raf = requestAnimationFrame((ts) => guardTick(guard, ts));
}

function guardTick(guard, ts) {
  if (!guard.running) return;
  guard.raf = 0;
  // A long gap means the tab was suspended/throttled, not that it is slow:
  // restart the sample instead of blaming the renderer for it.
  if (guard.prev && ts - guard.prev > 400) { guard.started = 0; guard.count = 0; }
  guard.prev = ts;
  if (!guard.started) guard.started = ts;
  guard.count += 1;
  if (guard.count >= guard.frames) {
    const avg = (ts - guard.started) / Math.max(1, guard.frames - 1);
    const cur = fxLevel();
    let next = degradeFxLevel(cur, avg);
    if (next === cur) next = recoverFxLevel(cur, avg, guard.ceiling);
    guard.started = 0;
    guard.count = 0;
    if (next !== cur) {
      applyFxLevel(next);
      // A boost lasts only while the page can afford `full`: the first slow
      // window ends it early so its countdown never fights the guard.
      if (fxRt.boost && next !== 'full') finishBoost({ restore: false, fromGuard: true });
      if (guard.onLevel) guard.onLevel(next, avg);
    } else if (cur === guard.ceiling && !fxRt.boost) {
      // Stable at the boot level and nothing boosted: nothing left to watch.
      guardStop(guard);
      return;
    }
  }
  guard.raf = requestAnimationFrame((nextTs) => guardTick(guard, nextTs));
}

/**
 * Watches the frame budget in rolling windows and moves the effect level:
 * degrade when the page is clearly starving (mean rAF interval > 34ms), and
 * recover one step when it has been comfortably fast again (<= 21ms), never
 * above the level the page booted with (`ceiling`). Effects are enrichment; the
 * game loop and the miner timers own the main thread.
 *
 * The sampler stops for good once a page has stayed at its ceiling through one
 * clean window, so a healthy tab pays a single second of rAF sampling. A
 * temporary `boostFx()` re-arms the sampler for as long as the boost lasts.
 */
export function installFxGuard({ frames = 90, now = null } = {}) {
  if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') return () => {};
  if (fxRt.guard) guardStop(fxRt.guard);
  const guard = {
    ceiling: fxLevel(),
    frames,
    onLevel: typeof now === 'function' ? now : null,
    raf: 0,
    running: false,
    count: 0,
    started: 0,
    prev: 0,
  };
  fxRt.guard = guard;
  guardStart(guard);
  return () => {
    guardStop(guard);
    if (fxRt.guard === guard) fxRt.guard = null;
  };
}

function clearBoostTimers(boost) {
  if (boost.timer) { clearTimeout(boost.timer); boost.timer = null; }
  if (boost.tickTimer) { clearInterval(boost.tickTimer); boost.tickTimer = null; }
}

function finishBoost({ restore = true, fromGuard = false } = {}) {
  const boost = fxRt.boost;
  if (!boost) return null;
  clearBoostTimers(boost);
  fxRt.boost = null;
  let level = fxLevel();
  if (restore && level === 'full') {
    applyFxLevel(boost.baseline);
    level = boost.baseline;
  }
  if (typeof boost.onChange === 'function') boost.onChange(level, 0);
  // In the guard-driven path the guard reports the degraded level itself.
  if (!fromGuard && fxRt.guard && typeof fxRt.guard.onLevel === 'function') {
    fxRt.guard.onLevel(level, 0);
  }
  return level;
}

/**
 * Temporarily lifts the effect budget from `low` to `full` for `ms` (default
 * 8s, clamped by `parseBoostMs`) and falls back to the `low` baseline on its
 * own. Meant for the chain demo page, whose default is `low`: the frame guard
 * keeps sampling during the boost and ends it on the first slow window, so the
 * boost can never starve the miner timers for its whole duration. Clicking
 * again restarts the countdown. Returns `{ baseline, until, duration }` or
 * `null` when the page does not qualify (explicit `?fx=`, reduced motion, or a
 * level other than `low`).
 */
export function boostFx({ ms = FX_BOOST_MS_DEFAULT, onTick = null, onChange = null } = {}) {
  if (typeof window === 'undefined') return null;
  const active = fxRt.boost;
  const cur = fxLevel();
  // While a boost is running fxLevel() is `full`; eligibility was already
  // proven when that boost started, so re-clicks only re-check the baseline.
  if (!active && (cur !== 'low' || !fxBoostConfig().allowed)) return null;
  const baseline = active ? active.baseline : cur;
  const duration = parseBoostMs('?fxboost=' + Math.round(Number(ms)), FX_BOOST_MS_DEFAULT);
  if (active) clearBoostTimers(active);
  const boost = active || { baseline, until: 0, timer: null, tickTimer: null, onTick: null, onChange: null };
  boost.baseline = baseline;
  boost.until = Date.now() + duration;
  boost.onTick = typeof onTick === 'function' ? onTick : null;
  boost.onChange = typeof onChange === 'function' ? onChange : null;
  fxRt.boost = boost;
  const was = cur;
  applyFxLevel('full');
  // Re-click while already boosted: aura is already animating at full, so only
  // the UI callback runs to restart its countdown.
  if (was !== 'full' && fxRt.guard && typeof fxRt.guard.onLevel === 'function') fxRt.guard.onLevel('full', 0);
  if (typeof boost.onChange === 'function') boost.onChange('full', 0);
  if (fxRt.guard) guardStart(fxRt.guard);
  boost.tickTimer = setInterval(() => {
    const remaining = Math.max(0, boost.until - Date.now());
    if (boost.onTick) boost.onTick(remaining, duration);
  }, 250);
  boost.timer = setTimeout(() => { finishBoost({ restore: true }); }, duration);
  if (boost.onTick) boost.onTick(duration, duration);
  return { baseline, until: boost.until, duration };
}

/** True while a temporary boost is running. */
export function fxBoostActive() {
  return !!fxRt.boost;
}

/** Milliseconds left on the active boost, or 0 when idle. */
export function fxBoostRemaining() {
  return fxRt.boost ? Math.max(0, fxRt.boost.until - Date.now()) : 0;
}

/** True when the browser can and should animate (respects the FX budget). */
export function motionAllowed() {
  if (typeof document === 'undefined') return false;
  if (fxLevel() === 'off') return false;
  if (reduced()) return false;
  return typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';
}

/** True for a fine pointer (mouse/trackpad) — used to gate hover tilt effects. */
export function finePointer() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try { return window.matchMedia('(pointer: fine)').matches; } catch { return false; }
}

/**
 * Replaces the app root with a new screen and plays the entrance transition.
 * Screens keep calling this instead of `root.replaceChildren` so every route change
 * (home → lobby → party) gets the same fade/slide.
 */
export function mountScreen(app, node) {
  if (!app || !app.root || !node) return;
  const stale = app.root.firstElementChild;
  if (stale && stale !== node) stale.classList.add('screen-leaving');
  app.root.replaceChildren(node);
  node.classList.add('screen-entering');
  if (!motionAllowed()) {
    node.classList.remove('screen-entering');
    return;
  }
  // Two frames so the class is committed before we flip to the settled state.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!node.isConnected) return;
    node.classList.remove('screen-entering');
    node.classList.add('screen-entered');
  }));
}

/**
 * Assigns a capped per-element delay so lists (cards, room rows, peers, results)
 * cascade in instead of popping all at once.
 */
export function staggerIn(root, selector = '.stagger-item', { step = 45, max = 360 } = {}) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  const items = root.querySelectorAll(selector);
  let i = 0;
  for (const el of items) {
    if (!(el instanceof HTMLElement)) continue;
    if (!motionAllowed()) { el.classList.add('stagger-in', 'no-motion'); i += 1; continue; }
    el.style.setProperty('--stagger', staggerDelay(i, step, max) + 'ms');
    el.classList.add('stagger-in');
    i += 1;
  }
  return i;
}

/** Re-triggers a one-shot animation class (removes it first so repeats replay). */
export function pulseOnce(el, cls = 'fx-pulse', ms = 900) {
  if (!(el instanceof HTMLElement)) return;
  el.classList.remove(cls);
  // Force a reflow so the animation restarts even on back-to-back calls.
  void el.offsetWidth;
  el.classList.add(cls);
  setTimeout(() => { if (el.isConnected) el.classList.remove(cls); }, ms);
}

/** Short fade/slide used when a panel's content is replaced in place. */
export function softIn(el, cls = 'fx-soft-in', ms = 320) {
  if (!(el instanceof HTMLElement)) return;
  pulseOnce(el, cls, ms);
}

/* --------------------------------- ripple --------------------------------- */

function rippleAt(el, clientX, clientY) {
  const rect = el.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height) * 1.9;
  const x = (clientX ?? rect.left + rect.width / 2) - rect.left;
  const y = (clientY ?? rect.top + rect.height / 2) - rect.top;
  const span = h('span', {
    class: 'fx-ripple',
    style: {
      width: size + 'px',
      height: size + 'px',
      left: (x - size / 2) + 'px',
      top: (y - size / 2) + 'px',
    },
  });
  el.appendChild(span);
  setTimeout(() => span.remove(), 620);
}

/** Delegated pointer ripple for every button-like control. */
export function installRipple(doc = typeof document === 'undefined' ? null : document) {
  if (!doc || doc.__p2pRipple) return;
  doc.__p2pRipple = true;
  doc.addEventListener('pointerdown', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const el = target.closest('.btn, .item-btn, .shop-item, .touch-btn, .room-row .btn');
    if (!(el instanceof HTMLElement) || el.hasAttribute('disabled')) return;
    if (!motionAllowed()) return;
    rippleAt(el, e.clientX, e.clientY);
  }, { passive: true });
}

/* ------------------------------- floating text ------------------------------- */

/**
 * Floating combat text (+12🪙 / 🎲6) anchored to an element.
 * Implemented with Web Animations so it never blocks the main render loop.
 */
export function floatText(anchor, text, { tone = 'gold', dy = -54, duration = 1150 } = {}) {
  if (!text || typeof document === 'undefined') return null;
  const el = h('div', { class: `fx-float tone-${tone}` }, text);
  document.body.appendChild(el);
  const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: innerWidth / 2, top: innerHeight / 2, width: 0, height: 0 };
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  if (!motionAllowed()) {
    setTimeout(() => el.remove(), Math.min(600, duration));
    return el;
  }
  const anim = el.animate([
    { transform: 'translate(-50%, -50%) scale(0.72)', opacity: 0, offset: 0 },
    { transform: 'translate(-50%, -50%) scale(1.14)', opacity: 1, offset: 0.18 },
    { transform: `translate(-50%, calc(-50% + ${dy}px)) scale(1)`, opacity: 0, offset: 1 },
  ], { duration, easing: 'cubic-bezier(.22,.9,.28,1)' });
  anim.finished.then(() => el.remove()).catch(() => el.remove());
  return el;
}

/* --------------------------------- shake --------------------------------- */

/** Board/panel shake for traps, steals and other "bad" events. */
export function shake(el, { amp = 7, duration = 380 } = {}) {
  if (!(el instanceof HTMLElement) || !motionAllowed()) return;
  const frames = [];
  const steps = 8;
  for (let i = 0; i <= steps; i += 1) {
    const decay = 1 - i / steps;
    const dir = i % 2 === 0 ? 1 : -1;
    frames.push({ transform: `translate3d(${(dir * amp * decay).toFixed(2)}px, 0, 0)` });
  }
  frames.push({ transform: 'translate3d(0,0,0)' });
  el.animate(frames, { duration, easing: 'ease-out' });
}

/* -------------------------------- confetti -------------------------------- */

/**
 * Canvas confetti burst. Returns a stop() function; auto-stops after `duration`.
 * Used by the winner overlay and the "game over" cue.
 */
export function confetti({ origin = null, count = 140, duration = 2600, colors = CONFETTI_COLORS } = {}) {
  if (typeof document === 'undefined' || !motionAllowed()) return () => {};
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const canvas = h('canvas', { class: 'fx-confetti' });
  canvas.width = Math.floor(innerWidth * dpr);
  canvas.height = Math.floor(innerHeight * dpr);
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  if (!ctx) { canvas.remove(); return () => {}; }
  ctx.scale(dpr, dpr);
  const cx = origin ? origin.x : innerWidth / 2;
  const cy = origin ? origin.y : innerHeight * 0.32;
  const parts = [];
  for (let i = 0; i < count; i += 1) {
    const angle = (-Math.PI / 2) + (Math.random() - 0.5) * Math.PI * 1.15;
    const speed = 6 + Math.random() * 11;
    parts.push({
      x: cx, y: cy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      w: 4 + Math.random() * 6,
      h: 6 + Math.random() * 10,
      rot: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 0.32,
      color: colors[Math.floor(Math.random() * colors.length)],
      life: 0,
    });
  }
  const started = performance.now();
  let raf = 0;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (raf) cancelAnimationFrame(raf);
    canvas.remove();
  };
  const frame = (now) => {
    const elapsed = now - started;
    const t = clamp01(elapsed / duration);
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    for (const p of parts) {
      p.life += 1;
      p.vy += 0.32;
      p.vx *= 0.992;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vr;
      const fade = 1 - t;
      ctx.save();
      ctx.globalAlpha = Math.max(0, fade);
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * (0.6 + 0.4 * Math.cos(p.life * 0.12)));
      ctx.restore();
    }
    if (t >= 1) { stop(); return; }
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return stop;
}

/* -------------------------------- 3D dice -------------------------------- */

function diceCube() {
  const cube = h('div', { class: 'dice-cube' });
  for (let face = 1; face <= 6; face += 1) {
    const pips = new Set(dicePips(face));
    const grid = h('div', { class: 'dice-face-grid' });
    for (let i = 0; i < 9; i += 1) grid.appendChild(h('span', { class: 'dice-pip' + (pips.has(i) ? ' on' : '') }));
    cube.appendChild(h('div', { class: `dice-face dice-face-${face}` }, grid));
  }
  return cube;
}

/**
 * Plays a 3D CSS cube roll inside `layer` and settles on `value`.
 * Resolves when the overlay is removed (or immediately under reduced motion).
 */
export function rollDice(layer, value, { bonus = 0, steps = 0 } = {}) {
  if (!(layer instanceof HTMLElement) || typeof document === 'undefined') return Promise.resolve();
  // Bot turns can roll back-to-back; keep only the newest cube on screen.
  for (const old of layer.querySelectorAll('.dice-veil')) old.remove();
  const die = Math.max(1, Math.min(6, Math.round(Number(value) || 1)));
  const r = diceFaceRotation(die);
  const stage = h('div', { class: 'dice-veil' },
    h('div', { class: 'dice-stage' }, diceCube()),
    h('div', { class: 'dice-caption' },
      h('span', { class: 'dice-badge' }, `🎲 ${die}`),
      bonus > 0 ? h('span', { class: 'dice-bonus' }, `+${bonus} 🚀`) : null,
      steps > 0 ? h('span', { class: 'dice-steps' }, `→ ${steps} 步`) : null
    )
  );
  layer.appendChild(stage);
  const cube = stage.querySelector('.dice-cube');
  if (!(cube instanceof HTMLElement) || !motionAllowed()) {
    setTimeout(() => stage.remove(), 520);
    return Promise.resolve();
  }
  // Randomised start angle so consecutive rolls never look identical.
  const startX = -720 + Math.random() * 360;
  const startY = 540 + Math.random() * 360;
  const anim = cube.animate([
    { transform: `rotateX(${startX}deg) rotateY(${startY}deg) scale(0.8)` },
    { transform: `rotateX(${startX + 540}deg) rotateY(${startY + 720}deg) scale(1.06)`, offset: 0.55 },
    { transform: `rotateX(${startX + 900 + r.x}deg) rotateY(${startY + 1080 + r.y}deg) scale(1)` },
  ], { duration: 980, easing: 'cubic-bezier(.18,.72,.22,1)' });
  const remove = () => {
    stage.classList.add('dice-out');
    setTimeout(() => stage.remove(), 260);
  };
  return anim.finished.then(() => {
    // Snap to the exact settled face (the keyframes above land within one turn).
    cube.style.transform = `rotateX(${r.x}deg) rotateY(${r.y}deg)`;
    stage.classList.add('dice-settled');
    setTimeout(remove, 520);
  }).catch(() => { stage.remove(); });
}

/* --------------------------------- tilt --------------------------------- */

/**
 * Pointer-follow 3D tilt for cards marked `data-tilt`. Delegated so it survives
 * re-renders, and skipped entirely for touch/reduced-motion users.
 */
export function installTilt(root, selector = '[data-tilt]') {
  if (!root || !finePointer() || !motionAllowed() || root.__p2pTilt) return;
  root.__p2pTilt = true;
  let raf = 0;
  let current = null;
  let last = null;
  root.addEventListener('pointermove', (e) => {
    const target = e.target instanceof Element ? e.target.closest(selector) : null;
    if (!(target instanceof HTMLElement)) return;
    current = target;
    last = e;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (!current || !last) return;
      const rect = current.getBoundingClientRect();
      const px = (last.clientX - rect.left) / Math.max(1, rect.width) - 0.5;
      const py = (last.clientY - rect.top) / Math.max(1, rect.height) - 0.5;
      current.style.setProperty('--rx', (-py * 7).toFixed(2) + 'deg');
      current.style.setProperty('--ry', (px * 9).toFixed(2) + 'deg');
      current.classList.add('tilting');
    });
  }, { passive: true });
  root.addEventListener('pointerleave', () => {
    if (current) {
      current.style.setProperty('--rx', '0deg');
      current.style.setProperty('--ry', '0deg');
      current.classList.remove('tilting');
    }
    current = null;
  }, { passive: true });
  root.addEventListener('pointerout', (e) => {
    const target = e.target instanceof Element ? e.target.closest(selector) : null;
    if (target instanceof HTMLElement && !target.contains(/** @type {Node} */ (e.relatedTarget))) {
      target.style.setProperty('--rx', '0deg');
      target.style.setProperty('--ry', '0deg');
      target.classList.remove('tilting');
      if (target === current) current = null;
    }
  }, { passive: true });
}

/** A short scale-pop, used for counters/trophy changes. */
export function pop(el, { scale = 1.18, duration = 320 } = {}) {
  if (!(el instanceof HTMLElement) || !motionAllowed()) return;
  el.animate([
    { transform: 'scale(1)' },
    { transform: `scale(${scale})`, offset: 0.45 },
    { transform: 'scale(1)' },
  ], { duration, easing: `cubic-bezier(.3,${easeOutCubic(0.5).toFixed(2)},.4,1)` });
}