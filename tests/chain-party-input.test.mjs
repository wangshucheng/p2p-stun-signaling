import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PartyInputFeed, normalizePartyInput, partyInputMask, choosePartyInputCandidate,
} from '../src/chain/party-input.js';
import {
  planEpochPayloads, planEpochPayloadsWithPartyInputs,
} from '../src/chain/planner.js';
import { makeSim, submitEpochZeroLatency, nonceFor } from './chain-helpers.mjs';
import { bytesToHex, bytesEqual } from '../src/chain/bytes.js';
import { executeDuelEpoch, duelStateRoot } from '../src/chain/core.js';
import { BROWSER_CHAIN_FILES } from '../src/shared/browser-chain-files.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('PartyInputFeed normalizes real Pummel turn and render inputs with bounded FIFO', () => {
  assert.equal(partyInputMask({ left: true, action: true }), 17);
  assert.equal(partyInputMask(null), 0);
  assert.deepEqual(normalizePartyInput({ source: 'turn', op: 'roll' }), {
    source: 'turn', op: 'roll', itemId: '', targetId: '',
  });
  assert.deepEqual(normalizePartyInput({ source: 'turn', op: 'useItem', itemId: 'hammer', targetId: 'p2' }), {
    source: 'turn', op: 'useItem', itemId: 'hammer', targetId: 'p2',
  });
  assert.deepEqual(normalizePartyInput({ source: 'turn', op: 'shopBuy', itemId: null }), {
    source: 'turn', op: 'shopBuy', itemId: '', targetId: '',
  });
  assert.deepEqual(normalizePartyInput({
    source: 'render', op: 'mgInput', mgId: 'whack', mgIndex: 3,
    input: { right: true, down: true },
  }), { source: 'render', op: 'mgInput', mask: 10, mgId: 'whack', mgIndex: 3 });
  assert.equal(normalizePartyInput({ source: 'turn', op: 'useItem', itemId: '' }), null);
  assert.equal(normalizePartyInput({ source: 'turn', op: 'hack' }), null);
  assert.equal(normalizePartyInput({ source: 'render', op: 'evil' }), null);
  assert.equal(normalizePartyInput(null), null);

  assert.throws(() => new PartyInputFeed({ maxQueue: 0 }), /maxQueue/);
  assert.throws(() => new PartyInputFeed({ maxQueue: 9999 }), /maxQueue/);
  const feed = new PartyInputFeed({ maxQueue: 2 });
  assert.equal(feed.record({ source: 'turn', op: 'roll' }).op, 'roll');
  assert.equal(feed.record({ source: 'render', op: 'mgInput', input: { left: true } }).source, 'render');
  assert.equal(feed.record({ source: 'turn', op: 'useItem', itemId: 'hammer' }).op, 'useItem');
  assert.equal(feed.record({ nonsense: true }), null);
  const stats = feed.stats();
  assert.equal(stats.recorded, 3);
  assert.equal(stats.dropped, 1, 'oldest input dropped when queue overflows');
  assert.equal(stats.rejected, 1);
  assert.equal(stats.queued, 2);
  assert.equal(stats.bySource.turn, 2);
  assert.equal(stats.bySource.render, 1);
  assert.equal(stats.byOp.roll, 1);
  assert.equal(stats.byOp.useItem, 1);
  assert.equal(stats.byOp.mgInput, 1);
  assert.equal(feed.peek().op, 'mgInput');
  const taken = feed.take(1);
  assert.equal(taken.length, 1);
  assert.equal(taken[0].op, 'mgInput');
  assert.equal(feed.takeOne().op, 'useItem');
  assert.equal(feed.takeOne(), null);
  assert.equal(feed.stats().consumed, 2);
  feed.record({ source: 'turn', op: 'roll' });
  assert.equal(feed.clear(), 1);
  assert.equal(feed.stats().queued, 0);

  const candidates = [{ kind: 'play' }, { kind: 'draw' }, { kind: 'pass' }];
  assert.equal(choosePartyInputCandidate({ source: 'turn', op: 'roll' }, candidates, 0, 0), 0);
  assert.equal(choosePartyInputCandidate({ source: 'turn', op: 'shopBuy' }, candidates, 0, 0), 1);
  assert.equal(choosePartyInputCandidate({ source: 'render', op: 'mgInput', mask: 5, mgIndex: 0 }, candidates, 0, 0), 2);
  assert.equal(choosePartyInputCandidate({ source: 'turn', op: 'useItem', itemId: 'x', targetId: '' }, candidates, 0, 0), 0);
  assert.equal(choosePartyInputCandidate({ source: 'turn', op: 'useItem', itemId: 'x', targetId: '' }, [candidates[2]], 0, 0), 0);
  assert.equal(choosePartyInputCandidate(null, candidates, 1, 0), 1);
});

test('party-aware safe planner consumes real inputs and produces legal core-confirmed epochs', () => {
  assert.ok(BROWSER_CHAIN_FILES.includes('party-input.js'), 'party-input.js must be in the browser chain allowlist');
  const sim = makeSim();
  const plain = planEpochPayloads(sim.initialState, sim.params.k, sim.leafOpenings);
  assert.ok(plain && plain.payloads[0] instanceof Uint8Array && plain.payloads[1] instanceof Uint8Array);
  const noInput = planEpochPayloadsWithPartyInputs(sim.initialState, sim.params.k, sim.leafOpenings, {
    playerId: 0, takeInput: () => null,
  });
  assert.equal(noInput.inputUsage.localFrames >= 1, true, 'player 0 plans at least its opening action');
  assert.ok(noInput.inputUsage.localFrames <= sim.params.k);
  assert.equal(noInput.inputUsage.realFrames, 0);
  assert.equal(noInput.inputUsage.fallbackFrames, noInput.inputUsage.localFrames);
  assert.equal(noInput.inputUsage.consumed, 0);
  assert.equal(noInput.inputUsage.byOp.roll || 0, 0);
  assert.throws(() => planEpochPayloadsWithPartyInputs(sim.initialState, 4, sim.leafOpenings, { playerId: 2 }), /playerId/);
  assert.throws(() => planEpochPayloadsWithPartyInputs(sim.initialState, 4, sim.leafOpenings, { takeInput: 'bad' }), /takeInput/);

  const records = [];
  for (let i = 0; i < sim.params.k; i += 1) {
    if (i % 2 === 0) records.push({ source: 'render', op: 'mgInput', input: { action: true }, mgId: 'whack', mgIndex: 1 });
    else records.push({ source: 'turn', op: 'roll' });
  }
  const feed = new PartyInputFeed();
  for (const rec of records) feed.record(rec);
  const withInput = planEpochPayloadsWithPartyInputs(sim.initialState, sim.params.k, sim.leafOpenings, {
    playerId: 0, takeInput: () => feed.takeOne(),
  });
  // The safe planner plans only the local player's guaranteed-legal turn window.
  const realFrames = withInput.inputUsage.localFrames;
  assert.ok(realFrames >= 1 && realFrames <= sim.params.k, `player 0 acts ${realFrames} times with real inputs`);
  assert.equal(withInput.inputUsage.realFrames, realFrames);
  assert.equal(withInput.inputUsage.fallbackFrames, 0);
  assert.equal(withInput.inputUsage.consumed, realFrames);
  const bySource = withInput.inputUsage.bySource.render + withInput.inputUsage.bySource.turn;
  const byOp = Object.values(withInput.inputUsage.byOp).reduce((a, b) => a + b, 0);
  assert.equal(bySource, realFrames);
  assert.equal(byOp, realFrames);
  assert.equal(feed.stats().consumed, realFrames);
  assert.equal(feed.stats().queued, sim.params.k - realFrames);

  // Independent real plans from both players combine into a legal epoch (no invalid frame).
  const feed1 = new PartyInputFeed();
  for (let i = 0; i < sim.params.k; i += 1) feed1.record({ source: 'turn', op: 'useItem', itemId: 'hammer', targetId: 'opp' });
  const plan1 = planEpochPayloadsWithPartyInputs(sim.initialState, sim.params.k, sim.leafOpenings, {
    playerId: 1, takeInput: () => feed1.takeOne(),
  });
  assert.equal(plan1.inputUsage.realFrames, plan1.inputUsage.localFrames);
  assert.ok(plan1.inputUsage.localFrames === 1, 'non-starter plans its single safe frame-1 action');
  const mixed = executeDuelEpoch(sim.initialState, {
    k: sim.params.k,
    playerPayloads: [withInput.payloads[0], plan1.payloads[1]],
    epoch: 0,
  });
  assert.equal(mixed.results.some((r) => r.applied === 'invalid'), false, JSON.stringify(mixed.results));
  assert.equal(mixed.results.some((r) => r.applied === 'play'), true);
  // Same state + same input order => byte-identical payloads.
  const feed2 = new PartyInputFeed();
  for (const rec of records) feed2.record(rec);
  const again = planEpochPayloadsWithPartyInputs(sim.initialState, sim.params.k, sim.leafOpenings, {
    playerId: 0, takeInput: () => feed2.takeOne(),
  });
  assert.equal(bytesEqual(again.payloads[0], withInput.payloads[0]), true);
  assert.equal(bytesEqual(again.payloads[1], withInput.payloads[1]), true);

  // Both players' payloads are legal protocol payloads accepted by all four miners.
  sim.start(0);
  const nonces = [nonceFor(0, 0, 'party'), nonceFor(0, 1, 'party')];
  submitEpochZeroLatency(sim, withInput.payloads, { nonces });
  for (const n of sim.nodes) {
    assert.equal(n.chain.length, 1);
    assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(duelStateRoot(withInput.nextState)));
    assert.equal(n.faults.length, 0);
    assert.equal(n.violations.length, 0, JSON.stringify(n.violations[0] || null));
    assert.equal(n.divergences.length, 0);
  }
});

test('page sessions forward real turn and render inputs into the chain session hook', () => {
  const main = fs.readFileSync(path.join(ROOT, 'public/js/main.js'), 'utf8');
  const lobby = fs.readFileSync(path.join(ROOT, 'public/js/ui/lobby.js'), 'utf8');
  const online = fs.readFileSync(path.join(ROOT, 'public/js/game/online-session.js'), 'utf8');
  assert.match(main, /_recordChainPartyInput\(entry\)/);
  assert.match(main, /this\.chain\.recordPartyInput\(entry\)/);
  assert.ok((main.match(/onInput: \(entry\) => this\._recordChainPartyInput\(entry\)/g) || []).length >= 3);
  assert.match(lobby, /onInput: \(entry\) => app\._recordChainPartyInput\(entry\)/);
  assert.match(online, /this\._noteInput\(\{ source: 'turn', op,/);
  assert.match(online, /this\._noteInput\(\{ source: 'render', op: 'mgInput'/);
  assert.match(online, /if \(peerId === this\.myPeerId\)/);
  assert.match(online, /_lastLocalMgKey/);
});