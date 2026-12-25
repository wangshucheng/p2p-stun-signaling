import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, hexToBytes, utf8, concatBytes } from '../src/chain/bytes.js';
import { makeSigner, verifyBytes } from '../src/chain/keys.js';
import { LedgerService, LedgerError } from '../src/chain/ledger.js';
import { createLedgerHttpServer } from '../src/chain/ledger-http.js';
import {
  createLedgerBackup, verifyLedgerBackup, restoreLedgerBackup,
} from '../src/chain/ledger-backup.js';
import {
  END_RESULT, PROTOCOL_VERSION, signEndBlock, decodeEndBlock, verifyFeeRecord, signFeeRecord, computeRewardsRoot,
  MSG, VOTE_SIZE,
} from '../src/chain/protocol.js';
import { aggregateRewards } from '../src/chain/consensus-config.js';
import { createSimulation, deterministicKey } from '../src/chain/simulation.js';
import { encodePlayAction, encodePlayerPayload } from '../src/chain/core.js';
import {
  collectPlayerViolations, collectPlayerAudits, reportViolationsToLedger,
} from '../src/chain/audit.js';
import {
  makeLedgerBackedGame, settleGame, finishPlannedGame, baseParams, bytesToHex as hexOut,
  submitEpochZeroLatency, nonceFor, runEpochPlanned,
} from './chain-helpers.mjs';

function settleFrozenAudit(ledger, game) {
  const fields = {
    version: PROTOCOL_VERSION, sessionId: hexToBytes(game.sessionId), lastEpoch: 0,
    lastBlockHash: game.sim.genesisHash, rewardsRoot: computeRewardsRoot([]),
    totalFee: 15n, result: END_RESULT.AUDIT_FREEZE,
  };
  const signers = game.minerKeys.slice(0, 3).map((kp, i) => ({ id: i, sign: makeSigner(kp).sign }));
  const endBlock = signEndBlock(fields, signers);
  return ledger.settleSession(game.sessionId, { endBlock, rewards: [], headers: [] });
}

test('ledger-backed game: atomic fees/escrow, EndBlock settlement, idempotency, balances', () => {
  const game = makeLedgerBackedGame({ rewardBudget: 5000n });
  // activation deducted host (escrow + FEE_CREATE) and joiner FEE_JOIN
  assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 6000n - 5000n - 10n);
  assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 100n - 5n);
  const active = game.ledger.getSession(game.sessionId);
  assert.equal(active.status, 'active');
  assert.equal(active.escrowRemaining, '5000');
  assert.equal(active.feesCollected, '15');

  // player cheating is marked in the ledger without fining tokens (§14.2)
  const violation = game.ledger.markPlayerViolation(game.sessionId, { playerId: 0, kind: 'invalid_hand_proof', epoch: 0, evidence: { reason: 'bad proof' } });
  assert.equal(violation.ok, true);
  assert.equal(violation.duplicate, false);
  const violationDup = game.ledger.markPlayerViolation(game.sessionId, { playerId: 0, kind: 'invalid_hand_proof', epoch: 0, evidence: { reason: 'bad proof' } });
  assert.equal(violationDup.duplicate, true);
  assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 6000n - 5000n - 10n, 'violation never deducts tokens');
  assert.equal(game.ledger.getSession(game.sessionId).playerViolations.length, 1);
  assert.throws(() => game.ledger.markPlayerViolation(game.sessionId, { playerId: 2, kind: 'x' }), (e) => e.code === 'BAD_PLAYERS');
  assert.throws(() => game.ledger.markPlayerViolation(game.sessionId, { playerId: 0, kind: '  ' }), (e) => e.code === 'BAD_VIOLATION');
  assert.throws(() => game.ledger.markPlayerViolation('11'.repeat(16), { playerId: 0, kind: 'x' }), (e) => e.code === 'NO_SESSION');

  const fin = finishPlannedGame(game.sim);
  const res = game.ledger.settleSession(game.sessionId, { endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers });
  assert.equal(res.ok, true);
  assert.equal(res.duplicate, false);
  const st = res.settlement;
  assert.equal(st.totalFee, '15');
  assert.equal(st.lastEpoch, fin.epochs - 1);
  assert.equal(st.result, END_RESULT.NORMAL);
  assert.equal(st.headerCount, fin.epochs);
  assert.equal(st.credits.length, fin.rewards.length);
  assert.equal(st.credits.reduce((a, c) => a + BigInt(c.amount), 0n), BigInt(st.totalReward));

  const settled = game.ledger.getSession(game.sessionId);
  assert.equal(settled.status, 'settled');
  assert.equal(settled.escrowRemaining, '0');
  assert.equal(settled.hostRefund, (5000n - BigInt(st.totalReward)).toString());
  assert.equal(settled.feesCollected, '15');
  assert.equal(settled.result, 0);
  assert.equal(settled.playerViolations.length, 1);
  assert.equal(settled.playerViolations[0].playerId, 0);
  assert.equal(settled.playerViolations[0].kind, 'invalid_hand_proof');
  // host pays rewards + feeCreate; the unused reward budget is refunded on settle
  const hostRefund = 5000n - BigInt(st.totalReward);
  assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 990n + hostRefund);
  assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 95n);
  for (const c of st.credits) {
    const acct = game.ledger.getAccount(c.pubkey);
    assert.equal(acct.balance, 50n + BigInt(c.amount));
    assert.equal(acct.staked, 100n);
    assert.equal(acct.reputation, 51);
  }
  // replaying the exact same EndBlock is idempotent and pays nothing twice
  const dup = game.ledger.settleSession(game.sessionId, { endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.settlement.idempotencyKey, st.idempotencyKey);
  assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 990n + hostRefund);
  // a replay with a mismatched off-chain reward list is rejected, not silently accepted
  assert.throws(
    () => game.ledger.settleSession(game.sessionId, { endBlock: fin.endBlock, rewards: [{ minerId: 0, epochs: 1, amount: '1' }], headers: fin.headers }),
    (err) => err instanceof LedgerError && err.code === 'REWARDS_ROOT_MISMATCH',
  );
  // a corrupted signature byte in a replayed EndBlock variant is rejected
  const badVariant = fin.endBlock.slice();
  badVariant[badVariant.length - 1] ^= 1;
  assert.throws(
    () => game.ledger.settleSession(game.sessionId, { endBlock: badVariant, rewards: fin.rewards, headers: fin.headers }),
    (err) => err instanceof LedgerError && err.code === 'BAD_END_BLOCK_SIGS',
  );
  // a validly signed EndBlock for the same tip but a different result is a conflict
  const eb = fin.endBlockDecoded;
  const conflictSigners = game.minerKeys.map((kp, i) => ({ id: i, sign: makeSigner(kp).sign }));
  const conflictEnd = signEndBlock({
    version: eb.version, sessionId: eb.sessionId, lastEpoch: eb.lastEpoch, lastBlockHash: eb.lastBlockHash,
    rewardsRoot: eb.rewardsRoot, totalFee: eb.totalFee,
    result: eb.result === END_RESULT.NORMAL ? END_RESULT.DRAW : END_RESULT.NORMAL,
  }, conflictSigners.slice(0, 3));
  assert.throws(
    () => game.ledger.settleSession(game.sessionId, { endBlock: conflictEnd, rewards: fin.rewards, headers: fin.headers }),
    (err) => err instanceof LedgerError && err.code === 'ALREADY_SETTLED',
  );
  assert.equal(game.ledger.stats().settledSessions, 1);
  assert.equal(game.ledger.stats().feesCollectedTotal, '15');
});

test('equivalent EndBlock signature variants settle idempotently and survive WAL replay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pummel-ledger-variants-'));
  try {
    const walPath = path.join(dir, 'ledger.wal.jsonl');
    const game = makeLedgerBackedGame({ walPath });
    const fin = finishPlannedGame(game.sim);
    const eb = fin.endBlockDecoded;
    const fields = {
      version: eb.version, sessionId: eb.sessionId, lastEpoch: eb.lastEpoch, lastBlockHash: eb.lastBlockHash,
      rewardsRoot: eb.rewardsRoot, totalFee: eb.totalFee, result: eb.result,
    };
    const signers = game.minerKeys.map((kp, i) => ({ id: i, sign: makeSigner(kp).sign }));
    const three = signEndBlock(fields, signers.slice(0, 3));
    const four = signEndBlock(fields, signers);
    const altThree = signEndBlock(fields, signers.slice(1));
    const preimageHex = bytesToHex(decodeEndBlock(three).preimage);
    assert.notDeepEqual(three, four);
    assert.equal(preimageHex, bytesToHex(decodeEndBlock(four).preimage));
    assert.equal(preimageHex, bytesToHex(decodeEndBlock(altThree).preimage));

    const first = game.ledger.settleSession(game.sessionId, { endBlock: three, rewards: fin.rewards, headers: fin.headers });
    assert.equal(first.duplicate, false);
    assert.equal(first.settlement.endBlockPreimage, preimageHex);
    assert.equal(first.settlement.endBlockHash, bytesToHex(blake3(three)));
    const minerBalances = game.minerKeys.map((kp) => game.ledger.getAccount(kp.publicKey).balance);
    const escrowAfter = game.ledger.getSession(game.sessionId).escrowRemaining;

    const variant4 = game.ledger.settleSession(game.sessionId, { endBlock: four, rewards: fin.rewards, headers: fin.headers });
    assert.equal(variant4.duplicate, true);
    assert.equal(variant4.settlement.idempotencyKey, first.settlement.idempotencyKey);
    assert.equal(variant4.settlement.endBlockHash, first.settlement.endBlockHash);
    const variantAlt = game.ledger.settleSession(game.sessionId, { endBlock: altThree, rewards: fin.rewards, headers: fin.headers });
    assert.equal(variantAlt.duplicate, true);
    assert.equal(variantAlt.settlement.endBlockHash, first.settlement.endBlockHash);
    assert.equal(game.ledger.getSession(game.sessionId).escrowRemaining, escrowAfter);
    game.minerKeys.forEach((kp, i) => assert.equal(game.ledger.getAccount(kp.publicKey).balance, minerBalances[i]));

    // Variants still need quorum signatures, matching rewards_root and the same signed preimage.
    const two = signEndBlock(fields, signers.slice(0, 2));
    assert.throws(
      () => game.ledger.settleSession(game.sessionId, { endBlock: two, rewards: fin.rewards, headers: fin.headers }),
      (err) => err.code === 'BAD_END_BLOCK_SIGS',
    );
    const conflict = signEndBlock({
      ...fields, result: eb.result === END_RESULT.NORMAL ? END_RESULT.DRAW : END_RESULT.NORMAL,
    }, signers);
    assert.throws(
      () => game.ledger.settleSession(game.sessionId, { endBlock: conflict, rewards: fin.rewards, headers: fin.headers }),
      (err) => err.code === 'ALREADY_SETTLED',
    );
    assert.throws(
      () => game.ledger.settleSession(game.sessionId, {
        endBlock: four, rewards: [{ minerId: 0, epochs: 1, amount: '1' }], headers: fin.headers,
      }),
      (err) => err.code === 'REWARDS_ROOT_MISMATCH',
    );

    // WAL reload restores the stored preimage and keeps variant replay idempotent.
    const reloaded = new LedgerService({ walPath });
    const reloadDup = reloaded.settleSession(game.sessionId, { endBlock: four, rewards: fin.rewards, headers: fin.headers });
    assert.equal(reloadDup.duplicate, true);
    assert.equal(reloadDup.settlement.endBlockHash, first.settlement.endBlockHash);
    assert.equal(reloadDup.settlement.endBlockPreimage, preimageHex);

    // Legacy WAL settle events without endBlockPreimage still accept variants via field comparison.
    const legacyPath = path.join(dir, 'legacy.wal.jsonl');
    const lines = fs.readFileSync(walPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    let stripped = 0;
    for (const ev of lines) {
      if (ev.type === 'settle' && 'endBlockPreimage' in ev) { delete ev.endBlockPreimage; stripped += 1; }
    }
    assert.equal(stripped, 1);
    fs.writeFileSync(legacyPath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    const legacy = new LedgerService({ walPath: legacyPath });
    assert.equal(legacy.getSettlement(first.settlement.idempotencyKey).endBlockPreimage, null);
    const legacyDup = legacy.settleSession(game.sessionId, { endBlock: four, rewards: fin.rewards, headers: fin.headers });
    assert.equal(legacyDup.duplicate, true);
    assert.equal(legacyDup.settlement.endBlockHash, first.settlement.endBlockHash);
    assert.throws(
      () => legacy.settleSession(game.sessionId, { endBlock: conflict, rewards: fin.rewards, headers: fin.headers }),
      (err) => err.code === 'ALREADY_SETTLED',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger rejects tampered EndBlock, wrong rewards, broken header chain, wrong fees; stays active until valid', () => {
  const game = makeLedgerBackedGame();
  const fin = finishPlannedGame(game.sim);
  assert.ok(fin.headers.length >= 2, 'default demo should confirm several epochs');
  const sid = game.sessionId;
  const p0Before = game.ledger.getAccount(game.p0.publicKey).balance;
  const p1Before = game.ledger.getAccount(game.p1.publicKey).balance;
  const minerBefore = game.minerKeys.map((kp) => game.ledger.getAccount(kp.publicKey));

  const settle = (opts) => game.ledger.settleSession(sid, opts);
  // tampered signature byte
  const badSig = fin.endBlock.slice(); badSig[badSig.length - 1] ^= 1;
  assert.throws(() => settle({ endBlock: badSig, rewards: fin.rewards, headers: fin.headers }),
    (err) => err.code === 'BAD_END_BLOCK_SIGS');
  // wrong reward list -> root mismatch (within escrow)
  assert.throws(() => settle({ endBlock: fin.endBlock, rewards: [{ minerId: 0, epochs: 1, amount: '1' }], headers: fin.headers }),
    (err) => err.code === 'REWARDS_ROOT_MISMATCH');
  // missing header -> continuity failure
  assert.throws(() => settle({ endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers.slice(0, -1) }),
    (err) => err.code === 'CHAIN_DISCONTINUITY');
  assert.throws(() => settle({ endBlock: fin.endBlock, rewards: fin.rewards, headers: [] }),
    (err) => err.code === 'CHAIN_DISCONTINUITY');
  // corrupted header bytes -> signature fails
  const badHeaders = fin.headers.slice();
  const h0 = badHeaders[0].slice(); h0[120] ^= 1; badHeaders[0] = h0;
  assert.throws(() => settle({ endBlock: fin.endBlock, rewards: fin.rewards, headers: badHeaders }),
    (err) => err.code === 'BAD_HEADER_SIG');
  // validly-signed EndBlock with wrong total_fee -> FEES_MISMATCH
  const eb = fin.endBlockDecoded;
  const signers = game.minerKeys.slice(0, 3).map((kp, i) => ({ id: i, sign: makeSigner(kp).sign }));
  const wrongFeeEnd = signEndBlock({
    version: eb.version, sessionId: eb.sessionId, lastEpoch: eb.lastEpoch, lastBlockHash: eb.lastBlockHash,
    rewardsRoot: eb.rewardsRoot, totalFee: eb.totalFee + 1n, result: eb.result,
  }, signers);
  assert.throws(() => settle({ endBlock: wrongFeeEnd, rewards: fin.rewards, headers: fin.headers }),
    (err) => err.code === 'FEES_MISMATCH');
  // wrong session id
  const otherSim = createSimulation({ sessionId: 'ffeeddccbbaa99887766554433221100', seed: 'deterministic', dealSeed: 'deterministic', params: baseParams({ k: 2 }) });
  void otherSim;
  // nothing was mutated by the rejected attempts
  const stillActive = game.ledger.getSession(sid);
  assert.equal(stillActive.status, 'active');
  assert.equal(stillActive.escrowRemaining, '5000');
  assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, p0Before);
  assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, p1Before);
  for (const b of minerBefore) assert.equal(game.ledger.getAccount(b.pubkey).balance, b.balance);
  // now the valid settlement succeeds
  const ok = settle({ endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers });
  assert.equal(ok.duplicate, false);
  // a different EndBlock (new tip) for an already settled session is rejected
  const nextTipEnd = signEndBlock({
    version: eb.version, sessionId: eb.sessionId, lastEpoch: eb.lastEpoch + 1, lastBlockHash: eb.lastBlockHash,
    rewardsRoot: eb.rewardsRoot, totalFee: eb.totalFee, result: eb.result,
  }, signers);
  assert.throws(() => settle({ endBlock: nextTipEnd, rewards: fin.rewards, headers: fin.headers }),
    (err) => err.code === 'ALREADY_SETTLED');
});

test('audit freeze EndBlock (result=1) at genesis tip settles fees with zero rewards and no header chain', () => {
  const game = makeLedgerBackedGame();
  const fields = {
    version: PROTOCOL_VERSION, sessionId: hexToBytes(game.sessionId), lastEpoch: 0,
    lastBlockHash: game.sim.genesisHash, rewardsRoot: computeRewardsRoot([]),
    totalFee: 15n, result: END_RESULT.AUDIT_FREEZE,
  };
  const signers = game.minerKeys.slice(0, 3).map((kp, i) => ({ id: i, sign: makeSigner(kp).sign }));
  const endBlock = signEndBlock(fields, signers);
  const res = game.ledger.settleSession(game.sessionId, { endBlock, rewards: [], headers: [] });
  assert.equal(res.ok, true);
  assert.equal(res.duplicate, false);
  assert.equal(res.settlement.result, END_RESULT.AUDIT_FREEZE);
  assert.equal(res.settlement.totalReward, '0');
  assert.deepEqual(res.settlement.credits, []);
  const session = game.ledger.getSession(game.sessionId);
  assert.equal(session.status, 'settled');
  assert.equal(session.result, END_RESULT.AUDIT_FREEZE);
  assert.equal(session.escrowRemaining, '5000', 'no rewards paid to miners on frozen audit');
  assert.equal(session.feesCollected, '15');
  assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 990n);
  assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 95n);
  for (const kp of game.minerKeys) assert.equal(game.ledger.getAccount(kp.publicKey).balance, 50n);
  // without headers, a non-zero lastEpoch is not allowed
  const game2 = makeLedgerBackedGame();
  const game2Fields = {
    version: PROTOCOL_VERSION, sessionId: hexToBytes(game2.sessionId), lastEpoch: 1,
    lastBlockHash: game2.sim.genesisHash, rewardsRoot: computeRewardsRoot([]),
    totalFee: 15n, result: END_RESULT.AUDIT_FREEZE,
  };
  const game2Signers = game2.minerKeys.slice(0, 3).map((kp, i) => ({ id: i, sign: makeSigner(kp).sign }));
  const badEnd = signEndBlock(game2Fields, game2Signers);
  assert.throws(() => game2.ledger.settleSession(game2.sessionId, { endBlock: badEnd, rewards: [], headers: [] }),
    (e) => e.code === 'CHAIN_DISCONTINUITY');
});

test('ledger enforces escrow budget: rewards above locked budget are rejected', () => {
  const game = makeLedgerBackedGame({ rewardBudget: 100n });
  const fin = finishPlannedGame(game.sim);
  const total = fin.rewards.reduce((a, r) => a + BigInt(r.amount), 0n);
  assert.ok(total > 100n, `expected rewards ${total} to exceed tiny escrow`);
  assert.throws(
    () => game.ledger.settleSession(game.sessionId, { endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers }),
    (err) => err.code === 'INSUFFICIENT_ESCROW',
  );
  assert.equal(game.ledger.getSession(game.sessionId).status, 'active');
  assert.equal(game.ledger.getSession(game.sessionId).escrowRemaining, '100');
});

test('session request/activate: errors for balances, fee records, miner list; happy path locks funds', () => {
  const ledger = new LedgerService();
  const p0 = deterministicKey('player', 'p0');
  const p1 = deterministicKey('player', 'p1');
  const minerKeys = [0, 1, 2, 3].map((i) => deterministicKey('miner', String(i)));
  ledger.createAccount(p0.publicKey, { balance: 1000n });
  ledger.createAccount(p1.publicKey, { balance: 50n });
  for (const kp of minerKeys) ledger.createAccount(kp.publicKey, { balance: 10n, staked: 100n });
  const poor = deterministicKey('poor', '1');
  ledger.createAccount(poor.publicKey, { balance: 1n });
  const rulesHash = blake3(utf8('rules:test'));

  assert.throws(() => ledger.requestSession({ hostPubkey: deterministicKey('missing', '1').publicKey, rulesHash, rewardBudget: 10n }), (e) => e.code === 'NO_ACCOUNT');
  assert.throws(() => ledger.requestSession({ hostPubkey: poor.publicKey, rulesHash, rewardBudget: 100n }), (e) => e.code === 'INSUFFICIENT_BALANCE');

  const s = ledger.requestSession({ hostPubkey: p0.publicKey, rulesHash, rewardBudget: 100n, feeCreate: 10n, feeJoin: 5n, escrowRef: 'e' });
  assert.equal(s.status, 'pending');
  assert.throws(() => ledger.markPlayerViolation(s.sessionIdHex, { playerId: 0, kind: 'premature' }), (e) => e.code === 'BAD_STATUS');
  assert.equal(s.sessionId.length, 16);
  const params = baseParams({ k: 2 });
  const sim = createSimulation({
    sessionId: s.sessionId, seed: 'deterministic', dealSeed: 'deterministic', params,
    feeCreate: 10n, feeJoin: 5n, minerKeys, playerKeys: [p0, p1], rulesHash,
  });
  const playersOk = [
    { playerId: 0, pubkey: sim.players[0].publicKey, feeRecord: sim.feeRecords[0] },
    { playerId: 1, pubkey: sim.players[1].publicKey, feeRecord: sim.feeRecords[1] },
  ];
  const minersOk = sim.miners.map((m) => ({ id: m.id, pubkey: m.publicKey }));
  const activate = (overrides = {}) => ledger.activateSession(s.sessionId, {
    players: playersOk, miners: minersOk, params, genesisHash: sim.genesisHash, initialStateRoot: sim.initialStateRoot,
    ...overrides,
  });

  // bad fee record signature
  const badSigRec = { ...sim.feeRecords[0], sig: sim.feeRecords[0].sig.slice() };
  badSigRec.sig[0] ^= 1;
  assert.throws(() => activate({ players: [{ ...playersOk[0], feeRecord: badSigRec }, playersOk[1]] }), (e) => e.code === 'BAD_FEE_SIG');
  // swapped kind
  assert.throws(() => activate({ players: [{ ...playersOk[0], feeRecord: sim.feeRecords[1] }, playersOk[1]] }), (e) => e.code === 'BAD_FEE_RECORD');
  // amount mismatch signed by the right key
  const wrongAmountRec = signFeeRecord({ sessionId: s.sessionId, playerId: 0, pubkey: p0.publicKey, kind: 0, amount: 11n, nonce: 9 }, makeSigner(p0).sign);
  assert.throws(() => activate({ players: [{ ...playersOk[0], feeRecord: wrongAmountRec }, playersOk[1]] }), (e) => e.code === 'BAD_FEE_RECORD');
  // fee record bound to the wrong player key
  assert.throws(() => activate({ players: [{ ...playersOk[0], pubkey: p1.publicKey }, playersOk[1]] }), (e) => e.code === 'BAD_FEE_RECORD');
  // fee record claims the right pubkey but carries a signature from another key
  const misSig = { ...sim.feeRecords[0], pubkey: p1.publicKey };
  assert.throws(() => activate({ players: [{ ...playersOk[0], pubkey: p1.publicKey, feeRecord: misSig }, playersOk[1]] }), (e) => e.code === 'BAD_FEE_SIG');
  // duplicate player pubkeys
  const p1Fee = signFeeRecord({ sessionId: s.sessionId, playerId: 0, pubkey: p1.publicKey, kind: 0, amount: 10n, nonce: 8 }, makeSigner(p1).sign);
  assert.throws(() => activate({ players: [{ ...playersOk[0], pubkey: p1.publicKey, feeRecord: p1Fee }, playersOk[1]] }), (e) => e.code === 'BAD_PLAYERS');
  // player 0 must be the session host
  const p2 = deterministicKey('player', 'p2');
  ledger.createAccount(p2.publicKey, { balance: 100n });
  const p2Fee = signFeeRecord({ sessionId: s.sessionId, playerId: 0, pubkey: p2.publicKey, kind: 0, amount: 10n, nonce: 7 }, makeSigner(p2).sign);
  assert.throws(() => activate({ players: [{ ...playersOk[0], pubkey: p2.publicKey, feeRecord: p2Fee }, playersOk[1]] }), (e) => e.code === 'BAD_HOST');
  // duplicate miner pubkey
  assert.throws(() => activate({ miners: [minersOk[0], { ...minersOk[1], pubkey: minersOk[0].pubkey }, minersOk[2], minersOk[3]] }), (e) => e.code === 'BAD_MINERS');
  // player cannot be a miner
  assert.throws(() => activate({ miners: [minersOk[0], { ...minersOk[1], pubkey: p0.publicKey }, minersOk[2], minersOk[3]] }), (e) => e.code === 'BAD_MINERS');
  // wrong player count
  assert.throws(() => activate({ players: [playersOk[0]] }), (e) => e.code === 'BAD_PLAYERS');

  // still pending and untouched
  assert.equal(ledger.getSession(s.sessionId).status, 'pending');
  assert.equal(ledger.getAccount(p0.publicKey).balance, 1000n);
  assert.equal(ledger.getAccount(p1.publicKey).balance, 50n);
  // valid activation locks funds exactly once
  const out = activate();
  assert.equal(out.ok, true);
  assert.equal(out.status, 'active');
  assert.equal(ledger.getAccount(p0.publicKey).balance, 1000n - 100n - 10n);
  assert.equal(ledger.getAccount(p1.publicKey).balance, 50n - 5n);
  assert.equal(out.totalFee, '15');
  assert.equal(out.feesCollected, '15');
  assert.throws(() => activate(), (e) => e.code === 'BAD_STATUS');
});

test('session cancel/expiry refunds locked funds atomically and survives WAL reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ledger-cancel-'));
  try {
    // 1) pending cancellation moves no funds, is idempotent and rejects later settlement marks
    const pendingLedger = new LedgerService({ walPath: path.join(dir, 'pending.wal.jsonl') });
    const host = deterministicKey('cancel-host', 'p');
    pendingLedger.createAccount(host.publicKey, { balance: 1000n });
    const rulesHash = blake3(utf8('pummel-chain.rules.duel.v1'));
    const req = pendingLedger.requestSession({
      hostPubkey: host.publicKey, rulesHash, rewardBudget: 500n, feeCreate: 10n, feeJoin: 5n, nowMs: 1000,
    });
    assert.equal(req.status, 'pending');
    assert.equal(req.createdAtMs, 1000);
    const hostBefore = pendingLedger.getAccount(host.publicKey).balance;
    const c1 = pendingLedger.cancelSession(req.sessionIdHex, { reason: 'host_abort', nowMs: 1100 });
    assert.equal(c1.ok, true);
    assert.equal(c1.duplicate, false);
    assert.equal(c1.session.status, 'cancelled');
    assert.equal(c1.session.cancelReason, 'host_abort');
    assert.equal(c1.session.escrowRemaining, '0');
    assert.equal(c1.session.refundedTotal, '0');
    assert.deepEqual(c1.refunds, []);
    assert.equal(pendingLedger.getAccount(host.publicKey).balance, hostBefore);
    const c1dup = pendingLedger.cancelSession(req.sessionIdHex, { reason: 'again', nowMs: 1200 });
    assert.equal(c1dup.duplicate, true);
    assert.equal(c1dup.session.cancelReason, 'host_abort');
    assert.equal(pendingLedger.events.filter((e) => e.type === 'session_cancel').length, 1);
    assert.equal(pendingLedger.stats().cancelledSessions, 1);
    assert.throws(() => pendingLedger.markPlayerViolation(req.sessionIdHex, { playerId: 0, kind: 'late' }), (e) => e.code === 'BAD_STATUS');
    assert.throws(() => pendingLedger.cancelSession('11'.repeat(16)), (e) => e.code === 'NO_SESSION');
    const pendingReload = new LedgerService({ walPath: pendingLedger.walPath });
    assert.equal(pendingReload.getSession(req.sessionIdHex).status, 'cancelled');
    assert.equal(pendingReload.getSession(req.sessionIdHex).cancelReason, 'host_abort');

    // 2) active cancellation refunds host escrow+create fee and player1 join fee; reload is identical
    const activeWal = path.join(dir, 'active.wal.jsonl');
    const game = makeLedgerBackedGame({ walPath: activeWal, createdAtMs: 2000, activatedAtMs: 2100 });
    assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 990n);
    assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 95n);
    const activeCancel = game.ledger.cancelSession(game.sessionId, { reason: 'operator_cancel', nowMs: 3000 });
    assert.equal(activeCancel.duplicate, false);
    assert.equal(activeCancel.refundedTotal, '5015');
    assert.equal(activeCancel.session.status, 'cancelled');
    assert.equal(activeCancel.session.escrowRemaining, '0');
    assert.equal(activeCancel.session.feesCollected, '0');
    assert.equal(activeCancel.session.totalFee, '15');
    assert.equal(activeCancel.session.cancelReason, 'operator_cancel');
    assert.deepEqual(activeCancel.refunds, [
      { pubkey: bytesToHex(game.p0.publicKey), amount: '5010' },
      { pubkey: bytesToHex(game.p1.publicKey), amount: '5' },
    ]);
    assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 6000n);
    assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 100n);
    assert.equal(game.ledger.stats().cancelledSessions, 1);
    assert.equal(game.ledger.stats().feesCollectedTotal, '0');
    const c2 = game.ledger.cancelSession(game.sessionId, { nowMs: 3100 });
    assert.equal(c2.duplicate, true);
    assert.equal(c2.refundedTotal, '5015');
    assert.equal(game.ledger.events.filter((e) => e.type === 'session_cancel').length, 1);
    const activeReload = new LedgerService({ walPath: activeWal });
    const reloadedSession = activeReload.getSession(game.sessionId);
    assert.equal(reloadedSession.status, 'cancelled');
    assert.equal(reloadedSession.cancelReason, 'operator_cancel');
    assert.equal(reloadedSession.refundedTotal, '5015');
    assert.equal(reloadedSession.refunds.length, 2);
    assert.equal(activeReload.getAccount(game.p0.publicKey).balance, 6000n);
    assert.equal(activeReload.getAccount(game.p1.publicKey).balance, 100n);

    // 3) expiry sweep uses stored timestamps: pending TTL then active TTL; too-early sweeps do nothing
    const expiryWal = path.join(dir, 'expiry.wal.jsonl');
    const expGame = makeLedgerBackedGame({ walPath: expiryWal, createdAtMs: 1000, activatedAtMs: 2000 });
    const expPending = expGame.ledger.requestSession({
      hostPubkey: expGame.p0.publicKey, rulesHash: expGame.rulesHash, rewardBudget: 100n,
      feeCreate: 10n, feeJoin: 5n, nowMs: 1000,
    });
    let sweep = expGame.ledger.expireSessions({ nowMs: 1500, pendingTtlMs: 1000, activeTtlMs: 10000 });
    assert.equal(sweep.count, 0);
    sweep = expGame.ledger.expireSessions({ nowMs: 2000, pendingTtlMs: 1000, activeTtlMs: 10000 });
    assert.equal(sweep.count, 1);
    assert.equal(sweep.expired[0].sessionIdHex, expPending.sessionIdHex);
    assert.equal(sweep.expired[0].previousStatus, 'pending');
    assert.equal(sweep.expired[0].reason, 'expired_pending');
    assert.equal(expGame.ledger.getSession(expPending.sessionIdHex).status, 'cancelled');
    assert.equal(expGame.ledger.getAccount(expGame.p0.publicKey).balance, 990n);
    sweep = expGame.ledger.expireSessions({ nowMs: 7000, pendingTtlMs: 100000, activeTtlMs: 5000 });
    assert.equal(sweep.count, 1);
    assert.equal(sweep.expired[0].sessionIdHex, expGame.sessionId);
    assert.equal(sweep.expired[0].previousStatus, 'active');
    assert.equal(sweep.expired[0].reason, 'expired_active');
    assert.equal(sweep.expired[0].refundedTotal, '5015');
    assert.equal(expGame.ledger.getSession(expGame.sessionId).status, 'cancelled');
    assert.equal(expGame.ledger.getAccount(expGame.p0.publicKey).balance, 6000n);
    assert.equal(expGame.ledger.getAccount(expGame.p1.publicKey).balance, 100n);
    assert.throws(() => expGame.ledger.expireSessions({ pendingTtlMs: -1 }), (e) => e.code === 'BAD_FIELD');
    const expReload = new LedgerService({ walPath: expiryWal });
    assert.equal(expReload.getSession(expGame.sessionId).cancelReason, 'expired_active');
    assert.equal(expReload.getSession(expPending.sessionIdHex).cancelReason, 'expired_pending');
    assert.equal(expReload.getAccount(expGame.p0.publicKey).balance, 6000n);

    // 4) settled sessions cannot be cancelled; cancelling keeps the settlement record intact
    const settledLedger = new LedgerService({ walPath: path.join(dir, 'settled.wal.jsonl') });
    const settledGame = makeLedgerBackedGame({ ledger: settledLedger });
    const fin = finishPlannedGame(settledGame.sim);
    settledLedger.settleSession(settledGame.sessionId, { endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers });
    assert.throws(() => settledLedger.cancelSession(settledGame.sessionId), (e) => e.code === 'ALREADY_SETTLED');
    assert.equal(settledLedger.getSession(settledGame.sessionId).status, 'settled');
    assert.equal(settledLedger.events.filter((e) => e.type === 'session_cancel').length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger HTTP cancel and expire-sessions routes: admin-only, atomic refunds, stats', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ledger-cancel-http-'));
  const adminToken = 'cancel-admin-token';
  const game = makeLedgerBackedGame({
    walPath: path.join(dir, 'ledger.wal.jsonl'), createdAtMs: 1000, activatedAtMs: 2000,
  });
  const pending = game.ledger.requestSession({
    hostPubkey: game.p0.publicKey, rulesHash: game.rulesHash, rewardBudget: 100n,
    feeCreate: 10n, feeJoin: 5n, nowMs: 2500,
  });
  const server = createLedgerHttpServer({ ledger: game.ledger, adminToken });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (pathname, body, token = null) => fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-ledger-admin-token': token } : {}) },
    body: JSON.stringify(body),
  });
  try {
    let r = await post(`/sessions/${game.sessionId}/cancel`, { reason: 'http_cancel', nowMs: 3000 });
    assert.equal(r.status, 403);
    r = await post(`/sessions/${game.sessionId}/cancel`, { reason: 'http_cancel', nowMs: 3000 }, 'wrong');
    assert.equal(r.status, 403);
    r = await post(`/sessions/${game.sessionId}/cancel`, { reason: 'http_cancel', nowMs: 3000 }, adminToken);
    assert.equal(r.status, 200);
    let body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.duplicate, false);
    assert.equal(body.session.status, 'cancelled');
    assert.equal(body.session.cancelReason, 'http_cancel');
    assert.equal(body.refundedTotal, '5015');
    assert.equal(body.refunds.length, 2);
    assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 6000n);
    assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 100n);

    r = await post('/maintenance/expire-sessions', { nowMs: 4000, pendingTtlMs: 1000, activeTtlMs: 10000 });
    assert.equal(r.status, 403);
    r = await post('/maintenance/expire-sessions', { nowMs: 4000, pendingTtlMs: 1000, activeTtlMs: 10000 }, adminToken);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.count, 1);
    assert.equal(body.expired[0].sessionIdHex, pending.sessionIdHex);
    assert.equal(body.expired[0].reason, 'expired_pending');
    assert.equal(game.ledger.getSession(pending.sessionIdHex).status, 'cancelled');

    r = await fetch(`${base}/sessions/${game.sessionId}`);
    body = await r.json();
    assert.equal(body.session.status, 'cancelled');
    assert.equal(body.session.refundedTotal, '5015');
    r = await fetch(`${base}/health`);
    body = await r.json();
    assert.equal(body.cancelledSessions, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FrozenAudit arbitration: open/propose/timelock/cancel/reopen/finalize, strict allocations, WAL reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ledger-arb-'));
  const walPath = path.join(dir, 'ledger.wal.jsonl');
  try {
    // Only settled FrozenAudit sessions are eligible.
    const activeGame = makeLedgerBackedGame();
    assert.throws(() => activeGame.ledger.openArbitration(activeGame.sessionId), (e) => e.code === 'BAD_STATUS');
    assert.equal(activeGame.ledger.getArbitration(activeGame.sessionId), null);
    assert.throws(() => activeGame.ledger.proposeArbitration(activeGame.sessionId, { allocations: [], resolution: 'x' }), (e) => e.code === 'NO_ARBITRATION');
    assert.throws(() => activeGame.ledger.finalizeArbitration(activeGame.sessionId), (e) => e.code === 'NO_ARBITRATION');
    assert.throws(() => activeGame.ledger.cancelArbitration(activeGame.sessionId), (e) => e.code === 'NO_ARBITRATION');
    assert.throws(() => activeGame.ledger.openArbitration('11'.repeat(16)), (e) => e.code === 'NO_SESSION');
    const normalGame = makeLedgerBackedGame();
    const normalFin = finishPlannedGame(normalGame.sim);
    normalGame.ledger.settleSession(normalGame.sessionId, { endBlock: normalFin.endBlock, rewards: normalFin.rewards, headers: normalFin.headers });
    assert.throws(() => normalGame.ledger.openArbitration(normalGame.sessionId), (e) => e.code === 'NOT_AUDIT_FROZEN');

    const game = makeLedgerBackedGame({ walPath, rewardBudget: 5000n });
    const settledFrozen = settleFrozenAudit(game.ledger, game);
    assert.equal(settledFrozen.settlement.result, END_RESULT.AUDIT_FREEZE);
    const hostHex = bytesToHex(game.p0.publicKey);
    const p1Hex = bytesToHex(game.p1.publicKey);
    const miner0Hex = bytesToHex(game.minerKeys[0].publicKey);
    const miner1Hex = bytesToHex(game.minerKeys[1].publicKey);
    const outsider = deterministicKey('arb-outsider', '1');
    game.ledger.createAccount(outsider.publicKey, { balance: 10n });

    // open is idempotent while open
    const opened = game.ledger.openArbitration(game.sessionId, { reason: 'vote_blackout', nowMs: 1000 });
    assert.equal(opened.ok, true);
    assert.equal(opened.duplicate, false);
    assert.equal(opened.arbitration.status, 'open');
    assert.equal(opened.arbitration.attempt, 1);
    assert.equal(opened.arbitration.reason, 'vote_blackout');
    assert.equal(opened.arbitration.openedAtMs, 1000);
    const openedDup = game.ledger.openArbitration(game.sessionId, { reason: 'other', nowMs: 1100 });
    assert.equal(openedDup.duplicate, true);
    assert.equal(openedDup.arbitration.reason, 'vote_blackout');
    assert.equal(game.ledger.events.filter((e) => e.type === 'arbitration_open').length, 1);
    assert.equal(game.ledger.getSession(game.sessionId).arbitration.status, 'open');

    // strict allocation validation: sum must equal escrow; recipients limited to participants
    const baseAlloc = [
      { pubkey: hostHex, amount: '3000' },
      { pubkey: p1Hex, amount: '500' },
      { pubkey: miner0Hex, amount: '1000' },
      { pubkey: miner1Hex, amount: '500' },
    ];
    const propose = (overrides = {}) => game.ledger.proposeArbitration(game.sessionId, {
      allocations: baseAlloc, resolution: 'partial refund + miner compensation', timelockMs: 3600000, nowMs: 10000, ...overrides,
    });
    assert.throws(() => propose({ allocations: baseAlloc.slice(0, 3) }), (e) => e.code === 'BAD_ALLOCATION');
    assert.throws(() => propose({ allocations: [...baseAlloc.slice(0, 3), { pubkey: hostHex, amount: '1000' }] }), (e) => e.code === 'BAD_ALLOCATION');
    assert.throws(() => propose({ allocations: [...baseAlloc.slice(0, 3), { pubkey: outsider.publicKeyHex, amount: '500' }] }), (e) => e.code === 'BAD_ALLOCATION');
    assert.throws(() => propose({ allocations: [{ pubkey: hostHex, amount: '0' }] }), (e) => e.code === 'BAD_ALLOCATION');
    assert.throws(() => propose({ allocations: [{ pubkey: hostHex, amount: '-5' }] }), (e) => e.code === 'BAD_ALLOCATION');
    assert.throws(() => propose({ resolution: '   ' }), (e) => e.code === 'BAD_FIELD');
    assert.throws(() => propose({ timelockMs: -1 }), (e) => e.code === 'BAD_FIELD');
    assert.equal(game.ledger.getArbitration(game.sessionId).status, 'open');

    const proposed = propose();
    assert.equal(proposed.ok, true);
    assert.equal(proposed.duplicate, false);
    assert.equal(proposed.arbitration.status, 'proposed');
    assert.equal(proposed.arbitration.proposedAtMs, 10000);
    assert.equal(proposed.arbitration.timelockMs, 3600000);
    assert.equal(proposed.arbitration.finalizeAfterMs, 3610000);
    assert.equal(proposed.arbitration.allocations.length, 4);
    assert.equal(proposed.arbitration.allocations.reduce((a, r) => a + BigInt(r.amount), 0n), 5000n);
    // sorted canonical allocation order
    assert.deepEqual(proposed.arbitration.allocations.map((r) => r.pubkey), [
      [hostHex, p1Hex, miner0Hex, miner1Hex].sort((a, b) => a.localeCompare(b))[0],
      [hostHex, p1Hex, miner0Hex, miner1Hex].sort((a, b) => a.localeCompare(b))[1],
      [hostHex, p1Hex, miner0Hex, miner1Hex].sort((a, b) => a.localeCompare(b))[2],
      [hostHex, p1Hex, miner0Hex, miner1Hex].sort((a, b) => a.localeCompare(b))[3],
    ]);
    const proposeDup = propose({ nowMs: 50000 });
    assert.equal(proposeDup.duplicate, true);
    assert.equal(proposeDup.arbitration.proposedAtMs, 10000, 'duplicate proposal keeps the original timelock');
    assert.throws(() => propose({ resolution: 'changed' }), (e) => e.code === 'ARBITRATION_PROPOSED');
    assert.throws(() => game.ledger.openArbitration(game.sessionId), (e) => e.code === 'ARBITRATION_PROPOSED');

    // timelock blocks early finalization; balances and escrow are unchanged
    assert.throws(() => game.ledger.finalizeArbitration(game.sessionId, { nowMs: 3609999 }), (e) => e.code === 'TIMELOCK_ACTIVE');
    assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 990n);
    assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 95n);
    assert.equal(game.ledger.getSession(game.sessionId).escrowRemaining, '5000');

    // cancel before finalization moves no funds; reopen creates attempt 2 with cleared proposal
    const cancelled = game.ledger.cancelArbitration(game.sessionId, { reason: 'needs_review', nowMs: 3600000 });
    assert.equal(cancelled.arbitration.status, 'cancelled');
    assert.equal(cancelled.arbitration.cancelReason, 'needs_review');
    assert.equal(cancelled.session.escrowRemaining, '5000');
    const cancelledDup = game.ledger.cancelArbitration(game.sessionId, { nowMs: 3600001 });
    assert.equal(cancelledDup.duplicate, true);
    const reopened = game.ledger.openArbitration(game.sessionId, { reason: 'second_review', nowMs: 3700000 });
    assert.equal(reopened.duplicate, false);
    assert.equal(reopened.arbitration.attempt, 2);
    assert.equal(reopened.arbitration.status, 'open');
    assert.equal(reopened.arbitration.resolution, null);
    assert.equal(reopened.arbitration.allocations.length, 0);

    const finalAlloc = [
      { pubkey: hostHex, amount: '4000' },
      { pubkey: p1Hex, amount: '1000' },
    ];
    const proposed2 = game.ledger.proposeArbitration(game.sessionId, {
      allocations: finalAlloc, resolution: 'host refund + player compensation', timelockMs: 5000, nowMs: 3800000,
    });
    assert.equal(proposed2.arbitration.finalizeAfterMs, 3805000);
    assert.throws(() => game.ledger.finalizeArbitration(game.sessionId, { nowMs: 3804999 }), (e) => e.code === 'TIMELOCK_ACTIVE');
    const finalized = game.ledger.finalizeArbitration(game.sessionId, { nowMs: 3805000 });
    assert.equal(finalized.ok, true);
    assert.equal(finalized.duplicate, false);
    assert.equal(finalized.distributedTotal, '5000');
    assert.equal(finalized.arbitration.status, 'finalized');
    assert.equal(finalized.arbitration.finalizedAtMs, 3805000);
    assert.equal(finalized.arbitration.distributedTotal, '5000');
    assert.equal(finalized.session.status, 'settled');
    assert.equal(finalized.session.result, END_RESULT.AUDIT_FREEZE);
    assert.equal(finalized.session.escrowRemaining, '0');
    assert.equal(finalized.session.feesCollected, '15');
    assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 990n + 4000n);
    assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 95n + 1000n);
    for (const kp of game.minerKeys) assert.equal(game.ledger.getAccount(kp.publicKey).balance, 50n);

    // finalize is idempotent and terminal; no double payout, no reopen/cancel
    const finalDup = game.ledger.finalizeArbitration(game.sessionId, { nowMs: 4000000 });
    assert.equal(finalDup.duplicate, true);
    assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 4990n);
    assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 1095n);
    assert.equal(game.ledger.events.filter((e) => e.type === 'arbitration_finalize').length, 1);
    assert.throws(() => game.ledger.cancelArbitration(game.sessionId), (e) => e.code === 'ALREADY_FINALIZED');
    assert.throws(() => game.ledger.openArbitration(game.sessionId), (e) => e.code === 'ALREADY_FINALIZED');
    assert.throws(() => game.ledger.proposeArbitration(game.sessionId, { allocations: finalAlloc, resolution: 'again' }), (e) => e.code === 'ALREADY_FINALIZED');
    assert.equal(game.ledger.stats().arbitrationCases, 1);
    assert.equal(game.ledger.stats().arbitrationFinalized, 1);

    // WAL reload, backup verification, and further replay preserve the final arbitration state and balances
    const reloaded = new LedgerService({ walPath });
    const rs = reloaded.getSession(game.sessionId);
    assert.equal(rs.arbitration.status, 'finalized');
    assert.equal(rs.arbitration.attempt, 2);
    assert.equal(rs.arbitration.allocations.length, 2);
    assert.equal(rs.arbitration.distributedTotal, '5000');
    assert.equal(rs.escrowRemaining, '0');
    assert.equal(reloaded.getAccount(game.p0.publicKey).balance, 4990n);
    assert.equal(reloaded.getAccount(game.p1.publicKey).balance, 1095n);
    assert.equal(reloaded.stats().arbitrationCases, 1);
    assert.equal(reloaded.stats().arbitrationFinalized, 1);
    const backupPath = path.join(dir, 'arb.backup.json');
    createLedgerBackup({ walPath, outPath: backupPath, createdAt: '2026-01-01T00:00:00.000Z' });
    const verified = verifyLedgerBackup(backupPath);
    assert.equal(verified.ok, true);
    assert.equal(verified.eventCount, reloaded.events.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger HTTP arbitration routes: admin-only transitions, validation errors, timelock and final payout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ledger-arb-http-'));
  const adminToken = 'arb-admin-token';
  const game = makeLedgerBackedGame({ walPath: path.join(dir, 'ledger.wal.jsonl') });
  settleFrozenAudit(game.ledger, game);
  const server = createLedgerHttpServer({ ledger: game.ledger, adminToken });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (pathname, body, token = null) => fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-ledger-admin-token': token } : {}) },
    body: JSON.stringify(body),
  });
  const hostHex = bytesToHex(game.p0.publicKey);
  const p1Hex = bytesToHex(game.p1.publicKey);
  try {
    let r = await fetch(`${base}/sessions/${game.sessionId}/arbitration`);
    assert.equal(r.status, 404);
    let body = await r.json();
    assert.equal(body.error.code, 'NO_ARBITRATION');
    r = await fetch(`${base}/sessions/${'1'.repeat(32)}/arbitration`);
    assert.equal(r.status, 404);
    body = await r.json();
    assert.equal(body.error.code, 'NO_SESSION');

    r = await post(`/sessions/${game.sessionId}/arbitration/open`, { nowMs: 1000 });
    assert.equal(r.status, 403);
    r = await post(`/sessions/${game.sessionId}/arbitration/open`, { nowMs: 1000 }, 'wrong');
    assert.equal(r.status, 403);
    r = await post(`/sessions/${game.sessionId}/arbitration/open`, { reason: 'opponent_offline', nowMs: 1000 }, adminToken);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.arbitration.status, 'open');
    assert.equal(body.arbitration.reason, 'opponent_offline');

    r = await fetch(`${base}/sessions/${game.sessionId}/arbitration`);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.arbitration.status, 'open');

    const allocations = [
      { pubkey: hostHex, amount: '4500' },
      { pubkey: p1Hex, amount: '500' },
    ];
    r = await post(`/sessions/${game.sessionId}/arbitration/propose`, { allocations, resolution: 'split', timelockMs: 1000, nowMs: 2000 });
    assert.equal(r.status, 403);
    r = await post(`/sessions/${game.sessionId}/arbitration/propose`, {
      allocations: [{ pubkey: hostHex, amount: '4500' }], resolution: 'short', timelockMs: 1000, nowMs: 2000,
    }, adminToken);
    assert.equal(r.status, 400);
    body = await r.json();
    assert.equal(body.error.code, 'BAD_ALLOCATION');
    r = await post(`/sessions/${game.sessionId}/arbitration/propose`, {
      allocations, resolution: 'split', timelockMs: 1000, nowMs: 2000,
    }, adminToken);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.arbitration.status, 'proposed');
    assert.equal(body.arbitration.finalizeAfterMs, 3000);

    r = await post(`/sessions/${game.sessionId}/arbitration/finalize`, { nowMs: 2999 });
    assert.equal(r.status, 403);
    r = await post(`/sessions/${game.sessionId}/arbitration/finalize`, { nowMs: 2999 }, adminToken);
    assert.equal(r.status, 409);
    body = await r.json();
    assert.equal(body.error.code, 'TIMELOCK_ACTIVE');

    r = await post(`/sessions/${game.sessionId}/arbitration/cancel`, { reason: 'revise', nowMs: 3000 });
    assert.equal(r.status, 403);
    r = await post(`/sessions/${game.sessionId}/arbitration/cancel`, { reason: 'revise', nowMs: 3000 }, adminToken);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.arbitration.status, 'cancelled');
    assert.equal(body.session.escrowRemaining, '5000');

    r = await post(`/sessions/${game.sessionId}/arbitration/open`, { reason: 'reopened', nowMs: 3100 }, adminToken);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.arbitration.attempt, 2);
    r = await post(`/sessions/${game.sessionId}/arbitration/propose`, {
      allocations, resolution: 'final split', timelockMs: 0, nowMs: 3200,
    }, adminToken);
    assert.equal(r.status, 200);
    r = await post(`/sessions/${game.sessionId}/arbitration/finalize`, { nowMs: 3200 }, adminToken);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.duplicate, false);
    assert.equal(body.distributedTotal, '5000');
    assert.equal(body.arbitration.status, 'finalized');
    assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 990n + 4500n);
    assert.equal(game.ledger.getAccount(game.p1.publicKey).balance, 95n + 500n);
    assert.equal(game.ledger.getSession(game.sessionId).escrowRemaining, '0');

    // idempotent finalize over HTTP, session view carries arbitration, health exposes stats
    r = await post(`/sessions/${game.sessionId}/arbitration/finalize`, { nowMs: 4000 }, adminToken);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.duplicate, true);
    assert.equal(game.ledger.getAccount(game.p0.publicKey).balance, 5490n);
    r = await fetch(`${base}/sessions/${game.sessionId}`);
    body = await r.json();
    assert.equal(body.session.arbitration.status, 'finalized');
    assert.equal(body.session.arbitration.allocations.length, 2);
    r = await fetch(`${base}/health`);
    body = await r.json();
    assert.equal(body.arbitrationCases, 1);
    assert.equal(body.arbitrationFinalized, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('accounts, staking and slashing bookkeeping', () => {
  const ledger = new LedgerService();
  const kp = deterministicKey('slash', '1');
  assert.throws(() => ledger.createAccount('bad-key'), (e) => e.code === 'BAD_PUBKEY');
  ledger.createAccount(kp.publicKey, { balance: 100n, staked: 0n });
  assert.throws(() => ledger.createAccount(kp.publicKey, { balance: 1n }), (e) => e.code === 'ACCOUNT_EXISTS');
  assert.throws(() => ledger.deposit(deterministicKey('none', '1').publicKey, 5n), (e) => e.code === 'NO_ACCOUNT');
  ledger.deposit(kp.publicKey, 20n);
  assert.equal(ledger.getAccount(kp.publicKey).balance, 120n);
  ledger.addStake(kp.publicKey, 60n);
  assert.equal(ledger.getAccount(kp.publicKey).balance, 60n);
  assert.equal(ledger.getAccount(kp.publicKey).staked, 60n);
  assert.throws(() => ledger.addStake(kp.publicKey, 61n), (e) => e.code === 'INSUFFICIENT_BALANCE');
  ledger.slash(kp.publicKey, 30n, 'equivocation');
  assert.equal(ledger.getAccount(kp.publicKey).staked, 30n);
  assert.throws(() => ledger.slash(kp.publicKey, 31n, 'too much'), (e) => e.code === 'INSUFFICIENT_STAKE');
  assert.throws(() => ledger.deposit(kp.publicKey, -1), (e) => e.code === 'BAD_AMOUNT');
  assert.equal(ledger.stats().slashedTotal, '30');
});

test('WAL: event-sourced persistence reloads exact balances, sessions, settlements and appends new events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-chain-wal-'));
  const walPath = path.join(dir, 'ledger.wal.jsonl');
  try {
    const game = makeLedgerBackedGame({ walPath });
    const fin = finishPlannedGame(game.sim);
    game.ledger.markPlayerViolation(game.sessionId, { playerId: 1, kind: 'missing_reveal', epoch: 1 });
    const res = game.ledger.settleSession(game.sessionId, { endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers });
    assert.equal(res.duplicate, false);
    const seqBefore = game.ledger.seq;
    const eventsBefore = game.ledger.events.length;
    assert.ok(fs.existsSync(walPath));
    const lines = fs.readFileSync(walPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, eventsBefore);

    const reloaded = new LedgerService({ walPath });
    assert.equal(reloaded.seq, seqBefore);
    assert.equal(reloaded.events.length, eventsBefore);
    assert.equal(reloaded.getSession(game.sessionId).status, 'settled');
    assert.equal(reloaded.getSession(game.sessionId).playerViolations.length, 1);
    assert.equal(reloaded.getSession(game.sessionId).playerViolations[0].kind, 'missing_reveal');
    assert.equal(reloaded.getSession(game.sessionId).escrowRemaining, game.ledger.getSession(game.sessionId).escrowRemaining);
    assert.equal(reloaded.getAccount(game.p0.publicKey).balance, game.ledger.getAccount(game.p0.publicKey).balance);
    assert.equal(reloaded.getAccount(game.p1.publicKey).balance, game.ledger.getAccount(game.p1.publicKey).balance);
    for (const kp of game.minerKeys) {
      const a = reloaded.getAccount(kp.publicKey); const b = game.ledger.getAccount(kp.publicKey);
      assert.equal(a.balance, b.balance);
      assert.equal(a.staked, b.staked);
      assert.equal(a.reputation, b.reputation);
    }
    assert.equal(reloaded.stats().feesCollectedTotal, '15');
    assert.equal(reloaded.getSettlement(res.settlement.idempotencyKey).endBlockHash, res.settlement.endBlockHash);
    // duplicate after reload still idempotent (no double pay)
    const dup = reloaded.settleSession(game.sessionId, { endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers });
    assert.equal(dup.duplicate, true);
    assert.equal(reloaded.getAccount(game.p0.publicKey).balance, game.ledger.getAccount(game.p0.publicKey).balance);
    // new events append at seq+1 and survive another reload
    const extra = deterministicKey('wal-extra', '1');
    reloaded.createAccount(extra.publicKey, { balance: 7n });
    const third = new LedgerService({ walPath });
    assert.equal(third.getAccount(extra.publicKey).balance, 7n);
    assert.equal(third.seq, seqBefore + 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger HTTP service: health, admin token, account create, settle, session read, 404', async () => {
  const game = makeLedgerBackedGame();
  const fin = finishPlannedGame(game.sim);
  const adminToken = 'test-admin-token';
  const server = createLedgerHttpServer({ ledger: game.ledger, adminToken });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    let r = await fetch(`${base}/health`);
    assert.equal(r.status, 200);
    let body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'pummel-chain-ledger');
    assert.equal(body.activeSessions, 1);

    const extra = deterministicKey('http-extra', '1').publicKeyHex;
    r = await fetch(`${base}/accounts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pubkey: extra, balance: '12' }),
    });
    assert.equal(r.status, 403);
    r = await fetch(`${base}/accounts`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ledger-admin-token': adminToken },
      body: JSON.stringify({ pubkey: extra, balance: '12', staked: '3' }),
    });
    assert.equal(r.status, 201);
    body = await r.json();
    assert.equal(body.account.balance, '12');
    assert.equal(body.account.staked, '3');
    r = await fetch(`${base}/accounts/${extra}`);
    assert.equal(r.status, 200);
    r = await fetch(`${base}/accounts/${'0'.repeat(64)}`);
    assert.equal(r.status, 404);

    const settleBody = {
      endBlock: bytesToHex(fin.endBlock),
      rewards: fin.rewards.map((x) => ({ minerId: x.minerId, epochs: x.epochs, amount: x.amount.toString() })),
      headers: fin.headers.map((h) => bytesToHex(h)),
    };
    // record a player violation over HTTP (admin only, no token deduction)
    r = await fetch(`${base}/sessions/${game.sessionId}/violations`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerId: 1, kind: 'malformed_payload', epoch: 0 }),
    });
    assert.equal(r.status, 403);
    r = await fetch(`${base}/sessions/${game.sessionId}/violations`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ledger-admin-token': adminToken },
      body: JSON.stringify({ playerId: 1, kind: 'malformed_payload', epoch: 0, evidence: { frame: 2 } }),
    });
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.duplicate, false);
    r = await fetch(`${base}/sessions/${game.sessionId}/settle`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(settleBody),
    });
    assert.equal(r.status, 403);
    r = await fetch(`${base}/sessions/${game.sessionId}/settle`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ledger-admin-token': adminToken },
      body: JSON.stringify(settleBody),
    });
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.duplicate, false);
    assert.equal(body.settlement.totalFee, '15');
    // repeat over HTTP -> idempotent duplicate
    r = await fetch(`${base}/sessions/${game.sessionId}/settle`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ledger-admin-token': adminToken },
      body: JSON.stringify(settleBody),
    });
    body = await r.json();
    assert.equal(body.duplicate, true);

    r = await fetch(`${base}/sessions/${game.sessionId}`);
    body = await r.json();
    assert.equal(body.session.status, 'settled');
    assert.equal(body.session.playerViolations.length, 1);
    assert.equal(body.session.playerViolations[0].kind, 'malformed_payload');
    const httpRefund = 5000n - BigInt(fin.rewards.reduce((a, x) => a + BigInt(x.amount), 0n));
    assert.equal(body.session.escrowRemaining, '0');
    assert.equal(body.session.hostRefund, httpRefund.toString());

    r = await fetch(`${base}/sessions/${'1'.repeat(32)}/settle`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ledger-admin-token': adminToken },
      body: JSON.stringify(settleBody),
    });
    assert.equal(r.status, 404);
    r = await fetch(`${base}/nope`);
    assert.equal(r.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
test('audit: miner-observed violations aggregate across nodes, trigger 5-epoch audit, and report to ledger without fines', () => {
  const game = makeLedgerBackedGame({ params: baseParams({ k: 2 }) });
  const sim = game.sim;
  sim.start(0);
  const leafHex = sim.initialState.hands[0][0];
  const opening = sim.leafOpenings.get(leafHex);
  const forgedProof = {
    ...opening.proof,
    siblings: opening.proof.siblings.map((s, i) => (i === 0 ? blake3(utf8('forged-sibling')) : s)),
  };
  const forgedPayload = encodePlayerPayload([
    encodePlayAction({ slot: 0, index: opening.index, cardId: opening.cardId, nonce: opening.nonce, proof: forgedProof }),
  ], 2);
  const emptyPayload = encodePlayerPayload([], 2);
  const observed = [];
  const audits = [];
  for (const node of sim.nodes) {
    node.onViolation = (v) => { if (v.playerId === 0) observed.push(v); };
    node.onPlayerAudit = (a) => audits.push(a);
  }
  for (let epoch = 0; epoch < 5; epoch += 1) {
    submitEpochZeroLatency(sim, [forgedPayload, emptyPayload], { nonces: [nonceFor(epoch, 0, 'audit'), nonceFor(epoch, 1, 'audit')] });
  }
  assert.equal(observed.length, sim.nodes.length * 5, 'each miner records one invalid_input per epoch');
  assert.equal(audits.length, sim.nodes.length, 'threshold trips once per miner at streak 5');
  assert.ok(audits.every((a) => a.playerId === 0 && a.streak === 5 && a.epoch === 4));

  const agg = collectPlayerViolations(sim.nodes);
  assert.equal(agg.length, 5);
  assert.ok(agg.every((v) => v.playerId === 0 && v.kind === 'invalid_input' && v.observations === 4 && v.miners.length === 4));
  assert.ok(agg.every((v) => v.reasons.some((r) => /proof/.test(r))));
  const aggAudits = collectPlayerAudits(sim.nodes);
  assert.equal(aggAudits.length, 1);
  assert.equal(aggAudits[0].epoch, 4);
  assert.equal(aggAudits[0].streak, 5);
  assert.deepEqual(aggAudits[0].miners, [0, 1, 2, 3]);

  const balancesBefore = {
    p0: game.ledger.getAccount(game.p0.publicKey).balance,
    p1: game.ledger.getAccount(game.p1.publicKey).balance,
  };
  const report = reportViolationsToLedger(game.ledger, game.sessionId, sim.nodes);
  assert.equal(report.violations.length, 5);
  assert.equal(report.audits.length, 1);
  assert.equal(report.reported, 6, '5 violation marks + 1 audit_required mark');
  assert.equal(report.duplicates, 0);
  let view = game.ledger.getSession(game.sessionId);
  assert.equal(view.playerViolations.length, 6);
  assert.equal(view.playerViolations.filter((v) => v.kind === 'invalid_input').length, 5);
  assert.equal(view.playerViolations.filter((v) => v.kind === 'audit_required').length, 1);
  assert.deepEqual(game.ledger.getAccount(game.p0.publicKey).balance, balancesBefore.p0, 'violations never fine the player');
  assert.deepEqual(game.ledger.getAccount(game.p1.publicKey).balance, balancesBefore.p1);

  // Re-reporting the same observations from all miners is idempotent.
  const again = reportViolationsToLedger(game.ledger, game.sessionId, sim.nodes);
  assert.equal(again.reported, 0);
  assert.equal(again.duplicates, 6);
  view = game.ledger.getSession(game.sessionId);
  assert.equal(view.playerViolations.length, 6);
  assert.deepEqual(game.ledger.getAccount(game.p0.publicKey).balance, balancesBefore.p0);
});

test('ledger WAL backup: self-contained manifest, digest/event replay verification, restore and tamper rejection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ledger-backup-'));
  try {
    const walPath = path.join(dir, 'ledger.wal.jsonl');
    const game = makeLedgerBackedGame({ walPath });
    settleGame(game);
    const original = new LedgerService({ walPath });
    assert.equal(original.getSession(game.sessionId).status, 'settled');

    const outPath = path.join(dir, 'backup', 'ledger.backup.json');
    const created = createLedgerBackup({ walPath, outPath, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(created.ok, true);
    assert.equal(created.eventCount, original.events.length);
    assert.equal(created.seq, original.seq);
    assert.match(created.walDigest, /^[0-9a-f]{64}$/);
    assert.equal(created.walBytes, fs.statSync(walPath).size);

    const verified = verifyLedgerBackup(outPath);
    assert.equal(verified.ok, true);
    assert.equal(verified.format, 'pummel-chain.ledger-backup');
    assert.equal(verified.eventCount, original.events.length);
    assert.equal(verified.seq, original.seq);
    assert.equal(verified.walDigest, created.walDigest);
    assert.equal(verified.stats.ledgerPubkey, original.ledgerKey.publicKeyHex);
    assert.equal(verified.stats.settlements, 1);

    const restoredWal = path.join(dir, 'restored', 'ledger.wal.jsonl');
    const restoredInfo = restoreLedgerBackup({ backupPath: outPath, walPath: restoredWal });
    assert.equal(restoredInfo.ok, true);
    assert.equal(restoredInfo.eventCount, original.events.length);
    const restored = new LedgerService({ walPath: restoredWal });
    assert.equal(restored.events.length, original.events.length);
    const backupRefund = BigInt(original.getSession(game.sessionId).hostRefund);
    assert.ok(backupRefund > 0n);
    assert.equal(restored.getAccount(game.p0.publicKey).balance, 990n + backupRefund);
    assert.equal(restored.getAccount(game.p1.publicKey).balance, 95n);
    assert.equal(restored.getSession(game.sessionId).status, 'settled');
    assert.equal(restored.getSession(game.sessionId).escrowRemaining, original.getSession(game.sessionId).escrowRemaining);
    assert.equal(restored.settlements.size, 1);

    // refuses silent overwrite, allows explicit force with identical bytes
    assert.throws(() => restoreLedgerBackup({ backupPath: outPath, walPath: restoredWal }), (e) => e.code === 'WAL_EXISTS');
    assert.equal(restoreLedgerBackup({ backupPath: outPath, walPath: restoredWal, overwrite: true }).ok, true);

    // tampering the WAL text without matching digest is rejected
    const manifest = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    const tamperedDigestPath = path.join(dir, 'tampered-digest.json');
    fs.writeFileSync(tamperedDigestPath, JSON.stringify({ ...manifest, walText: `${manifest.walText}\n` }));
    assert.throws(() => verifyLedgerBackup(tamperedDigestPath), (e) => e.code === 'BACKUP_DIGEST_MISMATCH');

    // manifest metadata must match the replayed WAL
    const tamperedStatsPath = path.join(dir, 'tampered-stats.json');
    fs.writeFileSync(tamperedStatsPath, JSON.stringify({ ...manifest, stats: { ...manifest.stats, settlements: 99 } }));
    assert.throws(() => verifyLedgerBackup(tamperedStatsPath), (e) => e.code === 'BACKUP_META_MISMATCH');

    // even with a recomputed digest, a corrupted event fails full ledger replay
    const corruptedText = manifest.walText.replace('"type":"account_create"', '"type":"account_create_corrupt"');
    assert.notEqual(corruptedText, manifest.walText);
    const corruptedDigestPath = path.join(dir, 'tampered-event.json');
    fs.writeFileSync(corruptedDigestPath, JSON.stringify({
      ...manifest, walText: corruptedText,
      walDigest: bytesToHex(blake3(utf8(corruptedText))),
      walBytes: Buffer.byteLength(corruptedText, 'utf8'),
    }));
    assert.throws(() => verifyLedgerBackup(corruptedDigestPath), (e) => e.code === 'WAL_INVALID');

    // bad manifest shape / missing file
    assert.throws(() => verifyLedgerBackup(path.join(dir, 'missing.json')), (e) => e.code === 'BACKUP_INVALID');
    const wrongFormat = path.join(dir, 'wrong-format.json');
    fs.writeFileSync(wrongFormat, JSON.stringify({ format: 'other', version: 1, walText: '' }));
    assert.throws(() => verifyLedgerBackup(wrongFormat), (e) => e.code === 'BACKUP_INVALID');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// FrozenAudit escrow conservation (non-zero accumulated miner rewards)
// ---------------------------------------------------------------------------

/** Economic value held by accounts (spendable + staked), ledger fees, and still-locked session pools. */
function totalLedgerValue(ledger) {
  let sum = BigInt(ledger.feesCollectedTotal || 0n) + BigInt(ledger.slashedTotal || 0n);
  for (const a of ledger.accounts.values()) sum += BigInt(a.balance) + BigInt(a.staked);
  for (const s of ledger.sessions.values()) {
    if (s.status === 'active') sum += BigInt(s.escrowRemaining) + BigInt(s.feesCollected);
    else if (s.status === 'settled' && Number(s.result) === END_RESULT.AUDIT_FREEZE) sum += BigInt(s.escrowRemaining);
  }
  return sum;
}

function minerBalances(ledger, minerKeys) {
  return minerKeys.map((kp) => ledger.getAccount(kp.publicKey).balance);
}

/** Drive a real simulation to a genuine vote-blackout FrozenAudit with epoch 0 already rewarded. */
function makeRealFrozenGame(options = {}) {
  const game = makeLedgerBackedGame({
    rewardBudget: 5000n,
    params: baseParams({ k: 2, proposeTimeoutMs: 12, voteTimeoutMs: 12, maxView: 2 }),
    ...options,
  });
  const sim = game.sim;
  sim.start(0);
  const e0 = runEpochPlanned(sim, sim.initialState);
  if (sim.nodes[0].chain.length !== 1) throw new Error('expected epoch 0 to confirm before blackout');
  sim.net.dropFn = (from, to, buf) => buf.length === VOTE_SIZE && buf[1] === MSG.VOTE;
  runEpochPlanned(sim, e0.state);
  let guard = 0;
  while (!sim.nodes.every((n) => n.finished) && guard < 200) {
    sim.advanceTo(sim.net.now + 5);
    guard += 1;
  }
  if (guard >= 200) throw new Error('simulation did not freeze');
  const node = sim.nodes[0];
  const rewards = aggregateRewards(node.rewards);
  return { game, sim, node, rewards, headers: node.chain.map((b) => b.headerBytes) };
}

test('real vote-blackout FrozenAudit with non-zero earned rewards locks full escrow, pays nothing before arbitration, and conserves supply', () => {
  const { game, sim, node, rewards, headers } = makeRealFrozenGame();
  const L = game.ledger;
  const totalReward = rewards.reduce((a, r) => a + BigInt(r.amount), 0n);
  assert.ok(totalReward > 0n, 'blackout scenario earned non-zero miner rewards in epoch 0');
  const minersBefore = minerBalances(L, game.minerKeys);
  const hostBefore = L.getAccount(game.p0.publicKey).balance;
  const valueBefore = totalLedgerValue(L);

  const res = L.settleSession(game.sessionId, { endBlock: node.endBlockFinal, rewards, headers });
  assert.equal(res.ok, true);
  assert.equal(res.duplicate, false);
  assert.equal(res.settlement.result, END_RESULT.AUDIT_FREEZE);
  assert.equal(res.settlement.totalReward, totalReward.toString(), 'certificate reward evidence preserved');
  assert.equal(BigInt(res.settlement.credits.length), BigInt(rewards.length));

  const sAfter = L.getSession(game.sessionId);
  assert.equal(sAfter.status, 'settled');
  assert.equal(sAfter.result, END_RESULT.AUDIT_FREEZE);
  assert.equal(sAfter.escrowRemaining, '5000', 'entire rewardBudget stays locked for arbitration');
  assert.equal(BigInt(sAfter.hostRefund || '0'), 0n, 'no host refund before arbitration');
  assert.deepEqual(minerBalances(L, game.minerKeys), minersBefore, 'frozen audit pays zero miner balances at settle time');
  assert.equal(L.getAccount(game.p0.publicKey).balance, hostBefore);
  assert.equal(totalLedgerValue(L), valueBefore, 'supply conserved across freeze settlement');

  const fourSigners = game.minerKeys.map((kp, i) => ({ id: i, sign: makeSigner(kp).sign }));
  const reSigned = signEndBlock(decodeEndBlock(node.endBlockFinal), fourSigners);
  const dup = L.settleSession(game.sessionId, { endBlock: reSigned, rewards, headers });
  assert.equal(dup.duplicate, true);
  assert.deepEqual(minerBalances(L, game.minerKeys), minersBefore, 'idempotent replay never re-credits or newly credits');
  assert.equal(totalLedgerValue(L), valueBefore);

  const hostHex = bytesToHex(game.p0.publicKey);
  const m0Hex = bytesToHex(game.minerKeys[0].publicKey);
  const m1Hex = bytesToHex(game.minerKeys[1].publicKey);
  L.openArbitration(game.sessionId, { reason: 'vote_blackout', nowMs: 1000 });
  L.proposeArbitration(game.sessionId, {
    allocations: [
      { pubkey: m1Hex, amount: '1500' },
      { pubkey: hostHex, amount: '2500' },
      { pubkey: m0Hex, amount: '1000' },
    ],
    resolution: 'split locked budget by offline audit ruling',
    timelockMs: 5000,
    nowMs: 1000,
  });
  assert.throws(() => L.finalizeArbitration(game.sessionId, { nowMs: 5999 }), (e) => e.code === 'TIMELOCK_ACTIVE');
  assert.equal(totalLedgerValue(L), valueBefore);
  const fin = L.finalizeArbitration(game.sessionId, { nowMs: 6000 });
  assert.equal(fin.ok, true);
  const sFin = L.getSession(game.sessionId);
  assert.equal(sFin.escrowRemaining, '0');
  assert.equal(L.getAccount(game.p0.publicKey).balance, hostBefore + 2500n);
  assert.equal(L.getAccount(game.minerKeys[0].publicKey).balance, minersBefore[0] + 1000n);
  assert.equal(L.getAccount(game.minerKeys[1].publicKey).balance, minersBefore[1] + 1500n);
  assert.equal(totalLedgerValue(L), valueBefore, 'supply conserved after arbitration distributes locked escrow once');
  assert.equal(sim.nodes.length, 4);
});

test('freeze settlement with non-zero rewards keeps conservation and payout semantics across WAL reload and signed backup restore', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-freeze-wal-'));
  try {
    const walPath = path.join(dir, 'ledger.wal.jsonl');
    const { game, node, rewards, headers } = makeRealFrozenGame({ walPath });
    const L = game.ledger;
    const valueBefore = totalLedgerValue(L);
    const minersBefore = minerBalances(L, game.minerKeys);

    L.settleSession(game.sessionId, { endBlock: node.endBlockFinal, rewards, headers });
    assert.equal(totalLedgerValue(L), valueBefore);

    const reloadedPre = new LedgerService({ walPath });
    assert.deepEqual(minerBalances(reloadedPre, game.minerKeys), minersBefore, 'WAL replay does not pay frozen credits to miners');
    assert.equal(reloadedPre.getSession(game.sessionId).escrowRemaining, '5000');
    assert.equal(totalLedgerValue(reloadedPre), valueBefore, 'WAL replay conserves supply before arbitration');

    const hostHex = bytesToHex(game.p0.publicKey);
    const m0Hex = bytesToHex(game.minerKeys[0].publicKey);
    const alloc = [
      { pubkey: m0Hex, amount: '2000' },
      { pubkey: hostHex, amount: '3000' },
    ];
    L.openArbitration(game.sessionId, { reason: 'original_audit', nowMs: 100 });
    L.proposeArbitration(game.sessionId, { allocations: alloc, resolution: 'r', timelockMs: 100, nowMs: 200 });
    L.finalizeArbitration(game.sessionId, { nowMs: 300 });
    assert.equal(totalLedgerValue(L), valueBefore);

    const reloaded = new LedgerService({ walPath });
    assert.deepEqual(minerBalances(reloaded, game.minerKeys), minerBalances(L, game.minerKeys));
    assert.equal(reloaded.getAccount(game.p0.publicKey).balance, L.getAccount(game.p0.publicKey).balance);
    assert.equal(totalLedgerValue(reloaded), valueBefore);

    const backupPath = path.join(dir, 'backup.json');
    createLedgerBackup({ walPath, outPath: backupPath, createdAt: '2026-12-25T00:00:00.000Z' });
    const verified = verifyLedgerBackup(backupPath);
    assert.equal(verified.ok, true);
    const restoredWal = path.join(dir, 'restored.wal.jsonl');
    restoreLedgerBackup({ backupPath, walPath: restoredWal });
    const restored = new LedgerService({ walPath: restoredWal });
    assert.deepEqual(minerBalances(restored, game.minerKeys), minerBalances(L, game.minerKeys));
    assert.equal(restored.getAccount(game.p0.publicKey).balance, L.getAccount(game.p0.publicKey).balance);
    assert.equal(totalLedgerValue(restored), valueBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-session mixed normal/freeze+cancel flows on one ledger conserve total supply deterministically', () => {
  const L = new LedgerService({ walPath: null });
  const hostK = deterministicKey('multi', 'host');
  const p1K = deterministicKey('multi', 'p1');
  const mKs = [0, 1, 2, 3].map((i) => deterministicKey('multi', `m${i}`));
  L.createAccount(hostK.publicKey, { balance: 1_000_000n });
  L.createAccount(p1K.publicKey, { balance: 10_000n });
  for (const kp of mKs) L.createAccount(kp.publicKey, { balance: 1000n, staked: 2000n });
  const rulesHash = blake3(utf8('pummel-chain.rules.duel.v1'));
  let seed = 0x12345678;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };

  for (let i = 0; i < 24; i += 1) {
    const before = totalLedgerValue(L);
    const sidHex = bytesToHex(blake3(utf8(`multi-session-${i}`)).slice(0, 16));
    const params = baseParams({ k: 2 });
    const sim = createSimulation({
      sessionId: sidHex, seed: `s${i}`, dealSeed: `d${i}`, params,
      feeCreate: 10n, feeJoin: 5n, escrowRef: `escrow-${i}`,
      playerKeys: [{ privateKey: hostK.privateKey, publicKey: hostK.publicKey }, { privateKey: p1K.privateKey, publicKey: p1K.publicKey }],
      minerKeys: mKs.map((kp) => ({ privateKey: kp.privateKey, publicKey: kp.publicKey })),
      rulesHash,
    });
    const budget = 2000n + BigInt(Math.floor(rand() * 500) * 10);
    L.requestSession({ hostPubkey: hostK.publicKey, rulesHash, rewardBudget: budget, feeCreate: 10n, feeJoin: 5n, escrowRef: `escrow-${i}`, sessionId: sidHex, nowMs: i * 1000 });
    L.activateSession(sidHex, {
      players: [0, 1].map((pid) => ({ playerId: pid, pubkey: sim.players[pid].publicKey, feeRecord: sim.feeRecords[pid] })),
      miners: sim.miners.map((m) => ({ id: m.id, pubkey: m.publicKey })),
      params: { ...sim.params, rewardPerEpoch: Number(sim.params.rewardPerEpoch) },
      genesisHash: sim.genesisHash, initialStateRoot: sim.initialStateRoot, nowMs: i * 1000 + 1,
    });
    assert.equal(totalLedgerValue(L), before, `session ${i}: activation conserves supply`);

    const mode = i % 3;
    if (mode === 0) {
      const fin = finishPlannedGame(sim);
      L.settleSession(sidHex, { endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers });
      assert.equal(totalLedgerValue(L), before, `session ${i}: normal settle conserves supply`);
      assert.equal(L.getSession(sidHex).escrowRemaining, '0');
    } else if (mode === 1) {
      sim.start(0);
      const rw = [{ minerId: 0, epochs: 1, amount: '300' }];
      const fields = {
        version: PROTOCOL_VERSION, sessionId: hexToBytes(sidHex), lastEpoch: 0,
        lastBlockHash: sim.genesisHash, rewardsRoot: computeRewardsRoot(rw),
        totalFee: 15n, result: END_RESULT.AUDIT_FREEZE,
      };
      const signers = mKs.slice(0, 3).map((kp, id) => ({ id, sign: makeSigner(kp).sign }));
      const eb = signEndBlock(fields, signers);
      L.settleSession(sidHex, { endBlock: eb, rewards: rw, headers: [] });
      assert.equal(totalLedgerValue(L), before, `session ${i}: freeze settle conserves supply`);
      const m0Hex = bytesToHex(mKs[0].publicKey);
      const m1Hex = bytesToHex(mKs[1].publicKey);
      L.openArbitration(sidHex, { reason: 'audit', nowMs: i * 1000 + 2 });
      const half = budget / 2n;
      const rest = budget - half;
      L.proposeArbitration(sidHex, {
        allocations: [{ pubkey: m0Hex, amount: half.toString() }, { pubkey: m1Hex, amount: rest.toString() }],
        resolution: 'split', timelockMs: 0, nowMs: i * 1000 + 3,
      });
      L.finalizeArbitration(sidHex, { nowMs: i * 1000 + 4 });
      assert.equal(totalLedgerValue(L), before, `session ${i}: freeze arbitration conserves supply`);
      assert.equal(L.getSession(sidHex).escrowRemaining, '0');
    } else {
      L.cancelSession(sidHex, { reason: 'abort', nowMs: i * 1000 + 5 });
      assert.equal(totalLedgerValue(L), before, `session ${i}: cancel conserves supply`);
      assert.equal(L.getSession(sidHex).escrowRemaining, '0');
    }
  }
});
