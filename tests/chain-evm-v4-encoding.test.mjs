import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  FUNCTION_SIGNATURES,
  SELECTORS,
  functionSelectorHex,
  encodeOpenCalldata,
  encodeResolveFrozenCalldata,
  decodeSessionReturn,
} from '../src/chain/evm-tx.js';
import { SETTLEMENT_VERSION, keccak256Hex, buildEvmSettlement } from '../src/chain/evm-settlement.js';
import { encodeEndBlock, PROTOCOL_VERSION } from '../src/chain/protocol.js';
import { bytesToHex, hexToBytes, zeroBytes, concatBytes, utf8 } from '../src/chain/bytes.js';
import { descriptorToJson, descriptorFromJson, validateEvmDescriptor, validate } from '../src/chain/evm-descriptor.js';

const SID = '00112233445566778899aabbccddeeff';
const HASH_A = 'aa'.repeat(32);
const HASH_B = 'bb'.repeat(32);
const SEATS = [
  '0x1111111111111111111111111111111111111111',
  '0x2222222222222222222222222222222222222222',
  '0x3333333333333333333333333333333333333333',
  '0x4444444444444444444444444444444444444444',
  '0x5555555555555555555555555555555555555555',
  '0x6666666666666666666666666666666666666666',
  '0x7777777777777777777777777777777777777777',
  '0x0000000000000000000000000000000000000000',
];

function findCast() {
  const dir = join(process.env.USERPROFILE || homedir(), '.foundry', 'bin');
  for (const name of ['cast', 'cast.exe']) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

const CAST = findCast();
function castCalldata(sig, ...args) {
  return execFileSync(CAST, ['calldata', sig, ...args], { encoding: 'utf8' }).trim();
}

function u256hex(n) {
  return BigInt(n).toString(16).padStart(64, '0');
}

function encodeSessionWords(overrides = {}) {
  const w = new Array(33).fill('0'.repeat(64));
  const addr = (a) => a.replace(/^0x/i, '').toLowerCase().padStart(64, '0');
  w[0] = addr('0x' + 'a0'.repeat(20));
  for (let i = 0; i < 8; i += 1) w[1 + i] = addr(SEATS[i]);
  w[9] = u256hex(0b101n);
  w[10] = u256hex(0b1101n);
  w[11] = u256hex(30000n);
  w[12] = u256hex(10000n);
  w[13] = u256hex(20000n);
  w[14] = u256hex(10n);
  w[15] = u256hex(5n);
  w[16] = HASH_A;
  w[17] = HASH_B;
  w[18] = u256hex(1700003600n);
  w[19] = u256hex(3600n);
  w[20] = u256hex(7200n);
  w[21] = u256hex(3n);
  w[22] = u256hex(2n);
  w[23] = u256hex(1700001000n);
  w[24] = 'cd'.repeat(32);
  w[25] = u256hex(2n);
  w[26] = addr('0x' + 'b0'.repeat(20));
  w[27] = u256hex(777n);
  w[28] = u256hex(555n);
  w[29] = 'ef'.repeat(32);
  w[30] = u256hex(86400n);
  w[31] = u256hex(1700002000n);
  w[32] = u256hex(1700003000n);
  for (const [i, v] of Object.entries(overrides)) w[Number(i)] = typeof v === 'string' ? v : u256hex(v);
  return w;
}

test('v4 selectors and signatures match the Solidity ABI', () => {
  assert.equal(SETTLEMENT_VERSION, 4);
  assert.equal(FUNCTION_SIGNATURES.open,
    'open(bytes16,address[8],uint128,uint128,uint128,uint128,uint32,bytes32,bytes32)');
  assert.equal(SELECTORS.open, functionSelectorHex(FUNCTION_SIGNATURES.open));
  assert.equal(SELECTORS.open, '0xf7ea76e5');
  assert.equal(FUNCTION_SIGNATURES.resolveFrozen, 'resolveFrozen(bytes16,uint128[4],uint8)');
  assert.equal(SELECTORS.resolveFrozen, functionSelectorHex('resolveFrozen(bytes16,uint128[4],uint8)'));
  assert.equal(SELECTORS.resolveFrozen, '0x42257701');
});

test('encodeOpenCalldata encodes 16 static words (516 bytes) and matches cast calldata', () => {
  const params = {
    sid: SID,
    seatWallets: SEATS,
    rewardBudget: 30000n,
    stakePerPlayer: 10000n,
    feeCreate: 10n,
    feeJoin: 5n,
    deadline: 1700003600,
    rulesHash: HASH_A,
    genesisHash: HASH_B,
  };
  const cd = encodeOpenCalldata(params);
  assert.equal(cd.length, 516);
  assert.equal(bytesToHex(cd.slice(0, 4)), SELECTORS.open.slice(2));
  const word = (i) => bytesToHex(cd.slice(4 + i * 32, 4 + (i + 1) * 32));
  assert.equal(word(0), SID + '0'.repeat(32));
  for (let i = 0; i < 8; i += 1) {
    assert.equal(word(1 + i), SEATS[i].slice(2).padStart(64, '0'));
  }
  assert.equal(word(9), u256hex(30000n));
  assert.equal(word(10), u256hex(10000n));
  assert.equal(word(11), u256hex(10n));
  assert.equal(word(12), u256hex(5n));
  assert.equal(word(13), u256hex(1700003600n));
  assert.equal(word(14), HASH_A);
  assert.equal(word(15), HASH_B);
  assert.throws(() => encodeOpenCalldata({ ...params, seatWallets: SEATS.slice(0, 7) }), RangeError);
  assert.throws(() => encodeOpenCalldata({ ...params, seatWallets: [...SEATS.slice(0, 7), 'nope'] }), TypeError);

  if (CAST) {
    const expected = castCalldata(
      FUNCTION_SIGNATURES.open,
      '0x' + SID,
      '[' + SEATS.join(',') + ']',
      '30000', '10000', '10', '5', '1700003600',
      '0x' + HASH_A, '0x' + HASH_B,
    );
    assert.equal('0x' + bytesToHex(cd), expected);
  }
});

test('encodeResolveFrozenCalldata encodes 6 static words (196 bytes), default winner 255', () => {
  const cd = encodeResolveFrozenCalldata({ sid: SID, rewards: [80n, 40n, 40n, 20n], winner: 1 });
  assert.equal(cd.length, 196);
  assert.equal(bytesToHex(cd.slice(0, 4)), SELECTORS.resolveFrozen.slice(2));
  const word = (i) => bytesToHex(cd.slice(4 + i * 32, 4 + (i + 1) * 32));
  assert.equal(word(0), SID + '0'.repeat(32));
  assert.equal(word(1), u256hex(80n));
  assert.equal(word(5), u256hex(1n));
  const defaults = encodeResolveFrozenCalldata({ sid: SID, rewards: [1n, 2n, 3n, 4n] });
  assert.equal(bytesToHex(defaults.slice(4 + 5 * 32, 4 + 6 * 32)), '0'.repeat(62) + 'ff');
  assert.equal(defaults.length, 196);
  assert.throws(() => encodeResolveFrozenCalldata({ sid: SID, rewards: [1n, 2n, 3n] }), RangeError);
  assert.throws(() => encodeResolveFrozenCalldata({ sid: SID, rewards: [0n, 0n, 0n, 0n], winner: 256 }), RangeError);

  if (CAST) {
    const expected = castCalldata(
      FUNCTION_SIGNATURES.resolveFrozen,
      '0x' + SID,
      '[80,40,40,20]',
      '1',
    );
    assert.equal('0x' + bytesToHex(cd), expected);
  }
});

test('decodeSessionReturn decodes the 33-word Session tuple with exact field types', () => {
  const words = encodeSessionWords();
  const raw = hexToBytes(words.join(''));
  assert.equal(raw.length, 1056);
  const s = decodeSessionReturn('0x' + bytesToHex(raw));
  assert.equal(s.host, '0x' + 'a0'.repeat(20));
  assert.deepEqual(s.seatWallets, SEATS);
  assert.equal(s.joinedMask, 0b101n);
  assert.equal(typeof s.joinedMask, 'bigint');
  assert.equal(s.nonzeroMask, 0b1101n);
  assert.equal(s.rewardBudget, 30000n);
  assert.equal(s.stakePerPlayer, 10000n);
  assert.equal(s.playerPool, 20000n);
  assert.equal(s.feeCreate, 10n);
  assert.equal(s.feeJoin, 5n);
  assert.equal(s.rulesHash, '0x' + HASH_A);
  assert.equal(s.genesisHash, '0x' + HASH_B);
  assert.equal(s.deadline, 1700003600);
  assert.equal(s.challengeWindowSnap, 3600);
  assert.equal(s.settleGraceSnap, 7200);
  assert.equal(s.valEpoch, 3);
  assert.equal(s.state, 2);
  assert.equal(s.pendingAt, 1700001000);
  assert.equal(s.pendingDigest, '0x' + 'cd'.repeat(32));
  assert.equal(s.pendingValidSigs, 2);
  assert.equal(s.challenger, '0x' + 'b0'.repeat(20));
  assert.equal(s.bond, 777n);
  assert.equal(typeof s.bond, 'bigint');
  assert.equal(s.challengeBondSnap, 555n);
  assert.equal(typeof s.challengeBondSnap, 'bigint');
  assert.equal(s.evidenceHash, '0x' + 'ef'.repeat(32));
  assert.equal(s.disputeTimeoutSnap, 86400);
  assert.equal(s.disputedAt, 1700002000);
  assert.equal(s.frozenAt, 1700003000);
  const numberFields = ['deadline', 'challengeWindowSnap', 'settleGraceSnap', 'valEpoch', 'state',
    'pendingAt', 'pendingValidSigs', 'disputeTimeoutSnap', 'disputedAt', 'frozenAt'];
  for (const f of numberFields) assert.equal(typeof s[f], 'number', `${f} must be Number`);
  const bigintFields = ['joinedMask', 'nonzeroMask', 'rewardBudget', 'stakePerPlayer', 'playerPool',
    'feeCreate', 'feeJoin', 'bond', 'challengeBondSnap'];
  for (const f of bigintFields) assert.equal(typeof s[f], 'bigint', `${f} must be BigInt`);

  // outer-offset ABI form: leading word 32 + 1056 bytes
  const offset = new Uint8Array(32);
  offset[31] = 32;
  const wrapped = concatBytes(offset, raw);
  assert.equal(wrapped.length, 1088);
  assert.deepEqual(decodeSessionReturn(wrapped), s);

  // bad lengths / bad offset
  assert.throws(() => decodeSessionReturn(raw.slice(0, 1055)), RangeError);
  assert.throws(() => decodeSessionReturn(new Uint8Array(1088)), RangeError);
  assert.throws(() => decodeSessionReturn(raw.slice(0, 1055)), RangeError);
  assert.throws(() => decodeSessionReturn(123), TypeError);
});

function legacyEndBlockHex({ result = 0, totalFee = 15n } = {}) {
  return bytesToHex(encodeEndBlock({
    version: PROTOCOL_VERSION,
    sessionId: hexToBytes(SID),
    lastEpoch: 120,
    lastBlockHash: hexToBytes(keccak256Hex(utf8('lb'))),
    rewardsRoot: zeroBytes(32),
    totalFee,
    result,
    minerSigs: [],
  }));
}

function v4EndBlockHex({ result = 0, winnerSeat = 0 } = {}) {
  return bytesToHex(encodeEndBlock({
    version: PROTOCOL_VERSION,
    sessionId: hexToBytes(SID),
    lastEpoch: 120,
    lastBlockHash: hexToBytes(keccak256Hex(utf8('lb'))),
    rewardsRoot: zeroBytes(32),
    totalFee: 15n,
    result,
    outcomeCommit: true,
    winnerSeat,
    minerSigs: [],
  }));
}

const descriptor = () => ({ sessionIdHex: SID, miners: [{ id: 2 }], params: { rewardPerEpoch: 100 } });
const payload = (overrides = {}) => ({
  sessionIdHex: SID,
  endBlockHex: v4EndBlockHex({ result: 0, winnerSeat: 6 }),
  rewards: [],
  headersHex: [],
  lastEpoch: 120,
  result: 0,
  ...overrides,
});

test('buildEvmSettlement v4 reads winnerSeat from 99B EndBlocks and uses explicit pool/fee', () => {
  const built = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload(),
    stateRoot: '11'.repeat(32),
    playerPool: 75n,
    expectedTotalFee: 20n,
  });
  assert.equal(built.winner, 6);
  assert.equal(built.prize, 75n);
  assert.equal(built.totalFee, 20n);
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ winner: 2 }),
    stateRoot: '11'.repeat(32),
  }), /winner mismatch/);

  const drawn = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: v4EndBlockHex({ result: 2, winnerSeat: 255 }), result: 2 }),
    stateRoot: '11'.repeat(32),
    playerPool: 75n,
  });
  assert.equal(drawn.winner, 255);
  assert.equal(drawn.prize, 75n);
});

test('buildEvmSettlement v4: legacy 95B EndBlock uses 0/1 seats and 255 for non-normal', () => {
  const ok = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: legacyEndBlockHex({ result: 0 }), winner: 1 }),
    stateRoot: '22'.repeat(32),
  });
  assert.equal(ok.winner, 1);
  assert.throws(() => buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: legacyEndBlockHex({ result: 0 }), winner: 2 }),
    stateRoot: '22'.repeat(32),
  }), /winner 0 or 1/);
  const drawn = buildEvmSettlement({
    descriptor: descriptor(),
    settlement: payload({ endBlockHex: legacyEndBlockHex({ result: 2 }), result: 2, winner: 1 }),
    stateRoot: '22'.repeat(32),
    prize: 9n,
  });
  assert.equal(drawn.winner, 255);
  assert.equal(drawn.prize, 9n);
});

test('descriptorToJson/descriptorFromJson round-trip optional v4 fields without changing legacy shape', () => {
  const base = {
    sessionIdHex: SID,
    rulesHash: HASH_A,
    genesisHashHex: HASH_B,
    params: { rewardPerEpoch: 100 },
    players: [{ id: 0, peerId: 'p0' }],
    miners: [{ id: 2, peerId: 'm2', settleAddress: SEATS[0] }],
  };
  const legacy = descriptorToJson(base);
  assert.equal(legacy.version, 1);
  assert.equal('seatWallets' in legacy, false);
  assert.deepEqual(descriptorFromJson(legacy).players, base.players);
  assert.equal('playerPool' in descriptorFromJson(legacy), false);

  const SEATS2 = [SEATS[0], SEATS[1], ...new Array(6).fill('0x' + '00'.repeat(20))];
  const v4 = descriptorToJson({
    ...base,
    seatWallets: SEATS2,
    stakePerPlayer: 10000n,
    playerPool: 20000n,
    totalFee: 15n,
    feeCreate: 10n,
    feeJoin: 5n,
    rewardBudget: 30000n,
  });
  assert.equal(v4.version, 4);
  assert.equal(v4.humanCount, 2);
  assert.equal(v4.nonzeroMask, 3);
  assert.deepEqual(v4.seatWallets, SEATS2);
  assert.equal(v4.stakePerPlayer, '10000');
  assert.equal(v4.playerPool, '20000');
  assert.equal(v4.totalFee, '15');
  assert.equal(v4.feeCreate, '10');
  assert.equal(v4.feeJoin, '5');
  assert.equal(v4.rewardBudget, '30000');
  const back = descriptorFromJson(JSON.parse(JSON.stringify(v4)));
  assert.deepEqual(back.seatWallets, SEATS2);
  assert.equal(back.humanCount, 2);
  assert.equal(back.playerPool, 20000n);
  assert.equal(back.stakePerPlayer, 10000n);
  assert.equal(back.totalFee, 15n);
  assert.throws(() => descriptorToJson({ ...base, seatWallets: SEATS.slice(0, 2) }), RangeError);
  assert.throws(() => descriptorFromJson({ ...legacy, playerPool: 'abc' }), RangeError);
});

test('evm-descriptor v4 schema: version, validate invariants, uint128 bounds and humanCount/nonzeroMask checks', () => {
  const ZERO = '0x' + '00'.repeat(20);
  const SEATS2 = [SEATS[0], SEATS[1], ZERO, ZERO, ZERO, ZERO, ZERO, ZERO];
  const validJson = {
    version: 4,
    sessionIdHex: SID,
    rulesHash: HASH_A,
    genesisHashHex: HASH_B,
    rewardPerEpoch: 100,
    miners: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }],
    seatWallets: SEATS2,
    humanCount: 2,
    nonzeroMask: 3,
    stakePerPlayer: '10000',
    playerPool: '20000',
    totalFee: '15',
    feeCreate: '10',
    feeJoin: '5',
    rewardBudget: '30000',
  };
  assert.equal(typeof validateEvmDescriptor, 'function');
  assert.equal(typeof validate, 'function');
  const v = validateEvmDescriptor(validJson);
  assert.equal(v.humanCount, 2);
  assert.equal(validate(validJson).humanCount, 2);
  const fromJson = descriptorFromJson(validJson);
  assert.equal(fromJson.humanCount, 2);
  assert.equal(fromJson.playerPool, 20000n);

  // Also accepts version 1 JSON carrying consistent v4 fields (pre-fix descriptor files), still validating them.
  const legacyTagged = descriptorFromJson({ ...validJson, version: 1 });
  assert.equal(legacyTagged.playerPool, 20000n);

  // Invalid version rejected.
  assert.throws(() => descriptorFromJson({ ...validJson, version: 3 }), RangeError);
  assert.throws(() => descriptorFromJson({ ...validJson, version: 5 }), RangeError);

  // seatWallets non-zero distinct & humanCount 1..8 matching nonzero count & nonzeroMask bitmask.
  assert.throws(() => validateEvmDescriptor({ ...validJson, seatWallets: [SEATS[0], SEATS[0], ...new Array(6).fill(ZERO)] }), RangeError);
  assert.throws(() => validateEvmDescriptor({ ...validJson, humanCount: 0 }), RangeError);
  assert.throws(() => validateEvmDescriptor({ ...validJson, humanCount: 3 }), RangeError);
  assert.throws(() => validateEvmDescriptor({ ...validJson, humanCount: 9 }), RangeError);
  assert.throws(() => validateEvmDescriptor({ ...validJson, nonzeroMask: 5 }), RangeError);
  assert.throws(() => validateEvmDescriptor({ ...validJson, humanCount: '2.5' }), RangeError);

  // Pool and fee formulas must hold; amounts must be non-negative uint128.
  assert.throws(() => validateEvmDescriptor({ ...validJson, playerPool: '19999' }), RangeError);
  assert.throws(() => validateEvmDescriptor({ ...validJson, totalFee: '20' }), RangeError);
  assert.throws(() => validateEvmDescriptor({ ...validJson, stakePerPlayer: '-1' }), RangeError);
  const OVER_U128 = (1n << 128n).toString();
  assert.throws(() => validateEvmDescriptor({ ...validJson, stakePerPlayer: OVER_U128, playerPool: (2n << 128n).toString() }), RangeError);
  assert.throws(() => descriptorToJson({ ...baseForV4(), playerPool: OVER_U128 }), RangeError);
  assert.throws(() => descriptorFromJson({ ...validJson, feeJoin: OVER_U128 }), RangeError);

  // Missing required v4 core amounts rejected by strict validate.
  assert.throws(() => validateEvmDescriptor({ ...validJson, stakePerPlayer: undefined }), RangeError);

  function baseForV4() {
    return {
      sessionIdHex: SID, rulesHash: HASH_A, genesisHashHex: HASH_B, params: { rewardPerEpoch: 100 },
      seatWallets: SEATS2, stakePerPlayer: 10000n, feeCreate: 10n, feeJoin: 5n,
    };
  }
  // descriptorToJson derives omitted playerPool/totalFee from formula, but rejects explicit mismatches.
  const derived = descriptorToJson(baseForV4());
  assert.equal(derived.version, 4);
  assert.equal(derived.playerPool, '20000');
  assert.equal(derived.totalFee, '15');
  assert.throws(() => descriptorToJson({ ...baseForV4(), playerPool: '19999' }), RangeError);
  assert.throws(() => descriptorToJson({ ...baseForV4(), totalFee: '999' }), RangeError);
});