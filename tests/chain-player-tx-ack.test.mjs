import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROOM_DUEL_PARAMS,
  RoomChainSession,
  buildRoomChainSession,
} from '../src/chain/room-chain.js';
import { DuelMatchBridge } from '../src/chain/duel-match.js';
import {
  PLAYER_TX_ACK_KEY,
  hasPlayerTxAckEnvelope,
  parsePlayerTxHeader,
  encodePlayerTxAck,
  decodePlayerTxAckEnvelope,
} from '../src/chain/player-envelope.js';
import {
  PROTOCOL_VERSION,
  TX_COMMIT_SIZE,
  signTxCommit,
  signTxReveal,
} from '../src/chain/protocol.js';
import { signBytes as pureSignBytes } from '../src/chain/keys-pure.js';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex } from '../src/chain/bytes.js';
import { PHASE } from '../src/chain/consensus.js';

class FakeMesh {
  constructor(peerId) {
    this.peerId = peerId;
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
    const mesh = new FakeMesh(peerId);
    mesh.hostPeerId = hostPeerId;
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

function makeCommitTx(descriptor, { epoch = 0, playerId = 0 } = {}) {
  const kp = descriptor.keyPairForPlayer(playerId);
  return signTxCommit({
    version: PROTOCOL_VERSION,
    sessionId: descriptor.sessionId,
    epoch,
    playerId,
    commit: new Uint8Array(32).fill(3),
  }, (message) => pureSignBytes(kp.seed, message));
}

test('player envelope parses tx headers and strictly encodes/decodes ACK hints', () => {
  const d = buildRoomChainSession({ roomId: 'tx-ack-envelope', peerIds: ['p0', 'p1', 'p2', 'p3'] });
  const kp0 = d.keyPairForPlayer(0);
  const kp1 = d.keyPairForPlayer(1);
  const commit = makeCommitTx(d, { epoch: 7, playerId: 0 });
  assert.equal(commit.length, TX_COMMIT_SIZE);
  assert.deepEqual(parsePlayerTxHeader(commit), {
    version: 1,
    type: 2,
    kind: 'commit',
    sessionIdHex: d.sessionIdHex,
    epoch: 7,
    playerId: 0,
  });
  const reveal = signTxReveal({
    version: PROTOCOL_VERSION,
    sessionId: d.sessionId,
    epoch: 9,
    playerId: 1,
    payload: new Uint8Array([1, 2, 3]),
    nonce: new Uint8Array(16).fill(2),
  }, (message) => pureSignBytes(kp1.seed, message));
  assert.deepEqual(parsePlayerTxHeader(reveal), {
    version: 1,
    type: 3,
    kind: 'reveal',
    sessionIdHex: d.sessionIdHex,
    epoch: 9,
    playerId: 1,
  });
  assert.equal(parsePlayerTxHeader(null), null);
  assert.equal(parsePlayerTxHeader(new Uint8Array([1, 2])), null);
  assert.equal(parsePlayerTxHeader(commit.slice(0, commit.length - 1)), null);
  assert.equal(parsePlayerTxHeader(reveal.slice(0, reveal.length - 1)), null);
  const badType = commit.slice();
  badType[1] = 9;
  assert.equal(parsePlayerTxHeader(badType), null);
  const badPlayer = commit.slice();
  badPlayer[22] = 2;
  assert.equal(parsePlayerTxHeader(badPlayer), null);

  const txHashHex = bytesToHex(blake3(commit));
  const fields = {
    sessionIdHex: d.sessionIdHex,
    epoch: 7,
    playerId: 0,
    kind: 'commit',
    txHashHex,
    minerId: 2,
  };
  const ack = encodePlayerTxAck(fields);
  assert.equal(hasPlayerTxAckEnvelope(ack), true);
  assert.ok(ack[PLAYER_TX_ACK_KEY]);
  assert.deepEqual(decodePlayerTxAckEnvelope(ack), { version: 1, ...fields });
  const inner = ack[PLAYER_TX_ACK_KEY];
  assert.equal(decodePlayerTxAckEnvelope(null), null);
  assert.equal(decodePlayerTxAckEnvelope({}), null);
  assert.equal(decodePlayerTxAckEnvelope({ [PLAYER_TX_ACK_KEY]: { ...inner, v: 2 } }), null);
  assert.equal(decodePlayerTxAckEnvelope({ [PLAYER_TX_ACK_KEY]: { ...inner, s: '00' } }), null);
  assert.equal(decodePlayerTxAckEnvelope({ [PLAYER_TX_ACK_KEY]: { ...inner, e: -1 } }), null);
  assert.equal(decodePlayerTxAckEnvelope({ [PLAYER_TX_ACK_KEY]: { ...inner, p: 2 } }), null);
  assert.equal(decodePlayerTxAckEnvelope({ [PLAYER_TX_ACK_KEY]: { ...inner, k: 'other' } }), null);
  assert.equal(decodePlayerTxAckEnvelope({ [PLAYER_TX_ACK_KEY]: { ...inner, h: 'zz' } }), null);
  assert.equal(decodePlayerTxAckEnvelope({ [PLAYER_TX_ACK_KEY]: { ...inner, m: 256 } }), null);
  assert.throws(() => encodePlayerTxAck({ ...fields, sessionIdHex: 'bad' }), /sessionIdHex/);
  assert.throws(() => encodePlayerTxAck({ ...fields, kind: 'other' }), /kind/);
  assert.throws(() => encodePlayerTxAck({ ...fields, txHashHex: 'bad' }), /txHashHex/);
  assert.throws(() => encodePlayerTxAck({ ...fields, minerId: -1 }), /minerId/);
  assert.equal(kp0.publicKeyHex, d.players[0].publicKeyHex);
});

test('RoomChainSession tracks ACKs, targets only unacknowledged peers and suppresses confirmed retries', () => {
  const d = buildRoomChainSession({
    roomId: 'tx-ack-unit', peerIds: ['p0', 'p1', 'p2', 'p3'], params: ROOM_DUEL_PARAMS,
  });
  const mesh = new FakeMesh('p0');
  assert.throws(() => new RoomChainSession({
    mesh,
    roomId: 'tx-ack-unit',
    localPeerId: 'p0',
    peers: ['p0', 'p1', 'p2', 'p3'],
    txAckMinPeers: 0,
  }), /txAckMinPeers/);
  const session = new RoomChainSession({
    mesh,
    roomId: 'tx-ack-unit',
    localPeerId: 'p0',
    peers: ['p0', 'p1', 'p2', 'p3'],
    autoStart: false,
    autoMatch: false,
    txAckMinPeers: 2,
    clock: () => 0,
  });
  try {
    assert.equal(session.start(0), true);
    const tx = makeCommitTx(d, { epoch: 0, playerId: 0 });
    const txHashHex = bytesToHex(blake3(tx));
    assert.equal(session._sendPlayerTx(tx), true);
    let st = session.stats().playerTx;
    assert.equal(st.broadcasts, 1);
    assert.equal(st.networkSends, 3);
    assert.equal(st.suppressed, 0);
    assert.equal(st.localAccepted, 1);
    assert.equal(st.confirmed, 0);
    assert.equal(st.injected, 1);
    assert.equal(mesh.sent.length, 3);
    assert.ok(mesh.sent.every((item) => item.data && item.data.__chainTx));

    assert.equal(session._sendPlayerTx(tx), true);
    st = session.stats().playerTx;
    assert.equal(st.broadcasts, 2);
    assert.equal(st.networkSends, 6);
    assert.equal(st.injected, 1, 'local miner injection is not repeated after acceptance');
    assert.equal(mesh.sent.length, 6);

    const ackFrom = (from, minerId, overrides = {}) => encodePlayerTxAck({
      sessionIdHex: d.sessionIdHex,
      epoch: 0,
      playerId: 0,
      kind: 'commit',
      txHashHex,
      minerId,
      ...overrides,
    });
    session._onMeshEnvelope('message', { from: 'p1', data: ackFrom('p1', 1) });
    st = session.stats().playerTx;
    assert.equal(st.acksReceived, 1);
    assert.equal(st.confirmed, 0, 'requires txAckMinPeers remote ACKs');
    assert.equal(session._isPlayerTxDelivered(tx), false);

    assert.equal(session._sendPlayerTx(tx), true);
    st = session.stats().playerTx;
    assert.equal(st.broadcasts, 3);
    assert.equal(st.networkSends, 8, 'retry skips the peer that already acknowledged');
    assert.equal(mesh.sent.slice(6).some((item) => item.to === 'p1'), false);
    assert.equal(mesh.sent.slice(6).some((item) => item.to === 'p2'), true);
    assert.equal(mesh.sent.slice(6).some((item) => item.to === 'p3'), true);

    session._onMeshEnvelope('message', { from: 'p1', data: ackFrom('p1', 1) });
    assert.equal(session.stats().playerTx.ackDuplicates, 1);
    session._onMeshEnvelope('message', { from: 'p2', data: ackFrom('p2', 1) });
    assert.equal(session.stats().playerTx.acksInvalid, 1, 'peer/miner id mismatch rejected');
    session._onMeshEnvelope('message', { from: 'p2', data: ackFrom('p2', 2, { sessionIdHex: '0'.repeat(32) }) });
    assert.equal(session.stats().playerTx.acksInvalid, 2, 'cross-session ACK rejected');
    session._onMeshEnvelope('message', { from: 'p2', data: ackFrom('p2', 2, { playerId: 1 }) });
    assert.equal(session.stats().playerTx.acksInvalid, 3, 'wrong player ACK rejected');
    session._onMeshEnvelope('message', { from: 'p2', data: ackFrom('p2', 2, { kind: 'reveal' }) });
    assert.equal(session.stats().playerTx.acksInvalid, 4, 'wrong kind ACK rejected');
    session._onMeshEnvelope('message', { from: 'p2', data: ackFrom('p2', 2, { txHashHex: 'f'.repeat(64) }) });
    assert.equal(session.stats().playerTx.acksIgnored, 1, 'unknown tx ACK ignored');
    session._onMeshEnvelope('message', { from: 'p9', data: ackFrom('p9', 2) });
    assert.equal(session.stats().playerTx.acksInvalid, 5, 'unknown sender rejected');
    session._onMeshEnvelope('message', { from: 'p0', data: ackFrom('p0', 0) });
    assert.equal(session.stats().playerTx.acksInvalid, 6, 'self ACK rejected');
    session._onMeshEnvelope('message', { from: 'p2', data: { __chainTxAck: { v: 1 } } });
    assert.equal(session.stats().playerTx.acksInvalid, 7, 'malformed ACK rejected');

    session._onMeshEnvelope('message', { from: 'p2', data: ackFrom('p2', 2) });
    st = session.stats().playerTx;
    assert.equal(st.acksReceived, 2);
    assert.equal(st.confirmed, 1);
    assert.equal(session._isPlayerTxDelivered(tx), true);
    assert.equal(session._sendPlayerTx(tx), true);
    st = session.stats().playerTx;
    assert.equal(st.suppressed, 1);
    assert.equal(st.broadcasts, 3);
    assert.equal(st.networkSends, 8);
  } finally {
    session.close();
  }
});

test('DuelMatchBridge stops retransmitting once txDelivered reports ACK confirmation', () => {
  const directParams = { ...ROOM_DUEL_PARAMS, commitReveal: false, turnBased: true };
  const d = buildRoomChainSession({
    roomId: 'tx-ack-bridge', peerIds: ['p0', 'p1', 'p2', 'p3'], params: directParams,
  });
  const sent = [];
  const fakeNode = {
    phase: PHASE.CommitWindow,
    phaseDeadline: 2000,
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
  let delivered = false;
  let throwNow = false;
  const bridge = new DuelMatchBridge({
    descriptor: d,
    localPeerId: 'p0',
    playerId: 0,
    node: fakeNode,
    sendTx: (bytes, meta) => { sent.push({ bytes: bytes.slice(), meta: { ...meta } }); },
    txDelivered: () => {
      if (throwNow) throw new Error('deliver boom');
      return delivered;
    },
  });
  assert.throws(() => new DuelMatchBridge({
    descriptor: d, localPeerId: 'p0', playerId: 0, node: fakeNode, sendTx() {}, txDelivered: 123,
  }), /txDelivered must be a function or null/);
  bridge.tick(0);
  assert.equal(sent.length, 1);
  bridge.tick(90);
  assert.equal(sent.length, 2);
  delivered = true;
  bridge.tick(180);
  bridge.tick(270);
  assert.equal(sent.length, 2, 'confirmed transaction is not retransmitted');
  let st = bridge.stats();
  assert.equal(st.txConfirmed, 1);
  assert.equal(st.txRetries, 1);
  delivered = false;
  throwNow = true;
  bridge.tick(360);
  assert.equal(sent.length, 3, 'txDelivered errors are isolated and fall back to retry schedule');
  st = bridge.stats();
  assert.equal(st.errors, 1);
  assert.match(st.lastError, /deliver boom/);
});

test('four RoomChainSession peers confirm player TXs with ACKs and target fewer retries in a live duel', async () => {
  const net = new LocalMeshNet();
  const peerIds = ['peer-0', 'peer-1', 'peer-2', 'peer-3'];
  const meshes = peerIds.map((peerId) => net.createMesh(peerId, 'peer-0'));
  const sessions = peerIds.map((peerId, i) => new RoomChainSession({
    mesh: meshes[i],
    roomId: 'tx-ack-live-room',
    localPeerId: peerId,
    peers: peerIds,
    autoTick: false,
    reliable: true,
    autoMatch: true,
    clock: () => net.now,
  }));
  try {
    const atLeastOneBlock = () => sessions.every((s) => s.runtime && s.runtime.node.chain.length >= 1);
    let steps = 0;
    while (!atLeastOneBlock() && steps < 180) {
      await pumpSessions(sessions, net, steps * 100);
      steps += 1;
    }
    assert.ok(steps < 180, `duel should reach epoch 0 before timeout (steps=${steps})`);
    assert.ok(atLeastOneBlock(), 'all four miners confirmed epoch 0');
    for (let i = 0; i < 4; i += 1) {
      const st = sessions[i].stats();
      assert.equal(st.playerTx.invalid, 0);
      assert.equal(st.playerTx.acksInvalid, 0);
      assert.equal(st.playerTx.ackSendFailures, 0);
      assert.ok(st.playerTx.acksSent > 0, `miner ${i} sent player TX ACKs`);
      assert.ok(st.playerTx.received > 0, `miner ${i} received player TX envelopes`);
      if (i < 2) {
        assert.ok(st.playerTx.acksReceived > 0, `player ${i} received ACK hints`);
        assert.ok(st.playerTx.confirmed > 0, `player ${i} confirmed TX phases`);
        assert.ok(st.match.txConfirmed > 0, `player ${i} bridge observed delivered phases`);
        assert.equal(st.match.txRetries, 0, `player ${i} skipped redundant retries after fast ACKs`);
      }
    }
  } finally {
    for (const session of sessions) session.close();
  }
});