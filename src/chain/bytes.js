/**
 * Byte / canonical-encoding utilities for the lockstep chain layer.
 * Little-endian everywhere; variable-length fields are length-prefixed (u16/u32).
 */

export const textEncoder = new TextEncoder();
export const textDecoder = new TextDecoder();

export function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) {
    if (p !== null && p !== undefined) total += p.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    if (p === null || p === undefined) continue;
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function bytesCompare(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

const HEX = '0123456789abcdef';
export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX[bytes[i] >>> 4] + HEX[bytes[i] & 15];
  }
  return out;
}

export function hexToBytes(hex) {
  const clean = String(hex || '').replace(/^0x/, '');
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) throw new Error('invalid hex string');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function utf8(text) {
  return textEncoder.encode(String(text));
}

export function fromUtf8(bytes) {
  return textDecoder.decode(bytes);
}

export function zeroBytes(n) {
  return new Uint8Array(n);
}

export function randomBytes(n) {
  const out = new Uint8Array(n);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(out);
  } else {
    throw new Error('secure random source unavailable');
  }
  return out;
}

export function u32LE(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

export function u64LE(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

/** Little-endian canonical binary writer. */
export class ByteWriter {
  constructor() {
    this.buf = new Uint8Array(128);
    this.len = 0;
  }

  _ensure(extra) {
    const need = this.len + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(v) {
    this._ensure(1);
    this.buf[this.len++] = v & 0xff;
    return this;
  }

  u16(v) {
    this._ensure(2);
    const n = v >>> 0;
    this.buf[this.len++] = n & 0xff;
    this.buf[this.len++] = (n >>> 8) & 0xff;
    return this;
  }

  u32(v) {
    this._ensure(4);
    const n = v >>> 0;
    this.buf[this.len++] = n & 0xff;
    this.buf[this.len++] = (n >>> 8) & 0xff;
    this.buf[this.len++] = (n >>> 16) & 0xff;
    this.buf[this.len++] = (n >>> 24) & 0xff;
    return this;
  }

  u64(v) {
    const n = BigInt(v);
    if (n < 0n || n > 0xffffffffffffffffn) throw new RangeError('u64 out of range');
    for (let i = 0n; i < 8n; i += 1n) {
      this.u8(Number((n >> (8n * i)) & 0xffn));
    }
    return this;
  }

  i64(v) {
    const n = BigInt(v);
    if (n < -(1n << 63n) || n > (1n << 63n) - 1n) throw new RangeError('i64 out of range');
    return this.u64(n < 0n ? (1n << 64n) + n : n);
  }

  bytes(b) {
    const arr = b instanceof Uint8Array ? b : new Uint8Array(b);
    this._ensure(arr.length);
    this.buf.set(arr, this.len);
    this.len += arr.length;
    return this;
  }

  fixed(b, length, name = 'field') {
    if (!b || b.length !== length) throw new RangeError(`${name} must be ${length} bytes`);
    return this.bytes(b);
  }

  str(s) {
    const bytes = utf8(s);
    if (bytes.length > 0xffff) throw new RangeError('string too long for u16 prefix');
    this.u16(bytes.length);
    this.bytes(bytes);
    return this;
  }

  finish() {
    return this.buf.slice(0, this.len);
  }
}

/** Bounds-checked little-endian reader. */
export class ByteReader {
  constructor(bytes) {
    this.data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.off = 0;
    this.view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
  }

  get remaining() {
    return this.data.length - this.off;
  }

  _need(n) {
    if (this.remaining < n) throw new RangeError(`unexpected EOF: need ${n}, have ${this.remaining}`);
  }

  u8() {
    this._need(1);
    return this.data[this.off++];
  }

  u16() {
    this._need(2);
    const v = this.data[this.off] | (this.data[this.off + 1] << 8);
    this.off += 2;
    return v >>> 0;
  }

  u32() {
    this._need(4);
    const v = this.view.getUint32(this.off, true);
    this.off += 4;
    return v;
  }

  u64() {
    this._need(8);
    const v = this.view.getBigUint64(this.off, true);
    this.off += 8;
    return v;
  }

  i64() {
    this._need(8);
    const v = this.view.getBigInt64(this.off, true);
    this.off += 8;
    return v;
  }

  bytes(n) {
    this._need(n);
    const out = this.data.slice(this.off, this.off + n);
    this.off += n;
    return out;
  }

  fixed(n, name = 'field') {
    this._need(n);
    const out = this.bytes(n);
    if (out.length !== n) throw new RangeError(`${name} truncated`);
    return out;
  }

  str() {
    const n = this.u16();
    return fromUtf8(this.bytes(n));
  }

  expectEnd(label = 'message') {
    if (this.remaining !== 0) throw new RangeError(`${label} has ${this.remaining} trailing bytes`);
    return this;
  }
}

/** Deterministic JSON with recursively sorted object keys (used for canonical metadata). */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return JSON.stringify(value.toString());
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}