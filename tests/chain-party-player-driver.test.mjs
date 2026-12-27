import test from 'node:test';
import assert from 'node:assert/strict';
import { computePartyTxPair, PartyPlayerDriver } from '../src/chain/party-player-driver.js';
import {
  decodeTxCommit, decodeTxReveal, computeCommitHash, TX_COMMIT_SIZE, TX_REVEAL_OVERHEAD, signFeeRecord,
} from '../src/chain/protocol.js';
import { blake3 } from '../src/chain/blake3.js';
import { keyPairFromSeed, verifyBytes } from '../src/chain/keys-pure.js';
import { bytesEqual, bytesToHex, utf8 } from '../src/chain/bytes.js';

test('computePartyTxPair: decodable signed commit/reveal, deterministic nonce, explicit nonce16', () => {
  const sessionId = Uint8Array.from({ length: 16 }, (_, i) => 0x40 + i);
  const seed = new Uint8Array(32).fill(9);
  const kp = keyPairFromSeed(seed);
  const payloadBytes = utf8('party-payload-5');
  const a = computePartyTxPair({ sessionId, epoch: 7, playerId: 5, payloadBytes, seed });
  const b = computePartyTxPair({ sessionId, epoch: 7, playerId: 5, payloadBytes, seed });
  assert.equal(a.commitTxBytes.length, TX_COMMIT_SIZE);
  assert.equal(a.revealTxBytes.length, TX_REVEAL_OVERHEAD + payloadBytes.length);
  assert.equal(bytesToHex(a.commitTxBytes), bytesToHex(b.commitTxBytes));
  assert.equal(bytesToHex(a.revealTxBytes), bytesToHex(b.revealTxBytes));
  assert.equal(a.nonce.length, 16);
  assert.equal(bytesToHex(a.nonce), bytesToHex(b.nonce));

  const commit = decodeTxCommit(a.commitTxBytes);
  assert.equal(commit.playerId, 5);
  assert.equal(commit.epoch, 7);
  assert.deepEqual(Array.from(commit.sessionId), Array.from(sessionId));
  assert.deepEqual(Array.from(commit.commit), Array.from(a.commit32));
  assert.equal(verifyBytes(kp.publicKey, commit.preimage, commit.sig), true);

  const reveal = decodeTxReveal(a.revealTxBytes);
  assert.equal(reveal.playerId, 5);
  assert.equal(reveal.epoch, 7);
  assert.deepEqual(Array.from(reveal.payload), Array.from(payloadBytes));
  assert.deepEqual(Array.from(reveal.nonce), Array.from(a.nonce));
  assert.equal(verifyBytes(kp.publicKey, reveal.preimage, reveal.sig), true);
  assert.deepEqual(
    Array.from(computeCommitHash(sessionId, 7, 5, payloadBytes, reveal.nonce)),
    Array.from(commit.commit),
  );

  const nonce16 = new Uint8Array(16).fill(0xab);
  const c = computePartyTxPair({ sessionId, epoch: 7, playerId: 5, payloadBytes, seed, nonce16 });
  assert.deepEqual(Array.from(c.nonce), Array.from(nonce16));
  const revealC = decodeTxReveal(c.revealTxBytes);
  assert.deepEqual(Array.from(revealC.nonce), Array.from(nonce16));
  assert.notEqual(bytesToHex(c.commitTxBytes), bytesToHex(a.commitTxBytes));
});

function makeStubChain(overrides = {}) {
  return {
    sessionId: new Uint8Array(16).fill(0x22),
    nextEpoch: 0,
    confirmedState: { marker: 'base' },
    blocks: [],
    ...overrides,
  };
}

test('driver timing: commit cadence, reveal after revealDelay, explicit count caps and bounded retryWindowMs', () => {
  const chain = makeStubChain();
  const sent = [];
  const driver = new PartyPlayerDriver({
    pid: 3,
    seed: new Uint8Array(32).fill(4),
    chainClient: chain,
    buildPayload: (epoch) => ({ payloadBytes: utf8(`p-${epoch}`), takenOps: [] }),
    sendTx: (bytes, kind, meta) => sent.push({ bytes: new Uint8Array(bytes), kind, meta }),
    params: { wcMs: 100, wrMs: 60, k: 4 },
    retryIntervalMs: 45,
    maxCommitSends: 2,
    maxRevealSends: 3,
  });
  assert.equal(driver.nextEpoch, 0);
  driver.tick(0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'commit');
  assert.deepEqual(sent[0].meta, { epoch: 0, playerId: 3 });
  driver.tick(10);
  assert.equal(sent.length, 1, 'retryIntervalMs throttles retries');
  driver.tick(50);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].kind, 'commit');
  assert.equal(bytesToHex(sent[1].bytes), bytesToHex(sent[0].bytes), 'commit retries are byte-identical');
  assert.equal(sent.filter((s) => s.kind === 'reveal').length, 0);
  driver.tick(60);
  const reveals = sent.filter((s) => s.kind === 'reveal');
  assert.equal(reveals.length, 1);
  assert.deepEqual(reveals[0].meta, { epoch: 0, playerId: 3 });
  const commit = decodeTxCommit(sent[0].bytes);
  const reveal = decodeTxReveal(reveals[0].bytes);
  assert.deepEqual(
    Array.from(computeCommitHash(chain.sessionId, 0, 3, reveal.payload, reveal.nonce)),
    Array.from(commit.commit),
  );
  driver.tick(150);
  assert.equal(sent.filter((s) => s.kind === 'commit').length, 2, 'explicit maxCommitSends=2 caps commits even inside retryWindowMs');
  driver.tick(300);
  assert.equal(sent.filter((s) => s.kind === 'reveal').length, 3, 'explicit maxRevealSends=3 caps reveals');
  driver.tick(900);
  assert.equal(sent.filter((s) => s.kind === 'reveal').length, 3, 'reveal cap holds');

  // Default driver keeps re-sending frozen commit/reveal while epoch stays unconfirmed (no arbitrary short cutoff).
  const lateChain = makeStubChain();
  const lateSent = [];
  const lateDriver = new PartyPlayerDriver({
    pid: 1,
    seed: new Uint8Array(32).fill(6),
    chainClient: lateChain,
    buildPayload: (epoch) => ({ payloadBytes: utf8(`late-${epoch}`), takenOps: [] }),
    sendTx: (bytes, kind) => lateSent.push({ kind, bytes: new Uint8Array(bytes) }),
    params: { wcMs: 80, wrMs: 80, k: 4, proposeTimeoutMs: 100, voteTimeoutMs: 100, maxView: 3 },
  });
  for (let t = 0; t <= 6000; t += 25) lateDriver.tick(t); // 6s stall > any fixed 2.4s retryWindowMs
  const lateCommits = lateSent.filter((s) => s.kind === 'commit');
  const lateReveals = lateSent.filter((s) => s.kind === 'reveal');
  assert.ok(lateCommits.length > 10 && lateReveals.length > 10, 'commits/reveals keep flowing while epoch 0 is still unconfirmed');
  assert.ok(lateSent.some((s, i) => s.kind === 'commit' && i > lateSent.length - 20), 'commits still sent near t=6000ms');
  for (const c of lateCommits) assert.equal(bytesToHex(c.bytes), bytesToHex(lateCommits[0].bytes), 'all retries byte-identical frozen commit');
  // Once game finished block is observed, all sends stop immediately.
  lateSent.length = 0;
  lateChain.blocks.push({ finished: true });
  lateDriver.tick(6050);
  assert.equal(lateDriver.finished, true);
  assert.equal(lateSent.length, 0, 'no sends after finished block observed');
  // Also respects explicit finite retryWindowMs override when caller sets one.
  const winSent = [];
  const winDriver = new PartyPlayerDriver({
    pid: 0, seed: new Uint8Array(32).fill(7), chainClient: makeStubChain(),
    buildPayload: () => ({ payloadBytes: new Uint8Array(0), takenOps: [] }),
    sendTx: (bytes, kind) => winSent.push(kind),
    params: { wcMs: 80, k: 4 }, retryWindowMs: 200,
  });
  for (let t = 0; t <= 1000; t += 20) winDriver.tick(t);
  assert.equal(winSent.length > 0, true);
  winSent.length = 0;
  winDriver.tick(1500);
  assert.equal(winSent.length, 0, 'explicit retryWindowMs override still bounds retries');
});

test('maxCommitSends explicit cap inside open window and stop immediately on epoch advance', () => {
  const capSent = [];
  const capped = new PartyPlayerDriver({
    pid: 0,
    seed: new Uint8Array(32).fill(5),
    chainClient: makeStubChain(),
    buildPayload: () => ({ payloadBytes: new Uint8Array(0), takenOps: [] }),
    sendTx: (bytes, kind) => capSent.push(kind),
    params: { wcMs: 1000, k: 4, proposeTimeoutMs: 300, voteTimeoutMs: 300 },
    retryIntervalMs: 10,
    maxCommitSends: 3,
    revealDelayMs: 500,
  });
  for (const t of [0, 10, 20, 30, 40, 50]) capped.tick(t);
  assert.equal(capSent.filter((k) => k === 'commit').length, 3);
  assert.equal(capSent.filter((k) => k === 'reveal').length, 0);
  capped.tick(500);
  assert.equal(capSent.filter((k) => k === 'reveal').length, 1);
});

test('frozen plan per epoch: new ops during an unconfirmed epoch do not change commit bytes', () => {
  const chain = makeStubChain();
  const sent = [];
  let builds = 0;
  const driver = new PartyPlayerDriver({
    pid: 0,
    seed: new Uint8Array(32).fill(6),
    chainClient: chain,
    buildPayload: (epoch, base, d) => {
      builds += 1;
      const taken = d.pendingBoardOps.slice(0, 2);
      return { payloadBytes: utf8(`epoch:${epoch}:ops:${taken.length}`), takenOps: taken };
    },
    sendTx: (bytes, kind) => sent.push({ bytes: new Uint8Array(bytes), kind }),
    params: { wcMs: 200, k: 4 },
    retryIntervalMs: 10,
    revealDelayMs: 120,
  });
  driver.enqueueBoardOps([{ op: 1 }, { op: 2 }, { op: 3 }]);
  driver.tick(0);
  driver.enqueueBoardOps([{ op: 4 }, { op: 5 }]);
  driver.tick(20);
  driver.tick(30);
  driver.tick(120);
  assert.equal(builds, 1, 'payload built exactly once for epoch 0');
  const commits = sent.filter((s) => s.kind === 'commit');
  assert.ok(commits.length >= 3);
  for (const c of commits) assert.equal(bytesToHex(c.bytes), bytesToHex(commits[0].bytes));
  // pendingBoardOps kept the 3 un-taken ops until confirmation.
  assert.deepEqual(driver.pendingBoardOps, [{ op: 3 }, { op: 4 }, { op: 5 }]);
});

test('notifyConfirmedBlock: mismatched payload requeues taken ops at head; matched payload consumes them', () => {
  const chain = makeStubChain();
  const sent = [];
  const driver = new PartyPlayerDriver({
    pid: 1,
    seed: new Uint8Array(32).fill(7),
    chainClient: chain,
    buildPayload: (epoch, base, d) => {
      const taken = d.pendingBoardOps.slice(0, 2);
      return { payloadBytes: utf8(`plan:${epoch}:${taken.length}`), takenOps: taken };
    },
    sendTx: (bytes, kind) => sent.push({ bytes, kind }),
    params: { wcMs: 200, k: 4 },
    revealDelayMs: 100,
  });
  const ops = [{ op: 'a' }, { op: 'b' }, { op: 'c' }, { op: 'd' }, { op: 'e' }];
  driver.enqueueBoardOps(ops);
  driver.tick(0);
  assert.deepEqual(driver.pendingBoardOps, [{ op: 'c' }, { op: 'd' }, { op: 'e' }]);
  assert.equal(sent.filter((s) => s.kind === 'commit').length, 1);
  driver.tick(100);
  assert.equal(sent.filter((s) => s.kind === 'reveal').length, 1);
  const reveal = decodeTxReveal(sent.find((s) => s.kind === 'reveal').bytes);
  const plannedPayload = reveal.payload;

  // Older block epoch is ignored and does not disturb the active plan.
  driver.notifyConfirmedBlock({ epoch: -1, payloads: [] });
  driver.notifyConfirmedBlock({ epoch: 0, payloads: [new Uint8Array(0), new Uint8Array(0)] });
  // Mismatch at our seat: taken ops go back to the head in original order.
  assert.deepEqual(driver.pendingBoardOps, ops);
  // Epoch advanced → next tick plans epoch 1.
  chain.nextEpoch = 1;
  const sentBefore = sent.length;
  driver.tick(110);
  assert.equal(sent.length, sentBefore + 1);
  const commitEpoch1 = decodeTxCommit(sent[sent.length - 1].bytes);
  assert.equal(commitEpoch1.epoch, 1);
  driver.tick(215);
  const reveals1 = sent.filter((s) => s.kind === 'reveal');
  const reveal1 = decodeTxReveal(reveals1[reveals1.length - 1].bytes);
  assert.equal(reveal1.epoch, 1);
  assert.equal(bytesEqual(reveal1.payload, utf8(`plan:1:2`)), true);
  assert.deepEqual(driver.pendingBoardOps, [{ op: 'c' }, { op: 'd' }, { op: 'e' }]);

  // Matching payload: ops were really included so nothing is requeued.
  driver.notifyConfirmedBlock({ epoch: 1, payloads: [new Uint8Array(0), reveal1.payload] });
  assert.deepEqual(driver.pendingBoardOps, [{ op: 'c' }, { op: 'd' }, { op: 'e' }]);
  chain.nextEpoch = 2;
  driver.tick(300);
  assert.equal(driver.maskRing.length, 0);
  void plannedPayload;
});

test('finished block stops all sends; reset re-arms the driver and keeps pending ops', () => {
  const chain = makeStubChain();
  const sent = [];
  const driver = new PartyPlayerDriver({
    pid: 0,
    seed: new Uint8Array(32).fill(8),
    chainClient: chain,
    buildPayload: (epoch, base, d) => ({ payloadBytes: utf8(`e${epoch}`), takenOps: d.pendingBoardOps.slice(0, 1) }),
    sendTx: (bytes, kind) => sent.push({ bytes, kind }),
    params: { wcMs: 100, k: 4 },
    revealDelayMs: 50,
  });
  driver.enqueueBoardOps([{ op: 'x' }, { op: 'y' }]);
  driver.pushMaskSample(16, 1000);
  driver.pushMaskSample(99, 1001); // invalid mask ignored
  driver.pushMaskSample(7, 1002);
  assert.deepEqual(driver.maskRing, [{ atMs: 1000, mask: 16 }, { atMs: 1002, mask: 7 }]);
  driver.tick(0);
  chain.blocks.push({ finished: true });
  const before = sent.length;
  driver.tick(20);
  assert.equal(driver.finished, true);
  driver.tick(200);
  assert.equal(sent.length, before);
  assert.deepEqual(driver.pendingBoardOps, [{ op: 'y' }]);

  driver.reset();
  assert.equal(driver.finished, false);
  assert.deepEqual(driver.pendingBoardOps, [{ op: 'y' }]);
  chain.blocks.length = 0;
  driver.tick(300);
  assert.equal(sent.length, before + 1);
  assert.equal(sent[sent.length - 1].kind, 'commit');
});

test('enqueueBoardOps caps at 16 by dropping the oldest; maskRing keeps last 32', () => {
  const driver = new PartyPlayerDriver({
    pid: 0,
    seed: new Uint8Array(32).fill(1),
    chainClient: makeStubChain(),
    buildPayload: () => ({ payloadBytes: new Uint8Array(0), takenOps: [] }),
    sendTx: () => {},
    params: { wcMs: 100, k: 4 },
  });
  for (let i = 0; i < 20; i += 1) driver.enqueueBoardOps([{ n: i }]);
  assert.equal(driver.pendingBoardOps.length, 16);
  assert.equal(driver.pendingBoardOps[0].n, 4);
  assert.equal(driver.pendingBoardOps[15].n, 19);
  for (let i = 0; i < 40; i += 1) driver.pushMaskSample(i % 32, i);
  assert.equal(driver.maskRing.length, 32);
  assert.equal(driver.maskRing[0].atMs, 8);
  assert.equal(driver.maskRing[31].atMs, 39);
});
test('disjoint CommitWindows (miner startup skew > wcMs) all receive player commits/reveals and confirm epoch 0', async () => {
  const { MinerNode, PHASE } = await import('../src/chain/consensus.js');
  const { createPartyEngine, createInitialPartyState, serializePartyState, partyStateRoot, PARTY_RULES_HASH_HEX } = await import('../src/chain/party-engine.js');
  const { encodePartyBoardPayload } = await import('../src/chain/party-payload.js');
  const { encodeGenesisPreimage, encodeGenesis, decodeGenesis, verifyGenesis } = await import('../src/chain/protocol.js');
  const { bytesToHex, hexToBytes } = await import('../src/chain/bytes.js');
  const { signBytes, verifyBytes, keyPairFromSeed } = await import('../src/chain/keys.js');

  const params = { k: 4, wcMs: 80, wrMs: 80, maxView: 3, rewardPerEpoch: 0, proposeTimeoutMs: 120, voteTimeoutMs: 120, heartbeatTimeoutMs: 1000, commitReveal: true, turnBased: false, tExecMs: 20, marginMs: 10 };
  const sessionIdHex = 'b7'.repeat(16);
  const sessionId = hexToBytes(sessionIdHex);
  const pSeeds = [blake3(utf8('disjoint:p0')), blake3(utf8('disjoint:p1'))];
  const mKps = [0, 1, 2, 3].map((id) => keyPairFromSeed(blake3(utf8(`disjoint:m${id}`))));
  const pKps = pSeeds.map((sd) => keyPairFromSeed(sd));
  const engine = createPartyEngine({ sessionId });
  const ps = createInitialPartyState({ seed32: blake3(utf8('disjoint:seed')), sessionIdHex, roster: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], rules: { settings: {}, maxEpochs: 9999 } });
  const psBytes = serializePartyState(ps);
  const gFields = {
    version: 1, sessionId, rulesHash: hexToBytes(PARTY_RULES_HASH_HEX),
    players: pKps.map((kp, pid) => {
      const rec = signFeeRecord({ sessionId, pubkey: kp.publicKey, playerId: pid, kind: pid, amount: 0, nonce: pid + 1 }, (m) => signBytes(kp.privateKey, m));
      return { pubkey: kp.publicKey, feeRecord: rec };
    }),
    miners: mKps.map((kp, id) => ({ id, pubkey: kp.publicKey })),
    initialStateRoot: partyStateRoot(ps), seed: blake3(utf8('disjoint:seed')), params, escrowRef: 'e', initialState: psBytes,
  };
  const pre = encodeGenesisPreimage(gFields);
  const genesis = decodeGenesis(encodeGenesis({ ...gFields, minerSigs: mKps.map((kp, id) => ({ minerId: id, sig: signBytes(kp.privateKey, pre) })) }));
  assert.equal(verifyGenesis(genesis, verifyBytes, 3).ok, true);

  // Two groups with completely disjoint CommitWindows: group {0,1} at [0,80), group {2,3} at [260,340) (skew 260 > wcMs 80).
  const queue = [];
  const nodes = mKps.map((kp, id) => new MinerNode({
    id, sign: (m) => signBytes(kp.privateKey, m), verify: verifyBytes, genesis, engine,
    now: 0, startBarrier: false, maxFutureCommitBufferEpochs: 64, canonicalCommitConvergence: true,
    followProposerHeaderImmediately: true,
    send: (bytes, opts) => {
      const targets = opts && opts.to !== undefined ? [opts.to] : [0, 1, 2, 3].filter((x) => x !== id);
      for (const to of targets) queue.push({ to, bytes: bytes.slice(), from: id });
    },
  }));
  const startAt = [0, 0, 260, 260];
  let now = 0;
  const started = [false, false, false, false];
  // Direct player delivery simulation: each tick of PartyPlayerDriver fans out to miners (like _sendPlayerTx).
  const clients = [0, 1].map((pid) => ({
    sessionId, nextEpoch: 0, confirmedState: engine.deserializeState(psBytes), blocks: [],
  }));
  const drivers = clients.map((cc, pid) => new PartyPlayerDriver({
    pid, seed: pSeeds[pid], chainClient: cc,
    buildPayload: () => ({ payloadBytes: encodePartyBoardPayload([]), takenOps: [] }),
    sendTx: (bytes) => {
      for (const n of nodes) queue.push({ to: n.id, bytes: bytes.slice(), from: 'player' });
    },
    params,
  }));
  const stepMs = 20;
  let frozeBeforeBlock0 = false;
  for (let iter = 0; iter < 150; iter += 1) {
    now += stepMs;
    for (let id = 0; id < 4; id += 1) {
      if (!started[id] && now >= startAt[id]) { nodes[id].start(startAt[id]); started[id] = true; }
    }
    for (const d of drivers) d.tick(now);
    let g = 0;
    while (queue.length && g < 5000) {
      g += 1;
      const m = queue.shift();
      const target = nodes[m.to];
      try { target.handleMessage(m.bytes, typeof m.from === 'number' ? m.from : null); } catch { /* ignore */ }
    }
    for (const n of nodes) if (started[n.id]) n.tick(now);
    for (const cc of clients) {
      const ref = nodes[0].chain.length >= nodes[1].chain.length ? nodes[0].chain : nodes[1].chain;
      while (cc.blocks.length < ref.length) cc.blocks.push(ref[cc.blocks.length]);
      cc.nextEpoch = cc.blocks.length;
    }
    for (const n of nodes) if (n.chain.length === 0 && n.frozenReason) frozeBeforeBlock0 = true;
    if (nodes.every((n) => n.chain.length >= 1)) break;
  }
  assert.equal(frozeBeforeBlock0, false, 'no miner froze at height 0 before confirming block 0');
  assert.ok(nodes.every((n) => n.chain.length >= 1), `all 4 miners confirmed epoch 0 despite disjoint windows: lens=${nodes.map((n) => n.chain.length).join(',')} phases=${nodes.map((n) => n.phase + ':' + n.frozenReason).join(',')}`);
  const blockHashes = nodes.map((n) => bytesToHex(n.chain[0].hash || n.chain[0].headerBytes.slice(0, 16)));
  assert.equal(new Set(blockHashes).size, 1, `all 4 miners agree on block 0 hash: ${blockHashes.join(',')}`);
  assert.equal(bytesToHex(nodes[0].chain[0].commits[0]), bytesToHex(drivers[0]._pair.commit32), 'block 0 carries real pid 0 commit, not emptyCommit');
  assert.equal(bytesToHex(nodes[0].chain[0].commits[1]), bytesToHex(drivers[1]._pair.commit32), 'block 0 carries real pid 1 commit, not emptyCommit');
  void PHASE;
});

function makeBoardCoreChain({ phase = 'playing', turnPhase = 'roll', currentSeat = 0, round = 1, nextEpoch = 0 } = {}) {
  return {
    sessionId: new Uint8Array(16).fill(0x33),
    nextEpoch,
    confirmedState: { core: { phase, turn: { phase: turnPhase }, currentSeat, round } },
    blocks: [],
  };
}

function makeContextAwareDriver(chain) {
  const sent = [];
  const lastBuilt = { taken: null };
  const driver = new PartyPlayerDriver({
    pid: 0,
    seed: new Uint8Array(32).fill(9),
    chainClient: chain,
    buildPayload: (epoch, base, d) => {
      const core = base && base.core;
      if (core && core.turn && core.turn.phase === 'minigame') {
        lastBuilt.taken = [];
        return { payloadBytes: utf8(`mg:${epoch}`), takenOps: null };
      }
      const taken = d.pendingBoardOps.slice(0, 2);
      lastBuilt.taken = taken.slice();
      return { payloadBytes: utf8(`board:${epoch}:${taken.map((o) => o.op).join(',')}`), takenOps: taken };
    },
    sendTx: (bytes, kind) => sent.push({ bytes, kind }),
    params: { wcMs: 200, k: 4 },
    retryIntervalMs: 50,
    revealDelayMs: 80,
  });
  return { driver, sent, lastBuilt };
}

test('B1-A: notifyConfirmedBlock does not requeue takenOps when confirmed block already entered minigame', () => {
  const chain = makeBoardCoreChain({ turnPhase: 'roll' });
  const { driver } = makeContextAwareDriver(chain);
  const opA = { op: 1 }, opB = { op: 2 }, opC = { op: 3 };
  driver.enqueueBoardOps([opA, opB, opC]);
  driver.tick(0);
  assert.deepEqual(driver.pendingBoardOps, [opC]);

  // Confirmed block did not include our payload and advanced the game into a minigame.
  chain.confirmedState = { core: { phase: 'playing', turn: { phase: 'minigame' }, currentSeat: 0, round: 1 } };
  chain.nextEpoch = 1;
  driver.notifyConfirmedBlock({ epoch: 0, payloads: [utf8('other-payload')] });
  assert.equal(driver._plannedEpoch, null);
  assert.deepEqual(driver.pendingBoardOps, [], 'neither requeued taken ops nor pre-existing roll leftovers survive into minigame');
});

test('B1-A: notifyConfirmedBlock requeues same-context ops but drops stale-context ops after turn phase change', () => {
  const chain = makeBoardCoreChain({ turnPhase: 'roll', currentSeat: 0, round: 1 });
  const { driver, lastBuilt } = makeContextAwareDriver(chain);
  const op0 = { op: 1 }, op1 = { op: 1 }, op2 = { op: 2 };
  driver.enqueueBoardOps([op0, op1, op2]);
  driver.tick(0);
  assert.deepEqual(driver.pendingBoardOps, [op2]);

  // Mismatch while still in identical roll context -> all requeued at head in original order.
  driver.notifyConfirmedBlock({ epoch: 0, payloads: [utf8('mismatch')] });
  assert.deepEqual(driver.pendingBoardOps, [op0, op1, op2], 'same board turn context still requeues taken ops');

  // New epoch plan consumes nothing (simulate mismatch on epoch 1 too), then turn moves to shop on another path.
  chain.nextEpoch = 1;
  driver.tick(50);
  const opsBeforeShop = driver.pendingBoardOps.slice();
  chain.confirmedState = { core: { phase: 'playing', turn: { phase: 'shop' }, currentSeat: 0, round: 1 } };
  chain.nextEpoch = 2;
  driver.notifyConfirmedBlock({ epoch: 1, payloads: [utf8('still-mismatch')] });
  assert.deepEqual(driver.pendingBoardOps, [], 'ops tagged with roll context are stale once turn.phase became shop');
  lastBuilt.taken = null;
  driver.tick(100);
  assert.deepEqual(lastBuilt.taken, [], 'next payload built in shop phase contains no stale roll ops');
  assert.ok(opsBeforeShop.length > 0);
});

test('B1-A: tick prunes untaken queued ops when turn context advances before they are packed', () => {
  const chain = makeBoardCoreChain({ turnPhase: 'roll', currentSeat: 0, round: 1 });
  const { driver, lastBuilt } = makeContextAwareDriver(chain);
  driver.enqueueBoardOps([{ op: 1 }, { op: 2 }, { op: 3 }]);
  driver.tick(0);
  assert.equal(driver.pendingBoardOps.length, 1, 'one op left untaken after 2-op pack');

  chain.confirmedState = { core: { phase: 'playing', turn: { phase: 'minigame' }, currentSeat: 0, round: 1 } };
  chain.nextEpoch = 1;
  driver.tick(200);
  assert.deepEqual(driver.pendingBoardOps, [], 'untaken roll ops pruned on entering minigame before buildPayload');
  assert.deepEqual(lastBuilt.taken, []);

  const chain2 = makeBoardCoreChain({ turnPhase: 'roll', currentSeat: 0, round: 1 });
  const d2 = makeContextAwareDriver(chain2);
  d2.driver.enqueueBoardOps([{ op: 2 }, { op: 1 }]);
  chain2.confirmedState = { core: { phase: 'playing', turn: { phase: 'roll' }, currentSeat: 1, round: 1 } };
  chain2.nextEpoch = 1;
  d2.driver.tick(50);
  assert.deepEqual(d2.driver.pendingBoardOps, [], 'ops enqueued for seat 0 roll do not leak into seat 1 turn');
});
