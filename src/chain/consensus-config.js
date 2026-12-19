/**
 * Browser-safe consensus constants and pure helpers shared by the BFT miner state machine
 * and its extracted sync mixin. Kept dependency-light so both can be served to browsers.
 */
import { bytesEqual } from './protocol.js';
import { executeDuelEpoch } from './core.js';

export const QUORUM = 3;
export const MINER_COUNT = 4;

export const PHASE = {
  Init: 0,
  Genesis: 1,
  CommitWindow: 2,
  RevealWindow: 3,
  Propose: 4,
  AwaitHeader: 5,
  VoteCollect: 6,
  FrozenAudit: 7,
  EndSettlement: 8,
  Done: 9,
};

export const PHASE_NAME = Object.fromEntries(Object.entries(PHASE).map(([k, v]) => [v, k]));

export const DEFAULT_SYNC_PAGE_SIZE = 16;
export const DEFAULT_SYNC_MAX_RETRIES = 3;
export const DEFAULT_SYNC_RETRY_MS = 100;
export const DEFAULT_SYNC_MAX_PAGES = 256;

export const defaultEngine = {
  execute(baseState, { epoch, k, playerPayloads }) {
    const res = executeDuelEpoch(baseState, { k, playerPayloads, epoch });
    return {
      state: res.state,
      stateRoot: res.stateRoot,
      finished: res.finished,
      resultCode: res.resultCode,
      winner: res.winner,
      results: res.results,
      inputErrors: res.inputErrors,
    };
  },
};

export function aggregateRewards(rewards) {
  const byMiner = new Map();
  for (const r of rewards) {
    const prev = byMiner.get(r.minerId) || { minerId: r.minerId, epochs: 0, amount: 0n };
    prev.epochs += 1;
    prev.amount += BigInt(r.amount);
    byMiner.set(r.minerId, prev);
  }
  return [...byMiner.values()].sort((a, b) => a.minerId - b.minerId);
}

/**
 * Classify a divergence for the phase-2 "observe only" audits:
 * - network: missing messages / partial reveal sets caused different inputs
 * - determinism_bug: same inputs and roots, different execution result
 * - cheat: invalid signature or header roots that cannot derive from the signed tx set
 */
export function classifyDivergence({
  missingMessages = false, headerValidSignature = true, headerRootsMatchLocal = true,
  expectedStateRoot, actualStateRoot,
} = {}) {
  if (!headerValidSignature) return 'cheat';
  if (missingMessages) return 'network';
  if (!headerRootsMatchLocal) return 'cheat';
  if (expectedStateRoot && actualStateRoot && !bytesEqual(expectedStateRoot, actualStateRoot)) return 'determinism_bug';
  return null;
}