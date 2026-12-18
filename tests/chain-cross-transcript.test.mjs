import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROOM_DUEL_PARAMS,
  buildRoomChainSession,
} from '../src/chain/room-chain.js';
import { normalizePartyInput } from '../src/chain/party-input.js';
import {
  CROSS_INPUT_TRANSCRIPT_VERSION,
  MAX_CROSS_TRANSCRIPT_ENTRIES,
  DuelMatchBridge,
  digestJointPayloadPair,
  updateJointTranscriptDigest,
} from '../src/chain/duel-match.js';

test('joint transcript digest helpers are deterministic, ordered and strict', () => {
  const p0 = new Uint8Array([1, 2, 3]);
  const p1 = new Uint8Array([4, 5]);
  const d = digestJointPayloadPair([p0, p1]);
  assert.match(d, /^[0-9a-f]{64}$/);
  assert.equal(digestJointPayloadPair([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]), d);
  assert.notEqual(digestJointPayloadPair([p1, p0]), d, 'player order is bound into the payload digest');
  assert.notEqual(digestJointPayloadPair([new Uint8Array([1, 2, 3]), new Uint8Array([4, 6])]), d);
  assert.throws(() => digestJointPayloadPair(null), /two Uint8Array entries/);
  assert.throws(() => digestJointPayloadPair([p0]), /two Uint8Array entries/);
  assert.throws(() => digestJointPayloadPair([p0, 'x']), /two Uint8Array entries/);

  const entry = {
    epoch: 3,
    planId: 'a'.repeat(64),
    stateRootBefore: 'b'.repeat(64),
    stateRootAfter: 'c'.repeat(64),
    payloadDigest: d,
    consumed: [2, 1],
    bySource: [{ turn: 1, render: 1 }, { turn: 1, render: 0 }],
    byOp: [
      { roll: 1, useItem: 0, shopBuy: 0, mgInput: 1 },
      { roll: 0, useItem: 0, shopBuy: 1, mgInput: 0 },
    ],
  };
  const zero = '00'.repeat(32);
  const h1 = updateJointTranscriptDigest(zero, entry);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(updateJointTranscriptDigest(zero, entry), h1);
  assert.equal(updateJointTranscriptDigest(null, entry), h1, 'null previous digest starts from zero');
  assert.equal(updateJointTranscriptDigest('not-a-digest', entry), h1, 'malformed previous digest starts from zero');
  assert.notEqual(updateJointTranscriptDigest('1'.repeat(64), entry), h1, 'previous digest is chained');
  assert.notEqual(updateJointTranscriptDigest(zero, { ...entry, epoch: 4 }), h1, 'entry content is bound');
  assert.notEqual(updateJointTranscriptDigest(zero, { ...entry, consumed: [1, 2] }), h1, 'usage counters are bound');
  assert.equal(CROSS_INPUT_TRANSCRIPT_VERSION, 1);
  assert.equal(MAX_CROSS_TRANSCRIPT_ENTRIES, 128);
});

test('DuelMatchBridge exposes a neutral empty transcript before any joint epoch', () => {
  const descriptor = buildRoomChainSession({
    roomId: 'duel-transcript-empty',
    peerIds: ['p0', 'p1', 'p2', 'p3'],
    params: ROOM_DUEL_PARAMS,
  });
  const fakeNode = { handleMessage() {} };
  const bridge = new DuelMatchBridge({
    descriptor,
    localPeerId: 'p0',
    playerId: 0,
    node: fakeNode,
    sendTx() {},
  });
  const tr = bridge.transcript();
  assert.deepEqual(tr, {
    version: CROSS_INPUT_TRANSCRIPT_VERSION,
    digest: null,
    jointEpochs: 0,
    entries: [],
    inputWindows: {
      frozenEpochs: 0,
      frozenRecords: 0,
      frozenBySource: { turn: 0, render: 0 },
      frozenByOp: { roll: 0, useItem: 0, shopBuy: 0, mgInput: 0 },
      plannedEpochs: 0,
      jointWithInput: 0,
      jointWithTurn: 0,
      jointWithRender: 0,
      jointConsumed: 0,
      jointConsumedBySource: { turn: 0, render: 0 },
      leftoverCarried: 0,
      leftoverMax: 0,
    },
  });
  tr.entries.push({ epoch: 999 });
  tr.inputWindows.frozenBySource.turn = 7;
  const again = bridge.transcript();
  assert.equal(again.entries.length, 0, 'transcript snapshot returns defensive copies');
  assert.equal(again.inputWindows.frozenBySource.turn, 0, 'window counters are copied');
  const st = bridge.stats();
  assert.equal(st.crossPeerInputEnabled, false);
  assert.equal(st.crossPeerTranscript.version, CROSS_INPUT_TRANSCRIPT_VERSION);
  assert.equal(st.crossPeerTranscript.digest, null);
  assert.equal(st.crossPeerTranscript.jointEpochs, 0);
  assert.equal(st.inputWindows.frozenEpochs, 0);
});

test('DuelMatchBridge preserves overflow leftovers and dedupes recovered prefetched windows', () => {
  const descriptor = buildRoomChainSession({
    roomId: 'duel-transcript-overflow',
    peerIds: ['p0', 'p1', 'p2', 'p3'],
    params: ROOM_DUEL_PARAMS,
  });
  const bridge = new DuelMatchBridge({
    descriptor,
    localPeerId: descriptor.players[0].peerId,
    playerId: 0,
    node: { handleMessage() {} },
    sendTx() {},
    crossPeerInput: true,
    sendInput() {},
    maxInputsPerEpoch: 2,
  });
  const records = Array.from({ length: 5 }, (_, i) => normalizePartyInput(
    i % 2 === 0
      ? { source: 'turn', op: 'roll' }
      : { source: 'render', op: 'mgInput', mgId: 'tug-war', mgIndex: 0, input: { action: true } },
  ));
  let takeCalls = 0;
  bridge.partyInputFeed = {
    take(n) {
      takeCalls += 1;
      assert.ok(n > 0);
      return [];
    },
  };
  bridge._crossLeftover = records.slice();
  bridge._prepareCrossEpoch(5, 0);
  assert.equal(takeCalls, 0, 'a full leftover window must not pull from the feed');
  assert.deepEqual(bridge._crossInput.localRecords(5), records.slice(0, 2));
  assert.equal(bridge._crossLeftover.length, 3, 'overflow stays queued instead of being dropped');
  assert.deepEqual(bridge.stats().inputWindows, {
    frozenEpochs: 1,
    frozenRecords: 2,
    frozenBySource: { turn: 1, render: 1 },
    frozenByOp: { roll: 1, useItem: 0, shopBuy: 0, mgInput: 1 },
    plannedEpochs: 0,
    jointWithInput: 0,
    jointWithTurn: 0,
    jointWithRender: 0,
    jointConsumed: 0,
    jointConsumedBySource: { turn: 0, render: 0 },
    leftoverCarried: 5,
    leftoverMax: 5,
  });
  bridge._prepareCrossEpoch(6, 10);
  assert.deepEqual(bridge._crossInput.localRecords(6), records.slice(2, 4));
  assert.equal(bridge._crossLeftover.length, 1);

  // A recovered skipped epoch is already folded into the leftover; finish salvage must not add it twice.
  bridge._crossInput.freezeLocal(7, records.slice(0, 1), 20);
  bridge._prefetchedEpochs.add(7);
  bridge._recoverCrossEpoch(7);
  assert.equal(bridge._crossLeftover.length, 2);
  bridge._salvageUnusedPrefetched();
  assert.equal(bridge._crossLeftover.length, 2, 'recovered window records are not salvaged twice');
  assert.equal(bridge._crossLeftover[0].op, records[0].op);
});