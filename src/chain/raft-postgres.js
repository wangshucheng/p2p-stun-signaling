/**
 * PostgreSQL-backed RaftStorage (Node-only reference) for RaftNode / RaftLedgerReplica.
 *
 * Tables (created by init()):
 *   <namespace>_meta(replica_id TEXT PRIMARY KEY, current_term BIGINT NOT NULL,
 *                     voted_for TEXT, commit_index BIGINT NOT NULL)
 *   <namespace>_log (replica_id TEXT NOT NULL, log_index BIGINT NOT NULL,
 *                    term BIGINT NOT NULL, command JSONB NOT NULL,
 *                    PRIMARY KEY (replica_id, log_index))
 *   <namespace>_snapshot (replica_id TEXT PRIMARY KEY, last_included_index BIGINT NOT NULL,
 *                         last_included_term BIGINT NOT NULL, data JSONB NOT NULL)
 *
 * All mutations are single SQL statements (meta upsert / multi-row log upsert / tail delete /
 * snapshot upsert followed by prefix delete). Snapshot persistence is crash-safe by ordering:
 * the snapshot row is written before compacted log rows are deleted, and load() ignores any
 * stale log rows at or below last_included_index.
 * Values are escaped via sqlQuote after strict validation; identifiers via sqlIdent.
 * The Raft node awaits these methods before acknowledging votes/AppendEntries, preserving
 * Raft's persistence-before-response requirement. No transactions/migrations/pooling are
 * implemented (reference scope); callers can inject a shared PostgresClient.
 */
import { PostgresClient, PostgresError, sqlIdent, sqlQuote } from './postgres.js';

function requireReplicaId(replicaId) {
  if (typeof replicaId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(replicaId)) {
    throw new RangeError('replicaId must match [A-Za-z0-9_.:-]{1,64}');
  }
  return replicaId;
}

function requireInt(value, name, min = 0) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new RangeError(`${name} must be an integer >= ${min}`);
  return n;
}

function validateEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
  const index = requireInt(entry.index, 'entry.index', 1);
  const term = requireInt(entry.term, 'entry.term', 0);
  if (entry.command === undefined) throw new TypeError('entry.command is required');
  let json;
  try { json = JSON.stringify(entry.command); } catch (err) { throw new TypeError(`entry.command must be JSON-serializable: ${err.message}`); }
  if (json === undefined) throw new TypeError('entry.command must be JSON-serializable');
  return { index, term, command: JSON.parse(json) };
}

function parseCommandCell(value) {
  if (value === null || value === undefined) throw new PostgresError('raft log command is null');
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch (err) {
    throw new PostgresError(`invalid persisted raft command JSON: ${err.message}`);
  }
}

export class PostgresRaftStorage {
  constructor({
    replicaId,
    client = null,
    namespace = 'pummel_raft',
    ...clientOptions
  } = {}) {
    this.replicaId = requireReplicaId(replicaId);
    if (typeof namespace !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,48}$/.test(namespace)) {
      throw new RangeError('namespace must be a valid SQL identifier prefix');
    }
    this.namespace = namespace;
    this.metaTable = `${namespace}_meta`;
    this.logTable = `${namespace}_log`;
    this.snapshotTable = `${namespace}_snapshot`;
    this._ownsClient = !client;
    if (client) {
      if (typeof client.query !== 'function') throw new TypeError('client must expose query(sql)');
      this.client = client;
    } else {
      this.client = new PostgresClient(clientOptions);
    }
    this._ready = false;
    this._initPromise = null;
  }

  async _ensureReady() {
    if (this._ready) return;
    if (!this._initPromise) this._initPromise = this._createSchema().then(() => { this._ready = true; }).finally(() => { this._initPromise = null; });
    return this._initPromise;
  }

  async _createSchema() {
    await this.client.query(`CREATE TABLE IF NOT EXISTS ${sqlIdent(this.metaTable)} (
      replica_id TEXT PRIMARY KEY,
      current_term BIGINT NOT NULL,
      voted_for TEXT,
      commit_index BIGINT NOT NULL
    )`);
    await this.client.query(`CREATE TABLE IF NOT EXISTS ${sqlIdent(this.logTable)} (
      replica_id TEXT NOT NULL,
      log_index BIGINT NOT NULL,
      term BIGINT NOT NULL,
      command JSONB NOT NULL,
      primary key (replica_id, log_index)
    )`);
    await this.client.query(`CREATE TABLE IF NOT EXISTS ${sqlIdent(this.snapshotTable)} (
      replica_id TEXT PRIMARY KEY,
      last_included_index BIGINT NOT NULL,
      last_included_term BIGINT NOT NULL,
      data JSONB NOT NULL
    )`);
  }

  async init() {
    await this._ensureReady();
    return {
      ok: true,
      metaTable: this.metaTable,
      logTable: this.logTable,
      snapshotTable: this.snapshotTable,
      replicaId: this.replicaId,
    };
  }

  async load() {
    await this._ensureReady();
    const metaRes = await this.client.query(
      `SELECT current_term, voted_for, commit_index FROM ${sqlIdent(this.metaTable)} `
      + `WHERE replica_id = ${sqlQuote(this.replicaId)}`,
    );
    const metaRow = metaRes.rows && metaRes.rows[0];
    const snapshotRes = await this.client.query(
      `SELECT last_included_index, last_included_term, data FROM ${sqlIdent(this.snapshotTable)} `
      + `WHERE replica_id = ${sqlQuote(this.replicaId)}`,
    );
    const snapshotRow = snapshotRes.rows && snapshotRes.rows[0];
    let snapshot = null;
    if (snapshotRow) {
      const lastIncludedIndex = Number(snapshotRow.last_included_index);
      const lastIncludedTerm = Number(snapshotRow.last_included_term);
      if (!Number.isInteger(lastIncludedIndex) || lastIncludedIndex < 1) throw new PostgresError('corrupt raft snapshot index');
      if (!Number.isInteger(lastIncludedTerm) || lastIncludedTerm < 0) throw new PostgresError('corrupt raft snapshot term');
      snapshot = { lastIncludedIndex, lastIncludedTerm, data: parseCommandCell(snapshotRow.data) };
    }
    const logRes = await this.client.query(
      `SELECT log_index, term, command FROM ${sqlIdent(this.logTable)} `
      + `WHERE replica_id = ${sqlQuote(this.replicaId)} ORDER BY log_index ASC`,
    );
    const base = snapshot ? snapshot.lastIncludedIndex : 0;
    const log = (logRes.rows || []).map((row) => {
      const entry = {
        index: Number(row.log_index),
        term: Number(row.term),
        command: parseCommandCell(row.command),
      };
      if (!Number.isInteger(entry.index) || entry.index < 1) throw new PostgresError('corrupt raft log_index');
      if (!Number.isInteger(entry.term) || entry.term < 0) throw new PostgresError('corrupt raft log term');
      return entry;
    }).filter((entry) => entry.index > base);
    for (let i = 0; i < log.length; i += 1) {
      if (log[i].index !== base + i + 1) {
        throw new PostgresError(`persisted raft log is not contiguous from index ${base + 1}`);
      }
    }
    if (!metaRow) {
      if (log.length || snapshot) throw new PostgresError('raft log/snapshot rows exist without meta row');
      return { currentTerm: 0, votedFor: null, commitIndex: 0, log: [], snapshot: null };
    }
    return {
      currentTerm: Number(metaRow.current_term) || 0,
      votedFor: metaRow.voted_for === null || metaRow.voted_for === undefined ? null : String(metaRow.voted_for),
      commitIndex: Number(metaRow.commit_index) || 0,
      log,
      snapshot,
    };
  }

  async saveMeta({ currentTerm, votedFor = null, commitIndex = 0 }) {
    await this._ensureReady();
    const term = requireInt(currentTerm, 'currentTerm', 0);
    const commit = requireInt(commitIndex, 'commitIndex', 0);
    if (votedFor !== null && (typeof votedFor !== 'string' || !votedFor)) {
      throw new TypeError('votedFor must be a non-empty string or null');
    }
    await this.client.query(
      `INSERT INTO ${sqlIdent(this.metaTable)} (replica_id, current_term, voted_for, commit_index) `
      + `VALUES (${sqlQuote(this.replicaId)}, ${term}, ${sqlQuote(votedFor)}, ${commit}) `
      + 'ON CONFLICT (replica_id) DO UPDATE SET '
      + 'current_term = EXCLUDED.current_term, voted_for = EXCLUDED.voted_for, commit_index = EXCLUDED.commit_index',
    );
  }

  async appendEntries(entries) {
    await this._ensureReady();
    if (!Array.isArray(entries) || entries.length === 0) throw new TypeError('entries must be a non-empty array');
    const validated = entries.map(validateEntry);
    // Within one batch indexes must be strictly increasing.
    for (let i = 1; i < validated.length; i += 1) {
      if (validated[i].index <= validated[i - 1].index) throw new RangeError('entries must be ordered by increasing index');
    }
    const values = validated.map((entry) => (
      `(${sqlQuote(this.replicaId)}, ${entry.index}, ${entry.term}, ${sqlQuote(JSON.stringify(entry.command))}::jsonb)`
    )).join(', ');
    await this.client.query(
      `INSERT INTO ${sqlIdent(this.logTable)} (replica_id, log_index, term, command) VALUES ${values} `
      + 'ON CONFLICT (replica_id, log_index) DO UPDATE SET term = EXCLUDED.term, command = EXCLUDED.command',
    );
  }

  async truncateFrom(index) {
    await this._ensureReady();
    const idx = requireInt(index, 'index', 1);
    await this.client.query(
      `DELETE FROM ${sqlIdent(this.logTable)} `
      + `WHERE replica_id = ${sqlQuote(this.replicaId)} AND log_index >= ${idx}`,
    );
  }

  async saveSnapshot(snapshot) {
    await this._ensureReady();
    if (!snapshot || typeof snapshot !== 'object') throw new TypeError('snapshot must be an object');
    const lastIncludedIndex = requireInt(snapshot.lastIncludedIndex, 'lastIncludedIndex', 1);
    const lastIncludedTerm = requireInt(snapshot.lastIncludedTerm, 'lastIncludedTerm', 0);
    if (snapshot.data === undefined) throw new TypeError('snapshot.data is required');
    let json;
    try { json = JSON.stringify(snapshot.data); } catch (err) { throw new TypeError(`snapshot.data must be JSON-serializable: ${err.message}`); }
    if (json === undefined) throw new TypeError('snapshot.data must be JSON-serializable');
    // Write the snapshot row first; then compact log rows. If the second statement fails,
    // load() still filters entries at/below lastIncludedIndex, so the state remains consistent.
    await this.client.query(
      `INSERT INTO ${sqlIdent(this.snapshotTable)} (replica_id, last_included_index, last_included_term, data) `
      + `VALUES (${sqlQuote(this.replicaId)}, ${lastIncludedIndex}, ${lastIncludedTerm}, ${sqlQuote(json)}::jsonb) `
      + 'ON CONFLICT (replica_id) DO UPDATE SET '
      + 'last_included_index = EXCLUDED.last_included_index, last_included_term = EXCLUDED.last_included_term, data = EXCLUDED.data',
    );
    await this.client.query(
      `DELETE FROM ${sqlIdent(this.logTable)} `
      + `WHERE replica_id = ${sqlQuote(this.replicaId)} AND log_index <= ${lastIncludedIndex}`,
    );
  }

  async close() {
    if (this._ownsClient && typeof this.client.end === 'function') await this.client.end();
  }
}