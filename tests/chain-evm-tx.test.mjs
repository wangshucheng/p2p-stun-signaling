import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FUNCTION_SIGNATURES,
  SELECTORS,
  functionSelector,
  functionSelectorHex,
  encodeOpenCalldata,
  encodeJoinCalldata,
  encodeSettleCalldata,
  encodeChallengeCalldata,
  encodeMintPointsCalldata,
  encodePointsCalldata,
  encodeTotalMintedCalldata,
  encodeExpireCalldata,
  encodeWithdrawCalldata,
  encodeResolveDisputeCalldata,
  encodeResolveFrozenCalldata,
  encodeSetValidatorsCalldata,
  encodeSetTreasuryCalldata,
  encodeSetArbiterCalldata,
  encodeSetChallengeConfigCalldata,
  encodeSetSettleGraceCalldata,
  encodeEscrowOfCalldata,
  encodeGetSessionCalldata,
  encodeCreditCalldata,
  encodeValEpochCalldata,
  encodeValidatorsCalldata,
  encodeOwnerCalldata,
  encodeTreasuryCalldata,
  encodeArbiterCalldata,
  encodeChallengeWindowCalldata,
  encodeChallengeBondCalldata,
  encodeSettleGraceCalldata,
  encodeTransferOwnershipCalldata,
  encodeAcceptOwnershipCalldata,
  encodeSetDisputeTimeoutCalldata,
  encodeExpireFrozenCalldata,
  encodeExpireDisputedCalldata,
  encodePendingOwnerCalldata,
  encodeDisputeTimeoutCalldata,
  encodeMinDisputeTimeoutCalldata,
  encodeSettlementDeployData,
  computeCreateAddress,
  rlpEncode,
  signEip1559Tx,
} from '../src/chain/evm-tx.js';
import { encodeSettlement, keccak256Hex } from '../src/chain/evm-settlement.js';
import { addressFromPrivateKey, recoverAddress } from '../src/chain/secp256k1.js';
import { bytesToHex, hexToBytes, utf8 } from '../src/chain/bytes.js';

// Golden selectors / calldata layouts and the EIP-1559 raw tx below were cross-checked
// against viem (encodeFunctionData / signTransaction) — byte-identical.
const SID = '00112233445566778899aabbccddeeff';
const CONTRACT = '0xabcdef0123456789abcdef0123456789abcdef01';
const SAMPLE_SETTLEMENT = {
  sessionId: SID,
  lastEpoch: 7,
  lastBlockHash: keccak256Hex(utf8('lb')),
  stateRoot: keccak256Hex(utf8('sr')),
  headerRoot: keccak256Hex(utf8('hr')),
  rewards: [100n, 200n, 300n, 400n],
  prize: 500n,
  totalFee: 15n,
  winner: 1,
  result: 0,
};
const SIG_A = '0x' + 'aa'.repeat(65);
const SIG_B = '0x' + 'bb'.repeat(65);
const SIG_C = '0x' + 'cc'.repeat(65);

const selector = (calldata) => '0x' + bytesToHex(calldata.slice(0, 4));
const word = (calldata, index) => bytesToHex(calldata.slice(4 + index * 32, 4 + (index + 1) * 32));
const padLeft = (hex, width = 64) => hex.padStart(width, '0');
const awordHex = (a) => a.replace(/^0x/i, '').toLowerCase().padStart(64, '0');

// ---------------------------------------------------------------------------
// selectors
// ---------------------------------------------------------------------------

test('function selectors match the PummelSettlement ABI (viem cross-checked)', () => {
  assert.equal(functionSelectorHex('transfer(address,uint256)'), '0xa9059cbb');
  assert.equal(SELECTORS.open, '0xf7ea76e5');
  assert.equal(SELECTORS.join, '0x95a49b8d');
  assert.equal(SELECTORS.settle, '0xfa3896bf');
  assert.equal(SELECTORS.challenge, '0x76d2fdcf');
  assert.equal(SELECTORS.expire, '0x9e70450d');
  assert.equal(SELECTORS.withdraw, '0x3ccfd60b');
  assert.equal(SELECTORS.setValidators, '0x58ceba76');
  assert.equal(SELECTORS.setChallengeConfig, '0x9bb844b4');
  assert.equal(SELECTORS.setSettleGrace, '0x7381164e');
  assert.equal(SELECTORS.escrowOf, '0x88951c34');
  assert.equal(SELECTORS.getSession, '0x27789ccc');
  assert.equal(SELECTORS.credit, '0xd5d44d80');
  assert.equal(SELECTORS.valEpoch, '0x6f537ce2');
  assert.equal(SELECTORS.validators, '0x59eee25e');
  // points-escrow additions (owner faucet + views); mutability changed but selectors are unchanged for existing fns
  assert.equal(SELECTORS.mintPoints, '0x72d1dc94');
  assert.equal(SELECTORS.points, '0x358b8166');
  assert.equal(SELECTORS.totalMinted, '0xa2309ff8');
  assert.equal(FUNCTION_SIGNATURES.mintPoints, 'mintPoints(address,uint256)');
  assert.equal(FUNCTION_SIGNATURES.points, 'points(address)');
  assert.equal(FUNCTION_SIGNATURES.totalMinted, 'totalMinted()');
  assert.deepEqual(functionSelector('withdraw()'), hexToBytes('0x3ccfd60b'));
  assert.equal(FUNCTION_SIGNATURES.settle,
    'settle(bytes16,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8),bytes[])');
});

// ---------------------------------------------------------------------------
// open / join
// ---------------------------------------------------------------------------

test('encodeOpenCalldata lays out 16 static head words (multi-seat v4)', () => {
  const rulesHash = '0x' + 'aa'.repeat(32);
  const genesisHash = 'bb'.repeat(32);
  const seats = [
    '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01',
    '0x1111111111111111111111111111111111111111',
    '0x2222222222222222222222222222222222222222',
    '0x3333333333333333333333333333333333333333',
    '0x4444444444444444444444444444444444444444',
    '0x5555555555555555555555555555555555555555',
    '0x6666666666666666666666666666666666666666',
    '0x0000000000000000000000000000000000000000',
  ];
  const cd = encodeOpenCalldata({
    sid: SID, seatWallets: seats, rulesHash, genesisHash,
    deadline: 1700003600, rewardBudget: 30000n, stakePerPlayer: 10000n, feeCreate: 10n, feeJoin: 5n,
  });
  assert.equal(cd.length, 4 + 16 * 32);
  assert.equal(cd.length, 516);
  assert.equal(selector(cd), SELECTORS.open);
  assert.equal(word(cd, 0), SID + '0'.repeat(32)); // bytes16 right-padded
  for (let i = 0; i < 8; i += 1) {
    assert.equal(word(cd, 1 + i), awordHex(seats[i]), `seatWallets[${i}]`);
  }
  assert.equal(word(cd, 9), padLeft((30000n).toString(16)));
  assert.equal(word(cd, 10), padLeft((10000n).toString(16)));
  assert.equal(word(cd, 11), padLeft((10n).toString(16)));
  assert.equal(word(cd, 12), padLeft((5n).toString(16)));
  assert.equal(word(cd, 13), padLeft((1700003600n).toString(16)));
  assert.equal(word(cd, 14), 'aa'.repeat(32));
  assert.equal(word(cd, 15), 'bb'.repeat(32));
  // numeric strings accepted
  const cd2 = encodeOpenCalldata({
    sid: '0x' + SID, seatWallets: seats, rulesHash, genesisHash, deadline: '1700003600',
    rewardBudget: '30000', stakePerPlayer: '10000', feeCreate: '10', feeJoin: '5',
  });
  assert.deepEqual(cd, cd2);
  // stakePerPlayer defaults to 0 only when omitted? encoder requires explicit via toUint; test zero
  const cd3 = encodeOpenCalldata({
    sid: SID, seatWallets: seats, rulesHash, genesisHash, deadline: 1,
    rewardBudget: 1n, stakePerPlayer: 0n, feeCreate: 0n, feeJoin: 0n,
  });
  assert.equal(word(cd3, 10), '0'.repeat(64));
  // validation
  assert.throws(() => encodeOpenCalldata({
    sid: SID, seatWallets: seats.slice(0, 2), rulesHash, genesisHash, deadline: 1,
    rewardBudget: 1n, stakePerPlayer: 0n, feeCreate: 0n, feeJoin: 0n,
  }), RangeError);
  assert.throws(() => encodeOpenCalldata({
    sid: '0011', seatWallets: seats, rulesHash, genesisHash, deadline: 1,
    rewardBudget: 1n, stakePerPlayer: 0n, feeCreate: 0n, feeJoin: 0n,
  }), RangeError);
  assert.throws(() => encodeOpenCalldata({
    sid: SID, seatWallets: seats, rulesHash, genesisHash, deadline: 2 ** 32,
    rewardBudget: 1n, stakePerPlayer: 0n, feeCreate: 0n, feeJoin: 0n,
  }), RangeError);
  assert.throws(() => encodeOpenCalldata({
    sid: SID, seatWallets: seats, rulesHash, genesisHash, deadline: 1,
    rewardBudget: 1n, stakePerPlayer: 1n << 128n, feeCreate: 0n, feeJoin: 0n,
  }), RangeError);
  assert.throws(() => encodeOpenCalldata({
    sid: SID, seatWallets: seats, rulesHash: '0x1234', genesisHash, deadline: 1,
    rewardBudget: 1n, stakePerPlayer: 0n, feeCreate: 0n, feeJoin: 0n,
  }), RangeError);
  assert.throws(() => encodeOpenCalldata({
    sid: SID, seatWallets: seats.map((a, i) => (i === 3 ? '0x1234' : a)), rulesHash, genesisHash, deadline: 1,
    rewardBudget: 1n, stakePerPlayer: 0n, feeCreate: 0n, feeJoin: 0n,
  }), TypeError);
});

test('encodeJoinCalldata is selector + right-padded sid', () => {
  const cd = encodeJoinCalldata({ sid: SID });
  assert.equal(cd.length, 36);
  assert.equal(selector(cd), SELECTORS.join);
  assert.equal(word(cd, 0), SID + '0'.repeat(32));
});

// ---------------------------------------------------------------------------
// settle (static tuple inline + dynamic bytes[] sigs)
// ---------------------------------------------------------------------------

test('encodeSettleCalldata: Settlement tuple inline, sigs offset after head, empty sigs array', () => {
  const cd = encodeSettleCalldata({ sid: SID, settlement: SAMPLE_SETTLEMENT, sigs: [] });
  assert.equal(cd.length, 4 + 16 * 32); // selector | sid | 13 tuple words | offset | len=0
  assert.equal(selector(cd), SELECTORS.settle);
  assert.equal(word(cd, 0), SID + '0'.repeat(32));
  // tuple inline: words 1..13 == encodeSettlement
  const tupleHex = bytesToHex(encodeSettlement(SAMPLE_SETTLEMENT));
  assert.equal(bytesToHex(cd.slice(4 + 32, 4 + 32 + 416)), tupleHex);
  assert.equal(word(cd, 14), padLeft((64n + 416n).toString(16))); // offset(sigs) = 0x1e0
  assert.equal(word(cd, 15), '0'.repeat(64)); // empty array length
});

test('encodeSettleCalldata: bytes[] head offsets and padded 65-byte elements', () => {
  const cd = encodeSettleCalldata({ sid: '0x' + SID, settlement: SAMPLE_SETTLEMENT, sigs: [SIG_A, SIG_B, SIG_C] });
  assert.equal(cd.length, 4 + 31 * 32); // 996 bytes, same as viem
  let o = 4 + 15 * 32; // start of sigs encoding
  assert.equal(bytesToHex(cd.slice(o, o + 32)), padLeft((3n).toString(16)));
  o += 32;
  const offsets = [0x60n, 0xe0n, 0x160n];
  for (const off of offsets) {
    assert.equal(bytesToHex(cd.slice(o, o + 32)), padLeft(off.toString(16)));
    o += 32;
  }
  // element 0: len 0x41, 65 bytes data, 31 bytes padding
  assert.equal(bytesToHex(cd.slice(o, o + 32)), padLeft((0x41n).toString(16)));
  assert.equal(bytesToHex(cd.slice(o + 32, o + 32 + 65)), 'aa'.repeat(65));
  assert.equal(bytesToHex(cd.slice(o + 32 + 65, o + 32 + 96)), '00'.repeat(31));
  // spacing between elements: 0xe0 - 0x60 = 0x80 = 32(len) + 96(padded data)
  assert.equal(offsets[1] - offsets[0], 128n);

  assert.throws(() => encodeSettleCalldata({ sid: SID, settlement: SAMPLE_SETTLEMENT, sigs: ['0x' + 'aa'.repeat(64)] }), RangeError);
  assert.throws(() => encodeSettleCalldata({ sid: SID, settlement: SAMPLE_SETTLEMENT, sigs: 'not-an-array' }), TypeError);
  assert.throws(() => encodeSettleCalldata({ sid: SID, settlement: { ...SAMPLE_SETTLEMENT, rewards: [1n] }, sigs: [] }), RangeError);
});

// ---------------------------------------------------------------------------
// other entry points + views
// ---------------------------------------------------------------------------

test('challenge / expire / withdraw / admin calldata', () => {
  const evidence = '0x' + 'ee'.repeat(32);
  const ch = encodeChallengeCalldata({ sid: SID, evidenceHash: evidence });
  assert.equal(ch.length, 68);
  assert.equal(selector(ch), SELECTORS.challenge);
  assert.equal(word(ch, 0), SID + '0'.repeat(32));
  assert.equal(word(ch, 1), 'ee'.repeat(32));

  const ex = encodeExpireCalldata({ sid: SID });
  assert.equal(ex.length, 36);
  assert.equal(selector(ex), SELECTORS.expire);

  const wd = encodeWithdrawCalldata();
  assert.equal(wd.length, 4);
  assert.equal(bytesToHex(wd), '3ccfd60b');

  const vals = ['0x' + '01'.repeat(20), '0x' + '02'.repeat(20), '0x' + '03'.repeat(20), '0x' + '04'.repeat(20)];
  const sv = encodeSetValidatorsCalldata(vals);
  assert.equal(sv.length, 4 + 4 * 32);
  assert.equal(selector(sv), SELECTORS.setValidators);
  for (let i = 0; i < 4; i += 1) assert.equal(word(sv, i), '000000000000000000000000' + vals[i].slice(2));
  assert.throws(() => encodeSetValidatorsCalldata(vals.slice(0, 3)), RangeError);

  const cc = encodeSetChallengeConfigCalldata(3600, 10n ** 16n);
  assert.equal(cc.length, 68);
  assert.equal(selector(cc), SELECTORS.setChallengeConfig);
  assert.equal(word(cc, 0), padLeft((3600n).toString(16)));
  assert.equal(word(cc, 1), padLeft((10n ** 16n).toString(16)));

  const sg = encodeSetSettleGraceCalldata(60);
  assert.equal(sg.length, 36);
  assert.equal(selector(sg), SELECTORS.setSettleGrace);
  assert.equal(word(sg, 0), padLeft((60n).toString(16)));

  // mint-points (owner demo faucet): selector + address word + amount word, numeric strings accepted
  const mpAddr = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
  const mp = encodeMintPointsCalldata(mpAddr, 123456n);
  assert.equal(mp.length, 68);
  assert.equal(selector(mp), SELECTORS.mintPoints);
  assert.equal(word(mp, 0), '000000000000000000000000' + mpAddr.slice(2).toLowerCase());
  assert.equal(word(mp, 1), padLeft((123456n).toString(16)));
  assert.deepEqual(encodeMintPointsCalldata(mpAddr, '123456'), mp);
  assert.throws(() => encodeMintPointsCalldata('0x1234', 1n), TypeError);
  assert.throws(() => encodeMintPointsCalldata(mpAddr, -1n), RangeError);
  assert.throws(() => encodeMintPointsCalldata(mpAddr, 1n << 256n), RangeError);
});

test('view calldata encoders', () => {
  const eo = encodeEscrowOfCalldata({ sid: SID });
  assert.equal(selector(eo), SELECTORS.escrowOf);
  assert.equal(word(eo, 0), SID + '0'.repeat(32));
  assert.equal(eo.length, 36);
  const gs = encodeGetSessionCalldata({ sid: SID });
  assert.equal(selector(gs), SELECTORS.getSession);
  assert.equal(word(gs, 0), SID + '0'.repeat(32));

  const cr = encodeCreditCalldata('0x' + 'ab'.repeat(20));
  assert.equal(cr.length, 36);
  assert.equal(selector(cr), SELECTORS.credit);
  assert.equal(word(cr, 0), '000000000000000000000000' + 'ab'.repeat(20));

  const ve = encodeValEpochCalldata();
  assert.equal(bytesToHex(ve), '6f537ce2');

  const va = encodeValidatorsCalldata(1, 2);
  assert.equal(va.length, 68);
  assert.equal(selector(va), SELECTORS.validators);
  assert.equal(word(va, 0), padLeft((1n).toString(16)));
  assert.equal(word(va, 1), padLeft((2n).toString(16)));
  assert.throws(() => encodeValidatorsCalldata(65536, 0), RangeError);

  // governance / arbiter views: exact 4-byte selectors (viem encodeFunctionData cross-checked)
  assert.equal(bytesToHex(encodeOwnerCalldata()), '8da5cb5b');
  assert.equal(bytesToHex(encodeTreasuryCalldata()), '61d027b3');
  assert.equal(bytesToHex(encodeArbiterCalldata()), 'fe25e00a');
  assert.equal(bytesToHex(encodeChallengeWindowCalldata()), '861a1412');
  assert.equal(bytesToHex(encodeChallengeBondCalldata()), '52305151');
  assert.equal(bytesToHex(encodeSettleGraceCalldata()), '12ae6491');

  // points-escrow views: points(address) and totalMinted()
  const pts = encodePointsCalldata('0x' + 'cd'.repeat(20));
  assert.equal(pts.length, 36);
  assert.equal(selector(pts), SELECTORS.points);
  assert.equal(bytesToHex(pts), '358b8166' + '000000000000000000000000' + 'cd'.repeat(20));
  assert.equal(bytesToHex(encodeTotalMintedCalldata()), 'a2309ff8');
  assert.throws(() => encodePointsCalldata('0x12'), TypeError);
});

// ---------------------------------------------------------------------------
// arbiter (resolveDispute / resolveFrozen) + governance admin
// ---------------------------------------------------------------------------

test('resolveDispute: selector + sid + bool + inline Settlement tuple (viem byte-identical)', () => {
  assert.equal(SELECTORS.resolveDispute, '0x18a85483');
  assert.equal(SELECTORS.resolveFrozen, '0x42257701');
  assert.equal(SELECTORS.setTreasury, '0xf0f44260');
  assert.equal(SELECTORS.setArbiter, '0x1c9c088a');
  assert.equal(FUNCTION_SIGNATURES.resolveDispute,
    'resolveDispute(bytes16,bool,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8))');
  assert.equal(FUNCTION_SIGNATURES.resolveFrozen, 'resolveFrozen(bytes16,uint128[4],uint8)');

  const tupleHex = bytesToHex(encodeSettlement(SAMPLE_SETTLEMENT));
  const yes = encodeResolveDisputeCalldata({ sid: SID, uphold: true, settlement: SAMPLE_SETTLEMENT });
  assert.equal(yes.length, 4 + 15 * 32); // selector | sid | bool | 13 tuple words = 484 bytes
  assert.equal(selector(yes), SELECTORS.resolveDispute);
  assert.equal(word(yes, 0), SID + '0'.repeat(32));
  assert.equal(word(yes, 1), padLeft('1'));
  assert.equal(bytesToHex(yes.slice(4 + 64, 4 + 64 + 416)), tupleHex);

  const no = encodeResolveDisputeCalldata({ sid: '0x' + SID, uphold: false, settlement: SAMPLE_SETTLEMENT });
  assert.equal(no.length, yes.length);
  assert.equal(word(no, 1), '0'.repeat(64));
  assert.equal(bytesToHex(no.slice(4 + 64)), tupleHex);
  assert.throws(() => encodeResolveDisputeCalldata({ sid: SID, uphold: 1, settlement: SAMPLE_SETTLEMENT }), TypeError);
  assert.throws(() => encodeResolveDisputeCalldata({ sid: SID, uphold: true, settlement: { ...SAMPLE_SETTLEMENT, result: 256 } }), RangeError);
});

test('resolveFrozen: selector + sid + 4 rewards + winner (defaults winner=255, 196 bytes)', () => {
  const cd = encodeResolveFrozenCalldata({ sid: SID, rewards: [80n, 40n, 40n, 20n], winner: 1 });
  assert.equal(cd.length, 4 + 6 * 32); // 196 bytes
  assert.equal(selector(cd), SELECTORS.resolveFrozen);
  assert.equal(word(cd, 0), SID + '0'.repeat(32));
  assert.equal(word(cd, 1), padLeft((80n).toString(16)));
  assert.equal(word(cd, 2), padLeft((40n).toString(16)));
  assert.equal(word(cd, 3), padLeft((40n).toString(16)));
  assert.equal(word(cd, 4), padLeft((20n).toString(16)));
  assert.equal(word(cd, 5), padLeft((1n).toString(16)));

  const defaults = encodeResolveFrozenCalldata({ sid: SID, rewards: ['1', '2', '3', '4'] });
  assert.equal(defaults.length, 196);
  assert.equal(word(defaults, 5), padLeft('ff'));
  assert.throws(() => encodeResolveFrozenCalldata({ sid: SID, rewards: [1n, 2n, 3n] }), RangeError);
  assert.throws(() => encodeResolveFrozenCalldata({ sid: SID, rewards: [1n << 128n, 0n, 0n, 0n] }), RangeError);
  assert.throws(() => encodeResolveFrozenCalldata({ sid: SID, rewards: [0n, 0n, 0n, 0n], winner: 256 }), RangeError);
});

test('setTreasury / setArbiter calldata', () => {
  const addr = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
  const st = encodeSetTreasuryCalldata(addr);
  assert.equal(st.length, 36);
  assert.equal(selector(st), SELECTORS.setTreasury);
  assert.equal(word(st, 0), '000000000000000000000000' + addr.slice(2).toLowerCase());
  const sa = encodeSetArbiterCalldata(addr);
  assert.equal(sa.length, 36);
  assert.equal(selector(sa), SELECTORS.setArbiter);
  assert.equal(word(sa, 0), '000000000000000000000000' + addr.slice(2).toLowerCase());
  assert.throws(() => encodeSetTreasuryCalldata('0x1234'), TypeError);
  assert.throws(() => encodeSetArbiterCalldata(null), TypeError);
});

// ---------------------------------------------------------------------------
// RLP
// ---------------------------------------------------------------------------

test('rlpEncode matches Ethereum wiki vectors', () => {
  const hex = (bytes) => bytesToHex(rlpEncode(bytes));
  assert.equal(hex(new Uint8Array(0)), '80');
  assert.equal(hex(utf8('dog')), '83646f67');
  assert.equal(hex(Uint8Array.of(0x00)), '00'); // single byte < 0x80 is itself
  assert.equal(hex(Uint8Array.of(0x7f)), '7f');
  assert.equal(hex(Uint8Array.of(0x80)), '8180');
  assert.equal(hex([utf8('cat'), utf8('dog')]), 'c88363617483646f67');
  assert.equal(hex([]), 'c0');
  assert.equal(hex(utf8('Lorem ipsum dolor sit amet, consectetur adipisicing elit')),
    'b8384c6f72656d20697073756d20646f6c6f722073697420616d65742c20636f6e7365637465747572206164697069736963696e6720656c6974');
  assert.throws(() => rlpEncode('dog'), TypeError);
});

// ---------------------------------------------------------------------------
// EIP-1559 signing
// ---------------------------------------------------------------------------

const KEY1 = '0x' + '0'.repeat(63) + '1';
const bigTo32 = (n) => hexToBytes(n.toString(16).padStart(64, '0'));

test('signEip1559Tx golden raw tx (viem signTransaction byte-identical)', () => {
  const tx = signEip1559Tx({
    chainId: 8453,
    nonce: 0,
    maxFeePerGas: 2000000000n,
    maxPriorityFeePerGas: 1000000000n,
    gasLimit: 21000n,
    to: '0x' + '12'.repeat(20),
    value: 1n,
    data: '0x',
    privateKey: KEY1,
  });
  assert.equal(tx.raw,
    '0x02f86c82210580843b9aca0084773594008252089412121212121212121212121212121212121212120180c080a0522b7507234e64394000bfc28e033953d1ffde12b3e59f63c295088a00d85367a0452c58904439b6e295a570fa3120b0039b69fa54d9c7273f1e1c7e9fbb74b569');
  assert.equal(tx.hash, '0xc7cf51004ba6b2e4982f8a875e4b3921477bd2312764d6d04764619fc1e3fb82');
  assert.equal(tx.sighash, '0x980c2d16e1d39aa8c34e39cd10bd576438dd8b245543d2210d1fa9dd9efe7417');
  assert.equal(tx.hash, '0x' + keccak256Hex(hexToBytes(tx.raw)));
  assert.equal(tx.yParity, 0);
  // the embedded signature recovers the sender over the sighash
  const sig = new Uint8Array(65);
  sig.set(bigTo32(tx.r), 0);
  sig.set(bigTo32(tx.s), 32);
  sig[64] = 27 + tx.yParity;
  assert.equal(recoverAddress(tx.sighash, sig), addressFromPrivateKey(KEY1));
});

test('signEip1559Tx binds chainId, nonce, fees, value, data, accessList and contract target', async () => {
  const base = {
    chainId: 8453, nonce: 0, maxFeePerGas: 2000000000n, maxPriorityFeePerGas: 1000000000n,
    gasLimit: 21000n, to: '0x' + '12'.repeat(20), value: 1n, data: '0x', privateKey: KEY1,
  };
  const tx0 = signEip1559Tx(base);
  const variants = [
    { chainId: 84532 },
    { nonce: 1 },
    { maxFeePerGas: 2000000001n },
    { maxPriorityFeePerGas: 1000000001n },
    { gasLimit: 21001n },
    { to: '0x' + '13'.repeat(20) },
    { value: 2n },
    { data: '0x1234' },
    { accessList: [{ address: '0x' + 'ab'.repeat(20), storageKeys: ['0x' + '01'.repeat(32)] }] },
    { privateKey: '0x' + '0'.repeat(63) + '2' },
  ];
  for (const patch of variants) {
    const tx = signEip1559Tx({ ...base, ...patch });
    assert.notEqual(tx.raw, tx0.raw, JSON.stringify(Object.keys(patch)));
    assert.equal(tx.hash, '0x' + keccak256Hex(hexToBytes(tx.raw)));
  }
  // settle calldata as tx data: deterministic & non-empty
  const data = bytesToHex(encodeSettleCalldata({ sid: SID, settlement: SAMPLE_SETTLEMENT, sigs: [SIG_A, SIG_B, SIG_C] }));
  const txSettle = signEip1559Tx({ ...base, gasLimit: 300000n, to: CONTRACT, value: 0n, data });
  assert.ok(txSettle.raw.length > 2 * 996);
  assert.deepEqual(signEip1559Tx({ ...base, gasLimit: 300000n, to: CONTRACT, value: 0n, data }), txSettle);
  // validation
  assert.throws(() => signEip1559Tx({ ...base, privateKey: undefined }), TypeError);
  assert.throws(() => signEip1559Tx({ ...base, to: '0x1234' }), TypeError);
  assert.throws(() => signEip1559Tx({ ...base, nonce: -1 }), RangeError);
  assert.throws(() => signEip1559Tx({ ...base, value: 'abc' }), TypeError);
});

// ---------------------------------------------------------------------------
// contract creation: CREATE address + deployment data + to=null EIP-1559 tx
// ---------------------------------------------------------------------------

test('computeCreateAddress matches viem getContractAddress goldens', () => {
  const from = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
  assert.equal(computeCreateAddress(from, 0), '0xf2e246bb76df876cef8b38ae84130f4f55de395b');
  assert.equal(computeCreateAddress(from, 1n), '0x2946259e0334f33a064106302415ad3391bed384');
  assert.equal(computeCreateAddress(from, 5), '0x6d411e0a54382ed43f02410ce1c7a7c122afa6e1');
  assert.equal(computeCreateAddress(from, '255'), '0x448814edd84567f94c7535cf6b96d3f671c180f4');
  assert.equal(computeCreateAddress(from, 256), '0x31b90435ba29c94003b3b2a49fa5be494365e110');
  assert.throws(() => computeCreateAddress('0x1234', 0), TypeError);
  assert.throws(() => computeCreateAddress(from, -1), RangeError);
});

test('encodeSettlementDeployData appends abi.encode(owner, arbiter, treasury) to bytecode', () => {
  const owner = '0x' + '11'.repeat(20);
  const arbiter = '0x' + '22'.repeat(20);
  const treasury = '0x' + '33'.repeat(20);
  const cd = encodeSettlementDeployData({ bytecode: '0x6000600055', owner, arbiter, treasury });
  assert.equal(cd.length, 5 + 96);
  assert.equal(bytesToHex(cd.slice(0, 5)), '6000600055');
  assert.equal(bytesToHex(cd.slice(5, 37)), '000000000000000000000000' + '11'.repeat(20));
  assert.equal(bytesToHex(cd.slice(37, 69)), '000000000000000000000000' + '22'.repeat(20));
  assert.equal(bytesToHex(cd.slice(69, 101)), '000000000000000000000000' + '33'.repeat(20));
  // Uint8Array bytecode and non-0x hex are accepted; bad inputs are rejected
  assert.deepEqual(encodeSettlementDeployData({ bytecode: hexToBytes('0x6000600055'), owner, arbiter, treasury }), cd);
  assert.throws(() => encodeSettlementDeployData({ bytecode: '', owner, arbiter, treasury }), RangeError);
  assert.throws(() => encodeSettlementDeployData({ bytes: '0x6000', owner, arbiter, treasury }), TypeError);
  assert.throws(() => encodeSettlementDeployData({ bytecode: '0x6000', owner: '0x12', arbiter, treasury }), TypeError);
});

test('signEip1559Tx to=null signs a contract-creation tx (viem signTransaction byte-identical)', () => {
  const base = {
    chainId: 8453, nonce: 0, maxFeePerGas: 2000000000n, maxPriorityFeePerGas: 1000000000n,
    gasLimit: 50000n, to: null, value: 0n, data: '0x60006000', privateKey: KEY1,
  };
  const tx = signEip1559Tx(base);
  assert.equal(tx.raw,
    '0x02f85c82210580843b9aca00847735940082c35080808460006000c001a08e5248e978e8a9f1d0a70d7695857c2b1f5553a5ec622a8cee56355edcbfcf1aa03b2b0f43a127bcbcaa28b3fa67b1dc1730ddf5519a33f5600b1d8170bb8801c2');
  assert.equal(tx.hash, '0x8582d06fc5b42fa7cd2a0ff7cd21b24f8a1a158fab071f8cdbdc9b3d6e4a0431');
  assert.equal(tx.hash, '0x' + keccak256Hex(hexToBytes(tx.raw)));
  // omitted `to` behaves the same; a zero-address target is NOT the same tx (to present vs empty)
  assert.equal(signEip1559Tx({ ...base, to: undefined }).raw, tx.raw);
  assert.notEqual(signEip1559Tx({ ...base, to: '0x' + '00'.repeat(20) }).raw, tx.raw);
  // embedded signature recovers the sender
  const sig = new Uint8Array(65);
  sig.set(bigTo32(tx.r), 0);
  sig.set(bigTo32(tx.s), 32);
  sig[64] = 27 + tx.yParity;
  assert.equal(recoverAddress(tx.sighash, sig), addressFromPrivateKey(KEY1));
});
test('governance hardening selectors (cross-checked with cast sig) and calldata layouts', () => {
  assert.equal(SELECTORS.transferOwnership, '0xf2fde38b');
  assert.equal(SELECTORS.acceptOwnership, '0x79ba5097');
  assert.equal(SELECTORS.setDisputeTimeout, '0xfece3968');
  assert.equal(SELECTORS.expireFrozen, '0xcfd83e6f');
  assert.equal(SELECTORS.expireDisputed, '0x41ab69c9');
  assert.equal(SELECTORS.pendingOwner, '0xe30c3978');
  assert.equal(SELECTORS.disputeTimeout, '0xc04c22a4');
  assert.equal(SELECTORS.MIN_DISPUTE_TIMEOUT, '0xed827f24');
  assert.equal(functionSelectorHex('expireDisputed(bytes16,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8))'), '0x41ab69c9');

  const to = '0x1111111111111111111111111111111111111111';
  const t = encodeTransferOwnershipCalldata(to);
  assert.equal(t.length, 36);
  assert.equal(selector(t), SELECTORS.transferOwnership);
  assert.equal(word(t, 0), awordHex(to));

  const acc = encodeAcceptOwnershipCalldata();
  assert.equal(acc.length, 4);
  assert.equal(selector(acc), SELECTORS.acceptOwnership);

  const sdt = encodeSetDisputeTimeoutCalldata(86400);
  assert.equal(sdt.length, 36);
  assert.equal(Number(BigInt('0x' + word(sdt, 0))), 86400);
  assert.throws(() => encodeSetDisputeTimeoutCalldata(2 ** 32), RangeError);

  const ef = encodeExpireFrozenCalldata({ sid: SID });
  assert.equal(ef.length, 36);
  assert.equal(selector(ef), SELECTORS.expireFrozen);
  assert.equal(word(ef, 0), `${SID}${'0'.repeat(32)}`);

  const ed = encodeExpireDisputedCalldata({ sid: SID, settlement: SAMPLE_SETTLEMENT });
  assert.equal(ed.length, 4 + 32 + 13 * 32);
  assert.equal(selector(ed), SELECTORS.expireDisputed);
  assert.equal(word(ed, 0), `${SID}${'0'.repeat(32)}`);
  const rd = encodeResolveDisputeCalldata({ sid: SID, uphold: true, settlement: SAMPLE_SETTLEMENT });
  assert.equal(bytesToHex(ed.slice(36)), bytesToHex(rd.slice(68)), 'inline Settlement tuple matches resolveDispute tail');

  assert.equal(encodePendingOwnerCalldata().length, 4);
  assert.equal(selector(encodePendingOwnerCalldata()), SELECTORS.pendingOwner);
  assert.equal(selector(encodeDisputeTimeoutCalldata()), SELECTORS.disputeTimeout);
  assert.equal(selector(encodeMinDisputeTimeoutCalldata()), SELECTORS.MIN_DISPUTE_TIMEOUT);
});
