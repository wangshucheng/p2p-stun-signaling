/**
 * In-memory token-bucket rate limiter. Each (bucket, key) pair holds `capacity` tokens,
 * refilled continuously at `refillPerSec`. Stateless callers just ask consume().
 */
export class TokenBucketLimiter {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.buckets = new Map(); // `${bucket}:${key}` -> { tokens, updatedAt, capacity, refillPerSec }
    this.periodicSweep();
  }

  configure(buckets) {
    this.config = buckets; // { name: { capacity, refillPerSec } }
  }

  /** Returns { allowed, remaining, retryAfterMs }. */
  consume(bucketName, key) {
    const cfg = this.config && this.config[bucketName];
    if (!cfg) return { allowed: true, remaining: Infinity, retryAfterMs: 0 };
    const now = this.now();
    const mapKey = bucketName + '\u0000' + key;
    let entry = this.buckets.get(mapKey);
    if (!entry) {
      entry = { tokens: cfg.capacity, updatedAt: now };
      this.buckets.set(mapKey, entry);
    }
    const elapsedSec = Math.max(0, (now - entry.updatedAt) / 1000);
    entry.tokens = Math.min(cfg.capacity, entry.tokens + elapsedSec * cfg.refillPerSec);
    entry.updatedAt = now;
    if (entry.tokens >= 1) {
      entry.tokens -= 1;
      return { allowed: true, remaining: Math.floor(entry.tokens), retryAfterMs: 0 };
    }
    const retryAfterMs = Math.ceil(((1 - entry.tokens) / cfg.refillPerSec) * 1000);
    return { allowed: false, remaining: 0, retryAfterMs };
  }

  periodicSweep(intervalMs = 60000) {
    if (this._sweep) return;
    this._sweep = setInterval(() => this.sweep(this.now()), intervalMs);
    if (this._sweep.unref) this._sweep.unref();
  }

  /** Drop buckets idle long enough to be full again (they carry no state worth keeping). */
  sweep(nowMs = Date.now()) {
    for (const [k, entry] of this.buckets) {
      const cfg = this.config?.[k.split('\u0000')[0]];
      if (!cfg) { this.buckets.delete(k); continue; }
      const idle = (nowMs - entry.updatedAt) / 1000;
      if (idle * cfg.refillPerSec >= cfg.capacity) this.buckets.delete(k);
    }
  }

  close() {
    if (this._sweep) { clearInterval(this._sweep); this._sweep = null; }
  }
}

export function buildLimiterConfig(rateLimit) {
  const out = {};
  for (const [name, b] of Object.entries(rateLimit || {})) {
    if (name === 'enabled') continue;
    if (b && typeof b === 'object' && Number(b.capacity) > 0) out[name] = { capacity: Number(b.capacity), refillPerSec: Number(b.refillPerSec) };
  }
  return out;
}