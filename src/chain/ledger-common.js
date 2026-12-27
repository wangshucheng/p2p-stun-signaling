/**
 * Shared LedgerService primitives: error type, timestamp/amount/pubkey normalizers and the
 * JSON-safe views for accounts-agnostic entities (arbitration case + session). Extracted from
 * ledger.js so the arbitration mixin (ledger-arbitration.js) and LedgerService share one copy
 * without a circular import. No I/O, no state.
 */
import { bytesToHex, hexToBytes } from './bytes.js';

export const DEFAULT_PENDING_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_ACTIVE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_ARBITRATION_TIMELOCK_MS = 60 * 60 * 1000;

export class LedgerError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

export function normalizeNowMs(v) {
  if (v === undefined || v === null) return Date.now();
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new LedgerError('BAD_FIELD', 'nowMs must be a non-negative finite number');
  return Math.floor(n);
}

export function normalizeTtlMs(v, name) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new LedgerError('BAD_FIELD', `${name} must be a non-negative finite number`);
  return Math.floor(n);
}

export function normPubkey(pubkey) {
  if (pubkey instanceof Uint8Array) {
    if (pubkey.length !== 32) throw new LedgerError('BAD_PUBKEY', 'pubkey must be 32 bytes');
    return bytesToHex(pubkey);
  }
  const s = String(pubkey || '').toLowerCase().replace(/^0x/, '');
  if (s.length !== 64 || !/^[0-9a-f]+$/.test(s)) throw new LedgerError('BAD_PUBKEY', 'pubkey must be 32-byte hex');
  return s;
}

export function toBytes32(v, name) {
  if (v instanceof Uint8Array) {
    if (v.length !== 32) throw new LedgerError('BAD_FIELD', `${name} must be 32 bytes`);
    return v.slice();
  }
  const b = hexToBytes(String(v || ''));
  if (b.length !== 32) throw new LedgerError('BAD_FIELD', `${name} must be 32-byte hex`);
  return b;
}

export function toAmount(v, name = 'amount') {
  let n;
  try { n = BigInt(v); } catch { throw new LedgerError('BAD_AMOUNT', `${name} is not a valid integer`); }
  if (n < 0n) throw new LedgerError('BAD_AMOUNT', `${name} must be non-negative`);
  return n;
}

export function amountStr(v) {
  return BigInt(v).toString();
}

export function cloneAccount(a) {
  return { pubkey: a.pubkey, balance: a.balance, staked: a.staked, reputation: a.reputation };
}

export function arbitrationView(a) {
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

export function cleanText(v, fallback, maxLen) {
  return String(v ?? fallback).trim().slice(0, maxLen) || fallback;
}

export function sessionView(s) {
  return {
    sessionId: s.sessionId,
    sessionIdHex: bytesToHex(s.sessionId),
    status: s.status,
    hostPubkey: s.hostPubkey,
    rulesHash: bytesToHex(s.rulesHash),
    escrowRef: s.escrowRef,
    rewardBudget: s.rewardBudget.toString(),
    escrowRemaining: s.escrowRemaining.toString(),
    hostRefund: (s.hostRefund || 0n).toString(),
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
    settledAtMs: s.settledAtMs ?? null,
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
    kind: s.kind || 'duel',
    funderPubkey: s.funderPubkey || s.hostPubkey,
    stakePerPlayer: String(s.stakePerPlayer ?? 0n),
    playerPool: String(s.playerPool ?? 0n),
    playerPoolInitial: String(s.playerPoolInitial ?? 0n),
    seatPubkeys: s.seatPubkeys || [],
    seatIsBot: s.seatIsBot || [],
    seatCount: s.seatCount || 2,
    outcomeCommit: !!s.outcomeCommit,
    expectedFeeNonces: s.expectedFeeNonces || [],
    parentSessionId: s.parentSessionId || null,
    continuedToSessionId: s.continuedToSessionId || null,
    winnerSeat: s.winnerSeat ?? null,
    poolPayouts: s.poolPayouts || [],
    rootActivatedAtMs: s.rootActivatedAtMs ?? null,
    rootMatchId: s.rootMatchId || ('chain-' + s.sessionIdHex),
    roomId: s.meta && s.meta.roomId ? s.meta.roomId : null,
    minerSlots: s.meta ? s.meta.minerSlots : null,
    feeRecordBytesList: s.feeRecordBytesList || [],
    meta: s.meta || null,
  };
}
