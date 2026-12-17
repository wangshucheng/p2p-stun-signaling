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
  PROTOCOL_VERSION, END_RESULT,
} from './protocol.js';

export const DEFAULT_PENDING_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_ACTIVE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_ARBITRATION_TIMELOCK_MS = 60 * 60 * 1000;

export class LedgerError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function normalizeNowMs(v) {
  if (v === undefined || v === null) return Date.now();
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new LedgerError('BAD_FIELD', 'nowMs must be a non-negative finite number');
  return Math.floor(n);
}

function normalizeTtlMs(v, name) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new LedgerError('BAD_FIELD', `${name} must be a non-negative finite number`);
  return Math.floor(n);
}

function normPubkey(pubkey) {
  if (pubkey instanceof Uint8Array) {
    if (pubkey.length !== 32) throw new LedgerError('BAD_PUBKEY', 'pubkey must be 32 bytes');
    return bytesToHex(pubkey);
  }
  const s = String(pubkey || '').toLowerCase().replace(/^0x/, '');
  if (s.length !== 64 || !/^[0-9a-f]+$/.test(s)) throw new LedgerError('BAD_PUBKEY', 'pubkey must be 32-byte hex');
  return s;
}

function toBytes32(v, name) {
  if (v instanceof Uint8Array) {
    if (v.length !== 32) throw new LedgerError('BAD_FIELD', `${name} must be 32 bytes`);
    return v.slice();
  }
  const b = hexToBytes(String(v || ''));
  if (b.length !== 32) throw new LedgerError('BAD_FIELD', `${name} must be 32-byte hex`);
  return b;
}

function toAmount(v, name = 'amount') {
  let n;
  try { n = BigInt(v); } catch { throw new LedgerError('BAD_AMOUNT', `${name} is not a valid integer`); }
  if (n < 0n) throw new LedgerError('BAD_AMOUNT', `${name} must be non-negative`);
  return n;
}

function amountStr(v) {
  return BigInt(v).toString();
}

function cloneAccount(a) {
  return { pubkey: a.pubkey, balance: a.balance, staked: a.staked, reputation: a.reputation };
}

function arbitrationView(a) {
  if (!a) return null;
  return {
    attempt: a.attempt,
    status: a.status,
    reason: a.reason,
    openedAtMs: a.openedAtMs ?? null,
    openedAtSeq: a.openedAtSeq ?? null,
    proposedAtMs: a.proposedAtMs ?? null,
    proposedAtSeq: a.proposedAtSeq ?? null,
    timelockMs: a.timelockMs ?? null,
    finalizeAfterMs: a.finalizeAfterMs ?? null,
    allocations: (a.allocations || []).map((r) => ({ pubkey: r.pubkey, amount: String(r.amount) })),
    resolution: a.resolution ?? null,
    finalizedAtMs: a.finalizedAtMs ?? null,
    finalizedAtSeq: a.finalizedAtSeq ?? null,
    cancelledAtMs: a.cancelledAtMs ?? null,
    cancelledAtSeq: a.cancelledAtSeq ?? null,
    cancelReason: a.cancelReason ?? null,
    distributedTotal: (a.distributedTotal || 0n).toString(),
  };
}

function cleanText(v, fallback, maxLen) {
  return String(v ?? fallback).trim().slice(0, maxLen) || fallback;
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

function sessionView(s) {
  return {
    sessionId: s.sessionId,
    sessionIdHex: bytesToHex(s.sessionId),
    status: s.status,
    hostPubkey: s.hostPubkey,
    rulesHash: bytesToHex(s.rulesHash),
    escrowRef: s.escrowRef,
    rewardBudget: s.rewardBudget.toString(),
    escrowRemaining: s.escrowRemaining.toString(),
    feeCreate: s.feeCreate.toString(),
    feeJoin: s.feeJoin.toString(),
    totalFee: s.totalFee.toString(),
    feesCollected: s.feesCollected.toString(),
    players: s.players,
    miners: s.miners,
    params: s.params,
    genesisHash: s.genesisHash ? bytesToHex(s.genesisHash) : null,
    initialStateRoot: s.initialStateRoot ? bytesToHex(s.initialStateRoot) : null,
    result: s.result,
    settledEpoch: s.settledEpoch,
    settledKey: s.settledKey,
    playerViolations: (s.playerViolations || []).slice(),
    createdAtSeq: s.createdAtSeq,
    activatedAtSeq: s.activatedAtSeq,
    createdAtMs: s.createdAtMs ?? null,
    activatedAtMs: s.activatedAtMs ?? null,
    cancelledAtSeq: s.cancelledAtSeq ?? null,
    cancelledAtMs: s.cancelledAtMs ?? null,
    cancelReason: s.cancelReason ?? null,
    refunds: (s.refunds || []).map((r) => ({ pubkey: r.pubkey, amount: String(r.amount) })),
    refundedTotal: (s.refundedTotal || 0n).toString(),
    arbitration: arbitrationView(s.arbitration),
  };
}

export class LedgerService {
  /**
   * @param {object} opts
   * @param {string|null} [opts.walPath] append-only JSONL event log path
   * @param {Uint8Array} [opts.ledgerSeed] optional deterministic server identity seed
   */
  constructor({ walPath = null, ledgerSeed = null } = {}) {
    this.walPath = walPath;
    this.ledgerKey = keyPairFromSeed(ledgerSeed || blake3('pummel-chain:ledger:default-seed'));
    this.accounts = new Map(); // pubkeyHex -> {pubkey, balance, staked, reputation}
    this.sessions = new Map(); // sessionIdHex -> session
    this.settlements = new Map(); // idempotencyKey -> settlement view
    this.events = [];
    this.seq = 0;
    this.feesCollectedTotal = 0n;
    this.slashedTotal = 0n;
    if (walPath) {
      fs.mkdirSync(path.dirname(path.resolve(walPath)), { recursive: true });
      if (fs.existsSync(walPath)) this._loadWal();
    }
  }

  _loadWal() {
    const lines = fs.readFileSync(this.walPath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      let ev;
      try { ev = JSON.parse(line); } catch (err) {
        throw new LedgerError('WAL_CORRUPT', `invalid WAL line: ${err.message}`);
      }
      this._applyEvent(ev);
      this.events.push(ev);
      this.seq = Math.max(this.seq, ev.seq || 0);
    }
  }

  _commit(ev) {
    const event = { seq: this.seq + 1, ...ev };
    this._applyEvent(event);
    this.seq += 1;
    this.events.push(event);
    if (this.walPath) fs.appendFileSync(this.walPath, JSON.stringify(event) + '\n');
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
        });
        break;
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
      case 'arbitration_open': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        const prev = s.arbitration || null;
        s.arbitration = {
          attempt: prev && prev.attempt ? prev.attempt + 1 : 1,
          status: 'open',
          reason: ev.reason || 'audit_review',
          openedAtMs: ev.openedAtMs ?? null,
          openedAtSeq: ev.seq,
          proposedAtMs: null,
          proposedAtSeq: null,
          timelockMs: null,
          finalizeAfterMs: null,
          allocations: [],
          resolution: null,
          finalizedAtMs: null,
          finalizedAtSeq: null,
          cancelledAtMs: null,
          cancelledAtSeq: null,
          cancelReason: null,
          distributedTotal: 0n,
        };
        break;
      }
      case 'arbitration_propose': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        if (!s.arbitration) throw new LedgerError('WAL_CORRUPT', 'arbitration_propose before arbitration_open');
        s.arbitration.status = 'proposed';
        s.arbitration.allocations = (ev.allocations || []).map((r) => ({ pubkey: r.pubkey, amount: String(r.amount) }));
        s.arbitration.resolution = ev.resolution ?? null;
        s.arbitration.timelockMs = Number(ev.timelockMs) || 0;
        s.arbitration.proposedAtMs = ev.proposedAtMs ?? null;
        s.arbitration.proposedAtSeq = ev.seq;
        s.arbitration.finalizeAfterMs = ev.finalizeAfterMs ?? null;
        break;
      }
      case 'arbitration_finalize': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        if (!s.arbitration) throw new LedgerError('WAL_CORRUPT', 'arbitration_finalize before arbitration_open');
        const allocations = (ev.allocations || []).map((r) => ({ pubkey: r.pubkey, amount: String(r.amount) }));
        for (const r of allocations) {
          const a = this.accounts.get(r.pubkey);
          if (!a) throw new LedgerError('NO_ACCOUNT', `arbitration account ${r.pubkey} missing in WAL`);
          a.balance += BigInt(r.amount);
        }
        const distributed = BigInt(ev.distributedTotal || 0);
        s.escrowRemaining -= distributed;
        s.arbitration.status = 'finalized';
        s.arbitration.allocations = allocations;
        s.arbitration.distributedTotal = (s.arbitration.distributedTotal || 0n) + distributed;
        s.arbitration.finalizedAtMs = ev.finalizedAtMs ?? null;
        s.arbitration.finalizedAtSeq = ev.seq;
        break;
      }
      case 'arbitration_cancel': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        if (!s.arbitration) throw new LedgerError('WAL_CORRUPT', 'arbitration_cancel before arbitration_open');
        s.arbitration.status = 'cancelled';
        s.arbitration.cancelledAtMs = ev.cancelledAtMs ?? null;
        s.arbitration.cancelledAtSeq = ev.seq;
        s.arbitration.cancelReason = ev.reason || 'arbitration_cancelled';
        break;
      }
      case 'settle': {
        const s = this.sessions.get(ev.sessionIdHex);
        if (!s) throw new LedgerError('NO_SESSION', 'session missing in WAL');
        for (const r of ev.credits) {
          const a = this.accounts.get(r.pubkey);
          if (!a) throw new LedgerError('NO_ACCOUNT', `miner account ${r.pubkey} missing`);
          a.balance += BigInt(r.amount);
          a.reputation += 1;
        }
        s.escrowRemaining -= BigInt(ev.totalReward);
        s.status = 'settled';
        s.result = ev.result;
        s.settledEpoch = ev.lastEpoch;
        s.settledKey = ev.idempotencyKey;
        s.feesCollected = BigInt(ev.totalFee);
        this.feesCollectedTotal += BigInt(ev.totalFee);
        this.settlements.set(ev.idempotencyKey, {
          idempotencyKey: ev.idempotencyKey,
          sessionIdHex: ev.sessionIdHex,
          result: ev.result,
          lastEpoch: ev.lastEpoch,
          lastBlockHash: ev.lastBlockHash,
          rewardsRoot: ev.rewardsRoot,
          totalFee: ev.totalFee,
          totalReward: ev.totalReward,
          credits: ev.credits,
          endBlockHash: ev.endBlockHash,
          endBlockPreimage: ev.endBlockPreimage || null,
          headerCount: ev.headerCount,
          settledAtSeq: ev.seq,
        });
        break;
      }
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
  }) {
    const host = normPubkey(hostPubkey);
    if (!this.accounts.has(host)) throw new LedgerError('NO_ACCOUNT', 'host account does not exist');
    const rules = toBytes32(rulesHash, 'rulesHash');
    const budget = toAmount(rewardBudget, 'rewardBudget');
    const fc = toAmount(feeCreate, 'feeCreate');
    const fj = toAmount(feeJoin, 'feeJoin');
    const h = this.accounts.get(host);
    if (h.balance < budget + fc) throw new LedgerError('INSUFFICIENT_BALANCE', 'host cannot cover reward budget + create fee');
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
    this._commit({
      type: 'session_request', sessionIdHex, hostPubkey: host, rulesHash: bytesToHex(rules),
      escrowRef: String(escrowRef || ''), rewardBudget: amountStr(budget), feeCreate: amountStr(fc), feeJoin: amountStr(fj),
      createdAtMs: createdMs,
    });
    return { ok: true, ...sessionView(this.sessions.get(sessionIdHex)) };
  }

  /**
   * Step 2: both players submit signed SessionFeeRecords. Atomically pre-deducts fees and locks
   * the host's reward budget into escrow, and records the 4 miners (id + pubkey).
   */
  activateSession(sessionId, {
    players, miners, params, genesisHash = null, initialStateRoot = null, nowMs = null,
  }) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.status !== 'pending') throw new LedgerError('BAD_STATUS', `session is ${s.status}`);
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
    if (pid !== 0 && pid !== 1) throw new LedgerError('BAD_PLAYERS', 'playerId must be 0 or 1');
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
   * FrozenAudit (EndBlock result=1) arbitration operational state machine.
   * Only a settled FrozenAudit session is eligible; one case per session, re-openable after a
   * cancellation but terminal once finalized. The case only redistributes the session's
   * residual escrow (already-collected fees are final): a proposal must allocate exactly
   * `escrowRemaining` to session participants (host/player1/4 miners) and waits for its
   * timelock before finalization can pay out. Open -> proposed -> finalized; open/proposed ->
   * cancelled -> open (new attempt).
   */
  openArbitration(sessionId, { reason = 'audit_review', nowMs = null } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    if (s.status !== 'settled') throw new LedgerError('BAD_STATUS', `session is ${s.status}`);
    if (s.result !== END_RESULT.AUDIT_FREEZE) throw new LedgerError('NOT_AUDIT_FROZEN', 'arbitration only applies to FrozenAudit settlements');
    const existing = s.arbitration;
    if (existing) {
      if (existing.status === 'open') {
        return { ok: true, duplicate: true, arbitration: arbitrationView(existing), session: sessionView(s) };
      }
      if (existing.status === 'proposed') throw new LedgerError('ARBITRATION_PROPOSED', 'arbitration already proposed; finalize or cancel it first');
      if (existing.status === 'finalized') throw new LedgerError('ALREADY_FINALIZED', 'arbitration already finalized');
      // cancelled -> reopen as a new attempt
    }
    const ts = normalizeNowMs(nowMs);
    const cleanReason = cleanText(reason, 'audit_review', 200);
    const ev = this._commit({ type: 'arbitration_open', sessionIdHex: sid, reason: cleanReason, openedAtMs: ts });
    return {
      ok: true, duplicate: false, seq: ev.seq,
      arbitration: arbitrationView(s.arbitration), session: sessionView(s),
    };
  }

  proposeArbitration(sessionId, {
    allocations, resolution = '', timelockMs = DEFAULT_ARBITRATION_TIMELOCK_MS, nowMs = null,
  } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    const a = s.arbitration;
    if (!a) throw new LedgerError('NO_ARBITRATION', 'no arbitration case for session');
    if (a.status === 'finalized') throw new LedgerError('ALREADY_FINALIZED', 'arbitration already finalized');
    if (a.status !== 'open' && a.status !== 'proposed') throw new LedgerError('BAD_STATUS', `arbitration is ${a.status}`);
    const ts = normalizeNowMs(nowMs);
    const tl = normalizeTtlMs(timelockMs === undefined || timelockMs === null ? DEFAULT_ARBITRATION_TIMELOCK_MS : timelockMs, 'timelockMs');
    const resText = String(resolution ?? '').trim().slice(0, 1000);
    if (!resText) throw new LedgerError('BAD_FIELD', 'resolution is required');
    if (!Array.isArray(allocations) || allocations.length > 16) throw new LedgerError('BAD_ALLOCATION', 'allocations must be an array of at most 16 entries');
    const participants = new Set([s.hostPubkey]);
    for (const p of s.players || []) participants.add(p.pubkey);
    for (const m of s.miners || []) participants.add(m.pubkey);
    const seen = new Set();
    const normAlloc = [];
    let total = 0n;
    for (const r of allocations) {
      let pk;
      let amt;
      try { pk = normPubkey(r && r.pubkey); } catch { throw new LedgerError('BAD_ALLOCATION', 'allocation pubkey must be 32-byte hex'); }
      try { amt = toAmount(r && r.amount, 'allocation amount'); } catch { throw new LedgerError('BAD_ALLOCATION', 'allocation amount must be a positive integer'); }
      if (!participants.has(pk)) throw new LedgerError('BAD_ALLOCATION', 'allocation recipient is not a session participant');
      if (amt <= 0n) throw new LedgerError('BAD_ALLOCATION', 'allocation amount must be positive');
      if (seen.has(pk)) throw new LedgerError('BAD_ALLOCATION', 'duplicate allocation recipient');
      seen.add(pk);
      total += amt;
      normAlloc.push({ pubkey: pk, amount: amt.toString() });
    }
    if (total !== s.escrowRemaining) {
      throw new LedgerError('BAD_ALLOCATION', `allocations total ${total} must equal escrowRemaining ${s.escrowRemaining}`);
    }
    normAlloc.sort((x, y) => x.pubkey.localeCompare(y.pubkey));
    if (a.status === 'proposed') {
      const sameAlloc = a.allocations.length === normAlloc.length
        && a.allocations.every((r, i) => r.pubkey === normAlloc[i].pubkey && String(r.amount) === normAlloc[i].amount);
      if (sameAlloc && a.resolution === resText && a.timelockMs === tl) {
        return { ok: true, duplicate: true, arbitration: arbitrationView(a), session: sessionView(s) };
      }
      throw new LedgerError('ARBITRATION_PROPOSED', 'a different arbitration proposal is already pending');
    }
    const finalizeAfterMs = ts + tl;
    const ev = this._commit({
      type: 'arbitration_propose', sessionIdHex: sid,
      allocations: normAlloc, resolution: resText, timelockMs: tl,
      proposedAtMs: ts, finalizeAfterMs,
    });
    return {
      ok: true, duplicate: false, seq: ev.seq,
      arbitration: arbitrationView(s.arbitration), session: sessionView(s),
    };
  }

  finalizeArbitration(sessionId, { nowMs = null } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    const a = s.arbitration;
    if (!a) throw new LedgerError('NO_ARBITRATION', 'no arbitration case for session');
    if (a.status === 'finalized') {
      return {
        ok: true, duplicate: true, arbitration: arbitrationView(a),
        distributedTotal: (a.distributedTotal || 0n).toString(), session: sessionView(s),
      };
    }
    if (a.status !== 'proposed') throw new LedgerError('BAD_STATUS', `arbitration is ${a.status}`);
    const ts = normalizeNowMs(nowMs);
    if (ts < Number(a.finalizeAfterMs || 0)) {
      throw new LedgerError('TIMELOCK_ACTIVE', `arbitration timelock ends at ${a.finalizeAfterMs}`);
    }
    const allocations = a.allocations.map((r) => ({ pubkey: r.pubkey, amount: String(r.amount) }));
    const total = allocations.reduce((acc, r) => acc + BigInt(r.amount), 0n);
    if (total !== s.escrowRemaining) {
      throw new LedgerError('BAD_ALLOCATION', 'arbitration proposal no longer matches escrowRemaining');
    }
    const ev = this._commit({
      type: 'arbitration_finalize', sessionIdHex: sid, allocations,
      distributedTotal: total.toString(), finalizedAtMs: ts,
    });
    return {
      ok: true, duplicate: false, seq: ev.seq,
      arbitration: arbitrationView(s.arbitration), distributedTotal: total.toString(), session: sessionView(s),
    };
  }

  cancelArbitration(sessionId, { reason = 'arbitration_cancelled', nowMs = null } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    const a = s.arbitration;
    if (!a) throw new LedgerError('NO_ARBITRATION', 'no arbitration case for session');
    if (a.status === 'cancelled') {
      return { ok: true, duplicate: true, arbitration: arbitrationView(a), session: sessionView(s) };
    }
    if (a.status === 'finalized') throw new LedgerError('ALREADY_FINALIZED', 'arbitration already finalized');
    if (a.status !== 'open' && a.status !== 'proposed') throw new LedgerError('BAD_STATUS', `arbitration is ${a.status}`);
    const ts = normalizeNowMs(nowMs);
    const cleanReason = cleanText(reason, 'arbitration_cancelled', 200);
    const ev = this._commit({
      type: 'arbitration_cancel', sessionIdHex: sid, reason: cleanReason, cancelledAtMs: ts,
    });
    return {
      ok: true, duplicate: false, seq: ev.seq,
      arbitration: arbitrationView(s.arbitration), session: sessionView(s),
    };
  }

  getArbitration(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) return null;
    return arbitrationView(s.arbitration);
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
  settleSession(sessionId, { endBlock, rewards, headers = [] }) {
    const sid = typeof sessionId === 'string' ? sessionId.toLowerCase() : bytesToHex(sessionId);
    const s = this.sessions.get(sid);
    if (!s) throw new LedgerError('NO_SESSION', 'unknown session');
    const raw = endBlock instanceof Uint8Array ? endBlock : null;
    const decoded = raw
      ? decodeEndBlock(raw)
      : (endBlock && endBlock.preimage && Array.isArray(endBlock.minerSigs) ? endBlock : decodeEndBlock(endBlock));
    const endBytes = raw || encodeEndBlock({
      version: decoded.version, sessionId: decoded.sessionId, lastEpoch: decoded.lastEpoch,
      lastBlockHash: decoded.lastBlockHash, rewardsRoot: decoded.rewardsRoot,
      totalFee: decoded.totalFee, result: decoded.result, minerSigs: decoded.minerSigs,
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
    const root = computeRewardsRoot(rewardList.map((r) => ({ minerId: Number(r.minerId), epochs: Number(r.epochs || 0), amount: amountStr(r.amount || 0) })));
    if (!bytesEqual(root, decoded.rewardsRoot)) throw new LedgerError('REWARDS_ROOT_MISMATCH', 'rewards_root does not match payout list');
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
      totalFee: amountStr(totalFee), totalReward: amountStr(totalReward), credits,
      endBlockHash: incomingHash, endBlockPreimage: bytesToHex(decoded.preimage),
      headerCount: headerList.length,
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