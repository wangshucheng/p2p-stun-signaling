import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROOM_CHAIN_MINERS,
  RoomChainSession,
  createWorkerTicker,
  buildRoomChainSession,
  roomChainSettleKey,
  roomChainSeed,
} from '../src/chain/room-chain.js';
import { addressFromPrivateKey } from '../src/chain/secp256k1.js';
import { bytesToHex } from '../src/chain/bytes.js';
import {
  verifyFeeRecord,
  verifyGenesis,
} from '../src/chain/protocol.js';
import { verifyBytes as pureVerifyBytes } from '../src/chain/keys-pure.js';
import { DEFAULT_CHAIN_PARAMS } from '../src/chain/params.js';
import { BROWSER_CHAIN_FILES } from '../src/shared/browser-chain-files.js';
import { loadConfig } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
      if (guard > 20000) throw new Error('LocalMeshNet delivery guard exceeded');
    }
  }
}

async function pumpRoomChain(sessions, net, time) {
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

test('room chain descriptor is deterministic, sorted and verifies genesis + fee signatures', () => {
  const a = buildRoomChainSession({ roomId: 'room-1', peerIds: ['p3', 'p1', 'p2', 'p0'] });
  const b = buildRoomChainSession({ roomId: 'room-1', peerIds: ['p0', 'p1', 'p2', 'p3', 'p0'] });
  assert.equal(a.ready, true);
  assert.equal(a.devOnly, true);
  assert.equal(ROOM_CHAIN_MINERS, 4);
  assert.deepEqual(a.peerIds, ['p0', 'p1', 'p2', 'p3']);
  assert.deepEqual(a.minerPeers, ['p0', 'p1', 'p2', 'p3']);
  assert.equal(a.sessionIdHex, b.sessionIdHex);
  assert.equal(a.genesisHashHex, b.genesisHashHex);
  assert.deepEqual([...a.genesisBytes], [...b.genesisBytes]);
  assert.deepEqual(a.miners.map((m) => [m.id, m.peerId]), [[0, 'p0'], [1, 'p1'], [2, 'p2'], [3, 'p3']]);
  assert.equal(a.minerForPeer('p2'), 2);
  assert.equal(a.minerForPeer('missing'), -1);
  assert.deepEqual(a.playerPeers, ['p0', 'p1']);
  assert.equal(a.playerForPeer('p0'), 0);
  assert.equal(a.playerForPeer('p1'), 1);
  assert.equal(a.playerForPeer('p2'), -1);
  assert.equal(a.keyPairForPlayer(0).publicKeyHex, a.players[0].publicKeyHex);
  assert.equal(a.keyPairForPlayer(1).publicKeyHex, a.players[1].publicKeyHex);

  const check = verifyGenesis(a.genesis, pureVerifyBytes, 3);
  assert.equal(check.ok, true);
  assert.equal(check.valid, 4);
  assert.equal(a.genesis.players.length, 2);
  assert.equal(verifyFeeRecord(a.genesis.players[0].feeRecord, a.genesis.sessionId, 0, pureVerifyBytes), true);
  assert.equal(verifyFeeRecord(a.genesis.players[1].feeRecord, a.genesis.sessionId, 1, pureVerifyBytes), true);
  assert.equal(a.genesis.players[0].feeRecord.kind, 0);
  assert.equal(a.genesis.players[1].feeRecord.kind, 1);

  for (let id = 0; id < ROOM_CHAIN_MINERS; id += 1) {
    const kp = a.keyPairForMiner(id);
    assert.equal(kp.publicKeyHex, a.miners[id].publicKeyHex);
    assert.equal(kp.publicKeyHex, b.keyPairForMiner(id).publicKeyHex);
  }
  // secp256k1 settlement seats (EVM validators[valEpoch][id]): deterministic, per-room, per-seat
  const settleAddrs = [
    '0xaf7e1f7ee10995723cd149454cdd2f60b84de6d4',
    '0x8745d9778fecb7e92644d880b0ccd208284c9d0a',
    '0xfd507ae40f8af26f3cedfe9a9fd289973431d3f3',
    '0x2c76e8003487ae31ea86a3f844033490a9feb8fd',
  ];
  assert.deepEqual(a.miners.map((m) => m.settleAddress), settleAddrs);
  assert.deepEqual(b.miners.map((m) => m.settleAddress), settleAddrs);
  assert.equal(new Set(settleAddrs).size, 4);
  for (let id = 0; id < ROOM_CHAIN_MINERS; id += 1) {
    const sk = a.settleKeyForMiner(id);
    assert.equal(sk.privateKey.length, 32);
    assert.equal(sk.address, settleAddrs[id]);
    assert.equal(a.settleAddressForMiner(id), settleAddrs[id]);
    assert.equal(addressFromPrivateKey(sk.privateKeyHex), settleAddrs[id]);
    assert.equal('0x' + bytesToHex(sk.privateKey), sk.privateKeyHex);
    assert.equal(sk.privateKeyHex, roomChainSettleKey('room-1', id, `p${id}`));
    // separate domain from the Ed25519 miner seed and its public key
    assert.notEqual(sk.privateKeyHex, '0x' + bytesToHex(roomChainSeed('room-1', `miner:${id}:p${id}`)));
    assert.notEqual(sk.address, a.miners[id].publicKeyHex.slice(0, 42));
  }
  assert.throws(() => a.settleKeyForMiner(4), /miner id must be an integer/);
  assert.throws(() => a.settleAddressForMiner(-1), /miner id must be an integer/);
  assert.throws(() => roomChainSettleKey('room-1', 4), /miner id must be an integer/);
  assert.throws(() => a.keyPairForMiner(4), /miner id must be an integer/);
  assert.throws(() => a.keyPairForMiner(-1), /miner id must be an integer/);

  const otherRoom = buildRoomChainSession({ roomId: 'room-2', peerIds: ['p0', 'p1', 'p2', 'p3'] });
  assert.notEqual(otherRoom.sessionIdHex, a.sessionIdHex);
  assert.notEqual(otherRoom.genesisHashHex, a.genesisHashHex);
  assert.notEqual(otherRoom.miners[0].settleAddress, settleAddrs[0]);
  assert.notEqual(otherRoom.settleKeyForMiner(0).privateKeyHex, a.settleKeyForMiner(0).privateKeyHex);

  const five = buildRoomChainSession({ roomId: 'room-3', peerIds: ['p4', 'p3', 'p2', 'p1', 'p0'] });
  assert.equal(five.ready, true);
  assert.equal(five.miners.length, 4);
  assert.equal(five.minerForPeer('p4'), -1);

  const waiting = buildRoomChainSession({ roomId: 'room-1', peerIds: ['p1', 'p2', 'p3'] });
  assert.equal(waiting.ready, false);
  assert.equal(waiting.genesisBytes, null);
  assert.equal(waiting.genesis, null);
  assert.equal(waiting.minerForPeer('p1'), -1);
  assert.equal(waiting.playerForPeer('p1'), -1);
  assert.deepEqual(waiting.playerPeers, []);
  assert.throws(() => waiting.keyPairForMiner(0), /not ready/);
  assert.throws(() => waiting.keyPairForPlayer(0), /not ready/);
  assert.throws(() => waiting.settleKeyForMiner(0), /not ready/);
  assert.throws(() => waiting.settleAddressForMiner(0), /not ready/);
  assert.throws(() => buildRoomChainSession({ roomId: '', peerIds: [] }), /roomId must be/);
  assert.throws(() => buildRoomChainSession({ roomId: 'r', peerIds: 'p0' }), /peerIds must be an array/);
  assert.throws(() => buildRoomChainSession({ roomId: 'r', peerIds: [123] }), /peerIds entries/);
  assert.throws(
    () => buildRoomChainSession({ roomId: 'r', peerIds: ['p0', 'p1', 'p2', 'p3'], params: { ...DEFAULT_CHAIN_PARAMS, k: 0 } }),
    /invalid params: k must be integer/,
  );
});

test('RoomChainSession waits, activates, rebuilds on roster change, becomes observer and closes cleanly', () => {
  const mesh = new FakeMesh('p0');
  const updates = [];
  const session = new RoomChainSession({
    mesh,
    roomId: 'room-x',
    localPeerId: 'p0',
    peers: [{ peerId: 'p0' }, { peerId: 'p1' }, { peerId: 'p2' }],
    onUpdate: () => updates.push(session.state),
  });
  assert.equal(session.state, 'waiting');
  assert.equal(session.runtime, null);
  assert.match(session.summary(), /2\/4|3\/4/);
  assert.equal(updates.length, 0, 'constructor reconcile stays silent for UI assignment');

  let st = session.reconcile([{ peerId: 'p2' }, { peerId: 'p0' }, { peerId: 'p3' }, { peerId: 'p1' }]);
  assert.equal(st.state, 'active');
  assert.equal(st.localMinerId, 0);
  assert.equal(st.builds, 1);
  assert.equal(st.rebuilds, 0);
  assert.equal(st.runtimeCreates, 1);
  assert.equal(st.runtimeCloses, 0);
  assert.equal(st.runtime.started, true);
  assert.equal(st.runtime.timerActive, false);
  assert.equal(st.runtime.node.started, true);
  assert.match(st.sessionIdHex, /^[0-9a-f]{32}$/);
  assert.match(st.genesisHashHex, /^[0-9a-f]{64}$/);
  assert.equal(st.miners.length, 4);
  assert.equal(st.miners[0].local, true);
  assert.equal(st.miners[1].local, false);
  assert.match(st.miners[0].settleAddress, /^0x[0-9a-f]{40}$/);
  assert.notEqual(st.miners[0].settleAddress, st.miners[1].settleAddress);
  assert.equal(updates.at(-1), 'active');

  // A 5th peer after the top-4 roster keeps the existing runtime alive.
  st = session.reconcile(['p0', 'p1', 'p2', 'p3', 'p9']);
  assert.equal(st.state, 'active');
  assert.equal(st.builds, 1);
  assert.equal(st.runtimeCreates, 1);
  assert.equal(st.peerCount, 5);

  // A new peer that sorts into the top 4 changes the miner roster -> runtime rebuilt.
  st = session.reconcile(['p0', 'p1', 'p2', 'p3', 'a0']);
  assert.equal(st.state, 'active');
  assert.equal(st.localMinerId, 1);
  assert.equal(st.builds, 2);
  assert.equal(st.rebuilds, 1);
  assert.equal(st.runtimeCreates, 2);
  assert.equal(st.runtimeCloses, 1);
  assert.deepEqual(st.miners.map((m) => m.peerId), ['a0', 'p0', 'p1', 'p2']);
  assert.equal(st.miners[1].local, true);

  // Local peer falls out of top 4 -> observer, old runtime closed.
  st = session.reconcile(['a0', 'a1', 'a2', 'a3', 'p0']);
  assert.equal(st.state, 'observer');
  assert.equal(st.runtime, null);
  assert.equal(st.localMinerId, null);
  assert.equal(st.runtimeCloses, 2);
  assert.equal(st.builds, 3);
  assert.equal(st.rebuilds, 2);
  assert.match(session.summary(), /观察者/);

  // Dropping below 4 peers tears down the session state to waiting.
  st = session.reconcile(['p0', 'p1', 'p2']);
  assert.equal(st.state, 'waiting');
  assert.equal(st.ready, false);
  assert.equal(st.runtime, null);
  assert.equal(st.runtimeCreates, 2);
  assert.match(session.summary(), /3\/4/);

  assert.equal(session.close(), true);
  assert.equal(session.close(), false);
  assert.equal(session.state, 'closed');
  assert.match(session.summary(), /已停止/);
  assert.equal(session.reconcile(['p0', 'p1', 'p2', 'p3']).state, 'closed');
});

test('RoomChainSession isolates build/runtime errors and callback exceptions', () => {
  const mesh = new FakeMesh('p0');
  const badParams = new RoomChainSession({
    mesh,
    roomId: 'r-err',
    localPeerId: 'p0',
    peers: ['p0', 'p1', 'p2', 'p3'],
    params: { ...DEFAULT_CHAIN_PARAMS, k: 0 },
  });
  assert.equal(badParams.state, 'error');
  assert.equal(badParams.runtime, null);
  assert.equal(badParams.errors, 1);
  assert.match(badParams.lastError, /invalid params/);
  assert.match(badParams.summary(), /异常/);
  badParams.close();

  const badRuntime = new RoomChainSession({
    mesh,
    roomId: 'r-runtime',
    localPeerId: 'p0',
    peers: ['p0', 'p1', 'p2', 'p3'],
    runtimeOptions: { transportOptions: { chunkBytes: 0 } },
  });
  assert.equal(badRuntime.state, 'error');
  assert.equal(badRuntime.runtime, null);
  assert.equal(badRuntime.errors, 1);
  assert.equal(badRuntime.builds, 1);
  assert.match(badRuntime.lastError, /chunkBytes/);
  badRuntime.close();

  let callbacks = 0;
  let userEvents = 0;
  const throwing = new RoomChainSession({
    mesh,
    roomId: 'r-callback',
    localPeerId: 'p0',
    peers: ['p0', 'p1'],
    runtimeOptions: {
      onEvent: () => {
        userEvents += 1;
        throw new Error('user event boom');
      },
    },
    onUpdate: () => {
      callbacks += 1;
      throw new Error('ui boom');
    },
  });
  throwing.reconcile(['p0', 'p1', 'p2', 'p3']);
  assert.equal(throwing.state, 'active');
  assert.equal(callbacks, 1);
  assert.equal(throwing.callbackErrors, 1);
  throwing.runtime._handleTransportEvent('peer-up', { peerId: 1 });
  assert.equal(userEvents, 1);
  assert.equal(throwing.events, 1);
  assert.equal(throwing.callbackErrors, 3);
  assert.equal(throwing.lastEvent.type, 'peer-up');
  assert.equal(throwing.lastEvent.peerId, 1);
  throwing.close();

  assert.throws(
    () => new RoomChainSession({ mesh: {}, roomId: 'r', localPeerId: 'p0', peers: [] }),
    /mesh.sendTo is required/,
  );
  assert.throws(
    () => new RoomChainSession({ mesh, roomId: 'r', localPeerId: 'p0', peers: [123] }),
    /peerIds entries/,
  );
  assert.throws(
    () => new RoomChainSession({ mesh, roomId: 'r', localPeerId: 'p0', peers: [], tickIntervalMs: 0 }),
    /tickIntervalMs/,
  );
});

test('RoomChainSession supports autoStart=false, manual ticks and an optional autoTick timer', async () => {
  const mesh = new FakeMesh('p0');
  const manual = new RoomChainSession({
    mesh,
    roomId: 'r-manual',
    localPeerId: 'p0',
    peers: ['p0', 'p1', 'p2', 'p3'],
    autoStart: false,
    autoTick: false,
    clock: () => 1000,
  });
  assert.equal(manual.state, 'ready');
  assert.equal(manual.runtime.stats().started, false);
  assert.equal(manual.tick(1000), false);
  assert.equal(manual.start(1000), true);
  assert.equal(manual.start(1000), false);
  assert.equal(manual.state, 'active');
  assert.equal(manual.runtime.stats().started, true);
  assert.equal(manual.tick(1010), true);
  manual.close();
  assert.equal(manual.tick(1020), false);
  assert.throws(() => manual.start(1030), /closed/);

  const timed = new RoomChainSession({
    mesh,
    roomId: 'r-timer',
    localPeerId: 'p0',
    peers: ['p0', 'p1', 'p2', 'p3'],
    autoTick: true,
    tickIntervalMs: 5,
  });
  assert.equal(timed.state, 'active');
  const runtime = timed.runtime;
  assert.equal(timed.stats().runtime.timerActive, true);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.ok(runtime.stats().timerTicks > 0);
  assert.equal(timed.stats().autoTick, true);
  timed.close();
  assert.equal(runtime.stats().closed, true);
  assert.equal(runtime.stats().timerActive, false);
});

test('four RoomChainSession peers exchange real MinerRuntime heartbeats and reliable ACKs over PartyMesh envelopes', async () => {
  const net = new LocalMeshNet();
  const peerIds = ['peer-0', 'peer-1', 'peer-2', 'peer-3'];
  const meshes = peerIds.map((peerId) => net.createMesh(peerId, 'peer-0'));
  const sessions = peerIds.map((peerId, i) => new RoomChainSession({
    mesh: meshes[i],
    roomId: 'room-exchange',
    localPeerId: peerId,
    peers: peerIds,
    autoTick: false,
    reliable: true,
    clock: () => net.now,
  }));
  try {
    for (let i = 0; i < sessions.length; i += 1) {
      assert.equal(sessions[i].state, 'active');
      assert.equal(sessions[i].stats().localMinerId, i);
      assert.equal(sessions[i].stats().devOnly, true);
    }
    const sessionIds = new Set(sessions.map((s) => s.stats().sessionIdHex));
    const genesisHashes = new Set(sessions.map((s) => s.stats().genesisHashHex));
    assert.equal(sessionIds.size, 1);
    assert.equal(genesisHashes.size, 1);

    await pumpRoomChain(sessions, net, 0);
    await pumpRoomChain(sessions, net, 450);

    for (let i = 0; i < sessions.length; i += 1) {
      const st = sessions[i].stats();
      assert.equal(st.state, 'active');
      assert.equal(st.runtime.node.started, true);
      assert.equal(st.runtime.node.faults, 0);
      assert.equal(st.runtime.node.epoch, 0);
      assert.equal(st.runtime.node.chainLen, 0);
      assert.ok(st.runtime.transport.messagesSent > 0, 'sent heartbeat envelopes');
      assert.ok(st.runtime.transport.messagesReceived > 0, 'received verified heartbeats');
      assert.ok(st.runtime.transport.acksSent > 0, 'sent reliable ACKs');
      assert.ok(st.runtime.transport.acksReceived > 0, 'received reliable ACKs');
      assert.ok(st.runtime.transport.reliableAcked > 0, 'drained reliable pending entries');
      assert.equal(st.runtime.transport.reliableTimedOut, 0);
      const node = sessions[i].runtime.node;
      for (let j = 0; j < 4; j += 1) {
        if (j === i) continue;
        assert.equal(node.lastSeen.get(j), 450, `miner ${i} saw heartbeat from miner ${j}`);
      }
      assert.ok(meshes[i].sent.every((item) => item.data && typeof item.data === 'object'));
      assert.ok(st.runtime.node.phaseName);
      assert.match(sessions[i].summary(), new RegExp(`矿工 #${i}`));
    }

    // Dropping to 3 peers tears down all runtimes and returns every client to waiting.
    for (const session of sessions) {
      const st = session.reconcile(['peer-0', 'peer-1', 'peer-2']);
      assert.equal(st.state, 'waiting');
      assert.equal(st.runtime, null);
    }
  } finally {
    for (const session of sessions) session.close();
  }
});

test('signaling server serves only allowlisted /chain modules for the browser demo', async () => {
  const cfg = loadConfig({ env: {} });
  const isoStore = freshIsolatedStorageConfig('p2p-room-session-');
  cfg.identity = { ...cfg.identity, ...isoStore.identity };
  cfg.ladder = { ...cfg.ladder, ...isoStore.ladder };
  cfg.chainBank = { ...cfg.chainBank, ...isoStore.chainBank };
  cfg.server.host = '127.0.0.1';
  cfg.server.port = 0;
  const logger = { info() {}, warn() {}, error() {}, debug() {}, debugEnabled: false };
  const app = createApp(cfg, { logger, secret: 'unit-test-secret-0123456789' });
  const addr = await listen(app, { port: 0, host: '127.0.0.1' });
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const ok = await fetch(`${base}/chain/room-chain.js`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') || '', /javascript/);
    assert.match(await ok.text(), /class RoomChainSession/);
    const minerRuntime = await fetch(`${base}/chain/miner-runtime.js`);
    assert.equal(minerRuntime.status, 200);
    const hiddenKeys = await fetch(`${base}/chain/keys.js`);
    assert.equal(hiddenKeys.status, 404);
    const hiddenLedger = await fetch(`${base}/chain/ledger.js`);
    assert.equal(hiddenLedger.status, 404);
    const traversal = await fetch(`${base}/chain/..%2f..%2fserver.js`);
    assert.notEqual(traversal.status, 200);
  } finally {
    await app.close();
  }
});

test('page main flow and lobby/party UI wire the lazy RoomChainSession status', () => {
  const main = fs.readFileSync(path.join(ROOT, 'public/js/main.js'), 'utf8');
  assert.match(main, /import\('\/chain\/room-chain\.js'\)/);
  assert.match(main, /_startChainSession\(\)/);
  assert.match(main, /autoTick: true/);
  assert.match(main, /tickIntervalMs: 100/);
  assert.match(main, /reliable: true/);
  assert.match(main, /this\._startChainSession\(\);/);
  assert.match(main, /this\.chain\.reconcile\(l\.peers\)/);
  assert.match(main, /this\.chain\.close\(\)/);
  assert.match(main, /get\('chain'\) === '1'/);
  assert.match(main, /get\('duel'\) === '1'/);
  assert.match(main, /autoMatch: this\.duelMode/);
  assert.match(main, /__P2P_DUEL_MODE__/);

  const lobby = fs.readFileSync(path.join(ROOT, 'public/js/ui/lobby.js'), 'utf8');
  const party = fs.readFileSync(path.join(ROOT, 'public/js/ui/party.js'), 'utf8');
  const chainUi = fs.readFileSync(path.join(ROOT, 'public/js/ui/chain.js'), 'utf8');
  assert.match(lobby, /chainStatusEl\(\)/);
  assert.match(party, /chainStatusEl\(\)/);
  assert.match(party, /app\._renderChainStatus\(\)/);
  assert.match(chainUi, /chain\.stats\(\)/);
  assert.match(chainUi, /chain\.summary\(\)/);

  assert.ok(BROWSER_CHAIN_FILES.includes('room-chain.js'));
  assert.ok(BROWSER_CHAIN_FILES.includes('duel-match.js'));
  assert.ok(BROWSER_CHAIN_FILES.includes('player-envelope.js'));
  assert.ok(BROWSER_CHAIN_FILES.includes('cross-peer-input.js'));
  assert.ok(BROWSER_CHAIN_FILES.includes('secp256k1.js'));
  assert.ok(BROWSER_CHAIN_FILES.includes('evm-settlement.js'));
  assert.ok(BROWSER_CHAIN_FILES.includes('evm-tx.js'));
  assert.ok(!BROWSER_CHAIN_FILES.includes('evm-relayer.js'));
  assert.ok(BROWSER_CHAIN_FILES.includes('evm-descriptor.js'));
  assert.ok(BROWSER_CHAIN_FILES.includes('evm-browser-settlement.js'));
  for (const file of ['secp256k1.js', 'evm-settlement.js', 'evm-tx.js', 'evm-descriptor.js', 'evm-browser-settlement.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'chain', file), 'utf8');
    assert.doesNotMatch(src, /(?:from\s*|import\s*\(\s*)['"]node:/, `${file} must stay browser-safe (no node: imports)`);
  }
  assert.ok(!BROWSER_CHAIN_FILES.includes('keys.js'));
  assert.ok(!BROWSER_CHAIN_FILES.includes('ledger.js'));
  assert.ok(!BROWSER_CHAIN_FILES.includes('room-ledger.js'));
  assert.ok(!BROWSER_CHAIN_FILES.includes('simulation.js'));
  const buildSite = fs.readFileSync(path.join(ROOT, 'scripts/build-site.mjs'), 'utf8');
  assert.match(buildSite, /shared\|chain/);
});
class FakeTickerWorker {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.messages = [];
    this.terminated = false;
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
    FakeTickerWorker.instances.push(this);
  }
  postMessage(d) { this.messages.push(d); }
  terminate() { this.terminated = true; }
  emitTick() { if (this.onmessage) this.onmessage({ data: { type: 'tick' } }); }
}

test('createWorkerTicker uses Worker metronome, coalesces bursts and stops idempotently', () => {
  FakeTickerWorker.instances = [];
  const clock = { t: 1000 };
  let ticks = 0;
  const stop = createWorkerTicker(() => { ticks += 1; }, 100, {
    WorkerCtor: FakeTickerWorker,
    workerUrl: 'https://example.test/js/chain-ticker-worker.js',
    now: () => clock.t,
  });
  assert.equal(FakeTickerWorker.instances.length, 1);
  const w = FakeTickerWorker.instances[0];
  assert.deepEqual(w.messages[0], { type: 'start', intervalMs: 100 });

  clock.t = 1000; w.emitTick();
  assert.equal(ticks, 1);
  clock.t = 1010; w.emitTick(); w.emitTick(); // burst backlog after main-thread stall
  assert.equal(ticks, 1, 'burst messages closer than half interval are coalesced');
  clock.t = 1060; w.emitTick();
  assert.equal(ticks, 2);

  stop();
  stop();
  assert.equal(w.terminated, true);
  assert.equal(w.messages.filter((m) => m.type === 'stop').length, 1);
  clock.t = 2000; w.emitTick();
  assert.equal(ticks, 2, 'no tick delivered after stop');
});

test('createWorkerTicker falls back to interval on construction failure, runtime error or non-http URL', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (cond, label) => {
    const deadline = Date.now() + 2500;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('timeout waiting for ' + label);
      await sleep(15);
    }
  };

  // 1. constructor throws
  class ThrowingWorker { constructor() { throw new Error('blocked by CSP'); } }
  let ticks = 0;
  let stop = createWorkerTicker(() => { ticks += 1; }, 15, { WorkerCtor: ThrowingWorker, workerUrl: 'https://example.test/w.js' });
  await waitFor(() => ticks >= 2, 'construction failure interval ticks');
  stop();
  await sleep(30);
  const afterStop = ticks;
  await sleep(30);
  assert.equal(ticks, afterStop, 'fallback interval stopped cleanly');

  // 2. runtime onerror after start -> switches to fallback once
  FakeTickerWorker.instances = [];
  ticks = 0;
  let fallbacks = 0;
  stop = createWorkerTicker(() => { ticks += 1; }, 15, {
    WorkerCtor: FakeTickerWorker, workerUrl: 'https://example.test/w.js', onFallback: () => { fallbacks += 1; },
  });
  const w = FakeTickerWorker.instances[0];
  w.emitTick();
  assert.equal(ticks, 1);
  const savedOnError = w.onerror;
  savedOnError({ preventDefault() {} });
  savedOnError({ preventDefault() {} }); // duplicate error event must not spawn second interval
  assert.equal(w.terminated, true);
  assert.equal(fallbacks, 1);
  await waitFor(() => ticks >= 3, 'runtime error fallback interval ticks');
  stop();
  await sleep(30);
  const frozen = ticks;
  await sleep(30);
  assert.equal(ticks, frozen, 'single fallback interval cleaned on stop');

  // 3. non-http URL never constructs a worker
  FakeTickerWorker.instances = [];
  ticks = 0;
  stop = createWorkerTicker(() => { ticks += 1; }, 15, {
    WorkerCtor: FakeTickerWorker, workerUrl: new URL('file:///tmp/chain-ticker-worker.js'),
  });
  assert.equal(FakeTickerWorker.instances.length, 0);
  await waitFor(() => ticks >= 2, 'non-http URL interval ticks');
  stop();

  // 4. no Worker available at all (Node default)
  ticks = 0;
  stop = createWorkerTicker(() => { ticks += 1; }, 15, { WorkerCtor: null });
  await waitFor(() => ticks >= 2, 'no-Worker interval ticks');
  stop();
});

test('RoomChainSession defaults to workerTicker metronome and honors workerTicker:false / explicit tickerFactory', () => {
  assert.throws(() => new RoomChainSession({
    mesh: new FakeMesh('p0'), roomId: 'wt-room', localPeerId: 'p0', peers: [], workerTicker: 'yes',
  }), /workerTicker/);

  const peers = ['p0', 'p1', 'p2', 'p3'].map((peerId) => ({ peerId }));
  const def = new RoomChainSession({ mesh: new FakeMesh('p0'), roomId: 'wt-room', localPeerId: 'p0', peers, autoTick: true });
  assert.equal(typeof def.runtime.tickerFactory, 'function');
  assert.equal(def.runtime.stats().timerActive, true);
  const defRt = def.runtime;
  def.close();
  assert.equal(defRt.stats().timerActive, false);

  const off = new RoomChainSession({ mesh: new FakeMesh('p0'), roomId: 'wt-room', localPeerId: 'p0', peers, autoTick: true, workerTicker: false });
  assert.equal(off.runtime.tickerFactory, null);
  off.close();

  const custom = () => () => {};
  const customSession = new RoomChainSession({
    mesh: new FakeMesh('p0'), roomId: 'wt-room', localPeerId: 'p0', peers, autoTick: true,
    runtimeOptions: { tickerFactory: custom },
  });
  assert.equal(customSession.runtime.tickerFactory, custom);
  customSession.close();
});

test('createWorkerTicker resists custom clock backward jumps for tick coalescing', () => {
  FakeTickerWorker.instances = [];
  const clock = { t: 10000 };
  let ticks = 0;
  const stop = createWorkerTicker(() => { ticks += 1; }, 100, {
    WorkerCtor: FakeTickerWorker, workerUrl: 'https://example.test/w.js', now: () => clock.t,
  });
  const w = FakeTickerWorker.instances[0];
  w.emitTick();
  assert.equal(ticks, 1);
  clock.t = 5000; w.emitTick(); // clock jumps backward 5s: must NOT suppress ticks
  assert.equal(ticks, 2, 'backward clock jump still delivers tick and re-bases coalescer');
  clock.t = 5010; w.emitTick(); // forward burst 10ms after new base: still coalesced
  assert.equal(ticks, 2, 'forward burst after backward re-base is still coalesced');
  clock.t = 5060; w.emitTick();
  assert.equal(ticks, 3);
  stop();
});

test('createWorkerTicker default clock is monotonic (Date.now backward jump does not suppress ticks)', () => {
  FakeTickerWorker.instances = [];
  const origPerfNow = performance.now;
  const origDateNow = Date.now;
  let mono = 1000;
  try {
    performance.now = () => mono;
    Date.now = () => 5_000_000 - mono * 1000;
    let ticks = 0;
    const stop = createWorkerTicker(() => { ticks += 1; }, 100, {
      WorkerCtor: FakeTickerWorker, workerUrl: 'https://example.test/w.js',
    });
    const w = FakeTickerWorker.instances[0];
    w.emitTick(); // mono 1000, wall clock T0
    mono = 1100; // monotonic +100ms while Date.now jumped back by 100s
    w.emitTick();
    assert.equal(ticks, 2, 'default ticker clock follows monotonic performance.now, not wall-clock Date.now');
    stop();
  } finally {
    performance.now = origPerfNow;
    Date.now = origDateNow;
  }
});

test('createWorkerTicker silent-worker watchdog still falls back when clock jumps backward', async () => {
  FakeTickerWorker.instances = [];
  const clock = { t: 10000 };
  let fallbacks = 0;
  let lastReason = null;
  let ticks = 0;
  const stop = createWorkerTicker(() => { ticks += 1; }, 100, {
    WorkerCtor: FakeTickerWorker, workerUrl: 'https://example.test/w.js',
    now: () => clock.t, onFallback: (r) => { fallbacks += 1; lastReason = r; },
  });
  setTimeout(() => { clock.t = 5000; }, 40); // clock jumps backward before 1s silent watchdog fires
  const deadline = Date.now() + 2600;
  while (fallbacks === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  assert.equal(fallbacks, 1, 'silent-worker watchdog must not spin forever on backward clock');
  assert.equal(typeof lastReason, 'string');
  const t2 = Date.now() + 2000;
  while (ticks === 0 && Date.now() < t2) await new Promise((r) => setTimeout(r, 20));
  assert.ok(ticks >= 1, 'interval fallback ticks after watchdog fallback');
  stop();
});

test('createWorkerTicker reports sync worker construction failures via onFallback and worker accepts ms>=1', async () => {
  let calls = 0;
  const reasons = [];
  let ticks = 0;
  class ThrowingWorker { constructor() { throw new Error('CSP blocked'); } }
  const stop = createWorkerTicker(() => { ticks += 1; }, 20, {
    WorkerCtor: ThrowingWorker, workerUrl: 'https://example.test/w.js', onFallback: (r) => { calls += 1; reasons.push(r); },
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls, 1, 'constructor failure invokes onFallback exactly once via shared fallback path');
  assert.equal(typeof reasons[0], 'string');
  assert.ok(ticks >= 1);
  stop();

  // Direct unit check on public/js/chain-ticker-worker.js with stubbed worker globals.
  const prevSelf = globalThis.self;
  const prevSetInterval = globalThis.setInterval;
  const prevClearInterval = globalThis.clearInterval;
  let capturedMs = null;
  let tickFn = null;
  const posted = [];
  const fakeSelf = { onmessage: null, postMessage: (m) => posted.push(m), close() {} };
  try {
    globalThis.self = fakeSelf;
    globalThis.setInterval = (fn, ms) => { tickFn = fn; capturedMs = ms; return 777; };
    globalThis.clearInterval = () => {};
    await import('../public/js/chain-ticker-worker.js?unit-test=' + Date.now());
    fakeSelf.onmessage({ data: { type: 'start', intervalMs: 5 } });
    assert.equal(capturedMs, 5, 'worker script accepts intervalMs >= 1 (5ms not silently ignored)');
    tickFn();
    assert.deepEqual(posted, [{ type: 'tick' }]);
    capturedMs = null;
    fakeSelf.onmessage({ data: { type: 'start', intervalMs: 0 } });
    assert.equal(capturedMs, null, 'non-positive interval still rejected');
  } finally {
    if (prevSelf === undefined) delete globalThis.self; else globalThis.self = prevSelf;
    globalThis.setInterval = prevSetInterval;
    globalThis.clearInterval = prevClearInterval;
  }
});
