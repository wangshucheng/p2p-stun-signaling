/**
 * Miner-observation audit helpers (§14.2 / §15 / §16).
 *
 * Miners record signed-input violations locally (invalid hand proof, malformed payload,
 * missing/invalid reveal, ...) and flag a player after 5 consecutive violating epochs.
 * This module aggregates those observations across miners and reports them to the ledger
 * as non-monetary marks ("player cheating | no token fine, ledger mark, forfeit/audit").
 * Evidence reporting is idempotent and never moves funds.
 */

export const PLAYER_AUDIT_STREAK = 5;

/** Aggregate per-(player, epoch, kind) violations observed by any miner. */
export function collectPlayerViolations(nodes) {
  const byKey = new Map();
  for (const node of nodes || []) {
    for (const v of node.violations || []) {
      if (!v || (v.playerId !== 0 && v.playerId !== 1)) continue;
      const key = `${v.playerId}:${v.epoch}:${v.kind}`;
      let agg = byKey.get(key);
      if (!agg) {
        agg = { playerId: v.playerId, epoch: v.epoch, kind: v.kind, reasons: [], miners: [], observations: 0 };
        byKey.set(key, agg);
      }
      agg.observations += 1;
      if (node.id !== undefined && !agg.miners.includes(node.id)) agg.miners.push(node.id);
      if (v.reason && !agg.reasons.includes(v.reason)) agg.reasons.push(v.reason);
    }
  }
  return [...byKey.values()]
    .sort((a, b) => a.epoch - b.epoch || a.playerId - b.playerId || String(a.kind).localeCompare(String(b.kind)))
    .map((agg) => ({ ...agg, miners: agg.miners.slice().sort((a, b) => Number(a) - Number(b)) }));
}

/** Aggregate `player_audit_triggered` faults (5 consecutive violating epochs) across miners. */
export function collectPlayerAudits(nodes) {
  const byKey = new Map();
  for (const node of nodes || []) {
    for (const f of node.faults || []) {
      if (!f || f.kind !== 'player_audit_triggered') continue;
      const key = `${f.playerId}:${f.epoch}`;
      let agg = byKey.get(key);
      if (!agg) {
        agg = { playerId: f.playerId, epoch: f.epoch, streak: f.streak || PLAYER_AUDIT_STREAK, miners: [] };
        byKey.set(key, agg);
      }
      agg.streak = Math.max(agg.streak, f.streak || PLAYER_AUDIT_STREAK);
      if (node.id !== undefined && !agg.miners.includes(node.id)) agg.miners.push(node.id);
    }
  }
  return [...byKey.values()]
    .sort((a, b) => a.epoch - b.epoch || a.playerId - b.playerId)
    .map((agg) => ({ ...agg, miners: agg.miners.slice().sort((a, b) => Number(a) - Number(b)) }));
}

/**
 * Report aggregated miner violations to a LedgerService-like object.
 * `audit_required` entries are optional extra marks when the 5-epoch audit threshold trips.
 * Returns counts plus raw LedgerService results; idempotent on repeat calls.
 */
export function reportViolationsToLedger(ledger, sessionId, nodes, { includeAudits = true } = {}) {
  const violations = collectPlayerViolations(nodes);
  const results = [];
  let reported = 0;
  let duplicates = 0;
  for (const v of violations) {
    const res = ledger.markPlayerViolation(sessionId, {
      playerId: v.playerId,
      kind: v.kind,
      epoch: v.epoch,
      evidence: { reasons: v.reasons, miners: v.miners, observations: v.observations },
    });
    if (res.duplicate) duplicates += 1; else reported += 1;
    results.push(res);
  }
  const auditResults = [];
  if (includeAudits) {
    for (const a of collectPlayerAudits(nodes)) {
      const res = ledger.markPlayerViolation(sessionId, {
        playerId: a.playerId,
        kind: 'audit_required',
        epoch: a.epoch,
        evidence: { streak: a.streak, miners: a.miners },
      });
      if (res.duplicate) duplicates += 1; else reported += 1;
      auditResults.push(res);
    }
  }
  return {
    violations,
    audits: includeAudits ? collectPlayerAudits(nodes) : [],
    reported,
    duplicates,
    results,
    auditResults,
  };
}