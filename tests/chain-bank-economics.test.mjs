// P1 economics: welcome-grant anti-sybil (lifetime + daily CID/IP caps), miner-subsidy filter
// (registered, pairwise-distinct slots only) and per-playerId daily subsidy cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { signBytes } from '../src/chain/keys.js';
import { signFeeRecord } from '../src/chain/protocol.js';
import {
  makeTmpDir, makeClock, makeIdentities, makeBank, minerKeys, chainKeyPair, buildPartyChain,
} from './chain-bank-helpers.mjs';

function signFeeFor(chainKey, sessionIdHex, pid, kind, amount, nonce) {
  const rec = signFeeRecord({
    sessionId: hexToBytes(sessionIdHex), pubkey: chainKey.publicKey, playerId: pid, kind, amount: BigInt(amount), nonce,
  }, (m) => signBytes(chainKey.privateKey, m));
  return bytesToHex(rec.bytes);
}

test('welcome grant: once per playerId lifetime, plus per-UTC-day CID (2) and IP (10) caps that reset next day', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, 15, 'W');
  const bank = makeBank({
    dir, clock, identity,
    configPatch: { welcomeGrant: 10000, welcomeDailyPerCid: 2, welcomeDailyPerIp: 10, rebindCooldownMs: 60000 },
  });
  const bind = (i, seed, cid, ip) => bank.bindKey({
    playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret,
    chainPubkey: chainKeyPair(seed).publicKeyHex, cid, ip,
  });

  const r0 = bind(0, 10, 'cid-A', 'ip-1');
  assert.equal(r0.welcomeGranted, '10000');
  assert.equal(r0.balance, '10000');
  const bindEvent = bank.ledger.events.filter((e) => e.type === 'bank_account_bind' && e.playerId === accounts[0].playerId).pop();
  assert.ok(bindEvent.welcomeTransfer, 'welcome transfer recorded in ledger event');
  assert.equal(bindEvent.welcomeCid, 'cid-A');
  assert.equal(bindEvent.welcomeIp, 'ip-1');
  assert.match(bindEvent.welcomeDay, /^\d{4}-\d{2}-\d{2}$/);
  const dup = bind(0, 10, 'cid-A', 'ip-1');
  assert.equal(dup.duplicate, true);
  assert.equal(dup.welcomeGranted, '0');

  assert.equal(bind(1, 11, 'cid-A', 'ip-1').welcomeGranted, '10000');
  const cidCapped = bind(2, 12, 'cid-A', 'ip-1');
  assert.equal(cidCapped.welcomeGranted, '0', '3rd new account on same CID same day gets no welcome');
  assert.equal(cidCapped.balance, '0');

  // Distinct CIDs consume the per-IP daily budget (already 2 used by accounts 0 and 1).
  for (let i = 3; i <= 10; i += 1) {
    assert.equal(bind(i, 10 + i, 'cid-' + i, 'ip-1').welcomeGranted, '10000', `account ${i} should be within the IP daily cap`);
  }
  const ipCapped = bind(11, 21, 'cid-11', 'ip-1');
  assert.equal(ipCapped.welcomeGranted, '0', '11th account on same IP same day gets no welcome');
  assert.equal(ipCapped.balance, '0');

  // Lifetime cap per playerId: rebinding after cooldown to a fresh key (with fresh CID/IP) yields no welcome.
  clock.advance(60001);
  const rebind = bank.bindKey({
    playerId: accounts[0].playerId, playerSecret: accounts[0].playerSecret,
    chainPubkey: chainKeyPair(30).publicKeyHex, cid: 'cid-new', ip: 'ip-2',
  });
  assert.equal(rebind.rebound, true);
  assert.equal(rebind.welcomeGranted, '0');
  assert.equal(rebind.balance, '0');

  // Next UTC day: daily CID/IP counters reset for a never-claimed playerId.
  clock.set(Math.floor(clock.t / 86400000) * 86400000 + 86400000 + 1000);
  const nextDay = bind(12, 22, 'cid-A', 'ip-1');
  assert.equal(nextDay.welcomeGranted, '10000');
});

test('_subsidyPolicy: only registered, pairwise-distinct non-fallback slot owners are eligible', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity } = makeIdentities(dir, clock, 1);
  const bank = makeBank({ dir, clock, identity, configPatch: { minerRewardDailyCap: 1000 } });
  const policyOf = (minerSlots) => bank._subsidyPolicy({ kind: 'party', meta: { minerSlots } });
  const slot = (id, ownerPlayerId, ownerRegistered = true, isFallback = false) => ({ id, ownerPlayerId, ownerRegistered, isFallback });

  // Pairwise-duplicate owner playerIds -> nobody is eligible (all rewards redirected to treasury).
  const dup = policyOf([slot(0, 'p1'), slot(1, 'p2'), slot(2, 'p2'), slot(3, null, false, true)]);
  assert.deepEqual(dup.eligible, {});
  assert.equal(dup.treasuryPubkey, bank.funderPubkey);
  assert.equal(dup.dailyCap, 1000n);

  // Unregistered owner is excluded; registered distinct owners remain eligible.
  const mixed = policyOf([slot(0, 'p1', true), slot(1, 'p2', false), slot(2, 'p3', true), slot(3, null, false, true)]);
  assert.deepEqual(mixed.eligible, { 0: 'p1', 2: 'p3' });

  // Legacy slot metadata without a playerId (ownerRegistered default true) stays payable (compat).
  const legacy = policyOf([slot(0, null, true), slot(1, 'p2', true), slot(2, null, false, true), slot(3, null, false, true)]);
  assert.deepEqual(legacy.eligible, { 0: null, 1: 'p2' });

  // All-fallback slots -> nothing eligible.
  const allFallback = policyOf([0, 1, 2, 3].map((id) => slot(id, null, false, true)));
  assert.deepEqual(allFallback.eligible, {});

  // Duel sessions and cap=0 configs.
  assert.equal(bank._subsidyPolicy({ kind: 'duel', meta: {} }), null);
  const bankNoCap = makeBank({
    dir: makeTmpDir(t), clock, identity, configPatch: { minerRewardDailyCap: 0 },
  });
  assert.equal(bankNoCap._subsidyPolicy({ kind: 'party', meta: { minerSlots: [slot(0, 'p1')] } }).dailyCap, null);
});

test('_routeMinerCredits: redirects ineligible slots and truncates per-playerId by daily cap', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity } = makeIdentities(dir, clock, 1);
  const bank = makeBank({ dir, clock, identity });
  const ledger = bank.ledger;
  const pkA = chainKeyPair(50).publicKeyHex;
  const pkB = chainKeyPair(51).publicKeyHex;
  const pkC = chainKeyPair(52).publicKeyHex;
  const day = '2026-12-29';
  const treasury = bank.funderPubkey;
  const subsidy = { treasuryPubkey: treasury, eligible: { 0: 'p1' }, dailyCap: 100n };
  const credits = [
    { minerId: 0, pubkey: pkA, epochs: 2, amount: '80' },
    { minerId: 1, pubkey: pkB, epochs: 2, amount: '30' },
    { minerId: 2, pubkey: pkC, epochs: 1, amount: '50' },
  ];

  const out1 = ledger._routeMinerCredits(credits, subsidy, day);
  assert.equal(out1.length, 3);
  assert.deepEqual(out1[0], { minerId: 0, pubkey: pkA, epochs: 2, amount: '80', playerId: 'p1' });
  assert.deepEqual(out1[1], { minerId: 1, pubkey: treasury, originalPubkey: pkB, toTreasury: true, epochs: 2, amount: '30' });
  assert.deepEqual(out1[2], { minerId: 2, pubkey: treasury, originalPubkey: pkC, toTreasury: true, epochs: 1, amount: '50' });

  // 60 of p1's 100 daily cap already used -> partial payout 40, remainder redirected with dailyCapped.
  ledger.minerSubsidyDaily.set(day + '\0p1', 60n);
  const out2 = ledger._routeMinerCredits([credits[0]], subsidy, day);
  assert.equal(out2.length, 2);
  assert.deepEqual(out2[0], { minerId: 0, pubkey: pkA, epochs: 2, amount: '40', playerId: 'p1' });
  assert.equal(out2[1].toTreasury, true);
  assert.equal(out2[1].dailyCapped, true);
  assert.equal(out2[1].amount, '40');
  assert.equal(out2[1].pubkey, treasury);
  assert.equal(out2[1].originalPubkey, pkA);

  // Cap fully exhausted -> whole credit redirected (no partial entry, no dailyCapped flag).
  ledger.minerSubsidyDaily.set(day + '\0p1', 100n);
  const out3 = ledger._routeMinerCredits([credits[0]], subsidy, day);
  assert.equal(out3.length, 1);
  assert.equal(out3[0].toTreasury, true);
  assert.equal(out3[0].amount, '80');
  assert.equal(out3[0].dailyCapped, undefined);

  // Legacy eligible with null playerId is paid in full without cap/date accounting.
  const legacySubsidy = { treasuryPubkey: treasury, eligible: { 0: null }, dailyCap: 1n };
  const out4 = ledger._routeMinerCredits([{ minerId: 0, pubkey: pkA, epochs: 1, amount: '120' }], legacySubsidy, day);
  assert.deepEqual(out4, [{ minerId: 0, pubkey: pkA, epochs: 1, amount: '120' }]);
});

test('settle integration: per-playerId daily miner-subsidy cap truncates and rolls over at UTC midnight', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, 3);
  const bank = makeBank({ dir, clock, identity, configPatch: { minerRewardDailyCap: 1, sessionRetentionMs: 86400000 } });
  const chainKeys = [];
  for (let i = 0; i < 3; i += 1) {
    const k = chainKeyPair(100 + i);
    chainKeys.push(k);
    bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: k.publicKeyHex });
  }
  const runOne = (roomId, seedBase) => {
    const peers = accounts.map((a, i) => ({ peerId: `peer-${i}`, playerId: a.playerId, role: 'player', name: a.name, registered: true }));
    const seatPlayerIds = [accounts[0].playerId, ...accounts.slice(1).map((a) => a.playerId).sort()];
    const seatByPid = seatPlayerIds.map((pid) => accounts.find((a) => a.playerId === pid));
    const seatKeys = seatByPid.map((a) => chainKeys[accounts.indexOf(a)]);
    const req = bank.createSessionRequest({
      roomId, onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-0',
      seatPlayerIds, botCount: 0, settings: { boardId: 'town', trophiesToWin: 1 }, profile: 'online',
    });
    const sid = req.sessionIdHex;
    const mk = minerKeys(seedBase);
    for (let id = 0; id < 4; id += 1) {
      const slot = req.minerSlots.find((m) => m.id === id);
      bank.submitMinerKey({ sessionIdHex: sid, peerId: slot.ownerPeerId, minerId: id, pubkeyHex: mk[id].publicKeyHex });
    }
    for (let pid = 0; pid < req.plan.feePlan.length; pid += 1) {
      const f = req.plan.feePlan[pid];
      bank.submitFee({ sessionIdHex: sid, playerId: seatPlayerIds[pid], pid, feeRecordHex: signFeeFor(seatKeys[pid], sid, pid, f.kind, f.amount, f.nonce) });
    }
    const chain = buildPartyChain({ session: bank.ledger.sessions.get(sid), minerKeyPairs: mk });
    const res = bank.settleSessionWithReplay({ sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks });
    return { res, mk };
  };

  // Session 1: cap=1 per playerId; 3 eligible slots (distinct registered owners) + 1 fallback.
  const first = runOne('room-cap-1', 70);
  const totalReward = BigInt(first.res.settlement.totalReward);
  const credits = first.res.settlement.credits;
  const paid = credits.filter((c) => c.toTreasury !== true);
  const redirected = credits.filter((c) => c.toTreasury === true);
  assert.equal(paid.reduce((a, c) => a + BigInt(c.amount), 0n) + redirected.reduce((a, c) => a + BigInt(c.amount), 0n), totalReward);
  assert.ok(paid.length >= 1 && paid.length <= 3, 'at most the 3 eligible slot owners are paid');
  assert.ok(redirected.length >= 1, 'fallback slot rewards are redirected to treasury');
  for (const c of paid) {
    assert.equal(c.amount, '1', 'daily cap 1 truncates every eligible credit to 1');
    assert.ok(c.playerId, 'paid credit carries the owner playerId');
    assert.equal(bank.ledger.minerSubsidyDaily.get(new Date(clock.t).toISOString().slice(0, 10) + '\0' + c.playerId), 1n);
  }
  // Fallback-slot rewards never reach any miner pubkey; treasury gets them instead.
  const minerBalances = first.mk.map((k) => bank.ledger.getAccount(k.publicKeyHex).balance);
  assert.ok(minerBalances.every((b) => b <= 1n), 'no miner key receives more than the daily cap');

  // Session 2 same UTC day: caps are exhausted -> every credit goes to treasury, miner balances unchanged.
  const second = runOne('room-cap-2', 80);
  assert.ok(second.res.settlement.credits.length >= 1);
  assert.ok(second.res.settlement.credits.every((c) => c.toTreasury === true), 'all second-session credits are capped to treasury');
  const minerBalances2 = second.mk.map((k) => bank.ledger.getAccount(k.publicKeyHex).balance);
  assert.ok(minerBalances2.every((b) => b === 0n));

  // Next UTC day: caps reset and eligible slots are paid again.
  clock.set(Math.floor(clock.t / 86400000) * 86400000 + 86400000 + 1000);
  const third = runOne('room-cap-3', 90);
  const paid3 = third.res.settlement.credits.filter((c) => c.toTreasury !== true);
  assert.ok(paid3.length >= 1, 'next UTC day pays eligible slots again');
  assert.ok(paid3.every((c) => c.amount === '1'));
});
