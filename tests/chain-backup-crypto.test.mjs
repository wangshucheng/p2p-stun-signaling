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