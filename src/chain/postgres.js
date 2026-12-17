/**
 * Zero-dependency minimal PostgreSQL wire-protocol v3 client (Node-only reference).
 *
 * Supports: startup, trust / cleartext / md5 / SCRAM-SHA-256 authentication, optional
 * TLS via SSLRequest (rejectUnauthorized configurable), and the Simple Query protocol
 * with text-format result decoding. It intentionally does NOT implement the extended
 * protocol, COPY, LISTEN/NOTIFY, type OIDs mapping, or connection pooling; it exists
 * so the Raft reference can persist term/vote/log rows in Postgres without npm deps.
 *
 * Inputs are escaped with SQL literal quoting helpers; callers that build SQL from
 * untrusted data should keep using strictly validated values/identifiers (see
 * PostgresRaftStorage). This is a reference transport, not a hardened pg driver.
 */
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

export class PostgresError extends Error {
  constructor(message, fields = {}) {
    super(message || 'postgres error');
    this.name = 'PostgresError';
    this.code = fields.code || fields.C || null;
    this.severity = fields.severity || fields.S || null;
    this.fields = { ...fields };
  }
}

export function sqlQuote(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('cannot quote non-finite number');
    return Number.isInteger(value) ? String(value) : String(value);
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') {
    if (value.includes('\0')) throw new RangeError('SQL string literals cannot contain NUL');
    return `'${value.replace(/'/g, "''")}'`;
  }
  throw new TypeError(`unsupported SQL literal type: ${typeof value}`);
}

export function sqlIdent(name) {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) {
    throw new RangeError('invalid SQL identifier');
  }
  return `"${name}"`;
}

function cstr(buf, offset) {
  const end = buf.indexOf(0, offset);
  if (end < 0) return { value: buf.subarray(offset).toString('utf8'), next: buf.length };
  return { value: buf.subarray(offset, end).toString('utf8'), next: end + 1 };
}

function buildStartupMessage(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    parts.push(Buffer.from(k, 'utf8'), Buffer.from([0]), Buffer.from(String(v), 'utf8'), Buffer.from([0]));
  }
  parts.push(Buffer.from([0]));
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeInt32BE(body.length + 8, 0);
  head.writeInt32BE(196608, 4);
  return Buffer.concat([head, body]);
}

function frame(type, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(5);
  head.writeUInt8(type.charCodeAt(0), 0);
  head.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([head, payload]);
}

function parseErrorFields(payload) {
  const fields = {};
  let off = 0;
  while (off < payload.length) {
    const code = String.fromCharCode(payload[off]);
    off += 1;
    if (code === '\0') break;
    const s = cstr(payload, off);
    fields[code] = s.value;
    off = s.next;
  }
  const message = fields.M || fields.S || 'postgres error';
  return new PostgresError(message, fields);
}

function parseRowDescription(payload) {
  let off = 0;
  const count = payload.readInt16BE(off);
  off += 2;
  const fields = [];
  for (let i = 0; i < count; i += 1) {
    const name = cstr(payload, off);
    off = name.next;
    const tableOid = payload.readInt32BE(off);
    off += 4;
    const columnAttr = payload.readInt16BE(off);
    off += 2;
    const typeOid = payload.readInt32BE(off);
    off += 4;
    const typeSize = payload.readInt16BE(off);
    off += 2;
    const typeMod = payload.readInt32BE(off);
    off += 4;
    const format = payload.readInt16BE(off);
    off += 2;
    fields.push({ name: name.value, tableOid, columnAttr, typeOid, typeSize, typeMod, format });
  }
  return fields;
}

function parseDataRow(payload, fields) {
  let off = 0;
  const count = payload.readInt16BE(off);
  off += 2;
  const row = {};
  for (let i = 0; i < count; i += 1) {
    const len = payload.readInt32BE(off);
    off += 4;
    let value = null;
    if (len >= 0) {
      value = payload.subarray(off, off + len).toString('utf8');
      off += len;
    }
    const name = fields[i] ? fields[i].name : `col${i}`;
    row[name] = value;
  }
  return row;
}

function parseCommandTag(tag) {
  const tokens = tag.trim().split(/\s+/);
  let rowCount = 0;
  const last = tokens[tokens.length - 1];
  if (last && /^\d+$/.test(last)) rowCount = Number(last);
  return { command: tokens[0] || '', tag, rowCount };
}

function xorBuffers(a, b) {
  if (a.length !== b.length) throw new RangeError('xor buffers length mismatch');
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = a[i] ^ b[i];
  return out;
}

function scramSaltedPassword(password, salt, iterations) {
  return crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

export class PostgresClient {
  constructor({
    host = '127.0.0.1',
    port = 5432,
    user = 'postgres',
    password = '',
    database = null,
    applicationName = 'pummel-p2p',
    ssl = false,
    rejectUnauthorized = true,
    connectTimeoutMs = 5000,
    queryTimeoutMs = 10000,
  } = {}) {
    if (typeof host !== 'string' || !host) throw new TypeError('host must be a non-empty string');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('port must be 1..65535');
    if (typeof user !== 'string' || !user) throw new TypeError('user must be a non-empty string');
    if (typeof password !== 'string') throw new TypeError('password must be a string');
    if (database !== null && (typeof database !== 'string' || !database)) throw new TypeError('database must be non-empty string or null');
    if (typeof applicationName !== 'string') throw new TypeError('applicationName must be a string');
    if (typeof ssl !== 'boolean') throw new TypeError('ssl must be boolean');
    if (typeof rejectUnauthorized !== 'boolean') throw new TypeError('rejectUnauthorized must be boolean');
    if (!Number.isFinite(connectTimeoutMs) || connectTimeoutMs <= 0) throw new RangeError('connectTimeoutMs must be > 0');
    if (!Number.isFinite(queryTimeoutMs) || queryTimeoutMs <= 0) throw new RangeError('queryTimeoutMs must be > 0');

    this.host = host;
    this.port = port;
    this.user = user;
    this.password = password;
    this.database = database || user;
    this.applicationName = applicationName;
    this.ssl = ssl;
    this.rejectUnauthorized = rejectUnauthorized;
    this.connectTimeoutMs = connectTimeoutMs;
    this.queryTimeoutMs = queryTimeoutMs;

    this.socket = null;
    this.connected = false;
    this._connecting = null;
    this._buffer = Buffer.alloc(0);
    this._messages = [];
    this._waiters = [];
    this._fatal = null;
    this._queryQueue = Promise.resolve();
    this.serverParams = {};
    this.backendPid = null;
    this.backendSecret = null;
  }

  _attach(socket) {
    this.socket = socket;
    socket.on('data', (chunk) => {
      if (this.socket !== socket) return;
      this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
      this._pump();
    });
    socket.on('error', (err) => {
      if (this.socket !== socket) return;
      this._fatal = err;
      this._rejectWaiters(err);
    });
    socket.on('close', () => {
      // Ignore late close events from a socket replaced by a reconnect.
      if (this.socket !== socket) return;
      this.connected = false;
      this.socket = null;
      if (!this._fatal) this._fatal = new Error('postgres connection closed');
      this._rejectWaiters(this._fatal);
    });
  }

  _pump() {
    while (this._buffer.length >= 5) {
      const len = this._buffer.readInt32BE(1);
      if (len < 4) { this._fatal = new PostgresError('invalid postgres message length'); this._rejectWaiters(this._fatal); return; }
      const total = 1 + len;
      if (this._buffer.length < total) return;
      const type = String.fromCharCode(this._buffer[0]);
      const payload = this._buffer.subarray(5, total);
      this._buffer = this._buffer.subarray(total);
      const waiter = this._waiters.shift();
      if (waiter) { clearTimeout(waiter.timer); waiter.resolve({ type, payload }); }
      else this._messages.push({ type, payload });
    }
  }

  _rejectWaiters(err) {
    const waiters = this._waiters.splice(0);
    for (const w of waiters) { clearTimeout(w.timer); w.reject(err); }
  }

  _nextMessage(timeoutMs = this.queryTimeoutMs) {
    if (this._messages.length) return Promise.resolve(this._messages.shift());
    if (this._fatal) return Promise.reject(this._fatal);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      if (timeoutMs && Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          const i = this._waiters.indexOf(waiter);
          if (i >= 0) this._waiters.splice(i, 1);
          const err = new PostgresError('postgres read timeout');
          err.code = 'POSTGRES_TIMEOUT';
          this._fatal = err;
          reject(err);
          // A timed-out query leaves the simple-query stream out of sync; drop the
          // connection so the next query reconnects cleanly instead of reading stale rows.
          this.destroy();
        }, timeoutMs);
        if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      }
      this._waiters.push(waiter);
    });
  }

  async _write(buf) {
    if (!this.socket || this.socket.destroyed) throw new PostgresError('postgres socket is not connected');
    await new Promise((resolve, reject) => this.socket.write(buf, (err) => (err ? reject(err) : resolve())));
  }

  async connect() {
    if (this.connected && this.socket && !this.socket.destroyed) return this;
    if (this._connecting) return this._connecting;
    this._connecting = this._connectInternal().finally(() => { this._connecting = null; });
    return this._connecting;
  }

  async _connectInternal() {
    this._buffer = Buffer.alloc(0);
    this._messages = [];
    this._fatal = null;
    const raw = await new Promise((resolve, reject) => {
      const s = net.connect({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        s.destroy();
        const err = new PostgresError(`connect timeout after ${this.connectTimeoutMs}ms`);
        err.code = 'POSTGRES_TIMEOUT';
        reject(err);
      }, this.connectTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      s.once('connect', () => { clearTimeout(timer); resolve(s); });
      s.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
    let socket = raw;
    if (this.ssl) {
      const req = Buffer.alloc(8);
      req.writeInt32BE(8, 0);
      req.writeInt32BE(80877103, 4);
      await new Promise((resolve, reject) => raw.write(req, (err) => (err ? reject(err) : resolve())));
      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new PostgresError('SSLRequest timeout')), this.connectTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        raw.once('data', (chunk) => { clearTimeout(timer); resolve(chunk); });
        raw.once('error', (err) => { clearTimeout(timer); reject(err); });
      });
      if (!reply.length || reply[0] !== 0x53) {
        // 'S' accepts TLS; 'N' (or anything else) means SSL is unavailable.
        raw.destroy();
        throw new PostgresError('postgres server refused SSL');
      }
      socket = await new Promise((resolve, reject) => {
        const t = tls.connect({ socket: raw, servername: this.host, rejectUnauthorized: this.rejectUnauthorized }, () => resolve(t));
        t.once('error', reject);
      });
    }
    this._attach(socket);
    try {
      await this._startup();
    } catch (err) {
      this.destroy();
      throw err;
    }
    this.connected = true;
    return this;
  }

  async _startup() {
    this._fatal = null;
    await this._write(buildStartupMessage({
      user: this.user,
      database: this.database,
      application_name: this.applicationName,
      client_encoding: 'UTF8',
    }));
    let scram = null;
    let ready = false;
    while (!ready) {
      const { type, payload } = await this._nextMessage(this.connectTimeoutMs);
      if (type === 'R') {
        const authType = payload.readInt32BE(0);
        if (authType === 0) continue;
        if (authType === 3) {
          await this._write(frame('p', Buffer.concat([Buffer.from(this.password, 'utf8'), Buffer.from([0])])));
          continue;
        }
        if (authType === 5) {
          if (payload.length < 8) throw new PostgresError('malformed MD5 auth request');
          const salt = payload.subarray(4, 8);
          const inner = crypto.createHash('md5').update(this.password + this.user).digest('hex');
          const outer = 'md5' + crypto.createHash('md5').update(Buffer.concat([Buffer.from(inner, 'utf8'), salt])).digest('hex');
          await this._write(frame('p', Buffer.concat([Buffer.from(outer, 'utf8'), Buffer.from([0])])));
          continue;
        }
        if (authType === 10) {
          const mechanisms = [];
          let off = 4;
          while (off < payload.length) {
            const s = cstr(payload, off);
            if (!s.value) break;
            mechanisms.push(s.value);
            off = s.next;
          }
          if (!mechanisms.includes('SCRAM-SHA-256')) {
            throw new PostgresError('postgres requested unsupported SASL mechanism', { code: 'UNSUPPORTED_AUTH' });
          }
          const clientNonce = crypto.randomBytes(18).toString('base64');
          const clientFirstBare = `n=,r=${clientNonce}`;
          const clientFirst = `n,,${clientFirstBare}`;
          scram = { clientNonce, clientFirstBare, clientFirst };
          const mech = Buffer.from('SCRAM-SHA-256', 'utf8');
          const firstBuf = Buffer.from(clientFirst, 'utf8');
          const len = Buffer.alloc(4);
          len.writeInt32BE(firstBuf.length, 0);
          await this._write(frame('p', Buffer.concat([mech, Buffer.from([0]), len, firstBuf])));
          continue;
        }
        if (authType === 11) {
          if (!scram) throw new PostgresError('unexpected SASL continue');
          const serverFirst = payload.subarray(4).toString('utf8');
          const fields = Object.fromEntries(serverFirst.split(',').map((kv) => {
            const i = kv.indexOf('=');
            return [kv.slice(0, i), kv.slice(i + 1)];
          }));
          if (!fields.r || !fields.r.startsWith(scram.clientNonce)) {
            throw new PostgresError('SCRAM server nonce mismatch');
          }
          const salt = Buffer.from(fields.s || '', 'base64');
          const iterations = Number(fields.i);
          if (!Number.isInteger(iterations) || iterations < 1) throw new PostgresError('SCRAM invalid iteration count');
          const salted = scramSaltedPassword(this.password, salt, iterations);
          const clientKey = hmacSha256(salted, Buffer.from('Client Key', 'utf8'));
          const storedKey = crypto.createHash('sha256').update(clientKey).digest();
          const clientFinalWithoutProof = `c=biws,r=${fields.r}`;
          const authMessage = `${scram.clientFirstBare},${serverFirst},${clientFinalWithoutProof}`;
          const clientSignature = hmacSha256(storedKey, Buffer.from(authMessage, 'utf8'));
          const clientProof = xorBuffers(clientKey, clientSignature).toString('base64');
          const clientFinal = `${clientFinalWithoutProof},p=${clientProof}`;
          scram.serverFirst = serverFirst;
          scram.authMessage = authMessage;
          scram.salted = salted;
          await this._write(frame('p', Buffer.from(clientFinal, 'utf8')));
          continue;
        }
        if (authType === 12) {
          if (!scram) throw new PostgresError('unexpected SASL final');
          const serverFinal = payload.subarray(4).toString('utf8');
          const fields = Object.fromEntries(serverFinal.split(',').map((kv) => {
            const i = kv.indexOf('=');
            return [kv.slice(0, i), kv.slice(i + 1)];
          }));
          if (fields.e) throw new PostgresError(`SCRAM server error: ${fields.e}`, { code: 'SCRAM_ERROR' });
          const serverKey = hmacSha256(scram.salted, Buffer.from('Server Key', 'utf8'));
          const serverSig = hmacSha256(serverKey, Buffer.from(scram.authMessage, 'utf8')).toString('base64');
          if (!fields.v) throw new PostgresError('SCRAM server signature missing');
          if (fields.v !== serverSig) throw new PostgresError('SCRAM server signature mismatch');
          continue;
        }
        throw new PostgresError(`unsupported postgres authentication type ${authType}`, { code: 'UNSUPPORTED_AUTH' });
      }
      if (type === 'S') {
        const k = cstr(payload, 0);
        const v = cstr(payload, k.next);
        this.serverParams[k.value] = v.value;
      } else if (type === 'K') {
        this.backendPid = payload.readInt32BE(0);
        this.backendSecret = payload.readInt32BE(4);
      } else if (type === 'Z') {
        ready = true;
      } else if (type === 'E') {
        throw parseErrorFields(payload);
      } else if (type === 'N') {
        // notice ignored
      } else {
        throw new PostgresError(`unexpected message '${type}' during startup`);
      }
    }
  }

  query(sql, { timeoutMs = this.queryTimeoutMs } = {}) {
    if (typeof sql !== 'string' || !sql.trim()) throw new TypeError('sql must be a non-empty string');
    if (sql.includes('\0')) throw new RangeError('sql must not contain NUL');
    const run = async () => {
      await this.connect();
      await this._write(frame('Q', Buffer.concat([Buffer.from(sql, 'utf8'), Buffer.from([0])])));
      let fields = [];
      const rows = [];
      let command = '';
      let rowCount = 0;
      let tag = '';
      let error = null;
      for (;;) {
        const { type, payload } = await this._nextMessage(timeoutMs);
        if (type === 'T') fields = parseRowDescription(payload);
        else if (type === 'D') rows.push(parseDataRow(payload, fields));
        else if (type === 'C') {
          const parsed = parseCommandTag(cstr(payload, 0).value);
          command = parsed.command; rowCount = parsed.rowCount; tag = parsed.tag;
        } else if (type === 'I') {
          command = 'EMPTY';
        } else if (type === 'E') {
          error = parseErrorFields(payload);
        } else if (type === 'Z') {
          if (error) throw error;
          return { fields, rows, rowCount, command, tag };
        } else if (type === 'S') {
          const k = cstr(payload, 0);
          const v = cstr(payload, k.next);
          this.serverParams[k.value] = v.value;
        } else if (type === 'N' || type === 'A') {
          // ignore notice / notification
        } else if (type === '1' || type === '2' || type === '3') {
          // ignore extended-protocol responses
        } else if (type === 'G' || type === 'H' || type === 'W') {
          throw new PostgresError(`COPY protocol is not supported (${type})`);
        } else {
          // Unknown/unsupported messages are ignored rather than corrupting the stream framing.
        }
      }
    };
    const result = this._queryQueue.then(run, run);
    this._queryQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  destroy() {
    const s = this.socket;
    this.socket = null;
    this.connected = false;
    this._rejectWaiters(new Error('postgres connection destroyed'));
    if (s) s.destroy();
  }

  async end() {
    const s = this.socket;
    if (!s || s.destroyed) { this.socket = null; this.connected = false; return; }
    try { await this._write(frame('X')); } catch { /* best-effort terminate */ }
    this.socket = null;
    this.connected = false;
    await new Promise((resolve) => {
      if (s.destroyed) { resolve(); return; }
      const timer = setTimeout(() => { s.destroy(); resolve(); }, 500);
      if (typeof timer.unref === 'function') timer.unref();
      s.once('close', () => { clearTimeout(timer); resolve(); });
      s.end();
    });
  }
}

export { buildStartupMessage, frame };
export default PostgresClient;