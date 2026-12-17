/**
 * Pure JavaScript synchronous Ed25519 (RFC 8032) with zero Node.js dependencies.
 *
 * Exports the same key/sign/verify shape as `keys.js` so browser miners and
 * runtimes can pass `keyPair` or `makeSigner(keyPair)` without async WebCrypto:
 *   keyPairFromSeed(seed) -> { seed, publicKey, publicKeyHex, privateKey }
 *   signBytes(privateKeySeed, message) -> 64-byte Uint8Array
 *   verifyBytes(publicKey, message, signature) -> boolean
 *   makeSigner(keyPair) -> { publicKey, publicKeyHex, sign(message) }
 *   generateKeyPair(getRandomBytes?) -> keyPair (Web Crypto getRandomValues by default)
 *
 * `privateKey` is the raw 32-byte seed (not a Node KeyObject). Signatures and
 * public keys are byte-for-byte compatible with `keys.js` / OpenSSL Ed25519.
 *
 * BigInt arithmetic is not constant-time; this module targets deterministic
 * game/reference clients, not side-channel-hardened key custody.
 */
import {
  bytesToHex, hexToBytes, concatBytes, utf8, randomBytes,
} from './bytes.js';

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const M64 = (1n << 64n) - 1n;
const D = mod(-121665n * modPow(121666n, P - 2n, P));
const TWO_D = mod(2n * D);
const SQRT_MINUS1 = modPow(2n, (P - 1n) >> 2n, P);
const IDENTITY = [0n, 1n, 1n, 0n];

// RFC 8032 standard SHA-512 constants.
const K512 = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

const H512_INIT = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];

function mod(x) {
  const r = x % P;
  return r >= 0n ? r : r + P;
}

function modPow(base, exponent, modulus) {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

function rotr64(x, n) {
  return ((x >> n) | ((x << (64n - n)) & M64)) & M64;
}

function readU64BE(bytes, offset) {
  let n = 0n;
  for (let i = 0; i < 8; i += 1) n = (n << 8n) | BigInt(bytes[offset + i]);
  return n;
}

function sha512(message) {
  const len = message.length;
  const paddedLen = Math.ceil((len + 17) / 128) * 128;
  const padded = new Uint8Array(paddedLen);
  padded.set(message, 0);
  padded[len] = 0x80;
  let bitLen = BigInt(len) * 8n;
  for (let i = 0; i < 16; i += 1) {
    padded[paddedLen - 1 - i] = Number(bitLen & 0xffn);
    bitLen >>= 8n;
  }

  const h = H512_INIT.slice();
  const w = new Array(80);
  for (let off = 0; off < paddedLen; off += 128) {
    for (let i = 0; i < 16; i += 1) w[i] = readU64BE(padded, off + i * 8);
    for (let i = 16; i < 80; i += 1) {
      const x15 = w[i - 15];
      const x2 = w[i - 2];
      const s0 = rotr64(x15, 1n) ^ rotr64(x15, 8n) ^ (x15 >> 7n);
      const s1 = rotr64(x2, 19n) ^ rotr64(x2, 61n) ^ (x2 >> 6n);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & M64;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];
    for (let i = 0; i < 80; i += 1) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ ((~e & M64) & g);
      const t1 = (hh + S1 + ch + K512[i] + w[i]) & M64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) & M64;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) & M64;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) & M64;
    }
    h[0] = (h[0] + a) & M64;
    h[1] = (h[1] + b) & M64;
    h[2] = (h[2] + c) & M64;
    h[3] = (h[3] + d) & M64;
    h[4] = (h[4] + e) & M64;
    h[5] = (h[5] + f) & M64;
    h[6] = (h[6] + g) & M64;
    h[7] = (h[7] + hh) & M64;
  }

  const out = new Uint8Array(64);
  for (let i = 0; i < 8; i += 1) {
    let v = h[i];
    for (let j = 7; j >= 0; j -= 1) {
      out[i * 8 + j] = Number(v & 0xffn);
      v >>= 8n;
    }
  }
  return out;
}

function leToBigInt(bytes) {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

function bigIntToLe(value, length = 32) {
  let v = value;
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (v !== 0n) throw new RangeError('integer does not fit in requested byte length');
  return out;
}

function pointAdd(p1, p2) {
  const [X1, Y1, Z1, T1] = p1;
  const [X2, Y2, Z2, T2] = p2;
  const A = mod((Y1 - X1) * (Y2 - X2));
  const B = mod((Y1 + X1) * (Y2 + X2));
  const C = mod(T1 * TWO_D * T2);
  const Dd = mod(2n * Z1 * Z2);
  const E = mod(B - A);
  const F = mod(Dd - C);
  const G = mod(Dd + C);
  const H = mod(B + A);
  return [mod(E * F), mod(G * H), mod(F * G), mod(E * H)];
}

function scalarMult(point, scalar) {
  let result = IDENTITY;
  let addend = point;
  let k = scalar;
  while (k > 0n) {
    if (k & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    k >>= 1n;
  }
  return result;
}

function pointEqual(p1, p2) {
  return mod(p1[0] * p2[2] - p2[0] * p1[2]) === 0n
    && mod(p1[1] * p2[2] - p2[1] * p1[2]) === 0n;
}

function encodePoint(point) {
  const zInv = modPow(point[2], P - 2n, P);
  const x = mod(point[0] * zInv);
  const y = mod(point[1] * zInv);
  const out = bigIntToLe(y, 32);
  if ((x & 1n) === 1n) out[31] |= 0x80;
  return out;
}

function decodePoint(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return null;
  const signBit = (bytes[31] >>> 7) & 1;
  const yBytes = bytes.slice();
  yBytes[31] &= 0x7f;
  const y = leToBigInt(yBytes);
  if (y >= P) return null;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  if (v === 0n) return null;
  const v3 = mod(mod(v * v) * v);
  const v7 = mod(mod(v3 * v3) * v);
  const uv7 = mod(u * v7);
  let x = mod(mod(u * v3) * modPow(uv7, (P - 5n) >> 3n, P));
  const check = mod(v * mod(x * x));
  if (check === u) {
    // Candidate root is already correct.
  } else if (check === mod(-u)) {
    x = mod(x * SQRT_MINUS1);
  } else {
    return null;
  }
  if (x === 0n && signBit === 1) return null;
  if ((x & 1n) !== BigInt(signBit)) x = mod(-x);
  return [x, y, 1n, mod(x * y)];
}

// Standard Ed25519 base point, compressed y = 4/5 (little-endian, sign bit 0).
const BASE_POINT = decodePoint(hexToBytes('5866666666666666666666666666666666666666666666666666666666666666'));
if (!BASE_POINT) throw new Error('failed to initialize Ed25519 base point');

const expandedCache = new Map();

function expandSeed(seed) {
  const cacheKey = bytesToHex(seed);
  const cached = expandedCache.get(cacheKey);
  if (cached) return cached;
  const h = sha512(seed);
  const aBytes = h.slice(0, 32);
  aBytes[0] &= 248;
  aBytes[31] &= 127;
  aBytes[31] |= 64;
  const scalar = leToBigInt(aBytes);
  const prefix = h.slice(32, 64);
  const publicKey = encodePoint(scalarMult(BASE_POINT, scalar));
  const expanded = {
    scalar,
    prefix,
    publicKey,
    publicKeyHex: bytesToHex(publicKey),
  };
  expandedCache.set(cacheKey, expanded);
  return expanded;
}

function toUint8(value, name) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError(`${name} must be a Uint8Array`);
}

function messageBytes(message) {
  if (typeof message === 'string') return utf8(message);
  return toUint8(message, 'message');
}

function seedBytes(privateKey) {
  if (privateKey instanceof Uint8Array) {
    if (privateKey.length !== 32) throw new RangeError('Ed25519 seed must be 32 bytes');
    return privateKey;
  }
  if (typeof privateKey === 'string') {
    const bytes = hexToBytes(privateKey);
    if (bytes.length !== 32) throw new RangeError('Ed25519 seed must be 32 bytes');
    return bytes;
  }
  if (privateKey && typeof privateKey === 'object') {
    if (privateKey.seed instanceof Uint8Array) return seedBytes(privateKey.seed);
    if (privateKey.privateKey instanceof Uint8Array) return seedBytes(privateKey.privateKey);
  }
  throw new TypeError('Ed25519 private key must be a 32-byte seed');
}

function publicKeyBytes(publicKey) {
  if (publicKey instanceof Uint8Array) return publicKey;
  if (typeof publicKey === 'string') return hexToBytes(publicKey);
  return toUint8(publicKey, 'publicKey');
}

/** Derive an Ed25519 keypair deterministically from a 32-byte seed. */
export function keyPairFromSeed(seed) {
  const seedCopy = seed instanceof Uint8Array ? seed.slice() : hexToBytes(seed);
  if (seedCopy.length !== 32) throw new RangeError('Ed25519 seed must be 32 bytes');
  const expanded = expandSeed(seedCopy);
  return {
    seed: seedCopy,
    publicKey: expanded.publicKey.slice(),
    publicKeyHex: expanded.publicKeyHex,
    privateKey: seedCopy.slice(),
  };
}

/** Generate a random keypair; pass getRandomBytes(32) for deterministic tests. */
export function generateKeyPair(getRandomBytes = null) {
  let seed;
  if (getRandomBytes !== null && getRandomBytes !== undefined) {
    if (typeof getRandomBytes !== 'function') throw new TypeError('getRandomBytes must be a function');
    const raw = toUint8(getRandomBytes(32), 'random bytes');
    if (raw.length !== 32) throw new RangeError('random source must return 32 bytes');
    seed = raw.slice();
  } else {
    seed = randomBytes(32);
  }
  return keyPairFromSeed(seed);
}

/** Sign bytes with a 32-byte seed (or keypair); returns a 64-byte Uint8Array. */
export function signBytes(privateKey, message) {
  const seed = seedBytes(privateKey);
  const msg = messageBytes(message);
  const expanded = expandSeed(seed);
  const r = leToBigInt(sha512(concatBytes(expanded.prefix, msg))) % L;
  const R = encodePoint(scalarMult(BASE_POINT, r));
  const k = leToBigInt(sha512(concatBytes(R, expanded.publicKey, msg))) % L;
  const S = (r + k * expanded.scalar) % L;
  return concatBytes(R, bigIntToLe(S, 32));
}

/** Verify an Ed25519 signature. Never throws on malformed input. */
export function verifyBytes(publicKey, message, signature) {
  try {
    if (!signature || signature.length !== 64) return false;
    const sig = toUint8(signature, 'signature');
    if (sig.length !== 64) return false;
    const pub = publicKeyBytes(publicKey);
    if (pub.length !== 32) return false;
    const msg = messageBytes(message);
    const S = leToBigInt(sig.subarray(32));
    if (S >= L) return false;
    const R = decodePoint(sig.subarray(0, 32));
    const A = decodePoint(pub);
    if (!R || !A) return false;
    const k = leToBigInt(sha512(concatBytes(sig.subarray(0, 32), pub, msg))) % L;
    const lhs = scalarMult(BASE_POINT, S);
    const rhs = pointAdd(R, scalarMult(A, k));
    return pointEqual(lhs, rhs);
  } catch {
    return false;
  }
}

/** Create a signer bound to a keypair (convenience for tests, miners and runtimes). */
export function makeSigner(keyPair) {
  if (!keyPair || typeof keyPair !== 'object') throw new TypeError('keyPair is required');
  const publicKey = publicKeyBytes(keyPair.publicKey);
  if (publicKey.length !== 32) throw new RangeError('Ed25519 public key must be 32 bytes');
  const seed = keyPair.seed instanceof Uint8Array ? keyPair.seed : seedBytes(keyPair.privateKey);
  return {
    publicKey: publicKey.slice(),
    publicKeyHex: keyPair.publicKeyHex || bytesToHex(publicKey),
    sign: (message) => signBytes(seed, message),
  };
}