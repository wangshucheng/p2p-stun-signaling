/**
 * Deterministic fixed-point arithmetic Q32.32 (stored in signed 64-bit BigInt range).
 * No floating point is used in state transitions; all helpers operate on BigInt.
 */

export const Q_BITS = 32n;
export const Q_ONE = 1n << Q_BITS;
export const Q_MIN = -(1n << 63n);
export const Q_MAX = (1n << 63n) - 1n;

export const PI_Q = 13493037705n; // floor(pi * 2^32)
export const HALF_PI_Q = 6746518852n; // floor(pi/2 * 2^32)
export const TWO_PI_Q = PI_Q * 2n;

export function assertQ(value) {
  if (typeof value !== 'bigint') throw new TypeError('Q32.32 value must be a BigInt');
  if (value < Q_MIN || value > Q_MAX) throw new RangeError('Q32.32 overflow (i64)');
  return value;
}

/** Convert integer to Q32.32. */
export function toQ(n) {
  const v = BigInt(n) * Q_ONE;
  return assertQ(v);
}

/** Convert Q32.32 to integer, truncating toward zero. */
export function fromQ(q) {
  assertQ(q);
  return q / Q_ONE;
}

export function addQ(a, b) {
  return assertQ(a + b);
}

export function subQ(a, b) {
  return assertQ(a - b);
}

/** Multiply two Q32.32 values, truncating toward zero (explicit overflow check). */
export function mulQ(a, b) {
  assertQ(a);
  assertQ(b);
  return assertQ((a * b) / Q_ONE);
}

/** Divide two Q32.32 values, truncating toward zero; division by zero throws. */
export function divQ(a, b) {
  assertQ(a);
  assertQ(b);
  if (b === 0n) throw new RangeError('division by zero');
  return assertQ((a * Q_ONE) / b);
}

/** Multiply Q32.32 by an integer scalar. */
export function mulIntQ(q, n) {
  assertQ(q);
  return assertQ(q * BigInt(n));
}

export function clampQ(q, lo, hi) {
  assertQ(q);
  if (q < lo) return lo;
  if (q > hi) return hi;
  return q;
}

/** abs of Q32.32 (Q_MIN saturates to Q_MAX to stay in range). */
export function absQ(q) {
  assertQ(q);
  if (q === Q_MIN) return Q_MAX;
  return q < 0n ? -q : q;
}

/** Deterministic sine via range reduction + degree-9 Taylor in fixed point. */
export function sinQ(x) {
  assertQ(x);
  let a = x % TWO_PI_Q;
  if (a > PI_Q) a -= TWO_PI_Q;
  if (a < -PI_Q) a += TWO_PI_Q;
  // sin(pi - x) symmetry keeps |a| <= pi/2
  if (a > HALF_PI_Q) a = PI_Q - a;
  if (a < -HALF_PI_Q) a = -PI_Q - a;
  return taylorSin(a);
}

/** Deterministic cosine via sin(x + pi/2). */
export function cosQ(x) {
  assertQ(x);
  if (x === 0n) return Q_ONE;
  return sinQ(addQ(x, HALF_PI_Q));
}

function taylorSin(a) {
  // a in [-pi/2, pi/2]; integer rational coefficients scaled to Q32.32.
  const a2 = mulQ(a, a);
  // sin(a) = a * (1 - a^2/6 + a^4/120 - a^6/5040 + a^8/362880 - a^10/39916800)
  const c2 = -divQ(Q_ONE, toQ(6));
  const c4 = divQ(Q_ONE, toQ(120));
  const c6 = -divQ(Q_ONE, toQ(5040));
  const c8 = divQ(Q_ONE, toQ(362880));
  const c10 = -divQ(Q_ONE, toQ(39916800));
  let p = addQ(Q_ONE, mulQ(c2, a2));
  p = addQ(p, mulQ(c4, mulQ(a2, a2)));
  p = addQ(p, mulQ(c6, mulQ(mulQ(a2, a2), a2)));
  p = addQ(p, mulQ(c8, mulQ(mulQ(mulQ(a2, a2), a2), a2)));
  p = addQ(p, mulQ(c10, mulQ(mulQ(mulQ(mulQ(a2, a2), a2), a2), a2)));
  return mulQ(a, p);
}

/** Deterministic rational percentage: floor(n * num / den) without floating point. */
export function percentOfInt(n, numerator, denominator) {
  return (BigInt(n) * BigInt(numerator)) / BigInt(denominator);
}