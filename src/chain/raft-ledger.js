/**
 * Replicated ledger replica: Raft log + deterministic LedgerService state machine.
 *
 * Each replica owns a LedgerService with NO WAL (the Raft log is the source of truth).
 * Mutating ledger calls are accepted only by the current leader, encoded into a
 * deterministic command, replicated through Raft, and applied in log order on every
 * replica by invoking the same LedgerService method with identical arguments. All
 * time-bearing ledger methods get a leader-assigned nowMs injected into the command
 * so replicas never call Date.now() independently.
 *
 * State-machine reads run locally by default; `linearizableRead()` performs a Raft
 * read-index quorum barrier and waits for local apply before reading. Followers can
 * optionally forward writes to the current leader via a caller-supplied
 * `forwardToLeader({leaderId, method, args})` hook; without it writes throw NOT_LEADER.
 *
 * This is a reference replica; HTTP wiring is available through createLedgerHttpServer
 * (async-aware) but deployment remains opt-in.
 */
import { LedgerService, LedgerError } from './ledger.js';
import { bytesToHex, hexToBytes } from './bytes.js';
import { blake3 } from './blake3.js';
import { RaftNode, RaftError } from './raft.js';

const CODEC = '__pummel_codec';
export const RAFT_LEDGER_SNAPSHOT_FORMAT = 'pummel-raft-ledger-snapshot';
export const RAFT_LEDGER_SNAPSHOT_VERSION = 1;
export const LINEARIZABLE_READ_METHODS = Object.freeze(['getAccount', 'getSession', 'getSettlement', 'getArbitration']);

function encodeValue(value, seen = new Set()) {
  if (value === undefined) return { [CODEC]: 'undefined' };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite numbers are not JSON/Raft safe');
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'bigint') return { [CODEC]: 'bigint', v: value.toString() };
  if (value instanceof Uint8Array) return { [CODEC]: 'bytes', v: bytesToHex(value) };
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('cyclic value cannot be replicated');
    seen.add(value);
    const out = value.map((item) => encodeValue(item, seen));
    seen.delete(value);
    return out;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) throw new TypeError('cyclic value cannot be replicated');
    seen.add(value);
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (typeof v === 'function' || typeof v === 'symbol') throw new TypeError('functions/symbols cannot be replicated');
      out[key] = encodeValue(v, seen);
    }
    seen.delete(value);
    return out;
  }
  throw new TypeError(`unsupported ledger command value type: ${typeof value}`);
}

function decodeValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value;
  if (Array.isArray(value)) return value.map(decodeValue);
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 2 && value[CODEC] !== undefined && 'v' in value) {
      if (value[CODEC] === 'bigint') return BigInt(value.v);
      if (value[CODEC] === 'bytes') return hexToBytes(String(value.v));
    }
    if (keys.length === 1 && value[CODEC] === 'undefined') return undefined;
    const out = {};
    for (const key of keys) out[key] = decodeValue(value[key]);
    return out;
  }
  throw new RaftError('BAD_COMMAND', 'unsupported encoded ledger value');
}

/**
 * method -> index of the options object argument that accepts nowMs.
 * The leader injects a single clock value when nowMs is null/undefined so every
 * replica executes the ledger method with identical timestamps.
 */
export const RAFT_LEDGER_WRITE_METHODS = Object.freeze({
  createAccount: -1,
  deposit: -1,
  addStake: -1,
  slash: -1,
  requestSession: 0,
  activateSession: 1,
  markPlayerViolation: -1,
  bindGenesis: -1,
  cancelSession: 1,
  openArbitration: 1,
  proposeArbitration: 1,
  finalizeArbitration: 1,
  cancelArbitration: 1,
  expireSessions: 0,
  settleSession: -1,
});

function prepareWriteArgs(method, args, now) {
  if (!Object.prototype.hasOwnProperty.call(RAFT_LEDGER_WRITE_METHODS, method)) {
    throw new RaftError('BAD_COMMAND', `unknown ledger method ${method}`);
  }
  const idx = RAFT_LEDGER_WRITE_METHODS[method];
  const out = args.slice();
  if (idx < 0) return out;
  let opts = out[idx];
  if (opts === undefined || opts === null) opts = {};
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TypeError(`${method} options must be an object`);
  }
  const cloned = { ...opts };
  if (cloned.nowMs === undefined || cloned.nowMs === null) cloned.nowMs = now;
  out[idx] = cloned;
  return out;
}

export class RaftLedgerReplica {
  constructor({
    id,
    peers,
    storage,
    send = null,
    forwardToLeader = null,
    ledgerSeed = null,
    clock = () => Date.now(),
    random = Math.random,
    electionTimeoutMs = 150,
    electionJitterMs = null,
    heartbeatIntervalMs = 50,
    maxAppendEntries = 128,
    readTimeoutMs = 1000,
  } = {}) {
    if (ledgerSeed !== null && ledgerSeed !== undefined && (!(ledgerSeed instanceof Uint8Array) || ledgerSeed.length !== 32)) {
      throw new TypeError('ledgerSeed must be 32 bytes or null');
    }
    if (forwardToLeader !== null && typeof forwardToLeader !== 'function') {
      throw new TypeError('forwardToLeader must be a function or null');
    }
    this.forwardToLeader = forwardToLeader;
    this._forwardedWrites = 0;
    this._forwardFailures = 0;
    this._linearizableReads = 0;
    this.id = id;
    this._ledgerSeed = ledgerSeed || null;
    this.ledger = new LedgerService({ walPath: null, ledgerSeed: this._ledgerSeed });
    this._sessionCounter = 0;
    this.raft = new RaftNode({
      id,
      peers,
      storage,
      send,
      clock,
      random,
      electionTimeoutMs,
      electionJitterMs,
      heartbeatIntervalMs,
      maxAppendEntries,
      readTimeoutMs,
      apply: (entry) => this._applyEntry(entry),
      applySnapshot: (snapshot) => this._restoreLedgerSnapshot(snapshot),
    });
  }

  _exportLedgerSnapshot() {
    return {
      format: RAFT_LEDGER_SNAPSHOT_FORMAT,
      version: RAFT_LEDGER_SNAPSHOT_VERSION,
      ledgerPubkey: this.ledger.stats().ledgerPubkey,
      seq: this.ledger.seq,
      events: this.ledger.exportEvents(),
    };
  }

  _restoreLedgerSnapshot(snapshot) {
    const data = snapshot && typeof snapshot === 'object' ? snapshot.data : null;
    if (!data || typeof data !== 'object' || Array.isArray(data)
      || data.format !== RAFT_LEDGER_SNAPSHOT_FORMAT || data.version !== RAFT_LEDGER_SNAPSHOT_VERSION
      || typeof data.ledgerPubkey !== 'string' || !Array.isArray(data.events)) {
      throw new RaftError('BAD_SNAPSHOT', 'malformed ledger snapshot payload');
    }
    const expectedPubkey = this.ledger.stats().ledgerPubkey;
    if (data.ledgerPubkey !== expectedPubkey) {
      throw new RaftError('BAD_SNAPSHOT', 'snapshot ledger identity does not match replica seed');
    }
    const restored = LedgerService.fromEvents(data.events, { ledgerSeed: this._ledgerSeed });
    if (Number(data.seq) !== restored.seq) {
      throw new RaftError('BAD_SNAPSHOT', `snapshot seq ${data.seq} does not match ${restored.seq} events`);
    }
    this.ledger = restored;
    this._sessionCounter = 0;
  }

  /** Persist a ledger state-machine snapshot at the current lastApplied index and compact the log. */
  async snapshot() {
    const result = await this.raft.takeSnapshot(() => this._exportLedgerSnapshot());
    return { ...this.stats(), snapshotCreated: result.snapshotCreated };
  }

  _applyEntry(entry) {
    const cmd = entry.command;
    if (!cmd || typeof cmd !== 'object') throw new RaftError('BAD_COMMAND', 'malformed ledger command');
    if (cmd.noop === true) return null;
    if (cmd.op !== 'ledger' || typeof cmd.method !== 'string') throw new RaftError('BAD_COMMAND', 'unknown raft command');
    if (!Object.prototype.hasOwnProperty.call(RAFT_LEDGER_WRITE_METHODS, cmd.method)) {
      throw new RaftError('BAD_COMMAND', `unknown ledger method ${cmd.method}`);
    }
    const args = decodeValue(cmd.args);
    if (!Array.isArray(args)) throw new RaftError('BAD_COMMAND', 'ledger command args must be an array');
    const fn = this.ledger[cmd.method];
    if (typeof fn !== 'function') throw new RaftError('BAD_COMMAND', `ledger method ${cmd.method} missing`);
    return fn.apply(this.ledger, args);
  }

  async _write(method, args) {
    if (!this.raft.isLeader) {
      const leaderId = this.raft.leaderId;
      if (this.forwardToLeader && leaderId && leaderId !== this.id) {
        // Clone via the Raft codec so forwarded and local calls see identical JSON-safe values.
        const forwardedArgs = args.map((value) => decodeValue(encodeValue(value)));
        this._forwardedWrites += 1;
        try {
          return await this.forwardToLeader({ leaderId, method, args: forwardedArgs });
        } catch (err) {
          this._forwardFailures += 1;
          throw err;
        }
      }
      throw new RaftError('NOT_LEADER', `not leader (leaderId=${leaderId})`, { leaderId });
    }
    const now = this.raft.clock();
    const prepared = prepareWriteArgs(method, args, now);
    if (method === 'requestSession' && prepared[0] && prepared[0].sessionId == null) {
      // LedgerService generates a random session id when one is omitted; the leader must
      // instead pick a deterministic id and replicate it so every replica agrees.
      this._sessionCounter += 1;
      const digest = blake3(`pummel-raft-ledger:session:v1:${this.id}:${this.ledger.seq}:${this._sessionCounter}:${now}`);
      prepared[0].sessionId = bytesToHex(digest.slice(0, 16));
    }
    const result = await this.raft.propose({
      op: 'ledger',
      method,
      args: encodeValue(prepared),
    });
    return result;
  }

  async init(now = this.raft.clock()) { return this.raft.init(now); }
  async start(now = this.raft.clock()) { return this.raft.start(now); }
  async tick(now = this.raft.clock()) { return this.raft.tick(now); }
  async handleMessage(from, message, now = this.raft.clock()) { return this.raft.handleMessage(from, message, now); }
  async close() { return this.raft.close(); }

  get isLeader() { return this.raft.isLeader; }
  get leaderId() { return this.raft.leaderId; }
  get role() { return this.raft.role; }
  get seq() { return this.ledger.seq; }
  get events() { return this.ledger.events; }

  // ---- replicated ledger write API (leader only; resolves after majority commit + apply) ----
  async createAccount(...args) { return this._write('createAccount', args); }
  async deposit(...args) { return this._write('deposit', args); }
  async addStake(...args) { return this._write('addStake', args); }
  async slash(...args) { return this._write('slash', args); }
  async requestSession(...args) { return this._write('requestSession', args); }
  async activateSession(...args) { return this._write('activateSession', args); }
  async markPlayerViolation(...args) { return this._write('markPlayerViolation', args); }
  async bindGenesis(...args) { return this._write('bindGenesis', args); }
  async cancelSession(...args) { return this._write('cancelSession', args); }
  async openArbitration(...args) { return this._write('openArbitration', args); }
  async proposeArbitration(...args) { return this._write('proposeArbitration', args); }
  async finalizeArbitration(...args) { return this._write('finalizeArbitration', args); }
  async cancelArbitration(...args) { return this._write('cancelArbitration', args); }
  async expireSessions(...args) { return this._write('expireSessions', args); }
  async settleSession(...args) { return this._write('settleSession', args); }

  // ---- local deterministic reads ----
  readIndex(now = this.raft.clock()) { return this.raft.readIndex(now); }
  waitApplied(index) { return this.raft.waitApplied(index); }
  getAccount(pubkey) { return this.ledger.getAccount(pubkey); }
  getSession(sessionId) { return this.ledger.getSession(sessionId); }
  getSettlement(idempotencyKey) { return this.ledger.getSettlement(idempotencyKey); }
  getArbitration(sessionId) { return this.ledger.getArbitration(sessionId); }

  // ---- linearizable reads (leader only: read-index quorum barrier + wait local apply) ----
  async linearizableRead(method, args = [], now = this.raft.clock()) {
    if (!LINEARIZABLE_READ_METHODS.includes(method)) {
      throw new RangeError(`unsupported linearizable read method: ${method}`);
    }
    if (!Array.isArray(args)) throw new TypeError('args must be an array');
    this._linearizableReads += 1;
    const index = await this.raft.readIndex(now);
    await this.raft.waitApplied(index);
    return this.ledger[method](...args);
  }

  linearizableGetAccount(pubkey, now) { return this.linearizableRead('getAccount', [pubkey], now); }
  linearizableGetSession(sessionId, now) { return this.linearizableRead('getSession', [sessionId], now); }
  linearizableGetSettlement(idempotencyKey, now) { return this.linearizableRead('getSettlement', [idempotencyKey], now); }
  linearizableGetArbitration(sessionId, now) { return this.linearizableRead('getArbitration', [sessionId], now); }

  stats() {
    const base = this.ledger.stats();
    const raft = this.raft.stats();
    return {
      ...base,
      id: this.id,
      role: raft.role,
      term: raft.currentTerm,
      leaderId: raft.leaderId,
      logLength: raft.logLength,
      lastLogIndex: raft.lastLogIndex,
      lastLogTerm: raft.lastLogTerm,
      snapshotIndex: raft.snapshotIndex,
      snapshotTerm: raft.snapshotTerm,
      commitIndex: raft.commitIndex,
      lastApplied: raft.lastApplied,
      forwardedWrites: this._forwardedWrites,
      forwardFailures: this._forwardFailures,
      linearizableReads: this._linearizableReads,
      raft,
    };
  }
}

export { encodeValue, decodeValue, prepareWriteArgs };
export { RaftError, LedgerError };