/**
 * File-backed RaftStorage (Node-only) for the default local deployment.
 *
 * Persists the same state shape as MemoryRaftStorage (meta + log + snapshot) to a
 * single JSON file with atomic temp-file + rename replacement after every mutation.
 * This is a reference/local deployment backend, not a production database: there is
 * no fsync tuning, locking across processes, or multi-writer coordination.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MemoryRaftStorage, RaftError } from './raft.js';

export class FileRaftStorage extends MemoryRaftStorage {
  constructor(filePath, { initial = null } = {}) {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('filePath must be a non-empty string');
    const resolved = path.resolve(filePath);
    let loaded = null;
    if (fs.existsSync(resolved)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      } catch (err) {
        throw new RaftError('BAD_STORAGE', `cannot read raft state file ${resolved}: ${err.message}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new RaftError('BAD_STORAGE', 'raft state file must contain a JSON object');
      }
      loaded = parsed;
    } else if (initial) {
      loaded = initial;
    }
    super(loaded || undefined);
    this.filePath = resolved;
  }

  _persist() {
    const state = {
      currentTerm: this.meta.currentTerm,
      votedFor: this.meta.votedFor,
      commitIndex: this.meta.commitIndex,
      log: this.entries,
      snapshot: this.snapshot,
    };
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      throw new RaftError('STORAGE_WRITE', `cannot persist raft state: ${err.message}`);
    }
  }

  async saveMeta(meta) {
    await super.saveMeta(meta);
    this._persist();
  }

  async appendEntries(entries) {
    await super.appendEntries(entries);
    this._persist();
  }

  async truncateFrom(index) {
    await super.truncateFrom(index);
    this._persist();
  }

  async saveSnapshot(snapshot) {
    await super.saveSnapshot(snapshot);
    this._persist();
  }
}