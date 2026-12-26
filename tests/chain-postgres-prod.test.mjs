import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PostgresClient, PostgresPool, PostgresError, isRetryablePostgresError,
} from '../src/chain/postgres.js';
import { PostgresRaftStorage, RAFT_PG_SCHEMA_VERSION } from '../src/chain/raft-postgres.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Minimal trust-auth PostgreSQL wire server for client/pool/server tests
// ---------------------------------------------------------------------------

function pgI32(n) {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n, 0);
  return b;
}
function pgCstr(s) { return Buffer.concat([Buffer.from(String(s), 'utf8'), Buffer.from([0])]); }
function pgFrame(type, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(5);
  head.writeUInt8(type.charCodeAt(0), 0);
  head.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([head, payload]);
}
function pgField(code, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return Buffer.concat([Buffer.from(code, 'ascii'), pgCstr(value)]);
}
function pgErrorResponse(err) {
  const payload = Buffer.concat([
    pgField('S', err.severity || 'ERROR'),
    pgField('C', err.code || 'XX000'),
    pgField('M', err.message || 'error'),
    pgField('D', err.detail),
    pgField('H', err.hint),
    pgField('s', err.schema),
    pgField('t', err.table),
    pgField('n', err.constraint),
    Buffer.from([0]),
  ]);
  return pgFrame('E', payload);
}
function pgRowDescription(names) {
  const parts = [Buffer.alloc(2)];
  parts[0].writeInt16BE(names.length, 0);
  for (const name of names) {
    const meta = Buffer.alloc(18);
    meta.writeInt32BE(0, 0);
    meta.writeInt16BE(0, 4);
    meta.writeInt32BE(25, 6);
    meta.writeInt16BE(-1, 10);
    meta.writeInt32BE(-1, 12);
    meta.writeInt16BE(0, 16);
    parts.push(pgCstr(name), meta);
  }
  return pgFrame('T', Buffer.concat(parts));
}
function pgDataRow(values) {
  const parts = [Buffer.alloc(2)];
  parts[0].writeInt16BE(values.length, 0);
  for (const value of values) {
    if (value === null || value === undefined) parts.push(pgI32(-1));
    else {
      const b = Buffer.from(String(value), 'utf8');
      parts.push(pgI32(b.length), b);
    }
  }
  return pgFrame('D', Buffer.concat(parts));
}

class SimplePgServer {
  constructor(handler = null) {
    this.handler = handler;
    this.authGate = null;
    this.server = net.createServer((socket) => this._handleSocket(socket));
    this.sockets = new Set();
    this.connections = 0;
    this.queries = [];
    this.active = 0;
    this.maxActive = 0;
    this.port = null;
  }

  async listen() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this.port;
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }

  _default(sql) {
    const trimmed = sql.trim();
    const upper = trimmed.toUpperCase();
    if (upper.startsWith('BEGIN')) return { txStart: true, command: 'BEGIN' };
    if (upper === 'COMMIT') return { txEnd: true, command: 'COMMIT' };
    if (upper === 'ROLLBACK') return { txEnd: true, command: 'ROLLBACK' };
    if (upper.includes('_SCHEMA_MIGRATIONS') && upper.startsWith('SELECT')) {
      return { columns: ['version'], rows: [], command: 'SELECT 0' };
    }
    if (upper.startsWith('SELECT CURRENT_TERM')) {
      return { columns: ['current_term', 'voted_for', 'commit_index'], rows: [], command: 'SELECT 0' };
    }
    if (upper.startsWith('SELECT LAST_INCLUDED_INDEX')) {
      return { columns: ['last_included_index', 'last_included_term', 'data'], rows: [], command: 'SELECT 0' };
    }
    if (upper.startsWith('SELECT LOG_INDEX')) {
      return { columns: ['log_index', 'term', 'command'], rows: [], command: 'SELECT 0' };
    }
    if (upper.startsWith('SELECT')) return { columns: ['?column?'], rows: [['1']], command: 'SELECT 1' };
    if (upper.startsWith('CREATE')) return { command: 'CREATE TABLE' };
    const first = upper.split(/\s+/)[0] || 'OK';
    if (first === 'INSERT') return { command: 'INSERT 0 1' };
    if (first === 'DELETE') return { command: 'DELETE 0' };
    return { command: first };
  }

  _handleSocket(socket) {
    const connId = ++this.connections;
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    let started = false;
    let txOpen = false;
    let queue = Promise.resolve();

    const respond = async (sql) => {
      let spec = this.handler ? await this.handler(sql, { connId, server: this }) : null;
      if (!spec) spec = this._default(sql);
      if (spec.delayMs) await new Promise((resolve) => setTimeout(resolve, spec.delayMs));
      if (socket.destroyed) return;
      if (spec.drop) { socket.destroy(); return; }
      if (spec.error) {
        socket.write(pgErrorResponse(spec.error));
        socket.write(pgFrame('Z', Buffer.from([txOpen ? 0x45 : 0x49])));
        return;
      }
      if (spec.txStart) txOpen = true;
      if (spec.txEnd) txOpen = false;
      if (spec.columns) socket.write(pgRowDescription(spec.columns));
      for (const row of spec.rows || []) socket.write(pgDataRow(row));
      socket.write(pgFrame('C', pgCstr(spec.command || 'OK')));
      socket.write(pgFrame('Z', Buffer.from([txOpen ? 0x54 : 0x49])));
    };

    const handleQuery = (sql) => {
      const task = async () => {
        this.queries.push({ sql, connId });
        this.active += 1;
        if (this.active > this.maxActive) this.maxActive = this.active;
        try { await respond(sql); } catch { if (!socket.destroyed) socket.destroy(); } finally { this.active -= 1; }
      };
      const p = queue.then(task, task);
      queue = p.then(() => undefined, () => undefined);
    };

    socket.on('data', (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          const len = buffer.readInt32BE(0);
          if (buffer.length < len) return;
          const packet = buffer.subarray(0, len);
          buffer = buffer.subarray(len);
          if (packet.length >= 8 && packet.readInt32BE(4) === 80877103) {
            socket.write(Buffer.from('N'));
            continue;
          }
          started = true;
          const sendStartupResponse = () => {
            if (socket.destroyed) return;
            socket.write(pgFrame('R', pgI32(0)));
            socket.write(pgFrame('S', Buffer.concat([pgCstr('client_encoding'), pgCstr('UTF8')])));
            const k = Buffer.alloc(8);
            k.writeInt32BE(111, 0);
            k.writeInt32BE(222, 4);
            socket.write(pgFrame('K', k));
            socket.write(pgFrame('Z', Buffer.from([0x49])));
          };
          if (this.authGate) this.authGate.then(sendStartupResponse, sendStartupResponse);
          else sendStartupResponse();
          continue;
        }
        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0]);
        const len = buffer.readInt32BE(1);
        if (len < 4) { socket.destroy(); return; }
        const total = 1 + len;
        if (buffer.length < total) return;
        const payload = buffer.subarray(5, total);
        buffer = buffer.subarray(total);
        if (type === 'Q') {
          const end = payload.indexOf(0);
          const sql = payload.subarray(0, end >= 0 ? end : payload.length).toString('utf8');
          handleQuery(sql);
        } else if (type === 'X') {
          socket.end();
          return;
        }
      }
    });
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await sleep(1);
  }
}

// ---------------------------------------------------------------------------
// 1. Transactions, rollback, queue isolation, validation
// ---------------------------------------------------------------------------

test('PostgresClient transaction commits, rolls back, serializes outside queries and validates inputs', async () => {
  const server = new SimplePgServer((sql) => {
    if (sql === 'SELECT TX_A') return { columns: ['v'], rows: [['A']], command: 'SELECT 1' };
    if (sql === 'SELECT TX_B') return { columns: ['v'], rows: [['B']], command: 'SELECT 1' };
    if (sql === 'SELECT BAD_TX_SQL') return { error: { message: 'bad tx sql', code: '42601' } };
    return null;
  });
  const port = await server.listen();
  const client = new PostgresClient({ host: '127.0.0.1', port, user: 'alice', queryTimeoutMs: 1000 });
  try {
    let txCaptured = null;
    const txPromise = client.transaction(async (tx) => {
      txCaptured = tx;
      const a = await tx.query('SELECT TX_A');
      await sleep(15);
      const b = await tx.query('SELECT TX_B');
      return [a.rows[0].v, b.rows[0].v];
    }, { isolationLevel: 'repeatable read', readOnly: true });
    await sleep(2);
    const outside = client.query('SELECT OUTSIDE');
    const [txResult, outsideResult] = await Promise.all([txPromise, outside]);
    assert.deepEqual(txResult, ['A', 'B']);
    assert.equal(outsideResult.rows[0]['?column?'], '1');
    const sqls = server.queries.map((q) => q.sql);
    const beginIdx = sqls.indexOf('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const aIdx = sqls.indexOf('SELECT TX_A');
    const bIdx = sqls.indexOf('SELECT TX_B');
    const commitIdx = sqls.indexOf('COMMIT');
    const outsideIdx = sqls.indexOf('SELECT OUTSIDE');
    assert.ok(beginIdx >= 0 && aIdx > beginIdx && bIdx > aIdx && commitIdx > bIdx && outsideIdx > commitIdx,
      `unexpected SQL order: ${JSON.stringify(sqls)}`);
    assert.equal(outsideIdx, sqls.length - 1, 'outside query must run after transaction completes');

    await assert.rejects(
      () => client.transaction(async (tx) => {
        await tx.query('SELECT TX_A');
        throw new Error('callback boom');
      }),
      /callback boom/,
    );
    const afterCallbackRollback = server.queries.map((q) => q.sql);
    assert.ok(afterCallbackRollback.lastIndexOf('ROLLBACK') > afterCallbackRollback.indexOf('SELECT TX_A'));

    await assert.rejects(
      () => client.transaction(async (tx) => { await tx.query('SELECT BAD_TX_SQL'); }),
      (err) => err instanceof PostgresError && err.code === '42601' && /bad tx sql/.test(err.message),
    );
    const afterError = server.queries.map((q) => q.sql);
    assert.ok(afterError.lastIndexOf('ROLLBACK') > afterError.findIndex((q) => q === 'SELECT BAD_TX_SQL'));

    const nested = await client.transaction(async (tx) => {
      assert.throws(() => tx.transaction(() => {}), (err) => err.code === 'NESTED_TRANSACTION');
      return 'nested-checked';
    });
    assert.equal(nested, 'nested-checked');

    await assert.rejects(
      () => txCaptured.query('SELECT TX_A'),
      (err) => err.code === 'TX_FINISHED',
    );

    const healthy = await client.query('SELECT AFTER_ROLLBACK');
    assert.equal(healthy.rows[0]['?column?'], '1');
    assert.equal(server.connections, 1, 'successful rollback keeps the same connection');

    const stats = client.stats();
    assert.equal(stats.transactions, 4);
    assert.equal(stats.commits, 2);
    assert.equal(stats.rollbacks, 2);
    assert.equal(stats.queries, 6);
    assert.equal(stats.statements, 14);

    assert.throws(() => client.transaction('nope'), /callback/);
    assert.throws(() => client.transaction(() => {}, { isolationLevel: 'SNAPSHOT' }), /isolationLevel/);
    assert.throws(() => client.transaction(() => {}, { readOnly: 'yes' }), /readOnly/);
    assert.throws(() => client.transaction(() => {}, { timeoutMs: 0 }), /timeoutMs/);
  } finally {
    await client.end();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Retries for connection-class errors and structured SQL errors
// ---------------------------------------------------------------------------

test('PostgresClient retries connection-class failures only and preserves structured SQL error fields', async () => {
  let dropCount = 0;
  let shutdownCount = 0;
  let syntaxCount = 0;
  const server = new SimplePgServer((sql) => {
    if (sql === 'SELECT RETRY_DROP') {
      dropCount += 1;
      if (dropCount === 1) return { drop: true };
      return { columns: ['v'], rows: [['recovered']], command: 'SELECT 1' };
    }
    if (sql === 'SELECT ADMIN_SHUTDOWN') {
      shutdownCount += 1;
      if (shutdownCount === 1) {
        return { error: { message: 'terminating connection due to administrator command', code: '57P01', severity: 'FATAL' } };
      }
      return { columns: ['v'], rows: [['restarted']], command: 'SELECT 1' };
    }
    if (sql === 'SELECT SYNTAX_ERROR') {
      syntaxCount += 1;
      return { error: { message: 'syntax error at or near "SYNTAX"', code: '42601' } };
    }
    if (sql === 'SELECT DUP_ROW') {
      return {
        error: {
          message: 'duplicate key value violates unique constraint',
          code: '23505', severity: 'ERROR',
          detail: 'Key (id) already exists',
          hint: 'choose another id',
          schema: 'public', table: 'accounts', constraint: 'accounts_pkey',
        },
      };
    }
    return null;
  });
  const port = await server.listen();
  const client = new PostgresClient({ host: '127.0.0.1', port, user: 'alice', queryTimeoutMs: 500 });
  try {
    const r1 = await client.query('SELECT RETRY_DROP', { retries: 2, retryDelayMs: 1 });
    assert.equal(r1.rows[0].v, 'recovered');
    assert.equal(dropCount, 2);
    assert.equal(server.connections, 2, 'dropped connection was replaced before retrying');

    const r2 = await client.query('SELECT ADMIN_SHUTDOWN', { retries: 1, retryDelayMs: 1 });
    assert.equal(r2.rows[0].v, 'restarted');
    assert.equal(shutdownCount, 2);
    assert.equal(server.connections, 3);

    await assert.rejects(
      () => client.query('SELECT SYNTAX_ERROR', { retries: 3, retryDelayMs: 1 }),
      (err) => err.code === '42601',
    );
    assert.equal(syntaxCount, 1, 'SQL syntax errors must not be retried');
    assert.equal(server.connections, 3, 'non-retryable SQL errors keep the connection');

    await assert.rejects(
      () => client.query('SELECT DUP_ROW'),
      (err) => err.code === '23505'
        && err.severity === 'ERROR'
        && err.detail === 'Key (id) already exists'
        && err.hint === 'choose another id'
        && err.schema === 'public'
        && err.table === 'accounts'
        && err.constraint === 'accounts_pkey',
    );

    assert.equal(isRetryablePostgresError({ code: '08006' }), true);
    assert.equal(isRetryablePostgresError({ code: 'ECONNRESET' }), true);
    assert.equal(isRetryablePostgresError({ code: '57P01' }), true);
    assert.equal(isRetryablePostgresError({ code: 'POSTGRES_TIMEOUT' }), true);
    assert.equal(isRetryablePostgresError({ code: '42601' }), false);
    assert.equal(isRetryablePostgresError({ code: '23505' }), false);
    assert.equal(isRetryablePostgresError(new Error('plain')), false);
    assert.equal(isRetryablePostgresError(null), false);

    const stats = client.stats();
    assert.equal(stats.retries, 2);
    assert.equal(stats.queries, 4);
    assert.equal(stats.failures, 2);
    assert.throws(() => client.query('SELECT 1', { retries: 11 }), /retries/);
    assert.throws(() => client.query('SELECT 1', { retries: -1 }), /retries/);
    assert.throws(() => client.query('SELECT 1', { retryDelayMs: -1 }), /retryDelayMs/);
  } finally {
    await client.end();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Connection pool concurrency, reuse, timeout, idle eviction, drain/shutdown
// ---------------------------------------------------------------------------

test('PostgresPool bounds concurrency, reuses idle connections, times out waiters and drains on end', async () => {
  const server = new SimplePgServer((sql) => {
    if (sql === 'SELECT POOL_SLOW') {
      return { delayMs: 100, columns: ['v'], rows: [['slow']], command: 'SELECT 1' };
    }
    if (sql === 'SELECT POOL_STALL') {
      // Long enough that the 20ms acquire timeout cannot race the release even when the
      // event loop is busy (e.g. the whole suite running in parallel on CI).
      return { delayMs: 500, columns: ['v'], rows: [['stall']], command: 'SELECT 1' };
    }
    if (sql === 'SELECT POOL_FAST') {
      return { columns: ['v'], rows: [['fast']], command: 'SELECT 1' };
    }
    return null;
  });
  const port = await server.listen();
  const pool = new PostgresPool({
    host: '127.0.0.1', port, user: 'alice',
    max: 2, idleTimeoutMs: 80, acquireTimeoutMs: 500,
  });
  let pool2 = null;
  try {
    const results = await Promise.all(Array.from({ length: 4 }, () => pool.query('SELECT POOL_SLOW')));
    assert.equal(results.length, 4);
    for (const r of results) assert.equal(r.rows[0].v, 'slow');
    assert.equal(server.maxActive, 2, 'pool must not exceed max concurrent queries');
    assert.equal(server.connections, 2);
    let stats = pool.stats();
    assert.equal(stats.created, 2);
    assert.equal(stats.acquired, 4);
    assert.equal(stats.released, 4);
    assert.equal(stats.active, 0);
    assert.equal(stats.idle, 2);
    assert.equal(stats.total, 2);

    const fast = await pool.query('SELECT POOL_FAST');
    assert.equal(fast.rows[0].v, 'fast');
    assert.equal(server.connections, 2, 'idle pooled client should be reused without a new connection');
    assert.equal(pool.stats().acquired, 5);

    await sleep(180);
    stats = pool.stats();
    assert.equal(stats.idle, 0, 'idle clients should expire after idleTimeoutMs');
    assert.equal(stats.total, 0);
    assert.ok(stats.closed >= 2);

    pool2 = new PostgresPool({
      host: '127.0.0.1', port, user: 'alice',
      max: 1, idleTimeoutMs: 0, acquireTimeoutMs: 20,
    });
    const slow = pool2.query('SELECT POOL_STALL');
    await waitFor(() => pool2.stats().active === 1 && server.active > 0);
    await assert.rejects(
      () => pool2.query('SELECT POOL_FAST'),
      (err) => err.code === 'POOL_TIMEOUT',
    );
    assert.equal((await slow).rows[0].v, 'stall');
    assert.equal(pool2.stats().acquireTimeouts, 1);

    const txValue = await pool2.transaction(async (tx) => {
      const r = await tx.query('SELECT TX');
      return r.rows[0]['?column?'];
    }, { isolationLevel: 'SERIALIZABLE' });
    assert.equal(txValue, '1');
    assert.ok(server.queries.some((q) => q.sql === 'BEGIN ISOLATION LEVEL SERIALIZABLE'));
    assert.equal(pool2.stats().active, 0);

    let pool3 = new PostgresPool({
      host: '127.0.0.1', port, user: 'alice',
      max: 1, idleTimeoutMs: 0, acquireTimeoutMs: 500,
    });
    try {
      const slow2 = pool3.query('SELECT POOL_SLOW');
      await waitFor(() => pool3.stats().active === 1 && server.active > 0);
      const waiter = pool3.query('SELECT POOL_FAST');
      await waitFor(() => pool3.stats().waiting === 1);
      const ending = pool3.end();
      await assert.rejects(() => waiter, (err) => err.code === 'POOL_CLOSED');
      assert.equal((await slow2).rows[0].v, 'slow');
      await ending;
      assert.equal(pool3.stats().ended, true);
      await assert.rejects(() => pool3.query('SELECT 1'), (err) => err.code === 'POOL_CLOSED');
    } finally {
      await pool3.end({ force: true }).catch(() => {});
    }

    let releaseAuth;
    server.authGate = new Promise((resolve) => { releaseAuth = resolve; });
    const pool4 = new PostgresPool({
      host: '127.0.0.1', port, user: 'alice',
      max: 1, idleTimeoutMs: 0, acquireTimeoutMs: 1000,
    });
    try {
      const acquiring = pool4.acquire().then(() => null, (err) => err);
      await waitFor(() => server.connections > 0 && pool4.stats().creating === 1);
      let endResolved = false;
      const ending = pool4.end({ force: true });
      ending.then(() => { endResolved = true; }, () => { endResolved = true; });
      await sleep(20);
      assert.equal(endResolved, false, 'end() must wait for an in-flight connect to finish closing');
      releaseAuth();
      await ending;
      const acquireErr = await acquiring;
      assert.equal(acquireErr && acquireErr.code, 'POOL_CLOSED');
      assert.equal(pool4.stats().creating, 0);
      assert.equal(pool4.stats().ended, true);
    } finally {
      releaseAuth();
      server.authGate = null;
      await pool4.end({ force: true }).catch(() => {});
    }

    assert.throws(() => new PostgresPool({ max: 0 }), /max/);
    assert.throws(() => new PostgresPool({ max: 1001 }), /max/);
    assert.throws(() => new PostgresPool({ idleTimeoutMs: -1 }), /idleTimeoutMs/);
    assert.throws(() => new PostgresPool({ acquireTimeoutMs: 0 }), /acquireTimeoutMs/);
  } finally {
    if (pool2) await pool2.end({ force: true }).catch(() => {});
    await pool.end({ force: true }).catch(() => {});
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 4. PostgresRaftStorage migrations, repeatable-read load, transactional snapshot and retries
// ---------------------------------------------------------------------------

function sqlReadQuoted(sql, start) {
  if (sql[start] !== "'") throw new Error(`expected quote at ${start}`);
  let out = '';
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "'") {
      if (sql[i + 1] === "'") { out += "'"; i += 2; continue; }
      return { value: out, next: i + 1 };
    }
    out += sql[i];
    i += 1;
  }
  throw new Error('unterminated SQL literal');
}
function sqlFindReplicaFilter(sql) {
  const idx = sql.indexOf('replica_id = ');
  if (idx < 0) throw new Error(`missing replica filter in ${sql}`);
  const qStart = sql.indexOf("'", idx);
  return sqlReadQuoted(sql, qStart).value;
}
function sqlParseInsertRows(sql) {
  const marker = 'VALUES ';
  const start = sql.indexOf(marker);
  const end = sql.indexOf(' ON CONFLICT ', start);
  if (start < 0 || end < 0) throw new Error(`cannot parse insert: ${sql}`);
  const body = sql.slice(start + marker.length, end);
  const rows = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i])) i += 1;
    if (i >= body.length) break;
    if (body[i] !== '(') throw new Error(`expected ( at ${i}`);
    i += 1;
    const row = [];
    for (;;) {
      while (body[i] === ' ') i += 1;
      if (body[i] === "'") {
        const q = sqlReadQuoted(body, i);
        i = q.next;
        while (body[i] === ' ') i += 1;
        if (body.slice(i, i + 7) === '::jsonb') i += 7;
        row.push(q.value);
      } else {
        let j = i;
        while (j < body.length && body[j] !== ',' && body[j] !== ')') j += 1;
        const token = body.slice(i, j).trim();
        row.push(token === 'NULL' ? null : token);
        i = j;
      }
      while (body[i] === ' ') i += 1;
      if (body[i] === ',') { i += 1; continue; }
      if (body[i] === ')') { i += 1; break; }
      throw new Error(`malformed tuple at ${i}`);
    }
    rows.push(row);
  }
  return rows;
}

class TxFakePgClient {
  constructor() {
    this.meta = new Map();
    this.log = new Map();
    this.snapshots = new Map();
    this.migrations = new Map();
    this.queries = [];
    this.transactions = [];
    this.transactionLog = [];
    this.commitCount = 0;
    this.rollbackCount = 0;
    this.failRules = [];
  }

  _cloneState() {
    const cloneMap = (map) => new Map([...map.entries()].map(([k, v]) => [k, structuredClone(v)]));
    return {
      meta: cloneMap(this.meta),
      log: cloneMap(this.log),
      snapshots: cloneMap(this.snapshots),
      migrations: cloneMap(this.migrations),
    };
  }

  _restoreState(state) {
    this.meta = state.meta;
    this.log = state.log;
    this.snapshots = state.snapshots;
    this.migrations = state.migrations;
  }

  async transaction(fn, options = {}) {
    this.transactions.push(options);
    this.transactionLog.push('BEGIN');
    const backup = this._cloneState();
    try {
      const result = await fn({ query: (sql) => this._run(sql) });
      this.transactionLog.push('COMMIT');
      this.commitCount += 1;
      return result;
    } catch (err) {
      this._restoreState(backup);
      this.transactionLog.push('ROLLBACK');
      this.rollbackCount += 1;
      throw err;
    }
  }

  async query(sql) {
    return this._run(sql);
  }

  _maybeFail(sql) {
    for (const rule of this.failRules) {
      if (rule.used) continue;
      if (rule.match && !rule.match(sql)) continue;
      rule.used = true;
      throw rule.error;
    }
  }

  async _run(sql) {
    this.queries.push(sql);
    this._maybeFail(sql);
    if (sql.startsWith('SELECT pg_advisory_xact_lock(')) {
      return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1, command: 'SELECT' };
    }
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS ')) return { rows: [], rowCount: 0, command: 'CREATE', tag: 'CREATE TABLE' };
    if (sql.startsWith('SELECT version FROM ') && sql.includes('_schema_migrations"')) {
      const rows = [...this.migrations.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([version]) => ({ version: String(version) }));
      return { rows, rowCount: rows.length, command: 'SELECT' };
    }
    if (sql.startsWith('INSERT INTO ') && sql.includes('_schema_migrations" (')) {
      const [[version, name]] = sqlParseInsertRows(sql);
      this.migrations.set(Number(version), String(name));
      return { rows: [], rowCount: 1, command: 'INSERT' };
    }
    if (sql.startsWith('SELECT current_term, voted_for, commit_index FROM ')) {
      const rid = sqlFindReplicaFilter(sql);
      const row = this.meta.get(rid);
      return {
        rows: row ? [{
          current_term: String(row.currentTerm),
          voted_for: row.votedFor,
          commit_index: String(row.commitIndex),
        }] : [],
        rowCount: row ? 1 : 0,
        command: 'SELECT',
      };
    }
    if (sql.startsWith('SELECT last_included_index, last_included_term, data FROM ')) {
      const rid = sqlFindReplicaFilter(sql);
      const row = this.snapshots.get(rid);
      return {
        rows: row ? [{
          last_included_index: String(row.lastIncludedIndex),
          last_included_term: String(row.lastIncludedTerm),
          data: JSON.stringify(row.data),
        }] : [],
        rowCount: row ? 1 : 0,
        command: 'SELECT',
      };
    }
    if (sql.startsWith('SELECT log_index, term, command FROM ')) {
      const rid = sqlFindReplicaFilter(sql);
      const rows = [...this.log.values()]
        .filter((r) => r.replicaId === rid)
        .sort((a, b) => a.index - b.index)
        .map((r) => ({ log_index: String(r.index), term: String(r.term), command: JSON.stringify(r.command) }));
      return { rows, rowCount: rows.length, command: 'SELECT' };
    }
    if (sql.startsWith('INSERT INTO ') && sql.includes('_snapshot" (')) {
      const [[rid, lastIncludedIndex, lastIncludedTerm, data]] = sqlParseInsertRows(sql);
      this.snapshots.set(rid, {
        lastIncludedIndex: Number(lastIncludedIndex),
        lastIncludedTerm: Number(lastIncludedTerm),
        data: JSON.parse(data),
      });
      return { rows: [], rowCount: 1, command: 'INSERT' };
    }
    if (sql.startsWith('INSERT INTO ') && sql.includes('_meta" (')) {
      const [[rid, currentTerm, votedFor, commitIndex]] = sqlParseInsertRows(sql);
      this.meta.set(rid, {
        currentTerm: Number(currentTerm),
        votedFor: votedFor === null ? null : String(votedFor),
        commitIndex: Number(commitIndex),
      });
      return { rows: [], rowCount: 1, command: 'INSERT' };
    }
    if (sql.startsWith('INSERT INTO ') && sql.includes('_log" (')) {
      const rows = sqlParseInsertRows(sql);
      for (const [rid, index, term, command] of rows) {
        this.log.set(`${rid}:${index}`, { replicaId: rid, index: Number(index), term: Number(term), command: JSON.parse(command) });
      }
      return { rows: [], rowCount: rows.length, command: 'INSERT' };
    }
    if (sql.startsWith('DELETE FROM ') && sql.includes('_log" WHERE replica_id = ')) {
      const rid = sqlFindReplicaFilter(sql);
      const lte = /log_index <= (\d+)/.exec(sql);
      if (lte) {
        const upto = Number(lte[1]);
        let count = 0;
        for (const [key, row] of [...this.log.entries()]) {
          if (row.replicaId === rid && row.index <= upto) { this.log.delete(key); count += 1; }
        }
        return { rows: [], rowCount: count, command: 'DELETE' };
      }
      const m = /log_index >= (\d+)/.exec(sql);
      if (!m) throw new Error(`missing index in delete: ${sql}`);
      const from = Number(m[1]);
      let count = 0;
      for (const [key, row] of [...this.log.entries()]) {
        if (row.replicaId === rid && row.index >= from) { this.log.delete(key); count += 1; }
      }
      return { rows: [], rowCount: count, command: 'DELETE' };
    }
    throw new Error(`unexpected fake SQL: ${sql}`);
  }
}

test('PostgresRaftStorage migrates schema, loads in repeatable-read tx, compacts atomically and retries connection errors', async () => {
  const client = new TxFakePgClient();
  const storage = new PostgresRaftStorage({
    replicaId: 'raft-0', client, namespace: 'pummel_raft', queryRetries: 2, retryDelayMs: 1,
  });
  const initInfo = await storage.init();
  assert.equal(initInfo.schemaVersion, RAFT_PG_SCHEMA_VERSION);
  assert.equal(initInfo.migrationTable, 'pummel_raft_schema_migrations');
  assert.equal(storage.schemaVersion, RAFT_PG_SCHEMA_VERSION);
  assert.ok(client.queries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "pummel_raft_schema_migrations"')));
  const advisoryIdx = client.queries.findIndex((q) => q.startsWith('SELECT pg_advisory_xact_lock('));
  const migrationCreateIdx = client.queries.findIndex((q) => q.includes('CREATE TABLE IF NOT EXISTS "pummel_raft_schema_migrations"'));
  assert.ok(advisoryIdx >= 0, 'migration takes namespace advisory lock in transaction');
  assert.match(client.queries[advisoryIdx], /^SELECT pg_advisory_xact_lock\(1347439948, -?\d+\)$/);
  assert.ok(advisoryIdx < migrationCreateIdx, 'advisory lock precedes migration DDL');
  assert.ok(client.queries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "pummel_raft_meta"')));
  assert.equal(client.migrations.size, 1);
  assert.equal(client.migrations.get(1), 'initial_raft_tables');
  const migrationInserts = client.queries.filter((q) => q.includes('_schema_migrations" (') && q.startsWith('INSERT')).length;
  assert.equal(migrationInserts, 1);
  assert.ok(client.transactionLog.includes('BEGIN') && client.transactionLog.includes('COMMIT'));

  // Re-running init on an existing schema is idempotent and does not re-apply migrations.
  const reopenedStorage = new PostgresRaftStorage({ replicaId: 'raft-0', client, namespace: 'pummel_raft' });
  const reopenedInfo = await reopenedStorage.init();
  assert.equal(reopenedInfo.schemaVersion, RAFT_PG_SCHEMA_VERSION);
  assert.equal(client.migrations.size, 1);
  assert.equal(
    client.queries.filter((q) => q.startsWith('SELECT pg_advisory_xact_lock(')).length,
    2,
    'every init() takes the advisory lock, including already-migrated namespaces',
  );
  assert.equal(
    client.queries.filter((q) => q.includes('_schema_migrations" (') && q.startsWith('INSERT')).length,
    migrationInserts,
  );

  const empty = await storage.load();
  assert.deepEqual(empty, { currentTerm: 0, votedFor: null, commitIndex: 0, log: [], snapshot: null });
  assert.ok(client.transactions.some((o) => o.isolationLevel === 'REPEATABLE READ' && o.readOnly === true));

  await storage.saveMeta({ currentTerm: 2, votedFor: 'raft-1', commitIndex: 0 });
  await storage.appendEntries([
    { index: 1, term: 1, command: { op: 'a' } },
    { index: 2, term: 2, command: { op: 'b' } },
    { index: 3, term: 2, command: { op: 'c' } },
  ]);

  const commitsBeforeSnapshot = client.commitCount;
  await storage.saveSnapshot({ lastIncludedIndex: 1, lastIncludedTerm: 1, data: { n: 1 } });
  assert.equal(client.commitCount, commitsBeforeSnapshot + 1, 'snapshot compaction uses a transaction');
  let loaded = await storage.load();
  assert.equal(loaded.snapshot.lastIncludedIndex, 1);
  assert.deepEqual(loaded.log.map((e) => e.index), [2, 3]);

  // Simulated failure between snapshot upsert and log deletion must roll back both.
  const rollbacksBefore = client.rollbackCount;
  client.failRules.push({
    match: (sql) => sql.startsWith('DELETE FROM ') && sql.includes('log_index <= '),
    error: new PostgresError('simulated compaction failure', { code: 'XX000' }),
  });
  await assert.rejects(
    () => storage.saveSnapshot({ lastIncludedIndex: 2, lastIncludedTerm: 2, data: { n: 2 } }),
    /simulated compaction failure/,
  );
  assert.equal(client.rollbackCount, rollbacksBefore + 1);
  loaded = await storage.load();
  assert.equal(loaded.snapshot.lastIncludedIndex, 1);
  assert.deepEqual(loaded.snapshot.data, { n: 1 });
  assert.deepEqual(loaded.log.map((e) => e.index), [2, 3]);

  await storage.saveSnapshot({ lastIncludedIndex: 2, lastIncludedTerm: 2, data: { n: 2 } });
  loaded = await storage.load();
  assert.equal(loaded.snapshot.lastIncludedIndex, 2);
  assert.deepEqual(loaded.log.map((e) => e.index), [3]);

  const metaInsertBefore = client.queries.filter((q) => q.startsWith('INSERT INTO "pummel_raft_meta"')).length;
  client.failRules.push({
    match: (sql) => sql.startsWith('INSERT INTO "pummel_raft_meta"'),
    error: new PostgresError('connection reset by peer', { code: '08006' }),
  });
  await storage.saveMeta({ currentTerm: 5, votedFor: 'raft-0', commitIndex: 2 });
  assert.equal(
    client.queries.filter((q) => q.startsWith('INSERT INTO "pummel_raft_meta"')).length,
    metaInsertBefore + 2,
    'retryable connection error should trigger exactly one retry',
  );
  assert.equal((await storage.load()).currentTerm, 5);

  const logInsertBefore = client.queries.filter((q) => q.startsWith('INSERT INTO "pummel_raft_log"')).length;
  client.failRules.push({
    match: (sql) => sql.startsWith('INSERT INTO "pummel_raft_log"'),
    error: new PostgresError('syntax error', { code: '42601' }),
  });
  await assert.rejects(
    () => storage.appendEntries([{ index: 4, term: 5, command: { op: 'd' } }]),
    (err) => err.code === '42601',
  );
  assert.equal(
    client.queries.filter((q) => q.startsWith('INSERT INTO "pummel_raft_log"')).length,
    logInsertBefore + 1,
    'non-retryable SQL error must not be retried',
  );

  assert.throws(() => new PostgresRaftStorage({ replicaId: 'raft-0', client, queryRetries: 11 }), /queryRetries/);
  assert.throws(() => new PostgresRaftStorage({ replicaId: 'raft-0', client, queryRetries: -1 }), /queryRetries/);
  assert.throws(() => new PostgresRaftStorage({ replicaId: 'raft-0', client, retryDelayMs: -1 }), /retryDelayMs/);
});

// ---------------------------------------------------------------------------
// 5. Default deployment CLI over Postgres wire through the connection pool
// ---------------------------------------------------------------------------

test('default ledger CLI runs in raft mode over pooled Postgres storage and reports schema/pool config', async () => {
  const pg = new SimplePgServer();
  const pgPort = await pg.listen();
  const child = spawn(process.execPath, ['scripts/chain-ledger-server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      P2P_LEDGER_MODE: 'raft',
      P2P_LEDGER_HOST: '127.0.0.1',
      // The CLI binds an ephemeral port and reports it in the banner; probing one
      // here would race with the other suites allocating loopback ports.
      P2P_LEDGER_PORT: '0',
      P2P_LEDGER_ADMIN_TOKEN: 'pg-admin',
      P2P_RAFT_ID: 'pg-0',
      P2P_RAFT_STORAGE: 'postgres',
      P2P_RAFT_PG_HOST: '127.0.0.1',
      P2P_RAFT_PG_PORT: String(pgPort),
      P2P_RAFT_PG_USER: 'postgres',
      P2P_RAFT_PG_PASSWORD: '',
      P2P_RAFT_PG_SSL: '0',
      P2P_RAFT_PG_POOL_MAX: '2',
      P2P_RAFT_PG_POOL_IDLE_MS: '1000',
      P2P_RAFT_PG_QUERY_RETRIES: '1',
      P2P_RAFT_PG_RETRY_DELAY_MS: '1',
      P2P_RAFT_ELECTION_TIMEOUT_MS: '100',
      P2P_RAFT_HEARTBEAT_INTERVAL_MS: '20',
      P2P_RAFT_TICK_MS: '10',
      P2P_RAFT_SNAPSHOT_INTERVAL_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  let exitInfo = null;
  let failure = null;
  try {
    const deadline = Date.now() + 5000;
    let banner = null;
    while (Date.now() < deadline) {
      const line = stdout.split(/\r?\n/).find((l) => l.includes('"service":"pummel-chain-ledger"'));
      if (line) { banner = JSON.parse(line); break; }
      if (child.exitCode !== null || child.signalCode !== null) break;
      await sleep(20);
    }
    assert.ok(banner, `no server banner; exit=${child.exitCode} signal=${child.signalCode} stdout=${stdout} stderr=${stderr}`);
    assert.equal(banner.ok, true);
    assert.equal(banner.mode, 'raft');
    assert.ok(Number.isInteger(banner.port) && banner.port > 0, 'banner must report the bound port');
    assert.equal(banner.storage, 'postgres');
    assert.equal(banner.raftId, 'pg-0');
    assert.equal(banner.pgPoolMax, 2);
    assert.equal(banner.pgSchemaVersion, RAFT_PG_SCHEMA_VERSION);
    assert.equal(banner.role, 'leader');
    const sqls = pg.queries.map((q) => q.sql);
    assert.ok(sqls.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "pummel_raft_schema_migrations"')));
    assert.ok(sqls.some((q) => q === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'));
    assert.ok(sqls.some((q) => q.startsWith('INSERT INTO "pummel_raft_log"')));
    assert.ok(pg.connections >= 1);
    assert.ok(pg.connections <= 2, 'pool should not create more clients than max');
  } catch (err) {
    failure = err;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    exitInfo = await Promise.race([
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve({ code: child.exitCode, signal: child.signalCode });
        } else {
          child.once('exit', (code, signal) => resolve({ code, signal }));
        }
      }),
      sleep(3000).then(() => null),
    ]);
    if (exitInfo === null) {
      child.kill('SIGKILL');
      exitInfo = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    }
    for (let i = 0; i < 20 && pg.sockets.size > 0; i += 1) await sleep(20);
    await pg.close();
  }
  if (failure) throw failure;
  assert.ok(exitInfo && (exitInfo.code === 0 || exitInfo.signal === 'SIGTERM' || exitInfo.signal === 'SIGKILL'),
    `server did not exit cleanly: ${JSON.stringify(exitInfo)} stderr=${stderr}`);
  assert.equal(pg.sockets.size, 0, 'Postgres sockets should be gone after server shutdown');
});

test('default ledger CLI rejects invalid Postgres TLS env before connecting', () => {
  const baseEnv = {
    ...process.env,
    P2P_LEDGER_MODE: 'raft',
    P2P_LEDGER_PORT: '0',
    P2P_RAFT_ID: 'pg-bad-tls',
    P2P_RAFT_STORAGE: 'postgres',
    P2P_RAFT_PG_HOST: '127.0.0.1',
    P2P_RAFT_PG_PORT: '5432',
  };
  delete baseEnv.P2P_RAFT_PG_SSL;
  delete baseEnv.P2P_RAFT_PG_SSL_CA;
  baseEnv.P2P_RAFT_PG_SSL_CA = 'does-not-matter.pem';
  const badTls = spawnSync(process.execPath, ['scripts/chain-ledger-server.mjs'], { cwd: ROOT, env: baseEnv, encoding: 'utf8', timeout: 3000 });
  assert.equal(badTls.status, 1);
  assert.match(badTls.stderr, /require P2P_RAFT_PG_SSL=true/);

  const missingHostEnv = { ...baseEnv };
  delete missingHostEnv.P2P_RAFT_PG_HOST;
  delete missingHostEnv.P2P_RAFT_PG_SSL_CA;
  const missingHost = spawnSync(process.execPath, ['scripts/chain-ledger-server.mjs'], { cwd: ROOT, env: missingHostEnv, encoding: 'utf8', timeout: 3000 });
  assert.equal(missingHost.status, 1);
  assert.match(missingHost.stderr, /requires P2P_RAFT_PG_HOST/);
});