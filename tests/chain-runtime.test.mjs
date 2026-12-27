import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { MinerRuntime } from '../src/chain/miner-runtime.js';
import { MinerNode, PHASE } from '../src/chain/consensus.js';
import { MeshChainTransport } from '../src/chain/transport.js';
import {
  keyPairFromSeed as pureKeyPairFromSeed,
  verifyBytes as pureVerifyBytes,
} from '../src/chain/keys-pure.js';
import { verifyBytes } from '../src/chain/keys.js';
import { planEpochPayloads } from '../src/chain/planner.js';
import { finalityStorageKey } from '../src/chain/finality-outbox.js';
import { BROWSER_CHAIN_FILES } from '../src/shared/browser-chain-files.js';
import { makeSim, baseParams, nonceFor } from './chain-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
  };
}

/** Deterministic in-memory PartyMesh-like network carrying JSON chain envelopes. */
class RuntimeMeshNet {
  constructor() {
    this.now = 0;
    this.meshes = new Map();
    this.closedLinks = new Set();
    this.queue = [];
    this.seq = 0;
    this.sentEnvelopes = 0;
    this.deliveredEnvelopes = 0;
    this.envelopeSample = null;
  }

  _linkKey(a, b) {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  createMesh(peerId) {
    const net = this;
    const mesh = {
      peerId,
      hostPeerId: null,
      listeners: new Set(),
      subscribe(listener) {
        mesh.listeners.add(listener);
        return () => { mesh.listeners.delete(listener); };
      },
      _dispatch(type, payload) {
        for (const listener of [...mesh.listeners]) listener(type, payload);
      },
      async sendTo(to, data) {
        if (!net.meshes.has(to)) return false;
        if (!net.isLinkOpen(peerId, to)) return false;
        net._enqueue(peerId, to, data);
        return true;
      },
      sendBroadcast(data) {
        for (const other of net.meshes.keys()) {
          if (other !== peerId && net.isLinkOpen(peerId, other)) net._enqueue(peerId, other, data);
        }
        return true;
      },
    };
    this.meshes.set(peerId, mesh);
    return mesh;
  }

  isLinkOpen(a, b) {
    return !this.closedLinks.has(this._linkKey(a, b));
  }

  _emitLink(a, b, open) {
    const ma = this.meshes.get(a);
    const mb = this.meshes.get(b);
    if (ma) ma._dispatch('link', { peerId: b, open });
    if (mb) mb._dispatch('link', { peerId: a, open });
  }

  closeLink(a, b) {
    const key = this._linkKey(a, b);
    if (this.closedLinks.has(key)) return;
    this.closedLinks.add(key);
    this._emitLink(a, b, false);
  }

  openLink(a, b) {
    const key = this._linkKey(a, b);
    if (!this.closedLinks.has(key)) return;
    this.closedLinks.delete(key);
    this._emitLink(a, b, true);
  }

  _enqueue(from, to, data) {
    this.sentEnvelopes += 1;
    if (!this.envelopeSample && data && typeof data === 'object' && data.__chainMsg) {
      this.envelopeSample = data;
    }
    this.queue.push({ seq: this.seq++, from, to, data });
  }

  deliverDue(now = this.now) {
    this.now = Math.max(this.now, now);
    let guard = 0;
    while (this.queue.length > 0) {
      let best = 0;
      for (let i = 1; i < this.queue.length; i += 1) {
        if (this.queue[i].seq < this.queue[best].seq) best = i;
      }
      const msg = this.queue.splice(best, 1)[0];
      if (!this.isLinkOpen(msg.from, msg.to)) continue;
      const target = this.meshes.get(msg.to);
      if (!target) continue;
      this.deliveredEnvelopes += 1;
      target._dispatch('message', { from: msg.from, data: msg.data, via: 'dc' });
      guard += 1;
      if (guard > 500000) throw new Error('RuntimeMeshNet delivery guard exceeded');
    }
  }
}

async function pump(runtimes, net, time) {
  const t = Math.max(net.now, time);
  net.now = t;
  const active = runtimes.filter(Boolean);
  for (const rt of active) {
    if (rt.started && !rt.closed) rt.tick(t);
  }
  let guard = 0;
  while (guard < 5000) {
    guard += 1;
    await Promise.all(active.map((rt) => rt.flush()));
    if (net.queue.length === 0) break;
    net.deliverDue(t);
  }
  await Promise.all(active.map((rt) => rt.flush()));
}

function buildRuntimes({
  sim, net, nodeOptions = {}, transportOptions = {}, usePureKeys = false,
}) {
  const mapping = sim.miners.map((_, index) => `mesh-${index}`);
  const meshes = mapping.map((peerId) => net.createMesh(peerId));
  const events = mapping.map(() => []);
  const runtimes = sim.miners.map((miner, index) => {
    const options = {
      id: index,
      genesis: sim.genesis,
      peerIds: mapping,
      mesh: meshes[index],
      clock: () => net.now,
      nodeOptions: { ...nodeOptions },
      transportOptions: { ...transportOptions },
      onEvent: (type, payload) => events[index].push({ type, payload }),
    };
    if (usePureKeys) {
      options.keyPair = pureKeyPairFromSeed(miner.keyPair.seed);
      // Deliberately rely on the runtime's default pure verifyBytes.
    } else {
      options.sign = miner.signer.sign;
      options.verify = verifyBytes;
    }
    return new MinerRuntime(options);
  });
  return { meshIds: mapping, meshes, runtimes, events };
}

function deliverCommit(runtimes, sim, epoch, playerId, payload, nonce) {
  const tx = sim.players[playerId].makeCommit(epoch, payload, nonce);
  for (const rt of runtimes) {
    if (rt && rt.started && !rt.closed) rt.node.handleMessage(tx, `player${playerId}`);
  }
}

function deliverReveal(runtimes, sim, epoch, playerId, payload, nonce) {
  const tx = sim.players[playerId].makeReveal(epoch, payload, nonce);
  for (const rt of runtimes) {
    if (rt && rt.started && !rt.closed) rt.node.handleMessage(tx, `player${playerId}`);
  }
}

async function playGameOnRuntimes({ sim, net, runtimes, maxEpochs = 80 }) {
  for (const rt of runtimes) rt.start(0);
  await pump(runtimes, net, 0);
  let shadow = sim.initialState;
  let epochs = 0;
  let waitSteps = 0;
  while (!runtimes[0].node.finished && epochs < maxEpochs) {
    const node0 = runtimes[0].node;
    if (node0.phase === PHASE.FrozenAudit) throw new Error('unexpected FrozenAudit');
    if (runtimes.some((rt) => rt.node.epoch !== node0.epoch || rt.node.phase !== PHASE.CommitWindow)) {
      waitSteps += 1;
      if (waitSteps > 800) throw new Error(`runtime nodes out of sync at epoch ${node0.epoch}`);
      await pump(runtimes, net, net.now + 2);
      continue;
    }
    waitSteps = 0;
    const epoch = node0.epoch;
    const plan = planEpochPayloads(shadow, sim.params.k, sim.leafOpenings);
    const nonces = [nonceFor(epoch, 0), nonceFor(epoch, 1)];
    for (let pid = 0; pid < 2; pid += 1) {
      deliverCommit(runtimes, sim, epoch, pid, plan.payloads[pid], nonces[pid]);
    }
    await pump(runtimes, net, net.now);
    await pump(runtimes, net, net.now + sim.params.wcMs + 1);
    for (let pid = 0; pid < 2; pid += 1) {
      deliverReveal(runtimes, sim, epoch, pid, plan.payloads[pid], nonces[pid]);
    }
    await pump(runtimes, net, net.now);
    await pump(runtimes, net, net.now + sim.params.wrMs + 1);
    shadow = plan.nextState;
    epochs += 1;
  }
  let settle = 0;
  while (!runtimes.every((rt) => rt.node.finished) && settle < 120) {
    await pump(runtimes, net, net.now + 20);
    settle += 1;
  }
  return { epochs, finalShadow: shadow };
}

async function drainFinality(active, net, expectedPeers) {
  for (let round = 0; round < 30; round += 1) {
    await pump(active, net, net.now + (round === 0 ? 0 : 25));
    const done = active.every((rt) => {
      const st = rt.node.finalityState();
      return st.delivered === expectedPeers && st.pending === 0;
    });
    if (done) return true;
  }
  return false;
}

test('MinerRuntime validates options, derives pure signers, routes events and closes cleanly', async () => {
  assert.throws(() => new MinerRuntime(null), /options must be an object/);
  assert.throws(() => new MinerRuntime([]), /options must be an object/);

  const sim = makeSim();
  const net = new RuntimeMeshNet();
  const mesh0 = net.createMesh('mesh-0');
  const mesh1 = net.createMesh('mesh-1');
  const mapping = ['mesh-0', 'mesh-1', 'mesh-2', 'mesh-3'];
  const base = { id: 0, genesis: sim.genesis, mesh: mesh0, peerIds: mapping };
  const { mesh: _omitMesh, ...noMesh } = base;
  assert.throws(() => new MinerRuntime({ ...noMesh, keyPair: pureKeyPairFromSeed(sim.miners[0].keyPair.seed) }),
    /mesh.sendTo is required/);

  assert.throws(() => new MinerRuntime({ ...base, mesh: {} }), /mesh.sendTo is required/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, verify: 'bad' }), /verify/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, clock: 1 }), /clock/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, onEvent: 'x' }), /onEvent/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, syncOnPeerUp: 1 }), /syncOnPeerUp/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, retryFinalityOnPeerUp: 0 }), /retryFinalityOnPeerUp/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, autoTick: 'yes' }), /autoTick/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, tickIntervalMs: 0 }), /tickIntervalMs/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, replayPeerUpOnStart: 1 }), /replayPeerUpOnStart/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, nodeOptions: [] }), /nodeOptions/);
  assert.throws(() => new MinerRuntime({ ...base, sign: sim.miners[0].signer.sign, transportOptions: null }), /transportOptions/);
  assert.throws(() => new MinerRuntime(base), /sign function or keyPair is required/);
  assert.throws(() => new MinerRuntime({ ...base, sign: 'nope' }), /sign must be a function/);
  assert.throws(() => new MinerRuntime({ ...base, keyPair: { publicKey: new Uint8Array(32) } }), /32-byte seed/);
  assert.throws(() => new MinerRuntime({ ...base, keyPair: { seed: new Uint8Array(31) } }), /32 bytes/);

  const events = [];
  let peerUpEvents = 0;
  let runtime;
  runtime = new MinerRuntime({
    ...base,
    keyPair: pureKeyPairFromSeed(sim.miners[0].keyPair.seed),
    clock: () => net.now,
    nodeOptions: {
      finalityStorage: makeMemoryStorage(),
      finalityStorageKey: 'custom-runtime-key',
    },
    transportOptions: { autoAttach: true },
    onEvent: (type, payload) => {
      events.push({ type, payload });
      if (type === 'peer-up') peerUpEvents += 1;
    },
  });
  assert.ok(runtime.node instanceof MinerNode);
  assert.ok(runtime.transport instanceof MeshChainTransport);
  assert.equal(runtime.node.finalityStorageKey, 'custom-runtime-key');
  assert.equal(runtime.peerIdFor(0), 'mesh-0');
  assert.equal(runtime.peerIdFor(99), null);
  assert.equal(runtime.started, false);
  assert.equal(runtime.closed, false);
  assert.equal(runtime.stats().transport.attached, true);
  assert.equal(runtime.stats().node.finished, false);
  assert.equal(runtime.stats().finality.started, false);
  assert.equal(runtime.stats().sync.active, false);

  // The derived signer uses the same seed and produces Node-verifiable signatures.
  const sample = Buffer.from('runtime-derived-signer');
  const sig = runtime.node.sign(sample);
  assert.equal(verifyBytes(sim.miners[0].publicKey, sample, sig), true);
  assert.equal(pureVerifyBytes(sim.miners[0].publicKey, sample, sig), true);

  // peer-up before start is queued (deduped) and replayed once the runtime starts.
  mesh0._dispatch('link', { peerId: 'mesh-1', open: true });
  mesh0._dispatch('link', { peerId: 'mesh-1', open: true });
  assert.equal(peerUpEvents, 2);
  assert.equal(events[events.length - 1].payload.runtimeAction, 'not-started');
  assert.equal(runtime.stats().resyncRequests, 0);
  assert.equal(runtime.stats().peerUps, 2);
  assert.equal(runtime.stats().pendingPeerUps, 1);

  assert.equal(runtime.start(0), true);
  assert.equal(runtime.start(1), false);
  assert.equal(runtime.stats().pendingPeerUps, 0);
  assert.equal(runtime.stats().peerUpReplays, 1);
  assert.equal(runtime.stats().resyncRequests, 1);
  assert.ok(events.some((e) => e.type === 'peer-up-replay' && e.payload.peerId === 1 && e.payload.runtimeAction === 'sync-requested'));
  assert.equal(runtime.stats().timerActive, false);
  runtime.tick(5);
  assert.equal(runtime.node.now, 5);
  assert.equal(runtime.receive({ k: 'game', text: 'ignore me' }, 'mesh-1'), 'ignored');
  assert.equal(runtime.send(new Uint8Array([1, 2, 3]), {}) instanceof Promise, true);
  await runtime.flush();
  assert.ok(runtime.stats().sendCalls >= 1);

  // Invalid clocks/ticks are rejected without corrupting the node clock.
  const badClock = new MinerRuntime({
    ...base,
    mesh: mesh1,
    sign: sim.miners[0].signer.sign,
    clock: () => Number.NaN,
  });
  assert.throws(() => badClock.start(), /clock\(\)/);
  assert.throws(() => badClock.tick(-1), /now/);
  assert.throws(() => runtime.tick(Number.POSITIVE_INFINITY), /now/);
  assert.throws(() => runtime.tick('10'), /now/);
  assert.equal(runtime.node.now, 5);
  badClock.close();

  // Event callback exceptions are isolated and counted.
  const throwing = new MinerRuntime({
    ...base,
    id: 1,
    mesh: mesh1,
    sign: sim.miners[1].signer.sign,
    onEvent: () => { throw new Error('listener boom'); },
  });
  mesh1._dispatch('link', { peerId: 'mesh-0', open: false });
  assert.equal(throwing.stats().peerDowns, 1);
  assert.equal(throwing.stats().eventErrors, 1);
  throwing.close();

  // close() detaches and makes later sends/ticks safe no-ops.
  const beforeFailures = runtime.stats().sendFailures;
  runtime.close();
  runtime.close();
  assert.equal(runtime.closed, true);
  assert.equal(runtime.stats().transport.attached, false);
  const ok = await runtime.send(new Uint8Array([9]), { to: 1 });
  assert.equal(ok, false);
  assert.equal(runtime.stats().sendFailures, beforeFailures + 1);
  runtime.tick(10);
  assert.equal(runtime.node.now, 5);
  assert.throws(() => runtime.start(11), /closed/);
});

test('MinerRuntime plays a full game over JSON chain envelopes with pure Ed25519 and persists finality', async () => {
  const sim = makeSim({
    params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 },
    finalityRetryMs: 10000,
  });
  const net = new RuntimeMeshNet();
  const storage = makeMemoryStorage();
  const { runtimes, events } = buildRuntimes({
    sim,
    net,
    usePureKeys: true,
    nodeOptions: { finalityStorage: storage },
  });

  const { epochs } = await playGameOnRuntimes({ sim, net, runtimes });
  assert.ok(epochs >= 1 && epochs <= 80);
  const drained = await drainFinality(runtimes, net, 3);
  assert.equal(drained, true, 'finality outboxes did not drain');
  assert.equal(net.queue.length, 0);

  // Every non-chain envelope sample is JSON-safe and fits the transport bounds.
  assert.ok(net.sentEnvelopes > 0);
  assert.equal(net.deliveredEnvelopes, net.sentEnvelopes);
  assert.ok(net.envelopeSample && net.envelopeSample.__chainMsg);
  assert.ok(JSON.stringify(net.envelopeSample).length < 8192);
  assert.ok(net.envelopeSample.__chainMsg.n >= 1);

  const reference = runtimes[0].node;
  assert.equal(reference.finished, true);
  assert.equal(reference.phase, PHASE.Done);
  assert.ok(reference.chain.length === epochs);
  for (const rt of runtimes) {
    const stats = rt.stats();
    assert.equal(stats.started, true);
    assert.equal(stats.closed, false);
    assert.equal(stats.node.finished, true);
    assert.equal(stats.node.phase, PHASE.Done);
    assert.deepEqual(rt.node.tipHash, reference.tipHash);
    assert.equal(rt.node.endBlockFinalDecoded.lastEpoch, reference.endBlockFinalDecoded.lastEpoch);
    assert.equal(rt.node.endBlockFinalDecoded.result, reference.endBlockFinalDecoded.result);
    assert.deepEqual(rt.node.endBlockFinalDecoded.lastBlockHash, reference.endBlockFinalDecoded.lastBlockHash);
    assert.deepEqual(rt.node.endBlockFinalDecoded.rewardsRoot, reference.endBlockFinalDecoded.rewardsRoot);
    assert.equal(stats.finality.started, true);
    assert.equal(stats.finality.delivered, 3);
    assert.equal(stats.finality.pending, 0);
    assert.equal(stats.finality.exhausted, 0);
    assert.equal(stats.finality.pushes, 3);
    assert.ok(stats.sendCalls > 0);
    assert.equal(stats.sendFailures, 0);
    assert.ok(stats.transport.messagesSent > 0);
    assert.ok(stats.transport.messagesReceived > 0);
    assert.equal(stats.transport.inFlight, 0);
    assert.equal(stats.transport.sendErrors, 0);
    assert.equal(stats.transport.invalidFragments, 0);
    assert.equal(stats.eventErrors, 0);

    const key = finalityStorageKey(rt.node.sessionId, rt.node.id);
    assert.equal(stats.finality.storageKey, key);
    const saved = JSON.parse(storage.getItem(key));
    assert.equal(saved.version, 1);
    assert.equal(saved.peers.every((p) => p.delivered === true && p.attempts === 1), true);
  }
  assert.ok(events.every((list) => list.every((e) => e.payload && typeof e.payload === 'object')));
});

test('MinerRuntime auto-requests SYNC_REQ on peer-up and retries finality until a lagging miner catches up', async () => {
  const sim = makeSim({
    params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 },
    finalityRetryMs: 5000,
    finalityMaxAttempts: 3,
  });
  const net = new RuntimeMeshNet();
  const { meshIds, runtimes, events } = buildRuntimes({
    sim,
    net,
    nodeOptions: { finalityRetryMs: 5000, finalityMaxAttempts: 3 },
  });
  const lagId = 3;
  for (let id = 0; id < 3; id += 1) net.closeLink(meshIds[id], meshIds[lagId]);
  assert.equal(runtimes[lagId].stats().peerDowns, 3);

  const online = runtimes.slice(0, 3);
  await playGameOnRuntimes({ sim, net, runtimes: online });
  let settle = 0;
  while (!online.every((rt) => rt.node.finished) && settle < 100) {
    await pump(online, net, net.now + 20);
    settle += 1;
  }
  assert.equal(online.every((rt) => rt.node.finished), true);
  for (const rt of online) {
    const fin = rt.node.finalityState();
    assert.equal(fin.delivered, 2);
    assert.equal(fin.pending, 1);
    assert.equal(fin.exhausted, 0);
    assert.equal(fin.attempts, 3);
    assert.equal(rt.stats().finalityRetries, 0);
  }
  assert.equal(runtimes[lagId].started, false);
  assert.equal(runtimes[lagId].node.finished, false);

  // The lagging runtime starts while links are down, then links open one by one.
  const lag = runtimes[lagId];
  lag.start(net.now + 10);
  assert.equal(online.every((_, i) => events[i].filter((e) => e.type === 'peer-up').length === 0), true);
  const lagEventStart = events[lagId].length;
  for (let id = 0; id < 3; id += 1) {
    net.openLink(meshIds[lagId], meshIds[id]);
  }

  for (let id = 0; id < 3; id += 1) {
    const peerUps = events[id].filter((e) => e.type === 'peer-up');
    assert.equal(peerUps.length, 1);
    const lastUp = peerUps[0].payload;
    assert.equal(lastUp.peerId, lagId);
    assert.equal(lastUp.runtimeAction, 'finality-retry');
    assert.equal(lastUp.finalityRetried, 1);
    assert.equal(online[id].stats().finalityRetries, 1);
  }
  const lagPeerUps = events[lagId].slice(lagEventStart).filter((e) => e.type === 'peer-up');
  assert.deepEqual(lagPeerUps.map((e) => e.payload.runtimeAction), ['sync-requested', 'sync-busy', 'sync-busy']);
  assert.equal(lag.stats().peerUps, 3);
  assert.equal(lag.stats().resyncRequests, 1);
  assert.equal(lag.stats().resyncSkipped, 2);
  assert.equal(lagPeerUps.every((e) => e.payload.finalityRetried === 0), true);

  // Pumping delivers the paged SYNC_RESP, lag enters Done, then reciprocal finality drains.
  const drained = await drainFinality(runtimes, net, 3);
  assert.equal(drained, true, 'reconnected runtime did not converge finality');
  assert.equal(net.queue.length, 0);
  assert.equal(lag.node.finished, true);
  assert.equal(lag.node.phase, PHASE.Done);
  assert.equal(lag.stats().sync.completed, true);
  assert.equal(lag.stats().sync.active, false);
  assert.ok(lag.stats().node.syncRequests >= 1);
  assert.ok(lag.stats().node.syncResponses >= 1);
  assert.deepEqual(lag.node.tipHash, online[0].node.tipHash);
  assert.equal(lag.node.endBlockFinalDecoded.lastEpoch, online[0].node.endBlockFinalDecoded.lastEpoch);
  assert.equal(lag.node.endBlockFinalDecoded.result, online[0].node.endBlockFinalDecoded.result);
  assert.deepEqual(lag.node.endBlockFinalDecoded.lastBlockHash, online[0].node.endBlockFinalDecoded.lastBlockHash);
  assert.deepEqual(lag.node.endBlockFinalDecoded.rewardsRoot, online[0].node.endBlockFinalDecoded.rewardsRoot);
  for (const rt of runtimes) {
    const st = rt.stats();
    assert.equal(st.finality.delivered, 3);
    assert.equal(st.finality.pending, 0);
    assert.equal(st.finality.exhausted, 0);
    assert.equal(st.node.finished, true);
    assert.equal(st.node.chainLen, online[0].node.chain.length);
    assert.equal(st.transport.inFlight, 0);
    assert.equal(st.transport.invalidFragments, 0);
  }
  assert.equal(lag.node.finalityState().attempts, 3);
  assert.equal(lag.node.finalityState().pushes, 3);
});

test('MinerRuntime timer, peer-up replay options and transport reliability pass-through', async () => {
  const sim = makeSim();
  const net = new RuntimeMeshNet();
  const mesh0 = net.createMesh('mesh-0');
  const mesh1 = net.createMesh('mesh-1');
  const mapping = ['mesh-0', 'mesh-1', 'mesh-2', 'mesh-3'];
  const base = {
    id: 0,
    genesis: sim.genesis,
    peerIds: mapping,
    sign: sim.miners[0].signer.sign,
    clock: () => net.now,
  };
  const waitFor = async (predicate, label, tries = 240) => {
    for (let i = 0; i < tries; i += 1) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for ${label}`);
  };

  // peer-up before start: deduped, peer-down removes queued entry, start replays once.
  const eventsA = [];
  const runtimeA = new MinerRuntime({
    ...base,
    mesh: mesh0,
    onEvent: (type, payload) => eventsA.push({ type, payload }),
  });
  mesh0._dispatch('link', { peerId: 'mesh-1', open: true });
  mesh0._dispatch('link', { peerId: 'mesh-1', open: true });
  mesh0._dispatch('link', { peerId: 'mesh-2', open: true });
  mesh0._dispatch('link', { peerId: 'mesh-2', open: false });
  assert.equal(runtimeA.stats().pendingPeerUps, 1);
  runtimeA.start(0);
  assert.equal(runtimeA.stats().pendingPeerUps, 0);
  assert.equal(runtimeA.stats().peerUpReplays, 1);
  assert.equal(runtimeA.stats().resyncRequests, 1);
  const replayEvent = eventsA.find((e) => e.type === 'peer-up-replay');
  assert.equal(replayEvent.payload.peerId, 1);
  assert.equal(replayEvent.payload.runtimeAction, 'sync-requested');
  await runtimeA.flush();
  runtimeA.close();

  const runtimeNoReplay = new MinerRuntime({
    ...base,
    mesh: mesh0,
    replayPeerUpOnStart: false,
  });
  mesh0._dispatch('link', { peerId: 'mesh-1', open: false });
  mesh0._dispatch('link', { peerId: 'mesh-1', open: true });
  assert.equal(runtimeNoReplay.stats().pendingPeerUps, 0);
  assert.equal(runtimeNoReplay.stats().peerUps, 1);
  runtimeNoReplay.start(0);
  assert.equal(runtimeNoReplay.stats().peerUpReplays, 0);
  assert.equal(runtimeNoReplay.stats().resyncRequests, 0);
  runtimeNoReplay.close();

  // autoTick drives tick() from setInterval and close() stops the timer.
  let clockValue = 0;
  const auto = new MinerRuntime({
    ...base,
    id: 1,
    mesh: mesh1,
    sign: sim.miners[1].signer.sign,
    clock: () => clockValue,
    autoTick: true,
    tickIntervalMs: 5,
  });
  assert.equal(auto.stats().autoTick, true);
  assert.equal(auto.stats().timerActive, false);
  auto.start(0);
  assert.equal(auto.stats().timerActive, true);
  await waitFor(() => auto.stats().timerTicks >= 2, 'timer ticks');
  clockValue = 25;
  await waitFor(() => auto.node.now === 25, 'auto tick clock advance');
  const ticksAtClose = auto.stats().timerTicks;
  auto.close();
  assert.equal(auto.stats().timerActive, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(auto.stats().timerTicks, ticksAtClose);

  // Invalid clock during a timer tick is isolated and counted.
  let badClock = 0;
  const flaky = new MinerRuntime({
    ...base,
    id: 1,
    mesh: mesh1,
    sign: sim.miners[1].signer.sign,
    clock: () => badClock,
    autoTick: true,
    tickIntervalMs: 5,
  });
  flaky.start(0);
  badClock = Number.NaN;
  await waitFor(() => flaky.stats().timerErrors >= 1, 'timer error');
  assert.equal(flaky.stats().timerActive, true);
  flaky.close();
  assert.equal(flaky.stats().timerActive, false);

  // transportOptions.reliable passes through to the browser-safe transport.
  const reliable = new MinerRuntime({
    ...base,
    id: 1,
    mesh: mesh1,
    sign: sim.miners[1].signer.sign,
    transportOptions: { reliable: true, ackTimeoutMs: 30, ackMaxRetries: 1 },
  });
  assert.equal(reliable.stats().transport.reliable, true);
  assert.equal(reliable.stats().transport.ackTimeoutMs, 30);
  assert.equal(reliable.stats().transport.ackMaxRetries, 1);
  reliable.close();
});

test('browser-safe chain runtime has no Node imports and build-site copies its full closure', async () => {
  const chainDir = path.join(ROOT, 'src', 'chain');
  const entryFiles = ['miner-runtime.js', 'keys-pure.js', 'client.js', 'room-chain.js', 'duel-match.js', 'player-envelope.js'];
  const closure = new Set();
  const visit = (file) => {
    const full = path.resolve(chainDir, file);
    if (closure.has(full)) return;
    closure.add(full);
    const src = fs.readFileSync(full, 'utf8');
    assert.doesNotMatch(src, /(?:from\s+|import\s*\(|require\s*\()\s*['"]node:/, `${file} imports a Node builtin`);
    for (const match of src.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)) visit(match[1]);
  };
  for (const file of entryFiles) visit(file);
  assert.ok(closure.size >= 12);
  assert.ok(closure.has(path.join(chainDir, 'miner-runtime.js')));
  assert.ok(closure.has(path.join(chainDir, 'consensus.js')));
  assert.ok(closure.has(path.join(chainDir, 'duel-match.js')));
  assert.ok(closure.has(path.join(chainDir, 'player-envelope.js')));
  assert.ok(closure.has(path.join(chainDir, 'party-input.js')));
  assert.ok(closure.has(path.join(chainDir, 'cross-peer-input.js')));
  assert.ok(!closure.has(path.join(chainDir, 'keys.js')));
  assert.ok(!closure.has(path.join(chainDir, 'simulation.js')));

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pummel-p2p-site-'));
  try {
    const stdout = execFileSync(process.execPath, [
      path.join(ROOT, 'scripts', 'build-site.mjs'), '--out', outDir,
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.ok(stdout.includes(`chain modules: ${BROWSER_CHAIN_FILES.length} browser-safe files`),
      `build-site copies all ${BROWSER_CHAIN_FILES.length} allowlisted chain modules`);
    const chainOut = path.join(outDir, 'chain');
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
    assert.ok(fs.existsSync(path.join(chainOut, 'room-chain.js')));
    assert.ok(fs.existsSync(path.join(chainOut, 'duel-match.js')));
    assert.ok(fs.existsSync(path.join(chainOut, 'player-envelope.js')));
    assert.ok(fs.existsSync(path.join(chainOut, 'cross-peer-input.js')));
    for (const file of ['secp256k1.js', 'evm-settlement.js', 'evm-tx.js']) {
      assert.ok(fs.existsSync(path.join(chainOut, file)), `${file} browser-safe module ships in the static bundle`);
    }
    for (const file of fs.readdirSync(chainOut)) {
      assert.match(file, /\.js$/);
      const src = fs.readFileSync(path.join(chainOut, file), 'utf8');
      assert.doesNotMatch(src, /(?:from\s+|import\s*\(|require\s*\()\s*['"]node:/, `${file} leaks into deploy-site`);
    }
    for (const full of closure) {
      assert.ok(fs.existsSync(path.join(chainOut, path.basename(full))), `${path.basename(full)} missing from bundle`);
    }
    assert.equal(fs.existsSync(path.join(chainOut, 'keys.js')), false);
    assert.equal(fs.existsSync(path.join(chainOut, 'simulation.js')), false);
    assert.equal(fs.existsSync(path.join(chainOut, 'ledger.js')), false);
    assert.equal(fs.existsSync(path.join(chainOut, 'room-ledger.js')), false);

    // The copied ESM graph resolves end-to-end from the static bundle.
    // (Browsers infer module type from <script type="module">; Node needs a marker.)
    fs.writeFileSync(path.join(outDir, 'package.json'), '{"type":"module"}', 'utf8');
    const built = await import(`${pathToFileURL(path.join(chainOut, 'miner-runtime.js')).href}?t=${Date.now()}`);
    assert.equal(typeof built.MinerRuntime, 'function');
    const builtKeys = await import(`${pathToFileURL(path.join(chainOut, 'keys-pure.js')).href}?t=${Date.now()}`);
    const pair = builtKeys.keyPairFromSeed(new Uint8Array(32).fill(3));
    const msg = new Uint8Array([1, 2, 3]);
    const sig = builtKeys.signBytes(pair.privateKey, msg);
    assert.equal(builtKeys.verifyBytes(pair.publicKey, msg, sig), true);
    const builtRoom = await import(`${pathToFileURL(path.join(chainOut, 'room-chain.js')).href}?t=${Date.now()}`);
    assert.equal(typeof builtRoom.RoomChainSession, 'function');
    const descriptor = builtRoom.buildRoomChainSession({ roomId: 'built-site', peerIds: ['p0', 'p1', 'p2', 'p3'] });
    assert.equal(descriptor.ready, true);
    assert.equal(descriptor.genesis.miners.length, 4);
    assert.match(descriptor.miners[0].settleAddress, /^0x[0-9a-f]{40}$/);
    assert.equal(descriptor.settleKeyForMiner(0).address, descriptor.miners[0].settleAddress);
    assert.equal(builtKeys.verifyBytes(descriptor.genesis.miners[0].pubkey, descriptor.genesis.preimage, descriptor.genesis.minerSigs[0].sig), true);
    const builtDuel = await import(`${pathToFileURL(path.join(chainOut, 'duel-match.js')).href}?t=${Date.now()}`);
    assert.equal(typeof builtDuel.DuelPlayer, 'function');
    assert.equal(typeof builtDuel.DuelMatchBridge, 'function');
    const builtPlayer = new builtDuel.DuelPlayer({
      genesis: descriptor.genesis,
      playerId: 0,
      keyPair: descriptor.keyPairForPlayer(0),
      dealSeed: descriptor.dealSeed,
    });
    const builtPlan = builtPlayer.planEpoch(0);
    const builtCommit = builtPlayer.makeCommit(0);
    const builtProtocol = await import(`${pathToFileURL(path.join(chainOut, 'protocol.js')).href}?t=${Date.now()}`);
    const builtDecoded = builtProtocol.decodeTxCommit(builtCommit);
    assert.equal(pureVerifyBytes(descriptor.genesis.players[0].pubkey, builtProtocol.encodeCommitPreimage(builtDecoded), builtDecoded.sig), true);
    assert.deepEqual([...builtDecoded.commit], [...builtPlan.commit]);
    const builtEnvelope = await import(`${pathToFileURL(path.join(chainOut, 'player-envelope.js')).href}?t=${Date.now()}`);
    assert.deepEqual([...builtEnvelope.decodePlayerTxEnvelope(builtEnvelope.encodePlayerTxEnvelope(builtCommit))], [...builtCommit]);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
test('MinerRuntime tickerFactory drives autoTick, reports timerActive and stops cleanly on close', () => {
  const sim = makeSim({ params: baseParams() });
  const mesh = { sendTo: async () => true, subscribe: () => () => {} };
  let captured = null;
  let startedCount = 0;
  let stopCount = 0;
  let seenMs = 0;
  const tickerFactory = (fn, ms) => {
    startedCount += 1;
    captured = fn;
    seenMs = ms;
    return () => { stopCount += 1; };
  };
  const rt = new MinerRuntime({
    id: 0, genesis: sim.genesis, sign: sim.miners[0].signer.sign, verify: verifyBytes,
    mesh, peerIds: ['mesh-0'], localPeerId: 'mesh-0', clock: () => 1000,
    autoTick: true, tickIntervalMs: 75, tickerFactory,
  });
  assert.equal(rt.stats().timerActive, false);
  assert.equal(rt.start(1000), true);
  assert.equal(rt.start(1000), false);
  assert.equal(startedCount, 1);
  assert.equal(seenMs, 75);
  assert.equal(rt.stats().timerActive, true);
  const tickFn = captured;
  tickFn(); tickFn(); tickFn();
  assert.equal(rt.stats().timerTicks, 3);
  assert.equal(rt.stats().timerErrors, 0);
  rt.close();
  assert.equal(stopCount, 1);
  assert.equal(rt.stats().timerActive, false);
  tickFn();
  assert.equal(rt.stats().timerTicks, 3, 'saved callback after close is a no-op');
});

test('MinerRuntime validates tickerFactory and falls back to interval on factory throw or non-function return', async () => {
  const sim = makeSim({ params: baseParams() });
  const base = {
    id: 0, genesis: sim.genesis, sign: sim.miners[0].signer.sign, verify: verifyBytes,
    mesh: { sendTo: async () => true, subscribe: () => () => {} }, peerIds: ['mesh-0'], localPeerId: 'mesh-0',
  };
  assert.throws(() => new MinerRuntime({ ...base, tickerFactory: 123 }), /tickerFactory/);

  for (const tickerFactory of [() => { throw new Error('worker unavailable'); }, () => undefined]) {
    const rt = new MinerRuntime({
      ...base, clock: () => Date.now(), autoTick: true, tickIntervalMs: 10, tickerFactory,
    });
    assert.doesNotThrow(() => rt.start());
    await new Promise((r) => setTimeout(r, 55));
    const t = rt.stats().timerTicks;
    assert.ok(t >= 1, `fallback interval produced ticks (got ${t})`);
    assert.equal(rt.stats().timerActive, true);
    rt.close();
    assert.equal(rt.stats().timerActive, false);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(rt.stats().timerTicks, t, 'fallback interval cleared on close');
  }
});

test('MinerRuntime custom ticker counts timerErrors when clock throws inside tick', () => {
  const sim = makeSim({ params: baseParams() });
  let bad = false;
  let cb = null;
  const rt = new MinerRuntime({
    id: 0, genesis: sim.genesis, sign: sim.miners[0].signer.sign, verify: verifyBytes,
    mesh: { sendTo: async () => true, subscribe: () => () => {} }, peerIds: ['mesh-0'], localPeerId: 'mesh-0',
    clock: () => { if (bad) return NaN; return 1000; }, autoTick: true, tickIntervalMs: 50,
    tickerFactory: (fn) => { cb = fn; return () => {}; },
  });
  rt.start(1000);
  bad = true;
  cb();
  assert.equal(rt.stats().timerTicks, 1);
  assert.equal(rt.stats().timerErrors, 1);
  rt.close();
});

test('MinerRuntime syncClockOnMessage defaults to false (Duel timing unchanged) and opts in for Party', () => {
  assert.throws(() => {
    const sim = makeSim();
    const net = new RuntimeMeshNet();
    const ids = ['p0', 'p1', 'p2', 'p3'];
    // eslint-disable-next-line no-new
    new MinerRuntime({ id: 0, genesis: sim.genesis, mesh: net.createMesh('p0'), peerIds: ids, keyPair: sim.miners[0].keyPair, syncClockOnMessage: 'yes' });
  }, /syncClockOnMessage/);

  const sim = makeSim();
  const ids = ['p0', 'p1', 'p2', 'p3'];
  const runWith = (extra, label) => {
    const net = new RuntimeMeshNet();
    const mesh = net.createMesh('p0');
    const rt = new MinerRuntime({
      id: 0, genesis: sim.genesis, mesh, peerIds: ids,
      keyPair: sim.miners[0].keyPair, clock: () => net.now, ...extra,
    });
    rt.start(100);
    const calls = [];
    const origSync = rt.node.syncNow.bind(rt.node);
    rt.node.syncNow = (t) => { calls.push(t); origSync(t); };
    net.now = 999;
    rt.transport._onMessage(Uint8Array.of(1, 2, 3), 'p1');
    rt.close();
    return calls;
  };

  assert.deepEqual(runWith({}), [], 'default MinerRuntime must NOT advance node.now via syncNow on inbound messages (legacy Duel timing)');
  assert.deepEqual(runWith({ syncClockOnMessage: true }), [999], 'syncClockOnMessage:true advances node.now to clock() before handleMessage');

  const hostSrc = fs.readFileSync(path.join(ROOT, 'src/chain/party-miner-host.js'), 'utf8');
  assert.ok(hostSrc.includes('syncClockOnMessage: true'), 'Party LocalMinerSet opts into syncClockOnMessage:true');
});
