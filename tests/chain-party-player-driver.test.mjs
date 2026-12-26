import test from 'node:test';
import assert from 'node:assert/strict';
import { computePartyTxPair, PartyPlayerDriver } from '../src/chain/party-player-driver.js';
import {
  decodeTxCommit, decodeTxReveal, computeCommitHash, TX_COMMIT_SIZE, TX_REVEAL_OVERHEAD,
} from '../src/chain/protocol.js';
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

test('driver timing: commit cadence within wcMs, reveal after revealDelay, commit cap', () => {
  const chain = makeStubChain();
  const sent = [];
  const driver = new PartyPlayerDriver({
    pid: 3,
    seed: new Uint8Array(32).fill(4),
    chainClient: chain,
    buildPayload: (epoch) => ({ payloadBytes: utf8(`p-${epoch}`), takenOps: [] }),
    sendTx: (bytes, kind, meta) => sent.push({ bytes: new Uint8Array(bytes), kind, meta }),
    params: { wcMs: 100, wrMs: 60, k: 4 },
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
  // revealDelay default = max(30, round(100 * 0.55)) = 55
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
  driver.tick(100); // commit window [0, 100) closed
  assert.equal(sent.filter((s) => s.kind === 'commit').length, 2);
  driver.tick(120);
  assert.equal(sent.filter((s) => s.kind === 'reveal').length, 2);
  driver.tick(180);
  assert.equal(sent.filter((s) => s.kind === 'reveal').length, 3);
  driver.tick(300);
  assert.equal(sent.filter((s) => s.kind === 'reveal').length, 3, 'maxRevealSends caps reveal retries');

  // maxCommitSends cap even when the commit window is still open.
  const capSent = [];
  const capped = new PartyPlayerDriver({
    pid: 0,
    seed: new Uint8Array(32).fill(5),
    chainClient: makeStubChain(),
    buildPayload: () => ({ payloadBytes: new Uint8Array(0), takenOps: [] }),
    sendTx: (bytes, kind) => capSent.push(kind),
    params: { wcMs: 1000, k: 4 },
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