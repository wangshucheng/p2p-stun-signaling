import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalMinerSet } from '../src/chain/party-miner-host.js';
import { MinerBusRouter, makeEndpointKey } from '../src/chain/party-router.js';
import { partyTestParams, makeMockNEngine, MeshNet, buildPartyGenesis, advance } from './chain-party-helpers.mjs';
import { MinerNode, PHASE } from '../src/chain/consensus.js';
import {
  PROTOCOL_VERSION, signFeeRecord, encodeGenesisPreimage, encodeGenesis, decodeGenesis, verifyGenesis,
  signTxCommit, signTxReveal, computeCommitHash,
} from '../src/chain/protocol.js';
import { keyPairFromSeed as nodeKeyPairFromSeed, signBytes as nodeSignBytes, verifyBytes as nodeVerifyBytes } from '../src/chain/keys.js';
import { keyPairFromSeed, verifyBytes } from '../src/chain/keys-pure.js';
import { blake3 } from '../src/chain/blake3.js';
import { utf8, bytesToHex, hexToBytes } from '../src/chain/bytes.js';

function clockBox(start = 1000) {
  const box = { now: start, t: () => box.now };
  return box;
}

function isAllZero(bytes) {
  for (const b of bytes) if (b !== 0) return false;
  return true;
}

test('assignMiners: idempotent slots, zero seed leakage, reset regenerates', () => {
  const router = new MinerBusRouter();
  const clock = clockBox();
  const set = new LocalMinerSet({ router, verify: verifyBytes, clock: clock.t });
  const slot0 = { id: 0, isFallback: false, endpointKey: makeEndpointKey({ ownerPeerId: 'peerA', minerId: 0, isFallback: false }) };
  const slot1 = { id: 1, isFallback: true, endpointKey: makeEndpointKey({ ownerPeerId: 'peerA', minerId: 1, isFallback: true, hostPeerId: 'hostH' }) };
  const views = set.assignMiners([slot0, slot1]);
  assert.equal(views.length, 2);
  assert.deepEqual(views.map((v) => v.id), [0, 1]);
  assert.equal(views[0].pubkeyHex.length, 64);
  assert.equal(views[0].endpointKey, slot0.endpointKey);
  assert.equal(views[0].isFallback, false);
  assert.equal(views[1].isFallback, true);
  assert.equal(set.independentCount, 1);
  assert.equal(set.fallbackCount, 1);
  assert.equal(set.size, 2);
  assert.deepEqual(router.localEndpointKeys().sort(), [slot0.endpointKey, slot1.endpointKey].sort());

  // No seed material in the serialized public view.
  const json = JSON.stringify(views);
  for (const seed of set.seeds.values()) {
    assert.equal(json.includes(bytesToHex(seed)), false, 'seed hex leaked in view');
  }
  assert.equal(/seed/i.test(json), false);

  // Same id is idempotent (same pubkey, same seed object, no duplicate registration).
  const seed0 = set.seeds.get(0);
  const again = set.assignMiners([slot0]);
  assert.equal(again.length, 2);
  assert.equal(again[0].pubkeyHex, views[0].pubkeyHex);
  assert.equal(set.seeds.get(0), seed0);
  assert.equal(router.localEndpointKeys().length, 2);

  // reset wipes old seeds to zero and generates fresh distinct keys.
  const oldSeedRef = set.seeds.get(0);
  const resetViews = set.assignMiners([slot0, slot1], { reset: true });
  assert.equal(isAllZero(oldSeedRef), true, 'old seed must be zeroed on reset');
  assert.notEqual(resetViews[0].pubkeyHex, views[0].pubkeyHex);
  assert.notEqual(resetViews[1].pubkeyHex, views[1].pubkeyHex);
  assert.equal(set.seeds.size, 2);

  // Validation.
  assert.throws(() => set.assignMiners([{ id: 4, isFallback: false, endpointKey: 'e' }]), RangeError);
  assert.throws(() => set.assignMiners([{ id: 1.5, isFallback: false, endpointKey: 'e' }]), RangeError);
  assert.throws(() => set.assignMiners([{ id: 0, isFallback: false, endpointKey: '' }]), TypeError);
});

test('adoptPreparedMiners: keeps pre-reported keys and rejects when runtimes are live', () => {
  const router = new MinerBusRouter();
  const clock = clockBox();
  const set = new LocalMinerSet({ router, verify: verifyBytes, clock: clock.t });
  const seed = new Uint8Array(32).fill(7);
  const pubkeyHex = bytesToHex(keyPairFromSeed(seed).publicKey);
  const slot = { id: 2, isFallback: true, endpointKey: 'm:hostA:local:2' };
  const views = set.adoptPreparedMiners([{ slot, seed, pubkeyHex }]);
  assert.deepEqual(views, [{ id: 2, pubkeyHex, endpointKey: slot.endpointKey, isFallback: true }]);
  assert.equal(bytesToHex(set.seeds.get(2)), bytesToHex(seed));
  assert.equal(router.has(slot.endpointKey), true);
  // Signing uses the adopted seed, verified by its pre-reported pubkey.
  const msg = utf8('genesis-preimage');
  const [sig] = set.signGenesisPreimage(msg);
  assert.equal(sig.minerId, 2);
  assert.equal(verifyBytes(hexToBytes(pubkeyHex), msg, hexToBytes(sig.sigHex)), true);
  assert.equal(nodeVerifyBytes(hexToBytes(pubkeyHex), msg, hexToBytes(sig.sigHex)), true);
  // Re-adopting an existing slot is rejected.
  set.closeAll();
  set.adoptPreparedMiners([{ slot, seed, pubkeyHex }]);
  assert.throws(() => set.adoptPreparedMiners([{ slot, seed, pubkeyHex }]), /already exists/);
});

test('3 local miners on peer A + 1 on peer B converge over VirtuanMinerMesh isolation', { timeout: 120000 }, async () => {
  const nowBox = clockBox(5000);
  const routerA = new MinerBusRouter();
  const routerB = new MinerBusRouter();
  routerA.sessionIdHex = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  routerB.sessionIdHex = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  const ep0 = makeEndpointKey({ ownerPeerId: 'hostA', minerId: 0, isFallback: false });
  const ep1 = makeEndpointKey({ ownerPeerId: 'hostB', minerId: 1, isFallback: false });
  const ep2 = makeEndpointKey({ ownerPeerId: 'hostA', minerId: 2, isFallback: true, hostPeerId: 'hostA' });
  const ep3 = makeEndpointKey({ ownerPeerId: 'hostA', minerId: 3, isFallback: true, hostPeerId: 'hostA' });
  const endpointMap = { 0: ep0, 1: ep1, 2: ep2, 3: ep3 };
  const endpointOwners = { [ep0]: 'hostA', [ep1]: 'hostB', [ep2]: 'hostA', [ep3]: 'hostA' };
  routerA.setEndpointOwners(endpointOwners);
  routerB.setEndpointOwners(endpointOwners);

  const route = (fromRouter) => (owner, envelope) => {
    queueMicrotask(() => {
      const target = owner === 'hostB' ? routerB : routerA;
      target.deliverRemoteEnvelope(envelope);
    });
    void fromRouter;
  };
  routerA.onRemoteSend = route(routerA);
  routerB.onRemoteSend = route(routerB);

  const setA = new LocalMinerSet({ router: routerA, verify: verifyBytes, clock: nowBox.t });
  const setB = new LocalMinerSet({ router: routerB, verify: verifyBytes, clock: nowBox.t });
  const viewsA = setA.assignMiners([
    { id: 0, isFallback: false, endpointKey: ep0 },
    { id: 2, isFallback: true, endpointKey: ep2 },
    { id: 3, isFallback: true, endpointKey: ep3 },
  ]);
  const viewsB = setB.assignMiners([{ id: 1, isFallback: false, endpointKey: ep1 }]);
  assert.equal(setA.independentCount, 1);
  assert.equal(setA.fallbackCount, 2);

  /** @type {Record<number, string>} */
  const pubById = {};
  for (const v of [...viewsA, ...viewsB]) pubById[v.id] = v.pubkeyHex;
  assert.equal(Object.keys(pubById).length, 4);

  // Build a real 4-miner genesis whose miner keys are the seeds held by the two LocalMinerSets.
  const sessionId = Uint8Array.from({ length: 16 }, (_, i) => 0x51 + i);
  const params = partyTestParams();
  const engine = makeMockNEngine(2, { finishEpoch: 99999 });
  const initialState = { slots: [0, 0], epoch: 0, winnerSeat: 0 };
  const stateBytes = utf8(JSON.stringify(initialState));
  const initialStateRoot = engine.stateRoot(initialState);
  const playerKeys = [0, 1].map((i) => nodeKeyPairFromSeed(blake3(utf8(`miner-host-test:player:${i}`))));
  const feeRecords = playerKeys.map((kp, i) => signFeeRecord({
    sessionId, playerId: i, pubkey: kp.publicKey, kind: i === 0 ? 0 : 1,
    amount: i === 0 ? 10n : 5n, nonce: i + 1,
  }, (m) => nodeSignBytes(kp.privateKey, m)));
  const genesisFields = {
    version: PROTOCOL_VERSION,
    sessionId,
    rulesHash: blake3(utf8('miner-host-test:rules')),
    players: playerKeys.map((kp, i) => ({ pubkey: kp.publicKey, feeRecord: feeRecords[i] })),
    miners: [0, 1, 2, 3].map((id) => ({ id, pubkey: hexToBytes(pubById[id]) })),
    initialStateRoot,
    seed: blake3(utf8('miner-host-test:seed')),
    params: { ...params, rewardPerEpoch: Number(params.rewardPerEpoch) },
    escrowRef: 'escrow-miner-host-test',
    initialState: stateBytes,
  };
  const preimage = encodeGenesisPreimage(genesisFields);
  const sigs = [...setA.signGenesisPreimage(preimage), ...setB.signGenesisPreimage(preimage)]
    .sort((a, b) => a.minerId - b.minerId)
    .map((s) => ({ minerId: s.minerId, sig: hexToBytes(s.sigHex) }));
  assert.deepEqual(sigs.map((s) => s.minerId), [0, 1, 2, 3]);
  const genesisBytes = encodeGenesis({ ...genesisFields, minerSigs: sigs });
  const genesis = decodeGenesis(genesisBytes);
  assert.equal(verifyGenesis(genesis, verifyBytes, 3).ok, true);

  // startRuntimes validates that endpointMap matches each local slot.
  assert.throws(() => setA.startRuntimes(genesis, genesisBytes, {
    engineFactory: () => makeMockNEngine(2, { finishEpoch: 99999 }),
    endpointMap: { ...endpointMap, 2: 'm:wrong' },
  }), /endpointMap\[2\]/);
  assert.equal(setA.started, false);

  const engineFactory = () => makeMockNEngine(2, { finishEpoch: 99999 });
  setA.startRuntimes(genesis, genesisBytes, { engineFactory, endpointMap });
  setB.startRuntimes(genesis, genesisBytes, { engineFactory, endpointMap });
  // Idempotent start.
  setA.startRuntimes(genesis, genesisBytes, { engineFactory, endpointMap });
  assert.equal(setA.runtimes.size, 3);
  assert.equal(setB.runtimes.size, 1);
  assert.equal(setA.started, true);

  // Each runtime transport has a distinct selfPeerId equal to its own endpoint key.
  const selfIdsA = [...setA.runtimes.values()].map((rt) => rt.transport.selfPeerId).sort();
  assert.deepEqual(selfIdsA, [ep0, ep2, ep3].sort());
  assert.equal(new Set(selfIdsA).size, 3);
  assert.equal(setB.runtimes.get(1).transport.selfPeerId, ep1);

  const flushQueue = () => new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 220; i += 1) {
    nowBox.now += 20;
    setA.tick(nowBox.now);
    setB.tick(nowBox.now);
    if (i % 2 === 0) await flushQueue();
  }
  await flushQueue();
  await flushQueue();

  const allRuntimes = [...setA.runtimes.values(), ...setB.runtimes.values()];
  for (const rt of allRuntimes) {
    assert.ok(rt.node.chain.length >= 2, `miner ${rt.id} chain height ${rt.node.chain.length}`);
  }
  const roots = allRuntimes.map((rt) => bytesToHex(rt.node.tipStateRoot));
  assert.equal(new Set(roots).size, 1, `state roots diverged: ${roots.join(',')}`);
  assert.ok(setA.chainHeight() >= 2);
  const records = setA.bestChainRecords();
  assert.ok(records.length >= 2);
  assert.equal(records[0].epoch, 0);
  assert.ok(typeof records[0].headerHex === 'string' && records[0].headerHex.length > 0);
  assert.equal(records[0].payloadsHex.length, 2);
  assert.equal(setA.finalEndBlockHex(), null);
  assert.equal(setA.allDone(), false);
  assert.equal(setA.inboundErrors, 0);
  assert.equal(setB.inboundErrors, 0);

  // closeAll wipes seeds, runtimes and router registrations.
  const seed0HexBeforeClose = bytesToHex(setA.seeds.get(0));
  const seedRefs = [...setA.seeds.values(), ...setB.seeds.values()];
  setA.closeAll();
  setB.closeAll();
  for (const seed of seedRefs) assert.equal(isAllZero(seed), true);
  assert.equal(setA.seeds.size, 0);
  assert.equal(setA.runtimes.size, 0);
  assert.equal(setA.meshes.size, 0);
  assert.equal(setA.slots.size, 0);
  assert.equal(setA.started, false);
  assert.equal(routerA.localEndpointKeys().length, 0);
  assert.equal(routerB.localEndpointKeys().length, 0);

  // adoptPreparedMiners refuses while runtimes are live.
  setA.assignMiners([{ id: 0, isFallback: false, endpointKey: ep0 }], { minerSeeds: { 0: seed0HexBeforeClose } });
  setA.startRuntimes(genesis, genesisBytes, { engineFactory, endpointMap });
  assert.throws(() => setA.adoptPreparedMiners([]), /close all runtimes/);
  setA.closeAll();
});
test('assignMiners honors explicit minerSeeds deterministically and rejects malformed seeds', () => {
  const routerA = new MinerBusRouter();
  const routerB = new MinerBusRouter();
  const clock = clockBox();
  const seedA = blake3(utf8('explicit-miner-seed:A'));
  const seedB = blake3(utf8('explicit-miner-seed:B'));
  const slots = [
    { id: 0, isFallback: false, endpointKey: makeEndpointKey({ ownerPeerId: 'p', minerId: 0, isFallback: false }) },
    { id: 2, isFallback: true, endpointKey: makeEndpointKey({ ownerPeerId: 'p', minerId: 2, isFallback: true, hostPeerId: 'p' }) },
  ];
  const minerSeeds = { 0: bytesToHex(seedA), 2: bytesToHex(seedB) };
  const setA = new LocalMinerSet({ router: routerA, verify: verifyBytes, clock: clock.t });
  const setB = new LocalMinerSet({ router: routerB, verify: verifyBytes, clock: clock.t });
  const viewsA = setA.assignMiners(slots, { minerSeeds });
  const viewsB = setB.assignMiners(slots, { minerSeeds });
  assert.equal(viewsA[0].pubkeyHex, bytesToHex(keyPairFromSeed(seedA).publicKey));
  assert.equal(viewsA[1].pubkeyHex, bytesToHex(keyPairFromSeed(seedB).publicKey));
  assert.deepEqual(viewsA, viewsB);
  const outJson = JSON.stringify(viewsA);
  assert.equal(outJson.includes(minerSeeds[0]), false, 'seed hex never appears in public views');
  assert.throws(() => setA.assignMiners([slots[0]], { reset: true, minerSeeds: { 0: 'zz' } }), /minerSeeds|seed/i);
  assert.throws(() => setB.assignMiners([slots[0]], { reset: true, minerSeeds: { 0: 123 } }), /minerSeeds|seed/i);
  setA.closeAll();
  setB.closeAll();
});

test('startRuntimes refuses local miner keys that do not match genesis miner pubkeys', () => {
  const router = new MinerBusRouter();
  const clock = clockBox(2000);
  const set = new LocalMinerSet({ router, verify: verifyBytes, clock: clock.t });
  const wrongSeed = blake3(utf8('wrong-miner-key'));
  const rightSeed0 = blake3(utf8('right-miner-key:0'));
  const rightSeed1 = blake3(utf8('right-miner-key:1'));
  const rightSeed2 = blake3(utf8('right-miner-key:2'));
  const rightSeed3 = blake3(utf8('right-miner-key:3'));
  const rightSeeds = [rightSeed0, rightSeed1, rightSeed2, rightSeed3];
  const endpointMap = {};
  for (let id = 0; id < 4; id += 1) {
    endpointMap[id] = makeEndpointKey({ ownerPeerId: id === 1 ? 'b' : 'a', minerId: id, isFallback: false, hostPeerId: 'a' });
  }
  router.setEndpointOwners(Object.fromEntries(Object.entries(endpointMap).map(([id, ep]) => [ep, id === 1 ? 'b' : 'a'])));

  const sessionId = Uint8Array.from({ length: 16 }, (_, i) => 0x31 + i);
  const engine = makeMockNEngine(2, { finishEpoch: 99999 });
  const initialState = { slots: [0, 0], epoch: 0, winnerSeat: 0 };
  const stateBytes = utf8(JSON.stringify(initialState));
  const kp = nodeKeyPairFromSeed(blake3(utf8('mismatch-fee-player')));
  const rec = signFeeRecord({ sessionId, playerId: 0, pubkey: kp.publicKey, kind: 0, amount: 5n, nonce: 1 }, (m) => nodeSignBytes(kp.privateKey, m));
  const genesisFields = {
    version: PROTOCOL_VERSION,
    sessionId,
    rulesHash: blake3(utf8('mismatch-rules')),
    players: [{ pubkey: kp.publicKey, feeRecord: rec }],
    miners: rightSeeds.map((sd, id) => ({ id, pubkey: keyPairFromSeed(sd).publicKey })),
    initialStateRoot: engine.stateRoot(initialState),
    seed: blake3(utf8('mismatch-seed')),
    params: { ...partyTestParams(), rewardPerEpoch: 0 },
    escrowRef: 'escrow-mismatch',
    initialState: stateBytes,
  };
  const preimage = encodeGenesisPreimage(genesisFields);
  const minerSigs = rightSeeds.map((sd, id) => ({ minerId: id, sig: nodeSignBytes(nodeKeyPairFromSeed(sd).privateKey, preimage) }));
  const genesisBytes = encodeGenesis({ ...genesisFields, minerSigs });
  const genesis = decodeGenesis(genesisBytes);

  // Wrong key for slot 0 -> must refuse cleanly with zero runtimes started.
  set.assignMiners([{ id: 0, isFallback: false, endpointKey: endpointMap[0] }], { minerSeeds: { 0: bytesToHex(wrongSeed) } });
  assert.throws(() => set.startRuntimes(genesis, genesisBytes, {
    engineFactory: () => makeMockNEngine(2, { finishEpoch: 99999 }), endpointMap,
  }), /pubkey|genesis/i);
  assert.equal(set.started, false);
  assert.equal(set.runtimes.size, 0);

  // Reassign with matching key after closeAll -> starts normally.
  set.closeAll();
  set.assignMiners([{ id: 0, isFallback: false, endpointKey: endpointMap[0] }], { minerSeeds: { 0: bytesToHex(rightSeed0) } });
  set.startRuntimes(genesis, genesisBytes, {
    engineFactory: () => makeMockNEngine(2, { finishEpoch: 99999 }), endpointMap,
  });
  assert.equal(set.started, true);
  assert.equal(set.runtimes.size, 1);
  set.closeAll();
});

test('canonical commit/reveal convergence resolves split double-commit and early non-matching reveal without freeze', () => {
  const params = partyTestParams({ wcMs: 80, wrMs: 80, proposeTimeoutMs: 120, voteTimeoutMs: 120, maxView: 3, heartbeatTimeoutMs: 1000 });
  const R = 2;
  const engine = makeMockNEngine(R, { finishEpoch: 9999 });
  const initialState = { slots: [0, 0], epoch: 0, winnerSeat: 0 };
  const info = buildPartyGenesis({ R, engine, initialState, params, seedLabel: 'canon-converge' });
  const { genesis, playerKeys, minerKeys, sessionId } = info;
  const net = new MeshNet();
  const nodes = minerKeys.map((kp, i) => {
    const node = new MinerNode({
      id: i, sign: (m) => nodeSignBytes(kp.privateKey, m), verify: verifyBytes,
      genesis, engine, send: (bytes, opts) => net.send(i, bytes, opts || {}),
      now: 0, finalityPush: false,
      canonicalCommitConvergence: true, maxFutureCommitBufferEpochs: 64,
    });
    net.add(node);
    return node;
  });
  for (const n of nodes) n.start(0);
  net.deliver();
  for (const n of nodes) assert.equal(n.phase, PHASE.CommitWindow);

  const mkPair = (pid, payload, tag) => {
    const nonce = blake3(utf8(`canon:${tag}:${pid}`)).slice(0, 16);
    const commit = computeCommitHash(sessionId, 0, pid, payload, nonce);
    const c = signTxCommit({ version: PROTOCOL_VERSION, sessionId, epoch: 0, playerId: pid, commit }, (m) => nodeSignBytes(playerKeys[pid].privateKey, m));
    const r = signTxReveal({ version: PROTOCOL_VERSION, sessionId, epoch: 0, playerId: pid, payload, nonce }, (m) => nodeSignBytes(playerKeys[pid].privateKey, m));
    return { c, r, commit, payload };
  };
  const a0 = mkPair(0, Uint8Array.of(11, 1), 'A');
  const b0 = mkPair(0, Uint8Array.of(99, 2), 'B');
  const p1 = mkPair(1, Uint8Array.of(5, 3), 'P1');
  const canon = Buffer.compare(Buffer.from(a0.commit), Buffer.from(b0.commit)) <= 0 ? a0 : b0;
  const nonCanon = canon === a0 ? b0 : a0;

  // Split initial view: miners 0,1 only see commit A; miners 2,3 only see commit B.
  nodes[0].handleMessage(a0.c, 0);
  nodes[1].handleMessage(a0.c, 1);
  nodes[2].handleMessage(b0.c, 2);
  nodes[3].handleMessage(b0.c, 3);
  for (const n of nodes) n.handleMessage(p1.c, 'player');
  advance(net, nodes, 30, 5);

  // Non-canonical reveal arrives EARLY (before window closes); canonical reveal arrives LATE in RevealWindow.
  for (const n of nodes) n.handleMessage(nonCanon.r, 'player');
  advance(net, nodes, 55, 5);
  for (const n of nodes) n.handleMessage(canon.r, 'player');
  for (const n of nodes) n.handleMessage(p1.r, 'player');

  for (let i = 0; i < 60 && !nodes.every((n) => n.chain.length >= 1); i += 1) {
    advance(net, nodes, 10, 5);
  }

  for (const n of nodes) {
    assert.ok(n.chain.length >= 1, `miner ${n.id} confirmed epoch 0 (chainLen=${n.chain.length}, phase=${n.phase}, view=${n.view})`);
  }
  const commitsHex = nodes.map((n) => (n.chain[0].commits[0] ? bytesToHex(n.chain[0].commits[0]) : null));
  assert.deepEqual(commitsHex, new Array(4).fill(bytesToHex(canon.commit)), 'all 4 miners converged on canonical min commit');
  for (const n of nodes) {
    assert.equal(n.frozenReason, null, `miner ${n.id} must not freeze: ${n.frozenReason}`);
  }
  const expectedStateRoot = engine.execute(engine.deserializeState(genesis.initialState), {
    epoch: 0, k: params.k, playerPayloads: [canon.payload, Uint8Array.of(5, 3)],
  }).stateRoot;
  for (const n of nodes) {
    assert.equal(bytesToHex(n.chain[0].stateRoot), bytesToHex(expectedStateRoot), `miner ${n.id} block state root matches canonical payload`);
  }
});

test('pauseViewTimeoutWithoutQuorum keeps 2-of-4 miners live across long peer outage then resumes after rejoin', () => {
  const params = partyTestParams({
    k: 4, wcMs: 60, wrMs: 60, proposeTimeoutMs: 90, voteTimeoutMs: 90, maxView: 3, heartbeatTimeoutMs: 400,
  });
  const R = 2;
  const engine = makeMockNEngine(R, { finishEpoch: 9999 });
  const initialState = { slots: [0, 0], epoch: 0, winnerSeat: 0 };
  const info = buildPartyGenesis({ R, engine, initialState, params, seedLabel: 'quorum-pause' });
  const { genesis, playerKeys, minerKeys, sessionId } = info;

  // Controllable bus with simulated offline miner set (messages to/from offline miners dropped, nodes not ticked).
  const bus = [];
  const offline = new Set([2, 3]);
  const mkNode = (i) => new MinerNode({
    id: i, sign: (m) => nodeSignBytes(minerKeys[i].privateKey, m), verify: verifyBytes,
    genesis, engine, now: 0,
    pauseViewTimeoutWithoutQuorum: true,
    maxFutureCommitBufferEpochs: 64, canonicalCommitConvergence: true, followProposerHeaderImmediately: true,
    send: (bytes, opts) => {
      const targets = opts && opts.to !== undefined ? [opts.to] : [0, 1, 2, 3].filter((x) => x !== i);
      for (const to of targets) bus.push({ from: i, to, bytes: bytes.slice() });
    },
  });
  const nodes = [0, 1, 2, 3].map(mkNode);
  // Nodes 0 and 1 start alone; 2 and 3 are offline (not started yet, simulating multi-second reload outage).
  nodes[0].start(0);
  nodes[1].start(0);
  let now = 0;
  const pumpMs = (ms) => {
    const end = now + ms;
    while (now < end) {
      now += 10;
      // Deliver messages from online to online (online miners keep re-broadcasting commits they hold).
      let guard = 0;
      while (bus.length && guard < 20000) {
        guard += 1;
        const m = bus.shift();
        if (offline.has(m.from) || offline.has(m.to)) continue;
        const target = nodes[m.to];
        try { target.handleMessage(m.bytes, m.from); } catch { /* ignore */ }
      }
      for (const n of nodes) if (!offline.has(n.id)) n.tick(now);
    }
  };
  pumpMs(6000); // 6 seconds with only 2 of 4 miners online — old behavior would burn maxView in ~1s and freeze!
  for (const i of [0, 1]) {
    assert.equal(nodes[i].frozenReason, null, `miner ${i} must not audit-freeze during temporary 2-of-4 quorum outage (got ${nodes[i].frozenReason})`);
    assert.notEqual(nodes[i].phase, PHASE.Done);
    assert.notEqual(nodes[i].phase, PHASE.FrozenAudit);
  }

  // Miners 2 and 3 come back online (fresh runtimes after reload) and all 4 participate in epoch 0.
  offline.clear();
  nodes[2] = mkNode(2); nodes[3] = mkNode(3);
  // Re-register bus sender for replaced nodes (bus closures reference index `i` not node object, so works directly).
  nodes[2].start(now); nodes[3].start(now);

  const step = 20;
  const end = now + 6000;
  let payloadDone = new Set();
  while (now < end && !nodes.every((n) => n.chain.length >= 1)) {
    // Feed player 0 and player 1 commits/reveals into all live nodes each window tick.
    const e = 0;
    for (const pid of [0, 1]) {
      const payload = Uint8Array.of(20 + pid, 1);
      const nonce = blake3(utf8(`qp:nonce:${pid}`)).slice(0, 16);
      const commit = computeCommitHash(sessionId, e, pid, payload, nonce);
      const c = signTxCommit({ version: PROTOCOL_VERSION, sessionId, epoch: e, playerId: pid, commit }, (m) => nodeSignBytes(playerKeys[pid].privateKey, m));
      const r = signTxReveal({ version: PROTOCOL_VERSION, sessionId, epoch: e, playerId: pid, payload, nonce }, (m) => nodeSignBytes(playerKeys[pid].privateKey, m));
      for (const n of nodes) {
        try { n.handleMessage(c, null); n.handleMessage(r, null); } catch { /* ignore */ }
      }
      payloadDone.add(pid);
    }
    pumpMs(step);
  }
  void payloadDone;
  const snapDesc = nodes.map((n) => {
    const ages = [...n.lastSeen.entries()].map(([k, v]) => `${k}:${Math.round(n.now - v)}`).join(',');
    return `m${n.id}[frz=${n.frozenReason},ph=${n.phase},e=${n.epoch},v=${n.view},L=${n.chain.length},live=${n._liveMinerCountForQuorum()},ages=${ages},inv=${n.dropped.invalid},stale=${n.dropped.stale},faults=${n.faults.length},commits=${n.commits ? n.commits.filter(Boolean).length : -1}]`;
  }).join(' | ');
  for (const n of nodes) {
    assert.equal(n.frozenReason, null, `miner ${n.id} not frozen after quorum returns :: ${snapDesc}`);
    assert.ok(n.chain.length >= 1, `miner ${n.id} confirmed block 0 after quorum recovery :: ${snapDesc}`);
  }
});

test('canonicalCommitConvergence rebuilds proposal roots on view rotation from late current-epoch txs (no fixed 2:2 split freeze)', () => {
  const params = partyTestParams({
    k: 4, wcMs: 60, wrMs: 60, proposeTimeoutMs: 90, voteTimeoutMs: 90, maxView: 3, heartbeatTimeoutMs: 400,
  });
  const R = 2;
  const engine = makeMockNEngine(R, { finishEpoch: 9999 });
  const initialState = { slots: [0, 0], epoch: 0, winnerSeat: 0 };
  const info = buildPartyGenesis({ R, engine, initialState, params, seedLabel: 'canon-pool-rotate' });
  const { genesis, playerKeys, minerKeys, sessionId } = info;

  const bus = [];
  const nodes = [0, 1, 2, 3].map((i) => new MinerNode({
    id: i, sign: (m) => nodeSignBytes(minerKeys[i].privateKey, m), verify: verifyBytes,
    genesis, engine, now: 0,
    canonicalCommitConvergence: true, followProposerHeaderImmediately: true,
    send: (bytes, opts) => {
      const targets = opts && opts.to !== undefined ? [opts.to] : [0, 1, 2, 3].filter((x) => x !== i);
      for (const to of targets) bus.push({ from: i, to, bytes: bytes.slice() });
    },
  }));
  for (const n of nodes) n.start(0);

  const txFor = (pid) => {
    const payload = Uint8Array.of(30 + pid, 2);
    const nonce = blake3(utf8(`canon-pool:nonce:${pid}`)).slice(0, 16);
    const commit = computeCommitHash(sessionId, 0, pid, payload, nonce);
    return {
      payload,
      c: signTxCommit({ version: PROTOCOL_VERSION, sessionId, epoch: 0, playerId: pid, commit }, (m) => nodeSignBytes(playerKeys[pid].privateKey, m)),
      r: signTxReveal({ version: PROTOCOL_VERSION, sessionId, epoch: 0, playerId: pid, payload, nonce }, (m) => nodeSignBytes(playerKeys[pid].privateKey, m)),
    };
  };
  const t0 = txFor(0);
  const t1 = txFor(1);

  let now = 0;
  let injectedLateT1 = false;
  const t1CHex = bytesToHex(t1.c);
  const t1RHex = bytesToHex(t1.r);
  const pastWindows = () => nodes.every((n) => n.phase === PHASE.VoteCollect || n.phase === PHASE.AwaitHeader || n.phase === PHASE.Propose);
  while (now < 5000 && !nodes.every((n) => n.chain.length >= 1 && n.epoch >= 1)) {
    now += 10;
    if (!injectedLateT1 && pastWindows()) injectedLateT1 = true;
    for (const n of nodes) {
      // Only pid 0's tx reaches miners 2 and 3 during window close (miners 0,1 see both).
      n.handleMessage(t0.c, null); n.handleMessage(t0.r, null);
      if (injectedLateT1 || n.id <= 1) { n.handleMessage(t1.c, null); n.handleMessage(t1.r, null); }
    }
    let guard = 0;
    while (bus.length && guard < 20000) {
      guard += 1;
      const m = bus.shift();
      if (!injectedLateT1 && m.to >= 2) {
        const h = bytesToHex(m.bytes);
        if (h === t1CHex || h === t1RHex) continue;
      }
      try { nodes[m.to].handleMessage(m.bytes, m.from); } catch { /* ignore */ }
    }
    for (const n of nodes) n.tick(now);
  }

  const desc = nodes.map((n) => `m${n.id}[L=${n.chain.length},v=${n.view},e=${n.epoch},frz=${n.frozenReason},rr=${n.lastRejectReason}]`).join(' ');
  for (const n of nodes) {
    assert.equal(n.frozenReason, null, `miner ${n.id} must not freeze on transient window close skew :: ${desc}`);
    assert.ok(n.chain.length >= 1, `miner ${n.id} confirmed epoch 0 after view rotation :: ${desc}`);
    assert.deepEqual(n.chain[0].payloads[1], t1.payload, `miner ${n.id} block 0 includes late-arriving pid 1 payload :: ${desc}`);
  }
  const expectedRoot = engine.execute(engine.deserializeState(genesis.initialState), {
    epoch: 0, k: params.k, playerPayloads: [t0.payload, t1.payload],
  }).stateRoot;
  for (const n of nodes) {
    assert.equal(bytesToHex(n.chain[0].stateRoot), bytesToHex(expectedRoot), `miner ${n.id} block 0 stateRoot matches full canonical payloads`);
  }
});

test('_canonBroadcastKeys is cleared on epoch reset so canonical relay never permanently saturates at 8192', () => {
  const params = partyTestParams({
    k: 4, wcMs: 60, wrMs: 60, proposeTimeoutMs: 90, voteTimeoutMs: 90, maxView: 3, heartbeatTimeoutMs: 400,
  });
  const R = 2;
  const engine = makeMockNEngine(R, { finishEpoch: 9999 });
  const initialState = { slots: [0, 0], epoch: 0, winnerSeat: 0 };
  const info = buildPartyGenesis({ R, engine, initialState, params, seedLabel: 'canon-broadcast-reset' });
  const sent = [];
  const n = new MinerNode({
    id: 0, sign: (m) => nodeSignBytes(info.minerKeys[0].privateKey, m), verify: verifyBytes,
    genesis: info.genesis, engine, now: 0, canonicalCommitConvergence: true,
    send: (bytes, opts) => { sent.push({ bytes, opts }); },
  });
  n._canonBroadcastKeys = new Set(Array.from({ length: 8192 }, (_, i) => 'c:' + i));
  n.epoch = 1;
  n._resetEpochState();
  assert.equal(n._canonBroadcastKeys.size, 0, '_canonBroadcastKeys cleared on epoch transition');
  n._broadcastCanonTx(new Uint8Array([1, 2, 3]), new Uint8Array(32).fill(7), 'c');
  assert.ok(sent.length > 0, 'canonical tx relay resumes in new epoch instead of staying muted after 8192');
});

test('C3-dedup: shared minerPubkeyMapFromList used by LocalMinerSet and Worker with matching pubkey logic', async () => {
  const fs = await import('node:fs');
  const mod = await import('../src/chain/party-miner-host.js');
  assert.equal(typeof mod.minerPubkeyMapFromList, 'function', 'party-miner-host exports minerPubkeyMapFromList');
  const pkA = new Uint8Array(32).fill(0xab);
  const map = mod.minerPubkeyMapFromList([
    { id: 1, pubkey: pkA },
    { id: 2, pubkeyHex: 'CD'.repeat(32) },
    null,
    { id: 3, pubkey: null },
  ]);
  assert.ok(map instanceof Map);
  assert.equal(map.get(1), 'ab'.repeat(32), 'Uint8Array pubkey normalized to lowercase hex');
  assert.equal(map.get(2), 'cd'.repeat(32), 'pubkeyHex normalized to lowercase');
  assert.equal(map.has(3), false, 'entries without valid hex pubkey omitted');

  const hostSrc = fs.readFileSync(new URL('../src/chain/party-worker-core.js', import.meta.url), 'utf8');
  const s = hostSrc.indexOf('  _localMinerKeysMatchGenesis() {');
  const e = hostSrc.indexOf('\n  _', s + 10);
  const body = hostSrc.slice(s, e > s ? e : s + 1200);
  assert.ok(body.includes('minerPubkeyMapFromList('), 'Worker _localMinerKeysMatchGenesis uses shared helper');
  assert.equal(body.includes('m.pubkey instanceof Uint8Array'), false, 'Worker no longer duplicates inline pubkey hex loop');
});

async function buildCanonPairFixture(label) {
  const { bytesToHex } = await import('../src/chain/bytes.js');
  const { PROTOCOL_VERSION } = await import('../src/chain/protocol.js');
  const params = partyTestParams({ k: 4, wcMs: 120, wrMs: 80, proposeTimeoutMs: 150, voteTimeoutMs: 120, maxView: 3, heartbeatTimeoutMs: 500 });
  const R = 2;
  const engine = makeMockNEngine(R, { finishEpoch: 9999 });
  const initialState = { slots: [0, 0], epoch: 0, winnerSeat: 0 };
  const info = buildPartyGenesis({ R, engine, initialState, params, seedLabel: label });
  const { sessionId, playerKeys } = info;
  const payload1 = new Uint8Array([7, 8, 9]);
  const payload2 = new Uint8Array([4, 5]);
  const nonce1 = new Uint8Array(16).fill(0x11);
  const n1hex = (n) => {
    const arr = new Uint8Array(16);
    arr[15] = n & 0xff; arr[14] = (n >> 8) & 0xff;
    return arr;
  };
  let nonce2 = null;
  let c1 = null;
  let c2 = null;
  const c1hash = computeCommitHash(sessionId, 0, 0, payload1, nonce1);
  for (let n = 1; n < 5000; n += 1) {
    const candNonce = n1hex(n);
    const candCommit = computeCommitHash(sessionId, 0, 0, payload2, candNonce);
    if (bytesToHex(candCommit) < bytesToHex(c1hash)) {
      nonce2 = candNonce; c2 = candCommit; c1 = c1hash; break;
    }
  }
  if (!nonce2) throw new Error('could not find smaller commit hash nonce');
  const signP = (m) => nodeSignBytes(playerKeys[0].privateKey, m);
  const c1Bytes = signTxCommit({ version: PROTOCOL_VERSION, sessionId, epoch: 0, playerId: 0, commit: c1 }, signP);
  const r1Bytes = signTxReveal({ version: PROTOCOL_VERSION, sessionId, epoch: 0, playerId: 0, payload: payload1, nonce: nonce1 }, signP);
  const r2Bytes = signTxReveal({ version: PROTOCOL_VERSION, sessionId, epoch: 0, playerId: 0, payload: payload2, nonce: nonce2 }, signP);
  return { info, engine, params, payload1, payload2, c1Bytes, r1Bytes, r2Bytes };
}

function makeCanonTestMiner(id, info, engine) {
  return new MinerNode({
    id, sign: (m) => nodeSignBytes(info.minerKeys[id].privateKey, m), verify: verifyBytes,
    genesis: info.genesis, engine, now: 0, canonicalCommitConvergence: true,
    send: () => {},
  });
}

test('canon pool pair-consistency: equal candidate sets in different arrival orders converge to pair-valid roots', async () => {
  const { bytesToHex, bytesEqual } = await import('../src/chain/bytes.js');
  const { computeCommitHash } = await import('../src/chain/protocol.js');
  const { info, engine, c1Bytes, r1Bytes, r2Bytes } = await buildCanonPairFixture('canon-pair-consist');
  const a = makeCanonTestMiner(0, info, engine);
  const b = makeCanonTestMiner(1, info, engine);
  a.start(0);
  b.start(0);

  // Same candidate set {C1 commit, R1, R2} (C2 = hash(R2) < C1) in DIFFERENT arrival orders.
  a._onCommitCanonical(c1Bytes);
  a._onRevealCanonical(r2Bytes);
  a._onRevealCanonical(r1Bytes);
  b._onRevealCanonical(r2Bytes);
  b._onCommitCanonical(c1Bytes);
  b._onRevealCanonical(r1Bytes);

  a._rebuildCanonicalEpochInputsFromPool();
  b._rebuildCanonicalEpochInputsFromPool();

  assert.ok(bytesEqual(a.commitRoot, b.commitRoot), 'commitRoot converges across nodes with equal candidate set');
  assert.equal(bytesToHex(a.revealRoot), bytesToHex(b.revealRoot), 'revealRoot converges identically');
  assert.equal(a._localMissingReveal[0], false, 'no poisoned missing-reveal fallback when valid pairs exist in pool');
  assert.equal(b._localMissingReveal[0], false);
  const pairHashA = computeCommitHash(info.sessionId, 0, 0, a.effectivePayloads[0], a.effectiveNonces[0]);
  assert.ok(bytesEqual(pairHashA, a.effectiveCommits[0]), 'chosen reveal payload+nonce hashes to chosen effectiveCommit (no C1/EMPTY mismatch)');
});

test('canon pool reveal-derived commit candidates: node with reveal-only first converges commitRoot with node holding C1 commit', async () => {
  const { bytesToHex } = await import('../src/chain/bytes.js');
  const { info, engine, payload1, c1Bytes, r1Bytes } = await buildCanonPairFixture('canon-reveal-first');
  const c = makeCanonTestMiner(0, info, engine);
  const d = makeCanonTestMiner(1, info, engine);
  c.start(0);
  d.start(0);

  c._onRevealCanonical(r1Bytes); // reveal arrived before its commit TX message
  d._onCommitCanonical(c1Bytes);
  d._onRevealCanonical(r1Bytes);

  c._rebuildCanonicalEpochInputsFromPool();
  d._rebuildCanonicalEpochInputsFromPool();

  assert.equal(bytesToHex(c.commitRoot), bytesToHex(d.commitRoot), 'commitRoot includes reveal-derived commit candidate C1');
  assert.equal(bytesToHex(c.revealRoot), bytesToHex(d.revealRoot), 'revealRoot converges with matching payload1');
  void payload1;
});
