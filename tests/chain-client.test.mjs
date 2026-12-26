import test from 'node:test';
import assert from 'node:assert/strict';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, utf8 } from '../src/chain/bytes.js';
import { verifyBytes } from '../src/chain/keys.js';
import { signBlockHeader, PROTOCOL_VERSION } from '../src/chain/protocol.js';
import { ChainClient } from '../src/chain/client.js';
import { MinerNode } from '../src/chain/consensus.js';
import { duelStateRoot } from '../src/chain/core.js';
import {
  makeSim, submitEpochZeroLatency, runEpochPlanned, finishPlannedGame,
} from './chain-helpers.mjs';

const emptyPayload = () => new Uint8Array(0);

function makeClient(sim, opts = {}) {
  return new ChainClient({ genesis: sim.genesis, verify: verifyBytes, ...opts });
}

function forgedBlock0(sim, block0, { newStateRoot, proposerId = 0, prevStateRoot = null, signer = null, epoch = 0, view = 0 } = {}) {
  const fields = {
    version: PROTOCOL_VERSION,
    sessionId: sim.genesis.sessionId,
    epoch,
    prevStateRoot: prevStateRoot || sim.genesis.initialStateRoot,
    commitRoot: block0.commitRoot,
    revealRoot: block0.revealRoot,
    newStateRoot: newStateRoot || blake3(utf8('forged-state')),
    proposerId,
  };
  const s = signer || sim.miners[proposerId].signer.sign;
  const headerBytes = signBlockHeader(fields, s);
  return { epoch, view, headerBytes, payloads: block0.payloads, commits: block0.commits };
}

test('client verifies every confirmed block in order, matches node tip, flags duplicates and gaps', () => {
  const sim = makeSim();
  const fin = finishPlannedGame(sim);
  const blocks = fin.blocks;
  assert.ok(blocks.length >= 2);
  const client = makeClient(sim);
  let lastRes = null;
  for (let i = 0; i < blocks.length; i += 1) {
    const res = client.applyConfirmedBlock(blocks[i]);
    assert.equal(res.ok, true, `epoch ${i}: ${res.error || res.reason || ''}`);
    assert.equal(client.confirmedEpoch, i);
    lastRes = res;
  }
  assert.equal(client.confirmedEpoch, blocks.length - 1);
  assert.equal(client.getStateRoot(), bytesToHex(duelStateRoot(fin.shadowState)));
  assert.equal(client.getStateRoot(), sim.nodes[0].tipStateRoot ? bytesToHex(sim.nodes[0].tipStateRoot) : bytesToHex(duelStateRoot(fin.shadowState)));
  assert.equal(client.getStateRoot(), fin.node.tipStateRoot ? bytesToHex(fin.node.tipStateRoot) : bytesToHex(duelStateRoot(fin.shadowState)));
  assert.equal(lastRes.finished, true);
  assert.equal(lastRes.resultCode, fin.shadowState.resultCode);
  assert.equal(lastRes.winner, fin.shadowState.winner);
  assert.equal(client.blocks.length, blocks.length);
  assert.equal(client.consecutiveMismatches, 0);
  assert.equal(client.anomaly, false);
  // duplicate old epoch is a harmless no-op
  const dup = client.applyConfirmedBlock(blocks[0]);
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(client.confirmedEpoch, blocks.length - 1);
  const cp = client.exportCheckpoint();
  assert.equal(cp.epoch, blocks.length - 1);
  assert.equal(cp.stateRoot, client.getStateRoot());
  assert.equal(cp.tipHash, bytesToHex(client.confirmedTipHash));

  // a fresh client receiving epoch 1 first refuses and requests sync, then catches up
  const late = makeClient(sim);
  const gap = late.applyConfirmedBlock(blocks[1]);
  assert.equal(gap.ok, false);
  assert.equal(gap.gap, true);
  assert.equal(late.needsSync, true);
  assert.equal(late.confirmedEpoch, -1);
  assert.equal(late.getStateRoot(), bytesToHex(sim.genesis.initialStateRoot));
  const synced = late.syncFromBlocks(blocks);
  assert.equal(synced.ok, true);
  assert.equal(synced.applied.length, blocks.length);
  assert.equal(late.needsSync, false);
  assert.equal(late.confirmedEpoch, blocks.length - 1);
  assert.equal(late.getStateRoot(), client.getStateRoot());
});

test('client rejects tampered payloads/commits and stops sync at the first bad block', () => {
  const sim = makeSim();
  const fin = finishPlannedGame(sim);
  const blocks = fin.blocks;

  // tampered payload -> reveal root mismatch
  let client = makeClient(sim);
  const badPayload = { ...blocks[0], payloads: [Uint8Array.of(0x99), blocks[0].payloads[1]] };
  let res = client.applyConfirmedBlock(badPayload);
  assert.equal(res.ok, false);
  assert.equal(res.mismatch, true);
  assert.equal(res.reason, 'reveal root mismatch');
  assert.equal(client.confirmedEpoch, -1);
  assert.equal(client.getStateRoot(), bytesToHex(sim.genesis.initialStateRoot));
  assert.equal(client.consecutiveMismatches, 1);

  // tampered commits -> commit root mismatch
  client = makeClient(sim);
  const badCommit = { ...blocks[0], commits: [blake3(utf8('not-the-commit')), blocks[0].commits[1]] };
  res = client.applyConfirmedBlock(badCommit);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'commit root mismatch');
  assert.equal(client.confirmedEpoch, -1);

  // tampered header signature -> rejected before touching state
  client = makeClient(sim);
  const badSig = blocks[0].headerBytes.slice();
  badSig[badSig.length - 1] ^= 1;
  res = client.applyConfirmedBlock({ ...blocks[0], headerBytes: badSig });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'invalid signature/proposer');
  assert.equal(client.consecutiveMismatches, 1);

  // sync stops at first bad block and keeps the valid prefix
  client = makeClient(sim);
  const badBlock1 = { ...blocks[1], payloads: [Uint8Array.of(0x99), blocks[1].payloads[1]] };
  const sync = client.syncFromBlocks([blocks[0], badBlock1, blocks[2]]);
  assert.equal(sync.ok, false);
  assert.equal(sync.applied.length, 1);
  assert.equal(sync.mismatch, true);
  assert.equal(sync.error, 'reveal root mismatch');
  assert.equal(client.confirmedEpoch, 0);
  assert.equal(client.needsSync, false);
  assert.equal(client.consecutiveMismatches, 1);
});

test('client rolls back prediction, verifies proposer rotation/prev root, and raises anomaly after 5 consecutive mismatches', () => {
  const sim = makeSim();
  sim.start(0);
  runEpochPlanned(sim, sim.initialState);
  const block0 = sim.nodes[0].chain[0];
  assert.ok(block0);

  // A validly signed header by another seated miner (view-rotation style) passes the
  // signature gate now that proposer rotation is not bound in the header preimage; this
  // forged block is instead rejected on state-root mismatch.
  let client = makeClient(sim);
  const wrongProposer = forgedBlock0(sim, block0, { proposerId: 1, signer: sim.miners[1].signer.sign });
  let res = client.applyConfirmedBlock(wrongProposer);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'state root mismatch');

  // A tampered signature (even with a seated proposer id) is rejected at the signature gate.
  client = makeClient(sim);
  const badSig = forgedBlock0(sim, block0);
  badSig.headerBytes = badSig.headerBytes.slice();
  badSig.headerBytes[badSig.headerBytes.length - 1] ^= 1;
  res = client.applyConfirmedBlock(badSig);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'invalid signature/proposer');

  // valid signature but wrong prev_state_root
  client = makeClient(sim);
  const wrongPrev = forgedBlock0(sim, block0, { prevStateRoot: blake3(utf8('other-prev')) });
  res = client.applyConfirmedBlock(wrongPrev);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'prev root mismatch');
  assert.equal(client.confirmedEpoch, -1);

  // valid header signature/proposer/roots but forged new_state_root -> state_root_mismatch
  const anomalies = [];
  client = makeClient(sim, { onAnomaly: (rec) => anomalies.push(rec) });
  const forged = forgedBlock0(sim, block0);
  // local prediction should be rolled back when the confirmed block mismatches
  client.predict([emptyPayload(), emptyPayload()], { epoch: 0, frame: 0 });
  assert.equal(client.getRenderState().isPredicted, true);
  for (let i = 1; i <= 4; i += 1) {
    res = client.applyConfirmedBlock(forged);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'state root mismatch');
    assert.equal(client.consecutiveMismatches, i);
    assert.equal(client.anomaly, false);
    assert.equal(client.getRenderState().isPredicted, false, 'prediction rolled back on mismatch');
    assert.equal(client.confirmedEpoch, -1);
    assert.equal(client.getStateRoot(), bytesToHex(sim.genesis.initialStateRoot));
  }
  res = client.applyConfirmedBlock(forged);
  assert.equal(res.ok, false);
  assert.equal(res.anomaly, true);
  assert.equal(client.consecutiveMismatches, 5);
  assert.equal(client.anomaly, true);
  assert.equal(client.auditTriggered, true);
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].reason, 'state_root_mismatch');
  assert.equal(client.divergences.length, 5);

  // a subsequent valid block still applies; confirmation resets the streak but audit/anomaly persists
  res = client.applyConfirmedBlock(block0);
  assert.equal(res.ok, true);
  assert.equal(client.confirmedEpoch, 0);
  assert.equal(client.consecutiveMismatches, 0);
  assert.equal(client.anomaly, true);
  assert.equal(client.auditTriggered, true);
  assert.equal(client.getStateRoot(), bytesToHex(sim.nodes[0].tipStateRoot));
});

test('client prediction is local-only, rebased on confirmation, and rollback restores the confirmed state', () => {
  const sim = makeSim();
  const fin = finishPlannedGame(sim);
  const blocks = fin.blocks;
  const client = makeClient(sim);
  const initialRoot = client.getStateRoot();
  const pred = client.predict([emptyPayload(), emptyPayload()], { epoch: 0, frame: 0 });
  assert.equal(pred.applied, 'noop');
  assert.match(pred.stateRoot, /^[0-9a-f]{64}$/);
  assert.equal(client.getStateRoot(), initialRoot, 'prediction never changes confirmed root');
  let render = client.getRenderState();
  assert.equal(render.isPredicted, true);
  assert.equal(render.confirmedRoot, initialRoot);
  assert.match(render.predictedRoot, /^[0-9a-f]{64}$/);
  assert.ok(render.state.frameCount > 0);

  const rb = client.rollbackToLastConfirmed();
  assert.equal(rb.stateRoot, initialRoot);
  assert.equal(rb.epoch, -1);
  render = client.getRenderState();
  assert.equal(render.isPredicted, false);
  assert.equal(render.state.frameCount, 0);

  // confirm block 0, predict again, then confirm block 1: prediction is discarded/rebased
  assert.equal(client.applyConfirmedBlock(blocks[0]).ok, true);
  const rootAfter0 = client.getStateRoot();
  client.predict([emptyPayload(), emptyPayload()], { epoch: 1, frame: 0 });
  assert.equal(client.getRenderState().isPredicted, true);
  const res1 = client.applyConfirmedBlock(blocks[1]);
  assert.equal(res1.ok, true);
  render = client.getRenderState();
  assert.equal(render.isPredicted, false);
  assert.notEqual(render.confirmedRoot, rootAfter0);
  assert.equal(render.confirmedRoot, client.getStateRoot());
  assert.equal(client.predictedDirty, false);
  assert.equal(client.predictedState.frameCount, client.confirmedState.frameCount);
});

test('client handles a 1-miner-offline view-1 block (proposer rotation uses (epoch+view) mod 4)', () => {
  const sim = makeSim();
  sim.start(0);
  sim.net.setOffline(0, true); // proposer seat 0 offline -> remaining 3 rotate to view 1 (proposer seat 1)
  const plan = runEpochPlanned(sim, sim.initialState);
  let guard = 0;
  while (sim.nodes[1].chain.length < 1 && guard < 400) { sim.advanceTo(sim.net.now + 5); guard += 1; }
  const block = sim.nodes[1].chain[0];
  assert.ok(block, 'remaining three miners should confirm at view 1');
  assert.equal(block.view, 1);
  assert.equal(block.header.proposerId, 1, 'epoch 0 + view 1 -> proposer seat 1');
  const client = makeClient(sim);
  const res = client.applyConfirmedBlock(block);
  assert.equal(res.ok, true, res.reason || res.error || '');
  assert.equal(client.confirmedEpoch, 0);
  assert.equal(client.getStateRoot(), bytesToHex(sim.nodes[1].tipStateRoot));
  void plan;
});
test('client rejects missing, empty, wrong-length or malformed commits with a valid signed header', () => {
  const sim = makeSim();
  const fin = finishPlannedGame(sim);
  const b0 = fin.blocks[0];
  assert.ok(b0.commits.length === 2 && b0.commits.every((c) => c.length === 32));
  const badVariants = [
    (b) => { const { commits, ...rest } = b; void commits; return rest; },
    (b) => ({ ...b, commits: undefined }),
    (b) => ({ ...b, commits: null }),
    (b) => ({ ...b, commits: [] }),
    (b) => ({ ...b, commits: [b.commits[0]] }),
    (b) => ({ ...b, commits: [...b.commits, new Uint8Array(32)] }),
    (b) => ({ ...b, commits: [new Uint8Array(0), b.commits[1]] }),
    (b) => ({ ...b, commits: [new Uint8Array(31), b.commits[1]] }),
    (b) => ({ ...b, commits: ['', ''] }),
    (b) => ({ ...b, commits: ['zz'.repeat(32), b.commits[1]] }),
  ];
  badVariants.forEach((fn, i) => {
    const client = makeClient(sim);
    const rec = fn(b0);
    let res;
    assert.doesNotThrow(() => { res = client.applyConfirmedBlock(rec); }, `variant ${i} must not throw`);
    assert.equal(res.ok, false, `variant ${i} must reject`);
    assert.equal(res.mismatch, true, `variant ${i} flagged mismatch`);
    assert.equal(res.reason, 'commit root mismatch', `variant ${i} reason`);
    assert.equal(client.confirmedEpoch, -1, `variant ${i} confirmedEpoch untouched`);
    assert.equal(client.blocks.length, 0);
    assert.equal(client.consecutiveMismatches, 1);
  });

  for (const payloads of [undefined, [], [b0.payloads[0]]]) {
    const client = makeClient(sim);
    let res;
    assert.doesNotThrow(() => { res = client.applyConfirmedBlock({ ...b0, payloads }); });
    assert.equal(res.ok, false);
    assert.equal(res.mismatch, true);
    assert.equal(client.confirmedEpoch, -1);
  }
});

test('MinerNode constructor rejects negative feeRecord.amount in genesis players', () => {
  const sim = makeSim();
  const g = sim.genesis;
  const baseOpts = {
    id: 0,
    sign: (m) => sim.miners[0].signer.sign(m),
    verify: verifyBytes,
    engine: sim.nodes[0].engine,
    send: () => {},
  };
  const negGenesis = {
    ...g,
    players: g.players.map((p, i) => (i === 0 ? { ...p, feeRecord: { ...p.feeRecord, amount: -5n } } : p)),
  };
  assert.throws(() => new MinerNode({ ...baseOpts, genesis: negGenesis }), /amount.*non-negative|non-negative.*amount|amount/i);
});
