import test from 'node:test';
import assert from 'node:assert/strict';
import { TokenBucketLimiter, buildLimiterConfig } from '../src/server/rate-limit.js';

test('token bucket allows burst up to capacity then rejects with retryAfter', () => {
  let now = 0;
  const limiter = new TokenBucketLimiter({ now: () => now });
  limiter.configure({ api: { capacity: 3, refillPerSec: 1 } });
  assert.equal(limiter.consume('api', 'ip1').allowed, true);
  assert.equal(limiter.consume('api', 'ip1').allowed, true);
  assert.equal(limiter.consume('api', 'ip1').allowed, true);
  const denied = limiter.consume('api', 'ip1');
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 1000);
  // Other keys are independent
  assert.equal(limiter.consume('api', 'ip2').allowed, true);
  // Refill after 500ms -> half token, still denied; after another 500ms -> allowed
  now += 500;
  assert.equal(limiter.consume('api', 'ip1').allowed, false);
  now += 500;
  assert.equal(limiter.consume('api', 'ip1').allowed, true);
  limiter.close();
});

test('unknown bucket is always allowed and sweep drops idle keys', () => {
  let now = 0;
  const limiter = new TokenBucketLimiter({ now: () => now });
  limiter.configure({ api: { capacity: 2, refillPerSec: 1 } });
  assert.equal(limiter.consume('nope', 'k').allowed, true);
  limiter.consume('api', 'k1');
  limiter.consume('api', 'k2');
  assert.equal(limiter.buckets.size, 2);
  now += 10_000;
  limiter.sweep(now);
  assert.equal(limiter.buckets.size, 0);
  limiter.close();
});

test('buildLimiterConfig converts rateLimit section', () => {
  const cfg = buildLimiterConfig({ enabled: true, ip: { capacity: 10, refillPerSec: 2 }, join: { capacity: 5, refillPerSec: 0.5 } });
  assert.deepEqual(cfg, { ip: { capacity: 10, refillPerSec: 2 }, join: { capacity: 5, refillPerSec: 0.5 } });
});