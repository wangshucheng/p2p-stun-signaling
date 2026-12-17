/**
 * Deterministic lockstep game core — "Pummel Duel".
 *
 * Rules are fully integer/fixed-point (Q32.32 BigInt), randomness comes only from ChaCha20
 * keyed by the genesis seed with nonce (epoch, frame, actor_id), and hands are stored as
 * 32-byte card-leaf hashes. A card is only revealed (card_id + nonce + Merkle path) when it
 * is drawn or played, so miners can execute the state machine and recompute state_root
 * without seeing unplayed cards.
 *
 * State shards for state_root: units / entities / hand / map / turn / rng (see state.js).
 */
import { blake3 } from './blake3.js';
import { bytesToHex, hexToBytes, canonicalJson, ByteWriter, ByteReader, utf8, concatBytes, bytesEqual, zeroBytes } from './bytes.js';
import { ChaChaRng, rngBytes } from './rng.js';
import { Q_ONE, toQ, fromQ, addQ, subQ, mulQ, divQ, assertQ } from './fixed.js';
import {
  computeShardRoots, stateRootFromShards, cardLeafHash, buildDeckTree, verifyCardOpening,
  merkleProofFromNodes, merkleRootFromNodes, diffShards,
} from './state.js';

export const DUEL_HAND_LIMIT = 3;
export const DUEL_MAX_HP_Q = toQ(20);
export const DUEL_MAX_TURNS = 40;

export const CARD_IDS = ['strike', 'heavy', 'guard', 'heal', 'drain', 'pierce', 'smash', 'charge'];

export const CARD_EFFECTS = {
  strike: { kind: 'damage', amountQ: toQ(3) },
  heavy: { kind: 'damage', amountQ: toQ(5) },
  guard: { kind: 'shield', amountQ: toQ(3) },
  heal: { kind: 'heal', amountQ: toQ(3) },
  drain: { kind: 'drain', amountQ: toQ(2) },
  pierce: { kind: 'pierce', amountQ: toQ(2) },
  smash: { kind: 'smash', amountQ: toQ(4) },
  charge: { kind: 'charge', amountQ: toQ(2) },
};

export const OP = { PLAY: 1, DRAW: 2, PASS: 3 };

export const DEFAULT_DECK_COMPOSITION = [
  'strike', 'strike', 'strike', 'strike', 'strike', 'strike',
  'guard', 'guard', 'guard',
  'heal', 'heal',
  'heavy', 'heavy',
  'drain', 'drain',
  'pierce',
];

function normalizeSessionId(sessionId) {
  if (sessionId instanceof Uint8Array) return bytesToHex(sessionId);
  const s = String(sessionId);
  if (/^[0-9a-fA-F]{32}$/.test(s)) return s.toLowerCase();
  if (s.length === 16) return bytesToHex(utf8(s).slice(0, 16));
  throw new RangeError('sessionId must be 16 bytes or 32 hex chars');
}

function normalizeSeed(seed) {
  if (seed instanceof Uint8Array) return bytesToHex(seed);
  const s = String(seed);
  if (/^[0-9a-fA-F]{64}$/.test(s)) return s.toLowerCase();
  return bytesToHex(blake3(utf8(s)));
}

/**
 * Generate a 16-card deck with private nonces. `dealSeed` must stay private to players/dealer
 * (miners only receive deck_root / hashed leaves). Returns `{openings, leaves, root}`.
 */
export function createDeckOpenings(dealSeed, composition = DEFAULT_DECK_COMPOSITION) {
  const seedBytes = typeof dealSeed === 'string' && /^[0-9a-fA-F]{64}$/.test(dealSeed)
    ? hexToBytes(dealSeed)
    : (dealSeed instanceof Uint8Array && dealSeed.length === 32 ? dealSeed : blake3(utf8(String(dealSeed))));
  const deck = new ChaChaRng(seedBytes).shuffle(composition);
  const openings = deck.map((cardId, i) => ({
    cardId,
    nonce: rngBytes(seedBytes, 0xffffffff, i, 0, 16),
  }));
  const tree = buildDeckTree(openings);
  return { openings, leaves: tree.leaves, root: tree.root };
}

/** Encode all deck openings with Merkle proofs into a dealer handout (kept off-miner). */
export function buildPlayerHandout(deck, sessionId, seed) {
  const byLeaf = new Map();
  deck.openings.forEach((o, index) => {
    const leaf = deck.leaves[index];
    byLeaf.set(bytesToHex(leaf), {
      index,
      cardId: o.cardId,
      nonce: o.nonce,
      proof: merkleProofFromNodes(deck.leaves, index),
      leaf: bytesToHex(leaf),
    });
  });
  return {
    sessionId: normalizeSessionId(sessionId),
    seedHex: normalizeSeed(seed) || normalizeSeed(seed),
    deckRoot: bytesToHex(deck.root),
    openings: [...byLeaf.values()],
  };
}

/** Build the initial core state and its root. Initial hand slots contain only hashes. */
export function createInitialDuelState({ sessionId, seed, deck }) {
  if (!deck || !deck.leaves || deck.leaves.length < 2 * DUEL_HAND_LIMIT + 1) {
    throw new RangeError('deck must have at least 7 cards');
  }
  const hand0 = deck.leaves.slice(0, DUEL_HAND_LIMIT).map(bytesToHex);
  const hand1 = deck.leaves.slice(DUEL_HAND_LIMIT, 2 * DUEL_HAND_LIMIT).map(bytesToHex);
  const state = {
    version: 1,
    sessionId: normalizeSessionId(sessionId),
    seed: normalizeSeed(seed),
    deckRoot: bytesToHex(deck.root),
    deckLeaves: deck.leaves.map(bytesToHex),
    drawCursor: 2 * DUEL_HAND_LIMIT,
    hands: [hand0, hand1],
    hp: [DUEL_MAX_HP_Q, DUEL_MAX_HP_Q],
    shield: [0n, 0n],
    power: [0n, 0n],
    turn: { current: 0, round: 1, frame: 0, turnsTaken: 0, passes: 0, draws: 0 },
    frameCount: 0,
    rngCounter: 0,
    finished: false,
    winner: null,
    resultCode: null,
  };
  return state;
}

/** Deterministic scripted input helpers for tests/tools. */
export function encodePlayAction({ slot, index, cardId, nonce, proof }) {
  const id = utf8(cardId);
  if (id.length > 255) throw new RangeError('cardId too long');
  const w = new ByteWriter();
  w.u8(OP.PLAY).u8(slot).u16(index).u8(id.length).bytes(id).fixed(nonce, 16, 'nonce');
  w.u16(proof.siblings.length);
  for (const s of proof.siblings) w.fixed(s, 32, 'sibling');
  return w.finish();
}

export function decodePlayAction(bytes) {
  const r = new ByteReader(bytes);
  const op = r.u8();
  if (op !== OP.PLAY) throw new RangeError('not a play action');
  const slot = r.u8();
  const index = r.u16();
  const idLen = r.u8();
  const cardId = new TextDecoder().decode(r.fixed(idLen, 'cardId'));
  const nonce = r.fixed(16, 'nonce');
  const n = r.u16();
  const siblings = [];
  for (let i = 0; i < n; i += 1) siblings.push(r.fixed(32, 'sibling'));
  r.expectEnd('play action');
  return { op, slot, index, cardId, nonce, proof: { index, leafCount: 0, siblings } };
}

export function encodeDrawAction({ index, cardId, nonce, proof }) {
  const id = utf8(cardId);
  if (id.length > 255) throw new RangeError('cardId too long');
  const w = new ByteWriter();
  w.u8(OP.DRAW).u16(index).u8(id.length).bytes(id).fixed(nonce, 16, 'nonce');
  w.u16(proof.siblings.length);
  for (const s of proof.siblings) w.fixed(s, 32, 'sibling');
  return w.finish();
}

export function decodeDrawAction(bytes) {
  const r = new ByteReader(bytes);
  const op = r.u8();
  if (op !== OP.DRAW) throw new RangeError('not a draw action');
  const index = r.u16();
  const idLen = r.u8();
  const cardId = new TextDecoder().decode(r.fixed(idLen, 'cardId'));
  const nonce = r.fixed(16, 'nonce');
  const n = r.u16();
  const siblings = [];
  for (let i = 0; i < n; i += 1) siblings.push(r.fixed(32, 'sibling'));
  r.expectEnd('draw action');
  return { op, index, cardId, nonce, proof: { index, leafCount: 0, siblings } };
}

export function encodePassAction() {
  return new Uint8Array([OP.PASS]);
}

/** Encode K per-frame inputs of one player into a TX_REVEAL payload. */
export function encodePlayerPayload(frameInputs, k = frameInputs.length) {
  const w = new ByteWriter();
  w.u16(k);
  for (let i = 0; i < k; i += 1) {
    const inp = frameInputs[i] || new Uint8Array(0);
    if (inp.length > 0xffff) throw new RangeError('frame input too long');
    w.u16(inp.length).bytes(inp);
  }
  return w.finish();
}

export function decodePlayerPayload(payload, k) {
  const r = new ByteReader(payload);
  const count = r.u16();
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const len = r.u16();
    out.push(r.fixed(len, 'frame input'));
  }
  r.expectEnd('player payload');
  // Normalize to exactly k frames (pad empty, truncate extra).
  const frames = [];
  for (let i = 0; i < k; i += 1) frames.push(out[i] || new Uint8Array(0));
  return frames;
}

export function emptyPlayerPayload(k) {
  return encodePlayerPayload([], k);
}

export function serializeCoreState(state) {
  return utf8(canonicalJson({
    version: state.version,
    sessionId: state.sessionId,
    seed: state.seed,
    deckRoot: state.deckRoot,
    deckLeaves: state.deckLeaves,
    drawCursor: state.drawCursor,
    hands: state.hands,
    hp: state.hp.map((v) => v.toString()),
    shield: state.shield.map((v) => v.toString()),
    power: state.power.map((v) => v.toString()),
    turn: state.turn,
    frameCount: state.frameCount,
    rngCounter: state.rngCounter,
    finished: state.finished,
    winner: state.winner,
    resultCode: state.resultCode,
  }));
}

export function deserializeCoreState(bytesOrString) {
  const text = typeof bytesOrString === 'string' ? bytesOrString : new TextDecoder().decode(bytesOrString);
  const o = JSON.parse(text);
  return {
    version: o.version,
    sessionId: o.sessionId,
    seed: o.seed,
    deckRoot: o.deckRoot,
    deckLeaves: o.deckLeaves,
    drawCursor: o.drawCursor,
    hands: o.hands,
    hp: o.hp.map((v) => BigInt(v)),
    shield: o.shield.map((v) => BigInt(v)),
    power: o.power.map((v) => BigInt(v)),
    turn: o.turn,
    frameCount: o.frameCount,
    rngCounter: o.rngCounter,
    finished: o.finished,
    winner: o.winner,
    resultCode: o.resultCode,
  };
}

export function cloneDuelState(state) {
  return {
    ...state,
    deckLeaves: state.deckLeaves.slice(),
    hands: [state.hands[0].slice(), state.hands[1].slice()],
    hp: [state.hp[0], state.hp[1]],
    shield: [state.shield[0], state.shield[1]],
    power: [state.power[0], state.power[1]],
    turn: { ...state.turn },
  };
}

/** Compute the six shard roots and final state root of a duel state. */
export function duelShardRoots(state) {
  const units = [0, 1].map((pid) => canonicalJson({
    playerId: pid,
    hp: state.hp[pid].toString(),
    shield: state.shield[pid].toString(),
    power: state.power[pid].toString(),
  }));
  const entities = [0, 1].map((pid) => canonicalJson({
    playerId: pid,
    handSize: state.hands[pid].length,
    deckRemaining: state.deckLeaves.length - state.drawCursor,
  }));
  const handSlots = [];
  for (let pid = 0; pid < 2; pid += 1) {
    for (let i = 0; i < DUEL_HAND_LIMIT; i += 1) {
      handSlots.push(state.hands[pid][i] ? hexToBytes(state.hands[pid][i]) : zeroBytes(32));
    }
  }
  const map = [canonicalJson({
    deckRoot: state.deckRoot,
    drawCursor: state.drawCursor,
    deckLeaves: state.deckLeaves,
  })];
  const turn = [canonicalJson({
    turn: state.turn,
    finished: state.finished,
    winner: state.winner,
    resultCode: state.resultCode,
  })];
  const rng = [canonicalJson({
    seedHash: bytesToHex(blake3(hexToBytes(state.seed))),
    rngCounter: state.rngCounter,
    frameCount: state.frameCount,
  })];
  return computeShardRoots({ units, entities, hand: handSlots, map, turn, rng });
}

export function duelStateRoot(state) {
  return stateRootFromShards(duelShardRoots(state));
}

/** Apply damage respecting shield (unless pierce). Returns actual hp damage in Q. */
function dealDamage(state, attacker, amountQ, { pierce = false } = {}) {
  const target = 1 - attacker;
  let dmg = assertQ(amountQ + (state.power[attacker] || 0n));
  state.power[attacker] = 0n;
  if (dmg < 0n) dmg = 0n;
  let remaining = dmg;
  if (!pierce && state.shield[target] > 0n) {
    const absorbed = remaining < state.shield[target] ? remaining : state.shield[target];
    state.shield[target] = subQ(state.shield[target], absorbed);
    remaining = subQ(remaining, absorbed);
  }
  if (remaining > 0n) {
    state.hp[target] = subQ(state.hp[target], remaining);
    if (state.hp[target] <= 0n) state.hp[target] = 0n;
  }
  return remaining;
}

function finishIfNeeded(state) {
  if (state.finished) return;
  const [hp0, hp1] = state.hp;
  if (hp0 <= 0n && hp1 <= 0n) {
    state.finished = true;
    state.winner = null;
    state.resultCode = 2;
  } else if (hp0 <= 0n) {
    state.finished = true;
    state.winner = 1;
    state.resultCode = 0;
  } else if (hp1 <= 0n) {
    state.finished = true;
    state.winner = 0;
    state.resultCode = 0;
  } else if (state.turn.turnsTaken >= DUEL_MAX_TURNS) {
    state.finished = true;
    if (hp0 === hp1) {
      state.winner = null;
      state.resultCode = 2;
    } else {
      state.winner = hp0 > hp1 ? 0 : 1;
      state.resultCode = 0;
    }
  }
  if (state.finished) state.turn.frame = state.turn.frame;
}

function endTurn(state) {
  state.turn.turnsTaken += 1;
  finishIfNeeded(state);
  if (state.finished) return;
  state.turn.current = 1 - state.turn.current;
  state.turn.passes = 0;
  if (state.turn.current === 0) state.turn.round += 1;
}

function applyCardEffect(state, player, cardId) {
  const eff = CARD_EFFECTS[cardId];
  if (!eff) return false;
  const opp = 1 - player;
  switch (eff.kind) {
    case 'damage':
      dealDamage(state, player, eff.amountQ);
      break;
    case 'pierce':
      dealDamage(state, player, eff.amountQ, { pierce: true });
      break;
    case 'smash':
      dealDamage(state, player, eff.amountQ);
      state.hp[player] = subQ(state.hp[player], toQ(1));
      if (state.hp[player] < 0n) state.hp[player] = 0n;
      break;
    case 'shield':
      state.shield[player] = addQ(state.shield[player], eff.amountQ);
      break;
    case 'heal':
      state.hp[player] = addQ(state.hp[player], eff.amountQ);
      if (state.hp[player] > DUEL_MAX_HP_Q) state.hp[player] = DUEL_MAX_HP_Q;
      break;
    case 'drain': {
      const dealt = dealDamage(state, player, eff.amountQ);
      state.hp[player] = addQ(state.hp[player], dealt);
      if (state.hp[player] > DUEL_MAX_HP_Q) state.hp[player] = DUEL_MAX_HP_Q;
      break;
    }
    case 'charge':
      state.power[player] = addQ(state.power[player], eff.amountQ);
      break;
    default:
      return false;
  }
  void opp;
  return true;
}

function findHandSlotWithOpening(state, player, opening) {
  const leaf = cardLeafHash(opening.cardId, opening.nonce);
  const hand = state.hands[player];
  for (let i = 0; i < hand.length; i += 1) {
    if (bytesEqual(hexToBytes(hand[i]), leaf)) return { slot: i, leaf };
  }
  return null;
}

/**
 * Apply one frame input pair to `state` (mutates state deterministically).
 * Returns { applied: 'noop'|'play'|'draw'|'pass'|'invalid', reason?, player? }.
 */
export function applyDuelFrame(state, inputs, { epoch = 0, frame = 0 } = {}) {
  const p = state.turn.current;
  state.frameCount += 1;
  state.turn.frame += 1;
  if (state.finished) return { applied: 'noop', reason: 'finished' };
  // Only the active player in a turn-based match may act; other input is ignored.
  const input = inputs && inputs[p] ? inputs[p] : new Uint8Array(0);
  if (!input.length) return { applied: 'noop', player: p };
  let op;
  try { op = input[0]; } catch { return { applied: 'invalid', reason: 'empty' }; }
  if (op === OP.PASS) {
    state.turn.passes += 1;
    endTurn(state);
    return { applied: 'pass', player: p };
  }
  if (op === OP.DRAW) {
    let act;
    try { act = decodeDrawAction(input); } catch { return { applied: 'invalid', reason: 'bad draw encoding', player: p }; }
    if (state.hands[p].length >= DUEL_HAND_LIMIT) return { applied: 'invalid', reason: 'hand full', player: p };
    if (act.index !== state.drawCursor || act.index >= state.deckLeaves.length) {
      return { applied: 'invalid', reason: 'not next deck card', player: p };
    }
    const leaf = cardLeafHash(act.cardId, act.nonce);
    if (bytesToHex(leaf) !== state.deckLeaves[act.index]) return { applied: 'invalid', reason: 'card leaf mismatch', player: p };
    const proof = { index: act.index, leafCount: state.deckLeaves.length, siblings: act.proof.siblings };
    if (!verifyCardOpening(hexToBytes(state.deckRoot), leaf, { cardId: act.cardId, nonce: act.nonce, proof })) {
      return { applied: 'invalid', reason: 'bad merkle proof', player: p };
    }
    state.hands[p].push(bytesToHex(leaf));
    state.drawCursor += 1;
    state.turn.draws += 1;
    // Drawing consumes RNG counter deterministically for replay/audit metrics.
    state.rngCounter += 1;
    void epoch; void frame;
    return { applied: 'draw', player: p, cardId: act.cardId };
  }
  if (op === OP.PLAY) {
    let act;
    try { act = decodePlayAction(input); } catch { return { applied: 'invalid', reason: 'bad play encoding', player: p }; }
    if (act.slot >= state.hands[p].length) return { applied: 'invalid', reason: 'bad hand slot', player: p };
    const slotLeafHex = state.hands[p][act.slot];
    const leaf = cardLeafHash(act.cardId, act.nonce);
    if (bytesToHex(leaf) !== slotLeafHex) return { applied: 'invalid', reason: 'card does not match hand slot', player: p };
    if (act.index >= state.deckLeaves.length || state.deckLeaves[act.index] !== slotLeafHex) {
      return { applied: 'invalid', reason: 'card leaf not in deck at index', player: p };
    }
    const proof = { index: act.index, leafCount: state.deckLeaves.length, siblings: act.proof.siblings };
    if (!verifyCardOpening(hexToBytes(state.deckRoot), leaf, { cardId: act.cardId, nonce: act.nonce, proof })) {
      return { applied: 'invalid', reason: 'bad merkle proof', player: p };
    }
    state.hands[p].splice(act.slot, 1);
    applyCardEffect(state, p, act.cardId);
    state.rngCounter += 1;
    // Playing a card ends the turn (unless the game is already finished).
    endTurn(state);
    return { applied: 'play', player: p, cardId: act.cardId };
  }
  return { applied: 'invalid', reason: 'unknown op', player: p };
}

/** Execute K frames of both players' payloads on a cloned state (used by miners / validators). */
export function executeDuelEpoch(baseState, { k, playerPayloads, epoch = 0 }) {
  const state = cloneDuelState(baseState);
  const inputErrors = [null, null];
  const emptyFrames = () => Array.from({ length: k }, () => emptyPlayerPayloadFrame());
  const framesByPlayer = [0, 1].map((pid) => {
    try {
      return decodePlayerPayload(playerPayloads?.[pid] || emptyPlayerPayload(k), k);
    } catch (err) {
      // A malformed signed payload is discarded as empty input; callers record a player violation.
      inputErrors[pid] = String(err && err.message ? err.message : err);
      return emptyFrames();
    }
  });
  const results = [];
  for (let f = 0; f < k && !state.finished; f += 1) {
    const res = applyDuelFrame(state, [framesByPlayer[0][f], framesByPlayer[1][f]], { epoch, frame: f });
    results.push(res);
  }
  return {
    state, stateRoot: duelStateRoot(state), finished: state.finished, resultCode: state.resultCode,
    winner: state.winner, results, inputErrors,
  };
}

function emptyPlayerPayloadFrame() {
  return new Uint8Array(0);
}

/**
 * Interactive core wrapper for players / miners. Maintains state and applies frames/epochs.
 */
export class DuelCore {
  constructor(initialState) {
    this.state = cloneDuelState(initialState);
  }

  static fromGenesisStateBytes(bytes) {
    return new DuelCore(deserializeCoreState(bytes));
  }

  static fromGenesisStateBytesHex(hex) {
    return new DuelCore(deserializeCoreState(hexToBytes(hex)));
  }

  snapshot() {
    return cloneDuelState(this.state);
  }

  shardRoots() {
    return duelShardRoots(this.state);
  }

  stateRoot() {
    return duelStateRoot(this.state);
  }

  stateRootHex() {
    return bytesToHex(this.stateRoot());
  }

  applyEpoch(epoch, k, playerPayloads) {
    const framesByPlayer = [0, 1].map((pid) => decodePlayerPayload(playerPayloads?.[pid] || emptyPlayerPayload(k), k));
    const results = [];
    for (let f = 0; f < k && !this.state.finished; f += 1) {
      results.push(applyDuelFrame(this.state, [framesByPlayer[0][f], framesByPlayer[1][f]], { epoch, frame: f }));
    }
    return { stateRoot: this.stateRoot(), finished: this.state.finished, resultCode: this.state.resultCode, winner: this.state.winner, results };
  }

  applyFrame(inputs, ctx = {}) {
    return applyDuelFrame(this.state, inputs, ctx);
  }

  diffShardRoots(otherRoots) {
    return diffShards(this.shardRoots(), otherRoots);
  }
}

export { bytesToHex, hexToBytes, concatBytes };