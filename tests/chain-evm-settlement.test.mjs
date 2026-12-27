import test from 'node:test';
import assert from 'node:assert/strict';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, hexToBytes, utf8, zeroBytes, concatBytes } from '../src/chain/bytes.js';
import { encodeEndBlock, headerHash, PROTOCOL_VERSION } from '../src/chain/protocol.js';
import { merkleRootFromNodes } from '../src/chain/state.js';
import {
  SETTLEMENT_DOMAIN,
  SETTLEMENT_DOMAIN_HASH,
  SETTLEMENT_VERSION,
  SETTLEMENT_TUPLE_WORDS,
  SETTLEMENT_TUPLE_TYPE,
  SETTLE_SIGNATURE,
  EVM_FEE_CREATE,
  EVM_FEE_JOIN,
  EVM_REWARD_EPOCHS,
  keccak256,
  keccak256Hex,
  addressToBytes,
  encodeSettlement,
  settlementDigestPreimage,
  settlementDigest,
  settlementDigestHex,
  computeHeaderRoot,
  buildEvmSettlement,
} from '../src/chain/evm-settlement.js';

// Golden vectors below were cross-checked against viem's keccak256/encodeAbiParameters
// and against PummelSettlement.sol's settlementDigest() view on a local EVM.
const SID = '00112233445566778899aabbccddeeff';
const CONTRACT = '0xabcdef0123456789abcdef0123456789abcdef01';
const CHAIN_ID = 8453;

const sampleSettlement = () => ({
  sessionId: SID,
  lastEpoch: 120,
  lastBlockHash: keccak256Hex(utf8('last-block')),
  stateRoot: keccak256Hex(utf8('state-root')),
  headerRoot: keccak256Hex(utf8('header-root')),
  rewards: [10n ** 16n, 10n ** 16n, 5n * 10n ** 15n, 0n],
  prize: 2n * 10n ** 16n,
  totalFee: 15n,
  winner: 1,
  result: 0,
});

const h1 = new Uint8Array(214).map((_, i) => i & 0xff);
const h2 = new Uint8Array(214).map((_, i) => (255 - i) & 0xff);

const endBlockHex = ({
  sessionId = SID,
  lastEpoch = 120,
  lastBlockHash = sampleSettlement().lastBlockHash,
  totalFee = 15n,
  result = 0,
  outcomeCommit = false,
  winnerSeat = undefined,
  minerSigs = [],
} = {}) => bytesToHex(encodeEndBlock({
  version: PROTOCOL_VERSION,
  sessionId: hexToBytes(sessionId),
  lastEpoch,
  lastBlockHash: hexToBytes(lastBlockHash),
  rewardsRoot: zeroBytes(32),
  totalFee,
  result,
  ...(outcomeCommit ? { outcomeCommit: true, winnerSeat } : {}),
  minerSigs,
}));

// miner ids deliberately unsorted: sorted slots are 2 -> 0, 5 -> 1, 7 -> 2, 9 -> 3
const descriptor = () => ({
  sessionIdHex: SID,
  miners: [{ id: 7 }, { id: 2 }, { id: 9 }, { id: 5 }],
  params: { rewardPerEpoch: 100 },
});

const payload = (overrides = {}) => ({
  sessionIdHex: SID,
  endBlockHex: endBlockHex(),
  rewards: [
    { minerId: 7, epochs: 2, amount: '250' },
    { minerId: 2, epochs: 1, amount: '100' },
    { minerId: 7, epochs: 1, amount: '50' },
  ],
  headersHex: [bytesToHex(h1), bytesToHex(h2)],
  lastEpoch: 120,
  result: 0,
  winner: 1,
  ...overrides,
});

// ---------------------------------------------------------------------------
// keccak256
// ---------------------------------------------------------------------------

test('keccak256 official Ethereum vectors: empty, abc, domain', () => {
  assert.equal(keccak256Hex(new Uint8Array(0)),
    'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(keccak256Hex(utf8('abc')),
    '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  assert.equal(keccak256Hex(utf8(SETTLEMENT_DOMAIN)),
    '2659afdebfe8b94d7cab0f99eabb17fd6badb684dcff2cd722fad42360d7e7b5');
  assert.equal(bytesToHex(SETTLEMENT_DOMAIN_HASH), keccak256Hex(utf8(SETTLEMENT_DOMAIN)));
  assert.equal(keccak256(utf8('abc')).length, 32);
  assert.throws(() => keccak256('abc'), TypeError);
});

test('keccak256 absorbs the 136-byte rate boundary and multi-block inputs', () => {
  const at = (n, fill) => new Uint8Array(n).fill(fill);
  // Golden values from viem's keccak256 (135 -> pads collide into 0x81; 136/272 -> fresh
  // padding block; 137 -> 0x01 at byte 137, 0x80 at byte 271).
  const cases = [
    [135, 0x61, '34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446'],
    [136, 0x61, 'a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e'],
    [137, 0x61, 'd869f639c7046b4929fc92a4d988a8b22c55fbadb802c0c66ebcd484f1915f39'],
    [272, 0x62, '5033eb030ec6c7bed2a3969d11847ddf89ec685b1e0b4ec9601ddba40a3b2ebf'],
  ];
  for (const [len, fill, golden] of cases) {
    assert.equal(keccak256Hex(at(len, fill)), golden, `keccak256 of ${len} x 0x${fill.toString(16)}`);
  }
  assert.equal(new Set(cases.map(([, , g]) => g)).size, cases.length);
});

// ---------------------------------------------------------------------------
// Settlement tuple encoding + digest
// ---------------------------------------------------------------------------

test('encodeSettlement lays out the 13 static ABI words', () => {
  const enc = encodeSettlement(sampleSettlement());
  assert.equal(enc.length, 13 * 32);
  // word 0: bytes16 right-padded with zeros
  assert.equal(bytesToHex(enc.slice(0, 32)),
    '00112233445566778899aabbccddeeff00000000000000000000000000000000');
  // word 1: uint32 big-endian (120 = 0x78)
  assert.equal(bytesToHex(enc.slice(32, 64)),
    '0000000000000000000000000000000000000000000000000000000000000078');
  // word 2..4: raw bytes32
  const s = sampleSettlement();
  assert.equal(bytesToHex(enc.slice(64, 96)), s.lastBlockHash);
  assert.equal(bytesToHex(enc.slice(96, 128)), s.stateRoot);
  assert.equal(bytesToHex(enc.slice(128, 160)), s.headerRoot);
  // words 5..8: rewards uint128 big-endian
  assert.equal(bytesToHex(enc.slice(160, 192)),
    '000000000000000000000000000000000000000000000000002386f26fc10000'); // 1e16
  assert.equal(bytesToHex(enc.slice(192, 224)), bytesToHex(enc.slice(160, 192)));
  assert.equal(bytesToHex(enc.slice(224, 256)),
    '0000000000000000000000000000000000000000000000000011c37937e08000'); // 5e15
  assert.equal(bytesToHex(enc.slice(256, 288)), '00'.repeat(32));
  // word 9: prize (2e16), word 10: totalFee (15), word 11: winner (1), word 12: result (0)
  assert.equal(bytesToHex(enc.slice(288, 320)).slice(-16), '00470de4df820000');
  assert.equal(bytesToHex(enc.slice(320, 352)).slice(-16), '000000000000000f');
  assert.equal(bytesToHex(enc.slice(352, 384)).slice(-2), '01');
  assert.equal(bytesToHex(enc.slice(384, 416)).slice(-2), '00');
});

test('encodeSettlement accepts hex with 0x, Uint8Array fields and decimal strings', () => {
  const a = encodeSettlement(sampleSettlement());
  const s = sampleSettlement();
  const b = encodeSettlement({
    ...s,
    sessionId: '0x' + SID,
    lastBlockHash: '0x' + s.lastBlockHash,
    stateRoot: hexToBytes(s.stateRoot),
    headerRoot: '0x' + s.headerRoot,
    rewards: s.rewards.map((r) => r.toString()),
    prize: s.prize.toString(),
    totalFee: '15',
  });
  assert.deepEqual(a, b);
});

test('encodeSettlement rejects malformed fields', () => {
  const base = sampleSettlement();
  assert.throws(() => encodeSettlement({ ...base, rewards: [1n, 2n, 3n] }), RangeError);
  assert.throws(() => encodeSettlement({ ...base, sessionId: '0011' }), RangeError);
  assert.throws(() => encodeSettlement({ ...base, lastEpoch: 2 ** 32 }), RangeError);
  assert.throws(() => encodeSettlement({ ...base, rewards: [-1n, 0n, 0n, 0n] }), RangeError);
  assert.throws(() => encodeSettlement({ ...base, rewards: [1n << 128n, 0n, 0n, 0n] }), RangeError);
  assert.throws(() => encodeSettlement({ ...base, totalFee: 1n << 128n }), RangeError);
  assert.throws(() => encodeSettlement({ ...base, winner: 256 }), RangeError);
  assert.throws(() => encodeSettlement({ ...base, result: 1.5 }), RangeError);
  assert.throws(() => encodeSettlement({ ...base, stateRoot: 'zz' }), Error);
});

test('settlementDigest matches the on-chain golden vector (chainId 8453)', () => {
  const settlement = sampleSettlement();
  const pre = settlementDigestPreimage({ chainId: CHAIN_ID, contract: CONTRACT, settlement });
  assert.equal(pre.length, 17 * 32);
  assert.equal(SETTLEMENT_VERSION, 4);
  assert.equal(SETTLEMENT_TUPLE_WORDS, 13);
  assert.equal(pre.length, (4 + SETTLEMENT_TUPLE_WORDS) * 32);
  // word 0..3: DOMAIN | VERSION | chainId | address(this) left-padded
  assert.equal(bytesToHex(pre.slice(0, 32)), bytesToHex(SETTLEMENT_DOMAIN_HASH));
  assert.equal(bytesToHex(pre.slice(32, 64)), '00'.repeat(31) + '04');
  assert.equal(bytesToHex(pre.slice(64, 96)), BigInt(CHAIN_ID).toString(16).padStart(64, '0'));
  assert.equal(bytesToHex(pre.slice(96, 128)),
    '000000000000000000000000' + CONTRACT.slice(2));
  assert.deepEqual(pre.slice(128), encodeSettlement(settlement));

  const digest = settlementDigest({ chainId: CHAIN_ID, contract: CONTRACT, settlement });
  assert.equal(digest.length, 32);
  // Golden: viem keccak256(abi.encode(DOMAIN, 4, chainId, contract, settlement)) (v3 was 9d35c1c8...625a)
  assert.equal(bytesToHex(digest),
    'bc4c02af2a598c015af18ecfcfff9d9fc6897156ff925b10101d3a9938104d2c');
  assert.equal(settlementDigestHex({ chainId: CHAIN_ID, contract: CONTRACT, settlement }),
    'bc4c02af2a598c015af18ecfcfff9d9fc6897156ff925b10101d3a9938104d2c');
});

test('settlementDigest binds every settlement field, chainId and contract address', () => {
  const base = sampleSettlement();
  const digestOf = (settlement = base, chainId = CHAIN_ID, contract = CONTRACT) =>
    settlementDigestHex({ chainId, contract, settlement });
  const golden = digestOf();
  const variants = [
    ['sessionId', { ...base, sessionId: SID.slice(0, -1) + 'e' }],
    ['lastEpoch', { ...base, lastEpoch: 121 }],
    ['lastBlockHash', { ...base, lastBlockHash: keccak256Hex(utf8('x')) }],
    ['stateRoot', { ...base, stateRoot: keccak256Hex(utf8('y')) }],
    ['headerRoot', { ...base, headerRoot: keccak256Hex(utf8('z')) }],
    ['rewards', { ...base, rewards: [1n, 2n, 3n, 4n] }],
    ['prize', { ...base, prize: 0n }],
    ['totalFee', { ...base, totalFee: 14n }],
    ['winner', { ...base, winner: 0 }],
    ['result', { ...base, result: 2 }],
  ];
  for (const [name, s] of variants) {
    assert.notEqual(digestOf(s), golden, `${name} must change digest`);
  }
  assert.notEqual(digestOf(base, 84532), golden);
  assert.notEqual(digestOf(base, CHAIN_ID, '0x1111111111111111111111111111111111111111'), golden);
  // contract address accepts uppercase / Uint8Array
  assert.equal(digestOf(base, CHAIN_ID, CONTRACT.toUpperCase().replace('0X', '0x')), golden);
  assert.equal(digestOf(base, CHAIN_ID, hexToBytes(CONTRACT)), golden);
  assert.throws(() => settlementDigest({ chainId: CHAIN_ID, settlement: base }), TypeError);
  assert.throws(() => settlementDigest({ contract: CONTRACT, settlement: base }), TypeError);
  assert.throws(() => addressToBytes('0x1234'), TypeError);
});

// ---------------------------------------------------------------------------
// headerRoot
// ---------------------------------------------------------------------------

test('computeHeaderRoot: empty -> zero, one header -> hash, many -> Blake3 Merkle', () => {
  assert.equal(bytesToHex(computeHeaderRoot([])), '00'.repeat(32));
  assert.equal(bytesToHex(computeHeaderRoot([h1])), bytesToHex(headerHash(h1)));
  assert.equal(bytesToHex(computeHeaderRoot([h1])),
    'c39357ab006988a3d914cfa2eff3efe68bbf112b42aa2fd662e000652e4a501a');
  assert.equal(bytesToHex(computeHeaderRoot([h1, h2])),
    '57496efd292eed90b0e07fccf170814e2dd8e28c861a5c501a726e330738cdc4');
  // equals merkleRootFromNodes over headerHash leaves; hex headers accepted too
  assert.deepEqual(computeHeaderRoot([h1, h2]),
    merkleRootFromNodes([headerHash(h1), headerHash(h2)]));
  assert.deepEqual(computeHeaderRoot([bytesToHex(h1), '0x' + bytesToHex(h2)]), computeHeaderRoot([h1, h2]));
  // odd level: 3 leaves -> promote leaf 2, then hash node(node(h1,h2), h3)
  const h3 = new Uint8Array(214).fill(7);
  const node01 = blake3(concatBytes(Uint8Array.from([1]), headerHash(h1), headerHash(h2)));
  const root012 = blake3(concatBytes(Uint8Array.from([1]), node01, headerHash(h3)));
  assert.deepEqual(computeHeaderRoot([h1, h2, h3]), root012);
});

// ---------------------------------------------------------------------------
// buildEvmSettlement
// ---------------------------------------------------------------------------

test('buildEvmSettlement maps descriptor/EndBlock/payload into a Settlement tuple', () => {
  const built = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload(),
    node: { tipStateRoot: sampleSettlement().stateRoot },
    prize: 2n * 10n ** 16n,
  });
  assert.equal(built.sessionId, SID);
  assert.equal(built.lastEpoch, 120);
  assert.equal(built.lastBlockHash, sampleSettlement().lastBlockHash);
  assert.equal(built.stateRoot, sampleSettlement().stateRoot);
  assert.equal(built.headerRoot, '57496efd292eed90b0e07fccf170814e2dd8e28c861a5c501a726e330738cdc4');
  // rewards[slot]: sorted miner ids [2,5,7,9] -> slot 0:100, slot 1:0, slot 2:300, slot 3:0
  assert.deepEqual(built.rewards, [100n, 0n, 300n, 0n]);
  assert.equal(built.prize, 2n * 10n ** 16n);
  assert.equal(built.totalFee, 15n);
  assert.equal(built.winner, 1);
  assert.equal(built.result, 0);
  // tuple round-trips through encodeSettlement / settlementDigest
  assert.equal(encodeSettlement(built).length, 416);
  assert.equal(settlementDigest({ chainId: 31337, contract: CONTRACT, settlement: built }).length, 32);
  assert.equal(EVM_FEE_CREATE + EVM_FEE_JOIN, 15n);
  assert.equal(EVM_REWARD_EPOCHS, 120n);
  assert.equal(SETTLEMENT_TUPLE_TYPE,
    '(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8)');
  assert.equal(SETTLE_SIGNATURE,
    'settle(bytes16,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8),bytes[])');
});

test('buildEvmSettlement: explicit stateRoot overrides node; headerRoot of empty headers is zero', () => {
  const built = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ headersHex: [], rewards: [] }),
    node: { tipStateRoot: '11'.repeat(32) },
    stateRoot: '22'.repeat(32),
  });
  assert.equal(built.stateRoot, '22'.repeat(32));
  assert.equal(built.headerRoot, '00'.repeat(32));
  assert.deepEqual(built.rewards, [0n, 0n, 0n, 0n]);
});

test('buildEvmSettlement: legacy draw and audit-freeze force winner=255 and keep the player pool as prize', () => {
  for (const result of [1, 2]) {
    const built = buildEvmSettlement({
      descriptor: descriptor(),
      settlement: payload({ endBlockHex: endBlockHex({ result }), result, winner: 1 }),
      stateRoot: '33'.repeat(32),
      prize: 5n,
    });
    assert.equal(built.result, result);
    assert.equal(built.winner, 255);
    assert.equal(built.prize, 5n);
  }
});

test('buildEvmSettlement: legacy normal settlement accepts only winner 0/1 seats', () => {
  const hostWin = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ winner: 0 }),
    stateRoot: '44'.repeat(32),
    prize: 7n,
  });
  assert.equal(hostWin.winner, 0);
  assert.equal(hostWin.prize, 7n);

  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ winner: 2 }),
    stateRoot: '44'.repeat(32),
  }), /winner 0 or 1/);
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ winner: null }),
    stateRoot: '44'.repeat(32),
  }), /winner/);
});

test('buildEvmSettlement v4: 99B EndBlock winnerSeat drives winner; playerPool and fees are explicit', () => {
  const win = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ outcomeCommit: true, winnerSeat: 6 }), winner: undefined }),
    stateRoot: '66'.repeat(32),
    playerPool: 75n,
    expectedTotalFee: 20n,
    expectedChainTotalFee: 15n,
  });
  assert.equal(win.winner, 6);
  assert.equal(win.prize, 75n);
  assert.equal(win.totalFee, 20n);
  // explicit matching winner is accepted
  const same = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ outcomeCommit: true, winnerSeat: 6 }), winner: 6 }),
    stateRoot: '66'.repeat(32),
  });
  assert.equal(same.winner, 6);
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ outcomeCommit: true, winnerSeat: 6 }), winner: 2 }),
    stateRoot: '66'.repeat(32),
  }), /winner mismatch/);

  const draw = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ result: 2, outcomeCommit: true, winnerSeat: 255 }), result: 2, winner: 255 }),
    stateRoot: '66'.repeat(32),
    playerPool: 75n,
  });
  assert.equal(draw.winner, 255);
  assert.equal(draw.prize, 75n);

  const freeze = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ result: 1, outcomeCommit: true, winnerSeat: 255 }), result: 1, winner: 255 }),
    stateRoot: '66'.repeat(32),
    playerPool: 75n,
  });
  assert.equal(freeze.winner, 255);
  assert.equal(freeze.prize, 75n);

  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ result: 2, outcomeCommit: true, winnerSeat: 255 }), result: 2, winner: 255 }),
    stateRoot: '66'.repeat(32),
    expectedChainTotalFee: 14n,
  }), /totalFee mismatch/);

  // descriptor.playerPool / descriptor.totalFee are picked up when explicit args are absent
  const fromDescriptor = buildEvmSettlement({
    descriptor: { ...descriptor(), playerPool: 50n, totalFee: 20n },
    settlement: payload({ endBlockHex: endBlockHex({ outcomeCommit: true, winnerSeat: 3 }), winner: undefined }),
    stateRoot: '66'.repeat(32),
  });
  assert.equal(fromDescriptor.winner, 3);
  assert.equal(fromDescriptor.prize, 50n);
  assert.equal(fromDescriptor.totalFee, 20n);

  // explicit expectedTotalFee skips the decoded.totalFee == feeCreate+feeJoin legacy check
  const explicitFee = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ totalFee: 99n }) }),
    stateRoot: '66'.repeat(32),
    expectedTotalFee: 20n,
  });
  assert.equal(explicitFee.totalFee, 20n);
});

test('buildEvmSettlement rejects mismatched or overdrawing inputs', () => {
  const root = { stateRoot: '55'.repeat(32) };
  // descriptor session != payload session
  assert.throws(() => buildEvmSettlement({
    descriptor: { ...descriptor(), sessionIdHex: 'ff'.repeat(16) },
    settlement: payload(),
    ...root,
  }), /another session/);
  // EndBlock embeds another session id
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ sessionId: 'ee'.repeat(16) }) }),
    ...root,
  }), /EndBlock session mismatch/);
  // payload.lastEpoch disagrees with EndBlock
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ lastEpoch: 119 }),
    ...root,
  }), /lastEpoch/);
  // totalFee != feeCreate + feeJoin (contract BadFeeTotal)
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ totalFee: 14n }) }),
    ...root,
  }), /totalFee/);
  // reward for a miner not in descriptor.miners
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ rewards: [{ minerId: 3, epochs: 1, amount: '1' }] }),
    ...root,
  }), /unknown minerId/);
  // rewards exceed rewardBudget = rewardPerEpoch * 120 = 12000 (would Overdraw on-chain)
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ rewards: [{ minerId: 2, epochs: 121, amount: '12001' }] }),
    ...root,
  }), /rewardBudget/);
  // explicit rewardBudget override is honored
  const tight = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ rewards: [{ minerId: 2, epochs: 121, amount: '12001' }] }),
    rewardBudget: 12001n,
    ...root,
  });
  assert.deepEqual(tight.rewards, [12001n, 0n, 0n, 0n]);
  // no stateRoot source
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload(),
  }), /stateRoot/);
  // unsupported EndBlock result
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ result: 3 }) }),
    ...root,
  }), /result/);
});

test('buildEvmSettlement: rewardScale multiplies rewards, prize and the default rewardBudget', () => {
  const scale = 10n ** 12n;
  const built = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload(),
    stateRoot: '55'.repeat(32),
    prize: 3n,
    rewardScale: scale,
  });
  // slots: miner 2 -> 100, miner 7 -> 300 before scaling
  assert.deepEqual(built.rewards, [100n * scale, 0n, 300n * scale, 0n]);
  assert.equal(built.prize, 3n * scale);
  // an explicit rewardBudget is used verbatim (not scaled)
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload(),
    stateRoot: '55'.repeat(32),
    rewardBudget: 1000n, // < 400 * scale
    rewardScale: scale,
  }), /rewardBudget/);
  // draw/audit-freeze keep prize = playerPool regardless of scale
  const drawn = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: endBlockHex({ result: 2 }), result: 2 }),
    stateRoot: '55'.repeat(32),
    prize: 3n,
    rewardScale: scale,
  });
  assert.equal(drawn.prize, 3n * scale);
  assert.equal(drawn.winner, 255);
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload(),
    stateRoot: '55'.repeat(32),
    rewardScale: 0n,
  }), /rewardScale/);
  // scaled reward overflowing uint128 is rejected
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload(),
    stateRoot: '55'.repeat(32),
    rewardScale: 1n << 125n,
  }), RangeError);
});
test('buildEvmSettlement v4 pool consistency: playerPool/expectedPlayerPool/descriptor.playerPool/humanCount must agree', () => {
  const root = '55'.repeat(32);
  const p2 = () => payload({ endBlockHex: endBlockHex({ outcomeCommit: true, winnerSeat: 2 }), winner: undefined });
  const p1 = () => payload({ endBlockHex: endBlockHex({ outcomeCommit: true, winnerSeat: 1 }), winner: undefined });
  // Matching explicit playerPool and descriptor.playerPool are fine.
  const okBoth = buildEvmSettlement({
    descriptor: { ...descriptor(), playerPool: 75n },
    settlement: p2(),
    stateRoot: root,
    playerPool: 75n,
    expectedTotalFee: 20n,
  });
  assert.equal(okBoth.prize, 75n);

  // Arbitrary override over descriptor.playerPool is rejected.
  assert.throws(() => buildEvmSettlement({
    descriptor: { ...descriptor(), playerPool: 75n },
    settlement: p2(),
    stateRoot: root,
    playerPool: 50n,
  }), /playerPool/);

  // expectedPlayerPool alias is supported and cross-checked.
  const fromExpected = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: p2(),
    stateRoot: root,
    expectedPlayerPool: 40n,
  });
  assert.equal(fromExpected.prize, 40n);
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: p2(),
    stateRoot: root,
    playerPool: 40n,
    expectedPlayerPool: 41n,
  }), /playerPool/);

  // Explicit arbitrary prize must not silently contradict a known pool.
  assert.throws(() => buildEvmSettlement({
    descriptor: { ...descriptor(), playerPool: 75n },
    settlement: p2(),
    stateRoot: root,
    prize: 999n,
  }), /prize|playerPool/);
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: p2(),
    stateRoot: root,
    playerPool: 75n,
    prize: 0n,
  }), /prize|playerPool/);

  // humanCount * stakePerPlayer derivation and cross-check when both present on descriptor.
  const descHC = { ...descriptor(), humanCount: 3, stakePerPlayer: 20n };
  const fromHC = buildEvmSettlement({
    descriptor: descHC,
    settlement: p1(),
    stateRoot: root,
  });
  assert.equal(fromHC.prize, 60n);
  assert.throws(() => buildEvmSettlement({
    descriptor: descHC,
    settlement: p1(),
    stateRoot: root,
    playerPool: 50n,
  }), /playerPool/);
  assert.throws(() => buildEvmSettlement({
    descriptor: { ...descHC, playerPool: 59n },
    settlement: p1(),
    stateRoot: root,
  }), /playerPool/);
});
