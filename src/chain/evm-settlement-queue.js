// Durable settlement queue for the EVM relayer (docs/evm-l2-settlement.md §13.3).
//
// The relayer CLI (`scripts/evm-relayer.mjs`) submits one transaction per invocation. That is
// fine for interactive use but weak for unattended operation: a crash between "tx broadcast"
// and "tx recorded", or a nonce/network hiccup, loses the job. This module adds a small spool +
// state-file worker around the same `EvmRelayer`:
//
//   spoolDir/<job>.json   operator (or game server) drops a job file describing the intent
//   statePath             queue-owned JSON ledger of every job it has seen:
//                         { version: 1, jobs: { <id>: { status, digest, sid, txHash, blockNumber,
//                           attempts, lastError, updatedAt } } }
//
// Status lifecycle: pending → submitted → confirmed | failed (with `retrying` after a
// transient submission error). "submitted" means the tx is mined (receipt.status == 1) but
// does not yet have `confirmations` blocks on top; `processOnce()` promotes it to "confirmed"
// once `eth_blockNumber >= receiptBlock + confirmations - 1`. A receipt with status 0 or a
// reverted submission is terminal ("failed") and is never retried automatically — operators
// inspect state, follow the revert reason (stale digest, expired window, …) and re-enqueue
// a fresh job under a new id when appropriate.
//
// The state file is rewritten atomically (tmp + rename) so a crash can only leave the previous
// complete state behind, never a half-written JSON document.
//
// Job file shape (`<id>.json` in spoolDir; `id` is also taken from the filename stem):
//   {
//     "id": "settle-<sid>-<epoch>",           // optional; default = filename stem
//     "type": "settle" | "challenge" | "expire" | "expire-frozen" | "expire-disputed",
//     "sid": "<32 hex chars>",                // session id (bytes16)
//     "settlement": { … },                    // settle / expire-disputed only: Settlement tuple
//     "sigs": ["0x…", …],                     // settle: pre-collected 65-byte sigs (preferred)
//     "evidenceHash": "0x<64hex>"             // challenge only
//   }
// A settle job with no (or fewer than 3) sigs can be signed locally on non-mainnet chains only
// when `validatorKeys` were explicitly supplied to the queue; mainnet queues refuse
// `validatorKeys` entirely (collect ≥3 validator signatures off-chain into `sigs`). Jobs whose
// id is already confirmed/failed are skipped untouched, which makes re-scans idempotent.

import fs from 'node:fs';
import path from 'node:path';

import { signSettlement, toBigInt, normalizeHex } from './evm-relayer.js';
import { settlementDigestHex } from './evm-settlement.js';
import { isMainnetChainId } from './evm-mainnet-gate.js';

export const QUEUE_STATE_VERSION = 1;
export const DEFAULT_CONFIRMATIONS = 2;
export const DEFAULT_MAX_ATTEMPTS = 3;

const TERMINAL = new Set(['confirmed', 'failed', 'skipped']);
const JOB_TYPES = new Set(['settle', 'challenge', 'expire', 'expire-frozen', 'expire-disputed']);

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function loadStateFile(file) {
  if (!file || !fs.existsSync(file)) return { version: QUEUE_STATE_VERSION, jobs: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || typeof parsed.jobs !== 'object' || parsed.jobs === null) {
    throw new Error(`settlement queue state is malformed: ${file}`);
  }
  if (parsed.version !== undefined && parsed.version !== QUEUE_STATE_VERSION) {
    throw new Error(`unsupported settlement queue state version ${parsed.version} (expected ${QUEUE_STATE_VERSION})`);
  }
  return { version: QUEUE_STATE_VERSION, jobs: { ...parsed.jobs } };
}

function normalizeSid(sid) {
  const hex = normalizeHex(sid).replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new TypeError(`sid must be 16 bytes (32 hex chars), got ${sid}`);
  return hex.toLowerCase();
}

function normalizeJob(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') throw new TypeError('job must be a JSON object');
  const id = String(raw.id ?? fallbackId ?? '').trim();
  if (!id) throw new TypeError('job id is required');
  const type = String(raw.type ?? 'settle').toLowerCase();
  if (!JOB_TYPES.has(type)) throw new TypeError(`job ${id}: unknown type ${raw.type}`);
  const job = { id, type, sid: normalizeSid(raw.sid) };
  if (type === 'settle') {
    if (!raw.settlement || typeof raw.settlement !== 'object') throw new TypeError(`job ${id}: settlement is required`);
    job.settlement = raw.settlement;
    job.sigs = Array.isArray(raw.sigs) ? raw.sigs.map((s) => normalizeHex(s).toLowerCase()) : [];
  }
  if (type === 'expire-disputed') {
    if (!raw.settlement || typeof raw.settlement !== 'object' || Array.isArray(raw.settlement)) {
      throw new TypeError(`job ${id}: settlement is required for expire-disputed`);
    }
    job.settlement = raw.settlement;
  }
  if (type === 'challenge') {
    if (!raw.evidenceHash) throw new TypeError(`job ${id}: evidenceHash is required`);
    const hex = normalizeHex(raw.evidenceHash).replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new TypeError(`job ${id}: evidenceHash must be 32 bytes`);
    job.evidenceHash = `0x${hex.toLowerCase()}`;
  }
  return job;
}

function blockNumberOf(receipt) {
  if (!receipt || receipt.blockNumber === null || receipt.blockNumber === undefined) return null;
  return Number(toBigInt(receipt.blockNumber, 'blockNumber'));
}

function receiptOk(receipt) {
  if (!receipt || receipt.status === undefined || receipt.status === null) return true;
  return toBigInt(receipt.status, 'status') === 1n;
}

export class EvmSettlementQueue {
  /**
   * @param {object} config
   * @param {import('./evm-relayer.js').EvmRelayer} config.relayer sending relayer (any object
   *   exposing `client.call`, `chainId`, `contract`, `settleSession`/`challengeSession`/`expireSession`)
   * @param {string} [config.spoolDir] directory scanned for `*.json` job files
   * @param {string|null} [config.statePath] persistent state file (null → in-memory only)
   * @param {string[]} [config.validatorKeys] validator private keys used to co-sign settle jobs
   *   that arrive without signatures
   * @param {number} [config.confirmations=2] blocks on top of the inclusion block before a
   *   submitted job becomes `confirmed`
   * @param {number} [config.maxAttempts=3] transient submission failures (RPC errors, timeouts)
   *   tolerated per job before it is marked `failed`
   * @param {Function} [config.now] clock override for tests
   */
  constructor({
    relayer,
    spoolDir = null,
    statePath = null,
    validatorKeys = [],
    confirmations = DEFAULT_CONFIRMATIONS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    now = () => Date.now(),
  } = {}) {
    if (!relayer || !relayer.client || typeof relayer.client.call !== 'function') {
      throw new TypeError('relayer with an RPC client is required');
    }
    if (!Number.isInteger(confirmations) || confirmations < 0) throw new RangeError('confirmations must be an integer >= 0');
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new RangeError('maxAttempts must be an integer >= 1');
    this.relayer = relayer;
    this.spoolDir = spoolDir ? path.resolve(spoolDir) : null;
    this.statePath = statePath ? path.resolve(statePath) : null;
    this.validatorKeys = Array.isArray(validatorKeys) ? [...validatorKeys] : [];
    if (this.validatorKeys.length > 0 && relayer.chainId !== null && relayer.chainId !== undefined && isMainnetChainId(relayer.chainId)) {
      throw new Error(`refusing to configure validatorKeys on mainnet queue (chainId ${relayer.chainId}); use pre-collected sigs in spool jobs`);
    }
    this.confirmations = confirmations;
    this.maxAttempts = maxAttempts;
    this.now = now;
    this._state = loadStateFile(this.statePath);
  }

  /** Current queue state (plain JSON-compatible copy). */
  snapshot() {
    return JSON.parse(JSON.stringify(this._state));
  }

  _save() {
    if (this.statePath) atomicWriteJson(this.statePath, this._state);
  }

  _upsert(id, patch) {
    const prev = this._state.jobs[id] || { status: 'pending', attempts: 0 };
    this._state.jobs[id] = { ...prev, ...patch, updatedAt: new Date(this.now()).toISOString() };
    this._save();
    return this._state.jobs[id];
  }

  // ---- confirmation tracking -------------------------------------------------

  /**
   * Re-read receipts of every "submitted" job and promote those with enough confirmations.
   * Returns the number of jobs whose status changed this pass.
   */
  async pollSubmitted() {
    const submitted = Object.entries(this._state.jobs).filter(([, j]) => j.status === 'submitted');
    if (submitted.length === 0) return 0;
    let head = null;
    try {
      head = Number(toBigInt(await this.relayer.client.call('eth_blockNumber', []), 'blockNumber'));
    } catch (err) {
      for (const [id, job] of submitted) {
        this._upsert(id, { lastError: `eth_blockNumber failed: ${err.message}` });
      }
      return 0;
    }
    let changed = 0;
    for (const [id, job] of submitted) {
      let receipt;
      try {
        receipt = await this.relayer.client.call('eth_getTransactionReceipt', [job.txHash]);
      } catch (err) {
        this._upsert(id, { lastError: `eth_getTransactionReceipt failed: ${err.message}` });
        continue;
      }
      if (!receipt || receipt.blockNumber === null || receipt.blockNumber === undefined) continue;
      const included = blockNumberOf(receipt);
      if (!receiptOk(receipt)) {
        this._upsert(id, { status: 'failed', blockNumber: included, lastError: 'transaction reverted on chain', receipt });
        changed += 1;
        continue;
      }
      if (head !== null && head >= included + this.confirmations - 1) {
        this._upsert(id, { status: 'confirmed', blockNumber: included, lastError: null, receipt });
        changed += 1;
      } else {
        this._upsert(id, { blockNumber: included });
      }
    }
    return changed;
  }

  // ---- submission ------------------------------------------------------------

  _listSpoolFiles() {
    if (!this.spoolDir || !fs.existsSync(this.spoolDir)) return [];
    const stateName = this.statePath ? path.basename(this.statePath) : null;
    return fs.readdirSync(this.spoolDir)
      .filter((f) => f.endsWith('.json') && !f.includes('.tmp') && f !== stateName)
      .sort();
  }

  _readJob(file) {
    const stem = path.basename(file, '.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizeJob(raw, stem);
  }

  async _submitSettle(job) {
    const { relayer } = this;
    let settlement = job.settlement;
    let sigs = Array.isArray(job.sigs) ? job.sigs : [];
    if (sigs.length < 3) {
      if (this.validatorKeys.length < 3) {
        throw Object.assign(new Error('settle job needs >= 3 signatures or >= 3 validatorKeys'), { permanent: true });
      }
      if (relayer.chainId === null || relayer.chainId === undefined) await relayer.resolveChainId();
      if (isMainnetChainId(relayer.chainId)) {
        throw Object.assign(new Error(`refusing to sign settle job with validatorKeys on mainnet chainId ${relayer.chainId}; use pre-collected sigs`), { permanent: true });
      }
      const signed = signSettlement({
        chainId: relayer.chainId,
        contract: relayer.contract,
        settlement,
        validatorKeys: this.validatorKeys,
      });
      sigs = signed.sigs;
    }
    return relayer.settleSession({ sid: job.sid, settlement, sigs }, { wait: true });
  }

  async _submit(job) {
    const { relayer } = this;
    if (job.type === 'settle') return this._submitSettle(job);
    if (job.type === 'challenge') return relayer.challengeSession({ sid: job.sid, evidenceHash: job.evidenceHash }, { wait: true });
    if (job.type === 'expire-frozen') return relayer.expireFrozenSession({ sid: job.sid }, { wait: true });
    if (job.type === 'expire-disputed') return relayer.expireDisputedSession({ sid: job.sid, settlement: job.settlement }, { wait: true });
    return relayer.expireSession({ sid: job.sid }, { wait: true });
  }

  async _processJob(job) {
    const existing = this._state.jobs[job.id];
    if (existing && TERMINAL.has(existing.status)) return existing.status;
    if (existing && existing.status === 'submitted') return 'submitted';

    const digest = job.type === 'settle'
      ? settlementDigestHex({ chainId: this.relayer.chainId, contract: this.relayer.contract, settlement: job.settlement })
      : null;
    let result;
    try {
      result = await this._submit(job);
    } catch (err) {
      const attempts = (existing?.attempts || 0) + 1;
      const permanent = err.permanent === true || /revert/i.test(String(err.message));
      const status = permanent || attempts >= this.maxAttempts ? 'failed' : 'retrying';
      this._upsert(job.id, { status, type: job.type, sid: job.sid, digest, attempts, lastError: String(err.message || err) });
      return status;
    }
    const txHash = result && result.hash ? String(result.hash).toLowerCase() : null;
    if (!txHash) {
      this._upsert(job.id, { status: 'failed', type: job.type, sid: job.sid, digest, attempts: (existing?.attempts || 0) + 1, lastError: 'relayer returned no transaction hash' });
      return 'failed';
    }
    const receipt = result.receipt || null;
    const included = blockNumberOf(receipt);
    const base = {
      type: job.type,
      sid: job.sid,
      digest,
      txHash,
      blockNumber: included,
      attempts: (existing?.attempts || 0) + 1,
      lastError: null,
      receipt,
    };
    if (receipt && !receiptOk(receipt)) {
      this._upsert(job.id, { ...base, status: 'failed', lastError: 'transaction reverted on chain' });
      return 'failed';
    }
    this._upsert(job.id, { ...base, status: 'submitted' });
    return 'submitted';
  }

  /**
   * One full pass: resolve confirmations → submit every new/retryable spool job → resolve
   * confirmations again so a job whose confirmation depth is already met (nothing else
   * pending on chain) finishes as "confirmed" in the same call.
   * Returns `{ picked, submitted, failed, confirmed, pending, jobs }` where `jobs` maps each
   * job touched this pass to its status after the pass.
   */
  async processOnce() {
    const before = new Set(Object.entries(this._state.jobs).filter(([, j]) => j.status === 'confirmed').map(([id]) => id));
    await this.pollSubmitted();
    const touched = {};
    for (const file of this._listSpoolFiles()) {
      let job;
      try {
        job = this._readJob(path.join(this.spoolDir, file));
      } catch (err) {
        const id = path.basename(file, '.json');
        this._upsert(id, { status: 'failed', type: 'invalid', attempts: (this._state.jobs[id]?.attempts || 0), lastError: `invalid job: ${err.message}` });
        touched[id] = 'failed';
        continue;
      }
      const status = await this._processJob(job);
      touched[job.id] = status;
    }
    await this.pollSubmitted();
    const summary = { picked: Object.keys(touched).length, submitted: 0, failed: 0, confirmed: 0, pending: 0, jobs: {} };
    for (const [id, status] of Object.entries(touched)) {
      const now = this._state.jobs[id]?.status ?? status;
      summary.jobs[id] = now;
      if (now === 'submitted' || now === 'retrying' || now === 'pending') summary.pending += 1;
      else if (now === 'confirmed') summary.confirmed += 1;
      else if (now === 'failed') summary.failed += 1;
      if (now === 'submitted' || now === 'confirmed') summary.submitted += 1;
    }
    // Jobs confirmed in the first poll pass but not in the spool still count.
    for (const [id, job] of Object.entries(this._state.jobs)) {
      if (job.status === 'confirmed' && !before.has(id) && !(id in summary.jobs)) summary.confirmed += 1;
    }
    return summary;
  }

  /** Convenience wait used by tests/CLI: poll until no job is submitted/pending or timeout. */
  async drain({ pollMs = 100, timeoutMs = 60_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const summary = await this.processOnce();
      if (summary.pending === 0) return summary;
      if (Date.now() > deadline) throw new Error(`settlement queue did not drain within ${timeoutMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}