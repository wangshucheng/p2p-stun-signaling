/**
 * Chain payload codecs for the N-player party protocol.
 * Browser-safe pure module (no node:* imports).
 *
 * Board payload:    u8 count, then count × { u8 op, u8 argA, u8 argB }   (1 + 3*count bytes)
 * Minigame payload: u8 k, then k × u8 mask                               (1 + k bytes)
 *
 * Empty bytes (length 0) mean "no reveal for this pid this epoch" and decode to an
 * empty-but-valid input. Non-empty bytes that violate any rule are malformed (null).
 */
import { ITEM_ORDER } from '../shared/items.js';

export const PARTY_OP = Object.freeze({ PASS: 0, ROLL: 1, USE_ITEM: 2, SHOP_BUY: 3, SELF_HOST: 4 });
export const PARTY_MAX_OPS = 4;
export const SHOP_CLOSE_ARG = 255;
export const MG_MASK = Object.freeze({ LEFT: 1, RIGHT: 2, UP: 4, DOWN: 8, ACTION: 16 });

/** @typedef {{ op: number, argA: number, argB: number }} PartyBoardOp */

const ITEM_COUNT = ITEM_ORDER.length;

function isU8Int(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255;
}

function validateBoardOp(op) {
  if (!op || typeof op !== 'object') return 'op must be an object';
  const { op: code, argA = 0, argB = 0 } = op;
  if (!isU8Int(code) || code > 4) return `invalid op ${code}`;
  if (!isU8Int(argA) || !isU8Int(argB)) return `invalid args for op ${code}`;
  if (code === PARTY_OP.PASS || code === PARTY_OP.ROLL || code === PARTY_OP.SELF_HOST) {
    if (argA !== 0 || argB !== 0) return `op ${code} requires argA=argB=0`;
  } else if (code === PARTY_OP.USE_ITEM) {
    if (argA >= ITEM_COUNT) return `USE_ITEM argA out of range: ${argA}`;
  } else if (code === PARTY_OP.SHOP_BUY) {
    if (!(argA === SHOP_CLOSE_ARG || argA < ITEM_COUNT)) return `SHOP_BUY argA out of range: ${argA}`;
    if (argB !== 0) return 'SHOP_BUY requires argB=0';
  }
  return null;
}

/**
 * Encode board operations into a canonical payload. Throws RangeError on invalid input.
 * @param {Array<{ op: number, argA?: number, argB?: number }>} ops
 * @returns {Uint8Array}
 */
export function encodePartyBoardPayload(ops) {
  if (!Array.isArray(ops)) throw new RangeError('ops must be an array');
  if (ops.length > PARTY_MAX_OPS) throw new RangeError(`too many ops: ${ops.length} > ${PARTY_MAX_OPS}`);
  const out = new Uint8Array(1 + 3 * ops.length);
  out[0] = ops.length;
  for (let i = 0; i < ops.length; i += 1) {
    const err = validateBoardOp(ops[i]);
    if (err) throw new RangeError(err);
    const { op, argA = 0, argB = 0 } = ops[i];
    out[1 + i * 3] = op;
    out[2 + i * 3] = argA;
    out[3 + i * 3] = argB;
  }
  return out;
}

/**
 * Decode board payload bytes. Returns null when malformed (non-empty invalid bytes).
 * @param {Uint8Array} bytes
 * @returns {{ ok: true, ops: PartyBoardOp[], empty: boolean } | null}
 */
export function decodePartyBoardPayload(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.length === 0) return { ok: true, ops: [], empty: true };
  const count = bytes[0];
  if (count > PARTY_MAX_OPS) return null;
  if (bytes.length !== 1 + 3 * count) return null;
  /** @type {PartyBoardOp[]} */
  const ops = [];
  for (let i = 0; i < count; i += 1) {
    const op = { op: bytes[1 + i * 3], argA: bytes[2 + i * 3], argB: bytes[3 + i * 3] };
    if (validateBoardOp(op)) return null;
    ops.push(op);
  }
  return { ok: true, ops, empty: false };
}

function validK(k) {
  return typeof k === 'number' && Number.isInteger(k) && k >= 1 && k <= 64;
}

/**
 * Encode one minigame frame mask per frame (k frames). Throws RangeError on invalid input.
 * @param {number[]} masks
 * @param {number} k
 * @returns {Uint8Array}
 */
export function encodePartyMgPayload(masks, k) {
  if (!validK(k)) throw new RangeError(`invalid k: ${k}`);
  if (!Array.isArray(masks) || masks.length !== k) throw new RangeError(`masks must have length ${k}`);
  const out = new Uint8Array(k + 1);
  out[0] = k;
  for (let i = 0; i < k; i += 1) {
    const m = masks[i];
    if (!isU8Int(m) || m > 31) throw new RangeError(`invalid mask at ${i}: ${m}`);
    out[1 + i] = m;
  }
  return out;
}

/**
 * Decode minigame payload bytes for a k-frame epoch. Returns null when malformed.
 * @param {Uint8Array} bytes
 * @param {number} k
 * @returns {{ ok: true, masks: number[], empty: boolean } | null}
 */
export function decodePartyMgPayload(bytes, k) {
  if (!(bytes instanceof Uint8Array)) return null;
  if (!validK(k)) return null;
  if (bytes.length === 0) return { ok: true, masks: new Array(k).fill(0), empty: true };
  if (bytes[0] !== k || bytes.length !== k + 1) return null;
  const masks = new Array(k);
  for (let i = 0; i < k; i += 1) {
    const m = bytes[1 + i];
    if (m > 31) return null;
    masks[i] = m;
  }
  return { ok: true, masks, empty: false };
}

/**
 * Decode a 5-bit mask into the simulator input shape.
 * @param {number} mask
 * @returns {{ left: boolean, right: boolean, up: boolean, down: boolean, action: boolean }}
 */
export function partyMaskToInput(mask) {
  return {
    left: !!(mask & MG_MASK.LEFT),
    right: !!(mask & MG_MASK.RIGHT),
    up: !!(mask & MG_MASK.UP),
    down: !!(mask & MG_MASK.DOWN),
    action: !!(mask & MG_MASK.ACTION),
  };
}