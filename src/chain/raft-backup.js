/**
 * Portable Raft ledger snapshot backup / verify / restore (Node-only).
 *
 * A manifest captures the durable Raft state at a snapshot point: the ledger event
 * snapshot plus the remaining tail Raft log and durable meta. The digest covers the
 * canonical JSON of {format, version, replicaId, snapshot, log, meta}. Verification
 * replays the snapshot events and every committed tail command through LedgerService,
 * so tampered events/commands and broken log continuity are rejected. Restore writes
 * the reconstructed ledger events as a JSONL WAL usable by the single-instance mode.
 */
import fs from 'node:fs';
import path from 'node:path';
import { blake3 } from './blake3.js';
import { bytesToHex, hexToBytes, utf8, canonicalJson } from './bytes.js';
import { signBytes, verifyBytes } from './keys.js';
import { LedgerService, LedgerError } from './ledger.js';
import { readBackupObject } from './backup-crypto.js';
import {
  RAFT_LEDGER_SNAPSHOT_FORMAT,
  RAFT_LEDGER_SNAPSHOT_VERSION,
  RAFT_LEDGER_WRITE_METHODS,
  decodeValue,
} from './raft-ledger.js';

export const RAFT_BACKUP_FORMAT = 'pummel-chain.raft-snapshot-backup';
export const RAFT_BACKUP_VERSION = 1;

export class RaftBackupError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function jsonClone(value) {
  const text = JSON.stringify(value);
  if (text === undefined) throw new RaftBackupError('RAFT_BACKUP_INVALID', 'value is not JSON-serializable');
  return JSON.parse(text);
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function backupCore(backup) {
  return {
    format: backup.format,
    version: backup.version,
    replicaId: backup.replicaId,
    snapshot: backup.snapshot,
    log: backup.log,
    meta: backup.meta,
  };
}

export function computeRaftBackupDigest(backup) {
  return bytesToHex(blake3(utf8(canonicalJson(backupCore(backup)))));
}

function validateSnapshotData(data, { ledgerSeed = null, requireIdentity = false } = {}) {
  if (!isPlainObject(data)
    || data.format !== RAFT_LEDGER_SNAPSHOT_FORMAT
    || data.version !== RAFT_LEDGER_SNAPSHOT_VERSION
    || typeof data.ledgerPubkey !== 'string' || !/^[0-9a-f]{64}$/.test(data.ledgerPubkey)
    || !Array.isArray(data.events)) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'malformed ledger snapshot payload');
  }
  let ledger;
  try {
    ledger = LedgerService.fromEvents(data.events, { ledgerSeed });
  } catch (err) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', `snapshot events failed to replay: ${err.message}`);
  }
  if (Number(data.seq) !== ledger.seq) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', `snapshot seq ${data.seq} does not match ${ledger.seq} replayed events`);
  }
  const pubkey = ledger.stats().ledgerPubkey;
  if (requireIdentity && pubkey !== data.ledgerPubkey) {
    throw new RaftBackupError('SEED_MISMATCH', 'snapshot ledger identity does not match supplied seed');
  }
  return ledger;
}

function validateCoreStructure(core) {
  if (!isPlainObject(core)
    || core.format !== RAFT_BACKUP_FORMAT
    || core.version !== RAFT_BACKUP_VERSION
    || typeof core.replicaId !== 'string' || !core.replicaId
    || !isPlainObject(core.snapshot)
    || !isPlainObject(core.meta)
    || !Array.isArray(core.log)) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'malformed raft snapshot backup manifest');
  }
  const { snapshot, meta, log } = core;
  if (!Number.isInteger(snapshot.lastIncludedIndex) || snapshot.lastIncludedIndex < 1) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'snapshot.lastIncludedIndex must be an integer >= 1');
  }
  if (!Number.isInteger(snapshot.lastIncludedTerm) || snapshot.lastIncludedTerm < 0) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'snapshot.lastIncludedTerm must be an integer >= 0');
  }
  if (!isPlainObject(snapshot.data)) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'snapshot.data must be an object');
  }
  if (!Number.isInteger(meta.currentTerm) || meta.currentTerm < 0) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'meta.currentTerm must be an integer >= 0');
  }
  if (meta.votedFor !== null && (typeof meta.votedFor !== 'string' || !meta.votedFor)) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'meta.votedFor must be a non-empty string or null');
  }
  if (!Number.isInteger(meta.commitIndex) || meta.commitIndex < snapshot.lastIncludedIndex) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'meta.commitIndex must be >= snapshot.lastIncludedIndex');
  }
  const base = snapshot.lastIncludedIndex;
  let previousTerm = snapshot.lastIncludedTerm;
  for (let i = 0; i < log.length; i += 1) {
    const entry = log[i];
    if (!isPlainObject(entry)) throw new RaftBackupError('RAFT_BACKUP_INVALID', `log entry ${i} must be an object`);
    if (!Number.isInteger(entry.index) || entry.index < 1) throw new RaftBackupError('RAFT_BACKUP_INVALID', `log entry ${i} has invalid index`);
    if (entry.index !== base + i + 1) {
      throw new RaftBackupError('RAFT_BACKUP_INVALID', `log indexes must be contiguous from ${base + 1}`);
    }
    if (!Number.isInteger(entry.term) || entry.term < 0) throw new RaftBackupError('RAFT_BACKUP_INVALID', `log entry ${entry.index} has invalid term`);
    if (entry.term < previousTerm) throw new RaftBackupError('RAFT_BACKUP_INVALID', 'log terms must be monotonic');
    if (!isPlainObject(entry.command)) throw new RaftBackupError('RAFT_BACKUP_INVALID', `log entry ${entry.index} command must be an object`);
    previousTerm = entry.term;
  }
  const lastIndex = base + log.length;
  if (meta.commitIndex > lastIndex) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'meta.commitIndex exceeds the last log index');
  }
  return { base, lastIndex };
}

function applyCommittedEntry(ledger, entry) {
  const cmd = entry.command;
  if (cmd.noop === true) return;
  if (cmd.op !== 'ledger' || typeof cmd.method !== 'string'
    || !Object.prototype.hasOwnProperty.call(RAFT_LEDGER_WRITE_METHODS, cmd.method)) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', `log entry ${entry.index} has an unknown command`);
  }
  if (typeof ledger[cmd.method] !== 'function') {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', `ledger method ${cmd.method} missing`);
  }
  let args;
  try { args = decodeValue(cmd.args); } catch (err) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', `log entry ${entry.index} args decode failed: ${err.message}`);
  }
  if (!Array.isArray(args)) throw new RaftBackupError('RAFT_BACKUP_INVALID', `log entry ${entry.index} args must be an array`);
  try {
    ledger[cmd.method](...args);
  } catch (err) {
    // Deterministic state-machine rejections keep their log slot but do not mutate state.
    if (!(err instanceof LedgerError)) {
      throw new RaftBackupError('RAFT_BACKUP_INVALID', `log entry ${entry.index} replay failed: ${err.message}`);
    }
  }
}

function replayBackupCore(core, { ledgerSeed = null, requireIdentity = false } = {}) {
  const { base } = validateCoreStructure(core);
  const snapshotLedger = validateSnapshotData(core.snapshot.data, { ledgerSeed, requireIdentity });
  const ledger = snapshotLedger;
  for (const entry of core.log) {
    if (entry.index > core.meta.commitIndex) break;
    applyCommittedEntry(ledger, entry);
  }
  const events = ledger.events.map((ev) => JSON.parse(JSON.stringify(ev)));
  const stats = ledger.stats();
  if (ledgerSeed) {
    if (stats.ledgerPubkey !== core.snapshot.data.ledgerPubkey) {
      throw new RaftBackupError('SEED_MISMATCH', 'snapshot ledger identity does not match supplied seed');
    }
  } else {
    stats.ledgerPubkey = core.snapshot.data.ledgerPubkey;
  }
  return {
    ledger,
    events,
    stats,
    committedLogEntries: core.log.filter((entry) => entry.index <= core.meta.commitIndex).length,
  };
}

/** Capture a leader's durable Raft state as a portable, verifiable backup manifest. */
export async function createRaftSnapshotBackup({ replica, createdAt = null, takeSnapshot = true } = {}) {
  if (!replica || !replica.raft || typeof replica.snapshot !== 'function' || !replica.raft.storage
    || typeof replica.raft.storage.load !== 'function') {
    throw new RaftBackupError('BAD_REPLICA', 'replica with snapshot() and raft storage is required');
  }
  if (takeSnapshot) await replica.snapshot();
  const loaded = await replica.raft.storage.load();
  if (!loaded || typeof loaded !== 'object') throw new RaftBackupError('BAD_REPLICA', 'storage.load() returned no state');
  if (!loaded.snapshot) throw new RaftBackupError('NO_SNAPSHOT', 'replica has no persisted snapshot after snapshot()');
  const snapshot = jsonClone(loaded.snapshot);
  const log = jsonClone(loaded.log || []);
  const meta = {
    currentTerm: Number.isInteger(loaded.currentTerm) ? loaded.currentTerm : 0,
    votedFor: typeof loaded.votedFor === 'string' ? loaded.votedFor : null,
    commitIndex: Number.isInteger(loaded.commitIndex) ? loaded.commitIndex : 0,
  };
  const core = {
    format: RAFT_BACKUP_FORMAT,
    version: RAFT_BACKUP_VERSION,
    replicaId: replica.id,
    snapshot,
    log,
    meta,
  };
  const ledgerSeed = replica._ledgerSeed || null;
  const replay = replayBackupCore(core, { ledgerSeed, requireIdentity: true });
  const digest = computeRaftBackupDigest(core);
  if (!replica.ledger || !replica.ledger.ledgerKey || !replica.ledger.ledgerKey.privateKey) {
    throw new RaftBackupError('BAD_REPLICA', 'replica ledger key is required to sign the backup');
  }
  const signature = bytesToHex(signBytes(replica.ledger.ledgerKey.privateKey, utf8(digest)));
  const manifest = {
    ...core,
    createdAt: createdAt || new Date().toISOString(),
    digestAlgo: 'blake3',
    digest,
    signature,
    ledgerPubkey: snapshot.data.ledgerPubkey,
    lastIncludedIndex: snapshot.lastIncludedIndex,
    lastIncludedTerm: snapshot.lastIncludedTerm,
    seq: replay.ledger.seq,
    eventCount: replay.events.length,
    logEntries: log.length,
    committedLogEntries: replay.committedLogEntries,
    stats: replay.stats,
  };
  return manifest;
}

function verifyRaftBackupObject(backup, { ledgerSeed = null } = {}) {
  if (!isPlainObject(backup) || backup.format !== RAFT_BACKUP_FORMAT) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', 'unknown raft backup format');
  }
  if (backup.version !== RAFT_BACKUP_VERSION) {
    throw new RaftBackupError('RAFT_BACKUP_INVALID', `unsupported raft backup version ${backup.version}`);
  }
  const core = backupCore(backup);
  validateCoreStructure(core);
  const actual = computeRaftBackupDigest(core);
  if (backup.digestAlgo !== 'blake3' || actual !== backup.digest) {
    throw new RaftBackupError('RAFT_BACKUP_DIGEST_MISMATCH', 'raft backup digest does not match manifest');
  }
  if (typeof backup.signature !== 'string' || !/^[0-9a-f]{128}$/.test(backup.signature)) {
    throw new RaftBackupError('RAFT_BACKUP_SIGNATURE_INVALID', 'raft backup signature is missing or malformed');
  }
  let pubkeyBytes;
  try { pubkeyBytes = hexToBytes(core.snapshot.data.ledgerPubkey); } catch {
    throw new RaftBackupError('RAFT_BACKUP_SIGNATURE_INVALID', 'raft backup ledgerPubkey is malformed');
  }
  if (pubkeyBytes.length !== 32 || !verifyBytes(pubkeyBytes, utf8(actual), hexToBytes(backup.signature))) {
    throw new RaftBackupError('RAFT_BACKUP_SIGNATURE_INVALID', 'raft backup signature does not verify against ledgerPubkey');
  }
  const replay = replayBackupCore(core, { ledgerSeed, requireIdentity: !!ledgerSeed });
  const data = backup.snapshot.data;
  if (backup.ledgerPubkey !== data.ledgerPubkey
    || backup.lastIncludedIndex !== backup.snapshot.lastIncludedIndex
    || backup.lastIncludedTerm !== backup.snapshot.lastIncludedTerm
    || backup.seq !== replay.ledger.seq
    || backup.eventCount !== replay.events.length
    || backup.logEntries !== backup.log.length
    || backup.committedLogEntries !== replay.committedLogEntries) {
    throw new RaftBackupError('RAFT_BACKUP_META_MISMATCH', 'raft backup summary fields do not match replayed data');
  }
  if (!isPlainObject(backup.stats)) throw new RaftBackupError('RAFT_BACKUP_META_MISMATCH', 'raft backup stats missing');
  for (const key of Object.keys(replay.stats)) {
    if (String(backup.stats[key]) !== String(replay.stats[key])) {
      throw new RaftBackupError('RAFT_BACKUP_META_MISMATCH', `raft backup stats.${key} does not match replayed state`);
    }
  }
  const summary = {
    ok: true,
    format: RAFT_BACKUP_FORMAT,
    version: RAFT_BACKUP_VERSION,
    createdAt: backup.createdAt || null,
    replicaId: backup.replicaId,
    digest: actual,
    ledgerPubkey: data.ledgerPubkey,
    lastIncludedIndex: backup.lastIncludedIndex,
    lastIncludedTerm: backup.lastIncludedTerm,
    commitIndex: backup.meta.commitIndex,
    seq: replay.ledger.seq,
    eventCount: replay.events.length,
    logEntries: backup.log.length,
    committedLogEntries: replay.committedLogEntries,
    stats: replay.stats,
  };
  return { summary, events: replay.events };
}

/** Load, digest-check and fully replay a Raft snapshot backup manifest. */
export function verifyRaftSnapshotBackup(backupPath, { ledgerSeed = null, passphrase = null } = {}) {
  let backup;
  try {
    ({ obj: backup } = readBackupObject(backupPath, passphrase));
  } catch (err) {
    throw new RaftBackupError(err.code || 'RAFT_BACKUP_INVALID', err.message || `cannot read raft backup ${backupPath}`);
  }
  return verifyRaftBackupObject(backup, { ledgerSeed }).summary;
}

/** Verify a Raft snapshot backup and write its reconstructed ledger events as a JSONL WAL. */
export function restoreRaftSnapshotBackup({ backupPath, walPath, overwrite = false, ledgerSeed = null, passphrase = null } = {}) {
  if (!backupPath || !walPath) throw new RaftBackupError('BAD_ARGS', 'backupPath and walPath are required');
  let backup;
  try {
    ({ obj: backup } = readBackupObject(backupPath, passphrase));
  } catch (err) {
    throw new RaftBackupError(err.code || 'RAFT_BACKUP_INVALID', err.message || `cannot read raft backup ${backupPath}`);
  }
  const verified = verifyRaftBackupObject(backup, { ledgerSeed });
  if (fs.existsSync(walPath) && !overwrite) {
    throw new RaftBackupError('WAL_EXISTS', `refusing to overwrite existing ${walPath} (pass --force)`);
  }
  const walText = verified.events.map((ev) => JSON.stringify(ev)).join('\n') + (verified.events.length ? '\n' : '');
  fs.mkdirSync(path.dirname(path.resolve(walPath)), { recursive: true });
  fs.writeFileSync(walPath, walText);
  return {
    ok: true,
    walPath: path.resolve(walPath),
    format: RAFT_BACKUP_FORMAT,
    digest: verified.summary.digest,
    eventCount: verified.events.length,
    seq: verified.events.length,
    walBytes: Buffer.byteLength(walText, 'utf8'),
  };
}