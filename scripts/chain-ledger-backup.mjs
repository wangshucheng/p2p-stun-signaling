#!/usr/bin/env node
/**
 * Ledger backup / verify / restore CLI.
 *
 * Single-instance WAL:
 *   node scripts/chain-ledger-backup.mjs backup <wal.jsonl> <backup.json> [--at=<iso>]
 *   node scripts/chain-ledger-backup.mjs verify <backup.json>
 *   node scripts/chain-ledger-backup.mjs restore <backup.json> <wal.jsonl> [--force]
 *
 * Raft snapshot backup (triggers a snapshot on the leader and downloads a portable manifest):
 *   node scripts/chain-ledger-backup.mjs raft-backup <http://node|https://node> <backup.json> [--token=<admin>] [--peers=id=url,...] [--at=<iso>] [--tls-ca=<pem>] [--tls-cert=<pem>] [--tls-key=<pem>] [--tls-servername=<name>]
 *   node scripts/chain-ledger-backup.mjs verify <raft-backup.json> [--seed=<64hex>]
 *   node scripts/chain-ledger-backup.mjs restore <raft-backup.json> <wal.jsonl> [--force] [--seed=<64hex>]
 *
 * TLS client options can also come from P2P_LEDGER_TLS_CA/CERT/KEY/SERVERNAME and
 * P2P_LEDGER_TLS_REJECT_UNAUTHORIZED (default true); --tls-cert/--tls-key must be
 * provided together and https URLs are required when TLS options are supplied.
 * `verify` and `restore` auto-detect WAL vs Raft snapshot backup format; `raft-verify` /
 * `raft-restore` are explicit aliases. `backup --raft=<url> <out>` also works.
 *
 * Encryption at rest (AES-256-GCM + scrypt, optional):
 *   backup|raft-backup ... --encrypt            (passphrase via P2P_BACKUP_PASSPHRASE)
 *   encrypt <backup.json> <encrypted.json>      (plaintext manifest -> envelope)
 *   decrypt <encrypted.json> <backup.json>
 *   rekey <encrypted.json> <new.enc.json>       (KEY ROTATION; needs OLD + NEW passphrases)
 * Passphrases come from --passphrase-file=, --passphrase-env=<VAR> (default
 * P2P_BACKUP_PASSPHRASE; rekey uses --old-passphrase-* / --new-passphrase-* and env
 * P2P_BACKUP_PASSPHRASE_OLD / P2P_BACKUP_PASSPHRASE_NEW). Never pass secrets on argv.
 * `verify` / `restore` transparently decrypt envelopes; plaintext v1 backups still work.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  createLedgerBackup, verifyLedgerBackup, restoreLedgerBackup,
} from '../src/chain/ledger-backup.js';
import {
  RAFT_BACKUP_FORMAT, verifyRaftSnapshotBackup, restoreRaftSnapshotBackup,
} from '../src/chain/raft-backup.js';
import { createLedgerHttpClient, normalizeHttpBaseUrl } from '../src/chain/ledger-http-client.js';
import { hexToBytes } from '../src/chain/bytes.js';
import {
  encryptBackupText, encryptBackupFile, decryptBackupFile, rekeyBackupFile,
  readBackupObject, detectEncryptedBackupFile,
} from '../src/chain/backup-crypto.js';

function fail(err, exitCode = 1) {
  const out = { ok: false, error: err && err.code ? err.code : 'ERROR', message: String(err && err.message ? err.message : err) };
  console.log(JSON.stringify(out, null, 2));
  process.exit(exitCode);
}

function badArgs(message) {
  const err = new Error(message);
  err.code = 'BAD_ARGS';
  return err;
}

const args = process.argv.slice(2);
const cmd = args[0];
const positional = args.slice(1).filter((a) => !a.startsWith('--'));
const flags = args.filter((a) => a.startsWith('--'));
const flagValue = (name) => {
  const hit = flags.find((f) => f.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

function parseSeedFlag() {
  const raw = flagValue('seed');
  if (!raw) return null;
  const bytes = hexToBytes(raw);
  if (bytes.length !== 32) throw badArgs('--seed must be 32-byte hex');
  return bytes;
}

function parsePeerMapFlag() {
  const raw = flagValue('peers');
  if (!raw) return {};
  const map = {};
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const eq = entry.indexOf('=');
    if (eq < 1 || eq === entry.length - 1) throw badArgs('--peers must be id=url,id=url');
    const id = entry.slice(0, eq).trim();
    const url = entry.slice(eq + 1).trim();
    map[id] = normalizeHttpBaseUrl(url);
  }
  return map;
}

function readTlsFile(filePath, label) {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    throw badArgs(`--${label} cannot be read: ${err && err.message ? err.message : err}`);
  }
}

function parseTlsFlags() {
  const caPath = flagValue('tls-ca') || process.env.P2P_LEDGER_TLS_CA || null;
  const certPath = flagValue('tls-cert') || process.env.P2P_LEDGER_TLS_CERT || null;
  const keyPath = flagValue('tls-key') || process.env.P2P_LEDGER_TLS_KEY || null;
  const servername = flagValue('tls-servername') || process.env.P2P_LEDGER_TLS_SERVERNAME || null;
  const rejectRaw = flagValue('tls-reject-unauthorized') ?? process.env.P2P_LEDGER_TLS_REJECT_UNAUTHORIZED;
  const anyTls = caPath || certPath || keyPath || servername || (rejectRaw !== null && rejectRaw !== undefined && rejectRaw !== '');
  if (!anyTls) return null;
  if (Boolean(certPath) !== Boolean(keyPath)) throw badArgs('--tls-cert and --tls-key must be provided together');
  const tls = { rejectUnauthorized: true };
  if (caPath) tls.ca = readTlsFile(caPath, 'tls-ca');
  if (certPath) {
    tls.cert = readTlsFile(certPath, 'tls-cert');
    tls.key = readTlsFile(keyPath, 'tls-key');
  }
  if (servername) tls.servername = servername;
  if (rejectRaw !== null && rejectRaw !== undefined && rejectRaw !== '') {
    const v = String(rejectRaw).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) tls.rejectUnauthorized = true;
    else if (['0', 'false', 'no', 'off'].includes(v)) tls.rejectUnauthorized = false;
    else throw badArgs('--tls-reject-unauthorized must be boolean-like');
  }
  return tls;
}

function passphraseFromFlags(prefix, defaultEnv) {
  const fileFlag = prefix ? `${prefix}-passphrase-file` : 'passphrase-file';
  const envFlag = prefix ? `${prefix}-passphrase-env` : 'passphrase-env';
  const filePath = flagValue(fileFlag);
  if (filePath) {
    try {
      return fs.readFileSync(filePath, 'utf8').replace(/\r?\n$/, '');
    } catch (err) {
      throw badArgs(`--${fileFlag} cannot be read: ${err && err.message ? err.message : err}`);
    }
  }
  const envName = flagValue(envFlag) || defaultEnv;
  if (envName) {
    const v = process.env[envName];
    if (v !== undefined && v !== '') return v;
  }
  return null;
}

function requirePassphrase(prefix, defaultEnv, label = 'passphrase') {
  const p = passphraseFromFlags(prefix, defaultEnv);
  if (!p) {
    throw badArgs(`${label} required: supply --${prefix ? prefix + '-' : ''}passphrase-file=... or set environment variable ${defaultEnv}`);
  }
  return p;
}

function detectFormat(backupPath, passphrase = null) {
  try {
    if (detectEncryptedBackupFile(backupPath)) {
      const { obj } = readBackupObject(backupPath, passphrase);
      return obj && obj.format === RAFT_BACKUP_FORMAT ? 'raft' : 'wal';
    }
    const obj = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    return obj && obj.format === RAFT_BACKUP_FORMAT ? 'raft' : 'wal';
  } catch (err) {
    if (err && err.code === 'PASSPHRASE_REQUIRED') throw err;
    return 'wal';
  }
}

async function runRaftBackup({ url, outPath, at, token, peers, tls, passphrase = null }) {
  if (!url || !outPath) throw badArgs('raft backup requires <url> and <out>');
  const client = createLedgerHttpClient({
    baseUrl: url,
    peerUrls: peers,
    adminToken: token || process.env.P2P_LEDGER_ADMIN_TOKEN || '',
    maxRedirects: 3,
    tls,
    retries: 1,
    retryDelayMs: 100,
  });
  const resp = await client.post('/raft/backup', { json: { createdAt: at || undefined } });
  if (resp.status !== 200 || !resp.json || !resp.json.ok || !resp.json.backup) {
    const code = (resp.json && resp.json.error && resp.json.error.code) || `HTTP_${resp.status}`;
    const message = (resp.json && resp.json.error && resp.json.error.message) || `raft backup failed with HTTP ${resp.status}`;
    const err = new Error(message);
    err.code = code;
    throw err;
  }
  const backup = resp.json.backup;
  const resolvedOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const plaintext = JSON.stringify(backup, null, 2);
  const payload = passphrase
    ? JSON.stringify(encryptBackupText(plaintext, passphrase, { createdAt: backup.createdAt || null }), null, 2) + '\n'
    : plaintext;
  fs.writeFileSync(resolvedOut, payload);
  return {
    ok: true,
    outPath: resolvedOut,
    format: backup.format,
    encrypted: Boolean(passphrase),
    replicaId: backup.replicaId,
    digest: backup.digest,
    lastIncludedIndex: backup.lastIncludedIndex,
    lastIncludedTerm: backup.lastIncludedTerm,
    seq: backup.seq,
    eventCount: backup.eventCount,
    logEntries: backup.logEntries,
    committedLogEntries: backup.committedLogEntries,
    redirects: resp.redirects,
    attempts: resp.attempts,
    leaderId: resp.leaderId || null,
  };
}

async function main() {
  const wantsEncrypt = flags.includes('--encrypt');
  const encryptPassphrase = wantsEncrypt
    ? requirePassphrase('', 'P2P_BACKUP_PASSPHRASE', 'encryption passphrase') : null;
  if ((cmd === 'backup' && flagValue('raft')) || cmd === 'raft-backup') {
    const isShortcut = cmd === 'backup';
    const hasUrlFlag = flagValue('url');
    const url = isShortcut ? flagValue('raft') : (hasUrlFlag || positional[0]);
    const outPath = isShortcut ? positional[0] : (hasUrlFlag ? positional[0] : positional[1]);
    const res = await runRaftBackup({
      url, outPath, at: flagValue('at'), token: flagValue('token'), peers: parsePeerMapFlag(),
      tls: parseTlsFlags(), passphrase: encryptPassphrase,
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'backup' && positional.length >= 2) {
    const outPath = positional[1];
    const res = createLedgerBackup({
      walPath: positional[0], outPath, createdAt: flagValue('at'), passphrase: encryptPassphrase,
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'encrypt' && positional.length >= 2) {
    const passphrase = requirePassphrase('', 'P2P_BACKUP_PASSPHRASE', 'encryption passphrase');
    console.log(JSON.stringify(encryptBackupFile({ inPath: positional[0], outPath: positional[1], passphrase }), null, 2));
  } else if (cmd === 'decrypt' && positional.length >= 2) {
    const passphrase = requirePassphrase('', 'P2P_BACKUP_PASSPHRASE', 'decryption passphrase');
    console.log(JSON.stringify(decryptBackupFile({ inPath: positional[0], outPath: positional[1], passphrase }), null, 2));
  } else if ((cmd === 'rekey' || cmd === 'rotate-key') && positional.length >= 2) {
    const oldPassphrase = passphraseFromFlags('old', 'P2P_BACKUP_PASSPHRASE_OLD')
      || passphraseFromFlags('', 'P2P_BACKUP_PASSPHRASE');
    if (!oldPassphrase) throw badArgs('old passphrase required: --old-passphrase-file=... or P2P_BACKUP_PASSPHRASE_OLD');
    const newPassphrase = requirePassphrase('new', 'P2P_BACKUP_PASSPHRASE_NEW', 'new passphrase');
    const res = rekeyBackupFile({ inPath: positional[0], outPath: positional[1], oldPassphrase, newPassphrase });
    console.log(JSON.stringify(res, null, 2));
  } else if ((cmd === 'verify' || cmd === 'raft-verify') && positional.length >= 1) {
    const backupPath = positional[0];
    const passphrase = detectEncryptedBackupFile(backupPath)
      ? requirePassphrase('', 'P2P_BACKUP_PASSPHRASE', 'decryption passphrase') : null;
    const fmt = detectFormat(backupPath, passphrase);
    if (fmt === 'raft') {
      const summary = verifyRaftSnapshotBackup(backupPath, { ledgerSeed: parseSeedFlag(), passphrase });
      console.log(JSON.stringify(summary, null, 2));
    } else {
      if (cmd === 'raft-verify') throw badArgs('backup is not a Raft snapshot backup');
      const { walText, ...summary } = verifyLedgerBackup(backupPath, { passphrase });
      void walText;
      console.log(JSON.stringify(summary, null, 2));
    }
  } else if ((cmd === 'restore' || cmd === 'raft-restore') && positional.length >= 2) {
    const [backupPath, walPath] = positional;
    const overwrite = flags.includes('--force');
    const passphrase = detectEncryptedBackupFile(backupPath)
      ? requirePassphrase('', 'P2P_BACKUP_PASSPHRASE', 'decryption passphrase') : null;
    const fmt = detectFormat(backupPath, passphrase);
    if (fmt === 'raft') {
      const res = restoreRaftSnapshotBackup({
        backupPath, walPath, overwrite, ledgerSeed: parseSeedFlag(), passphrase,
      });
      console.log(JSON.stringify(res, null, 2));
    } else {
      if (cmd === 'raft-restore') throw badArgs('backup is not a Raft snapshot backup');
      const res = restoreLedgerBackup({ backupPath, walPath, overwrite, passphrase });
      console.log(JSON.stringify(res, null, 2));
    }
  } else {
    console.error('usage: node scripts/chain-ledger-backup.mjs backup <wal> <out> [--encrypt] | backup --raft=<url> <out> [--encrypt] | raft-backup <url> <out> [--token=] [--peers=] [--tls-ca=] [--tls-cert=] [--tls-key=] [--tls-servername=] [--encrypt] | encrypt <backup.json> <out.enc.json> | decrypt <out.enc.json> <out.json> | rekey <backup.enc.json> <out.enc.json> | verify <backup> [--seed=] | restore <backup> <wal> [--force] [--seed=] ; passphrase via --passphrase-file= / --passphrase-env= / P2P_BACKUP_PASSPHRASE (rekey: --old-passphrase-* + --new-passphrase-*)');
    process.exit(2);
  }
}

main().catch((err) => fail(err, 1));