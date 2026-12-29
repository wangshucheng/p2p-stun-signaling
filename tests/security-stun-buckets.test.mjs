// P1-4: STUN per-IP bucket map is bounded (idle prune first, then refuse new sources).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStunRateLimiter } from '../src/stun/stun-server.js';

test('STUN rate limiter caps bucket count, prunes idle buckets before rejecting new sources', () => {
  let now = 1_000_000;
  const limiter = createStunRateLimiter({ maxPerSecPerIp: 50, maxBuckets: 4, now: () => now });
  for (let i = 0; i < 4; i += 1) assert.equal(limiter.allow(`10.0.0.${i}`), true);
  assert.equal(limiter.size, 4);
  // Map is full and all buckets are fresh -> new sources are rejected without allocating a bucket.
  assert.equal(limiter.allow('10.0.0.99'), false);
  assert.equal(limiter.size, 4);
  assert.equal(limiter.overflowCount, 1);
  // Existing clients keep their tokens.
  assert.equal(limiter.allow('10.0.0.0'), true);
  // After idle expiry, the limiter prunes and admits a new source again.
  now += 61_000;
  assert.equal(limiter.allow('10.0.0.99'), true);
  assert.equal(limiter.size, 1);
});