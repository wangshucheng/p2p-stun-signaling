/**
 * Ledger service (the "bank"): sole accounting writer, session issuance & escrow, EndBlock
 * settlement, idempotency, WAL persistence. It never runs game logic and never produces blocks.
 *
 * Deployment note: single-instance + JSONL WAL (replay on startup) is the minimum viable
 * implementation of §14.3; the state machine is deterministic so the event log can be
 * replicated by Raft + Postgres in production without changing accounting rules.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { blake3 } from './blake3.js';
import { bytesToHex, hexToBytes, bytesEqual, ByteWriter } from './bytes.js';
import { verifyBytes, keyPairFromSeed } from './keys.js';
import {
  decodeEndBlock, encodeEndBlock, verifyEndBlock, computeRewardsRoot, headerHash, decodeBlockHeader,
  PROTOCOL_VERSION, END_RESULT, verifyFeeRecord, decodeFeeRecord,
} from './protocol.js';
import { LedgerArbitrationMixin } from './ledger-arbitration.js';
import { deserializePartyState, partyStateRoot } from './party-engine.js';
import {
  DEFAULT_PENDING_TTL_MS, DEFAULT_ACTIVE_TTL_MS, DEFAULT_ARBITRATION_TIMELOCK_MS,
  LedgerError, normalizeNowMs, normalizeTtlMs, normPubkey, toBytes32, toAmount, amountStr,
  cloneAccount, sessionView,
} from './ledger-common.js';

export {
  DEFAULT_PENDING_TTL_MS, DEFAULT_ACTIVE_TTL_MS, DEFAULT_ARBITRATION_TIMELOCK_MS, LedgerError,
} from './ledger-common.js';

/** UTC day key ('YYYY-MM-DD') for daily caps; null for missing/invalid timestamps. */
function utcDayKey(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n).toISOString().slice(0, 10);
}

export const LEDGER_SNAPSHOT_FORMAT = 'pummel-chain.ledger-snapshot';
export const LEDGER_SNAPSHOT_VERSION = 1;

/** Encode in-memory ledger state (BigInt / Uint8Array / Map / Set) as JSON-safe tagged values. */
function encodeSnapshotValue(v) {
  if (v === null) return null;
  const t = typeof v;
  if (t === 'bigint') return { $t: 'bigint', v: v.toString() };
  if (t === 'undefined') return { $t: 'undef' };
  if (t !== 'object') return v;
  if (v instanceof Uint8Array) return { $t: 'bytes', v: Buffer.from(v).toString('hex') };
  if (v instanceof Date) return { $t: 'date', v: v.toISOString() };
  if (Array.isArray(v)) return v.map(encodeSnapshotValue);
  if (v instanceof Map) return { $t: 'map', v: [...v.entries()].map(([k, val]) => [encodeSnapshotValue(k), encodeSnapshotValue(val)]) };
  if (v instanceof Set) return { $t: 'set', v: [...v].map(encodeSnapshotValue) };
  const keys = Object.keys(v);
  if (Object.prototype.hasOwnProperty.call(v, '$t')) {
    return { $t: 'object', v: keys.map((k) => [k, encodeSnapshotValue(v[k])]) };
  }
  const out = {};
  for (const k of keys) out[k] = encodeSnapshotValue(v[k]);
  return out;
}

function decodeSnapshotValue(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(decodeSnapshotValue);
  if (Object.prototype.hasOwnProperty.call(v, '$t') && typeof v.$t === 'string') {
    switch (v.$t) {
      case 'bigint': return BigInt(v.v);
      case 'undef': return undefined;
      case 'bytes': return new Uint8Array(Buffer.from(String(v.v), 'hex'));
      case 'date': return new Date(v.v);
      case 'map': return new Map(v.v.map(([k, val]) => [decodeSnapshotValue(k), decodeSnapshotValue(val)]));
      case 'set': return new Set(v.v.map(decodeSnapshotValue));
      case 'object': {
        const out = {};
        for (const [k, val] of v.v) out[k] = decodeSnapshotValue(val);
        return out;
      }
      default: throw new Error(`unknown snapshot tag ${v.$t}`);
    }
  }
  const out = {};
  for (const k of Object.keys(v)) out[k] = decodeSnapshotValue(v[k]);
  return out;
}

function fsyncDirBestEffort(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch {
    // Directory fsync is not supported on every platform (e.g. Windows); file fsync + atomic rename still holds.
  }
}

/** Write a file atomically (temp + fsync + rename) and best-effort fsync the parent directory. */
function writeFileAtomic(filePath, text) {
  const dir = path.dirname(path.resolve(filePath));
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  fsyncDirBestEffort(dir);
}

function copyFileAtomic(src, dst) {
  const dir = path.dirname(path.resolve(dst));
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${dst}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.copyFileSync(src, tmp);
  const fd = fs.openSync(tmp, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, dst);
  fsyncDirBestEffort(dir);
}

/**
 * True when an EndBlock's signed 95-byte preimage matches an already settled EndBlock.
 * Different valid signature subsets (e.g. 3-of-4 vs 4-of-4 after finality gossip) decode
 * to the same preimage and must be treated as the same settlement, not a conflict.
 * Legacy WAL settle events predating endBlockPreimage fall back to field comparison.
 */
function sameSettlementPreimage(decoded, existing) {
  if (existing.endBlockPreimage) return bytesEqual(decoded.preimage, hexToBytes(existing.endBlockPreimage));
  return decoded.version === PROTOCOL_VERSION
    && decoded.lastEpoch === existing.lastEpoch
    && bytesEqual(decoded.lastBlockHash, hexToBytes(existing.lastBlockHash))
    && bytesEqual(decoded.rewardsRoot, hexToBytes(existing.rewardsRoot))
    && amountStr(decoded.totalFee) === existing.totalFee
    && decoded.result === existing.result;
}

export class LedgerService extends LedgerArbitrationMixin {
  /**
   * @param {object} opts
   * @param {string|null} [opts.walPath] append-only JSONL event log path
   * @param {Uint8Array} [opts.ledgerSeed] optional deterministic server identity seed
   */
  constructor({ walPath = null, ledgerSeed = null } = {}) {
    super(); // LedgerArbitrationMixin has no constructor state; required by derived-class semantics.
    this.walPath = walPath;
    this.ledgerKey = keyPairFromSeed(ledgerSeed || blake3('pummel-chain:ledger:default-seed'));
    this.accounts = new Map(); // pubkeyHex -> {pubkey, balance, staked, reputation}
    this.sessions = new Map(); // sessionIdHex -> session
    this.settlements = new Map(); // idempotencyKey -> settlement view
    this.events = [];
    this.seq = 0;
    this.feesCollectedTotal = 0n;
    this.slashedTotal = 0n;
    this.bankFunderPubkey = null;
    this.accountBindings = new Map(); // playerId -> chainPubkeyHex
    this.bindingOwners = new Map(); // chainPubkeyHex -> playerId
    this.accountBindingMeta = new Map(); // playerId -> { chainPubkey, boundAtMs }
    this.bankClaims = new Map(); // claimKey -> { playerId, amount, atMs }
    // Derived anti-sybil indices (rebuilt from WAL replay, no migration needed):
    this.welcomeClaimed = new Set(); // playerIds that ever received a welcomeGrant (lifetime once)
    this.welcomeDailyByCid = new Map(); // '<utcDay>\0<cid>' -> count of welcome grants
    this.welcomeDailyByIp = new Map(); // '<utcDay>\0<ip>' -> count of welcome grants
    this.minerSubsidyDaily = new Map(); // '<utcDay>\0<playerId>' -> BigInt credited miner subsidy
    if (walPath) {
      fs.mkdirSync(path.dirname(path.resolve(walPath)), { recursive: true });
      if (fs.existsSync(walPath) || fs.existsSync(`${walPath}.snapshot.json`)) this._loadWal();
    }
  }

  _resetState() {
    this.accounts = new Map();
    this.sessions = new Map();
    this.settlements = new Map();
    this.events = [];
    this.seq = 0;
    this.feesCollectedTotal = 0n;
    this.slashedTotal = 0n;
    this.bankFunderPubkey = null;
    this.accountBindings = new Map();
    this.bindingOwners = new Map();
    this.accountBindingMeta = new Map();
    this.bankClaims = new Map();
    this.welcomeClaimed = new Set();
    this.welcomeDailyByCid = new Map();
    this.welcomeDailyByIp = new Map();
    this.minerSubsidyDaily = new Map();
  }

  _loadWal() {
    const snapPath = `${this.walPath}.snapshot.json`;
    const bakPath = `${this.walPath}.bak`;
    if (fs.existsSync(snapPath)) {
      try {
        const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
        const restored = this._decodeSnapshot(snap);
        this._applySnapshotState(restored.state, restored.seq);
        this._replayWalFile(this.walPath, this.seq);
        return;
      } catch (err) {
        // Snapshot unreadable/corrupt: fall back to the pre-compaction WAL backup (+ any tail WAL).
        this._resetState();
        if (fs.existsSync(bakPath)) {
          this._replayWalFile(bakPath, 0);
          if (fs.existsSync(this.walPath)) this._replayWalFile(this.walPath, this.seq);
          return;
        }
        // Without a backup, only a complete legacy WAL (starting at seq 1) can recover state.
        this._resetState();
        const walText = fs.existsSync(this.walPath) ? fs.readFileSync(this.walPath, 'utf8').trim() : '';
        if (walText) {
          this._replayWalFile(this.walPath, 0);
          return;
        }
        throw err instanceof LedgerError ? err : new LedgerError('WAL_CORRUPT', `unreadable ledger snapshot: ${err.message}`);
      }
    }
    if (fs.existsSync(this.walPath)) this._replayWalFile(this.walPath, 0);
  }

  /** Replay JSONL events with seq > minSeq, enforcing contiguous seq after the baseline. */
  _replayWalFile(filePath, minSeq = 0) {
    if (!fs.existsSync(filePath)) return;
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      let ev;
      try { ev = JSON.parse(line); } catch (err) {
        throw new LedgerError('WAL_CORRUPT', `invalid WAL line: ${err.message}`);
      }
      const seq = Number(ev && ev.seq);
      if (minSeq > 0 && Number.isFinite(seq) && seq <= minSeq) continue; // already folded into the snapshot
      if (!Number.isInteger(seq) || seq !== this.seq + 1) {
        throw new LedgerError('WAL_CORRUPT', `WAL sequence gap: expected seq ${this.seq + 1}, got ${ev && ev.seq}`);
      }
      this._applyEvent(ev);
      this.events.push(ev);
      this.seq = seq;
    }
  }

  _decodeSnapshot(snap) {
    if (!snap || snap.format !== LEDGER_SNAPSHOT_FORMAT || snap.version !== LEDGER_SNAPSHOT_VERSION) {
      throw new LedgerError('WAL_CORRUPT', 'unsupported ledger snapshot format');
    }
    const seq = Number(snap.seq);
    if (!Number.isInteger(seq) || seq < 0) throw new LedgerError('WAL_CORRUPT', 'snapshot seq invalid');
    const state = decodeSnapshotValue(snap.state);
    const needMap = ['accounts', 'sessions', 'settlements', 'accountBindings', 'bindingOwners', 'accountBindingMeta', 'bankClaims', 'welcomeDailyByCid', 'welcomeDailyByIp', 'minerSubsidyDaily'];
    for (const key of needMap) {
      if (!state || !(state[key] instanceof Map)) throw new LedgerError('WAL_CORRUPT', `snapshot missing map ${key}`);
    }
    if (!(state.welcomeClaimed instanceof Set)) throw new LedgerError('WAL_CORRUPT', 'snapshot missing welcomeClaimed');
    return { state, seq };
  }

  _applySnapshotState(state, seq) {
    this.accounts = state.accounts;
    this.sessions = state.sessions;
    this.settlements = state.settlements;
    this.seq = seq;
    this.feesCollectedTotal = BigInt(state.feesCollectedTotal ?? 0n);
    this.slashedTotal = BigInt(state.slashedTotal ?? 0n);
    this.bankFunderPubkey = state.bankFunderPubkey ?? null;
    this.accountBindings = state.accountBindings;
    this.bindingOwners = state.bindingOwners;
    this.accountBindingMeta = state.accountBindingMeta;
    this.bankClaims = state.bankClaims;
    this.welcomeClaimed = state.welcomeClaimed;
    this.welcomeDailyByCid = state.welcomeDailyByCid;
    this.welcomeDailyByIp = state.welcomeDailyByIp;
    this.minerSubsidyDaily = state.minerSubsidyDaily;
    this.events = [];
  }

  /**
   * Compact the WAL into a state snapshot sidecar (`walPath + '.snapshot.json'`), keep the
   * pre-compaction WAL as `walPath + '.bak'`, and start a new empty WAL whose events continue
   * at seq+1. WAL line format is unchanged (old code can read `.bak`).
   */
  compact() {
    if (!this.walPath) throw new LedgerError('NO_WAL', 'ledger has no WAL path');
    const seq = this.seq;
    const state = encodeSnapshotValue({
      accounts: this.accounts,
      sessions: this.sessions,
      settlements: this.settlements,
      feesCollectedTotal: this.feesCollectedTotal,
      slashedTotal: this.slashedTotal,
      bankFunderPubkey: this.bankFunderPubkey,
      accountBindings: this.accountBindings,
      bindingOwners: this.bindingOwners,
      accountBindingMeta: this.accountBindingMeta,
      bankClaims: this.bankClaims,
      welcomeClaimed: this.welcomeClaimed,
      welcomeDailyByCid: this.welcomeDailyByCid,
      welcomeDailyByIp: this.welcomeDailyByIp,
      minerSubsidyDaily: this.minerSubsidyDaily,
    });
    const snapshotText = JSON.stringify({ format: LEDGER_SNAPSHOT_FORMAT, version: LEDGER_SNAPSHOT_VERSION, seq, savedAtMs: Date.now(), state }) + '\n';
    const snapPath = `${this.walPath}.snapshot.json`;
    const bakPath = `${this.walPath}.bak`;
    const walBytesBefore = fs.existsSync(this.walPath) ? fs.statSync(this.walPath).size : 0;
    // 1) snapshot sidecar first: until it is active the old WAL is still the source of truth.
    writeFileAtomic(snapPath, snapshotText);
    // 2) keep the replaced WAL as `.bak` (rollback path for old binaries).
    if (fs.existsSync(this.walPath)) copyFileAtomic(this.walPath, bakPath);
    // 3) start a fresh WAL containing only events after the snapshot seq (normally none).
    const tailEvents = this.events.filter((ev) => Number(ev && ev.seq) > seq);
    const tailText = tailEvents.map((ev) => JSON.stringify(ev)).join('\n') + (tailEvents.length ? '\n' : '');
    writeFileAtomic(this.walPath, tailText);
    this.events = tailEvents;
    return {
      ok: true,
      seq,
      snapshotPath: snapPath,
      backupPath: fs.existsSync(bakPath) ? bakPath : null,
      snapshotBytes: Buffer.byteLength(snapshotText, 'utf8'),
      walBytesBefore,
      walBytesAfter: Buffer.byteLength(tailText, 'utf8'),
    };
  }

  _commit(ev) {
    const event = { seq: this.seq + 1, ...ev };
    // Write-ahead: the event must be durably appended before in-memory state moves, so memory
    // can never be ahead of the WAL. _applyEvent on committed events never throws business errors.
    if (this.walPath) fs.appendFileSync(this.walPath, JSON.stringify(event) + '\n');
    this._applyEvent(event);
    this.seq += 1;
    this.events.push(event);
    return event;
  }

  /** Deep-cloned event list suitable as deterministic state-machine snapshot payload. */
  exportEvents() {
    return this.events.map((ev) => JSON.parse(JSON.stringify(ev)));
  }

  /** Rebuild a WAL-less LedgerService by replaying a validated event snapshot. */
  static fromEvents(events, { ledgerSeed = null } = {}) {
    if (!Array.isArray(events)) throw new LedgerError('BAD_SNAPSHOT', 'snapshot events must be an array');
    const ledger = new LedgerService({ walPath: null, ledgerSeed });
    for (let i = 0; i < events.length; i += 1) {
      let ev;
      try {
        ev = JSON.parse(JSON.stringify(events[i]));
      } catch (err) {
        throw new LedgerError('BAD_SNAPSHOT', `snapshot event ${i + 1} is not JSON-serializable: ${err.message}`);
      }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
        throw new LedgerError('BAD_SNAPSHOT', `snapshot event ${i + 1} must be an object`);
      }
      if (ev.seq !== i + 1) {
        throw new LedgerError('BAD_SNAPSHOT', `snapshot event ${i + 1} has seq ${ev.seq}`);
      }
      try {
        ledger._applyEvent(ev);
      } catch (err) {
        throw new LedgerError('BAD_SNAPSHOT', `snapshot event ${i + 1} failed to apply: ${err.message}`);
      }
      ledger.events.push(ev);
      ledger.seq = Math.max(ledger.seq, ev.seq);
    }
    return ledger;
  }

  _applyEvent(ev) {
    switch (ev.type) {
      case 'account_create':
        this.accounts.set(ev.pubkey, {
          pubkey: ev.pubkey, balance: BigInt(ev.balance), staked: BigInt(ev.staked), reputation: Number(ev.reputation || 0),
        });
        break;
      case 'deposit': {
        const a = this.accounts.get(ev.pubkey);
        if (!a) throw new LedgerError('NO_ACCOUNT', `account ${ev.pubkey} missing`);
        a.balance += BigInt(ev.amount);
        break;
      }
      case 'stake_add': {
        const a = this.accounts.get(ev.pubkey);
        if (!a) throw new LedgerError('NO_ACCOUNT', `account ${ev.pubkey} missing`);
        a.balance -= BigInt(ev.amount);
        a.staked += BigInt(ev.amount);
        break;
      }
      case 'slash': {
        const a = this.accounts.get(ev.pubkey);
        if (!a) throw new LedgerError('NO_ACCOUNT', `account ${ev.pubkey} missing`);
        a.staked -= BigInt(ev.amount);
        this.slashedTotal += BigInt(ev.amount);
        break;
      }
      case 'session_request':
        this.sessions.set(ev.sessionIdHex, {
          sessionId: hexToBytes(ev.sessionIdHex),
          sessionIdHex: ev.sessionIdHex,
          status: 'pending',
          hostPubkey: ev.hostPubkey,
          rulesHash: hexToBytes(ev.rulesHash),
          escrowRef: ev.escrowRef,
          rewardBudget: BigInt(ev.rewardBudget),
          escrowRemaining: BigInt(ev.rewardBudget),
          feeCreate: BigInt(ev.feeCreate),
          feeJoin: BigInt(ev.feeJoin),
          totalFee: 0n,
          feesCollected: 0n,
          players: [],
          miners: [],
          params: null,
          genesisHash: null,
          initialStateRoot: null,
          result: null,
          settledEpoch: null,
          settledKey: null,
          settledAtMs: null,
          playerViolations: [],
          createdAtSeq: ev.seq,
          activatedAtSeq: null,
          createdAtMs: ev.createdAtMs ?? null,
          activatedAtMs: null,
          cancelledAtSeq: null,
          cancelledAtMs: null,
          cancelReason: null,
          refunds: [],
          refundedTotal: 0n,
          arbitration: null,
          kind: ev.kind || 'duel',
          funderPubkey: ev.funderPubkey || ev.hostPubkey,
          stakePerPlayer: BigInt(ev.stakePerPlayer || 0),
          playerPool: 0n,
          playerPoolInitial: 0n,
          seatPubkeys: ev.seatPubkeys || [],
          seatIsBot: ev.seatIsBot || [],
          seatCount: ev.seatCount || 2,
          outcomeCommit: !!ev.outcomeCommit,
          expectedFeeNonces: ev.expectedFeeNonces || [],
          plannedPubkeys: ev.plannedPubkeys || [],
          parentSessionId: ev.parentSessionId || null,
          continuedToSessionId: null,
          continuedAtMs: null,
          prevMinerCredits: [],
          rootActivatedAtMs: null,
          winnerSeat: null,
          poolPayouts: [],
          meta: ev.meta || null,
          pendingMinerKeys: {},
          pendingFeeRecords: {},
          feeRecordBytesList: [],
          initialStateHex: null,
          rootMatchId: ev.rootMatchId || ('chain-' + ev.sessionIdHex),
        });
        break;
      case 'session_miner_key': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        if (!s.pendingMinerKeys) s.pendingMinerKeys = {};
        s.pendingMinerKeys[String(ev.minerId)] = ev.pubkeyHex;
        break;
      }
      case 'session_fee_submit': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        if (!s.pendingFeeRecords) s.pendingFeeRecords = {};
        s.pendingFeeRecords[String(ev.pid)] = ev.feeRecordHex;
        break;
      }
      case 'bank_meta_init':
        this.bankFunderPubkey = ev.funderPubkey;
        if (!this.accounts.has(ev.funderPubkey)) {
          this.accounts.set(ev.funderPubkey, {
            pubkey: ev.funderPubkey, balance: BigInt(ev.initialMint), staked: 0n, reputation: 0,
          });
        }
        break;
      case 'bank_transfer': {
        const fromAcct = this.accounts.get(ev.fromPubkey);
        const toAcct = this.accounts.get(ev.toPubkey);
        if (!fromAcct || !toAcct) throw new LedgerError('NO_ACCOUNT', 'bank_transfer account missing in WAL');
        fromAcct.balance -= BigInt(ev.amount);
        toAcct.balance += BigInt(ev.amount);
        if (ev.claimKey) {
          this.bankClaims.set(ev.claimKey, { playerId: ev.playerId ?? null, amount: String(ev.amount), atMs: ev.atMs || 0 });
        }
        break;
      }
      case 'bank_account_bind': {
        if (ev.previousPubkey && this.bindingOwners.get(ev.previousPubkey) === ev.playerId) {
          this.bindingOwners.delete(ev.previousPubkey);
        }
        this.accountBindings.set(ev.playerId, ev.chainPubkey);
        this.bindingOwners.set(ev.chainPubkey, ev.playerId);
        this.accountBindingMeta.set(ev.playerId, { chainPubkey: ev.chainPubkey, boundAtMs: ev.boundAtMs });
        if (ev.createAccountBalance !== null && ev.createAccountBalance !== undefined && !this.accounts.has(ev.chainPubkey)) {
          this.accounts.set(ev.chainPubkey, {
            pubkey: ev.chainPubkey, balance: BigInt(ev.createAccountBalance), staked: 0n, reputation: 0,
          });
        }
        if (ev.welcomeTransfer) {
          const f = this.accounts.get(ev.welcomeTransfer.fromPubkey);
          const t = this.accounts.get(ev.welcomeTransfer.toPubkey);
          if (!f || !t) throw new LedgerError('NO_ACCOUNT', 'welcome transfer account missing in WAL');
          f.balance -= BigInt(ev.welcomeTransfer.amount);
          t.balance += BigInt(ev.welcomeTransfer.amount);
          this.welcomeClaimed.add(ev.playerId);
          const day = ev.welcomeDay || utcDayKey(ev.boundAtMs);
          if (day && ev.welcomeCid) {
            const ck = day + '\0' + String(ev.welcomeCid);
            this.welcomeDailyByCid.set(ck, (this.welcomeDailyByCid.get(ck) || 0) + 1);
          }
          if (day && ev.welcomeIp) {
            const ik = day + '\0' + String(ev.welcomeIp);
            this.welcomeDailyByIp.set(ik, (this.welcomeDailyByIp.get(ik) || 0) + 1);
          }
        }
        break;
      }
      case 'player_violation': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        if (!Array.isArray(s.playerViolations)) s.playerViolations = [];
        if (!s.playerViolations.some((v) => v.key === ev.key)) {
          s.playerViolations.push({
            key: ev.key, playerId: ev.playerId, kind: ev.kind, epoch: ev.epoch, evidence: ev.evidence || null, seq: ev.seq,
          });
        }
        break;
      }
      case 'session_activate': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        if (s.kind === 'party') {
          for (const d of ev.debits || []) {
            const acct = this.accounts.get(d.pubkey);
            if (!acct) throw new LedgerError('NO_ACCOUNT', `debit account ${d.pubkey} missing in WAL`);
            acct.balance -= BigInt(d.amount);
          }
          s.status = 'active';
          s.players = ev.players;
          s.miners = ev.miners;
          s.params = ev.params;
          s.totalFee = BigInt(ev.totalFee);
          s.playerPool = BigInt(ev.playerPool);
          s.playerPoolInitial = s.playerPool;
          s.feesCollected = BigInt(ev.feesCollectedAmount);
          s.seatPubkeys = ev.seatPubkeys;
          s.feeRecordBytesList = ev.feeRecordBytesList || [];
          s.genesisHash = ev.genesisHash ? hexToBytes(ev.genesisHash) : null;
          s.initialStateRoot = ev.initialStateRoot ? hexToBytes(ev.initialStateRoot) : null;
          s.initialStateHex = ev.initialStateHex || (s.meta && s.meta.initialStateHex) || null;
          s.activatedAtSeq = ev.seq;
          s.activatedAtMs = ev.activatedAtMs ?? null;
          s.rootActivatedAtMs = ev.activatedAtMs ?? null;
          break;
        }
        const host = this.accounts.get(s.hostPubkey);
        const hostPk = ev.players[0].pubkey;
        if (!host || host.pubkey !== hostPk) throw new LedgerError('BAD_HOST', 'host account mismatch in WAL');
        host.balance -= s.rewardBudget + s.feeCreate;
        const p1 = this.accounts.get(ev.players[1].pubkey);
        if (!p1) throw new LedgerError('NO_ACCOUNT', 'player1 account missing in WAL');
        p1.balance -= s.feeJoin;
        s.status = 'active';
        s.players = ev.players;
        s.miners = ev.miners;
        s.params = ev.params;
        s.totalFee = s.feeCreate + s.feeJoin;
        s.feesCollected = s.totalFee;
        s.genesisHash = ev.genesisHash ? hexToBytes(ev.genesisHash) : null;
        s.initialStateRoot = ev.initialStateRoot ? hexToBytes(ev.initialStateRoot) : null;
        s.activatedAtSeq = ev.seq;
        s.activatedAtMs = ev.activatedAtMs ?? null;
        break;
      }
      case 'session_cancel': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        const refundList = Array.isArray(ev.refunds) ? ev.refunds : [];
        for (const r of refundList) {
          const a = this.accounts.get(r.pubkey);
          if (!a) throw new LedgerError('NO_ACCOUNT', `refund account ${r.pubkey} missing in WAL`);
          a.balance += BigInt(r.amount);
        }
        s.status = 'cancelled';
        s.escrowRemaining = 0n;
        s.feesCollected = 0n;
        s.playerPool = 0n;
        if (s.kind === 'party') {
          s.poolPayouts = refundList.map((r) => ({ pubkey: r.pubkey, amount: String(r.amount) }));
        }
        s.refunds = refundList.map((r) => ({ pubkey: r.pubkey, amount: String(r.amount) }));
        s.refundedTotal = (s.refundedTotal || 0n) + BigInt(ev.refundedTotal || 0);
        s.cancelledAtSeq = ev.seq;
        s.cancelledAtMs = ev.cancelledAtMs ?? null;
        s.cancelReason = ev.reason || 'cancelled';
        break;
      }
      case 'session_bind_genesis': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        s.genesisHash = hexToBytes(ev.genesisHash);
        s.initialStateRoot = hexToBytes(ev.initialStateRoot);
        break;
      }
      case 'arbitration_open':
      case 'arbitration_propose':
      case 'arbitration_finalize':
      case 'arbitration_cancel':
        this._applyArbitrationEvent(ev);
        break;
      case 'settle': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        const isFreeze = Number(ev.result) === 1;
        if (!isFreeze) {
          const dayKey = utcDayKey(ev.settledAtMs);
          for (const r of ev.credits) {
            const a = this.accounts.get(r.pubkey);
            if (!a) throw new LedgerError('NO_ACCOUNT', `miner account ${r.pubkey} missing`);
            a.balance += BigInt(r.amount);
            if (r.toTreasury === true) continue; // redirected subsidy: no reputation / no daily-cap consumption
            a.reputation += 1;
            if (r.playerId) this._noteMinerSubsidy(dayKey, r.playerId, BigInt(r.amount));
          }
        }
        // Parity with PummelSettlement (normal/draw -> _payout, result==1 -> Frozen / resolveFrozen):
        // a final settle (normal/draw) pays miner rewards and returns the unspent budget to host,
        // emptying escrowRemaining. An audit-freeze pays NO miner rewards at settle time: player poolPayouts
        // (refund of stakePerPlayer to each human) are still paid immediately, while the full rewardBudget
        // (escrowRemaining) stays locked and is allocated once by arbitration (openArbitration ->
        // proposeArbitration -> finalizeArbitration), while ev.credits keeps the certificate's reward
        // evidence for audit reference only.
        const refund = isFreeze ? 0n : s.escrowRemaining - BigInt(ev.totalReward);
        if (refund > 0n) {
          const refundAcct = this.accounts.get(ev.minerBudgetRefundTo || s.hostPubkey);
          if (!refundAcct) throw new LedgerError('NO_ACCOUNT', 'host account missing in WAL');
          refundAcct.balance += refund;
          s.escrowRemaining = 0n;
        } else if (!isFreeze) {
          s.escrowRemaining = 0n;
        }
        s.hostRefund = refund;
        const poolPayouts = Array.isArray(ev.poolPayouts) ? ev.poolPayouts : [];
        for (const r of poolPayouts) {
          const a = this.accounts.get(r.pubkey);
          if (!a) throw new LedgerError('NO_ACCOUNT', `pool payout account ${r.pubkey} missing in WAL`);
          a.balance += BigInt(r.amount);
        }
        s.playerPool = 0n;
        s.poolPayouts = poolPayouts.map((r) => ({ pubkey: r.pubkey, amount: String(r.amount) }));
        s.winnerSeat = ev.winnerSeat !== undefined ? ev.winnerSeat : null;
        s.status = 'settled';
        s.result = ev.result;
        s.settledEpoch = ev.lastEpoch;
        s.settledKey = ev.idempotencyKey;
        s.settledAtMs = ev.settledAtMs !== undefined && ev.settledAtMs !== null ? Number(ev.settledAtMs) : null;
        s.feesCollected = BigInt(ev.platformFee !== undefined ? ev.platformFee : ev.totalFee);
        this.feesCollectedTotal += s.feesCollected;
        this.settlements.set(ev.idempotencyKey, {
          idempotencyKey: ev.idempotencyKey,
          sessionIdHex: ev.sessionIdHex,
          result: ev.result,
          lastEpoch: ev.lastEpoch,
          lastBlockHash: ev.lastBlockHash,
          rewardsRoot: ev.rewardsRoot,
          totalFee: ev.totalFee,
          totalReward: ev.totalReward,
          hostRefund: amountStr(refund),
          credits: ev.credits,
          endBlockHash: ev.endBlockHash,
          endBlockPreimage: ev.endBlockPreimage || null,
          platformFee: amountStr(ev.platformFee !== undefined ? ev.platformFee : ev.totalFee),
          headerCount: ev.headerCount,
          settledAtSeq: ev.seq,
          winnerSeat: s.winnerSeat,
          poolPayouts: s.poolPayouts,
        });
        break;
      }
      case 'session_continue':
        this._applySessionContinue(ev);
        break;
      default:
        throw new LedgerError('WAL_CORRUPT', `unknown WAL event type ${ev.type}`);
    }
  }

  // ------------------------------------------------------------------
  // Accounts
  // ------------------------------------------------------------------

  createAccount(pubkey, { balance = 0n, staked = 0n, reputation = 0 } = {}) {
    const pk = normPubkey(pubkey);
    if (this.accounts.has(pk)) throw new LedgerError('ACCOUNT_EXISTS', 'account already exists');
    const bal = toAmount(balance, 'balance');
    const stk = toAmount(staked, 'staked');
    this._commit({ type: 'account_create', pubkey: pk, balance: amountStr(bal), staked: amountStr(stk), reputation: Number(reputation) || 0 });
    return cloneAccount(this.accounts.get(pk));
  }

  getAccount(pubkey) {
    const a = this.accounts.get(normPubkey(pubkey));
    return a ? cloneAccount(a) : null;
  }

  deposit(pubkey, amount) {
    const pk = normPubkey(pubkey);
    if (!this.accounts.has(pk)) throw new LedgerError('NO_ACCOUNT', 'account does not exist');
    const amt = toAmount(amount);
    this._commit({ type: 'deposit', pubkey: pk, amount: amountStr(amt) });
    return cloneAccount(this.accounts.get(pk));
  }

  addStake(pubkey, amount) {
    const pk = normPubkey(pubkey);
    const a = this.accounts.get(pk);
    if (!a) throw new LedgerError('NO_ACCOUNT', 'account does not exist');
    const amt = toAmount(amount);
    if (a.balance < amt) throw new LedgerError('INSUFFICIENT_BALANCE', 'insufficient balance for stake');
    this._commit({ type: 'stake_add', pubkey: pk, amount: amountStr(amt) });
    return cloneAccount(this.accounts.get(pk));
  }

  slash(pubkey, amount, reason = 'misbehavior') {
    const pk = normPubkey(pubkey);
    const a = this.accounts.get(pk);
    if (!a) throw new LedgerError('NO_ACCOUNT', 'account does not exist');
    const amt = toAmount(amount);
    if (a.staked < amt) throw new LedgerError('INSUFFICIENT_STAKE', 'slash exceeds staked balance');
    this._commit({ type: 'slash', pubkey: pk, amount: amountStr(amt), reason });
    return cloneAccount(this.accounts.get(pk));
  }

  // ------------------------------------------------------------------
  // Sessions
  // ------------------------------------------------------------------

  /**
 * Step 1: host requests a ledger-issued 16-byte session_id (pending, no funds moved yet).
 * `sessionId` may be supplied when adopting an externally pre-allocated 16-byte id (for
 * example a deterministic dev room-chain session); it must be 16 bytes and unused.
 */
  requestSession({
    hostPubkey, rulesHash, rewardBudget = 0n, feeCreate = 10n, feeJoin = 5n, escrowRef = '', nowMs = null,
    sessionId: requestedSessionId = null,
    kind = 'duel', funderPubkey = null, stakePerPlayer = 0n, seatCount = null, seatIsBot = null,
    expectedFeeNonces = null, plannedPubkeys = null, meta = null, rootMatchId = null,
  }) {
    const host = normPubkey(hostPubkey);
    if (!this.accounts.has(host)) throw new LedgerError('NO_ACCOUNT', 'host account does not exist');
    const rules = toBytes32(rulesHash, 'rulesHash');
    const budget = toAmount(rewardBudget, 'rewardBudget');
    const fc = toAmount(feeCreate, 'feeCreate');
    let fj = toAmount(feeJoin, 'feeJoin');
    const isParty = kind === 'party';
    let funder = host;
    let stake = 0n;
    let n = 2;
    let seatBots = [];
    let nonces = [];
    let planned = [];
    const h = this.accounts.get(host);
    if (isParty) {
      if (funderPubkey === null || funderPubkey === undefined) throw new LedgerError('BAD_FUNDER', 'funderPubkey required for party sessions');
      funder = normPubkey(funderPubkey);
      const f = this.accounts.get(funder);
      if (!f) throw new LedgerError('NO_ACCOUNT', 'funder account does not exist');
      stake = toAmount(stakePerPlayer, 'stakePerPlayer');
      if (stake <= 0n) throw new LedgerError('BAD_AMOUNT', 'stakePerPlayer must be positive');
      n = Number(seatCount);
      if (!Number.isInteger(n) || n < 2 || n > 8) throw new LedgerError('BAD_SEATS', 'seatCount must be an integer 2..8');
      if (!Array.isArray(plannedPubkeys)) throw new LedgerError('BAD_PLAYERS', 'plannedPubkeys required');
      const R = plannedPubkeys.length;
      if (!Number.isInteger(R) || R < 1 || R > 8 || R > n) throw new LedgerError('BAD_PLAYERS', 'plannedPubkeys length must be 1..8 and <= seatCount');
      planned = plannedPubkeys.map((pk) => normPubkey(pk));
      if (planned[0] !== host) throw new LedgerError('BAD_HOST', 'plannedPubkeys[0] must be the host pubkey');
      if (new Set(planned).size !== R) throw new LedgerError('BAD_PLAYERS', 'plannedPubkeys must be distinct');
      if (!Array.isArray(expectedFeeNonces) || expectedFeeNonces.length !== R) throw new LedgerError('BAD_FIELD', 'expectedFeeNonces length must equal plannedPubkeys');
      nonces = expectedFeeNonces.map((x) => Number(x));
      for (const x of nonces) {
        if (!Number.isInteger(x) || x < 0 || x > 0xffffffff) throw new LedgerError('BAD_FIELD', 'expectedFeeNonces must be u32 integers');
      }
      if (!Array.isArray(seatIsBot) || seatIsBot.length !== n) throw new LedgerError('BAD_SEATS', 'seatIsBot length must equal seatCount');
      seatBots = seatIsBot.map((b) => b === true);
      for (let i = 0; i < n; i += 1) {
        if (seatBots[i] !== (i >= R)) throw new LedgerError('BAD_SEATS', 'seatIsBot must be false for human seats then true for bots');
      }
      if (f.balance < budget) throw new LedgerError('INSUFFICIENT_BALANCE', 'funder cannot cover reward budget');
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new LedgerError('BAD_FIELD', 'party meta object required');
      const slots = meta.minerSlots;
      if (!Array.isArray(slots) || slots.length !== 4 || !slots.every((slot, i) => slot && Number(slot.id) === i)) {
        throw new LedgerError('BAD_FIELD', 'meta.minerSlots must have ids 0..3');
      }
      fj = 0n;
      // Party: the host only pre-pays their own stake + create fee; the miner budget is funded by
      // the bank treasury (funderPubkey), never by the host's personal balance.
      if (h.balance < stake + fc) throw new LedgerError('INSUFFICIENT_BALANCE', 'host cannot cover stake + create fee');
    } else if (h.balance < budget + fc) {
      throw new LedgerError('INSUFFICIENT_BALANCE', 'host cannot cover reward budget + create fee');
    }
    let sessionId;
    if (requestedSessionId === null || requestedSessionId === undefined) {
      sessionId = new Uint8Array(crypto.randomBytes(16));
    } else {
      const raw = requestedSessionId instanceof Uint8Array
        ? requestedSessionId
        : (typeof requestedSessionId === 'string' && /^[0-9a-fA-F]{32}$/.test(requestedSessionId)
          ? hexToBytes(requestedSessionId)
          : null);
      if (!raw || raw.length !== 16) throw new LedgerError('BAD_SESSION_ID', 'sessionId must be 16 bytes');
      sessionId = new Uint8Array(raw);
      if (this.sessions.has(bytesToHex(sessionId))) {
        throw new LedgerError('SESSION_EXISTS', 'sessionId already exists');
      }
    }
    const sessionIdHex = bytesToHex(sessionId);
    const createdMs = normalizeNowMs(nowMs);
    const event = {
      type: 'session_request', sessionIdHex, hostPubkey: host, rulesHash: bytesToHex(rules),
      escrowRef: String(escrowRef || ''), rewardBudget: amountStr(budget), feeCreate: amountStr(fc), feeJoin: amountStr(fj),
      createdAtMs: createdMs,
    };
    if (isParty) {
      const R = planned.length;
      Object.assign(event, {
        kind: 'party', funderPubkey: funder, stakePerPlayer: amountStr(stake), seatCount: n, seatIsBot: seatBots,
        seatPubkeys: planned.concat(new Array(n - R).fill(null)), outcomeCommit: true,
        expectedFeeNonces: nonces, plannedPubkeys: planned, meta: JSON.parse(JSON.stringify(meta)),
        rootMatchId: rootMatchId || ('chain-' + sessionIdHex),
      });
    }
    this._commit(event);
    return { ok: true, ...sessionView(this.sessions.get(sessionIdHex)) };
  }

  // ------------------------------------------------------------------
  // ChainBank bank primitives: treasury meta, transfers, key bindings, pending party submissions
  // ------------------------------------------------------------------

  ensureBankMeta({ funderPubkey, initialMint = 0n } = {}) {
    const pk = normPubkey(funderPubkey);
    const mint = toAmount(initialMint, 'initialMint');
    if (this.bankFunderPubkey) {
      if (this.bankFunderPubkey !== pk) throw new LedgerError('TREASURY_KEY_MISMATCH', 'bank funder pubkey mismatch');
      return { ok: true, created: false, funderPubkey: pk };
    }
    if (this.accounts.has(pk)) throw new LedgerError('ACCOUNT_EXISTS', 'bank funder account already exists');
    this._commit({ type: 'bank_meta_init', funderPubkey: pk, initialMint: amountStr(mint) });
    return { ok: true, created: true, funderPubkey: pk };
  }

  bankTransfer({ fromPubkey, toPubkey, amount, claimKey = null, playerId = null, reason = '' } = {}) {
    const from = normPubkey(fromPubkey);
    const to = normPubkey(toPubkey);
    const amt = toAmount(amount, 'amount');
    if (amt <= 0n) throw new LedgerError('BAD_AMOUNT', 'transfer amount must be positive');
    const fa = this.accounts.get(from);
    if (!fa) throw new LedgerError('NO_ACCOUNT', 'from account does not exist');
    const ta = this.accounts.get(to);
    if (!ta) throw new LedgerError('NO_ACCOUNT', 'to account does not exist');
    const ck = claimKey === null || claimKey === undefined || claimKey === '' ? null : String(claimKey);
    if (ck && this.bankClaims.has(ck)) return { ok: true, duplicate: true, from, to, amount: amountStr(amt) };
    if (fa.balance < amt) throw new LedgerError('INSUFFICIENT_BALANCE', 'insufficient balance for bank transfer');
    this._commit({
      type: 'bank_transfer', fromPubkey: from, toPubkey: to, amount: amountStr(amt), claimKey: ck,
      playerId: playerId === null || playerId === undefined ? null : String(playerId),
      reason: String(reason || ''), atMs: Date.now(),
    });
    return { ok: true, duplicate: false, from, to, amount: amountStr(amt) };
  }

  _noteMinerSubsidy(dayKey, playerId, amount) {
    if (!dayKey || !playerId || amount <= 0n) return;
    const k = dayKey + '\0' + String(playerId);
    this.minerSubsidyDaily.set(k, (this.minerSubsidyDaily.get(k) || 0n) + amount);
  }

  /**
   * Route consensus miner rewards (already validated against rewards_root) to final credit
   * recipients. Without a `subsidy` policy (duel sessions, direct ledger callers, legacy WAL)
   * every credit goes to its miner pubkey unchanged. With a policy (ChainBank party sessions):
   * only minerIds present in `subsidy.eligible` are paid to the miner pubkey; the rest are
   * redirected to `subsidy.treasuryPubkey` with `toTreasury: true` / `originalPubkey` kept.
   * When `subsidy.dailyCap` is a BigInt, eligible credits are further capped per playerId per
   * UTC day (`dayKey`) — any excess is redirected to the treasury in the same way.
   */
  _routeMinerCredits(credits, subsidy, dayKey) {
    if (!subsidy || !subsidy.eligible || !subsidy.treasuryPubkey) return credits;
    const treasury = normPubkey(subsidy.treasuryPubkey);
    const cap = subsidy.dailyCap === null || subsidy.dailyCap === undefined ? null : BigInt(subsidy.dailyCap);
    const out = [];
    for (const c of credits) {
      const amt = BigInt(c.amount);
      const key = String(c.minerId);
      const eligible = Object.prototype.hasOwnProperty.call(subsidy.eligible, key);
      const pid = eligible ? subsidy.eligible[key] : null;
      if (!eligible || amt <= 0n) {
        out.push({
          minerId: c.minerId, pubkey: treasury, originalPubkey: c.pubkey, toTreasury: true,
          epochs: c.epochs, amount: amt.toString(),
        });
        continue;
      }
      let payable = amt;
      if (cap !== null && cap >= 0n && pid) {
        const used = (dayKey && this.minerSubsidyDaily.get(dayKey + '\0' + String(pid))) || 0n;
        const remaining = cap > used ? cap - used : 0n;
        if (payable > remaining) payable = remaining;
      }
      if (payable > 0n) {
        const paid = { minerId: c.minerId, pubkey: c.pubkey, epochs: c.epochs, amount: payable.toString() };
        if (pid) paid.playerId = String(pid);
        out.push(paid);
      }
      if (payable < amt) {
        const redirected = {
          minerId: c.minerId, pubkey: treasury, originalPubkey: c.pubkey, toTreasury: true,
          epochs: c.epochs, amount: (amt - payable).toString(),
        };
        if (payable > 0n) redirected.dailyCapped = true;
        out.push(redirected);
      }
    }
    return out;
  }

  /** Evict a terminal (settled / cancelled / continued) session and its idempotency entry. */
  evictTerminalSession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) return false;
    if (s.status !== 'settled' && s.status !== 'cancelled' && s.status !== 'continued') return false;
    this.sessions.delete(sid);
    if (s.settledKey) this.settlements.delete(s.settledKey);
    return true;
  }

  bindAccountKey({
    playerId, chainPubkey, nowMs = null, cooldownMs = 0, welcomeGrant = 0n, funderPubkey = null,
    cid = null, ip = null, welcomeDailyPerCid = 0, welcomeDailyPerIp = 0,
  } = {}) {
    const pid = String(playerId ?? '').trim();
    if (!pid) throw new LedgerError('BAD_FIELD', 'playerId required');
    const pk = normPubkey(chainPubkey);
    const ts = normalizeNowMs(nowMs);
    const cd = normalizeTtlMs(cooldownMs, 'cooldownMs');
    const wg = toAmount(welcomeGrant, 'welcomeGrant');
    const existing = this.accountBindings.get(pid) || null;
    if (existing === pk) {
      return { ok: true, duplicate: true, rebound: false, chainPubkey: pk, welcomeGranted: '0', account: cloneAccount(this.accounts.get(pk)) };
    }
    const owner = this.bindingOwners.get(pk);
    if (owner && owner !== pid) throw new LedgerError('KEY_ALREADY_BOUND', 'chainPubkey already bound to another player');
    if (existing) {
      const meta = this.accountBindingMeta.get(pid) || { chainPubkey: existing, boundAtMs: 0 };
      if (ts - Number(meta.boundAtMs || 0) < cd) {
        throw new LedgerError('KEY_REBIND_BLOCKED', 'key rebind cooldown active');
      }
      for (const s of this.sessions.values()) {
        if (s.status !== 'pending' && s.status !== 'active') continue;
        const holds = (s.plannedPubkeys || []).includes(existing)
          || (s.seatPubkeys || []).includes(existing)
          || (s.players || []).some((p) => p && p.pubkey === existing)
          || s.hostPubkey === existing
          || s.funderPubkey === existing;
        if (holds) throw new LedgerError('KEY_REBIND_BLOCKED', 'old key is locked by a pending or active session');
      }
    }
    const accountExists = this.accounts.has(pk);
    let welcomeTransfer = null;
    let granted = 0n;
    const day = utcDayKey(ts);
    const cleanCid = cid === null || cid === undefined ? null : String(cid).slice(0, 128);
    const cleanIp = ip === null || ip === undefined ? null : String(ip).slice(0, 128);
    if (!accountExists && wg > 0n && funderPubkey !== null && funderPubkey !== undefined) {
      const fpk = normPubkey(funderPubkey);
      const f = this.accounts.get(fpk);
      let allow = true;
      // Welcome grant anti-sybil: once per playerId (lifetime), plus per-UTC-day CID / IP caps.
      if (this.welcomeClaimed.has(pid)) allow = false;
      const capCid = Number(welcomeDailyPerCid) || 0;
      if (allow && capCid > 0 && cleanCid && day) {
        if ((this.welcomeDailyByCid.get(day + '\0' + cleanCid) || 0) >= capCid) allow = false;
      }
      const capIp = Number(welcomeDailyPerIp) || 0;
      if (allow && capIp > 0 && cleanIp && day) {
        if ((this.welcomeDailyByIp.get(day + '\0' + cleanIp) || 0) >= capIp) allow = false;
      }
      if (allow && f && f.balance >= wg) {
        welcomeTransfer = { fromPubkey: fpk, toPubkey: pk, amount: amountStr(wg) };
        granted = wg;
      }
    }
    this._commit({
      type: 'bank_account_bind', playerId: pid, chainPubkey: pk, previousPubkey: existing,
      boundAtMs: ts, createAccountBalance: accountExists ? null : '0', welcomeTransfer,
      ...(welcomeTransfer ? { welcomeDay: day, welcomeCid: cleanCid, welcomeIp: cleanIp } : {}),
    });
    return {
      ok: true, duplicate: false, rebound: !!existing, chainPubkey: pk,
      welcomeGranted: granted.toString(), account: cloneAccount(this.accounts.get(pk)),
    };
  }

  recordPendingMinerKey(sessionId, { minerId, pubkeyHex } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.status !== 'pending') throw new LedgerError('BAD_STATUS', `session is ${s.status}`);
    const mid = Number(minerId);
    const slots = s.meta && Array.isArray(s.meta.minerSlots) ? s.meta.minerSlots : [];
    if (!Number.isInteger(mid) || !slots.some((m) => m && Number(m.id) === mid)) {
      throw new LedgerError('BAD_MINERS', 'minerId not in session minerSlots');
    }
    const pk = normPubkey(pubkeyHex);
    if ((s.plannedPubkeys || []).includes(pk)) throw new LedgerError('BAD_MINERS', 'miner pubkey must differ from player pubkeys');
    if (s.funderPubkey && pk === s.funderPubkey) throw new LedgerError('BAD_MINERS', 'miner pubkey must differ from funder');
    const existing = (s.pendingMinerKeys || {})[String(mid)];
    if (existing) {
      if (existing === pk) return { ok: true, duplicate: true };
      throw new LedgerError('MINER_KEY_LOCKED', 'miner key already locked for this slot');
    }
    for (const [k, v] of Object.entries(s.pendingMinerKeys || {})) {
      if (v === pk) throw new LedgerError('MINER_KEY_LOCKED', `miner pubkey already used by slot ${k}`);
    }
    this._commit({ type: 'session_miner_key', sessionIdHex: sid, minerId: mid, pubkeyHex: pk });
    return { ok: true, duplicate: false };
  }

  recordPendingFeeRecord(sessionId, { pid, feeRecordHex } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.status !== 'pending') throw new LedgerError('BAD_STATUS', `session is ${s.status}`);
    if (s.kind !== 'party') throw new LedgerError('BAD_FIELD', 'fee submit only applies to party sessions');
    let raw = null;
    if (typeof feeRecordHex === 'string') {
      try { raw = hexToBytes(feeRecordHex); } catch { raw = null; }
    } else if (feeRecordHex instanceof Uint8Array) {
      raw = feeRecordHex;
    }
    if (!raw) throw new LedgerError('BAD_FEE_RECORD', 'feeRecordHex required');
    let decoded;
    try { decoded = decodeFeeRecord(raw); } catch (err) { throw new LedgerError('BAD_FEE_RECORD', err.message); }
    const rec = { ...decoded, bytes: raw };
    const { idx } = validatePartyFeeRecord(s, pid, rec);
    const hex = bytesToHex(raw);
    const existing = (s.pendingFeeRecords || {})[String(idx)];
    if (existing) {
      if (existing === hex) return { ok: true, duplicate: true };
      throw new LedgerError('FEE_ALREADY_SUBMITTED', 'a different fee record was already submitted for this pid');
    }
    this._commit({ type: 'session_fee_submit', sessionIdHex: sid, pid: idx, feeRecordHex: hex });
    return { ok: true, duplicate: false };
  }

  /**
   * Step 2: both players submit signed SessionFeeRecords. Atomically pre-deducts fees and locks
   * the host's reward budget into escrow, and records the 4 miners (id + pubkey).
   */
  activateSession(sessionId, {
    players, miners, params, genesisHash = null, initialStateRoot = null, nowMs = null, initialStateHex = null,
  }) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.status !== 'pending') throw new LedgerError('BAD_STATUS', `session is ${s.status}`);
    if (s.kind === 'party') {
      const R = (s.plannedPubkeys || []).length;
      const N = s.seatCount;
      if (!Array.isArray(players) || players.length !== R) throw new LedgerError('BAD_PLAYERS', `exactly ${R} players required`);
      const normalizedPlayers = [];
      const feeRecordBytesList = [];
      for (let i = 0; i < R; i += 1) {
        const p = players[i];
        if (!p || p.playerId !== i) throw new LedgerError('BAD_PLAYERS', `player slot ${i} required`);
        const pk = normPubkey(p.pubkey);
        if (pk !== s.plannedPubkeys[i]) throw new LedgerError('BAD_FEE_RECORD', `player ${i} pubkey differs from planned pubkey`);
        const acct = this.accounts.get(pk);
        if (!acct) throw new LedgerError('NO_ACCOUNT', `player ${i} account does not exist`);
        if (pk === s.funderPubkey) throw new LedgerError('BAD_PLAYERS', 'player cannot use the treasury pubkey');
        const rec = p.feeRecord;
        const { expectedAmount } = validatePartyFeeRecord(s, i, rec);
        if (acct.balance < expectedAmount) throw new LedgerError('INSUFFICIENT_BALANCE', `player ${i} cannot cover fee`);
        normalizedPlayers.push({ playerId: i, pubkey: pk, feeNonce: rec.nonce, feeAmount: amountStr(expectedAmount) });
        feeRecordBytesList.push(bytesToHex(rec.bytes));
      }
      if (new Set(normalizedPlayers.map((p) => p.pubkey)).size !== R) throw new LedgerError('BAD_PLAYERS', 'players must be distinct');
      if (!Array.isArray(miners) || miners.length !== 4) throw new LedgerError('BAD_MINERS', 'exactly 4 miners required');
      const ids = new Set();
      const pks = new Set();
      const normMiners = miners.map((m) => {
        const id = Number(m.id);
        if (!Number.isInteger(id) || id < 0 || id > 255 || ids.has(id)) throw new LedgerError('BAD_MINERS', 'miner ids must be distinct 0..255');
        ids.add(id);
        const pk = normPubkey(m.pubkey);
        if (pks.has(pk)) throw new LedgerError('BAD_MINERS', 'duplicate miner pubkey');
        if (normalizedPlayers.some((p) => p.pubkey === pk) || pk === s.funderPubkey) {
          throw new LedgerError('BAD_MINERS', 'player or treasury cannot be a miner');
        }
        if (!this.accounts.get(pk)) throw new LedgerError('NO_ACCOUNT', `miner ${id} account missing`);
        pks.add(pk);
        return { id, pubkey: pk };
      });
      const funder = this.accounts.get(s.funderPubkey);
      if (!funder) throw new LedgerError('NO_ACCOUNT', 'funder account missing');
      if (funder.balance < s.rewardBudget) throw new LedgerError('INSUFFICIENT_BALANCE', 'funder cannot cover reward budget');
      if (!params || params.commitReveal !== true || params.turnBased !== false) {
        throw new LedgerError('BAD_PARAMS', 'party sessions require commitReveal=true and turnBased=false');
      }
      const gh = genesisHash ? toBytes32(genesisHash, 'genesisHash') : null;
      const isr = initialStateRoot ? toBytes32(initialStateRoot, 'initialStateRoot') : null;
      if (s.meta && s.meta.initialStateRootHex && bytesToHex(isr || new Uint8Array(0)) !== s.meta.initialStateRootHex.toLowerCase()) {
        throw new LedgerError('INITIAL_STATE_ROOT_MISMATCH', 'initialStateRoot does not match session request');
      }
      const effInitHex = initialStateHex || (s.meta && s.meta.initialStateHex) || null;
      if (typeof effInitHex !== 'string' || !effInitHex || effInitHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(effInitHex)) {
        throw new LedgerError('INITIAL_STATE_ROOT_MISMATCH', 'initialStateHex must be non-empty hex bytes');
      }
      let decodedInitPs;
      try {
        decodedInitPs = deserializePartyState(hexToBytes(effInitHex));
      } catch (err) {
        throw new LedgerError('INITIAL_STATE_ROOT_MISMATCH', `initialStateHex is not a valid PartyState: ${err.message}`);
      }
      const computedInitRootHex = bytesToHex(partyStateRoot(decodedInitPs)).toLowerCase();
      const expectedInitRootHex = (isr
        ? bytesToHex(isr)
        : (s.meta && s.meta.initialStateRootHex ? s.meta.initialStateRootHex : bytesToHex(s.initialStateRoot || new Uint8Array(32)))).toLowerCase();
      if (computedInitRootHex !== expectedInitRootHex) {
        throw new LedgerError('INITIAL_STATE_ROOT_MISMATCH', 'partyStateRoot(initialStateHex) does not match initialStateRoot');
      }
      const playerPool = s.stakePerPlayer * BigInt(R);
      const totalFee = s.feeCreate + playerPool;
      const debits = normalizedPlayers.map((p) => ({ pubkey: p.pubkey, amount: p.feeAmount }));
      debits.push({ pubkey: s.funderPubkey, amount: s.rewardBudget.toString() });
      const seatPubkeys = normalizedPlayers.map((p) => p.pubkey).concat(new Array(N - R).fill(null));
      const activatedMs = normalizeNowMs(nowMs);
      this._commit({
        type: 'session_activate', sessionIdHex: sid, players: normalizedPlayers, miners: normMiners,
        params: JSON.parse(JSON.stringify(params)),
        genesisHash: gh ? bytesToHex(gh) : null,
        initialStateRoot: isr ? bytesToHex(isr) : null,
        activatedAtMs: activatedMs,
        debits, totalFee: totalFee.toString(), playerPool: playerPool.toString(),
        feesCollectedAmount: s.feeCreate.toString(), seatPubkeys, feeRecordBytesList,
        initialStateHex: effInitHex,
      });
      return { ok: true, ...sessionView(this.sessions.get(sid)) };
    }
    if (!Array.isArray(players) || players.length !== 2) throw new LedgerError('BAD_PLAYERS', 'exactly 2 players required');
    const normalizedPlayers = [];
    for (let i = 0; i < 2; i += 1) {
      const p = players[i];
      if (!p || p.playerId !== i) throw new LedgerError('BAD_PLAYERS', `player slot ${i} required`);
      const pk = normPubkey(p.pubkey);
      const acct = this.accounts.get(pk);
      if (!acct) throw new LedgerError('NO_ACCOUNT', `player ${i} account does not exist`);
      const rec = p.feeRecord;
      if (!rec || !rec.bytes || rec.bytes.length !== 109) throw new LedgerError('BAD_FEE_RECORD', 'feeRecord bytes required');
      const expectedKind = i === 0 ? 0 : 1;
      const expectedAmount = i === 0 ? s.feeCreate : s.feeJoin;
      if (rec.kind !== expectedKind) throw new LedgerError('BAD_FEE_RECORD', `player ${i} fee kind must be ${expectedKind}`);
      if (BigInt(rec.amount) !== expectedAmount) throw new LedgerError('BAD_FEE_RECORD', `player ${i} fee amount mismatch`);
      if (rec.pubkey && bytesToHex(rec.pubkey) !== pk) throw new LedgerError('BAD_FEE_RECORD', `player ${i} fee pubkey mismatch`);
      // Verify Ed25519 signature over the fee record preimage bound to this session.
      const preimage = buildFeePreimage(s.sessionId, i, expectedKind, expectedAmount, rec.nonce);
      if (!verifyBytes(hexToBytes(pk), preimage, rec.sig)) {
        throw new LedgerError('BAD_FEE_SIG', `player ${i} fee record signature invalid`);
      }
      normalizedPlayers.push({ playerId: i, pubkey: pk, feeNonce: rec.nonce, feeAmount: amountStr(expectedAmount) });
    }
    if (normalizedPlayers[0].pubkey === normalizedPlayers[1].pubkey) {
      throw new LedgerError('BAD_PLAYERS', 'players must be distinct');
    }
    if (normalizedPlayers[0].pubkey !== s.hostPubkey) throw new LedgerError('BAD_HOST', 'player 0 must be the host');
    if (!Array.isArray(miners) || miners.length !== 4) throw new LedgerError('BAD_MINERS', 'exactly 4 miners required');
    const ids = new Set();
    const pks = new Set();
    const normMiners = miners.map((m) => {
      const id = Number(m.id);
      if (!Number.isInteger(id) || id < 0 || id > 255 || ids.has(id)) throw new LedgerError('BAD_MINERS', 'miner ids must be distinct 0..255');
      ids.add(id);
      const pk = normPubkey(m.pubkey);
      if (pks.has(pk)) throw new LedgerError('BAD_MINERS', 'duplicate miner pubkey');
      if (pk === normalizedPlayers[0].pubkey || pk === normalizedPlayers[1].pubkey) throw new LedgerError('BAD_MINERS', 'player cannot be a miner');
      const acct = this.accounts.get(pk);
      if (!acct) throw new LedgerError('NO_ACCOUNT', `miner ${id} account missing`);
      pks.add(pk);
      return { id, pubkey: pk };
    });
    const host = this.accounts.get(s.hostPubkey);
    const p1 = this.accounts.get(normalizedPlayers[1].pubkey);
    if (host.balance < s.rewardBudget + s.feeCreate) throw new LedgerError('INSUFFICIENT_BALANCE', 'host cannot cover escrow + fee');
    if (p1.balance < s.feeJoin) throw new LedgerError('INSUFFICIENT_BALANCE', 'player1 cannot pay join fee');
    const gh = genesisHash ? toBytes32(genesisHash, 'genesisHash') : null;
    const isr = initialStateRoot ? toBytes32(initialStateRoot, 'initialStateRoot') : null;
    const activatedMs = normalizeNowMs(nowMs);
    this._commit({
      type: 'session_activate', sessionIdHex: sid, players: normalizedPlayers, miners: normMiners,
      params: params || null,
      genesisHash: gh ? bytesToHex(gh) : null,
      initialStateRoot: isr ? bytesToHex(isr) : null,
      activatedAtMs: activatedMs,
    });
    return { ok: true, ...sessionView(this.sessions.get(sid)) };
  }

  /**
   * Record a player violation (e.g. invalid hand proof, missing reveal, malformed input) in the
   * ledger. Per §14.2 cheating players are NOT fined tokens: the ledger marks the violation for
   * forfeit/audit purposes only. Idempotent on (session, player, epoch, kind).
   */
  markPlayerViolation(sessionId, { playerId, kind, epoch = null, evidence = null } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.status === 'pending') throw new LedgerError('BAD_STATUS', 'session not active');
    if (s.status === 'cancelled') throw new LedgerError('BAD_STATUS', 'session is cancelled');
    const pid = Number(playerId);
    const maxPid = s.kind === 'party' ? ((s.players && s.players.length) || (s.plannedPubkeys || []).length) : 2;
    if (!Number.isInteger(pid) || pid < 0 || pid >= maxPid) throw new LedgerError('BAD_PLAYERS', `playerId must be in 0..${maxPid - 1}`);
    if (s.players.length && !s.players.some((p) => p.playerId === pid)) {
      throw new LedgerError('BAD_PLAYERS', `player ${pid} not in session`);
    }
    const k = String(kind || '').trim();
    if (!k) throw new LedgerError('BAD_VIOLATION', 'violation kind required');
    const key = `${sid}:${pid}:${epoch === null || epoch === undefined ? '-' : epoch}:${k}`;
    if (!Array.isArray(s.playerViolations)) s.playerViolations = [];
    const existing = s.playerViolations.find((v) => v.key === key);
    if (existing) return { ok: true, duplicate: true, violation: existing, session: sessionView(s) };
    const ev = this._commit({
      type: 'player_violation', sessionIdHex: sid, key, playerId: pid, kind: k,
      epoch: epoch === null || epoch === undefined ? null : Number(epoch),
      evidence: evidence === undefined ? null : evidence,
    });
    const violation = s.playerViolations.find((v) => v.key === key);
    return { ok: true, duplicate: false, violation, seq: ev.seq, session: sessionView(s) };
  }

  bindGenesis(sessionId, { genesisHash, initialStateRoot }) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.status !== 'active') throw new LedgerError('BAD_STATUS', `session is ${s.status}`);
    const gh = toBytes32(genesisHash, 'genesisHash');
    const isr = toBytes32(initialStateRoot, 'initialStateRoot');
    this._commit({ type: 'session_bind_genesis', sessionIdHex: sid, genesisHash: bytesToHex(gh), initialStateRoot: bytesToHex(isr) });
    return { ok: true, ...sessionView(this.sessions.get(sid)) };
  }

  /**
   * Cancel a pending or active session and atomically refund every locked amount:
   * - pending: no funds were moved, so only the status changes (escrow/fees view reset to 0).
   * - active: host gets back remaining escrow + create fee; player 1 gets back join fee.
   * Cancellation is idempotent for an already-cancelled session and impossible after settlement.
   */
  cancelSession(sessionId, { reason = 'cancelled', nowMs = null } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.status === 'cancelled') {
      return {
        ok: true, duplicate: true, session: sessionView(s),
        refunds: (s.refunds || []).map((r) => ({ ...r })), refundedTotal: (s.refundedTotal || 0n).toString(),
      };
    }
    if (s.status === 'settled') throw new LedgerError('ALREADY_SETTLED', 'session already settled');
    if (s.status !== 'pending' && s.status !== 'active') throw new LedgerError('BAD_STATUS', `session is ${s.status}`);
    const ts = normalizeNowMs(nowMs);
    const refunds = [];
    if (s.status === 'active') {
      if (s.kind === 'party') {
        for (const pk of s.seatPubkeys || []) {
          if (pk != null && s.stakePerPlayer > 0n) refunds.push({ pubkey: pk, amount: s.stakePerPlayer.toString() });
        }
        const hostPk = s.players[0] && s.players[0].pubkey;
        if (s.feeCreate > 0n && hostPk) refunds.push({ pubkey: hostPk, amount: s.feeCreate.toString() });
        const funderPk = s.funderPubkey || s.hostPubkey;
        if (s.escrowRemaining > 0n) refunds.push({ pubkey: funderPk, amount: s.escrowRemaining.toString() });
        const total = refunds.reduce((acc, r) => acc + BigInt(r.amount), 0n);
        if (total !== s.playerPool + s.feeCreate + s.escrowRemaining) {
          throw new LedgerError('BAD_REFUND_TOTAL', 'party cancel refunds do not cover escrow liabilities');
        }
      } else {
        const hostPk = s.hostPubkey;
        const p1Pk = s.players[1] && s.players[1].pubkey;
        const host = this.accounts.get(hostPk);
        const p1 = p1Pk ? this.accounts.get(p1Pk) : null;
        if (!host) throw new LedgerError('NO_ACCOUNT', 'host account missing for refund');
        if (!p1) throw new LedgerError('NO_ACCOUNT', 'player1 account missing for refund');
        const hostRefund = s.escrowRemaining + s.feeCreate;
        if (hostRefund > 0n) refunds.push({ pubkey: hostPk, amount: hostRefund.toString() });
        if (s.feeJoin > 0n) refunds.push({ pubkey: p1Pk, amount: s.feeJoin.toString() });
      }
    }
    const refundedTotal = refunds.reduce((acc, r) => acc + BigInt(r.amount), 0n);
    const cleanReason = String(reason ?? 'cancelled').trim().slice(0, 200) || 'cancelled';
    const ev = this._commit({
      type: 'session_cancel', sessionIdHex: sid, reason: cleanReason, cancelledAtMs: ts,
      refunds, refundedTotal: refundedTotal.toString(),
    });
    return {
      ok: true, duplicate: false, seq: ev.seq, session: sessionView(s),
      refunds: (s.refunds || []).map((r) => ({ ...r })), refundedTotal: (s.refundedTotal || 0n).toString(),
    };
  }

  /**
   * Continue (migrate) an active party session onto a brand-new chain/miner committee in ONE
   * atomic `session_continue` WAL event: pays the old chain's actual block producers from the old
   * escrow, refunds the unspent old miner budget to the treasury, closes the old session as
   * `'continued'` with all liabilities zeroed, and opens the new active session carrying the full
   * playerPool / platform-fee / seat mapping with zero re-charge to players. The caller (ChainBank)
   * has already replayed the old chain prefix and computed the new genesis hash + state root.
   */
  continueSession(oldSessionId, {
    newSessionId, newMiners, newParams, newGenesisHash, newInitialStateRoot, newInitialStateHex,
    prevCredits, newRewardBudget, newMeta, nowMs = null, subsidy = null,
  } = {}) {
    const oldSid = typeof oldSessionId === 'string' ? oldSessionId.toLowerCase() : bytesToHex(oldSessionId);
    const s = this.sessions.get(oldSid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.kind !== 'party') throw new LedgerError('BAD_KIND', 'only party sessions can continue');
    if (s.status !== 'active') throw new LedgerError('BAD_STATUS', `session is ${s.status}`);
    if (s.continuedToSessionId) throw new LedgerError('BAD_STATUS', 'session already continued');
    let newSid;
    if (newSessionId instanceof Uint8Array) {
      if (newSessionId.length !== 16) throw new LedgerError('BAD_SESSION_ID', 'newSessionId must be 16 bytes');
      newSid = bytesToHex(newSessionId);
    } else {
      if (typeof newSessionId !== 'string' || !/^[0-9a-fA-F]{32}$/.test(newSessionId)) throw new LedgerError('BAD_SESSION_ID', 'newSessionId must be 32 hex chars');
      newSid = newSessionId.toLowerCase();
    }
    if (newSid === oldSid || this.sessions.has(newSid)) throw new LedgerError('SESSION_EXISTS', 'newSessionId already exists');
    if (!Array.isArray(newMiners) || newMiners.length !== 4) throw new LedgerError('BAD_MINERS', 'exactly 4 new miners required');
    const seenIds = new Set();
    const seenPks = new Set();
    const payerPks = new Set([...(s.plannedPubkeys || []), ...(s.players || []).map((p) => p.pubkey), s.funderPubkey].filter(Boolean));
    const normNewMiners = newMiners.map((m) => {
      const id = Number(m && m.id);
      if (!Number.isInteger(id) || id < 0 || id > 3 || seenIds.has(id)) throw new LedgerError('BAD_MINERS', 'new miner ids must be 0,1,2,3');
      seenIds.add(id);
      const pk = normPubkey(m.pubkey);
      if (seenPks.has(pk)) throw new LedgerError('BAD_MINERS', 'duplicate new miner pubkey');
      if (payerPks.has(pk)) throw new LedgerError('BAD_MINERS', 'new miner pubkey overlaps player/treasury');
      seenPks.add(pk);
      return { id, pubkey: pk };
    }).sort((a, b) => a.id - b.id);
    for (let i = 0; i < 4; i += 1) if (!seenIds.has(i)) throw new LedgerError('BAD_MINERS', 'new miner ids must be 0,1,2,3');
    if (!newParams || typeof newParams !== 'object' || newParams.commitReveal !== true || newParams.turnBased !== false) {
      throw new LedgerError('BAD_PARAMS', 'newParams must be a party params object');
    }
    const oldMinerPks = new Set((s.miners || []).map((m) => m.pubkey));
    if (!Array.isArray(prevCredits)) throw new LedgerError('BAD_CREDITS', 'prevCredits must be an array');
    let totalRewardPrev = 0n;
    const normCredits = prevCredits.map((c) => {
      const pk = normPubkey(c && c.pubkey);
      if (!oldMinerPks.has(pk)) throw new LedgerError('BAD_CREDITS', 'prevCredits pubkey is not an old miner');
      let amt;
      try { amt = BigInt(c.amount); } catch { throw new LedgerError('BAD_CREDITS', 'prevCredits amount must be an integer'); }
      if (amt <= 0n) throw new LedgerError('BAD_CREDITS', 'prevCredits amount must be positive');
      totalRewardPrev += amt;
      const old = (s.miners || []).find((m) => m.pubkey === pk);
      return { minerId: old.id, pubkey: pk, epochs: Number(c.epochs || 0), amount: amt.toString() };
    }).sort((a, b) => a.minerId - b.minerId);
    if (totalRewardPrev > s.escrowRemaining) throw new LedgerError('INSUFFICIENT_ESCROW', 'prevCredits exceed old escrow');
    const oldMinerBudgetRefund = s.escrowRemaining - totalRewardPrev;
    const newBudget = toAmount(newRewardBudget, 'newRewardBudget');
    const funderPk = s.funderPubkey || s.hostPubkey;
    const funder = this.accounts.get(funderPk);
    if (!funder) throw new LedgerError('NO_ACCOUNT', 'funder account missing');
    if (funder.balance + oldMinerBudgetRefund < newBudget) throw new LedgerError('INSUFFICIENT_BALANCE', 'funder cannot cover new reward budget');
    const gh = toBytes32(newGenesisHash, 'newGenesisHash');
    const isr = toBytes32(newInitialStateRoot, 'newInitialStateRoot');
    if (!newMeta || typeof newMeta !== 'object' || Array.isArray(newMeta)) throw new LedgerError('BAD_FIELD', 'newMeta object required');
    if (typeof newInitialStateHex !== 'string' || newInitialStateHex.length === 0) throw new LedgerError('BAD_FIELD', 'newInitialStateHex required');
    const ts = normalizeNowMs(nowMs);
    // Miner-subsidy policy (party sessions settled via ChainBank): non-eligible / capped
    // portions are redirected to the treasury, keeping totalRewardPrev unchanged.
    const finalPrevCredits = this._routeMinerCredits(normCredits, subsidy, utcDayKey(ts));
    const P = s.playerPool;
    const F = s.feesCollected;
    const metaCopy = JSON.parse(JSON.stringify(newMeta));
    const newSession = {
      sessionIdHex: newSid, funderPubkey: funderPk, hostPubkey: s.hostPubkey, rulesHash: bytesToHex(s.rulesHash),
      escrowRef: metaCopy.escrowRef || ('chain-bank:' + newSid), rewardBudget: newBudget.toString(),
      feeCreate: s.feeCreate.toString(), feeJoin: '0', totalFee: (s.feeCreate + P).toString(), playerPool: P.toString(),
      playerPoolInitial: P.toString(), feesCollected: F.toString(), stakePerPlayer: s.stakePerPlayer.toString(),
      players: JSON.parse(JSON.stringify(s.players)), miners: JSON.parse(JSON.stringify(normNewMiners)),
      params: JSON.parse(JSON.stringify(newParams)), genesisHash: bytesToHex(gh), initialStateRoot: bytesToHex(isr),
      initialStateHex: newInitialStateHex, seatPubkeys: JSON.parse(JSON.stringify(s.seatPubkeys)),
      seatIsBot: JSON.parse(JSON.stringify(s.seatIsBot)), seatCount: s.seatCount, outcomeCommit: true,
      parentSessionId: oldSid, rootActivatedAtMs: s.rootActivatedAtMs ?? s.activatedAtMs,
      rootMatchId: s.rootMatchId || ('chain-' + oldSid), createdAtMs: ts, activatedAtMs: ts, meta: metaCopy,
      feeRecordBytesList: [...(s.feeRecordBytesList || [])], expectedFeeNonces: [...(s.expectedFeeNonces || [])],
      plannedPubkeys: [...(s.plannedPubkeys || [])],
    };
    const ev = this._commit({
      type: 'session_continue', sessionIdHex: oldSid, oldSessionIdHex: oldSid, newSessionIdHex: newSid, funderPubkey: funderPk,
      continuedAtMs: ts, prevCredits: finalPrevCredits, totalRewardPrev: totalRewardPrev.toString(),
      oldMinerBudgetRefund: oldMinerBudgetRefund.toString(), newRewardBudget: newBudget.toString(),
      newMinerAccounts: normNewMiners.map((m) => m.pubkey).filter((pk) => !this.accounts.has(pk)),
      newSession,
    });
    return {
      ok: true, seq: ev.seq, oldSession: sessionView(this.sessions.get(oldSid)),
      session: sessionView(this.sessions.get(newSid)), prevCredits: finalPrevCredits,
    };
  }

  _applySessionContinue(ev) {
    const sOld = this.sessions.get(ev.oldSessionIdHex);
    if (!sOld) throw new LedgerError('NO_SESSION', 'session missing in WAL');
    const dayKey = utcDayKey(ev.continuedAtMs);
    for (const c of ev.prevCredits || []) {
      const a = this.accounts.get(c.pubkey);
      if (!a) throw new LedgerError('NO_ACCOUNT', `prev credit account ${c.pubkey} missing in WAL`);
      a.balance += BigInt(c.amount);
      if (c.toTreasury === true) continue;
      if (c.playerId) this._noteMinerSubsidy(dayKey, c.playerId, BigInt(c.amount));
    }
    const funder = this.accounts.get(ev.funderPubkey);
    if (!funder) throw new LedgerError('NO_ACCOUNT', 'funder account missing in WAL');
    funder.balance += BigInt(ev.oldMinerBudgetRefund) - BigInt(ev.newRewardBudget);
    for (const pk of ev.newMinerAccounts || []) {
      if (!this.accounts.has(pk)) this.accounts.set(pk, { pubkey: pk, balance: 0n, staked: 0n, reputation: 0 });
    }
    const n = ev.newSession;
    const ns = {
      sessionId: hexToBytes(n.sessionIdHex), sessionIdHex: n.sessionIdHex, status: 'active',
      hostPubkey: n.hostPubkey, rulesHash: hexToBytes(n.rulesHash), escrowRef: n.escrowRef,
      rewardBudget: BigInt(n.rewardBudget), escrowRemaining: BigInt(n.rewardBudget),
      feeCreate: BigInt(n.feeCreate), feeJoin: BigInt(n.feeJoin), totalFee: BigInt(n.totalFee),
      feesCollected: BigInt(n.feesCollected), players: JSON.parse(JSON.stringify(n.players)),
      miners: JSON.parse(JSON.stringify(n.miners)), params: JSON.parse(JSON.stringify(n.params)),
      genesisHash: hexToBytes(n.genesisHash), initialStateRoot: hexToBytes(n.initialStateRoot),
      result: null, settledEpoch: null, settledKey: null, settledAtMs: null, playerViolations: [],
      createdAtSeq: ev.seq, activatedAtSeq: ev.seq, createdAtMs: n.createdAtMs ?? null, activatedAtMs: n.activatedAtMs ?? null,
      cancelledAtSeq: null, cancelledAtMs: null, cancelReason: null, refunds: [], refundedTotal: 0n, arbitration: null,
      hostRefund: 0n, kind: 'party', funderPubkey: n.funderPubkey || ev.funderPubkey,
      stakePerPlayer: BigInt(n.stakePerPlayer), playerPool: BigInt(n.playerPool), playerPoolInitial: BigInt(n.playerPoolInitial),
      seatPubkeys: [...(n.seatPubkeys || [])], seatIsBot: [...(n.seatIsBot || [])], seatCount: n.seatCount,
      outcomeCommit: !!n.outcomeCommit, expectedFeeNonces: [...(n.expectedFeeNonces || [])],
      plannedPubkeys: [...(n.plannedPubkeys || [])], parentSessionId: n.parentSessionId || null,
      continuedToSessionId: null, continuedAtMs: null, prevMinerCredits: [],
      rootActivatedAtMs: n.rootActivatedAtMs ?? null, winnerSeat: null, poolPayouts: [],
      meta: JSON.parse(JSON.stringify(n.meta)), pendingMinerKeys: {}, pendingFeeRecords: {},
      feeRecordBytesList: [...(n.feeRecordBytesList || [])], initialStateHex: n.initialStateHex,
      rootMatchId: n.rootMatchId,
    };
    this.sessions.set(ev.newSessionIdHex, ns);
    sOld.status = 'continued';
    sOld.escrowRemaining = 0n;
    sOld.playerPool = 0n;
    sOld.feesCollected = 0n;
    sOld.continuedToSessionId = ev.newSessionIdHex;
    sOld.continuedAtMs = ev.continuedAtMs;
    sOld.prevMinerCredits = JSON.parse(JSON.stringify(ev.prevCredits || []));
  }

  /**
   * Operational expiry sweep: cancel sessions whose stored request/activation timestamps exceed
   * the configured TTLs. Sessions from legacy WAL entries without timestamps are skipped.
   */
  expireSessions({
    nowMs = null, pendingTtlMs = DEFAULT_PENDING_TTL_MS, activeTtlMs = DEFAULT_ACTIVE_TTL_MS,
  } = {}) {
    const now = normalizeNowMs(nowMs);
    const pendingTtl = normalizeTtlMs(pendingTtlMs, 'pendingTtlMs');
    const activeTtl = normalizeTtlMs(activeTtlMs, 'activeTtlMs');
    const expired = [];
    const scanned = this.sessions.size;
    for (const s of this.sessions.values()) {
      let reason = null;
      if (s.status === 'pending' && s.createdAtMs !== null && s.createdAtMs !== undefined && now - s.createdAtMs >= pendingTtl) {
        reason = 'expired_pending';
      } else if (s.status === 'active' && s.activatedAtMs !== null && s.activatedAtMs !== undefined && now - s.activatedAtMs >= activeTtl) {
        reason = 'expired_active';
      }
      if (!reason) continue;
      const previousStatus = s.status;
      const res = this.cancelSession(s.sessionIdHex, { reason, nowMs: now });
      expired.push({
        sessionIdHex: s.sessionIdHex, previousStatus, reason,
        refunds: res.refunds, refundedTotal: res.refundedTotal, seq: res.seq,
      });
    }
    return {
      ok: true, nowMs: now, pendingTtlMs: pendingTtl, activeTtlMs: activeTtl,
      scanned, count: expired.length, expired,
    };
  }

  /**
   * Step 3: settle a session with a miner-signed EndBlock. Idempotent on
   * (sessionId, lastEpoch, lastBlockHash). Verifies header chain continuity when headers are
   * provided; requires ≥3 distinct miner signatures, matching rewards_root, fees and escrow.
   */
  settleSession(sessionId, { endBlock, rewards, headers = [], nowMs = null, subsidy = null }) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.status === 'continued') throw new LedgerError('BAD_STATUS', 'session was continued onto a new chain');
    const raw = endBlock instanceof Uint8Array ? endBlock : null;
    const decoded = raw
      ? decodeEndBlock(raw)
      : (endBlock && endBlock.preimage && Array.isArray(endBlock.minerSigs) ? endBlock : decodeEndBlock(endBlock));
    const endBytes = raw || encodeEndBlock({
      version: decoded.version, sessionId: decoded.sessionId, lastEpoch: decoded.lastEpoch,
      lastBlockHash: decoded.lastBlockHash, rewardsRoot: decoded.rewardsRoot,
      totalFee: decoded.totalFee, result: decoded.result, minerSigs: decoded.minerSigs,
      outcomeCommit: decoded.outcomeCommit === true, winnerSeat: decoded.winnerSeat,
    });
    if (!bytesEqual(decoded.sessionId, s.sessionId)) throw new LedgerError('SESSION_MISMATCH', 'EndBlock session_id mismatch');
    const lastBlockHashHex = bytesToHex(decoded.lastBlockHash);
    const idemKey = `${sid}:${decoded.lastEpoch}:${lastBlockHashHex}`;
    const incomingHash = bytesToHex(blake3(endBytes));
    if (this.settlements.has(idemKey)) {
      const existing = this.settlements.get(idemKey);
      if (existing.endBlockHash !== incomingHash) {
        // Same tip but different EndBlock bytes: accept only a valid quorum-signed variant
        // whose signed preimage is identical (e.g. 3-of-4 vs 4-of-4 signature subsets).
        const pubById = {};
        for (const m of s.miners) pubById[m.id] = hexToBytes(m.pubkey);
        const check = verifyEndBlock(decoded, pubById, verifyBytes, 3);
        if (!check.ok) throw new LedgerError('BAD_END_BLOCK_SIGS', check.error || 'invalid EndBlock signatures');
        if (!sameSettlementPreimage(decoded, existing)) {
          throw new LedgerError('ALREADY_SETTLED', 'conflicting EndBlock for the same session tip');
        }
      }
      if (Array.isArray(rewards) && rewards.length > 0) {
        const replayRoot = computeRewardsRoot(rewards.map((r) => ({
          minerId: Number(r.minerId), epochs: Number(r.epochs || 0), amount: amountStr(r.amount || 0),
        })));
        if (bytesToHex(replayRoot) !== existing.rewardsRoot) {
          throw new LedgerError('REWARDS_ROOT_MISMATCH', 'replayed reward list does not match settled rewards_root');
        }
      }
      return { ok: true, duplicate: true, settlement: existing };
    }
    if (s.status === 'settled') throw new LedgerError('ALREADY_SETTLED', 'session already settled with different EndBlock');
    if (s.status !== 'active') throw new LedgerError('BAD_STATUS', `session is ${s.status}`);
    const pubById = {};
    for (const m of s.miners) pubById[m.id] = hexToBytes(m.pubkey);
    const check = verifyEndBlock(decoded, pubById, verifyBytes, 3);
    if (!check.ok) throw new LedgerError('BAD_END_BLOCK_SIGS', check.error || 'invalid EndBlock signatures');
    if (![END_RESULT.NORMAL, END_RESULT.AUDIT_FREEZE, END_RESULT.DRAW].includes(decoded.result)) {
      throw new LedgerError('BAD_RESULT', `unknown result ${decoded.result}`);
    }
    const totalFee = BigInt(decoded.totalFee);
    if (totalFee !== s.totalFee) throw new LedgerError('FEES_MISMATCH', `EndBlock total_fee ${totalFee} != session fees ${s.totalFee}`);
    const rewardList = Array.isArray(rewards) ? rewards : [];
    const seenMiners = new Set();
    let totalReward = 0n;
    const credits = [];
    for (const r of rewardList) {
      const mid = Number(r.minerId);
      const miner = s.miners.find((m) => m.id === mid);
      if (!miner) throw new LedgerError('BAD_REWARDS', `unknown miner ${mid}`);
      if (seenMiners.has(mid)) throw new LedgerError('BAD_REWARDS', `duplicate reward for miner ${mid}`);
      seenMiners.add(mid);
      const amt = toAmount(r.amount, 'reward amount');
      totalReward += amt;
      credits.push({ minerId: mid, pubkey: miner.pubkey, epochs: Number(r.epochs || 0), amount: amountStr(amt) });
    }
    if (totalReward > s.escrowRemaining) throw new LedgerError('INSUFFICIENT_ESCROW', 'rewards exceed escrow balance');
    const settledAtMs = normalizeNowMs(nowMs);
    // Miner-subsidy policy (ChainBank party sessions): non-eligible / daily-capped portions go to treasury.
    const finalCredits = this._routeMinerCredits(credits, s.kind === 'party' ? subsidy : null, utcDayKey(settledAtMs));
    const root = computeRewardsRoot(rewardList.map((r) => ({ minerId: Number(r.minerId), epochs: Number(r.epochs || 0), amount: amountStr(r.amount || 0) })));
    if (!bytesEqual(root, decoded.rewardsRoot)) throw new LedgerError('REWARDS_ROOT_MISMATCH', 'rewards_root does not match payout list');
    // Party-specific settlement rules (99B EndBlock with outcome commit + pool payout matrix).
    let poolPayouts = [];
    let platformFee = amountStr(totalFee);
    let minerBudgetRefundTo = s.hostPubkey;
    let winnerSeat = null;
    if (s.kind === 'party') {
      if (decoded.outcomeCommit !== true) {
        throw new LedgerError('OUTCOME_COMMIT_REQUIRED', 'party session requires a 99-byte EndBlock carrying outcome commit + winnerSeat');
      }
      if (decoded.result === END_RESULT.NORMAL) {
        if (!Number.isInteger(decoded.winnerSeat) || decoded.winnerSeat < 0 || decoded.winnerSeat >= s.seatCount) {
          throw new LedgerError('BAD_WINNER_SEAT', `winnerSeat ${decoded.winnerSeat} out of range for ${s.seatCount} seats`);
        }
      }
      const pool = s.playerPool;
      if (decoded.result === END_RESULT.NORMAL && s.seatPubkeys[decoded.winnerSeat]) {
        poolPayouts = [{ pubkey: s.seatPubkeys[decoded.winnerSeat], amount: pool.toString() }];
      } else {
        poolPayouts = s.seatPubkeys.filter((pk) => pk != null).map((pk) => ({ pubkey: pk, amount: s.stakePerPlayer.toString() }));
      }
      const payoutSum = poolPayouts.reduce((acc, r) => acc + BigInt(r.amount), 0n);
      if (payoutSum !== pool) throw new LedgerError('BAD_POOL_PAYOUT', 'pool payouts must equal playerPool');
      platformFee = s.feeCreate.toString();
      minerBudgetRefundTo = s.funderPubkey || s.hostPubkey;
      winnerSeat = decoded.winnerSeat === undefined ? null : decoded.winnerSeat;
    }
    // Header chain continuity (prev_state_root -> new_state_root -> last_block_hash).
    const headerList = headers.map((h) => (h instanceof Uint8Array ? h : hexToBytes(h)));
    if (headerList.length === 0) {
      if (!s.genesisHash || !s.initialStateRoot) throw new LedgerError('GENESIS_NOT_BOUND', 'bindGenesis required before settlement');
      if (decoded.lastEpoch !== 0 || lastBlockHashHex !== bytesToHex(s.genesisHash)) {
        throw new LedgerError('CHAIN_DISCONTINUITY', 'empty header chain only valid for genesis-tip audit settlement');
      }
    } else {
      if (decoded.lastEpoch !== headerList.length - 1) {
        throw new LedgerError('CHAIN_DISCONTINUITY', `lastEpoch ${decoded.lastEpoch} != headers ${headerList.length - 1}`);
      }
      if (!s.initialStateRoot) throw new LedgerError('GENESIS_NOT_BOUND', 'initialStateRoot missing; bindGenesis required');
      let expectedPrev = s.initialStateRoot;
      let lastHash = null;
      for (let i = 0; i < headerList.length; i += 1) {
        let h;
        try { h = decodeBlockHeader(headerList[i]); } catch (err) { throw new LedgerError('BAD_HEADER', `header ${i}: ${err.message}`); }
        if (h.version !== PROTOCOL_VERSION || !bytesEqual(h.sessionId, s.sessionId) || h.epoch !== i) {
          throw new LedgerError('CHAIN_DISCONTINUITY', `header ${i} session/epoch invalid`);
        }
        const signer = pubById[h.proposerId];
        if (!signer || !verifyBytes(signer, headerList[i].slice(0, 150), h.sig)) {
          throw new LedgerError('BAD_HEADER_SIG', `header ${i} proposer signature invalid`);
        }
        if (!bytesEqual(h.prevStateRoot, expectedPrev)) {
          throw new LedgerError('CHAIN_DISCONTINUITY', `header ${i} prev_state_root mismatch`);
        }
        expectedPrev = h.newStateRoot;
        lastHash = headerHash(headerList[i]);
      }
      if (!bytesEqual(lastHash, decoded.lastBlockHash)) {
        throw new LedgerError('CHAIN_DISCONTINUITY', 'last_block_hash does not match last header');
      }
    }
    this._commit({
      type: 'settle', sessionIdHex: sid, idempotencyKey: idemKey, result: decoded.result,
      lastEpoch: decoded.lastEpoch, lastBlockHash: lastBlockHashHex, rewardsRoot: bytesToHex(decoded.rewardsRoot),
      totalFee: amountStr(totalFee), totalReward: amountStr(totalReward), credits: finalCredits,
      endBlockHash: incomingHash, endBlockPreimage: bytesToHex(decoded.preimage),
      headerCount: headerList.length,
      settledAtMs,
      poolPayouts, playerPoolPayoutTotal: s.kind === 'party' ? s.playerPool.toString() : '0',
      winnerSeat, platformFee, minerBudgetRefundTo,
    });
    return { ok: true, duplicate: false, settlement: this.settlements.get(idemKey) };
  }

  getSession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    return s ? sessionView(s) : null;
  }

  getSettlement(idempotencyKey) {
    return this.settlements.get(idempotencyKey) || null;
  }

  stats() {
    let active = 0;
    let settled = 0;
    let pending = 0;
    let cancelled = 0;
    let arbitrationCases = 0;
    let arbitrationFinalized = 0;
    for (const s of this.sessions.values()) {
      if (s.status === 'active') active += 1;
      else if (s.status === 'settled') settled += 1;
      else if (s.status === 'cancelled') cancelled += 1;
      else pending += 1;
      if (s.arbitration) {
        arbitrationCases += 1;
        if (s.arbitration.status === 'finalized') arbitrationFinalized += 1;
      }
    }
    return {
      accounts: this.accounts.size,
      sessions: this.sessions.size,
      activeSessions: active,
      settledSessions: settled,
      pendingSessions: pending,
      cancelledSessions: cancelled,
      arbitrationCases,
      arbitrationFinalized,
      settlements: this.settlements.size,
      events: this.events.length,
      seq: this.seq,
      feesCollectedTotal: this.feesCollectedTotal.toString(),
      slashedTotal: this.slashedTotal.toString(),
      ledgerPubkey: this.ledgerKey.publicKeyHex,
      walPath: this.walPath,
    };
  }
}

// Local fee-record preimage helper mirrors protocol.encodeFeeRecordPreimage (kept inline to keep
// the exact signed payload explicit for audit).
function buildFeePreimage(sessionId, playerId, kind, amount, nonce) {
  const w = new ByteWriter();
  w.str('pummel-chain.session-fee.v1');
  w.fixed(sessionId, 16, 'sessionId');
  w.u8(playerId).u8(kind).u64(amount).u32(nonce);
  return w.finish();
}

/**
 * Pure party SessionFeeRecord validator shared by recordPendingFeeRecord and activateSession:
 * pubkey must be the planned slot pubkey, kind 0 for the host seat (CREATE) / 1 otherwise (JOIN),
 * amount must equal feeCreate + stakePerPlayer (seat 0) or stakePerPlayer, nonce must match the
 * expected nonce, and the Ed25519 signature must verify over the session-bound preimage.
 */
function validatePartyFeeRecord(s, pid, rec) {
  const idx = Number(pid);
  const planned = s.plannedPubkeys || [];
  if (!Number.isInteger(idx) || idx < 0 || idx >= planned.length) {
    throw new LedgerError('BAD_FEE_RECORD', `pid ${pid} out of range`);
  }
  if (!rec || !rec.bytes || rec.bytes.length !== 109) throw new LedgerError('BAD_FEE_RECORD', 'feeRecord bytes required');
  if (!(rec.pubkey instanceof Uint8Array) || bytesToHex(rec.pubkey) !== planned[idx]) {
    throw new LedgerError('BAD_FEE_RECORD', `player ${idx} fee pubkey mismatch`);
  }
  const expectedKind = idx === 0 ? 0 : 1;
  if (rec.kind !== expectedKind) throw new LedgerError('BAD_FEE_RECORD', `player ${idx} fee kind must be ${expectedKind}`);
  const expectedAmount = idx === 0 ? s.feeCreate + s.stakePerPlayer : s.stakePerPlayer;
  if (BigInt(rec.amount) !== expectedAmount) throw new LedgerError('BAD_FEE_RECORD', `player ${idx} fee amount mismatch`);
  if (rec.nonce !== (s.expectedFeeNonces || [])[idx]) throw new LedgerError('BAD_FEE_RECORD', `player ${idx} fee nonce mismatch`);
  if (!verifyFeeRecord(rec, s.sessionId, idx, (pub, pre, sig) => verifyBytes(pub, pre, sig))) {
    throw new LedgerError('BAD_FEE_SIG', `player ${idx} fee record signature invalid`);
  }
  return { idx, expectedAmount };
}
