// P0-4: Ledger WAL snapshot sidecar compaction, reload compatibility, fallback to .bak, ChainBank trigger.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LedgerService, LEDGER_SNAPSHOT_FORMAT } from '../src/chain/ledger.js';
import { ChainBank } from '../src/server/chain-bank.js';
import { makeTmpDir, makeClock, makeIdentities, makeBank, chainKeyPair } from './chain-bank-helpers.mjs';

function setupBank(t, configPatch = {}) {
  const dir = makeTmpDir(t);
  const clock = makeClock(Date.UTC(2026, 11, 29, 8, 0, 0));
  const { identity, accounts } = makeIdentities(dir, clock, 2);
  const bank = makeBank({ dir, clock, identity, configPatch });
  const k0 = chainKeyPair(120);
  const k1 = chainKeyPair(121);
  bank.bindKey({ playerId: accounts[0].playerId, playerSecret: accounts[0].playerSecret, chainPubkey: k0.publicKeyHex });
  bank.bindKey({ playerId: accounts[1].playerId, playerSecret: accounts[1].playerSecret, chainPubkey: k1.publicKeyHex });
  bank.claimDailyFaucet(accounts[0].playerId);
  const ledger = bank.ledger;
  ledger.addStake(k0.publicKeyHex, 100n);
  ledger.slash(k0.publicKeyHex, 10n, 'test');
  const req = ledger.requestSession({
    hostPubkey: k0.publicKeyHex,
    rulesHash: '11'.repeat(32),
    rewardBudget: 0n, feeCreate: 0n, feeJoin: 0n,
    escrowRef: 'escrow-roundtrip', kind: 'duel', nowMs: clock.t,
  });
  const sid = req.sessionIdHex;
  ledger.cancelSession(sid, { reason: 'roundtrip', nowMs: clock.t });
  return { dir, clock, identity, accounts, bank, k0, k1, sid, walPath: bank._testCfg.chainBank.walFile };
}

function stateFingerprint(ledger) {
  return {
    seq: ledger.seq,
    accounts: [...ledger.accounts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, a]) => [k, a.balance.toString(), a.staked.toString(), a.reputation]),
    sessions: [...ledger.sessions.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, s]) => [k, s.status, String(s.rewardBudget), String(s.refundedTotal), s.cancelReason]),
    settlements: [...ledger.settlements.keys()].sort(),
    bankFunderPubkey: ledger.bankFunderPubkey,
    accountBindings: [...ledger.accountBindings.entries()].sort(),
    bindingOwners: [...ledger.bindingOwners.entries()].sort(),
    accountBindingMeta: [...ledger.accountBindingMeta.entries()].sort(([a], [b]) => a.localeCompare(b)),
    bankClaims: [...ledger.bankClaims.entries()].sort(),
    welcomeClaimed: [...ledger.welcomeClaimed].sort(),
    welcomeDailyByCid: [...ledger.welcomeDailyByCid.entries()].sort(),
    welcomeDailyByIp: [...ledger.welcomeDailyByIp.entries()].sort(),
    minerSubsidyDaily: [...ledger.minerSubsidyDaily.entries()].map(([k, v]) => [k, v.toString()]).sort(),
    feesCollectedTotal: ledger.feesCollectedTotal.toString(),
    slashedTotal: ledger.slashedTotal.toString(),
    sessionIdBytes: ledger.sessions.get(sidOf(ledger)) ? Array.from(ledger.sessions.get(sidOf(ledger)).sessionId) : null,
  };
}

function sidOf(ledger) {
  const s = [...ledger.sessions.values()][0];
  return s ? s.sessionIdHex : '';
}

test('ledger.compact(): snapshot sidecar + fresh WAL + .bak; reload preserves balances, bindings, anti-sybil indices and sessions', (t) => {
  const { bank, dir, clock, k0 } = setupBank(t);
  const ledger = bank.ledger;
  const walPath = bank._testCfg.chainBank.walFile;
  const before = stateFingerprint(ledger);
  const beforeSeq = ledger.seq;
  const oldWal = fs.readFileSync(walPath, 'utf8');
  const eventCountBefore = ledger.events.length;
  assert.ok(eventCountBefore > 3);

  const res = ledger.compact();
  assert.equal(res.ok, true);
  assert.equal(res.seq, beforeSeq);
  assert.equal(res.walBytesBefore, Buffer.byteLength(oldWal, 'utf8'));
  assert.equal(res.walBytesAfter, 0);
  assert.ok(res.snapshotBytes > 0);
  assert.equal(fs.readFileSync(walPath, 'utf8'), '');
  assert.equal(fs.readFileSync(`${walPath}.bak`, 'utf8'), oldWal);
  const snap = JSON.parse(fs.readFileSync(`${walPath}.snapshot.json`, 'utf8'));
  assert.equal(snap.format, LEDGER_SNAPSHOT_FORMAT);
  assert.equal(snap.seq, beforeSeq);
  assert.equal(ledger.events.length, 0, 'compact frees in-memory event log');

  // Reload from snapshot alone.
  const reloaded = new LedgerService({ walPath });
  const after = stateFingerprint(reloaded);
  assert.deepEqual(after, before);
  assert.equal(reloaded.seq, beforeSeq);
  assert.equal(reloaded.sessions.get(sidOf(reloaded)).sessionId instanceof Uint8Array, true);
  assert.equal(reloaded.getAccount(k0.publicKeyHex).balance, ledger.getAccount(k0.publicKeyHex).balance);

  // New events continue at seq+1 and replay on top of the snapshot.
  const balBefore = ledger.getAccount(k0.publicKeyHex).balance;
  ledger.deposit(k0.publicKeyHex, 25n);
  const walLines = fs.readFileSync(walPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(walLines.length, 1);
  assert.equal(JSON.parse(walLines[0]).seq, beforeSeq + 1);
  const reloaded2 = new LedgerService({ walPath });
  assert.equal(reloaded2.seq, beforeSeq + 1);
  assert.equal(reloaded2.getAccount(k0.publicKeyHex).balance, balBefore + 25n);
  assert.deepEqual(reloaded2.accountBindings, reloaded.accountBindings);
  assert.equal(reloaded2.welcomeClaimed.size, reloaded.welcomeClaimed.size);
  assert.equal(reloaded2.slashedTotal, reloaded.slashedTotal);
  assert.equal(fs.existsSync(path.join(dir, 'chain-bank.wal.jsonl.snapshot.json')), true);

  // ChainBank can restart from the compacted ledger (indexes rebuilt, treasury key still matches).
  const bank2 = new ChainBank({
    config: bank._testCfg,
    ledger: new LedgerService({ walPath }),
    treasuryKeyFile: bank._testCfg.chainBank.treasuryKeyFile,
    now: () => clock.t,
    identity: bank.identity,
  });
  assert.equal(bank2.funderPubkey, bank.funderPubkey);
  assert.equal(bank2.accountView([...reloaded2.accountBindings.keys()][0]).bound, true);
});

test('snapshot corruption falls back to .bak (+ tail WAL); snapshot + unrotated WAL dedupes by seq; legacy WAL still loads', (t) => {
  const { bank, k0 } = setupBank(t);
  const ledger = bank.ledger;
  const walPath = bank._testCfg.chainBank.walFile;
  const expected = stateFingerprint(ledger);
  ledger.compact();
  const balAfterCompact = ledger.getAccount(k0.publicKeyHex).balance;
  ledger.deposit(k0.publicKeyHex, 7n); // tail event after snapshot

  // 1) Corrupt snapshot -> fallback to .bak (pre-compaction full WAL) then replay tail WAL.
  fs.writeFileSync(`${walPath}.snapshot.json`, '{not json');
  const fromBak = new LedgerService({ walPath });
  assert.equal(fromBak.seq, expected.seq + 1);
  assert.equal(fromBak.getAccount(k0.publicKeyHex).balance, balAfterCompact + 7n);
  assert.equal(fromBak.welcomeClaimed.size, ledger.welcomeClaimed.size);
  assert.equal(fromBak.sessions.size, 1);

  // 2) Snapshot active while the old full WAL is still in place (crash before WAL rotation):
  //    events <= snapshot seq are skipped, tail events applied once.
  fs.copyFileSync(`${walPath}.bak`, walPath); // now WAL has seq 1..S, tail seq S+1 not present
  // rewrite snapshot to current in-memory state is not needed: old snapshot S + full WAL -> replay > S
  const fromOldWal = new LedgerService({ walPath });
  assert.equal(fromOldWal.seq, expected.seq);
  assert.equal(fromOldWal.getAccount(k0.publicKeyHex).balance, balAfterCompact);

  // 3) Snapshot present, WAL deleted/empty -> state still restores from snapshot.
  fs.writeFileSync(walPath, '');
  const fromSnapOnly = new LedgerService({ walPath });
  assert.equal(fromSnapOnly.seq, expected.seq);
  assert.equal(fromSnapOnly.getAccount(k0.publicKeyHex).balance, balAfterCompact);

  // 4) Legacy WAL without sidecar (old format) loads unchanged.
  const legacyWal = `${walPath}.legacy`;
  fs.writeFileSync(legacyWal, fs.readFileSync(`${walPath}.bak`, 'utf8'));
  const legacy = new LedgerService({ walPath: legacyWal });
  assert.equal(legacy.seq, expected.seq);
  assert.equal(legacy.getAccount(k0.publicKeyHex).balance, balAfterCompact);
  assert.equal(legacy.events.length, expected.seq);
});

test('ChainBank WAL compaction is gated by chainBank.walCompaction and triggers in _sweep once over threshold', (t) => {
  const { bank, clock } = setupBank(t);
  const walPath = bank._testCfg.chainBank.walFile;
  const sizeBefore = fs.statSync(walPath).size;
  assert.ok(sizeBefore > 0);

  // Flag off by default: sweep never compacts.
  bank._sweep();
  assert.equal(fs.existsSync(`${walPath}.snapshot.json`), false);
  assert.equal(fs.statSync(walPath).size, sizeBefore);

  // Flag on with a low threshold: sweep compacts and truncates the WAL.
  const dir2 = makeTmpDir(t);
  const clock2 = makeClock(Date.UTC(2026, 11, 29, 9, 0, 0));
  const { identity, accounts: acc2 } = makeIdentities(dir2, clock2, 2);
  const bank2 = makeBank({ dir: dir2, clock: clock2, identity, configPatch: { walCompaction: true, walCompactionMinBytes: 1024 } });
  const k0 = chainKeyPair(130);
  bank2.bindKey({ playerId: acc2[0].playerId, playerSecret: acc2[0].playerSecret, chainPubkey: k0.publicKeyHex });
  // Grow the WAL past 1 KiB with real events.
  for (let i = 0; i < 6; i += 1) bank2.ledger.deposit(k0.publicKeyHex, 1n);
  const wal2 = bank2._testCfg.chainBank.walFile;
  const bigBefore = fs.statSync(wal2).size;
  assert.ok(bigBefore > 1024, `expected WAL > 1024 bytes, got ${bigBefore}`);
  const seqBefore = bank2.ledger.seq;
  bank2._sweep();
  assert.equal(fs.existsSync(`${wal2}.snapshot.json`), true);
  assert.equal(fs.statSync(wal2).size, 0);
  assert.equal(bank2.ledger.seq, seqBefore);
  assert.equal(bank2.ledger.events.length, 0);
  const reloadedLedger = new LedgerService({ walPath: wal2 });
  assert.equal(reloadedLedger.seq, seqBefore);
  const bank3 = new ChainBank({
    config: bank2._testCfg, ledger: reloadedLedger, treasuryKeyFile: bank2._testCfg.chainBank.treasuryKeyFile,
    now: () => clock2.t, identity,
  });
  assert.equal(bank3.accountView(acc2[0].playerId).bound, true);
  assert.ok(bank3.accountView(acc2[0].playerId).balance !== '0');
});