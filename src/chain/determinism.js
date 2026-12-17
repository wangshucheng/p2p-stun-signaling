/**
 * Stage-0 determinism harness core (browser- and Node-compatible).
 * Replays N scripted duel games from scratch and emits one BLAKE3 digest; identical digest on
 * every runtime (Node desktop OS matrix + browser/WebView) = zero state_root divergence.
 *
 * No Node built-ins and no Ed25519/crypto randomness: only pure JS fixed-point/ChaCha/BLAKE3.
 */
import { blake3 } from './blake3.js';
import { bytesToHex, utf8, concatBytes } from './bytes.js';
import {
  createDeckOpenings, createInitialDuelState, executeDuelEpoch, duelStateRoot, cloneDuelState,
} from './core.js';
import { planEpochPayloads } from './planner.js';
import { merkleProofFromNodes } from './state.js';

export function runCoreGame(gameIndex, { k = 4, salt = 'default', maxEpochs = 80 } = {}) {
  const seed = blake3(utf8(`pummel-determinism:seed:${salt}:${gameIndex}`));
  const dealSeed = blake3(utf8(`pummel-determinism:deal:${salt}:${gameIndex}`));
  const sessionId = blake3(utf8(`pummel-determinism:session:${salt}:${gameIndex}`)).slice(0, 16);
  const deck = createDeckOpenings(dealSeed);
  const leafOpenings = new Map();
  deck.openings.forEach((o, index) => {
    leafOpenings.set(bytesToHex(deck.leaves[index]), {
      index, cardId: o.cardId, nonce: o.nonce, proof: merkleProofFromNodes(deck.leaves, index),
    });
  });
  let state = createInitialDuelState({ sessionId, seed, deck });
  const rootParts = [duelStateRoot(state)];
  const rootHexes = [bytesToHex(rootParts[0])];
  let epochs = 0;
  while (!state.finished && epochs < maxEpochs) {
    const plan = planEpochPayloads(state, k, leafOpenings);
    const exec = executeDuelEpoch(cloneDuelState(state), { k, playerPayloads: plan.payloads, epoch: epochs });
    if (bytesToHex(exec.stateRoot) !== bytesToHex(duelStateRoot(plan.nextState))) {
      throw new Error(`game ${gameIndex} epoch ${epochs}: planner/executor root mismatch`);
    }
    state = exec.state;
    rootParts.push(exec.stateRoot);
    rootHexes.push(bytesToHex(exec.stateRoot));
    epochs += 1;
  }
  if (!state.finished) throw new Error(`game ${gameIndex}: did not finish`);
  const digest = blake3(concatBytes(...rootParts.map((r) => blake3(r))));
  return { digest, rootHexes, epochs, winner: state.winner, resultCode: state.resultCode };
}

export function runDeterminism({ games = 1000, k = 4, salt = 'default' } = {}) {
  const start = Date.now();
  const gameDigests = [];
  let totalEpochs = 0;
  let frames = 0;
  for (let i = 0; i < games; i += 1) {
    const g = runCoreGame(i, { k, salt });
    gameDigests.push(g.digest);
    totalEpochs += g.epochs;
    frames += g.epochs * k;
  }
  const digest = blake3(concatBytes(...gameDigests));
  return {
    ok: true,
    mode: 'core-replay',
    games,
    k,
    salt,
    totalEpochs,
    frames,
    digest: bytesToHex(digest),
    elapsedMs: Date.now() - start,
  };
}