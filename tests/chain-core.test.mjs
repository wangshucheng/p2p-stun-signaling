import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bytesToHex, hexToBytes, utf8, concatBytes, bytesEqual,
} from '../src/chain/bytes.js';
import { blake3 as blake3Raw } from '../src/chain/blake3.js';
import { merkleProofFromNodes } from '../src/chain/state.js';
import {
  DUEL_HAND_LIMIT, DUEL_MAX_TURNS, CARD_EFFECTS, OP,
  createDeckOpenings, createInitialDuelState, serializeCoreState, deserializeCoreState,
  cloneDuelState, applyDuelFrame, executeDuelEpoch, duelStateRoot, duelShardRoots,
  encodePlayAction, decodePlayAction, encodeDrawAction, encodePlayerPayload, decodePlayerPayload,
  encodePassAction, emptyPlayerPayload, DuelCore, buildPlayerHandout,
} from '../src/chain/core.js';
import { diffShards } from '../src/chain/state.js';
import { planEpochPayloads } from '../src/chain/simulation.js';

function setup(dealSeed = 'core-test-deal') {
  const deck = createDeckOpenings(dealSeed);
  const leafMap = new Map();
  deck.openings.forEach((o, index) => {
    leafMap.set(bytesToHex(deck.leaves[index]), {
      index, cardId: o.cardId, nonce: o.nonce, proof: merkleProofFromNodes(deck.leaves, index),
    });
  });
  const state = createInitialDuelState({ sessionId: '00112233445566778899aabbccddeeff', seed: 'core-test-seed', deck });
  return { deck, leafMap, state };
}

function playActionFor(state, playerId, slot, leafMap, { tamperProof = false } = {}) {
  const leafHex = state.hands[playerId][slot];
  const op = leafMap.get(leafHex);
  if (!op) throw new Error('missing opening');
  const proof = tamperProof ? { ...op.proof, siblings: op.proof.siblings.map((s, i) => (i === 0 ? blake3Raw(utf8('fake')) : s)) } : op.proof;
  return encodePlayAction({ slot, index: op.index, cardId: op.cardId, nonce: op.nonce, proof });
}

test('initial duel state is hash-only and deterministic (I6 hand privacy)', () => {
  const a = setup();
  const b = setup();
  assert.deepEqual(a.state.hands[0], b.state.hands[0]);
  assert.equal(bytesToHex(duelStateRoot(a.state)), bytesToHex(duelStateRoot(b.state)));
  const serialized = bytesToHex(serializeCoreState(a.state));
  const text = new TextDecoder().decode(hexToBytes(serialized));
  assert.equal(text.includes('cardId'), false);
  assert.equal(text.includes('strike'), false);
  assert.equal(text.includes('heavy'), false);
  assert.equal(a.state.hands[0].length, DUEL_HAND_LIMIT);
  assert.equal(a.state.deckLeaves.length, 16);
  for (const h of a.state.hands[0]) assert.equal(h.length, 64);
  const round = deserializeCoreState(serializeCoreState(a.state));
  assert.equal(bytesToHex(duelStateRoot(round)), bytesToHex(duelStateRoot(a.state)));
  // handout contains openings + proofs; miners never receive it
  const handout = buildPlayerHandout(a.deck, '00112233445566778899aabbccddeeff', 'core-test-seed');
  assert.equal(handout.openings.length, 16);
  assert.equal(handout.deckRoot, bytesToHex(a.deck.root));
});

test('sharded state root localizes changes to specific subsystems', () => {
  const { state } = setup('shards-deal');
  const base = duelShardRoots(state);
  const s1 = cloneDuelState(state); s1.hp[0] -= 1n;
  assert.deepEqual(diffShards(base, duelShardRoots(s1)), ['units']);
  const s2 = cloneDuelState(state); s2.hands[0].push(bytesToHex(blake3Raw(utf8('extra'))));
  assert.deepEqual(diffShards(base, duelShardRoots(s2)), ['entities']);
  const s2b = cloneDuelState(state); s2b.hands[0][0] = bytesToHex(blake3Raw(utf8('swapped-hash')));
  assert.deepEqual(diffShards(base, duelShardRoots(s2b)), ['hand']);
  const s3 = cloneDuelState(state); s3.drawCursor += 1;
  assert.deepEqual(diffShards(base, duelShardRoots(s3)), ['entities', 'map']);
  const s4 = cloneDuelState(state); s4.turn.turnsTaken += 1;
  assert.deepEqual(diffShards(base, duelShardRoots(s4)), ['turn']);
  const s5 = cloneDuelState(state); s5.rngCounter += 1;
  assert.deepEqual(diffShards(base, duelShardRoots(s5)), ['rng']);
  assert.deepEqual(diffShards(base, base), []);
  assert.notEqual(bytesToHex(duelStateRoot(s1)), bytesToHex(duelStateRoot(state)));
});

test('play action: valid opening beats hp, bad proof rejected, out-of-turn input ignored', () => {
  const { state, leafMap } = setup('play-deal');
  const action0 = playActionFor(state, 0, 0, leafMap);
  const decoded = decodePlayAction(action0);
  assert.equal(decoded.cardId, leafMap.get(state.hands[0][0]).cardId);
  const payload = encodePlayerPayload([action0], 1);
  const res = executeDuelEpoch(state, { k: 1, playerPayloads: [payload, emptyPlayerPayload(1)], epoch: 0 });
  assert.equal(res.results[0].applied, 'play');
  assert.equal(res.state.turn.current, 1);
  assert.equal(res.state.hands[0].length, DUEL_HAND_LIMIT - 1);
  assert.equal(res.state.turn.turnsTaken, 1);
  assert.equal(res.finished, false);
  assert.equal(bytesEqual(res.stateRoot, duelStateRoot(res.state)), true);

  // bad Merkle proof -> invalid, hand/HP unchanged
  const { state: s2, leafMap: lm2 } = setup('play-deal');
  const bad = playActionFor(s2, 0, 0, lm2, { tamperProof: true });
  const r2 = executeDuelEpoch(s2, { k: 1, playerPayloads: [encodePlayerPayload([bad], 1), emptyPlayerPayload(1)], epoch: 0 });
  assert.equal(r2.results[0].applied, 'invalid');
  assert.match(r2.results[0].reason, /proof/);
  assert.equal(r2.state.hands[0].length, DUEL_HAND_LIMIT);
  assert.deepEqual(r2.state.hp, s2.hp);
  assert.equal(r2.state.turn.turnsTaken, 0);

  // out-of-turn P1 input on frame 0 is ignored (P0 acts)
  const { state: s3, leafMap: lm3 } = setup('play-deal');
  const p1Action = playActionFor(s3, 1, 0, lm3);
  const r3 = executeDuelEpoch(s3, { k: 1, playerPayloads: [emptyPlayerPayload(1), encodePlayerPayload([p1Action], 1)], epoch: 0 });
  assert.equal(r3.results[0].applied, 'noop');
  assert.equal(r3.state.hands[1].length, DUEL_HAND_LIMIT);
});

test('draw requires next deck index + valid proof; pass ends turn; k-frame script', () => {
  const { state, leafMap } = setup('draw-deal');
  const play0 = playActionFor(state, 0, 0, leafMap);
  const pass1 = encodePassAction();
  const drawIndex = state.drawCursor;
  const nextOpening = leafMap.get(state.deckLeaves[drawIndex]);
  assert.ok(nextOpening);
  const draw = encodeDrawAction({ index: nextOpening.index, cardId: nextOpening.cardId, nonce: nextOpening.nonce, proof: nextOpening.proof });
  const p0Frames = [play0, new Uint8Array(0), draw];
  const p1Frames = [new Uint8Array(0), pass1, new Uint8Array(0)];
  const res = executeDuelEpoch(state, {
    k: 3,
    playerPayloads: [encodePlayerPayload(p0Frames, 3), encodePlayerPayload(p1Frames, 3)],
    epoch: 0,
  });
  assert.deepEqual(res.results.map((r) => r.applied), ['play', 'pass', 'draw']);
  assert.equal(res.state.drawCursor, drawIndex + 1);
  assert.equal(res.state.hands[0].length, DUEL_HAND_LIMIT);
  assert.equal(res.state.turn.current, 0);
  assert.equal(res.state.turn.turnsTaken, 2);

  // wrong deck index is rejected
  const badDraw = encodeDrawAction({ index: drawIndex + 1, cardId: nextOpening.cardId, nonce: nextOpening.nonce, proof: nextOpening.proof });
  const r2 = executeDuelEpoch(state, { k: 1, playerPayloads: [encodePlayerPayload([badDraw], 1), emptyPlayerPayload(1)], epoch: 0 });
  assert.equal(r2.results[0].applied, 'invalid');
});

test('malformed signed payload is discarded as empty input with inputErrors (player violation)', () => {
  const { state } = setup('malformed-deal');
  const res = executeDuelEpoch(state, {
    k: 2, playerPayloads: [utf8('not-a-valid-payload'), emptyPlayerPayload(2)], epoch: 0,
  });
  assert.ok(res.inputErrors[0]);
  assert.equal(res.inputErrors[1], null);
  assert.equal(res.results.length, 2);
  assert.equal(res.results.every((r) => r.applied === 'noop'), true);
  assert.equal(res.state.hands[0].length, DUEL_HAND_LIMIT);
  const decoded = decodePlayerPayload(encodePlayerPayload([new Uint8Array([1, 2]), encodePassAction()], 2), 2);
  assert.equal(decoded.length, 2);
});

test('deterministic full duel via planner reaches finish; repeat yields identical root sequence', () => {
  const run = () => {
    const { state, leafMap } = setup('full-deal-1');
    let current = state;
    const roots = [bytesToHex(duelStateRoot(current))];
    let epoch = 0;
    while (!current.finished && epoch < DUEL_MAX_TURNS * 2) {
      const plan = planEpochPayloads(current, 4, leafMap);
      const exec = executeDuelEpoch(cloneDuelState(current), { k: 4, playerPayloads: plan.payloads, epoch });
      assert.equal(bytesToHex(exec.stateRoot), bytesToHex(duelStateRoot(plan.nextState)));
      current = exec.state;
      roots.push(bytesToHex(exec.stateRoot));
      epoch += 1;
    }
    return { roots, state: current, epochs: epoch };
  };
  const a = run();
  const b = run();
  assert.equal(a.state.finished, true);
  assert.ok(a.state.turn.turnsTaken <= DUEL_MAX_TURNS);
  assert.ok(a.state.winner === 0 || a.state.winner === 1 || a.state.resultCode === 2);
  assert.deepEqual(a.roots, b.roots);
  assert.deepEqual(a.state, b.state);
  assert.deepEqual(a.state, deserializeCoreState(serializeCoreState(a.state)));

  const core = new DuelCore(setup('full-deal-1').state);
  assert.equal(core.stateRootHex(), a.roots[0]);
  const plan = planEpochPayloads(core.snapshot(), 4, setup('full-deal-1').leafMap);
  const out = core.applyEpoch(0, 4, plan.payloads);
  assert.equal(bytesToHex(out.stateRoot), bytesToHex(duelStateRoot(plan.nextState)));
  const fromBytes = DuelCore.fromGenesisStateBytes(serializeCoreState(setup('full-deal-1').state));
  assert.equal(fromBytes.stateRootHex(), a.roots[0]);
});

test('damage, shield and heal card effects are integer fixed-point and deterministic', () => {
  assert.equal(CARD_EFFECTS.strike.kind, 'damage');
  const { state, leafMap } = setup('effects-deal');
  const s = cloneDuelState(state);
  const before = s.hp[1];
  const action = playActionFor(s, 0, 0, leafMap);
  const cardId = leafMap.get(s.hands[0][0]).cardId;
  const res = applyDuelFrame(s, [action, new Uint8Array(0)], { epoch: 0, frame: 0 });
  assert.equal(res.applied, 'play');
  const eff = CARD_EFFECTS[cardId];
  if (eff.kind === 'damage' || eff.kind === 'pierce' || eff.kind === 'drain') {
    assert.ok(s.hp[1] <= before);
    if (eff.kind !== 'drain') assert.equal(before - s.hp[1], eff.amountQ);
  }
  if (eff.kind === 'heal') assert.ok(s.hp[0] >= state.hp[0]);
  assert.equal(typeof s.hp[0], 'bigint');
});