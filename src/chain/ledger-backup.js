/**
 * Ledger WAL backup / verify / restore (§14.3 minimum-viable deployment: single instance +
 * JSONL WAL + daily backup). A backup is a self-contained JSON manifest carrying the exact
 * WAL text, its BLAKE3 digest and event metadata; verification re-hashes the WAL, checks the
 * JSONL sequence, and fully replays it through LedgerService so corrupt events are rejected.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { blake3 } from './blake3.js';
import { bytesToHex, utf8 } from './bytes.js';
import { LedgerService } from './ledger.js';
import { encryptBackupText, readBackupObject } from './backup-crypto.js';

export const BACKUP_FORMAT = 'pummel-chain.ledger-backup';
export const BACKUP_VERSION = 1;

export class LedgerBackupError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function walDigestHex(walText) {
  return bytesToHex(blake3(utf8(walText)));
}

/** Validate JSONL sequence/JSON syntax and fully replay through LedgerService. */
export function inspectWalText(walText) {
  if (typeof walText !== 'string') throw new LedgerBackupError('WAL_INVALID', 'wal text must be a string');
  const lines = walText.split('\n').filter((l) => l.trim().length > 0);
  let expectedSeq = 1;
  for (let i = 0; i < lines.length; i += 1) {
    let ev;
    try { ev = JSON.parse(lines[i]); } catch (err) {
      throw new LedgerBackupError('WAL_INVALID', `line ${i + 1}: invalid JSON: ${err.message}`);
    }
    if (!ev || ev.seq !== expectedSeq) {
      throw new LedgerBackupError('WAL_INVALID', `line ${i + 1}: expected seq ${expectedSeq}, got ${ev && ev.seq}`);
    }
    expectedSeq += 1;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ledger-inspect-'));
  try {
    const tmpWal = path.join(dir, 'wal.jsonl');
    fs.writeFileSync(tmpWal, walText);
    const ledger = new LedgerService({ walPath: tmpWal });
    return {
      eventCount: ledger.events.length,
      seq: ledger.seq,
      stats: {
        accounts: ledger.accounts.size,
        sessions: ledger.sessions.size,
        settlements: ledger.settlements.size,
        feesCollectedTotal: ledger.feesCollectedTotal.toString(),
        slashedTotal: ledger.slashedTotal.toString(),
        ledgerPubkey: ledger.ledgerKey.publicKeyHex,
      },
    };
  } catch (err) {
    if (err instanceof LedgerBackupError) throw err;
    throw new LedgerBackupError('WAL_INVALID', `replay failed: ${err.message}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Create a self-contained backup manifest from a WAL file. */
export function createLedgerBackup({ walPath, outPath, createdAt = null, passphrase = null } = {}) {
  if (!walPath || !outPath) throw new LedgerBackupError('BAD_ARGS', 'walPath and outPath are required');
  let walText;
  try { walText = fs.readFileSync(walPath, 'utf8'); } catch (err) {
    throw new LedgerBackupError('NO_WAL', `cannot read WAL ${walPath}: ${err.message}`);
  }
  const meta = inspectWalText(walText);
  const digest = walDigestHex(walText);
  const backup = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: createdAt || new Date().toISOString(),
    digestAlgo: 'blake3',
    walDigest: digest,
    walBytes: Buffer.byteLength(walText, 'utf8'),
    eventCount: meta.eventCount,
    seq: meta.seq,
    stats: meta.stats,
    walText,
  };
  const plaintext = JSON.stringify(backup, null, 2);
  let payload = plaintext;
  let encrypted = false;
  if (passphrase) {
    payload = JSON.stringify(encryptBackupText(plaintext, passphrase, { createdAt: backup.createdAt }), null, 2) + '\n';
    encrypted = true;
  }
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, payload);
  return {
    ok: true, outPath: path.resolve(outPath), walDigest: digest, encrypted,
    walBytes: backup.walBytes, eventCount: backup.eventCount, seq: backup.seq,
  };
}

/** Load and fully validate a backup manifest (transparently decrypting when requested). */
export function verifyLedgerBackup(backupPath, { passphrase = null } = {}) {
  let backup;
  try { ({ obj: backup } = readBackupObject(backupPath, passphrase)); } catch (err) {
    if (err && err.code) throw new LedgerBackupError(err.code, err.message);
    throw new LedgerBackupError('BACKUP_INVALID', `cannot read backup ${backupPath}: ${err.message}`);
  }
  if (!backup || backup.format !== BACKUP_FORMAT) throw new LedgerBackupError('BACKUP_INVALID', 'unknown backup format');
  if (backup.version !== BACKUP_VERSION) throw new LedgerBackupError('BACKUP_INVALID', `unsupported backup version ${backup.version}`);
  if (typeof backup.walText !== 'string') throw new LedgerBackupError('BACKUP_INVALID', 'walText missing');
  const actualDigest = walDigestHex(backup.walText);
  if (backup.digestAlgo !== 'blake3' || actualDigest !== backup.walDigest) {
    throw new LedgerBackupError('BACKUP_DIGEST_MISMATCH', 'WAL digest does not match manifest');
  }
  const meta = inspectWalText(backup.walText);
  if (backup.eventCount !== meta.eventCount || backup.seq !== meta.seq) {
    throw new LedgerBackupError('BACKUP_META_MISMATCH', 'backup event metadata does not match replayed WAL');
  }
  if (backup.walBytes !== Buffer.byteLength(backup.walText, 'utf8')) {
    throw new LedgerBackupError('BACKUP_META_MISMATCH', 'backup walBytes does not match WAL byte length');
  }
  for (const key of ['accounts', 'sessions', 'settlements', 'feesCollectedTotal', 'slashedTotal', 'ledgerPubkey']) {
    if (!backup.stats || backup.stats[key] !== meta.stats[key]) {
      throw new LedgerBackupError('BACKUP_META_MISMATCH', `backup stats.${key} does not match replayed WAL`);
    }
  }
  return {
    ok: true, format: backup.format, version: backup.version, createdAt: backup.createdAt || null,
    walDigest: actualDigest, walBytes: backup.walBytes, eventCount: meta.eventCount, seq: meta.seq,
    stats: meta.stats, walText: backup.walText,
  };
}

/** Verify a backup and restore its WAL text to `walPath` (refuses to overwrite unless forced). */
export function restoreLedgerBackup({ backupPath, walPath, overwrite = false, passphrase = null } = {}) {
  if (!backupPath || !walPath) throw new LedgerBackupError('BAD_ARGS', 'backupPath and walPath are required');
  const verified = verifyLedgerBackup(backupPath, { passphrase });
  if (fs.existsSync(walPath) && !overwrite) {
    throw new LedgerBackupError('WAL_EXISTS', `refusing to overwrite existing ${walPath} (pass --force)`);
  }
  fs.mkdirSync(path.dirname(path.resolve(walPath)), { recursive: true });
  fs.writeFileSync(walPath, verified.walText);
  return {
    ok: true, walPath: path.resolve(walPath), walDigest: verified.walDigest,
    eventCount: verified.eventCount, seq: verified.seq, walBytes: verified.walBytes,
  };
}