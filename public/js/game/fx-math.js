/**
 * Pure animation maths shared by the DOM motion layer and the canvas board renderer.
 *
 * Deliberately free of DOM/Node globals so `node:test` can import it directly
 * (tests/ui-motion.test.mjs) and the browser bundle stays zero-dependency.
 */

/** Clamps a number into [0, 1]. */
export function clamp01(t) {
  const n = Number(t);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

/** Linear interpolation. */
export function lerp(a, b, t) {
  return a + (b - a) * clamp01(t);
}

/** Fast start, gentle stop — the default easing for movement. */
export function easeOutCubic(t) {
  const x = clamp01(t);
  return 1 - Math.pow(1 - x, 3);
}

/** Symmetric ease for looping/idle motion. */
export function easeInOutCubic(t) {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/** Overshoots slightly before settling — used for pop-in elements. */
export function easeOutBack(t, overshoot = 1.7) {
  const x = clamp01(t) - 1;
  const s = Number.isFinite(overshoot) ? overshoot : 1.7;
  return 1 + (s + 1) * x * x * x + s * x * x;
}

/**
 * Forward steps from `from` to `to` on a looping board of `tileCount` tiles.
 * Always 0..tileCount-1 so a token never walks backwards through a lap.
 */
export function moveSteps(from, to, tileCount) {
  const n = Math.round(Number(tileCount));
  const a = Math.round(Number(from));
  const b = Math.round(Number(to));
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const steps = ((b - a) % n + n) % n;
  return steps;
}

/** Parabolic hop height for a 0..1 segment (0 at both ends). */
export function hopOffset(local, height = 1) {
  const h = Number.isFinite(height) ? height : 1;
  return Math.sin(Math.PI * clamp01(local)) * h;
}

/** Per-item entrance delay, capped so long lists still finish quickly. */
export function staggerDelay(index, step = 45, max = 360) {
  const i = Math.max(0, Math.round(Number(index) || 0));
  const s = Number.isFinite(step) ? step : 45;
  const m = Number.isFinite(max) ? max : 360;
  return Math.min(i * s, m);
}

/** Rotation (degrees) that brings a given die face towards the viewer. */
export function diceFaceRotation(value) {
  const v = Math.round(Number(value));
  switch (v) {
    case 2: return { x: 0, y: -90 };
    case 3: return { x: 0, y: 180 };
    case 4: return { x: 0, y: 90 };
    case 5: return { x: -90, y: 0 };
    case 6: return { x: 90, y: 0 };
    case 1:
    default: return { x: 0, y: 0 };
  }
}

/** CSS transform string for the settled cube. */
export function diceFaceTransform(value) {
  const r = diceFaceRotation(value);
  return `rotateX(${r.x}deg) rotateY(${r.y}deg)`;
}

/** Pip positions (0..8 in a 3×3 grid) for a die face. */
export function dicePips(value) {
  const v = Math.round(Number(value));
  switch (v) {
    case 1: return [4];
    case 2: return [0, 8];
    case 3: return [0, 4, 8];
    case 4: return [0, 2, 6, 8];
    case 5: return [0, 2, 4, 6, 8];
    case 6: return [0, 2, 3, 5, 6, 8];
    default: return [4];
  }
}

/** Expanding ring radius/alpha for a landing pulse (0..1 elapsed). */
export function landingPulse(elapsed) {
  const t = clamp01(elapsed);
  return { scale: 0.6 + easeOutCubic(t) * 1.9, alpha: (1 - t) * 0.75 };
}

/* ------------------------------ FX budget ------------------------------ */
/*
 * Decoration must never outbid the game: the lockstep chain runs 2.4s round
 * windows in the same tab that paints the effects, and a starved main thread
 * turns `vote_timeout` into `FrozenAudit`. So the effect level is a first-class
 * runtime value (`off` / `low` / `full`) instead of a CSS-only decision.
 */

const FX_LEVELS = ['off', 'low', 'full'];

/**
 * Reads an explicit `?fx=` override from a query string.
 * Accepts `off|0|none`, `low|1|light`, `full|2`; anything else means "not set".
 */
export function parseFxLevel(search) {
  const raw = String(search || '').toLowerCase();
  const m = /[?&]fx=([a-z0-9]+)/.exec(raw);
  if (!m) return null;
  const v = m[1];
  if (v === 'off' || v === '0' || v === 'none') return 'off';
  if (v === 'low' || v === '1' || v === 'light') return 'low';
  if (v === 'full' || v === '2') return 'full';
  return null;
}

/**
 * Resolves the level actually used. Precedence: explicit `?fx=` > reduced
 * motion > the chain demo page (timing sensitive, ambient loops would compete
 * with miner timers) > `full`.
 */
export function resolveFxLevel({ explicit = null, reducedMotion = false, chainPage = false } = {}) {
  if (explicit && FX_LEVELS.includes(explicit)) return explicit;
  if (reducedMotion) return 'off';
  if (chainPage) return 'low';
  return 'full';
}

/**
 * One-way degradation from a measured frame budget. `avgFrameMs` is the mean
 * rAF interval; below that the page is already missing vsync, so effects give
 * the time back and never climb up again (avoids oscillation).
 */
export function degradeFxLevel(level, avgFrameMs) {
  const cur = FX_LEVELS.includes(level) ? level : 'full';
  const ms = Number(avgFrameMs);
  if (!Number.isFinite(ms) || ms <= 0) return cur;
  if (cur === 'full' && ms > 34) return 'low';
  if (cur === 'low' && ms > 60) return 'off';
  return cur;
}

/**
 * One-step recovery from a measured *good* frame budget, bounded by `ceiling`.
 * A page that degraded under transient load should get its decoration back once
 * the load is gone, but never above the level it booted with (`?chain=1` boots
 * at `low` and must not climb to `full` on its own).
 */
export function recoverFxLevel(level, avgFrameMs, ceiling = 'full') {
  const cur = FX_LEVELS.includes(level) ? level : 'full';
  const top = FX_LEVELS.includes(ceiling) ? ceiling : 'full';
  const ms = Number(avgFrameMs);
  if (!Number.isFinite(ms) || ms <= 0) return cur;
  if (FX_LEVELS.indexOf(cur) >= FX_LEVELS.indexOf(top)) return cur;
  if (ms > 21) return cur;
  const next = FX_LEVELS[FX_LEVELS.indexOf(cur) + 1];
  return FX_LEVELS.indexOf(next) <= FX_LEVELS.indexOf(top) ? next : top;
}

/** Default duration of an on-demand FX boost on the chain demo page. */
export const FX_BOOST_MS_DEFAULT = 8000;
export const FX_BOOST_MS_MIN = 500;
export const FX_BOOST_MS_MAX = 60000;

/**
 * Reads the optional `?fxboost=<ms>` duration override (used by tests and
 * visual acceptance); clamps into [FX_BOOST_MS_MIN, FX_BOOST_MS_MAX].
 */
export function parseBoostMs(search, fallback = FX_BOOST_MS_DEFAULT) {
  const m = /[?&]fxboost=(\d+)/i.exec(String(search || ''));
  if (!m) return fallback;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(FX_BOOST_MS_MAX, Math.max(FX_BOOST_MS_MIN, Math.round(n)));
}

/**
 * Whether the page may offer the temporary "boost" control. Only the implicit
 * chain-page `low` budget qualifies: an explicit `?fx=` choice and reduced
 * motion are user decisions the UI must not override.
 */
export function canBoostFx({ level = 'full', explicit = null, reducedMotion = false } = {}) {
  if (explicit) return false;
  if (reducedMotion) return false;
  return level === 'low';
}
