/**
 * PostgreSQL-backed RaftStorage (Node-only) for RaftNode / RaftLedgerReplica.
 *
 * Tables (created by init()):
 *   <namespace>_schema_migrations(version INT PRIMARY KEY, name TEXT NOT NULL,
 *                                 applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())
 *   <namespace>_meta(replica_id TEXT PRIMARY KEY, current_term BIGINT NOT NULL,
 *                     voted_for TEXT, commit_index BIGINT NOT NULL)
 *   <namespace>_log (replica_id TEXT NOT NULL, log_index BIGINT NOT NULL,
 *                    term BIGINT NOT NULL, command JSONB NOT NULL,
 *                    PRIMARY KEY (replica_id, log_index))
 *   <namespace>_snapshot (replica_id TEXT PRIMARY KEY, last_included_index BIGINT NOT NULL,
 *                         last_included_term BIGINT NOT NULL, data JSONB NOT NULL)
 *
 * init() records schema migrations in `<namespace>_schema_migrations`; existing
 * pre-migration tables are adopted idempotently (CREATE TABLE IF NOT EXISTS + applied
 * migration row). When the client exposes transaction() (PostgresClient/PostgresPool), the
 * whole migration runs in one transaction guarded by a namespace-keyed
 * `pg_advisory_xact_lock`, so several nodes/processes starting concurrently against a
 * fresh schema serialize instead of racing `CREATE TABLE IF NOT EXISTS` (PostgreSQL can
 * raise 23505 on pg_type_typname_nsp_index for concurrent DDL even with IF NOT EXISTS).
 * Injected clients without transaction() keep the legacy sequential fallback (not
 * cross-process serialized). `load()` runs in a REPEATABLE READ READ ONLY transaction when
 * the injected client exposes transaction() (PostgresClient/PostgresPool do); `saveSnapshot()`
 * writes the snapshot row and deletes compacted log rows in one transaction so a crash
 * or SQL error never leaves a half-applied compaction. Injected clients without
 * transaction() fall back to the legacy sequential statements.
 *
 * Connection-class failures (SQLSTATE 08xxx/53xxx/57P01-03, socket resets/timeouts) are
 * retried up to `queryRetries` (default 2) with `retryDelayMs` spacing; SQL errors such as
 * syntax/constraint violations are never retried. Values are escaped via sqlQuote after
 * strict validation; identifiers via sqlIdent. Still not implemented: extended query
 * protocol/prepared statements, COPY, LISTEN/NOTIFY, binary/OID type decoding, multi-host
 * routing, or schema rollback/down migrations.
 */
import { PostgresClient, PostgresError, isRetryablePostgresError, sqlIdent, sqlQuote } from './postgres.js';

export const RAFT_PG_SCHEMA_VERSION = 1;

// First key of PostgreSQL's two-int4 advisory lock space for Raft schema migrations
// (ASCII 'PPML'); the second key is a stable FNV-1a hash of the namespace.
const SCHEMA_ADVISORY_LOCK_CLASS = 0x50504d4c;

function schemaAdvisoryLockKey(namespace) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < namespace.length; i += 1) {
    hash ^= namespace.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash | 0;
}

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class PostgresRaftStorage {
  constructor({
    replicaId,
    client = null,
    namespace = 'pummel_raft',
    queryRetries = 2,
    retryDelayMs = 50,
    ...clientOptions
  } = {}) {
    this.replicaId = requireReplicaId(replicaId);
    if (typeof namespace !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,48}$/.test(namespace)) {
      throw new RangeError('namespace must be a valid SQL identifier prefix');
    }
    if (!Number.isInteger(queryRetries) || queryRetries < 0 || queryRetries > 10) {
      throw new RangeError('queryRetries must be an integer 0..10');
    }
    if (typeof retryDelayMs !== 'number' || !Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
      throw new RangeError('retryDelayMs must be a finite number >= 0');
    }
    this.namespace = namespace;
    this.metaTable = `${namespace}_meta`;
    this.logTable = `${namespace}_log`;
    this.snapshotTable = `${namespace}_snapshot`;
    this.migrationTable = `${namespace}_schema_migrations`;
    this.queryRetries = queryRetries;
    this.retryDelayMs = retryDelayMs;
    this.schemaVersion = 0;
    this._ownsClient = !client;
    if (client) {
      if (typeof client.query !== 'function') throw new TypeError('client must expose query(sql)');
      this.client = client;
    } else {
      this.client = new PostgresClient(clientOptions);
    }
    this._migrations = [
      {
        version: 1,
        name: 'initial_raft_tables',
        statements: [
          `CREATE TABLE IF NOT EXISTS ${sqlIdent(this.metaTable)} (
      replica_id TEXT PRIMARY KEY,
      current_term BIGINT NOT NULL,
      voted_for TEXT,
      commit_index BIGINT NOT NULL
    )`,
          `CREATE TABLE IF NOT EXISTS ${sqlIdent(this.logTable)} (
      replica_id TEXT NOT NULL,
      log_index BIGINT NOT NULL,
      term BIGINT NOT NULL,
      command JSONB NOT NULL,
      primary key (replica_id, log_index)
    )`,
          `CREATE TABLE IF NOT EXISTS ${sqlIdent(this.snapshotTable)} (
      replica_id TEXT PRIMARY KEY,
      last_included_index BIGINT NOT NULL,
      last_included_term BIGINT NOT NULL,
      data JSONB NOT NULL
    )`,
        ],
      },
    ];
    this._ready = false;
    this._initPromise = null;
  }

  async _retry(fn) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= this.queryRetries || !isRetryablePostgresError(err)) throw err;
        if (this._ownsClient && typeof this.client.destroy === 'function') this.client.destroy();
        if (this.retryDelayMs > 0) await sleep(this.retryDelayMs);
      }
    }
  }

  _query(sql) {
    return this._retry(() => this.client.query(sql));
  }

  _transaction(fn, options = {}) {
    return this._retry(async () => {
      if (typeof this.client.transaction === 'function') {
        return this.client.transaction(fn, options);
      }
      // Injected clients without transaction support keep the legacy sequential behavior.
      return fn({ query: (sql) => this.client.query(sql) });
    });
  }

  async _ensureReady() {
    if (this._ready) return;
    if (!this._initPromise) this._initPromise = this._createSchema().then(() => { this._ready = true; }).finally(() => { this._initPromise = null; });
    return this._initPromise;
  }

  async _createSchema() {
    const useLock = typeof this.client.transaction === 'function';
    const run = async (runner) => {
      if (useLock) {
        await runner.query(
          `SELECT pg_advisory_xact_lock(${SCHEMA_ADVISORY_LOCK_CLASS}, ${schemaAdvisoryLockKey(this.namespace)})`,
        );
      }
      await runner.query(`CREATE TABLE IF NOT EXISTS ${sqlIdent(this.migrationTable)} (
      version INT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
      const appliedRes = await runner.query(`SELECT version FROM ${sqlIdent(this.migrationTable)} ORDER BY version ASC`);
      const applied = new Set((appliedRes.rows || []).map((row) => Number(row.version)));
      let latest = 0;
      for (const migration of this._migrations) {
        if (applied.has(migration.version)) {
          latest = Math.max(latest, migration.version);
          continue;
        }
        for (const stmt of migration.statements) await runner.query(stmt);
        await runner.query(
          `INSERT INTO ${sqlIdent(this.migrationTable)} (version, name) `
          + `VALUES (${migration.version}, ${sqlQuote(migration.name)}) ON CONFLICT (version) DO NOTHING`,
        );
        applied.add(migration.version);
        latest = Math.max(latest, migration.version);
      }
      return latest;
    };
    this.schemaVersion = await this._transaction(run, {});
  }

  async init() {
    await this._ensureReady();
    return {
      ok: true,
      metaTable: this.metaTable,
      logTable: this.logTable,
      snapshotTable: this.snapshotTable,
      migrationTable: this.migrationTable,
      schemaVersion: this.schemaVersion,
      replicaId: this.replicaId,
      migrations: this._migrations.map((m) => ({ version: m.version, name: m.name })),
    };
  }

  async _loadFrom(runner) {
    const metaRes = await runner.query(
      `SELECT current_term, voted_for, commit_index FROM ${sqlIdent(this.metaTable)} `
      + `WHERE replica_id = ${sqlQuote(this.replicaId)}`,
    );
    const metaRow = metaRes.rows && metaRes.rows[0];
    const snapshotRes = await runner.query(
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
    const logRes = await runner.query(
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

  async load() {
    await this._ensureReady();
    return this._transaction(
      (runner) => this._loadFrom(runner),
      { isolationLevel: 'REPEATABLE READ', readOnly: true },
    );
  }

  async saveMeta({ currentTerm, votedFor = null, commitIndex = 0 }) {
    await this._ensureReady();
    const term = requireInt(currentTerm, 'currentTerm', 0);
    const commit = requireInt(commitIndex, 'commitIndex', 0);
    if (votedFor !== null && (typeof votedFor !== 'string' || !votedFor)) {
      throw new TypeError('votedFor must be a non-empty string or null');
    }
    await this._query(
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
    await this._query(
      `INSERT INTO ${sqlIdent(this.logTable)} (replica_id, log_index, term, command) VALUES ${values} `
      + 'ON CONFLICT (replica_id, log_index) DO UPDATE SET term = EXCLUDED.term, command = EXCLUDED.command',
    );
  }

  async truncateFrom(index) {
    await this._ensureReady();
    const idx = requireInt(index, 'index', 1);
    await this._query(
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
    // Atomic when the client supports transactions (PostgresClient / PostgresPool):
    // either both the snapshot row and the log compaction commit, or neither does.
    await this._transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${sqlIdent(this.snapshotTable)} (replica_id, last_included_index, last_included_term, data) `
        + `VALUES (${sqlQuote(this.replicaId)}, ${lastIncludedIndex}, ${lastIncludedTerm}, ${sqlQuote(json)}::jsonb) `
        + 'ON CONFLICT (replica_id) DO UPDATE SET '
        + 'last_included_index = EXCLUDED.last_included_index, last_included_term = EXCLUDED.last_included_term, data = EXCLUDED.data',
      );
      await tx.query(
        `DELETE FROM ${sqlIdent(this.logTable)} `
        + `WHERE replica_id = ${sqlQuote(this.replicaId)} AND log_index <= ${lastIncludedIndex}`,
      );
    }, {});
  }

  async close() {
    if (this._ownsClient && typeof this.client.end === 'function') await this.client.end();
  }
}