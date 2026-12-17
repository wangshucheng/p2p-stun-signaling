/**
 * Node-only ledger adapter for RoomChainSession dev chains.
 *
 * RoomChainSession derives a deterministic 16-byte session id, two player keys/fee
 * records and a 4-miner genesis from public room info. This adapter adopts that
 * pre-allocated session id in LedgerService, funds demo accounts when requested,
 * activates the ledger session with the exact genesis binding, and later settles
 * the bridge's JSON-safe EndBlock settlement payload.
 *
 * SECURITY NOTE: demo/reference glue only. Room keys are publicly derivable, so the
 * resulting ledger session must never custody real funds.
 */
import { decodeSettlementPayload } from './duel-match.js';

export const ROOM_FEE_CREATE = 10n;
export const ROOM_FEE_JOIN = 5n;

function requireReadyDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || !descriptor.ready) {
    throw new Error('ready room chain descriptor is required');
  }
}

function ensureAccount(ledger, pubkey, options, label) {
  const existing = ledger.getAccount(pubkey);
  if (existing) return existing;
  return ledger.createAccount(pubkey, options);
}

/**
 * Activate a LedgerService session matching a ready room chain descriptor.
 * Creates missing demo accounts (player 0 host, player 1, four miners) with the
 * supplied balances, adopts the descriptor's sessionId, then activates it with
 * the descriptor's signed fee records, miners, params and genesis roots.
 */
export function activateRoomLedgerSession(ledger, descriptor, {
  rewardBudget = null,
  hostBalance = null,
  player1Balance = null,
  minerBalance = 0n,
  rulesHash = null,
  escrowRef = null,
  nowMs = undefined,
} = {}) {
  requireReadyDescriptor(descriptor);
  if (!ledger || typeof ledger.requestSession !== 'function' || typeof ledger.activateSession !== 'function') {
    throw new TypeError('ledger service is required');
  }
  const perEpoch = BigInt(descriptor.params.rewardPerEpoch);
  const budget = rewardBudget === null ? perEpoch * 120n : BigInt(rewardBudget);
  const hostFunds = hostBalance === null ? budget + ROOM_FEE_CREATE : BigInt(hostBalance);
  const p1Funds = player1Balance === null ? ROOM_FEE_JOIN : BigInt(player1Balance);

  const player0 = descriptor.keyPairForPlayer(0).publicKey;
  const player1 = descriptor.keyPairForPlayer(1).publicKey;
  ensureAccount(ledger, player0, { balance: hostFunds }, 'host');
  ensureAccount(ledger, player1, { balance: p1Funds }, 'player1');
  for (const m of descriptor.genesis.miners) {
    ensureAccount(ledger, m.pubkey, { balance: BigInt(minerBalance) }, `miner-${m.id}`);
  }

  ledger.requestSession({
    hostPubkey: player0,
    rulesHash: rulesHash === null ? descriptor.rulesHash : rulesHash,
    rewardBudget: budget,
    feeCreate: ROOM_FEE_CREATE,
    feeJoin: ROOM_FEE_JOIN,
    escrowRef: escrowRef === null ? descriptor.escrowRef : escrowRef,
    sessionId: descriptor.sessionIdHex,
    nowMs,
  });

  const session = ledger.activateSession(descriptor.sessionIdHex, {
    players: [0, 1].map((i) => ({
      playerId: i,
      pubkey: descriptor.keyPairForPlayer(i).publicKey,
      feeRecord: descriptor.genesis.players[i].feeRecord,
    })),
    miners: descriptor.genesis.miners.map((m) => ({ id: m.id, pubkey: m.pubkey })),
    params: { ...descriptor.params, rewardPerEpoch: Number(descriptor.params.rewardPerEpoch) },
    genesisHash: descriptor.genesisHashHex,
    initialStateRoot: descriptor.initialStateRootHex,
    nowMs,
  });
  return session;
}

/**
 * Settle a ledger session from the bridge's JSON-safe settlement payload. Rejects
 * payloads bound to another session and returns LedgerService's idempotent result.
 */
export function settleRoomLedgerSession(ledger, descriptor, settlementPayload) {
  requireReadyDescriptor(descriptor);
  if (!ledger || typeof ledger.settleSession !== 'function') {
    throw new TypeError('ledger service is required');
  }
  const decoded = decodeSettlementPayload(settlementPayload);
  if (decoded.sessionIdHex !== descriptor.sessionIdHex) {
    throw new Error('settlement payload belongs to another room session');
  }
  return ledger.settleSession(descriptor.sessionIdHex, {
    endBlock: decoded.endBlock,
    rewards: decoded.rewards,
    headers: decoded.headers,
  });
}