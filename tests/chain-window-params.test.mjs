import test from 'node:test';
import assert from 'node:assert/strict';

import {
  adaptiveWindowMs, WINDOW_MIN_MS, WINDOW_MAX_MS, EpochTuner, DEFAULT_CHAIN_PARAMS,
} from '../src/chain/params.js';
import { makeSim } from './chain-helpers.mjs';

function legacyAdaptiveWindow(ewmaOneWayMs) {
  if (!Number.isFinite(ewmaOneWayMs) || ewmaOneWayMs <= 0) return 20;
  return Math.max(20, Math.min(150, Math.round(ewmaOneWayMs * 1.5)));
}

test('adaptiveWindowMs default bounds equal the legacy formula exactly', () => {
  const samples = [0, NaN, -5, -0, 1, 5, 10, 13.3, 13.4, 27, 37, 57, 73, 99.9, 100, 101, 500, Infinity, -Infinity];
  for (const x of samples) {
    assert.equal(adaptiveWindowMs(x), legacyAdaptiveWindow(x), `sample ${x}`);
  }
  assert.equal(adaptiveWindowMs(0), WINDOW_MIN_MS);
  assert.equal(adaptiveWindowMs(NaN), WINDOW_MIN_MS);
  assert.equal(adaptiveWindowMs(500), WINDOW_MAX_MS);
});

test('adaptiveWindowMs accepts custom minMs/maxMs/factor bounds', () => {
  const bounds = { minMs: 100, maxMs: 800, factor: 2 };
  assert.equal(adaptiveWindowMs(10, bounds), 100);
  assert.equal(adaptiveWindowMs(0, bounds), 100);
  assert.equal(adaptiveWindowMs(NaN, bounds), 100);
  assert.equal(adaptiveWindowMs(200, bounds), 400);
  assert.equal(adaptiveWindowMs(350, bounds), 700);
  assert.equal(adaptiveWindowMs(500, bounds), 800);
  assert.equal(adaptiveWindowMs(5, { minMs: 5, maxMs: 20, factor: 1 }), 5);
  assert.equal(adaptiveWindowMs(50, { minMs: 5, maxMs: 20, factor: 1 }), 20);
});

test('MinerNode.adaptWindows keeps legacy default and honors custom bounds', () => {
  const sim = makeSim();
  const node = sim.nodes[0];
  const def = node.adaptWindows(37);
  assert.deepEqual(def, { wcMs: legacyAdaptiveWindow(37), wrMs: legacyAdaptiveWindow(37) });
  assert.equal(node.wcMs, def.wcMs);
  assert.equal(node.wrMs, def.wrMs);

  const custom = node.adaptWindows(10, { minMs: 100, maxMs: 800, factor: 2 });
  assert.deepEqual(custom, { wcMs: 100, wrMs: 100 });
  assert.equal(node.wcMs, 100);
  assert.equal(node.wrMs, 100);

  const mid = node.adaptWindows(250, { minMs: 100, maxMs: 800, factor: 2 });
  assert.deepEqual(mid, { wcMs: 500, wrMs: 500 });
});

test('EpochTuner windowBounds parameterizes recommendation', () => {
  const tuner = new EpochTuner();
  tuner.record({ wcActualMs: 40, wrActualMs: 40, tVoteQuorumMs: 10, tEpochMs: 100, oneWayMs: 100, transport: 'direct' });
  assert.equal(tuner.stats().recommendedWindowMs, legacyAdaptiveWindow(100));

  const custom = new EpochTuner({ windowBounds: { minMs: 100, maxMs: 800, factor: 2 } });
  custom.record({ wcActualMs: 40, wrActualMs: 40, tVoteQuorumMs: 10, tEpochMs: 100, oneWayMs: 100, transport: 'direct' });
  assert.equal(custom.stats().recommendedWindowMs, 200);
  const rec = custom.recommendNext();
  assert.equal(rec.wcMs, 200);
  assert.equal(rec.wrMs, 200);
});

test('MinerNode windows stay at genesis params when adaptWindows is never called', () => {
  const sim = makeSim();
  const node = sim.nodes[0];
  const wc0 = node.wcMs;
  const wr0 = node.wrMs;
  assert.equal(wc0, sim.params.wcMs);
  assert.equal(wr0, sim.params.wrMs);
  assert.equal(DEFAULT_CHAIN_PARAMS.wcMs, 40);
  sim.start(0);
  for (let i = 1; i <= 60; i += 1) sim.advanceTo(i * 5);
  assert.equal(node.wcMs, wc0);
  assert.equal(node.wrMs, wr0);
});