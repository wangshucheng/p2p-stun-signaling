/**
 * Pure deterministic planner shared by Node tools/tests and the browser determinism harness.
 * Only imports browser-safe pure modules (core/state/rng/fixed/bytes/blake3/party-input) — no node:crypto.
 *
 * Given a public core state and the dealer's leaf→opening map, produce both players' K-frame
 * payloads for one epoch. Used by demos/tests/CI; not part of consensus execution.
 *
 * `planEpochPayloadsWithPartyInputs` is the opt-in variant used by the browser duel bridge:
 * for frames belonging to `playerId`, it consumes real Pummel party turn/render inputs from
 * `takeInput(frame)` and picks among otherwise legal duel actions; other frames and empty
 * queues fall back to the same deterministic heuristic as `planEpochPayloads`.
 */
import {
  encodePlayerPayload, encodePlayAction, encodeDrawAction, encodePassAction,
  applyDuelFrame, cloneDuelState, executeDuelEpoch, DUEL_HAND_LIMIT, CARD_EFFECTS,
} from './core.js';
import { choosePartyInputCandidate } from './party-input.js';

const AGGRESSIVE_KINDS = new Set(['damage', 'drain', 'pierce', 'smash']);

function openingScore(opening) {
  const eff = opening && CARD_EFFECTS[opening.cardId];
  if (!eff) return -1;
  if (AGGRESSIVE_KINDS.has(eff.kind)) return Number(eff.amountQ);
  return -1;
}

function encodeCandidate(candidate) {
  if (candidate.kind === 'play') {
    const o = candidate.opening;
    return encodePlayAction({
      slot: candidate.slot, index: o.index, cardId: o.cardId, nonce: o.nonce, proof: o.proof,
    });
  }
  if (candidate.kind === 'draw') {
    const o = candidate.opening;
    return encodeDrawAction({
      index: o.index, cardId: o.cardId, nonce: o.nonce, proof: o.proof,
    });
  }
  return encodePassAction();
}

function buildFrameCandidates(state, leafOpenings, forcedPlayer = null) {
  const p = forcedPlayer === null ? state.turn.current : forcedPlayer;
  const hand = state.hands[p];
  const candidates = [];
  let bestSlot = -1;
  let bestScore = -1;
  let bestOpening = null;
  let drawOpening = null;
  for (let slot = 0; slot < hand.length; slot += 1) {
    const opening = leafOpenings.get(hand[slot]);
    if (!opening) continue;
    candidates.push({ kind: 'play', slot, opening });
    const score = openingScore(opening);
    if (score > bestScore) { bestScore = score; bestSlot = slot; bestOpening = opening; }
  }
  if (hand.length < DUEL_HAND_LIMIT && state.drawCursor < state.deckLeaves.length) {
    const nextLeafHex = state.deckLeaves[state.drawCursor];
    const opening = leafOpenings.get(nextLeafHex);
    if (opening) {
      drawOpening = opening;
      candidates.push({ kind: 'draw', opening });
    }
  }
  candidates.push({ kind: 'pass' });

  let defaultIndex = candidates.length - 1;
  if (bestScore > 0 && bestSlot >= 0) {
    defaultIndex = candidates.findIndex((c) => c.kind === 'play' && c.slot === bestSlot);
  } else if (drawOpening) {
    defaultIndex = candidates.findIndex((c) => c.kind === 'draw');
  } else if (bestSlot >= 0 && bestOpening) {
    defaultIndex = candidates.findIndex((c) => c.kind === 'play' && c.slot === bestSlot);
  }
  if (defaultIndex < 0) defaultIndex = candidates.length - 1;
  return { p, candidates, defaultIndex };
}

function emptyInputUsage() {
  return {
    localFrames: 0,
    realFrames: 0,
    fallbackFrames: 0,
    consumed: 0,
    bySource: { turn: 0, render: 0 },
    byOp: {},
  };
}

function accumulateInputUsage(target, delta) {
  if (!delta) return;
  target.localFrames += delta.localFrames || 0;
  target.realFrames += delta.realFrames || 0;
  target.fallbackFrames += delta.fallbackFrames || 0;
  target.consumed += delta.consumed || 0;
  for (const [source, count] of Object.entries(delta.bySource || {})) {
    target.bySource[source] = (target.bySource[source] || 0) + count;
  }
  for (const [op, count] of Object.entries(delta.byOp || {})) {
    target.byOp[op] = (target.byOp[op] || 0) + count;
  }
}

function planInternal(state, k, leafOpenings) {
  const temp = cloneDuelState(state);
  const frames = [[], []];
  for (let f = 0; f < k && !temp.finished; f += 1) {
    const { p, candidates, defaultIndex } = buildFrameCandidates(temp, leafOpenings);
    frames[p][f] = encodeCandidate(candidates[defaultIndex]);
    applyDuelFrame(temp, [frames[0][f] || new Uint8Array(0), frames[1][f] || new Uint8Array(0)], { epoch: 0, frame: f });
  }
  const payloads = [0, 1].map((pid) => encodePlayerPayload(frames[pid], k));
  return { payloads, nextState: temp, frames };
}

function fillPass(frames, pid, from, k) {
  for (let f = from; f < k; f += 1) {
    if (!frames[pid][f]) frames[pid][f] = encodePassAction();
  }
}

/**
 * Safe independent-frame planning for a player who only knows its own real party
 * inputs (the opponent's payload is chosen concurrently). Validity proof:
 *
 * - Starting player (`state.turn.current === playerId`): frame 0 is guaranteed to
 *   be its turn. While it keeps drawing the turn stays with it and the state it
 *   simulates depends only on its own actions (hand/deckCursor are private to its
 *   own play/draw); once it plays or passes, the turn ends and every remaining
 *   frame for this player is PASS, which is always legal whenever it acts again.
 * - Other player: frame 0 is always the starting player's turn, so frame 0 is
 *   PASS. On frame 1 the player can only be active when the starter ended its
 *   turn at frame 0 via PLAY/PASS (not DRAW), which leaves this player's hand and
 *   deckCursor exactly as at epoch start. So a PLAY/DRAW/PASS chosen from the
 *   epoch-start state is legal if frame 1 is active, and ignored otherwise. All
 *   later frames are PASS.
 *
 * This is why real inputs never make a signed K-frame payload illegal even
 * though both players choose their actions independently.
 */
function planSafeInternal(state, k, leafOpenings, { playerId, takeInput = null } = {}) {
  const frames = [[], []];
  const inputUsage = emptyInputUsage();
  const other = playerId === 0 ? 1 : 0;
  const chooseSafe = (baseState, frame, forcedPlayer = null) => {
    const { candidates, defaultIndex } = buildFrameCandidates(baseState, leafOpenings, forcedPlayer);
    let chosen = defaultIndex;
    inputUsage.localFrames += 1;
    let record = null;
    if (typeof takeInput === 'function') {
      try { record = takeInput(frame); } catch { record = null; }
    }
    if (record) {
      inputUsage.consumed += 1;
      inputUsage.realFrames += 1;
      if (record.source) inputUsage.bySource[record.source] = (inputUsage.bySource[record.source] || 0) + 1;
      if (record.op) inputUsage.byOp[record.op] = (inputUsage.byOp[record.op] || 0) + 1;
      chosen = choosePartyInputCandidate(record, candidates, defaultIndex, frame);
    } else {
      inputUsage.fallbackFrames += 1;
    }
    return encodeCandidate(candidates[chosen] || candidates[defaultIndex]);
  };

  if (state.turn.current === playerId) {
    const temp = cloneDuelState(state);
    let f = 0;
    for (; f < k && !temp.finished && temp.turn.current === playerId; f += 1) {
      const action = chooseSafe(temp, f);
      frames[playerId][f] = action;
      const inputPair = playerId === 0
        ? [action, new Uint8Array(0)]
        : [new Uint8Array(0), action];
      applyDuelFrame(temp, inputPair, { epoch: 0, frame: f });
    }
    fillPass(frames, playerId, f, k);
  } else {
    frames[playerId][0] = encodePassAction();
    if (k > 1) {
      frames[playerId][1] = chooseSafe(state, 1, playerId);
      fillPass(frames, playerId, 2, k);
    } else {
      fillPass(frames, playerId, 1, k);
    }
  }
  // The returned pair only carries this player's real plan plus PASS frames for
  // the opponent; it is a legal standalone pair used for convenience nextState
  // and tests. Production peers sign only payloads[playerId] and combine both
  // peers' independently planned safe payloads on chain.
  fillPass(frames, other, 0, k);
  const payloads = [0, 1].map((pid) => encodePlayerPayload(frames[pid], k));
  const nextState = executeDuelEpoch(state, { k, playerPayloads: payloads, epoch: 0 }).state;
  return { payloads, nextState, frames, inputUsage };
}

function planSharedInternal(state, k, leafOpenings, inputsByPlayer) {
  const temp = cloneDuelState(state);
  const frames = [[], []];
  const usage = [emptyInputUsage(), emptyInputUsage()];
  const cursors = [0, 0];
  for (let f = 0; f < k && !temp.finished; f += 1) {
    const { p, candidates, defaultIndex } = buildFrameCandidates(temp, leafOpenings);
    const list = inputsByPlayer[p] || [];
    let record = null;
    if (cursors[p] < list.length) {
      record = list[cursors[p]];
      cursors[p] += 1;
    }
    const u = usage[p];
    u.localFrames += 1;
    let chosen = defaultIndex;
    if (record) {
      u.consumed += 1;
      u.realFrames += 1;
      if (record.source) u.bySource[record.source] = (u.bySource[record.source] || 0) + 1;
      if (record.op) u.byOp[record.op] = (u.byOp[record.op] || 0) + 1;
      chosen = choosePartyInputCandidate(record, candidates, defaultIndex, f);
    } else {
      u.fallbackFrames += 1;
    }
    const action = encodeCandidate(candidates[chosen] || candidates[defaultIndex]);
    frames[p][f] = action;
    const pair = p === 0
      ? [action, new Uint8Array(0)]
      : [new Uint8Array(0), action];
    applyDuelFrame(temp, pair, { epoch: 0, frame: f });
  }
  const payloads = [0, 1].map((pid) => encodePlayerPayload(frames[pid], k));
  return { payloads, nextState: temp, frames, inputUsageByPlayer: usage };
}

export function planEpochPayloads(state, k, leafOpenings, { preferDrawFirst = true } = {}) {
  void preferDrawFirst;
  return planInternal(state, k, leafOpenings);
}

/**
 * Deterministic JOINT planner that consumes frozen input slices for BOTH players.
 * Both peers run it over the identical confirmed state + bundles, so each signs
 * its own payload from a mutually consistent joint plan. With empty inputs it
 * produces exactly the same payloads/nextState as planEpochPayloads.
 */
export function planEpochPayloadsWithSharedInputs(state, k, leafOpenings, {
  inputsByPlayer = [null, null],
  preferDrawFirst = true,
} = {}) {
  void preferDrawFirst;
  if (!Array.isArray(inputsByPlayer) || inputsByPlayer.length !== 2) {
    throw new TypeError('inputsByPlayer must be a two-element array');
  }
  const clean = inputsByPlayer.map((list) => {
    if (list === null || list === undefined) return [];
    if (!Array.isArray(list)) throw new TypeError('inputsByPlayer entries must be arrays or null');
    return list;
  });
  return planSharedInternal(state, k, leafOpenings, clean);
}

/** Deterministic safe planner that consumes real Pummel party inputs for one player's frames. */
export function planEpochPayloadsWithPartyInputs(state, k, leafOpenings, {
  playerId = 0,
  takeInput = null,
  preferDrawFirst = true,
} = {}) {
  if (playerId !== null && playerId !== 0 && playerId !== 1) throw new RangeError('playerId must be 0, 1 or null');
  if (takeInput !== null && takeInput !== undefined && typeof takeInput !== 'function') {
    throw new TypeError('takeInput must be a function or null');
  }
  void preferDrawFirst;
  if (playerId === null) {
    return { ...planEpochPayloads(state, k, leafOpenings), inputUsage: emptyInputUsage() };
  }
  return planSafeInternal(state, k, leafOpenings, { playerId, takeInput });
}

export { accumulateInputUsage, emptyInputUsage };