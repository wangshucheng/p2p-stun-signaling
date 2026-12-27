import test from 'node:test';
import assert from 'node:assert/strict';
import { PartyWorkerHost } from '../src/chain/party-worker-core.js';
import { makeEndpointKey } from '../src/chain/party-router.js';
import {
  PARTY_RULES_HASH_HEX,
  createInitialPartyState,
  createPartyEngine,
  serializePartyState,
  partyStateRoot,
} from '../src/chain/party-engine.js';
import { encodePartyBoardPayload } from '../src/chain/party-payload.js';
import {
  signFeeRecord, encodeGenesisPreimage, encodeGenesis, decodeFeeRecord, verifyFeeRecord,
  computeCommitHash, computeCommitRoot, computeRevealRoot, signBlockHeader, PROTOCOL_VERSION,
} from '../src/chain/protocol.js';
import { keyPairFromSeed, signBytes, verifyBytes } from '../src/chain/keys-pure.js';
import { blake3 } from '../src/chain/blake3.js';
import { utf8, bytesToHex, hexToBytes } from '../src/chain/bytes.js';

const T_PARAMS = Object.freeze({
  k: 4,
  wcMs: 100,
  wrMs: 60,
  maxView: 3,
  rewardPerEpoch: 100,
  proposeTimeoutMs: 180,
  voteTimeoutMs: 160,
  heartbeatTimeoutMs: 2000,
  commitReveal: true,
  turnBased: false,
  tExecMs: 20,
  marginMs: 20,
});

function makeSeed(label) {
  return blake3(utf8(label));
}

function genesisFieldsFromJson(j) {
  return {
    sessionId: hexToBytes(j.sessionIdHex),
    rulesHash: hexToBytes(j.rulesHashHex),
    players: j.players.map((p) => {
      const bytes = hexToBytes(p.feeRecordHex);
      const decoded = decodeFeeRecord(bytes);
      return { pubkey: hexToBytes(p.pubkeyHex), feeRecord: { ...decoded, bytes } };
    }),
    miners: j.miners.map((m) => ({ id: Number(m.id), pubkey: hexToBytes(m.pubkeyHex) })).sort((a, b) => a.id - b.id),
    initialStateRoot: hexToBytes(j.initialStateRootHex),
    seed: hexToBytes(j.seedHex),
    params: j.params,
    escrowRef: j.escrowRef,
    initialState: hexToBytes(j.initialStateHex),
  };
}

function buildGenesis({
  sessionIdHex, params, roster, playerSeeds, minerPubById, seedLabel = 'worker-core:genesis-seed',
  settings = {}, maxEpochs = 99999, escrowRef = 'escrow-worker-core-test',
}) {
  const sessionId = hexToBytes(sessionIdHex);
  const ps = createInitialPartyState({
    seed32: makeSeed(seedLabel), sessionIdHex, roster, rules: { settings, maxEpochs },
  });
  const players = playerSeeds.map((seed, pid) => {
    const kp = keyPairFromSeed(seed);
    const rec = signFeeRecord({
      sessionId, pubkey: kp.publicKey, playerId: pid, kind: pid === 0 ? 0 : 1, amount: 0, nonce: pid + 1,
    }, (m) => signBytes(seed, m));
    return { pubkeyHex: bytesToHex(kp.publicKey), feeRecordHex: bytesToHex(rec.bytes) };
  });
  const miners = Object.keys(minerPubById).map(Number).sort((a, b) => a - b)
    .map((id) => ({ id, pubkeyHex: minerPubById[id] }));
  const genesis = {
    sessionIdHex,
    rulesHashHex: PARTY_RULES_HASH_HEX,
    players,
    miners,
    initialStateRootHex: bytesToHex(partyStateRoot(ps)),
    seedHex: bytesToHex(makeSeed(seedLabel)),
    params,
    escrowRef,
    initialStateHex: bytesToHex(serializePartyState(ps)),
  };
  const preimage = encodeGenesisPreimage(genesisFieldsFromJson(genesis));
  return {
    genesis,
    genesisHashHex: bytesToHex(blake3(preimage)),
    genesisPreimageHex: bytesToHex(preimage),
  };
}

function createCluster() {
  const clock = { now: 100000 };
  const hosts = new Map();
  const outbox = new Map();
  const attach = (peerId) => {
    const msgs = [];
    const host = new PartyWorkerHost({
      postToMain: (m) => {
        // Mirror Worker→main postMessage structured-clone constraints (e.g. no functions in snapshot).
        if (m && m.t === 'update') structuredClone(m.snapshot);
        msgs.push(m);
        if (m.t === 'sendTo') {
          const target = hosts.get(m.toPeerId);
          if (target) queueMicrotask(() => target.handleMainMessage({ t: 'inChainEnvelope', fromPeerId: peerId, data: m.msg }));
        } else if (m.t === 'sendMany') {
          for (const to of m.toPeerIds || []) {
            const target = hosts.get(to);
            if (target) queueMicrotask(() => target.handleMainMessage({ t: 'inChainEnvelope', fromPeerId: peerId, data: m.msg }));
          }
        }
      },
      clock: () => clock.now,
      autoLoop: false,
    });
    hosts.set(peerId, host);
    outbox.set(peerId, msgs);
    host.__testMessages = msgs;
    return host;
  };
  return { clock, hosts, outbox, attach };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function minerKeysFrom(msgs) {
  for (const m of msgs) if (m.t === 'minerKeys') return m.miners;
  return null;
}

function lastSnapshot(host) {
  const msgs = host.__testMessages;
  if (!msgs) return null;
  for (let i = msgs.length - 1; i >= 0; i -= 1) if (msgs[i].t === 'update') return msgs[i].snapshot;
  return null;
}

/**
 * Deterministic driver: sends `act` once per confirmed-turn key and continuous mask samples in minigame.
 * @returns {boolean} true when a board act was sent
 */
function driveInputs(hosts, pidHostMap, R, state) {
  const leader = hosts.get(pidHostMap[0]);
  const cc = leader && leader.chainClient;
  if (!cc || cc.confirmedEpoch < 0) return;
  const core = cc.confirmedState.core;
  if (!core || core.phase !== 'playing') return;
  const seat = core.currentSeat;
  const phase = core.turn && core.turn.phase;
  if (phase === 'roll' && seat < R) {
    const key = `${cc.confirmedEpoch}:${core.round}:${seat}:${phase}`;
    if (state.lastActKey === key) return;
    state.lastActKey = key;
    hosts.get(pidHostMap[seat]).handleMainMessage({ t: 'act', pid: seat, op: 'roll', payload: {} });
  } else if (phase === 'shop' && seat < R) {
    const key = `${cc.confirmedEpoch}:${core.round}:${seat}:${phase}`;
    if (state.lastActKey === key) return;
    state.lastActKey = key;
    hosts.get(pidHostMap[seat]).handleMainMessage({ t: 'act', pid: seat, op: 'shopBuy', payload: { itemId: null } });
  } else if (phase === 'minigame') {
    for (let pid = 0; pid < R; pid += 1) {
      const host = hosts.get(pidHostMap[pid]);
      if (!host || !host.players.has(pid)) continue;
      const tick = Math.floor(cc.confirmedEpoch * 7 + (core.round || 0));
      host.handleMainMessage({ t: 'maskSample', pid, mask: (17 + pid * 3 + tick) & 31 });
    }
  }
}

async function runCluster(cluster, { pidHostMap, R, until, maxIter = 900, clockRef = cluster.clock }) {
  const state = { lastActKey: '' };
  for (let i = 0; i < maxIter; i += 1) {
    clockRef.now += 20;
    driveInputs(cluster.hosts, pidHostMap, R, state);
    for (const host of cluster.hosts.values()) host.pump(clockRef.now);
    await flush();
    if (until && until(cluster, i)) return i;
  }
  return maxIter;
}

function collectAllOutbound(cluster) {
  const all = [];
  for (const msgs of cluster.outbox.values()) all.push(...msgs);
  return all;
}

function findKeyLeak(value, path = '$') {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findKeyLeak(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (/seed|privatekey/i.test(k)) return `${path}.${k}`;
      const hit = findKeyLeak(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

test('online R=5: zero-miner player input reaches confirmed chain, roots converge, no secret leaks', { timeout: 180000 }, async () => {
  const cluster = createCluster();
  const peerIds = ['w0', 'w1', 'w2', 'w3', 'w4'];
  for (const p of peerIds) cluster.attach(p);
  const hosts = cluster.hosts;
  const R = 5;
  const sessionIdHex = '1a2b3c4d5e6f708192a3b4c5d6e7f809';
  const memberPeerIds = peerIds.slice();

  const playerSeeds = [];
  const myPlayerSeeds = {};
  for (let pid = 0; pid < R; pid += 1) {
    const seed = makeSeed(`worker-core-A:player:${pid}`);
    playerSeeds.push(seed);
    myPlayerSeeds[pid] = bytesToHex(seed);
  }

  /** @type {Record<string, string>} */
  const endpointMap = {};
  /** @type {Record<string, string>} */
  const endpointOwners = {};
  for (let id = 0; id < 4; id += 1) {
    const ep = makeEndpointKey({ ownerPeerId: `w${id}`, minerId: id, isFallback: false });
    endpointMap[id] = ep;
    endpointOwners[ep] = `w${id}`;
  }

  const roster = [];
  for (let pid = 0; pid < R; pid += 1) roster.push({ id: `p${pid}`, name: `P${pid}` });
  roster.push({ id: 'bot0', name: 'Bot', isBot: true });

  for (let pid = 0; pid < R; pid += 1) {
    const peer = `w${pid}`;
    const host = hosts.get(peer);
    host.__testMessages = cluster.outbox.get(peer);
    host.handleMainMessage({
      t: 'init',
      sessionKind: 'online',
      myPlayerSeeds: { [pid]: myPlayerSeeds[pid] },
      myPids: [pid],
      memberPeerIds,
      myPeerId: peer,
      params: T_PARAMS,
    });
    const slots = pid < 4 ? [{ id: pid, isFallback: false, endpointKey: endpointMap[pid] }] : [];
    host.handleMainMessage({ t: 'assignMiners', slots, endpointOwners, endpointMap });
  }
  await flush();

  /** @type {Record<number, string>} */
  const minerPubById = {};
  for (const p of peerIds) {
    const keys = minerKeysFrom(cluster.outbox.get(p));
    assert.ok(Array.isArray(keys), `${p} must post minerKeys`);
    for (const k of keys) minerPubById[k.id] = k.pubkeyHex;
  }
  assert.deepEqual(Object.keys(minerPubById).map(Number).sort((a, b) => a - b), [0, 1, 2, 3]);
  assert.equal(minerKeysFrom(cluster.outbox.get('w4')).length, 0);

  const built = buildGenesis({
    sessionIdHex, params: T_PARAMS, roster, playerSeeds, minerPubById, seedLabel: 'worker-core-A:genesis',
  });

  for (const p of peerIds) {
    hosts.get(p).handleMainMessage({
      t: 'setGenesisContext',
      genesis: built.genesis,
      genesisHashHex: built.genesisHashHex,
      genesisPreimageHex: built.genesisPreimageHex,
    });
  }
  await flush();
  await flush();

  for (const p of peerIds) {
    const host = hosts.get(p);
    const msgs = cluster.outbox.get(p);
    assert.ok(msgs.some((m) => m.t === 'genesisStarted' && m.sessionIdHex === sessionIdHex), `${p} genesisStarted`);
    assert.ok(host.chainClient, `${p} chainClient ready`);
    assert.equal(host.chainClient.sessionId && bytesToHex(host.chainClient.sessionId), sessionIdHex);
    assert.equal(msgs.some((m) => m.t === 'toast' && /校验失败/.test(m.text || '')), false, `${p} toast: ${JSON.stringify(msgs.filter((m) => m.t === 'toast'))}`);
  }
  assert.equal(hosts.get('w4').localMiners.slots.size, 0);
  for (let i = 0; i < 4; i += 1) assert.equal(hosts.get(`w${i}`).localMiners.slots.size, 1);

  const pidHostMap = { 0: 'w0', 1: 'w1', 2: 'w2', 3: 'w3', 4: 'w4' };
  const targetEpoch = 11;
  await runCluster(cluster, {
    pidHostMap, R,
    maxIter: 1500,
    until: (c) => peerIds.every((p) => c.hosts.get(p).chainClient && c.hosts.get(p).chainClient.confirmedEpoch >= targetEpoch),
  });

  // Wait for everyone to converge on the same confirmed epoch.
  const sameTip = () => {
    const eps = peerIds.map((p) => hosts.get(p).chainClient.confirmedEpoch);
    const roots = peerIds.map((p) => hosts.get(p).chainClient.getStateRoot());
    return eps.every((e) => e === eps[0]) && new Set(roots).size === 1;
  };
  await runCluster(cluster, {
    pidHostMap, R,
    maxIter: 400,
    until: () => peerIds.every((p) => hosts.get(p).chainClient.confirmedEpoch >= targetEpoch) && sameTip(),
  });

  for (const p of peerIds) {
    const cc = hosts.get(p).chainClient;
    assert.ok(cc.confirmedEpoch >= targetEpoch, `${p} confirmedEpoch=${cc.confirmedEpoch}`);
    assert.equal(cc.anomaly, false, `${p} anomaly`);
  }
  const eps = peerIds.map((p) => hosts.get(p).chainClient.confirmedEpoch);
  assert.equal(new Set(eps).size, 1, `confirmed epochs differ: ${eps.join(',')}`);
  const roots = peerIds.map((p) => hosts.get(p).chainClient.getStateRoot());
  assert.equal(new Set(roots).size, 1, `state roots differ: ${roots.join(',')}`);
  assert.equal(hosts.get('w4').localMiners.slots.size, 0, 'w4 still hosts zero miners');

  const w4Blocks = hosts.get('w4').chainClient.blocks;
  assert.equal(w4Blocks.some((b) => b.payloads[4] && b.payloads[4].length > 0), true, 'w4 input must land in confirmed blocks');
  assert.equal(hosts.get('w4').chainClient.blocks.length, hosts.get('w0').chainClient.blocks.length);

  // Snapshot sanity for the pure player host.
  const snap = lastSnapshot(hosts.get('w4'));
  assert.ok(snap && typeof snap.confirmedRootHex === 'string');
  assert.equal(snap.localMinerCount, 0);
  assert.equal(snap.localIndependentMinerCount, 0);
  assert.equal(snap.localFallbackMinerCount, 0);
  assert.ok(snap.confirmedEpoch >= targetEpoch);
  assert.equal(snap.confirmedNonEmptyPayloadCounts.length, R);
  assert.ok(snap.confirmedNonEmptyPayloadCounts[4] > 0);
  assert.ok(snap.recentBlocks.length > 0 && snap.recentBlocks.length <= 32);
  assert.ok(typeof snap.recentBlocks[0].headerHex === 'string');
  assert.equal(snap.recentBlocks[0].payloadsHex.length, R);

  // Secret leak checks across all outbound messages from all hosts.
  const allOutbound = collectAllOutbound(cluster);
  assert.ok(allOutbound.length > 0);
  const leakKey = findKeyLeak(allOutbound);
  assert.equal(leakKey, null, `secret-looking key leaked at ${leakKey}`);
  const joined = JSON.stringify(allOutbound);
  for (let pid = 0; pid < R; pid += 1) {
    assert.equal(joined.includes(myPlayerSeeds[pid]), false, `player ${pid} seed leaked`);
  }
  for (const p of peerIds) {
    for (const seed of hosts.get(p).localMiners.seeds.values()) {
      assert.equal(joined.includes(bytesToHex(seed)), false, `miner seed leaked on ${p}`);
    }
  }
  for (const p of peerIds) {
    const toasts = cluster.outbox.get(p).filter((m) => m.t === 'toast');
    assert.deepEqual(toasts, [], `${p} unexpected toasts: ${JSON.stringify(toasts)}`);
  }
});

test('host fallback miners (3 on host + 1 on guest) and local startLocal (4 local miners)', { timeout: 180000 }, async () => {
  const cluster = createCluster();
  const peerIds = ['h', 'g'];
  for (const p of peerIds) cluster.attach(p);
  const hosts = cluster.hosts;
  const R = 2;
  const sessionIdHex = '22222222222222222222222222222222';

  const playerSeeds = [makeSeed('worker-core-B:player:0'), makeSeed('worker-core-B:player:1')];
  const ep0 = makeEndpointKey({ ownerPeerId: 'h', minerId: 0, isFallback: false });
  const ep1 = makeEndpointKey({ ownerPeerId: 'g', minerId: 1, isFallback: false });
  const ep2 = makeEndpointKey({ ownerPeerId: 'h', minerId: 2, isFallback: true, hostPeerId: 'h' });
  const ep3 = makeEndpointKey({ ownerPeerId: 'h', minerId: 3, isFallback: true, hostPeerId: 'h' });
  const endpointMap = { 0: ep0, 1: ep1, 2: ep2, 3: ep3 };
  const endpointOwners = { [ep0]: 'h', [ep1]: 'g', [ep2]: 'h', [ep3]: 'h' };

  hosts.get('h').handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 0: bytesToHex(playerSeeds[0]) }, myPids: [0],
    memberPeerIds: peerIds, myPeerId: 'h', params: T_PARAMS,
  });
  hosts.get('h').handleMainMessage({
    t: 'assignMiners',
    slots: [
      { id: 0, isFallback: false, endpointKey: ep0 },
      { id: 2, isFallback: true, endpointKey: ep2 },
      { id: 3, isFallback: true, endpointKey: ep3 },
    ],
    endpointOwners, endpointMap,
  });
  hosts.get('g').handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(playerSeeds[1]) }, myPids: [1],
    memberPeerIds: peerIds, myPeerId: 'g', params: T_PARAMS,
  });
  hosts.get('g').handleMainMessage({
    t: 'assignMiners', slots: [{ id: 1, isFallback: false, endpointKey: ep1 }], endpointOwners, endpointMap,
  });
  await flush();

  /** @type {Record<number, string>} */
  const minerPubById = {};
  for (const p of peerIds) {
    for (const k of minerKeysFrom(cluster.outbox.get(p))) minerPubById[k.id] = k.pubkeyHex;
  }
  assert.equal(Object.keys(minerPubById).length, 4);

  const roster = [
    { id: 'p0', name: 'P0' }, { id: 'p1', name: 'P1' }, { id: 'bot0', name: 'Bot', isBot: true },
  ];
  const built = buildGenesis({
    sessionIdHex, params: T_PARAMS, roster, playerSeeds, minerPubById, seedLabel: 'worker-core-B:genesis',
  });
  for (const p of peerIds) {
    hosts.get(p).handleMainMessage({
      t: 'setGenesisContext', genesis: built.genesis,
      genesisHashHex: built.genesisHashHex, genesisPreimageHex: built.genesisPreimageHex,
    });
  }
  await flush();
  await flush();

  assert.equal(hosts.get('h').localMiners.slots.size, 3);
  assert.equal(hosts.get('h').localMiners.independentCount, 1);
  assert.equal(hosts.get('h').localMiners.fallbackCount, 2);
  assert.equal(hosts.get('g').localMiners.slots.size, 1);

  const pidHostMap = { 0: 'h', 1: 'g' };
  await runCluster(cluster, {
    pidHostMap, R, maxIter: 1200,
    until: (c) => peerIds.every((p) => c.hosts.get(p).chainClient && c.hosts.get(p).chainClient.confirmedEpoch >= 4
      && c.hosts.get(p).chainClient.getStateRoot() === c.hosts.get('h').chainClient.getStateRoot()),
  });
  const eh = hosts.get('h').chainClient.confirmedEpoch;
  const eg = hosts.get('g').chainClient.confirmedEpoch;
  assert.ok(eh >= 4 && eg >= 4, `epochs h=${eh} g=${eg}`);
  assert.equal(hosts.get('h').chainClient.getStateRoot(), hosts.get('g').chainClient.getStateRoot());
  const snapH = lastSnapshot(hosts.get('h'));
  assert.equal(snapH.localMinerCount, 3);
  assert.equal(snapH.localIndependentMinerCount, 1);
  assert.equal(snapH.localFallbackMinerCount, 2);
  // All four miners (3 on h + 1 on g) hold the same chain tip root.
  const allRts = [...hosts.get('h').localMiners.runtimes.values(), ...hosts.get('g').localMiners.runtimes.values()];
  assert.equal(allRts.length, 4);
  const minerRoots = allRts.map((rt) => bytesToHex(rt.node.tipStateRoot));
  assert.equal(new Set(minerRoots).size, 1);
  const tips = allRts.map((rt) => rt.node.chain.length);
  assert.ok(Math.min(...tips) >= 5, `miner chain heights ${tips.join(',')}`);

  // ---- startLocal: one host owns all 4 local miners ----
  const localCluster = createCluster();
  const lh = localCluster.attach('lh');
  const localSeeds = [makeSeed('worker-core-local:player:0'), makeSeed('worker-core-local:player:1')];
  lh.handleMainMessage({
    t: 'init', sessionKind: 'local',
    myPlayerSeeds: { 0: bytesToHex(localSeeds[0]), 1: bytesToHex(localSeeds[1]) },
    myPids: [0, 1], memberPeerIds: [], myPeerId: null, params: T_PARAMS,
  });
  const localEndpointMap = {};
  const localSlots = [];
  for (let id = 0; id < 4; id += 1) {
    const ep = makeEndpointKey({ ownerPeerId: 'lh', minerId: id, isFallback: true, hostPeerId: 'lh' });
    localEndpointMap[id] = ep;
    localSlots.push({ id, isFallback: true, endpointKey: ep });
  }
  lh.handleMainMessage({
    t: 'assignMiners', slots: localSlots,
    endpointOwners: Object.fromEntries(localSlots.map((s) => [s.endpointKey, 'lh'])),
    endpointMap: localEndpointMap,
  });
  await flush();
  lh.handleMainMessage({
    t: 'startLocal',
    roster: [
      { id: 'p0', name: 'P0' }, { id: 'p1', name: 'P1' }, { id: 'bot0', name: 'Bot', isBot: true },
    ],
    settings: { boardId: 'volcano', trophiesToWin: 5, minigameEveryRounds: 1 },
    maxEpochs: 99999,
  });
  await flush();
  await flush();
  assert.ok(lh.chainClient, 'local chainClient ready');
  assert.equal(lh.chainClient.confirmedState.core.settings.boardId, 'volcano');
  assert.equal(lh.chainClient.confirmedState.core.settings.trophiesToWin, 5);
  assert.equal(lh.localMiners.slots.size, 4);
  assert.equal(lh.localMiners.independentCount, 0);
  assert.equal(lh.localMiners.fallbackCount, 4);
  const localToasts = localCluster.outbox.get('lh').filter((m) => m.t === 'toast');
  assert.deepEqual(localToasts, [], `local toasts: ${JSON.stringify(localToasts)}`);
  const localPidHostMap = { 0: 'lh', 1: 'lh' };
  await runCluster(localCluster, {
    pidHostMap: localPidHostMap, R: 2, maxIter: 1600,
    until: (c) => {
      const h = c.hosts.get('lh');
      if (!h.chainClient || h.chainClient.confirmedEpoch < 3) return false;
      const roots = [...h.localMiners.runtimes.values()].map((rt) => bytesToHex(rt.node.tipStateRoot));
      return roots.length === 4 && new Set(roots).size === 1;
    },
  });
  assert.ok(lh.chainClient.confirmedEpoch >= 3, `local confirmedEpoch=${lh.chainClient.confirmedEpoch}`);
  const localSnap = lastSnapshot(lh);
  assert.equal(localSnap.localMinerCount, 4);
  const localRts = [...lh.localMiners.runtimes.values()];
  assert.equal(localRts.length, 4);
  const localMinerRoots = localRts.map((rt) => bytesToHex(rt.node.tipStateRoot));
  assert.equal(new Set(localMinerRoots).size, 1);
  assert.ok(Math.min(...localRts.map((rt) => rt.node.chain.length)) >= 4);
  assert.equal(lh.chainClient.getStateRoot(), localMinerRoots[0]);
  assert.equal(lh.localMiners.finalEndBlockHex(), null);
});

test('late pure player catches up via csyncReq/csyncRes + genesisHex; foreign sid messages ignored', { timeout: 180000 }, async () => {
  const cluster = createCluster();
  const peerIds = ['h', 'g'];
  for (const p of peerIds) cluster.attach(p);
  const hosts = cluster.hosts;
  const R = 2;
  const sessionIdHex = '33333333333333333333333333333333';

  const playerSeeds = [makeSeed('worker-core-C:player:0'), makeSeed('worker-core-C:player:1')];
  const ep0 = makeEndpointKey({ ownerPeerId: 'h', minerId: 0, isFallback: false });
  const ep1 = makeEndpointKey({ ownerPeerId: 'g', minerId: 1, isFallback: false });
  const ep2 = makeEndpointKey({ ownerPeerId: 'h', minerId: 2, isFallback: true, hostPeerId: 'h' });
  const ep3 = makeEndpointKey({ ownerPeerId: 'g', minerId: 3, isFallback: true, hostPeerId: 'g' });
  const endpointMap = { 0: ep0, 1: ep1, 2: ep2, 3: ep3 };
  const endpointOwners = { [ep0]: 'h', [ep1]: 'g', [ep2]: 'h', [ep3]: 'g' };

  hosts.get('h').handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 0: bytesToHex(playerSeeds[0]) }, myPids: [0],
    memberPeerIds: peerIds, myPeerId: 'h', params: T_PARAMS,
  });
  hosts.get('h').handleMainMessage({
    t: 'assignMiners',
    slots: [
      { id: 0, isFallback: false, endpointKey: ep0 },
      { id: 2, isFallback: true, endpointKey: ep2 },
    ],
    endpointOwners, endpointMap,
  });
  hosts.get('g').handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(playerSeeds[1]) }, myPids: [1],
    memberPeerIds: peerIds, myPeerId: 'g', params: T_PARAMS,
  });
  hosts.get('g').handleMainMessage({
    t: 'assignMiners',
    slots: [
      { id: 1, isFallback: false, endpointKey: ep1 },
      { id: 3, isFallback: true, endpointKey: ep3 },
    ],
    endpointOwners, endpointMap,
  });
  await flush();
  /** @type {Record<number, string>} */
  const minerPubById = {};
  for (const p of peerIds) {
    for (const k of minerKeysFrom(cluster.outbox.get(p))) minerPubById[k.id] = k.pubkeyHex;
  }
  const roster = [{ id: 'p0', name: 'P0' }, { id: 'p1', name: 'P1' }, { id: 'bot0', name: 'Bot', isBot: true }];
  const built = buildGenesis({
    sessionIdHex, params: T_PARAMS, roster, playerSeeds, minerPubById, seedLabel: 'worker-core-C:genesis',
  });
  for (const p of peerIds) {
    hosts.get(p).handleMainMessage({
      t: 'setGenesisContext', genesis: built.genesis,
      genesisHashHex: built.genesisHashHex, genesisPreimageHex: built.genesisPreimageHex,
    });
  }
  await flush();
  await flush();

  const pidHostMap = { 0: 'h', 1: 'g' };
  await runCluster(cluster, {
    pidHostMap, R, maxIter: 1200,
    until: (c) => peerIds.every((p) => c.hosts.get(p).chainClient && c.hosts.get(p).chainClient.confirmedEpoch >= 7
      && c.hosts.get(p).chainClient.getStateRoot() === c.hosts.get('h').chainClient.getStateRoot()),
  });
  const hEpoch = hosts.get('h').chainClient.confirmedEpoch;
  assert.ok(hEpoch >= 7, `pre-sync epoch=${hEpoch}`);

  // Late pure player: no setGenesisContext / startWithGenesis, only init with expectedGenesisHashHex & empty myPids.
  const lateId = 'late';
  const late = cluster.attach(lateId);
  late.handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: {}, myPids: [],
    memberPeerIds: peerIds, myPeerId: lateId,
    params: T_PARAMS, expectedGenesisHashHex: built.genesisHashHex,
  });
  await flush();
  assert.equal(late.chainClient, null);

  // Feed a future cblock (epoch >= 5) to force a gap -> csyncReq -> csyncRes.
  const hBlocks = hosts.get('h').chainClient.blocks;
  const highBlock = hBlocks[hBlocks.length - 1];
  const highRec = {
    epoch: highBlock.epoch,
    view: highBlock.view || 0,
    headerHex: bytesToHex(highBlock.headerBytes),
    payloadsHex: highBlock.payloads.map((p) => bytesToHex(p)),
    commitsHex: (highBlock.commits || []).map((c) => bytesToHex(c)),
  };
  late.handleMainMessage({
    t: 'inChainEnvelope',
    fromPeerId: 'h',
    data: { __pc: 1, k: 'cblock', sid: sessionIdHex, rec: highRec },
  });
  for (let i = 0; i < 12 && (!late.chainClient || late.chainClient.confirmedEpoch < hEpoch); i += 1) {
    await flush();
  }
  assert.ok(late.chainClient, 'late node created chainClient from csyncRes genesisHex');
  assert.equal(bytesToHex(late.chainClient.sessionId), sessionIdHex);
  assert.equal(late.localMiners.slots.size, 0, 'late node has no miners');
  assert.ok(late.chainClient.confirmedEpoch >= hEpoch, `late epoch ${late.chainClient.confirmedEpoch} vs ${hEpoch}`);
  assert.equal(late.chainClient.getStateRoot(), hosts.get('h').chainClient.getStateRoot());
  assert.equal(late.chainClient.anomaly, false);

  // Foreign sid isolation: cfrag / ptx / cblock with another sid must be ignored.
  const rootBefore = late.chainClient.getStateRoot();
  const epochBefore = late.chainClient.confirmedEpoch;
  const hBefore = hosts.get('h').chainClient.confirmedEpoch;
  const foreignSid = 'ffffffffffffffffffffffffffffffff';
  let ptxSpy = 0;
  const origHandle = hosts.get('h').localMiners.handleMessageBytes.bind(hosts.get('h').localMiners);
  hosts.get('h').localMiners.handleMessageBytes = (...args) => { ptxSpy += 1; return origHandle(...args); };
  let cfragSpy = 0;
  const origDeliver = late.router.deliverRemoteEnvelope.bind(late.router);
  late.router.deliverRemoteEnvelope = (...args) => { cfragSpy += 1; return origDeliver(...args); };
  let lateCsync = 0;
  const origSync = late._requestChainSync.bind(late);
  late._requestChainSync = (...args) => { lateCsync += 1; return origSync(...args); };

  hosts.get('h').handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: lateId,
    data: { __pc: 1, k: 'ptx', sid: foreignSid, payloadHex: '00', fromPid: 0 },
  });
  late.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'h',
    data: { __pc: 1, k: 'cfrag', sid: foreignSid, fromEp: ep0, toEp: ep1, env: { __m: 1, seq: 1 } },
  });
  late.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'h',
    data: { __pc: 1, k: 'cblock', sid: foreignSid, rec: highRec },
  });
  await flush();
  assert.equal(ptxSpy, 0, 'foreign ptx must not reach miner handleMessageBytes');
  assert.equal(cfragSpy, 0, 'foreign cfrag must not reach router');
  assert.equal(lateCsync, 0, 'foreign cblock must not trigger chain sync');
  assert.equal(late.chainClient.getStateRoot(), rootBefore);
  assert.equal(late.chainClient.confirmedEpoch, epochBefore);
  assert.equal(hosts.get('h').chainClient.confirmedEpoch, hBefore);
});

test('prepareContinue keeps old chain running; switchChain adopts pre-reported keys and new chain converges', { timeout: 180000 }, async () => {
  const cluster = createCluster();
  const peerIds = ['h', 'g', 'p'];
  for (const p of peerIds) cluster.attach(p);
  const hosts = cluster.hosts;
  const R = 2;
  const oldSid = '44444444444444444444444444444444';
  const newSid = '55555555555555555555555555555555';

  const playerSeeds = [makeSeed('worker-core-D:player:0'), makeSeed('worker-core-D:player:1')];
  const oldEps = {
    0: makeEndpointKey({ ownerPeerId: 'h', minerId: 0, isFallback: false }),
    1: makeEndpointKey({ ownerPeerId: 'g', minerId: 1, isFallback: false }),
    2: makeEndpointKey({ ownerPeerId: 'h', minerId: 2, isFallback: true, hostPeerId: 'h' }),
    3: makeEndpointKey({ ownerPeerId: 'g', minerId: 3, isFallback: true, hostPeerId: 'g' }),
  };
  const oldEndpointMap = { ...oldEps };
  const oldEndpointOwners = { [oldEps[0]]: 'h', [oldEps[1]]: 'g', [oldEps[2]]: 'h', [oldEps[3]]: 'g' };

  hosts.get('h').handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 0: bytesToHex(playerSeeds[0]) }, myPids: [0],
    memberPeerIds: peerIds, myPeerId: 'h', params: T_PARAMS,
  });
  hosts.get('h').handleMainMessage({
    t: 'assignMiners',
    slots: [
      { id: 0, isFallback: false, endpointKey: oldEps[0] },
      { id: 2, isFallback: true, endpointKey: oldEps[2] },
    ],
    endpointOwners: oldEndpointOwners, endpointMap: oldEndpointMap,
  });
  hosts.get('g').handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(playerSeeds[1]) }, myPids: [1],
    memberPeerIds: peerIds, myPeerId: 'g', params: T_PARAMS,
  });
  hosts.get('g').handleMainMessage({
    t: 'assignMiners',
    slots: [
      { id: 1, isFallback: false, endpointKey: oldEps[1] },
      { id: 3, isFallback: true, endpointKey: oldEps[3] },
    ],
    endpointOwners: oldEndpointOwners, endpointMap: oldEndpointMap,
  });
  hosts.get('p').handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: {}, myPids: [],
    memberPeerIds: peerIds, myPeerId: 'p', params: T_PARAMS,
  });
  hosts.get('p').handleMainMessage({
    t: 'assignMiners', slots: [], endpointOwners: oldEndpointOwners, endpointMap: oldEndpointMap,
  });
  await flush();

  /** @type {Record<number, string>} */
  const oldMinerPub = {};
  for (const peer of ['h', 'g']) {
    for (const k of minerKeysFrom(cluster.outbox.get(peer))) oldMinerPub[k.id] = k.pubkeyHex;
  }
  assert.equal(Object.keys(oldMinerPub).length, 4);
  const roster = [{ id: 'p0', name: 'P0' }, { id: 'p1', name: 'P1' }, { id: 'bot0', name: 'Bot', isBot: true }];
  const oldBuilt = buildGenesis({
    sessionIdHex: oldSid, params: T_PARAMS, roster, playerSeeds, minerPubById: oldMinerPub, seedLabel: 'worker-core-D:old-genesis',
  });
  for (const peer of peerIds) {
    hosts.get(peer).handleMainMessage({
      t: 'setGenesisContext', genesis: oldBuilt.genesis,
      genesisHashHex: oldBuilt.genesisHashHex, genesisPreimageHex: oldBuilt.genesisPreimageHex,
    });
  }
  await flush();
  await flush();
  assert.ok(hosts.get('p').chainClient, 'pure player p has chainClient');

  const pidHostMap = { 0: 'h', 1: 'g' };
  await runCluster(cluster, {
    pidHostMap, R, maxIter: 1200,
    until: (c) => peerIds.every((peer) => c.hosts.get(peer).chainClient && c.hosts.get(peer).chainClient.confirmedEpoch >= 2
      && c.hosts.get(peer).chainClient.getStateRoot() === c.hosts.get('h').chainClient.getStateRoot()),
  });
  const oldEpochBefore = hosts.get('h').chainClient.confirmedEpoch;
  assert.ok(oldEpochBefore >= 2);

  // ---- prepareContinue: new random keys, old chain must keep running untouched ----
  const newEps = {
    0: makeEndpointKey({ ownerPeerId: 'h', minerId: 0, isFallback: false, continuationGen: 1 }),
    1: makeEndpointKey({ ownerPeerId: 'g', minerId: 1, isFallback: false, continuationGen: 1 }),
    2: makeEndpointKey({ ownerPeerId: 'g', minerId: 2, isFallback: true, hostPeerId: 'g', continuationGen: 1 }),
    3: makeEndpointKey({ ownerPeerId: 'h', minerId: 3, isFallback: true, hostPeerId: 'h', continuationGen: 1 }),
  };
  const newEndpointMap = { ...newEps };
  const newEndpointOwners = { [newEps[0]]: 'h', [newEps[1]]: 'g', [newEps[2]]: 'g', [newEps[3]]: 'h' };
  hosts.get('h').handleMainMessage({
    t: 'prepareContinue', sessionIdHex: oldSid,
    slots: [
      { id: 0, isFallback: false, endpointKey: newEps[0] },
      { id: 3, isFallback: true, endpointKey: newEps[3] },
    ],
    endpointOwners: newEndpointOwners, endpointMap: newEndpointMap,
  });
  hosts.get('g').handleMainMessage({
    t: 'prepareContinue', sessionIdHex: oldSid,
    slots: [
      { id: 1, isFallback: false, endpointKey: newEps[1] },
      { id: 2, isFallback: true, endpointKey: newEps[2] },
    ],
    endpointOwners: newEndpointOwners, endpointMap: newEndpointMap,
  });
  hosts.get('p').handleMainMessage({
    t: 'prepareContinue', sessionIdHex: oldSid, slots: [],
    endpointOwners: newEndpointOwners, endpointMap: newEndpointMap,
  });
  await flush();

  /** @type {Record<number, string>} */
  const newPubById = {};
  for (const peer of peerIds) {
    const msg = cluster.outbox.get(peer).filter((m) => m.t === 'continueMinerKeys').pop();
    assert.ok(msg, `${peer} posts continueMinerKeys`);
    if (peer === 'p') assert.equal(msg.miners.length, 0);
    for (const k of msg.miners) {
      assert.equal(k.pubkeyHex.length, 64);
      assert.equal(k.pubkeyHex === oldMinerPub[k.id], false, 'continuation miner keys must be freshly generated');
      newPubById[k.id] = k.pubkeyHex;
    }
  }
  assert.equal(Object.keys(newPubById).length, 4);

  // Old chain and old miners still alive right after prepareContinue.
  for (const peer of ['h', 'g']) {
    const host = hosts.get(peer);
    assert.equal(host.chainClient.sessionId && bytesToHex(host.chainClient.sessionId), oldSid);
    assert.equal(host.localMiners.started, true);
    assert.equal(host.localMiners.runtimes.size, 2);
    assert.equal(host.localMiners.slots.size, 2);
  }
  const oldRuntimesBefore = hosts.get('h').localMiners.runtimes.get(0);
  const oldEpochMid = hosts.get('h').chainClient.confirmedEpoch;
  await runCluster(cluster, {
    pidHostMap, R, maxIter: 300,
    until: (c) => c.hosts.get('h').chainClient.confirmedEpoch > oldEpochMid,
  });
  assert.ok(hosts.get('h').chainClient.confirmedEpoch > oldEpochMid, 'old chain still advances during prepareContinue');
  assert.equal(hosts.get('h').localMiners.runtimes.get(0), oldRuntimesBefore, 'old miner runtime untouched');

  // ---- switchChain: adopt prepared miners, new genesis signed with pre-reported keys ----
  const newBuilt = buildGenesis({
    sessionIdHex: newSid, params: T_PARAMS, roster, playerSeeds, minerPubById: newPubById, seedLabel: 'worker-core-D:new-genesis',
  });
  for (const peer of peerIds) {
    hosts.get(peer).handleMainMessage({
      t: 'switchChain',
      sessionIdHex: newSid,
      genesis: newBuilt.genesis,
      genesisHashHex: newBuilt.genesisHashHex,
      genesisPreimageHex: newBuilt.genesisPreimageHex,
      endpointMap: newEndpointMap,
      endpointOwners: newEndpointOwners,
      myPeerId: peer,
      memberPeerIds: peerIds,
    });
  }
  await flush();
  await flush();

  for (const peer of peerIds) {
    const host = hosts.get(peer);
    const toasts = cluster.outbox.get(peer).filter((m) => m.t === 'toast');
    assert.deepEqual(toasts, [], `${peer} switch toasts: ${JSON.stringify(toasts)}`);
    assert.ok(host.chainClient, `${peer} new chainClient`);
    assert.equal(bytesToHex(host.chainClient.sessionId), newSid, `${peer} switched session`);
  }
  assert.equal(bytesToHex(hosts.get('h').players.get(0).seed), bytesToHex(playerSeeds[0]), 'h keeps player seed 0');
  assert.equal(bytesToHex(hosts.get('g').players.get(1).seed), bytesToHex(playerSeeds[1]), 'g keeps player seed 1');
  assert.equal(hosts.get('h').localMiners.slots.size, 2);
  assert.equal(hosts.get('g').localMiners.slots.size, 2);
  assert.equal(hosts.get('p').localMiners.slots.size, 0);
  for (const peer of ['h', 'g']) {
    const host = hosts.get(peer);
    for (const id of host.localMiners.slots.keys()) {
      assert.equal(host.localMiners.pubkeys.get(id), newPubById[id], `miner ${id} on ${peer} must use pre-reported pubkey`);
    }
    const genMiners = host.genesisFields.miners;
    for (const m of genMiners) {
      assert.equal(bytesToHex(m.pubkey), newPubById[m.id], `genesis miner ${m.id} pubkey matches continueMinerKeys`);
    }
  }

  await runCluster(cluster, {
    pidHostMap, R, maxIter: 1500,
    until: (c) => peerIds.every((peer) => c.hosts.get(peer).chainClient && c.hosts.get(peer).chainClient.confirmedEpoch >= 2
      && c.hosts.get(peer).chainClient.getStateRoot() === c.hosts.get('h').chainClient.getStateRoot()),
  });
  for (const peer of peerIds) {
    const host = hosts.get(peer);
    assert.ok(host.chainClient.confirmedEpoch >= 2, `${peer} new epoch=${host.chainClient.confirmedEpoch}`);
    assert.equal(host.chainClient.anomaly, false, `${peer} anomaly`);
  }
  const newRoots = peerIds.map((peer) => hosts.get(peer).chainClient.getStateRoot());
  assert.equal(new Set(newRoots).size, 1, `new chain roots differ: ${newRoots.join(',')}`);
  const newEpochs = peerIds.map((peer) => hosts.get(peer).chainClient.confirmedEpoch);
  assert.ok(newEpochs.every((e) => e >= 2), `new epochs ${newEpochs.join(',')}`);
  // New chain blocks are all from epoch 0 of the new session.
  assert.equal(hosts.get('p').chainClient.blocks[0].epoch, 0);
  assert.equal(bytesToHex(hosts.get('p').chainClient.sessionId), newSid);
});
async function startTwoPeerClusterWithMiners(label, minerSeedHexById) {
  const cluster = createCluster();
  const hosts = cluster.hosts;
  const peerIds = ['h', 'g'];
  for (const p of peerIds) cluster.attach(p);
  const sessionIdHex = bytesToHex(blake3(utf8(label)).slice(0, 16));
  const playerSeeds = [makeSeed(label + ':p0'), makeSeed(label + ':p1')];
  const ep0 = makeEndpointKey({ ownerPeerId: 'h', minerId: 0, isFallback: false });
  const ep1 = makeEndpointKey({ ownerPeerId: 'g', minerId: 1, isFallback: false });
  const ep2 = makeEndpointKey({ ownerPeerId: 'h', minerId: 2, isFallback: true, hostPeerId: 'h' });
  const ep3 = makeEndpointKey({ ownerPeerId: 'h', minerId: 3, isFallback: true, hostPeerId: 'h' });
  const endpointMap = { 0: ep0, 1: ep1, 2: ep2, 3: ep3 };
  const endpointOwners = { [ep0]: 'h', [ep1]: 'g', [ep2]: 'h', [ep3]: 'h' };

  hosts.get('h').handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 0: bytesToHex(playerSeeds[0]) }, myPids: [0],
    memberPeerIds: peerIds, myPeerId: 'h', params: T_PARAMS,
  });
  hosts.get('h').handleMainMessage({
    t: 'assignMiners',
    slots: [
      { id: 0, isFallback: false, endpointKey: ep0 },
      { id: 2, isFallback: true, endpointKey: ep2 },
      { id: 3, isFallback: true, endpointKey: ep3 },
    ],
    endpointOwners, endpointMap, minerSeeds: minerSeedHexById,
  });
  hosts.get('g').handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(playerSeeds[1]) }, myPids: [1],
    memberPeerIds: peerIds, myPeerId: 'g', params: T_PARAMS,
  });
  hosts.get('g').handleMainMessage({
    t: 'assignMiners', slots: [{ id: 1, isFallback: false, endpointKey: ep1 }],
    endpointOwners, endpointMap, minerSeeds: { 1: minerSeedHexById[1] },
  });
  await flush();

  const minerPubById = {};
  for (const p of peerIds) {
    for (const k of minerKeysFrom(cluster.outbox.get(p))) minerPubById[k.id] = k.pubkeyHex;
  }
  const roster = [{ id: 'p0', name: 'P0' }, { id: 'p1', name: 'P1' }, { id: 'bot0', name: 'Bot', isBot: true }];
  const built = buildGenesis({
    sessionIdHex, params: T_PARAMS, roster, playerSeeds, minerPubById, seedLabel: label + ':genesis',
  });
  for (const p of peerIds) {
    hosts.get(p).handleMainMessage({
      t: 'setGenesisContext', genesis: built.genesis,
      genesisHashHex: built.genesisHashHex, genesisPreimageHex: built.genesisPreimageHex,
    });
  }
  await flush();
  await flush();
  await runCluster(cluster, {
    pidHostMap: { 0: 'h', 1: 'g' }, R: 2, maxIter: 1200,
    until: (c) => peerIds.every((p) => c.hosts.get(p).chainClient && c.hosts.get(p).chainClient.confirmedEpoch >= 4
      && c.hosts.get(p).localMiners.started),
  });
  return {
    cluster, hosts, sessionIdHex, playerSeeds, minerPubById, endpointMap, endpointOwners, built,
    hSlots: [
      { id: 0, isFallback: false, endpointKey: ep0 },
      { id: 2, isFallback: true, endpointKey: ep2 },
      { id: 3, isFallback: true, endpointKey: ep3 },
    ],
  };
}

test('reloaded miner with persisted minerSeeds restarts its runtimes and restores quorum', { timeout: 120000 }, async () => {
  const minerSeedHexById = {};
  for (let id = 0; id < 4; id += 1) minerSeedHexById[id] = bytesToHex(makeSeed(`reload-miner:seed:${id}`));
  const ctx = await startTwoPeerClusterWithMiners('reload-miner:happy', minerSeedHexById);
  const { cluster, hosts, sessionIdHex, built, hSlots, endpointMap, endpointOwners } = ctx;
  assert.ok(hosts.get('h').chainClient.confirmedEpoch >= 4, 'chain advanced before reload');
  assert.equal(hosts.get('h').localMiners.runtimes.size, 3);
  for (let id = 0; id < 4; id += 1) {
    assert.equal(ctx.minerPubById[id], bytesToHex(keyPairFromSeed(hexToBytes(minerSeedHexById[id])).publicKey));
  }

  // Reload host page h: destroy old Worker host and attach a fresh one at the same peerId.
  const epochBeforeReload = hosts.get('g').chainClient.confirmedEpoch;
  hosts.get('h').handleMainMessage({ t: 'destroy' });
  cluster.hosts.delete('h');
  const h2 = cluster.attach('h');
  h2.__testMessages = cluster.outbox.get('h');
  h2.handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 0: bytesToHex(ctx.playerSeeds[0]) }, myPids: [0],
    memberPeerIds: ['h', 'g'], myPeerId: 'h', params: T_PARAMS, expectedGenesisHashHex: built.genesisHashHex,
  });
  h2.handleMainMessage({
    t: 'assignMiners', slots: hSlots, endpointMap, endpointOwners,
    minerSeeds: Object.fromEntries(hSlots.map((s) => [s.id, minerSeedHexById[s.id]])),
  });
  await flush();
  assert.deepEqual(h2.localMiners.pubkeys.get(0), ctx.minerPubById[0], 'reloaded miner pubkey restored from minerSeeds');
  h2.handleMainMessage({
    t: 'setGenesisContext', genesis: built.genesis,
    genesisHashHex: built.genesisHashHex, genesisPreimageHex: built.genesisPreimageHex,
  });
  await flush();
  await flush();

  await runCluster(cluster, {
    pidHostMap: { 0: 'h', 1: 'g' }, R: 2, maxIter: 2500,
    until: (c) => {
      const hh = c.hosts.get('h');
      const gg = c.hosts.get('g');
      return hh.localMiners.started && hh.localMiners.runtimes.size === 3
        && hh.chainClient && hh.chainClient.confirmedEpoch >= epochBeforeReload + 4
        && gg.chainClient && gg.chainClient.confirmedEpoch >= hh.chainClient.confirmedEpoch
        && hh.chainClient.getStateRoot() === gg.chainClient.getStateRoot();
    },
  });
  assert.equal(h2.localMiners.started, true, `reloaded miner runtimes started; toasts=${JSON.stringify(h2.__testMessages.filter((m) => m.t === 'toast'))}`);
  assert.equal(h2.localMiners.runtimes.size, 3);
  assert.ok(h2.chainClient.confirmedEpoch >= epochBeforeReload + 4, `chain kept advancing after host reload (${epochBeforeReload} -> ${h2.chainClient.confirmedEpoch})`);
  assert.equal(h2.chainClient.getStateRoot(), hosts.get('g').chainClient.getStateRoot());

  const allOutbound = collectAllOutbound(cluster);
  assert.equal(findKeyLeak(allOutbound), null);
  const serialized = JSON.stringify(allOutbound);
  for (const hex of Object.values(minerSeedHexById)) {
    assert.equal(serialized.includes(hex), false, 'miner seed hex never leaked outbound');
  }
  for (const host of [h2, hosts.get('g')]) {
    assert.deepEqual(host.__testMessages.filter((m) => m.t === 'toast'), [], 'no unexpected toasts');
  }
});

test('reloaded miner with mismatched minerSeeds stays read-only, starts no runtimes and sends no bad gsig', { timeout: 120000 }, async () => {
  const minerSeedHexById = {};
  for (let id = 0; id < 4; id += 1) minerSeedHexById[id] = bytesToHex(makeSeed(`mismatch-miner:seed:${id}`));
  const ctx = await startTwoPeerClusterWithMiners('reload-miner:mismatch', minerSeedHexById);
  const { cluster, hosts, sessionIdHex, built, hSlots, endpointMap, endpointOwners } = ctx;
  assert.ok(hosts.get('h').chainClient.confirmedEpoch >= 4);
  const epochBeforeReload = hosts.get('g').chainClient.confirmedEpoch;

  hosts.get('h').handleMainMessage({ t: 'destroy' });
  cluster.hosts.delete('h');
  const h2 = cluster.attach('h');
  h2.__testMessages = cluster.outbox.get('h');
  const wrongSeeds = Object.fromEntries(hSlots.map((s) => [s.id, bytesToHex(makeSeed(`wrong-key:${s.id}`))]));
  h2.handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 0: bytesToHex(ctx.playerSeeds[0]) }, myPids: [0],
    memberPeerIds: ['h', 'g'], myPeerId: 'h', params: T_PARAMS, expectedGenesisHashHex: built.genesisHashHex,
  });
  h2.handleMainMessage({ t: 'assignMiners', slots: hSlots, endpointMap, endpointOwners, minerSeeds: wrongSeeds });
  await flush();
  h2.handleMainMessage({
    t: 'setGenesisContext', genesis: built.genesis,
    genesisHashHex: built.genesisHashHex, genesisPreimageHex: built.genesisPreimageHex,
  });
  await flush();

  // Also feed a valid csyncRes with full signed genesisHex to try to trigger miner start from sync.
  const preimage = encodeGenesisPreimage(genesisFieldsFromJson(built.genesis));
  const minerSigs = [0, 1, 2, 3].map((id) => ({ minerId: id, sig: signBytes(hexToBytes(minerSeedHexById[id]), preimage) }));
  const genesisHex = bytesToHex(encodeGenesis({ ...genesisFieldsFromJson(built.genesis), minerSigs }));
  h2.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'g',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: [] },
  });

  for (let i = 0; i < 400; i += 1) {
    cluster.clock.now += 50;
    for (const host of cluster.hosts.values()) host.pump(cluster.clock.now);
    await flush();
  }

  assert.equal(h2.localMiners.started, false, 'mismatched miner must not start runtimes');
  assert.equal(h2.localMiners.runtimes.size, 0, 'zero local miner runtimes');
  assert.ok(h2.chainClient && h2.chainClient.confirmedEpoch >= epochBeforeReload && epochBeforeReload >= 4, `read-only chain client caught up to chain tip (${h2.chainClient && h2.chainClient.confirmedEpoch} vs ${epochBeforeReload})`);
  assert.equal(h2.chainClient.getStateRoot(), hosts.get('g').chainClient.getStateRoot());
  const badGsigs = [];
  for (const m of h2.__testMessages) {
    if (m.t === 'sendTo' && m.msg && m.msg.k === 'gsig') badGsigs.push(m.msg);
    if (m.t === 'sendMany' && m.msg && m.msg.k === 'gsig') badGsigs.push(m.msg);
  }
  assert.equal(badGsigs.length, 0, 'mismatched miner never broadcasts invalid gsig');
  assert.ok(h2.__testMessages.some((m) => m.t === 'toast' && /矿工|创世/.test(m.text)), 'user informed miner keys do not match genesis');
  assert.equal(hosts.get('g').localMiners.started, true, 'other peer miner unaffected');
});

function buildThirtyValidRecords(count = 30) {
  const sessionIdHex = '7a'.repeat(16);
  const sessionId = hexToBytes(sessionIdHex);
  const minerSeeds = [0, 1, 2, 3].map((id) => makeSeed(`sync30:miner:${id}`));
  const minerPubById = {};
  minerSeeds.forEach((sd, id) => { minerPubById[id] = bytesToHex(keyPairFromSeed(sd).publicKey); });
  const playerSeeds = [makeSeed('sync30:p0'), makeSeed('sync30:p1')];
  const params = T_PARAMS;
  const engine = createPartyEngine({ sessionId });
  const roster = [{ id: 'p0', name: 'P0' }, { id: 'p1', name: 'P1' }];
  let ps = createInitialPartyState({ seed32: makeSeed('sync30:seed'), sessionIdHex, roster, rules: { settings: { trophiesToWin: 100 }, maxEpochs: 99999 } });
  const initialState = engine.serializeState ? engine.serializeState(ps) : serializePartyState(ps);
  const initRoot = engine.stateRoot(ps);
  const players = playerSeeds.map((sd, pid) => {
    const kp = keyPairFromSeed(sd);
    const rec = signFeeRecord({ sessionId, pubkey: kp.publicKey, playerId: pid, kind: pid === 0 ? 0 : 1, amount: 0, nonce: pid + 1 }, (m) => signBytes(sd, m));
    return { pubkeyHex: bytesToHex(kp.publicKey), feeRecordHex: bytesToHex(rec.bytes) };
  });
  const genesisJson = {
    sessionIdHex, rulesHashHex: PARTY_RULES_HASH_HEX, players,
    miners: [0, 1, 2, 3].map((id) => ({ id, pubkeyHex: minerPubById[id] })),
    initialStateRootHex: bytesToHex(initRoot), seedHex: bytesToHex(makeSeed('sync30:seed')),
    params, escrowRef: 'escrow-sync30', initialStateHex: bytesToHex(initialState),
  };
  const gFields = genesisFieldsFromJson(genesisJson);
  const preimage = encodeGenesisPreimage(gFields);
  const minerSigs = minerSeeds.map((sd, id) => ({ minerId: id, sig: signBytes(sd, preimage) }));
  const genesisHex = bytesToHex(encodeGenesis({ ...gFields, minerSigs }));
  const genesisHashHex = bytesToHex(blake3(preimage));

  let cur = engine.deserializeState(initialState);
  let prevRoot = initRoot.slice();
  const records = [];
  for (let e = 0; e < count; e += 1) {
    const payloads = [encodePartyBoardPayload([]), encodePartyBoardPayload([])];
    const commits = payloads.map((p, pid) => computeCommitHash(sessionId, e, pid, p, blake3(utf8(`sync30:nonce:${e}:${pid}`)).slice(0, 16)));
    const exec = engine.execute(engine.cloneState(cur), { epoch: e, k: params.k, playerPayloads: payloads });
    const proposerId = e % 4;
    const headerBytes = signBlockHeader({
      version: PROTOCOL_VERSION, sessionId, epoch: e, prevStateRoot: prevRoot,
      commitRoot: computeCommitRoot(sessionId, e, commits, 2), revealRoot: computeRevealRoot(payloads, 2),
      newStateRoot: exec.stateRoot, proposerId,
    }, (m) => signBytes(minerSeeds[proposerId], m));
    records.push({
      epoch: e, view: 0, headerHex: bytesToHex(headerBytes),
      payloadsHex: payloads.map((p) => bytesToHex(p)), commitsHex: commits.map((c) => bytesToHex(c)),
    });
    cur = exec.state;
    prevRoot = exec.stateRoot.slice();
  }
  return { sessionIdHex, genesisHex, genesisHashHex, records, genesisJson };
}

function makeIsolatedHost(sid, genesisHashHex) {
  const clock = { now: 10000 };
  const outbox = [];
  const host = new PartyWorkerHost({
    postToMain: (m) => { outbox.push(m); },
    clock: () => clock.now, autoLoop: false,
  });
  host.handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: {}, myPids: [], memberPeerIds: ['peerA', 'peerB'],
    myPeerId: 'lateNode', params: T_PARAMS, expectedGenesisHashHex: genesisHashHex, bankSessionIdHex: sid,
  });
  outbox.length = 0;
  const syncReqs = () => outbox.flatMap((m) => {
    if (m.t === 'sendMany') return (m.toPeerIds || []).length && m.msg && m.msg.k === 'csyncReq' ? [m.msg] : [];
    if (m.t === 'sendTo' && m.msg && m.msg.k === 'csyncReq') return [m.msg];
    return [];
  });
  return { host, clock, outbox, syncReqs };
}

test('csyncRes full 24-record batch automatically pulls next page until caught up, stops on partial batch', () => {
  const { sessionIdHex, genesisHex, genesisHashHex, records } = buildThirtyValidRecords(30);
  const { host, syncReqs } = makeIsolatedHost(sessionIdHex, genesisHashHex);

  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(0, 24) },
  });
  assert.equal(host.chainClient.confirmedEpoch, 23, 'first batch of 24 applied');
  const afterFirst = syncReqs();
  assert.ok(afterFirst.some((r) => r.sid === sessionIdHex && r.fromEpoch === 24), `expected follow-up csyncReq fromEpoch=24, got ${JSON.stringify(afterFirst)}`);

  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(24, 30) },
  });
  assert.equal(host.chainClient.confirmedEpoch, 29, 'second partial batch brings client to epoch 29');
  const afterSecond = syncReqs();
  assert.equal(afterSecond.filter((r) => r.fromEpoch === 30).length, 0, 'partial batch must not trigger immediate extra pull');
  assert.equal(host.chainClient.anomaly, false);
});

test('csyncRes consecutive full batches of duplicates stop at maxPullRounds=32 without looping forever', () => {
  const { sessionIdHex, genesisHex, genesisHashHex, records } = buildThirtyValidRecords(24);
  const { host, syncReqs } = makeIsolatedHost(sessionIdHex, genesisHashHex);

  // Respond synchronously to csyncReq deliveries with the same 24 records (no new epochs).
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(0, 24) },
  });
  for (let i = 0; i < 200; i += 1) {
    const reqs = syncReqs();
    const deliveredIdx = host.__handledPulls || 0;
    if (deliveredIdx >= reqs.length) break;
    host.__handledPulls = deliveredIdx + 1;
    host.handleMainMessage({
      t: 'inChainEnvelope', fromPeerId: 'peerA',
      data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(0, 24) },
    });
  }
  assert.equal(host.chainClient.confirmedEpoch, 23);
  assert.ok(syncReqs().length <= 33, `consecutive pulls bounded by maxPullRounds (got ${syncReqs().length})`);
});

test('pump issues csyncReq heartbeat every 2s while behind/needsSync and stays quiet once caught up', () => {
  const { sessionIdHex, genesisHex, genesisHashHex, records } = buildThirtyValidRecords(30);
  const { host, clock, outbox, syncReqs } = makeIsolatedHost(sessionIdHex, genesisHashHex);

  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(0, 24) },
  });
  // Deliver a future cblock (epoch 29) -> gap -> needsSync true; pretend csyncReq responses are lost.
  outbox.length = 0;
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'cblock', sid: sessionIdHex, rec: records[29] },
  });
  assert.equal(host.chainClient.needsSync, true);
  const gapReqs = syncReqs().length;
  assert.ok(gapReqs >= 1, 'gap triggers immediate csyncReq');

  clock.now += 1000;
  host.pump(clock.now);
  assert.equal(syncReqs().length, gapReqs, 'pump before 2s does not spam another heartbeat');

  clock.now += 1100; // now +2100ms since gap
  host.pump(clock.now);
  assert.ok(syncReqs().length > gapReqs, `pump after 2s sends sync heartbeat (before=${gapReqs}, after=${syncReqs().length})`);

  // Feed missing blocks 24..29 so client catches up; healthy caught-up client must not keep pulling.
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(24, 30) },
  });
  assert.equal(host.chainClient.confirmedEpoch, 29);
  assert.equal(host.chainClient.needsSync, false);
  outbox.length = 0;
  for (let i = 0; i < 10; i += 1) {
    clock.now += 1000;
    host.pump(clock.now);
  }
  assert.equal(syncReqs().length, 0, 'no csyncReq spam once chain is caught up and healthy');
});

test('Worker signFee signs valid feeRecord inside Worker and refuses invalid kind/amount/nonce/stateRoot/pubkey', () => {
  const sid = '5e'.repeat(16);
  const playerSeed = makeSeed('worker-sign-fee:p1-seed');
  const kp = keyPairFromSeed(playerSeed);
  const playerPubHex = bytesToHex(kp.publicKey);
  const built = buildGenesis({
    sessionIdHex: sid, params: T_PARAMS, roster: [{ id: 'p0', name: 'P0' }, { id: 'p1', name: 'P1' }],
    playerSeeds: [makeSeed('worker-sign-fee:p0-seed'), playerSeed],
    minerPubById: { 0: '01'.repeat(32), 1: '02'.repeat(32), 2: '03'.repeat(32), 3: '04'.repeat(32) },
    seedLabel: 'worker-sign-fee:genesis',
  });
  const outbox = [];
  const host = new PartyWorkerHost({
    postToMain: (m) => { outbox.push(m); }, clock: () => 10000, autoLoop: false,
  });
  host.handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(playerSeed) }, myPids: [1],
    memberPeerIds: ['p0', 'p1'], myPeerId: 'p1', params: T_PARAMS, bankSessionIdHex: sid,
  });
  const context = {
    feeCreate: '10', stakePerPlayer: '50', expectedFeeNonces: [12345, 67890],
    initialStateHex: built.genesis.initialStateHex, initialStateRootHex: built.genesis.initialStateRootHex,
  };
  const baseMsg = {
    t: 'signFee', requestId: 'req-1', sessionIdHex: sid, pid: 1,
    entry: { pubkeyHex: playerPubHex, kind: 1, amount: '50', nonce: 67890 },
    context,
  };
  host.handleMainMessage(baseMsg);
  const okMsg = outbox.find((m) => m.t === 'feeSignResult' && m.requestId === 'req-1');
  assert.ok(okMsg, 'feeSignResult posted back');
  assert.equal(okMsg.ok, true, `expected valid fee to be signed: ${JSON.stringify(okMsg)}`);
  assert.match(okMsg.feeRecordHex, /^[0-9a-f]{218}$/);
  const bytes = hexToBytes(okMsg.feeRecordHex);
  const dec = decodeFeeRecord(bytes);
  assert.equal(dec.kind, 1);
  assert.equal(dec.amount, 50n);
  assert.equal(dec.nonce, 67890);
  assert.equal(bytesToHex(dec.pubkey), playerPubHex);
  assert.equal(verifyFeeRecord({ ...dec, bytes }, hexToBytes(sid), 1, verifyBytes), true, 'Ed25519 signature verifies');

  // Host seat pid 0 (kind 0, amount feeCreate + stake) also valid when owned.
  const seed0 = makeSeed('worker-sign-fee:p0-own-seed');
  const kp0 = keyPairFromSeed(seed0);
  const host0Msgs = [];
  const host0 = new PartyWorkerHost({ postToMain: (m) => host0Msgs.push(m), clock: () => 10000, autoLoop: false });
  host0.handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 0: bytesToHex(seed0) }, myPids: [0],
    memberPeerIds: ['p0'], myPeerId: 'p0', params: T_PARAMS, bankSessionIdHex: sid,
  });
  host0.handleMainMessage({
    t: 'signFee', requestId: 'h0-ok', sessionIdHex: sid, pid: 0,
    entry: { pubkeyHex: bytesToHex(kp0.publicKey), kind: 0, amount: '60', nonce: 12345 }, context,
  });
  assert.equal(host0Msgs.find((m) => m.t === 'feeSignResult').ok, true, 'pid 0 kind 0 amount 60 accepted');

  const badCases = [
    { entry: { ...baseMsg.entry, amount: '60' } }, // pid 1 must pay stake only (50), not 60
    { entry: { ...baseMsg.entry, amount: '51' } },
    { entry: { ...baseMsg.entry, kind: 0 } }, // pid 1 must be kind 1
    { entry: { ...baseMsg.entry, nonce: 999 } }, // wrong expected nonce
    { entry: { ...baseMsg.entry, pubkeyHex: '33'.repeat(32) } }, // not this slot's pubkey
    { context: { ...context, initialStateRootHex: '00'.repeat(32) } }, // local partyStateRoot recompute mismatch
    { sessionIdHex: 'ff'.repeat(16) }, // different session
    { pid: 0, entry: { pubkeyHex: bytesToHex(kp0.publicKey), kind: 0, amount: '60', nonce: 12345 } }, // pid 0 seed not owned by this host
  ];
  badCases.forEach((patch, idx) => {
    const box = [];
    const h = new PartyWorkerHost({ postToMain: (m) => box.push(m), clock: () => 10000, autoLoop: false });
    h.handleMainMessage({
      t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(playerSeed) }, myPids: [1],
      memberPeerIds: ['p1'], myPeerId: 'p1', params: T_PARAMS, bankSessionIdHex: sid,
    });
    const req = { ...baseMsg, requestId: `bad-${idx}`, ...patch };
    h.handleMainMessage(req);
    const res = box.find((m) => m.t === 'feeSignResult' && m.requestId === req.requestId);
    assert.ok(res, `bad case ${idx} got feeSignResult`);
    assert.equal(res.ok, false, `bad case ${idx} must refuse signing: ${JSON.stringify(res)}`);
    assert.equal(typeof res.error === 'string' && res.error.length > 0, true);
    assert.equal(JSON.stringify(box).includes(bytesToHex(playerSeed)), false, 'seed never in Worker output');
  });
});

test('Worker snapshots include minerDebug on dirty updates and throttled diagnostic cadence, scalars always', () => {
  const { sessionIdHex, genesisHashHex } = buildThirtyValidRecords(1);
  const { host, clock, outbox } = makeIsolatedHost(sessionIdHex, genesisHashHex);
  const updates = () => outbox.filter((m) => m.t === 'update').map((m) => m.snapshot);

  // Dirty update -> includes minerDebug array.
  outbox.length = 0;
  host._markDirty();
  clock.now += 20;
  host.pump(clock.now);
  const dirtyUpdates = updates();
  assert.ok(dirtyUpdates.length >= 1);
  const lastDirty = dirtyUpdates[dirtyUpdates.length - 1];
  assert.ok(Array.isArray(lastDirty.minerDebug), 'dirty snapshot carries minerDebug');
  assert.ok('localMinerStarted' in lastDirty && 'localMinerRuntimeCount' in lastDirty && 'frozenReason' in lastDirty);

  // Clean 50ms heartbeat tick within diagnostic interval -> omits minerDebug array, keeps scalars.
  outbox.length = 0;
  clock.now += 50;
  host.pump(clock.now);
  const cleanUpdates = updates();
  assert.equal(cleanUpdates.length, 1, 'clean 50ms tick emits one periodic snapshot');
  assert.equal(Object.prototype.hasOwnProperty.call(cleanUpdates[0], 'minerDebug'), false, 'periodic non-dirty snapshot within diag interval omits minerDebug array');
  assert.ok('localMinerStarted' in cleanUpdates[0] && 'localMinerRuntimeCount' in cleanUpdates[0] && 'frozenReason' in cleanUpdates[0]);

  // Another clean tick at diagnostic cadence (>= 500ms since last minerDebug snapshot) -> refreshes minerDebug.
  outbox.length = 0;
  clock.now += 500;
  host.pump(clock.now);
  const diagUpdates = updates();
  assert.equal(diagUpdates.length, 1);
  assert.ok(Array.isArray(diagUpdates[0].minerDebug), 'diagnostic interval refresh re-attaches minerDebug');
  host.handleMainMessage({ t: 'destroy' });
});

test('Worker maskSample clamps atMs into recent window of Worker clock (no cross-realm clock skew poisoning)', () => {
  const seed = makeSeed('mask-clamp:p1');
  const now = 10000;
  const host = new PartyWorkerHost({ postToMain: () => {}, clock: () => now, autoLoop: false });
  host.handleMainMessage({
    t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(seed) }, myPids: [1],
    memberPeerIds: ['p1'], myPeerId: 'p1', params: T_PARAMS, bankSessionIdHex: 'ab'.repeat(16),
  });
  const slot = host.players.get(1);
  slot.driver = { maskRing: [], pushMaskSample(mask, atMs) { this.maskRing.push({ mask, atMs }); } };
  host.handleMainMessage({ t: 'maskSample', pid: 1, mask: 3, atMs: now + 600000 });
  host.handleMainMessage({ t: 'maskSample', pid: 1, mask: 5, atMs: now - 600000 });
  host.handleMainMessage({ t: 'maskSample', pid: 1, mask: 7, atMs: now - 30 });
  assert.deepEqual(slot.driver.maskRing, [
    { mask: 3, atMs: 10000 },
    { mask: 5, atMs: 9750 },
    { mask: 7, atMs: 9970 },
  ]);
  host.handleMainMessage({ t: 'destroy' });
});

const { encodeEndBlock: encodeEndBlockForSyncTest } = await import('../src/chain/protocol.js');

function syncTestEndBlockHex(sessionIdHex, lastEpoch) {
  return bytesToHex(encodeEndBlockForSyncTest({
    version: PROTOCOL_VERSION, sessionId: hexToBytes(sessionIdHex), lastEpoch,
    lastBlockHash: new Uint8Array(32).fill(3), rewardsRoot: new Uint8Array(32).fill(4),
    totalFee: 0n, result: 0, outcomeCommit: true, winnerSeat: 1, minerSigs: [],
  }));
}

test('cend higher lastEpoch keeps 2s pump heartbeat pulling after short batch until target reached', () => {
  const { sessionIdHex, genesisHex, genesisHashHex, records } = buildThirtyValidRecords(30);
  const { host, clock, outbox, syncReqs } = makeIsolatedHost(sessionIdHex, genesisHashHex);
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(0, 11) },
  });
  assert.equal(host.chainClient.confirmedEpoch, 10);

  outbox.length = 0;
  const endBlockHex = syncTestEndBlockHex(sessionIdHex, 29);
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'cend', sid: sessionIdHex, endBlockHex },
  });
  assert.ok(syncReqs().length >= 1, 'cend with higher lastEpoch triggers immediate pull');

  // Partial peer answers only epochs 11..14 (short batch < 24), leaving local behind cend tip 29.
  outbox.length = 0;
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(11, 15) },
  });
  assert.equal(host.chainClient.confirmedEpoch, 14);

  let heartbeatPullsFrom15 = 0;
  for (let i = 0; i < 10; i += 1) {
    outbox.length = 0;
    clock.now += 2100;
    host.pump(clock.now);
    heartbeatPullsFrom15 += syncReqs().filter((r) => r.fromEpoch === 15).length;
  }
  assert.ok(heartbeatPullsFrom15 >= 1,
    `pump heartbeat must keep pulling toward cend lastEpoch=29 after short batch (got ${heartbeatPullsFrom15} pulls fromEpoch=15)`);

  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(15, 30) },
  });
  assert.equal(host.chainClient.confirmedEpoch, 29);
  outbox.length = 0;
  for (let i = 0; i < 5; i += 1) {
    clock.now += 2100;
    host.pump(clock.now);
  }
  assert.equal(syncReqs().length, 0, 'no csyncReq once confirmedEpoch reaches cend lastEpoch');
});

test('csyncRes caps applied records to 24 and coalesces gap pulls into at most one targeted csyncReq', () => {
  const { sessionIdHex, genesisHex, genesisHashHex, records } = buildThirtyValidRecords(100);
  const { host, outbox } = makeIsolatedHost(sessionIdHex, genesisHashHex);
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(0, 1) },
  });
  assert.equal(host.chainClient.confirmedEpoch, 0);

  let applyCalls = 0;
  const origApply = host._applyClientRecord.bind(host);
  host._applyClientRecord = (rec, ...rest) => { applyCalls += 1; return origApply(rec, ...rest); };
  outbox.length = 0;
  const gapBatch = records.slice(50, 100).concat(records.slice(50, 60)); // 60 records, first 24 all gaps
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: gapBatch },
  });
  assert.ok(applyCalls <= 24, `csyncRes applies at most 24 records per batch (got ${applyCalls})`);
  let deliveries = 0;
  for (const m of outbox) {
    if (m.t === 'sendTo' && m.msg && m.msg.k === 'csyncReq') deliveries += 1;
    if (m.t === 'sendMany' && m.msg && m.msg.k === 'csyncReq') deliveries += (m.toPeerIds || []).length;
  }
  assert.ok(deliveries <= 1, `one malicious gap batch triggers at most 1 targeted csyncReq delivery (got ${deliveries})`);
});

test('pure player with chainClient answers csyncReq and caches signed genesisBytes from csyncRes', () => {
  const { sessionIdHex, genesisHex, genesisHashHex, records, genesisJson } = buildThirtyValidRecords(30);
  const { host, outbox } = makeIsolatedHost(sessionIdHex, genesisHashHex);
  host.handleMainMessage({ t: 'setGenesisContext', genesis: genesisJson, genesisHashHex });
  assert.ok(host.chainClient, 'pure player chainClient created from setGenesisContext');
  assert.equal(host.localMiners.slots.size, 0);
  assert.equal(host.genesisBytes, null);

  for (let i = 0; i < 10; i += 1) {
    host.handleMainMessage({
      t: 'inChainEnvelope', fromPeerId: 'peerA',
      data: { __pc: 1, k: 'cblock', sid: sessionIdHex, rec: records[i] },
    });
  }
  assert.equal(host.chainClient.confirmedEpoch, 9);
  assert.equal(host.genesisBytes, null, 'cblock-only pure player still lacks signed genesisBytes');

  outbox.length = 0;
  host.handleMainMessage({ t: 'inChainEnvelope', fromPeerId: 'peerB', data: { __pc: 1, k: 'csyncReq', sid: sessionIdHex, fromEpoch: 0 } });
  const served = outbox.filter((m) => m.t === 'sendTo' && m.toPeerId === 'peerB' && m.msg && m.msg.k === 'csyncRes');
  assert.equal(served.length, 1, 'pure player answers csyncReq from its verified chainClient.blocks even without genesisBytes');
  assert.equal(served[0].msg.records.length, 10);
  assert.equal(served[0].msg.genesisHex, undefined, 'omits unknown genesisHex instead of refusing to serve blocks');

  outbox.length = 0;
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(10, 12) },
  });
  assert.ok(host.genesisBytes, 'pure player learns and caches verified signed genesisBytes from csyncRes');

  outbox.length = 0;
  host.handleMainMessage({ t: 'inChainEnvelope', fromPeerId: 'peerB', data: { __pc: 1, k: 'csyncReq', sid: sessionIdHex, fromEpoch: 10 } });
  const served2 = outbox.filter((m) => m.t === 'sendTo' && m.toPeerId === 'peerB' && m.msg && m.msg.k === 'csyncRes');
  assert.equal(served2.length, 1);
  assert.equal(served2[0].msg.genesisHex, genesisHex);
  assert.equal(served2[0].msg.records.length, 2);
});

test('Worker signFee fails closed on missing/short expectedFeeNonces and non-numeric kind', () => {
  const sid = '5f'.repeat(16);
  const playerSeed = makeSeed('worker-sign-fee-closed:p1');
  const kp = keyPairFromSeed(playerSeed);
  const playerPubHex = bytesToHex(kp.publicKey);
  const built = buildGenesis({
    sessionIdHex: sid, params: T_PARAMS, roster: [{ id: 'p0', name: 'P0' }, { id: 'p1', name: 'P1' }],
    playerSeeds: [makeSeed('worker-sign-fee-closed:p0'), playerSeed],
    minerPubById: { 0: '01'.repeat(32), 1: '02'.repeat(32), 2: '03'.repeat(32), 3: '04'.repeat(32) },
    seedLabel: 'worker-sign-fee-closed:genesis',
  });
  const context = {
    feeCreate: '10', stakePerPlayer: '50', expectedFeeNonces: [12345, 67890],
    initialStateHex: built.genesis.initialStateHex, initialStateRootHex: built.genesis.initialStateRootHex,
  };
  const entry = { pubkeyHex: playerPubHex, kind: 1, amount: '50', nonce: 67890 };

  const runSign = (patch) => {
    const box = [];
    const h = new PartyWorkerHost({ postToMain: (m) => box.push(m), clock: () => 10000, autoLoop: false });
    h.handleMainMessage({
      t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(playerSeed) }, myPids: [1],
      memberPeerIds: ['p1'], myPeerId: 'p1', params: T_PARAMS, bankSessionIdHex: sid,
    });
    const msg = { t: 'signFee', requestId: 'r', sessionIdHex: sid, pid: 1, entry: { ...entry }, context: { ...context }, ...patch };
    h.handleMainMessage(msg);
    const res = box.find((m) => m.t === 'feeSignResult');
    h.handleMainMessage({ t: 'destroy' });
    return res;
  };

  assert.equal(runSign({}).ok, true, 'baseline valid fee signs');
  const badPatches = [
    { context: { ...context, expectedFeeNonces: undefined } },
    { context: { ...context, expectedFeeNonces: null } },
    { context: { ...context, expectedFeeNonces: [] } },
    { context: { ...context, expectedFeeNonces: [12345] } },
    { context: { ...context, expectedFeeNonces: '12345' } },
    { entry: { ...entry, kind: '1' } },
    { entry: { ...entry, nonce: '67890' } },
  ];
  badPatches.forEach((patch, i) => {
    const res = runSign({ requestId: `bad-${i}`, ...patch });
    assert.ok(res, `bad patch ${i} produced feeSignResult`);
    assert.equal(res.ok, false, `bad patch ${i} must be rejected fail-closed`);
    assert.equal(res.feeRecordHex, undefined);
  });
});

test('Worker zeroizes replaced player seeds and preparedContinue seed buffers on overwrite and destroy', () => {
  const s1 = makeSeed('zeroize:p1-old');
  const s2 = makeSeed('zeroize:p1-new');
  const outbox = [];
  const host = new PartyWorkerHost({ postToMain: (m) => outbox.push(m), clock: () => 10000, autoLoop: false });
  host.handleMainMessage({ t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(s1) }, myPids: [1], memberPeerIds: ['p1'], myPeerId: 'p1' });
  const oldPlayerRef = host.players.get(1).seed;
  host.handleMainMessage({ t: 'init', sessionKind: 'online', myPlayerSeeds: { 1: bytesToHex(s2) }, myPids: [1], memberPeerIds: ['p1'], myPeerId: 'p1' });
  assert.equal(oldPlayerRef.every((b) => b === 0), true, 'old player seed buffer zeroed when replaced by init');
  assert.equal(host.players.get(1).seed.some((b) => b !== 0), true, 'new player seed buffer intact');

  const c1Hex = '11'.repeat(32);
  const c2Hex = '22'.repeat(32);
  const slot0 = { id: 0, isFallback: false, endpointKey: 'm:peerB:peerB:0:r1' };
  host.handleMainMessage({
    t: 'prepareContinue', sessionIdHex: 'ab'.repeat(16), slots: [slot0], minerSeeds: { 0: c1Hex },
  });
  assert.ok(host.preparedContinue, 'preparedContinue created');
  const seed1Ref = host.preparedContinue.seeds.get(0);
  assert.equal(bytesToHex(seed1Ref), c1Hex);

  const keyMsgsBefore = outbox.filter((m) => m.t === 'continueMinerKeys').length;
  assert.doesNotThrow(() => {
    host.handleMainMessage({
      t: 'prepareContinue', sessionIdHex: 'ab'.repeat(16), slots: [slot0], minerSeeds: { 0: 'zz-invalid-hex' },
    });
  }, 'invalid minerSeeds hex does not throw uncaught');
  const keyMsgsAfter = outbox.filter((m) => m.t === 'continueMinerKeys').length;
  assert.equal(keyMsgsAfter, keyMsgsBefore, 'invalid minerSeeds hex does not emit random-substitute miner keys');
  assert.equal(bytesToHex(host.preparedContinue.seeds.get(0)), c1Hex, 'previous valid preparedContinue preserved on invalid input');
  assert.equal(seed1Ref.every((b) => b === 0), false, 'still-active seed1 not zeroed while preserved');

  host.handleMainMessage({
    t: 'prepareContinue', sessionIdHex: 'ab'.repeat(16), slots: [slot0], minerSeeds: { 0: c2Hex },
  });
  assert.equal(seed1Ref.every((b) => b === 0), true, 'overwritten preparedContinue seed1 buffer zeroed');
  const seed2Ref = host.preparedContinue.seeds.get(0);
  assert.equal(bytesToHex(seed2Ref), c2Hex, 'new preparedContinue seed2 intact');

  host.handleMainMessage({ t: 'destroy' });
  assert.equal(seed2Ref.every((b) => b === 0), true, 'preparedContinue seed2 buffer zeroed on destroy');
});

test('Worker _handleAct drops board ops during minigame phase (no cross-minigame stale queue)', () => {
  const seed = makeSeed('act-mg-guard:p0');
  const host = new PartyWorkerHost({ postToMain: () => {}, clock: () => 10000, autoLoop: false });
  host.handleMainMessage({
    t: 'init', sessionKind: 'local', myPlayerSeeds: { 0: bytesToHex(seed) }, myPids: [0],
    memberPeerIds: ['p0'], myPeerId: 'p0', params: T_PARAMS, bankSessionIdHex: 'ab'.repeat(16),
  });
  const slot = host.players.get(0);
  slot.driver = { pendingBoardOps: [], enqueueBoardOps(ops) { this.pendingBoardOps.push(...ops); } };
  host.chainClient = { confirmedState: { core: { phase: 'playing', turn: { phase: 'minigame' } } }, nextEpoch: 1 };

  host.handleMainMessage({ t: 'act', pid: 0, op: 'roll', payload: {} });
  host.handleMainMessage({ t: 'act', pid: 0, op: 'useItem', payload: { itemId: 'rocketDice' } });
  host.handleMainMessage({ t: 'act', pid: 0, op: 'shopBuy', payload: { itemId: null } });
  assert.equal(slot.driver.pendingBoardOps.length, 0, 'no board ops enqueued while core is in minigame phase');

  host.handleMainMessage({ t: 'act', pid: 0, op: 'selfHost', payload: {} });
  assert.equal(slot.driver.pendingBoardOps.length, 1, 'SELF_HOST still enqueues during minigame');
  host.chainClient.confirmedState.core.turn.phase = 'roll';
  host.handleMainMessage({ t: 'act', pid: 0, op: 'roll', payload: {} });
  assert.equal(slot.driver.pendingBoardOps.length, 2, 'board roll enqueues once back in roll phase');
});

test('B2-A: Party Worker drops next-epoch invalid-signature blocks before ChainClient anomaly counters', () => {
  const { sessionIdHex, genesisHex, genesisHashHex, records } = buildThirtyValidRecords(10);
  const { host } = makeIsolatedHost(sessionIdHex, genesisHashHex);
  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'csyncRes', sid: sessionIdHex, genesisHex, records: records.slice(0, 3) },
  });
  assert.equal(host.chainClient.confirmedEpoch, 2);

  const goodHex = records[3].headerHex;
  const badSigHex = goodHex.slice(0, -2) + (goodHex.slice(-2).toLowerCase() === '00' ? '01' : '00');
  const badSigRec = { ...records[3], headerHex: badSigHex };
  for (let i = 0; i < 5; i += 1) {
    host.handleMainMessage({
      t: 'inChainEnvelope', fromPeerId: 'peerB',
      data: { __pc: 1, k: 'cblock', sid: sessionIdHex, rec: badSigRec },
    });
  }
  assert.equal(host.chainClient.confirmedEpoch, 2, 'forged signature blocks never applied');
  assert.equal(host.chainClient.consecutiveMismatches, 0, 'forged signature blocks do not increment consecutiveMismatches');
  assert.equal(host.chainClient.anomaly, false, '5 bad-sig gossip blocks must NOT flip local anomaly red banner');
  assert.equal(host.chainClient.auditTriggered, false, 'forged signature blocks never set auditTriggered');
  assert.equal(host.chainClient.divergences.length, 0, 'no divergence records pushed for bad signatures');
  assert.equal(host._droppedBadSigCount, 5, 'Worker tracks dropped bad-signature count for diagnostics');

  host.handleMainMessage({
    t: 'inChainEnvelope', fromPeerId: 'peerA',
    data: { __pc: 1, k: 'cblock', sid: sessionIdHex, rec: records[3] },
  });
  assert.equal(host.chainClient.confirmedEpoch, 3, 'subsequent honest block at nextEpoch still applies cleanly');
  assert.equal(host.chainClient.anomaly, false);

  // Signed by real proposer key but wrong prevStateRoot: passes sig pre-filter, still reaches ChainClient mismatch path.
  const miner0Seed = makeSeed('sync30:miner:0');
  const sidBytes = hexToBytes(sessionIdHex);
  const makeSignedBadRoot = () => {
    const hb = signBlockHeader({
      version: PROTOCOL_VERSION, sessionId: sidBytes, epoch: 4,
      prevStateRoot: new Uint8Array(32).fill(0x99),
      commitRoot: new Uint8Array(32).fill(1), revealRoot: new Uint8Array(32).fill(2),
      newStateRoot: new Uint8Array(32).fill(3), proposerId: 0,
    }, (m) => signBytes(miner0Seed, m));
    return { epoch: 4, view: 0, headerHex: bytesToHex(hb), payloadsHex: records[4].payloadsHex, commitsHex: records[4].commitsHex };
  };
  for (let i = 0; i < 70; i += 1) {
    const r = host._applyClientRecord(makeSignedBadRoot());
    assert.equal(r, false);
  }
  assert.equal(host.chainClient.consecutiveMismatches, 70, 'valid-signature wrong-root blocks still count mismatches');
  assert.equal(host.chainClient.anomaly, true, 'genuine signed divergence still raises anomaly');
  assert.ok(host.chainClient.divergences.length <= 64, `divergences bounded to 64 in Party Worker (got ${host.chainClient.divergences.length})`);
});
