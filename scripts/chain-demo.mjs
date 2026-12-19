#!/usr/bin/env node
/**
 * End-to-end lockstep chain demo: ledger session -> hybrid miner selection -> genesis ->
 * full PoA+BFT duel until EndBlock -> ledger settlement -> replay verification.
 *
 * Usage: node scripts/chain-demo.mjs [--out examples/chain-demo-replay.json] [--quiet]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, utf8 } from '../src/chain/bytes.js';
import { verifyBytes } from '../src/chain/keys.js';
import { LedgerService } from '../src/chain/ledger.js';
import { selectMiners } from '../src/chain/miner-select.js';
import { createSimulation, deterministicKey, planEpochPayloads } from '../src/chain/simulation.js';
import { DEFAULT_CHAIN_PARAMS } from '../src/chain/params.js';
import { aggregateRewards, PHASE } from '../src/chain/consensus.js';
import { duelStateRoot } from '../src/chain/core.js';
import { ChainClient } from '../src/chain/client.js';
import { buildChainReplay, replayChain, parseChainReplay } from '../src/chain/replay.js';
import { reportViolationsToLedger } from '../src/chain/audit.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function runChainDemo({
  epochCap = 80, sessionId = null, seed = 'deterministic', dealSeed = 'deterministic',
  rewardBudget = 5000n, feeCreate = 10n, feeJoin = 5n, rewardPerEpoch = 100,
} = {}) {
  const rulesHash = blake3(utf8('pummel-chain.rules.duel.v1'));
  const ledger = new LedgerService();

  const p0 = deterministicKey('player', 'p0');
  const p1 = deterministicKey('player', 'p1');
  ledger.createAccount(p0.publicKey, { balance: 6000n });
  ledger.createAccount(p1.publicKey, { balance: 100n });

  // Candidate miner pool (8 entities) with stake, payment account and ASN.
  const pool = [];
  for (let i = 0; i < 8; i += 1) {
    const kp = deterministicKey('miner-pool', String(i));
    pool.push({
      minerId: i, keyPair: kp, pubkey: kp.publicKey, pubkeyHex: kp.publicKeyHex,
      paymentAccount: `acct-miner-${i}`, asn: `AS-645${10 + i}`, stake: 100n, reputation: 50 + i * 5,
    });
    ledger.createAccount(kp.publicKey, { balance: 50n, staked: 100n, reputation: 50 + i * 5 });
  }

  const selection = selectMiners({
    players: [
      { id: 0, pubkey: p0.publicKey, paymentAccount: 'acct-p0', nonce: blake3(utf8('demo:nonce:p0')), nomination: 1 },
      { id: 1, pubkey: p1.publicKey, paymentAccount: 'acct-p1', nonce: blake3(utf8('demo:nonce:p1')), nomination: 5 },
    ],
    pool, systemEntropy: blake3(utf8('demo:system-entropy')), history: [], minStake: 50n, maxConsecutive: 3,
  });
  if (!selection.ok) throw new Error(`miner selection failed: ${selection.error}`);
  const poolByPubkey = new Map(pool.map((m) => [m.pubkeyHex, m.keyPair]));
  const selectedKeys = selection.miners.map((m) => poolByPubkey.get(bytesToHex(m.pubkey)));

  // Ledger issues session_id first; fee records and genesis bind to it.
  const ledgerSession = ledger.requestSession({
    hostPubkey: p0.publicKey, rulesHash, rewardBudget, feeCreate, feeJoin, escrowRef: 'escrow-demo',
  });

  const params = {
    ...DEFAULT_CHAIN_PARAMS,
    k: 4, wcMs: 10, wrMs: 10, maxView: 2, rewardPerEpoch,
    proposeTimeoutMs: 80, voteTimeoutMs: 80, heartbeatTimeoutMs: 400,
    commitReveal: true, turnBased: false,
  };
  const sim = createSimulation({
    sessionId: ledgerSession.sessionId,
    seed, dealSeed, params, feeCreate, feeJoin, escrowRef: 'escrow-demo',
    minerKeys: selectedKeys, playerKeys: [p0, p1], rulesHash,
  });

  ledger.activateSession(ledgerSession.sessionId, {
    players: [
      { playerId: 0, pubkey: sim.players[0].publicKey, feeRecord: sim.feeRecords[0] },
      { playerId: 1, pubkey: sim.players[1].publicKey, feeRecord: sim.feeRecords[1] },
    ],
    miners: sim.miners.map((m) => ({ id: m.id, pubkey: m.publicKey })),
    params: { ...sim.params, rewardPerEpoch: Number(sim.params.rewardPerEpoch) },
    genesisHash: sim.genesisHash,
    initialStateRoot: sim.initialStateRoot,
  });

  const nodes = sim.nodes;
  const k = sim.params.k;
  const wc = sim.params.wcMs;
  const wr = sim.params.wrMs;
  sim.start(0);

  // Player-side client receives confirmed blocks as they are produced.
  const client = new ChainClient({ genesis: sim.genesis, verify: verifyBytes, minerPubKeys: Object.fromEntries(sim.miners.map((m) => [m.id, m.publicKey])) });
  const blockLog = [];
  for (const node of nodes) {
    node.onBlock = (block) => {
      if (node.id === 0) blockLog.push(block);
    };
  }

  let shadowState = sim.initialState;
  let shadowRoot = bytesToHex(sim.initialStateRoot);
  let epochsRun = 0;
  let clientMismatches = 0;
  let waitSteps = 0;
  while (!nodes[0].finished && epochsRun < epochCap) {
    const E = nodes[0].epoch;
    if (nodes.some((n) => n.finished)) break;
    if (nodes.some((n) => n.phase === PHASE.FrozenAudit)) {
      throw new Error(`miner ${nodes.find((n) => n.phase === PHASE.FrozenAudit).id} entered FrozenAudit at epoch ${E}`);
    }
    if (nodes.some((n) => n.epoch !== E || n.phase !== PHASE.CommitWindow)) {
      waitSteps += 1;
      if (waitSteps > 200) throw new Error(`miners did not synchronize at epoch ${E}`);
      sim.advanceTo(sim.net.now + 1);
      continue;
    }
    waitSteps = 0;
    const plan = planEpochPayloads(shadowState, k, sim.leafOpenings);
    shadowState = plan.nextState;
    shadowRoot = bytesToHex(duelStateRoot(shadowState));
    const nonces = [0, 1].map((pid) => blake3(utf8(`demo:nonce:${E}:${pid}`)).slice(0, 16));
    for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(E, pid, plan.payloads[pid], nonces[pid]);
    sim.advanceTo(sim.net.now + wc + 1);
    for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(E, pid, plan.payloads[pid], nonces[pid]);
    sim.advanceTo(sim.net.now + wr + 1);
    epochsRun += 1;
  }
  // Let EndBlock partial signatures gossip until every miner has ≥3 signatures.
  let guard = 0;
  while (!nodes.every((n) => n.finished) && guard < 30) {
    sim.advanceTo(sim.net.now + 40);
    guard += 1;
  }
  if (!nodes[0].finished) throw new Error(`duel did not finish within ${epochCap} epochs`);

  // Apply confirmed blocks to the player client.
  for (const block of blockLog) {
    const res = client.applyConfirmedBlock({
      epoch: block.epoch, view: block.view, headerBytes: block.headerBytes,
      payloads: block.payloads, commits: block.commits,
    });
    if (!res.ok) clientMismatches += 1;
  }

  const tip = nodes[0];
  const headers = tip.chain.map((b) => b.headerBytes);
  const rewards = aggregateRewards(tip.rewards);
  if (!tip.endBlockFinal) throw new Error('EndBlock missing');
  // Miners report any locally observed player violations to the ledger (marks only, no fines;
  // idempotent across the 4 miners' observations). A clean game reports zero entries.
  const violationReport = reportViolationsToLedger(ledger, ledgerSession.sessionId, nodes);
  const settlement = ledger.settleSession(ledgerSession.sessionId, {
    endBlock: tip.endBlockFinal, rewards, headers,
  });
  // Idempotency check: replaying the same EndBlock must not double-pay.
  const duplicate = ledger.settleSession(ledgerSession.sessionId, {
    endBlock: tip.endBlockFinal, rewards, headers,
  });

  const replay = buildChainReplay({
    genesisBytes: sim.genesisBytes,
    blocks: tip.chain.map((b) => ({
      epoch: b.epoch, view: b.view, headerBytes: b.headerBytes, payloads: b.payloads, commits: b.commits,
    })),
    endBlock: tip.endBlockFinal,
  });
  const replayCheck = replayChain(parseChainReplay(JSON.stringify(replay)).replay, { verify: verifyBytes });

  const finalSession = ledger.getSession(ledgerSession.sessionId);
  return {
    demo: 'pummel-chain lockstep v2',
    sessionId: sim.sessionIdHex,
    seedHex: selection.seedHex,
    selectedMiners: selection.miners.map((m) => ({ seat: m.id, minerId: m.minerId, via: m.via, pubkey: hexShort(bytesToHex(m.pubkey)) })),
    epochsRun,
    blockCount: tip.chain.length,
    k,
    wcMs: wc,
    wrMs: wr,
    finalStateRoot: bytesToHex(tip.tipStateRoot),
    shadowStateRootMatched: bytesToHex(duelStateRoot(tip.coreState)) === shadowRoot,
    winner: tip.finalResult ? tip.finalResult.winner : null,
    resultCode: tip.finalResult ? tip.finalResult.resultCode : null,
    endBlockHexLength: tip.endBlockFinal.length,
    settlement: {
      idempotencyKey: settlement.settlement.idempotencyKey,
      duplicateReplayWasIdempotent: duplicate.duplicate === true,
      totalReward: settlement.settlement.totalReward,
      totalFee: settlement.settlement.totalFee,
      credits: settlement.settlement.credits.map((c) => ({ minerId: c.minerId, epochs: c.epochs, amount: c.amount })),
    },
    ledger: {
      sessionStatus: finalSession.status,
      escrowRemaining: finalSession.escrowRemaining,
      hostRefund: finalSession.hostRefund,
      feesCollected: finalSession.feesCollected,
      playerViolations: finalSession.playerViolations.length,
      player0Balance: ledger.getAccount(p0.publicKey).balance.toString(),
      player1Balance: ledger.getAccount(p1.publicKey).balance.toString(),
      eventCount: ledger.events.length,
    },
    audit: {
      violationsObserved: violationReport.violations.length,
      violationsReported: violationReport.reported,
      auditsFlagged: violationReport.audits.length,
    },
    client: {
      confirmedEpoch: client.confirmedEpoch,
      stateRoot: client.getStateRoot(),
      mismatches: clientMismatches,
      anomaly: client.anomaly,
    },
    replayCheck: {
      ok: replayCheck.ok,
      blockCount: replayCheck.blockCount,
      stateRoot: replayCheck.stateRoot,
      endBlockResult: replayCheck.endBlockResult,
      error: replayCheck.error || null,
    },
    replay,
  };
}

function hexShort(hex) { return `${String(hex).slice(0, 12)}…`; }

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : path.join(ROOT, 'examples', 'chain-demo-replay.json');
  const quiet = args.includes('--quiet');
  const result = runChainDemo();
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(result.replay, null, 2));
    result.replayFile = path.resolve(outPath);
  }
  delete result.replay;
  if (!quiet) console.log(JSON.stringify(result, null, 2));
  else console.log(JSON.stringify({ ok: result.replayCheck.ok, epochsRun: result.epochsRun, blockCount: result.blockCount, sessionId: result.sessionId }));
  if (!result.replayCheck.ok) process.exitCode = 1;
}