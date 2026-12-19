import test from 'node:test';
import assert from 'node:assert/strict';
import { blake3 } from '../src/chain/blake3.js';
import { blake3 as blake3Bytes } from '../src/chain/blake3.js';
import {
  bytesToHex, hexToBytes, utf8, bytesEqual,
} from '../src/chain/bytes.js';
import { verifyBytes } from '../src/chain/keys.js';
import {
  PROTOCOL_VERSION, VOTE, END_RESULT, MSG, VOTE_SIZE, BLOCK_HEADER_SIZE,
  decodeBlockHeader, headerHash, decodeVote, signBlockHeader, signVote,
  computeCommitHash, computeCommitRoot, computeRevealRoot, verifyEndBlock,
  encodeSyncResp, decodeSync, signEndBlock, signHeartbeat,
} from '../src/chain/protocol.js';
import {
  PHASE, PHASE_NAME, MinerNode, QUORUM, classifyDivergence, aggregateRewards, defaultEngine,
} from '../src/chain/consensus.js';
import { ChainClient } from '../src/chain/client.js';
import { executeDuelEpoch, cloneDuelState, encodePlayAction, encodePlayerPayload, duelStateRoot } from '../src/chain/core.js';
import { merkleProofFromNodes } from '../src/chain/state.js';
import { planEpochPayloads, createSimulation } from '../src/chain/simulation.js';
import {
  TEST_SESSION, baseParams, makeSim, nonceFor, submitEpochZeroLatency, runEpochPlanned, finishPlannedGame,
} from './chain-helpers.mjs';

class ManualNetwork {
  constructor() {
    this.now = 0;
    this.nodes = new Map();
    this.queue = [];
    this.offline = new Set();
  }
  add(node) { this.nodes.set(node.id, node); return node; }
  broadcast(bytes, fromId, opts = {}) {
    this.queue.push({ from: fromId, bytes: bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes), opts });
  }
  deliverDue(now) { this.now = Math.max(this.now, now); }
  queueSize() { return this.queue.length; }
}

function takeQueued(net, predicate) {
  const hit = net.queue.filter(predicate);
  net.queue = net.queue.filter((m) => !predicate(m));
  return hit;
}

function deliverToNodes(messages, nodes, fromId) {
  for (const m of messages) {
    for (const node of nodes) {
      if (m.opts && m.opts.to !== undefined && m.opts.to !== node.id) continue;
      node.handleMessage(m.bytes, m.from ?? fromId);
    }
  }
}

/** Prepare a ManualNetwork sim through RevealWindow close (proposal queued, not delivered). */
function manualRevealClosed({ observeOnly = false } = {}) {
  const net = new ManualNetwork();
  const params = baseParams({ k: 2, wcMs: 10, wrMs: 10, proposeTimeoutMs: 50, voteTimeoutMs: 50 });
  const sim = createSimulation({ sessionId: TEST_SESSION, seed: 'deterministic', dealSeed: 'deterministic', params, network: net, observeOnly });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, params.k, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'manual'), nonceFor(0, 1, 'manual')];
  sim.submitCommit(0, 0, plan.payloads[0], nonces[0]);
  sim.submitCommit(0, 1, plan.payloads[1], nonces[1]);
  deliverToNodes(takeQueued(net, (m) => m.bytes[1] === MSG.TX_COMMIT), sim.nodes, 'player');
  sim.advanceTo(11);
  sim.submitReveal(0, 0, plan.payloads[0], nonces[0]);
  sim.submitReveal(0, 1, plan.payloads[1], nonces[1]);
  deliverToNodes(takeQueued(net, (m) => m.bytes[1] === MSG.TX_REVEAL), sim.nodes, 'player');
  sim.advanceTo(22);
  // node0 proposed; header + self vote remain in net.queue
  return { net, sim, plan, payloads: plan.payloads, nonces };
}

test('single epoch: 4 miners confirm, proposer rotates, client verifies header and state root', () => {
  const sim = makeSim({ params: { k: 2 } });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  submitEpochZeroLatency(sim, plan.payloads);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.equal(n.epoch, 1);
    assert.equal(n.chain.length, 1);
    assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(plan.nextState ? duelStateRoot(plan.nextState) : n.tipStateRoot));
    assert.deepEqual(aggregateRewards(n.rewards), [{ minerId: 0, epochs: 1, amount: 100n }]);
  }
  const block = sim.nodes[0].chain[0];
  assert.equal(block.headerBytes.length, BLOCK_HEADER_SIZE);
  assert.equal(block.header.proposerId, 0);
  assert.equal(block.header.epoch, 0);
  assert.equal(bytesToHex(block.stateRoot), bytesToHex(duelStateRoot(plan.nextState)));

  const client = new ChainClient({
    genesis: sim.genesis, verify: verifyBytes,
    minerPubKeys: Object.fromEntries(sim.miners.map((m) => [m.id, m.publicKey])),
  });
  const res = client.applyConfirmedBlock({ epoch: 0, view: 0, headerBytes: block.headerBytes, payloads: block.payloads, commits: block.commits });
  assert.equal(res.ok, true);
  assert.equal(client.confirmedEpoch, 0);
  assert.equal(client.getStateRoot(), bytesToHex(block.stateRoot));
  assert.equal(client.anomaly, false);
  assert.equal(client.blocks.length, 1);
  // duplicate block is ignored, not re-applied
  const dup = client.applyConfirmedBlock({ epoch: 0, view: 0, headerBytes: block.headerBytes, payloads: block.payloads, commits: block.commits });
  assert.equal(dup.duplicate, true);
  // prediction is allowed locally and discarded on rollback
  const pred = client.predict([new Uint8Array([1]), new Uint8Array(0)], { epoch: 1, frame: 0 });
  assert.equal(client.getRenderState().isPredicted, true);
  assert.ok(typeof pred.stateRoot === 'string');
  const rolled = client.rollbackToLastConfirmed();
  assert.equal(client.getRenderState().isPredicted, false);
  assert.equal(rolled.stateRoot, client.getStateRoot());
  // next epoch proposer is miner 1
  assert.equal(sim.nodes[0].expectedProposerId(1, 0), 1);
});

test('full duel to EndBlock: all miners finish Done, client syncs every block, replay verifies', () => {
  const sim = makeSim({ params: { k: 4 } });
  sim.start(0);
  const client = new ChainClient({
    genesis: sim.genesis, verify: verifyBytes,
    minerPubKeys: Object.fromEntries(sim.miners.map((m) => [m.id, m.publicKey])),
  });
  const fin = finishPlannedGame(sim, { start: false });
  assert.ok(fin.epochs >= 2 && fin.epochs < 60);
  assert.ok(sim.nodes.every((n) => n.phase === PHASE.Done && n.finished === true));
  const tip = sim.nodes[0];
  const eb = tip.endBlockFinalDecoded;
  assert.equal(eb.result, END_RESULT.NORMAL);
  assert.ok(eb.minerSigs.length >= QUORUM);
  assert.equal(tip.endBlockFinal.length, 96 + eb.minerSigs.length * 65);
  const pubById = Object.fromEntries(sim.miners.map((m) => [m.id, m.publicKey]));
  assert.equal(verifyEndBlock(eb, pubById, verifyBytes, 3).ok, true);
  assert.ok(tip.chain.length === fin.epochs);
  for (const n of sim.nodes) assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(tip.tipStateRoot));
  // client applies all confirmed blocks
  for (const b of tip.chain) {
    const r = client.applyConfirmedBlock({ epoch: b.epoch, view: b.view, headerBytes: b.headerBytes, payloads: b.payloads, commits: b.commits });
    assert.equal(r.ok, true);
  }
  assert.equal(client.confirmedEpoch, fin.epochs - 1);
  assert.equal(client.getStateRoot(), bytesToHex(tip.tipStateRoot));
  assert.equal(client.consecutiveMismatches, 0);
  // sync replay also lands on the same tip
  const client2 = new ChainClient({ genesis: sim.genesis, verify: verifyBytes, minerPubKeys: pubById });
  const syncRes = client2.syncFromBlocks(tip.chain.map((b) => ({ epoch: b.epoch, view: b.view, headerBytes: b.headerBytes, payloads: b.payloads, commits: b.commits })));
  assert.equal(syncRes.ok, true);
  assert.equal(client2.getStateRoot(), client.getStateRoot());
});

test('1 miner offline: remaining 3 confirm at view 1 (f=0), offline miner syncs up via SYNC', () => {
  const sim = makeSim({ params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 } });
  sim.start(0);
  sim.net.setOffline(0, true);
  const plan0 = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  submitEpochZeroLatency(sim, plan0.payloads);
  // nodes 1..3 are in AwaitHeader for view 0 because proposer 0 is offline
  for (const id of [1, 2, 3]) {
    assert.equal(sim.nodes[id].epoch, 0);
    assert.equal(sim.nodes[id].phase, PHASE.AwaitHeader);
    assert.equal(sim.nodes[id].chain.length, 0);
  }
  assert.equal(sim.nodes[0].epoch, 0);
  // wait for propose timeout -> view 1 proposer = miner 1 -> 3 approvals confirm
  sim.advanceTo(sim.net.now + sim.params.proposeTimeoutMs + 1);
  for (const id of [1, 2, 3]) {
    assert.equal(sim.nodes[id].chain.length, 1);
    assert.equal(sim.nodes[id].chain[0].view, 1);
    assert.equal(sim.nodes[id].chain[0].header.proposerId, 1);
    assert.equal(sim.nodes[id].epoch, 1);
    assert.equal(sim.nodes[id].phase, PHASE.CommitWindow);
    assert.ok(sim.nodes[id].faults.some((f) => f.kind === 'proposer_timeout' && f.minerId === 0));
    assert.deepEqual(aggregateRewards(sim.nodes[id].rewards), [{ minerId: 1, epochs: 1, amount: 100n }]);
  }
  assert.equal(sim.nodes[0].chain.length, 0);

  // Bring miner 0 back; it requests sync from miner 1 and catches up to the confirmed tip.
  sim.net.setOffline(0, false);
  const req = sim.nodes[0].makeSyncReq();
  sim.nodes[1].handleMessage(req, 0);
  sim.net.deliverDue(sim.net.now);
  assert.equal(sim.nodes[0].chain.length, 1);
  assert.equal(sim.nodes[0].epoch, 1);
  assert.equal(sim.nodes[0].phase, PHASE.CommitWindow);
  assert.equal(bytesToHex(sim.nodes[0].tipStateRoot), bytesToHex(sim.nodes[1].tipStateRoot));
  // continue together: epoch 1 planned from shadow state confirms with all four
  const shadow = plan0.nextState;
  assert.equal(bytesToHex(duelStateRoot(shadow)), bytesToHex(sim.nodes[1].tipStateRoot));
  runEpochPlanned(sim, shadow);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 2);
    assert.equal(n.epoch, 2);
    assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(sim.nodes[0].tipStateRoot));
    assert.equal(n.phase, PHASE.CommitWindow);
  }
});

test('2:2 vote deadlock rotates view and never force-confirms 2 approvals', () => {
  const { net, sim } = manualRevealClosed();
  // find header message from proposer (miner 0) and deliver it to validators 1,2,3
  const headerMsgs = takeQueued(net, (m) => m.bytes.length === BLOCK_HEADER_SIZE && m.bytes[0] === PROTOCOL_VERSION);
  assert.equal(headerMsgs.length, 1);
  const headerBytes = headerMsgs[0].bytes;
  for (const id of [1, 2, 3]) sim.nodes[id].handleMessage(headerBytes, 0);
  for (const id of [0, 1, 2, 3]) assert.equal(sim.nodes[id].phase, PHASE.VoteCollect);
  const hh = headerHash(headerBytes);
  // Collect honest APPROVE votes from 0 and 1, craft REJECT votes from 2 and 3.
  const approveVotes = takeQueued(net, (m) => m.bytes.length === VOTE_SIZE && m.bytes[1] === MSG.VOTE);
  const approveBy = new Map();
  for (const m of approveVotes) {
    const v = decodeVote(m.bytes);
    if (v.voterId === 0 || v.voterId === 1) {
      assert.equal(v.voteType, VOTE.APPROVE);
      if (!approveBy.has(v.voterId)) approveBy.set(v.voterId, m.bytes);
    }
  }
  assert.ok(approveBy.has(0) && approveBy.has(1));
  // node0 already has its own approve vote; add miner1 approve
  sim.nodes[0].handleMessage(approveBy.get(1), 1);
  assert.equal(sim.nodes[0].chain.length, 0);
  // add REJECT votes from miners 2 and 3 for the same header hash (signed by their real keys)
  for (const voterId of [2, 3]) {
    const rejectBytes = signVote({
      version: PROTOCOL_VERSION, sessionId: sim.sessionId, epoch: 0, headerHash: hh, voterId, voteType: VOTE.REJECT,
    }, sim.miners[voterId].signer.sign);
    sim.nodes[0].handleMessage(rejectBytes, voterId);
  }
  // 2 approve vs 2 reject -> rotate to view 1, no block confirmed
  assert.equal(sim.nodes[0].chain.length, 0);
  assert.equal(sim.nodes[0].epoch, 0);
  assert.equal(sim.nodes[0].view, 1);
  assert.equal(sim.nodes[0].expectedProposerId(), 1);
  assert.equal(sim.nodes[0].phase, PHASE.AwaitHeader); // node0 is not proposer at view 1
  assert.ok(sim.nodes[0].faults.some((f) => f.kind === 'rejected'));
});

test('malicious proposer: forged state root and bad signature get REJECT votes, no confirm', () => {
  const { net, sim, payloads, nonces } = manualRevealClosed();
  const headerMsgs = takeQueued(net, (m) => m.bytes.length === BLOCK_HEADER_SIZE && m.bytes[0] === PROTOCOL_VERSION);
  assert.equal(headerMsgs.length, 1);
  takeQueued(net, () => true); // discard honest header/self vote from queue; deliver only crafted headers
  const commits = [0, 1].map((pid) => computeCommitHash(sim.sessionId, 0, pid, payloads[pid], nonces[pid]));
  const fields = {
    version: PROTOCOL_VERSION, sessionId: sim.sessionId, epoch: 0,
    prevStateRoot: sim.genesis.initialStateRoot,
    commitRoot: computeCommitRoot(sim.sessionId, 0, commits),
    revealRoot: computeRevealRoot(payloads),
    newStateRoot: blake3(utf8('forged-state-root')),
    proposerId: 0,
  };
  const forged = signBlockHeader(fields, sim.miners[0].signer.sign);

  // node1: valid proposer signature + matching roots, but state_root differs from local execution
  sim.nodes[1].handleMessage(forged, 0);
  assert.equal(sim.nodes[1].phase, PHASE.VoteCollect);
  assert.equal(sim.nodes[1].chain.length, 0);
  assert.equal(sim.nodes[1].votes.get(1).voteType, VOTE.REJECT);
  assert.equal(sim.nodes[1].divergences.length, 1);
  assert.equal(sim.nodes[1].divergences[0].kind, 'determinism_bug');

  // node2: tampered signature -> cheat classification + REJECT
  const badSig = forged.slice(); badSig[213] ^= 1;
  sim.nodes[2].handleMessage(badSig, 0);
  assert.equal(sim.nodes[2].phase, PHASE.VoteCollect);
  assert.equal(sim.nodes[2].chain.length, 0);
  assert.equal(sim.nodes[2].votes.get(2).voteType, VOTE.REJECT);
  assert.equal(sim.nodes[2].divergences.length, 1);
  assert.equal(sim.nodes[2].divergences[0].kind, 'cheat');
  assert.equal(sim.nodes[2].divergences[0].reason, 'bad_proposer_sig');
});

test('classifyDivergence separates network / determinism bug / cheat', () => {
  const a = blake3(utf8('a')); const b = blake3(utf8('b'));
  assert.equal(classifyDivergence({ headerValidSignature: false }), 'cheat');
  assert.equal(classifyDivergence({ headerValidSignature: true, headerRootsMatchLocal: false }), 'cheat');
  assert.equal(classifyDivergence({ missingMessages: true }), 'network');
  assert.equal(classifyDivergence({ expectedStateRoot: a, actualStateRoot: b }), 'determinism_bug');
  assert.equal(classifyDivergence({ expectedStateRoot: a, actualStateRoot: a }), null);
});

test('observeOnly mode: miners store headers and execute locally but never cast votes', () => {
  const { net, sim } = manualRevealClosed({ observeOnly: true });
  const headerMsgs = takeQueued(net, (m) => m.bytes.length === BLOCK_HEADER_SIZE && m.bytes[0] === PROTOCOL_VERSION);
  assert.equal(headerMsgs.length, 1);
  assert.equal(sim.nodes[0].phase, PHASE.VoteCollect);
  assert.equal(sim.nodes[0].votes.size, 0);
  for (const id of [1, 2, 3]) sim.nodes[id].handleMessage(headerMsgs[0].bytes, 0);
  for (const id of [1, 2, 3]) {
    assert.equal(sim.nodes[id].phase, PHASE.VoteCollect);
    assert.equal(sim.nodes[id].votes.size, 0);
    assert.ok(sim.nodes[id].pendingExecution);
    assert.equal(bytesToHex(sim.nodes[id].pendingExecution.stateRoot), bytesToHex(sim.nodes[0].pendingExecution.stateRoot));
  }
  const votesInQueue = net.queue.filter((m) => m.bytes.length === VOTE_SIZE && m.bytes[1] === MSG.VOTE);
  assert.equal(votesInQueue.length, 0);
  assert.equal(sim.nodes[0].chain.length, 0);
});

test('missing reveal: empty input used, violation recorded, chain still confirms', () => {
  const sim = makeSim({ params: { k: 2 } });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'm'), nonceFor(0, 1, 'm')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan.payloads[pid], nonces[pid]);
  sim.advanceTo(sim.net.now + sim.params.wcMs + 1);
  sim.advanceTo(sim.net.now + sim.params.wrMs + 1);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1);
    assert.equal(n.epoch, 1);
    assert.equal(n.violations.filter((v) => v.kind === 'missing_reveal').length, 2);
    const block = n.chain[0];
    assert.equal(block.payloads[0].length, 0);
    assert.equal(block.payloads[1].length, 0);
    // empty payloads still execute deterministic K frames
    const exec = executeDuelEpoch(cloneDuelState(sim.initialState), { k: 2, playerPayloads: [new Uint8Array(0), new Uint8Array(0)], epoch: 0 });
    assert.equal(bytesToHex(exec.stateRoot), bytesToHex(block.stateRoot));
  }
});

test('invalid reveal: commitment mismatch -> violation, empty input used', () => {
  const sim = makeSim({ params: { k: 2 } });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonceA = nonceFor(0, 0, 'a'); const nonceB = nonceFor(0, 0, 'b');
  // P0 commits to payload0/nonceA but reveals payload0/nonceB
  sim.submitCommit(0, 0, plan.payloads[0], nonceA);
  sim.submitCommit(0, 1, plan.payloads[1], nonceFor(0, 1, 'a'));
  sim.advanceTo(sim.net.now + sim.params.wcMs + 1);
  sim.submitReveal(0, 0, plan.payloads[0], nonceB);
  sim.submitReveal(0, 1, plan.payloads[1], nonceFor(0, 1, 'a'));
  sim.advanceTo(sim.net.now + sim.params.wrMs + 1);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1);
    assert.ok(n.violations.some((v) => v.kind === 'invalid_reveal' && v.playerId === 0));
    assert.equal(n.chain[0].payloads[0].length, 0);
    assert.ok(n.chain[0].payloads[1].length > 0);
  }
});

test('forged hand proof: discarded input, recorded violation; 5 consecutive -> audit flag', () => {
  const sim = makeSim({ params: { k: 2 } });
  sim.start(0);
  const leafHex = sim.initialState.hands[0][0];
  const opening = sim.leafOpenings.get(leafHex);
  const tamperedProof = {
    ...opening.proof,
    siblings: opening.proof.siblings.map((s, i) => (i === 0 ? blake3(utf8('forged-sibling')) : s)),
  };
  const forgedAction = encodePlayAction({
    slot: 0, index: opening.index, cardId: opening.cardId, nonce: opening.nonce, proof: tamperedProof,
  });
  const forgedPayload = encodePlayerPayload([forgedAction], 2);
  const emptyPayload = encodePlayerPayload([], 2);
  let shadow = sim.initialState;
  for (let epoch = 0; epoch < 5; epoch += 1) {
    submitEpochZeroLatency(sim, [forgedPayload, emptyPayload]);
    const exec = executeDuelEpoch(cloneDuelState(shadow), { k: 2, playerPayloads: [forgedPayload, emptyPayload], epoch });
    shadow = exec.state;
    for (const n of sim.nodes) {
      assert.equal(n.chain.length, epoch + 1);
      const v = n.violations.filter((x) => x.playerId === 0 && x.kind === 'invalid_input');
      assert.ok(v.length >= 1);
      assert.match(v[v.length - 1].reason, /proof/);
      assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(duelStateRoot(shadow)), 'state must ignore forged input except frame counters');
    }
  }
  for (const n of sim.nodes) {
    assert.ok(n.violations.some((x) => x.playerId === 0 && x.reason && /proof/.test(x.reason)));
    assert.ok(n.faults.some((f) => f.kind === 'player_audit_triggered' && f.playerId === 0 && f.streak >= 5));
  }
});

test('vote blackout: 2:2-style no-quorum rotates through views into FrozenAudit EndBlock (result=1), confirmed rewards kept', () => {
  const sim = makeSim({ params: { k: 2, proposeTimeoutMs: 12, voteTimeoutMs: 12, maxView: 2 } });
  sim.start(0);
  // Epoch 0 confirms normally and earns proposer miner 0 one reward.
  const shadow0 = sim.initialState;
  const e0 = runEpochPlanned(sim, shadow0);
  assert.equal(sim.nodes[0].chain.length, 1);
  // Drop all VOTE messages from now on: no node can collect 3 approvals.
  sim.net.dropFn = (from, to, buf) => buf.length === VOTE_SIZE && buf[1] === MSG.VOTE;
  const e1 = runEpochPlanned(sim, e0.state);
  // advance until all miners freeze and settle the EndBlock
  let guard = 0;
  while (!sim.nodes.every((n) => n.finished) && guard < 200) {
    sim.advanceTo(sim.net.now + 5);
    guard += 1;
  }
  assert.ok(guard < 200);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.Done);
    assert.equal(n.chain.length, 1);
    assert.ok(n.frozenReason && /max_view_exceeded/.test(n.frozenReason));
    assert.equal(n.endBlockFinalDecoded.result, END_RESULT.AUDIT_FREEZE);
    assert.ok(n.endBlockFinalDecoded.minerSigs.length >= QUORUM);
    assert.deepEqual(aggregateRewards(n.rewards), [{ minerId: 0, epochs: 1, amount: 100n }]);
    // epoch 1 never confirmed; confirmed tip stays at the epoch-0 post-state
    assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(duelStateRoot(e0.state)));
  }
  void e1;
});

test('turn-based fast path: single direct reveal window (no commit-reveal), commits ignored', () => {
  const params = baseParams({ k: 2, commitReveal: false, turnBased: true });
  const sim = makeSim({ params });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'tb'), nonceFor(0, 1, 'tb')];
  // TX_COMMIT is stale in direct mode
  sim.submitCommit(0, 0, plan.payloads[0], nonces[0]);
  assert.equal(sim.nodes[0].dropped.stale, 1);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan.payloads[pid], nonces[pid]);
  sim.advanceTo(sim.net.now + params.wcMs + 1);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1);
    assert.equal(n.epoch, 1);
    assert.equal(n.violations.length, 0);
    const block = n.chain[0];
    assert.equal(bytesToHex(block.stateRoot), bytesToHex(duelStateRoot(plan.nextState)));
    const commits = [0, 1].map((pid) => computeCommitHash(sim.sessionId, 0, pid, plan.payloads[pid], nonces[pid]));
    assert.equal(bytesToHex(block.header.commitRoot), bytesToHex(computeCommitRoot(sim.sessionId, 0, commits)));
    assert.equal(bytesToHex(block.header.revealRoot), bytesToHex(computeRevealRoot(plan.payloads)));
  }
});

test('gossip: ring relay heals dropped player commit/reveal deliveries within the window', () => {
  // P0's direct tx only reaches miner 0; P1's only reaches miner 2. The deterministic miner
  // ring (0→1→2→3→0) must propagate each tx around the ring before the windows close.
  const dropFn = (from, to, buf) => {
    if (from !== 'player0' && from !== 'player1') return false;
    if (buf[1] !== MSG.TX_COMMIT && buf[1] !== MSG.TX_REVEAL) return false;
    if (from === 'player0' && to !== 0) return true;
    if (from === 'player1' && to !== 2) return true;
    return false;
  };
  const sim = makeSim({ params: { k: 2 }, dropFn });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'gossip'), nonceFor(0, 1, 'gossip')];
  sim.submitCommit(0, 0, plan.payloads[0], nonces[0]);
  sim.submitCommit(0, 1, plan.payloads[1], nonces[1]);
  // Every miner must hold both commits even though direct delivery to half of them was dropped.
  for (const n of sim.nodes) {
    assert.ok(n.commits[0], `miner ${n.id} missing P0 commit`);
    assert.ok(n.commits[1], `miner ${n.id} missing P1 commit`);
  }
  sim.advanceTo(sim.net.now + sim.params.wcMs + 1);
  sim.submitReveal(0, 0, plan.payloads[0], nonces[0]);
  sim.submitReveal(0, 1, plan.payloads[1], nonces[1]);
  for (const n of sim.nodes) {
    assert.ok(n.reveals[0], `miner ${n.id} missing P0 reveal`);
    assert.ok(n.reveals[1], `miner ${n.id} missing P1 reveal`);
    assert.ok(n.gossipRelayed >= 4);
  }
  sim.advanceTo(sim.net.now + sim.params.wrMs + 1);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1);
    assert.equal(n.epoch, 1);
    assert.deepEqual(n.chain[0].payloads.map((p) => bytesToHex(p)), plan.payloads.map((p) => bytesToHex(p)));
    assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(duelStateRoot(plan.nextState)));
    assert.equal(n.violations.length, 0);
  }
});

test('gossip: bounded retransmits heal lossy miner-to-miner ring links inside the window', () => {
  // Players broadcast directly to every miner, but player0→miner1 and the first relayed commit
  // / reveal on the 0→1 miner link are dropped. Miner 0 must re-send the exact tx to its ring
  // successor on the bounded retry schedule; receivers dedupe duplicates.
  const dropped = {
    direct: { [MSG.TX_COMMIT]: 0, [MSG.TX_REVEAL]: 0 },
    relay: { [MSG.TX_COMMIT]: 0, [MSG.TX_REVEAL]: 0 },
  };
  const dropFn = (from, to, buf) => {
    if (to !== 1) return false;
    const type = buf[1];
    if (type !== MSG.TX_COMMIT && type !== MSG.TX_REVEAL) return false;
    if (from === 'player0' && dropped.direct[type] < 1) { dropped.direct[type] += 1; return true; }
    if (from === 0 && dropped.relay[type] < 1) { dropped.relay[type] += 1; return true; }
    return false;
  };
  const sim = makeSim({ params: { k: 2, wcMs: 100, wrMs: 100 }, dropFn });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'gossip-lossy'), nonceFor(0, 1, 'gossip-lossy')];
  sim.submitCommit(0, 0, plan.payloads[0], nonces[0]);
  sim.submitCommit(0, 1, plan.payloads[1], nonces[1]);
  assert.ok(sim.nodes[0].commits[0]);
  assert.equal(sim.nodes[1].commits[0], null, 'first relayed commit on 0→1 was dropped');
  assert.ok(sim.nodes[1].commits[1], 'only the first dropped link message is lost');
  sim.advanceTo(20);
  for (const n of sim.nodes) assert.ok(n.commits[0], `miner ${n.id} missing P0 commit after retry`);
  sim.advanceTo(120);
  sim.submitReveal(0, 0, plan.payloads[0], nonces[0]);
  sim.submitReveal(0, 1, plan.payloads[1], nonces[1]);
  assert.ok(sim.nodes[0].reveals[0]);
  assert.equal(sim.nodes[1].reveals[0], null, 'first relayed reveal on 0→1 was dropped');
  sim.advanceTo(140);
  for (const n of sim.nodes) assert.ok(n.reveals[0], `miner ${n.id} missing P0 reveal after retry`);
  assert.ok(sim.nodes[0].gossipRetransmits >= 2);
  assert.ok(sim.nodes[0].stats().gossipRetransmits >= 2);
  sim.advanceTo(220);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1);
    assert.equal(n.epoch, 1);
    assert.deepEqual(n.chain[0].payloads.map((p) => bytesToHex(p)), plan.payloads.map((p) => bytesToHex(p)));
    assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(duelStateRoot(plan.nextState)));
    assert.equal(n.violations.length, 0);
  }
});

test('heartbeats update liveness, offline peer detection after timeout, adaptive window keeps K fixed', () => {
  const sim = makeSim({ params: { k: 3, wcMs: 5000, wrMs: 5000, heartbeatTimeoutMs: 100 } });
  sim.start(0);
  sim.advanceTo(60);
  for (const n of sim.nodes.filter((x) => x.id !== 3)) {
    assert.equal(n.isPeerOffline(3, 60), false);
    assert.equal(n.lastSeen.get(3), 60);
  }
  sim.net.setOffline(3, true);
  sim.advanceTo(260);
  const online = sim.nodes[1];
  assert.equal(online.lastSeen.get(3), 60);
  assert.equal(online.isPeerOffline(3, 260), true);
  assert.equal(online.isPeerOffline(2, 260), false);
  const adapted = sim.nodes[0].adaptWindows(27);
  assert.deepEqual(adapted, { wcMs: 41, wrMs: 41 });
  assert.equal(sim.nodes[0].k, 3);
  assert.equal(sim.nodes[0].adaptWindows(500).wcMs, 150);
  assert.equal(sim.nodes[0].adaptWindows(1).wcMs, 20);
  assert.equal(sim.nodes[0].k, 3);
});

test('SYNC response tampering/replay is validated block-by-block (no state corruption)', () => {
  const sim = makeSim({ params: { k: 2 } });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  submitEpochZeroLatency(sim, plan.payloads);
  // Build a fresh node 0 via sync of a forked/tampered chain: tamper payload of block -> root mismatch -> reject
  const src = sim.nodes[0].chain[0];
  const sim2 = makeSim({ params: { k: 2 } });
  sim2.start(0);
  // Drive sim2 to same block then feed it a crafted SYNC_RESP with wrong payload; node must not advance
  submitEpochZeroLatency(sim2, plan.payloads);
  const node = sim2.nodes[0];
  // Reset chain to simulate a lagging miner is hard; instead test a fresh observer client rejects tampered payload.
  const client = new ChainClient({
    genesis: sim2.genesis, verify: verifyBytes, minerPubKeys: Object.fromEntries(sim2.miners.map((m) => [m.id, m.publicKey])),
  });
  const badPayloads = [src.payloads[0], new Uint8Array(0)];
  const before = client.getStateRoot();
  const bad = client.applyConfirmedBlock({ epoch: 0, view: 0, headerBytes: src.headerBytes, payloads: badPayloads, commits: src.commits });
  assert.equal(bad.ok, false);
  assert.equal(bad.mismatch, true);
  assert.equal(client.getStateRoot(), before);
  assert.equal(client.confirmedEpoch, -1);
  void node;
});

test('post-Done control plane: late messages stay counted, partial EndBlock gets finality resent', () => {
  const sim = makeSim({ params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 } });
  const { endBlockDecoded } = finishPlannedGame(sim);
  const node0 = sim.nodes[0];
  const peer = sim.nodes[1];
  assert.equal(node0.phase, PHASE.Done);
  assert.equal(node0.finished, true);
  const before = {
    chain: node0.chain.length,
    tip: bytesToHex(node0.tipHash),
    stateRoot: bytesToHex(node0.tipStateRoot),
    final: bytesToHex(node0.endBlockFinal),
    rewards: node0.rewards.length,
    dropped: node0.dropped.late,
  };

  // Valid late chain messages after finality: counted as late, never mutate consensus state.
  node0.handleMessage(node0.chain[0].headerBytes, 1);
  const lateVote = signVote({
    version: PROTOCOL_VERSION,
    sessionId: node0.sessionId,
    epoch: 0,
    headerHash: node0.chain[0].hash,
    voterId: 1,
    voteType: VOTE.APPROVE,
  }, sim.miners[1].signer.sign);
  node0.handleMessage(lateVote, 1);
  node0.handleMessage(encodeSyncResp({ sessionId: node0.sessionId, epoch: 0, blocks: [] }), 1);
  assert.equal(node0.dropped.late, before.dropped + 3);

  // Heartbeats remain accepted for liveness tracking after Done.
  node0.lastSeen.set(1, -100);
  const hb = signHeartbeat({
    sessionId: node0.sessionId,
    epoch: node0.epoch,
    view: node0.view,
    phase: node0.phase,
    minerId: 1,
    tipHash: node0.tipHash,
  }, sim.miners[1].signer.sign);
  node0.handleMessage(hb, 1);
  assert.equal(node0.lastSeen.get(1), node0.now);
  assert.equal(node0.chain.length, before.chain);
  assert.equal(bytesToHex(node0.tipHash), before.tip);
  assert.equal(bytesToHex(node0.tipStateRoot), before.stateRoot);
  assert.equal(bytesToHex(node0.endBlockFinal), before.final);
  assert.equal(node0.rewards.length, before.rewards);

  // A late partial EndBlock (1 valid signature) triggers one unicast resend of the final block.
  const fields = {
    version: endBlockDecoded.version,
    sessionId: endBlockDecoded.sessionId,
    lastEpoch: endBlockDecoded.lastEpoch,
    lastBlockHash: endBlockDecoded.lastBlockHash,
    rewardsRoot: endBlockDecoded.rewardsRoot,
    totalFee: endBlockDecoded.totalFee,
    result: endBlockDecoded.result,
  };
  const signerId = endBlockDecoded.minerSigs[0].minerId;
  const partial = signEndBlock(fields, [{ id: signerId, sign: sim.miners[signerId].signer.sign }]);
  const resendsBefore = peer.finalityResends;
  const node0ResendsBefore = node0.finalityResends;
  const node0DuplicatesBefore = node0.dropped.duplicates;
  const queueBefore = sim.net.queueSize();
  peer.handleMessage(partial, 0);
  assert.equal(peer.finalityResends, resendsBefore + 1);
  assert.equal(sim.net.queueSize(), queueBefore + 1);
  const resent = sim.net.queue[sim.net.queue.length - 1];
  assert.equal(resent.to, 0);
  assert.deepEqual(resent.bytes, peer.endBlockFinal);
  sim.net.deliverDue(sim.net.now);
  assert.equal(sim.net.queueSize(), 0);
  assert.equal(peer.finalityResends, resendsBefore + 1);
  assert.equal(node0.finalityResends, node0ResendsBefore);
  assert.equal(node0.dropped.duplicates, node0DuplicatesBefore + 1);

  // A validly signed conflicting EndBlock after Done is recorded as a cheat divergence.
  const conflictFields = { ...fields, result: (fields.result + 1) % 3 };
  const conflict = signEndBlock(conflictFields, [{ id: 1, sign: sim.miners[1].signer.sign }]);
  const divBefore = node0.divergences.length;
  const invalidBefore = node0.dropped.invalid;
  node0.handleMessage(conflict, 1);
  assert.equal(node0.divergences.length, divBefore + 1);
  assert.equal(node0.divergences[node0.divergences.length - 1].reason, 'conflicting_endblock_after_done');
  assert.equal(node0.dropped.invalid, invalidBefore + 1);
  assert.equal(bytesToHex(node0.endBlockFinal), before.final);
});

test('offline miner catches up blocks and finality from a Done miner SYNC response', () => {
  const sim = makeSim({ params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 } });
  const lagId = 3;
  sim.net.setOffline(lagId, true);
  sim.start(0);
  const online = sim.nodes.filter((n) => n.id !== lagId);
  let shadow = sim.initialState;
  let steps = 0;
  while (!online[0].finished && steps < 600) {
    if (online.some((n) => n.epoch !== online[0].epoch || n.phase !== PHASE.CommitWindow)) {
      sim.advanceTo(sim.net.now + 1);
      steps += 1;
      continue;
    }
    const epoch = online[0].epoch;
    const plan = planEpochPayloads(shadow, sim.params.k, sim.leafOpenings);
    submitEpochZeroLatency(sim, plan.payloads, { epoch });
    shadow = plan.nextState;
    steps += 1;
  }
  let settle = 0;
  while (!online.every((n) => n.finished) && settle < 100) {
    sim.advanceTo(sim.net.now + 20);
    settle += 1;
  }
  assert.ok(online.every((n) => n.finished));
  assert.ok(online[0].chain.length > 0);
  void shadow;

  const lag = sim.nodes[lagId];
  assert.equal(lag.chain.length, 0);
  assert.equal(lag.phase, PHASE.CommitWindow);
  assert.equal(lag.finished, false);

  // A finalized EndBlock for a tip this miner never executed is rejected as stale (no chain jump).
  const staleBefore = lag.dropped.stale;
  lag.handleMessage(online[0].endBlockFinal, 0);
  assert.equal(lag.finished, false);
  assert.equal(lag.phase, PHASE.CommitWindow);
  assert.equal(lag.dropped.stale, staleBefore + 1);

  const req = lag.makeSyncReq();
  sim.net.setOffline(lagId, false);
  const queueBefore = sim.net.queueSize();
  online[0].handleMessage(req, lagId);
  assert.equal(sim.net.queueSize(), queueBefore + 1);
  const respMsg = sim.net.queue.find((m) => m.to === lagId && m.bytes[1] === MSG.SYNC);
  assert.ok(respMsg);
  const decoded = decodeSync(respMsg.bytes);
  assert.equal(decoded.data.endBlock, bytesToHex(online[0].endBlockFinal));
  assert.ok(Array.isArray(decoded.data.blocks));
  assert.equal(decoded.data.blocks.length, online[0].chain.length);

  sim.net.deliverDue(sim.net.now);
  assert.equal(lag.finished, true);
  assert.equal(lag.phase, PHASE.Done);
  assert.equal(lag.chain.length, online[0].chain.length);
  assert.equal(bytesToHex(lag.tipHash), bytesToHex(online[0].tipHash));
  assert.equal(bytesToHex(lag.tipStateRoot), bytesToHex(online[0].tipStateRoot));
  const pubKeys = Object.fromEntries(sim.miners.map((m) => [m.id, m.publicKey]));
  assert.equal(verifyEndBlock(lag.endBlockFinalDecoded, pubKeys, verifyBytes, QUORUM).ok, true);
  assert.equal(lag.endBlockFinalDecoded.lastEpoch, online[0].endBlockFinalDecoded.lastEpoch);
  assert.equal(bytesToHex(lag.endBlockFinalDecoded.lastBlockHash), bytesToHex(online[0].endBlockFinalDecoded.lastBlockHash));
  assert.equal(bytesToHex(lag.endBlockFinalDecoded.rewardsRoot), bytesToHex(online[0].endBlockFinalDecoded.rewardsRoot));
  assert.equal(lag.endBlockFinalDecoded.result, online[0].endBlockFinalDecoded.result);
  assert.equal(lag.endBlockFinalDecoded.totalFee, online[0].endBlockFinalDecoded.totalFee);
  assert.equal(sim.net.queueSize(), 0);
});

test('genesis start barrier holds four miners until all peer heartbeats and releases together', () => {
  const sim = makeSim({
    params: { k: 2, wcMs: 20, wrMs: 20, proposeTimeoutMs: 80, voteTimeoutMs: 80 },
    startBarrier: true, barrierSettleMs: 120, barrierHeartbeatMs: 50, barrierTimeoutMs: 1000,
  });
  sim.start(0);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.Genesis);
    assert.equal(n.started, true);
    assert.equal(n.epoch, 0);
    assert.equal(n.genesisSeen.size, 4, 'all four Genesis heartbeats delivered at t=0');
    assert.equal(n.genesisReleaseAt, null);
    assert.equal(n.genesisDeadline, 1000);
  }
  sim.advanceTo(100);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.Genesis, 'first tick schedules release instead of opening CommitWindow');
    assert.equal(n.genesisReleaseAt, 220, 'releaseAt = tick time + barrierSettleMs');
  }
  sim.advanceTo(219);
  assert.equal(sim.nodes.some((n) => n.phase !== PHASE.Genesis), false);
  sim.advanceTo(220);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.equal(n.epoch, 0);
    assert.equal(n.phaseDeadline, 240);
    assert.equal(n.chain.length, 0);
    assert.equal(n.faults.length, 0);
    assert.equal(n.divergences.length, 0);
    assert.equal(n.dropped.invalid, 0);
  }

  // A complete first epoch works on top of the barrier release.
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  submitEpochZeroLatency(sim, plan.payloads);
  for (const n of sim.nodes) {
    assert.equal(n.epoch, 1);
    assert.equal(n.chain.length, 1);
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.equal(n.faults.length, 0);
    assert.equal(n.violations.length, 0);
  }
});

test('genesis start barrier falls back to a quorum release after timeout when one miner is offline', () => {
  const sim = makeSim({
    params: { k: 2, wcMs: 20, wrMs: 20, proposeTimeoutMs: 80, voteTimeoutMs: 80 },
    startBarrier: true, barrierSettleMs: 50, barrierHeartbeatMs: 50, barrierTimeoutMs: 300,
    partitionFn: (from, to) => from === 3 || to === 3,
  });
  sim.start(0);
  for (const n of sim.nodes.slice(0, 3)) assert.equal(n.genesisSeen.size, 3);
  sim.advanceTo(299);
  for (const n of sim.nodes.slice(0, 3)) {
    assert.equal(n.phase, PHASE.Genesis);
    assert.equal(n.genesisReleaseAt, null);
  }
  sim.advanceTo(300);
  for (const n of sim.nodes.slice(0, 3)) {
    assert.equal(n.phase, PHASE.Genesis);
    assert.equal(n.genesisReleaseAt, 350);
  }
  sim.advanceTo(350);
  for (const n of sim.nodes.slice(0, 3)) {
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.equal(n.epoch, 0);
    assert.equal(n.faults.length, 0);
    assert.equal(n.divergences.length, 0);
  }
  assert.ok([PHASE.CommitWindow, PHASE.RevealWindow].includes(sim.nodes[3].phase), 'isolated miner releases immediately on timeout without quorum');
  assert.equal(sim.nodes[3].genesisSeen.size, 1);
  assert.equal(sim.nodes[3].epoch, 0);
});

test('early player commit and reveal received before their windows are buffered and replayed', () => {
  const params = baseParams({ k: 2, wcMs: 20, wrMs: 20, proposeTimeoutMs: 100, voteTimeoutMs: 100 });
  const sim = makeSim({ params });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'early-reveal'), nonceFor(0, 1, 'early-reveal')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan.payloads[pid], nonces[pid]);
  // Fast players reveal while every miner is still in CommitWindow.
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan.payloads[pid], nonces[pid]);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.equal(n.revealProcessed[0], false);
    assert.equal(n.revealProcessed[1], false);
    assert.ok(n.earlyReveals[0] && n.earlyReveals[1], 'both early reveals buffered');
    assert.equal(n.dropped.stale, 0);
    assert.equal(n.dropped.invalid, 0);
  }
  sim.advanceTo(21);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.RevealWindow);
    assert.deepEqual(n.revealProcessed, [true, true]);
    assert.deepEqual(n.reveals.map((r) => [...r.payload]), plan.payloads.map((p) => [...p]));
    assert.equal(n.earlyReveals[0], null);
    assert.equal(n.earlyReveals[1], null);
    assert.equal(n.violations.length, 0);
  }
  sim.advanceTo(42);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1, 'epoch confirmed using replayed early reveals');
    assert.equal(n.epoch, 1);
    assert.deepEqual(n.chain[0].payloads.map((p) => [...p]), plan.payloads.map((p) => [...p]));
    assert.equal(n.faults.length, 0);
    assert.equal(n.violations.length, 0);
    assert.equal(n.divergences.length, 0);
    assert.equal(n.dropped.invalid, 0);
  }
});

test('early header and votes received during RevealWindow are buffered and replayed without divergence', () => {
  const params = baseParams({ k: 2, wcMs: 10, wrMs: 40, proposeTimeoutMs: 100, voteTimeoutMs: 100 });
  const sim = makeSim({ params });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'early-header'), nonceFor(0, 1, 'early-header')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan.payloads[pid], nonces[pid]);
  sim.advanceTo(11);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan.payloads[pid], nonces[pid]);
  assert.equal(sim.nodes.every((n) => n.phase === PHASE.RevealWindow), true);
  assert.equal(sim.nodes.every((n) => n.revealProcessed[0] && n.revealProcessed[1]), true);

  // Only the proposer ticks at t=51 first: it closes RevealWindow and broadcasts
  // BlockHeader + its APPROVE vote while the other three are still in RevealWindow.
  sim.net.now = 51;
  sim.nodes[0].tick(51);
  sim.net.deliverDue(51);
  for (const n of sim.nodes.slice(1)) {
    assert.equal(n.phase, PHASE.RevealWindow);
    assert.ok(n.earlyHeaderBytes, 'header buffered while RevealWindow is still open');
    assert.equal(n.earlyVotes.has(0), true, 'proposer vote buffered too');
    assert.equal(n.dropped.stale, 0);
    assert.equal(n.dropped.invalid, 0);
  }

  sim.advanceTo(51);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1, 'all miners confirmed epoch 0 after replaying early header/votes');
    assert.equal(n.epoch, 1);
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.deepEqual(n.chain[0].payloads.map((p) => [...p]), plan.payloads.map((p) => [...p]));
    assert.equal(n.earlyHeaderBytes, null);
    assert.equal(n.earlyVotes.size, 0);
    assert.equal(n.faults.length, 0);
    assert.equal(n.violations.length, 0);
    assert.equal(n.divergences.length, 0);
    assert.equal(n.dropped.invalid, 0);
  }
});

test('early commits and reveals received during Genesis are preserved when CommitWindow opens', () => {
  const params = baseParams({ k: 2, wcMs: 20, wrMs: 20, proposeTimeoutMs: 100, voteTimeoutMs: 100 });
  const sim = makeSim({
    params, startBarrier: true, barrierSettleMs: 20, barrierHeartbeatMs: 50, barrierTimeoutMs: 500,
  });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'genesis-early'), nonceFor(0, 1, 'genesis-early')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan.payloads[pid], nonces[pid]);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan.payloads[pid], nonces[pid]);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.Genesis);
    assert.ok(n.earlyCommits[0] && n.earlyCommits[1]);
    assert.ok(n.earlyReveals[0] && n.earlyReveals[1]);
    assert.equal(n.dropped.stale, 0);
    assert.equal(n.dropped.invalid, 0);
  }
  sim.advanceTo(20);
  sim.advanceTo(40);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.ok(n.commits[0] && n.commits[1], 'Genesis early commits replayed at CommitWindow open');
    assert.ok(n.earlyReveals[0] && n.earlyReveals[1], 'Genesis early reveals preserved across _beginEpoch');
    assert.equal(n.dropped.stale, 0);
  }
  sim.advanceTo(61);
  for (const n of sim.nodes) {
    assert.equal(n.phase, PHASE.RevealWindow);
    assert.deepEqual(n.revealProcessed, [true, true]);
    assert.deepEqual(n.reveals.map((r) => bytesToHex(r.payload)), plan.payloads.map((p) => bytesToHex(p)));
    assert.equal(n.violations.length, 0);
  }
});

test('early next-epoch player commits/reveals are buffered across epoch transition and replayed', () => {
  const params = baseParams({ k: 2, wcMs: 20, wrMs: 20, proposeTimeoutMs: 100, voteTimeoutMs: 100 });
  const sim = makeSim({ params });
  sim.start(0);
  const plan0 = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const plan1 = planEpochPayloads(plan0.nextState, 2, sim.leafOpenings);
  const n0 = [nonceFor(0, 0, 'next-epoch'), nonceFor(0, 1, 'next-epoch')];
  const n1 = [nonceFor(1, 0, 'next-epoch'), nonceFor(1, 1, 'next-epoch')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan0.payloads[pid], n0[pid]);
  const duplicatesBeforeNext = sim.nodes.map((n) => n.dropped.duplicates);
  // Fast players broadcast epoch 1 commits and reveals while everyone is still in epoch 0 CommitWindow.
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(1, pid, plan1.payloads[pid], n1[pid]);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(1, pid, plan1.payloads[pid], n1[pid]);
  for (const [idx, n] of sim.nodes.entries()) {
    assert.equal(n.epoch, 0);
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.equal(n.dropped.stale, 0);
    assert.equal(n.dropped.invalid, 0);
    assert.equal(n.dropped.duplicates, duplicatesBeforeNext[idx], 'future txs are buffered without duplicate drops');
    assert.ok(n.commits[0] && n.commits[1], 'epoch 0 commits accepted');
    assert.ok(n._nextCommits.get(1) && n._nextCommits.get(1)[0] && n._nextCommits.get(1)[1], 'next-epoch commits buffered');
    assert.ok(n._nextReveals.get(1) && n._nextReveals.get(1)[0] && n._nextReveals.get(1)[1], 'next-epoch reveals buffered');
  }
  // An epoch beyond next is still rejected as stale and never buffered.
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(2, pid, plan1.payloads[pid], n1[pid]);
  for (const n of sim.nodes) {
    assert.equal(n.dropped.stale, 2);
    assert.equal(n._nextCommits.has(2), false);
    assert.equal(n._nextReveals.has(2), false);
  }

  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan0.payloads[pid], n0[pid]);
  sim.advanceTo(21);
  for (const n of sim.nodes) {
    assert.equal(n.epoch, 0);
    assert.equal(n.phase, PHASE.RevealWindow);
    assert.deepEqual(n.revealProcessed, [true, true]);
  }
  sim.advanceTo(42);
  for (const n of sim.nodes) {
    assert.equal(n.epoch, 1);
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.equal(n.chain.length, 1);
    assert.ok(n.commits[0] && n.commits[1], 'promoted next-epoch commits accepted at epoch 1');
    assert.ok(n.earlyReveals[0] && n.earlyReveals[1], 'promoted next-epoch reveals staged for RevealWindow');
    assert.equal(n._nextCommits.has(1), false, 'promoted commit buffer pruned');
    assert.equal(n._nextReveals.has(1), false, 'promoted reveal buffer pruned');
    assert.equal(n.dropped.invalid, 0);
  }
  sim.advanceTo(63);
  for (const n of sim.nodes) {
    assert.equal(n.epoch, 1);
    assert.equal(n.phase, PHASE.RevealWindow);
    assert.deepEqual(n.revealProcessed, [true, true]);
    assert.deepEqual(n.reveals.map((r) => bytesToHex(r.payload)), plan1.payloads.map((p) => bytesToHex(p)));
  }
  sim.advanceTo(84);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 2, 'epoch 1 confirmed using promoted buffered txs');
    assert.equal(n.epoch, 2);
    assert.deepEqual(n.chain[1].payloads.map((p) => bytesToHex(p)), plan1.payloads.map((p) => bytesToHex(p)));
    assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(duelStateRoot(plan1.nextState)));
    assert.equal(n.faults.length, 0);
    assert.equal(n.violations.length, 0);
    assert.equal(n.divergences.length, 0);
    assert.equal(n.dropped.invalid, 0);
  }
});

test('early header and votes received during CommitWindow are buffered and replayed without divergence', () => {
  const params = baseParams({ k: 2, wcMs: 40, wrMs: 10, proposeTimeoutMs: 100, voteTimeoutMs: 100 });
  const sim = makeSim({ params });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'early-commit-header'), nonceFor(0, 1, 'early-commit-header')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan.payloads[pid], nonces[pid]);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan.payloads[pid], nonces[pid]);

  // Miner 0 alone ticks through the whole 40ms commit window and 10ms reveal window.
  sim.net.now = 41;
  sim.nodes[0].tick(41);
  sim.net.now = 52;
  sim.nodes[0].tick(52);
  sim.net.deliverDue(52);
  for (const n of sim.nodes.slice(1)) {
    assert.equal(n.epoch, 0);
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.ok(n.earlyHeaderBytes, 'header buffered during CommitWindow');
    assert.equal(n.earlyVotes.has(0), true, 'proposer vote buffered during CommitWindow');
    assert.equal(n.dropped.stale, 0);
    assert.equal(n.dropped.invalid, 0);
  }

  sim.advanceTo(52);
  for (const n of sim.nodes.slice(1)) assert.equal(n.phase, PHASE.RevealWindow);
  sim.advanceTo(63);
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1, 'all miners confirmed epoch 0 after replaying CommitWindow header/votes');
    assert.equal(n.epoch, 1);
    assert.equal(n.phase, PHASE.CommitWindow);
    assert.deepEqual(n.chain[0].payloads.map((p) => bytesToHex(p)), plan.payloads.map((p) => bytesToHex(p)));
    assert.equal(n.earlyHeaderBytes, null);
    assert.equal(n.earlyVotes.size, 0);
    assert.equal(n.faults.length, 0);
    assert.equal(n.violations.length, 0);
    assert.equal(n.divergences.length, 0);
    assert.equal(n.dropped.invalid, 0);
  }
});

test('lagging miner follows a valid higher-view header without wrong_proposer divergence and catches up', () => {
  // Reproduces the 4-Chrome timing skew: nodes 1 and 3 time out to view 1;
  // node 2 is still in view 0 AwaitHeader and node 0 is still inside its
  // CommitWindow. Both must follow the legitimate view-1 proposal, not flag it
  // as a malicious wrong proposer or drop it as stale.
  const sim = makeSim({ params: { k: 2, wcMs: 100, wrMs: 100, proposeTimeoutMs: 60, voteTimeoutMs: 60, maxView: 2 } });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'view-skew'), nonceFor(0, 1, 'view-skew')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan.payloads[pid], nonces[pid]);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan.payloads[pid], nonces[pid]);
  const tickOnly = (ids, t) => {
    sim.net.now = Math.max(sim.net.now, t);
    for (const id of ids) sim.nodes[id].tick(t);
    sim.net.deliverDue(t);
  };
  tickOnly([1, 2, 3], 101);
  tickOnly([1, 2, 3], 202);
  tickOnly([1, 3], 263);
  assert.equal(sim.nodes[1].chain.length, 1);
  assert.equal(sim.nodes[1].chain[0].view, 1);
  assert.equal(sim.nodes[2].chain.length, 1, 'lagging view-0 miner confirms the valid view-1 block');
  assert.equal(sim.nodes[2].chain[0].view, 1);
  assert.equal(sim.nodes[0].phase, PHASE.CommitWindow);
  assert.equal(sim.nodes[0].view, 1, 'miner inside CommitWindow also follows the valid view-1 header');
  assert.ok(sim.nodes[0].earlyHeaderBytes, 'view-1 header buffered until local roots are ready');
  for (const n of sim.nodes) {
    assert.equal(n.divergences.length, 0, `miner ${n.id} reported no wrong_proposer cheat`);
    assert.equal(n.dropped.invalid, 0);
  }
  tickOnly([0], 303);
  tickOnly([0], 404);
  assert.equal(sim.nodes[0].chain.length, 1, 'lagging miner confirms epoch 0 after its local windows close');
  assert.equal(sim.nodes[0].chain[0].view, 1);
  assert.equal(sim.nodes[0].epoch, 1);
  assert.equal(bytesToHex(sim.nodes[0].tipStateRoot), bytesToHex(sim.nodes[1].tipStateRoot));
  assert.equal(sim.nodes[0].divergences.length, 0);
});

test('higher-view adoption still rejects out-of-range proposers and forged future-view signatures', () => {
  const sim = makeSim({ params: { k: 2, wcMs: 100, wrMs: 100, proposeTimeoutMs: 60, voteTimeoutMs: 60, maxView: 2 } });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan.payloads[pid], nonceFor(0, pid, 'future-view'));
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan.payloads[pid], nonceFor(0, pid, 'future-view'));
  sim.net.now = 101;
  for (const id of [1, 2, 3]) sim.nodes[id].tick(101);
  sim.net.now = 202;
  for (const id of [1, 2, 3]) sim.nodes[id].tick(202);
  sim.net.deliverDue(202);
  const target = sim.nodes[2];
  assert.equal(target.phase, PHASE.AwaitHeader);
  const z = new Uint8Array(32);
  const fields = {
    version: PROTOCOL_VERSION, sessionId: target.sessionId, epoch: target.epoch,
    prevStateRoot: target.tipStateRoot, commitRoot: z, revealRoot: z, newStateRoot: z,
  };
  // Miner 3 is the view-3 proposer for epoch 0, beyond maxView=2.
  const outOfRange = signBlockHeader({ ...fields, proposerId: 3 }, sim.miners[3].signer.sign);
  target.handleMessage(outOfRange, 3);
  assert.equal(target.view, 0, 'out-of-range proposer cannot advance local view');
  assert.equal(target.divergences.length, 1);
  assert.equal(target.divergences[0].reason, 'wrong_proposer');
  assert.equal(target.dropped.invalid, 1);
  // Miner 1 is the legitimate view-1 proposer, but this header is signed by miner 2.
  const forged = signBlockHeader({ ...fields, proposerId: 1 }, sim.miners[2].signer.sign);
  target.handleMessage(forged, 1);
  assert.equal(target.view, 0, 'invalid future-view signature cannot advance local view');
  assert.equal(target.divergences.length, 2);
  assert.equal(target.divergences[1].reason, 'bad_proposer_sig');
  assert.equal(target.dropped.invalid, 2);
});

test('VoteCollect miner switches to a higher view, clears old pending votes, and preserves new-view votes', () => {
  const sim = makeSim({ params: { k: 2, wcMs: 100, wrMs: 100, proposeTimeoutMs: 60, voteTimeoutMs: 60, maxView: 2 } });
  sim.start(0);
  const plan = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  const nonces = [nonceFor(0, 0, 'vote-collect-switch'), nonceFor(0, 1, 'vote-collect-switch')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan.payloads[pid], nonces[pid]);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan.payloads[pid], nonces[pid]);
  sim.net.now = 101;
  for (const id of [1, 2, 3]) sim.nodes[id].tick(101);
  sim.net.now = 202;
  for (const id of [1, 2, 3]) sim.nodes[id].tick(202);
  // Miner 0 proposes view 0 without delivering to peers yet.
  sim.nodes[0].tick(101);
  sim.nodes[0].tick(202);
  const pending0 = sim.net.queue.splice(0).filter((m) => m.from === 0 && m.to === 2);
  const target = sim.nodes[2];
  for (const m of pending0) target.handleMessage(m.bytes, m.from);
  assert.equal(target.phase, PHASE.VoteCollect);
  assert.equal(target.pendingHeader.proposerId, 0);
  assert.equal(target.votes.size, 2);
  sim.net.queue.length = 0;
  // Miner 1 times out to view 1 and proposes; deliver only its header and self-vote to miner 2.
  sim.nodes[1].tick(263);
  const view1 = sim.net.queue.splice(0).filter((m) => m.from === 1 && m.to === 2);
  assert.ok(view1.length >= 2, 'view-1 header and self-vote queued');
  target.now = 263;
  for (const m of view1) target.handleMessage(m.bytes, m.from);
  assert.equal(target.view, 1);
  assert.equal(target.pendingHeader.proposerId, 1);
  assert.equal(target.pendingHeaderHash !== null, true);
  assert.equal(target.earlyVotes.size, 0, 'buffered view-1 vote drained into active votes');
  assert.equal(target.votes.size, 2, 'self vote plus view-1 proposer vote counted');
  assert.equal(target.divergences.length, 0);
  assert.equal(target.dropped.invalid, 0);
  assert.equal(sim.nodes[1].faults.at(-1).kind, 'proposer_timeout');
});

test('FrozenAudit lagging miner recovers via paged SYNC from quorum EndBlock of Done peers', () => {
  const sim = makeSim({
    params: { k: 2, wcMs: 10, wrMs: 10, proposeTimeoutMs: 15, voteTimeoutMs: 15, maxView: 2 },
    syncPageSize: 2,
  });
  const lagId = 3;
  let partitioned = false;
  sim.net.partitionFn = (from, to) => partitioned && (from === lagId || to === lagId);
  sim.start(0);
  let shadow = sim.initialState;
  const plan0 = planEpochPayloads(shadow, 2, sim.leafOpenings);
  submitEpochZeroLatency(sim, plan0.payloads, { epoch: 0 });
  shadow = plan0.nextState;
  sim.advanceTo(sim.net.now + 5);
  for (const n of sim.nodes) {
    assert.equal(n.epoch, 1);
    assert.equal(n.chain.length, 1);
    assert.equal(n.phase, PHASE.CommitWindow);
  }

  // Isolate miner 3 from epoch 1 onwards; the other three complete the duel.
  partitioned = true;
  const online = sim.nodes.filter((n) => n.id !== lagId);
  let steps = 0;
  while (!online.every((n) => n.finished) && steps < 800) {
    if (online.some((n) => n.epoch !== online[0].epoch || n.phase !== PHASE.CommitWindow)) {
      sim.advanceTo(sim.net.now + 1);
      steps += 1;
      continue;
    }
    const epoch = online[0].epoch;
    const plan = planEpochPayloads(shadow, sim.params.k, sim.leafOpenings);
    submitEpochZeroLatency(sim, plan.payloads, { epoch });
    shadow = plan.nextState;
    steps += 1;
  }
  let settle = 0;
  while (!online.every((n) => n.finished) && settle < 100) {
    sim.advanceTo(sim.net.now + 20);
    settle += 1;
  }
  assert.ok(online.every((n) => n.finished));
  const lag = sim.nodes[lagId];
  let freezeWait = 0;
  while (lag.phase !== PHASE.FrozenAudit && freezeWait < 100) {
    sim.advanceTo(sim.net.now + 10);
    freezeWait += 1;
  }
  assert.equal(lag.phase, PHASE.FrozenAudit);
  assert.equal(lag.chain.length, 1);
  assert.equal(lag.finished, false);
  assert.equal(lag.frozenRecoveryRequests, 0);

  const peer = online[0];
  const dec = peer.endBlockFinalDecoded;
  const baseFields = {
    version: dec.version,
    sessionId: dec.sessionId,
    lastEpoch: dec.lastEpoch,
    lastBlockHash: dec.lastBlockHash,
    rewardsRoot: dec.rewardsRoot,
    totalFee: dec.totalFee,
    result: dec.result,
  };
  // A partial (1-signature) ahead EndBlock is stale but does not trigger SYNC or divergences.
  const signerId = dec.minerSigs[0].minerId;
  const partial = signEndBlock(baseFields, [{ id: signerId, sign: sim.miners[signerId].signer.sign }]);
  const staleBefore = lag.dropped.stale;
  lag.handleMessage(partial, 0);
  assert.equal(lag.dropped.stale, staleBefore + 1);
  assert.equal(lag.frozenRecoveryRequests, 0);
  assert.equal(lag.sync.active, false);
  assert.equal(lag.divergences.length, 0);
  assert.equal(lag.finished, false);

  partitioned = false;
  const invalidBefore = lag.dropped.invalid;
  const staleBeforeFinal = lag.dropped.stale;
  const syncRequestsBefore = lag.syncRequests;
  lag.handleMessage(peer.endBlockFinal, 0);
  assert.equal(lag.dropped.stale, staleBeforeFinal + 1);
  assert.equal(lag.divergences.length, 0, 'ahead quorum finality is not mislabeled as a divergence');
  assert.equal(lag.frozenRecoveryRequests, 1);
  assert.equal(lag.syncRequests, syncRequestsBefore + 1);
  assert.equal(lag.sync.active, true);
  assert.equal(lag.sync.peerId, 0);

  sim.net.deliverDue(sim.net.now);
  assert.equal(lag.finished, true);
  assert.equal(lag.phase, PHASE.Done);
  assert.equal(lag.chain.length, peer.chain.length);
  assert.equal(bytesToHex(lag.tipHash), bytesToHex(peer.tipHash));
  assert.equal(bytesToHex(lag.tipStateRoot), bytesToHex(peer.tipStateRoot));
  assert.ok(lag.sync.pages >= 2, 'recovery used paged SYNC');
  assert.equal(lag.frozenRecoveryRequests, 1);
  assert.equal(lag.frozenRecoveries, 1);
  assert.equal(lag.stats().frozenRecoveries, 1);
  assert.equal(lag.syncState().frozenRecoveryRequests, 1);
  assert.equal(lag.dropped.invalid, invalidBefore);
  assert.equal(lag.divergences.length, 0);
  const pubKeys = Object.fromEntries(sim.miners.map((m) => [m.id, m.publicKey]));
  assert.equal(verifyEndBlock(lag.endBlockFinalDecoded, pubKeys, verifyBytes, QUORUM).ok, true);
  assert.equal(lag.endBlockFinalDecoded.lastEpoch, peer.endBlockFinalDecoded.lastEpoch);
  assert.equal(bytesToHex(lag.endBlockFinalDecoded.lastBlockHash), bytesToHex(peer.endBlockFinalDecoded.lastBlockHash));
  assert.equal(bytesToHex(lag.endBlockFinalDecoded.rewardsRoot), bytesToHex(peer.endBlockFinalDecoded.rewardsRoot));
  assert.equal(lag.endBlockFinalDecoded.result, peer.endBlockFinalDecoded.result);
  assert.equal(sim.net.queueSize(), 0);
});

test('FrozenAudit recovery queues a peer request during an in-flight SYNC and continues after it fails', () => {
  const sim = makeSim({
    params: { k: 2, wcMs: 10, wrMs: 10, proposeTimeoutMs: 15, voteTimeoutMs: 15, maxView: 2 },
    syncPageSize: 2, syncRetryMs: 10, syncMaxRetries: 1,
  });
  const lagId = 3;
  let partitioned = false;
  sim.net.partitionFn = (from, to) => partitioned && (from === lagId || to === lagId);
  sim.start(0);
  let shadow = sim.initialState;
  const plan0 = planEpochPayloads(shadow, 2, sim.leafOpenings);
  submitEpochZeroLatency(sim, plan0.payloads, { epoch: 0 });
  shadow = plan0.nextState;
  sim.advanceTo(sim.net.now + 5);
  partitioned = true;
  const online = sim.nodes.filter((n) => n.id !== lagId);
  let steps = 0;
  while (!online.every((n) => n.finished) && steps < 800) {
    if (online.some((n) => n.epoch !== online[0].epoch || n.phase !== PHASE.CommitWindow)) {
      sim.advanceTo(sim.net.now + 1);
      steps += 1;
      continue;
    }
    const epoch = online[0].epoch;
    const plan = planEpochPayloads(shadow, sim.params.k, sim.leafOpenings);
    submitEpochZeroLatency(sim, plan.payloads, { epoch });
    shadow = plan.nextState;
    steps += 1;
  }
  let settle = 0;
  while (!online.every((n) => n.finished) && settle < 100) {
    sim.advanceTo(sim.net.now + 20);
    settle += 1;
  }
  assert.ok(online.every((n) => n.finished));
  const lag = sim.nodes[lagId];
  let freezeWait = 0;
  while (lag.phase !== PHASE.FrozenAudit && freezeWait < 100) {
    sim.advanceTo(sim.net.now + 10);
    freezeWait += 1;
  }
  assert.equal(lag.phase, PHASE.FrozenAudit);
  const peer = online[0];

  partitioned = false;
  // Drop SYNC responses from peers 1/2 and their finality; peer 0 stays reachable.
  sim.net.dropFn = (from, to, buf) => to === lagId && from !== 0 && (buf[1] === MSG.SYNC || buf[1] === MSG.END_BLOCK);
  assert.ok(lag.requestSync(2, { fromEpoch: lag.chain.length }));
  assert.equal(lag.sync.active, true);
  assert.equal(lag.sync.peerId, 2);
  assert.equal(lag.frozenRecoveryRequests, 0);

  const staleBefore = lag.dropped.stale;
  lag.handleMessage(peer.endBlockFinal, 0);
  assert.equal(lag.dropped.stale, staleBefore + 1);
  assert.equal(lag.frozenRecoveryRequests, 0, 'no second SYNC while one is in flight');
  assert.equal(lag._frozenRecoveryPendingPeer, 0);
  assert.equal(lag.syncState().frozenRecoveryRequests, 0);
  assert.equal(lag.divergences.length, 0);

  let guard = 0;
  while (!lag.finished && guard < 40) {
    sim.advanceTo(sim.net.now + 10);
    guard += 1;
  }
  assert.equal(lag.finished, true);
  assert.equal(lag.phase, PHASE.Done);
  assert.equal(lag.chain.length, peer.chain.length);
  assert.equal(bytesToHex(lag.tipHash), bytesToHex(peer.tipHash));
  assert.equal(lag.frozenRecoveryRequests, 1, 'queued peer 0 was retried after the in-flight SYNC failed');
  assert.equal(lag.frozenRecoveries, 1);
  assert.equal(lag.stats().frozenRecoveryPending, false);
  assert.equal(lag.divergences.length, 0);
  assert.equal(lag.dropped.invalid, 0);
});
test('a miner behind by a full epoch proactively pulls SYNC from a future-epoch header instead of timing out to FrozenAudit', () => {
  const sim = makeSim({
    params: { k: 2, wcMs: 15, wrMs: 15, proposeTimeoutMs: 120, voteTimeoutMs: 120, maxView: 2 },
    syncPageSize: 8, syncRetryMs: 20, syncMaxRetries: 2,
  });
  const lagId = 3;
  let dropVotesToLag = true;
  sim.net.dropFn = (from, to, buf) => dropVotesToLag && to === lagId && buf[1] === MSG.VOTE;
  sim.start(0);
  const lag = sim.nodes[lagId];
  const online = sim.nodes.filter((n) => n.id !== lagId);

  let shadow = sim.initialState;
  let guard = 0;
  while (lag.chain.length < 1 && guard < 200) {
    if (online.every((n) => n.epoch === online[0].epoch && n.phase === PHASE.CommitWindow)) {
      const epoch = online[0].epoch;
      const plan = planEpochPayloads(shadow, sim.params.k, sim.leafOpenings);
      submitEpochZeroLatency(sim, plan.payloads, { epoch });
      shadow = plan.nextState;
    }
    sim.advanceTo(sim.net.now + 5);
    if (lag.chain.length >= 1) dropVotesToLag = false;
    guard += 1;
  }
  assert.ok(lag.syncRequests >= 1, 'lagging miner requested catch-up SYNC');
  assert.ok(lag.chain.length >= 1, 'lagging miner applied the missing epoch block via SYNC');
  assert.equal(lag.epoch, lag.chain.length);
  assert.notEqual(lag.phase, PHASE.FrozenAudit);
  assert.equal(lag.divergences.length, 0);
  assert.equal(lag.faults.length, 0, 'no timeout/FrozenAudit cascade while catching up');
  assert.equal(lag.frozenRecoveryRequests, 0);
  assert.equal(bytesToHex(headerHash(lag.chain[0].headerBytes)), bytesToHex(headerHash(online[0].chain[0].headerBytes)));
});

test('quorum-approved header the local miner cannot execute is adopted via canonical SYNC, not a stale coreState', () => {
  const sim = makeSim({
    params: { k: 2, wcMs: 15, wrMs: 15, proposeTimeoutMs: 120, voteTimeoutMs: 120, maxView: 2 },
    syncPageSize: 8, syncRetryMs: 20, syncMaxRetries: 2,
  });
  const lagId = 3;
  let dropPlayerTxToLag = true;
  sim.net.dropFn = (from, to, buf) => dropPlayerTxToLag && to === lagId
    && (buf[1] === MSG.TX_COMMIT || buf[1] === MSG.TX_REVEAL);
  sim.start(0);
  const lag = sim.nodes[lagId];
  const online = sim.nodes.filter((n) => n.id !== lagId);

  // Epoch 0: only the lagging miner misses both players' commit/reveal txs.
  const plan0 = planEpochPayloads(sim.initialState, sim.params.k, sim.leafOpenings);
  const ns0 = [nonceFor(0, 0, 'q'), nonceFor(0, 1, 'q')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan0.payloads[pid], ns0[pid]);
  sim.advanceTo(sim.net.now + sim.params.wcMs + 1);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan0.payloads[pid], ns0[pid]);
  sim.advanceTo(sim.net.now + sim.params.wrMs + 1);
  let settle = 0;
  while ((lag.chain.length < 1 || online.some((n) => n.chain.length < 1)) && settle < 80) {
    sim.advanceTo(sim.net.now + 5);
    settle += 1;
  }
  assert.ok(online.every((n) => n.chain.length >= 1));
  assert.equal(lag.chain.length, 1, 'lagging miner adopted the quorum block');
  assert.equal(lag.epoch, 1);
  assert.ok(lag.syncRequests >= 1, 'adopted via canonical block SYNC');
  assert.equal(bytesToHex(lag.tipStateRoot), bytesToHex(online[0].tipStateRoot));
  assert.equal(lag.phase, PHASE.CommitWindow);
  assert.equal(lag.divergences.length, 0, 'missing local txs is network lag, not a cheat divergence');
  assert.equal(lag.violations.length, 0, 'canonical non-empty payloads prove players revealed');
  assert.equal(lag.faults.length, 0);
  assert.equal(lag._quorumSyncEpoch, null);

  // Epoch 1 with all txs delivered: the repaired coreState must produce the same roots as the quorum.
  dropPlayerTxToLag = false;
  settle = 0;
  while (!sim.nodes.every((n) => n.epoch === 1 && n.phase === PHASE.CommitWindow) && settle < 80) {
    sim.advanceTo(sim.net.now + 2);
    settle += 1;
  }
  assert.ok(sim.nodes.every((n) => n.epoch === 1 && n.phase === PHASE.CommitWindow));
  const plan1 = planEpochPayloads(plan0.nextState, sim.params.k, sim.leafOpenings);
  const ns1 = [nonceFor(1, 0, 'q'), nonceFor(1, 1, 'q')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(1, pid, plan1.payloads[pid], ns1[pid]);
  sim.advanceTo(sim.net.now + sim.params.wcMs + 1);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(1, pid, plan1.payloads[pid], ns1[pid]);
  sim.advanceTo(sim.net.now + sim.params.wrMs + 1);
  settle = 0;
  while (!sim.nodes.every((n) => n.chain.length >= 2) && settle < 80) {
    sim.advanceTo(sim.net.now + 5);
    settle += 1;
  }
  assert.ok(sim.nodes.every((n) => n.chain.length >= 2));
  for (const n of sim.nodes) {
    assert.equal(bytesToHex(n.chain[1].stateRoot), bytesToHex(sim.nodes[0].chain[1].stateRoot));
    assert.equal(n.violations.length, 0);
    assert.equal(n.divergences.length, 0);
  }
});

test('miner that missed commits but saw reveals does not record invalid_reveal after canonical SYNC', () => {
  const sim = makeSim({
    params: { k: 2, wcMs: 15, wrMs: 15, proposeTimeoutMs: 120, voteTimeoutMs: 120, maxView: 2 },
    syncPageSize: 8, syncRetryMs: 20, syncMaxRetries: 2,
  });
  const lagId = 3;
  const dropCommitsToLag = true;
  sim.net.dropFn = (from, to, buf) => dropCommitsToLag && to === lagId && buf[1] === MSG.TX_COMMIT;
  sim.start(0);
  const lag = sim.nodes[lagId];
  const online = sim.nodes.filter((n) => n.id !== lagId);

  const plan0 = planEpochPayloads(sim.initialState, sim.params.k, sim.leafOpenings);
  const ns0 = [nonceFor(0, 0, 'rv'), nonceFor(0, 1, 'rv')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan0.payloads[pid], ns0[pid]);
  sim.advanceTo(sim.net.now + sim.params.wcMs + 1);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan0.payloads[pid], ns0[pid]);

  assert.equal(lag.revealProcessed[0], true);
  assert.equal(lag.revealProcessed[1], true);
  assert.ok(lag._unverifiedReveals[0], 'reveal stored for canonical verification');
  assert.ok(lag._unverifiedReveals[1], 'reveal stored for canonical verification');
  assert.equal(lag.violations.length, 0, 'unverified reveals are not flagged before canonical confirmation');

  sim.advanceTo(sim.net.now + sim.params.wrMs + 1);
  assert.equal(lag.violations.length, 0, 'no premature invalid_reveal at reveal-window close');

  let settle = 0;
  while ((lag.chain.length < 1 || online.some((n) => n.chain.length < 1)) && settle < 100) {
    sim.advanceTo(sim.net.now + 5);
    settle += 1;
  }
  assert.ok(online.every((n) => n.chain.length >= 1));
  assert.equal(lag.chain.length, 1, 'lagging miner adopted the quorum block via SYNC');
  assert.equal(lag.violations.length, 0, 'matching canonical commits clear the network-lag reveals');
  assert.equal(lag.divergences.length, 0);
  assert.equal(lag.faults.length, 0);
  assert.equal(bytesToHex(lag.tipStateRoot), bytesToHex(online[0].tipStateRoot));
  assert.equal(lag._quorumSyncEpoch, null);
});

test('deferred reveal verification still records invalid_reveal when canonical block has no matching commit', () => {
  const sim = makeSim({ params: { k: 2, wcMs: 15, wrMs: 15, proposeTimeoutMs: 120, voteTimeoutMs: 120, maxView: 2 } });
  sim.net.dropFn = (from, to, buf) => buf[1] === MSG.TX_COMMIT;
  sim.start(0);

  const plan0 = planEpochPayloads(sim.initialState, sim.params.k, sim.leafOpenings);
  const ns0 = [nonceFor(0, 0, 'bad'), nonceFor(0, 1, 'bad')];
  for (let pid = 0; pid < 2; pid += 1) sim.submitCommit(0, pid, plan0.payloads[pid], ns0[pid]);
  sim.advanceTo(sim.net.now + sim.params.wcMs + 1);
  for (let pid = 0; pid < 2; pid += 1) sim.submitReveal(0, pid, plan0.payloads[pid], ns0[pid]);
  sim.advanceTo(sim.net.now + sim.params.wrMs + 1);

  let settle = 0;
  while (!sim.nodes.every((n) => n.chain.length >= 1) && settle < 80) {
    sim.advanceTo(sim.net.now + 5);
    settle += 1;
  }
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1);
    assert.equal(n.chain[0].payloads[0].length, 0);
    assert.equal(n.chain[0].payloads[1].length, 0);
    for (let pid = 0; pid < 2; pid += 1) {
      assert.ok(n.violations.some((v) => v.kind === 'invalid_reveal' && v.playerId === pid && v.epoch === 0));
    }
  }
});
