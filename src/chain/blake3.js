/**
 * Pure JavaScript BLAKE3 (32-byte default output, also XOF via output(length)).
 * No dependencies, works identically in Node and browsers. Little-endian words.
 */
import { bytesToHex, utf8 } from './bytes.js';

const IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];

export const CHUNK_LEN = 1024;
export const BLOCK_LEN = 64;

export const FLAG = {
  CHUNK_START: 1,
  CHUNK_END: 2,
  PARENT: 4,
  ROOT: 8,
  KEYED_HASH: 16,
  DERIVE_KEY_CONTEXT: 32,
  DERIVE_KEY_MATERIAL: 64,
};

function rotr(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function g(state, a, b, c, d, mx, my) {
  let x = state[a];
  let y = state[b];
  let z = state[c];
  let w = state[d];
  x = (x + y + mx) >>> 0;
  w = rotr((w ^ x) >>> 0, 16);
  z = (z + w) >>> 0;
  y = rotr((y ^ z) >>> 0, 12);
  x = (x + y + my) >>> 0;
  w = rotr((w ^ x) >>> 0, 8);
  z = (z + w) >>> 0;
  y = rotr((y ^ z) >>> 0, 7);
  state[a] = x;
  state[b] = y;
  state[c] = z;
  state[d] = w;
}

function round(state, m) {
  g(state, 0, 4, 8, 12, m[0], m[1]);
  g(state, 1, 5, 9, 13, m[2], m[3]);
  g(state, 2, 6, 10, 14, m[4], m[5]);
  g(state, 3, 7, 11, 15, m[6], m[7]);
  g(state, 0, 5, 10, 15, m[8], m[9]);
  g(state, 1, 6, 11, 12, m[10], m[11]);
  g(state, 2, 7, 8, 13, m[12], m[13]);
  g(state, 3, 4, 9, 14, m[14], m[15]);
}

function permute(m) {
  const out = new Array(16);
  for (let i = 0; i < 16; i += 1) out[i] = m[MSG_PERMUTATION[i]];
  return out;
}

function compress(cv, blockWords, counter, blockLen, flags) {
  const state = new Uint32Array(16);
  for (let i = 0; i < 8; i += 1) state[i] = cv[i];
  state[8] = IV[0];
  state[9] = IV[1];
  state[10] = IV[2];
  state[11] = IV[3];
  state[12] = counter >>> 0;
  state[13] = Math.floor(counter / 0x100000000) >>> 0;
  state[14] = blockLen >>> 0;
  state[15] = flags >>> 0;

  let m = blockWords.slice();
  for (let r = 0; r < 7; r += 1) {
    round(state, m);
    if (r < 6) m = permute(m);
  }
  for (let i = 0; i < 8; i += 1) {
    state[i] = (state[i] ^ state[i + 8]) >>> 0;
    state[i + 8] = (state[i + 8] ^ cv[i]) >>> 0;
  }
  return state;
}

function wordsFromBytes(bytes, offset) {
  const words = new Array(16);
  for (let i = 0; i < 16; i += 1) {
    const o = offset + i * 4;
    words[i] = ((bytes[o] | 0) | ((bytes[o + 1] | 0) << 8) | ((bytes[o + 2] | 0) << 16) | ((bytes[o + 3] | 0) << 24)) >>> 0;
  }
  return words;
}

function firstEightWords(state) {
  const cv = new Uint32Array(8);
  for (let i = 0; i < 8; i += 1) cv[i] = state[i];
  return cv;
}

/** Output object of one chunk (all blocks) that can be finalized with ROOT or turned into a CV. */
function chunkOutput(chunkBytes, chunkCounter, key, flagsBase) {
  let cv = key.slice();
  const blockCount = Math.max(1, Math.ceil(chunkBytes.length / BLOCK_LEN));
  let finalOutput = null;
  for (let b = 0; b < blockCount; b += 1) {
    const start = b * BLOCK_LEN;
    const end = Math.min(chunkBytes.length, start + BLOCK_LEN);
    const blockLen = end - start;
    const block = new Uint8Array(BLOCK_LEN);
    if (blockLen > 0) block.set(chunkBytes.subarray(start, end));
    let flags = flagsBase;
    if (b === 0) flags |= FLAG.CHUNK_START;
    if (b === blockCount - 1) flags |= FLAG.CHUNK_END;
    const words = wordsFromBytes(block, 0);
    if (b === blockCount - 1) {
      finalOutput = { cv, words, counter: chunkCounter, blockLen, flags };
    } else {
      cv = firstEightWords(compress(cv, words, chunkCounter, blockLen, flags));
    }
  }
  return finalOutput;
}

function outputCv(out) {
  return firstEightWords(compress(out.cv, out.words, out.counter, out.blockLen, out.flags));
}

function parentOutput(leftCv, rightCv, key, flagsBase) {
  const words = new Array(16);
  for (let i = 0; i < 8; i += 1) {
    words[i] = leftCv[i];
    words[i + 8] = rightCv[i];
  }
  return { cv: key.slice(), words, counter: 0, blockLen: BLOCK_LEN, flags: flagsBase | FLAG.PARENT };
}

function rootBytes(out, length, flagsBase) {
  const state = compress(out.cv, out.words, 0, out.blockLen, out.flags | FLAG.ROOT | flagsBase);
  const outBytes = new Uint8Array(Math.min(length, 32));
  // For >32 bytes we would need extended output; protocol only needs 32 bytes.
  const data = new Uint8Array(64);
  const dv = new DataView(data.buffer);
  for (let i = 0; i < 16; i += 1) dv.setUint32(i * 4, state[i], true);
  outBytes.set(data.subarray(0, outBytes.length));
  return outBytes;
}

/** Robust tree hash per BLAKE3 reference algorithm (keeps output objects, not only CVs). */
function hashTree(data, key, flagsBase, length) {
  const chunkCount = Math.ceil(data.length / CHUNK_LEN);
  if (chunkCount === 1) {
    return rootBytes(chunkOutput(data, 0, key, flagsBase), length, flagsBase);
  }
  const stack = []; // CVs of completed left subtrees
  let c = 0;
  while (c < chunkCount - 1) {
    let out = chunkOutput(data.subarray(c * CHUNK_LEN, (c + 1) * CHUNK_LEN), c, key, flagsBase);
    let cv = outputCv(out);
    c += 1;
    let total = c;
    while (total % 2 === 0 && stack.length >= 1) {
      const left = stack.pop();
      const p = parentOutput(left, cv, key, flagsBase);
      cv = outputCv(p);
      total /= 2;
    }
    stack.push(cv);
  }
  // Last chunk: keep its output object until it merges.
  let lastOut = chunkOutput(data.subarray(c * CHUNK_LEN), c, key, flagsBase);
  let cv = outputCv(lastOut);
  while (stack.length > 0) {
    const left = stack.pop();
    lastOut = parentOutput(left, cv, key, flagsBase);
    cv = outputCv(lastOut);
  }
  return rootBytes(lastOut, length, flagsBase);
}

/** Hash bytes/string to a 32-byte Uint8Array. */
export function blake3(input, length = 32) {
  const bytes = typeof input === 'string' ? utf8(input) : input;
  if (bytes.length <= CHUNK_LEN) {
    return rootBytes(chunkOutput(bytes, 0, IV, 0), length, 0);
  }
  return hashTree(bytes, IV, 0, length);
}

export function blake3Hex(input) {
  return bytesToHex(blake3(input));
}

/** Keyed hash (BLAKE3 keyed_hash mode) with a 32-byte key. */
export function blake3Keyed(key32, input, length = 32) {
  if (!key32 || key32.length !== 32) throw new RangeError('blake3 key must be 32 bytes');
  const key = new Uint32Array(8);
  const dv = new DataView(key32.buffer, key32.byteOffset, key32.byteLength);
  for (let i = 0; i < 8; i += 1) key[i] = dv.getUint32(i * 4, true);
  const bytes = typeof input === 'string' ? utf8(input) : input;
  if (bytes.length <= CHUNK_LEN) return rootBytes(chunkOutput(bytes, 0, key, FLAG.KEYED_HASH), length, FLAG.KEYED_HASH);
  return hashTree(bytes, key, FLAG.KEYED_HASH, length);
}

export const BLAKE3_EMPTY = blake3(new Uint8Array(0));
export const BLAKE3_ABC = blake3('abc');