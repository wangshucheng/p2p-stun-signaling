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

// ---------------------------------------------------------------------------
// Loopback fetch with bounded connect-phase retry (test-only)
// ---------------------------------------------------------------------------
//
// `fetch` rejects with a bare `TypeError: fetch failed` when the socket layer
// fails before any HTTP response exists, with the real reason hidden on
// `.cause`. On a machine running the whole suite in parallel that can happen
// against a listener that has already printed its startup banner (loopback
// backlog pressure, a kept-alive socket the peer just closed, Windows TCP
// hiccups). None of those say anything about the server logic under test, and
// `node:test` only prints "fetch failed", which is why these failures looked
// mysterious. Retry a bounded number of times — and only transport errors:
// any HTTP response, including 5xx, is returned as-is and never retried.

const TRANSIENT_CONNECT_CODES = new Set([
  'ECONNREFUSED',            // listener not accepting yet / backlog full
  'ECONNRESET',              // socket reset before a response was read
  'EPIPE',                   // wrote to a socket the peer had already closed
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_CLOSED',          // fetch discarded a kept-alive socket the peer closed
  'UND_ERR_SOCKET',          // "other side closed" on a pooled connection
]);

function isFetchTypeError(err) {
  return Boolean(err) && err.name === 'TypeError' && /fetch failed/i.test(String(err.message));
}

/** Every `code` reachable through `cause` / AggregateError `errors` (depth <= 5). */
export function errorCodeChain(err) {
  const codes = [];
  const seen = new Set();
  const walk = (e, depth) => {
    if (!e || typeof e !== 'object' || depth > 5 || seen.has(e)) return;
    seen.add(e);
    if (typeof e.code === 'string' && e.code && !codes.includes(e.code)) codes.push(e.code);
    if (e.cause) walk(e.cause, depth + 1);
    if (Array.isArray(e.errors)) for (const sub of e.errors) walk(sub, depth + 1);
  };
  walk(err, 0);
  return codes;
}

/** True only for undici's `TypeError: fetch failed` whose cause chain is a connect-phase error. */
export function isTransientConnectError(err) {
  if (!isFetchTypeError(err)) return false;
  return errorCodeChain(err).some((code) => TRANSIENT_CONNECT_CODES.has(code));
}

/**
 * `fetch`, retried only on connect-phase transport failures.
 * `delayMs: 0` keeps the retry on the microtask queue, which is what callers
 * driving a manual tick loop (Raft `cluster.run`) need: a `setTimeout` there
 * would never fire before the loop gives up.
 */
export async function fetchWithRetry(url, init = undefined, { retries = 3, delayMs = 20, fetchImpl = fetch, onRetry = null } = {}) {
  let lastErr = null;
  let attempts = 0;
  for (let i = 0; i <= retries; i += 1) {
    attempts = i + 1;
    try {
      return await fetchImpl(url, init);
    } catch (err) {
      lastErr = err;
      if (i === retries || !isTransientConnectError(err)) break;
      if (onRetry) onRetry(attempts, err);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  if (!isFetchTypeError(lastErr)) throw lastErr;
  // Breadcrumb for the next failure: attempts + socket codes, keeping the
  // original as `cause` so nothing is lost.
  const codes = errorCodeChain(lastErr);
  const wrapped = new Error(`fetch ${url} failed after ${attempts} attempt(s)${codes.length ? ` [${codes.join(', ')}]` : ''}`);
  wrapped.code = codes[0] || lastErr.code || null;
  wrapped.cause = lastErr;
  throw wrapped;
}