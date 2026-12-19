/**
 * Raft core types + storage layer, split out of raft.js.
 *
 * Owns the shared primitives (RAFT_ROLES, RaftError, cloneEntry), the log-entry / snapshot
 * validators used on both sides of the RPC boundary, and MemoryRaftStorage (the exact async
 * RaftStorage interface for tests and embedded demos). raft.js keeps the RaftNode protocol
 * state machine and re-exports the public symbols below so existing import sites are unchanged.
 */
export const RAFT_ROLES = Object.freeze({ FOLLOWER: 'follower', CANDIDATE: 'candidate', LEADER: 'leader' });

export class RaftError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.code = code;
    Object.assign(this, extra);
  }
}

export function cloneEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new RaftError('BAD_ENTRY', 'entry must be an object');
  return { index: entry.index, term: entry.term, command: JSON.parse(JSON.stringify(entry.command)) };
}

export function validateEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new RaftError('BAD_ENTRY', 'entry must be an object');
  if (!Number.isInteger(entry.index) || entry.index < 1) throw new RaftError('BAD_ENTRY', 'entry index must be >= 1');
  if (!Number.isInteger(entry.term) || entry.term < 0) throw new RaftError('BAD_ENTRY', 'entry term must be >= 0');
  if (entry.command === undefined) throw new RaftError('BAD_ENTRY', 'entry command is required');
  // Ensure command is JSON-serializable and normalized.
  const json = JSON.stringify(entry.command);
  if (json === undefined) throw new RaftError('BAD_ENTRY', 'entry command must be JSON-serializable');
  return { index: entry.index, term: entry.term, command: JSON.parse(json) };
}

export function normalizeSnapshotData(data) {
  let json;
  try { json = JSON.stringify(data); } catch (err) { throw new RaftError('BAD_SNAPSHOT', `snapshot data must be JSON-serializable: ${err.message}`); }
  if (json === undefined) throw new RaftError('BAD_SNAPSHOT', 'snapshot data must be JSON-serializable');
  return JSON.parse(json);
}

export function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') throw new RaftError('BAD_SNAPSHOT', 'snapshot must be an object');
  if (!Number.isInteger(snapshot.lastIncludedIndex) || snapshot.lastIncludedIndex < 1) {
    throw new RaftError('BAD_SNAPSHOT', 'lastIncludedIndex must be an integer >= 1');
  }
  if (!Number.isInteger(snapshot.lastIncludedTerm) || snapshot.lastIncludedTerm < 0) {
    throw new RaftError('BAD_SNAPSHOT', 'lastIncludedTerm must be an integer >= 0');
  }
  if (snapshot.data === undefined) throw new RaftError('BAD_SNAPSHOT', 'snapshot data is required');
  return {
    lastIncludedIndex: snapshot.lastIncludedIndex,
    lastIncludedTerm: snapshot.lastIncludedTerm,
    data: normalizeSnapshotData(snapshot.data),
  };
}

export function cloneSnapshot(snapshot) {
  return snapshot ? validateSnapshot(snapshot) : null;
}

/** In-memory storage with the exact async RaftStorage interface (for tests/embedded demos). */
export class MemoryRaftStorage {
  constructor(initial = null) {
    this.meta = { currentTerm: 0, votedFor: null, commitIndex: 0 };
    this.entries = [];
    this.snapshot = null;
    if (initial) {
      const loaded = initial.load ? initial.load() : initial;
      if (loaded && loaded.meta) {
        this.meta = { ...loaded.meta };
        this.entries = (loaded.entries || []).map(cloneEntry);
        if (loaded.snapshot) this.snapshot = validateSnapshot(loaded.snapshot);
      } else if (loaded) {
        this.meta = {
          currentTerm: loaded.currentTerm || 0,
          votedFor: loaded.votedFor ?? null,
          commitIndex: loaded.commitIndex || 0,
        };
        this.entries = (loaded.log || []).map(cloneEntry);
        if (loaded.snapshot) this.snapshot = validateSnapshot(loaded.snapshot);
      }
    }
  }

  _baseIndex() { return this.snapshot ? this.snapshot.lastIncludedIndex : 0; }

  async load() {
    return {
      currentTerm: this.meta.currentTerm,
      votedFor: this.meta.votedFor,
      commitIndex: this.meta.commitIndex,
      log: this.entries.map(cloneEntry),
      snapshot: cloneSnapshot(this.snapshot),
    };
  }

  async saveMeta({ currentTerm, votedFor = null, commitIndex = 0 }) {
    if (!Number.isInteger(currentTerm) || currentTerm < 0) throw new RaftError('BAD_META', 'currentTerm must be >= 0');
    if (votedFor !== null && typeof votedFor !== 'string') throw new RaftError('BAD_META', 'votedFor must be string or null');
    if (!Number.isInteger(commitIndex) || commitIndex < 0) throw new RaftError('BAD_META', 'commitIndex must be >= 0');
    this.meta = { currentTerm, votedFor, commitIndex };
  }

  async appendEntries(entries) {
    if (!Array.isArray(entries) || entries.length === 0) throw new RaftError('BAD_ENTRY', 'entries must be a non-empty array');
    const cloned = entries.map(validateEntry);
    const base = this._baseIndex();
    let expected = base + this.entries.length + 1;
    for (const entry of cloned) {
      if (entry.index <= base) throw new RaftError('LOG_COMPACTED', `entry ${entry.index} is at or before snapshot index ${base}`);
      if (entry.index < expected) {
        // Overwrite existing slot (used after caller-side truncate or idempotent append).
        this.entries[entry.index - base - 1] = entry;
      } else if (entry.index === expected) {
        this.entries.push(entry);
        expected += 1;
      } else {
        throw new RaftError('LOG_GAP', `cannot append index ${entry.index} after ${expected - 1}`);
      }
    }
  }

  async truncateFrom(index) {
    if (!Number.isInteger(index) || index < 1) throw new RaftError('BAD_ENTRY', 'truncate index must be >= 1');
    const base = this._baseIndex();
    if (index <= base) throw new RaftError('LOG_COMPACTED', `truncate index ${index} is at or before snapshot index ${base}`);
    if (index <= base + this.entries.length) this.entries.length = index - 1 - base;
  }

  async saveSnapshot(snapshot) {
    const validated = validateSnapshot(snapshot);
    this.snapshot = validated;
    const base = validated.lastIncludedIndex;
    this.entries = this.entries.filter((entry) => entry.index > base);
  }
}
