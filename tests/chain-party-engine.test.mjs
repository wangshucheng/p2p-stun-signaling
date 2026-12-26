import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PARTY_RULES_HASH_BYTES, PARTY_RULES_HASH_HEX, PARTY_DT, PARTY_DEFAULTS, DRAW_WINNER_SEAT,
  createInitialPartyState, validatePartyState, serializePartyState, deserializePartyState,
  partyStateRoot, winnerSeatOfParty, createPartyEngine,
} from '../src/chain/party-engine.js';
import {
  PARTY_OP, encodePartyBoardPayload, encodePartyMgPayload,
} from '../src/chain/party-payload.js';
import { blake3 } from '../src/chain/blake3.js';
import { utf8, bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { ITEM_ORDER } from '../src/shared/items.js';
import { MINIGAMES } from '../src/shared/minigames/index.js';

const SID_HEX = 'a'.repeat(32);
const SID = hexToBytes(SID_HEX);
const SEED32 = blake3(utf8('party-engine-test-seed'));
const EMPTY = new Uint8Array(0);

function makeRoster(N, R) {
  const roster = [];
  for (let s = 0; s < N; s += 1) {
    roster.push(s < R
      ? { seat: s, id: 'p' + s, name: 'P' + s, isBot: false }
      : { seat: s, id: 'bot:' + s, name: 'Bot' + s, isBot: true });
  }
  return roster;
}

function initState(N, R, rules = {}) {
  return createInitialPartyState({ seed32: SEED32, sessionIdHex: SID_HEX, roster: makeRoster(N, R), rules });
}

function padPayloads(r, map = {}) {
  const out = [];
  for (let i = 0; i < r; i += 1) out.push(map[i] !== undefined ? map[i] : EMPTY);
  return out;
}

function deepFreeze(o) {
  if (o && typeof o === 'object') {
    for (const k of Object.keys(o)) deepFreeze(o[k]);
    Object.freeze(o);
  }
  return o;
}

const engine = createPartyEngine({ sessionId: SID });

test('constants & defaults', () => {
  assert.equal(PARTY_RULES_HASH_BYTES.length, 32);
  assert.match(PARTY_RULES_HASH_HEX, /^[0-9a-f]{64}$/);
  assert.equal(PARTY_RULES_HASH_HEX, bytesToHex(blake3(utf8('pummel-chain.rules.party.v1'))));
  assert.equal(PARTY_DT, 1 / 60);
  assert.equal(DRAW_WINNER_SEAT, 255);
  assert.deepStrictEqual({ ...PARTY_DEFAULTS }, {
    maxEpochs: 2400, botDelayFrames: 12, turnTimeoutFrames: 360, stakePerPlayer: 50,
    feeCreate: 10, rewardPerEpoch: 2, k: 24,
  });
  assert.equal(engine.outcomeCommit, true);
  assert.deepStrictEqual(engine.rulesHash, PARTY_RULES_HASH_BYTES);
  assert.equal(typeof engine.execute, 'function');
  assert.equal(typeof engine.applyFrame, 'function');
});

test('initial state: validate + serialize roundtrip keeps root for (N=2,R=1), (N=8,R=4), (N=8,R=8)', () => {
  for (const [N, R] of [[2, 1], [8, 4], [8, 8]]) {
    const ps = initState(N, R);
    assert.equal(validatePartyState(ps), true);
    assert.equal(ps.v, 1);
    assert.equal(ps.seatMap.length, N);
    assert.equal(ps.logicFrame, 0);
    assert.equal(ps.turnFrames, 0);
    assert.equal(ps.mgSim, null);
    assert.equal(ps.maxEpochs, 2400);
    assert.equal(ps.botDelayFrames, 12);
    assert.equal(ps.turnTimeoutFrames, 360);
    assert.equal(ps.core.players.length, N);
    assert.equal(ps.core.gameId, 'g' + SID_HEX);
    assert.equal(ps.core.players[0].id, 'p0');
    const bytes = serializePartyState(ps);
    const back = deserializePartyState(bytes);
    assert.deepStrictEqual(back, ps);
    assert.deepStrictEqual(partyStateRoot(back), partyStateRoot(ps));
    assert.equal(partyStateRoot(ps).length, 32);
    assert.deepStrictEqual(engine.stateRoot(ps), partyStateRoot(ps));
    assert.deepStrictEqual(engine.serializeState(ps), bytes);
    assert.deepStrictEqual(engine.deserializeState(bytes), ps);
  }
  assert.equal(winnerSeatOfParty(initState(2, 1), 0), DRAW_WINNER_SEAT);
});

test('serializePartyState normalizes -0 and rejects non-finite numbers', () => {
  const a = structuredClone(initState(2, 2));
  const b = structuredClone(a);
  a.core.players[0].coins = -0;
  b.core.players[0].coins = 0;
  assert.deepStrictEqual(serializePartyState(a), serializePartyState(b));
  assert.deepStrictEqual(partyStateRoot(a), partyStateRoot(b));
  for (const bad of [NaN, Infinity, -Infinity]) {
    const c = structuredClone(b);
    c.core.players[0].coins = bad;
    assert.throws(() => serializePartyState(c));
  }
});

test('invalid states are rejected by validatePartyState / createInitialPartyState', () => {
  assert.throws(() => createInitialPartyState({ seed32: SEED32, sessionIdHex: SID_HEX, roster: makeRoster(1, 1) }));
  assert.throws(() => createInitialPartyState({ seed32: SEED32, sessionIdHex: SID_HEX, roster: makeRoster(9, 1) }));
  // human after bot
  const mixed = [{ seat: 0, id: 'p0', isBot: false }, { seat: 1, id: 'b1', isBot: true }, { seat: 2, id: 'p2', isBot: false }];
  assert.throws(() => createInitialPartyState({ seed32: SEED32, sessionIdHex: SID_HEX, roster: mixed }));
  // duplicate id
  const dup = [{ seat: 0, id: 'p0', isBot: false }, { seat: 1, id: 'p0', isBot: false }];
  assert.throws(() => createInitialPartyState({ seed32: SEED32, sessionIdHex: SID_HEX, roster: dup }));
 const bad = structuredClone(initState(2, 1));
  bad.v = 2; assert.throws(() => validatePartyState(bad));
  const bad2 = structuredClone(initState(2, 1)); bad2.seatMap = [0, 0]; assert.throws(() => validatePartyState(bad2));
  const bad2b = structuredClone(initState(2, 1)); bad2b.seatMap = [-1, 0]; assert.throws(() => validatePartyState(bad2b));
  const bad3 = structuredClone(initState(2, 1)); bad3.logicFrame = -1; assert.throws(() => validatePartyState(bad3));
  const bad4 = structuredClone(initState(2, 1)); bad4.maxEpochs = 0; assert.throws(() => validatePartyState(bad4));
  const bad5 = structuredClone(initState(2, 1)); bad5.core.board = null; assert.throws(() => validatePartyState(bad5));
});

test('pid isolation: non-acting pid ops are ignored; only owner pid drives its seat', () => {
  const base = initState(3, 2); // seats 0,1 human; seat 2 bot; currentSeat 0
  // pid 1 sends ROLL, pid 0 sends explicit PASS (count=0) -> seat 0 must not roll
  const passExec = engine.execute(base, {
    epoch: 0, k: 24,
    playerPayloads: padPayloads(2, { 0: Uint8Array.of(0), 1: encodePartyBoardPayload([{ op: PARTY_OP.ROLL }]) }),
  });
  assert.equal(passExec.executedFrames, 24);
  assert.equal(passExec.events.length, 0);
  assert.equal(passExec.state.core.currentSeat, 0);
  assert.equal(passExec.state.turnFrames, 24);
  assert.deepStrictEqual(passExec.inputErrors, [null, null]);

  // pid 0 sends ROLL -> seat 0 rolls
  const rollExec = engine.execute(base, {
    epoch: 0, k: 24,
    playerPayloads: padPayloads(2, { 0: encodePartyBoardPayload([{ op: PARTY_OP.ROLL }]) }),
  });
  const rolls = rollExec.events.filter((e) => e.type === 'roll');
  assert.equal(rolls.length >= 1, true);
  assert.equal(rolls[0].playerId, 'p0');
  assert.equal(rollExec.state.core.currentSeat, 1);
});

test('SELF_HOST: flips only own seat to bot, keeps seatMap, then bot takes over that seat', () => {
  const base = initState(4, 3); // seats 0,1,2 human; seat 3 bot
  const exec = engine.execute(base, {
    epoch: 0, k: 24,
    playerPayloads: padPayloads(3, { 2: encodePartyBoardPayload([{ op: PARTY_OP.SELF_HOST }]) }),
  });
  assert.equal(exec.state.core.players[2].isBot, true);
  assert.deepStrictEqual(exec.state.seatMap, [0, 1, 2, -1]);
  assert.equal(exec.state.core.players[0].isBot, false);
  assert.equal(exec.state.core.players[1].isBot, false);
  assert.equal(exec.state.core.players[3].isBot, true);
  // SELF_HOST reset turnFrames at f=0, then frames 1..23 increment -> 23
  assert.equal(exec.state.turnFrames, 23);

  // now move the turn to seat 2 with botDelayFrames reached -> bot policy acts
  const st = structuredClone(exec.state);
  st.core.currentSeat = 2;
  st.turnFrames = 12;
  const act = engine.execute(st, { epoch: 1, k: 1, playerPayloads: padPayloads(3) });
  const rolls = act.events.filter((e) => e.type === 'roll');
  assert.equal(rolls.length, 1);
  assert.equal(rolls[0].playerId, 'p2');
});

function findMidEpochMinigameRun() {
  const eng = createPartyEngine({ sessionId: SID });
  for (let pos = 0; pos < 40; pos += 1) {
    const st = structuredClone(initState(2, 2, { settings: { minigameEveryRounds: 1 } }));
    st.core.currentSeat = 1;
    st.core.players[1].pos = pos;
    const exec = eng.execute(st, {
      epoch: 0, k: 24,
      playerPayloads: [EMPTY, encodePartyBoardPayload([{ op: PARTY_OP.ROLL }])],
    });
    if (exec.state.core.turn.phase === 'minigame' && exec.state.mgSim) return { base: st, exec };
  }
  throw new Error('could not craft a mid-epoch minigame entry');
}

test('epoch-start mgMode is decided once: board-start epoch entering minigame mid-way still executes with zero masks', () => {
  const { exec } = findMidEpochMinigameRun();
  assert.equal(exec.state.core.phase, 'playing');
  assert.equal(exec.state.core.turn.phase, 'minigame');
  assert.deepStrictEqual(exec.inputErrors, [null, null]);
  const mg = exec.state.core.minigame;
  assert.equal(exec.state.mgSim.id, mg.id);
  assert.ok(exec.state.mgSim.state.t > 0, 'mgSim should have advanced in later frames');
  assert.ok(exec.events.some((e) => e.type === 'minigameStart'));
  assert.ok(exec.events.some((e) => e.type === 'roll' && e.playerId === 'p1'));
});

test('minigame-start epoch decodes masks once; zero-length slot is legal; malformed payloads flagged per pid', () => {
  const { exec: mid } = findMidEpochMinigameRun();
  const mgStart = structuredClone(mid.state);
  mgStart.mgSim = null; // force lazy init inside execute
  assert.equal(mgStart.core.turn.phase, 'minigame');

  const pattern = new Array(24);
  for (let f = 0; f < 24; f += 1) pattern[f] = [1, 2, 4, 8, 16][f % 5];
  const r1 = engine.execute(mgStart, {
    epoch: 1, k: 24,
    playerPayloads: [encodePartyMgPayload(pattern, 24), EMPTY],
  });
  const r2 = engine.execute(mgStart, { epoch: 1, k: 24, playerPayloads: [EMPTY, EMPTY] });
  assert.deepStrictEqual(r1.inputErrors, [null, null]);
  assert.deepStrictEqual(r2.inputErrors, [null, null]);
  assert.notDeepEqual(bytesToHex(r1.stateRoot), bytesToHex(r2.stateRoot));

  // malformed board payload vs zero-length slot
  const b = engine.execute(initState(2, 2), {
    epoch: 0, k: 4,
    playerPayloads: [Uint8Array.of(1), EMPTY],
  });
  assert.deepStrictEqual(b.inputErrors, ['malformed_board_payload', null]);
  // malformed mg payload vs zero-length slot
  const m = engine.execute(mgStart, {
    epoch: 1, k: 4,
    playerPayloads: [Uint8Array.of(5, 1, 2, 3), EMPTY],
  });
  assert.deepStrictEqual(m.inputErrors, ['malformed_mg_payload', null]);
});

test('candidate chains: [USE_ITEM, ROLL] combo works and GameError candidates are skipped silently', () => {
  const st = structuredClone(initState(2, 2));
  st.core.players[0].items = ['rocketDice'];
  const rocketIdx = ITEM_ORDER.indexOf('rocketDice');
  const swapIdx = ITEM_ORDER.indexOf('swap');

  const ex = engine.execute(st, {
    epoch: 0, k: 4,
    playerPayloads: [encodePartyBoardPayload([
      { op: PARTY_OP.USE_ITEM, argA: rocketIdx, argB: 0 },
      { op: PARTY_OP.ROLL, argA: 0, argB: 0 },
    ]), EMPTY],
  });
  assert.deepStrictEqual(ex.results, []);
  assert.deepStrictEqual(ex.inputErrors, [null, null]);
  assert.ok(ex.events.some((e) => e.type === 'itemUsed' && e.itemId === 'rocketDice'));
  const roll = ex.events.find((e) => e.type === 'roll');
  assert.ok(roll);
  assert.ok(roll.steps >= 5, `rocket bonus should apply, steps=${roll.steps}`);
  assert.deepStrictEqual(ex.state.core.players[0].items, []);

  // first candidate (item not held) -> GameError skipped; second (held) + ROLL succeed
  const st2 = structuredClone(initState(2, 2));
  st2.core.players[0].items = ['rocketDice'];
  const ex2 = engine.execute(st2, {
    epoch: 0, k: 4,
    playerPayloads: [encodePartyBoardPayload([
      { op: PARTY_OP.USE_ITEM, argA: swapIdx, argB: 0 },
      { op: PARTY_OP.USE_ITEM, argA: rocketIdx, argB: 0 },
      { op: PARTY_OP.ROLL, argA: 0, argB: 0 },
    ]), EMPTY],
  });
  assert.deepStrictEqual(ex2.results, []);
  assert.deepStrictEqual(ex2.inputErrors, [null, null]);
  assert.equal(ex2.events.filter((e) => e.type === 'itemUsed').length, 1);
  assert.equal(ex2.events.find((e) => e.type === 'roll').playerId, 'p0');
  assert.deepStrictEqual(ex2.state.core.players[0].items, []);

  // explicit PASS stops candidate traversal: no roll even with ROLL after PASS
  const st3 = structuredClone(initState(2, 2));
  const ex3 = engine.execute(st3, {
    epoch: 0, k: 2,
    playerPayloads: [encodePartyBoardPayload([
      { op: PARTY_OP.PASS, argA: 0, argB: 0 },
      { op: PARTY_OP.ROLL, argA: 0, argB: 0 },
    ]), EMPTY],
  });
  assert.equal(ex3.events.length, 0);
  assert.equal(ex3.state.core.currentSeat, 0);
});

test('human timeout autopilot: empty payloads for maxEpochs never deadlock and end as DRAW', () => {
  const base = initState(2, 2, { maxEpochs: 30 });
  let st = base;
  let executed = 0;
  let last = null;
  let sawHumanRoll = false;
  for (let epoch = 0; epoch < 30; epoch += 1) {
    if (st.core.phase !== 'playing') break;
    last = engine.execute(st, { epoch, k: 24, playerPayloads: padPayloads(2) });
    executed += last.executedFrames;
    if (last.events.some((e) => e.type === 'roll' && e.playerId === 'p0')) sawHumanRoll = true;
    st = last.state;
  }
  assert.equal(sawHumanRoll, true, 'timeout autopilot should roll for the idle human seat');
  assert.equal(last.finished, true);
  assert.equal(last.resultCode, 2);
  assert.equal(last.winnerSeat, 255);
  assert.equal(last.winner, null);
  assert.equal(last.state.core.phase, 'finished');
  assert.equal(last.state.core.winnerId, null);
  assert.equal(executed, last.state.logicFrame - base.logicFrame);
});

test('bot delay: bot seat waits botDelayFrames frames, acts on the frame where turnFrames === 12', () => {
  const st = structuredClone(initState(2, 1)); // seat 0 human, seat 1 bot
  st.core.currentSeat = 1;
  st.turnFrames = 0;
  const wait = engine.execute(st, { epoch: 0, k: 12, playerPayloads: [EMPTY] });
  assert.equal(wait.events.length, 0);
  assert.equal(wait.state.core.currentSeat, 1);
  assert.equal(wait.state.turnFrames, 12);
  const act = engine.execute(wait.state, { epoch: 1, k: 1, playerPayloads: [EMPTY] });
  const rolls = act.events.filter((e) => e.type === 'roll');
  assert.equal(rolls.length, 1);
  assert.equal(rolls[0].playerId, 'bot:1');
});

test('terminal state: winnerSeat is the winner board seat (non-zero) and mgResults has exact shape', () => {
  const st = structuredClone(initState(4, 2)); // humans p0,p1; bots bot:2, bot:3
  st.core.turn = { phase: 'minigame', itemUsed: false, extraRoll: false, extraRollUsed: false };
  st.core.minigame = { id: 'mash-race', index: 1, afterRoundEnd: false };
  st.core.minigameIndex = 1;
  st.core.players[2].trophies = 3; // bot:2 about to reach trophiesToWin
  st.mgSim = null;
  let cur = st;
  let last = null;
  let mgEntry = null;
  for (let epoch = 0; epoch < 60; epoch += 1) {
    last = engine.execute(cur, { epoch, k: 24, playerPayloads: padPayloads(2) });
    if (last.mgResults.length && !mgEntry) mgEntry = last.mgResults[0];
    cur = last.state;
    if (last.finished) break;
  }
  assert.ok(last.finished);
  assert.equal(last.resultCode, 0);
  assert.equal(last.winner, 'bot:2');
  assert.equal(last.winnerSeat, 2);
  assert.equal(last.state.core.phase, 'finished');
  assert.ok(mgEntry, 'expected one minigame finish');
  assert.equal(mgEntry.id, 'mash-race');
  assert.equal(mgEntry.title, MINIGAMES['mash-race'].name);
  assert.equal(mgEntry.icon, MINIGAMES['mash-race'].icon);
  assert.equal(mgEntry.ranking.length, 4);
  assert.equal(new Set(mgEntry.ranking).size, 4);
  assert.ok(Array.isArray(mgEntry.rewards) && mgEntry.rewards.length === 4);
  assert.equal(mgEntry.finished, true);
  assert.equal(mgEntry.winnerId, 'bot:2');
});

test('maxEpochs draw: last allowed epoch yields finished DRAW with winnerSeat 255', () => {
  const base = initState(2, 1, { maxEpochs: 3 });
  const e0 = engine.execute(base, { epoch: 0, k: 24, playerPayloads: padPayloads(1) });
  assert.equal(e0.finished, false);
  assert.equal(e0.resultCode, 0);
  const e1 = engine.execute(e0.state, { epoch: 1, k: 24, playerPayloads: padPayloads(1) });
  assert.equal(e1.finished, false);
  const e2 = engine.execute(e1.state, { epoch: 2, k: 24, playerPayloads: padPayloads(1) });
  assert.equal(e2.finished, true);
  assert.equal(e2.resultCode, 2);
  assert.equal(e2.winnerSeat, 255);
  assert.equal(e2.winner, null);
  assert.equal(e2.state.core.phase, 'finished');
  assert.equal(e2.state.core.winnerId, null);
  assert.equal(e2.state.core.turn.phase, 'idle');
  assert.equal(e2.state.mgSim, null);
});

test('input state is never mutated (deep frozen), deterministic across 20 runs, and sessionId-scoped', () => {
  const base = initState(4, 2);
  const frozen = deepFreeze(structuredClone(base));
  const payloads = padPayloads(2, {
    0: encodePartyBoardPayload([{ op: PARTY_OP.ROLL, argA: 0, argB: 0 }]),
  });
  const first = engine.execute(frozen, { epoch: 0, k: 24, playerPayloads: payloads });
  assert.notEqual(first.state, frozen);
  const rootHex = bytesToHex(first.stateRoot);
  for (let i = 0; i < 20; i += 1) {
    const again = engine.execute(frozen, { epoch: 0, k: 24, playerPayloads: payloads });
    assert.equal(bytesToHex(again.stateRoot), rootHex);
  }
  // diff sessionId -> different seeds -> different outcome for a bot turn
  const botState = structuredClone(initState(2, 1));
  botState.core.currentSeat = 1;
  botState.turnFrames = 12;
  const engA = createPartyEngine({ sessionId: SID });
  const engB = createPartyEngine({ sessionId: hexToBytes('b'.repeat(32)) });
  const a = engA.execute(botState, { epoch: 0, k: 24, playerPayloads: [EMPTY] });
  const b = engB.execute(botState, { epoch: 0, k: 24, playerPayloads: [EMPTY] });
  assert.notEqual(bytesToHex(a.stateRoot), bytesToHex(b.stateRoot));
  // missing sessionId: codec methods work, execute throws
  const noSid = createPartyEngine();
  assert.deepStrictEqual(noSid.stateRoot(botState), partyStateRoot(botState));
  assert.throws(() => noSid.execute(botState, { epoch: 0, k: 1, playerPayloads: [] }));
});

test('applyFrame: steps one minigame frame without touching logicFrame or coins; board phase is a no-op', () => {
  const { exec: mid } = findMidEpochMinigameRun();
  const mgState = structuredClone(mid.state);
  const before = JSON.stringify(mgState);
  const r = engine.applyFrame(mgState, { 0: 31 });
  assert.equal(r.applied, true);
  assert.equal(r.state.logicFrame, mgState.logicFrame);
  assert.equal(r.state.core.players[0].coins, mgState.core.players[0].coins);
  assert.equal(r.state.core.currentSeat, mgState.core.currentSeat);
  assert.ok(r.state.mgSim.state.t > mgState.mgSim.state.t);
  assert.equal(JSON.stringify(mgState), before, 'input state must stay untouched');

  const board = initState(2, 2);
  const rb = engine.applyFrame(board, { 0: 31 });
  assert.equal(rb.applied, false);
  assert.deepStrictEqual(rb.state, board);
  assert.notEqual(rb.state, board);
});