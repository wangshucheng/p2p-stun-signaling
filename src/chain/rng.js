/**
 * ChaCha20 stream cipher (RFC 8439) as a deterministic PRNG.
 * Nonce layout for the chain: 12 bytes = epoch(u32 LE) || frame(u32 LE) || actor_id(u8) || 0x00*3.
 */
import { concatBytes, u32LE, zeroBytes } from './bytes.js';

function rotl(x, n) {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function quarterRound(s, a, b, c, d) {
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl(s[b] ^ s[c], 7);
}

/** Build the 12-byte nonce from (epoch, frame, actorId). */
export function chainNonce(epoch, frame, actorId = 0) {
  const nonce = new Uint8Array(12);
  nonce.set(u32LE(epoch >>> 0), 0);
  nonce.set(u32LE(frame >>> 0), 4);
  nonce[8] = actorId & 0xff;
  return nonce;
}

/** ChaCha20 block function: returns 64 bytes. */
export function chacha20Block(key32, counter, nonce12) {
  if (!key32 || key32.length !== 32) throw new RangeError('ChaCha20 key must be 32 bytes');
  if (!nonce12 || nonce12.length !== 12) throw new RangeError('ChaCha20 nonce must be 12 bytes');
  const kv = new DataView(key32.buffer, key32.byteOffset, key32.byteLength);
  const nv = new DataView(nonce12.buffer, nonce12.byteOffset, nonce12.byteLength);
  const initial = new Uint32Array(16);
  initial[0] = 0x61707865;
  initial[1] = 0x3320646e;
  initial[2] = 0x79622d32;
  initial[3] = 0x6b206574;
  for (let i = 0; i < 8; i += 1) initial[4 + i] = kv.getUint32(i * 4, true);
  initial[12] = counter >>> 0;
  initial[13] = nv.getUint32(0, true);
  initial[14] = nv.getUint32(4, true);
  initial[15] = nv.getUint32(8, true);
  const s = initial.slice();
  for (let i = 0; i < 10; i += 1) {
    quarterRound(s, 0, 4, 8, 12);
    quarterRound(s, 1, 5, 9, 13);
    quarterRound(s, 2, 6, 10, 14);
    quarterRound(s, 3, 7, 11, 15);
    quarterRound(s, 0, 5, 10, 15);
    quarterRound(s, 1, 6, 11, 12);
    quarterRound(s, 2, 7, 8, 13);
    quarterRound(s, 3, 4, 9, 14);
  }
  const out = new Uint8Array(64);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 16; i += 1) ov.setUint32(i * 4, (s[i] + initial[i]) >>> 0, true);
  return out;
}

/**
 * Deterministic ChaCha20 RNG bound to a key and nonce. Each 64-byte block yields 16 u32 outputs.
 */
export class ChaChaRng {
  constructor(key32, nonce12 = chainNonce(0, 0, 0)) {
    if (!key32 || key32.length !== 32) throw new RangeError('ChaChaRng key must be 32 bytes');
    this.key = key32.slice();
    this.nonce = nonce12.slice();
    this.counter = 0;
    this.buf = null;
    this.pos = 16;
  }

  static fromSeed(seed32, epoch = 0, frame = 0, actorId = 0) {
    return new ChaChaRng(seed32, chainNonce(epoch, frame, actorId));
  }

  _refill() {
    const block = chacha20Block(this.key, this.counter, this.nonce);
    this.counter = (this.counter + 1) >>> 0;
    const dv = new DataView(block.buffer, block.byteOffset, block.byteLength);
    this.buf = new Uint32Array(16);
    for (let i = 0; i < 16; i += 1) this.buf[i] = dv.getUint32(i * 4, true);
    this.pos = 0;
  }

  u32() {
    if (this.pos >= 16) this._refill();
    return this.buf[this.pos++];
  }

  /** Uniform integer in [min, max] inclusive without floating point bias. */
  int(min, max) {
    const range = (max - min + 1) >>> 0;
    if (range <= 1) return min;
    const limit = Math.floor(0x100000000 / range) * range;
    let v = this.u32();
    while (v >= limit) v = this.u32();
    return min + (v % range);
  }

  pick(arr) {
    if (!arr.length) return undefined;
    return arr[this.int(0, arr.length - 1)];
  }

  shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i -= 1) {
      const j = this.int(0, i);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
}

/** Convenience deterministic bytes for a (seed, epoch, frame, actor) triple. */
export function rngBytes(seed32, epoch, frame, actorId, length) {
  const out = new Uint8Array(length);
  const rng = ChaChaRng.fromSeed(seed32, epoch, frame, actorId);
  let off = 0;
  while (off < length) {
    const w = rng.u32();
    out[off++] = w & 0xff;
    if (off < length) out[off++] = (w >>> 8) & 0xff;
    if (off < length) out[off++] = (w >>> 16) & 0xff;
    if (off < length) out[off++] = (w >>> 24) & 0xff;
  }
  return out;
}

export { concatBytes, zeroBytes };