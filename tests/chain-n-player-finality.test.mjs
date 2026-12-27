import test from 'node:test';
import assert from 'node:assert/strict';

import { bytesToHex, bytesEqual } from '../src/chain/bytes.js';
import { signBytes, verifyBytes } from '../src/chain/keys.js';
import {
  END_RESULT, PROTOCOL_VERSION, encodeEndBlock, decodeEndBlock, encodeEndBlockPreimage,
  verifyEndBlock, sameEndBlockFields,
} from '../src/chain/protocol.js';
import { MinerNode, PHASE, QUORUM } from '../src/chain/consensus.js';
import {
  buildPartyGenesis, createPartyNodes, runPartyEpochs, waitForDone,
  makeMockNEngine, partyTestParams,
} from './chain-party-helpers.mjs';
import { makeSim } from './chain-helpers.mjs';

function makeEngine(opts = {}) {
  return makeMockNEngine(2, { finishEpoch: 2, ...opts });
}

function fieldsOf(decoded, overrides = {}) {
  return {
    version: decoded.version,
    sessionId: decoded.sessionId,
    lastEpoch: decoded.lastEpoch,
    lastBlockHash: decoded.lastBlockHash,
    rewardsRoot: decoded.rewardsRoot,
    totalFee: decoded.totalFee,
    result: decoded.result,
    outcomeCommit: decoded.outcomeCommit === true,
    winnerSeat: decoded.winnerSeat,
    ...overrides,
  };
}

function runToFinality(engineOpts = {}) {
  const engine = makeEngine(engineOpts);
  const initialState = { epoch: 0, slots: [0, 0], finishEpoch: 2, winnerSeat: 3 };
  const genesisInfo = buildPartyGenesis({ R: 2, engine, initialState, seedLabel: `finality-${engineOpts.draw ? 'draw' : 'normal'}` });
  const { net, nodes } = createPartyNodes({
    R: 2, genesis: genesisInfo.genesis, engine, minerKeys: genesisInfo.minerKeys,
    params: partyTestParams(), finalityPush: false,
  });
  runPartyEpochs({
    R: 2, genesis: genesisInfo.genesis, engine, minerKeys: genesisInfo.minerKeys,
    playerKeys: genesisInfo.playerKeys, sessionId: genesisInfo.sessionId, nodes, net, epochs: 2,
  });
  waitForDone(net, nodes);
  return { ...genesisInfo, engine, net, nodes };
}

test('outcomeCommit EndBlock (normal): 99B preimage with winnerSeat 3 and quorum signatures', () => {
  const { nodes, minerKeys, engine } = runToFinality();
  const live = nodes[0];
  assert.equal(live.phase, PHASE.Done);
  const decoded = decodeEndBlock(live.endBlockFinal);
  assert.equal(decoded.outcomeCommit, true);
  assert.equal(decoded.winnerSeat, 3);
  assert.equal(decoded.result, END_RESULT.NORMAL);
  assert.equal(decoded.preimage.length, 99);
  assert.equal(decoded.lastEpoch, 1);
  for (const n of nodes) {
    const d = decodeEndBlock(n.endBlockFinal);
    assert.equal(d.outcomeCommit, true);
    assert.equal(bytesToHex(d.preimage), bytesToHex(decoded.preimage));
  }
  const pubById = Object.fromEntries(minerKeys.map((kp, i) => [i, kp.publicKey]));
  const check = verifyEndBlock(decoded, pubById, verifyBytes, QUORUM);
  assert.equal(check.ok, true);
  assert.ok(check.valid >= 3);

  // A node that arrives at the same state through the SYNC path produces the byte-identical preimage.
  const syncNode = new MinerNode({
    id: 1,
    sign: (m) => signBytes(minerKeys[1].privateKey, m),
    verify: verifyBytes,
    genesis: live.genesis,
    engine,
    send: () => {},
    finalityPush: false,
  });
  syncNode.started = true;
  syncNode.phase = PHASE.EndSettlement;
  syncNode.coreState = engine.cloneState(live.coreState);
  syncNode.chain = live.chain.map((b) => ({ ...b }));
  syncNode.rewards = live.rewards.map((r) => ({ ...r }));
  syncNode.tipHash = live.tipHash.slice();
  syncNode.tipStateRoot = live.tipStateRoot.slice();
  syncNode._startEndBlock(live.finalResult.resultCode);
  assert.equal(syncNode.endBlockBase.outcomeCommit, true);
  assert.equal(syncNode.endBlockBase.winnerSeat, 3);
  assert.equal(bytesToHex(encodeEndBlockPreimage(syncNode.endBlockBase)), bytesToHex(decoded.preimage));
});

test('outcomeCommit EndBlock (draw): result 2 uses winnerSeat 255', () => {
  const { nodes } = runToFinality({ draw: true });
  const decoded = decodeEndBlock(nodes[0].endBlockFinal);
  assert.equal(decoded.outcomeCommit, true);
  assert.equal(decoded.result, END_RESULT.DRAW);
  assert.equal(decoded.winnerSeat, 255);
  assert.equal(decoded.preimage.length, 99);
  assert.equal(decoded.result === 2 && decoded.winnerSeat === 255, true);
});

test('partial EndBlocks with different winnerSeat are rejected and never merged', () => {
  const { nodes, engine, minerKeys } = runToFinality();
  const live = nodes[0];
  const decoded = decodeEndBlock(live.endBlockFinal);

  // A node whose own base claims winnerSeat 2 (and is still in EndSettlement).
  const nodeB = new MinerNode({
    id: 1,
    sign: (m) => signBytes(minerKeys[1].privateKey, m),
    verify: verifyBytes,
    genesis: live.genesis,
    engine,
    send: () => {},
    finalityPush: false,
  });
  nodeB.started = true;
  nodeB.phase = PHASE.EndSettlement;
  nodeB.coreState = engine.cloneState(live.coreState);
  nodeB.chain = live.chain.map((b) => ({ ...b }));
  nodeB.rewards = live.rewards.map((r) => ({ ...r }));
  nodeB.tipHash = live.tipHash.slice();
  nodeB.tipStateRoot = live.tipStateRoot.slice();
  const base2 = fieldsOf(decoded, { winnerSeat: 2 });
  const pre2 = encodeEndBlockPreimage(base2);
  nodeB.endBlockBase = base2;
  nodeB.endBlockSigs = new Map([[1, signBytes(minerKeys[1].privateKey, pre2)]]);

  // Competing partial from miner 2 claiming winnerSeat 3, validly signed for its own preimage.
  const base3 = fieldsOf(decoded, { winnerSeat: 3 });
  const pre3 = encodeEndBlockPreimage(base3);
  const sig3 = signBytes(minerKeys[2].privateKey, pre3);
  const competing = encodeEndBlock({ ...base3, minerSigs: [{ minerId: 2, sig: sig3 }] });
  const invalidBefore = nodeB.dropped.invalid;
  nodeB.handleMessage(competing, 2);
  assert.equal(nodeB.endBlockSigs.has(2), false, 'signature from a different winnerSeat must not merge');
  assert.equal(nodeB.endBlockSigs.size, 1);
  assert.ok(nodeB.divergences.some((d) => d.reason === 'endblock_fields_mismatch'));
  assert.ok(nodeB.dropped.invalid > invalidBefore);

  // Same winnerSeat partial is accepted and merged.
  const sameSeatBase = fieldsOf(decoded, { winnerSeat: 2 });
  const preSame = encodeEndBlockPreimage(sameSeatBase);
  const sigSame = signBytes(minerKeys[2].privateKey, preSame);
  nodeB.handleMessage(encodeEndBlock({ ...sameSeatBase, minerSigs: [{ minerId: 2, sig: sigSame }] }), 2);
  assert.equal(nodeB.endBlockSigs.has(2), true);

  // sameEndBlockFields agrees with the merge guard.
  assert.equal(sameEndBlockFields(base2, base3), false);
  assert.equal(sameEndBlockFields(base2, sameSeatBase), true);
});

test('outcomeCommit format admission guard rejects mixed 95B/99B EndBlocks', () => {
  const { nodes, engine, minerKeys, genesis } = runToFinality();
  const live = nodes[0];
  const decoded = decodeEndBlock(live.endBlockFinal);

  // Party node receives a legacy 95B EndBlock with the same session -> dropped.invalid, no merge.
  const partyNode = new MinerNode({
    id: 2,
    sign: (m) => signBytes(minerKeys[2].privateKey, m),
    verify: verifyBytes,
    genesis,
    engine,
    send: () => {},
    finalityPush: false,
  });
  partyNode.started = true;
  partyNode.phase = PHASE.EndSettlement;
  partyNode.coreState = engine.cloneState(live.coreState);
  partyNode.chain = live.chain.map((b) => ({ ...b }));
  partyNode.tipHash = live.tipHash.slice();
  partyNode.tipStateRoot = live.tipStateRoot.slice();
  const legacyFields = {
    version: PROTOCOL_VERSION, sessionId: decoded.sessionId, lastEpoch: decoded.lastEpoch,
    lastBlockHash: decoded.lastBlockHash, rewardsRoot: decoded.rewardsRoot,
    totalFee: decoded.totalFee, result: END_RESULT.NORMAL,
  };
  const legacyPre = encodeEndBlockPreimage(legacyFields);
  assert.equal(legacyPre.length, 95);
  const legacyBytes = encodeEndBlock({
    ...legacyFields,
    minerSigs: [{ minerId: 1, sig: signBytes(minerKeys[1].privateKey, legacyPre) }],
  });
  const invalidBefore = partyNode.dropped.invalid;
  partyNode.handleMessage(legacyBytes, 1);
  assert.equal(partyNode.dropped.invalid, invalidBefore + 1);
  assert.equal(partyNode.endBlockSigs.size, 0);
  assert.equal(partyNode.endBlockBase, null);
  assert.equal(partyNode.phase, PHASE.EndSettlement);

  // Default (Duel) node receives a party 99B EndBlock -> dropped.invalid, no merge/state change.
  const sim = makeSim();
  const duelNode = sim.nodes[0];
  duelNode.started = true;
  duelNode.phase = PHASE.EndSettlement;
  const partyFields = {
    version: PROTOCOL_VERSION, sessionId: sim.genesis.sessionId, lastEpoch: 0,
    lastBlockHash: sim.genesisHash, rewardsRoot: decoded.rewardsRoot,
    totalFee: 15n, result: END_RESULT.NORMAL, outcomeCommit: true, winnerSeat: 0,
  };
  const partyPre = encodeEndBlockPreimage(partyFields);
  const partyBytes = encodeEndBlock({
    ...partyFields,
    minerSigs: [{ minerId: 0, sig: signBytes(sim.miners[0].keyPair.privateKey, partyPre) }],
  });
  const duelInvalidBefore = duelNode.dropped.invalid;
  duelNode.handleMessage(partyBytes, 1);
  assert.equal(duelNode.dropped.invalid, duelInvalidBefore + 1);
  assert.equal(duelNode.endBlockBase, null);
  assert.equal(duelNode.endBlockSigs.size, 0);
});

test('result 0 with winnerSeatOf returning 255 refuses to sign and throws', () => {
  const engine = makeEngine({ badWinnerSeat: true });
  const initialState = { epoch: 0, slots: [0, 0], finishEpoch: 2, winnerSeat: 3 };
  const info = buildPartyGenesis({ R: 2, engine, initialState, seedLabel: 'finality-bad-seat' });
  const sent = [];
  const node = new MinerNode({
    id: 0,
    sign: (m) => signBytes(info.minerKeys[0].privateKey, m),
    verify: verifyBytes,
    genesis: info.genesis,
    engine,
    send: (bytes) => sent.push(bytes),
    finalityPush: false,
  });
  node.started = true;
  node.phase = PHASE.EndSettlement;
  node.coreState = { ...initialState, epoch: 2 };
  node.chain = [{
    epoch: 1, hash: new Uint8Array(32).fill(0xab),
  }];
  assert.throws(() => node._startEndBlock(END_RESULT.NORMAL), /missing winner seat at finality/);
  assert.equal(node.endBlockBase, null);
  assert.equal(sent.length, 0, 'must not broadcast any EndBlock when winner seat is missing');
  // draw result is still allowed (255 sentinel) — no throw
  node.endBlockSigs = new Map();
  node._startEndBlock(END_RESULT.DRAW);
  assert.equal(node.endBlockBase.winnerSeat, 255);
  assert.equal(node.endBlockBase.result, END_RESULT.DRAW);
  assert.equal(sent.length, 1);
});