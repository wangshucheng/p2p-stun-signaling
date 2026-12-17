import test from 'node:test';
import assert from 'node:assert/strict';
import { planBroadcast } from '../public/js/net/mesh.js';

test('planBroadcast: all DataChannels open → no relay traffic', () => {
  const plan = planBroadcast(['g1', 'g2', 'g3'], () => true);
  assert.deepEqual(plan.dcTargets, ['g1', 'g2', 'g3']);
  assert.deepEqual(plan.relayTargets, []);
  assert.equal(plan.relayBroadcast, false);
});

test('planBroadcast: all targets need relay → ONE server-side broadcast, not N targeted posts', () => {
  const plan = planBroadcast(['g1', 'g2', 'g3'], () => false);
  assert.deepEqual(plan.dcTargets, []);
  assert.deepEqual(plan.relayTargets, []);
  assert.equal(plan.relayBroadcast, true);
});

test('planBroadcast: forceRelay collapses everything into a broadcast too', () => {
  const plan = planBroadcast(['g1', 'g2'], () => true, { forceRelay: true });
  assert.equal(plan.relayBroadcast, true);
  assert.deepEqual(plan.dcTargets, []);
});

test('planBroadcast: mixed links → targeted relay only for the peers without a DataChannel', () => {
  const plan = planBroadcast(['g1', 'g2', 'g3'], (id) => id !== 'g2' && id !== 'g3');
  assert.deepEqual(plan.dcTargets, ['g1']);
  assert.deepEqual(plan.relayTargets, ['g2', 'g3']);
  assert.equal(plan.relayBroadcast, false);
});

test('planBroadcast: single relay-only target uses one targeted relay', () => {
  const plan = planBroadcast(['g1'], () => false);
  // with a single target, broadcast and targeted delivery are the same one POST
  assert.equal(plan.relayBroadcast, true);
  const empty = planBroadcast([], () => true);
  assert.equal(empty.relayBroadcast, false);
  assert.deepEqual(empty.dcTargets, []);
});