import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, hexToBytes, utf8 } from '../src/chain/bytes.js';
import { verifyBytes } from '../src/chain/keys.js';
import { DEFAULT_CHAIN_PARAMS } from '../src/chain/params.js';
import { createSimulation, deterministicKey, planEpochPayloads } from '../src/chain/simulation.js';
import { aggregateRewards, PHASE } from '../src/chain/consensus.js';
import { LedgerService } from '../src/chain/ledger.js';

export const TEST_SESSION = '00112233445566778899aabbccddeeff';

export function baseParams(overrides = {}) {
  return {
    ...DEFAULT_CHAIN_PARAMS,
    k: 4, wcMs: 10, wrMs: 10, maxView: 2, rewardPerEpoch: 100,
    proposeTimeoutMs: 80, voteTimeoutMs: 80, heartbeatTimeoutMs: 400,
    commitReveal: true, turnBased: false,
    ...overrides,
  };
}

export function makeSim({ params: paramOverrides = {}, ...overrides } = {}) {
  const sim = createSimulation({
    sessionId: TEST_SESSION,
    seed: 'deterministic',
    dealSeed: 'deterministic',
    ...overrides,
    params: baseParams(paramOverrides),
  });
  return sim;
}

export function nonceFor(epoch, playerId, label = 'n') {
  return blake3(utf8(`${label}:${epoch}:${playerId}`)).slice(0, 16);
}

/** Submit valid commits+reveals for `payloads` in the current epoch and close both windows. */
export function submitEpochZeroLatency(sim, payloads, { nonces = null, epoch = null, advanceVotes = 0 } = {}) {
  const e = epoch === null ? sim.nodes[0].epoch : epoch;
  const ns = nonces || [nonceFor(e, 0), nonceFor(e, 1)];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(e, pid, payloads[pid], ns[pid]);
  sim.advanceTo(sim.net.now + sim.params.wcMs + 1);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(e, pid, payloads[pid], ns[pid]);
  sim.advanceTo(sim.net.now + sim.params.wrMs + 1);
  if (advanceVotes > 0) sim.advanceTo(sim.net.now + advanceVotes);
  return { epoch: e, nonces: ns };
}

/** Run one full epoch using the cooperative planner; returns the plan and updates shadow state. */
export function runEpochPlanned(sim, shadowState, options = {}) {
  const epoch = sim.nodes[0].epoch;
  const plan = planEpochPayloads(shadowState, sim.params.k, sim.leafOpenings);
  submitEpochZeroLatency(sim, plan.payloads, { epoch, ...options });
  return { plan, state: plan.nextState, payloads: plan.payloads };
}

/** Start the simulation and play the duel to completion (zero-latency). Returns EndBlock artifacts. */
export function finishPlannedGame(sim, { startNow = 0, maxEpochs = 80, start = true, shadowState = undefined } = {}) {
  if (start) sim.start(startNow);
  let shadow = shadowState || sim.initialState;
  let epochs = 0;
  let waitSteps = 0;
  while (!sim.nodes[0].finished && epochs < maxEpochs) {
    const node0 = sim.nodes[0];
    if (node0.phase === PHASE.FrozenAudit) throw new Error('unexpected FrozenAudit');
    if (sim.nodes.some((n) => n.epoch !== node0.epoch || n.phase !== PHASE.CommitWindow)) {
      waitSteps += 1;
      if (waitSteps > 500) throw new Error(`nodes out of sync at epoch ${node0.epoch}`);
      sim.advanceTo(sim.net.now + 1);
      continue;
    }
    waitSteps = 0;
    const out = runEpochPlanned(sim, shadow);
    shadow = out.state;
    epochs += 1;
  }
  let guard = 0;
  while (!sim.nodes.every((n) => n.finished) && guard < 40) {
    sim.advanceTo(sim.net.now + 20);
    guard += 1;
  }
  const node = sim.nodes[0];
  if (!node.finished) throw new Error('game did not reach EndBlock finish');
  return {
    epochs,
    shadowState: shadow,
    headers: node.chain.map((b) => b.headerBytes),
    blocks: node.chain,
    rewards: aggregateRewards(node.rewards),
    endBlock: node.endBlockFinal,
    endBlockDecoded: node.endBlockFinalDecoded,
    node,
  };
}

export function makeLedgerBackedGame({
  params = baseParams(), rewardBudget = 5000n, feeCreate = 10n, feeJoin = 5n,
  sessionId = null, seed = 'deterministic', dealSeed = 'deterministic', escrowRef = 'escrow-test',
  extraSimOptions = {}, walPath = null, ledger = null, createdAtMs = null, activatedAtMs = null,
} = {}) {
  const rulesHash = blake3(utf8('pummel-chain.rules.duel.v1'));
  ledger = ledger || new LedgerService({ walPath });
  const p0 = deterministicKey('player', 'p0');
  const p1 = deterministicKey('player', 'p1');
  ledger.createAccount(p0.publicKey, { balance: 6000n });
  ledger.createAccount(p1.publicKey, { balance: 100n });
  const minerKeys = [0, 1, 2, 3].map((i) => deterministicKey('miner', String(i)));
  for (const kp of minerKeys) ledger.createAccount(kp.publicKey, { balance: 50n, staked: 100n, reputation: 50 });

  const requested = ledger.requestSession({ hostPubkey: p0.publicKey, rulesHash, rewardBudget, feeCreate, feeJoin, escrowRef, nowMs: createdAtMs });
  if (sessionId && sessionId !== requested.sessionId) {
    throw new Error('sessionId is issued by the ledger; custom sessionId cannot be forced in this helper');
  }
  sessionId = requested.sessionIdHex;

  const sim = createSimulation({
    sessionId,
    seed, dealSeed, params, feeCreate, feeJoin, escrowRef,
    playerKeys: [p0, p1], minerKeys, rulesHash,
    ...extraSimOptions,
  });

  ledger.activateSession(sessionId, {
    players: [
      { playerId: 0, pubkey: sim.players[0].publicKey, feeRecord: sim.feeRecords[0] },
      { playerId: 1, pubkey: sim.players[1].publicKey, feeRecord: sim.feeRecords[1] },
    ],
    miners: sim.miners.map((m) => ({ id: m.id, pubkey: m.publicKey })),
    params: { ...sim.params, rewardPerEpoch: Number(sim.params.rewardPerEpoch) },
    genesisHash: sim.genesisHash,
    initialStateRoot: sim.initialStateRoot,
    nowMs: activatedAtMs,
  });
  return { ledger, p0, p1, minerKeys, sim, sessionId, rulesHash, feeCreate, feeJoin, rewardBudget, escrowRef };
}

export function settleGame(game) {
  const sim = game.sim;
  const fin = finishPlannedGame(sim);
  const settlement = game.ledger.settleSession(game.sessionId, {
    endBlock: fin.endBlock, rewards: fin.rewards, headers: fin.headers,
  });
  return { ...fin, settlement };
}

export { bytesToHex, hexToBytes, verifyBytes };