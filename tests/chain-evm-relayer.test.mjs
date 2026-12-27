import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sourceSha256OfBytes } from '../scripts/build-contract-artifact.mjs';
import {
  JsonRpcClient,
  RpcError,
  EvmRelayer,
  toBigInt,
  normalizeAddress,
  normalizeHex,
  extractArtifactBytecode,
  descriptorToJson,
  descriptorFromJson,
  buildOpenParams,
  openValue,
  signSettlement,
} from '../src/chain/evm-relayer.js';
import {
  SELECTORS,
  encodeOpenCalldata,
  encodeJoinCalldata,
  encodeSettleCalldata,
  encodeWithdrawCalldata,
  encodeChallengeCalldata,
  encodeMintPointsCalldata,
  encodePointsCalldata,
  encodeTotalMintedCalldata,
  encodeResolveDisputeCalldata,
  encodeResolveFrozenCalldata,
  encodeGetSessionCalldata,
  decodeSessionReturn,
  encodeSetValidatorsCalldata,
  encodeSetTreasuryCalldata,
  encodeSetArbiterCalldata,
  encodeSettlementDeployData,
  computeCreateAddress,
} from '../src/chain/evm-tx.js';
import {
  EVM_FEE_CREATE,
  EVM_FEE_JOIN,
  buildEvmSettlement,
  keccak256Hex,
  settlementDigest,
} from '../src/chain/evm-settlement.js';
import { addressFromPrivateKey, verifyDigest } from '../src/chain/secp256k1.js';
import { bytesToHex, hexToBytes, utf8, zeroBytes } from '../src/chain/bytes.js';
import { encodeEndBlock, PROTOCOL_VERSION } from '../src/chain/protocol.js';
import { buildRoomChainSession } from '../src/chain/room-chain.js';

// Goldens (digest / sigs / selectors) were cross-checked against viem and PummelSettlement.sol
// on a local EVM — see tests/chain-evm-tx.test.mjs and docs/evm-l2-settlement.md §17.
const SID = '00112233445566778899aabbccddeeff';
const CONTRACT = '0xabcdef0123456789abcdef0123456789abcdef01';
const KEY1 = '0x' + '0'.repeat(63) + '1';
const KEY2 = '0x' + '0'.repeat(63) + '2';
const KEY11 = '0x' + '11'.repeat(32);
const ADDR1 = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
const ADDR2 = '0x2b5ad5c4795c026514f8317c7a215e218dccd6cf';
const ADDR11 = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';

const sampleSettlement = () => ({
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
});

// EndBlock payload fixtures (same shape as tests/chain-evm-settlement.test.mjs)
const endBlockHex = ({
  sessionId = SID, lastEpoch = 120, lastBlockHash = keccak256Hex(utf8('last-block')),
  totalFee = 15n, result = 0, minerSigs = [],
} = {}) => bytesToHex(encodeEndBlock({
  version: PROTOCOL_VERSION,
  sessionId: hexToBytes(sessionId),
  lastEpoch,
  lastBlockHash: hexToBytes(lastBlockHash),
  rewardsRoot: zeroBytes(32),
  totalFee,
  result,
  minerSigs,
}));
const fixtureDescriptor = () => ({
  sessionIdHex: SID,
  miners: [{ id: 7 }, { id: 2 }, { id: 9 }, { id: 5 }],
  params: { rewardPerEpoch: 100 },
});
const fixturePayload = (overrides = {}) => ({
  sessionIdHex: SID,
  endBlockHex: endBlockHex(),
  rewards: [
    { minerId: 7, epochs: 2, amount: '250' },
    { minerId: 2, epochs: 1, amount: '100' },
    { minerId: 7, epochs: 1, amount: '50' },
  ],
  headersHex: [],
  lastEpoch: 120,
  result: 0,
  winner: 1,
  ...overrides,
});

// Mock EIP-1193-style JSON-RPC client (records every call; computes real tx hashes).
class MockClient {
  constructor({ receiptStatus = '0x1', neverMine = false, fees = 'full', contractAddress = null } = {}) {
    this.calls = [];
    this.receiptStatus = receiptStatus;
    this.neverMine = neverMine;
    this.fees = fees;
    this.contractAddress = contractAddress;
    this.onCallView = null;
  }

  async call(method, params = []) {
    this.calls.push({ method, params });
    switch (method) {
      case 'eth_chainId': return '0x7a69'; // 31337
      case 'eth_getTransactionCount': return '0x5';
      case 'eth_estimateGas': return '0x186a0'; // 100000
      case 'eth_getBlockByNumber':
        return this.fees === 'legacyNoBaseFee' ? {} : { baseFeePerGas: '0x3b9aca00' }; // 1 gwei
      case 'eth_maxPriorityFeePerGas':
        if (this.fees === 'noTipRpc') throw new RpcError(method, { code: -32601, message: 'method not found' });
        return '0x59682f00'; // 1.5 gwei
      case 'eth_sendRawTransaction':
        return '0x' + keccak256Hex(hexToBytes(params[0]));
      case 'eth_getTransactionReceipt':
        if (this.neverMine) return null;
        return {
          transactionHash: params[0],
          blockNumber: '0x1',
          status: this.receiptStatus,
          ...(this.contractAddress ? { contractAddress: this.contractAddress } : {}),
        };
      case 'eth_call': {
        const data = params[0].data;
        if (String(data).slice(0, 10).toLowerCase() === ('0x' + bytesToHex(encodeGetSessionCalldata({ sid: SID }).slice(0, 4)))) {
          return this.sessionReturn || encodeTestSessionReturn();
        }
        return this.onCallView ? this.onCallView(data) : '0x' + '0'.repeat(64);
      }
      default:
        throw new Error(`unexpected RPC ${method}`);
    }
  }

  methods() {
    return this.calls.map((c) => c.method);
  }
}

const word64 = (n) => n.toString(16).padStart(64, '0');

// Encode a 33-word (1056-byte) static Session tuple for getSession eth_call mocks.
function encodeTestSessionReturn(overrides = {}) {
  const fields = {
    state: 2, // Active
    joinedMask: 3n,
    nonzeroMask: 3n,
    rewardBudget: 1000n,
    stakePerPlayer: 250n,
    playerPool: 500n,
    feeCreate: 10n,
    feeJoin: 5n,
    ...overrides,
  };
  const out = new Uint8Array(33 * 32);
  const putBig = (idx, val) => {
    let n = BigInt(val);
    for (let b = 31; b >= 0 && n > 0n; b -= 1) { out[idx * 32 + b] = Number(n & 0xffn); n >>= 8n; }
  };
  putBig(0, 0n); // host zero in mock (not read by precheck)
  putBig(9, fields.joinedMask);
  putBig(10, fields.nonzeroMask);
  putBig(11, fields.rewardBudget);
  putBig(12, fields.stakePerPlayer);
  putBig(13, fields.playerPool);
  putBig(14, fields.feeCreate);
  putBig(15, fields.feeJoin);
  for (const idx of [16, 17, 24, 29]) out.fill(0x11, idx * 32, (idx + 1) * 32);
  putBig(18, 1_900_000_000n);
  putBig(19, 60n);
  putBig(20, 60n);
  putBig(21, 1n);
  putBig(22, fields.state);
  return '0x' + bytesToHex(out);
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

test('toBigInt / normalizeAddress / normalizeHex', () => {
  assert.equal(toBigInt(5), 5n);
  assert.equal(toBigInt('0x10'), 16n);
  assert.equal(toBigInt('123456789012345678901234567890'), 123456789012345678901234567890n);
  assert.equal(toBigInt(7n), 7n);
  assert.throws(() => toBigInt(1.5), RangeError);
  assert.throws(() => toBigInt('abc'), TypeError);
  assert.throws(() => toBigInt(null), TypeError);

  assert.equal(normalizeAddress('0x' + 'AB'.repeat(20)), '0x' + 'ab'.repeat(20));
  assert.equal(normalizeAddress('0x' + 'cd'.repeat(20)), '0x' + 'cd'.repeat(20));
  assert.throws(() => normalizeAddress('0x1234'), TypeError);

  assert.equal(normalizeHex('0xABcd'), '0xabcd');
  assert.equal(normalizeHex(new Uint8Array([0x0a, 0xff])), '0x0aff');
  assert.throws(() => normalizeHex(123), TypeError);
});

// ---------------------------------------------------------------------------
// JsonRpcClient
// ---------------------------------------------------------------------------

test('JsonRpcClient posts JSON-RPC 2.0 with incrementing ids and custom headers', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, init, body });
    return {
      ok: true,
      json: async () => ({ jsonrpc: '2.0', id: body.id, result: body.method === 'eth_blockNumber' ? '0x2a' : '0x7a69' }),
    };
  };
  const client = new JsonRpcClient('http://rpc.test', { fetchImpl, headers: { authorization: 'Bearer x' } });
  assert.equal(await client.call('eth_blockNumber'), '0x2a');
  assert.equal(await client.call('eth_chainId'), '0x7a69');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, 'http://rpc.test');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers['content-type'], 'application/json');
  assert.equal(seen[0].init.headers.authorization, 'Bearer x');
  assert.deepEqual(seen[0].body, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
  assert.deepEqual(seen[1].body, { jsonrpc: '2.0', id: 2, method: 'eth_chainId', params: [] });
});

test('JsonRpcClient maps RPC errors, bad responses and network failures', async () => {
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'eth_call') {
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'revert', data: '0x1234' } }) };
    }
    if (body.method === 'eth_badId') {
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id: body.id + 1, result: '0x1' }) };
    }
    if (body.method === 'eth_http500') return { ok: false, status: 500 };
    if (body.method === 'eth_badJson') return { ok: true, json: async () => { throw new SyntaxError('bad json'); } };
    throw new Error('socket hang up');
  };
  const client = new JsonRpcClient('http://rpc.test', { fetchImpl });
  await assert.rejects(() => client.call('eth_call', [{ to: CONTRACT, data: '0x' }]), (err) => {
    assert.ok(err instanceof RpcError);
    assert.equal(err.method, 'eth_call');
    assert.equal(err.code, -32000);
    assert.equal(err.data, '0x1234');
    assert.match(err.message, /eth_call failed: revert/);
    return true;
  });
  await assert.rejects(() => client.call('eth_badId'), /response id mismatch/);
  await assert.rejects(() => client.call('eth_http500'), /HTTP 500/);
  await assert.rejects(() => client.call('eth_badJson'), /invalid JSON response/);
  await assert.rejects(() => client.call('eth_net'), /network error: socket hang up/);
});

// ---------------------------------------------------------------------------
// descriptor JSON / open params
// ---------------------------------------------------------------------------

test('descriptorToJson / descriptorFromJson round-trip a real room-chain descriptor', () => {
  const d = buildRoomChainSession({ roomId: 'evm-relayer-desc', peerIds: ['p0', 'p1', 'p2', 'p3'] });
  assert.equal(d.ready, true);
  const json = descriptorToJson(d);
  assert.equal(json.sessionIdHex, d.sessionIdHex);
  assert.equal(json.rulesHash, bytesToHex(d.rulesHash));
  assert.equal(json.genesisHashHex, d.genesisHashHex);
  assert.equal(json.rewardPerEpoch, d.params.rewardPerEpoch);
  assert.equal(json.miners.length, 4);
  assert.deepEqual(json.miners.map((m) => m.id), d.miners.map((m) => m.id));
  assert.deepEqual(json.miners.map((m) => m.settleAddress), d.miners.map((m) => m.settleAddress));
  assert.ok(json.miners.every((m) => /^0x[0-9a-f]{40}$/.test(m.settleAddress)));
  assert.doesNotMatch(JSON.stringify(json), /function|publicKeyHex|privateKey/);

  const round = descriptorFromJson(JSON.parse(JSON.stringify(json)));
  assert.equal(round.sessionIdHex, d.sessionIdHex);
  assert.deepEqual(round.rulesHash, d.rulesHash);
  assert.equal(round.genesisHashHex, d.genesisHashHex);
  assert.equal(round.params.rewardPerEpoch, d.params.rewardPerEpoch);
  assert.deepEqual(round.miners.map((m) => m.settleAddress), json.miners.map((m) => m.settleAddress));

  const p = buildOpenParams({
    descriptor: round,
    hostAddress: '0x' + 'cd'.repeat(20),
    player1: '0x' + 'ab'.repeat(20),
    ttlSecs: 60,
    nowSec: 100,
  });
  assert.equal(p.sid, d.sessionIdHex);
  assert.equal(p.rulesHash, bytesToHex(d.rulesHash));
  assert.equal(p.genesisHash, d.genesisHashHex);
  assert.deepEqual(p.seatWallets, [
    '0x' + 'cd'.repeat(20),
    '0x' + 'ab'.repeat(20),
    ...new Array(6).fill('0x' + '00'.repeat(20)),
  ]);

  assert.throws(() => descriptorFromJson({ ...json, sessionIdHex: 'zz' }), RangeError);
  assert.throws(() => descriptorFromJson({ ...json, genesisHashHex: '00' }), RangeError);
  assert.throws(() => descriptorFromJson({ ...json, rulesHash: '00' }), RangeError);
  assert.throws(() => descriptorToJson({ ...d, rulesHash: new Uint8Array(16) }), RangeError);
  assert.throws(() => descriptorFromJson(null), TypeError);
});

test('room-chain settleAddress feeds validator slots and validators[].settleKeyForMiner signs a real settlement', () => {
  const d = buildRoomChainSession({ roomId: 'evm-relayer-desc', peerIds: ['p0', 'p1', 'p2', 'p3'] });
  assert.equal(d.ready, true);
  d.miners.forEach((m, i) => {
    assert.equal(m.settleAddress, d.settleAddressForMiner(i));
    assert.equal(m.settleAddress, d.settleKeyForMiner(i).address);
  });
  const json = descriptorToJson(d);
  assert.ok(!JSON.stringify(json).includes(d.settleKeyForMiner(0).privateKeyHex.slice(2)),
    'settle private keys must never enter descriptor JSON');

  const round = descriptorFromJson(JSON.parse(JSON.stringify(json)));
  const settlement = buildEvmSettlement({
    descriptor: round,
    settlement: {
      sessionIdHex: d.sessionIdHex,
      endBlockHex: endBlockHex({ sessionId: d.sessionIdHex }),
      rewards: [
        { minerId: 0, epochs: 2, amount: '250' },
        { minerId: 3, epochs: 1, amount: '100' },
      ],
      headersHex: [],
      lastEpoch: 120, result: 0, winner: 0,
    },
    stateRoot: keccak256Hex(utf8('room-chain-state-root')),
  });
  // rewards land in slots sorted by miner id (0 and 3), and seats 0..2 form the 3-of-4 quorum
  assert.deepEqual(settlement.rewards, [250n, 0n, 0n, 100n]);
  const validatorKeys = [0, 1, 2].map((id) => d.settleKeyForMiner(id).privateKeyHex);
  const signed = signSettlement({ chainId: 84532, contract: CONTRACT, settlement, validatorKeys });
  assert.deepEqual(signed.signers, [0, 1, 2].map((id) => d.miners[id].settleAddress));
  for (let i = 0; i < 3; i += 1) {
    assert.equal(verifyDigest(signed.signers[i], signed.digest, signed.sigs[i]), true);
  }
});

test('buildOpenParams v4: rewardBudget defaults to rewardPerEpoch * 120 * rewardScale; multi-seat params', () => {
  const descriptor = {
    sessionIdHex: SID,
    rulesHash: new Uint8Array(32).fill(0xaa),
    genesisHashHex: 'bb'.repeat(32),
    params: { rewardPerEpoch: 100 },
    miners: [],
  };
  const host = '0x' + 'cd'.repeat(20);
  const player1 = '0x' + 'AB'.repeat(20);
  const p = buildOpenParams({
    descriptor, hostAddress: host, player1, ttlSecs: 3600, nowSec: 1000, rewardScale: 10n ** 12n,
  });
  assert.equal(p.sid, SID);
  assert.equal(p.rulesHash, 'aa'.repeat(32));
  assert.equal(p.genesisHash, 'bb'.repeat(32));
  assert.deepEqual(p.seatWallets, [host, '0x' + 'ab'.repeat(20), ...new Array(6).fill('0x' + '00'.repeat(20))]);
  assert.equal('player1' in p, false);
  assert.equal('prize' in p, false);
  assert.equal(p.deadline, 4600);
  assert.equal(p.rewardBudget, 100n * 120n * 10n ** 12n);
  assert.equal(p.stakePerPlayer, 0n);
  assert.equal(p.feeCreate, EVM_FEE_CREATE);
  assert.equal(p.feeJoin, EVM_FEE_JOIN);
  assert.equal(p.rewardScale, 10n ** 12n);
  assert.equal(openValue(p), 100n * 120n * 10n ** 12n + 10n);

  // stakePerPlayer scales with rewardScale; an explicit rewardBudget is used verbatim
  const q = buildOpenParams({
    descriptor, hostAddress: host, player1, deadline: 5000,
    stakePerPlayer: 7n, rewardScale: 100n, rewardBudget: 12345n,
  });
  assert.equal(q.deadline, 5000);
  assert.equal(q.stakePerPlayer, 700n);
  assert.equal(q.rewardBudget, 12345n);
  assert.equal(openValue(q), 12345n + 700n + 10n);

  // explicit 8-seat wallets (no hostAddress/player1 needed)
  const seats = [host, player1, '0x' + '11'.repeat(20), '0x' + '22'.repeat(20),
    '0x' + '33'.repeat(20), '0x' + '44'.repeat(20), '0x' + '55'.repeat(20), '0x' + '00'.repeat(20)];
  const explicit = buildOpenParams({ descriptor, seatWallets: seats, deadline: 9000, stakePerPlayer: 25n });
  assert.deepEqual(explicit.seatWallets, [seats[0], '0x' + 'ab'.repeat(20), seats[2], seats[3], seats[4], seats[5], seats[6], '0x' + '00'.repeat(20)]);
  assert.equal(explicit.stakePerPlayer, 25n);
  assert.equal(openValue(explicit), 12000n + 25n + 10n);

  // fee overrides pass through; rewardScale 1 by default
  const r = buildOpenParams({
    descriptor, hostAddress: host, player1, ttlSecs: 1, nowSec: 0, feeCreate: 0n, feeJoin: 0n,
  });
  assert.equal(r.rewardBudget, 12000n);
  assert.equal(r.feeCreate, 0n);
  assert.equal(r.feeJoin, 0n);
  assert.equal(openValue(r), 12000n);

  // validation
  assert.throws(() => buildOpenParams({ descriptor, hostAddress: host, player1 }), /deadline or ttlSecs/);
  assert.throws(() => buildOpenParams({ descriptor, hostAddress: host, player1, ttlSecs: 0 }), /deadline or ttlSecs/);
  assert.throws(() => buildOpenParams({ descriptor, hostAddress: host, player1: 'nope', ttlSecs: 10 }), TypeError);
  assert.throws(() => buildOpenParams({ descriptor, hostAddress: host, ttlSecs: 10 }), /player1 and hostAddress/);
  assert.throws(() => buildOpenParams({ descriptor, player1, ttlSecs: 10 }), /player1 and hostAddress/);
  assert.throws(() => buildOpenParams({ descriptor, seatWallets: seats.slice(0, 2), deadline: 1 }), RangeError);
  const dup = [...seats];
  dup[3] = host;
  assert.throws(() => buildOpenParams({ descriptor, seatWallets: dup, deadline: 1 }), /duplicate non-zero seat/);
  assert.throws(() => buildOpenParams({ descriptor, hostAddress: host, player1, ttlSecs: 10, rewardScale: 0n }), RangeError);
  assert.throws(() => buildOpenParams({ descriptor: { ...descriptor, rulesHash: null }, hostAddress: host, player1, ttlSecs: 10 }), RangeError);
  assert.throws(() => buildOpenParams({ descriptor, hostAddress: host, player1: 'nope', ttlSecs: 10 }), TypeError);
});

// ---------------------------------------------------------------------------
// signSettlement
// ---------------------------------------------------------------------------

test('signSettlement golden digest + validator signatures (low-s 65B r||s||v)', () => {
  const settlement = sampleSettlement();
  const signed = signSettlement({ chainId: 8453, contract: CONTRACT, settlement, validatorKeys: [KEY1, KEY2, KEY11] });
  assert.equal(signed.digest, '0x9702f4c20da71b646d798d08236937938793426d4675e3da82e45ece3c68479f');
  assert.equal(signed.digestHex, '9702f4c20da71b646d798d08236937938793426d4675e3da82e45ece3c68479f');
  assert.equal(signed.digest, '0x' + bytesToHex(settlementDigest({ chainId: 8453, contract: CONTRACT, settlement })));
  assert.deepEqual(signed.signers, [ADDR1, ADDR2, ADDR11]);
  assert.deepEqual(signed.sigs, [
    '0x0c9ff8cf9793c531b334cc85cb293c65fec9bb3fbf5cf35d28708a093b44950f0832316e5f8f5c36421c9485eb7a3578ee7c0641447084511046f00a68c60b4c1c',
    '0xeef6ddde0b041abbde93bf341ddb1bd6d9a1a53a3e3710275aa2ad47ebd924d91e2fa12ccb95d95a4e10379958f73737a77baf3a4e95ea80c52d51486eb79fed1c',
    '0x4c0e0066a28a0aa0fb0f6057cd239019d7361a9c48d14643b01256f564e52b2024372a9b6db17cd1a997f8b55d229c09fb9eaa73b950b00dcf782ae51fe2bd1d1c',
  ]);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(verifyDigest(signed.signers[i], signed.digest, signed.sigs[i]), true);
    assert.equal(signed.sigs[i].length, 132); // 0x + 65 bytes
  }
  // duplicate keys are rejected (would collapse quorum), empty key list rejected
  assert.throws(() => signSettlement({ chainId: 8453, contract: CONTRACT, settlement, validatorKeys: [KEY1, KEY1, KEY2] }), /duplicate/);
  assert.throws(() => signSettlement({ chainId: 8453, contract: CONTRACT, settlement, validatorKeys: [] }), TypeError);
  // digest binds chainId & contract
  const otherChain = signSettlement({ chainId: 84532, contract: CONTRACT, settlement, validatorKeys: [KEY1] });
  assert.notEqual(otherChain.digest, signed.digest);
});

// ---------------------------------------------------------------------------
// EvmRelayer with mock RPC
// ---------------------------------------------------------------------------

test('EvmRelayer.openSession: estimates gas, signs EIP-1559 locally, broadcasts, waits for receipt', async () => {
  const client = new MockClient();
  const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1 });
  assert.equal(relayer.address, ADDR1);
  const params = {
    sid: SID, rulesHash: 'aa'.repeat(32), genesisHash: 'bb'.repeat(32),
    seatWallets: [
      ADDR1, '0x' + '22'.repeat(20), ...new Array(6).fill('0x' + '00'.repeat(20)),
    ],
    deadline: 2000000000, rewardBudget: 30000n, stakePerPlayer: 1000n, feeCreate: 10n, feeJoin: 5n,
  };
  const res = await relayer.openSession(params, { pollMs: 1 });
  assert.deepEqual(client.methods(), [
    'eth_chainId', 'eth_estimateGas', 'eth_getBlockByNumber', 'eth_maxPriorityFeePerGas',
    'eth_getTransactionCount', 'eth_sendRawTransaction', 'eth_getTransactionReceipt',
  ]);
  const est = client.calls[1].params[0];
  assert.equal(est.from, ADDR1);
  assert.equal(est.to, CONTRACT);
  // points-escrow contract: never carries ETH value; open escrows rewardBudget + stakePerPlayer + feeCreate points
  assert.equal(est.value, '0x0');
  assert.equal(est.data, '0x' + bytesToHex(encodeOpenCalldata(params)));
  assert.deepEqual(client.calls[4].params, [ADDR1, 'pending']);

  assert.equal(res.value, 0n);
  assert.equal(res.chainId, '31337');
  assert.equal(res.nonce, 5n);
  assert.equal(res.gasLimit, 100000n * 125n / 100n + 5000n); // estimate + 25% + 5000
  assert.equal(res.maxFeePerGas, 2n * 1000000000n + 1500000000n);
  assert.equal(res.maxPriorityFeePerGas, 1500000000n);
  assert.ok(res.raw.startsWith('0x02'));
  assert.equal(client.calls[5].params[0], res.raw);
  assert.equal(res.hash, '0x' + keccak256Hex(hexToBytes(res.raw)));
  assert.equal(res.receipt.blockNumber, '0x1');
});

test('EvmRelayer domain calls: join / settle / challenge / expire / withdraw / setValidators', async () => {
  const mk = (opts) => {
    const client = new MockClient(opts);
    return { client, relayer: new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 }) };
  };

  // join: value 0 (feeJoin is debited from player1's spendable points on-chain); data matches encoder
  {
    const { client, relayer } = mk();
    const res = await relayer.joinSession({ sid: SID }, { pollMs: 1 });
    assert.equal(res.value, 0n);
    assert.equal(res.data, '0x' + bytesToHex(encodeJoinCalldata({ sid: SID })));
    assert.equal(client.calls.find((c) => c.method === 'eth_estimateGas').params[0].value, '0x0');
  }
  // settle: value 0, calldata == encodeSettleCalldata with 3 sigs
  {
    const { client, relayer } = mk();
    const settlement = sampleSettlement();
    const sigs = [KEY1, KEY2, KEY11].map((k) => '0x' + 'ab'.repeat(65));
    const res = await relayer.settleSession({ sid: SID, settlement, sigs }, { pollMs: 1 });
    assert.equal(res.value, 0n);
    assert.equal(res.data, '0x' + bytesToHex(encodeSettleCalldata({ sid: SID, settlement, sigs })));
    assert.equal(res.data.slice(0, 10), SELECTORS.settle);
    assert.equal(hexToBytes(res.data).length, 996);
    assert.equal(client.calls.find((c) => c.method === 'eth_estimateGas').params[0].value, '0x0');
  }
  // challenge: value 0 (bond is debited from the caller's spendable points on-chain); data matches encoder
  {
    const { client, relayer } = mk();
    const ev = '0x' + 'ee'.repeat(32);
    const res = await relayer.challengeSession({ sid: SID, evidenceHash: ev }, { pollMs: 1 });
    assert.equal(res.value, 0n);
    assert.equal(res.data, '0x' + bytesToHex(encodeChallengeCalldata({ sid: SID, evidenceHash: ev })));
    assert.equal(client.calls.find((c) => c.method === 'eth_estimateGas').params[0].value, '0x0');
  }
  // mintPoints: owner-only faucet tx; points / totalMinted: view encoders
  {
    const { client, relayer } = mk();
    const to = '0x' + 'ab'.repeat(20);
    const mp = await relayer.mintPoints(to, 1234n, { pollMs: 1 });
    assert.equal(mp.value, 0n);
    assert.equal(mp.data, '0x' + bytesToHex(encodeMintPointsCalldata(to, 1234n)));
    assert.equal(mp.data.slice(0, 10), SELECTORS.mintPoints);
    assert.equal(client.calls.find((c) => c.method === 'eth_estimateGas').params[0].value, '0x0');
    assert.equal(await relayer.getPoints(to), 0n); // MockClient returns 32 zero bytes
    assert.equal(await relayer.getTotalMinted(), 0n);
    const views = client.calls.filter((c) => c.method === 'eth_call').map((c) => c.params[0].data);
    assert.ok(views.includes('0x' + bytesToHex(encodePointsCalldata(to))));
    assert.ok(views.includes('0x' + bytesToHex(encodeTotalMintedCalldata())));
  }
  // expire / withdraw / admin calls: value 0 and expected selectors
  {
    const { relayer } = mk();
    const ex = await relayer.expireSession({ sid: SID }, { pollMs: 1 });
    assert.equal(ex.data.slice(0, 10), SELECTORS.expire);
    const wd = await relayer.withdraw({ pollMs: 1 });
    assert.equal(wd.data, '0x' + bytesToHex(encodeWithdrawCalldata()));
    assert.equal(wd.value, 0n);
    const addrs = ['0x' + '01'.repeat(20), '0x' + '02'.repeat(20), '0x' + '03'.repeat(20), '0x' + '04'.repeat(20)];
    const sv = await relayer.setValidators(addrs, { pollMs: 1 });
    assert.equal(sv.data, '0x' + bytesToHex(encodeSetValidatorsCalldata(addrs)));
    const cc = await relayer.setChallengeConfig({ window: 3600, bond: 10n ** 16n }, { pollMs: 1 });
    assert.equal(cc.data.slice(0, 10), SELECTORS.setChallengeConfig);
    const sg = await relayer.setSettleGrace({ grace: 60 }, { pollMs: 1 });
    assert.equal(sg.data.slice(0, 10), SELECTORS.setSettleGrace);
  }
});

test('EvmRelayer dryRun skips broadcast; revert receipts and timeouts raise clear errors', async () => {
  {
    const client = new MockClient();
    const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
    const res = await relayer.withdraw({ dryRun: true });
    assert.equal(res.receipt, null);
    assert.ok(res.raw.startsWith('0x02'));
    assert.equal(client.methods().includes('eth_sendRawTransaction'), false);
    assert.equal(client.methods().includes('eth_getTransactionReceipt'), false);
  }
  {
    const client = new MockClient({ receiptStatus: '0x0' });
    const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
    await assert.rejects(() => relayer.withdraw({ pollMs: 1 }), (err) => {
      assert.match(err.message, /transaction reverted/);
      assert.equal(err.hash, '0x' + keccak256Hex(hexToBytes(client.calls.find((c) => c.method === 'eth_sendRawTransaction').params[0])));
      assert.equal(err.receipt.status, '0x0');
      return true;
    });
  }
  {
    const client = new MockClient({ neverMine: true });
    const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
    await assert.rejects(() => relayer.withdraw({ pollMs: 2, timeoutMs: 15 }), /timed out waiting for receipt/);
  }
});

test('EvmRelayer refuses to broadcast on mainnet chain ids unless allowMainnet is set', async () => {
  const client = new MockClient();
  const blocked = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 8453 });
  await assert.rejects(
    () => blocked.withdraw({ pollMs: 1 }),
    /refusing to broadcast a transaction on mainnet chainId 8453/,
  );
  assert.equal(client.methods().includes('eth_sendRawTransaction'), false);
  assert.equal(client.methods().includes('eth_estimateGas'), false);
  // dryRun only signs locally → still allowed on mainnet chains
  const dry = await blocked.withdraw({ dryRun: true });
  assert.equal(dry.receipt, null);
  assert.ok(dry.raw.startsWith('0x02'));
  // explicit opt-in allows broadcast; withKey inherits / can override it
  const allowed = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 8453, allowMainnet: true });
  const res = await allowed.withdraw({ pollMs: 1 });
  assert.equal(res.receipt.status, '0x1');
  assert.equal(allowed.withKey(KEY2).allowMainnet, true);
  assert.equal(allowed.withKey(KEY2, { allowMainnet: false }).allowMainnet, false);
  // non-mainnet chain ids (Base Sepolia / anvil) are unaffected
  const sepolia = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 84532 });
  assert.equal((await sepolia.withdraw({ pollMs: 1 })).receipt.status, '0x1');
  const anvil = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
  assert.equal((await anvil.withdraw({ pollMs: 1 })).receipt.status, '0x1');
});

test('EvmRelayer fee fallbacks, gas overrides, wait:false and withKey', async () => {
  // eth_maxPriorityFeePerGas unsupported → tip falls back to 1 gwei; maxFee = 2*baseFee + tip
  {
    const client = new MockClient({ fees: 'noTipRpc' });
    const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
    const res = await relayer.withdraw({ pollMs: 1, gasLimit: 50000 });
    assert.equal(res.maxPriorityFeePerGas, 1_000_000_000n);
    assert.equal(res.maxFeePerGas, 2n * 1_000_000_000n + 1_000_000_000n);
    assert.equal(res.gasLimit, 50000n);
    assert.equal(client.methods().includes('eth_estimateGas'), false);
  }
  // no baseFee on latest block → maxFee = 2 * tip
  {
    const client = new MockClient({ fees: 'legacyNoBaseFee' });
    const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
    const res = await relayer.withdraw({ pollMs: 1 });
    assert.equal(res.maxFeePerGas, 3_000_000_000n); // 2 * 1.5 gwei
  }
  // explicit fee overrides skip fee discovery, nonce override honored, wait:false returns receipt null
  {
    const client = new MockClient();
    const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
    const res = await relayer.withdraw({ maxFeePerGas: 7n, maxPriorityFeePerGas: 3n, nonce: 42n, wait: false, gasLimit: 21000n });
    assert.equal(res.maxFeePerGas, 7n);
    assert.equal(res.maxPriorityFeePerGas, 3n);
    assert.equal(res.nonce, 42n);
    assert.equal(res.receipt, null);
    assert.equal(client.methods().includes('eth_getBlockByNumber'), false);
    assert.equal(client.methods().includes('eth_getTransactionCount'), false);
    assert.ok(client.methods().includes('eth_sendRawTransaction'));
  }
  // withKey shares the client, switches sender, keeps chainId
  {
    const client = new MockClient();
    const host = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
    const other = host.withKey(KEY2);
    assert.equal(other.client, client);
    assert.equal(other.address, ADDR2);
    assert.equal(other.chainId, 31337n);
    assert.equal(other.contract, CONTRACT);
    assert.equal(addressFromPrivateKey(KEY2), ADDR2);
  }
});

test('EvmRelayer read helpers decode eth_call results', async () => {
  const client = new MockClient();
  client.onCallView = (data) => {
    const sel = data.slice(0, 10);
    if (sel === SELECTORS.escrowOf) return '0x' + word64(12345n);
    if (sel === SELECTORS.credit) return '0x' + word64(777n);
    if (sel === SELECTORS.valEpoch) return '0x' + word64(3n);
    if (sel === SELECTORS.validators) return '0x' + '00'.repeat(12) + 'ab'.repeat(20);
    throw new Error('unexpected view ' + sel);
  };
  const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
  assert.equal(await relayer.getEscrow(SID), 12345n);
  assert.equal(await relayer.getCredit(ADDR1), 777n);
  assert.equal(await relayer.getValEpoch(), 3);
  assert.equal(await relayer.getValidator(3, 2), '0x' + 'ab'.repeat(20));
  const call = client.calls.find((c) => c.method === 'eth_call');
  assert.equal(call.params[0].to, CONTRACT);
  assert.equal(call.params[1], 'latest');
  assert.equal(call.params[0].data.slice(0, 10), SELECTORS.escrowOf);
});

test('EvmRelayer.settleFromPayload: builds tuple, signs with 3 validators, sends settle', async () => {
  const client = new MockClient();
  client.sessionReturn = encodeTestSessionReturn({ playerPool: 0n, stakePerPlayer: 0n });
  const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
  const descriptor = fixtureDescriptor();
  const payload = fixturePayload();
  const stateRoot = '55'.repeat(32);
  const scale = 10n ** 12n;
  const res = await relayer.settleFromPayload({
    descriptor, payload, stateRoot, rewardScale: scale, validatorKeys: [KEY1, KEY2, KEY11],
  }, { pollMs: 1 });
  // rewards[slot] for sorted miner ids [2,5,7,9]: miner 2 -> 100, miner 7 -> 300
  assert.deepEqual(res.settlement.rewards, [100n * scale, 0n, 300n * scale, 0n]);
  assert.equal(res.settlement.stateRoot, stateRoot);
  assert.equal(res.settlement.prize, 0n);
  assert.equal(res.settlement.totalFee, 15n);
  assert.equal(res.settlement.lastEpoch, 120);
  const expectedSettlement = buildEvmSettlement({ descriptor, settlement: payload, stateRoot, rewardScale: scale });
  assert.deepEqual(res.settlement, expectedSettlement);
  const expectedDigest = '0x' + bytesToHex(settlementDigest({ chainId: 31337, contract: CONTRACT, settlement: expectedSettlement }));
  assert.equal(res.digest, expectedDigest);
  assert.deepEqual(res.signers, [ADDR1, ADDR2, ADDR11]);
  assert.equal(res.sigs.length, 3);
  for (let i = 0; i < 3; i += 1) assert.equal(verifyDigest(res.signers[i], res.digest, res.sigs[i]), true);
  assert.equal(res.settlement.sessionId, SID);
  // tx data == settle calldata with those sigs; value 0; raw is a signed EIP-1559 tx
  assert.equal(res.data, '0x' + bytesToHex(encodeSettleCalldata({ sid: SID, settlement: expectedSettlement, sigs: res.sigs })));
  assert.equal(res.value, 0n);
  assert.ok(res.raw.startsWith('0x02'));
  assert.equal(res.receipt.status, '0x1');
});

test('EvmRelayer.settleFromPayload: out-of-band sigs path and missing-signature guard', async () => {
  const client = new MockClient();
  client.sessionReturn = encodeTestSessionReturn({ playerPool: 0n, stakePerPlayer: 0n });
  const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
  const descriptor = fixtureDescriptor();
  const payload = fixturePayload();
  const stateRoot = '66'.repeat(32);
  const settlement = buildEvmSettlement({ descriptor, settlement: payload, stateRoot });
  const signed = signSettlement({ chainId: 31337, contract: CONTRACT, settlement, validatorKeys: [KEY1, KEY2, KEY11] });
  const res = await relayer.settleFromPayload({ descriptor, payload, stateRoot, sigs: signed.sigs }, { pollMs: 1 });
  assert.equal(res.digest, null);
  assert.equal(res.signers, null);
  assert.deepEqual(res.sigs, signed.sigs);
  assert.equal(res.data, '0x' + bytesToHex(encodeSettleCalldata({ sid: SID, settlement, sigs: signed.sigs })));
  await assert.rejects(
    () => relayer.settleFromPayload({ descriptor, payload, stateRoot }, { pollMs: 1 }),
    /validatorKeys or sigs is required/,
  );
  // overdrawing payload is rejected before any tx is built
  await assert.rejects(() => relayer.settleFromPayload({
    descriptor,
    payload: fixturePayload({ rewards: [{ minerId: 2, epochs: 121, amount: '12001' }] }),
    stateRoot, validatorKeys: [KEY1, KEY2, KEY11],
  }, { pollMs: 1 }), /rewardBudget/);
});

test('EvmRelayer arbiter + governance calls encode the new entry points', async () => {
  const client = new MockClient();
  const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
  const settlement = sampleSettlement();

  const rdYes = await relayer.resolveDisputeSession({ sid: SID, uphold: true, settlement }, { pollMs: 1 });
  assert.equal(rdYes.data, '0x' + bytesToHex(encodeResolveDisputeCalldata({ sid: SID, uphold: true, settlement })));
  assert.equal(rdYes.data.slice(0, 10), SELECTORS.resolveDispute);
  assert.equal(rdYes.value, 0n);
  const rdNo = await relayer.resolveDisputeSession({ sid: SID, uphold: false, settlement }, { pollMs: 1 });
  assert.equal(rdNo.data, '0x' + bytesToHex(encodeResolveDisputeCalldata({ sid: SID, uphold: false, settlement })));

  const rf = await relayer.resolveFrozenSession({ sid: SID, rewards: [10n, 20n, 30n, 40n] }, { pollMs: 1 });
  assert.equal(rf.data, '0x' + bytesToHex(encodeResolveFrozenCalldata({ sid: SID, rewards: [10n, 20n, 30n, 40n] })));
  assert.equal(rf.data.slice(0, 10), SELECTORS.resolveFrozen);
  const rf2 = await relayer.resolveFrozenSession({ sid: SID, rewards: [1n, 2n, 3n, 4n], winner: 1 }, { pollMs: 1 });
  assert.equal(rf2.data, '0x' + bytesToHex(encodeResolveFrozenCalldata({ sid: SID, rewards: [1n, 2n, 3n, 4n], winner: 1 })));
  assert.equal(hexToBytes(rf2.data).length, 196);

  const addr = '0x' + 'ab'.repeat(20);
  const st = await relayer.setTreasury(addr, { pollMs: 1 });
  assert.equal(st.data, '0x' + bytesToHex(encodeSetTreasuryCalldata(addr)));
  assert.equal(st.value, 0n);
  const sa = await relayer.setArbiter(addr, { pollMs: 1 });
  assert.equal(sa.data, '0x' + bytesToHex(encodeSetArbiterCalldata(addr)));
  assert.equal(sa.value, 0n);
  const est = client.calls.filter((c) => c.method === 'eth_estimateGas');
  assert.equal(est.length, 6);
  assert.ok(est.every((c) => c.params[0].value === '0x0' && c.params[0].to === CONTRACT));
});

test('EvmRelayer governance views decode owner/arbiter/treasury/params', async () => {
  const client = new MockClient();
  const addrA = '0x' + '11'.repeat(20);
  const addrB = '0x' + '22'.repeat(20);
  const addrC = '0x' + '33'.repeat(20);
  client.onCallView = (data) => {
    const sel = data.slice(0, 10);
    if (sel === SELECTORS.owner) return '0x' + '00'.repeat(12) + addrA.slice(2);
    if (sel === SELECTORS.arbiter) return '0x' + '00'.repeat(12) + addrB.slice(2);
    if (sel === SELECTORS.treasury) return '0x' + '00'.repeat(12) + addrC.slice(2);
    if (sel === SELECTORS.challengeWindow) return '0x' + word64(3600n);
    if (sel === SELECTORS.challengeBond) return '0x' + word64(10n ** 16n);
    if (sel === SELECTORS.settleGrace) return '0x' + word64(86400n);
    throw new Error('unexpected view ' + sel);
  };
  const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
  assert.equal(await relayer.getOwner(), addrA);
  assert.equal(await relayer.getArbiter(), addrB);
  assert.equal(await relayer.getTreasury(), addrC);
  assert.equal(await relayer.getChallengeWindow(), 3600);
  assert.equal(await relayer.getChallengeBond(), 10n ** 16n);
  assert.equal(await relayer.getSettleGrace(), 86400);

  // contract-less relayer: views refuse clearly
  const deployer = new EvmRelayer({ client, privateKey: KEY1, chainId: 31337 });
  assert.equal(deployer.contract, null);
  await assert.rejects(() => deployer.callView('0x'), /contract address is required/);
});

test('extractArtifactBytecode reads repo artifact, Foundry and solc-standard artifact shapes', () => {
  const art = JSON.parse(fs.readFileSync(new URL('../contracts/PummelSettlement.artifact.json', import.meta.url), 'utf8'));
  const code = extractArtifactBytecode(art);
  assert.match(code, /^0x[0-9a-f]+$/);
  assert.equal(code, art.bytecode);
  assert.equal((code.length - 2) / 2, 15710);
  assert.equal(art.abi.length, 96);
  const solBytes = fs.readFileSync(new URL('../contracts/PummelSettlement.sol', import.meta.url));
  assert.equal(art.sourceSha256, sourceSha256OfBytes(solBytes), 'artifact sourceSha256 matches current .sol source bytes');
  const crlfBytes = Buffer.from(solBytes.toString('utf8').replace(/\r?\n/g, '\r\n'), 'utf8');
  assert.equal(sourceSha256OfBytes(crlfBytes), art.sourceSha256, 'artifact sourceSha256 is invariant to CRLF checkout line endings');
  for (const name of ['transferOwnership', 'acceptOwnership', 'setDisputeTimeout', 'expireFrozen', 'expireDisputed']) {
    assert.ok(art.abi.some((x) => x.type === 'function' && x.name === name), `ABI exposes ${name}`);
  }
  assert.ok(art.abi.some((x) => x.type === 'function' && x.name === 'mintPoints'));
  assert.ok(art.abi.some((x) => x.type === 'function' && x.name === 'points'));
  assert.ok(!art.abi.some((x) => x.type === 'receive' || x.type === 'fallback'), 'points-escrow contract has no ETH entry point');
  assert.ok(art.abi.filter((x) => x.type === 'function').every((x) => x.stateMutability !== 'payable'), 'no payable functions');
  assert.deepEqual(art.abi.find((x) => x.type === 'function' && x.name === 'resolveDispute').inputs.map((i) => i.type),
    ['bytes16', 'bool', 'tuple']);
  assert.equal(extractArtifactBytecode({ bytecode: { object: '0x60AB' } }), '0x60ab');
  assert.equal(extractArtifactBytecode({ evm: { bytecode: { object: '60AB' } } }), '0x60ab');
  assert.throws(() => extractArtifactBytecode(null), TypeError);
  assert.throws(() => extractArtifactBytecode({}), TypeError);
  assert.throws(() => extractArtifactBytecode({ bytecode: '0x600' }), RangeError);
  assert.throws(() => extractArtifactBytecode({ bytecode: '0xzz' }), RangeError);
  assert.throws(() => extractArtifactBytecode({ bytecode: '0x' }), RangeError);
});

test('EvmRelayer.deploySettlement sends a creation tx (no to) and reports the CREATE address', async () => {
  const predicted = computeCreateAddress(ADDR11, 5); // MockClient eth_getTransactionCount → 5
  const artifact = { bytecode: '0x6000600055' };
  const owner = '0x' + 'aa'.repeat(20);
  const arbiter = '0x' + 'bb'.repeat(20);
  const treasury = '0x' + 'cc'.repeat(20);

  {
    const client = new MockClient({ contractAddress: predicted });
    const deployer = new EvmRelayer({ client, privateKey: KEY11, chainId: 31337 });
    assert.equal(deployer.contract, null);
    assert.equal(deployer.address, ADDR11);
    const res = await deployer.deploySettlement({ artifact, owner, arbiter, treasury }, { pollMs: 1 });
    assert.equal(res.to, null);
    assert.equal(res.value, 0n);
    assert.equal(res.contract, predicted);
    assert.equal(res.predictedContract, predicted);
    assert.equal(res.owner, owner);
    assert.equal(res.arbiter, arbiter);
    assert.equal(res.treasury, treasury);
    assert.equal(res.chainId, '31337');
    assert.equal(res.nonce, 5n);
    assert.equal(res.data, '0x' + bytesToHex(encodeSettlementDeployData({ bytecode: '0x6000600055', owner, arbiter, treasury })));
    const est = client.calls.find((c) => c.method === 'eth_estimateGas').params[0];
    assert.equal('to' in est, false);
    assert.equal(est.from, ADDR11);
    assert.equal(est.data, res.data);
    assert.equal(est.value, '0x0');
    assert.ok(res.raw.startsWith('0x02'));
    assert.equal(res.receipt.contractAddress, predicted);
    assert.equal(res.receipt.status, '0x1');
  }
  // dryRun: no broadcast; contract stays null but predictedContract is still computed
  {
    const client = new MockClient();
    const deployer = new EvmRelayer({ client, privateKey: KEY11, chainId: 31337 });
    const dry = await deployer.deploySettlement({ artifact, owner, arbiter, treasury }, { dryRun: true });
    assert.equal(dry.receipt, null);
    assert.equal(dry.contract, null);
    assert.equal(dry.predictedContract, predicted);
    assert.equal(client.methods().includes('eth_sendRawTransaction'), false);
    assert.equal(client.methods().includes('eth_getTransactionReceipt'), false);
  }
  // a relayer already bound to a contract refuses to deploy
  {
    const client = new MockClient();
    const bound = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY11, chainId: 31337 });
    await assert.rejects(() => bound.deploySettlement({ artifact, owner, arbiter, treasury }), /without contract/);
  }
});

test('evm-relayer CLI exports Safe calldata for withdraw, resolve-frozen and resolve-dispute', () => {
  const run = (args) => {
    const res = spawnSync(process.execPath, ['scripts/evm-relayer.mjs', ...args], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  };
  const batch = run(['governance-calldata', 'withdraw', '--contract', CONTRACT, '--batch-only']);
  assert.deepEqual(batch, [{ to: CONTRACT, value: '0', data: SELECTORS.withdraw }]);

  const frozen = run([
    'safe-calldata', 'resolve-frozen', '--contract', CONTRACT, '--sid', SID,
    '--rewards', '1,2,3,4', '--winner', '0',
  ]);
  assert.equal(frozen.action, 'resolve-frozen');
  assert.equal(frozen.selector, SELECTORS.resolveFrozen);
  assert.equal(frozen.safeBatch[0].data, frozen.data);
  assert.equal((frozen.data.length - 2) / 2, 196);
  assert.deepEqual(frozen.rewards, ['1', '2', '3', '4']);
  assert.equal('prize' in frozen, false);
  assert.equal(frozen.winner, 0);
  // v4 default winner is 255 (refund every joined seat)
  const frozenDefault = run([
    'governance-calldata', 'resolve-frozen', '--contract', CONTRACT, '--sid', SID,
    '--rewards', '1,2,3,4',
  ]);
  assert.equal(frozenDefault.winner, 255);
  assert.equal(frozenDefault.selector, SELECTORS.resolveFrozen);
  // invalid seat / legacy prize flag rejected
  const badWinner = spawnSync(process.execPath, ['scripts/evm-relayer.mjs', 'governance-calldata', 'resolve-frozen',
    '--contract', CONTRACT, '--sid', SID, '--rewards', '1,2,3,4', '--winner', '8'], { encoding: 'utf8' });
  assert.notEqual(badWinner.status, 0);
  assert.match(badWinner.stderr, /--winner must be a seat 0\.\.7 or 255/);
  const legacyPrize = spawnSync(process.execPath, ['scripts/evm-relayer.mjs', 'governance-calldata', 'resolve-frozen',
    '--contract', CONTRACT, '--sid', SID, '--rewards', '1,2,3,4', '--prize', '5'], { encoding: 'utf8' });
  assert.notEqual(legacyPrize.status, 0);
  assert.match(legacyPrize.stderr, /--prize was removed/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-safe-calldata-'));
  try {
    const descriptorPath = path.join(dir, 'descriptor.json');
    const payloadPath = path.join(dir, 'payload.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      sessionIdHex: SID,
      rulesHash: 'aa'.repeat(32),
      genesisHashHex: 'bb'.repeat(32),
      rewardPerEpoch: 100,
      miners: [{ id: 7 }, { id: 2 }, { id: 9 }, { id: 5 }],
    }));
    fs.writeFileSync(payloadPath, JSON.stringify(fixturePayload()));
    const dispute = run([
      'governance-calldata', 'resolve-dispute', '--contract', CONTRACT, '--sid', SID, '--uphold', 'true',
      '--descriptor', descriptorPath, '--settlement', payloadPath, '--state-root', '66'.repeat(32),
    ]);
    assert.equal(dispute.action, 'resolve-dispute');
    assert.equal(dispute.selector, SELECTORS.resolveDispute);
    assert.equal(dispute.uphold, true);
    assert.equal(dispute.safeBatch[0].to, CONTRACT);
    assert.equal(dispute.safeBatch[0].value, '0');
    assert.equal(dispute.safeBatch[0].data, dispute.data);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evm-relayer CLI sync-record refreshes roles/params from read-only RPC and respects --dry-run', async () => {
  const owner = '0x' + '11'.repeat(20);
  const arbiter = '0x' + '22'.repeat(20);
  const treasury = '0x' + '33'.repeat(20);
  const validators = [1, 2, 3, 4].map((i) => '0x' + String(i).padStart(2, '0').repeat(20));
  const oldOwner = '0x' + '99'.repeat(20);
  const addrWord = (addr) => '0x' + '0'.repeat(24) + addr.slice(2);
  const uintWord = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const call = JSON.parse(body);
      let result;
      try {
        if (call.method === 'eth_chainId') result = '0x14a34';
        else if (call.method === 'eth_call') {
          const data = String(call.params[0].data).toLowerCase();
          const sel = data.slice(0, 10);
          if (sel === SELECTORS.owner) result = addrWord(owner);
          else if (sel === SELECTORS.arbiter) result = addrWord(arbiter);
          else if (sel === SELECTORS.treasury) result = addrWord(treasury);
          else if (sel === SELECTORS.challengeWindow) result = uintWord(3600);
          else if (sel === SELECTORS.challengeBond) result = uintWord(10n ** 15n);
          else if (sel === SELECTORS.settleGrace) result = uintWord(600);
          else if (sel === SELECTORS.valEpoch) result = uintWord(2);
          else if (sel === SELECTORS.validators) result = addrWord(validators[Number(BigInt(data.slice(-64)))]);
          else throw new Error(`unexpected selector ${sel}`);
        } else throw new Error(`unexpected RPC ${call.method}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
      } catch (err) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, error: { code: -32000, message: err.message } }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-sync-record-'));
  const recordPath = path.join(dir, 'base-sepolia.json');
  const initial = {
    version: 1,
    network: 'base-sepolia',
    chainId: '84532',
    contract: CONTRACT,
    deployer: '0x' + '55'.repeat(20),
    owner: oldOwner,
    arbiter: oldOwner,
    treasury: oldOwner,
    validators: null,
    challengeWindow: null,
    challengeBond: null,
    settleGrace: null,
    txHash: '0x' + 'ab'.repeat(32),
    deployedAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    resumed: false,
  };
  fs.writeFileSync(recordPath, JSON.stringify(initial, null, 2) + '\n');
  const execFileAsync = promisify(execFile);
  try {
    const dry = await execFileAsync(process.execPath, [
      'scripts/evm-relayer.mjs', 'sync-record', '--record', recordPath, '--rpc', `http://127.0.0.1:${port}`, '--dry-run',
    ]);
    const dryOut = JSON.parse(dry.stdout);
    assert.equal(dryOut.dryRun, true);
    assert.equal(dryOut.changed, true);
    assert.equal(dryOut.proposed.owner, owner);
    assert.equal(dryOut.proposed.txHash, initial.txHash);
    assert.deepEqual(JSON.parse(fs.readFileSync(recordPath, 'utf8')), initial);

    const real = await execFileAsync(process.execPath, [
      'scripts/evm-relayer.mjs', 'sync-record', '--record', recordPath, '--rpc', `http://127.0.0.1:${port}`,
    ]);
    const out = JSON.parse(real.stdout);
    assert.equal(out.dryRun, false);
    assert.equal(out.changes.validators.from, null);
    const updated = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.equal(updated.owner, owner);
    assert.equal(updated.arbiter, arbiter);
    assert.equal(updated.treasury, treasury);
    assert.deepEqual(updated.validators, validators);
    assert.equal(updated.challengeWindow, '3600');
    assert.equal(updated.challengeBond, '1000000000000000');
    assert.equal(updated.settleGrace, '600');
    assert.equal(updated.deployer, initial.deployer);
    assert.equal(updated.txHash, initial.txHash);
    assert.equal(updated.deployedAt, initial.deployedAt);
    assert.notEqual(updated.updatedAt, initial.updatedAt);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('EvmRelayer encodes governance-hardening methods and reads new views via mock RPC', async () => {
  const client = new MockClient();
  const relayer = new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 });
  const target = '0x1111111111111111111111111111111111111111';

  const t = await relayer.transferOwnership(target, { pollMs: 1 });
  assert.equal(t.data.slice(0, 10), SELECTORS.transferOwnership);
  assert.equal(t.data.length, 2 + 36 * 2);

  const a = await relayer.acceptOwnership({ pollMs: 1 });
  assert.equal(a.data, SELECTORS.acceptOwnership);

  const s = await relayer.setDisputeTimeout({ timeout: 86400 }, { pollMs: 1 });
  assert.equal(s.data.slice(0, 10), SELECTORS.setDisputeTimeout);
  assert.equal(s.data.length, 2 + 36 * 2);

  const ef = await relayer.expireFrozenSession({ sid: SID }, { pollMs: 1 });
  assert.equal(ef.data.slice(0, 10), SELECTORS.expireFrozen);

  const st = sampleSettlement();
  const ed = await relayer.expireDisputedSession({ sid: SID, settlement: st }, { pollMs: 1 });
  assert.equal(ed.data.slice(0, 10), SELECTORS.expireDisputed);
  assert.equal(ed.data.length, 2 + 452 * 2);

  // Views via callView
  const addrWord = (addr) => `0x${addr.slice(2).padStart(64, '0')}`;
  const uintWord = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
  client.onCallView = (dataHex) => {
    const data = String(dataHex).toLowerCase();
    const sel = data.slice(0, 10);
    if (sel === SELECTORS.pendingOwner) return addrWord(target);
    if (sel === SELECTORS.disputeTimeout) return uintWord(86400);
    if (sel === SELECTORS.MIN_DISPUTE_TIMEOUT) return uintWord(86400);
    throw new Error('unexpected view selector ' + sel);
  };
  assert.equal(await relayer.getPendingOwner(), target.toLowerCase());
  assert.equal(await relayer.getDisputeTimeout(), 86400);
  assert.equal(await relayer.getMinDisputeTimeout(), 86400);
});

test('evm-relayer CLI exports governance-calldata and offline/direct dry-run calldata for new governance actions', () => {
  const run = (args) => {
    const res = spawnSync(process.execPath, ['scripts/evm-relayer.mjs', ...args], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  };
  const target = '0x1111111111111111111111111111111111111111';
  const t = run(['governance-calldata', 'transfer-ownership', '--to', target, '--contract', CONTRACT, '--chain-id', '31337']);
  assert.equal(t.selector, SELECTORS.transferOwnership);
  assert.equal(t.next, target);
  assert.deepEqual(t.safeBatch, [{ to: CONTRACT, value: '0', data: t.data }]);

  const cancel = run(['safe-calldata', 'transfer-ownership', '--to', '0x0000000000000000000000000000000000000000', '--contract', CONTRACT]);
  assert.equal(cancel.selector, SELECTORS.transferOwnership);
  assert.equal(cancel.data, cancel.safeBatch[0].data);

  const sdt = run(['governance-calldata', 'set-dispute-timeout', '--dispute-timeout', '86400', '--contract', CONTRACT]);
  assert.equal(sdt.selector, SELECTORS.setDisputeTimeout);
  assert.equal(sdt.disputeTimeout, '86400');
  assert.equal(sdt.value, '0');

  const ao = run(['governance-calldata', 'accept-ownership', '--contract', CONTRACT]);
  assert.equal(ao.selector, SELECTORS.acceptOwnership);
  assert.equal(ao.data, SELECTORS.acceptOwnership);
  assert.deepEqual(ao.safeBatch, [{ to: CONTRACT, value: '0', data: ao.data }]);

  // Direct permissionless CLI commands build the right calldata in --dry-run (no broadcast).
  const dry = (args) => run([
    ...args, '--rpc', 'http://127.0.0.1:1', '--chain-id', '31337', '--contract', CONTRACT, '--key', KEY1,
    '--gas-limit', '200000', '--max-fee', '2000000000', '--priority-fee', '1000000', '--nonce', '0', '--dry-run',
  ]);
  const toCli = dry(['transfer-ownership', '--to', target]);
  assert.equal(toCli.tx.data.slice(0, 10), SELECTORS.transferOwnership);
  const aoCli = dry(['accept-ownership']);
  assert.equal(aoCli.data, SELECTORS.acceptOwnership);
  const sdtCli = dry(['set-dispute-timeout', '--dispute-timeout', '172800']);
  assert.equal(sdtCli.data.slice(0, 10), SELECTORS.setDisputeTimeout);
  const efCli = dry(['expire-frozen', '--sid', SID]);
  assert.equal(efCli.data.slice(0, 10), SELECTORS.expireFrozen);

  // expire-disputed needs the certificate fields; use descriptor + payload fixtures on disk
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-expiredisputed-cli-'));
  try {
    const descriptorPath = path.join(dir, 'descriptor.json');
    const payloadPath = path.join(dir, 'payload.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      sessionIdHex: SID,
      rulesHash: 'aa'.repeat(32),
      genesisHashHex: 'bb'.repeat(32),
      rewardPerEpoch: 100,
      miners: [{ id: 7 }, { id: 2 }, { id: 9 }, { id: 5 }],
    }));
    fs.writeFileSync(payloadPath, JSON.stringify(fixturePayload()));
    const edCli = dry([
      'expire-disputed', '--sid', SID, '--descriptor', descriptorPath,
      '--settlement', payloadPath, '--state-root', '66'.repeat(32),
    ]);
    assert.equal(edCli.tx.data.slice(0, 10), SELECTORS.expireDisputed);
    assert.equal(edCli.tx.data.length, 2 + 452 * 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evm-relayer CLI info reports pendingOwner and disputeTimeout alongside existing fields', async () => {
  const owner = '0x' + '11'.repeat(20);
  const pending = '0x' + '77'.repeat(20);
  const arbiter = '0x' + '22'.repeat(20);
  const treasury = '0x' + '33'.repeat(20);
  const validators = [1, 2, 3, 4].map((i) => '0x' + String(i).padStart(2, '0').repeat(20));
  const addrWord = (addr) => '0x' + '0'.repeat(24) + addr.slice(2);
  const uintWord = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const call = JSON.parse(body);
      let result;
      try {
        if (call.method === 'eth_chainId') result = '0x7a69';
        else if (call.method === 'eth_call') {
          const sel = String(call.params[0].data).toLowerCase().slice(0, 10);
          if (sel === SELECTORS.owner) result = addrWord(owner);
          else if (sel === SELECTORS.pendingOwner) result = addrWord(pending);
          else if (sel === SELECTORS.arbiter) result = addrWord(arbiter);
          else if (sel === SELECTORS.treasury) result = addrWord(treasury);
          else if (sel === SELECTORS.challengeWindow) result = uintWord(3600);
          else if (sel === SELECTORS.challengeBond) result = uintWord(100);
          else if (sel === SELECTORS.settleGrace) result = uintWord(600);
          else if (sel === SELECTORS.disputeTimeout) result = uintWord(172800);
          else if (sel === SELECTORS.valEpoch) result = uintWord(1);
          else if (sel === SELECTORS.validators) result = addrWord(validators[Number(BigInt(call.params[0].data.slice(-64)))]);
          else throw new Error('unexpected selector ' + sel);
        } else throw new Error('unexpected RPC ' + call.method);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
      } catch (err) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, error: { code: -32000, message: err.message } }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [
      'scripts/evm-relayer.mjs', 'info', '--rpc', `http://127.0.0.1:${port}`, '--contract', CONTRACT,
    ], { encoding: 'utf8' });
    const info = JSON.parse(stdout);
    assert.equal(info.owner.toLowerCase(), owner);
    assert.equal(info.pendingOwner.toLowerCase(), pending);
    assert.equal(info.disputeTimeout, 172800);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('evm-relayer CLI sign supports --validator-key-env (keys stay out of argv, mutually exclusive with --validator-key)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-sign-env-'));
  try {
    const descriptorPath = path.join(dir, 'descriptor.json');
    const payloadPath = path.join(dir, 'payload.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      sessionIdHex: SID,
      rulesHash: 'aa'.repeat(32),
      genesisHashHex: 'bb'.repeat(32),
      rewardPerEpoch: 100,
      miners: [{ id: 7 }, { id: 2 }, { id: 9 }, { id: 5 }],
    }));
    fs.writeFileSync(payloadPath, JSON.stringify(fixturePayload()));
    const baseArgs = [
      'scripts/evm-relayer.mjs', 'sign', '--chain-id', '31337', '--contract', CONTRACT,
      '--descriptor', descriptorPath, '--settlement', payloadPath, '--state-root', '66'.repeat(32),
    ];
    const k1 = KEY1;
    const k2 = '0x' + '22'.repeat(32);
    const r1 = spawnSync(process.execPath, [...baseArgs, '--validator-key-env', 'TEST_SIGN_K1', '--validator-key-env', 'TEST_SIGN_K2'], {
      encoding: 'utf8', env: { ...process.env, TEST_SIGN_K1: k1, TEST_SIGN_K2: k2 },
    });
    assert.equal(r1.status, 0, r1.stderr);
    const out = JSON.parse(r1.stdout);
    assert.equal(out.sigs.length, 2);
    assert.equal(out.signers[0].toLowerCase(), addressFromPrivateKey(k1).toLowerCase());
    assert.equal(out.signers[1].toLowerCase(), addressFromPrivateKey(k2).toLowerCase());
    assert.ok(!r1.args?.some?.((a) => String(a).includes(k1.slice(2))));

    // mutual exclusion with --validator-key
    const mix = spawnSync(process.execPath, [...baseArgs, '--validator-key', k1, '--validator-key-env', 'TEST_SIGN_K2'], {
      encoding: 'utf8', env: { ...process.env, TEST_SIGN_K2: k2 },
    });
    assert.notEqual(mix.status, 0);
    assert.match(mix.stderr, /only one of|mutually exclusive|not both|--validator-key/);

    // missing env variable fails clearly
    const miss = spawnSync(process.execPath, [...baseArgs, '--validator-key-env', 'TEST_SIGN_MISSING_VAR'], {
      encoding: 'utf8', env: { ...process.env, TEST_SIGN_MISSING_VAR: '' },
    });
    assert.notEqual(miss.status, 0);
    assert.match(miss.stderr, /TEST_SIGN_MISSING_VAR/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evm-relayer CLI open supports v4 --seat-wallets / --stake-per-player and rejects --prize', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-open-v4-'));
  try {
    const descriptorPath = path.join(dir, 'descriptor.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      sessionIdHex: SID, rulesHash: 'aa'.repeat(32), genesisHashHex: 'bb'.repeat(32),
      rewardPerEpoch: 100, miners: [{ id: 7 }, { id: 2 }, { id: 9 }, { id: 5 }],
    }));
    const second = '0x' + '22'.repeat(20);
    const seats = [ADDR1, second].join(',');
    const base = [
      'scripts/evm-relayer.mjs', 'open', '--rpc', 'http://127.0.0.1:1', '--chain-id', '31337',
      '--contract', CONTRACT, '--key', KEY1, '--descriptor', descriptorPath,
      '--gas-limit', '200000', '--max-fee', '2000000000', '--priority-fee', '1000000', '--nonce', '0', '--dry-run',
    ];
    const res = spawnSync(process.execPath, [
      ...base, '--seat-wallets', seats, '--stake-per-player', '25',
      '--deadline', '2000000000', '--reward-budget', '1000',
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout);
    assert.equal((out.tx.data.length - 2) / 2, 516);
    assert.equal(out.tx.data.slice(0, 10), SELECTORS.open);
    assert.equal(out.pointsRequired, '1035'); // 1000 budget + 25 stake + 10 feeCreate
    assert.equal(out.params.seatWallets.length, 8);
    assert.equal(out.params.seatWallets[1], second);
    assert.equal(out.params.seatWallets[2], '0x' + '00'.repeat(20));

    // --host-address + --player1 path
    const legacyStyle = spawnSync(process.execPath, [
      ...base, '--host-address', ADDR1, '--player1', second, '--deadline', '2000000000',
    ], { encoding: 'utf8' });
    assert.equal(legacyStyle.status, 0, legacyStyle.stderr || legacyStyle.stdout);
    assert.equal(JSON.parse(legacyStyle.stdout).params.seatWallets[1], second);

    // --prize removed for open
    const bad = spawnSync(process.execPath, [
      ...base, '--seat-wallets', seats, '--deadline', '2000000000', '--prize', '5',
    ], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /--prize was removed from open in v4/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evm-relayer CLI settle rejects --validator-key-env with explicit offline-sign hint and sign trims env values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-settle-env-'));
  try {
    const descriptorPath = path.join(dir, 'd.json');
    const payloadPath = path.join(dir, 'p.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      sessionIdHex: SID, rulesHash: 'aa'.repeat(32), genesisHashHex: 'bb'.repeat(32),
      rewardPerEpoch: 100, miners: [{ id: 7 }, { id: 2 }, { id: 9 }, { id: 5 }],
    }));
    fs.writeFileSync(payloadPath, JSON.stringify(fixturePayload()));

    const s = spawnSync(process.execPath, [
      'scripts/evm-relayer.mjs', 'settle', '--rpc', 'http://127.0.0.1:1', '--chain-id', '31337',
      '--contract', CONTRACT, '--key', KEY1, '--descriptor', descriptorPath, '--settlement', payloadPath,
      '--state-root', '66'.repeat(32), '--validator-key-env', 'SETTLE_VK',
    ], { encoding: 'utf8', env: { ...process.env, SETTLE_VK: KEY1 } });
    assert.notEqual(s.status, 0);
    assert.match(s.stderr, /settle does not support --validator-key-env/);
    assert.match(s.stderr, /sign/);

    const baseSign = [
      'scripts/evm-relayer.mjs', 'sign', '--chain-id', '31337', '--contract', CONTRACT,
      '--descriptor', descriptorPath, '--settlement', payloadPath, '--state-root', '66'.repeat(32),
      '--validator-key-env', 'SIGN_WS_KEY',
    ];
    const wsOnly = spawnSync(process.execPath, baseSign, { encoding: 'utf8', env: { ...process.env, SIGN_WS_KEY: '   \t ' } });
    assert.notEqual(wsOnly.status, 0);
    assert.match(wsOnly.stderr, /SIGN_WS_KEY/);

    const padded = spawnSync(process.execPath, baseSign, { encoding: 'utf8', env: { ...process.env, SIGN_WS_KEY: '  ' + KEY1 + '  ' } });
    assert.equal(padded.status, 0, `trimmed env key should work: ${padded.stderr}`);
    assert.equal(JSON.parse(padded.stdout).signers[0].toLowerCase(), addressFromPrivateKey(KEY1).toLowerCase());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EvmRelayer.settleSession prechecks getSession state/prize/totalFee via eth_call before any gas or broadcast', async () => {
  const sigs = [KEY1, KEY2, KEY11].map(() => '0x' + 'ab'.repeat(65));
  const mk = (sessOverrides) => {
    const client = new MockClient();
    client.sessionReturn = encodeTestSessionReturn(sessOverrides);
    return { client, relayer: new EvmRelayer({ client, contract: CONTRACT, privateKey: KEY1, chainId: 31337 }) };
  };

  // Valid Active session: precheck eth_call happens before estimateGas / sendRawTransaction.
  {
    const { client, relayer } = mk({ state: 2 });
    await relayer.settleSession({ sid: SID, settlement: sampleSettlement(), sigs }, { pollMs: 1 });
    const methods = client.methods();
    const idxCall = client.calls.findIndex((c) => c.method === 'eth_call' && String(c.params[0].data).slice(0, 10) === ('0x' + bytesToHex(encodeGetSessionCalldata({ sid: SID }).slice(0, 4))));
    assert.ok(idxCall >= 0, 'precheck issues eth_call getSession');
    assert.equal(client.calls[idxCall].params[0].to, CONTRACT);
    assert.ok(idxCall < methods.indexOf('eth_estimateGas'), 'precheck runs before eth_estimateGas');
    assert.ok(idxCall < methods.indexOf('eth_sendRawTransaction'), 'precheck runs before eth_sendRawTransaction');
  }
  // Pending finalize (state=3) is also allowed by contract settle().
  {
    const { relayer } = mk({ state: 3 });
    const res = await relayer.settleSession({ sid: SID, settlement: sampleSettlement(), sigs: [] }, { pollMs: 1 });
    assert.equal(res.receipt.status, '0x1');
  }
  // Disallowed states reject fail-fast without estimating or broadcasting.
  for (const st of [0, 1, 4, 5, 6, 7]) {
    const { client, relayer } = mk({ state: st });
    await assert.rejects(
      () => relayer.settleSession({ sid: SID, settlement: sampleSettlement(), sigs }, { pollMs: 1 }),
      /state|BadState/,
    );
    assert.equal(client.methods().includes('eth_estimateGas'), false, `state ${st} must not estimate gas`);
    assert.equal(client.methods().includes('eth_sendRawTransaction'), false, `state ${st} must not broadcast`);
  }
  // Pool mismatch rejects before gas/broadcast.
  {
    const { client, relayer } = mk({ state: 2, playerPool: 499n });
    await assert.rejects(
      () => relayer.settleSession({ sid: SID, settlement: sampleSettlement(), sigs }, { pollMs: 1 }),
      /playerPool|BadPrizePool/,
    );
    assert.equal(client.methods().includes('eth_sendRawTransaction'), false);
    assert.equal(client.methods().includes('eth_estimateGas'), false);
  }
  // Expected totalFee = feeCreate + (popcount(joinedMask)-1)*feeJoin must match settlement.totalFee.
  {
    const { client, relayer } = mk({ state: 2, feeCreate: 20n }); // expected 20 + 5 = 25 != 15
    await assert.rejects(
      () => relayer.settleSession({ sid: SID, settlement: sampleSettlement(), sigs }, { pollMs: 1 }),
      /totalFee|BadFeeTotal/,
    );
    assert.equal(client.methods().includes('eth_sendRawTransaction'), false);
    assert.equal(client.methods().includes('eth_estimateGas'), false);
  }
  // Partial-join popcount still drives expected fee on-chain (joinedMask 0b1 -> popcount 1 -> feeCreate only).
  {
    const { relayer } = mk({ state: 3, joinedMask: 1n, playerPool: 500n, feeCreate: 15n, feeJoin: 5n });
    await relayer.settleSession({ sid: SID, settlement: { ...sampleSettlement(), totalFee: 15n }, sigs: [] }, { pollMs: 1 });
  }
});

test('evm-relayer CLI open --seat-wallets accepts JSON array string and JSON file array, zero-padded to 8', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-open-seats-json-'));
  try {
    const descriptorPath = path.join(dir, 'descriptor.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      sessionIdHex: SID, rulesHash: 'aa'.repeat(32), genesisHashHex: 'bb'.repeat(32),
      rewardPerEpoch: 100, miners: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }],
    }));
    const second = '0x' + '22'.repeat(20);
    const third = '0x' + '33'.repeat(20);
    const base = [
      'scripts/evm-relayer.mjs', 'open', '--rpc', 'http://127.0.0.1:1', '--chain-id', '31337',
      '--contract', CONTRACT, '--key', KEY1, '--descriptor', descriptorPath,
      '--gas-limit', '200000', '--max-fee', '2000000000', '--priority-fee', '1000000', '--nonce', '0', '--dry-run',
      '--stake-per-player', '25', '--deadline', '2000000000', '--reward-budget', '1000',
    ];

    const fromStr = spawnSync(process.execPath, [
      ...base, '--seat-wallets', JSON.stringify([ADDR1, second]),
    ], { encoding: 'utf8' });
    assert.equal(fromStr.status, 0, fromStr.stderr || fromStr.stdout);
    const outStr = JSON.parse(fromStr.stdout);
    assert.deepEqual(outStr.params.seatWallets.slice(0, 3), [ADDR1.toLowerCase(), second, '0x' + '00'.repeat(20)]);
    assert.equal(outStr.params.seatWallets.length, 8);

    const seatsFile = path.join(dir, 'seats.json');
    fs.writeFileSync(seatsFile, JSON.stringify([ADDR1, second, third]));
    const fromFile = spawnSync(process.execPath, [...base, '--seat-wallets', seatsFile], { encoding: 'utf8' });
    assert.equal(fromFile.status, 0, fromFile.stderr || fromFile.stdout);
    const outFile = JSON.parse(fromFile.stdout);
    assert.deepEqual(outFile.params.seatWallets.slice(0, 4), [ADDR1.toLowerCase(), second, third, '0x' + '00'.repeat(20)]);
    assert.equal(outFile.params.seatWallets.length, 8);

    // Invalid JSON array (empty or >8 or non-address) fails cleanly.
    const emptyFile = path.join(dir, 'empty.json');
    fs.writeFileSync(emptyFile, '[]');
    const badEmpty = spawnSync(process.execPath, [...base, '--seat-wallets', emptyFile], { encoding: 'utf8' });
    assert.notEqual(badEmpty.status, 0);
    assert.match(badEmpty.stderr, /--seat-wallets/);

    const badJson = spawnSync(process.execPath, [...base, '--seat-wallets', '[not-json]'], { encoding: 'utf8' });
    assert.notEqual(badJson.status, 0);
    assert.match(badJson.stderr, /--seat-wallets/);

    const tooMany = spawnSync(process.execPath, [...base, '--seat-wallets', JSON.stringify(new Array(9).fill(ADDR1))], { encoding: 'utf8' });
    assert.notEqual(tooMany.status, 0);
    assert.match(tooMany.stderr, /--seat-wallets/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('descriptorFromJson enforces version:4 required fields and seatWallets while keeping version:1 compat', () => {
  const addr2 = '0x' + '22'.repeat(20);
  const zero = '0x' + '00'.repeat(20);
  const seats = [ADDR1, addr2, zero, zero, zero, zero, zero, zero];
  const v4 = {
    version: 4, sessionIdHex: '11'.repeat(16), rulesHash: 'aa'.repeat(32), genesisHashHex: 'bb'.repeat(32),
    rewardPerEpoch: 0, seatWallets: seats, humanCount: 2, nonzeroMask: 3,
    stakePerPlayer: '25', playerPool: '50', totalFee: '15', feeCreate: '10', feeJoin: '5',
  };
  const okRound = descriptorFromJson(v4);
  assert.equal(String(okRound.playerPool), '50');
  assert.equal(okRound.humanCount, 2);

  assert.throws(() => descriptorFromJson({ ...v4, seatWallets: undefined }), /seatWallets/);
  for (const missingField of ['stakePerPlayer', 'playerPool', 'totalFee', 'feeCreate', 'feeJoin']) {
    const broken = { ...v4, [missingField]: undefined };
    assert.throws(() => descriptorFromJson(broken), undefined, `version:4 missing ${missingField} must throw`);
  }

  // Legacy version:1 with seatWallets keeps optional-field compatibility.
  const v1Partial = { ...v4, version: 1, feeJoin: undefined };
  assert.doesNotThrow(() => descriptorFromJson(v1Partial), 'version:1 with seatWallets remains optional-field compatible');
});

test('evm-relayer CLI open rejects CSV --seat-wallets with empty segments instead of shifting seats', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-open-seats-csv-empty-'));
  try {
    const descriptorPath = path.join(dir, 'descriptor.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      sessionIdHex: SID, rulesHash: 'aa'.repeat(32), genesisHashHex: 'bb'.repeat(32),
      rewardPerEpoch: 100, miners: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }],
    }));
    const base = [
      'scripts/evm-relayer.mjs', 'open', '--rpc', 'http://127.0.0.1:1', '--chain-id', '31337',
      '--contract', CONTRACT, '--key', KEY1, '--descriptor', descriptorPath,
      '--gas-limit', '200000', '--max-fee', '2000000000', '--priority-fee', '1000000', '--nonce', '0', '--dry-run',
      '--stake-per-player', '25', '--deadline', '2000000000', '--reward-budget', '1000',
    ];
    for (const csv of [`${ADDR1},,${ADDR1}`, `,${ADDR1}`, `${ADDR1},`]) {
      const res = spawnSync(process.execPath, [...base, '--seat-wallets', csv], { encoding: 'utf8' });
      assert.notEqual(res.status, 0, `CSV '${csv}' with empty seat segment must fail`);
      assert.match(res.stderr, /--seat-wallets/);
    }
    const addr2 = '0x' + '22'.repeat(20);
    const good = spawnSync(process.execPath, [...base, '--seat-wallets', `${ADDR1},${addr2}`], { encoding: 'utf8' });
    assert.equal(good.status, 0, good.stderr || good.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C3-dedup: descriptorToJson and descriptorFromJson share V4 field writer and keep exact output shapes', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/chain/evm-descriptor.js', import.meta.url), 'utf8');
  const toJsonStart = src.indexOf('export function descriptorToJson(');
  const fromJsonStart = src.indexOf('export function descriptorFromJson(');
  assert.ok(toJsonStart >= 0 && fromJsonStart > toJsonStart);
  assert.ok(src.slice(toJsonStart, fromJsonStart).includes('writeV4Fields('), 'descriptorToJson uses shared writeV4Fields helper');
  assert.ok(src.slice(fromJsonStart).includes('writeV4Fields('), 'descriptorFromJson uses shared writeV4Fields helper');

  const addr2 = '0x' + '22'.repeat(20);
  const seats = [ADDR1, addr2, '0x' + '00'.repeat(20), '0x' + '00'.repeat(20), '0x' + '00'.repeat(20), '0x' + '00'.repeat(20), '0x' + '00'.repeat(20), '0x' + '00'.repeat(20)];
  const desc = {
    sessionIdHex: '33'.repeat(16), rulesHash: new Uint8Array(32).fill(0xaa), genesisHashHex: 'bb'.repeat(32),
    params: { rewardPerEpoch: 5 }, escrowRef: null, players: [], miners: [],
    seatWallets: seats, humanCount: 2, stakePerPlayer: 25n, feeCreate: 10n, feeJoin: 5n, rewardBudget: 100n,
  };
  const json = descriptorToJson(desc);
  assert.equal(json.version, 4);
  assert.equal(json.playerPool, '50');
  assert.equal(json.totalFee, '15');
  assert.equal(json.nonzeroMask, 3);
  assert.ok(json.seatWallets && json.stakePerPlayer === '25' && json.feeCreate === '10' && json.feeJoin === '5' && json.rewardBudget === '100');
  const round = descriptorFromJson(json);
  assert.equal(String(round.playerPool), '50');
  assert.equal(String(round.totalFee), '15');
  assert.equal('nonzeroMask' in round, false, 'descriptorFromJson output shape intentionally omits nonzeroMask (compat)');
  assert.equal('version' in round, false, 'descriptorFromJson output shape keeps no version field (compat)');
});
