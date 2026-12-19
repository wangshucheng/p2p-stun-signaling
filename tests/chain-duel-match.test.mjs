import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROOM_DUEL_PARAMS,
  RoomChainSession,
  buildRoomChainSession,
} from '../src/chain/room-chain.js';
import {
  DuelPlayer,
  DuelMatchBridge,
  buildLeafOpenings,
  buildSettlementPayload,
  decodeSettlementPayload,
} from '../src/chain/duel-match.js';
import {
  PLAYER_TX_ENVELOPE_KEY,
  MAX_PLAYER_TX_BYTES,
  encodePlayerTxEnvelope,
  decodePlayerTxEnvelope,
  hasPlayerTxEnvelope,
} from '../src/chain/player-envelope.js';
import { MinerRuntime } from '../src/chain/miner-runtime.js';
import { planEpochPayloads } from '../src/chain/planner.js';
import {
  TX_COMMIT_SIZE,
  TX_REVEAL_OVERHEAD,
  MSG,
  computeCommitHash,
  decodeTxCommit,
  decodeTxReveal,
  encodeCommitPreimage,
  encodeRevealPreimage,
  decodeEndBlock,
  verifyEndBlock,
} from '../src/chain/protocol.js';
import { PHASE } from '../src/chain/consensus.js';
import { verifyBytes as pureVerifyBytes } from '../src/chain/keys-pure.js';
import { hexToBytes } from '../src/chain/bytes.js';
import { LedgerService } from '../src/chain/ledger.js';
import {
  activateRoomLedgerSession,
  settleRoomLedgerSession,
} from '../src/chain/room-ledger.js';
import { BROWSER_CHAIN_FILES } from '../src/shared/browser-chain-files.js';

class FakeMesh {
  constructor(peerId, hostPeerId = peerId) {
    this.peerId = peerId;
    this.hostPeerId = hostPeerId;
    this.listeners = new Set();
    this.sent = [];
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  _dispatch(type, payload) {
    for (const listener of [...this.listeners]) listener(type, payload);
  }

  async sendTo(peerId, data) {
    this.sent.push({ to: peerId, data });
    return true;
  }

  sendBroadcast(data) {
    this.sent.push({ to: '*', data });
  }
}

class LocalMeshNet {
  constructor() {
    this.now = 0;
    this.seq = 0;
    this.queue = [];
    this.meshes = new Map();
  }

  createMesh(peerId, hostPeerId = 'peer-0') {
    const mesh = new FakeMesh(peerId, hostPeerId);
    mesh.net = this;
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

const TEST_ROOM_DUEL_PARAMS = Object.freeze({ ...ROOM_DUEL_PARAMS, wcMs: 2400, wrMs: 1200 });

test('room descriptor exposes deterministic player seats and player-envelope validates strictly', () => {
  const d = buildRoomChainSession({ roomId: 'duel-seat', peerIds: ['p3', 'p1', 'p2', 'p0'] });
  assert.deepEqual(d.playerPeers, ['p0', 'p1']);
  assert.equal(d.playerForPeer('p0'), 0);
  assert.equal(d.playerForPeer('p1'), 1);
  assert.equal(d.playerForPeer('p2'), -1);
  assert.equal(d.playerForPeer('missing'), -1);
  assert.equal(d.players[0].peerId, 'p0');
  assert.equal(d.players[1].peerId, 'p1');
  assert.equal(d.keyPairForPlayer(0).publicKeyHex, d.players[0].publicKeyHex);
  assert.equal(d.keyPairForPlayer(1).publicKeyHex, d.players[1].publicKeyHex);
  assert.throws(() => d.keyPairForPlayer(2), /player id must be an integer/);
  assert.throws(() => d.keyPairForPlayer(-1), /player id must be an integer/);

  const waiting = buildRoomChainSession({ roomId: 'duel-seat', peerIds: ['p0', 'p1'] });
  assert.equal(waiting.ready, false);
  assert.deepEqual(waiting.playerPeers, []);
  assert.equal(waiting.playerForPeer('p0'), -1);
  assert.throws(() => waiting.keyPairForPlayer(0), /not ready/);

  const tx = new Uint8Array([1, 2, 3, 0xff]);
  const env = encodePlayerTxEnvelope(tx);
  assert.equal(hasPlayerTxEnvelope(env), true);
  assert.equal(env[PLAYER_TX_ENVELOPE_KEY].v, 1);
  assert.deepEqual([...decodePlayerTxEnvelope(env)], [...tx]);
  assert.equal(decodePlayerTxEnvelope(null), null);
  assert.equal(decodePlayerTxEnvelope({}), null);
  assert.equal(decodePlayerTxEnvelope({ [PLAYER_TX_ENVELOPE_KEY]: { v: 2, d: '00' } }), null);
  assert.equal(decodePlayerTxEnvelope({ [PLAYER_TX_ENVELOPE_KEY]: { v: 1, d: '' } }), null);
  assert.equal(decodePlayerTxEnvelope({ [PLAYER_TX_ENVELOPE_KEY]: { v: 1, d: '0' } }), null);
  assert.equal(decodePlayerTxEnvelope({ [PLAYER_TX_ENVELOPE_KEY]: { v: 1, d: 'zz' } }), null);
  assert.equal(decodePlayerTxEnvelope({ [PLAYER_TX_ENVELOPE_KEY]: { v: 1, d: 'AA' } }), null);
  const oversized = '00'.repeat(MAX_PLAYER_TX_BYTES + 1);
  assert.equal(decodePlayerTxEnvelope({ [PLAYER_TX_ENVELOPE_KEY]: { v: 1, d: oversized } }), null);
  assert.throws(() => encodePlayerTxEnvelope(new Uint8Array(0)), /non-empty/);
  assert.throws(() => encodePlayerTxEnvelope(new Uint8Array(MAX_PLAYER_TX_BYTES + 1)), /too large/);

  assert.ok(BROWSER_CHAIN_FILES.includes('player-envelope.js'));
  assert.ok(BROWSER_CHAIN_FILES.includes('duel-match.js'));
  assert.ok(!BROWSER_CHAIN_FILES.includes('room-ledger.js'));
});

test('DuelPlayer plans, signs and verifies player transactions deterministically', () => {
  const d = buildRoomChainSession({ roomId: 'duel-player', peerIds: ['p0', 'p1', 'p2', 'p3'] });
  const p0 = new DuelPlayer({
    genesis: d.genesis,
    playerId: 0,
    keyPair: d.keyPairForPlayer(0),
    dealSeed: d.dealSeed,
  });
  const p0b = new DuelPlayer({
    genesis: d.genesis,
    playerId: 0,
    keyPair: d.keyPairForPlayer(0),
    dealSeed: d.dealSeed,
  });
  assert.equal(p0.stats().confirmedEpoch, -1);
  assert.equal(p0.nextEpoch, 0);

  const plan = p0.planEpoch(0);
  const expected = planEpochPayloads(p0.client.confirmedState, d.genesis.params.k, buildLeafOpenings(d.dealSeed));
  assert.deepEqual([...plan.payload], [...expected.payloads[0]]);
  assert.equal(plan.nonce.length, 16);
  assert.deepEqual([...plan.commit], [...computeCommitHash(d.sessionId, 0, 0, plan.payload, plan.nonce)]);
  assert.deepEqual([...p0.planEpoch(0).payload], [...plan.payload]);
  assert.throws(() => p0.planEpoch(1), /epoch must equal nextEpoch/);

  const commitTx = p0.makeCommit(0);
  assert.equal(commitTx.length, TX_COMMIT_SIZE);
  const decodedCommit = decodeTxCommit(commitTx);
  assert.equal(decodedCommit.playerId, 0);
  assert.equal(decodedCommit.epoch, 0);
  assert.equal(decodedCommit.type, MSG.TX_COMMIT);
  assert.deepEqual([...decodedCommit.commit], [...plan.commit]);
  assert.equal(pureVerifyBytes(d.genesis.players[0].pubkey, encodeCommitPreimage(decodedCommit), decodedCommit.sig), true);

  const revealTx = p0.makeReveal(0);
  assert.equal(revealTx.length, TX_REVEAL_OVERHEAD + plan.payload.length);
  const decodedReveal = decodeTxReveal(revealTx);
  assert.equal(decodedReveal.playerId, 0);
  assert.equal(decodedReveal.epoch, 0);
  assert.deepEqual([...decodedReveal.payload], [...plan.payload]);
  assert.deepEqual([...decodedReveal.nonce], [...plan.nonce]);
  assert.equal(pureVerifyBytes(d.genesis.players[0].pubkey, encodeRevealPreimage(decodedReveal), decodedReveal.sig), true);
  assert.deepEqual([...p0b.makeReveal(0)], [...revealTx]);
  assert.equal(p0.stats().commitsBuilt, 1);
  assert.equal(p0.stats().revealsBuilt, 1);

  // Another player id signs with their own key and commits to a different player slot.
  const p1 = new DuelPlayer({
    genesis: d.genesis,
    playerId: 1,
    keyPair: d.keyPairForPlayer(1),
    dealSeed: d.dealSeed,
  });
  const p1Reveal = decodeTxReveal(p1.makeReveal(0));
  assert.equal(p1Reveal.playerId, 1);
  assert.equal(pureVerifyBytes(d.genesis.players[0].pubkey, encodeRevealPreimage(p1Reveal), p1Reveal.sig), false);
  assert.equal(pureVerifyBytes(d.genesis.players[1].pubkey, encodeRevealPreimage(p1Reveal), p1Reveal.sig), true);

  // Tampered/invalid block and EndBlock inputs are isolated and counted.
  const badBlock = p0.applyBlock({ headerBytes: 'not bytes' });
  assert.equal(badBlock.ok, false);
  assert.equal(p0.stats().errors, 1);
  const badEnd = p0.applyEndBlock(new Uint8Array(10));
  assert.equal(badEnd.ok, false);
  assert.equal(p0.stats().errors, 2);

  assert.throws(
    () => new DuelPlayer({ genesis: d.genesis, playerId: 2, keyPair: d.keyPairForPlayer(0), dealSeed: d.dealSeed }),
    /playerId must be 0 or 1/,
  );
  assert.throws(
    () => new DuelPlayer({ genesis: d.genesis, playerId: 0, keyPair: d.keyPairForPlayer(0) }),
    /dealSeed or leafOpenings is required/,
  );
});

test('MinerRuntime onTick fires after ticks, isolates callback errors and validates type', () => {
  const d = buildRoomChainSession({ roomId: 'duel-tick', peerIds: ['p0', 'p1', 'p2', 'p3'] });
  const mesh = new FakeMesh('p0');
  const seen = [];
  const rt = new MinerRuntime({
    id: 0,
    genesis: d.genesis,
    keyPair: d.keyPairForMiner(0),
    mesh,
    peerIds: { 0: 'p0', 1: 'p1', 2: 'p2', 3: 'p3' },
    localPeerId: 'p0',
    onTick: (t) => { seen.push(t); },
  });
  rt.start(100);
  rt.tick(110);
  rt.tick(120);
  assert.deepEqual(seen, [110, 120]);
  assert.equal(rt.stats().tickCallbackErrors, 0);
  assert.throws(() => rt.tick(''), /now must be a finite number/);
  assert.equal(seen.length, 2);
  rt.close();

  const throwing = new MinerRuntime({
    id: 0,
    genesis: d.genesis,
    keyPair: d.keyPairForMiner(0),
    mesh,
    peerIds: { 0: 'p0', 1: 'p1', 2: 'p2', 3: 'p3' },
    localPeerId: 'p0',
    onTick: () => { throw new Error('tick boom'); },
  });
  throwing.start(0);
  throwing.tick(10);
  assert.equal(throwing.stats().tickCallbackErrors, 1);
  assert.equal(throwing.node.started, true);
  throwing.close();
  assert.throws(
    () => new MinerRuntime({ id: 0, genesis: d.genesis, keyPair: d.keyPairForMiner(0), mesh, onTick: 123 }),
    /onTick must be a function or null/,
  );
});

test('DuelMatchBridge sends direct-mode reveals with bounded retries and caps sends', () => {
  const directParams = { ...ROOM_DUEL_PARAMS, commitReveal: false, turnBased: true };
  const d = buildRoomChainSession({
    roomId: 'duel-direct', peerIds: ['p0', 'p1', 'p2', 'p3'], params: directParams,
  });
  const sent = [];
  const fakeNode = {
    phase: PHASE.CommitWindow,
    phaseDeadline: 1000,
    epoch: 0,
    now: 0,
    chain: [],
    finished: false,
    endBlockFinal: null,
    rewards: [],
    finalResult: null,
    handleMessage() {},
    stats() { return { phase: this.phase, epoch: this.epoch }; },
  };
  const bridge = new DuelMatchBridge({
    descriptor: d,
    localPeerId: 'p0',
    playerId: 0,
    node: fakeNode,
    sendTx: (bytes, meta) => { sent.push({ bytes: bytes.slice(), meta: { ...meta } }); },
  });
  bridge.tick(0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].meta.kind, 'reveal');
  assert.equal(sent[0].meta.epoch, 0);
  assert.equal(sent[0].meta.playerId, 0);
  const decoded = decodeTxReveal(sent[0].bytes);
  assert.equal(decoded.playerId, 0);
  assert.equal(pureVerifyBytes(d.genesis.players[0].pubkey, encodeRevealPreimage(decoded), decoded.sig), true);
  bridge.tick(50);
  assert.equal(sent.length, 1, 'retry waits for retryMs');
  bridge.tick(90);
  assert.equal(sent.length, 2);
  bridge.tick(180);
  bridge.tick(270);
  bridge.tick(360);
  assert.equal(sent.length, 4, 'bounded by maxPhaseSends');
  const st = bridge.stats();
  assert.equal(st.revealEpochs, 1);
  assert.equal(st.revealTxSends, 4);
  assert.equal(st.txRetries, 3);
  assert.equal(st.commitTxSends, 0);
  assert.equal(bridge.settlementPayload(), null);
  assert.throws(
    () => new DuelMatchBridge({
      descriptor: d, localPeerId: 'p0', playerId: 1, node: fakeNode, sendTx: () => {},
    }),
    /does not own this player seat/,
  );
});

test('RoomChainSession autoMatch isolates planner errors and bad match options', () => {
  const mesh = new FakeMesh('p0');
  const badPlanner = new RoomChainSession({
    mesh,
    roomId: 'duel-err',
    localPeerId: 'p0',
    peers: ['p0', 'p1', 'p2', 'p3'],
    autoMatch: true,
    autoStart: false,
    runtimeOptions: {
      matchOptions: { planner: () => { throw new Error('planner boom'); } },
    },
  });
  assert.equal(badPlanner.state, 'ready');
  assert.equal(badPlanner.stats().autoMatch, true);
  assert.equal(badPlanner.stats().localPlayerId, 0);
  badPlanner.start(0);
  // With the room-session genesis barrier, no planner runs until the node
  // leaves Genesis and opens its first CommitWindow (8s timeout without peers).
  badPlanner.tick(9000);
  const st = badPlanner.stats();
  assert.equal(st.state, 'active');
  assert.equal(st.match.errors >= 1, true);
  assert.match(st.match.lastError, /planner boom/);
  assert.match(badPlanner.summary(), /对局异常.*planner boom/);
  badPlanner.tick(2100);
  assert.equal(badPlanner.state, 'active');
  badPlanner.close();

  const badOptions = new RoomChainSession({
    mesh,
    roomId: 'duel-bad-opt',
    localPeerId: 'p0',
    peers: ['p0', 'p1', 'p2', 'p3'],
    autoMatch: true,
    runtimeOptions: { matchOptions: { retryMs: -1 } },
  });
  assert.equal(badOptions.state, 'error');
  assert.match(badOptions.lastError, /retryMs/);
  badOptions.close();

  const observer = new RoomChainSession({
    mesh: new FakeMesh('p9'),
    roomId: 'duel-bad-opt',
    localPeerId: 'p9',
    peers: ['p0', 'p1', 'p2', 'p3', 'p9'],
    autoMatch: true,
  });
  assert.equal(observer.state, 'observer');
  assert.equal(observer.stats().match, null);
  assert.equal(observer.stats().localPlayerId, null);
  observer.close();
});

test('four RoomChainSession peers auto-play a full duel to EndBlock and settle the ledger idempotently', async () => {
  const net = new LocalMeshNet();
  const peerIds = ['peer-0', 'peer-1', 'peer-2', 'peer-3'];
  const meshes = peerIds.map((peerId) => net.createMesh(peerId, 'peer-0'));
  const sessions = peerIds.map((peerId, i) => new RoomChainSession({
    mesh: meshes[i],
    roomId: 'duel-full-room',
    localPeerId: peerId,
    peers: peerIds,
    autoTick: false,
    reliable: true,
    autoMatch: true,
    params: TEST_ROOM_DUEL_PARAMS,
    clock: () => net.now,
  }));
  try {
    const descriptor = sessions[0].descriptor;
    assert.equal(descriptor.ready, true);
    assert.equal(descriptor.params.k, ROOM_DUEL_PARAMS.k);
    assert.equal(descriptor.params.wcMs, TEST_ROOM_DUEL_PARAMS.wcMs);
    assert.equal(descriptor.playerForPeer('peer-0'), 0);
    assert.equal(descriptor.playerForPeer('peer-1'), 1);
    assert.equal(sessions[0].stats().match.playerId, 0);
    assert.equal(sessions[1].stats().match.playerId, 1);
    assert.equal(sessions[2].stats().match, null);
    assert.equal(sessions[3].stats().match, null);

    const allDone = () => sessions.every((s) => {
      if (!s.runtime || !s.runtime.node.finished) return false;
      const st = s.stats();
      return st.match === null || st.match.finished;
    });
    let steps = 0;
    while (!allDone() && steps < 600) {
      await pumpSessions(sessions, net, steps * 100);
      steps += 1;
    }
    assert.ok(steps < 600, `duel should finish within virtual time (steps=${steps})`);
    assert.ok(allDone(), 'all four miners finished and player bridges saw the EndBlock');

    const tip = sessions[0].runtime.node;
    const chainLen = tip.chain.length;
    assert.ok(chainLen > 0 && chainLen < 80);
    assert.equal(tip.finalResult.finished, true);
    assert.equal(tip.finalResult.winner === 0 || tip.finalResult.winner === 1 || tip.finalResult.winner === null, true);

    for (let i = 0; i < 4; i += 1) {
      const node = sessions[i].runtime.node;
      const st = sessions[i].stats();
      assert.equal(node.chain.length, chainLen);
      assert.equal(node.stats().stateRoot, tip.stats().stateRoot);
      assert.equal(node.faults.length, 0);
      assert.equal(node.violations.length, 0);
      assert.equal(node.divergences.length, 0);
      assert.equal(node.dropped.invalid, 0);
      assert.equal(st.playerTx.invalid, 0);
      assert.ok(st.playerTx.received > 0, `miner ${i} received player tx envelopes`);
      assert.ok(st.playerTx.injected > 0, `miner ${i} injected player tx into node`);
      if (i < 2) {
        assert.match(sessions[i].summary(), /对局结束/);
      } else {
        assert.match(sessions[i].summary(), /矿工 #2|矿工 #3/);
      }
      if (i < 2) {
        const m = st.match;
        assert.ok(m);
        assert.equal(m.playerId, i);
        assert.equal(m.finished, true);
        assert.equal(m.settlementReady, true);
        assert.equal(m.mismatches, 0);
        assert.equal(m.errors, 0);
        assert.equal(m.revealsSkipped, 0);
        assert.equal(m.blocksApplied, chainLen);
        assert.equal(m.commitEpochs, chainLen);
        assert.equal(m.revealEpochs, chainLen);
        assert.ok(m.commitTxSends >= chainLen);
        assert.ok(m.revealTxSends >= chainLen);
        assert.ok(m.node.endBlock && m.node.endBlock.length > 0);
        assert.ok(m.player.endBlockValidSigs >= 3);
        assert.equal(st.localPlayerId, i);
        assert.ok(st.playerTx.broadcasts > 0);
        assert.ok(st.playerTx.networkSends > 0);
      } else {
        assert.equal(st.match, null);
        assert.equal(st.localPlayerId, null);
      }
    }

    const sp0 = sessions[0].settlementPayload();
    const sp1 = sessions[1].settlementPayload();
    assert.ok(sp0 && sp1);
    // Both bridges observe the same tip/headers/rewards; EndBlock bytes may differ only
    // in how many quorum signatures (3 or 4) each miner merged before entering Done.
    assert.equal(sp0.sessionIdHex, sp1.sessionIdHex);
    assert.equal(sp0.lastEpoch, sp1.lastEpoch);
    assert.equal(sp0.result, sp1.result);
    assert.equal(sp0.winner, sp1.winner);
    assert.equal(sp0.resultCode, sp1.resultCode);
    assert.deepEqual(sp0.rewards, sp1.rewards);
    assert.deepEqual(sp0.headersHex, sp1.headersHex);
    assert.equal(sp0.sessionIdHex, descriptor.sessionIdHex);
    assert.equal(sp0.lastEpoch, chainLen - 1);
    assert.equal(sp0.headersHex.length, chainLen);
    assert.equal(sp0.rewards.reduce((sum, r) => sum + r.epochs, 0), chainLen);
    assert.equal(sp0.rewards.reduce((sum, r) => sum + BigInt(r.amount), 0n), BigInt(chainLen) * 100n);
    assert.equal(sp0.winner, tip.finalResult.winner);
    const endDecoded = decodeEndBlock(hexToBytes(sp0.endBlockHex));
    for (const payload of [sp0, sp1]) {
      const decoded = decodeEndBlock(hexToBytes(payload.endBlockHex));
      const verifyEnd = verifyEndBlock(decoded, Object.fromEntries(
        descriptor.genesis.miners.map((m) => [m.id, m.pubkey]),
      ), pureVerifyBytes, 3);
      assert.equal(verifyEnd.ok, true);
      assert.ok(decoded.minerSigCount >= 3 && decoded.minerSigCount <= 4);
    }

    const decodedSettlement = decodeSettlementPayload(sp0);
    assert.equal(decodedSettlement.endBlock.length, hexToBytes(sp0.endBlockHex).length);
    assert.equal(decodedSettlement.headers.length, chainLen);
    assert.equal(typeof decodedSettlement.rewards[0].amount, 'bigint');
    assert.throws(() => decodeSettlementPayload({ ...sp0, version: 2 }), /unsupported settlement payload version/);
    assert.throws(() => decodeSettlementPayload({ ...sp0, rewards: [{ minerId: 0, epochs: 1, amount: '1.5' }] }), /decimal string/);

    const ledger = new LedgerService();
    const activated = activateRoomLedgerSession(ledger, descriptor);
    assert.equal(activated.status, 'active');
    assert.equal(activated.sessionIdHex, descriptor.sessionIdHex);
    assert.equal(activated.genesisHash, descriptor.genesisHashHex);
    assert.equal(activated.initialStateRoot, descriptor.initialStateRootHex);
    assert.equal(activated.escrowRemaining, String(12000));

    assert.throws(
      () => ledger.requestSession({
        hostPubkey: descriptor.keyPairForPlayer(0).publicKey,
        rulesHash: descriptor.rulesHash,
        rewardBudget: 0n,
        feeCreate: 0n,
        feeJoin: 0n,
        sessionId: descriptor.sessionIdHex,
      }),
      /already exists/,
    );
    assert.throws(
      () => ledger.requestSession({
        hostPubkey: descriptor.keyPairForPlayer(0).publicKey,
        rulesHash: descriptor.rulesHash,
        rewardBudget: 0n,
        feeCreate: 0n,
        feeJoin: 0n,
        sessionId: 'abc',
      }),
      /sessionId must be 16 bytes/,
    );

    const settled = settleRoomLedgerSession(ledger, descriptor, sp0);
    assert.equal(settled.ok, true);
    assert.equal(settled.duplicate, false);
    assert.equal(settled.settlement.totalReward, String(chainLen * 100));
    assert.equal(settled.settlement.headerCount, chainLen);
    assert.equal(settled.settlement.lastEpoch, chainLen - 1);
    assert.equal(settled.settlement.result, endDecoded.result);

    const finalSession = ledger.getSession(descriptor.sessionIdHex);
    assert.equal(finalSession.status, 'settled');
    assert.equal(finalSession.settledEpoch, chainLen - 1);
    assert.equal(finalSession.escrowRemaining, '0');
    assert.equal(finalSession.hostRefund, String(12000 - chainLen * 100));
    assert.equal(finalSession.playerViolations.length, 0);

    const again = settleRoomLedgerSession(ledger, descriptor, sp0);
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true);
    assert.equal(again.settlement.idempotencyKey, settled.settlement.idempotencyKey);

    // Both player-owner nodes produce valid settlement payloads; their EndBlock signature
    // subsets may differ (3-of-4 vs 4-of-4) while sharing the same signed preimage.
    const variant = settleRoomLedgerSession(ledger, descriptor, sp1);
    assert.equal(variant.ok, true);
    assert.equal(variant.duplicate, true);
    assert.equal(variant.settlement.idempotencyKey, settled.settlement.idempotencyKey);
    assert.equal(variant.settlement.endBlockHash, settled.settlement.endBlockHash);
    assert.equal(variant.settlement.totalReward, settled.settlement.totalReward);

    assert.throws(
      () => settleRoomLedgerSession(ledger, descriptor, { ...sp0, sessionIdHex: '00'.repeat(16) }),
      /another room session/,
    );
    const badRewards = {
      ...sp0,
      rewards: sp0.rewards.map((r) => ({ ...r, amount: String(BigInt(r.amount) + 1n) })),
    };
    assert.throws(
      () => settleRoomLedgerSession(ledger, descriptor, badRewards),
      /replayed reward list does not match|REWARDS_ROOT_MISMATCH/,
    );

    // A tampered settlement payload (header changed) must decode but fail ledger verification.
    const ledger2 = new LedgerService();
    activateRoomLedgerSession(ledger2, descriptor);
    const badHeaderPayload = {
      ...sp0,
      headersHex: sp0.headersHex.map((h, i) => (i === 0 ? `${h.slice(0, -2)}00` : h)),
    };
    assert.throws(
      () => settleRoomLedgerSession(ledger2, descriptor, badHeaderPayload),
      /proposer signature invalid|CHAIN_DISCONTINUITY|BAD_HEADER_SIG|BAD_HEADER|bad header/i,
    );
  } finally {
    for (const session of sessions) session.close();
  }
});

test('buildSettlementPayload rejects malformed inputs', () => {
  const d = buildRoomChainSession({ roomId: 'duel-settle-input', peerIds: ['p0', 'p1', 'p2', 'p3'] });
  assert.throws(
    () => buildSettlementPayload({
      sessionIdHex: 'not-hex',
      endBlockBytes: new Uint8Array(0),
      rewards: [],
    }),
    /sessionIdHex must be 16-byte lowercase hex/,
  );
  assert.throws(
    () => buildSettlementPayload({
      sessionIdHex: d.sessionIdHex,
      endBlockBytes: new Uint8Array(4),
      rewards: [],
    }),
    /EndBlock/,
  );
  assert.throws(
    () => buildSettlementPayload({ sessionIdHex: d.sessionIdHex, endBlockBytes: null, rewards: [] }),
    /endBlockBytes must be a Uint8Array/,
  );
});

test('four RoomChainSession peers consume real party input feeds and still reach identical EndBlock state', async () => {
  const net = new LocalMeshNet();
  const peerIds = ['peer-0', 'peer-1', 'peer-2', 'peer-3'];
  const meshes = peerIds.map((peerId) => net.createMesh(peerId, 'peer-0'));
  const sessions = peerIds.map((peerId, i) => new RoomChainSession({
    mesh: meshes[i],
    roomId: 'duel-party-input-room',
    localPeerId: peerId,
    peers: peerIds,
    autoTick: false,
    reliable: true,
    autoMatch: true,
    params: TEST_ROOM_DUEL_PARAMS,
    clock: () => net.now,
  }));
  try {
    assert.equal(sessions[0].recordPartyInput({ source: 'bogus', op: 'nope' }), null);
    assert.equal(sessions[0].partyInputStats().rejected, 1);
    assert.deepEqual(sessions[2].partyInputStats().queued, 0);
    for (const s of [sessions[0], sessions[1]]) {
      for (let i = 0; i < 128; i += 1) {
        const rec = i % 2 === 0
          ? { source: 'render', op: 'mgInput', mgId: 'whack', mgIndex: 2, input: { right: (i & 1) === 0, action: i % 3 === 0 } }
          : (i % 4 === 1 ? { source: 'turn', op: 'roll' } : { source: 'turn', op: 'shopBuy', itemId: 'potion' });
        assert.ok(s.recordPartyInput(rec), `input ${i} accepted`);
      }
      assert.equal(s.partyInputStats().queued, 128);
    }

    const allDone = () => sessions.every((s) => {
      if (!s.runtime || !s.runtime.node.finished) return false;
      const st = s.stats();
      return st.match === null || st.match.finished;
    });
    let steps = 0;
    while (!allDone() && steps < 600) {
      await pumpSessions(sessions, net, steps * 100);
      steps += 1;
    }
    assert.ok(steps < 600, `duel with real inputs should finish within virtual time (steps=${steps})`);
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
        const m = sessions[i].stats().match;
        assert.ok(m && m.finished && m.settlementReady);
        assert.equal(m.mismatches, 0);
        assert.equal(m.errors, 0);
        assert.equal(m.revealsSkipped, 0);
        assert.ok(m.partyInputFrames >= 2, `player ${i} planned ${m.partyInputFrames} local frames`);
        assert.equal(m.partyInputConsumed, m.partyInputFrames);
        assert.equal(m.partyInputFallbackFrames, 0);
        assert.equal(m.partyInputBySource.render + m.partyInputBySource.turn, m.partyInputConsumed);
        assert.ok(m.partyInputBySource.render >= 1);
        assert.ok(m.partyInputBySource.turn >= 1);
        assert.equal(m.player.inputUsage.consumed, m.partyInputConsumed);
        const feedStats = sessions[i].partyInputStats();
        assert.equal(feedStats.consumed, m.partyInputConsumed);
        assert.equal(feedStats.queued, 128 - m.partyInputConsumed);
        assert.equal(feedStats.rejected, i === 0 ? 1 : 0);
      } else {
        assert.equal(sessions[i].stats().match, null);
        assert.equal(sessions[i].partyInputStats().consumed, 0);
      }
    }
    const sp0 = sessions[0].settlementPayload();
    const sp1 = sessions[1].settlementPayload();
    assert.ok(sp0 && sp1);
    assert.equal(sp0.endBlockHash, sp1.endBlockHash);
    assert.deepEqual(sp0.rewards, sp1.rewards);
  } finally {
    for (const session of sessions) session.close();
  }
  assert.equal(sessions[0].recordPartyInput({ source: 'turn', op: 'roll' }), null, 'closed session rejects inputs');
});