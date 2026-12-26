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
