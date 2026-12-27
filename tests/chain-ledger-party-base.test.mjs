import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { keyPairFromSeed, signBytes } from '../src/chain/keys.js';
import { LedgerService, LedgerError } from '../src/chain/ledger.js';
import { signFeeRecord } from '../src/chain/protocol.js';

function tmpWal(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ledger-party-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'ledger.wal.jsonl');
}

function kp(n) {
  const seed = new Uint8Array(32).fill(n);
  return keyPairFromSeed(seed);
}

function freshLedger(t) {
  const walPath = tmpWal(t);
  const ledger = new LedgerService({ walPath });
  return { ledger, walPath };
}

function setupParty(t, { stake = 50n, feeCreate = 10n, rewardBudget = 4800n, R = 3, N = 4 } = {}) {
  const { ledger, walPath } = freshLedger(t);
  const funder = kp(1);
  ledger.ensureBankMeta({ funderPubkey: funder.publicKeyHex, initialMint: 1_000_000n });
  const players = [];
  for (let i = 0; i < R; i += 1) {
    const k = kp(10 + i);
    players.push(k);
    ledger.createAccount(k.publicKeyHex, { balance: 500n });
  }
  const host = players[0];
  const sessionIdHex = 'ab'.repeat(16);
  const nonces = players.map((_, i) => 1000 + i);
  ledger.requestSession({
    hostPubkey: host.publicKeyHex, rulesHash: new Uint8Array(32).fill(7), rewardBudget, feeCreate, feeJoin: 0n,
    escrowRef: 'chain-bank:' + sessionIdHex, sessionId: sessionIdHex, kind: 'party', funderPubkey: funder.publicKeyHex,
    stakePerPlayer: stake, seatCount: N, seatIsBot: Array.from({ length: N }, (_, i) => i >= R),
    expectedFeeNonces: nonces, plannedPubkeys: players.map((k) => k.publicKeyHex),
    meta: { roomId: 'room-1', minerSlots: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }] },
  });
  return { ledger, walPath, funder, players, sessionIdHex, nonces, stake, feeCreate, rewardBudget, R, N };
}

test('_commit persists to WAL before applying the event in memory', (t) => {
  const { ledger, walPath } = freshLedger(t);
  const origApply = ledger._applyEvent.bind(ledger);
  const seen = [];
  ledger._applyEvent = (ev) => {
    const text = fs.existsSync(walPath) ? fs.readFileSync(walPath, 'utf8') : '';
    const lines = text.split('\n').filter(Boolean);
    const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
    seen.push({ seq: ev.seq, lastSeq: last ? last.seq : null, type: last ? last.type : null });
    return origApply(ev);
  };
  ledger.createAccount(kp(1).publicKeyHex, { balance: 10n });
  ledger.deposit(kp(1).publicKeyHex, 5n);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], { seq: 1, lastSeq: 1, type: 'account_create' });
  assert.deepEqual(seen[1], { seq: 2, lastSeq: 2, type: 'deposit' });
  const reloaded = new LedgerService({ walPath });
  assert.equal(reloaded.getAccount(kp(1).publicKeyHex).balance, 15n);
});

test('ensureBankMeta mints once, is idempotent and survives WAL reload', (t) => {
  const { ledger, walPath } = freshLedger(t);
  const funder = kp(1);
  const first = ledger.ensureBankMeta({ funderPubkey: funder.publicKeyHex, initialMint: 123456n });
  assert.equal(first.created, true);
  assert.equal(ledger.bankFunderPubkey, funder.publicKeyHex);
  assert.equal(ledger.getAccount(funder.publicKeyHex).balance, 123456n);
  const second = ledger.ensureBankMeta({ funderPubkey: funder.publicKeyHex, initialMint: 123456n });
  assert.equal(second.created, false);
  assert.equal(ledger.getAccount(funder.publicKeyHex).balance, 123456n);
  assert.throws(() => ledger.ensureBankMeta({ funderPubkey: kp(2).publicKeyHex, initialMint: 1n }), (e) => e.code === 'TREASURY_KEY_MISMATCH');
  const reloaded = new LedgerService({ walPath });
  assert.equal(reloaded.bankFunderPubkey, funder.publicKeyHex);
  assert.equal(reloaded.getAccount(funder.publicKeyHex).balance, 123456n);
  assert.equal(reloaded.events.length, 1);
});

test('bankTransfer moves funds, enforces balance and dedupes on claimKey across reload', (t) => {
  const { ledger, walPath } = freshLedger(t);
  const funder = kp(1);
  const user = kp(2);
  ledger.ensureBankMeta({ funderPubkey: funder.publicKeyHex, initialMint: 1000n });
  ledger.createAccount(user.publicKeyHex, { balance: 0n });
  const r1 = ledger.bankTransfer({ fromPubkey: funder.publicKeyHex, toPubkey: user.publicKeyHex, amount: 100n, claimKey: 'daily:alice:2026-12-25', playerId: 'alice', reason: 'faucet' });
  assert.equal(r1.duplicate, false);
  assert.equal(ledger.getAccount(user.publicKeyHex).balance, 100n);
  assert.equal(ledger.getAccount(funder.publicKeyHex).balance, 900n);
  const r2 = ledger.bankTransfer({ fromPubkey: funder.publicKeyHex, toPubkey: user.publicKeyHex, amount: 100n, claimKey: 'daily:alice:2026-12-25', playerId: 'alice' });
  assert.equal(r2.duplicate, true);
  assert.equal(ledger.getAccount(user.publicKeyHex).balance, 100n);
  const eventsBefore = ledger.events.length;
  assert.throws(() => ledger.bankTransfer({ fromPubkey: user.publicKeyHex, toPubkey: funder.publicKeyHex, amount: 101n }), (e) => e.code === 'INSUFFICIENT_BALANCE');
  assert.equal(ledger.events.length, eventsBefore);
  assert.equal(ledger.getAccount(user.publicKeyHex).balance, 100n);
  const reloaded = new LedgerService({ walPath });
  assert.equal(reloaded.getAccount(user.publicKeyHex).balance, 100n);
  const r3 = reloaded.bankTransfer({ fromPubkey: funder.publicKeyHex, toPubkey: user.publicKeyHex, amount: 100n, claimKey: 'daily:alice:2026-12-25' });
  assert.equal(r3.duplicate, true);
  assert.equal(reloaded.getAccount(user.publicKeyHex).balance, 100n);
  assert.equal(reloaded.bankClaims.get('daily:alice:2026-12-25').amount, '100');
});

test('bindAccountKey grants welcome once, blocks shared keys and rebinds under active sessions', (t) => {
  const { ledger } = freshLedger(t);
  const funder = kp(1);
  const a = kp(2);
  const b = kp(3);
  const c = kp(4);
  ledger.ensureBankMeta({ funderPubkey: funder.publicKeyHex, initialMint: 100000n });
  const evBefore = ledger.events.length;
  const first = ledger.bindAccountKey({ playerId: 'alice', chainPubkey: a.publicKeyHex, nowMs: 1000, cooldownMs: 60000, welcomeGrant: 10000n, funderPubkey: funder.publicKeyHex });
  assert.equal(first.duplicate, false);
  assert.equal(first.rebound, false);
  assert.equal(first.welcomeGranted, '10000');
  assert.equal(ledger.events.length, evBefore + 1, 'single composite WAL event');
  assert.equal(ledger.events[evBefore].type, 'bank_account_bind');
  assert.equal(ledger.getAccount(a.publicKeyHex).balance, 10000n);
  assert.equal(ledger.getAccount(funder.publicKeyHex).balance, 90000n);
  // duplicate binding does not mint again
  const dup = ledger.bindAccountKey({ playerId: 'alice', chainPubkey: a.publicKeyHex, nowMs: 2000, cooldownMs: 60000, welcomeGrant: 10000n, funderPubkey: funder.publicKeyHex });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.welcomeGranted, '0');
  assert.equal(ledger.getAccount(a.publicKeyHex).balance, 10000n);
  assert.equal(ledger.events.length, evBefore + 1);
  // another player cannot bind alice's pubkey
  assert.throws(() => ledger.bindAccountKey({ playerId: 'bob', chainPubkey: a.publicKeyHex, nowMs: 3000 }), (e) => e.code === 'KEY_ALREADY_BOUND');
  // rebind blocked by cooldown
  assert.throws(() => ledger.bindAccountKey({ playerId: 'alice', chainPubkey: b.publicKeyHex, nowMs: 1000, cooldownMs: 60000 }), (e) => e.code === 'KEY_REBIND_BLOCKED');
  // rebind blocked while a pending session plans the old pubkey
  ledger.createAccount(b.publicKeyHex, { balance: 0n });
  ledger.requestSession({
    hostPubkey: a.publicKeyHex, rulesHash: new Uint8Array(32).fill(3), rewardBudget: 0n, feeCreate: 0n, feeJoin: 0n, escrowRef: 'x',
    kind: 'party', funderPubkey: funder.publicKeyHex, stakePerPlayer: 5n, seatCount: 2, seatIsBot: [false, true],
    expectedFeeNonces: [1], plannedPubkeys: [a.publicKeyHex],
    meta: { minerSlots: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }] },
  });
  assert.throws(() => ledger.bindAccountKey({ playerId: 'alice', chainPubkey: b.publicKeyHex, nowMs: 100000, cooldownMs: 60000, welcomeGrant: 10000n, funderPubkey: funder.publicKeyHex }), (e) => e.code === 'KEY_REBIND_BLOCKED');
  // once the pending session is cancelled, rebind works but old balance stays with old key and no second welcome
  const pendingId = [...ledger.sessions.keys()][0];
  ledger.cancelSession(pendingId, { nowMs: 100001 });
  const reb = ledger.bindAccountKey({ playerId: 'alice', chainPubkey: b.publicKeyHex, nowMs: 100002, cooldownMs: 60000, welcomeGrant: 10000n, funderPubkey: funder.publicKeyHex });
  assert.equal(reb.rebound, true);
  assert.equal(reb.duplicate, false);
  assert.equal(reb.welcomeGranted, '0');
  assert.equal(reb.chainPubkey, b.publicKeyHex);
  assert.equal(ledger.accountBindings.get('alice'), b.publicKeyHex);
  assert.equal(ledger.bindingOwners.get(a.publicKeyHex), undefined);
  assert.equal(ledger.bindingOwners.get(b.publicKeyHex), 'alice');
  assert.equal(ledger.getAccount(a.publicKeyHex).balance, 10000n, 'old balance stays on old key');
  // bob can now bind alice's old key (no longer owned) and gets welcome since account exists? account exists -> no welcome
  const bob = ledger.bindAccountKey({ playerId: 'bob', chainPubkey: a.publicKeyHex, nowMs: 100003, welcomeGrant: 10000n, funderPubkey: funder.publicKeyHex });
  assert.equal(bob.ok, true);
  assert.equal(bob.welcomeGranted, '0');
  // fresh player gets welcome once
  const carol = ledger.bindAccountKey({ playerId: 'carol', chainPubkey: c.publicKeyHex, nowMs: 100004, welcomeGrant: 10000n, funderPubkey: funder.publicKeyHex });
  assert.equal(carol.welcomeGranted, '10000');
  assert.equal(ledger.getAccount(c.publicKeyHex).balance, 10000n);
});

test('requestSession party keeps balances untouched, persists meta/rootMatchId and enforces split budget rules', (t) => {
  const { ledger, players, funder, sessionIdHex, nonces, R, N } = setupParty(t);
  const s = ledger.getSession(sessionIdHex);
  assert.equal(s.status, 'pending');
  assert.equal(s.kind, 'party');
  assert.equal(s.funderPubkey, funder.publicKeyHex);
  assert.equal(s.stakePerPlayer, '50');
  assert.equal(s.playerPool, '0');
  assert.equal(s.playerPoolInitial, '0');
  assert.equal(s.seatCount, N);
  assert.deepEqual(s.seatIsBot, [false, false, false, true]);
  assert.deepEqual(s.seatPubkeys, [...players.map((p) => p.publicKeyHex), null]);
  assert.equal(s.outcomeCommit, true);
  assert.equal(s.rootMatchId, 'chain-' + sessionIdHex);
  assert.deepEqual(s.expectedFeeNonces, nonces);
  assert.equal(s.meta.roomId, 'room-1');
  assert.equal(ledger.getAccount(players[0].publicKeyHex).balance, 500n);
  assert.equal(ledger.getAccount(funder.publicKeyHex).balance, 1_000_000n);
  // party host does not need rewardBudget: needs only stake + feeCreate
  const poorLedger = new LedgerService({ walPath: null });
  const f2 = kp(31);
  poorLedger.ensureBankMeta({ funderPubkey: f2.publicKeyHex, initialMint: 4800n });
  const hostK = kp(32);
  poorLedger.createAccount(hostK.publicKeyHex, { balance: 60n });
  poorLedger.requestSession({
    hostPubkey: hostK.publicKeyHex, rulesHash: new Uint8Array(32).fill(7), rewardBudget: 4800n, feeCreate: 10n, feeJoin: 0n,
    escrowRef: 'x', kind: 'party', funderPubkey: f2.publicKeyHex, stakePerPlayer: 50n, seatCount: 2, seatIsBot: [false, true],
    expectedFeeNonces: [1], plannedPubkeys: [hostK.publicKeyHex], meta: { minerSlots: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }] },
  });
  // duel path still requires host to cover budget + feeCreate
  const duelLedger = new LedgerService({ walPath: null });
  const dHost = kp(33);
  duelLedger.createAccount(dHost.publicKeyHex, { balance: 100n });
  assert.throws(() => duelLedger.requestSession({ hostPubkey: dHost.publicKeyHex, rulesHash: new Uint8Array(32).fill(1), rewardBudget: 5000n, feeCreate: 10n }), (e) => e.code === 'INSUFFICIENT_BALANCE');
  assert.throws(() => duelLedger.requestSession({ hostPubkey: dHost.publicKeyHex, rulesHash: new Uint8Array(32).fill(1), rewardBudget: 95n, feeCreate: 10n, feeJoin: 5n }), (e) => e.code === 'INSUFFICIENT_BALANCE');
  const okDuel = duelLedger.requestSession({ hostPubkey: dHost.publicKeyHex, rulesHash: new Uint8Array(32).fill(1), rewardBudget: 50n, feeCreate: 10n, feeJoin: 5n });
  assert.equal(okDuel.kind, 'duel');
  assert.equal(okDuel.outcomeCommit, false);
  assert.equal(okDuel.rootMatchId, 'chain-' + okDuel.sessionIdHex);
});

test('recordPendingMinerKey / recordPendingFeeRecord validate before WAL and replay cleanly', (t) => {
  const { ledger, walPath, players, sessionIdHex, nonces, R } = setupParty(t);
  // miner keys
  const m0 = kp(21);
  const m1 = kp(22);
  assert.equal(ledger.recordPendingMinerKey(sessionIdHex, { minerId: 0, pubkeyHex: m0.publicKeyHex }).duplicate, false);
  assert.equal(ledger.recordPendingMinerKey(sessionIdHex, { minerId: 0, pubkeyHex: m0.publicKeyHex }).duplicate, true);
  assert.throws(() => ledger.recordPendingMinerKey(sessionIdHex, { minerId: 0, pubkeyHex: m1.publicKeyHex }), (e) => e.code === 'MINER_KEY_LOCKED');
  assert.throws(() => ledger.recordPendingMinerKey(sessionIdHex, { minerId: 1, pubkeyHex: m0.publicKeyHex }), (e) => e.code === 'MINER_KEY_LOCKED');
  assert.throws(() => ledger.recordPendingMinerKey(sessionIdHex, { minerId: 9, pubkeyHex: m1.publicKeyHex }), (e) => e.code === 'BAD_MINERS');
  assert.throws(() => ledger.recordPendingMinerKey(sessionIdHex, { minerId: 1, pubkeyHex: players[0].publicKeyHex }), (e) => e.code === 'BAD_MINERS');
  assert.equal(ledger.recordPendingMinerKey(sessionIdHex, { minerId: 1, pubkeyHex: m1.publicKeyHex }).duplicate, false);

  // fee records
  const mkFee = (pid, overrides = {}) => {
    const k = players[pid];
    const kind = pid === 0 ? 0 : 1;
    const amount = pid === 0 ? 60n : 50n;
    const rec = signFeeRecord({
      sessionId: hexToBytes(sessionIdHex), pubkey: k.publicKey, playerId: pid, kind,
      amount: overrides.amount !== undefined ? overrides.amount : amount,
      nonce: overrides.nonce !== undefined ? overrides.nonce : nonces[pid],
    }, (m) => signBytes(k.privateKey, m));
    if (overrides.tamperSig) { rec.bytes = rec.bytes.slice(); rec.bytes[rec.bytes.length - 1] ^= 0xff; }
    return { rec, hex: bytesToHex(rec.bytes) };
  };
  const evCount = ledger.events.length;
  // bad signature rejected before WAL
  const badSig = mkFee(1, { tamperSig: true });
  assert.throws(() => ledger.recordPendingFeeRecord(sessionIdHex, { pid: 1, feeRecordHex: badSig.hex }), (e) => e.code === 'BAD_FEE_SIG');
  // wrong kind/amount/nonce rejected
  assert.throws(() => ledger.recordPendingFeeRecord(sessionIdHex, { pid: 1, feeRecordHex: mkFee(1, { amount: 49n }).hex }), (e) => e.code === 'BAD_FEE_RECORD');
  assert.throws(() => ledger.recordPendingFeeRecord(sessionIdHex, { pid: 1, feeRecordHex: mkFee(1, { nonce: 999 }).hex }), (e) => e.code === 'BAD_FEE_RECORD');
  const wrongKind = signFeeRecord({ sessionId: hexToBytes(sessionIdHex), pubkey: players[1].publicKey, playerId: 1, kind: 0, amount: 50n, nonce: nonces[1] }, (m) => signBytes(players[1].privateKey, m));
  assert.throws(() => ledger.recordPendingFeeRecord(sessionIdHex, { pid: 1, feeRecordHex: bytesToHex(wrongKind.bytes) }), (e) => e.code === 'BAD_FEE_RECORD');
  assert.equal(ledger.events.length, evCount, 'no WAL writes on rejected fee records');
  assert.deepEqual(ledger.sessions.get(sessionIdHex).pendingFeeRecords, {});

  for (let pid = 0; pid < R; pid += 1) {
    const { hex } = mkFee(pid);
    const res = ledger.recordPendingFeeRecord(sessionIdHex, { pid, feeRecordHex: hex });
    assert.equal(res.duplicate, false);
  }
  const fee1 = mkFee(1);
  assert.equal(ledger.recordPendingFeeRecord(sessionIdHex, { pid: 1, feeRecordHex: fee1.hex }).duplicate, true);
  const fee1Alt = signFeeRecord({ sessionId: hexToBytes(sessionIdHex), pubkey: players[1].publicKey, playerId: 1, kind: 1, amount: 50n, nonce: nonces[1] }, (m) => signBytes(keyPairFromSeed(new Uint8Array(32).fill(99)).privateKey, m));
  // same fields but different signature/key -> different hex, pubkey check fails (BAD_FEE_RECORD) unless same key re-sign deterministic; craft a differing valid record by using pid 0's key? use duplicate hex from another pid's pubkey -> mismatch; simply ensure FEE_ALREADY_SUBMITTED via a record that passes validation: deterministic ed25519 signature always same, so mutate stored pending to simulate.
  ledger.sessions.get(sessionIdHex).pendingFeeRecords['1'] = '00'.repeat(109);
  assert.throws(() => ledger.recordPendingFeeRecord(sessionIdHex, { pid: 1, feeRecordHex: fee1.hex }), (e) => e.code === 'FEE_ALREADY_SUBMITTED');
  delete ledger.sessions.get(sessionIdHex).pendingFeeRecords['1'];

  const reloaded = new LedgerService({ walPath });
  const rs = reloaded.sessions.get(sessionIdHex);
  assert.equal(rs.pendingMinerKeys['0'], m0.publicKeyHex);
  assert.equal(rs.pendingMinerKeys['1'], m1.publicKeyHex);
  assert.equal(rs.pendingFeeRecords['0'], mkFee(0).hex);
  assert.equal(rs.pendingFeeRecords['2'], mkFee(2).hex);
  assert.ok(fee1Alt.bytes.length > 0);
});