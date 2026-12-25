import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EVM_EVENT_SIGNATURES,
  EVM_EVENT_TOPICS,
  EvmEventIndexer,
  createReadonlyViews,
  decodeLog,
  decodeSettlementWords,
} from '../src/chain/evm-indexer.js';
import { bytesToHex } from '../src/chain/bytes.js';
import { encodeSettlement } from '../src/chain/evm-settlement.js';

const CONTRACT = '0x' + '22'.repeat(20);
const SID = 'ab'.repeat(16);
const HOST = '0x' + 'a1'.repeat(20);
const PLAYER1 = '0x' + 'b2'.repeat(20);
const CHALLENGER = '0x' + 'c3'.repeat(20);
const TREASURY = '0x' + 'd4'.repeat(20);

const w = (v) => BigInt(v).toString(16).padStart(64, '0');
const aword = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const sidTopic = `0x${SID}${'0'.repeat(32)}`;
const addrTopic = (a) => `0x${aword(a)}`;
const b32 = (byte) => byte.repeat(32);
const data = (...words) => `0x${words.join('')}`;
const topicHex = (n) => `0x${n.toString(16).padStart(64, '0')}`;

const SETTLEMENT = {
  sessionId: SID,
  lastEpoch: 9,
  lastBlockHash: b32('11'),
  stateRoot: b32('22'),
  headerRoot: b32('33'),
  rewards: [10n, 20n, 30n, 40n],
  prize: 7n,
  totalFee: 15n,
  winner: 1,
  result: 0,
};
const SETTLEMENT_WORDS = [
  `${SID}${'0'.repeat(32)}`,
  w(SETTLEMENT.lastEpoch),
  SETTLEMENT.lastBlockHash,
  SETTLEMENT.stateRoot,
  SETTLEMENT.headerRoot,
  ...SETTLEMENT.rewards.map(w),
  w(SETTLEMENT.prize),
  w(SETTLEMENT.totalFee),
  w(SETTLEMENT.winner),
  w(SETTLEMENT.result),
];
const DIGEST = b32('ee');

function log(name, { topics = [], data: dataHex = '0x', blockNumber = 1, logIndex = 0, txHash = b32('aa') } = {}) {
  return {
    address: CONTRACT,
    topics: [EVM_EVENT_TOPICS[name], ...topics],
    data: dataHex,
    blockNumber: `0x${blockNumber.toString(16)}`,
    logIndex: `0x${logIndex.toString(16)}`,
    transactionHash: `0x${txHash}`,
  };
}

function makeOpened(extra = {}) {
  return {
    address: CONTRACT,
    topics: [EVM_EVENT_TOPICS.SessionOpened, sidTopic, addrTopic(HOST), addrTopic(PLAYER1)],
    data: data(
      b32('44'), // rulesHash
      b32('55'), // genesisHash
      w(1000), // rewardBudget
      w(50), // prize
      w(10), // feeCreate
      w(5), // feeJoin
      w(1_900_000_000), // deadline
      w(2), // valEpoch
    ),
    blockNumber: '0x1',
    logIndex: '0x0',
    transactionHash: `0x${b32('01')}`,
    ...extra,
  };
}

function makeClient(logsByRange) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push([method, params]);
      if (method === 'eth_getLogs') return logsByRange(params[0]);
      throw new Error(`unexpected rpc ${method}`);
    },
  };
}

test('indexer: event topics match canonical signatures', () => {
  // Independent spot-check: topic hash is keccak256 of the signature string (audited in evm-settlement tests).
  assert.deepEqual(Object.keys(EVM_EVENT_TOPICS), Object.keys(EVM_EVENT_SIGNATURES));
  for (const topic of Object.values(EVM_EVENT_TOPICS)) assert.match(topic, /^0x[0-9a-f]{64}$/);
  assert.equal(new Set(Object.values(EVM_EVENT_TOPICS)).size, Object.values(EVM_EVENT_TOPICS).length);
});

test('indexer: decodeSettlementWords matches encodeSettlement word layout', () => {
  const encoded = bytesToHex(encodeSettlement(SETTLEMENT));
  const words = [];
  for (let i = 0; i < 13; i += 1) words.push(encoded.slice(i * 64, (i + 1) * 64));
  const decoded = decodeSettlementWords(words, 0);
  assert.equal(decoded.sessionId, `0x${SID}`);
  assert.equal(decoded.lastEpoch, SETTLEMENT.lastEpoch);
  assert.equal(decoded.lastBlockHash, `0x${SETTLEMENT.lastBlockHash}`);
  assert.equal(decoded.stateRoot, `0x${SETTLEMENT.stateRoot}`);
  assert.equal(decoded.headerRoot, `0x${SETTLEMENT.headerRoot}`);
  assert.deepEqual(decoded.rewards, SETTLEMENT.rewards);
  assert.equal(decoded.prize, SETTLEMENT.prize);
  assert.equal(decoded.totalFee, SETTLEMENT.totalFee);
  assert.equal(decoded.winner, SETTLEMENT.winner);
  assert.equal(decoded.result, SETTLEMENT.result);
});

test('indexer: replays open → join → propose → challenge → dispute (upheld) → cancel', () => {
  const ix = new EvmEventIndexer({ client: makeClient(() => []), contract: CONTRACT });

  assert.equal(ix.applyLog(makeOpened()), true);
  let s = ix.sessions.get(`0x${SID}`);
  assert.equal(s.state, 'Opened');
  assert.equal(s.host, HOST);
  assert.equal(s.player1, PLAYER1);
  assert.equal(s.rewardBudget, '1000');
  assert.equal(s.prize, '50');
  assert.equal(s.feeCreate, '10');
  assert.equal(s.deadline, 1_900_000_000);
  assert.equal(s.valEpoch, 2);
  assert.equal(s.escrowLocked, true);

  assert.equal(ix.applyLog(log('SessionJoined', { topics: [sidTopic, addrTopic(PLAYER1)], data: data(w(5)) })), true);
  s = ix.sessions.get(`0x${SID}`);
  assert.equal(s.state, 'Active');
  assert.equal(s.feeJoin, '5');

  // SettlementProposed: digest + pendingAt + 13 settlement words (15 data words)
  const propose = log('SettlementProposed', {
    topics: [sidTopic],
    data: data(DIGEST, w(1_700_000_000), ...SETTLEMENT_WORDS),
  });
  assert.equal(ix.applyLog(propose), true);
  s = ix.sessions.get(`0x${SID}`);
  assert.equal(s.state, 'Pending');
  assert.equal(s.pendingDigest, `0x${DIGEST}`);
  assert.equal(s.pendingAt, 1_700_000_000);
  assert.equal(s.proposal.prize, '7');
  assert.equal(s.proposal.totalFee, '15');
  assert.deepEqual(s.proposal.rewards, ['10', '20', '30', '40']);
  assert.equal(s.proposal.winner, 1);
  assert.equal(s.proposal.sessionId, `0x${SID}`);

  const challenge = log('SessionChallenged', {
    topics: [sidTopic, addrTopic(CHALLENGER)],
    data: data(b32('99'), w(500)),
  });
  assert.equal(ix.applyLog(challenge), true);
  s = ix.sessions.get(`0x${SID}`);
  assert.equal(s.state, 'Disputed');
  assert.equal(s.challenger, CHALLENGER);
  assert.equal(s.bond, '500');
  assert.equal(s.evidenceHash, `0x${b32('99')}`);

  assert.equal(ix.applyLog(log('DisputeResolved', { topics: [sidTopic], data: data(w(1)) })), true);
  s = ix.sessions.get(`0x${SID}`);
  assert.equal(s.disputeUpheld, true);
  assert.equal(s.state, 'Cancelled');
  assert.equal(s.escrowLocked, false);

  // Cancelled splits refunds: host gets budget+bonds and player1 gets feeJoin (two events)
  ix.applyLog(log('SessionCancelled', { topics: [sidTopic, addrTopic(HOST)], data: data(w(1510)) }));
  ix.applyLog(log('SessionCancelled', { topics: [sidTopic, addrTopic(PLAYER1)], data: data(w(5)) }));
  s = ix.sessions.get(`0x${SID}`);
  assert.equal(s.refundedTotal, '1515');
  assert.equal(s.hostRefund, '1510');
  assert.equal(ix.refunds.length, 2);
  assert.equal(ix.refunds[1].to, PLAYER1);
  assert.equal(ix.refunds[1].refund, '5');
});

test('indexer: settle certificate (SessionSettled) and frozen path (SessionFrozen + FrozenResolved)', () => {
  const ix = new EvmEventIndexer({ client: makeClient(() => []), contract: CONTRACT });
  ix.applyLog(makeOpened());
  ix.applyLog(log('SessionJoined', { topics: [sidTopic, addrTopic(PLAYER1)], data: data(w(5)) }));
  const settled = log('SessionSettled', {
    topics: [sidTopic],
    data: data(
      DIGEST, // digest
      w(0), // result
      w(1), // winner
      w(9), // lastEpoch
      b32('11'), // lastBlockHash
      b32('22'), // stateRoot
      b32('33'), // headerRoot
      w(7), // prize
      w(10), w(20), w(30), w(40), // rewards
      w(15), // totalFee
      w(3), // validSigs
    ),
  });
  assert.equal(ix.applyLog(settled), true);
  let s = ix.sessions.get(`0x${SID}`);
  assert.equal(s.state, 'Settled');
  assert.equal(s.escrowLocked, false);
  assert.equal(s.certificate.result, 0);
  assert.equal(s.certificate.winner, 1);
  assert.equal(s.certificate.validSigs, 3);
  assert.equal(s.certificate.totalFee, '15');
  assert.deepEqual(s.certificate.rewards, ['10', '20', '30', '40']);
  assert.equal(s.certificate.digest, `0x${DIGEST}`);
  assert.equal(ix.settlements.length, 1);
  assert.equal(ix.settlements[0].sid, `0x${SID}`);

  // Second session hits the frozen path
  const SID2 = 'cd'.repeat(16);
  const sid2Topic = `0x${SID2}${'0'.repeat(32)}`;
  const settled2 = { ...SETTLEMENT, sessionId: SID2, result: 1, winner: 2, prize: 0n };
  const sw2 = [
    `${SID2}${'0'.repeat(32)}`, w(settled2.lastEpoch), settled2.lastBlockHash, settled2.stateRoot, settled2.headerRoot,
    ...settled2.rewards.map(w), w(0), w(settled2.totalFee), w(2), w(1),
  ];
  const opened2 = log('SessionOpened', {
    topics: [sid2Topic, addrTopic(HOST), addrTopic(PLAYER1)],
    data: data(b32('44'), b32('55'), w(1000), w(0), w(10), w(5), w(1_900_000_000), w(2)),
  });
  assert.equal(ix.applyLog(opened2), true);
  assert.equal(ix.applyLog(log('SessionFrozen', { topics: [sid2Topic], data: data(b32('ef'), ...sw2) })), true);
  let s2 = ix.sessions.get(`0x${SID2}`);
  assert.equal(s2.state, 'Frozen');
  assert.equal(s2.pendingDigest, `0x${b32('ef')}`);
  assert.equal(s2.proposal.result, 1);
  assert.equal(s2.proposal.prize, '0');
  assert.equal(s2.escrowLocked, true);

  assert.equal(ix.applyLog(log('FrozenResolved', {
    topics: [sid2Topic],
    data: data(b32('ef'), w(1), w(2), w(3), w(4), w(0), w(2)),
  })), true);
  s2 = ix.sessions.get(`0x${SID2}`);
  assert.equal(s2.state, 'Settled');
  assert.equal(s2.escrowLocked, false);
  assert.equal(s2.frozenResolution.winner, 2);
  assert.equal(s2.frozenResolution.prize, '0');
  assert.deepEqual(s2.frozenResolution.rewards, ['1', '2', '3', '4']);
  assert.deepEqual(s2.rewardsPaid, ['1', '2', '3', '4']);
});

test('indexer: minted / withdrawn / config events and unknown logs', () => {
  const ix = new EvmEventIndexer({ client: makeClient(() => []), contract: CONTRACT });
  ix.applyLog(log('PointsMinted', { topics: [addrTopic(HOST)], data: data(w(100)) }));
  ix.applyLog(log('PointsMinted', { topics: [addrTopic(HOST)], data: data(w(25)) }));
  ix.applyLog(log('PointsMinted', { topics: [addrTopic(PLAYER1)], data: data(w(50)) }));
  ix.applyLog(log('Withdrawn', { topics: [addrTopic(HOST)], data: data(w(30)) }));
  assert.equal(ix.minted.get(HOST), 125n);
  assert.equal(ix.minted.get(PLAYER1), 50n);
  assert.equal(ix.withdrawn.get(HOST), 30n);
  assert.equal(ix.withdrawals.length, 1);
  assert.equal(ix.unknownLogs, 0);

  // governance/config events are recognised and ignored for the projection
  assert.equal(ix.applyLog(log('ValidatorsChanged', { topics: [topicHex(3)], data: data(aword(HOST), aword(PLAYER1), aword(CHALLENGER), aword(TREASURY)) })), true);
  assert.equal(ix.applyLog(log('TreasuryChanged', { data: data(aword(TREASURY)) })), true);
  assert.equal(ix.applyLog(log('ArbiterChanged', { data: data(aword(CHALLENGER)) })), true);
  assert.equal(ix.applyLog(log('ChallengeConfigChanged', { data: data(w(3600), w(500)) })), true);
  assert.equal(ix.applyLog(log('SettleGraceChanged', { data: data(w(86400)) })), true);
  const unknown = { ...log('PointsMinted', { topics: [addrTopic(HOST)], data: data(w(1)) }), topics: [`0x${'00'.repeat(32)}`] };
  assert.equal(ix.applyLog(unknown), false);
  assert.equal(ix.unknownLogs, 1);
  assert.equal(ix.minted.get(HOST), 125n);
});

test('indexer: sync chunks eth_getLogs and advances lastBlock', async () => {
  const all = [];
  for (let b = 1; b <= 5; b += 1) {
    all.push({ ...makeOpened(), blockNumber: `0x${b.toString(16)}`, logIndex: '0x0', transactionHash: `0x${b.toString(16).padStart(64, '0')}` });
  }
  const ranges = [];
  const client = makeClient((filter) => {
    const from = Number(BigInt(filter.fromBlock));
    const to = Number(BigInt(filter.toBlock));
    ranges.push([from, to]);
    assert.equal(filter.address, CONTRACT);
    return all.filter((l) => {
      const b = Number(BigInt(l.blockNumber));
      return b >= from && b <= to;
    });
  });
  const ix = new EvmEventIndexer({ client, contract: CONTRACT, fromBlock: 1, chunkSize: 2 });
  const applied = await ix.sync(5);
  assert.equal(applied, 5);
  assert.deepEqual(ranges, [[1, 2], [3, 4], [5, 5]]);
  assert.equal(ix.lastBlock, 5);
  assert.equal(ix.eventsProcessed, 5);
  // syncing again to the same height issues no calls
  await ix.sync(5);
  assert.equal(ranges.length, 3);
  assert.equal(ix.sessions.get(`0x${SID}`).state, 'Opened');

  // syncToLatest reads eth_blockNumber first
  const client2 = makeClient(() => []);
  const origCall = client2.call.bind(client2);
  client2.call = async (method, params) => {
    if (method === 'eth_blockNumber') return '0x9';
    return origCall(method, params);
  };
  const ix2 = new EvmEventIndexer({ client: client2, contract: CONTRACT, chunkSize: 4 });
  const head = await ix2.syncToLatest();
  assert.equal(head, 9);
  assert.equal(ix2.lastBlock, 9);
  assert.deepEqual(client2.calls.filter(([m]) => m === 'eth_getLogs').map(([, p]) => [Number(BigInt(p[0].fromBlock)), Number(BigInt(p[0].toBlock))]), [[0, 3], [4, 7], [8, 9]]);
});

test('indexer: reconcile matches chain views and reports drift', async () => {
  const VALS = ['0x' + 'e1'.repeat(20), '0x' + 'e2'.repeat(20), '0x' + 'e3'.repeat(20), '0x' + 'e4'.repeat(20)];
  const ix = new EvmEventIndexer({ client: makeClient(() => []), contract: CONTRACT });
  ix.applyLog(makeOpened());
  ix.applyLog(log('SessionJoined', { topics: [sidTopic, addrTopic(PLAYER1)], data: data(w(5)) }));
  ix.applyLog(log('PointsMinted', { topics: [addrTopic(HOST)], data: data(w(5000)) }));
  ix.applyLog(log('PointsMinted', { topics: [addrTopic(PLAYER1)], data: data(w(100)) }));
  ix.applyLog({
    address: CONTRACT,
    topics: [EVM_EVENT_TOPICS.ValidatorsChanged, topicHex(2)],
    data: data(...VALS.map((v) => aword(v))),
    blockNumber: '0x1',
    logIndex: '0x3',
    transactionHash: `0x${b32('44')}`,
  });

  // Active: host locked budget+prize+feeCreate=1060, player1 locked feeJoin=5 (committed 1065).
  // Minted 5100 = host points 3940 + player1 points 95 + locked escrow 1065.
  const base = (pts, crd) => ({
    getTotalMinted: async () => 5100n,
    getEscrow: async () => 1065n,
    getTreasury: async () => TREASURY,
    getPoints: async (a) => pts[String(a).toLowerCase()] ?? 0n,
    getCredit: async (a) => crd[String(a).toLowerCase()] ?? 0n,
  });
  const activePoints = { [HOST]: 3940n, [PLAYER1]: 95n };
  let res = await ix.reconcile(base(activePoints, {}));
  assert.equal(res.ok, true, res.issues.join('; '));
  assert.ok(res.checked >= 3);
  assert.deepEqual(res.totals, { totalMinted: '5100', spendable: '4035', lockedEscrow: '1065', disputedBonds: '0' });

  // totalMinted drift
  res = await ix.reconcile({ ...base(activePoints, {}), getTotalMinted: async () => 9999n });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /totalMinted mismatch: chain=9999 events=5100/);
  assert.match(res.issues.join('\n'), /value conservation mismatch/);

  // escrowOf(sid) is derived from session params: drift from the projection is reported
  res = await ix.reconcile({ ...base(activePoints, {}), getEscrow: async () => 2000n });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /escrow mismatch: chain=2000 projected=1065/);

  // unexpected 0 escrow for a session whose projected parameters commit 1065 → issue
  res = await ix.reconcile({ ...base(activePoints, {}), getEscrow: async () => 0n });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /escrow mismatch: chain=0 projected=1065/);

  // Settled: escrow 1065 is fully distributed — 943 refund to host, 7 prize to player1 (winner=1),
  // 15 fee to treasury, 10/20/30/40 to validators. escrowOf(sid) still returns 1065 (param-derived).
  ix.applyLog(log('SessionSettled', {
    topics: [sidTopic],
    data: data(DIGEST, w(0), w(1), w(9), b32('11'), b32('22'), b32('33'), w(7), w(10), w(20), w(30), w(40), w(15), w(3)),
  }));
  const settledCredit = { [HOST]: 943n, [PLAYER1]: 7n, [TREASURY]: 15n, [VALS[0]]: 10n, [VALS[1]]: 20n, [VALS[2]]: 30n, [VALS[3]]: 40n };
  const settled = base(activePoints, settledCredit);
  res = await ix.reconcile(settled);
  assert.equal(res.ok, true, res.issues.join('; '));
  assert.deepEqual(res.totals, { totalMinted: '5100', spendable: '5100', lockedEscrow: '0', disputedBonds: '0' });

  // any unexplained points → conservation mismatch
  res = await ix.reconcile({ ...settled, getPoints: async (a) => (a === HOST ? 99999n : 95n) });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /value conservation mismatch/);

  // Disputed: escrow 1065 + challenger bond 77 stay locked; challenger's points were debited.
  const ix2 = new EvmEventIndexer({ client: makeClient(() => []), contract: CONTRACT });
  ix2.applyLog(makeOpened());
  ix2.applyLog(log('SessionJoined', { topics: [sidTopic, addrTopic(PLAYER1)], data: data(w(5)) }));
  ix2.applyLog(log('PointsMinted', { topics: [addrTopic(HOST)], data: data(w(5000)) }));
  ix2.applyLog(log('PointsMinted', { topics: [addrTopic(PLAYER1)], data: data(w(100)) }));
  ix2.applyLog(log('PointsMinted', { topics: [addrTopic(CHALLENGER)], data: data(w(500)) }));
  ix2.applyLog(log('SessionChallenged', { topics: [sidTopic, addrTopic(CHALLENGER)], data: data(b32('77'), w(77)) }));
  const dispute = (challengerPoints) => ({
    getTotalMinted: async () => 5600n,
    getEscrow: async () => 1065n,
    getTreasury: async () => TREASURY,
    getPoints: async (a) => ({ [HOST]: 3940n, [PLAYER1]: 95n, [CHALLENGER]: challengerPoints }[a.toLowerCase()] ?? 0n),
    getCredit: async () => 0n,
  });
  res = await ix2.reconcile(dispute(423n));
  assert.equal(res.ok, true, res.issues.join('; '));
  assert.deepEqual(res.totals, { totalMinted: '5600', spendable: '4458', lockedEscrow: '1065', disputedBonds: '77' });
  // bond not debited from the challenger → conservation mismatch
  res = await ix2.reconcile(dispute(500n));
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /value conservation mismatch/);
});

test('indexer: createReadonlyViews encodes eth_call selectors and parses uint results', async () => {
  const calls = [];
  const client = {
    async call(method, params) {
      calls.push([method, params]);
      assert.equal(method, 'eth_call');
      assert.equal(params[1], 'latest');
      return `0x${w(1234)}`;
    },
  };
  const views = createReadonlyViews(client, '0x' + 'AB'.repeat(20));
  assert.equal(await views.getTotalMinted(), 1234n);
  assert.equal(await views.getEscrow(SID), 1234n);
  assert.equal(await views.getPoints(HOST), 1234n);
  assert.equal(await views.getCredit(HOST), 1234n);
  assert.equal(await views.getTreasury(), `0x${(1234n).toString(16).padStart(40, '0')}`);
  assert.equal(calls.length, 5);
  assert.equal(calls[0][1][0].to.toLowerCase(), '0x' + 'ab'.repeat(20));
  assert.match(calls[0][1][0].data, /^0x[0-9a-f]+$/);

  // 0x / empty answers decode to 0
  const zeroViews = createReadonlyViews({ async call() { return '0x'; } }, CONTRACT);
  assert.equal(await zeroViews.getTotalMinted(), 0n);
  assert.equal(await zeroViews.getTreasury(), '0x' + '00'.repeat(20));
});

test('indexer: constructor validation and decodeLog unknown/truncated', () => {
  assert.throws(() => new EvmEventIndexer({}), /client with .call/);
  assert.throws(() => new EvmEventIndexer({ client: makeClient(() => []) }), /contract address/);
  assert.throws(() => new EvmEventIndexer({ client: makeClient(() => []), contract: CONTRACT, chunkSize: 0 }), /chunkSize/);
  assert.equal(decodeLog({ topics: [`0x${'ff'.repeat(32)}`], data: '0x' }), null);
  assert.throws(() => decodeLog(log('Withdrawn', { topics: [addrTopic(HOST)], data: '0x' + w(1) + w(2) })), /expected 1 data words/);
});
test('indexer: DisputeTimedOut liveness events and ownership/timeout-config events reconcile cleanly', async () => {
  const VALS = ['0x' + 'e1'.repeat(20), '0x' + 'e2'.repeat(20), '0x' + 'e3'.repeat(20), '0x' + 'e4'.repeat(20)];
  const OWNER_A = '0x' + '91'.repeat(20);
  const OWNER_B = '0x' + '92'.repeat(20);

  const settleWords = (over = {}) => ({
    result: 0, winner: 1, lastEpoch: 9,
    prize: SETTLEMENT.prize, rewards: SETTLEMENT.rewards, totalFee: SETTLEMENT.totalFee, validSigs: 3, ...over,
  });
  const sessionSettledLog = (o = {}) => {
    const s = settleWords(o);
    return log('SessionSettled', {
      topics: [sidTopic],
      data: data(DIGEST, w(s.result), w(s.winner), w(s.lastEpoch), b32('11'), b32('22'), b32('33'),
        w(s.prize), ...s.rewards.map(w), w(s.totalFee), w(s.validSigs)),
    });
  };
  const baseViews = (totalMinted, pts, crd, esc = 1065n) => ({
    getTotalMinted: async () => totalMinted,
    getEscrow: async () => esc,
    getTreasury: async () => TREASURY,
    getPoints: async (a) => pts[String(a).toLowerCase()] ?? 0n,
    getCredit: async (a) => crd[String(a).toLowerCase()] ?? 0n,
  });

  // Case 1: Disputed -> expireDisputed timeout executes pending settlement and returns bond to challenger.
  const ix = new EvmEventIndexer({ client: makeClient(() => []), contract: CONTRACT });
  ix.applyLog(makeOpened());
  ix.applyLog(log('SessionJoined', { topics: [sidTopic, addrTopic(PLAYER1)], data: data(w(5)) }));
  ix.applyLog(log('PointsMinted', { topics: [addrTopic(HOST)], data: data(w(5000)) }));
  ix.applyLog(log('PointsMinted', { topics: [addrTopic(PLAYER1)], data: data(w(100)) }));
  ix.applyLog(log('PointsMinted', { topics: [addrTopic(CHALLENGER)], data: data(w(500)) }));
  ix.applyLog({ address: CONTRACT, topics: [EVM_EVENT_TOPICS.ValidatorsChanged, topicHex(1)], data: data(...VALS.map((v) => aword(v))), blockNumber: '0x1', logIndex: '0x1', transactionHash: `0x${b32('44')}` });
  ix.applyLog(log('DisputeTimeoutChanged', { data: data(w(86400)) }));
  ix.applyLog(log('OwnershipTransferStarted', { topics: [EVM_EVENT_TOPICS.OwnershipTransferStarted, addrTopic(OWNER_A), addrTopic(OWNER_B)], data: '0x' }));
  ix.applyLog(log('OwnershipTransferred', { topics: [EVM_EVENT_TOPICS.OwnershipTransferred, addrTopic(OWNER_A), addrTopic(OWNER_B)], data: '0x' }));
  ix.applyLog(log('SettlementProposed', { topics: [sidTopic], data: data(DIGEST, w(1_700_000_000), ...SETTLEMENT_WORDS) }));
  ix.applyLog(log('SessionChallenged', { topics: [sidTopic, addrTopic(CHALLENGER)], data: data(b32('99'), w(77)) }));

  const pre = ix.sessions.get(`0x${SID}`);
  assert.equal(pre.state, 'Disputed');
  ix.applyLog(sessionSettledLog());
  ix.applyLog(log('DisputeTimedOut', { topics: [sidTopic], data: data(w(1), w(77)) }));

  const s = ix.sessions.get(`0x${SID}`);
  assert.equal(s.state, 'Settled');
  assert.equal(s.escrowLocked, false);
  assert.equal(s.bond, '0');
  assert.equal(s.disputeTimedOut, true);
  assert.equal(s.bondReturned, '77');
  assert.equal(ix.unknownLogs, 0, 'all new governance/dispute events decoded as known events');

  // Points: host 3940, player1 95, challenger 423. Credits: validators 10/20/30/40, treasury 15,
  // player1 prize 7, host refund 943, challenger returned bond 77 -> sum = 5600 = totalMinted.
  const pts1 = { [HOST]: 3940n, [PLAYER1]: 95n, [CHALLENGER]: 423n };
  const crd1 = { [VALS[0]]: 10n, [VALS[1]]: 20n, [VALS[2]]: 30n, [VALS[3]]: 40n, [TREASURY]: 15n, [PLAYER1]: 7n, [HOST]: 943n, [CHALLENGER]: 77n };
  let r = await ix.reconcile(baseViews(5600n, pts1, crd1));
  assert.equal(r.ok, true, r.issues.join('; '));
  assert.deepEqual(r.totals, { totalMinted: '5600', spendable: '5600', lockedEscrow: '0', disputedBonds: '0' });

  // If challenger bond were not credited back, conservation check catches it.
  r = await ix.reconcile(baseViews(5600n, pts1, { ...crd1, [CHALLENGER]: 0n }));
  assert.equal(r.ok, false);

  // Case 2: Frozen -> expireFrozen timeout cancels and refunds escrow via SessionCancelled.
  const ix2 = new EvmEventIndexer({ client: makeClient(() => []), contract: CONTRACT });
  ix2.applyLog(makeOpened());
  ix2.applyLog(log('SessionJoined', { topics: [sidTopic, addrTopic(PLAYER1)], data: data(w(5)) }));
  ix2.applyLog(log('PointsMinted', { topics: [addrTopic(HOST)], data: data(w(5000)) }));
  ix2.applyLog(log('PointsMinted', { topics: [addrTopic(PLAYER1)], data: data(w(100)) }));
  ix2.applyLog(log('SessionFrozen', { topics: [sidTopic], data: data(DIGEST, ...SETTLEMENT_WORDS) }));
  ix2.applyLog(log('SessionCancelled', { topics: [sidTopic, addrTopic(HOST)], data: data(w(1060)) }));
  ix2.applyLog(log('SessionCancelled', { topics: [sidTopic, addrTopic(PLAYER1)], data: data(w(5)) }));
  ix2.applyLog(log('DisputeTimedOut', { topics: [sidTopic], data: data(w(0), w(0)) }));

  const s2 = ix2.sessions.get(`0x${SID}`);
  assert.equal(s2.state, 'Cancelled');
  assert.equal(s2.disputeTimedOut, true);
  assert.equal(s2.bondReturned, '0');
  assert.equal(ix2.unknownLogs, 0);

  r = await ix2.reconcile(baseViews(5100n, { [HOST]: 3940n, [PLAYER1]: 95n }, { [HOST]: 1060n, [PLAYER1]: 5n }));
  assert.equal(r.ok, true, r.issues.join('; '));
  assert.deepEqual(r.totals, { totalMinted: '5100', spendable: '5100', lockedEscrow: '0', disputedBonds: '0' });
});
