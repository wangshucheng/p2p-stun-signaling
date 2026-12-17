/**
 * Zero-dependency Raft consensus core (reference implementation).
 *
 * Scope: static membership (3 replicas), leader election with randomized timeouts,
 * log replication with conflict truncation, majority commit, durable term/vote/log
 * via an injected storage interface, deterministic state-machine apply, read-index
 * linearizable read barriers, and snapshot/log compaction with InstallSnapshot RPC.
 * Deliberately small: no pre-vote/leadership transfer, no dynamic membership, and
 * outbound transport is caller-supplied (send()).
 *
 * All mutating entry points are async and serialized by an internal lock; storage
 * methods are awaited before votes/log/commit are acknowledged (the persistence
 * ordering Raft requires). Commands must be JSON-serializable values.
 */
import { blake3 } from './blake3.js';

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

function validateEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new RaftError('BAD_ENTRY', 'entry must be an object');
  if (!Number.isInteger(entry.index) || entry.index < 1) throw new RaftError('BAD_ENTRY', 'entry index must be >= 1');
  if (!Number.isInteger(entry.term) || entry.term < 0) throw new RaftError('BAD_ENTRY', 'entry term must be >= 0');
  if (entry.command === undefined) throw new RaftError('BAD_ENTRY', 'entry command is required');
  // Ensure command is JSON-serializable and normalized.
  const json = JSON.stringify(entry.command);
  if (json === undefined) throw new RaftError('BAD_ENTRY', 'entry command must be JSON-serializable');
  return { index: entry.index, term: entry.term, command: JSON.parse(json) };
}

function normalizeSnapshotData(data) {
  let json;
  try { json = JSON.stringify(data); } catch (err) { throw new RaftError('BAD_SNAPSHOT', `snapshot data must be JSON-serializable: ${err.message}`); }
  if (json === undefined) throw new RaftError('BAD_SNAPSHOT', 'snapshot data must be JSON-serializable');
  return JSON.parse(json);
}

function validateSnapshot(snapshot) {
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

function cloneSnapshot(snapshot) {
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

function normalizeBool(v) { return v === true; }

export class RaftNode {
  constructor({
    id,
    peers = [],
    storage = new MemoryRaftStorage(),
    send = null,
    apply = null,
    applySnapshot = null,
    clock = () => Date.now(),
    random = Math.random,
    electionTimeoutMs = 150,
    electionJitterMs = null,
    heartbeatIntervalMs = 50,
    maxAppendEntries = 128,
    readTimeoutMs = 1000,
  } = {}) {
    if (typeof id !== 'string' || !id) throw new TypeError('id must be a non-empty string');
    if (!Array.isArray(peers) || peers.length === 0 || peers.some((p) => typeof p !== 'string' || !p)) {
      throw new TypeError('peers must be a non-empty array of non-empty strings');
    }
    const uniquePeers = [...new Set(peers)];
    if (uniquePeers.length !== peers.length) throw new RangeError('peers must be unique');
    if (!uniquePeers.includes(id)) throw new RangeError('peers must include id');
    if (!storage || typeof storage.load !== 'function' || typeof storage.saveMeta !== 'function'
      || typeof storage.appendEntries !== 'function' || typeof storage.truncateFrom !== 'function') {
      throw new TypeError('storage must implement load/saveMeta/appendEntries/truncateFrom');
    }
    if (send !== null && typeof send !== 'function') throw new TypeError('send must be a function or null');
    if (apply !== null && typeof apply !== 'function') throw new TypeError('apply must be a function or null');
    if (applySnapshot !== null && typeof applySnapshot !== 'function') throw new TypeError('applySnapshot must be a function or null');
    if (typeof clock !== 'function') throw new TypeError('clock must be a function');
    if (typeof random !== 'function') throw new TypeError('random must be a function');
    if (!Number.isFinite(electionTimeoutMs) || electionTimeoutMs <= 0) throw new RangeError('electionTimeoutMs must be > 0');
    const jitterMs = electionJitterMs === null ? electionTimeoutMs : electionJitterMs;
    if (!Number.isFinite(jitterMs) || jitterMs < 0) throw new RangeError('electionJitterMs must be >= 0');
    if (!Number.isFinite(heartbeatIntervalMs) || heartbeatIntervalMs <= 0) throw new RangeError('heartbeatIntervalMs must be > 0');
    if (heartbeatIntervalMs >= electionTimeoutMs) throw new RangeError('heartbeatIntervalMs must be < electionTimeoutMs');
    if (!Number.isInteger(maxAppendEntries) || maxAppendEntries < 1) throw new RangeError('maxAppendEntries must be >= 1');
    if (!Number.isFinite(readTimeoutMs) || readTimeoutMs <= 0) throw new RangeError('readTimeoutMs must be > 0');

    this.id = id;
    this.peers = uniquePeers;
    this.others = uniquePeers.filter((p) => p !== id);
    this.quorum = Math.floor(uniquePeers.length / 2) + 1;
    this.storage = storage;
    this.send = send;
    this.apply = apply;
    this.applySnapshot = applySnapshot;
    this.clock = clock;
    this.random = random;
    this.electionTimeoutMs = electionTimeoutMs;
    this.electionJitterMs = jitterMs;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.maxAppendEntries = maxAppendEntries;
    this.readTimeoutMs = readTimeoutMs;

    this.role = RAFT_ROLES.FOLLOWER;
    this.currentTerm = 0;
    this.votedFor = null;
    this.log = [];
    this.snapshotIndex = 0;
    this.snapshotTerm = 0;
    this.snapshotData = null;
    this.commitIndex = 0;
    this.lastApplied = 0;
    this.leaderId = null;
    this.nextIndex = {};
    this.matchIndex = {};
    this.votes = new Set();
    this._electionDeadline = 0;
    this._heartbeatDue = 0;
    this._initialized = false;
    this._closed = false;
    this._pending = new Map();
    this._readRounds = new Map();
    this._readSeq = 0;
    this._appliedWaiters = [];
    this._applyError = null;
    this._lock = Promise.resolve();
    this.sendFailures = 0;
    this.messagesSent = 0;
    this.messagesReceived = 0;
    this.electionsStarted = 0;
    this.leadersElected = 0;
  }

  get lastLogIndex() { return this.snapshotIndex + this.log.length; }

  get lastLogTerm() { return this.log.length ? this.log[this.log.length - 1].term : this.snapshotTerm; }

  get isLeader() { return this.role === RAFT_ROLES.LEADER; }

  _entryAt(index) {
    if (!Number.isInteger(index) || index <= this.snapshotIndex) return null;
    const entry = this.log[index - this.snapshotIndex - 1];
    return entry && entry.index === index ? entry : null;
  }

  _termAt(index) {
    if (!Number.isInteger(index) || index < 0) return 0;
    if (index === this.snapshotIndex) return this.snapshotTerm;
    const entry = this._entryAt(index);
    return entry ? entry.term : 0;
  }

  _serialize(fn) {
    const run = this._lock.then(fn, fn);
    this._lock = run.then(() => undefined, () => undefined);
    return run;
  }

  _nextElectionDeadline(now) {
    let r = Number(this.random());
    if (!Number.isFinite(r) || r < 0) r = 0;
    if (r > 0.999999) r = 0.999999;
    return now + this.electionTimeoutMs + Math.floor(r * this.electionJitterMs);
  }

  _sendRpc(to, message) {
    if (this._closed || !this.send) return;
    this.messagesSent += 1;
    try {
      const ret = this.send(to, message);
      if (ret && typeof ret.then === 'function') ret.catch(() => { this.sendFailures += 1; });
    } catch {
      this.sendFailures += 1;
    }
  }

  async _persistMeta(patch = {}) {
    const meta = {
      currentTerm: patch.currentTerm !== undefined ? patch.currentTerm : this.currentTerm,
      votedFor: patch.votedFor !== undefined ? patch.votedFor : this.votedFor,
      commitIndex: patch.commitIndex !== undefined ? patch.commitIndex : this.commitIndex,
    };
    await this.storage.saveMeta(meta);
  }

  async _adoptHigherTerm(term) {
    if (term <= this.currentTerm) return false;
    await this._persistMeta({ currentTerm: term, votedFor: null });
    this.currentTerm = term;
    this.votedFor = null;
    this._stepDown(term, null, new RaftError('LEADER_CHANGED', `higher term ${term} observed`));
    return true;
  }

  _stepDown(term = this.currentTerm, leaderId = null, reason = null) {
    const wasLeader = this.role === RAFT_ROLES.LEADER;
    this.currentTerm = term;
    this.role = RAFT_ROLES.FOLLOWER;
    this.leaderId = leaderId;
    this.votes.clear();
    this.nextIndex = {};
    this.matchIndex = {};
    if (wasLeader || reason) this._rejectPendingFrom(this.commitIndex + 1, reason || new RaftError('LEADER_CHANGED', 'stepped down'));
    if (wasLeader) {
      const err = reason || new RaftError('LEADER_CHANGED', 'stepped down');
      this._rejectReadRounds(err);
      this._rejectAppliedWaiters(err);
    }
  }

  _rejectReadRounds(err) {
    for (const round of this._readRounds.values()) round.reject(err);
    this._readRounds.clear();
  }

  _rejectAppliedWaiters(err) {
    if (!this._appliedWaiters.length) return;
    const waiters = this._appliedWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(err);
  }

  _resolveAppliedWaiters() {
    if (!this._appliedWaiters.length) return;
    const remaining = [];
    for (const waiter of this._appliedWaiters) {
      if (waiter.index <= this.lastApplied) waiter.resolve(this.lastApplied);
      else remaining.push(waiter);
    }
    this._appliedWaiters = remaining;
  }

  _rejectPendingFrom(index, err) {
    for (const [idx, p] of [...this._pending.entries()]) {
      if (idx >= index) {
        this._pending.delete(idx);
        p.reject(err);
      }
    }
  }

  /** Load durable state, restore committed log into the apply callback, and arm election timer. */
  async init(now = this.clock()) {
    return this._serialize(async () => {
      if (this._closed) throw new RaftError('CLOSED', 'node is closed');
      if (this._initialized) return this.stats();
      const loaded = await this.storage.load();
      if (!loaded || typeof loaded !== 'object') throw new RaftError('BAD_STORAGE', 'storage.load() must return state');
      const snapshot = loaded.snapshot ? validateSnapshot(loaded.snapshot) : null;
      const base = snapshot ? snapshot.lastIncludedIndex : 0;
      const baseTerm = snapshot ? snapshot.lastIncludedTerm : 0;
      const log = (loaded.log || []).map(validateEntry);
      for (let i = 0; i < log.length; i += 1) {
        if (log[i].index !== base + i + 1) {
          throw new RaftError('BAD_STORAGE', `persisted log indexes must be contiguous from ${base + 1}`);
        }
        const prevTerm = i === 0 ? baseTerm : log[i - 1].term;
        if (log[i].term < prevTerm) throw new RaftError('BAD_STORAGE', 'persisted log terms must be monotonic');
      }
      this.currentTerm = Math.max(0, Number.isInteger(loaded.currentTerm) ? loaded.currentTerm : 0);
      this.votedFor = typeof loaded.votedFor === 'string' ? loaded.votedFor : null;
      this.snapshotIndex = base;
      this.snapshotTerm = snapshot ? snapshot.lastIncludedTerm : 0;
      this.snapshotData = snapshot ? snapshot.data : null;
      this.log = log;
      const persistedCommit = Number.isInteger(loaded.commitIndex) && loaded.commitIndex >= 0 ? loaded.commitIndex : 0;
      this.commitIndex = Math.min(base + log.length, Math.max(base, persistedCommit));
      this.lastApplied = base;
      this.role = RAFT_ROLES.FOLLOWER;
      this.leaderId = null;
      this._electionDeadline = this._nextElectionDeadline(now);
      if (snapshot && this.applySnapshot) await this.applySnapshot(cloneSnapshot(snapshot));
      this._initialized = true;
      await this._applyCommitted(true);
      return this.stats();
    });
  }

  async start(now = this.clock()) {
    if (!this._initialized) await this.init(now);
    return this._serialize(async () => {
      if (this._closed) throw new RaftError('CLOSED', 'node is closed');
      if (this.role === RAFT_ROLES.LEADER) {
        this._heartbeatDue = now;
        await this._sendHeartbeats(now);
      } else {
        this._electionDeadline = this._nextElectionDeadline(now);
      }
      return this.stats();
    });
  }

  async tick(now = this.clock()) {
    return this._serialize(async () => {
      if (this._closed) throw new RaftError('CLOSED', 'node is closed');
      if (!this._initialized) return this.stats();
      if (this.role === RAFT_ROLES.LEADER) {
        this._expireReadRounds(now);
        if (now >= this._heartbeatDue) {
          this._heartbeatDue = now + this.heartbeatIntervalMs;
          await this._sendHeartbeats(now);
        }
      } else if (now >= this._electionDeadline) {
        await this._startElection(now);
      }
      return this.stats();
    });
  }

  async _startElection(now) {
    const nextTerm = this.currentTerm + 1;
    await this._persistMeta({ currentTerm: nextTerm, votedFor: this.id });
    this.currentTerm = nextTerm;
    this.votedFor = this.id;
    this.role = RAFT_ROLES.CANDIDATE;
    this.leaderId = null;
    this.votes = new Set([this.id]);
    this.electionsStarted += 1;
    this._electionDeadline = this._nextElectionDeadline(now);
    if (this.votes.size >= this.quorum) {
      await this._becomeLeader(now);
      return;
    }
    const msg = {
      type: 'request_vote',
      term: this.currentTerm,
      candidateId: this.id,
      lastLogIndex: this.lastLogIndex,
      lastLogTerm: this.lastLogTerm,
    };
    for (const peer of this.others) this._sendRpc(peer, msg);
  }

  async _becomeLeader(now) {
    this.role = RAFT_ROLES.LEADER;
    this.leaderId = this.id;
    this.votes.clear();
    this.nextIndex = {};
    this.matchIndex = {};
    for (const peer of this.others) {
      this.nextIndex[peer] = this.lastLogIndex + 1;
      this.matchIndex[peer] = 0;
    }
    this.leadersElected += 1;
    // Append a current-term no-op so entries from earlier terms can be committed safely.
    const noop = validateEntry({ index: this.lastLogIndex + 1, term: this.currentTerm, command: { noop: true } });
    await this.storage.appendEntries([cloneEntry(noop)]);
    this.log.push(noop);
    this._heartbeatDue = now + this.heartbeatIntervalMs;
    for (const peer of this.others) this._sendAppend(peer);
    await this._advanceCommit();
  }

  async _sendHeartbeats() {
    if (this.role !== RAFT_ROLES.LEADER) return;
    const readIds = [...this._readRounds.keys()];
    for (const peer of this.others) this._sendAppend(peer, readIds.length ? readIds : null);
  }

  _sendAppend(peer, readIds = null) {
    if (this.role !== RAFT_ROLES.LEADER || !this.others.includes(peer)) return;
    let next = this.nextIndex[peer];
    if (!Number.isInteger(next) || next < 1) next = 1;
    if (next > this.lastLogIndex + 1) next = this.lastLogIndex + 1;
    this.nextIndex[peer] = next;
    const prevIndex = next - 1;
    if (next <= this.snapshotIndex) {
      if (this.snapshotIndex < 1 || this.snapshotData === null) return;
      const snapshotMessage = {
        type: 'install_snapshot',
        term: this.currentTerm,
        leaderId: this.id,
        lastIncludedIndex: this.snapshotIndex,
        lastIncludedTerm: this.snapshotTerm,
        data: normalizeSnapshotData(this.snapshotData),
        leaderCommit: this.commitIndex,
      };
      if (Array.isArray(readIds) && readIds.length) snapshotMessage.readIds = readIds.slice(0, 64);
      this._sendRpc(peer, snapshotMessage);
      return;
    }
    const prevLogTerm = prevIndex === this.snapshotIndex ? this.snapshotTerm : (this._entryAt(prevIndex)?.term || 0);
    const startOffset = next - this.snapshotIndex - 1;
    const entries = this.log.slice(startOffset, startOffset + this.maxAppendEntries).map(cloneEntry);
    const message = {
      type: 'append_entries',
      term: this.currentTerm,
      leaderId: this.id,
      prevLogIndex: prevIndex,
      prevLogTerm,
      entries,
      leaderCommit: this.commitIndex,
    };
    if (Array.isArray(readIds) && readIds.length) message.readIds = readIds.slice(0, 64);
    this._sendRpc(peer, message);
  }

  _expireReadRounds(now) {
    if (!this._readRounds.size) return;
    for (const [id, round] of [...this._readRounds.entries()]) {
      if (now < round.deadline) continue;
      this._readRounds.delete(id);
      round.reject(new RaftError('READ_TIMEOUT', `read-index quorum not confirmed within ${this.readTimeoutMs}ms`));
    }
  }

  _ackReadRounds(readIds, from) {
    if (this.role !== RAFT_ROLES.LEADER || !Array.isArray(readIds)) return;
    for (const id of readIds) {
      if (!Number.isInteger(id)) continue;
      const round = this._readRounds.get(id);
      if (!round || round.term !== this.currentTerm) continue;
      round.acks.add(from);
      if (round.acks.size >= this.quorum) {
        this._readRounds.delete(id);
        round.resolve(round.index);
      }
    }
  }

  async _advanceCommit() {
    if (this.role !== RAFT_ROLES.LEADER) return;
    let newCommit = this.commitIndex;
    for (let n = this.lastLogIndex; n > this.commitIndex; n -= 1) {
      const entry = this._entryAt(n);
      if (!entry || entry.term !== this.currentTerm) continue;
      let replicas = 1;
      for (const peer of this.others) {
        if ((this.matchIndex[peer] || 0) >= n) replicas += 1;
      }
      if (replicas >= this.quorum) { newCommit = n; break; }
    }
    if (newCommit > this.commitIndex) {
      await this._persistMeta({ commitIndex: newCommit });
      this.commitIndex = newCommit;
      await this._applyCommitted(false);
      // Propagate the advanced commit index promptly so followers apply without
      // waiting for the next heartbeat tick.
      if (this.role === RAFT_ROLES.LEADER) {
        for (const peer of this.others) this._sendAppend(peer);
      }
    }
  }

  async _applyCommitted(replay) {
    while (this.lastApplied < this.commitIndex) {
      const entry = this._entryAt(this.lastApplied + 1);
      if (!entry || entry.index !== this.lastApplied + 1) {
        throw new RaftError('BAD_STORAGE', 'log is missing committed entry');
      }
      let result = null;
      let err = null;
      const isNoop = entry.command && typeof entry.command === 'object' && entry.command.noop === true;
      if (!isNoop && this.apply) {
        try { result = await this.apply(cloneEntry(entry)); } catch (e) { err = e; }
      }
      this.lastApplied += 1;
      const pending = this._pending.get(entry.index);
      if (pending) {
        this._pending.delete(entry.index);
        if (err) pending.reject(err);
        else pending.resolve(result);
      }
      if (err) {
        this._applyError = { index: entry.index, term: entry.term, message: String(err && err.message ? err.message : err) };
        if (!replay) { /* deterministic state-machine rejection: command stays in log, caller saw error */ }
      }
    }
    this._resolveAppliedWaiters();
  }

  /**
   * Read-index barrier: confirm leadership with a fresh quorum heartbeat round in the
   * current term and return the commit index observed when the round started. Callers
   * must still wait until `waitApplied(index)` before reading local state.
   */
  async readIndex(now = this.clock()) {
    let resolveOuter;
    let rejectOuter;
    const resultPromise = new Promise((resolve, reject) => { resolveOuter = resolve; rejectOuter = reject; });
    const startPromise = this._serialize(async () => {
      if (this._closed) throw new RaftError('CLOSED', 'node is closed');
      if (!this._initialized) throw new RaftError('NOT_READY', 'call init()/start() before readIndex()');
      if (this.role !== RAFT_ROLES.LEADER) {
        throw new RaftError('NOT_LEADER', `not leader (leaderId=${this.leaderId})`, { leaderId: this.leaderId });
      }
      const index = this.commitIndex;
      if (this.others.length === 0) { resolveOuter(index); return; }
      this._readSeq += 1;
      const id = this._readSeq;
      this._readRounds.set(id, {
        id, term: this.currentTerm, index, acks: new Set([this.id]), deadline: now + this.readTimeoutMs, resolve: resolveOuter, reject: rejectOuter,
      });
      for (const peer of this.others) this._sendAppend(peer, [id]);
    });
    return new Promise((resolve, reject) => {
      startPromise.then(() => resultPromise.then(resolve, reject), reject);
    });
  }

  /**
   * Compact the log up to `lastApplied` by persisting a state-machine snapshot.
   * `dataOrFactory` is JSON-serializable snapshot data, or a (possibly async)
   * factory invoked under the Raft lock with `{ index, term }` so the captured
   * state always matches the compaction point. Requires storage.saveSnapshot().
   */
  async takeSnapshot(dataOrFactory) {
    if (dataOrFactory === undefined) throw new RaftError('BAD_SNAPSHOT', 'snapshot data or factory is required');
    if (typeof dataOrFactory !== 'function') normalizeSnapshotData(dataOrFactory);
    return this._serialize(async () => {
      if (this._closed) throw new RaftError('CLOSED', 'node is closed');
      if (!this._initialized) throw new RaftError('NOT_READY', 'call init()/start() before takeSnapshot()');
      if (typeof this.storage.saveSnapshot !== 'function') {
        throw new RaftError('SNAPSHOT_UNSUPPORTED', 'storage must implement saveSnapshot');
      }
      const index = this.lastApplied;
      if (index <= this.snapshotIndex) return { ...this.stats(), snapshotCreated: false };
      const term = this._termAt(index);
      if (!Number.isInteger(term) || term < 1) throw new RaftError('BAD_STORAGE', `missing term for snapshot index ${index}`);
      const raw = typeof dataOrFactory === 'function'
        ? await dataOrFactory({ index, term, snapshotIndex: this.snapshotIndex })
        : dataOrFactory;
      const snapshot = validateSnapshot({ lastIncludedIndex: index, lastIncludedTerm: term, data: raw });
      await this.storage.saveSnapshot(cloneSnapshot(snapshot));
      const previousBase = this.snapshotIndex;
      this.snapshotIndex = index;
      this.snapshotTerm = term;
      this.snapshotData = snapshot.data;
      this.log.splice(0, index - previousBase);
      return { ...this.stats(), snapshotCreated: true };
    });
  }

  /** Wait until the local state machine has applied at least `index` (leader only). */
  async waitApplied(index) {
    if (!Number.isInteger(index) || index < 0) throw new RangeError('index must be an integer >= 0');
    let resolveOuter;
    let rejectOuter;
    const resultPromise = new Promise((resolve, reject) => { resolveOuter = resolve; rejectOuter = reject; });
    const startPromise = this._serialize(async () => {
      if (this._closed) throw new RaftError('CLOSED', 'node is closed');
      if (!this._initialized) throw new RaftError('NOT_READY', 'call init()/start() before waitApplied()');
      if (this.role !== RAFT_ROLES.LEADER) {
        throw new RaftError('NOT_LEADER', `not leader (leaderId=${this.leaderId})`, { leaderId: this.leaderId });
      }
      if (this.lastApplied >= index) { resolveOuter(this.lastApplied); return; }
      this._appliedWaiters.push({ index, resolve: resolveOuter, reject: rejectOuter });
    });
    return new Promise((resolve, reject) => {
      startPromise.then(() => resultPromise.then(resolve, reject), reject);
    });
  }

  async propose(command, now = this.clock()) {
    if (command === undefined) throw new RaftError('BAD_COMMAND', 'command is required');
    let resolveOuter;
    let rejectOuter;
    const resultPromise = new Promise((resolve, reject) => { resolveOuter = resolve; rejectOuter = reject; });
    const appendPromise = this._serialize(async () => {
      if (this._closed) throw new RaftError('CLOSED', 'node is closed');
      if (!this._initialized) throw new RaftError('NOT_READY', 'call init()/start() before propose()');
      if (this.role !== RAFT_ROLES.LEADER) {
        throw new RaftError('NOT_LEADER', `not leader (leaderId=${this.leaderId})`, { leaderId: this.leaderId });
      }
      const entry = validateEntry({ index: this.lastLogIndex + 1, term: this.currentTerm, command });
      await this.storage.appendEntries([cloneEntry(entry)]);
      this.log.push(entry);
      this._pending.set(entry.index, { resolve: resolveOuter, reject: rejectOuter });
      for (const peer of this.others) this._sendAppend(peer);
      this._heartbeatDue = now + this.heartbeatIntervalMs;
      await this._advanceCommit();
    });
    return new Promise((resolve, reject) => {
      appendPromise.then(() => resultPromise.then(resolve, reject), reject);
    });
  }

  async handleMessage(from, message, now = this.clock()) {
    return this._serialize(async () => {
      if (this._closed) return null;
      if (!this._initialized) return null;
      if (typeof from !== 'string' || !message || typeof message !== 'object') return null;
      if (!this.others.includes(from)) return null;
      this.messagesReceived += 1;
      switch (message.type) {
        case 'request_vote': await this._handleRequestVote(from, message, now); break;
        case 'request_vote_resp': await this._handleRequestVoteResponse(from, message, now); break;
        case 'append_entries': await this._handleAppendEntries(from, message, now); break;
        case 'append_entries_resp': await this._handleAppendEntriesResponse(from, message, now); break;
        case 'install_snapshot': await this._handleInstallSnapshot(from, message, now); break;
        case 'install_snapshot_resp': await this._handleInstallSnapshotResponse(from, message, now); break;
        default: return null;
      }
      return null;
    });
  }

  async _handleRequestVote(from, msg, now) {
    if (msg.candidateId !== from) return;
    const term = Number(msg.term);
    if (!Number.isInteger(term) || term < 0) return;
    if (term < this.currentTerm) {
      this._sendRpc(from, { type: 'request_vote_resp', term: this.currentTerm, voteGranted: false });
      return;
    }
    if (term > this.currentTerm) await this._adoptHigherTerm(term);
    const lastIdx = this.lastLogIndex;
    const lastTerm = this.lastLogTerm;
    const msgLastIdx = Number(msg.lastLogIndex) || 0;
    const msgLastTerm = Number(msg.lastLogTerm) || 0;
    const upToDate = msgLastTerm > lastTerm || (msgLastTerm === lastTerm && msgLastIdx >= lastIdx);
    const canVote = (this.votedFor === null || this.votedFor === msg.candidateId) && upToDate;
    if (canVote) {
      await this._persistMeta({ votedFor: msg.candidateId });
      this.votedFor = msg.candidateId;
      this._electionDeadline = this._nextElectionDeadline(now);
    }
    this._sendRpc(from, { type: 'request_vote_resp', term: this.currentTerm, voteGranted: canVote });
  }

  async _handleRequestVoteResponse(from, msg, now) {
    const term = Number(msg.term);
    if (!Number.isInteger(term) || term < 0) return;
    if (term > this.currentTerm) { await this._adoptHigherTerm(term); return; }
    if (this.role !== RAFT_ROLES.CANDIDATE || term !== this.currentTerm) return;
    if (normalizeBool(msg.voteGranted)) this.votes.add(from);
    if (this.votes.size >= this.quorum) await this._becomeLeader(now);
  }

  async _handleAppendEntries(from, msg, now) {
    if (msg.leaderId !== undefined && msg.leaderId !== from) return;
    const term = Number(msg.term);
    if (!Number.isInteger(term) || term < 0) return;
    const readIds = Array.isArray(msg.readIds)
      ? msg.readIds.filter((id) => Number.isInteger(id) && id >= 1 && id <= 0x7fffffff).slice(0, 64)
      : [];
    const reply = (resp) => {
      if (readIds.length) resp.readIds = readIds;
      this._sendRpc(from, resp);
    };
    if (term < this.currentTerm) {
      reply({ type: 'append_entries_resp', term: this.currentTerm, success: false, conflictIndex: 0 });
      return;
    }
    if (term > this.currentTerm) await this._adoptHigherTerm(term);
    if (this.role !== RAFT_ROLES.FOLLOWER) {
      this._stepDown(this.currentTerm, from, new RaftError('LEADER_CHANGED', 'leader heartbeat observed'));
    }
    this.leaderId = from;
    this._electionDeadline = this._nextElectionDeadline(now);
    const prevIndex = Number(msg.prevLogIndex) || 0;
    if (!Number.isInteger(prevIndex) || prevIndex < 0) return;
    const prevTerm = Number(msg.prevLogTerm) || 0;
    if (prevIndex < this.snapshotIndex) {
      reply({ type: 'append_entries_resp', term: this.currentTerm, success: false, conflictIndex: this.snapshotIndex + 1 });
      return;
    }
    let prevEntryTerm = 0;
    if (prevIndex > 0) {
      if (prevIndex === this.snapshotIndex) {
        prevEntryTerm = this.snapshotTerm;
      } else {
        const prevEntry = this._entryAt(prevIndex);
        if (!prevEntry) {
          reply({ type: 'append_entries_resp', term: this.currentTerm, success: false, conflictIndex: this.lastLogIndex + 1 });
          return;
        }
        prevEntryTerm = prevEntry.term;
      }
    }
    if (prevIndex > this.lastLogIndex || (prevIndex > 0 && prevEntryTerm !== prevTerm)) {
      let conflictIndex = 1;
      if (prevIndex > this.lastLogIndex) conflictIndex = this.lastLogIndex + 1;
      else if (prevIndex > 0 && prevEntryTerm !== prevTerm) {
        let i = prevIndex;
        while (i > this.snapshotIndex + 1) {
          const previous = this._entryAt(i - 1);
          if (!previous || previous.term !== prevEntryTerm) break;
          i -= 1;
        }
        conflictIndex = i;
      }
      reply({
        type: 'append_entries_resp', term: this.currentTerm, success: false, conflictIndex,
      });
      return;
    }
    const incoming = Array.isArray(msg.entries) ? msg.entries : [];
    let matched = 0;
    let suffixStart = null;
    let conflictAt = null;
    for (let i = 0; i < incoming.length; i += 1) {
      let entry;
      try { entry = validateEntry(incoming[i]); } catch { break; }
      if (entry.index !== prevIndex + 1 + i) break;
      const existing = this._entryAt(entry.index);
      if (!existing) { suffixStart = i; break; }
      if (existing.term !== entry.term) { conflictAt = entry.index; suffixStart = i; break; }
      matched = i + 1;
    }
    let lastNewIndex = prevIndex + matched;
    if (suffixStart !== null) {
      if (conflictAt !== null) {
        await this.storage.truncateFrom(conflictAt);
        this.log.length = conflictAt - this.snapshotIndex - 1;
        this._rejectPendingFrom(conflictAt, new RaftError('LEADER_CHANGED', 'log entry overwritten by leader'));
      }
      const suffix = [];
      for (let j = suffixStart; j < incoming.length; j += 1) {
        let entry;
        try { entry = validateEntry(incoming[j]); } catch { break; }
        if (entry.index !== this.lastLogIndex + suffix.length + 1) break;
        suffix.push(entry);
      }
      if (suffix.length) {
        await this.storage.appendEntries(suffix.map(cloneEntry));
        this.log.push(...suffix);
        lastNewIndex = suffix[suffix.length - 1].index;
      }
    }
    const leaderCommit = Number(msg.leaderCommit) || 0;
    const newCommit = Math.min(leaderCommit, lastNewIndex);
    if (newCommit > this.commitIndex) {
      await this._persistMeta({ commitIndex: newCommit });
      this.commitIndex = newCommit;
      await this._applyCommitted(false);
    }
    reply({
      type: 'append_entries_resp', term: this.currentTerm, success: true, matchIndex: lastNewIndex,
    });
  }

  async _handleAppendEntriesResponse(from, msg, now) {
    const term = Number(msg.term);
    if (!Number.isInteger(term) || term < 0) return;
    if (term > this.currentTerm) { await this._adoptHigherTerm(term); return; }
    if (this.role !== RAFT_ROLES.LEADER || term !== this.currentTerm) return;
    this._ackReadRounds(msg.readIds, from);
    if (normalizeBool(msg.success)) {
      const match = Math.min(this.lastLogIndex, Math.max(0, Number(msg.matchIndex) || 0));
      if (match > (this.matchIndex[from] || 0)) this.matchIndex[from] = match;
      this.nextIndex[from] = Math.max(this.nextIndex[from] || 1, match + 1);
      await this._advanceCommit();
      if (this.nextIndex[from] <= this.lastLogIndex) this._sendAppend(from);
    } else {
      let hint = Number(msg.conflictIndex);
      const current = this.nextIndex[from] || 1;
      if (!Number.isInteger(hint) || hint < 1) hint = Math.max(1, current - 1);
      // Never move nextIndex upward on a (possibly stale/duplicate) failure response;
      // always make progress by at least one slot if the hint does not lower it.
      this.nextIndex[from] = Math.max(1, Math.min(hint, current - 1));
      this._heartbeatDue = Math.min(this._heartbeatDue, now);
      this._sendAppend(from);
    }
  }

  async _handleInstallSnapshot(from, msg, now) {
    if (msg.leaderId !== undefined && msg.leaderId !== from) return;
    const term = Number(msg.term);
    if (!Number.isInteger(term) || term < 0) return;
    const readIds = Array.isArray(msg.readIds)
      ? msg.readIds.filter((id) => Number.isInteger(id) && id >= 1 && id <= 0x7fffffff).slice(0, 64)
      : [];
    const reply = (resp) => {
      if (readIds.length) resp.readIds = readIds;
      this._sendRpc(from, resp);
    };
    if (term < this.currentTerm) {
      reply({ type: 'install_snapshot_resp', term: this.currentTerm, success: false, matchIndex: 0 });
      return;
    }
    if (term > this.currentTerm) await this._adoptHigherTerm(term);
    if (this.role !== RAFT_ROLES.FOLLOWER) {
      this._stepDown(this.currentTerm, from, new RaftError('LEADER_CHANGED', 'leader snapshot observed'));
    }
    this.leaderId = from;
    this._electionDeadline = this._nextElectionDeadline(now);
    const idx = Number(msg.lastIncludedIndex);
    const includedTerm = Number(msg.lastIncludedTerm);
    if (!Number.isInteger(idx) || idx < 1 || !Number.isInteger(includedTerm) || includedTerm < 0) return;
    let snapshot;
    try {
      snapshot = validateSnapshot({ lastIncludedIndex: idx, lastIncludedTerm: includedTerm, data: msg.data });
    } catch {
      return;
    }
    if (idx <= this.commitIndex) {
      reply({ type: 'install_snapshot_resp', term: this.currentTerm, success: true, matchIndex: this.commitIndex });
      return;
    }
    if (typeof this.storage.saveSnapshot !== 'function') {
      reply({ type: 'install_snapshot_resp', term: this.currentTerm, success: false, matchIndex: 0 });
      return;
    }
    await this.storage.saveSnapshot(cloneSnapshot(snapshot));
    // Everything above idx was uncommitted locally (idx > commitIndex), so any
    // suffix is safe to discard; the leader will resend entries from idx+1.
    if (this.lastLogIndex > idx) await this.storage.truncateFrom(idx + 1);
    await this._persistMeta({ commitIndex: idx });
    this.snapshotIndex = idx;
    this.snapshotTerm = includedTerm;
    this.snapshotData = snapshot.data;
    this.log = [];
    this.commitIndex = idx;
    this.lastApplied = idx;
    if (this.applySnapshot) await this.applySnapshot(cloneSnapshot(snapshot));
    reply({ type: 'install_snapshot_resp', term: this.currentTerm, success: true, matchIndex: idx });
  }

  async _handleInstallSnapshotResponse(from, msg, now) {
    const term = Number(msg.term);
    if (!Number.isInteger(term) || term < 0) return;
    if (term > this.currentTerm) { await this._adoptHigherTerm(term); return; }
    if (this.role !== RAFT_ROLES.LEADER || term !== this.currentTerm) return;
    this._ackReadRounds(msg.readIds, from);
    if (normalizeBool(msg.success)) {
      const match = Math.min(this.lastLogIndex, Math.max(0, Number(msg.matchIndex) || 0));
      if (match > (this.matchIndex[from] || 0)) this.matchIndex[from] = match;
      this.nextIndex[from] = Math.max(this.nextIndex[from] || 1, match + 1);
      await this._advanceCommit();
      if (this.nextIndex[from] <= this.lastLogIndex) this._sendAppend(from);
    } else {
      // Follower rejected/could not persist the snapshot: retry on later heartbeats.
      this._heartbeatDue = Math.min(this._heartbeatDue, now);
    }
  }

  async close() {
    return this._serialize(async () => {
      if (this._closed) return;
      this._closed = true;
      const err = new RaftError('CLOSED', 'node closed');
      this._rejectPendingFrom(0, err);
      this._rejectReadRounds(err);
      this._rejectAppliedWaiters(err);
    });
  }

  stats() {
    return {
      id: this.id,
      role: this.role,
      currentTerm: this.currentTerm,
      term: this.currentTerm,
      votedFor: this.votedFor,
      leaderId: this.leaderId,
      commitIndex: this.commitIndex,
      lastApplied: this.lastApplied,
      lastLogIndex: this.lastLogIndex,
      lastLogTerm: this.lastLogTerm,
      snapshotIndex: this.snapshotIndex,
      snapshotTerm: this.snapshotTerm,
      logLength: this.log.length,
      quorum: this.quorum,
      peers: this.peers.slice(),
      pendingProposals: this._pending.size,
      pendingReads: this._readRounds.size,
      appliedWaiters: this._appliedWaiters.length,
      initialized: this._initialized,
      closed: this._closed,
      messagesSent: this.messagesSent,
      messagesReceived: this.messagesReceived,
      sendFailures: this.sendFailures,
      electionsStarted: this.electionsStarted,
      leadersElected: this.leadersElected,
      lastApplyError: this._applyError,
    };
  }
}

/** Deterministic PRNG factory for tests/demos (xorshift32 over a 32-bit seed). */
export function seededRandom(seed = 1) {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state ^= (state << 13) >>> 0;
    state ^= state >>> 17;
    state ^= (state << 5) >>> 0;
    state >>>= 0;
    return state / 0x100000000;
  };
}

/** Derive a deterministic default replica id set for a 3-node reference cluster. */
export function defaultRaftPeerIds(size = 3, prefix = 'raft') {
  if (!Number.isInteger(size) || size < 1 || size > 16) throw new RangeError('size must be 1..16');
  return Array.from({ length: size }, (_, i) => `${prefix}-${i}`);
}

export function defaultLedgerSeed() {
  return blake3('pummel-chain:ledger:default-seed');
}