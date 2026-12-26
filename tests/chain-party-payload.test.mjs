import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PARTY_OP, PARTY_MAX_OPS, SHOP_CLOSE_ARG, MG_MASK,
  encodePartyBoardPayload, decodePartyBoardPayload,
  encodePartyMgPayload, decodePartyMgPayload,
  partyMaskToInput,
} from '../src/chain/party-payload.js';

test('constants are frozen and match the spec', () => {
  assert.deepStrictEqual({ ...PARTY_OP }, { PASS: 0, ROLL: 1, USE_ITEM: 2, SHOP_BUY: 3, SELF_HOST: 4 });
  assert.equal(Object.isFrozen(PARTY_OP), true);
  assert.equal(PARTY_MAX_OPS, 4);
  assert.equal(SHOP_CLOSE_ARG, 255);
  assert.deepStrictEqual({ ...MG_MASK }, { LEFT: 1, RIGHT: 2, UP: 4, DOWN: 8, ACTION: 16 });
});

test('board payload roundtrips all 5 op kinds', () => {
  const ops = [
    { op: PARTY_OP.ROLL, argA: 0, argB: 0 },
    { op: PARTY_OP.USE_ITEM, argA: 0, argB: 3 },
    { op: PARTY_OP.SHOP_BUY, argA: 11, argB: 0 },
    { op: PARTY_OP.SELF_HOST, argA: 0, argB: 0 },
  ];
  const bytes = encodePartyBoardPayload(ops);
  assert.equal(bytes.length, 1 + 3 * 4);
  assert.deepStrictEqual(decodePartyBoardPayload(bytes), { ok: true, ops, empty: false });
  const shopClose = [{ op: PARTY_OP.SHOP_BUY, argA: SHOP_CLOSE_ARG, argB: 0 }, { op: PARTY_OP.PASS, argA: 0, argB: 0 }];
  assert.deepStrictEqual(decodePartyBoardPayload(encodePartyBoardPayload(shopClose)), { ok: true, ops: shopClose, empty: false });
  // defaults for omitted args
  assert.deepStrictEqual(decodePartyBoardPayload(encodePartyBoardPayload([{ op: PARTY_OP.PASS }])).ops, [{ op: 0, argA: 0, argB: 0 }]);
});

test('empty ops encode to exactly 1 byte 0x00 and decode as empty:false', () => {
  const bytes = encodePartyBoardPayload([]);
  assert.deepStrictEqual(bytes, Uint8Array.of(0));
  assert.equal(bytes.length, 1);
  assert.deepStrictEqual(decodePartyBoardPayload(bytes), { ok: true, ops: [], empty: false });
});

test('encodePartyBoardPayload throws RangeError on invalid input', () => {
  const five = new Array(5).fill({ op: PARTY_OP.PASS });
  assert.throws(() => encodePartyBoardPayload(five), RangeError);
  assert.throws(() => encodePartyBoardPayload(null), RangeError);
  assert.throws(() => encodePartyBoardPayload([{ op: 5 }]), RangeError);
  assert.throws(() => encodePartyBoardPayload([{ op: PARTY_OP.USE_ITEM, argA: 12 }]), RangeError);
  assert.throws(() => encodePartyBoardPayload([{ op: PARTY_OP.SHOP_BUY, argA: 13 }]), RangeError);
  assert.throws(() => encodePartyBoardPayload([{ op: PARTY_OP.SHOP_BUY, argA: 254 }]), RangeError);
  assert.throws(() => encodePartyBoardPayload([{ op: PARTY_OP.SHOP_BUY, argA: 0, argB: 1 }]), RangeError);
  assert.throws(() => encodePartyBoardPayload([{ op: PARTY_OP.ROLL, argA: 1, argB: 0 }]), RangeError);
  assert.throws(() => encodePartyBoardPayload([{ op: PARTY_OP.PASS, argA: 0, argB: 1 }]), RangeError);
  assert.throws(() => encodePartyBoardPayload([{ op: PARTY_OP.SELF_HOST, argA: 1 }]), RangeError);
  assert.throws(() => encodePartyBoardPayload([{ op: PARTY_OP.USE_ITEM, argA: 0, argB: 300 }]), RangeError);
});

test('decodePartyBoardPayload rejects malformed bytes with null', () => {
  // non-empty bad length
  assert.equal(decodePartyBoardPayload(Uint8Array.of(1)), null);
  assert.equal(decodePartyBoardPayload(Uint8Array.of(0, 0)), null);
  assert.equal(decodePartyBoardPayload(Uint8Array.of(5)), null);
  assert.equal(decodePartyBoardPayload(Uint8Array.of(0x00, 0x00, 0x00, 0x00)), null);
  // trailing byte
  const good = encodePartyBoardPayload([{ op: PARTY_OP.ROLL, argA: 0, argB: 0 }]);
  const extra = new Uint8Array(good.length + 1); extra.set(good);
  assert.equal(decodePartyBoardPayload(extra), null);
  // op=5
  assert.equal(decodePartyBoardPayload(Uint8Array.of(1, 5, 0, 0)), null);
  // USE_ITEM argA=12
  assert.equal(decodePartyBoardPayload(Uint8Array.of(1, 2, 12, 0)), null);
  // PASS with non-zero argA
  assert.equal(decodePartyBoardPayload(Uint8Array.of(1, 0, 1, 0)), null);
  // SHOP_BUY 12..254 rejected, 255 accepted
  assert.equal(decodePartyBoardPayload(Uint8Array.of(1, 3, 12, 0)), null);
  assert.equal(decodePartyBoardPayload(Uint8Array.of(1, 3, 254, 0)), null);
  assert.deepStrictEqual(decodePartyBoardPayload(Uint8Array.of(1, 3, 255, 0)), { ok: true, ops: [{ op: 3, argA: 255, argB: 0 }], empty: false });
  // zero-length is the valid "missing reveal" slot
  assert.deepStrictEqual(decodePartyBoardPayload(new Uint8Array(0)), { ok: true, ops: [], empty: true });
  assert.equal(decodePartyBoardPayload('x'), null);
});

test('minigame payload k=24 all zeros is 25 bytes with first byte 24', () => {
  const masks = new Array(24).fill(0);
  const bytes = encodePartyMgPayload(masks, 24);
  assert.equal(bytes.length, 25);
  assert.equal(bytes[0], 24);
  assert.deepStrictEqual(decodePartyMgPayload(bytes, 24), { ok: true, masks, empty: false });
  // non-zero masks roundtrip
  const mixed = [0, 1, 31, 16, 8, 4, 2, 3];
  assert.deepStrictEqual(decodePartyMgPayload(encodePartyMgPayload(mixed, 8), 8).masks, mixed);
});

test('decodePartyMgPayload rejects mismatched k, length, or mask > 31', () => {
  const bytes = encodePartyMgPayload(new Array(4).fill(0), 4);
  assert.equal(decodePartyMgPayload(bytes, 5), null);
  assert.equal(decodePartyMgPayload(bytes.slice(0, 4), 4), null);
  const longer = new Uint8Array(6); longer[0] = 4;
  assert.equal(decodePartyMgPayload(longer, 4), null);
  assert.equal(decodePartyMgPayload(Uint8Array.of(1, 32), 1), null);
  assert.equal(decodePartyMgPayload(Uint8Array.of(1, 31), 1).masks[0], 31);
  // zero-length decodes to k zeros, flagged empty
  assert.deepStrictEqual(decodePartyMgPayload(new Uint8Array(0), 4), { ok: true, masks: [0, 0, 0, 0], empty: true });
  // invalid k
  assert.equal(decodePartyMgPayload(bytes, 0), null);
  assert.equal(decodePartyMgPayload(bytes, 65), null);
});

test('encodePartyMgPayload throws RangeError on invalid input', () => {
  assert.throws(() => encodePartyMgPayload([32], 1), RangeError);
  assert.throws(() => encodePartyMgPayload([0, 0], 1), RangeError);
  assert.throws(() => encodePartyMgPayload('nope', 1), RangeError);
  assert.throws(() => encodePartyMgPayload([0], 0), RangeError);
  assert.throws(() => encodePartyMgPayload([0], 65), RangeError);
  assert.throws(() => encodePartyMgPayload([1.5], 1), RangeError);
});

test('partyMaskToInput decodes bits', () => {
  assert.deepStrictEqual(partyMaskToInput(31), { left: true, right: true, up: true, down: true, action: true });
  assert.deepStrictEqual(partyMaskToInput(0), { left: false, right: false, up: false, down: false, action: false });
  assert.deepStrictEqual(partyMaskToInput(MG_MASK.LEFT | MG_MASK.ACTION), { left: true, right: false, up: false, down: false, action: true });
});