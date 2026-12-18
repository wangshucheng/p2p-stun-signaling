import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal browser-shaped globals for the FX runtime in ui/motion.js. Each test
// imports the module with a fresh query string so its module-level state
// (cached level, guard, boost) starts clean.
function installEnv(search, { reduced = false } = {}) {
  let rafCb = null;
  let rafSeq = 0;
  const el = { dataset: {} };
  globalThis.window = { matchMedia: () => ({ matches: reduced }) };
  globalThis.location = { search };
  globalThis.document = { documentElement: el };
  globalThis.requestAnimationFrame = (cb) => { rafSeq += 1; rafCb = cb; return rafSeq; };
  globalThis.cancelAnimationFrame = () => { rafCb = null; };
  return {
    el,
    step(ts) {
      const cb = rafCb;
      rafCb = null;
      if (cb) cb(ts);
    },
    clear() { rafCb = null; },
  };
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

test('boostFx lifts the chain page low → full and falls back on its own', async () => {
  const env = installEnv('?chain=1&fxboost=500');
  const motion = await import('../public/js/ui/motion.js?boost=auto');
  motion.applyFxLevel();
  assert.equal(env.el.dataset.fx, 'low');
  const guardLevels = [];
  const boostLevels = [];
  motion.installFxGuard({ frames: 5, now: (l) => guardLevels.push(l) });
  const r = motion.boostFx({ ms: 500, onChange: (l) => boostLevels.push(l) });
  assert.ok(r, 'boost must be accepted on the chain page');
  assert.equal(r.baseline, 'low');
  assert.equal(r.duration, 500);
  assert.equal(env.el.dataset.fx, 'full');
  assert.equal(motion.fxBoostActive(), true);
  assert.deepEqual(boostLevels, ['full']);
  // The guard callback restarts the backdrop so the boost also wakes the aura.
  assert.deepEqual(guardLevels, ['full']);
  await sleep(650);
  assert.equal(motion.fxBoostActive(), false);
  assert.equal(env.el.dataset.fx, 'low');
  assert.deepEqual(boostLevels, ['full', 'low']);
  assert.deepEqual(guardLevels, ['full', 'low']);
  env.clear();
});

test('a slow frame window ends the boost early and never duplicates callbacks', async () => {
  const env = installEnv('?chain=1&fxboost=5000');
  const motion = await import('../public/js/ui/motion.js?boost=slow');
  motion.applyFxLevel();
  const guardLevels = [];
  const boostLevels = [];
  motion.installFxGuard({ frames: 5, now: (l) => guardLevels.push(l) });
  const r = motion.boostFx({ ms: 5000, onChange: (l) => boostLevels.push(l) });
  assert.ok(r);
  assert.equal(env.el.dataset.fx, 'full');
  // 5 frames spaced 50ms apart → mean 50ms > 34ms → guard degrades full → low.
  for (const ts of [1000, 1050, 1100, 1150, 1200]) env.step(ts);
  assert.equal(motion.fxBoostActive(), false, 'guard degradation must end the boost');
  assert.equal(env.el.dataset.fx, 'low');
  assert.deepEqual(boostLevels, ['full', 'low']);
  assert.deepEqual(guardLevels, ['full', 'low']);
  env.clear();
});

test('re-clicking during a boost restarts the countdown against the same baseline', async () => {
  const env = installEnv('?chain=1&fxboost=500');
  const motion = await import('../public/js/ui/motion.js?boost=reclick');
  motion.applyFxLevel();
  const boostLevels = [];
  const first = motion.boostFx({ ms: 500, onChange: (l) => boostLevels.push(l) });
  const second = motion.boostFx({ ms: 500, onChange: (l) => boostLevels.push(l) });
  assert.ok(first && second);
  assert.equal(second.baseline, 'low');
  assert.equal(env.el.dataset.fx, 'full');
  assert.deepEqual(boostLevels, ['full', 'full']);
  await sleep(650);
  assert.equal(motion.fxBoostActive(), false);
  assert.equal(env.el.dataset.fx, 'low');
  env.clear();
});

test('explicit ?fx=low and reduced-motion pages never get a boost', async () => {
  const envExplicit = installEnv('?chain=1&fx=low');
  const explicit = await import('../public/js/ui/motion.js?boost=explicit');
  explicit.applyFxLevel();
  assert.equal(explicit.fxBoostConfig().allowed, false);
  assert.equal(explicit.boostFx({ ms: 500 }), null);
  assert.equal(explicit.fxBoostActive(), false);
  assert.equal(envExplicit.el.dataset.fx, 'low');
  envExplicit.clear();

  const envReduced = installEnv('?chain=1', { reduced: true });
  const reduced = await import('../public/js/ui/motion.js?boost=reduced');
  reduced.applyFxLevel();
  assert.equal(envReduced.el.dataset.fx, 'off');
  assert.equal(reduced.fxBoostConfig().allowed, false);
  assert.equal(reduced.boostFx({ ms: 500 }), null);
  assert.equal(envReduced.el.dataset.fx, 'off');
  envReduced.clear();
});