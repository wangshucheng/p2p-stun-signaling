import test from 'node:test';
import assert from 'node:assert/strict';

import { runPartyDeterminism, EXPECTED_PARTY_DIGEST } from '../scripts/lib/party-determinism-harness.js';

test('party determinism harness is self-consistent for small runs', () => {
  const a = runPartyDeterminism({ games: 20 });
  const b = runPartyDeterminism({ games: 20 });
  assert.deepStrictEqual(a, b);
  assert.match(a.digestHex, /^[0-9a-f]{64}$/);
  assert.equal(a.games, 20);
  assert.equal(a.finishedCount + a.drawCount, 20);
  assert.ok(a.totalEpochs > 0);
  const c = runPartyDeterminism({ games: 21 });
  assert.notEqual(c.digestHex, a.digestHex);
});

test('party determinism 1000-game gate matches pinned digest with both outcomes covered', { timeout: 180000 }, () => {
  const r = runPartyDeterminism({ games: 1000 });
  assert.match(EXPECTED_PARTY_DIGEST, /^[0-9a-f]{64}$/);
  assert.equal(r.digestHex, EXPECTED_PARTY_DIGEST);
  assert.equal(r.games, 1000);
  assert.equal(r.finishedCount + r.drawCount, 1000);
  assert.ok(r.finishedCount > 0, `finishedCount=${r.finishedCount}`);
  assert.ok(r.drawCount > 0, `drawCount=${r.drawCount}`);
});