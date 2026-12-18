import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clamp01, lerp, easeOutCubic, easeInOutCubic, easeOutBack,
  moveSteps, hopOffset, staggerDelay,
  diceFaceRotation, diceFaceTransform, dicePips, landingPulse,
  parseFxLevel, resolveFxLevel, degradeFxLevel, recoverFxLevel,
  parseBoostMs, canBoostFx, FX_BOOST_MS_DEFAULT, FX_BOOST_MS_MIN, FX_BOOST_MS_MAX,
} from '../public/js/game/fx-math.js';

test('clamp01 bounds and rejects non-finite input', () => {
  assert.equal(clamp01(-3), 0);
  assert.equal(clamp01(0), 0);
  assert.equal(clamp01(0.42), 0.42);
  assert.equal(clamp01(9), 1);
  assert.equal(clamp01(Number.NaN), 0);
  assert.equal(clamp01('0.5'), 0.5);
});

test('lerp interpolates and clamps', () => {
  assert.equal(lerp(0, 10, 0.5), 5);
  assert.equal(lerp(0, 10, -1), 0);
  assert.equal(lerp(0, 10, 5), 10);
});

test('easeOutCubic is a fixed-endpoint monotonic curve', () => {
  assert.equal(easeOutCubic(0), 0);
  assert.equal(easeOutCubic(1), 1);
  let prev = -1;
  for (let i = 0; i <= 20; i += 1) {
    const v = easeOutCubic(i / 20);
    assert.ok(v >= prev, 'must not decrease');
    prev = v;
  }
  // Front-loaded: half the time covers most of the distance.
  assert.ok(easeOutCubic(0.5) > 0.8);
});

test('easeInOutCubic is symmetric about the midpoint', () => {
  assert.equal(easeInOutCubic(0), 0);
  assert.equal(easeInOutCubic(1), 1);
  assert.ok(Math.abs(easeInOutCubic(0.5) - 0.5) < 1e-9);
  assert.ok(Math.abs(easeInOutCubic(0.25) + easeInOutCubic(0.75) - 1) < 1e-9);
});

test('easeOutBack overshoots then settles exactly on 1', () => {
  assert.ok(Math.abs(easeOutBack(0)) < 1e-9);
  assert.equal(easeOutBack(1), 1);
  let peak = 0;
  for (let i = 0; i <= 40; i += 1) peak = Math.max(peak, easeOutBack(i / 40));
  assert.ok(peak > 1, 'expected an overshoot above 1');
  assert.ok(peak < 1.6, 'overshoot must stay subtle');
});

test('moveSteps walks forward and wraps a lap', () => {
  assert.equal(moveSteps(8, 2, 12), 6);
  assert.equal(moveSteps(2, 2, 12), 0);
  assert.equal(moveSteps(5, 4, 12), 11);
  assert.equal(moveSteps(0, 11, 12), 11);
  assert.equal(moveSteps(11, 0, 12), 1);
});

test('moveSteps returns 0 for degenerate inputs', () => {
  assert.equal(moveSteps(1, 2, 0), 0);
  assert.equal(moveSteps(Number.NaN, 2, 12), 0);
  assert.equal(moveSteps(1, Number.NaN, 12), 0);
});

test('hopOffset arcs from the ground and back', () => {
  assert.equal(hopOffset(0, 16), 0);
  assert.ok(Math.abs(hopOffset(0.5, 16) - 16) < 1e-9);
  assert.ok(Math.abs(hopOffset(1, 16)) < 1e-9);
  // Symmetric around the apex.
  assert.ok(Math.abs(hopOffset(0.25, 10) - hopOffset(0.75, 10)) < 1e-9);
});

test('staggerDelay grows then caps', () => {
  assert.equal(staggerDelay(0), 0);
  assert.equal(staggerDelay(3, 50, 400), 150);
  assert.equal(staggerDelay(99, 50, 400), 400);
  assert.equal(staggerDelay(-2, 50, 400), 0);
});

test('diceFaceRotation maps each face to a distinct orientation', () => {
  const seen = new Set();
  for (let v = 1; v <= 6; v += 1) {
    const r = diceFaceRotation(v);
    seen.add(`${r.x}/${r.y}`);
  }
  assert.equal(seen.size, 6);
  assert.deepEqual(diceFaceRotation(1), { x: 0, y: 0 });
  assert.deepEqual(diceFaceRotation(6), { x: 90, y: 0 });
  // Out-of-range values fall back to face 1 rather than throwing.
  assert.deepEqual(diceFaceRotation(0), { x: 0, y: 0 });
  assert.deepEqual(diceFaceRotation(9), { x: 0, y: 0 });
});

test('diceFaceTransform renders a css transform', () => {
  assert.equal(diceFaceTransform(1), 'rotateX(0deg) rotateY(0deg)');
  assert.equal(diceFaceTransform(2), 'rotateX(0deg) rotateY(-90deg)');
});

test('dicePips returns the right pip count per face', () => {
  for (let v = 1; v <= 6; v += 1) assert.equal(dicePips(v).length, v);
  assert.deepEqual(dicePips(1), [4]);
  assert.deepEqual(dicePips(6), [0, 2, 3, 5, 6, 8]);
  for (let v = 1; v <= 6; v += 1) {
    for (const p of dicePips(v)) assert.ok(p >= 0 && p <= 8, 'pip index must fit the 3x3 grid');
  }
});

test('landingPulse expands while fading out', () => {
  const a = landingPulse(0);
  const b = landingPulse(0.5);
  const c = landingPulse(1);
  assert.ok(a.scale < b.scale && b.scale < c.scale);
  assert.ok(a.alpha > b.alpha && b.alpha > c.alpha);
  assert.equal(c.alpha, 0);
});

/* ------------------------------ FX budget ------------------------------ */

test('parseFxLevel only accepts explicit, known overrides', () => {
  assert.equal(parseFxLevel('?fx=off'), 'off');
  assert.equal(parseFxLevel('?chain=1&fx=0'), 'off');
  assert.equal(parseFxLevel('?fx=low'), 'low');
  assert.equal(parseFxLevel('?fx=1'), 'low');
  assert.equal(parseFxLevel('?fx=full'), 'full');
  assert.equal(parseFxLevel('?fx=2'), 'full');
  assert.equal(parseFxLevel('?chain=1'), null);
  assert.equal(parseFxLevel('?fx=loud'), null);
  assert.equal(parseFxLevel(''), null);
  assert.equal(parseFxLevel(undefined), null);
});

test('resolveFxLevel precedence: explicit > reduced motion > chain page', () => {
  assert.equal(resolveFxLevel({}), 'full');
  assert.equal(resolveFxLevel({ chainPage: true }), 'low');
  assert.equal(resolveFxLevel({ reducedMotion: true }), 'off');
  // An explicit override still wins, so `?fx=full` can re-enable the backdrop.
  assert.equal(resolveFxLevel({ explicit: 'full', reducedMotion: true, chainPage: true }), 'full');
  assert.equal(resolveFxLevel({ explicit: 'off' }), 'off');
  assert.equal(resolveFxLevel({ explicit: 'bogus', chainPage: true }), 'low');
});

test('degradeFxLevel only steps down, never up', () => {
  assert.equal(degradeFxLevel('full', 16.7), 'full');
  assert.equal(degradeFxLevel('full', 34), 'full');
  assert.equal(degradeFxLevel('full', 48), 'low');
  assert.equal(degradeFxLevel('low', 48), 'low');
  assert.equal(degradeFxLevel('low', 75), 'off');
  assert.equal(degradeFxLevel('off', 200), 'off');
  // Missing/absurd measurements never change the level.
  assert.equal(degradeFxLevel('full', Number.NaN), 'full');
  assert.equal(degradeFxLevel('low', 0), 'low');
  assert.equal(degradeFxLevel(undefined, 90), 'low');
});

test('recoverFxLevel climbs one step only when the frame budget is comfortable', () => {
  assert.equal(recoverFxLevel('low', 16.7), 'full');
  assert.equal(recoverFxLevel('off', 16.7), 'low');
  assert.equal(recoverFxLevel('low', 21), 'full');
  // 21..34ms is the dead band: no reason to move either way.
  assert.equal(recoverFxLevel('low', 28), 'low');
  assert.equal(recoverFxLevel('full', 16.7), 'full');
  assert.equal(recoverFxLevel('low', Number.NaN), 'low');
  assert.equal(recoverFxLevel('low', 0), 'low');
});

test('recoverFxLevel never exceeds the level the page booted with', () => {
  // The chain demo boots at `low` on purpose: recovering to `full` there would
  // hand the miner timers back to the decoration layer.
  assert.equal(recoverFxLevel('low', 16.7, 'low'), 'low');
  assert.equal(recoverFxLevel('off', 16.7, 'low'), 'low');
  assert.equal(recoverFxLevel('off', 16.7, 'off'), 'off');
  // The ceiling caps recovery only — it never pulls an already-higher level down
  // (that is degradeFxLevel's job, and it needs a bad measurement to act).
  assert.equal(recoverFxLevel('full', 16.7, 'low'), 'full');
  assert.equal(recoverFxLevel('low', 16.7, 'bogus'), 'full');
});

test('parseBoostMs reads ?fxboost= and clamps into the legal range', () => {
  assert.equal(FX_BOOST_MS_DEFAULT, 8000);
  assert.equal(parseBoostMs(''), FX_BOOST_MS_DEFAULT);
  assert.equal(parseBoostMs('?chain=1'), FX_BOOST_MS_DEFAULT);
  assert.equal(parseBoostMs('?chain=1&fxboost=1500'), 1500);
  assert.equal(parseBoostMs('?fxboost=60000'), 60000);
  // Clamped at both ends so a stray URL can neither flash nor hang the budget.
  assert.equal(parseBoostMs('?fxboost=1'), FX_BOOST_MS_MIN);
  assert.equal(parseBoostMs('?fxboost=999999'), FX_BOOST_MS_MAX);
  // Non-numeric or negative values fall back to the default.
  assert.equal(parseBoostMs('?fxboost=abc'), FX_BOOST_MS_DEFAULT);
  assert.equal(parseBoostMs('?fxboost=-500'), FX_BOOST_MS_DEFAULT);
  assert.equal(parseBoostMs(undefined), FX_BOOST_MS_DEFAULT);
});

test('canBoostFx only allows the implicit chain-page low budget', () => {
  // The real boost case: chain page booted at `low`, nothing explicit.
  assert.equal(canBoostFx({ level: 'low' }), true);
  // Nothing to boost on a page that already runs full, and never wake `off`.
  assert.equal(canBoostFx({ level: 'full' }), false);
  assert.equal(canBoostFx({ level: 'off' }), false);
  assert.equal(canBoostFx({}), false);
  // Explicit `?fx=` overrides and reduced motion are user decisions.
  assert.equal(canBoostFx({ level: 'low', explicit: 'low' }), false);
  assert.equal(canBoostFx({ level: 'low', explicit: 'full' }), false);
  assert.equal(canBoostFx({ level: 'low', explicit: 'off' }), false);
  assert.equal(canBoostFx({ level: 'low', reducedMotion: true }), false);
});