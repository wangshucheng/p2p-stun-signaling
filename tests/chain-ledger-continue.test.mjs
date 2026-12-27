import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { LedgerService } from '../src/chain/ledger.js';
import { END_RESULT } from '../src/chain/protocol.js';
import {
  totalLedgerValueV4, buildHeaders, rewardsFromProposerSeq, makePartyEndBlock, makePartyFixture, kp,
} from './chain-ledger-party-helpers.mjs';

function setup(t) {
  const f = makePartyFixture(t, { R: 2, N: 4, stake: 50n, feeCreate: 10n, rewardBudget: 4800n });
  const oldSid = f.sessionIdHex;
  const newSid = 'fe'.repeat(16);
  const newMinerKeys = [kp(31), kp(32), kp(33), kp(34)];
  const newMiners = newMinerKeys.map((k, id) => ({ id, pubkey: k.publicKeyHex }));
  const s = f.ledger.sessions.get(oldSid);
  const prevCredits = [
    { minerId: 0, pubkey: f.miners[0].pubkey, epochs: 3, amount: '6' },
    { minerId: 1, pubkey: f.miners[1].pubkey, epochs: 2, amount: '4' },
  ];
  const newMeta = {
    ...JSON.parse(JSON.stringify(s.meta)),
    minerSlots: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }], continuationGen: 1,
    escrowRef: 'chain-bank:' + newSid,
  };
  const args = {
    newSessionId: newSid, newMiners, newParams: { ...f.params }, newGenesisHash: '34'.repeat(32),
    newInitialStateRoot: '12'.repeat(32), newInitialStateHex: '7b7d7d', prevCredits, newRewardBudget: 4800n, newMeta, nowMs: 20000,
  };
  return { f, oldSid, newSid, newMinerKeys, newMiners, prevCredits, newMeta, args };
}

test('continueSession atomically closes the old session and opens the new active one', (t) => {
  const { f, oldSid, newSid, newMiners, newMinerKeys, prevCredits, args } = setup(t);
  const before = {
    p0: f.ledger.getAccount(f.players[0].publicKeyHex).balance,
    p1: f.ledger.getAccount(f.players[1].publicKeyHex).balance,
    funder: f.ledger.getAccount(f.funder.publicKeyHex).balance,
  };
  assert.equal(before.p0, 440n);
  assert.equal(before.p1, 450n);
  assert.equal(before.funder, f.initialMint - 4800n);
  const oldFeeBytes = [...f.ledger.sessions.get(oldSid).feeRecordBytesList];
  const res = f.ledger.continueSession(oldSid, args);
  assert.equal(res.ok, true);
  assert.equal(res.prevCredits.length, 2);
  // players untouched: zero double charge
  assert.equal(f.ledger.getAccount(f.players[0].publicKeyHex).balance, before.p0);
  assert.equal(f.ledger.getAccount(f.players[1].publicKeyHex).balance, before.p1);
  // old session closed with all liabilities zeroed
  const old = f.ledger.sessions.get(oldSid);
  assert.equal(old.status, 'continued');
  assert.equal(old.escrowRemaining, 0n);
  assert.equal(old.playerPool, 0n);
  assert.equal(old.feesCollected, 0n);
  assert.equal(old.continuedToSessionId, newSid);
  assert.equal(old.prevMinerCredits.length, 2);
  assert.equal(res.oldSession.status, 'continued');
  assert.equal(res.oldSession.continuedToSessionId, newSid);
  // new session active and inherits pool / platform fee / seats
  const ns = f.ledger.sessions.get(newSid);
  assert.equal(ns.status, 'active');
  assert.equal(ns.kind, 'party');
  assert.equal(ns.playerPool, 100n);
  assert.equal(ns.playerPoolInitial, 100n);
  assert.equal(ns.feesCollected, 10n);
  assert.equal(ns.totalFee, 110n);
  assert.equal(ns.feeCreate, 10n);
  assert.equal(ns.stakePerPlayer, 50n);
  assert.equal(ns.escrowRemaining, 4800n);
  assert.equal(ns.parentSessionId, oldSid);
  assert.equal(ns.rootMatchId, old.rootMatchId);
  assert.equal(ns.rootActivatedAtMs, 1000);
  assert.equal(ns.activatedAtMs, 20000);
  assert.equal(ns.createdAtMs, 20000);
  assert.deepEqual(ns.seatPubkeys, old.seatPubkeys);
  assert.deepEqual(ns.seatIsBot, old.seatIsBot);
  assert.equal(ns.seatCount, 4);
  assert.equal(ns.outcomeCommit, true);
  assert.deepEqual(ns.feeRecordBytesList, oldFeeBytes);
  assert.equal(ns.initialStateHex, '7b7d7d');
  assert.equal(res.session.status, 'active');
  assert.equal(res.session.sessionIdHex, newSid);
  // miners paid from old escrow, remainder refunded to treasury, treasury funds the new budget
  assert.equal(f.ledger.getAccount(f.miners[0].pubkey).balance, 6n);
  assert.equal(f.ledger.getAccount(f.miners[1].pubkey).balance, 4n);
  assert.equal(f.ledger.getAccount(f.miners[0].pubkey).reputation, 0, 'prev credits never touch reputation');
  assert.equal(f.ledger.getAccount(f.miners[2].pubkey).balance, 0n);
  assert.equal(f.ledger.getAccount(f.funder.publicKeyHex).balance, before.funder + (4800n - 10n) - 4800n);
  for (const m of newMiners) assert.equal(f.ledger.getAccount(m.pubkey).balance, 0n);
  assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal);
  // WAL reload reproduces the same state and conservation
  const reloaded = new LedgerService({ walPath: f.walPath });
  assert.equal(reloaded.sessions.get(oldSid).status, 'continued');
  const rns = reloaded.sessions.get(newSid);
  assert.equal(rns.status, 'active');
  assert.equal(rns.playerPool, 100n);
  assert.equal(rns.feesCollected, 10n);
  assert.equal(rns.totalFee, 110n);
  assert.equal(rns.escrowRemaining, 4800n);
  assert.equal(rns.rootMatchId, old.rootMatchId);
  assert.equal(rns.rootActivatedAtMs, 1000);
  assert.equal(rns.meta.continuationGen, 1);
  assert.equal(reloaded.getAccount(f.miners[0].pubkey).balance, 6n);
  assert.equal(totalLedgerValueV4(reloaded), f.initialTotal);
  // old session can never settle / cancel / continue again
  assert.throws(() => reloaded.settleSession(oldSid, { endBlock: new Uint8Array(95), rewards: [] }), (e) => e.code === 'BAD_STATUS');
  assert.throws(() => reloaded.cancelSession(oldSid), (e) => e.code === 'BAD_STATUS');
  assert.throws(() => reloaded.continueSession(oldSid, args), (e) => e.code === 'BAD_STATUS');
  // LedgerService.fromEvents rebuild matches
  const rebuilt = LedgerService.fromEvents(f.ledger.exportEvents());
  assert.equal(rebuilt.sessions.get(newSid).status, 'active');
  assert.equal(rebuilt.getAccount(f.funder.publicKeyHex).balance, f.ledger.getAccount(f.funder.publicKeyHex).balance);
  assert.equal(totalLedgerValueV4(rebuilt), f.initialTotal);
  assert.ok(newMinerKeys.length === 4);
});

test('continueSession negative cases are atomic and reject overlapping miners', (t) => {
  const { f, oldSid, newSid, newMiners, newMeta, args } = setup(t);
  const evCount = f.ledger.events.length;
  const snapshot = () => ({
    players: f.players.map((p) => f.ledger.getAccount(p.publicKeyHex).balance),
    funder: f.ledger.getAccount(f.funder.publicKeyHex).balance,
    miners: f.miners.map((m) => f.ledger.getAccount(m.pubkey).balance),
    sessions: f.ledger.sessions.size,
  });
  const before = snapshot();
  // totalRewardPrev > escrowRemaining
  assert.throws(() => f.ledger.continueSession(oldSid, { ...args, prevCredits: [{ minerId: 0, pubkey: f.miners[0].pubkey, epochs: 3000, amount: '6000' }] }), (e) => e.code === 'INSUFFICIENT_ESCROW');
  // treasury cannot cover the new budget
  assert.throws(() => f.ledger.continueSession(oldSid, { ...args, newRewardBudget: 10_000_000n }), (e) => e.code === 'INSUFFICIENT_BALANCE');
  // newMiners overlapping a human player / treasury / duplicate
  const overlapping = newMiners.map((m, i) => (i === 0 ? { id: 0, pubkey: f.players[0].publicKeyHex } : m));
  assert.throws(() => f.ledger.continueSession(oldSid, { ...args, newMiners: overlapping }), (e) => e.code === 'BAD_MINERS');
  const withFunder = newMiners.map((m, i) => (i === 0 ? { id: 0, pubkey: f.funder.publicKeyHex } : m));
  assert.throws(() => f.ledger.continueSession(oldSid, { ...args, newMiners: withFunder }), (e) => e.code === 'BAD_MINERS');
  const dup = newMiners.map((m, i) => (i === 1 ? { id: 1, pubkey: newMiners[0].pubkey } : m));
  assert.throws(() => f.ledger.continueSession(oldSid, { ...args, newMiners: dup }), (e) => e.code === 'BAD_MINERS');
  // prevCredits from a non-miner pubkey
  assert.throws(() => f.ledger.continueSession(oldSid, { ...args, prevCredits: [{ minerId: 0, pubkey: f.players[0].publicKeyHex, epochs: 1, amount: '2' }] }), (e) => e.code === 'BAD_CREDITS');
  // new session id collision
  assert.throws(() => f.ledger.continueSession(oldSid, { ...args, newSessionId: oldSid }), (e) => e.code === 'SESSION_EXISTS');
  assert.equal(f.ledger.events.length, evCount);
  assert.deepEqual(snapshot(), before);
  assert.equal(f.ledger.sessions.get(oldSid).status, 'active');
  assert.equal(f.ledger.sessions.has(newSid), false);
  // mutating caller objects after continue must not affect persisted sessions (deep copies)
  const res = f.ledger.continueSession(oldSid, args);
  newMeta.roomId = 'mutated';
  args.newParams.k = 999;
  assert.equal(f.ledger.sessions.get(newSid).meta.roomId, 'room-1');
  assert.equal(f.ledger.sessions.get(newSid).params.k, 24);
  assert.notEqual(f.ledger.sessions.get(newSid).meta, f.ledger.sessions.get(oldSid).meta);
  assert.ok(res.ok);
});

test('continued session settles once on its new chain and conserves total value', (t) => {
  const { f, oldSid, newSid, newMinerKeys, args } = setup(t);
  f.ledger.continueSession(oldSid, args);
  const seq = [0, 1, 2, 3];
  const rewards = rewardsFromProposerSeq(seq);
  const chain = buildHeaders({
    sessionIdHex: newSid, initialStateRootHex: args.newInitialStateRoot, minerKeys: newMinerKeys, proposerSeq: seq,
  });
  const endBlock = makePartyEndBlock({
    sessionIdHex: newSid, lastEpoch: chain.lastEpoch, lastBlockHash: chain.lastBlockHashBytes, rewards,
    totalFee: 110n, result: END_RESULT.NORMAL, winnerSeat: 1, minerKeys: newMinerKeys,
  });
  const res = f.ledger.settleSession(newSid, { endBlock, rewards, headers: chain.headers });
  assert.equal(res.duplicate, false);
  assert.deepEqual(res.settlement.poolPayouts, [{ pubkey: f.players[1].publicKeyHex, amount: '100' }]);
  assert.equal(res.settlement.winnerSeat, 1);
  assert.equal(f.ledger.getAccount(f.players[1].publicKeyHex).balance, 450n + 100n);
  assert.equal(f.ledger.getAccount(f.players[0].publicKeyHex).balance, 440n);
  assert.equal(f.ledger.feesCollectedTotal, 10n);
  // miners: old chain credits 6/4 + new chain 2 each
  assert.equal(f.ledger.getAccount(f.miners[0].pubkey).balance, 6n);
  assert.equal(f.ledger.getAccount(f.miners[1].pubkey).balance, 4n);
  assert.equal(f.ledger.getAccount(newMinerKeys[2].publicKeyHex).balance, 2n);
  assert.equal(f.ledger.getAccount(newMinerKeys[3].publicKeyHex).balance, 2n);
  assert.equal(f.ledger.sessions.get(newSid).escrowRemaining, 0n);
  assert.equal(totalLedgerValueV4(f.ledger), f.initialTotal);
  assert.throws(() => f.ledger.settleSession(oldSid, { endBlock, rewards, headers: chain.headers }), (e) => e.code === 'BAD_STATUS');
  const reloaded = new LedgerService({ walPath: f.walPath });
  assert.equal(reloaded.sessions.get(newSid).status, 'settled');
  assert.equal(totalLedgerValueV4(reloaded), f.initialTotal);
  assert.ok(bytesToHex(chain.headers[0]).length === 428 && hexToBytes(newSid).length === 16);
});