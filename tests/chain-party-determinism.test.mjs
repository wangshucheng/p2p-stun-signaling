import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runPartyDeterminism, EXPECTED_PARTY_DIGEST } from '../scripts/lib/party-determinism-harness.js';
import { getArg } from '../scripts/lib/cli-args.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('party determinism harness is self-consistent for small runs', () => {
  const a = runPartyDeterminism({ games: 20 });
  const b = runPartyDeterminism({ games: 20 });
  assert.deepStrictEqual(a, b);
  assert.match(a.digestHex, /^[0-9a-f]{64}$/);
  assert.equal(a.games, 20);
  assert.equal(a.finishedCount + a.drawCount, 20);
  assert.ok(a.totalEpochs > 0);
  const c = runPartyDeterminism({ games: 21 });
  assert.notEqual(c.digestHex, a.digestHex);
});

test('party determinism 1000-game gate matches pinned digest with both outcomes covered', { timeout: 180000 }, () => {
  const r = runPartyDeterminism({ games: 1000 });
  assert.match(EXPECTED_PARTY_DIGEST, /^[0-9a-f]{64}$/);
  assert.equal(r.digestHex, EXPECTED_PARTY_DIGEST);
  assert.equal(r.games, 1000);
  assert.equal(r.finishedCount + r.drawCount, 1000);
  assert.ok(r.finishedCount > 0, `finishedCount=${r.finishedCount}`);
  assert.ok(r.drawCount > 0, `drawCount=${r.drawCount}`);
});
test('party-determinism CLI honors space-separated --games and --expect forms', () => {
  const zeroHex = '0'.repeat(64);
  const r1 = spawnSync(process.execPath, ['scripts/party-determinism.mjs', '--games', '5', '--expect', zeroHex], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r1.status, 1, `expected exit 1 on digest mismatch, got status=${r1.status} stdout=${r1.stdout} stderr=${r1.stderr}`);
  assert.match(r1.stderr, /digest mismatch/);

  const digest5 = runPartyDeterminism({ games: 5 }).digestHex;
  const r2 = spawnSync(process.execPath, ['scripts/party-determinism.mjs', '--games', '5', '--expect', digest5], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r2.status, 0, `expected exit 0 on matching digest: ${r2.stderr}`);
  const parsed = JSON.parse(r2.stdout);
  assert.equal(parsed.games, 5, '--games 5 space form must control game count');
  assert.equal(parsed.digestHex, digest5);
});

test('chain-determinism CLI honors space-separated --games and --expect forms', () => {
  const zeroHex = '0'.repeat(64);
  const r = spawnSync(process.execPath, ['scripts/chain-determinism.mjs', '--games', '2', '--expect', zeroHex], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r.status, 1, `expected exit 1 on core digest mismatch, got status=${r.status} stderr=${r.stderr}`);
  assert.match(r.stderr, /digest mismatch/);
});

test('getArg supports --name=value, --name value, defaults and bare flag boundaries', () => {
  assert.equal(getArg(['--expect=abc'], 'expect', null), 'abc');
  assert.equal(getArg(['--expect', 'abc'], 'expect', null), 'abc');
  assert.equal(getArg(['--expect='], 'expect', 'def'), '');
  assert.equal(getArg(['--expect'], 'expect', 'def'), 'def');
  assert.equal(getArg(['--expect', '--print'], 'expect', null), null);
  assert.equal(getArg(['--games', '5', '--expect', 'ff'], 'games', '1000'), '5');
  assert.equal(getArg(['--games', '5', '--expect', 'ff'], 'expect', null), 'ff');
  assert.equal(getArg([], 'missing', 42), 42);
});

test('getArg requireValue throws on bare --expect / flag-followed value while default stays backward compatible', () => {
  assert.throws(() => getArg(['--expect'], 'expect', null, { requireValue: true }), /--expect/);
  assert.throws(() => getArg(['--expect', '--print'], 'expect', null, { requireValue: true }), /--expect/);
  assert.equal(getArg(['--expect'], 'expect', 'def'), 'def', 'default mode unchanged for boolean-flag callers');
  assert.equal(getArg(['--expect', 'abcd'], 'expect', null, { requireValue: true }), 'abcd');
  assert.equal(getArg(['--expect=abcd'], 'expect', null, { requireValue: true }), 'abcd');
  assert.equal(getArg([], 'expect', null, { requireValue: true }), null, 'absent flag still returns default');
});
