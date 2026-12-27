import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, hexToBytes, utf8 } from '../src/chain/bytes.js';
import { keyPairFromSeed, signBytes } from '../src/chain/keys.js';
import { LedgerService } from '../src/chain/ledger.js';
import { signFeeRecord, END_RESULT, decodeEndBlock } from '../src/chain/protocol.js';
import { blake3 } from '../src/chain/blake3.js';
import { createInitialPartyState, serializePartyState } from '../src/chain/party-engine.js';
import {
  totalLedgerValueV4, buildHeaders, rewardsFromProposerSeq, makePartyEndBlock, makePartyFixture, kp,
} from './chain-ledger-party-helpers.mjs';

test('activateSession party: exact debits, player pool accounting, conservation and WAL reload', (t) => {
  const f = makePartyFixture(t);
  const s = f.ledger.sessions.get(f.sessionIdHex);
  assert.equal(s.status, 'active');
  assert.equal(s.playerPool, 150n);
  assert.equal(s.playerPoolInitial, 150n);
  assert.equal(s.totalFee, 160n);
  assert.equal(s.feesCollected, 10n);
  assert.equal(f.ledger.feesCollectedTotal, 0n, 'platform fee only collected on settle');
  assert.equal(s.rootActivatedAtMs, 1000);
  assert.equal(s.initialStateHex, f.initialStateHex);
  assert.equal(f.ledger.getAccount(f.players[0].publicKeyHex).balance, 500n - 60n);
  assert.equal(f.ledger.getAccount(f.players[1].publicKeyHex).balance, 500n - 50n);
  assert.equal(f.ledger.getAccount(f.players[2].publicKeyHex).balance, 500n - 50n);
  assert.equal(f.ledger.getAccount(f.funder.publicKeyHex).balance, f.initialMint - 4800n);
  assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal);
  assert.equal(s.feeRecordBytesList.length, 3);
  assert.deepEqual(s.seatPubkeys, [...f.players.map((p) => p.publicKeyHex), null, null]);
  const reloaded = new LedgerService({ walPath: f.walPath });
  assert.equal(reloaded.sessions.get(f.sessionIdHex).playerPool, 150n);
  assert.equal(reloaded.getAccount(f.players[0].publicKeyHex).balance, 440n);
  assert.equal(totalLedgerValueV4(reloaded), f.initialTotal);

  // rejections before commit: balances and event count stay untouched (fresh pending session)
  const pf = makePartyFixture(t, { autoActivate: false, sessionIdHex: 'bd'.repeat(16) });
  const evCount = pf.ledger.events.length;
  const balSnapshot = [...pf.ledger.accounts.values()].map((a) => `${a.pubkey}:${a.balance}`).join(',');
  const bad = (mut) => {
    const players = pf.feeRecords.map((rec, pid) => ({ playerId: pid, pubkey: pf.players[pid].publicKeyHex, feeRecord: rec }));
    const miners = pf.miners.map((m) => ({ ...m }));
    const args = { players, miners, params: { ...pf.params }, genesisHash: pf.genesisHash, initialStateRoot: pf.initialStateRootHex, initialStateHex: pf.initialStateHex, nowMs: 2000 };
    mut(args);
    return () => pf.ledger.activateSession(pf.sessionIdHex, args);
  };
  assert.throws(bad((a) => { a.players[1].pubkey = kp(77).publicKeyHex; }), (e) => e.code === 'BAD_FEE_RECORD');
  const tampered = (() => {
    const k = pf.players[1];
    const rec = signFeeRecord({ sessionId: hexToBytes(pf.sessionIdHex), pubkey: k.publicKey, playerId: 1, kind: 1, amount: 49n, nonce: pf.nonces[1] }, (m) => signBytes(k.privateKey, m));
    return { ...rec };
  })();
  assert.throws(bad((a) => { a.players[1].feeRecord = tampered; }), (e) => e.code === 'BAD_FEE_RECORD');
  assert.throws(bad((a) => { a.miners[0].pubkey = pf.players[0].publicKeyHex; }), (e) => e.code === 'BAD_MINERS');
  assert.throws(bad((a) => { a.miners[0].pubkey = pf.funder.publicKeyHex; }), (e) => e.code === 'BAD_MINERS');
  assert.throws(bad((a) => { a.params.turnBased = true; }), (e) => e.code === 'BAD_PARAMS');
  assert.throws(bad((a) => { a.initialStateRoot = 'ef'.repeat(32); }), (e) => e.code === 'INITIAL_STATE_ROOT_MISMATCH');
  assert.equal(pf.ledger.events.length, evCount);
  assert.equal([...pf.ledger.accounts.values()].map((a) => `${a.pubkey}:${a.balance}`).join(','), balSnapshot);
});

test('activateSession party rejects insufficient player balance before commit', (t) => {
  const f = makePartyFixture(t, { autoActivate: false, playerBalance: 60n });
  f.ledger.addStake(f.players[2].publicKeyHex, 20n); // moves 20 from balance to stake -> 40 left, below the 50 stake
  const evCount = f.ledger.events.length;
  assert.throws(() => f.ledger.activateSession(f.sessionIdHex, {
    players: f.feeRecords.map((rec, pid) => ({ playerId: pid, pubkey: f.players[pid].publicKeyHex, feeRecord: rec })),
    miners: f.miners, params: f.params, genesisHash: f.genesisHash, initialStateRoot: f.initialStateRootHex, nowMs: 1000,
  }), (e) => e.code === 'INSUFFICIENT_BALANCE');
  assert.equal(f.ledger.events.length, evCount);
  assert.equal(f.ledger.getAccount(f.players[2].publicKeyHex).balance, 40n);
});

test('poolPayouts matrix: human win, bot win, draw, audit freeze + arbitration participants', (t) => {
  const seq = [0, 1, 0, 2];
  const rewards = rewardsFromProposerSeq(seq);
  for (const winnerSeat of [0, 1, 2]) {
    const f = makePartyFixture(t);
    const chain = buildHeaders({ sessionIdHex: f.sessionIdHex, initialStateRootHex: f.initialStateRootHex, minerKeys: f.minerKeys, proposerSeq: seq });
    const endBlock = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 160n, result: 0, winnerSeat, minerKeys: f.minerKeys });
    const res = f.ledger.settleSession(f.sessionIdHex, { endBlock, rewards, headers: chain.headers });
    assert.equal(res.duplicate, false);
    assert.equal(res.settlement.winnerSeat, winnerSeat);
    assert.deepEqual(res.settlement.poolPayouts, [{ pubkey: f.players[winnerSeat].publicKeyHex, amount: '150' }]);
    assert.equal(f.ledger.getAccount(f.players[winnerSeat].publicKeyHex).balance, 500n - (winnerSeat === 0 ? 60n : 50n) + 150n);
    const s = f.ledger.sessions.get(f.sessionIdHex);
    assert.equal(s.playerPool, 0n);
    assert.equal(s.feesCollected, 10n);
    assert.equal(f.ledger.feesCollectedTotal, 10n);
    assert.equal(f.ledger.getAccount(f.funder.publicKeyHex).balance, f.initialMint - 8n, 'budget refunded to funder minus miner rewards');
    assert.equal(s.escrowRemaining, 0n);
    assert.equal(f.ledger.getAccount(f.minerKeys[0].publicKeyHex).balance, 4n);
    assert.equal(f.ledger.getAccount(f.minerKeys[1].publicKeyHex).balance, 2n);
    assert.equal(f.ledger.getAccount(f.minerKeys[2].publicKeyHex).balance, 2n);
    assert.equal(f.ledger.getAccount(f.minerKeys[3].publicKeyHex).balance, 0n);
    assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal);
  }
  for (const winnerSeat of [3, 4, 255]) {
    const f = makePartyFixture(t);
    const result = winnerSeat === 255 ? END_RESULT.DRAW : END_RESULT.NORMAL;
    const chain = buildHeaders({ sessionIdHex: f.sessionIdHex, initialStateRootHex: f.initialStateRootHex, minerKeys: f.minerKeys, proposerSeq: seq });
    const endBlock = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 160n, result, winnerSeat, minerKeys: f.minerKeys });
    const res = f.ledger.settleSession(f.sessionIdHex, { endBlock, rewards, headers: chain.headers });
    assert.equal(res.settlement.poolPayouts.length, 3);
    for (const r of res.settlement.poolPayouts) assert.equal(r.amount, '50');
    for (let i = 0; i < 3; i += 1) assert.equal(f.ledger.getAccount(f.players[i].publicKeyHex).balance, 500n - (i === 0 ? 60n : 50n) + 50n);
    assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal);
  }
  // AUDIT_FREEZE: players refunded, miners untouched, escrow locked for arbitration among miners + funder only
  {
    const f = makePartyFixture(t);
    const chain = buildHeaders({ sessionIdHex: f.sessionIdHex, initialStateRootHex: f.initialStateRootHex, minerKeys: f.minerKeys, proposerSeq: seq });
    const endBlock = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 160n, result: END_RESULT.AUDIT_FREEZE, winnerSeat: 255, minerKeys: f.minerKeys });
    const res = f.ledger.settleSession(f.sessionIdHex, { endBlock, rewards, headers: chain.headers });
    assert.equal(res.duplicate, false);
    for (let i = 0; i < 3; i += 1) assert.equal(f.ledger.getAccount(f.players[i].publicKeyHex).balance, 500n - (i === 0 ? 60n : 50n) + 50n);
    for (const m of f.minerKeys) {
      assert.equal(f.ledger.getAccount(m.publicKeyHex).balance, 0n);
      assert.equal(f.ledger.getAccount(m.publicKeyHex).reputation, 0);
    }
    const s = f.ledger.sessions.get(f.sessionIdHex);
    assert.equal(s.escrowRemaining, 4800n);
    assert.equal(s.playerPool, 0n);
    assert.equal(f.ledger.feesCollectedTotal, 10n);
    assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal);
    f.ledger.openArbitration(f.sessionIdHex, { nowMs: 10000 });
    assert.throws(() => f.ledger.proposeArbitration(f.sessionIdHex, {
      allocations: [{ pubkey: f.players[0].publicKeyHex, amount: '4800' }], resolution: 'player claim', timelockMs: 1000, nowMs: 11000,
    }), (e) => e.code === 'BAD_ALLOCATION');
    const allocations = [
      { pubkey: f.minerKeys[0].publicKeyHex, amount: '2000' },
      { pubkey: f.minerKeys[1].publicKeyHex, amount: '2000' },
      { pubkey: f.funder.publicKeyHex, amount: '800' },
    ];
    f.ledger.proposeArbitration(f.sessionIdHex, { allocations, resolution: 'freeze split', timelockMs: 1000, nowMs: 11000 });
    f.ledger.finalizeArbitration(f.sessionIdHex, { nowMs: 12000 });
    assert.equal(f.ledger.sessions.get(f.sessionIdHex).escrowRemaining, 0n);
    assert.equal(f.ledger.getAccount(f.minerKeys[0].publicKeyHex).balance, 2000n);
    assert.equal(f.ledger.getAccount(f.funder.publicKeyHex).balance, f.initialMint - 4800n + 800n);
    assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal);
  }
});

test('settleSession party rejects bad winnerSeat, legacy EndBlock and keeps state intact', (t) => {
  const seq = [0, 1, 2];
  const rewards = rewardsFromProposerSeq(seq);
  {
    const f = makePartyFixture(t, { R: 2, N: 3, rewardBudget: 4800n });
    const chain = buildHeaders({ sessionIdHex: f.sessionIdHex, initialStateRootHex: f.initialStateRootHex, minerKeys: f.minerKeys, proposerSeq: seq });
    const endBlock = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 110n, result: 0, winnerSeat: 5, minerKeys: f.minerKeys });
    const evCount = f.ledger.events.length;
    assert.throws(() => f.ledger.settleSession(f.sessionIdHex, { endBlock, rewards, headers: chain.headers }), (e) => e.code === 'BAD_WINNER_SEAT');
    assert.equal(f.ledger.sessions.get(f.sessionIdHex).status, 'active');
    assert.equal(f.ledger.events.length, evCount);
  }
  {
    const f = makePartyFixture(t);
    const chain = buildHeaders({ sessionIdHex: f.sessionIdHex, initialStateRootHex: f.initialStateRootHex, minerKeys: f.minerKeys, proposerSeq: seq });
    const endBlock = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 160n, result: 0, minerKeys: f.minerKeys, legacy: true });
    const evCount = f.ledger.events.length;
    assert.throws(() => f.ledger.settleSession(f.sessionIdHex, { endBlock, rewards, headers: chain.headers }), (e) => e.code === 'OUTCOME_COMMIT_REQUIRED');
    assert.equal(f.ledger.sessions.get(f.sessionIdHex).status, 'active');
    assert.equal(f.ledger.getAccount(f.players[0].publicKeyHex).balance, 440n);
    assert.equal(f.ledger.events.length, evCount);
  }
});

test('settleSession party idempotency and conflicting EndBlock protection', (t) => {
  const f = makePartyFixture(t);
  const seq = [0, 1, 0, 3];
  const rewards = rewardsFromProposerSeq(seq);
  const chain = buildHeaders({ sessionIdHex: f.sessionIdHex, initialStateRootHex: f.initialStateRootHex, minerKeys: f.minerKeys, proposerSeq: seq });
  const endBlock = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 160n, result: 0, winnerSeat: 1, minerKeys: f.minerKeys });
  const first = f.ledger.settleSession(f.sessionIdHex, { endBlock, rewards, headers: chain.headers });
  assert.equal(first.duplicate, false);
  const balAfter = f.ledger.getAccount(f.players[1].publicKeyHex).balance;
  const second = f.ledger.settleSession(f.sessionIdHex, { endBlock, rewards, headers: chain.headers });
  assert.equal(second.duplicate, true);
  assert.equal(second.settlement.winnerSeat, 1);
  assert.deepEqual(second.settlement.poolPayouts, [{ pubkey: f.players[1].publicKeyHex, amount: '150' }]);
  assert.equal(f.ledger.getAccount(f.players[1].publicKeyHex).balance, balAfter);
  assert.equal(f.ledger.feesCollectedTotal, 10n);
  const conflict = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 160n, result: 0, winnerSeat: 2, minerKeys: f.minerKeys });
  assert.throws(() => f.ledger.settleSession(f.sessionIdHex, { endBlock: conflict, rewards, headers: chain.headers }), (e) => e.code === 'ALREADY_SETTLED');
  assert.throws(() => f.ledger.cancelSession(f.sessionIdHex), (e) => e.code === 'ALREADY_SETTLED');
  assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal);
});

test('cancelSession party refunds stakes, create fee and escrow with exact conservation', (t) => {
  const f = makePartyFixture(t);
  const res = f.ledger.cancelSession(f.sessionIdHex, { reason: 'expired_active', nowMs: 5000 });
  assert.equal(res.duplicate, false);
  for (let i = 0; i < 3; i += 1) assert.equal(f.ledger.getAccount(f.players[i].publicKeyHex).balance, 500n);
  assert.equal(f.ledger.getAccount(f.funder.publicKeyHex).balance, f.initialMint);
  const s = f.ledger.sessions.get(f.sessionIdHex);
  assert.equal(s.playerPool, 0n);
  assert.equal(s.escrowRemaining, 0n);
  assert.equal(s.feesCollected, 0n);
  assert.equal(s.poolPayouts.length, 5);
  assert.equal(f.ledger.feesCollectedTotal, 0n);
  assert.equal(res.refundedTotal, '4960');
  assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal);
  const reloaded = new LedgerService({ walPath: f.walPath });
  assert.equal(totalLedgerValueV4(reloaded), f.initialTotal);
  assert.equal(reloaded.getAccount(f.players[0].publicKeyHex).balance, 500n);
});

test('markPlayerViolation generalizes to N-player party seats', (t) => {
  const f = makePartyFixture(t);
  const ok = f.ledger.markPlayerViolation(f.sessionIdHex, { playerId: 2, kind: 'missing_reveal', epoch: 1 });
  assert.equal(ok.duplicate, false);
  assert.throws(() => f.ledger.markPlayerViolation(f.sessionIdHex, { playerId: 3, kind: 'missing_reveal' }), (e) => e.code === 'BAD_PLAYERS');
  assert.throws(() => f.ledger.markPlayerViolation(f.sessionIdHex, { playerId: 9, kind: 'missing_reveal' }), (e) => e.code === 'BAD_PLAYERS');
  const g = makePartyFixture(t, { sessionIdHex: 'ac'.repeat(16), R: 2, N: 3 });
  assert.throws(() => g.ledger.markPlayerViolation(g.sessionIdHex, { playerId: 2, kind: 'missing_reveal' }), (e) => e.code === 'BAD_PLAYERS');
});

test('sameSettlementPreimage keeps party settle events idempotent across signature subsets', (t) => {
  const f = makePartyFixture(t, { R: 2, N: 3 });
  const seq = [1, 1];
  const rewards = rewardsFromProposerSeq(seq);
  const chain = buildHeaders({ sessionIdHex: f.sessionIdHex, initialStateRootHex: f.initialStateRootHex, minerKeys: f.minerKeys, proposerSeq: seq });
  const three = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 110n, result: END_RESULT.DRAW, winnerSeat: 255, minerKeys: f.minerKeys, signerIdx: [0, 1, 2] });
  const four = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 110n, result: END_RESULT.DRAW, winnerSeat: 255, minerKeys: f.minerKeys, signerIdx: [0, 1, 2, 3] });
  assert.equal(f.ledger.settleSession(f.sessionIdHex, { endBlock: three, rewards, headers: chain.headers }).duplicate, false);
  const dup = f.ledger.settleSession(f.sessionIdHex, { endBlock: four, rewards, headers: chain.headers });
  assert.equal(dup.duplicate, true);
});

assert.ok(typeof keyPairFromSeed === 'function' && typeof bytesToHex === 'function' && typeof utf8 === 'function');
test('activateSession validates initialStateHex canonical partyStateRoot equals initialStateRoot before WAL commit', (t) => {
  const pf = makePartyFixture(t, { autoActivate: false, sessionIdHex: 'c3'.repeat(16) });
  const baseArgs = () => ({
    players: pf.feeRecords.map((rec, pid) => ({ playerId: pid, pubkey: pf.players[pid].publicKeyHex, feeRecord: rec })),
    miners: pf.miners.map((m) => ({ ...m })),
    params: { ...pf.params }, genesisHash: pf.genesisHash,
    initialStateRoot: pf.initialStateRootHex, initialStateHex: pf.initialStateHex, nowMs: 2000,
  });
  const evBefore = pf.ledger.events.length;

  // Valid PartyState bytes from a DIFFERENT seed -> different root than initialStateRoot.
  const otherPs = createInitialPartyState({
    seed32: new Uint8Array(32).fill(0x99), sessionIdHex: pf.sessionIdHex,
    roster: Array.from({ length: pf.N }, (_, i) => (i < pf.R ? { id: 'p' + (i + 1), name: 'P' + (i + 1), isBot: false } : { id: 'bot:' + i, name: 'B' + i, isBot: true })),
    rules: { settings: {}, maxEpochs: 2400 },
  });
  const wrongStateHex = bytesToHex(serializePartyState(otherPs));
  assert.throws(() => pf.ledger.activateSession(pf.sessionIdHex, { ...baseArgs(), initialStateHex: wrongStateHex }),
    (e) => e.code === 'INITIAL_STATE_ROOT_MISMATCH');
  // Non-PartyState garbage hex also rejected cleanly as LedgerError, not raw exception.
  assert.throws(() => pf.ledger.activateSession(pf.sessionIdHex, { ...baseArgs(), initialStateHex: '7b7d' }),
    (e) => e.code === 'INITIAL_STATE_ROOT_MISMATCH' || e.code === 'BAD_INITIAL_STATE');
  assert.equal(pf.ledger.events.length, evBefore, 'rejected initialStateHex writes zero WAL events');
  assert.equal(pf.ledger.sessions.get(pf.sessionIdHex).status, 'pending');

  // Correct matching initialStateHex still activates cleanly.
  const ok = pf.ledger.activateSession(pf.sessionIdHex, baseArgs());
  assert.equal(ok.status, 'active');
});

test('settleSession with decoded object EndBlock re-encodes identical 99B bytes and persists settledAtMs/platformFee', (t) => {
  const f = makePartyFixture(t);
  const seq = [0, 1, 0, 2];
  const rewards = rewardsFromProposerSeq(seq);
  const chain = buildHeaders({ sessionIdHex: f.sessionIdHex, initialStateRootHex: f.initialStateRootHex, minerKeys: f.minerKeys, proposerSeq: seq });
  const rawEnd = makePartyEndBlock({ sessionIdHex: f.sessionIdHex, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards, totalFee: 160n, result: 0, winnerSeat: 0, minerKeys: f.minerKeys });
  const decodedObj = decodeEndBlock(rawEnd);
  const res = f.ledger.settleSession(f.sessionIdHex, { endBlock: decodedObj, rewards, headers: chain.headers, nowMs: 123456 });
  assert.equal(res.ok, true);
  assert.equal(res.duplicate, false);
  assert.equal(res.settlement.endBlockHash, bytesToHex(blake3(rawEnd)), 'endBlockHash is hash of exact 99B EndBlock bytes even when passed as object');
  assert.equal(res.settlement.platformFee, '10');
  const s = f.ledger.sessions.get(f.sessionIdHex);
  assert.equal(s.settledAtMs, 123456);
  assert.equal(f.ledger.getSession(f.sessionIdHex).settledAtMs, 123456, 'sessionView exposes settledAtMs');
  const reloaded = new LedgerService({ walPath: f.walPath });
  assert.equal(reloaded.sessions.get(f.sessionIdHex).settledAtMs, 123456, 'settledAtMs survives WAL replay');
});

test('activateSession party R=1,2,3,8 atomic debit matrix and pre-commit rejections keep balances/state untouched', (t) => {
  const snapLedger = (f) => ({
    events: f.ledger.events.length,
    balances: [...f.ledger.accounts.entries()].map(([k, a]) => `${k}:${a.balance}:${a.staked}`).sort(),
    sessionStatus: f.ledger.sessions.get(f.sessionIdHex).status,
    pool: f.ledger.sessions.get(f.sessionIdHex).playerPool.toString(),
  });

  for (const R of [1, 2, 3, 8]) {
    const sid = (R * 16).toString(16).padStart(2, '0').repeat(16);
    const f = makePartyFixture(t, { R, N: Math.max(2, R), autoActivate: false, sessionIdHex: sid });
    // requestSession alone never debits escrow.
    for (const k of f.players) assert.equal(f.ledger.getAccount(k.publicKeyHex).balance, 500n, `R=${R} pending balances untouched`);
    assert.equal(f.ledger.getAccount(f.funder.publicKeyHex).balance, f.initialMint);
    assert.equal(f.ledger.sessions.get(sid).status, 'pending');

    const baseArgs = () => ({
      players: f.feeRecords.map((rec, pid) => ({ playerId: pid, pubkey: f.players[pid].publicKeyHex, feeRecord: { ...rec } })),
      miners: f.miners.map((m) => ({ ...m })),
      params: { ...f.params },
      genesisHash: f.genesisHash,
      initialStateRoot: f.initialStateRootHex,
      initialStateHex: f.initialStateHex,
      nowMs: 1000,
    });
    const badSign = (pid) => signFeeRecord({
      sessionId: hexToBytes(sid), pubkey: f.players[pid].publicKey, playerId: pid, kind: pid === 0 ? 0 : 1,
      amount: pid === 0 ? f.feeCreate + f.stake : f.stake, nonce: f.nonces[pid],
    }, (m) => signBytes(kp(99).privateKey, m));

    const rejectCases = [
      ['wrong kind', (a) => { a.players[0].feeRecord = { ...f.feeRecords[0], kind: 1 }; }],
      ['wrong amount', (a) => { a.players[0].feeRecord = { ...f.feeRecords[0], amount: f.feeRecords[0].amount + 1n }; }],
      ['wrong nonce', (a) => { a.players[0].feeRecord = { ...f.feeRecords[0], nonce: f.feeRecords[0].nonce + 1 }; }],
      ['forged signature', (a) => { a.players[0].feeRecord = badSign(0); }],
      ['initialStateHex root mismatch', (a) => { a.initialStateRoot = 'ee'.repeat(32); }],
      ['miner key overlaps player key', (a) => { a.miners[0].pubkey = f.players[0].publicKeyHex; }],
      ...(R >= 2 ? [
        ['duplicate player pubkey', (a) => { a.players[1].pubkey = a.players[0].pubkey; }],
        ['substituted non-planned pubkey', (a) => { const other = kp(90 + R); a.players[R - 1].pubkey = other.publicKeyHex; a.players[R - 1].feeRecord = signFeeRecord({ sessionId: hexToBytes(sid), pubkey: other.publicKey, playerId: R - 1, kind: 1, amount: f.stake, nonce: f.nonces[R - 1] }, (m) => signBytes(other.privateKey, m)); }],
      ] : []),
    ];
    for (const [label, mut] of rejectCases) {
      const before = snapLedger(f);
      const args = baseArgs();
      mut(args);
      assert.throws(() => f.ledger.activateSession(sid, args), undefined, `R=${R} must reject ${label}`);
      assert.deepEqual(snapLedger(f), before, `R=${R} rejection (${label}) must leave events/balances/session untouched`);
    }

    const res = f.ledger.activateSession(sid, baseArgs());
    assert.equal(res.ok, true);
    const s = f.ledger.sessions.get(sid);
    assert.equal(s.status, 'active');
    assert.equal(s.playerPool, 50n * BigInt(R));
    assert.equal(s.playerPoolInitial, 50n * BigInt(R));
    assert.equal(s.feesCollected, 10n, `R=${R} only host feeCreate collected as platform fee`);
    assert.equal(f.ledger.getAccount(f.players[0].publicKeyHex).balance, 500n - 60n, `R=${R} host debited feeCreate+stake`);
    for (let i = 1; i < R; i += 1) {
      assert.equal(f.ledger.getAccount(f.players[i].publicKeyHex).balance, 500n - 50n, `R=${R} player ${i} debited stake only`);
    }
    assert.equal(f.ledger.getAccount(f.funder.publicKeyHex).balance, f.initialMint - 4800n, `R=${R} funder debited rewardBudget`);
    assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal, `R=${R} total ledger value conserved`);

    const reloaded = new LedgerService({ walPath: f.walPath });
    assert.equal(reloaded.sessions.get(sid).playerPool, 50n * BigInt(R));
    assert.equal(reloaded.getAccount(f.players[0].publicKeyHex).balance, 440n);
    for (let i = 1; i < R; i += 1) assert.equal(reloaded.getAccount(f.players[i].publicKeyHex).balance, 450n);
    assert.equal(totalLedgerValueV4(reloaded), f.initialTotal, `R=${R} WAL reload conserves total value`);
  }
});
