import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROOM_DUEL_PARAMS,
  RoomChainSession,
  buildRoomChainSession,
} from '../src/chain/room-chain.js';
import {
  CROSS_PEER_INPUT_KEY,
  MAX_INPUTS_PER_BUNDLE,
  encodeCrossPeerInputEnvelope,
  decodeCrossPeerInputEnvelope,
  crossPeerInputSigningBytes,
  verifyCrossPeerInputEnvelope,
  sanitizeCrossInputRecords,
  computeCrossPeerInputPlanId,
  CrossPeerInputExchange,
} from '../src/chain/cross-peer-input.js';
import { DuelMatchBridge } from '../src/chain/duel-match.js';
import { signBytes as pureSignBytes, verifyBytes as pureVerifyBytes } from '../src/chain/keys-pure.js';
import { normalizePartyInput } from '../src/chain/party-input.js';
import {
  planEpochPayloads,
  planEpochPayloadsWithPartyInputs,
  planEpochPayloadsWithSharedInputs,
} from '../src/chain/planner.js';
import {
  executeDuelEpoch,
  duelStateRoot,
  emptyPlayerPayload,
} from '../src/chain/core.js';
import { makeSim, nonceFor, submitEpochZeroLatency } from './chain-helpers.mjs';
import { bytesEqual, bytesToHex, canonicalJson } from '../src/chain/bytes.js';
import { BROWSER_CHAIN_FILES } from '../src/shared/browser-chain-files.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class TestMesh {
  constructor(peerId) {
    this.peerId = peerId;
    this.listeners = new Set();
  }
  subscribe(fn) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }
  _dispatch(type, payload) {
    for (const fn of [...this.listeners]) fn(type, payload);
  }
  async sendTo() { return true; }
  sendBroadcast() {}
}

class LocalMeshNet {
  constructor() {
    this.now = 0;
    this.seq = 0;
    this.queue = [];
    this.meshes = new Map();
  }
  createMesh(peerId) {
    const mesh = new TestMesh(peerId);
    mesh.sendTo = async (toPeerId, data) => {
      if (!this.meshes.has(toPeerId)) return false;
      this.queue.push({ seq: this.seq++, from: peerId, to: toPeerId, data });
      return true;
    };
    mesh.sendBroadcast = (data) => {
      for (const toPeerId of this.meshes.keys()) {
        if (toPeerId === peerId) continue;
        this.queue.push({ seq: this.seq++, from: peerId, to: toPeerId, data });
      }
    };
    this.meshes.set(peerId, mesh);
    return mesh;
  }
  flush() {
    let guard = 0;
    while (this.queue.length > 0) {
      const msg = this.queue.shift();
      const target = this.meshes.get(msg.to);
      if (target) target._dispatch('message', { from: msg.from, data: msg.data, via: 'dc' });
      guard += 1;
      if (guard > 40000) throw new Error('LocalMeshNet delivery guard exceeded');
    }
  }
}

async function pumpSessions(sessions, net, time) {
  net.now = Math.max(net.now, time);
  const runtimes = sessions.map((s) => s.runtime).filter(Boolean);
  for (const session of sessions) session.tick(net.now);
  for (let i = 0; i < 80; i += 1) {
    await Promise.all(runtimes.map((rt) => rt.flush()));
    if (net.queue.length === 0) break;
    net.flush();
  }
  await Promise.all(runtimes.map((rt) => rt.flush()));
}

function makeDescriptor(roomId = 'cross-peer-input') {
  return buildRoomChainSession({
    roomId,
    peerIds: ['p0', 'p1', 'p2', 'p3'],
    params: ROOM_DUEL_PARAMS,
  });
}

const SAMPLE_RECORDS = [
  { source: 'turn', op: 'roll' },
  { source: 'turn', op: 'shopBuy', itemId: 'potion' },
  { source: 'turn', op: 'useItem', itemId: 'hammer', targetId: 'p1' },
  { source: 'render', op: 'mgInput', mgId: 'whack', mgIndex: 2, input: { right: true, action: true } },
];

function normalized(list) {
  return list.map((r) => normalizePartyInput(r));
}

test('cross-peer input envelopes sign, validate and reject malformed or forged messages', () => {
  assert.ok(BROWSER_CHAIN_FILES.includes('cross-peer-input.js'), 'cross-peer-input.js must be browser-safe');
  const d = makeDescriptor();
  const kp0 = d.keyPairForPlayer(0);
  const kp1 = d.keyPairForPlayer(1);
  const sign0 = (m) => pureSignBytes(kp0.seed, m);
  const sign1 = (m) => pureSignBytes(kp1.seed, m);
  const records = normalized(SAMPLE_RECORDS);
  assert.equal(records[3].mask, 18, 'normalized render bitmask is preserved');
  assert.deepEqual(sanitizeCrossInputRecords(SAMPLE_RECORDS), records);
  assert.equal(sanitizeCrossInputRecords([{ source: 'bogus' }]), null);
  assert.equal(sanitizeCrossInputRecords([{ source: 'render', op: 'mgInput', mask: 99 }]), null);
  assert.equal(sanitizeCrossInputRecords(Array(MAX_INPUTS_PER_BUNDLE + 1).fill({ source: 'turn', op: 'roll' })), null);

  const bundleEnv = encodeCrossPeerInputEnvelope({
    t: 'bundle', session: d.sessionIdHex, epoch: 0, player: 0, records: SAMPLE_RECORDS,
  }, sign0);
  assert.ok(bundleEnv[CROSS_PEER_INPUT_KEY]);
  const decoded = decodeCrossPeerInputEnvelope(bundleEnv);
  assert.equal(decoded.t, 'bundle');
  assert.equal(decoded.player, 0);
  assert.deepEqual(decoded.records, records);
  assert.deepEqual(verifyCrossPeerInputEnvelope(bundleEnv, pureVerifyBytes, d.players[0].publicKeyHex), decoded);
  const rawSigOk = pureVerifyBytes(
    d.keyPairForPlayer(0).publicKey,
    crossPeerInputSigningBytes(decoded),
    Uint8Array.from(Buffer.from(decoded.sig, 'hex')),
  );
  assert.equal(rawSigOk, true);
  assert.equal(verifyCrossPeerInputEnvelope(bundleEnv, pureVerifyBytes, d.players[1].publicKeyHex), null, 'wrong key rejected');

  const tampered = { [CROSS_PEER_INPUT_KEY]: { ...bundleEnv[CROSS_PEER_INPUT_KEY], epoch: 1 } };
  assert.equal(verifyCrossPeerInputEnvelope(tampered, pureVerifyBytes, d.players[0].publicKey), null, 'tampered body rejected');
  const badSig = { [CROSS_PEER_INPUT_KEY]: { ...bundleEnv[CROSS_PEER_INPUT_KEY], sig: '00'.repeat(64) } };
  assert.equal(decodeCrossPeerInputEnvelope(badSig) !== null, true);
  assert.equal(verifyCrossPeerInputEnvelope(badSig, pureVerifyBytes, d.players[0].publicKey), null);
  assert.equal(decodeCrossPeerInputEnvelope(null), null);
  assert.equal(decodeCrossPeerInputEnvelope({ [CROSS_PEER_INPUT_KEY]: { v: 2 } }), null);
  assert.throws(() => encodeCrossPeerInputEnvelope({
    t: 'bundle', session: d.sessionIdHex, epoch: 0, player: 0, records: [{ source: 'bogus' }],
  }, sign0), /records/);
  assert.throws(() => encodeCrossPeerInputEnvelope({
    t: 'bundle', session: d.sessionIdHex, epoch: 0, player: 0, records: SAMPLE_RECORDS,
  }, sign0, { maxBytes: 64 }), /too large/);
  assert.equal(decodeCrossPeerInputEnvelope(bundleEnv, { maxBytes: 64 }), null);
  assert.throws(() => encodeCrossPeerInputEnvelope({
    t: 'plan', session: d.sessionIdHex, epoch: 0, player: 1, bundles: [records, records],
  }, sign1), /player 0/);
  assert.throws(() => encodeCrossPeerInputEnvelope({
    t: 'ack', session: d.sessionIdHex, epoch: 0, player: 0, planId: '00'.repeat(32),
  }, sign0), /player 1/);

  const bundles = [records, records.slice(0, 2)];
  const planId = computeCrossPeerInputPlanId(d.sessionIdHex, 0, bundles);
  assert.match(planId, /^[0-9a-f]{64}$/);
  assert.equal(planId, computeCrossPeerInputPlanId(d.sessionIdHex, 0, [records, normalized(SAMPLE_RECORDS.slice(0, 2))]));
  const planEnv = encodeCrossPeerInputEnvelope({
    t: 'plan', session: d.sessionIdHex, epoch: 0, player: 0, bundles,
  }, sign0);
  const planMsg = verifyCrossPeerInputEnvelope(planEnv, pureVerifyBytes, d.players[0].publicKeyHex);
  assert.equal(planMsg.planId, planId);
  const ackEnv = encodeCrossPeerInputEnvelope({
    t: 'ack', session: d.sessionIdHex, epoch: 0, player: 1, planId,
  }, sign1);
  assert.equal(decodeCrossPeerInputEnvelope(ackEnv).planId, planId);
  const goEnv = encodeCrossPeerInputEnvelope({
    t: 'go', session: d.sessionIdHex, epoch: 0, player: 0, planId,
  }, sign0);
  assert.equal(decodeCrossPeerInputEnvelope(goEnv).planId, planId);
  const forgedPlan = { [CROSS_PEER_INPUT_KEY]: { ...planEnv[CROSS_PEER_INPUT_KEY], planId: 'ff'.repeat(32) } };
  assert.equal(decodeCrossPeerInputEnvelope(forgedPlan), null, 'planId mismatch rejected');
});

function createExchangePair(d, options = {}) {
  const queues = [[], []];
  const exchanges = [0, 1].map((pid) => {
    const peer = 1 - pid;
    return new CrossPeerInputExchange({
      sessionIdHex: d.sessionIdHex,
      localPlayerId: pid,
      peerPlayerId: peer,
      peerPeerId: d.players[peer].peerId,
      peerPublicKeyHex: d.players[peer].publicKeyHex,
      sign: (message) => pureSignBytes(d.keyPairForPlayer(pid).seed, message),
      send: (envelope) => { queues[pid].push(envelope); },
      retryMs: options.retryMs === undefined ? 50 : options.retryMs,
      maxSendsPerStage: options.maxSendsPerStage === undefined ? 2 : options.maxSendsPerStage,
    });
  });
  return { d, queues, exchanges };
}

function drainQueue(pair, fromPid, now = 0) {
  const results = [];
  while (pair.queues[fromPid].length > 0) {
    const envelope = pair.queues[fromPid].shift();
    const toPid = 1 - fromPid;
    results.push(pair.exchanges[toPid].receiveEnvelope(envelope, {
      fromPeerId: pair.d.players[fromPid].peerId,
      now,
    }));
  }
  return results;
}

test('CrossPeerInputExchange performs bundle->plan->ack->go, dedupes, conflicts and ignores late messages', () => {
  const d = makeDescriptor('cross-exchange');
  const fakeNode = { handleMessage() {} };
  const baseBridge = {
    descriptor: d,
    localPeerId: d.players[0].peerId,
    playerId: 0,
    node: fakeNode,
    sendTx() {},
  };
  assert.throws(() => new DuelMatchBridge({ ...baseBridge, crossPeerInput: 'yes' }), /boolean/);
  assert.throws(() => new DuelMatchBridge({ ...baseBridge, crossPeerInput: true }), /sendInput/);
  assert.throws(() => new DuelMatchBridge({
    ...baseBridge, crossPeerInput: true, sendInput() {}, maxInputsPerEpoch: 0,
  }), /maxInputsPerEpoch/);
  assert.throws(() => new DuelMatchBridge({
    ...baseBridge, crossPeerInput: true, sendInput() {}, inputRetryMs: -1,
  }), /inputRetryMs/);
  assert.throws(() => new DuelMatchBridge({
    ...baseBridge, crossPeerInput: true, sendInput() {}, inputCommitReserveMs: Number.NaN,
  }), /inputCommitReserveMs/);
  assert.throws(() => new DuelMatchBridge({
    ...baseBridge, crossPeerInput: true, sendInput() {}, inputMaxSends: 1.5,
  }), /inputMaxSends/);
  const defaultCrossBridge = new DuelMatchBridge({ ...baseBridge, crossPeerInput: true, sendInput() {} });
  assert.equal(defaultCrossBridge.inputCommitReserveMs, 500);
  assert.equal(defaultCrossBridge.inputRetryMs, 60);
  const pair = createExchangePair(d);
  const [ex0, ex1] = pair.exchanges;
  const records0 = normalized(SAMPLE_RECORDS);
  const records1 = normalized([
    { source: 'turn', op: 'roll' },
    { source: 'render', op: 'mgInput', input: { left: true, up: true }, mgId: 'run', mgIndex: 1 },
  ]);
  assert.throws(() => new CrossPeerInputExchange({
    sessionIdHex: d.sessionIdHex,
    localPlayerId: 0,
    peerPlayerId: 1,
    peerPublicKeyHex: d.players[1].publicKeyHex,
    sign: () => new Uint8Array(64),
    send: () => {},
    maxInputsPerEpoch: 0,
  }), /maxInputsPerEpoch/);

  ex0.freezeLocal(0, records0, 0);
  ex1.freezeLocal(0, records1, 0);
  assert.throws(() => ex0.freezeLocal(0, [], 0), /already frozen/);
  assert.equal(pair.queues[0].length, 1);
  assert.equal(pair.queues[1].length, 1);
  assert.equal(ex0.resolve(0).mode, 'pending');
  assert.equal(ex1.resolve(0).mode, 'pending');

  const r1 = drainQueue(pair, 0, 0);
  assert.deepEqual(r1.map((r) => r.type), ['bundle']);
  assert.equal(pair.queues[0].length, 0);
  const r2 = drainQueue(pair, 1, 0);
  assert.deepEqual(r2.map((r) => r.type), ['bundle']);
  assert.equal(pair.queues[0].length, 1, 'player 0 emits plan after receiving peer bundle');
  const r3 = drainQueue(pair, 0, 0);
  assert.deepEqual(r3.map((r) => r.type), ['plan']);
  assert.equal(pair.queues[1].length, 1, 'player 1 emits ack after receiving plan');
  const r4 = drainQueue(pair, 1, 0);
  assert.deepEqual(r4.map((r) => r.type), ['ack']);
  assert.equal(pair.queues[0].length, 1, 'player 0 emits go after ack');
  const r5 = drainQueue(pair, 0, 0);
  assert.deepEqual(r5.map((r) => r.type), ['go']);

  const dec0 = ex0.resolve(0);
  const dec1 = ex1.resolve(0);
  assert.equal(dec0.mode, 'joint');
  assert.equal(dec1.mode, 'joint');
  assert.equal(dec0.planId, dec1.planId);
  assert.equal(dec0.planId, computeCrossPeerInputPlanId(d.sessionIdHex, 0, [records0, records1]));
  assert.deepEqual(dec0.bundles, [records0, records1]);
  assert.deepEqual(dec1.bundles, [records0, records1]);
  assert.equal(bytesEqual(Uint8Array.from(Buffer.from(dec0.planId, 'hex')), Uint8Array.from(Buffer.from(dec1.planId, 'hex'))), true);
  assert.equal(ex0.stats().sent.bundle, 1);
  assert.equal(ex0.stats().sent.plan, 1);
  assert.equal(ex1.stats().sent.ack, 1);
  assert.equal(ex0.stats().sent.go, 1);
  assert.equal(ex0.stats().received.bundle, 1);
  assert.equal(ex1.stats().received.plan, 1);
  assert.equal(ex0.stats().decisions.joint, 1);
  assert.equal(ex1.stats().decisions.joint, 1);

  // Late duplicate/conflicting envelopes after decision are verified then ignored.
  const late = encodeCrossPeerInputEnvelope({
    t: 'bundle', session: d.sessionIdHex, epoch: 0, player: 0, records: records0,
  }, (m) => pureSignBytes(d.keyPairForPlayer(0).seed, m));
  const lateRes = ex1.receiveEnvelope(late, { fromPeerId: 'p0', now: 1 });
  assert.equal(lateRes.ok, true);
  assert.equal(lateRes.ignored, true);
  assert.equal(ex1.stats().ignoredAfterDecision, 1);

  // Duplicate and conflicting bundles before decision.
  const pair2 = createExchangePair(d);
  pair2.exchanges[0].freezeLocal(0, records0, 0);
  pair2.exchanges[1].freezeLocal(0, records1, 0);
  const bundle0 = pair2.queues[0][0];
  drainQueue(pair2, 1, 0); // player0 receives bundle1 and emits plan
  const own = pair2.exchanges[0].receiveEnvelope(bundle0, { fromPeerId: 'p0' });
  assert.equal(own.reason, 'wrong_peer');
  assert.equal(pair2.exchanges[0].stats().rejected, 1);
  const bundle1Again = encodeCrossPeerInputEnvelope({
    t: 'bundle', session: d.sessionIdHex, epoch: 0, player: 1, records: records1,
  }, (m) => pureSignBytes(d.keyPairForPlayer(1).seed, m));
  const dupRes = pair2.exchanges[0].receiveEnvelope(bundle1Again, { fromPeerId: 'p1' });
  assert.equal(dupRes.duplicate, true);
  const conflictEnv = encodeCrossPeerInputEnvelope({
    t: 'bundle', session: d.sessionIdHex, epoch: 0, player: 1, records: [],
  }, (m) => pureSignBytes(d.keyPairForPlayer(1).seed, m));
  const conflictRes = pair2.exchanges[0].receiveEnvelope(conflictEnv, { fromPeerId: 'p1' });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.reason, 'bundle_conflict');
  assert.equal(pair2.exchanges[0].stats().conflict, 1);

  // Wrong peer, wrong identity, wrong session and invalid signature are rejected.
  assert.equal(pair2.exchanges[0].receiveEnvelope(bundle1Again, { fromPeerId: 'p2' }).reason, 'wrong_peer');
  const wrongSession = encodeCrossPeerInputEnvelope({
    t: 'bundle', session: '11'.repeat(16), epoch: 0, player: 1, records: records1,
  }, (m) => pureSignBytes(d.keyPairForPlayer(1).seed, m));
  assert.equal(pair2.exchanges[0].receiveEnvelope(wrongSession, { fromPeerId: 'p1' }).reason, 'identity');
  const badSig = { [CROSS_PEER_INPUT_KEY]: { ...bundle1Again[CROSS_PEER_INPUT_KEY], sig: '11'.repeat(64) } };
  assert.equal(pair2.exchanges[0].receiveEnvelope(badSig, { fromPeerId: 'p1' }).reason, 'invalid');
  const futureEnv = encodeCrossPeerInputEnvelope({
    t: 'bundle', session: d.sessionIdHex, epoch: 40, player: 1, records: records1,
  }, (m) => pureSignBytes(d.keyPairForPlayer(1).seed, m));
  assert.equal(pair2.exchanges[0].receiveEnvelope(futureEnv, { fromPeerId: 'p1' }).ok, true);
  assert.equal(pair2.exchanges[0].receiveEnvelope(bundle1Again, { fromPeerId: 'p1' }).reason, 'stale_epoch');
});

test('CrossPeerInputExchange bounds retries and enforces safe/empty fallback modes', () => {
  const d = makeDescriptor('cross-fallback');
  const pair = createExchangePair(d, { retryMs: 50, maxSendsPerStage: 2 });
  const [ex0, ex1] = pair.exchanges;
  const records0 = normalized([{ source: 'turn', op: 'roll' }]);
  const records1 = normalized([{ source: 'turn', op: 'shopBuy', itemId: 'potion' }]);
  ex0.freezeLocal(0, records0, 0);
  ex1.freezeLocal(0, records1, 0);
  assert.equal(pair.queues[0].length, 1);
  ex0.tick(10);
  ex1.tick(10);
  assert.equal(pair.queues[0].length, 1, 'no retry before retryMs');
  ex0.tick(50);
  ex1.tick(50);
  assert.equal(pair.queues[0].length, 2, 'one retry after retryMs');
  assert.equal(pair.queues[1].length, 2);
  ex0.tick(500);
  ex1.tick(500);
  assert.equal(pair.queues[0].length, 2, 'retransmits capped at maxSendsPerStage');
  assert.equal(pair.queues[1].length, 2);
  assert.equal(ex0.stats().sent.bundle, 2);
  assert.equal(ex0.stats().retries, 1);
  // Neither side received anything: cutoff falls back to safe independently.
  assert.equal(ex0.resolve(0, { force: true }).mode, 'safe');
  assert.equal(ex1.resolve(0, { force: true }).mode, 'safe');
  ex0.tick(1000);
  assert.equal(pair.queues[0].length, 2, 'no sends after safe decision');

  // Player 1 received plan + sent ack, but no go arrives: it must fall back to empty.
  const pair2 = createExchangePair(d);
  const [p0, p1] = pair2.exchanges;
  p0.freezeLocal(0, records0, 0);
  p1.freezeLocal(0, records1, 0);
  drainQueue(pair2, 1, 0); // bundle1 -> p0 -> emits plan
  drainQueue(pair2, 0, 0); // plan -> p1 -> emits ack
  assert.equal(p0.resolve(0).mode, 'pending');
  assert.equal(p1.resolve(0).mode, 'pending');
  assert.equal(p0.resolve(0, { force: true }).mode, 'safe');
  assert.equal(p1.resolve(0, { force: true }).mode, 'empty');
  assert.equal(p0.stats().decisions.safe, 1);
  assert.equal(p1.stats().decisions.empty, 1);
  const lateGo = encodeCrossPeerInputEnvelope({
    t: 'go', session: d.sessionIdHex, epoch: 0, player: 0,
    planId: computeCrossPeerInputPlanId(d.sessionIdHex, 0, [records0, records1]),
  }, (m) => pureSignBytes(d.keyPairForPlayer(0).seed, m));
  const ignored = p1.receiveEnvelope(lateGo, { fromPeerId: 'p0', now: 100 });
  assert.equal(ignored.ignored, true);
});

test('shared-input joint planner consumes both players records deterministically and all reachable fallback combinations are legal', () => {
  const sim = makeSim();
  const k = sim.params.k;
  const plain = planEpochPayloads(sim.initialState, k, sim.leafOpenings);
  const sharedEmpty = planEpochPayloadsWithSharedInputs(sim.initialState, k, sim.leafOpenings, {
    inputsByPlayer: [null, []],
  });
  assert.equal(bytesEqual(sharedEmpty.payloads[0], plain.payloads[0]), true);
  assert.equal(bytesEqual(sharedEmpty.payloads[1], plain.payloads[1]), true);
  assert.equal(bytesToHex(duelStateRoot(sharedEmpty.nextState)), bytesToHex(duelStateRoot(plain.nextState)));
  assert.throws(() => planEpochPayloadsWithSharedInputs(sim.initialState, k, sim.leafOpenings, {
    inputsByPlayer: [null],
  }), /two-element/);
  assert.throws(() => planEpochPayloadsWithSharedInputs(sim.initialState, k, sim.leafOpenings, {
    inputsByPlayer: [null, 'bad'],
  }), /arrays/);

  const records0 = [];
  const records1 = [];
  for (let i = 0; i < k; i += 1) {
    records0.push(normalizePartyInput(i % 2 === 0
      ? { source: 'render', op: 'mgInput', mgId: 'whack', mgIndex: i, input: { action: true, right: i % 3 === 0 } }
      : { source: 'turn', op: 'useItem', itemId: `item${i}`, targetId: 'p1' }));
    records1.push(normalizePartyInput(i % 2 === 0
      ? { source: 'turn', op: 'roll' }
      : { source: 'turn', op: 'shopBuy', itemId: 'potion' }));
  }
  const shared = planEpochPayloadsWithSharedInputs(sim.initialState, k, sim.leafOpenings, {
    inputsByPlayer: [records0, records1],
  });
  const again = planEpochPayloadsWithSharedInputs(sim.initialState, k, sim.leafOpenings, {
    inputsByPlayer: [records0.map((r) => ({ ...r })), records1.map((r) => ({ ...r }))],
  });
  assert.equal(bytesEqual(shared.payloads[0], again.payloads[0]), true);
  assert.equal(bytesEqual(shared.payloads[1], again.payloads[1]), true);
  assert.equal(canonicalJson(shared.inputUsageByPlayer), canonicalJson(again.inputUsageByPlayer));
  for (const pid of [0, 1]) {
    const u = shared.inputUsageByPlayer[pid];
    assert.ok(u.localFrames >= 1);
    assert.equal(u.localFrames, u.consumed + u.fallbackFrames);
    assert.equal(u.consumed, u.realFrames);
    assert.equal(u.bySource.turn + u.bySource.render, u.consumed);
    assert.equal(Object.values(u.byOp).reduce((a, b) => a + b, 0), u.consumed);
    assert.ok(u.consumed <= k);
  }
  assert.ok(shared.inputUsageByPlayer[0].consumed + shared.inputUsageByPlayer[1].consumed >= 2);
  const exec = executeDuelEpoch(sim.initialState, { k, playerPayloads: shared.payloads, epoch: 0 });
  assert.equal(exec.results.some((r) => r.applied === 'invalid'), false, JSON.stringify(exec.results));
  assert.equal(bytesToHex(duelStateRoot(exec.state)), bytesToHex(duelStateRoot(shared.nextState)));

  const safe0 = planEpochPayloadsWithPartyInputs(sim.initialState, k, sim.leafOpenings, {
    playerId: 0, takeInput: () => records0.shift() || null,
  });
  const safe1 = planEpochPayloadsWithPartyInputs(sim.initialState, k, sim.leafOpenings, {
    playerId: 1, takeInput: () => records1.shift() || null,
  });
  const emptyPayload = emptyPlayerPayload(k);
  const combos = [
    ['joint+joint', shared.payloads[0], shared.payloads[1]],
    ['joint+empty', shared.payloads[0], emptyPayload],
    ['safe+empty', safe0.payloads[0], emptyPayload],
    ['safe+safe', safe0.payloads[0], safe1.payloads[1]],
  ];
  for (const [name, p0, p1] of combos) {
    const ex = executeDuelEpoch(sim.initialState, { k, playerPayloads: [p0, p1], epoch: 0 });
    assert.equal(ex.results.some((r) => r.applied === 'invalid'), false, `${name}: ${JSON.stringify(ex.results)}`);
  }

  // Both signed joint payloads are accepted by all four miners.
  sim.start(0);
  submitEpochZeroLatency(sim, shared.payloads, { nonces: [nonceFor(0, 0, 'cross'), nonceFor(0, 1, 'cross')] });
  for (const node of sim.nodes) {
    assert.equal(node.chain.length, 1);
    assert.equal(bytesToHex(node.tipStateRoot), bytesToHex(duelStateRoot(shared.nextState)));
    assert.equal(node.faults.length, 0);
    assert.equal(node.violations.length, 0, JSON.stringify(node.violations[0] || null));
    assert.equal(node.divergences.length, 0);
  }
});

test('four RoomChainSession peers exchange real inputs cross-peer and still reach identical EndBlock state', async () => {
  const net = new LocalMeshNet();
  const peerIds = ['peer-0', 'peer-1', 'peer-2', 'peer-3'];
  const meshes = peerIds.map((peerId) => net.createMesh(peerId));
  const sessions = peerIds.map((peerId, i) => new RoomChainSession({
    mesh: meshes[i],
    roomId: 'duel-cross-peer-input-room',
    localPeerId: peerId,
    peers: peerIds,
    autoTick: false,
    reliable: true,
    autoMatch: true,
    params: { ...ROOM_DUEL_PARAMS, wcMs: 2400, wrMs: 1200 },
    runtimeOptions: { matchOptions: { crossPeerInput: true, maxInputsPerEpoch: 12 } },
    clock: () => net.now,
  }));
  try {
    for (const s of [sessions[0], sessions[1]]) {
      for (let i = 0; i < 128; i += 1) {
        const rec = i % 2 === 0
          ? { source: 'render', op: 'mgInput', mgId: 'whack', mgIndex: 2, input: { right: (i & 1) === 0, action: i % 3 === 0 } }
          : (i % 4 === 1 ? { source: 'turn', op: 'roll' } : { source: 'turn', op: 'shopBuy', itemId: 'potion' });
        assert.ok(s.recordPartyInput(rec), `input ${i} accepted`);
      }
    }

    const allDone = () => sessions.every((s) => {
      if (!s.runtime || !s.runtime.node.finished) return false;
      const st = s.stats();
      return st.match === null || st.match.finished;
    });
    let steps = 0;
    while (!allDone() && steps < 700) {
      await pumpSessions(sessions, net, steps * 100);
      steps += 1;
    }
    assert.ok(steps < 700, `cross-peer duel should finish within virtual time (steps=${steps})`);
    assert.ok(allDone());

    const tip = sessions[0].runtime.node;
    const chainLen = tip.chain.length;
    assert.ok(chainLen > 0 && chainLen < 80);
    for (let i = 0; i < 4; i += 1) {
      const node = sessions[i].runtime.node;
      assert.equal(node.chain.length, chainLen);
      assert.equal(node.stats().stateRoot, tip.stats().stateRoot);
      assert.equal(node.faults.length, 0);
      assert.equal(node.violations.length, 0, `miner ${i}: ${JSON.stringify(node.violations[0] || null).slice(0, 600)}`);
      assert.equal(node.divergences.length, 0);
      if (i < 2) {
        const st = sessions[i].stats();
        const m = st.match;
        assert.ok(m && m.finished && m.settlementReady);
        assert.equal(m.mismatches, 0);
        assert.equal(m.errors, 0);
        assert.equal(m.revealsSkipped, 0);
        assert.equal(m.crossPeerInputEnabled, true);
        assert.ok(m.crossPeerInput.sent.bundle >= 1);
        assert.ok(m.crossPeerInput.received.bundle >= 1);
        if (m.playerId === 0) {
          assert.ok(m.crossPeerInput.sent.plan >= 1, `player0 plan=${m.crossPeerInput.sent.plan}`);
          assert.ok(m.crossPeerInput.sent.go >= 1, `player0 go=${m.crossPeerInput.sent.go}`);
          assert.ok(m.crossPeerInput.received.ack >= 1, `player0 ack=${m.crossPeerInput.received.ack}`);
        } else {
          assert.ok(m.crossPeerInput.sent.ack >= 1, `player1 ack=${m.crossPeerInput.sent.ack}`);
          assert.ok(m.crossPeerInput.received.plan >= 1, `player1 plan=${m.crossPeerInput.received.plan}`);
          assert.ok(m.crossPeerInput.received.go >= 1, `player1 go=${m.crossPeerInput.received.go}`);
        }
        assert.ok(m.crossPeerInput.sent.ack >= 1 || m.crossPeerInput.received.ack >= 1);
        assert.equal(m.crossPeerInput.invalid, 0);
        assert.equal(m.crossPeerInput.rejected, 0);
        assert.ok(m.crossPeerModes.joint >= 1, `player ${i} joint epochs=${m.crossPeerModes.joint}`);
        assert.equal(m.crossPeerModes.joint, m.crossPeerInput.decisions.joint);
        assert.equal(m.crossPeerInput.decisions.safe, m.crossPeerModes.safe);
        assert.equal(m.crossPeerInput.decisions.empty, m.crossPeerModes.empty);
        assert.ok(st.inputEnvelopes.sent >= 1);
        assert.ok(st.inputEnvelopes.received >= 1);
        assert.equal(st.inputEnvelopes.invalid, 0);
        assert.ok(m.partyInputConsumed >= 1, `player ${i} consumed ${m.partyInputConsumed}`);
        assert.equal(m.partyInputBySource.render + m.partyInputBySource.turn, m.partyInputConsumed);
        const feedStats = sessions[i].partyInputStats();
        assert.equal(feedStats.consumed, m.partyInputConsumed + m.crossInputLeftover,
          `feed consumed matches planned inputs + carried leftover (${feedStats.consumed} vs ${m.partyInputConsumed}+${m.crossInputLeftover})`);
        assert.equal(m.player.inputUsage.consumed, m.partyInputConsumed);
        assert.equal(m.partyInputFrames, m.player.inputUsage.realFrames);
        assert.equal(m.partyInputFallbackFrames, m.player.inputUsage.fallbackFrames);
        assert.match(sessions[i].summary(), /跨端输入 联合/);
      } else {
        assert.equal(sessions[i].stats().match, null);
        assert.equal(sessions[i].partyInputStats().consumed, 0);
        assert.equal(sessions[i].stats().inputEnvelopes.received, 0);
        assert.doesNotMatch(sessions[i].summary(), /跨端输入/);
      }
    }
    const transcripts = [sessions[0].crossInputTranscript(), sessions[1].crossInputTranscript()];
    for (const tr of transcripts) {
      assert.ok(tr, 'player pages expose cross-input transcript');
      assert.equal(tr.version, 1);
      assert.match(tr.digest || '', /^[0-9a-f]{64}$/);
      assert.ok(tr.entries.length >= 2, `multi-epoch joint transcript (${tr.entries.length})`);
      assert.ok(tr.inputWindows.frozenEpochs >= 2, `input windows froze across epochs (${tr.inputWindows.frozenEpochs})`);
      assert.ok(tr.inputWindows.plannedEpochs >= 2);
      assert.ok(tr.inputWindows.jointWithInput >= 2, `inputs consumed across multiple joint epochs (${tr.inputWindows.jointWithInput})`);
      assert.ok(tr.inputWindows.jointWithTurn >= 1 && tr.inputWindows.jointWithRender >= 1);
      assert.ok(tr.inputWindows.leftoverMax > 0 && tr.inputWindows.leftoverCarried > 0,
        `leftover records carried across input windows (max=${tr.inputWindows.leftoverMax}, carried=${tr.inputWindows.leftoverCarried})`);
      assert.ok(tr.inputWindows.frozenBySource.turn > 0 && tr.inputWindows.frozenBySource.render > 0);
      const totals = [{ turn: 0, render: 0 }, { turn: 0, render: 0 }];
      let activeEpochs = 0;
      let consumed = 0;
      for (const entry of tr.entries) {
        assert.match(entry.planId, /^[0-9a-f]{64}$/);
        assert.match(entry.payloadDigest, /^[0-9a-f]{64}$/);
        assert.match(entry.stateRootBefore, /^[0-9a-f]{64}$/);
        assert.match(entry.stateRootAfter, /^[0-9a-f]{64}$/);
        consumed += entry.consumed[0] + entry.consumed[1];
        if (entry.consumed[0] + entry.consumed[1] > 0) activeEpochs += 1;
        for (const pid of [0, 1]) {
          totals[pid].turn += entry.bySource[pid].turn;
          totals[pid].render += entry.bySource[pid].render;
        }
      }
      assert.ok(activeEpochs >= 2, `input consumption advanced across ${activeEpochs} joint epochs`);
      for (const pid of [0, 1]) {
        assert.ok(totals[pid].turn >= 2, `player ${pid} consumed multi-round turn records (${totals[pid].turn})`);
        assert.ok(totals[pid].render >= 1, `player ${pid} consumed minigame records (${totals[pid].render})`);
      }
      assert.equal(tr.inputWindows.jointConsumed, consumed);
      assert.equal(tr.inputWindows.jointConsumedBySource.turn, totals[0].turn + totals[1].turn);
      assert.equal(tr.inputWindows.jointConsumedBySource.render, totals[0].render + totals[1].render);
      for (const pid of [0, 1]) {
        const m = sessions[pid].stats().match;
        assert.equal(m.crossPeerTranscript.digest, transcripts[pid].digest);
        assert.equal(m.crossPeerTranscript.jointEpochs, transcripts[pid].entries.length);
        assert.deepEqual(m.inputWindows, transcripts[pid].inputWindows);
      }
    }
    assert.equal(transcripts[0].digest, transcripts[1].digest, 'both player pages derive the same joint transcript digest');
    assert.deepEqual(transcripts[0].entries, transcripts[1].entries,
      'both player pages agree epoch-by-epoch on planId, payload digest, state roots and input usage');
    assert.equal(transcripts[0].inputWindows.jointConsumed, transcripts[1].inputWindows.jointConsumed);
    assert.equal(transcripts[0].inputWindows.jointWithTurn, transcripts[1].inputWindows.jointWithTurn);
    assert.equal(transcripts[0].inputWindows.jointWithRender, transcripts[1].inputWindows.jointWithRender);

    const sp0 = sessions[0].settlementPayload();
    const sp1 = sessions[1].settlementPayload();
    assert.ok(sp0 && sp1);
    assert.equal(sp0.endBlockHash, sp1.endBlockHash);
    assert.deepEqual(sp0.rewards, sp1.rewards);
  } finally {
    for (const session of sessions) session.close();
  }
});

test('page opt-in wiring enables cross-peer input only on explicit crossInput flag and exposes status', () => {
  const main = fs.readFileSync(path.join(ROOT, 'public/js/main.js'), 'utf8');
  const chainUi = fs.readFileSync(path.join(ROOT, 'public/js/ui/chain.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(main, /let crossInputMode = duelMode && !!window\.__P2P_CROSS_INPUT__;/);
  assert.match(main, /crossInputMode = crossInputMode \|\| \(duelMode && new URLSearchParams\(location\.search\)\.get\('crossInput'\) === '1'\)/);
  assert.match(main, /this\.crossInputMode = crossInputMode;/);
  assert.match(main, /runtimeOptions: \{ matchOptions: \{ crossPeerInput: this\.crossInputMode \} \}/);
  assert.doesNotMatch(main, /crossPeerInput:\s*true/, 'page flag must not hard-code crossPeerInput on');
  assert.match(chainUi, /st\.match\.crossPeerInputEnabled/);
  assert.match(chainUi, /跨端输入 联合/);
  assert.match(chainUi, /联合摘要/);
  assert.match(chainUi, /输入窗口 冻结/);
  assert.match(chainUi, /inputEnvelopes/);
  assert.equal(ROOM_DUEL_PARAMS.wcMs, 3000);
  assert.equal(ROOM_DUEL_PARAMS.wrMs, 3000);
  const e2e = fs.readFileSync(path.join(ROOT, 'scripts/e2e-chain-duel.mjs'), 'utf8');
  assert.match(e2e, /--cross-input/);
  assert.match(e2e, /crossInput=1/);
  assert.match(e2e, /all pages aligned early in a block CommitWindow/);
  assert.equal(pkg.scripts['e2e:chain:cross-input'], 'node scripts/e2e-chain-duel.mjs --cross-input');
});