import test from 'node:test';
import assert from 'node:assert/strict';

import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, utf8 } from '../src/chain/bytes.js';
import { signBytes, verifyBytes } from '../src/chain/keys.js';
import {
  PROTOCOL_VERSION, signBlockHeader, computeCommitHash, computeCommitRoot, computeRevealRoot,
} from '../src/chain/protocol.js';
import { ChainClient, applyVerifiedBlockToState } from '../src/chain/client.js';
import { buildPartyGenesis, makeMockNEngine, partyTestParams } from './chain-party-helpers.mjs';

const R = 5;

function setupClientFixture() {
  const engine = makeMockNEngine(R, { finishEpoch: 4 });
  const initialState = { epoch: 0, slots: new Array(R).fill(0), finishEpoch: 4, winnerSeat: 2 };
  const info = buildPartyGenesis({ R, engine, initialState, seedLabel: 'client-5p' });
  const { genesis, sessionId, minerKeys, initialStateRoot } = info;
  const minerIds = genesis.miners.map((m) => m.id);
  const minerPubKeys = Object.fromEntries(minerKeys.map((kp, i) => [i, kp.publicKey]));
  const k = partyTestParams().k;

  function buildRecords() {
    const records = [];
    let state = engine.cloneState(initialState);
    let prevRoot = initialStateRoot.slice();
    const views = [0, 0, 2, 0];
    for (let e = 0; e < 4; e += 1) {
      const payloads = Array.from({ length: R }, (_, pid) => new Uint8Array([((e * 13 + pid * 7) % 200) + 1, pid]));
      const nonces = Array.from({ length: R }, (_, pid) => blake3(utf8(`client-nonce:${e}:${pid}`)).slice(0, 16));
      const commits = payloads.map((p, pid) => computeCommitHash(sessionId, e, pid, p, nonces[pid]));
      const commitRoot = computeCommitRoot(sessionId, e, commits, R);
      const revealRoot = computeRevealRoot(payloads, R);
      const exec = engine.execute(engine.cloneState(state), { epoch: e, k, playerPayloads: payloads });
      const view = views[e];
      const proposerId = minerIds[(e + view) % minerIds.length];
      const fields = {
        version: PROTOCOL_VERSION, sessionId, epoch: e, prevStateRoot: prevRoot,
        commitRoot, revealRoot, newStateRoot: exec.stateRoot, proposerId,
      };
      const headerBytes = signBlockHeader(fields, (m) => signBytes(minerKeys[proposerId].privateKey, m));
      records.push({ epoch: e, view, headerBytes, payloads, commits });
      state = exec.state;
      prevRoot = exec.stateRoot.slice();
    }
    return { records, finalState: state, finalRoot: prevRoot };
  }

  return { engine, initialState, info, genesis, sessionId, minerKeys, minerIds, minerPubKeys, k, buildRecords };
}

function makePlainStateObj(f, opts = {}) {
  return {
    sessionId: f.sessionId,
    playerCount: R,
    k: f.k,
    minerIds: f.minerIds,
    minerPubKeys: f.minerPubKeys,
    confirmedState: f.engine.cloneState(f.initialState),
    confirmedEpoch: -1,
    confirmedTipHash: blake3(f.genesis.preimage),
    confirmedStateRoot: f.info.initialStateRoot.slice(),
    blocks: [],
    consecutiveMismatches: 0,
    anomaly: false,
    auditTriggered: false,
    needsSync: false,
    mismatchThreshold: 5,
    predictedState: null,
    predictedDirty: false,
    onAnomaly: null,
    divergences: [],
    ...opts,
  };
}

test('ChainClient (R=5) verifies 5-payload blocks, accepts signed view-2 proposer, exposes new block fields', () => {
  const f = setupClientFixture();
  const { records, finalRoot } = f.buildRecords();
  const client = new ChainClient({ genesis: f.genesis, verify: verifyBytes, engine: f.engine });
  assert.equal(client.playerCount, R);

  let lastRes = null;
  for (let i = 0; i < records.length; i += 1) {
    const res = client.applyConfirmedBlock(records[i]);
    assert.equal(res.ok, true, `epoch ${i}: ${res.error || res.reason || ''}`);
    assert.equal(res.block.view, records[i].view);
    assert.equal(res.block.payloads.length, R);
    assert.equal(res.block.commits.length, R);
    assert.equal(res.block.mgResults[0].game, 'mock');
    assert.equal(res.block.mgResults[0].epoch, i);
    assert.equal(res.block.events[0].type, 'epoch');
    assert.equal(res.finished, i === 3);
    assert.equal(res.winnerSeat, i === 3 ? 2 : 255);
    assert.equal(client.confirmedEpoch, i);
    lastRes = res;
  }
  assert.equal(lastRes.block.winnerSeat, 2);
  assert.equal(lastRes.finished, true);
  assert.equal(lastRes.block.resultCode, 0);
  assert.equal(client.getStateRoot(), bytesToHex(finalRoot));
  assert.equal(client.blocks.length, 4);
  assert.equal(client.consecutiveMismatches, 0);

  // view=2 block (epoch 2 -> proposer miner 0) was accepted
  assert.equal(records[2].view, 2);
  assert.equal(client.blocks[2].header.proposerId, 0);

  // duplicate + gap behavior
  const dup = client.applyConfirmedBlock(records[1]);
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.epoch, 3);
  const late = new ChainClient({ genesis: f.genesis, verify: verifyBytes, engine: f.engine });
  const gap = late.applyConfirmedBlock(records[1]);
  assert.equal(gap.ok, false);
  assert.equal(gap.gap, true);
  assert.equal(late.needsSync, true);
});

test('applyVerifiedBlockToState matches ChainClient results and rejects invalid playerCount', () => {
  const f = setupClientFixture();
  const client = new ChainClient({ genesis: f.genesis, verify: verifyBytes, engine: f.engine });
  const { records } = f.buildRecords();
  const { records: records2 } = f.buildRecords();
  const plain = makePlainStateObj(f);

  for (let i = 0; i < records.length; i += 1) {
    const resClient = client.applyConfirmedBlock(records[i]);
    const resPlain = applyVerifiedBlockToState(plain, records2[i], verifyBytes, f.engine);
    assert.equal(resPlain.ok, true);
    assert.deepStrictEqual(Object.keys(resPlain.block).sort(), Object.keys(resClient.block).sort());
    assert.deepStrictEqual(resPlain.block, resClient.block);
    assert.equal(resPlain.finished, resClient.finished);
    assert.equal(resPlain.winnerSeat, resClient.winnerSeat);
    assert.equal(resPlain.winner, resClient.winner);
    assert.equal(resPlain.resultCode, resClient.resultCode);
  }
  assert.equal(plain.confirmedEpoch, client.confirmedEpoch);
  assert.equal(bytesToHex(plain.confirmedStateRoot), client.getStateRoot());
  assert.equal(bytesToHex(plain.confirmedTipHash), bytesToHex(client.confirmedTipHash));
  assert.deepStrictEqual(plain.confirmedState, client.confirmedState);
  assert.deepStrictEqual(plain.blocks, client.blocks);
  assert.equal(plain.consecutiveMismatches, 0);
  assert.equal(plain.needsSync, false);

  // missing/invalid playerCount is rejected up-front
  const bad = makePlainStateObj(f, { playerCount: undefined });
  const r = applyVerifiedBlockToState(bad, records2[0], verifyBytes, f.engine);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid playerCount');
  assert.equal(bad.confirmedEpoch, -1);
});

test('tampered signature / prevStateRoot keep confirmed state untouched and trigger anomaly at threshold', () => {
  const f = setupClientFixture();
  const { records } = f.buildRecords();
  const anomalies = [];
  const plain = makePlainStateObj(f, { onAnomaly: (rec) => anomalies.push(rec) });
  const initialJson = JSON.stringify(plain.confirmedState);

  const badSigBytes = records[0].headerBytes.slice();
  badSigBytes[badSigBytes.length - 1] ^= 0x01;
  let lastRes = null;
  for (let i = 1; i <= 5; i += 1) {
    lastRes = applyVerifiedBlockToState(plain, { ...records[0], headerBytes: badSigBytes }, verifyBytes, f.engine);
    assert.equal(lastRes.ok, false);
    assert.equal(lastRes.mismatch, true);
    assert.equal(lastRes.reason, 'invalid signature/proposer');
    assert.equal(plain.consecutiveMismatches, i);
    assert.equal(plain.confirmedEpoch, -1);
    assert.equal(JSON.stringify(plain.confirmedState), initialJson);
    assert.equal(plain.blocks.length, 0);
    assert.equal(plain.anomaly, i >= 5);
  }
  assert.equal(lastRes.anomaly, true);
  assert.equal(plain.auditTriggered, true);
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].reason, 'invalid_header_signature_or_proposer');
  assert.equal(plain.divergences.length, 5);

  // prevStateRoot mismatch (valid signature, wrong prev root)
  const prevRoot = plain.confirmedStateRoot.slice();
  const wrongPrevFields = {
    version: PROTOCOL_VERSION, sessionId: f.sessionId, epoch: 0,
    prevStateRoot: blake3(utf8('wrong-prev')),
    commitRoot: computeCommitRoot(f.sessionId, 0, records[0].commits, R),
    revealRoot: computeRevealRoot(records[0].payloads, R),
    newStateRoot: blake3(utf8('whatever')),
    proposerId: 0,
  };
  const wrongPrevBytes = signBlockHeader(wrongPrevFields, (m) => signBytes(f.minerKeys[0].privateKey, m));
  const fresh = makePlainStateObj(f);
  const res = applyVerifiedBlockToState(fresh, { epoch: 0, view: 0, headerBytes: wrongPrevBytes, payloads: records[0].payloads, commits: records[0].commits }, verifyBytes, f.engine);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'prev root mismatch');
  assert.equal(fresh.confirmedEpoch, -1);
  assert.equal(bytesToHex(fresh.confirmedStateRoot), bytesToHex(prevRoot));
});