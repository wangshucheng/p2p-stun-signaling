import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import {
  RaftNode, MemoryRaftStorage, RaftError, RAFT_ROLES,
  defaultRaftPeerIds, seededRandom,
} from '../src/chain/raft.js';
import {
  RaftLedgerReplica, encodeValue, decodeValue, prepareWriteArgs, RaftError as LedgerRaftError,
} from '../src/chain/raft-ledger.js';
import { PostgresRaftStorage } from '../src/chain/raft-postgres.js';
import { createLedgerHttpServer } from '../src/chain/ledger-http.js';
import { bytesToHex } from '../src/chain/bytes.js';
import {
  PostgresClient, PostgresError, sqlQuote, sqlIdent, frame as pgFrame, buildStartupMessage,
} from '../src/chain/postgres.js';
import { fetchWithRetry } from './chain-helpers.mjs';

function timeoutPromise(promise, ms, label = 'operation') {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

async function immediate() { await new Promise((resolve) => setImmediate(resolve)); }

function createCluster({
  size = 3,
  createNode,
  electionTimeoutMs = 150,
  electionJitterMs = 100,
  heartbeatIntervalMs = 50,
} = {}) {
  const ids = defaultRaftPeerIds(size);
  const nodes = new Map();
  const storages = new Map();
  const queue = [];
  const down = new Set();
  let time = 0;
  let dropFn = () => false;

  const sendFor = (id) => (to, msg) => {
    if (dropFn(id, to)) return;
    queue.push({ from: id, to, msg });
  };

  const instantiate = (id, storage) => {
    const index = ids.indexOf(id);
    const node = createNode({
      id,
      peers: ids,
      storage,
      send: sendFor(id),
      clock: () => time,
      random: () => 0.1 * (index + 1),
      electionTimeoutMs,
      electionJitterMs,
      heartbeatIntervalMs,
    });
    nodes.set(id, node);
    return node;
  };

  for (const id of ids) {
    const storage = new MemoryRaftStorage();
    storages.set(id, storage);
    instantiate(id, storage);
  }

  const cluster = {
    ids,
    nodes,
    storages,
    queue,
    down,
    sendFor,
    get time() { return time; },
    set time(value) { time = value; },
    setDrop(fn) { dropFn = fn || (() => false); },
    markDown(id) { down.add(id); },
    replaceNode(id, node) { nodes.set(id, node); down.delete(id); },
    async initAll(now = 0) {
      time = now;
      await Promise.all(ids.map(async (id) => {
        if (!down.has(id)) await nodes.get(id).init(now);
      }));
    },
    async deliverAll(now = time) {
      let guard = 0;
      while (queue.length) {
        guard += 1;
        if (guard > 10000) throw new Error('cluster message loop exceeded');
        const m = queue.shift();
        if (down.has(m.from) || down.has(m.to)) continue;
        if (dropFn(m.from, m.to)) continue;
        const target = nodes.get(m.to);
        if (!target) continue;
        await target.handleMessage(m.from, m.msg, now);
      }
    },
    async settle(now = time, rounds = 4) {
      for (let i = 0; i < rounds; i += 1) {
        await immediate();
        await cluster.deliverAll(now);
      }
    },
    async tickAll(now, order = ids) {
      time = now;
      for (const id of order) {
        if (down.has(id)) continue;
        await nodes.get(id).tick(now);
        await cluster.deliverAll(now);
      }
    },
    async tickOne(id, now) {
      time = now;
      if (down.has(id)) return;
      await nodes.get(id).tick(now);
      await cluster.deliverAll(now);
    },
    async propose(id, command, now = time) {
      time = now;
      const node = nodes.get(id);
      let settled = false;
      let result;
      let error;
      const p = node.propose(command, now);
      p.then((v) => { settled = true; result = v; }, (e) => { settled = true; error = e; });
      for (let i = 0; i < 120 && !settled; i += 1) {
        await immediate();
        await cluster.deliverAll(now);
      }
      if (!settled) throw new Error('proposal did not settle');
      if (error) throw error;
      return result;
    },
    async run(fn, now = time) {
      time = now;
      let settled = false;
      let result;
      let error;
      const p = Promise.resolve().then(fn);
      p.then((v) => { settled = true; result = v; }, (e) => { settled = true; error = e; });
      for (let i = 0; i < 120 && !settled; i += 1) {
        await immediate();
        await cluster.deliverAll(now);
      }
      if (!settled) throw new Error('operation did not settle (no quorum/commit?)');
      if (error) throw error;
      return result;
    },
  };
  return cluster;
}

function createRaftCluster(apply = null) {
  const applied = new Map();
  const cluster = createCluster({
    createNode: (opts) => {
      const id = opts.id;
      if (!applied.has(id)) applied.set(id, []);
      return new RaftNode({
        ...opts,
        apply: async (entry) => {
          const result = apply ? await apply(entry, id) : { ok: true, index: entry.index, command: entry.command };
          applied.get(id).push(entry.command);
          return result;
        },
      });
    },
  });
  cluster.applied = applied;
  return cluster;
}

test('Raft 3-node election, replication, persisted restart and catch-up', async () => {
  const cluster = createRaftCluster();
  await cluster.initAll(0);
  await cluster.tickAll(160);

  const leader = cluster.nodes.get('raft-0');
  assert.equal(leader.role, RAFT_ROLES.LEADER);
  assert.equal(leader.leaderId, 'raft-0');
  assert.equal(leader.currentTerm, 1);
  assert.equal(leader.quorum, 2);
  for (const id of ['raft-1', 'raft-2']) {
    const node = cluster.nodes.get(id);
    assert.equal(node.role, RAFT_ROLES.FOLLOWER);
    assert.equal(node.leaderId, 'raft-0');
    assert.equal(node.currentTerm, 1);
    assert.equal(node.commitIndex, 1, 'noop committed on followers');
  }

  const r1 = await cluster.propose('raft-0', { op: 'set', key: 'a', value: 1 }, 170);
  assert.deepEqual(r1, { ok: true, index: 2, command: { op: 'set', key: 'a', value: 1 } });
  const r2 = await cluster.propose('raft-0', { op: 'set', key: 'b', value: { nested: [1, 2, 3] } }, 180);
  assert.equal(r2.index, 3);

  for (const id of cluster.ids) {
    const node = cluster.nodes.get(id);
    assert.equal(node.commitIndex, 3);
    assert.equal(node.lastApplied, 3);
    assert.equal(node.lastLogIndex, 3);
    assert.deepEqual(cluster.applied.get(id), [
      { op: 'set', key: 'a', value: 1 },
      { op: 'set', key: 'b', value: { nested: [1, 2, 3] } },
    ]);
    const persisted = await cluster.storages.get(id).load();
    assert.equal(persisted.currentTerm, 1);
    assert.equal(persisted.commitIndex, 3);
    assert.equal(persisted.log.length, 3);
    assert.equal(persisted.log[0].command.noop, true);
  }

  // Simulate follower crash/restart from durable storage: committed commands replay.
  const old = cluster.nodes.get('raft-2');
  await old.close();
  cluster.markDown('raft-2');
  const replay = [];
  const restarted = new RaftNode({
    id: 'raft-2',
    peers: cluster.ids,
    storage: cluster.storages.get('raft-2'),
    send: cluster.sendFor('raft-2'),
    apply: async (entry) => { replay.push(entry.command); return { replayed: entry.index }; },
    clock: () => cluster.time,
    random: () => 0.3,
    electionTimeoutMs: 150,
    electionJitterMs: 100,
    heartbeatIntervalMs: 50,
  });
  cluster.replaceNode('raft-2', restarted);
  await restarted.init(cluster.time);
  assert.deepEqual(replay, [
    { op: 'set', key: 'a', value: 1 },
    { op: 'set', key: 'b', value: { nested: [1, 2, 3] } },
  ]);
  assert.equal(restarted.commitIndex, 3);
  assert.equal(restarted.lastApplied, 3);
  assert.equal(restarted.role, RAFT_ROLES.FOLLOWER);

  // Leader appends a new entry; restarted follower catches up and commits.
  const r3 = await cluster.propose('raft-0', { op: 'set', key: 'c', value: 3 }, 190);
  assert.equal(r3.index, 4);
  assert.deepEqual(replay, [
    { op: 'set', key: 'a', value: 1 },
    { op: 'set', key: 'b', value: { nested: [1, 2, 3] } },
    { op: 'set', key: 'c', value: 3 },
  ]);
  assert.equal(restarted.commitIndex, 4);
  assert.equal(restarted.lastLogIndex, 4);

  // Closed node rejects tick/propose and ignores messages; old instance is unusable after close.
  await assert.rejects(() => old.tick(1000), (e) => e instanceof RaftError && e.code === 'CLOSED');
  await restarted.close();
  await assert.rejects(() => timeoutPromise(restarted.propose({ op: 'late' }, 300), 500), (e) => e instanceof RaftError && e.code === 'CLOSED');
});

test('Raft minority leader cannot commit; majority elects new leader; healed log is overwritten', async () => {
  const cluster = createRaftCluster();
  await cluster.initAll(0);
  await cluster.tickAll(160);
  const oldLeader = cluster.nodes.get('raft-0');
  assert.equal(oldLeader.role, RAFT_ROLES.LEADER);
  assert.equal(oldLeader.commitIndex, 1);

  // Isolate old leader from the two-node majority.
  cluster.setDrop((from, to) => (from === 'raft-0') !== (to === 'raft-0'));
  let minorityErr = null;
  const minorityPromise = oldLeader.propose({ op: 'set', value: 'minority' }, 170);
  minorityPromise.catch((e) => { minorityErr = e; });
  await cluster.settle(170, 4);
  assert.equal(oldLeader.commitIndex, 1, 'minority leader must not commit');
  assert.equal(oldLeader.lastLogIndex, 2);
  assert.equal(oldLeader.stats().pendingProposals, 1);
  assert.equal(minorityErr, null, 'minority proposal remains pending while isolated');

  // Majority side elects raft-1 in term 2 and commits a different entry at index 2/3.
  await cluster.tickAll(500, ['raft-1', 'raft-2']);
  const newLeader = cluster.nodes.get('raft-1');
  assert.equal(newLeader.role, RAFT_ROLES.LEADER);
  assert.equal(newLeader.currentTerm, 2);
  assert.equal(newLeader.leaderId, 'raft-1');
  assert.equal(cluster.nodes.get('raft-2').currentTerm, 2);
  assert.equal(oldLeader.currentTerm, 1, 'isolated old leader still believes term 1');

  const majorityResult = await cluster.propose('raft-1', { op: 'set', value: 'majority' }, 510);
  assert.equal(majorityResult.index, 3);
  assert.equal(newLeader.commitIndex, 3);
  assert.equal(cluster.nodes.get('raft-2').commitIndex, 3);
  assert.deepEqual(cluster.applied.get('raft-1'), [{ op: 'set', value: 'majority' }]);
  assert.deepEqual(cluster.applied.get('raft-2'), [{ op: 'set', value: 'majority' }]);
  assert.equal(oldLeader.commitIndex, 1);
  assert.equal(oldLeader.lastLogIndex, 2);
  assert.equal(oldLeader.log[1].term, 1);

  // Heal: new leader heartbeat (nextIndex initially 2) forces conflict truncation + catch-up.
  cluster.setDrop(null);
  await cluster.tickOne('raft-1', 600);
  await cluster.settle(600, 6);

  assert.equal(oldLeader.currentTerm, 2);
  assert.equal(oldLeader.role, RAFT_ROLES.FOLLOWER);
  assert.equal(oldLeader.leaderId, 'raft-1');
  assert.equal(oldLeader.commitIndex, 3);
  assert.equal(oldLeader.lastLogIndex, 3);
  await assert.rejects(timeoutPromise(minorityPromise, 500, 'minority reject'),
    (e) => e instanceof RaftError && e.code === 'LEADER_CHANGED');
  assert.ok(minorityErr instanceof RaftError && minorityErr.code === 'LEADER_CHANGED');
  assert.deepEqual(cluster.applied.get('raft-0'), [{ op: 'set', value: 'majority' }]);
  const logs = cluster.ids.map((id) => cluster.nodes.get(id).log.map((e) => ({ index: e.index, term: e.term, command: e.command })));
  assert.deepEqual(logs[0], logs[1]);
  assert.deepEqual(logs[0], logs[2]);
  assert.deepEqual(logs[0].map((e) => e.command.noop === true ? 'noop' : e.command.value), ['noop', 'noop', 'majority']);
});

test('Raft single-node cluster commits immediately and rejects invalid options', async () => {
  const applied = [];
  const node = new RaftNode({
    id: 'solo',
    peers: ['solo'],
    apply: async (entry) => { applied.push(entry.command); return entry.command; },
    send: null,
  });
  assert.throws(() => new RaftNode({ id: 'x', peers: ['x', 'x'] }), /unique|include|peers/);
  assert.throws(() => new RaftNode({ id: 'x', peers: ['a'] }), /include/);
  assert.throws(() => new RaftNode({ id: 'x', peers: ['x'], heartbeatIntervalMs: 200, electionTimeoutMs: 100 }), /heartbeatIntervalMs/);
  await node.init(0);
  await node.tick(1000);
  assert.equal(node.role, RAFT_ROLES.LEADER);
  assert.equal(node.commitIndex, 1);
  const result = await timeoutPromise(node.propose({ hello: 'solo' }, 170), 500, 'solo propose');
  assert.deepEqual(result, { hello: 'solo' });
  assert.deepEqual(applied, [{ hello: 'solo' }]);
  assert.equal(node.commitIndex, 2);
  await node.close();
});

test('codec and prepareWriteArgs make ledger commands JSON/Raft safe and time deterministic', () => {
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const input = {
    z: undefined,
    nested: { b: [1, 2n, bytes], a: 'x' },
    big: -12345678901234567890n,
  };
  const encoded = encodeValue(input);
  const jsonRound = JSON.parse(JSON.stringify(encoded));
  const decoded = decodeValue(jsonRound);
  assert.equal(decoded.z, undefined);
  assert.ok('z' in decoded);
  assert.equal(decoded.big, -12345678901234567890n);
  assert.deepEqual(decoded.nested.b[2], bytes);
  assert.equal(decoded.nested.a, 'x');
  assert.deepEqual(Object.keys(decoded), ['big', 'nested', 'z']);
  assert.throws(() => encodeValue(Number.NaN), /non-finite/);
  assert.throws(() => encodeValue(Number.POSITIVE_INFINITY), /non-finite/);
  assert.throws(() => encodeValue(() => {}), /function/i);
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(() => encodeValue(cyclic), /cyclic/);

  assert.deepEqual(prepareWriteArgs('requestSession', [{ hostPubkey: 'aa' }], 1234)[0],
    { hostPubkey: 'aa', nowMs: 1234 });
  assert.deepEqual(prepareWriteArgs('cancelSession', ['sid', { reason: 'x' }], 1234)[1],
    { reason: 'x', nowMs: 1234 });
  assert.deepEqual(prepareWriteArgs('activateSession', ['sid', { nowMs: 99 }], 1234)[1].nowMs, 99);
  assert.deepEqual(prepareWriteArgs('slash', ['aa', 1n, 'why'], 1234), ['aa', 1n, 'why']);
  assert.throws(() => prepareWriteArgs('cancelSession', ['sid', 5], 1234), /options must be an object/);
  assert.throws(() => prepareWriteArgs('nope', [], 1234), /unknown ledger method/);
});

function createLedgerCluster({ storageFactory = null, ledgerSeed = new Uint8Array(32).fill(7), forwardToLeader = null } = {}) {
  let cluster;
  cluster = createCluster({
    createNode: (opts) => new RaftLedgerReplica({
      ...opts,
      storage: storageFactory ? storageFactory(opts.id, opts.storage) : opts.storage,
      ledgerSeed,
      forwardToLeader: forwardToLeader ? (req) => forwardToLeader(opts.id, req, cluster) : null,
    }),
  });
  return cluster;
}

test('RaftLedgerReplica 3 replicas: deterministic writes, leader-only writes, failed apply, restart replay', async () => {
  const cluster = createLedgerCluster();
  await cluster.initAll(0);
  await cluster.tickAll(160);
  const leader = cluster.nodes.get('raft-0');
  assert.equal(leader.isLeader, true);
  const alice = new Uint8Array(32).fill(1);
  const bob = new Uint8Array(32).fill(2);

  const created = await cluster.run(() => leader.createAccount(alice, { balance: 1000n, staked: 0n }), 160);
  assert.equal(created.balance, 1000n);
  await cluster.run(() => leader.createAccount(bob, { balance: 500n }), 161);
  await cluster.run(() => leader.deposit(alice, 250n), 162);
  await cluster.run(() => leader.addStake(alice, 100n), 163);
  const slashed = await cluster.run(() => leader.slash(alice, 25n, 'referee call'), 164);
  assert.equal(slashed.balance, 1150n);
  assert.equal(slashed.staked, 75n);

  const rulesHash = new Uint8Array(32).fill(9);
  const requested = await cluster.run(() => leader.requestSession({
    hostPubkey: alice,
    rulesHash,
    rewardBudget: 100n,
    feeCreate: 10n,
    feeJoin: 5n,
  }), 200);
  const sid = requested.sessionIdHex;
  assert.match(sid, /^[0-9a-f]{32}$/);
  assert.equal(requested.createdAtMs, 200);
  assert.equal(requested.status, 'pending');

  // Follower writes are rejected locally without touching the log.
  const follower = cluster.nodes.get('raft-1');
  const followerLogBefore = follower.raft.lastLogIndex;
  await assert.rejects(() => follower.deposit(bob, 1n),
    (e) => e instanceof LedgerRaftError && e.code === 'NOT_LEADER' && e.leaderId === 'raft-0');
  assert.equal(follower.raft.lastLogIndex, followerLogBefore);

  // A validation failure is committed as a log slot and fails deterministically on all replicas.
  const seqBefore = leader.seq;
  await assert.rejects(() => cluster.run(() => leader.slash(alice, 999999n, 'too much'), 210),
    (e) => e.code === 'INSUFFICIENT_STAKE' && /slash exceeds/.test(e.message));
  assert.equal(leader.seq, seqBefore, 'failed ledger validation does not advance ledger state');
  assert.equal(leader.getAccount(alice).staked, 75n);
  for (const node of cluster.nodes.values()) {
    assert.ok(node.stats().raft.lastApplyError, 'apply error recorded on every replica');
    assert.match(node.stats().raft.lastApplyError.message, /slash exceeds/);
  }

  // Subsequent commands still apply cleanly on every replica.
  const afterFailure = await cluster.run(() => leader.deposit(bob, 10n), 220);
  assert.equal(afterFailure.balance, 510n);

  // Expire the pending session deterministically at an injected timestamp.
  const expired = await cluster.run(() => leader.expireSessions({ pendingTtlMs: 500 }), 800);
  assert.equal(expired.count, 1);
  assert.equal(expired.expired[0].sessionIdHex, sid);
  assert.equal(expired.expired[0].reason, 'expired_pending');

  const stats = cluster.ids.map((id) => {
    const node = cluster.nodes.get(id);
    return {
      seq: node.seq,
      stats: { ...node.ledger.stats(), raft: undefined, role: undefined, term: undefined, leaderId: undefined, logLength: undefined, commitIndex: undefined, lastApplied: undefined, lastApplyError: undefined },
      alice: node.getAccount(alice),
      bob: node.getAccount(bob),
      session: node.getSession(sid),
      commitIndex: node.raft.commitIndex,
      lastLogIndex: node.raft.lastLogIndex,
    };
  });
  for (let i = 1; i < stats.length; i += 1) {
    assert.equal(stats[i].seq, stats[0].seq);
    assert.deepEqual(stats[i].alice, stats[0].alice);
    assert.deepEqual(stats[i].bob, stats[0].bob);
    assert.deepEqual(stats[i].session, stats[0].session);
    assert.equal(stats[i].commitIndex, stats[0].commitIndex);
    assert.equal(stats[i].lastLogIndex, stats[0].lastLogIndex);
  }
  assert.equal(leader.getSession(sid).status, 'cancelled');
  assert.equal(leader.getAccount(alice).balance, 1150n, 'pending cancel refunds nothing except no debits happened');

  // Restart raft-2 from its storage (no WAL) and replay committed commands to the same state.
  const old = cluster.nodes.get('raft-2');
  const persisted = await cluster.storages.get('raft-2').load();
  await old.close();
  cluster.markDown('raft-2');
  const restarted = new RaftLedgerReplica({
    id: 'raft-2',
    peers: cluster.ids,
    storage: cluster.storages.get('raft-2'),
    send: cluster.sendFor('raft-2'),
    ledgerSeed: new Uint8Array(32).fill(7),
    clock: () => cluster.time,
    random: () => 0.3,
    electionTimeoutMs: 150,
    electionJitterMs: 100,
    heartbeatIntervalMs: 50,
  });
  cluster.replaceNode('raft-2', restarted);
  await restarted.init(cluster.time);
  assert.equal(restarted.seq, leader.seq);
  assert.deepEqual(restarted.getAccount(alice), leader.getAccount(alice));
  assert.deepEqual(restarted.getAccount(bob), leader.getAccount(bob));
  assert.deepEqual(restarted.getSession(sid), leader.getSession(sid));
  assert.equal(restarted.raft.commitIndex, leader.raft.commitIndex);
  assert.equal(restarted.raft.lastLogIndex, persisted.log.length);
  assert.equal(restarted.raft.role, RAFT_ROLES.FOLLOWER);
});

class GatedStorage {
  constructor(base = new MemoryRaftStorage()) {
    this.base = base;
    this.gate = null;
    this.failMeta = false;
    this.savedMeta = [];
  }

  async load() { return this.base.load(); }

  async saveMeta(meta) {
    this.savedMeta.push({ ...meta });
    if (this.failMeta) throw new Error('disk full');
    if (this.gate) await this.gate;
    await this.base.saveMeta(meta);
  }

  async appendEntries(entries) { return this.base.appendEntries(entries); }

  async truncateFrom(index) { return this.base.truncateFrom(index); }
}

test('Raft persists term/vote before acknowledging RPCs and aborts election on storage failure', async () => {
  const storage = new GatedStorage();
  let releaseGate;
  storage.gate = new Promise((resolve) => { releaseGate = resolve; });
  const sent = [];
  const node = new RaftNode({
    id: 'f',
    peers: ['f', 'c1', 'c2'],
    storage,
    send: (to, msg) => { sent.push({ to, msg }); },
    random: () => 0.2,
  });
  await node.init(0);

  const pending = node.handleMessage('c1', {
    type: 'request_vote', term: 1, candidateId: 'c1', lastLogIndex: 0, lastLogTerm: 0,
  }, 100);
  await immediate();
  assert.equal(storage.savedMeta.length, 1);
  assert.deepEqual(storage.savedMeta[0], { currentTerm: 1, votedFor: null, commitIndex: 0 });
  assert.equal(sent.length, 0, 'no vote response before durable saveMeta resolves');
  assert.equal((await storage.base.load()).currentTerm, 0, 'base storage not updated while gated');

  releaseGate();
  await timeoutPromise(pending, 500, 'vote persist');
  assert.equal(storage.savedMeta.length, 2);
  assert.deepEqual(storage.savedMeta[1], { currentTerm: 1, votedFor: 'c1', commitIndex: 0 });
  assert.deepEqual(sent, [{ to: 'c1', msg: { type: 'request_vote_resp', term: 1, voteGranted: true } }]);
  const saved = await storage.base.load();
  assert.equal(saved.currentTerm, 1);
  assert.equal(saved.votedFor, 'c1');

  // Rejecting a spoofed candidateId or non-peer sender sends nothing and changes nothing.
  await node.handleMessage('c2', { type: 'request_vote', term: 2, candidateId: 'c1' }, 110);
  await node.handleMessage('outsider', { type: 'request_vote', term: 3, candidateId: 'outsider' }, 110);
  assert.equal(node.currentTerm, 1);
  assert.equal(sent.length, 1);

  // Storage failure during election must abort before term/vote/send is observed.
  const failStorage = new GatedStorage();
  failStorage.failMeta = true;
  const sent2 = [];
  const failing = new RaftNode({
    id: 'f',
    peers: ['f', 'c1', 'c2'],
    storage: failStorage,
    send: (to, msg) => { sent2.push({ to, msg }); },
    random: () => 0.2,
  });
  await failing.init(0);
  await assert.rejects(() => failing.tick(200), /disk full/);
  assert.equal(failing.role, RAFT_ROLES.FOLLOWER);
  assert.equal(failing.currentTerm, 0);
  assert.equal(failing.electionsStarted, 0);
  assert.equal(failing.stats().pendingProposals, 0);
  assert.equal(sent2.length, 0);
  assert.equal((await failStorage.base.load()).currentTerm, 0);

  // A failed request_vote meta save does not grant a vote.
  await assert.rejects(() => failing.handleMessage('c1', {
    type: 'request_vote', term: 1, candidateId: 'c1', lastLogIndex: 0, lastLogTerm: 0,
  }, 210), /disk full/);
  assert.equal(failing.votedFor, null);
  assert.equal(sent2.length, 0);

  failStorage.failMeta = false;
  await failing.tick(220);
  assert.equal(failing.role, RAFT_ROLES.CANDIDATE);
  assert.equal(failing.currentTerm, 1);
  assert.equal(sent2.length, 2);
  assert.ok(sent2.every((m) => m.msg.type === 'request_vote' && m.msg.term === 1 && m.msg.candidateId === 'f'));
});

// ---------------------------------------------------------------------------
// PostgreSQL wire client fake server
// ---------------------------------------------------------------------------

function pgI32(n) {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n, 0);
  return b;
}

function pgCstr(s) { return Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]); }

function pgErrorResponse(message, code = 'XX000', severity = 'ERROR') {
  return pgFrame('E', Buffer.concat([
    Buffer.from('S'), pgCstr(severity),
    Buffer.from('C'), pgCstr(code),
    Buffer.from('M'), pgCstr(message),
    Buffer.from([0]),
  ]));
}

function pgRowDescription(names) {
  const parts = [Buffer.alloc(2)];
  parts[0].writeInt16BE(names.length, 0);
  for (const name of names) {
    const meta = Buffer.alloc(18);
    meta.writeInt32BE(0, 0);
    meta.writeInt16BE(0, 4);
    meta.writeInt32BE(25, 6);
    meta.writeInt16BE(-1, 10);
    meta.writeInt32BE(-1, 12);
    meta.writeInt16BE(0, 16);
    parts.push(pgCstr(name), meta);
  }
  return pgFrame('T', Buffer.concat(parts));
}

function pgDataRow(values) {
  const parts = [Buffer.alloc(2)];
  parts[0].writeInt16BE(values.length, 0);
  for (const value of values) {
    if (value === null || value === undefined) parts.push(pgI32(-1));
    else {
      const b = Buffer.from(String(value), 'utf8');
      parts.push(pgI32(b.length), b);
    }
  }
  return pgFrame('D', Buffer.concat(parts));
}

class FakePgWireServer {
  constructor({ mode = 'trust', password = 'secret' } = {}) {
    this.mode = mode;
    this.password = password;
    this.sockets = new Set();
    this.connections = 0;
    this.queries = [];
    this.authFailures = 0;
    this.server = net.createServer((socket) => this._handleSocket(socket));
  }

  async listen() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this.port;
  }

  async close() {
    for (const s of this.sockets) s.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }

  _handleSocket(socket) {
    this.connections += 1;
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    const state = {
      phase: 'startup',
      buffer: Buffer.alloc(0),
      startup: null,
      scram: null,
      passwordExpected: null,
    };
    socket.on('data', (chunk) => {
      state.buffer = state.buffer.length ? Buffer.concat([state.buffer, chunk]) : chunk;
      this._pump(socket, state);
    });
  }

  _pump(socket, state) {
    for (;;) {
      if (state.phase === 'startup') {
        if (state.buffer.length < 4) return;
        const len = state.buffer.readInt32BE(0);
        if (state.buffer.length < len) return;
        const packet = state.buffer.subarray(0, len);
        state.buffer = state.buffer.subarray(len);
        if (packet.length >= 8 && packet.readInt32BE(4) === 80877103) {
          // SSLRequest: this fake server refuses TLS with a single 'N' byte.
          socket.write(Buffer.from('N'));
          continue;
        }
        const params = {};
        let off = 8;
        while (off < packet.length && packet[off] !== 0) {
          const kEnd = packet.indexOf(0, off);
          const key = packet.subarray(off, kEnd).toString('utf8');
          const vStart = kEnd + 1;
          const vEnd = packet.indexOf(0, vStart);
          const value = packet.subarray(vStart, vEnd).toString('utf8');
          params[key] = value;
          off = vEnd + 1;
        }
        state.startup = params;
        this._onStartup(socket, state);
        continue;
      }
      if (state.buffer.length < 5) return;
      const type = String.fromCharCode(state.buffer[0]);
      const len = state.buffer.readInt32BE(1);
      if (len < 4) { socket.destroy(); return; }
      const total = 1 + len;
      if (state.buffer.length < total) return;
      const payload = state.buffer.subarray(5, total);
      state.buffer = state.buffer.subarray(total);
      this._onMessage(socket, state, type, payload);
    }
  }

  _onStartup(socket, state) {
    if (this.mode === 'trust') {
      this._sendReady(socket);
      state.phase = 'query';
      return;
    }
    if (this.mode === 'cleartext') {
      socket.write(pgFrame('R', pgI32(3)));
      state.passwordExpected = this.password;
      state.phase = 'password';
      return;
    }
    if (this.mode === 'md5') {
      const salt = Buffer.from([1, 2, 3, 4]);
      socket.write(pgFrame('R', Buffer.concat([pgI32(5), salt])));
      const inner = crypto.createHash('md5').update(this.password + (state.startup.user || '')).digest('hex');
      const outer = 'md5' + crypto.createHash('md5').update(Buffer.concat([Buffer.from(inner, 'utf8'), salt])).digest('hex');
      state.passwordExpected = outer;
      state.phase = 'password';
      return;
    }
    if (this.mode === 'scram') {
      socket.write(pgFrame('R', Buffer.concat([pgI32(10), pgCstr('SCRAM-SHA-256'), Buffer.from([0])])));
      state.phase = 'saslInitial';
      return;
    }
    throw new Error(`unknown fake pg mode ${this.mode}`);
  }

  _sendReady(socket) {
    socket.write(pgFrame('R', pgI32(0)));
    socket.write(pgFrame('S', Buffer.concat([pgCstr('client_encoding'), pgCstr('UTF8')])));
    const k = Buffer.alloc(8);
    k.writeInt32BE(4242, 0);
    k.writeInt32BE(777, 4);
    socket.write(pgFrame('K', k));
    socket.write(pgFrame('Z', Buffer.from([0x49])));
  }

  _failAuth(socket, state) {
    this.authFailures += 1;
    socket.write(pgErrorResponse('password authentication failed', '28P01', 'FATAL'));
    socket.end();
  }

  _onMessage(socket, state, type, payload) {
    if (state.phase === 'password') {
      assert.equal(type, 'p');
      const received = payload.subarray(0, payload.length - 1).toString('utf8');
      if (received !== state.passwordExpected) { this._failAuth(socket, state); return; }
      this._sendReady(socket);
      state.phase = 'query';
      return;
    }
    if (state.phase === 'saslInitial') {
      assert.equal(type, 'p');
      const mechEnd = payload.indexOf(0);
      const mech = payload.subarray(0, mechEnd).toString('utf8');
      const len = payload.readInt32BE(mechEnd + 1);
      const clientFirst = payload.subarray(mechEnd + 5, mechEnd + 5 + len).toString('utf8');
      if (mech !== 'SCRAM-SHA-256' || !clientFirst.startsWith('n,,')) { this._failAuth(socket, state); return; }
      const clientFirstBare = clientFirst.slice(3);
      const nonceMatch = /(?:^|,)r=([^,]+)/.exec(clientFirstBare);
      const clientNonce = nonceMatch ? nonceMatch[1] : '';
      const salt = crypto.randomBytes(16);
      const serverNonce = `${clientNonce}srvnonce`;
      const serverFirst = `r=${serverNonce},s=${salt.toString('base64')},i=4096`;
      state.scram = { clientFirstBare, serverFirst, salt, nonce: serverNonce };
      socket.write(pgFrame('R', Buffer.concat([pgI32(11), Buffer.from(serverFirst, 'utf8')])));
      state.phase = 'saslFinal';
      return;
    }
    if (state.phase === 'saslFinal') {
      assert.equal(type, 'p');
      const clientFinal = payload.toString('utf8');
      const proofSep = clientFinal.lastIndexOf(',p=');
      const withoutProof = clientFinal.slice(0, proofSep);
      const proof = clientFinal.slice(proofSep + 3);
      const { clientFirstBare, serverFirst, salt } = state.scram;
      const salted = crypto.pbkdf2Sync(this.password, salt, 4096, 32, 'sha256');
      const clientKey = crypto.createHmac('sha256', salted).update('Client Key').digest();
      const storedKey = crypto.createHash('sha256').update(clientKey).digest();
      const authMessage = `${clientFirstBare},${serverFirst},${withoutProof}`;
      const clientSig = crypto.createHmac('sha256', storedKey).update(authMessage).digest();
      const expectedProof = Buffer.alloc(clientKey.length);
      for (let i = 0; i < clientKey.length; i += 1) expectedProof[i] = clientKey[i] ^ clientSig[i];
      if (proof !== expectedProof.toString('base64')) { this._failAuth(socket, state); return; }
      const serverKey = crypto.createHmac('sha256', salted).update('Server Key').digest();
      const serverSig = crypto.createHmac('sha256', serverKey).update(authMessage).digest();
      socket.write(pgFrame('R', Buffer.concat([pgI32(12), Buffer.from(`v=${serverSig.toString('base64')}`, 'utf8')])));
      this._sendReady(socket);
      state.phase = 'query';
      return;
    }
    if (state.phase !== 'query') return;
    if (type === 'Q') {
      const end = payload.indexOf(0);
      const sql = payload.subarray(0, end >= 0 ? end : payload.length).toString('utf8');
      this.queries.push(sql);
      this._handleQuery(socket, sql);
      return;
    }
    if (type === 'X') {
      socket.end();
    }
  }

  _handleQuery(socket, sql) {
    if (sql.includes('SLOW_QUERY')) {
      const timer = setTimeout(() => {
        if (!socket.destroyed) {
          socket.write(pgRowDescription(['slow']));
          socket.write(pgDataRow(['done']));
          socket.write(pgFrame('C', pgCstr('SELECT 1')));
          socket.write(pgFrame('Z', Buffer.from([0x49])));
        }
      }, 250);
      if (typeof timer.unref === 'function') timer.unref();
      return;
    }
    if (sql.includes('ERROR_QUERY')) {
      socket.write(pgErrorResponse('relation "missing" does not exist', '42P01'));
      socket.write(pgFrame('Z', Buffer.from([0x49])));
      return;
    }
    if (sql.includes('EMPTY_QUERY')) {
      socket.write(pgRowDescription(['id']));
      socket.write(pgFrame('C', pgCstr('SELECT 0')));
      socket.write(pgFrame('Z', Buffer.from([0x49])));
      return;
    }
    if (sql.trim().toUpperCase().startsWith('SELECT')) {
      socket.write(pgRowDescription(['?column?']));
      socket.write(pgDataRow(['1']));
      socket.write(pgFrame('C', pgCstr('SELECT 1')));
      socket.write(pgFrame('Z', Buffer.from([0x49])));
      return;
    }
    socket.write(pgFrame('C', pgCstr('OK')));
    socket.write(pgFrame('Z', Buffer.from([0x49])));
  }
}

test('Postgres wire client: cleartext auth, simple query rows/errors, reconnect after timeout', async () => {
  const server = new FakePgWireServer({ mode: 'cleartext', password: 'secret' });
  const port = await server.listen();
  const client = new PostgresClient({ host: '127.0.0.1', port, user: 'alice', password: 'secret', database: 'appdb', queryTimeoutMs: 1000 });
  try {
    await client.connect();
    assert.equal(client.connected, true);
    assert.equal(client.serverParams.client_encoding, 'UTF8');
    assert.equal(client.backendPid, 4242);
    assert.equal(client.backendSecret, 777);
    const res = await client.query('SELECT 1');
    assert.deepEqual(res.rows, [{ '?column?': '1' }]);
    assert.equal(res.rowCount, 1);
    assert.equal(res.command, 'SELECT');
    assert.equal(res.tag, 'SELECT 1');

    const empty = await client.query('SELECT id FROM EMPTY_QUERY');
    assert.deepEqual(empty.rows, []);
    assert.equal(empty.rowCount, 0);

    await assert.rejects(() => client.query('SELECT * FROM ERROR_QUERY'),
      (e) => e instanceof PostgresError && e.code === '42P01' && /does not exist/.test(e.message));
    const again = await client.query('SELECT 1');
    assert.equal(again.rows[0]['?column?'], '1');
    assert.equal(client.connected, true);

    // Query timeout drops the connection and the next query reconnects cleanly.
    const slowClient = new PostgresClient({ host: '127.0.0.1', port, user: 'bob', password: 'secret', queryTimeoutMs: 60 });
    await slowClient.connect();
    await assert.rejects(() => slowClient.query('SELECT SLOW_QUERY'),
      (e) => e instanceof PostgresError && e.code === 'POSTGRES_TIMEOUT');
    assert.equal(slowClient.connected, false);
    const recovered = await slowClient.query('SELECT 1');
    assert.equal(recovered.rows[0]['?column?'], '1');
    assert.equal(server.connections, 3);
    await slowClient.end();

    await client.end();
    assert.equal(client.connected, false);
  } finally {
    client.destroy();
    await server.close();
  }
});

test('Postgres wire client: md5, SCRAM-SHA-256, wrong passwords, SSL refusal and input validation', async () => {
  for (const mode of ['md5', 'scram']) {
    const server = new FakePgWireServer({ mode, password: 's3cr3t' });
    const port = await server.listen();
    const client = new PostgresClient({ host: '127.0.0.1', port, user: 'alice', password: 's3cr3t' });
    try {
      await client.connect();
      const res = await client.query('SELECT 1');
      assert.deepEqual(res.rows, [{ '?column?': '1' }], `${mode} query works`);
      assert.equal(server.authFailures, 0);
      await client.end();

      const bad = new PostgresClient({ host: '127.0.0.1', port, user: 'alice', password: 'wrong' });
      await assert.rejects(() => bad.connect(), (e) => e instanceof PostgresError && e.code === '28P01');
      assert.equal(server.authFailures, 1);
      bad.destroy();
    } finally {
      client.destroy();
      await server.close();
    }
  }

  // SSL is optional: fake server answers SSLRequest with 'N' and the client surfaces refusal.
  const server = new FakePgWireServer({ mode: 'trust' });
  const port = await server.listen();
  const sslClient = new PostgresClient({ host: '127.0.0.1', port, user: 'alice', ssl: true });
  try {
    await assert.rejects(() => sslClient.connect(), /refused SSL/);
    sslClient.destroy();
  } finally {
    await server.close();
  }

  assert.equal(sqlQuote("O'Reilly"), "'O''Reilly'");
  assert.equal(sqlQuote(null), 'NULL');
  assert.equal(sqlQuote(true), 'TRUE');
  assert.equal(sqlQuote(42n), '42');
  assert.throws(() => sqlQuote('a\0b'), /NUL/);
  assert.throws(() => sqlQuote(Number.NaN), /non-finite/);
  assert.throws(() => sqlQuote({}), /unsupported SQL literal/);
  assert.equal(sqlIdent('pummel_raft_log'), '"pummel_raft_log"');
  assert.throws(() => sqlIdent('bad-name'), /invalid SQL identifier/);
  assert.throws(() => sqlIdent('1bad'), /invalid SQL identifier/);
  assert.throws(() => new PostgresClient({ port: 0 }), /port/);
  assert.throws(() => new PostgresClient({ user: '' }), /user/);
  assert.throws(() => new PostgresClient({ ssl: 'yes' }), /ssl/);
  assert.throws(() => new PostgresClient({ connectTimeoutMs: 0 }), /connectTimeoutMs/);
  await assert.rejects(async () => new PostgresClient({ host: '127.0.0.1', port }).query('   '), /non-empty string/);
  // Startup message framing sanity: length prefix + protocol 3.0 + key/value NUL pairs.
  const startup = buildStartupMessage({ user: 'alice', database: 'db' });
  assert.equal(startup.readInt32BE(0), startup.length);
  assert.equal(startup.readInt32BE(4), 196608);
  assert.equal(startup.subarray(8).toString('utf8'), 'user\0alice\0database\0db\0\0');
});

// ---------------------------------------------------------------------------
// Fake SQL client for PostgresRaftStorage
// ---------------------------------------------------------------------------

function sqlReadQuoted(sql, start) {
  if (sql[start] !== "'") throw new Error(`expected quote at ${start} in ${sql}`);
  let out = '';
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "'") {
      if (sql[i + 1] === "'") { out += "'"; i += 2; continue; }
      return { value: out, next: i + 1 };
    }
    out += sql[i];
    i += 1;
  }
  throw new Error('unterminated SQL literal');
}

function sqlFindReplicaFilter(sql) {
  const idx = sql.indexOf('replica_id = ');
  if (idx < 0) throw new Error(`missing replica filter in ${sql}`);
  const qStart = sql.indexOf("'", idx);
  return sqlReadQuoted(sql, qStart).value;
}

function sqlParseInsertRows(sql) {
  const marker = 'VALUES ';
  const start = sql.indexOf(marker);
  const end = sql.indexOf(' ON CONFLICT ', start);
  if (start < 0 || end < 0) throw new Error(`cannot parse insert: ${sql}`);
  const body = sql.slice(start + marker.length, end);
  const rows = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i])) i += 1;
    if (i >= body.length) break;
    if (body[i] !== '(') throw new Error(`expected ( at ${i}: ${body}`);
    i += 1;
    const row = [];
    for (;;) {
      while (body[i] === ' ') i += 1;
      if (body[i] === "'") {
        const q = sqlReadQuoted(body, i);
        i = q.next;
        while (body[i] === ' ') i += 1;
        if (body.slice(i, i + 7) === '::jsonb') i += 7;
        row.push(q.value);
      } else {
        let j = i;
        while (j < body.length && body[j] !== ',' && body[j] !== ')') j += 1;
        const token = body.slice(i, j).trim();
        row.push(token === 'NULL' ? null : token);
        i = j;
      }
      while (body[i] === ' ') i += 1;
      if (body[i] === ',') { i += 1; continue; }
      if (body[i] === ')') { i += 1; break; }
      throw new Error(`malformed tuple at ${i}: ${body}`);
    }
    rows.push(row);
  }
  return rows;
}

class FakePgClient {
  constructor() {
    this.meta = new Map();
    this.log = new Map();
    this.snapshots = new Map();
    this.migrations = new Map();
    this.queries = [];
    this.closed = false;
  }

  async query(sql) {
    this.queries.push(sql);
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS ')) return { rows: [], rowCount: 0, command: 'CREATE', tag: 'CREATE TABLE' };
    if (sql.startsWith('SELECT version FROM ') && sql.includes('_schema_migrations"')) {
      const rows = [...this.migrations.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([version]) => ({ version: String(version) }));
      return { rows, rowCount: rows.length, command: 'SELECT' };
    }
    if (sql.startsWith('INSERT INTO ') && sql.includes('_schema_migrations" (')) {
      const [[version, name]] = sqlParseInsertRows(sql);
      this.migrations.set(Number(version), String(name));
      return { rows: [], rowCount: 1, command: 'INSERT' };
    }
    if (sql.startsWith('SELECT current_term, voted_for, commit_index FROM ')) {
      const rid = sqlFindReplicaFilter(sql);
      const row = this.meta.get(rid);
      return {
        rows: row ? [{
          current_term: String(row.currentTerm),
          voted_for: row.votedFor,
          commit_index: String(row.commitIndex),
        }] : [],
        rowCount: row ? 1 : 0,
        command: 'SELECT',
      };
    }
    if (sql.startsWith('SELECT last_included_index, last_included_term, data FROM ')) {
      const rid = sqlFindReplicaFilter(sql);
      const row = this.snapshots.get(rid);
      return {
        rows: row ? [{
          last_included_index: String(row.lastIncludedIndex),
          last_included_term: String(row.lastIncludedTerm),
          data: JSON.stringify(row.data),
        }] : [],
        rowCount: row ? 1 : 0,
        command: 'SELECT',
      };
    }
    if (sql.startsWith('SELECT log_index, term, command FROM ')) {
      const rid = sqlFindReplicaFilter(sql);
      const rows = [...this.log.values()]
        .filter((r) => r.replicaId === rid)
        .sort((a, b) => a.index - b.index)
        .map((r) => ({ log_index: String(r.index), term: String(r.term), command: JSON.stringify(r.command) }));
      return { rows, rowCount: rows.length, command: 'SELECT' };
    }
    if (sql.startsWith('INSERT INTO ') && sql.includes('_snapshot" (')) {
      const [[rid, lastIncludedIndex, lastIncludedTerm, data]] = sqlParseInsertRows(sql);
      this.snapshots.set(rid, {
        lastIncludedIndex: Number(lastIncludedIndex),
        lastIncludedTerm: Number(lastIncludedTerm),
        data: JSON.parse(data),
      });
      return { rows: [], rowCount: 1, command: 'INSERT' };
    }
    if (sql.startsWith('INSERT INTO ') && sql.includes('_meta" (')) {
      const [[rid, currentTerm, votedFor, commitIndex]] = sqlParseInsertRows(sql);
      this.meta.set(rid, {
        currentTerm: Number(currentTerm),
        votedFor: votedFor === null ? null : String(votedFor),
        commitIndex: Number(commitIndex),
      });
      return { rows: [], rowCount: 1, command: 'INSERT' };
    }
    if (sql.startsWith('INSERT INTO ') && sql.includes('_log" (')) {
      const rows = sqlParseInsertRows(sql);
      for (const [rid, index, term, command] of rows) {
        const key = `${rid}:${index}`;
        this.log.set(key, { replicaId: rid, index: Number(index), term: Number(term), command: JSON.parse(command) });
      }
      return { rows: [], rowCount: rows.length, command: 'INSERT' };
    }
    if (sql.startsWith('DELETE FROM ') && sql.includes('_log" WHERE replica_id = ')) {
      const rid = sqlFindReplicaFilter(sql);
      const lte = /log_index <= (\d+)/.exec(sql);
      if (lte) {
        const upto = Number(lte[1]);
        let count = 0;
        for (const [key, row] of [...this.log.entries()]) {
          if (row.replicaId === rid && row.index <= upto) { this.log.delete(key); count += 1; }
        }
        return { rows: [], rowCount: count, command: 'DELETE' };
      }
      const m = /log_index >= (\d+)/.exec(sql);
      if (!m) throw new Error(`missing index in delete: ${sql}`);
      const from = Number(m[1]);
      let count = 0;
      for (const [key, row] of [...this.log.entries()]) {
        if (row.replicaId === rid && row.index >= from) { this.log.delete(key); count += 1; }
      }
      return { rows: [], rowCount: count, command: 'DELETE' };
    }
    throw new Error(`unexpected fake SQL: ${sql}`);
  }
}

test('PostgresRaftStorage validates inputs and persists meta/log/truncate across reopen', async () => {
  assert.throws(() => new PostgresRaftStorage({ replicaId: 'bad id!', client: new FakePgClient() }), /replicaId/);
  assert.throws(() => new PostgresRaftStorage({ replicaId: 'raft-0', client: new FakePgClient(), namespace: 'bad-name' }), /namespace/);
  assert.throws(() => new PostgresRaftStorage({ replicaId: 'raft-0', client: {} }), /client must expose query/);

  const client = new FakePgClient();
  const storage = new PostgresRaftStorage({ replicaId: 'raft-0', client, namespace: 'pummel_raft' });
  const initInfo = await storage.init();
  assert.equal(initInfo.metaTable, 'pummel_raft_meta');
  assert.equal(initInfo.logTable, 'pummel_raft_log');
  assert.equal(initInfo.snapshotTable, 'pummel_raft_snapshot');
  assert.ok(client.queries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "pummel_raft_meta"')));
  assert.ok(client.queries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "pummel_raft_log"')));
  assert.ok(client.queries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "pummel_raft_snapshot"')));
  assert.deepEqual(await storage.load(), { currentTerm: 0, votedFor: null, commitIndex: 0, log: [], snapshot: null });

  await storage.saveMeta({ currentTerm: 3, votedFor: 'raft-1', commitIndex: 0 });
  await storage.appendEntries([
    { index: 1, term: 1, command: { op: 'set', text: "it's", big: '12345678901234567890' } },
    { index: 2, term: 3, command: { op: 'noop2' } },
  ]);
  const loaded1 = await storage.load();
  assert.equal(loaded1.currentTerm, 3);
  assert.equal(loaded1.votedFor, 'raft-1');
  assert.equal(loaded1.commitIndex, 0);
  assert.deepEqual(loaded1.log, [
    { index: 1, term: 1, command: { op: 'set', text: "it's", big: '12345678901234567890' } },
    { index: 2, term: 3, command: { op: 'noop2' } },
  ]);
  assert.ok(client.queries.some((q) => q.includes("it''s")), 'single quotes escaped in SQL');

  // Updating meta, overwriting an existing index, truncating the tail.
  await storage.saveMeta({ currentTerm: 4, votedFor: null, commitIndex: 2 });
  await storage.appendEntries([{ index: 2, term: 4, command: { op: 'overwritten' } }]);
  await storage.appendEntries([{ index: 3, term: 4, command: { op: 'third' } }]);
  await storage.truncateFrom(3);
  await storage.appendEntries([{ index: 3, term: 4, command: { op: 'third-v2' } }]);
  const loaded2 = await storage.load();
  assert.equal(loaded2.currentTerm, 4);
  assert.equal(loaded2.votedFor, null);
  assert.equal(loaded2.commitIndex, 2);
  assert.deepEqual(loaded2.log, [
    { index: 1, term: 1, command: { op: 'set', text: "it's", big: '12345678901234567890' } },
    { index: 2, term: 4, command: { op: 'overwritten' } },
    { index: 3, term: 4, command: { op: 'third-v2' } },
  ]);
  // Truncating beyond the tail is a harmless no-op.
  await storage.truncateFrom(10);
  assert.equal((await storage.load()).log.length, 3);

  // Snapshot persistence compacts log rows <= snapshot index and survives reopen.
  await storage.saveSnapshot({ lastIncludedIndex: 2, lastIncludedTerm: 4, data: { count: 2, note: "snap's" } });
  const loadedSnap = await storage.load();
  assert.deepEqual(loadedSnap.snapshot, { lastIncludedIndex: 2, lastIncludedTerm: 4, data: { count: 2, note: "snap's" } });
  assert.deepEqual(loadedSnap.log, [{ index: 3, term: 4, command: { op: 'third-v2' } }]);

  // Reopen (new storage instance over the same database state).
  const reopened = new PostgresRaftStorage({ replicaId: 'raft-0', client, namespace: 'pummel_raft' });
  assert.deepEqual(await reopened.load(), loadedSnap);

  // Replica isolation and validation errors.
  await assert.rejects(() => storage.appendEntries([]), /non-empty array/);
  await assert.rejects(() => storage.appendEntries([{ index: 2, term: 1, command: {} }, { index: 2, term: 1, command: {} }]), /increasing/);
  await assert.rejects(() => storage.appendEntries([{ index: 0, term: 1, command: {} }]), /entry\.index/);
  await assert.rejects(() => storage.appendEntries([{ index: 4, term: 1 }]), /command is required/);
  await assert.rejects(() => storage.truncateFrom(0), /index/);
  await assert.rejects(() => storage.saveMeta({ currentTerm: -1 }), /currentTerm/);
  await assert.rejects(() => storage.saveMeta({ currentTerm: 1, votedFor: 7 }), /votedFor/);

  const other = new PostgresRaftStorage({ replicaId: 'raft-1', client, namespace: 'pummel_raft' });
  await other.saveMeta({ currentTerm: 9, votedFor: 'raft-0', commitIndex: 0 });
  await other.appendEntries([{ index: 1, term: 9, command: { op: 'other' } }]);
  assert.equal((await storage.load()).currentTerm, 4);
  const otherLoaded = await other.load();
  assert.equal(otherLoaded.currentTerm, 9);
  assert.deepEqual(otherLoaded.log, [{ index: 1, term: 9, command: { op: 'other' } }]);

  // Corrupt persisted rows are detected by load().
  const corruptClient = new FakePgClient();
  const corrupt = new PostgresRaftStorage({ replicaId: 'raft-0', client: corruptClient });
  await corrupt.init();
  await corruptClient.query(`INSERT INTO "pummel_raft_meta" (replica_id, current_term, voted_for, commit_index) VALUES ('raft-0', 1, NULL, 0) ON CONFLICT (replica_id) DO UPDATE SET current_term = EXCLUDED.current_term, voted_for = EXCLUDED.voted_for, commit_index = EXCLUDED.commit_index`);
  await corruptClient.query(`INSERT INTO "pummel_raft_log" (replica_id, log_index, term, command) VALUES ('raft-0', 2, 1, '{"op":"gap"}'::jsonb) ON CONFLICT (replica_id, log_index) DO UPDATE SET term = EXCLUDED.term, command = EXCLUDED.command`);
  await assert.rejects(() => corrupt.load(), /contiguous/);
});

test('RaftLedgerReplica over PostgresRaftStorage: 3 replicas commit ledger ops through SQL-backed durable logs', async () => {
  const pgClients = new Map();
  const storageFactory = (id) => {
    const client = new FakePgClient();
    pgClients.set(id, client);
    return new PostgresRaftStorage({ replicaId: id, client });
  };
  const cluster = createLedgerCluster({ storageFactory });
  await cluster.initAll(0);
  await cluster.tickAll(160);
  const leader = cluster.nodes.get('raft-0');
  assert.equal(leader.isLeader, true);
  const alice = new Uint8Array(32).fill(3);
  const bob = new Uint8Array(32).fill(4);

  await cluster.run(() => leader.createAccount(alice, { balance: 200n }), 160);
  await cluster.run(() => leader.createAccount(bob, { balance: 50n }), 161);
  const dep = await cluster.run(() => leader.deposit(alice, 50n), 162);
  assert.equal(dep.balance, 250n);

  for (const id of cluster.ids) {
    const stored = await cluster.nodes.get(id).raft.storage.load();
    assert.equal(stored.currentTerm, 1);
    assert.equal(stored.commitIndex, 4);
    assert.equal(stored.log.length, 4);
    assert.equal(stored.log[0].command.noop, true);
    assert.equal(stored.log[1].command.op, 'ledger');
    assert.equal(stored.log[1].command.method, 'createAccount');
    assert.equal(stored.log[2].command.method, 'createAccount');
    assert.equal(stored.log[3].command.method, 'deposit');
    assert.deepEqual(cluster.nodes.get(id).getAccount(alice), leader.getAccount(alice));
    assert.deepEqual(cluster.nodes.get(id).getAccount(bob), leader.getAccount(bob));
    const sqlCount = pgClients.get(id).queries.filter((q) => q.startsWith('INSERT INTO')).length;
    assert.ok(sqlCount >= 4, 'meta + log SQL writes issued');
  }

  // A failed ledger validation still commits a log slot backed by SQL, and the next op succeeds.
  const before = await cluster.nodes.get('raft-1').raft.storage.load();
  await assert.rejects(() => cluster.run(() => leader.slash(alice, 5n, 'no stake'), 170),
    (e) => e.code === 'INSUFFICIENT_STAKE');
  const after = await cluster.nodes.get('raft-1').raft.storage.load();
  assert.equal(after.commitIndex, before.commitIndex + 1);
  assert.equal(after.log.length, before.log.length + 1);
  const next = await cluster.run(() => leader.deposit(bob, 5n), 180);
  assert.equal(next.balance, 55n);
  for (const node of cluster.nodes.values()) {
    assert.equal(node.seq, leader.seq);
    assert.deepEqual(node.getAccount(alice), leader.getAccount(alice));
  }
});

async function listenServer(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
}

test('Raft read-index requires a fresh quorum round, expires without quorum, and waits for apply', async () => {
  const cluster = createLedgerCluster();
  await cluster.initAll(0);
  await cluster.tickAll(160);
  const leader = cluster.nodes.get('raft-0');
  assert.equal(leader.isLeader, true);
  const alice = new Uint8Array(32).fill(5);
  await cluster.run(() => leader.createAccount(alice, { balance: 100n }), 160);

  // Linearizable read performs a fresh heartbeat round and sees the committed account.
  const acct = await cluster.run(() => leader.linearizableGetAccount(alice), 170);
  assert.equal(acct.balance, 100n);
  assert.equal(leader.stats().linearizableReads, 1);
  const readStats = leader.stats().raft;
  assert.equal(readStats.pendingReads, 0);

  // Followers reject linearizable reads locally with the current leader id.
  const follower = cluster.nodes.get('raft-1');
  await assert.rejects(() => follower.linearizableGetAccount(alice),
    (e) => e instanceof RaftError && e.code === 'NOT_LEADER' && e.leaderId === 'raft-0');
  await assert.rejects(() => leader.linearizableRead('createAccount', [alice]), /unsupported linearizable read/);
  await assert.rejects(() => leader.linearizableRead('getAccount', 'not-array'), /args must be an array/);

  // With the leader partitioned from both followers, read-index cannot confirm quorum.
  cluster.setDrop((from, to) => from === 'raft-0' || to === 'raft-0');
  const t0 = cluster.time + 5;
  let readErr = null;
  const pendingRead = leader.linearizableGetAccount(alice, t0).catch((e) => { readErr = e; return null; });
  for (let i = 0; i < 4; i += 1) { await immediate(); await cluster.deliverAll(t0); }
  assert.equal(readErr, null, 'read is pending while quorum is unreachable');
  const expiry = t0 + leader.raft.readTimeoutMs + 1;
  await cluster.tickOne('raft-0', expiry);
  for (let i = 0; i < 4 && !readErr; i += 1) await immediate();
  await pendingRead;
  assert.ok(readErr && readErr.code === 'READ_TIMEOUT');
  assert.equal(leader.stats().raft.pendingReads, 0);

  // After healing, writes and linearizable reads recover on the same leader.
  cluster.setDrop(null);
  const deposited = await cluster.run(() => leader.deposit(alice, 25n), expiry + 1);
  assert.equal(deposited.balance, 125n);
  const reread = await cluster.run(() => leader.linearizableGetAccount(alice), expiry + 2);
  assert.equal(reread.balance, 125n);

  // Closing a leader rejects an outstanding read round.
  cluster.setDrop((from, to) => from === 'raft-0' || to === 'raft-0');
  let closeErr = null;
  const p = leader.readIndex(expiry + 3).catch((e) => { closeErr = e; return null; });
  for (let i = 0; i < 4; i += 1) { await immediate(); await cluster.deliverAll(expiry + 3); }
  await leader.close();
  await p;
  assert.ok(closeErr && closeErr.code === 'CLOSED');
});

test('single-node read-index is immediate and waitApplied rejects unsupported indexes/closed nodes', async () => {
  let now = 0;
  const node = new RaftNode({ id: 'solo', peers: ['solo'], clock: () => now, random: () => 0.1 });
  assert.throws(() => new RaftNode({ id: 'x', peers: ['x'], readTimeoutMs: 0 }), /readTimeoutMs/);
  await node.init(0);
  await node.tick(200);
  assert.equal(node.isLeader, true);
  assert.equal(await node.readIndex(200), 1, 'leader noop is committed');
  const committed = await node.propose({ set: 1 }, 200);
  assert.equal(committed, null, 'no apply callback returns null result');
  assert.equal(await node.readIndex(201), 2);
  assert.equal(await node.waitApplied(2), 2);
  await assert.rejects(() => node.waitApplied(-1), /integer >= 0/);
  let applyErr = null;
  const pendingApply = node.waitApplied(3).catch((e) => { applyErr = e; return null; });
  await immediate();
  await node.close();
  await pendingApply;
  assert.ok(applyErr && applyErr.code === 'CLOSED');
});

test('follower writes forward to the current leader and forwarding failures surface', async () => {
  let failNext = false;
  const forwarded = [];
  const cluster = createLedgerCluster({
    forwardToLeader: async (fromId, req, c) => {
      forwarded.push({ fromId, leaderId: req.leaderId, method: req.method });
      if (failNext) throw new Error('forward link down');
      const target = c.nodes.get(req.leaderId);
      if (!target) throw new RaftError('NOT_LEADER', 'unknown leader', { leaderId: req.leaderId });
      return target[req.method](...req.args);
    },
  });
  await cluster.initAll(0);
  const follower = cluster.nodes.get('raft-1');
  const alice = new Uint8Array(32).fill(6);
  // Before any leader exists, followers cannot forward and do not touch the Raft log.
  await assert.rejects(() => follower.createAccount(alice, { balance: 10n }),
    (e) => e.code === 'NOT_LEADER' && e.leaderId === null);
  assert.equal(forwarded.length, 0);

  await cluster.tickAll(160);
  const leader = cluster.nodes.get('raft-0');
  assert.equal(leader.isLeader, true);
  const created = await cluster.run(() => follower.createAccount(alice, { balance: 300n }), 160);
  assert.equal(created.balance, 300n);
  assert.equal(forwarded.length, 1);
  assert.deepEqual(forwarded[0], { fromId: 'raft-1', leaderId: 'raft-0', method: 'createAccount' });
  assert.equal(follower.stats().forwardedWrites, 1);
  assert.deepEqual(follower.getAccount(alice), { pubkey: bytesToHex(alice), balance: 300n, staked: 0n, reputation: 0 });
  assert.deepEqual(cluster.nodes.get('raft-2').getAccount(alice), leader.getAccount(alice));

  // Forwarding errors propagate and increment forwardFailures without committing locally.
  failNext = true;
  const logBefore = leader.raft.lastLogIndex;
  await assert.rejects(() => follower.deposit(alice, 5n), /forward link down/);
  assert.equal(leader.raft.lastLogIndex, logBefore);
  assert.equal(follower.stats().forwardFailures, 1);
  failNext = false;

  // After failover the same follower forwards to the new leader.
  cluster.setDrop((from, to) => (from === 'raft-0' || to === 'raft-0') && from !== to);
  await cluster.tickAll(400, ['raft-1', 'raft-2']);
  assert.equal(cluster.nodes.get('raft-1').isLeader, true);
  assert.equal(follower.leaderId, 'raft-1');
  const dep = await cluster.run(() => cluster.nodes.get('raft-2').deposit(alice, 50n), 401);
  assert.equal(dep.balance, 350n);
  const lastForward = forwarded[forwarded.length - 1];
  assert.deepEqual(lastForward, { fromId: 'raft-2', leaderId: 'raft-1', method: 'deposit' });
});

test('createLedgerHttpServer works with async RaftLedgerReplica: forward, 421, linearizable GET and health', async (t) => {
  const forwarded = [];
  let allowForward = true;
  const cluster = createLedgerCluster({
    forwardToLeader: async (fromId, req, c) => {
      if (!allowForward) throw new RaftError('NOT_LEADER', 'forwarding disabled', { leaderId: req.leaderId });
      forwarded.push({ fromId, leaderId: req.leaderId, method: req.method });
      const target = c.nodes.get(req.leaderId);
      return target[req.method](...req.args);
    },
  });
  await cluster.initAll(0);
  await cluster.tickAll(160);
  const leader = cluster.nodes.get('raft-0');
  const follower = cluster.nodes.get('raft-1');
  const alice = bytesToHex(new Uint8Array(32).fill(8));

  const leaderSrv = createLedgerHttpServer({ ledger: leader, adminToken: 'secret', linearizableReads: true });
  const followerSrv = createLedgerHttpServer({ ledger: follower, adminToken: 'secret' });
  const followerReadSrv = createLedgerHttpServer({ ledger: follower, adminToken: 'secret', linearizableReads: true });
  t.after(async () => {
    await closeServer(leaderSrv);
    await closeServer(followerSrv);
    await closeServer(followerReadSrv);
  });
  const leaderUrl = await listenServer(leaderSrv);
  const followerUrl = await listenServer(followerSrv);
  const followerReadUrl = await listenServer(followerReadSrv);
  assert.throws(() => createLedgerHttpServer({ ledger: leader, linearizableReads: 'yes' }), /linearizableReads/);
  // `cluster.run` drives the cluster with `setImmediate` turns and gives up
  // after 120 of them, so a retry here must not wait on a timer: delayMs 0
  // keeps it on the microtask queue. Only connect-phase failures are retried.
  const rfetch = (url, init) => fetchWithRetry(url, init, { delayMs: 0 });

  const createResp = await cluster.run(() => rfetch(`${followerUrl}/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ledger-admin-token': 'secret' },
    body: JSON.stringify({ pubkey: alice, balance: '1000', staked: '0', reputation: 0 }),
  }), 160);
  assert.equal(createResp.status, 201);
  const createBody = await createResp.json();
  assert.equal(createBody.ok, true);
  assert.equal(createBody.account.balance, '1000');
  assert.deepEqual(forwarded[0], { fromId: 'raft-1', leaderId: 'raft-0', method: 'createAccount' });

  const badAuth = await cluster.run(() => rfetch(`${leaderUrl}/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ledger-admin-token': 'wrong' },
    body: JSON.stringify({ pubkey: alice, balance: '1' }),
  }), 161);
  assert.equal(badAuth.status, 403);

  // GET on leader with linearizableReads=true performs a read-index round.
  const beforeLinear = leader.stats().linearizableReads;
  const getLeader = await cluster.run(() => rfetch(`${leaderUrl}/accounts/${alice}`), 162);
  assert.equal(getLeader.status, 200);
  const getLeaderBody = await getLeader.json();
  assert.equal(getLeaderBody.account.balance, '1000');
  assert.equal(leader.stats().linearizableReads, beforeLinear + 1);

  // Follower with forwarding disabled returns 421 + leader hint for writes and linearizable GET.
  allowForward = false;
  const deniedWrite = await cluster.run(() => rfetch(`${followerUrl}/maintenance/expire-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ledger-admin-token': 'secret' },
    body: '{}',
  }).then(async (r) => ({ status: r.status, header: r.headers.get('x-raft-leader'), body: await r.json() })), 163);
  assert.equal(deniedWrite.status, 421);
  assert.equal(deniedWrite.header, 'raft-0');
  assert.equal(deniedWrite.body.error.code, 'NOT_LEADER');
  assert.equal(deniedWrite.body.error.leaderId, 'raft-0');

  const deniedRead = await cluster.run(() => rfetch(`${followerReadUrl}/accounts/${alice}`).then(async (r) => ({ status: r.status, body: await r.json() })), 164);
  assert.equal(deniedRead.status, 421);
  assert.equal(deniedRead.body.error.code, 'NOT_LEADER');

  // Local GET on a follower (linearizableReads=false) succeeds from local state.
  const localGet = await cluster.run(() => rfetch(`${followerUrl}/accounts/${alice}`), 165);
  assert.equal(localGet.status, 200);
  assert.equal((await localGet.json()).account.balance, '1000');

  const health = await cluster.run(() => rfetch(`${leaderUrl}/health`), 166);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.role, 'leader');
  assert.equal(healthBody.leaderId, 'raft-0');
  assert.ok(healthBody.raft && healthBody.raft.pendingReads === 0);
});

test('Raft snapshots compact logs, restore state on restart and validate snapshot inputs', async () => {
  const storage = new MemoryRaftStorage();
  let state = [];
  const node = new RaftNode({
    id: 'solo',
    peers: ['solo'],
    storage,
    apply: async (entry) => { state.push(entry.command.n); return entry.command.n; },
    applySnapshot: (snap) => { state = snap.data.items.slice(); },
  });
  assert.throws(() => new RaftNode({ id: 'x', peers: ['x'], applySnapshot: 'bad' }), /applySnapshot/);
  await assert.rejects(() => node.takeSnapshot({}), (e) => e.code === 'NOT_READY');
  await node.init(0);
  await node.tick(1000);
  for (const n of [1, 2, 3]) await timeoutPromise(node.propose({ n }, 1000 + n), 500, `propose ${n}`);
  assert.deepEqual(state, [1, 2, 3]);
  assert.equal(node.lastLogIndex, 4);

  const factoryCalls = [];
  const info = await timeoutPromise(node.takeSnapshot(async (meta) => {
    factoryCalls.push(meta);
    return { items: [...state] };
  }), 500, 'takeSnapshot');
  assert.deepEqual(factoryCalls, [{ index: 4, term: 1, snapshotIndex: 0 }]);
  assert.equal(info.snapshotCreated, true);
  assert.equal(info.snapshotIndex, 4);
  assert.equal(info.logLength, 0);
  assert.equal(info.lastLogIndex, 4);
  const stored = await storage.load();
  assert.deepEqual(stored.snapshot, { lastIncludedIndex: 4, lastIncludedTerm: 1, data: { items: [1, 2, 3] } });
  assert.deepEqual(stored.log, []);

  const again = await node.takeSnapshot({ items: [9] });
  assert.equal(again.snapshotCreated, false);
  assert.deepEqual((await storage.load()).snapshot.data, { items: [1, 2, 3] });
  await assert.rejects(() => node.takeSnapshot({ bad: 1n }), (e) => e.code === 'BAD_SNAPSHOT');
  const circular = {};
  circular.self = circular;
  await assert.rejects(() => node.takeSnapshot(circular), (e) => e.code === 'BAD_SNAPSHOT');
  assert.deepEqual((await storage.load()).snapshot.data, { items: [1, 2, 3] });

  await timeoutPromise(node.propose({ n: 4 }, 2000), 500, 'propose 4');
  assert.equal(node.log.length, 1);
  assert.equal(node.lastLogIndex, 5);
  assert.deepEqual(state, [1, 2, 3, 4]);
  await node.close();

  const replayState = [];
  const replayed = [];
  let snapshotRestores = 0;
  const restarted = new RaftNode({
    id: 'solo',
    peers: ['solo'],
    storage,
    apply: async (entry) => { replayed.push(entry.index); replayState.push(entry.command.n); return null; },
    applySnapshot: (snap) => { snapshotRestores += 1; replayState.push(...snap.data.items); },
  });
  await restarted.init(0);
  assert.equal(snapshotRestores, 1);
  assert.deepEqual(replayed, [5]);
  assert.deepEqual(replayState, [1, 2, 3, 4]);
  assert.equal(restarted.snapshotIndex, 4);
  assert.equal(restarted.log.length, 1);
  assert.equal(restarted.lastLogIndex, 5);
  assert.equal(restarted.commitIndex, 5);
  assert.equal(restarted.lastApplied, 5);

  const corrupt = new MemoryRaftStorage({
    currentTerm: 1,
    votedFor: null,
    commitIndex: 3,
    log: [{ index: 4, term: 1, command: { x: 1 } }],
    snapshot: { lastIncludedIndex: 2, lastIncludedTerm: 1, data: { items: [] } },
  });
  const badNode = new RaftNode({ id: 'solo', peers: ['solo'], storage: corrupt });
  await assert.rejects(() => badNode.init(0), (e) => e.code === 'BAD_STORAGE');

  const bare = {
    load: async () => ({ currentTerm: 0, votedFor: null, commitIndex: 0, log: [] }),
    saveMeta: async () => {},
    appendEntries: async () => {},
    truncateFrom: async () => {},
  };
  const bareNode = new RaftNode({ id: 'solo', peers: ['solo'], storage: bare });
  await bareNode.init(0);
  await assert.rejects(() => bareNode.takeSnapshot({}), (e) => e.code === 'SNAPSHOT_UNSUPPORTED');

  await assert.rejects(() => storage.appendEntries([{ index: 2, term: 1, command: {} }]), (e) => e.code === 'LOG_COMPACTED');
  await assert.rejects(() => storage.truncateFrom(2), (e) => e.code === 'LOG_COMPACTED');
  await assert.rejects(() => new MemoryRaftStorage().saveSnapshot({ lastIncludedIndex: 0, lastIncludedTerm: 1, data: {} }),
    (e) => e.code === 'BAD_SNAPSHOT');
  await restarted.close();
});

test('Raft leader snapshot replicates via InstallSnapshot and read-index on a lagging follower', async () => {
  const states = new Map();
  const snapshotsApplied = new Map();
  const cluster = createCluster({
    createNode: (opts) => {
      states.set(opts.id, []);
      snapshotsApplied.set(opts.id, 0);
      return new RaftNode({
        ...opts,
        apply: async (entry) => {
          states.get(opts.id).push(entry.command.value);
          return entry.command.value;
        },
        applySnapshot: (snap) => {
          snapshotsApplied.set(opts.id, snapshotsApplied.get(opts.id) + 1);
          states.set(opts.id, snap.data.values.slice());
        },
      });
    },
  });
  await cluster.initAll(0);
  await cluster.tickAll(160);
  const leader = cluster.nodes.get('raft-0');
  assert.equal(leader.role, RAFT_ROLES.LEADER);
  for (const [i, value] of ['a', 'b', 'c', 'd'].entries()) {
    await cluster.propose('raft-0', { value }, 170 + i);
  }
  assert.equal(leader.commitIndex, 5);
  for (const id of cluster.ids) assert.deepEqual(states.get(id), ['a', 'b', 'c', 'd']);

  cluster.setDrop((from, to) => from === 'raft-2' || to === 'raft-2');
  await cluster.propose('raft-0', { value: 'e' }, 200);
  await cluster.propose('raft-0', { value: 'f' }, 201);
  assert.equal(leader.commitIndex, 7);
  const lagging = cluster.nodes.get('raft-2');
  assert.equal(lagging.commitIndex, 5);
  assert.equal(lagging.lastLogIndex, 5);

  const snapInfo = await cluster.run(() => leader.takeSnapshot(() => ({ values: states.get('raft-0').slice() })), 210);
  assert.equal(snapInfo.snapshotCreated, true);
  assert.equal(snapInfo.snapshotIndex, 7);
  assert.equal(snapInfo.logLength, 0);
  assert.equal(snapInfo.lastLogIndex, 7);
  assert.deepEqual((await cluster.storages.get('raft-0').load()).snapshot.data.values, ['a', 'b', 'c', 'd', 'e', 'f']);
  const stalePersisted = await cluster.storages.get('raft-2').load();

  // Block raft-1 replies so the read-index quorum must be satisfied by raft-2,
  // which can only respond after installing the leader's snapshot (readIds echoed).
  cluster.setDrop((from, to) => from === 'raft-1' && to === 'raft-0');
  const readIdx = await cluster.run(() => leader.readIndex(300), 300);
  assert.equal(readIdx, 7);
  assert.equal(await cluster.run(() => leader.waitApplied(readIdx), 300), 7);
  assert.equal(snapshotsApplied.get('raft-2'), 1);
  assert.deepEqual(states.get('raft-2'), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(lagging.snapshotIndex, 7);
  assert.equal(lagging.log.length, 0);
  assert.equal(lagging.commitIndex, 7);
  assert.equal(lagging.lastApplied, 7);
  const storedLagging = await cluster.storages.get('raft-2').load();
  assert.deepEqual(storedLagging.snapshot?.data.values, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(storedLagging.log.length, 0);

  cluster.setDrop(null);
  await cluster.propose('raft-0', { value: 'g' }, 400);
  for (const id of cluster.ids) {
    assert.deepEqual(states.get(id), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    assert.equal(cluster.nodes.get(id).commitIndex, 8);
    assert.equal(cluster.nodes.get(id).lastLogIndex, 8);
  }
  assert.equal(lagging.log.length, 1);
  assert.equal(leader.log.length, 1);
  assert.deepEqual((await cluster.storages.get('raft-0').load()).log.map((e) => e.index), [8]);

  const oldLeader = cluster.nodes.get('raft-0');
  const expectedState = states.get('raft-0').slice();
  await oldLeader.close();
  cluster.markDown('raft-0');
  const replayState = [];
  let snapshotRestores = 0;
  const restarted = new RaftNode({
    id: 'raft-0',
    peers: cluster.ids,
    storage: cluster.storages.get('raft-0'),
    send: cluster.sendFor('raft-0'),
    apply: async (entry) => { replayState.push(entry.command.value); return null; },
    applySnapshot: (snap) => { snapshotRestores += 1; replayState.push(...snap.data.values); },
    clock: () => cluster.time,
    random: () => 0.1,
    electionTimeoutMs: 150,
    electionJitterMs: 100,
    heartbeatIntervalMs: 50,
  });
  await restarted.init(cluster.time);
  assert.equal(snapshotRestores, 1);
  assert.deepEqual(replayState, expectedState);
  assert.equal(restarted.snapshotIndex, 7);
  assert.equal(restarted.log.length, 1);
  assert.equal(restarted.lastLogIndex, 8);
  assert.equal(restarted.commitIndex, 8);

  // The restarted replica still carries snapshot data in memory from storage:
  // elect it again and confirm it can InstallSnapshot to a stale follower.
  const staleStorage = new MemoryRaftStorage(stalePersisted);
  const staleStates = [];
  let staleSnapshotRestores = 0;
  const staleFollower = new RaftNode({
    id: 'raft-2',
    peers: cluster.ids,
    storage: staleStorage,
    send: cluster.sendFor('raft-2'),
    apply: async (entry) => { staleStates.push(entry.command.value); return null; },
    applySnapshot: (snap) => { staleSnapshotRestores += 1; staleStates.length = 0; staleStates.push(...snap.data.values); },
    clock: () => cluster.time,
    random: () => 0.3,
    electionTimeoutMs: 150,
    electionJitterMs: 100,
    heartbeatIntervalMs: 50,
  });
  cluster.replaceNode('raft-0', restarted);
  cluster.replaceNode('raft-2', staleFollower);
  await staleFollower.init(cluster.time);
  await cluster.tickAll(1000, ['raft-0']);
  assert.equal(restarted.role, RAFT_ROLES.LEADER);
  assert.equal(restarted.currentTerm, 2);
  assert.equal(staleSnapshotRestores, 1);
  assert.equal(staleFollower.snapshotIndex, 7);
  assert.equal(staleFollower.lastLogIndex, 9);
  assert.equal(staleFollower.commitIndex, 9);
  assert.deepEqual(staleStates, expectedState);
  await restarted.close();
  await staleFollower.close();
});

test('RaftLedgerReplica snapshot restores events, catches up a lagging ledger replica and rejects wrong seed', async () => {
  const cluster = createLedgerCluster();
  await cluster.initAll(0);
  await cluster.tickAll(160);
  const leader = cluster.nodes.get('raft-0');
  const alice = new Uint8Array(32).fill(1);
  const bob = new Uint8Array(32).fill(2);
  await cluster.run(() => leader.createAccount(alice, { balance: 1000n }), 170);
  await cluster.run(() => leader.createAccount(bob, { balance: 500n }), 171);
  await cluster.run(() => leader.deposit(alice, 200n), 172);
  await cluster.run(() => leader.addStake(alice, 100n), 173);
  const seqBefore = leader.seq;

  cluster.setDrop((from, to) => from === 'raft-2' || to === 'raft-2');
  await cluster.run(() => leader.deposit(bob, 75n), 200);
  await cluster.run(() => leader.deposit(alice, 25n), 201);
  const lagging = cluster.nodes.get('raft-2');
  assert.equal(lagging.seq, seqBefore);
  assert.equal(lagging.getAccount(alice).balance, 1100n);
  assert.equal(lagging.getAccount(alice).staked, 100n);

  const snapshotInfo = await cluster.run(() => leader.snapshot(), 210);
  assert.equal(snapshotInfo.snapshotCreated, true);
  assert.equal(snapshotInfo.snapshotIndex, leader.raft.commitIndex);
  assert.equal(snapshotInfo.logLength, 0);
  assert.equal(snapshotInfo.lastLogIndex, leader.raft.commitIndex);
  assert.equal(snapshotInfo.seq, leader.seq);
  const storedLeader = await cluster.storages.get('raft-0').load();
  assert.equal(storedLeader.snapshot.data.format, 'pummel-raft-ledger-snapshot');
  assert.equal(storedLeader.snapshot.data.version, 1);
  assert.equal(storedLeader.snapshot.data.ledgerPubkey, leader.ledger.stats().ledgerPubkey);
  assert.deepEqual(storedLeader.snapshot.data.events, leader.events);
  assert.equal(storedLeader.log.length, 0);

  // Force the read-index quorum to come from raft-2 via InstallSnapshot.
  cluster.setDrop((from, to) => from === 'raft-1' && to === 'raft-0');
  const account = await cluster.run(() => leader.linearizableGetAccount(alice, 300), 300);
  assert.equal(account.balance, 1125n);
  assert.equal(lagging.raft.snapshotIndex, snapshotInfo.snapshotIndex);
  assert.equal(lagging.seq, leader.seq);
  assert.deepEqual(lagging.events, leader.events);
  assert.deepEqual(lagging.getAccount(alice), leader.getAccount(alice));
  assert.deepEqual(lagging.getAccount(bob), leader.getAccount(bob));
  assert.deepEqual((await cluster.storages.get('raft-2').load()).snapshot.data.events, leader.events);

  cluster.setDrop(null);
  await cluster.run(() => leader.deposit(bob, 5n), 400);
  assert.equal(leader.raft.log.length, 1);
  const replayLedger = new RaftLedgerReplica({
    id: 'raft-0',
    peers: cluster.ids,
    storage: cluster.storages.get('raft-0'),
    ledgerSeed: new Uint8Array(32).fill(7),
  });
  await replayLedger.init(0);
  assert.equal(replayLedger.raft.snapshotIndex, snapshotInfo.snapshotIndex);
  assert.equal(replayLedger.raft.log.length, 1);
  assert.equal(replayLedger.seq, leader.seq);
  assert.deepEqual(replayLedger.events, leader.events);
  assert.deepEqual(replayLedger.getAccount(bob), leader.getAccount(bob));
  await replayLedger.close();

  const badSeed = new RaftLedgerReplica({
    id: 'raft-0',
    peers: cluster.ids,
    storage: cluster.storages.get('raft-0'),
    ledgerSeed: new Uint8Array(32).fill(9),
  });
  await assert.rejects(() => badSeed.init(0),
    (e) => e instanceof LedgerRaftError && e.code === 'BAD_SNAPSHOT' && /identity/.test(e.message));
});
test('settleSession leader injects deterministic nowMs into Raft command for all replicas', async () => {
  assert.deepEqual(prepareWriteArgs('settleSession', ['sid', { endBlock: 'ab' }], 1234)[1],
    { endBlock: 'ab', nowMs: 1234 });
  assert.equal(prepareWriteArgs('settleSession', ['sid', { nowMs: 99 }], 1234)[1].nowMs, 99);
  assert.deepEqual(prepareWriteArgs('settleSession', ['sid'], 1234)[1], { nowMs: 1234 });

  const leader = new RaftLedgerReplica({
    id: 'raft-0', peers: ['raft-0'], clock: () => 7777, ledgerSeed: new Uint8Array(32).fill(11),
  });
  let proposedCmd = null;
  Object.defineProperty(leader.raft, 'isLeader', { value: true, configurable: true });
  leader.raft.propose = async (command) => { proposedCmd = command; return { ok: true }; };
  leader.ledger.settleSession = (sid, opts) => ({ sid, nowMs: opts.nowMs });
  await leader.settleSession('sid1', { endBlock: 'cd' });
  assert.ok(proposedCmd, 'leader proposed settleSession command');
  assert.deepEqual(decodeValue(proposedCmd.args)[1].nowMs, 7777, 'replicated command carries leader clock nowMs');

  const results = [];
  for (const localClock of [1111, 99999999]) {
    const follower = new RaftLedgerReplica({
      id: 'raft-f', peers: ['raft-0', 'raft-f'], clock: () => localClock, ledgerSeed: new Uint8Array(32).fill(11),
    });
    follower.ledger.settleSession = (sid, opts) => ({ sid, nowMs: opts.nowMs });
    results.push(follower._applyEntry({ command: proposedCmd }));
    await follower.close();
  }
  await leader.close();
  assert.deepEqual(results, [{ sid: 'sid1', nowMs: 7777 }, { sid: 'sid1', nowMs: 7777 }],
    'every replica executes settleSession with the same replicated timestamp');
});
