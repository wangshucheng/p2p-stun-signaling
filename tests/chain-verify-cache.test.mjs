import test from 'node:test';
import assert from 'node:assert/strict';

import { makeCachedVerify } from '../src/chain/verify-cache.js';
import { keyPairFromSeed, signBytes, verifyBytes } from '../src/chain/keys-pure.js';

function fixedSeed(n) {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = (n * 31 + i * 7 + 1) & 0xff;
  return out;
}

test('makeCachedVerify caches positive and negative results without changing answers', () => {
  const kp = keyPairFromSeed(fixedSeed(1));
  const msg = new Uint8Array([1, 2, 3, 4, 5]);
  const sig = signBytes(kp.seed, msg);

  let calls = 0;
  const base = (pk, m, s) => { calls += 1; return verifyBytes(pk, m, s); };
  const cached = makeCachedVerify(base);

  assert.equal(cached(kp.publicKey, msg, sig), true);
  assert.equal(calls, 1);
  assert.equal(cached.stats().misses, 1);
  assert.equal(cached.stats().hits, 0);

  assert.equal(cached(kp.publicKey, msg, sig), true);
  assert.equal(calls, 1, 'second call must hit cache');
  assert.equal(cached.stats().hits, 1);
  assert.equal(cached.stats().size, 1);

  // Tamper one bit of msg -> false, then repeated call hits cached false.
  const badMsg = msg.slice();
  badMsg[2] ^= 0x01;
  assert.equal(cached(kp.publicKey, badMsg, sig), false);
  assert.equal(calls, 2);
  assert.equal(cached(kp.publicKey, badMsg, sig), false);
  assert.equal(calls, 2, 'negative result must be cached');
  assert.equal(cached.stats().hits, 2);

  // Tamper one bit of sig -> false cached.
  const badSig = sig.slice();
  badSig[10] ^= 0x80;
  assert.equal(cached(kp.publicKey, msg, badSig), false);
  assert.equal(calls, 3);
  assert.equal(cached(kp.publicKey, msg, badSig), false);
  assert.equal(calls, 3);
});

test('makeCachedVerify evicts LRU entries beyond maxEntries and stays consistent with baseVerify', () => {
  const kp = keyPairFromSeed(fixedSeed(2));
  let calls = 0;
  const base = (pk, m, s) => { calls += 1; return verifyBytes(pk, m, s); };
  const cached = makeCachedVerify(base, { maxEntries: 16 });

  const msgs = [];
  const sigs = [];
  for (let i = 0; i < 40; i += 1) msgs.push(new Uint8Array([i, (i * 3) & 0xff]));
  for (let i = 0; i < 40; i += 1) sigs.push(signBytes(kp.seed, msgs[i]));

  for (let i = 0; i < 40; i += 1) {
    assert.equal(cached(kp.publicKey, msgs[i], sigs[i]), true);
    assert.ok(cached.stats().size <= 16, 'size must never exceed maxEntries');
  }
  assert.equal(cached.stats().size, 16);

  // Every one of the 40 must still yield the baseVerify answer after eviction.
  for (let i = 0; i < 40; i += 1) {
    const expected = verifyBytes(kp.publicKey, msgs[i], sigs[i]);
    assert.equal(cached(kp.publicKey, msgs[i], sigs[i]), expected);
    assert.ok(cached.stats().size <= 16);
  }
  assert.ok(calls >= 40);
});

test('makeCachedVerify rejects invalid arguments', () => {
  const base = () => true;
  assert.throws(() => makeCachedVerify(base, { maxEntries: 0 }), RangeError);
  assert.throws(() => makeCachedVerify(base, { maxEntries: -1 }), RangeError);
  assert.throws(() => makeCachedVerify(base, { maxEntries: 1.5 }), RangeError);
  assert.throws(() => makeCachedVerify(base, { maxEntries: NaN }), RangeError);
  assert.throws(() => makeCachedVerify('nope'), RangeError);
  assert.throws(() => makeCachedVerify(null), RangeError);
});