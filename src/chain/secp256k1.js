/**
 * Pure-JS secp256k1 ECDSA + SHA-256/HMAC-SHA256 — zero-dependency, browser & Node safe.
 *
 * Used for the EVM settlement layer (docs/evm-l2-settlement.md §6.2):
 *   - deterministic nonces per RFC 6979 (HMAC-SHA256)
 *   - signatures are 65 bytes: r(32) || s(32) || v(1), v ∈ {27, 28}
 *   - low-s normalized (EIP-2): s <= n/2, matching PummelSettlement's _recover()
 *
 * SECURITY NOTE: reference implementation for PoC / relayer use; not constant-time.
 * The lockstep chain keeps Ed25519 + Blake3 — these keys are settlement-only keys.
 */
import { bytesToHex, hexToBytes, concatBytes } from './bytes.js';
import { keccak256 } from './evm-settlement.js';

export const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_HALF_N = SECP256K1_N >> 1n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

// ---------------------------------------------------------------------------
// SHA-256 / HMAC-SHA256
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(v, n) {
  return ((v >>> n) | (v << (32 - n))) >>> 0;
}

/** SHA-256 over a Uint8Array → 32-byte Uint8Array. */
export function sha256(message) {
  if (!(message instanceof Uint8Array)) throw new TypeError('sha256 expects a Uint8Array');
  const data = message;
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const paddedLen = (((data.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const bitLen = data.length * 8;
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, hi >>> 0, false);
  view.setUint32(paddedLen - 4, lo >>> 0, false);

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = ((padded[off + i * 4] << 24) | (padded[off + i * 4 + 1] << 16)
        | (padded[off + i * 4 + 2] << 8) | padded[off + i * 4 + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (((w[i - 16] + s0) >>> 0) + w[i - 7] + s1) >>> 0;
    }
    let a = H[0];
    let b = H[1];
    let c = H[2];
    let d = H[3];
    let e = H[4];
    let f = H[5];
    let g = H[6];
    let h = H[7];
    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (((h + S1) >>> 0) + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) ov.setUint32(i * 4, H[i], false);
  return out;
}

/** HMAC-SHA256(key, message) → 32-byte Uint8Array. */
export function hmacSha256(key, message) {
  const blockSize = 64;
  let k = key instanceof Uint8Array ? key : new Uint8Array(key);
  if (k.length > blockSize) k = sha256(k);
  const ipad = new Uint8Array(blockSize);
  const opad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    const b = i < k.length ? k[i] : 0;
    ipad[i] = b ^ 0x36;
    opad[i] = b ^ 0x5c;
  }
  const msg = message instanceof Uint8Array ? message : new Uint8Array(message);
  return sha256(concatBytes(opad, sha256(concatBytes(ipad, msg))));
}

// ---------------------------------------------------------------------------
// Field / scalar helpers
// ---------------------------------------------------------------------------

function mod(a, m) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base, exp, m) {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function modInv(a, m) {
  let oldR = mod(a, m);
  let r = m;
  let oldS = 1n;
  let s = 0n;
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  if (oldR !== 1n) throw new RangeError('value is not invertible');
  return mod(oldS, m);
}

function bytesToBigInt(bytes) {
  let n = 0n;
  for (let i = 0; i < bytes.length; i += 1) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

function bigIntToBytes(value, length) {
  const out = new Uint8Array(length);
  let v = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (v !== 0n) throw new RangeError(`value does not fit in ${length} bytes`);
  return out;
}

function parseScalar(value, name, { allowZero = false } = {}) {
  let n;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'string') n = BigInt(value.startsWith('0x') || value.startsWith('0X') ? value : '0x' + value);
  else if (value instanceof Uint8Array) n = bytesToBigInt(value);
  else throw new TypeError(`${name} must be bigint, hex string or Uint8Array`);
  if (n < 0n || n >= SECP256K1_N) throw new RangeError(`${name} out of range`);
  if (!allowZero && n === 0n) throw new RangeError(`${name} must be non-zero`);
  return n;
}

function toDigest32(digest) {
  const bytes = digest instanceof Uint8Array ? digest : hexToBytes(digest);
  if (bytes.length !== 32) throw new RangeError('digest must be 32 bytes');
  return bytes;
}

// ---------------------------------------------------------------------------
// Curve arithmetic — affine add for single point adds, Jacobian coordinates
// for scalar multiplication (one modInv at the end instead of one per bit).
// ---------------------------------------------------------------------------

/** @returns {[bigint, bigint] | null} */
function pointAdd(p, q) {
  if (!p) return q;
  if (!q) return p;
  const [x1, y1] = p;
  const [x2, y2] = q;
  if (x1 === x2) {
    if (mod(y1 + y2, SECP256K1_P) === 0n) return null;
    const lam = mod(3n * x1 * x1 * modInv(2n * y1, SECP256K1_P), SECP256K1_P);
    const x3 = mod(lam * lam - 2n * x1, SECP256K1_P);
    const y3 = mod(lam * (x1 - x3) - y1, SECP256K1_P);
    return [x3, y3];
  }
  const lam = mod((y2 - y1) * modInv(x2 - x1, SECP256K1_P), SECP256K1_P);
  const x3 = mod(lam * lam - x1 - x2, SECP256K1_P);
  const y3 = mod(lam * (x1 - x3) - y1, SECP256K1_P);
  return [x3, y3];
}

const P = SECP256K1_P;

/** Jacobian doubling for a = 0 (secp256k1). @returns {[X, Y, Z] | null} */
function jacDouble(p) {
  if (!p) return null;
  const [X1, Y1, Z1] = p;
  if (Y1 === 0n) return null;
  const YY = (Y1 * Y1) % P;
  const S = (4n * X1 * YY) % P;
  const M = (3n * X1 * X1) % P;
  const X3 = mod(M * M - 2n * S, P);
  const Y3 = mod(M * (S - X3) - 8n * YY * YY, P);
  const Z3 = (2n * Y1 * Z1) % P;
  return [X3, Y3, Z3];
}

/** Mixed Jacobian + affine addition. @returns {[X, Y, Z] | null} */
function jacAddAffine(p, q) {
  if (!p) return [q[0], q[1], 1n];
  if (!q) return p;
  const [X1, Y1, Z1] = p;
  const [x2, y2] = q;
  const Z1Z1 = (Z1 * Z1) % P;
  const U2 = (x2 * Z1Z1) % P;
  const S2 = ((y2 * Z1) % P) * Z1Z1 % P;
  const H = mod(U2 - X1, P);
  const R = mod(S2 - Y1, P);
  if (H === 0n) {
    if (R === 0n) return jacDouble(p);
    return null;
  }
  const HH = (H * H) % P;
  const HHH = (H * HH) % P;
  const V = (X1 * HH) % P;
  const X3 = mod(R * R - HHH - 2n * V, P);
  const Y3 = mod(R * (V - X3) - Y1 * HHH, P);
  const Z3 = (Z1 * H) % P;
  return [X3, Y3, Z3];
}

/** @returns {[bigint, bigint] | null} affine result */
function pointMult(k, point) {
  if (k === 0n || !point) return null;
  let acc = null;
  const bits = k.toString(2);
  for (let i = 0; i < bits.length; i += 1) {
    acc = jacDouble(acc);
    if (bits[i] === '1') acc = jacAddAffine(acc, point);
  }
  if (!acc) return null;
  const [X, Y, Z] = acc;
  const zInv = modInv(Z, P);
  const zInv2 = (zInv * zInv) % P;
  return [(X * zInv2) % P, (Y * zInv2 % P) * zInv % P];
}

/** Parse a private key (hex string / 32-byte Uint8Array / bigint) into its scalar. */
export function parsePrivateKey(privateKey) {
  return parseScalar(privateKey, 'privateKey');
}

/** @returns {{ x: bigint, y: bigint }} */
export function publicKeyFromPrivate(privateKey) {
  const d = parsePrivateKey(privateKey);
  const pt = pointMult(d, [GX, GY]);
  if (!pt) throw new RangeError('invalid private key');
  return { x: pt[0], y: pt[1] };
}

/** 33-byte SEC1 compressed public key. */
export function compressedPublicKey(privateKey) {
  const { x, y } = publicKeyFromPrivate(privateKey);
  const out = new Uint8Array(33);
  out[0] = (y & 1n) === 1n ? 0x03 : 0x02;
  out.set(bigIntToBytes(x, 32), 1);
  return out;
}

/** 65-byte SEC1 uncompressed public key (0x04 || x || y). */
export function uncompressedPublicKey(privateKey) {
  const { x, y } = publicKeyFromPrivate(privateKey);
  return concatBytes(Uint8Array.of(0x04), bigIntToBytes(x, 32), bigIntToBytes(y, 32));
}

/** Ethereum address (lowercase, 0x-prefixed) from an uncompressed 65-byte pubkey or {x, y}. */
export function publicKeyToAddress(publicKey) {
  let unc;
  if (publicKey instanceof Uint8Array) {
    if (publicKey.length === 65 && publicKey[0] === 0x04) unc = publicKey;
    else if (publicKey.length === 64) unc = concatBytes(Uint8Array.of(0x04), publicKey);
    else throw new RangeError('public key must be 64/65 uncompressed bytes');
  } else if (publicKey && typeof publicKey.x === 'bigint' && typeof publicKey.y === 'bigint') {
    unc = concatBytes(Uint8Array.of(0x04), bigIntToBytes(publicKey.x, 32), bigIntToBytes(publicKey.y, 32));
  } else {
    throw new TypeError('public key must be 64/65 bytes or {x, y}');
  }
  const hash = keccak256(unc.slice(1));
  return '0x' + bytesToHex(hash.slice(12));
}

/** Ethereum address (lowercase, 0x-prefixed) derived from a private key. */
export function addressFromPrivateKey(privateKey) {
  return publicKeyToAddress(publicKeyFromPrivate(privateKey));
}

// ---------------------------------------------------------------------------
// RFC 6979 deterministic ECDSA
// ---------------------------------------------------------------------------

function* rfc6979Nonces(d, digest32) {
  const x = bigIntToBytes(d, 32);
  const z = bigIntToBytes(mod(bytesToBigInt(digest32), SECP256K1_N), 32);
  const seed = concatBytes(x, z);
  let V = new Uint8Array(32).fill(0x01);
  let K = new Uint8Array(32).fill(0x00);
  K = hmacSha256(K, concatBytes(V, Uint8Array.of(0x00), seed));
  V = hmacSha256(K, V);
  K = hmacSha256(K, concatBytes(V, Uint8Array.of(0x01), seed));
  V = hmacSha256(K, V);
  for (;;) {
    V = hmacSha256(K, V);
    const k = bytesToBigInt(V);
    if (k >= 1n && k < SECP256K1_N) yield k;
    K = hmacSha256(K, concatBytes(V, Uint8Array.of(0x00)));
    V = hmacSha256(K, V);
  }
}

/**
 * Sign a 32-byte digest. Deterministic (RFC 6979), low-s normalized.
 * @returns {Uint8Array} 65-byte signature r(32) || s(32) || v(1), v ∈ {27, 28}
 */
export function signDigest(privateKey, digest) {
  const d = parsePrivateKey(privateKey);
  const hbytes = toDigest32(digest);
  const z = bytesToBigInt(hbytes);
  for (const k of rfc6979Nonces(d, hbytes)) {
    const R = pointMult(k, [GX, GY]);
    if (!R) continue;
    if (R[0] >= SECP256K1_N) continue; // recovery-id overflow bit: not representable as v ∈ {27,28}
    const r = R[0];
    if (r === 0n) continue;
    let s = mod(modInv(k, SECP256K1_N) * mod(z + r * d, SECP256K1_N), SECP256K1_N);
    if (s === 0n) continue;
    let parity = Number(R[1] & 1n);
    if (s > SECP256K1_HALF_N) {
      s = SECP256K1_N - s;
      parity ^= 1;
    }
    return concatBytes(bigIntToBytes(r, 32), bigIntToBytes(s, 32), Uint8Array.of(27 + parity));
  }
  throw new Error('unreachable');
}

export function signDigestHex(privateKey, digest) {
  return '0x' + bytesToHex(signDigest(privateKey, digest));
}

/** Parse a 65-byte r||s||v signature into { r, s, v } (v must be 27 or 28). */
export function splitSignature(signature) {
  const sig = signature instanceof Uint8Array ? signature : hexToBytes(signature);
  if (sig.length !== 65) throw new RangeError('signature must be 65 bytes (r || s || v)');
  const r = bytesToBigInt(sig.slice(0, 32));
  const s = bytesToBigInt(sig.slice(32, 64));
  const v = sig[64];
  if (v !== 27 && v !== 28) throw new RangeError('signature v must be 27 or 28');
  if (r === 0n || r >= SECP256K1_N || s === 0n || s >= SECP256K1_N) {
    throw new RangeError('signature r/s out of range');
  }
  return { r, s, v };
}

/**
 * Recover the Ethereum address that produced `signature` over `digest` (ecrecover).
 * @returns {string} lowercase 0x-prefixed address
 */
export function recoverAddress(digest, signature) {
  const hbytes = toDigest32(digest);
  const { r, s, v } = splitSignature(signature);
  const yParity = v - 27;
  const x = r;
  let y = modPow(mod(x * x * x + 7n, SECP256K1_P), (SECP256K1_P + 1n) / 4n, SECP256K1_P);
  if (mod(y * y, SECP256K1_P) !== mod(x * x * x + 7n, SECP256K1_P)) {
    throw new Error('signature does not recover to a curve point');
  }
  if (Number(y & 1n) !== yParity) y = SECP256K1_P - y;
  const R = [x, y];
  const z = bytesToBigInt(hbytes);
  const rInv = modInv(r, SECP256K1_N);
  const sR = pointMult(s, R);
  const zG = pointMult(mod(z, SECP256K1_N), [GX, GY]);
  const negZG = zG ? [zG[0], mod(-zG[1], SECP256K1_P)] : null;
  const Q = pointMult(rInv, pointAdd(sR, negZG));
  if (!Q) throw new Error('signature recovery failed');
  return publicKeyToAddress({ x: Q[0], y: Q[1] });
}

/** True when `signature` over `digest` recovers to `address` (case-insensitive). */
export function verifyDigest(address, digest, signature) {
  const expected = String(address).toLowerCase().replace(/^0x/, '');
  try {
    return recoverAddress(digest, signature).slice(2) === expected;
  } catch {
    return false;
  }
}

/** True when the signature is 65 bytes, low-s, v ∈ {27, 28} (contract _recover rules). */
export function isCanonicalSignature(signature) {
  try {
    const { s } = splitSignature(signature);
    return s <= SECP256K1_HALF_N;
  } catch {
    return false;
  }
}

export const SECP256K1_G = Object.freeze({ x: GX, y: GY });