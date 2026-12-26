#!/usr/bin/env node
/**
 * Party 1000-game determinism gate (Node). Prints the digest and asserts it equals the
 * pinned EXPECTED_PARTY_DIGEST constant (or --expect=<hex> override).
 *
 * Usage: node scripts/party-determinism.mjs [--games=1000] [--expect=<64-hex>] [--print]
 */
import { pathToFileURL } from 'node:url';
import { EXPECTED_PARTY_DIGEST, runPartyDeterminism } from './lib/party-determinism-harness.js';

export { EXPECTED_PARTY_DIGEST, runPartyDeterminism };

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (name, def) => {
    const hit = args.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : def;
  };
  const games = Number(getArg('games', '1000'));
  const printOnly = args.includes('--print');
  const expect = getArg('expect', null);
  if (!Number.isInteger(games) || games < 1 || games > 100000) { console.error('invalid --games'); process.exit(2); }
  const started = Date.now();
  const result = runPartyDeterminism({ games });
  const out = { ...result, elapsedMs: Date.now() - started };
  const expected = expect || (games === 1000 ? EXPECTED_PARTY_DIGEST : null);
  if (!printOnly && expected && result.digestHex !== expected) {
    console.error(`party digest mismatch: got ${result.digestHex}, expected ${expected}`);
    console.log(JSON.stringify(out, null, 2));
    process.exit(1);
  }
  if (!printOnly && !expected && games === 1000) {
    console.error('EXPECTED_PARTY_DIGEST is not pinned yet; run with --print first');
    process.exit(1);
  }
  if (!printOnly && (result.finishedCount + result.drawCount !== games)) {
    console.error('finishedCount + drawCount !== games');
    process.exit(1);
  }
  console.log(JSON.stringify(out, null, 2));
}