import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeCommitRoot, computeRevealRoot, computeCommitHash, EMPTY_PAYLOAD, EMPTY_NONCE,
  END_BLOCK_BASE_SIZE, END_BLOCK_SIG_SIZE, END_BLOCK_PARTY_PREIMAGE_SIZE, END_BLOCK_PARTY_BASE_SIZE,
  WINNER_SEAT_NONE, END_RESULT, PROTOCOL_VERSION,
  encodeEndBlockPreimage, encodeEndBlock, decodeEndBlock, verifyEndBlock, sameEndBlockFields,
} from '../src/chain/protocol.js';
import { merkleRootFromNodes, hashNode } from '../src/chain/state.js';
import { keyPairFromSeed, signBytes, verifyBytes } from '../src/chain/keys-pure.js';
import { bytesToHex, hexToBytes, concatBytes, utf8 } from '../src/chain/bytes.js';
import { blake3 } from '../src/chain/blake3.js';

const SID = hexToBytes('00112233445566778899aabbccddeeff');

function fixedBytes(tag, n = 32) {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = (tag * 13 + i * 3 + 2) & 0xff;
  return out.slice(0, n);
}

const LEGACY_GOLDEN_HEX = '010700112233445566778899aabbccddeeff070000000f1215181b1e2124272a2d303336393c3f4245484b4e5154575a5d606366696c1c1f2225282b2e3134373a3d404346494c4f5255585b5e6164676a6d707376797b00000000000000000300df7553cc35affd233f47b5c516f8d31115b2797acefbd1fefcdd4517214a5c415b08b9e23a2983530a03c02b4a5129abc40d4db42ded1d129019052ddc1fcd0d01f17170b7e6dc8b640cadf347ff59be08528d50f5e3fa4c5c493322d15581747f449ad637d3b743451a06e0e9926a4c83f81e0ec8035562a4c576491fd196020b0240df697c5e6a9f8ceba2dca8f3378921a12954adce73e3beb0e70fc3d3ff38348975e9d91b029c43174f3e72e9d06907972a7a2185cc5e0b9a79017f5857850d';
const COMMIT_ROOT2_GOLDEN = '0534151931b36f46d6548ceb0a2bc131dde35cde23d2a5115f8c467080979665';

test('computeCommitRoot: single leaf, R=3 odd promotion, legacy 2-leaf fixed vector, bounds', () => {
  const c0 = fixedBytes(5);
  // Single leaf array -> playerCount defaults to array length 1 -> root is the leaf itself.
  assert.deepEqual(computeCommitRoot(SID, 3, [c0]), merkleRootFromNodes([c0]));
  assert.deepEqual(computeCommitRoot(SID, 3, [c0]), c0);

  // R=3: leaves [c0, default(1), default(2)]; odd level promotes leaf 2, then hashes pair.
  const d1 = computeCommitHash(SID, 3, 1, EMPTY_PAYLOAD, EMPTY_NONCE);
  const d2 = computeCommitHash(SID, 3, 2, EMPTY_PAYLOAD, EMPTY_NONCE);
  const expectedR3 = hashNode(hashNode(c0, d1), d2);
  assert.deepEqual(computeCommitRoot(SID, 3, [c0, null, null], 3), expectedR3);
  // sparse/partial array with explicit playerCount fills missing slots with empty-input commits.
  assert.deepEqual(computeCommitRoot(SID, 3, [c0], 3), expectedR3);

  // Legacy 2-player call shape matches the pre-upgrade golden vector byte-for-byte.
  assert.equal(bytesToHex(computeCommitRoot(SID, 3, [c0, undefined])), COMMIT_ROOT2_GOLDEN);
  assert.equal(bytesToHex(computeCommitRoot(SID, 3, [c0])), bytesToHex(c0));

  // bounds
  assert.throws(() => computeCommitRoot(SID, 3, [c0], 0), RangeError);
  assert.throws(() => computeCommitRoot(SID, 3, [c0], 9), RangeError);
  assert.throws(() => computeCommitRoot(SID, 3, [c0], 2.5), RangeError);
  // empty array with no playerCount falls back to 2-leaf legacy root
  assert.equal(
    bytesToHex(computeCommitRoot(SID, 3, [])),
    bytesToHex(merkleRootFromNodes([
      computeCommitHash(SID, 3, 0, EMPTY_PAYLOAD, EMPTY_NONCE),
      computeCommitHash(SID, 3, 1, EMPTY_PAYLOAD, EMPTY_NONCE),
    ])),
  );
});

test('computeRevealRoot: R=1..8 roots are 32B and distinct payload arrays differ', () => {
  for (let r = 1; r <= 8; r += 1) {
    const payloads = Array.from({ length: r }, (_, i) => new Uint8Array([i + 1, r]));
    const root = computeRevealRoot(payloads, r);
    assert.equal(root.length, 32);
    const payloads2 = payloads.map((p) => p.slice());
    payloads2[0][0] ^= 0x01;
    const root2 = computeRevealRoot(payloads2, r);
    assert.notEqual(bytesToHex(root), bytesToHex(root2));
    // explicit r equals array-length derived default
    assert.equal(bytesToHex(computeRevealRoot(payloads)), bytesToHex(root));
  }
  assert.equal(computeRevealRoot([new Uint8Array([7])], 1).length, 32);
  assert.throws(() => computeRevealRoot([], 9), RangeError);
  assert.throws(() => computeRevealRoot([], 0), RangeError);
});

function partyFields(overrides = {}) {
  const seeds = [100, 101, 102, 103].map((n) => {
    const s = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) s[i] = (n * 31 + i * 7 + 1) & 0xff;
    return s;
  });
  return {
    fields: {
      version: PROTOCOL_VERSION, sessionId: SID, lastEpoch: 7, lastBlockHash: fixedBytes(1),
      rewardsRoot: fixedBytes(2), totalFee: 123n, result: END_RESULT.NORMAL,
      outcomeCommit: true, winnerSeat: 5, ...overrides,
    },
    seeds,
  };
}

test('99B EndBlock: encode/decode/roundtrip/quorum', () => {
  assert.equal(END_BLOCK_PARTY_PREIMAGE_SIZE, 99);
  assert.equal(END_BLOCK_PARTY_BASE_SIZE, 100);
  assert.equal(WINNER_SEAT_NONE, 255);

  const { fields, seeds } = partyFields();
  const pre = encodeEndBlockPreimage(fields);
  assert.equal(pre.length, 99);
  assert.equal(pre[95], 5);
  assert.deepEqual(Array.from(pre.slice(96, 99)), [0, 0, 0]);

  const sigs = seeds.map((seed, i) => ({ minerId: i, sig: signBytes(seed, pre) }));
  const bytes = encodeEndBlock({ ...fields, minerSigs: sigs });
  assert.equal(bytes.length, 100 + 4 * END_BLOCK_SIG_SIZE);
  assert.equal(bytes.length, 360);
  assert.equal((bytes.length % 65), 35);

  const decoded = decodeEndBlock(bytes);
  assert.equal(decoded.outcomeCommit, true);
  assert.equal(decoded.winnerSeat, 5);
  assert.equal(decoded.result, 0);
  assert.equal(decoded.preimage.length, 99);
  assert.equal(decoded.minerSigs.length, 4);
  assert.deepEqual(encodeEndBlock(decoded), bytes);

  const pubById = Object.fromEntries(seeds.map((seed, i) => [i, keyPairFromSeed(seed).publicKey]));
  assert.equal(verifyEndBlock(decoded, pubById, verifyBytes, 3).ok, true);
  assert.equal(verifyEndBlock(decoded, pubById, verifyBytes, 3).valid, 4);

  // Tamper the winnerSeat byte -> original signatures fail verification.
  const tampered = bytes.slice();
  tampered[95] = 4;
  assert.equal(verifyEndBlock(decodeEndBlock(tampered), pubById, verifyBytes, 3).ok, false);

  // winnerSeat 255 + result 2 (DRAW) is valid.
  const draw = partyFields({ result: END_RESULT.DRAW, winnerSeat: 255 });
  const drawPre = encodeEndBlockPreimage(draw.fields);
  assert.equal(drawPre.length, 99);
  const drawBytes = encodeEndBlock({ ...draw.fields, minerSigs: [{ minerId: 0, sig: signBytes(draw.seeds[0], drawPre) }] });
  const drawDecoded = decodeEndBlock(drawBytes);
  assert.equal(drawDecoded.result, 2);
  assert.equal(drawDecoded.winnerSeat, 255);
  assert.equal(drawDecoded.outcomeCommit, true);
});

test('99B EndBlock: invalid domain combinations and reserved bytes are rejected', () => {
  const base = partyFields();
  const pre = encodeEndBlockPreimage(base.fields);
  const sig = signBytes(base.seeds[0], pre);
  const good = encodeEndBlock({ ...base.fields, minerSigs: [{ minerId: 0, sig }] });
  assert.equal(decodeEndBlock(good).winnerSeat, 5);

  // result 0 with winnerSeat 255
  const f0 = { ...base.fields, result: 0, winnerSeat: 255 };
  const p0 = encodeEndBlockPreimage(f0);
  const b0 = encodeEndBlock({ ...f0, minerSigs: [{ minerId: 0, sig: signBytes(base.seeds[0], p0) }] });
  assert.throws(() => decodeEndBlock(b0), RangeError);

  // result 2 with winnerSeat 1
  const f2 = { ...base.fields, result: 2, winnerSeat: 1 };
  const p2 = encodeEndBlockPreimage(f2);
  const b2 = encodeEndBlock({ ...f2, minerSigs: [{ minerId: 0, sig: signBytes(base.seeds[0], p2) }] });
  assert.throws(() => decodeEndBlock(b2), RangeError);

  // result 1 with winnerSeat 0
  const f1 = { ...base.fields, result: 1, winnerSeat: 0 };
  const p1 = encodeEndBlockPreimage(f1);
  const b1 = encodeEndBlock({ ...f1, minerSigs: [{ minerId: 0, sig: signBytes(base.seeds[0], p1) }] });
  assert.throws(() => decodeEndBlock(b1), RangeError);

  // result 3 (invalid in party branch) even with 255
  const f3 = { ...base.fields, result: 3, winnerSeat: 255 };
  const p3 = encodeEndBlockPreimage(f3);
  const b3 = encodeEndBlock({ ...f3, minerSigs: [{ minerId: 0, sig: signBytes(base.seeds[0], p3) }] });
  assert.throws(() => decodeEndBlock(b3), RangeError);

  // each reserved byte non-zero -> RangeError
  for (const idx of [96, 97, 98]) {
    const bad = good.slice();
    bad[idx] = 1;
    assert.throws(() => decodeEndBlock(bad), RangeError);
  }

  // encodeEndBlockPreimage rejects non-integer/out-of-range winnerSeat when outcomeCommit
  assert.throws(() => encodeEndBlockPreimage({ ...base.fields, winnerSeat: 256 }), RangeError);
  assert.throws(() => encodeEndBlockPreimage({ ...base.fields, winnerSeat: -1 }), RangeError);
  assert.throws(() => encodeEndBlockPreimage({ ...base.fields, winnerSeat: 1.5 }), RangeError);
});

test('EndBlock length congruence: legacy and party length classes never collide', () => {
  for (let n = 0; n <= 4; n += 1) {
    const legacyLen = 96 + n * 65;
    const partyLen = 100 + n * 65;
    assert.equal(legacyLen % 65, 31);
    assert.equal(partyLen % 65, 35);
    assert.notEqual(legacyLen % 65, partyLen % 65);
  }
  assert.throws(() => decodeEndBlock(new Uint8Array(101)), RangeError);
  assert.throws(() => decodeEndBlock(new Uint8Array(95)), RangeError);
});

test('95B legacy EndBlock matches the pre-upgrade golden vector and stays undeclared', () => {
  const seeds = [100, 101, 102].map((n) => {
    const s = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) s[i] = (n * 31 + i * 7 + 1) & 0xff;
    return s;
  });
  const fields = {
    version: PROTOCOL_VERSION, sessionId: SID, lastEpoch: 7, lastBlockHash: fixedBytes(1),
    rewardsRoot: fixedBytes(2), totalFee: 123n, result: END_RESULT.NORMAL,
  };
  const pre = encodeEndBlockPreimage(fields);
  assert.equal(pre.length, 95);
  assert.equal('outcomeCommit' in fields, false);
  const sigs = seeds.map((seed, i) => ({ minerId: i, sig: signBytes(seed, pre) }));
  const bytes = encodeEndBlock({ ...fields, minerSigs: sigs });
  assert.equal(bytesToHex(bytes), LEGACY_GOLDEN_HEX);
  const decoded = decodeEndBlock(bytes);
  assert.equal(decoded.outcomeCommit, false);
  assert.equal(decoded.winnerSeat, 255);
  assert.equal(decoded.preimage.length, 95);
  assert.deepEqual(encodeEndBlock(decoded), bytes);

  // party preimage of same basic fields must differ from legacy preimage (extra field appended)
  const partyPre = encodeEndBlockPreimage({ ...fields, outcomeCommit: true, winnerSeat: 0 });
  assert.equal(partyPre.length, 99);
  assert.deepEqual(partyPre.slice(0, 95), pre);
});

test('sameEndBlockFields compares winnerSeat/outcomeCommit and handles legacy objects', () => {
  const base = {
    lastEpoch: 7, totalFee: 123n, result: 0, lastBlockHash: fixedBytes(1), rewardsRoot: fixedBytes(2),
    outcomeCommit: true, winnerSeat: 5,
  };
  assert.equal(sameEndBlockFields(base, { ...base }), true);
  assert.equal(sameEndBlockFields(base, { ...base, winnerSeat: 6 }), false);
  assert.equal(sameEndBlockFields(base, { ...base, outcomeCommit: false }), false);
  assert.equal(sameEndBlockFields(base, { ...base, lastEpoch: 8 }), false);
  assert.equal(sameEndBlockFields(base, { ...base, totalFee: 124n }), false);
  assert.equal(sameEndBlockFields(base, { ...base, result: 2 }), false);
  assert.equal(sameEndBlockFields(base, { ...base, lastBlockHash: fixedBytes(3) }), false);
  assert.equal(sameEndBlockFields(base, { ...base, rewardsRoot: fixedBytes(4) }), false);

  const legacyA = { lastEpoch: 1, totalFee: 2n, result: 0, lastBlockHash: fixedBytes(1), rewardsRoot: fixedBytes(2) };
  const legacyB = { lastEpoch: 1, totalFee: 2n, result: 0, lastBlockHash: fixedBytes(1), rewardsRoot: fixedBytes(2) };
  assert.equal(sameEndBlockFields(legacyA, legacyB), true);
  assert.equal(sameEndBlockFields(legacyA, { ...legacyB, outcomeCommit: true, winnerSeat: 0 }), false);
  assert.equal(sameEndBlockFields(null, legacyA), false);
});
test('shared assembleGenesisFields and computeProposerRewards pure helpers match byte-level protocol output', async () => {
  const proto = await import('../src/chain/protocol.js');
  const bankMod = await import('../src/server/chain-bank.js');
  const { keyPairFromSeed: kpFromSeed } = await import('../src/chain/keys-pure.js');
  const { bytesToHex: b2h, hexToBytes: h2b } = await import('../src/chain/bytes.js');

  assert.equal(typeof proto.assembleGenesisFields, 'function', 'protocol.js exports assembleGenesisFields');
  assert.equal(typeof proto.computeProposerRewards, 'function', 'protocol.js exports computeProposerRewards');
  assert.equal(bankMod.assembleGenesisFields, proto.assembleGenesisFields, 'chain-bank re-uses the exact shared protocol.js function (no duplicate copy)');

  const sidHex = 'ab'.repeat(16);
  const seed0 = new Uint8Array(32).fill(71);
  const seed1 = new Uint8Array(32).fill(72);
  const p0 = kpFromSeed(seed0);
  const p1 = kpFromSeed(seed1);
  const fee0 = proto.signFeeRecord({ sessionId: h2b(sidHex), pubkey: p0.publicKey, playerId: 0, kind: 0, amount: 60n, nonce: 1 }, (m) => signBytes(seed0, m));
  const fee1 = proto.signFeeRecord({ sessionId: h2b(sidHex), pubkey: p1.publicKey, playerId: 1, kind: 1, amount: 50n, nonce: 2 }, (m) => signBytes(seed1, m));
  const jsonG = {
    sessionIdHex: sidHex, rulesHashHex: '33'.repeat(32),
    players: [
      { pubkeyHex: b2h(p0.publicKey), feeRecordHex: b2h(fee0.bytes) },
      { pubkeyHex: b2h(p1.publicKey), feeRecordHex: b2h(fee1.bytes) },
    ],
    miners: [
      { id: 2, pubkeyHex: '22'.repeat(32) },
      { id: 0, pubkeyHex: '00'.repeat(32) },
    ],
    initialStateRootHex: '44'.repeat(32), seedHex: '55'.repeat(32),
    params: { k: 4, rewardPerEpoch: 2 }, escrowRef: 'chain-bank:' + sidHex, initialStateHex: '7b7d',
  };
  const fields = proto.assembleGenesisFields(jsonG);
  assert.equal(fields.sessionId.length, 16);
  assert.equal(fields.miners[0].id, 0);
  assert.equal(fields.miners[1].id, 2);
  assert.ok(fields.players[0].feeRecord.bytes.length === 109);
  assert.equal(b2h(proto.encodeGenesisPreimage(fields)), b2h(proto.encodeGenesisPreimage(bankMod.assembleGenesisFields(jsonG))));

  // computeProposerRewards: Map<number, number> (minerId -> epochs) input only, sorted output; array adapters live in test helpers.
  const expected = [{ minerId: 0, epochs: 1, amount: '2' }, { minerId: 2, epochs: 3, amount: '6' }];
  assert.deepEqual(proto.computeProposerRewards(new Map([[2, 3], [0, 1]]), 2n), expected);
  assert.deepEqual(proto.computeProposerRewards(new Map([[0, 1], [2, 3]]), '2'), expected);
  assert.deepEqual(proto.computeProposerRewards(new Map(), 2n), []);
  assert.deepEqual(proto.computeProposerRewards([2, 0, 2, 2], 2n), [], 'non-Map input yields empty rewards instead of polymorphic guessing');
  const fsMod = await import('node:fs');
  assert.equal(/Iterable<any>/.test(fsMod.readFileSync(new URL('../src/chain/protocol.js', import.meta.url), 'utf8')), false, 'protocol.js has no Iterable<any> JSDoc');
});
