import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex } from '../src/chain/bytes.js';
import {
  PROTOCOL_VERSION, signEndBlock,
} from '../src/chain/protocol.js';
import { PHASE } from '../src/chain/consensus.js';
import {
  FinalityOutbox, FINALITY_OUTBOX_VERSION, DEFAULT_FINALITY_RETRY_MS,
  DEFAULT_FINALITY_MAX_ATTEMPTS, finalityStorageKey,
} from '../src/chain/finality-outbox.js';
import { planEpochPayloads } from '../src/chain/simulation.js';
import { makeSim, finishPlannedGame, submitEpochZeroLatency } from './chain-helpers.mjs';

function makeMemoryStorage() {
  const data = new Map();
  return {
    data,
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { data.set(key, String(value)); },
    removeItem(key) { data.delete(key); },
  };
}

function outboxFixture(overrides = {}) {
  const sent = [];
  const sessionId = new Uint8Array(16).map((_, i) => i + 1);
  const endBlock = new Uint8Array([1, 2, 3, 4, 5]);
  const tipHash = new Uint8Array(32).map((_, i) => 255 - i);
  const outbox = new FinalityOutbox({
    sessionId,
    endBlock,
    tipHash,
    peers: [1, 2, 3],
    send: (bytes, opts) => sent.push({ bytes, to: opts.to }),
    now: 100,
    retryMs: 50,
    maxAttempts: 3,
    ...overrides,
  });
  return { outbox, sent, sessionId, endBlock, tipHash };
}

test('finality outbox validates options, pushes once per peer, retries boundedly and drains on ack', () => {
  const good = {
    sessionId: new Uint8Array(16).fill(7),
    endBlock: new Uint8Array([9]),
    peers: [1, 2],
    send() {},
  };
  assert.throws(() => new FinalityOutbox({ ...good, sessionId: new Uint8Array(15) }), /sessionId/);
  assert.throws(() => new FinalityOutbox({ ...good, endBlock: new Uint8Array(0) }), /endBlock/);
  assert.throws(() => new FinalityOutbox({ ...good, tipHash: new Uint8Array(31) }), /tipHash/);
  assert.throws(() => new FinalityOutbox({ ...good, peers: [] }), /peers/);
  assert.throws(() => new FinalityOutbox({ ...good, peers: [1, 1] }), /duplicate peer/);
  assert.throws(() => new FinalityOutbox({ ...good, peers: [null] }), /peer id/);
  assert.throws(() => new FinalityOutbox({ ...good, send: null }), /send callback/);
  assert.throws(() => new FinalityOutbox({ ...good, now: -1 }), /now/);
  assert.throws(() => new FinalityOutbox({ ...good, retryMs: 0 }), /retryMs/);
  assert.throws(() => new FinalityOutbox({ ...good, maxAttempts: 0 }), /maxAttempts/);
  assert.throws(() => new FinalityOutbox({ ...good, storage: { getItem() {} } }), /storage/);
  assert.throws(() => new FinalityOutbox({ ...good, storageKey: '' }), /storageKey/);
  assert.throws(() => new FinalityOutbox({ ...good, onEvent: 'nope' }), /onEvent/);

  const { outbox, sent, endBlock } = outboxFixture();
  assert.deepEqual(outbox.stats().started, false);
  assert.equal(outbox.stats().pending, 3);
  assert.equal(outbox.tick(100), 0);
  assert.equal(outbox.start(100), 3);
  assert.deepEqual(sent.map((m) => m.to), [1, 2, 3]);
  for (const m of sent) assert.equal(bytesToHex(m.bytes), bytesToHex(endBlock));
  let st = outbox.stats();
  assert.equal(st.started, true);
  assert.equal(st.attempts, 3);
  assert.equal(st.retries, 0);
  assert.equal(st.pending, 3);
  assert.equal(outbox.start(100), 0);

  assert.equal(outbox.tick(149), 0);
  assert.equal(outbox.tick(150), 3);
  st = outbox.stats();
  assert.equal(st.attempts, 6);
  assert.equal(st.retries, 3);
  assert.ok(outbox.isDelivered(3) === false);
  assert.equal(outbox.ack(2, 160), true);
  assert.equal(outbox.ack(2, 161), false);
  assert.equal(outbox.ack(99, 161), false);
  assert.equal(outbox.isDelivered(2), true);
  st = outbox.stats();
  assert.equal(st.delivered, 1);
  assert.equal(st.pending, 2);

  assert.equal(outbox.tick(200), 2);
  assert.deepEqual(sent.slice(6).map((m) => m.to), [1, 3]);
  st = outbox.stats();
  assert.equal(st.attempts, 8);
  assert.equal(st.retries, 5);
  assert.equal(st.exhausted, 2);
  assert.equal(st.pending, 0);
  assert.equal(outbox.tick(10000), 0);

  assert.equal(outbox.retryPeer(1, 300), 1); // resets attempts to 0 and sends once immediately
  assert.equal(sent.length, 9);
  assert.equal(sent[sent.length - 1].to, 1);
  st = outbox.stats();
  assert.equal(st.delivered, 1);
  assert.equal(st.pending, 1);
  assert.equal(st.exhausted, 1);
  assert.equal(outbox.retryPeer(2, 310), 0); // already delivered
  assert.equal(outbox.retryPeer(99, 310), 0);
  assert.equal(outbox.ack(1, 310), true);
  st = outbox.stats();
  assert.equal(st.delivered, 2);
  assert.equal(st.pending, 0);
  assert.equal(st.exhausted, 1);

  const events = [];
  const failing = new FinalityOutbox({
    sessionId: new Uint8Array(16).fill(1),
    endBlock: new Uint8Array([1]),
    peers: [1],
    send() { throw new Error('network down'); },
    retryMs: 10,
    maxAttempts: 2,
    onEvent: (evt) => events.push(evt),
  });
  assert.equal(failing.start(0), 1);
  assert.equal(failing.stats().sendErrors, 1);
  assert.equal(failing.tick(10), 1);
  assert.equal(failing.stats().exhausted, 1);
  assert.equal(failing.stats().sendErrors, 2);
  assert.deepEqual(events.map((e) => e.type), ['push', 'retry']);
  assert.equal(failing.isDelivered(1), false);
  assert.equal(failing.ack(1, 20), true);
  assert.equal(failing.stats().delivered, 1);
  assert.equal(failing.stats().exhausted, 0);
  assert.equal(events[events.length - 1].type, 'delivered');
});

test('finality outbox persists across restart, ignores foreign/corrupt snapshots and tolerates storage faults', () => {
  const storage = makeMemoryStorage();
  const {
    outbox, sent, sessionId, endBlock, tipHash,
  } = outboxFixture({ storage, now: 1000, retryMs: 100, maxAttempts: 3 });
  const key = finalityStorageKey(sessionId);
  assert.equal(outbox.storageKey, key);
  assert.equal(outbox.start(1000), 3);
  assert.equal(outbox.ack(3, 1010), true);
  assert.equal(outbox.tick(1100), 2);
  let st = outbox.stats();
  assert.equal(st.attempts, 5);
  assert.equal(st.retries, 2);
  assert.equal(st.delivered, 1);
  assert.equal(st.pending, 2);
  const saved = JSON.parse(storage.getItem(key));
  assert.equal(saved.version, FINALITY_OUTBOX_VERSION);
  assert.equal(saved.sessionId, bytesToHex(sessionId));
  assert.equal(saved.endBlock, bytesToHex(endBlock));
  assert.equal(saved.peers.length, 3);

  // A fresh outbox restores the per-peer attempts and resumes at the due time.
  const resumedSent = [];
  const resumed = new FinalityOutbox({
    sessionId, endBlock, tipHash, peers: [1, 2, 3],
    send: (bytes, opts) => resumedSent.push({ bytes, to: opts.to }),
    now: 1150, retryMs: 100, maxAttempts: 3, storage, storageKey: key,
  });
  st = resumed.stats();
  assert.equal(st.restored, true);
  assert.equal(st.delivered, 1);
  assert.equal(st.pending, 2);
  assert.equal(st.attempts, 5);
  assert.equal(st.retries, 2);
  assert.equal(resumed.start(1150), 0);
  assert.equal(resumed.tick(1199), 0);
  assert.equal(resumed.tick(1200), 2);
  assert.deepEqual(resumedSent.map((m) => m.to), [1, 2]);
  st = resumed.stats();
  assert.equal(st.attempts, 7);
  assert.equal(st.retries, 4);
  assert.equal(st.exhausted, 2);
  assert.equal(st.pending, 0);
  assert.equal(resumed.tick(99999), 0);

  // Foreign snapshot (different endBlock) is ignored, no destructive restore.
  const foreignSent = [];
  const foreign = new FinalityOutbox({
    sessionId, endBlock: new Uint8Array([99]), tipHash, peers: [1, 2, 3],
    send: (bytes, opts) => foreignSent.push(opts.to),
    now: 0, retryMs: 10, maxAttempts: 2, storage, storageKey: key,
  });
  assert.equal(foreign.stats().restored, false);
  assert.equal(foreign.start(0), 3);
  assert.deepEqual(foreignSent, [1, 2, 3]);

  // Corrupt JSON counts as a persistence error and starts a fresh pending queue.
  const corruptStorage = makeMemoryStorage();
  corruptStorage.setItem('corrupt-key', '{not-json');
  const corrupt = new FinalityOutbox({
    sessionId, endBlock, peers: [1], send() {}, storage: corruptStorage, storageKey: 'corrupt-key',
  });
  assert.equal(corrupt.stats().restored, false);
  assert.equal(corrupt.stats().persistenceErrors, 1);
  assert.equal(corrupt.stats().pending, 1);

  // Synchronous storage failures never break sending; they are counted instead.
  const failingStorage = {
    getItem() { throw new Error('read failed'); },
    setItem() { throw new Error('quota exceeded'); },
  };
  const storable = new FinalityOutbox({
    sessionId, endBlock, peers: [1], send() {},
    retryMs: 10, maxAttempts: 2, storage: failingStorage, storageKey: 'k',
  });
  assert.equal(storable.start(0), 1);
  assert.equal(storable.stats().persistenceErrors, 2); // read + write
  assert.equal(storable.tick(10), 1);
  assert.equal(storable.stats().persistenceErrors, 3);
  assert.equal(storable.stats().exhausted, 1);
});

test('Done miners proactively push final EndBlock, converge acks, and persist outbox snapshots', () => {
  assert.throws(() => makeSim({ finalityPush: 'yes' }), /finalityPush/);
  assert.throws(() => makeSim({ finalityRetryMs: 0 }), /finalityRetryMs/);
  assert.throws(() => makeSim({ finalityMaxAttempts: 0 }), /finalityMaxAttempts/);
  assert.throws(() => makeSim({ finalityStorage: { getItem() {} } }), /finalityStorage/);
  assert.throws(() => makeSim({ finalityStorageKey: '' }), /finalityStorageKey/);

  const storage = makeMemoryStorage();
  const sim = makeSim({
    params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 },
    finalityRetryMs: 10000,
    finalityStorage: storage,
  });
  for (const node of sim.nodes) {
    assert.equal(node.finalityPush, true);
    assert.equal(node.finalityMaxAttempts, DEFAULT_FINALITY_MAX_ATTEMPTS);
    assert.equal(node.finalityStorage, storage);
    assert.equal(node.finalityState().enabled, true);
    assert.equal(node.finalityState().started, false);
    assert.equal(node.finalityState().totalPeers, 3);
    assert.equal(node.finalityState().pending, 0);
  }
  assert.equal(DEFAULT_FINALITY_RETRY_MS > 0, true);

  finishPlannedGame(sim);
  assert.ok(sim.nodes.every((n) => n.finished && n.phase === PHASE.Done));
  assert.equal(sim.net.queueSize(), 0);
  for (const node of sim.nodes) {
    const state = node.finalityState();
    assert.equal(state.started, true);
    assert.equal(state.totalPeers, 3);
    assert.equal(state.delivered, 3);
    assert.equal(state.pending, 0);
    assert.equal(state.exhausted, 0);
    assert.equal(state.attempts, 3);
    assert.equal(state.retries, 0);
    assert.equal(state.pushes, 3);
    assert.equal(state.acksSent >= 1, true);
    assert.equal(state.peers.every((p) => p.delivered && p.attempts === 1), true);
    const stats = node.stats();
    assert.equal(stats.finalityPush, true);
    assert.equal(stats.finalityStarted, true);
    assert.equal(stats.finalityPushes, 3);
    assert.equal(stats.finalityDelivered, 3);
    assert.equal(stats.finalityPending, 0);
    assert.equal(stats.finalityExhausted, 0);
    assert.equal(state.storageKey, finalityStorageKey(node.sessionId, node.id));

    const saved = JSON.parse(storage.getItem(state.storageKey));
    assert.equal(saved.version, FINALITY_OUTBOX_VERSION);
    assert.equal(saved.sessionId, bytesToHex(node.sessionId));
    assert.equal(saved.endBlock, bytesToHex(node.endBlockFinal));
    assert.ok(saved.peers.every((p) => p.delivered));
    assert.equal(saved.attempts, 3);
  }

  // Restoring the persisted finality state is idempotent: no peer is re-pushed.
  const node0 = sim.nodes[0];
  const restoredSends = [];
  const restored = new FinalityOutbox({
    sessionId: node0.sessionId,
    endBlock: node0.endBlockFinal,
    tipHash: node0.tipHash,
    peers: [1, 2, 3],
    send: (bytes, opts) => restoredSends.push(opts.to),
    now: node0.now,
    retryMs: 10000,
    maxAttempts: DEFAULT_FINALITY_MAX_ATTEMPTS,
    storage,
    storageKey: finalityStorageKey(node0.sessionId, node0.id),
  });
  assert.equal(restored.stats().restored, true);
  assert.equal(restored.stats().delivered, 3);
  assert.equal(restored.start(node0.now), 0);
  assert.equal(restored.tick(node0.now + 99999), 0);
  assert.equal(restoredSends.length, 0);
});

test('finality retries are bounded, mark peers exhausted, and retryFinality resumes after reconnect', () => {
  let simRef = null;
  let reconnect = false;
  const dropFn = (from, to) => {
    if (reconnect || !simRef || !simRef.nodes[0] || !simRef.nodes[0].finished) return false;
    return from === 0 || to === 0;
  };
  const sim = makeSim({
    params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 },
    finalityRetryMs: 100,
    finalityMaxAttempts: 2,
    dropFn,
  });
  simRef = sim;
  finishPlannedGame(sim);

  const node0 = sim.nodes[0];
  sim.advanceTo(sim.net.now + 500);
  let st = node0.finalityState();
  assert.equal(st.delivered, 0);
  assert.equal(st.pending, 0);
  assert.equal(st.exhausted, 3);
  assert.equal(st.attempts, 6);
  assert.equal(st.retries, 3);
  assert.equal(st.pushes, 6);
  assert.equal(node0.stats().finalityExhausted, 3);
  assert.equal(node0.stats().finalityDelivered, 0);
  assert.equal(sim.net.queueSize(), 0);
  for (const peer of sim.nodes.slice(1)) {
    const pst = peer.finalityState();
    // Peers saw node0's pre-cut finalized broadcast, so only node0 stays unacked.
    assert.equal(pst.delivered, 3);
    assert.equal(pst.pending, 0);
    assert.equal(pst.exhausted, 0);
    assert.equal(pst.attempts, 3);
    assert.equal(pst.retries, 0);
    assert.equal(pst.peers.find((p) => p.peerId === 0).attempts, 1);
  }

  // Further ticks stay bounded.
  sim.advanceTo(sim.net.now + 500);
  assert.equal(node0.finalityState().pushes, 6);
  assert.equal(node0.finalityState().attempts, 6);

  reconnect = true;
  assert.equal(node0.retryFinality(99), 0);
  assert.equal(node0.retryFinality(0), 0);
  assert.equal(node0.retryFinality(), 3);
  sim.net.deliverDue(sim.net.now);
  assert.equal(sim.net.queueSize(), 0);
  st = node0.finalityState();
  assert.equal(st.delivered, 3);
  assert.equal(st.pending, 0);
  assert.equal(st.exhausted, 0);
  assert.equal(st.attempts, 9);
  assert.equal(st.retries, 3);
  assert.equal(st.pushes, 9);
  assert.equal(st.acksReceived, 3);
  assert.equal(node0.retryFinality(), 0);
  for (const peer of sim.nodes.slice(1)) {
    const pst = peer.finalityState();
    assert.equal(pst.delivered, 3);
    assert.equal(pst.pending, 0);
    assert.equal(pst.exhausted, 0);
  }
});

test('offline miner syncs and then drains Done finality outboxes through reciprocal push and heartbeat ack', () => {
  const sim = makeSim({
    params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 },
    finalityRetryMs: 5000,
    finalityMaxAttempts: 3,
  });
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
  assert.equal(sim.net.queueSize(), 0);
  for (const node of online) {
    const st = node.finalityState();
    assert.equal(st.delivered, 2);
    assert.equal(st.pending, 1);
    assert.equal(st.exhausted, 0);
    assert.equal(st.attempts, 3);
    assert.equal(st.peers.find((p) => p.peerId === lagId).attempts, 1);
  }

  const lag = sim.nodes[lagId];
  assert.equal(lag.finalityState().started, false);
  const req = lag.makeSyncReq();
  sim.net.setOffline(lagId, false);
  online[0].handleMessage(req, lagId);
  assert.equal(sim.net.queueSize(), 1);
  sim.net.deliverDue(sim.net.now);
  assert.equal(lag.finished, true);
  assert.equal(lag.phase, PHASE.Done);
  assert.equal(sim.net.queueSize(), 0);
  for (const node of sim.nodes) {
    const st = node.finalityState();
    assert.equal(st.started, true);
    assert.equal(st.delivered, 3, `miner ${node.id} finality not fully acked`);
    assert.equal(st.pending, 0);
    assert.equal(st.exhausted, 0);
  }
  assert.equal(lag.finalityState().attempts, 3);
  assert.equal(lag.finalityState().pushes, 3);
  for (const node of online) {
    assert.equal(node.finalityState().retries, 0);
    assert.equal(node.finalityState().attempts, 3);
  }
});

test('finalityPush=false keeps legacy Done control plane and partial EndBlock resend', () => {
  const sim = makeSim({
    params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 },
    finalityPush: false,
  });
  finishPlannedGame(sim);
  assert.equal(sim.net.queueSize(), 0);
  for (const node of sim.nodes) {
    const st = node.finalityState();
    assert.equal(st.enabled, false);
    assert.equal(st.started, false);
    assert.equal(st.delivered, 0);
    assert.equal(st.pending, 0);
    assert.equal(st.pushes, 0);
    assert.equal(st.acksSent, 0);
    assert.equal(st.acksReceived, 0);
    const stats = node.stats();
    assert.equal(stats.finalityPush, false);
    assert.equal(stats.finalityStarted, false);
    assert.equal(stats.finalityPushes, 0);
  }

  const node0 = sim.nodes[0];
  const eb = node0.endBlockFinalDecoded;
  const fields = {
    version: PROTOCOL_VERSION,
    sessionId: eb.sessionId,
    lastEpoch: eb.lastEpoch,
    lastBlockHash: eb.lastBlockHash,
    rewardsRoot: eb.rewardsRoot,
    totalFee: eb.totalFee,
    result: eb.result,
  };
  const signerId = eb.minerSigs[0].minerId;
  const partial = signEndBlock(fields, [{ id: signerId, sign: sim.miners[signerId].signer.sign }]);
  const resendsBefore = node0.finalityResends;
  const queueBefore = sim.net.queueSize();
  node0.handleMessage(partial, 1);
  assert.equal(node0.finalityResends, resendsBefore + 1);
  assert.equal(sim.net.queueSize(), queueBefore + 1);
  sim.net.deliverDue(sim.net.now);
  assert.equal(sim.net.queueSize(), 0);
  assert.equal(node0.finalityAcksSent, 0);
});