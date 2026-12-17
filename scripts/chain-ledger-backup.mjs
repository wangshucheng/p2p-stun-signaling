#!/usr/bin/env node
/**
 * Ledger WAL backup / verify / restore CLI (§14.3 daily-backup MVP).
 *
 * Usage:
 *   node scripts/chain-ledger-backup.mjs backup <wal.jsonl> <backup.json> [--at=<iso>]
 *   node scripts/chain-ledger-backup.mjs verify <backup.json>
 *   node scripts/chain-ledger-backup.mjs restore <backup.json> <wal.jsonl> [--force]
 */
import {
  createLedgerBackup, verifyLedgerBackup, restoreLedgerBackup,
} from '../src/chain/ledger-backup.js';

function fail(err, exitCode = 1) {
  const out = { ok: false, error: err && err.code ? err.code : 'ERROR', message: String(err && err.message ? err.message : err) };
  console.log(JSON.stringify(out, null, 2));
  process.exit(exitCode);
}

const args = process.argv.slice(2);
const cmd = args[0];
const positional = args.slice(1).filter((a) => !a.startsWith('--'));
const flags = args.filter((a) => a.startsWith('--'));
const flagValue = (name) => {
  const hit = flags.find((f) => f.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

try {
  if (cmd === 'backup' && positional.length >= 2) {
    const outPath = positional[1];
    const res = createLedgerBackup({ walPath: positional[0], outPath, createdAt: flagValue('at') });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'verify' && positional.length >= 1) {
    const { walText, ...summary } = verifyLedgerBackup(positional[0]);
    void walText;
    console.log(JSON.stringify(summary, null, 2));
  } else if (cmd === 'restore' && positional.length >= 2) {
    const res = restoreLedgerBackup({ backupPath: positional[0], walPath: positional[1], overwrite: flags.includes('--force') });
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error('usage: node scripts/chain-ledger-backup.mjs backup <wal> <out> | verify <backup> | restore <backup> <wal> [--force]');
    process.exit(2);
  }
} catch (err) {
  fail(err, 1);
}