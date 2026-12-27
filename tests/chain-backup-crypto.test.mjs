import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LedgerService } from '../src/chain/ledger.js';
import {
  createLedgerBackup, verifyLedgerBackup, restoreLedgerBackup,
} from '../src/chain/ledger-backup.js';
import {
  encryptBackupText, decryptBackupObject, encryptBackupFile, decryptBackupFile,
  rekeyBackupFile, readBackupObject, isEncryptedBackupObject,
} from '../src/chain/backup-crypto.js';
import { ChainBank } from '../src/server/chain-bank.js';
import {
  makeClock, makeIdentities, makeBank, makeLadder, minerKeys, chainKeyPair, buildPartyChain, mockDeterministicRandom,
} from './chain-bank-helpers.mjs';
import { totalLedgerValueV4 } from './chain-ledger-party-helpers.mjs';
import { signFeeRecord } from '../src/chain/protocol.js';
import { signBytes } from '../src/chain/keys.js';
import { hexToBytes, bytesToHex } from '../src/chain/bytes.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CLI = path.join(REPO_ROOT, 'scripts', 'chain-ledger-backup.mjs');

function makeWal(dir) {
  const walPath = path.join(dir, 'ledger.wal.jsonl');
  const pub = '22'.repeat(32);
  const ledger = new LedgerService({ walPath });
  ledger.createAccount(pub, { balance: 5n });
  ledger.deposit(pub, 3n);
  ledger.addStake(pub, 2n);
  return { walPath, pub };
}

test('backup encryption envelope: AES-256-GCM round-trip, wrong passphrase and AAD tamper detection', () => {
  const text = JSON.stringify({ format: 'x', hello: 'world' });
  const env = encryptBackupText(text, 'correct horse battery staple', { kdfParams: { N: 1024 } });
  assert.equal(isEncryptedBackupObject(env), true);
  assert.equal(JSON.stringify(env).includes('world'), false, 'ciphertext must not leak plaintext');
  assert.equal(decryptBackupObject(env, 'correct horse battery staple'), text);
  assert.throws(() => decryptBackupObject(env, 'wrong'), (err) => err.code === 'DECRYPT_FAILED');

  const tamperedCipher = { ...env, ciphertext: Buffer.from(Buffer.from(env.ciphertext, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b))).toString('base64') };
  assert.throws(() => decryptBackupObject(tamperedCipher, 'correct horse battery staple'), (err) => err.code === 'DECRYPT_FAILED');

  const tamperedSalt = { ...env, kdf: { ...env.kdf, salt: '00'.repeat(16) } };
  assert.throws(() => decryptBackupObject(tamperedSalt, 'correct horse battery staple'), (err) => err.code === 'DECRYPT_FAILED');

  const tamperedTag = { ...env, tag: Buffer.alloc(16).toString('base64') };
  assert.throws(() => decryptBackupObject(tamperedTag, 'correct horse battery staple'), (err) => err.code === 'DECRYPT_FAILED');

  const fresh = encryptBackupText(text, 'correct horse battery staple', { kdfParams: { N: 1024 } });
  assert.notEqual(fresh.kdf.salt, env.kdf.salt, 'per-file random salt');
  assert.notEqual(fresh.iv, env.iv, 'fresh IV per encryption');
  assert.throws(() => decryptBackupObject({ ...env, kdf: { ...env.kdf, N: 3 } }, 'correct horse battery staple'), (err) => err.code === 'ENVELOPE_INVALID');
  assert.throws(() => decryptBackupObject({ ...env, version: 9 }, 'correct horse battery staple'), (err) => err.code === 'ENVELOPE_INVALID');
});

test('ledger backup encrypt / verify / restore / rekey (functions)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-backup-crypto-'));
  try {
    const { walPath, pub } = makeWal(dir);
    const encPath = path.join(dir, 'backup.enc.json');
    const created = createLedgerBackup({ walPath, outPath: encPath, passphrase: 'pass-one', createdAt: '2026-03-01T00:00:00.000Z' });
    assert.equal(created.encrypted, true);
    const envelope = JSON.parse(fs.readFileSync(encPath, 'utf8'));
    assert.equal(isEncryptedBackupObject(envelope), true);
    assert.equal(JSON.stringify(envelope).includes('walText'), false, 'manifest must be encrypted');
    assert.throws(() => verifyLedgerBackup(encPath), (err) => err.code === 'PASSPHRASE_REQUIRED');
    assert.throws(() => verifyLedgerBackup(encPath, { passphrase: 'bad' }), (err) => err.code === 'DECRYPT_FAILED');
    const verified = verifyLedgerBackup(encPath, { passphrase: 'pass-one' });
    assert.equal(verified.eventCount, 3);
    assert.equal(verified.seq, 3);

    const restoredWal = path.join(dir, 'restored.jsonl');
    const restored = restoreLedgerBackup({ backupPath: encPath, walPath: restoredWal, passphrase: 'pass-one' });
    assert.equal(restored.eventCount, 3);
    assert.equal(new LedgerService({ walPath: restoredWal }).getAccount(pub).balance, 6n);

    const enc2 = path.join(dir, 'backup.enc2.json');
    const rekeyed = rekeyBackupFile({ inPath: encPath, outPath: enc2, oldPassphrase: 'pass-one', newPassphrase: 'pass-two', kdfParams: { N: 1024 } });
    assert.equal(rekeyed.ok, true);
    assert.throws(() => verifyLedgerBackup(enc2, { passphrase: 'pass-one' }), (err) => err.code === 'DECRYPT_FAILED');
    assert.equal(verifyLedgerBackup(enc2, { passphrase: 'pass-two' }).walDigest, verified.walDigest);
    assert.notEqual(JSON.parse(fs.readFileSync(enc2, 'utf8')).kdf.salt, envelope.kdf.salt);

    const decPath = path.join(dir, 'backup.plain.json');
    decryptBackupFile({ inPath: enc2, outPath: decPath, passphrase: 'pass-two' });
    assert.equal(isEncryptedBackupObject(JSON.parse(fs.readFileSync(decPath, 'utf8'))), false);
    assert.equal(verifyLedgerBackup(decPath).eventCount, 3);

    assert.throws(() => rekeyBackupFile({ inPath: decPath, outPath: enc2, oldPassphrase: 'x', newPassphrase: 'y' }), (err) => err.code === 'NOT_ENCRYPTED');
    assert.throws(() => encryptBackupFile({ inPath: encPath, outPath: enc2, passphrase: 'x' }), (err) => err.code === 'ALREADY_ENCRYPTED');
    assert.throws(() => readBackupObject(encPath, ''), (err) => err.code === 'PASSPHRASE_REQUIRED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chain-ledger-backup CLI: --encrypt backup, verify/restore, rekey key rotation, decrypt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-backup-cli-enc-'));
  try {
    const { walPath, pub } = makeWal(dir);
    const passFile = path.join(dir, 'pass1.txt');
    const pass2File = path.join(dir, 'pass2.txt');
    fs.writeFileSync(passFile, 'cli-pass-one\n');
    fs.writeFileSync(pass2File, 'cli-pass-two\n');
    const encPath = path.join(dir, 'backup.enc.json');
    const run = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], {
      cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, P2P_BACKUP_PASSPHRASE: '', P2P_BACKUP_PASSPHRASE_OLD: '', P2P_BACKUP_PASSPHRASE_NEW: '', ...env },
    });

    const b = run(['backup', walPath, encPath, '--encrypt', `--passphrase-file=${passFile}`]);
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const bj = JSON.parse(b.stdout);
    assert.equal(bj.ok, true);
    assert.equal(bj.encrypted, true);
    assert.equal(isEncryptedBackupObject(JSON.parse(fs.readFileSync(encPath, 'utf8'))), true);

    const noPass = run(['verify', encPath]);
    assert.notEqual(noPass.status, 0);
    const wrong = run(['verify', encPath], { P2P_BACKUP_PASSPHRASE: 'wrong' });
    assert.equal(wrong.status, 1);
    assert.equal(JSON.parse(wrong.stdout).error, 'DECRYPT_FAILED');

    const v = run(['verify', encPath], { P2P_BACKUP_PASSPHRASE: 'cli-pass-one' });
    assert.equal(v.status, 0, v.stderr || v.stdout);
    const vj = JSON.parse(v.stdout);
    assert.equal(vj.ok, true);
    assert.equal(vj.eventCount, 3);
    assert.equal(vj.walText, undefined);

    const restoredWal = path.join(dir, 'restored.jsonl');
    const r = run(['restore', encPath, restoredWal], { P2P_BACKUP_PASSPHRASE: 'cli-pass-one' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(new LedgerService({ walPath: restoredWal }).getAccount(pub).balance, 6n);

    const enc2 = path.join(dir, 'backup.enc2.json');
    const rk = run(['rekey', encPath, enc2], { P2P_BACKUP_PASSPHRASE_OLD: 'cli-pass-one', P2P_BACKUP_PASSPHRASE_NEW: 'cli-pass-two' });
    assert.equal(rk.status, 0, rk.stderr || rk.stdout);
    assert.equal(JSON.parse(rk.stdout).ok, true);
    const v2old = run(['verify', enc2], { P2P_BACKUP_PASSPHRASE: 'cli-pass-one' });
    assert.equal(v2old.status, 1);
    const v2 = run(['verify', enc2], { P2P_BACKUP_PASSPHRASE: 'cli-pass-two' });
    assert.equal(v2.status, 0, v2.stderr || v2.stdout);
    assert.equal(JSON.parse(v2.stdout).walDigest, vj.walDigest);

    const decPath = path.join(dir, 'backup.plain.json');
    const dec = run(['decrypt', enc2, decPath, `--passphrase-file=${pass2File}`]);
    assert.equal(dec.status, 0, dec.stderr || dec.stdout);
    assert.equal(JSON.parse(fs.readFileSync(decPath, 'utf8')).walText.includes('"seq":1'), true);
    const vPlain = run(['verify', decPath]);
    assert.equal(vPlain.status, 0, vPlain.stderr || vPlain.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('ledger backup with all new Party/ChainBank WAL events: plain + encrypted + rekey + restore round-trip', (t) => {
  mockDeterministicRandom(t, 'bank-backup-party-wal-continue');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-bank-wal-backup-'));
  const passphrase = 'bank-backup-pass-one';
  try {
    const clock = makeClock(1_700_000_000_000);
    const { identity, accounts } = makeIdentities(dir, clock, 4);
    const ladder = makeLadder(dir, clock);
    const bank = makeBank({ dir, clock, identity, ladder, onRoomEvent: () => {} });
    const walPath = path.join(dir, 'chain-bank.wal.jsonl');
    const keys = [chainKeyPair(120), chainKeyPair(121), chainKeyPair(122)];
    for (let i = 0; i < 3; i += 1) {
      bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: keys[i].publicKeyHex });
    }
    // bank_transfer via daily faucet.
    const f = bank.claimDailyFaucet(accounts[1].playerId);
    assert.equal(f.duplicate, false);

    const mk = minerKeys(60);
    const signFeeHexFor = (ck, sid, pid, kind, amount, nonce) => bytesToHex(signFeeRecord({
      sessionId: hexToBytes(sid), pubkey: ck.publicKey, playerId: pid, kind, amount: BigInt(amount), nonce,
    }, (m) => signBytes(ck.privateKey, m)).bytes);

    const activateRoomSession = (roomId, peerBase, humanIdxs, minerSeedBase, botCount = 0) => {
      const peers = humanIdxs.map((idx, i) => ({ peerId: `${peerBase}-${i}`, playerId: accounts[idx].playerId, role: 'player', name: accounts[idx].name }));
      const hostPeerId = peers[0].peerId;
      const seatPlayerIds = [humanIdxs[0] >= 0 ? accounts[humanIdxs[0]].playerId : '', ...humanIdxs.slice(1).map((idx) => accounts[idx].playerId).sort()];
      const seatAccs = seatPlayerIds.map((pid) => accounts.find((a) => a.playerId === pid));
      const seatKeys = seatAccs.map((a) => keys[accounts.indexOf(a)]);
      const req = bank.createSessionRequest({
        roomId, onlinePeers: peers, hostPlayerId: seatPlayerIds[0], hostPeerId, seatPlayerIds, botCount,
        settings: { boardId: 'town', trophiesToWin: 1 }, profile: 'online',
      });
      const sid = req.sessionIdHex;
      const mks = minerKeys(minerSeedBase);
      for (const slot of req.minerSlots) bank.submitMinerKey({ sessionIdHex: sid, peerId: slot.ownerPeerId, minerId: slot.id, pubkeyHex: mks[slot.id].publicKeyHex });
      for (let pid = 0; pid < seatPlayerIds.length; pid += 1) {
        const fp = req.plan.feePlan[pid];
        const r = bank.submitFee({ sessionIdHex: sid, playerId: seatPlayerIds[pid], pid, feeRecordHex: signFeeHexFor(seatKeys[pid], sid, pid, fp.kind, fp.amount, fp.nonce) });
        if (pid === seatPlayerIds.length - 1) assert.equal(r.activated, true, `${roomId} session activated`);
      }
      return { sid, mks, hostPeerId, peers };
    };

    // Session A settles normally (produces party settle WAL event).
    const sa = activateRoomSession('room-bak-A', 'pA', [0, 1], 60, 0);
    const chainA = buildPartyChain({ session: bank.ledger.sessions.get(sa.sid), minerKeyPairs: sa.mks });
    const settleRes = bank.settleSessionWithReplay({
      sessionIdHex: sa.sid, endBlockHex: chainA.endBlockHex, rewards: chainA.rewards, blocks: chainA.blocks,
    });
    assert.equal(settleRes.duplicate, false);

    // Session B continues into a new active session (produces session_continue + second session_activate).
    const sb = activateRoomSession('room-bak-B', 'pB', [1, 2], 61, 0);
    const chainB = buildPartyChain({ session: bank.ledger.sessions.get(sb.sid), minerKeyPairs: sb.mks });
    assert.ok(chainB.blocks.length >= 10, `session B chain must exceed prefix length (got ${chainB.blocks.length})`);
    const upB = bank.submitBlocks({ sessionIdHex: sb.sid, blocks: chainB.blocks.slice(0, 10) });
    assert.equal(upB.accepted, 10);
    const prep = bank.continuePrepare({ sessionIdHex: sb.sid, onlinePeerIds: sb.peers.map((p) => p.peerId), requesterPeerId: sb.hostPeerId, hostPeerId: sb.hostPeerId });
    const nk = minerKeys(70);
    for (const slot of prep.minerSlots) bank.submitMinerKey({ sessionIdHex: sb.sid, peerId: slot.ownerPeerId, minerId: slot.id, pubkeyHex: nk[slot.id].publicKeyHex, phase: 'continue' });
    clock.advance(20000);
    const cont = bank.continueSession({ sessionIdHex: sb.sid, requesterPeerId: sb.hostPeerId, hostPeerId: sb.hostPeerId });
    const newSid = cont.sessionIdHex;
    assert.notEqual(newSid, sb.sid);

    // Also keep a second active session C (non-terminal escrow/pool liabilities present in backup).
    activateRoomSession('room-bak-C', 'pC', [0, 2], 62, 1);
    // Pending session cancelled via bank.cancelSession (session_cancel WAL event).
    const peersC2 = [{ peerId: 'pD-0', playerId: accounts[0].playerId, role: 'player', name: accounts[0].name }];
    const pendReq = bank.createSessionRequest({
      roomId: 'room-bak-C2', onlinePeers: peersC2, hostPlayerId: accounts[0].playerId, hostPeerId: 'pD-0',
      seatPlayerIds: [accounts[0].playerId], botCount: 1, settings: { trophiesToWin: 1 }, profile: 'online',
    });
    bank.cancelSession({ sessionIdHex: pendReq.sessionIdHex, requesterPeerId: 'pD-0', hostPeerId: 'pD-0', reason: 'test-cancel' });

    const eventTypes = new Set(bank.ledger.events.map((e) => e.type));
    for (const required of [
      'bank_meta_init', 'bank_account_bind', 'bank_transfer', 'session_request', 'session_miner_key',
      'session_fee_submit', 'session_activate', 'settle', 'session_continue', 'session_cancel',
    ]) {
      assert.ok(eventTypes.has(required), `WAL fixture must contain event type ${required} (has: ${[...eventTypes].join(',')})`);
    }

    const assertEquivalent = (restored) => {
      const orig = bank.ledger;
      assert.equal(restored.events.length, orig.events.length, 'replayed event count identical');
      assert.equal(restored.bankFunderPubkey, orig.bankFunderPubkey);
      assert.equal(restored.ledgerPubkey, orig.ledgerPubkey);
      assert.equal(BigInt(restored.feesCollectedTotal), BigInt(orig.feesCollectedTotal));
      assert.equal(BigInt(restored.slashedTotal), BigInt(orig.slashedTotal));
      assert.equal(restored.accounts.size, orig.accounts.size);
      for (const [pk, a] of orig.accounts) {
        const b = restored.accounts.get(pk);
        assert.ok(b, `restored account ${pk} exists`);
        assert.equal(b.balance, a.balance, 'account balance identical');
        assert.equal(b.staked, a.staked, 'account staked identical');
        assert.equal(b.reputation, a.reputation, 'account reputation identical');
      }
      assert.equal(restored.accountBindings.size, orig.accountBindings.size);
      for (const [pid, pk] of orig.accountBindings) assert.equal(restored.accountBindings.get(pid), pk, `binding ${pid} identical`);
      assert.equal(restored.sessions.size, orig.sessions.size);
      for (const sid of orig.sessions.keys()) {
        assert.deepEqual(restored.getSession(sid), orig.getSession(sid), `session view ${sid} identical after restore`);
      }
      assert.equal(restored.settlements.size, orig.settlements.size);
      for (const [k, v] of orig.settlements) assert.deepEqual(restored.settlements.get(k), v);
      assert.equal(totalLedgerValueV4(restored), totalLedgerValueV4(orig), 'total ledger value conserved across backup restore');
    };

    // 1) Plain manifest backup / verify / restore / WAL replay.
    const plainBackup = path.join(dir, 'plain-backup.json');
    const createdPlain = createLedgerBackup({ walPath, outPath: plainBackup, createdAt: '2026-12-27T00:00:00.000Z' });
    assert.equal(createdPlain.encrypted, false);
    assert.equal(verifyLedgerBackup(plainBackup).ok, true);
    const restoredPlainWal = path.join(dir, 'restored-plain.wal.jsonl');
    restoreLedgerBackup({ backupPath: plainBackup, walPath: restoredPlainWal });
    assertEquivalent(new LedgerService({ walPath: restoredPlainWal }));

    // 2) Encrypted backup -> verify -> rekey -> verify -> restore -> WAL replay.
    const encBackup = path.join(dir, 'enc-backup.json');
    createLedgerBackup({ walPath, outPath: encBackup, passphrase, createdAt: '2026-12-27T00:00:00.000Z' });
    assert.throws(() => verifyLedgerBackup(encBackup, { passphrase: 'wrong-pass' }), (e) => e.code === 'DECRYPT_FAILED');
    assert.equal(verifyLedgerBackup(encBackup, { passphrase }).ok, true);
    const rekeyedBackup = path.join(dir, 'rekeyed-backup.json');
    rekeyBackupFile({ inPath: encBackup, outPath: rekeyedBackup, oldPassphrase: passphrase, newPassphrase: 'bank-backup-pass-two', kdfParams: { N: 1024 } });
    const restoredEncWal = path.join(dir, 'restored-enc.wal.jsonl');
    restoreLedgerBackup({ backupPath: rekeyedBackup, walPath: restoredEncWal, passphrase: 'bank-backup-pass-two' });
    const restoredLedger = new LedgerService({ walPath: restoredEncWal });
    assertEquivalent(restoredLedger);

    // Restored ChainBank on top of restored WAL is operational (active room lookup and session views).
    const restoredBank = new ChainBank({
      config: bank._testCfg, ledger: restoredLedger, walPath: restoredEncWal,
      treasuryKeyFile: bank._testCfg.chainBank.treasuryKeyFile, now: () => clock.t, identity, ladder,
    });
    assert.equal(restoredBank.activeSessionForRoom('room-bak-B').session.sessionIdHex, newSid);
    assert.equal(restoredBank.getSessionJson(newSid).session.status, 'active');
    restoredBank.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
