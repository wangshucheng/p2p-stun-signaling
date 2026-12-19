/**
 * Optional encryption-at-rest for ledger/Raft backup manifests (Node-only, zero dependencies).
 *
 * Envelope format wraps any JSON backup object inside AES-256-GCM ciphertext. The key is
 * derived from a passphrase with scrypt (random 16-byte salt per file, fresh 12-byte IV per
 * encryption). Header fields are bound as AAD, so swapping the salt/IV/KDF parameters breaks
 * authentication. Plaintext v1 backups remain readable; `rekey` re-encrypts under a new
 * passphrase without touching the inner manifest. Passphrases are supplied through files or
 * environment variables by the CLI, never on argv.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ENCRYPTED_BACKUP_FORMAT = 'pummel-chain.encrypted-backup';
export const ENCRYPTED_BACKUP_VERSION = 1;

const DEFAULT_SCRYPT_N = 32768;
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 1;
const MAX_SCRYPT_N = 1 << 20;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class BackupCryptoError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function requirePassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new BackupCryptoError('PASSPHRASE_REQUIRED', 'a non-empty passphrase is required');
  }
}

function deriveKey(passphrase, kdf) {
  const salt = Buffer.from(kdf.salt, 'hex');
  return crypto.scryptSync(Buffer.from(passphrase, 'utf8'), salt, KEY_BYTES, {
    N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024,
  });
}

function aadFor(header) {
  return Buffer.from(JSON.stringify({
    format: header.format,
    version: header.version,
    cipher: header.cipher,
    kdf: header.kdf,
    iv: header.iv,
  }), 'utf8');
}

function validateKdf(kdf) {
  if (!kdf || typeof kdf !== 'object' || kdf.name !== 'scrypt') {
    throw new BackupCryptoError('ENVELOPE_INVALID', 'unsupported or missing kdf');
  }
  const { N, r, p, salt } = kdf;
  if (!Number.isInteger(N) || N < 1024 || N > MAX_SCRYPT_N || (N & (N - 1)) !== 0
    || !Number.isInteger(r) || r < 1 || r > 32
    || !Number.isInteger(p) || p < 1 || p > 16
    || typeof salt !== 'string' || !/^[0-9a-f]{32}$/.test(salt)) {
    throw new BackupCryptoError('ENVELOPE_INVALID', 'invalid scrypt parameters or salt');
  }
  return kdf;
}

export function isEncryptedBackupObject(obj) {
  return !!obj && typeof obj === 'object' && obj.format === ENCRYPTED_BACKUP_FORMAT;
}

/** Parse a file and report whether it is an encrypted envelope (without decrypting). */
export function detectEncryptedBackupFile(filePath) {
  try {
    const obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return isEncryptedBackupObject(obj);
  } catch {
    return false;
  }
}

/** Encrypt a JSON text payload into an envelope object. */
export function encryptBackupText(plaintextText, passphrase, { createdAt = null, kdfParams = {} } = {}) {
  requirePassphrase(passphrase);
  if (typeof plaintextText !== 'string' || plaintextText.length === 0) {
    throw new BackupCryptoError('PLAINTEXT_INVALID', 'plaintext must be a non-empty string');
  }
  const N = kdfParams.N ?? DEFAULT_SCRYPT_N;
  const r = kdfParams.r ?? DEFAULT_SCRYPT_R;
  const p = kdfParams.p ?? DEFAULT_SCRYPT_P;
  const salt = crypto.randomBytes(SALT_BYTES).toString('hex');
  const kdf = validateKdf({ name: 'scrypt', N, r, p, salt });
  const iv = crypto.randomBytes(IV_BYTES);
  const key = deriveKey(passphrase, kdf);
  const header = {
    format: ENCRYPTED_BACKUP_FORMAT,
    version: ENCRYPTED_BACKUP_VERSION,
    cipher: 'aes-256-gcm',
    kdf,
    iv: iv.toString('base64'),
  };
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadFor(header));
  const ciphertext = Buffer.concat([cipher.update(plaintextText, 'utf8'), cipher.final()]);
  return {
    ...header,
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    createdAt: createdAt || new Date().toISOString(),
  };
}

/** Decrypt an envelope object back to plaintext text, authenticating header + ciphertext. */
export function decryptBackupObject(envelope, passphrase) {
  requirePassphrase(passphrase);
  if (!isEncryptedBackupObject(envelope)) {
    throw new BackupCryptoError('NOT_ENCRYPTED', 'not an encrypted backup envelope');
  }
  if (envelope.version !== ENCRYPTED_BACKUP_VERSION) {
    throw new BackupCryptoError('ENVELOPE_INVALID', `unsupported encrypted backup version ${envelope.version}`);
  }
  if (envelope.cipher !== 'aes-256-gcm') {
    throw new BackupCryptoError('ENVELOPE_INVALID', 'unsupported cipher');
  }
  const kdf = validateKdf(envelope.kdf);
  if (typeof envelope.iv !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(envelope.iv)) {
    throw new BackupCryptoError('ENVELOPE_INVALID', 'invalid iv');
  }
  const iv = Buffer.from(envelope.iv, 'base64');
  if (iv.length !== IV_BYTES) throw new BackupCryptoError('ENVELOPE_INVALID', 'iv must be 12 bytes');
  if (typeof envelope.tag !== 'string' || typeof envelope.ciphertext !== 'string') {
    throw new BackupCryptoError('ENVELOPE_INVALID', 'tag/ciphertext missing');
  }
  const tag = Buffer.from(envelope.tag, 'base64');
  if (tag.length !== TAG_BYTES) throw new BackupCryptoError('ENVELOPE_INVALID', 'tag must be 16 bytes');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  const key = deriveKey(passphrase, kdf);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aadFor(envelope));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    throw new BackupCryptoError('DECRYPT_FAILED', 'wrong passphrase or tampered backup');
  }
}

/** Read a backup file, transparently decrypting an encrypted envelope when needed. */
export function readBackupObject(backupPath, passphrase = null) {
  let raw;
  try { raw = fs.readFileSync(backupPath, 'utf8'); } catch (err) {
    throw new BackupCryptoError('BACKUP_INVALID', `cannot read backup ${backupPath}: ${err.message}`);
  }
  let obj;
  try { obj = JSON.parse(raw); } catch (err) {
    throw new BackupCryptoError('BACKUP_INVALID', `invalid JSON in ${backupPath}: ${err.message}`);
  }
  if (!isEncryptedBackupObject(obj)) return { obj, encrypted: false };
  if (!passphrase) {
    throw new BackupCryptoError('PASSPHRASE_REQUIRED', 'backup is encrypted; supply --passphrase-file or --passphrase-env');
  }
  const plaintext = decryptBackupObject(obj, passphrase);
  let inner;
  try { inner = JSON.parse(plaintext); } catch (err) {
    throw new BackupCryptoError('BACKUP_INVALID', `decrypted payload is not valid JSON: ${err.message}`);
  }
  return { obj: inner, encrypted: true };
}

function writeFileAtomic(filePath, content) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, resolved);
  return resolved;
}

/** Encrypt an existing plaintext backup file (fails if already an envelope). */
export function encryptBackupFile({ inPath, outPath, passphrase, kdfParams = {} } = {}) {
  if (!inPath || !outPath) throw new BackupCryptoError('BAD_ARGS', 'inPath and outPath are required');
  let raw;
  try { raw = fs.readFileSync(inPath, 'utf8'); } catch (err) {
    throw new BackupCryptoError('BACKUP_INVALID', `cannot read backup ${inPath}: ${err.message}`);
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) {
    throw new BackupCryptoError('BACKUP_INVALID', `invalid JSON in ${inPath}: ${err.message}`);
  }
  if (isEncryptedBackupObject(parsed)) throw new BackupCryptoError('ALREADY_ENCRYPTED', 'backup is already encrypted');
  const envelope = encryptBackupText(raw, passphrase, { createdAt: parsed.createdAt || null, kdfParams });
  const resolved = writeFileAtomic(outPath, JSON.stringify(envelope, null, 2) + '\n');
  return {
    ok: true, outPath: resolved, format: ENCRYPTED_BACKUP_FORMAT, version: ENCRYPTED_BACKUP_VERSION,
    cipher: 'aes-256-gcm', kdf: envelope.kdf.name, ciphertextBytes: Buffer.from(envelope.ciphertext, 'base64').length,
  };
}

/** Decrypt an encrypted backup file to a plaintext backup JSON file. */
export function decryptBackupFile({ inPath, outPath, passphrase } = {}) {
  if (!inPath || !outPath) throw new BackupCryptoError('BAD_ARGS', 'inPath and outPath are required');
  const { obj, encrypted } = readBackupObject(inPath, passphrase);
  if (!encrypted) throw new BackupCryptoError('NOT_ENCRYPTED', 'backup is not encrypted');
  const resolved = writeFileAtomic(outPath, JSON.stringify(obj, null, 2) + '\n');
  return { ok: true, outPath: resolved, format: obj.format || null };
}

/** Re-encrypt an encrypted backup under a new passphrase (atomic output, verified roundtrip). */
export function rekeyBackupFile({ inPath, outPath, oldPassphrase, newPassphrase, kdfParams = {} } = {}) {
  if (!inPath || !outPath) throw new BackupCryptoError('BAD_ARGS', 'inPath and outPath are required');
  requirePassphrase(oldPassphrase);
  requirePassphrase(newPassphrase);
  const { obj, encrypted } = readBackupObject(inPath, oldPassphrase);
  if (!encrypted) throw new BackupCryptoError('NOT_ENCRYPTED', 'rekey requires an encrypted backup');
  const plaintext = JSON.stringify(obj);
  const envelope = encryptBackupText(plaintext, newPassphrase, { createdAt: obj.createdAt || null, kdfParams });
  const decoded = decryptBackupObject(envelope, newPassphrase);
  if (decoded !== plaintext) throw new BackupCryptoError('REKEY_VERIFY_FAILED', 'roundtrip verification failed');
  const resolved = writeFileAtomic(outPath, JSON.stringify(envelope, null, 2) + '\n');
  return {
    ok: true, outPath: resolved, format: ENCRYPTED_BACKUP_FORMAT, innerFormat: obj.format || null,
    kdf: envelope.kdf.name, rotatedAt: new Date().toISOString(),
  };
}