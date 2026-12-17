/**
 * Pure deterministic planner shared by Node tools/tests and the browser determinism harness.
 * Only imports browser-safe pure modules (core/state/rng/fixed/bytes/blake3) — no node:crypto.
 *
 * Given a public core state and the dealer's leaf→opening map, produce both players' K-frame
 * payloads for one epoch. Used by demos/tests/CI; not part of consensus execution.
 */
import {
  encodePlayerPayload, encodePlayAction, encodeDrawAction, encodePassAction,
  applyDuelFrame, cloneDuelState, DUEL_HAND_LIMIT, CARD_EFFECTS,
} from './core.js';

const AGGRESSIVE_KINDS = new Set(['damage', 'drain', 'pierce', 'smash']);

function openingScore(opening) {
  const eff = opening && CARD_EFFECTS[opening.cardId];
  if (!eff) return -1;
  if (AGGRESSIVE_KINDS.has(eff.kind)) return Number(eff.amountQ);
  return -1;
}

export function planEpochPayloads(state, k, leafOpenings, { preferDrawFirst = true } = {}) {
  const temp = cloneDuelState(state);
  const frames = [[], []];
  for (let f = 0; f < k && !temp.finished; f += 1) {
    const p = temp.turn.current;
    let action = null;
    let bestSlot = -1;
    let bestScore = -1;
    let bestOpening = null;
    const hand = temp.hands[p];
    for (let slot = 0; slot < hand.length; slot += 1) {
      const opening = leafOpenings.get(hand[slot]);
      if (!opening) continue;
      const score = openingScore(opening);
      if (score > bestScore) { bestScore = score; bestSlot = slot; bestOpening = opening; }
    }
    // Play the strongest damage card; otherwise draw (if room) or play a utility card.
    if (bestScore > 0 && bestSlot >= 0) {
      action = encodePlayAction({
        slot: bestSlot, index: bestOpening.index, cardId: bestOpening.cardId, nonce: bestOpening.nonce, proof: bestOpening.proof,
      });
    } else if (temp.hands[p].length < DUEL_HAND_LIMIT && temp.drawCursor < temp.deckLeaves.length) {
      const nextLeafHex = temp.deckLeaves[temp.drawCursor];
      const opening = leafOpenings.get(nextLeafHex);
      if (opening) {
        action = encodeDrawAction({
          index: opening.index, cardId: opening.cardId, nonce: opening.nonce, proof: opening.proof,
        });
      }
    }
    if (!action && bestSlot >= 0 && bestOpening) {
      action = encodePlayAction({
        slot: bestSlot, index: bestOpening.index, cardId: bestOpening.cardId, nonce: bestOpening.nonce, proof: bestOpening.proof,
      });
    }
    if (!action && preferDrawFirst && temp.hands[p].length < DUEL_HAND_LIMIT && temp.drawCursor < temp.deckLeaves.length) {
      const nextLeafHex = temp.deckLeaves[temp.drawCursor];
      const opening = leafOpenings.get(nextLeafHex);
      if (opening) {
        action = encodeDrawAction({
          index: opening.index, cardId: opening.cardId, nonce: opening.nonce, proof: opening.proof,
        });
      }
    }
    if (!action) action = encodePassAction();
    frames[p][f] = action;
    applyDuelFrame(temp, [frames[0][f] || new Uint8Array(0), frames[1][f] || new Uint8Array(0)], { epoch: 0, frame: f });
  }
  const payloads = [0, 1].map((pid) => encodePlayerPayload(frames[pid], k));
  return { payloads, nextState: temp, frames };
}