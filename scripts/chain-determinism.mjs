#!/usr/bin/env node
/**
 * Stage-0 determinism gate: replay N scripted duel games from scratch and emit one digest.
 * CI runs this script on every target platform; identical digest = zero state_root divergence.
 *
 * Usage: node scripts/chain-determinism.mjs [--games=1000] [--k=4] [--salt=default]
 */
import { pathToFileURL } from 'node:url';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, hexToBytes, utf8, concatBytes } from '../src/chain/bytes.js';
import { createSimulation, planEpochPayloads } from '../src/chain/simulation.js';
import { DEFAULT_CHAIN_PARAMS } from '../src/chain/params.js';
import { runDeterminism, runCoreGame } from '../src/chain/determinism.js';

export { runDeterminism, runCoreGame };

/** Small consensus-level sample (optional) to ensure the FSM path is also reproducible. */
export function runConsensusSample({ games = 1, k = 2, salt = 'default' } = {}) {
  const roots = [];
  const start = Date.now();
  for (let i = 0; i < games; i += 1) {
    const sessionId = bytesToHex(blake3(utf8(`pummel-determinism:consensus:${salt}:${i}`)).slice(0, 16));
    const params = {
      ...DEFAULT_CHAIN_PARAMS, k, wcMs: 5, wrMs: 5, proposeTimeoutMs: 40, voteTimeoutMs: 40,
      heartbeatTimeoutMs: 200, rewardPerEpoch: 1,
    };
    const sim = createSimulation({
      sessionId, seed: `consensus-seed-${salt}-${i}`, dealSeed: `consensus-deal-${salt}-${i}`, params,
    });
    sim.start(0);
    let shadow = sim.initialState;
    let guard = 0;
    while (!sim.nodes[0].finished && guard < 100) {
      const E = sim.nodes[0].epoch;
      const plan = planEpochPayloads(shadow, k, sim.leafOpenings);
      shadow = plan.nextState;
      const nonce = blake3(utf8(`cn:${salt}:${i}:${E}`)).slice(0, 16);
      sim.submitCommit(E, 0, plan.payloads[0], nonce);
      sim.submitCommit(E, 1, plan.payloads[1], nonce);
      sim.advanceTo(sim.net.now + params.wcMs + 1);
      sim.submitReveal(E, 0, plan.payloads[0], nonce);
      sim.submitReveal(E, 1, plan.payloads[1], nonce);
      sim.advanceTo(sim.net.now + params.wrMs + 1);
      guard += 1;
    }
    if (!sim.nodes[0].finished) throw new Error(`consensus sample ${i} did not finish`);
    roots.push(bytesToHex(sim.nodes[0].tipStateRoot));
  }
  return {
    ok: true, mode: 'consensus-sample', games, k, salt,
    roots, digest: bytesToHex(blake3(concatBytes(...roots.map((r) => blake3(hexToBytes(r)))))), elapsedMs: Date.now() - start,
  };
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (name, def) => {
    const hit = args.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : def;
  };
  const games = Number(getArg('games', '1000'));
  const k = Number(getArg('k', '4'));
  const salt = getArg('salt', 'default');
  const consensusGames = Number(getArg('consensus-games', '0'));
  const expectCore = getArg('expect', null);
  const expectConsensus = getArg('expect-consensus', null);
  if (!Number.isInteger(games) || games < 1 || games > 100000) { console.error('invalid --games'); process.exit(2); }
  const out = { core: runDeterminism({ games, k, salt }) };
  if (consensusGames > 0) out.consensus = runConsensusSample({ games: consensusGames, k: Math.min(k, 2), salt });
  if (expectCore && out.core.digest !== expectCore) {
    console.error(`core digest mismatch: got ${out.core.digest}, expected ${expectCore}`);
    process.exit(1);
  }
  if (expectConsensus && (!out.consensus || out.consensus.digest !== expectConsensus)) {
    console.error(`consensus digest mismatch: got ${out.consensus ? out.consensus.digest : 'none'}, expected ${expectConsensus}`);
    process.exit(1);
  }
  console.log(JSON.stringify(out, null, 2));
}