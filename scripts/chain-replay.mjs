#!/usr/bin/env node
/**
 * Offline replay / fork tool (equivalent of tools/replay).
 *
 * Usage:
 *   node scripts/chain-replay.mjs verify <replay.json>
 *   node scripts/chain-replay.mjs fork <a.json> <b.json>
 */
import fs from 'node:fs';
import { parseChainReplay, replayChain, compareReplays } from '../src/chain/replay.js';
import { verifyBytes } from '../src/chain/keys.js';

function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    return { ok: false, error: `cannot read ${file}: ${err.message}` };
  }
  return parseChainReplay(text);
}

function summarize(res) {
  if (!res.ok) return { ok: false, error: res.error };
  const out = {
    ok: true,
    sessionId: res.sessionId,
    blockCount: res.blockCount,
    stateRoot: res.stateRoot,
    finished: res.finished,
    winner: res.winner,
    endBlockResult: res.endBlockResult,
    endBlockHash: res.endBlockHash,
    rewards: res.rewards,
  };
  return out;
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === 'verify' && a) {
  const parsed = load(a);
  if (!parsed.ok) { console.log(JSON.stringify({ ok: false, error: parsed.error })); process.exit(1); }
  const res = replayChain(parsed.replay, { verify: verifyBytes });
  console.log(JSON.stringify(summarize(res), null, 2));
  if (!res.ok) process.exit(1);
} else if (cmd === 'fork' && a && b) {
  const pa = load(a);
  const pb = load(b);
  if (!pa.ok || !pb.ok) {
    console.log(JSON.stringify({ ok: false, error: pa.error || pb.error }));
    process.exit(1);
  }
  const res = compareReplays(pa.replay, pb.replay, { verify: verifyBytes });
  console.log(JSON.stringify({ ok: res.aOk && res.bOk, ...res }, null, 2));
  const fork = res.forkEpoch !== null;
  if (fork) process.exit(2);
  if (!res.aOk || !res.bOk) process.exit(1);
} else {
  console.error('usage: node scripts/chain-replay.mjs verify <file> | fork <a> <b>');
  process.exit(2);
}