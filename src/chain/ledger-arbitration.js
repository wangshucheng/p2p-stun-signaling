/**
 * FrozenAudit arbitration state machine for LedgerService, split out of ledger.js.
 *
 * LedgerArbitrationMixin methods run with `this` bound to a LedgerService instance and only
 * touch this.sessions / this.accounts / this._commit(), so the core ledger keeps accounts,
 * escrow and settlement while this module owns the arbitration lifecycle (open -> proposed ->
 * finalized, with cancel + reopen). _applyArbitrationEvent replays the four arbitration_* WAL
 * events and is invoked from LedgerService._applyEvent().
 */
import { bytesToHex } from './bytes.js';
import { END_RESULT } from './protocol.js';
import {
  DEFAULT_ARBITRATION_TIMELOCK_MS, LedgerError, normalizeNowMs, normalizeTtlMs,
  normPubkey, toAmount, cleanText, arbitrationView, sessionView,
} from './ledger-common.js';

export class LedgerArbitrationMixin {
  /** WAL replay for arbitration_* events; returns false for any other event type. */
  _applyArbitrationEvent(ev) {
    switch (ev.type) {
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
      default:
        return false;
    }
    return true;
  }

  /**
   * FrozenAudit (EndBlock result=1) arbitration operational state machine.
   * Only a settled FrozenAudit session is eligible; one case per session, re-openable after a
   * cancellation but terminal once finalized. Freeze settlement pays no miner rewards upfront,
   * so the full rewardBudget (`escrowRemaining`, with already-collected fees final) is locked here:
   * a proposal must allocate exactly `escrowRemaining` to session participants (host/player1/4 miners)
   * and waits for its timelock before finalization can pay out. Open -> proposed -> finalized;
   * open/proposed -> cancelled -> open (new attempt).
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
    const participants = s.kind === 'party'
      // Party: player principal + platform fee are settled before a freeze; frozen escrow (the
      // miner reward budget) may only go to the miner committee and the treasury funder.
      ? new Set([...(s.miners || []).map((m) => m.pubkey), s.funderPubkey].filter(Boolean))
      : new Set([s.hostPubkey]);
    if (s.kind !== 'party') {
      for (const p of s.players || []) participants.add(p.pubkey);
      for (const m of s.miners || []) participants.add(m.pubkey);
    }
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
}
