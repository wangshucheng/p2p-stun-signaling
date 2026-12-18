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

function detectFormat(backupPath) {
  try {
    const obj = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    return obj && obj.format === RAFT_BACKUP_FORMAT ? 'raft' : 'wal';
  } catch {
    return 'wal';
  }
}

async function runRaftBackup({ url, outPath, at, token, peers, tls }) {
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
  fs.writeFileSync(resolvedOut, JSON.stringify(backup, null, 2));
  return {
    ok: true,
    outPath: resolvedOut,
    format: backup.format,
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
  if (cmd === 'backup' && flagValue('raft')) {
    const res = await runRaftBackup({
      url: flagValue('raft'), outPath: positional[0], at: flagValue('at'),
      token: flagValue('token'), peers: parsePeerMapFlag(), tls: parseTlsFlags(),
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'backup' && positional.length >= 2) {
    const outPath = positional[1];
    const res = createLedgerBackup({ walPath: positional[0], outPath, createdAt: flagValue('at') });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'raft-backup') {
    const hasUrlFlag = flagValue('url');
    const url = hasUrlFlag || positional[0];
    const outPath = hasUrlFlag ? positional[0] : positional[1];
    const res = await runRaftBackup({
      url, outPath, at: flagValue('at'), token: flagValue('token'), peers: parsePeerMapFlag(), tls: parseTlsFlags(),
    });
    console.log(JSON.stringify(res, null, 2));
  } else if ((cmd === 'verify' || cmd === 'raft-verify') && positional.length >= 1) {
    const backupPath = positional[0];
    if (detectFormat(backupPath) === 'raft') {
      const summary = verifyRaftSnapshotBackup(backupPath, { ledgerSeed: parseSeedFlag() });
      console.log(JSON.stringify(summary, null, 2));
    } else {
      if (cmd === 'raft-verify') throw badArgs('backup is not a Raft snapshot backup');
      const { walText, ...summary } = verifyLedgerBackup(backupPath);
      void walText;
      console.log(JSON.stringify(summary, null, 2));
    }
  } else if ((cmd === 'restore' || cmd === 'raft-restore') && positional.length >= 2) {
    const [backupPath, walPath] = positional;
    const overwrite = flags.includes('--force');
    if (detectFormat(backupPath) === 'raft') {
      const res = restoreRaftSnapshotBackup({
        backupPath, walPath, overwrite, ledgerSeed: parseSeedFlag(),
      });
      console.log(JSON.stringify(res, null, 2));
    } else {
      if (cmd === 'raft-restore') throw badArgs('backup is not a Raft snapshot backup');
      const res = restoreLedgerBackup({ backupPath, walPath, overwrite });
      console.log(JSON.stringify(res, null, 2));
    }
  } else {
    console.error('usage: node scripts/chain-ledger-backup.mjs backup <wal> <out> | backup --raft=<url> <out> | raft-backup <url> <out> [--token=] [--peers=] [--tls-ca=] [--tls-cert=] [--tls-key=] [--tls-servername=] | verify <backup> | restore <backup> <wal> [--force] [--seed=]');
    process.exit(2);
  }
}

main().catch((err) => fail(err, 1));