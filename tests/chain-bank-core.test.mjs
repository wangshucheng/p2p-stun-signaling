import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { blake3 } from '../src/chain/blake3.js';
import { signBytes } from '../src/chain/keys.js';
import { LedgerService } from '../src/chain/ledger.js';
import { signFeeRecord, encodeGenesisPreimage } from '../src/chain/protocol.js';
import { makeEndpointKey } from '../src/chain/party-router.js';
import { PARTY_RULES_HASH_HEX, deserializePartyState, partyStateRoot } from '../src/chain/party-engine.js';
import { ChainBank, assembleGenesisFields } from '../src/server/chain-bank.js';
import { DEFAULT_CHAIN_BANK_CONFIG, DEFAULT_CHAIN_BANK_RATE_LIMIT, validateConfig, loadConfig, applyEnv } from '../src/server/config.js';
import { totalLedgerValueV4 } from './chain-ledger-party-helpers.mjs';
import {
  makeTmpDir, makeClock, makeIdentities, makeBank, minerKeys, chainKeyPair,
} from './chain-bank-helpers.mjs';

function makePeers(accounts) {
  return [
    { peerId: 'peer-a', playerId: accounts[0].playerId, role: 'player', name: 'P1' },
    { peerId: 'peer-b', playerId: accounts[1].playerId, role: 'player', name: 'P2' },
    { peerId: 'peer-c', playerId: accounts[2].playerId, role: 'player', name: 'P3' },
    { peerId: 'peer-spec', playerId: accounts[3].playerId, role: 'spectator', name: 'Spec' },
  ];
}

function signFeeFor(chainKey, sessionIdHex, pid, kind, amount, nonce) {
  const rec = signFeeRecord({
    sessionId: hexToBytes(sessionIdHex), pubkey: chainKey.publicKey, playerId: pid, kind, amount: BigInt(amount), nonce,
  }, (m) => signBytes(chainKey.privateKey, m));
  return bytesToHex(rec.bytes);
}

test('config: chainBank defaults merge, env overrides, ranges and default.json', () => {
  const raw = JSON.parse(fs.readFileSync(path.resolve('config/default.json'), 'utf8'));
  assert.deepEqual(raw.chainBank, { ...DEFAULT_CHAIN_BANK_CONFIG });
  assert.deepEqual(raw.rateLimit.chainBank, { ...DEFAULT_CHAIN_BANK_RATE_LIMIT });
  // missing chainBank + rateLimit.chainBank in a hand-written minimal config gets filled
  const minimal = structuredClone(raw);
  delete minimal.chainBank;
  delete minimal.rateLimit.chainBank;
  validateConfig(minimal);
  assert.deepEqual(minimal.chainBank, { ...DEFAULT_CHAIN_BANK_CONFIG });
  assert.deepEqual(minimal.rateLimit.chainBank, { ...DEFAULT_CHAIN_BANK_RATE_LIMIT });
  // env overrides
  const envOut = applyEnv(raw, {
    P2P_CHAIN_BANK: 'false', P2P_CHAIN_BANK_WAL: '/tmp/cb.wal', P2P_CHAIN_STAKE_PER_PLAYER: '75',
    P2P_CHAIN_FEE_CREATE: '12', P2P_CHAIN_REWARD_PER_EPOCH: '3', P2P_CHAIN_FAUCET_DAILY: '600', P2P_CHAIN_WELCOME_GRANT: '9000',
  });
  assert.equal(envOut.chainBank.enabled, false);
  assert.equal(envOut.chainBank.walFile, '/tmp/cb.wal');
  assert.equal(envOut.chainBank.stakePerPlayer, 75);
  assert.equal(envOut.chainBank.feeCreate, 12);
  assert.equal(envOut.chainBank.rewardPerEpoch, 3);
  assert.equal(envOut.chainBank.faucetDaily, 600);
  assert.equal(envOut.chainBank.welcomeGrant, 9000);
  validateConfig(envOut);
  // out-of-range values rejected
  const bad = (patch) => { const c = structuredClone(raw); Object.assign(c.chainBank, patch); return () => validateConfig(c); };
  assert.throws(bad({ stakePerPlayer: 0 }));
  assert.throws(bad({ stakePerPlayer: -5 }));
  assert.throws(bad({ stakePerPlayer: 100001 }));
  assert.throws(bad({ feeCreate: -1 }));
  assert.throws(bad({ rewardPerEpoch: -1 }));
  assert.throws(bad({ rewardPerEpoch: 1001 }), 'config rewardPerEpoch max is 1000 per spec');
  assert.equal(applyEnv(structuredClone(raw), { P2P_CHAIN_REWARD_PER_EPOCH: '1000' }).chainBank.rewardPerEpoch, 1000);
  assert.throws(() => applyEnv(structuredClone(raw), { P2P_CHAIN_REWARD_PER_EPOCH: '1001' }), 'env rewardPerEpoch above 1000 rejected');
  assert.throws(bad({ initialTreasuryBalance: -1 }));
  assert.throws(bad({ maxSettleBodyBytes: 1024 }));
  assert.throws(bad({ maxSyncBodyBytes: 99999999 }));
  assert.throws(bad({ walFile: '' }));
  assert.throws(bad({ enabled: 'yes' }));
  assert.throws(bad({ continueMinIdleMs: 0 }));
  // loadConfig still passes with defaults
  const loaded = loadConfig({ env: {}, cwd: makeTmpDir({ after() {} }, 'p2p-cfg-') });
  assert.equal(loaded.chainBank.stakePerPlayer, 50);
  assert.equal(loaded.rateLimit.chainBank.capacity, 120);
});

test('computeMinerSlots: native slots in sorted peer order, host fallback slots, continuation suffix matches makeEndpointKey', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock();
  const { identity } = makeIdentities(dir, clock, 1);
  const bank = makeBank({ dir, clock, identity });
  const two = bank.computeMinerSlots(['peer-z', 'peer-a'], 'host-peer', 0);
  assert.equal(two.length, 4);
  assert.deepEqual(two.map((m) => m.id), [0, 1, 2, 3]);
  assert.deepEqual(two.map((m) => m.ownerPeerId), ['peer-a', 'peer-z', 'host-peer', 'host-peer']);
  assert.deepEqual(two.map((m) => m.isFallback), [false, false, true, true]);
  assert.deepEqual(two.map((m) => m.endpointKey), [
    makeEndpointKey({ ownerPeerId: 'peer-a', minerId: 0, isFallback: false, hostPeerId: 'host-peer', continuationGen: 0 }),
    makeEndpointKey({ ownerPeerId: 'peer-z', minerId: 1, isFallback: false, hostPeerId: 'host-peer', continuationGen: 0 }),
    makeEndpointKey({ ownerPeerId: 'host-peer', minerId: 2, isFallback: true, hostPeerId: 'host-peer', continuationGen: 0 }),
    makeEndpointKey({ ownerPeerId: 'host-peer', minerId: 3, isFallback: true, hostPeerId: 'host-peer', continuationGen: 0 }),
  ]);
  assert.deepEqual(two.map((m) => m.endpointKey), ['m:peer-a:s0', 'm:peer-z:s1', 'm:host-peer:local:2', 'm:host-peer:local:3']);
  assert.equal(new Set(two.map((m) => m.endpointKey)).size, 4);
  const five = bank.computeMinerSlots(['e', 'c', 'd', 'a', 'b', 'a'], 'host-peer', 0);
  assert.deepEqual(five.map((m) => m.ownerPeerId), ['a', 'b', 'c', 'd']);
  assert.ok(five.every((m) => m.isFallback === false));
  const gen2 = bank.computeMinerSlots(['peer-a', 'peer-b'], 'host-peer', 2);
  assert.deepEqual(gen2.map((m) => m.endpointKey), ['m:peer-a:s0:r2', 'm:peer-b:s1:r2', 'm:host-peer:local:2:r2', 'm:host-peer:local:3:r2']);
  assert.equal(gen2[2].endpointKey, makeEndpointKey({ ownerPeerId: 'host-peer', minerId: 2, isFallback: true, hostPeerId: 'host-peer', continuationGen: 2 }));
});

test('bindKey + faucet: welcome once, bad secret 401, daily idempotency per UTC day, conservation, treasury key reuse', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(Date.UTC(2026, 11, 25, 10, 0, 0));
  const { identity, accounts } = makeIdentities(dir, clock, 2);
  const bank = makeBank({ dir, clock, identity });
  assert.equal(bank.ledger.bankFunderPubkey, bank.funderPubkey);
  assert.equal(bank.ledger.getAccount(bank.funderPubkey).balance, 100000000n);
  const k0 = chainKeyPair(110);
  const k1 = chainKeyPair(111);
  assert.equal(bank.accountView(accounts[0].playerId).bound, false);
  assert.equal(bank.accountView(accounts[0].playerId).chainPubkey, null);
  // wrong secret
  assert.throws(() => bank.bindKey({ playerId: accounts[0].playerId, playerSecret: 'wrong-secret', chainPubkey: k0.publicKeyHex }), (e) => e.status === 401 && e.code === 'UNAUTHORIZED');
  // bad pubkey
  assert.throws(() => bank.bindKey({ playerId: accounts[0].playerId, playerSecret: accounts[0].playerSecret, chainPubkey: 'xyz' }), (e) => e.status === 400 && e.code === 'BAD_PUBKEY');
  const evBefore = bank.ledger.events.length;
  const first = bank.bindKey({ playerId: accounts[0].playerId, playerSecret: accounts[0].playerSecret, chainPubkey: k0.publicKeyHex.toUpperCase() });
  assert.equal(first.duplicate, false);
  assert.equal(first.rebound, false);
  assert.equal(first.chainPubkey, k0.publicKeyHex);
  assert.equal(first.welcomeGranted, '10000');
  assert.equal(first.balance, '10000');
  assert.equal(bank.ledger.events.length, evBefore + 1);
  assert.equal(bank.ledger.events[evBefore].type, 'bank_account_bind');
  // duplicate does not mint again
  const again = bank.bindKey({ playerId: accounts[0].playerId, playerSecret: accounts[0].playerSecret, chainPubkey: k0.publicKeyHex });
  assert.equal(again.duplicate, true);
  assert.equal(again.welcomeGranted, '0');
  assert.equal(again.balance, '10000');
  assert.equal(bank.ledger.events.length, evBefore + 1);
  // other player cannot steal the same pubkey
  assert.throws(() => bank.bindKey({ playerId: accounts[1].playerId, playerSecret: accounts[1].playerSecret, chainPubkey: k0.publicKeyHex }), (e) => e.code === 'KEY_ALREADY_BOUND');
  // faucet: unbound rejected
  assert.throws(() => bank.claimDailyFaucet(accounts[1].playerId), (e) => e.code === 'PLAYER_KEY_NOT_BOUND');
  const f1 = bank.claimDailyFaucet(accounts[0].playerId);
  assert.deepEqual({ duplicate: f1.duplicate, amount: f1.amount, balance: f1.balance }, { duplicate: false, amount: '500', balance: '10500' });
  const f2 = bank.claimDailyFaucet(accounts[0].playerId);
  assert.deepEqual({ duplicate: f2.duplicate, amount: f2.amount, balance: f2.balance }, { duplicate: true, amount: '0', balance: '10500' });
  // next UTC day -> claimable again
  clock.advance(24 * 3600 * 1000);
  const f3 = bank.claimDailyFaucet(accounts[0].playerId);
  assert.equal(f3.duplicate, false);
  assert.equal(f3.balance, '11000');
  assert.equal(totalLedgerValueV4(bank.ledger), 100000000n);
  // accountView reflects balance
  assert.equal(bank.accountView(accounts[0].playerId).balance, '11000');
  assert.equal(bank.accountView(accounts[0].playerId).bound, true);
  // restart with same treasury key file reuses funder, no extra mint, identity preserved
  const reloadedLedger = new LedgerService({ walPath: bank._testCfg.chainBank.walFile });
  const bank2 = new ChainBank({
    config: bank._testCfg, ledger: reloadedLedger, treasuryKeyFile: bank._testCfg.chainBank.treasuryKeyFile,
    now: () => clock.t, identity,
  });
  assert.equal(bank2.funderPubkey, bank.funderPubkey);
  assert.equal(reloadedLedger.getAccount(bank2.funderPubkey).balance, bank.ledger.getAccount(bank.funderPubkey).balance);
  assert.equal(reloadedLedger.events.length, bank.ledger.events.length);
  assert.equal(bank2.accountView(accounts[0].playerId).balance, '11000');
  // a different treasury key file against the same ledger is refused
  const otherKeyFile = path.join(dir, 'other-treasury.json');
  fs.writeFileSync(otherKeyFile, JSON.stringify({ version: 1, seedHex: 'ab'.repeat(32) }));
  const ledger3 = new LedgerService({ walPath: bank._testCfg.chainBank.walFile });
  assert.throws(() => new ChainBank({ config: bank._testCfg, ledger: ledger3, treasuryKeyFile: otherKeyFile, now: () => clock.t, identity }), (e) => e.code === 'TREASURY_KEY_MISMATCH');
});

test('session request -> miner keys + fees -> auto activation -> genesis verification -> restart recovery', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, 4);
  const roomEvents = [];
  const bank = makeBank({ dir, clock, identity, onRoomEvent: (roomId, type, payload) => roomEvents.push({ roomId, type, payload }) });
  const chainKeys = [chainKeyPair(100), chainKeyPair(101), chainKeyPair(102)];
  for (let i = 0; i < 3; i += 1) bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: chainKeys[i].publicKeyHex });
  const peers = makePeers(accounts);
  const others = [accounts[1].playerId, accounts[2].playerId].sort();
  const seatPlayerIds = [accounts[0].playerId, ...others];
  const seatAccounts = seatPlayerIds.map((pid) => accounts.find((a) => a.playerId === pid));
  const seatKeys = seatAccounts.map((a) => chainKeys[accounts.indexOf(a)]);
  const seatPeerIds = seatPlayerIds.map((pid) => peers.find((p) => p.playerId === pid).peerId);
  const fundBefore = bank.ledger.getAccount(bank.funderPubkey).balance;
  const evBefore = bank.ledger.events.length;
  const req = bank.createSessionRequest({
    roomId: 'room-1', onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-a',
    seatPlayerIds, botCount: 1, settings: { boardId: 'town', trophiesToWin: 1, minigameEveryRounds: 1 }, profile: 'online',
  });
  const sid = req.sessionIdHex;
  assert.equal(sid.length, 32);
  assert.equal(req.status, 'pending');
  assert.equal(req.roomId, 'room-1');
  assert.equal(req.session.status, 'pending');
  assert.equal(req.session.kind, 'party');
  assert.equal(bank.ledger.events.length, evBefore + 1, 'one single session_request WAL event');
  assert.equal(bank.ledger.events[evBefore].type, 'session_request');
  // feePlan: host feeCreate + stake, others stake; nonces + session binding present
  assert.equal(req.plan.feePlan.length, 3);
  assert.deepEqual(req.plan.feePlan.map((f) => f.pid), [0, 1, 2]);
  assert.deepEqual(req.plan.feePlan.map((f) => f.kind), [0, 1, 1]);
  assert.deepEqual(req.plan.feePlan.map((f) => f.amount), ['60', '50', '50']);
  assert.ok(req.plan.feePlan.every((f) => f.sessionIdHex === sid && Number.isInteger(f.nonce)));
  assert.deepEqual(req.plan.roster.map((r) => r.isBot), [false, false, false, true]);
  assert.deepEqual(req.plan.roster.map((r) => r.id), [...seatPeerIds, 'bot:3']);
  assert.equal(req.plan.seatPlayerIds[0], accounts[0].playerId);
  assert.equal(req.minerSlots.length, 4);
  assert.deepEqual(req.minerSlots.map((m) => m.ownerPeerId), ['peer-a', 'peer-b', 'peer-c', 'peer-spec']);
  assert.equal(req.plan.params.rewardPerEpoch, 2);
  assert.equal(req.plan.params.k, 24);
  assert.equal(req.continuePlanSummary, null);
  // nobody was charged yet
  for (let i = 0; i < 3; i += 1) assert.equal(bank.ledger.getAccount(chainKeys[i].publicKeyHex).balance, 10000n);
  assert.equal(bank.ledger.getAccount(bank.funderPubkey).balance, fundBefore);
  assert.ok(roomEvents.some((e) => e.payload.subtype === 'prepare' && e.payload.sessionIdHex === sid && e.payload.status === 'pending'));
  // duplicate request while pending is rejected
  assert.throws(() => bank.createSessionRequest({
    roomId: 'room-1', onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-a',
    seatPlayerIds, botCount: 1, settings: {}, profile: 'online',
  }), (e) => e.status === 409 && e.code === 'ROOM_CHAIN_SESSION_ACTIVE');
  // miner keys: wrong peer rejected, right peers accepted
  const mk = minerKeys(60);
  assert.throws(() => bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-b', minerId: 0, pubkeyHex: mk[0].publicKeyHex }), (e) => e.status === 403 && e.code === 'NOT_SLOT_OWNER');
  for (let id = 0; id < 4; id += 1) {
    const slot = req.minerSlots.find((m) => m.id === id);
    const r = bank.submitMinerKey({ sessionIdHex: sid, peerId: slot.ownerPeerId, minerId: id, pubkeyHex: mk[id].publicKeyHex });
    assert.equal(r.submitted, true);
    assert.equal(r.activated, false);
    assert.equal(bank.ledger.sessions.get(sid).status, 'pending');
  }
  // duplicate same key is idempotent
  assert.equal(bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-a', minerId: 0, pubkeyHex: mk[0].publicKeyHex }).duplicate, true);
  // wrong pid / tampered signature are rejected before WAL
  const p1 = req.plan.feePlan[1];
  const goodHex1 = signFeeFor(seatKeys[1], sid, 1, p1.kind, p1.amount, p1.nonce);
  const evBeforeFee = bank.ledger.events.length;
  assert.throws(() => bank.submitFee({ sessionIdHex: sid, playerId: seatAccounts[1].playerId, pid: 0, feeRecordHex: goodHex1 }), (e) => e.status === 403 && e.code === 'FEE_PID_NOT_YOURS');
  const tampered = hexToBytes(goodHex1); tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => bank.submitFee({ sessionIdHex: sid, playerId: seatAccounts[1].playerId, pid: 1, feeRecordHex: bytesToHex(tampered) }), (e) => e.code === 'BAD_FEE_SIG');
  assert.equal(bank.ledger.events.length, evBeforeFee, 'rejected fee records never touch the WAL');
  assert.equal(bank.ledger.sessions.get(sid).pendingFeeRecords['1'], undefined);
  // submit fees in order; activation happens on the last one
  for (let pid = 0; pid < 3; pid += 1) {
    const f = req.plan.feePlan[pid];
    const hex = signFeeFor(seatKeys[pid], sid, pid, f.kind, f.amount, f.nonce);
    const r = bank.submitFee({ sessionIdHex: sid, playerId: seatAccounts[pid].playerId, pid, feeRecordHex: hex });
    assert.equal(r.submitted, true);
    if (pid < 2) {
      assert.equal(r.activated, false);
      assert.equal(r.ready, false);
      assert.deepEqual(r.missingFeePids, pid === 0 ? [1, 2] : [2]);
      assert.deepEqual(r.missingMinerIds, []);
    } else {
      assert.equal(r.activated, true);
      assert.equal(r.ready, true);
    }
  }
  assert.equal(bank.ledger.sessions.get(sid).status, 'active');
  // exact debits
  assert.equal(bank.ledger.getAccount(seatKeys[0].publicKeyHex).balance, 10000n - 60n);
  assert.equal(bank.ledger.getAccount(seatKeys[1].publicKeyHex).balance, 10000n - 50n);
  assert.equal(bank.ledger.getAccount(seatKeys[2].publicKeyHex).balance, 10000n - 50n);
  assert.equal(bank.ledger.getAccount(bank.funderPubkey).balance, fundBefore - 4800n);
  assert.equal(totalLedgerValueV4(bank.ledger), 100000000n);
  assert.ok(roomEvents.some((e) => e.payload.subtype === 'activated' && e.payload.sessionIdHex === sid && e.payload.status === 'active'));
  // duplicate fee submit after active is idempotent
  assert.equal(bank.submitFee({ sessionIdHex: sid, playerId: seatAccounts[0].playerId, pid: 0, feeRecordHex: '00'.repeat(109) }).duplicate, true);
  // getSessionJson: genesis JSON recomputes to the bound hash / preimage / state root
  const info = bank.getSessionJson(sid);
  assert.equal(info.status, 'active');
  assert.equal(info.session.minerSlots.length, 4);
  assert.equal(info.session.meta.roomId, 'room-1');
  assert.deepEqual(info.plan.pendingFeePids, []);
  assert.deepEqual(info.plan.pendingMinerIds, []);
  assert.deepEqual(info.plan.feeSubmittedPids, [0, 1, 2]);
  assert.deepEqual(info.plan.minerKeySubmittedIds, [0, 1, 2, 3]);
  assert.equal(info.plan.feeRecords.length, 3);
  assert.ok(info.plan.feeRecords.every((x) => typeof x === 'string' && x.length === 218));
  const g = info.genesis;
  assert.equal(g.sessionIdHex, sid);
  assert.equal(g.rulesHashHex, PARTY_RULES_HASH_HEX);
  assert.equal(g.players.length, 3);
  assert.deepEqual(g.players.map((p) => p.pubkeyHex), seatKeys.map((k) => k.publicKeyHex));
  assert.deepEqual(g.miners.map((m) => m.id), [0, 1, 2, 3]);
  assert.deepEqual(g.miners.map((m) => m.pubkeyHex), mk.map((k) => k.publicKeyHex));
  assert.equal(g.seedHex, req.plan.genesisSeedHex);
  assert.equal(g.initialStateRootHex, req.plan.initialStateRootHex);
  assert.equal(g.initialStateHex, req.plan.initialStateHex);
  const fields = assembleGenesisFields(g);
  const preimage = encodeGenesisPreimage(fields);
  assert.equal(bytesToHex(preimage), info.genesisPreimageHex);
  assert.equal(bytesToHex(blake3(preimage)), info.genesisHashHex);
  assert.equal(bytesToHex(bank.ledger.sessions.get(sid).genesisHash), info.genesisHashHex);
  assert.equal(g.rulesHashHex, PARTY_RULES_HASH_HEX);
  const ps = deserializePartyState(hexToBytes(g.initialStateHex));
  assert.equal(bytesToHex(partyStateRoot(ps)), g.initialStateRootHex);
  assert.equal(ps.core.gameId, 'g' + sid);
  // active room lookup
  const act = bank.activeSessionForRoom('room-1');
  assert.equal(act.session.sessionIdHex, sid);
  assert.equal(act.continuedFrom, null);
  assert.equal(bank.activeSessionForRoom('room-unknown').session, null);
  // restart with the same WAL + treasury key file: no re-mint, same active session, byte-identical genesis
  const evAfterActivate = bank.ledger.events.length;
  const ledger2 = new LedgerService({ walPath: bank._testCfg.chainBank.walFile });
  const bank2 = new ChainBank({
    config: bank._testCfg, ledger: ledger2, treasuryKeyFile: bank._testCfg.chainBank.treasuryKeyFile,
    now: () => clock.t, identity,
  });
  assert.equal(ledger2.events.length, evAfterActivate, 'restart does not write to the WAL');
  assert.equal(bank2.funderPubkey, bank.funderPubkey);
  assert.equal(ledger2.getAccount(bank2.funderPubkey).balance, fundBefore - 4800n);
  assert.equal(totalLedgerValueV4(ledger2), 100000000n);
  assert.equal(bank2.activeSessionForRoom('room-1').session.sessionIdHex, sid);
  const info2 = bank2.getSessionJson(sid);
  assert.equal(info2.genesisHashHex, info.genesisHashHex);
  assert.equal(info2.genesisPreimageHex, info.genesisPreimageHex);
  assert.deepEqual(info2.genesis, info.genesis);
});

test('input normalization: seat mismatch, bot bounds, profile/stake/whitelist settings, unbound player', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock();
  const { identity, accounts } = makeIdentities(dir, clock, 4);
  const bank = makeBank({ dir, clock, identity });
  const chainKeys = [chainKeyPair(120), chainKeyPair(121), chainKeyPair(122)];
  for (let i = 0; i < 3; i += 1) bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: chainKeys[i].publicKeyHex });
  const peers = makePeers(accounts);
  const others = [accounts[1].playerId, accounts[2].playerId].sort();
  const seatPlayerIds = [accounts[0].playerId, ...others];
  const base = { roomId: 'room-n', onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-a', botCount: 2, settings: {}, profile: 'online' };
  // seat list missing an online human
  assert.throws(() => bank.createSessionRequest({ ...base, seatPlayerIds: [accounts[0].playerId, others[0]] }), (e) => e.code === 'SEAT_PLAYER_MISMATCH' && Array.isArray(e.details.expected) && e.details.expected.length === 3);
  // wrong order
  assert.throws(() => bank.createSessionRequest({ ...base, seatPlayerIds: [accounts[0].playerId, others[1], others[0]] }), (e) => e.code === 'SEAT_PLAYER_MISMATCH');
  // host not seat 0
  assert.throws(() => bank.createSessionRequest({ ...base, seatPlayerIds: [others[0], accounts[0].playerId, others[1]] }), (e) => e.code === 'SEAT_PLAYER_MISMATCH');
  // wrong host identity
  assert.throws(() => bank.createSessionRequest({ ...base, seatPlayerIds, hostPlayerId: accounts[1].playerId }), (e) => e.code === 'NOT_HOST');
  // bot bounds: N = 3 + 6 = 9 > 8
  assert.throws(() => bank.createSessionRequest({ ...base, seatPlayerIds, botCount: 6 }), (e) => e.code === 'BAD_SEATS');
  // N = 3 + 0 = 3 is fine (no bots) but N = 1 + 0 with only host is invalid
  // invalid profile / stake mismatch
  assert.throws(() => bank.createSessionRequest({ ...base, seatPlayerIds, profile: 'local' }), (e) => e.code === 'BAD_PROFILE');
  assert.throws(() => bank.createSessionRequest({ ...base, seatPlayerIds, stakePerPlayer: 99 }), (e) => e.code === 'STAKE_MISMATCH');
  // settings whitelist strips unknown / invalid keys
  const ok = bank.createSessionRequest({
    ...base, seatPlayerIds, profile: 'online-far', botCount: 1,
    settings: { boardId: 'volcano', trophiesToWin: 3, minigameEveryRounds: 2, evil: true, stakePerPlayer: 1, extra: 'x' },
  });
  assert.deepEqual(ok.plan.settings, { boardId: 'volcano', trophiesToWin: 3, minigameEveryRounds: 2 });
  assert.equal(ok.plan.profile, 'online-far');
  assert.equal(ok.plan.params.wcMs, 350);
  assert.equal(ok.plan.params.proposeTimeoutMs, 600);
  assert.equal(ok.plan.roster.length, 4);
  assert.equal(ok.plan.roster[3].name, '机器人1');
  // invalid values of whitelisted settings keys are explicitly rejected with 400 (never silently defaulted)
  bank.cancelSession({ sessionIdHex: ok.sessionIdHex, requesterPeerId: 'peer-a', hostPeerId: 'peer-a', reason: 'test' });
  const badSettings = [
    { boardId: 'not-a-board' },
    { trophiesToWin: 99 },
    { trophiesToWin: 0 },
    { trophiesToWin: 1.5 },
    { minigameEveryRounds: -1 },
    { minigameEveryRounds: 6 },
  ];
  for (const s of badSettings) {
    assert.throws(() => bank.createSessionRequest({
      ...base, roomId: 'room-bad-s', seatPlayerIds, botCount: 0, settings: s,
    }), (e) => e.status === 400 && e.code === 'BAD_SETTINGS', `settings ${JSON.stringify(s)} -> 400 BAD_SETTINGS`);
  }
  // omitted whitelisted keys are not written into cleanSettings (engine defaults apply); unknown keys ignored.
  const ok2 = bank.createSessionRequest({
    ...base, roomId: 'room-n2', seatPlayerIds, botCount: 0,
    settings: { boardId: 'candy', unknownKey: 'ignored' },
  });
  assert.deepEqual(ok2.plan.settings, { boardId: 'candy' });
  assert.equal(ok2.plan.roster.length, 3);
  bank.cancelSession({ sessionIdHex: ok2.sessionIdHex, requesterPeerId: 'peer-a', hostPeerId: 'peer-a' });
  // unbound human player -> 409 PLAYER_KEY_NOT_BOUND with details
  const dir2 = makeTmpDir(t);
  const id2 = makeIdentities(dir2, clock, 4, 'Q');
  const bank2 = makeBank({ dir: dir2, clock, identity: id2.identity });
  bank2.bindKey({ playerId: id2.accounts[0].playerId, playerSecret: id2.accounts[0].playerSecret, chainPubkey: chainKeys[0].publicKeyHex });
  const peers2 = makePeers(id2.accounts);
  const others2 = [id2.accounts[1].playerId, id2.accounts[2].playerId].sort();
  assert.throws(() => bank2.createSessionRequest({
    roomId: 'room-u', onlinePeers: peers2, hostPlayerId: id2.accounts[0].playerId, hostPeerId: 'peer-a',
    seatPlayerIds: [id2.accounts[0].playerId, ...others2], botCount: 1, settings: {}, profile: 'online',
  }), (e) => e.status === 409 && e.code === 'PLAYER_KEY_NOT_BOUND' && e.details.missingPlayerIds.length === 2);
  // cancelled pending session frees the room for a new request
  assert.equal(bank.activeSessionForRoom('room-n').session, null);
});
test('restart restores pending room session index and prevents double session / double debit', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, 2);
  const bank = makeBank({ dir, clock, identity });
  const chainKeys = [chainKeyPair(140), chainKeyPair(141)];
  for (let i = 0; i < 2; i += 1) bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: chainKeys[i].publicKeyHex });
  const peers = makePeers([accounts[0], accounts[1], accounts[0], accounts[0]]).slice(0, 2);
  const others = [accounts[1].playerId].sort();
  const seatPlayerIds = [accounts[0].playerId, ...others];
  const seatAccounts = seatPlayerIds.map((pid) => accounts.find((a) => a.playerId === pid));
  const seatKeys = seatAccounts.map((a) => chainKeys[accounts.indexOf(a)]);

  const req = bank.createSessionRequest({
    roomId: 'room-pending', onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-a',
    seatPlayerIds, botCount: 0, settings: { boardId: 'town', trophiesToWin: 3 }, profile: 'online',
  });
  const sid1 = req.sessionIdHex;
  const mk = minerKeys(70);
  for (const id of [0, 1, 2]) {
    const slot = req.minerSlots.find((m) => m.id === id);
    bank.submitMinerKey({ sessionIdHex: sid1, peerId: slot.ownerPeerId, minerId: id, pubkeyHex: mk[id].publicKeyHex });
  }
  const f0 = req.plan.feePlan[0];
  bank.submitFee({
    sessionIdHex: sid1, playerId: seatAccounts[0].playerId, pid: 0,
    feeRecordHex: signFeeFor(seatKeys[0], sid1, 0, f0.kind, f0.amount, f0.nonce),
  });
  assert.equal(bank.ledger.sessions.get(sid1).status, 'pending');

  // Simulate server restart from the same WAL + treasury file.
  const bank2 = makeBank({ dir, clock, identity });
  assert.equal(bank2.ledger.sessions.get(sid1).status, 'pending');
  const activeAfterRestart = bank2.activeSessionForRoom('room-pending').session;
  assert.ok(activeAfterRestart, 'activeSessionForRoom returns pending session after restart');
  assert.equal(activeAfterRestart.sessionIdHex, sid1);
  assert.equal(activeAfterRestart.status, 'pending');
  const json2 = bank2.getSessionJson(sid1);
  assert.deepEqual(json2.plan.pendingMinerIds, [3]);
  assert.deepEqual(json2.plan.feeSubmittedPids, [0]);

  // Second createSessionRequest must be rejected while pending session exists.
  const reqArgs = {
    roomId: 'room-pending', onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-a',
    seatPlayerIds, botCount: 0, settings: {}, profile: 'online',
  };
  assert.throws(() => bank2.createSessionRequest(reqArgs), (e) => e.status === 409 && e.code === 'ROOM_CHAIN_SESSION_ACTIVE');
  // Even if the in-memory index map lost the entry, ledger scan still blocks a duplicate session.
  bank2.activeRoomSession.clear();
  assert.throws(() => bank2.createSessionRequest(reqArgs), (e) => e.status === 409 && e.code === 'ROOM_CHAIN_SESSION_ACTIVE');
  assert.equal(bank2.activeSessionForRoom('room-pending').session.sessionIdHex, sid1, 'activeSessionForRoom self-heals index from ledger');

  // Late key/fee submissions on the restarted bank complete and activate the ORIGINAL session once.
  const rM3 = bank2.submitMinerKey({
    sessionIdHex: sid1, peerId: req.minerSlots.find((m) => m.id === 3).ownerPeerId, minerId: 3, pubkeyHex: mk[3].publicKeyHex,
  });
  assert.equal(rM3.activated, false);
  const f1 = req.plan.feePlan[1];
  const rFee1 = bank2.submitFee({
    sessionIdHex: sid1, playerId: seatAccounts[1].playerId, pid: 1,
    feeRecordHex: signFeeFor(seatKeys[1], sid1, 1, f1.kind, f1.amount, f1.nonce),
  });
  assert.equal(rFee1.activated, true);
  assert.equal(bank2.ledger.sessions.get(sid1).status, 'active');
  assert.equal(bank2.ledger.getAccount(seatKeys[0].publicKeyHex).balance, 10000n - 60n, 'host debited exactly once');
  assert.equal(bank2.ledger.getAccount(seatKeys[1].publicKeyHex).balance, 10000n - 50n, 'guest debited exactly once');
  assert.equal([...bank2.ledger.sessions.values()].filter((s) => s.kind === 'party' && s.meta?.roomId === 'room-pending').length, 1, 'only one party session exists for room');

});

test('expired pending session does not block room lookup or new session after restart', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, 2);
  const bank = makeBank({ dir, clock, identity });
  const chainKeys = [chainKeyPair(142), chainKeyPair(143)];
  for (let i = 0; i < 2; i += 1) bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: chainKeys[i].publicKeyHex });
  const peers = [{ peerId: 'peer-a', playerId: accounts[0].playerId, role: 'player', name: 'P1' }, { peerId: 'peer-b', playerId: accounts[1].playerId, role: 'player', name: 'P2' }];
  const seatPlayerIds = [accounts[0].playerId, accounts[1].playerId].sort();
  const base = { roomId: 'room-exp', onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-a', botCount: 0, settings: {}, profile: 'online' };
  const seatIdsOrdered = [accounts[0].playerId, ...seatPlayerIds.filter((p) => p !== accounts[0].playerId)];
  const req1 = bank.createSessionRequest({ ...base, seatPlayerIds: seatIdsOrdered });
  clock.advance(121000); // > pendingTtlMs (120000)
  const bank2 = makeBank({ dir, clock, identity });
  assert.equal(bank2.activeSessionForRoom('room-exp').session, null, 'expired pending is not returned as active room session after restart');
  assert.equal(bank2.ledger.sessions.get(req1.sessionIdHex).status, 'cancelled', 'overdue pending is cancelled in ledger, not left activatable');
  assert.throws(() => bank2.activateSessionIfReady(req1.sessionIdHex), (e) => e.status === 409, 'expired cancelled session cannot activate');
  const req2 = bank2.createSessionRequest({ ...base, seatPlayerIds: seatIdsOrdered });
  assert.notEqual(req2.sessionIdHex, req1.sessionIdHex);
  assert.equal(req2.status, 'pending');
});

test('overdue uncancelled pending session is cancelled before reuse and can never activate or double-debit', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, 2);
  const roomEvents = [];
  const bank = makeBank({ dir, clock, identity, onRoomEvent: (roomId, type, payload) => roomEvents.push({ roomId, type, payload }) });
  const chainKeys = [chainKeyPair(144), chainKeyPair(145)];
  for (let i = 0; i < 2; i += 1) {
    bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: chainKeys[i].publicKeyHex });
  }
  const peers = [
    { peerId: 'peer-a', playerId: accounts[0].playerId, role: 'player', name: 'P1' },
    { peerId: 'peer-b', playerId: accounts[1].playerId, role: 'player', name: 'P2' },
  ];
  const seatIds = [accounts[0].playerId, accounts[1].playerId];
  const base = {
    roomId: 'room-double', onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-a',
    seatPlayerIds: seatIds, botCount: 0, settings: {}, profile: 'online',
  };
  const mk = minerKeys(90);
  const reqA = bank.createSessionRequest(base);
  const sidA = reqA.sessionIdHex;
  for (const slot of reqA.minerSlots) {
    bank.submitMinerKey({ sessionIdHex: sidA, peerId: slot.ownerPeerId, minerId: slot.id, pubkeyHex: mk[slot.id].publicKeyHex });
  }
  const f0 = reqA.plan.feePlan[0];
  bank.submitFee({
    sessionIdHex: sidA, playerId: seatIds[0], pid: 0,
    feeRecordHex: signFeeFor(chainKeys[0], sidA, 0, f0.kind, f0.amount, f0.nonce),
  });
  assert.equal(bank.ledger.sessions.get(sidA).status, 'pending', 'A has 4 miner keys + pid0 fee and is 1 fee away from active');

  clock.advance(121000); // past pendingTtlMs=120000, sweep timer not run
  const f1 = reqA.plan.feePlan[1];
  assert.throws(() => bank.submitFee({
    sessionIdHex: sidA, playerId: seatIds[1], pid: 1,
    feeRecordHex: signFeeFor(chainKeys[1], sidA, 1, f1.kind, f1.amount, f1.nonce),
  }), (e) => e.status === 409 && e.code === 'SESSION_EXPIRED', 'late fee on overdue pending cancels and rejects');
  assert.equal(bank.ledger.sessions.get(sidA).status, 'cancelled', 'overdue A is cancelled in ledger, not left pending');
  assert.throws(() => bank.activateSessionIfReady(sidA), (e) => e.status === 409, 'cancelled A cannot be manually activated');
  assert.equal(bank.ledger.getAccount(chainKeys[0].publicKeyHex).balance, 10000n, 'host not debited for cancelled A');

  // After lazy cancellation a fresh session B can be created and activated with a single debit.
  const reqB = bank.createSessionRequest(base);
  const sidB = reqB.sessionIdHex;
  assert.notEqual(sidB, sidA);
  const mkB = minerKeys(110);
  for (const slot of reqB.minerSlots) {
    bank.submitMinerKey({ sessionIdHex: sidB, peerId: slot.ownerPeerId, minerId: slot.id, pubkeyHex: mkB[slot.id].publicKeyHex });
  }
  for (let pid = 0; pid < 2; pid += 1) {
    const f = reqB.plan.feePlan[pid];
    const r = bank.submitFee({
      sessionIdHex: sidB, playerId: seatIds[pid], pid,
      feeRecordHex: signFeeFor(chainKeys[pid], sidB, pid, f.kind, f.amount, f.nonce),
    });
    assert.equal(bank.ledger.sessions.get(sidB).status, r.activated || pid === 1 ? 'active' : 'pending');
  }
  assert.equal(bank.ledger.sessions.get(sidB).status, 'active', 'B activated');
  assert.equal(bank.ledger.sessions.get(sidA).status, 'cancelled', 'A stayed cancelled');
  assert.equal(bank.ledger.getAccount(chainKeys[0].publicKeyHex).balance, 10000n - 60n, 'host debited exactly once (B only)');
  assert.equal(bank.ledger.getAccount(chainKeys[1].publicKeyHex).balance, 10000n - 50n, 'guest debited exactly once (B only)');
  assert.equal([...bank.ledger.sessions.values()].filter((s) => s.kind === 'party' && s.meta?.roomId === 'room-double' && s.status === 'active').length, 1);

  // Restart path: a fresh overdue pending C is cancelled on startup or first room lookup before new session D.
  const reqC = bank.createSessionRequest({ ...base, roomId: 'room-restart-exp' });
  clock.advance(121000);
  const bank2 = makeBank({ dir, clock, identity });
  assert.equal(bank2.activeSessionForRoom('room-restart-exp').session, null, 'expired C not returned as blocking session');
  assert.equal(bank2.ledger.sessions.get(reqC.sessionIdHex).status, 'cancelled', 'C persisted as cancelled in WAL');
  assert.throws(() => bank2.submitMinerKey({
    sessionIdHex: reqC.sessionIdHex, peerId: 'peer-a', minerId: 0, pubkeyHex: mk[0].publicKeyHex,
  }), (e) => e.status === 409, 'cancelled C rejects late miner key');
});
