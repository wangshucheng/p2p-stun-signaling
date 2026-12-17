import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runChainDemo } from '../scripts/chain-demo.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_CLI = path.join(REPO_ROOT, 'scripts', 'chain-demo.mjs');
const DETERMINISM_CLI = path.join(REPO_ROOT, 'scripts', 'chain-determinism.mjs');
const LEDGER_SERVER = path.join(REPO_ROOT, 'scripts', 'chain-ledger-server.mjs');
const EXAMPLE_REPLAY = path.join(REPO_ROOT, 'examples', 'chain-demo-replay.json');

test('runChainDemo: full session -> selection -> genesis -> BFT duel -> EndBlock -> ledger -> client -> replay', () => {
  const r = runChainDemo();
  assert.equal(r.demo, 'pummel-chain lockstep v2');
  assert.match(r.sessionId, /^[0-9a-f]{32}$/);
  assert.equal(r.selectedMiners.length, 4);
  assert.equal(r.selectedMiners.filter((m) => m.via === 'system_draw').length, 2);
  assert.equal(r.selectedMiners.filter((m) => m.via.startsWith('nomination:')).length, 2);
  assert.ok(r.epochsRun >= 2);
  assert.equal(r.blockCount, r.epochsRun);
  assert.equal(r.k, 4);
  assert.equal(r.shadowStateRootMatched, true);
  assert.match(r.finalStateRoot, /^[0-9a-f]{64}$/);
  assert.equal(r.replayCheck.ok, true, r.replayCheck.error || '');
  assert.equal(r.replayCheck.blockCount, r.blockCount);
  assert.equal(r.replayCheck.stateRoot, r.finalStateRoot);
  assert.equal(r.replayCheck.endBlockResult, 0);
  assert.equal(r.resultCode, 0);
  assert.ok(r.winner === 0 || r.winner === 1);
  // EndBlock = 96 + n*65 with >= 3 miner signatures
  assert.equal((r.endBlockHexLength - 96) % 65, 0);
  assert.ok((r.endBlockHexLength - 96) / 65 >= 3);
  // settlement accounting
  assert.equal(r.settlement.duplicateReplayWasIdempotent, true);
  assert.equal(r.settlement.totalFee, '15');
  const totalReward = BigInt(r.settlement.totalReward);
  assert.equal(totalReward, BigInt(r.blockCount) * 100n);
  const creditSum = r.settlement.credits.reduce((a, c) => a + BigInt(c.amount), 0n);
  assert.equal(creditSum, totalReward);
  assert.equal(r.settlement.credits.reduce((a, c) => a + c.epochs, 0), r.blockCount);
  assert.equal(r.ledger.sessionStatus, 'settled');
  assert.equal(r.ledger.escrowRemaining, (5000n - totalReward).toString());
  assert.equal(r.ledger.feesCollected, '15');
  assert.equal(r.ledger.player0Balance, '990');
  assert.equal(r.ledger.player1Balance, '95');
  // client confirmed every block with zero mismatch/anomaly
  assert.equal(r.client.confirmedEpoch, r.blockCount - 1);
  assert.equal(r.client.stateRoot, r.finalStateRoot);
  assert.equal(r.client.mismatches, 0);
  assert.equal(r.client.anomaly, false);
  // portable replay payload is complete
  assert.equal(r.replay.format, 'pummel-chain.replay');
  assert.equal(r.replay.blocks.length, r.blockCount);
  assert.ok(r.replay.endBlock);
  assert.equal(r.replay.sessionId, r.sessionId);

  // tiny escrow is enforced by the ledger at settlement time
  assert.throws(() => runChainDemo({ rewardBudget: 100n }), (err) => err.code === 'INSUFFICIENT_ESCROW');
});

test('chain-demo CLI writes the replay artifact; checked-in example is current and valid', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-chain-demo-'));
  try {
    const outPath = path.join(dir, 'replay.json');
    const out = spawnSync(process.execPath, [DEMO_CLI, '--out', outPath, '--quiet'], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    const summary = JSON.parse(out.stdout);
    assert.equal(summary.ok, true);
    assert.ok(summary.epochsRun >= 2);
    const replay = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(replay.format, 'pummel-chain.replay');
    assert.equal(replay.blocks.length, summary.blockCount);
    const verify = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'chain-replay.mjs'), 'verify', outPath], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(verify.status, 0, verify.stderr || verify.stdout);
    assert.equal(JSON.parse(verify.stdout).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // the committed example must remain parseable and verifiable
  assert.ok(fs.existsSync(EXAMPLE_REPLAY), 'examples/chain-demo-replay.json should exist');
  const verifyEx = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'chain-replay.mjs'), 'verify', EXAMPLE_REPLAY], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(verifyEx.status, 0, verifyEx.stderr || verifyEx.stdout);
  assert.equal(JSON.parse(verifyEx.stdout).ok, true);
});

test('chain-determinism CLI: repeated runs produce identical core and consensus digests', () => {
  const run = () => {
    const out = spawnSync(process.execPath, [DETERMINISM_CLI, '--games=3', '--k=4', '--salt=test', '--consensus-games=1'], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    return JSON.parse(out.stdout);
  };
  const a = run();
  const b = run();
  assert.equal(a.core.ok, true);
  assert.equal(a.core.games, 3);
  assert.equal(a.core.k, 4);
  assert.equal(a.core.salt, 'test');
  assert.match(a.core.digest, /^[0-9a-f]{64}$/);
  assert.ok(a.core.totalEpochs >= 3);
  assert.equal(a.core.frames, a.core.totalEpochs * 4);
  assert.deepEqual(a.core.digest, b.core.digest);
  assert.deepEqual(a.core.totalEpochs, b.core.totalEpochs);
  assert.equal(a.consensus.ok, true);
  assert.equal(a.consensus.games, 1);
  assert.equal(a.consensus.roots.length, 1);
  assert.match(a.consensus.digest, /^[0-9a-f]{64}$/);
  assert.equal(a.consensus.digest, b.consensus.digest);
  // different salt changes the digest
  const c = spawnSync(process.execPath, [DETERMINISM_CLI, '--games=3', '--k=4', '--salt=other'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  assert.notEqual(JSON.parse(c.stdout).core.digest, a.core.digest);
  // invalid args
  const bad = spawnSync(process.execPath, [DETERMINISM_CLI, '--games=0'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(bad.status, 2);
});

test('chain-ledger-server CLI: boots with WAL, serves /health, stops cleanly', async () => {
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const p = probe.address().port;
      probe.close(() => resolve(p));
    });
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ledger-cli-'));
  const walPath = path.join(dir, 'ledger.wal.jsonl');
  const child = spawn(process.execPath, [LEDGER_SERVER], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      P2P_LEDGER_PORT: String(port),
      P2P_LEDGER_HOST: '127.0.0.1',
      P2P_LEDGER_WAL: walPath,
      P2P_LEDGER_ADMIN_TOKEN: 'cli-test-token',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const banner = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`ledger server did not start: ${buf}`)), 8000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        const line = buf.split('\n').find((l) => l.trim());
        if (line) {
          clearTimeout(timer);
          try { resolve(JSON.parse(line)); } catch (err) { reject(err); }
        }
      });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`exited early with ${code}`)); });
    });
    assert.equal(banner.ok, true);
    assert.equal(banner.service, 'pummel-chain-ledger');
    assert.equal(banner.port, port);
    assert.equal(banner.adminTokenSet, true);
    assert.match(banner.ledgerPubkey, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(path.join(dir, 'ledger.wal.jsonl')) === false || true); // WAL created on first event or pre-created

    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'pummel-chain-ledger');
    assert.equal(body.accounts, 0);
    // admin route without token is forbidden even with a bogus body
    const forbidden = await fetch(`http://127.0.0.1:${port}/accounts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pubkey: '00'.repeat(32), balance: '1' }),
    });
    assert.equal(forbidden.status, 403);
    // with token creates an account (WAL event persisted)
    const created = await fetch(`http://127.0.0.1:${port}/accounts`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ledger-admin-token': 'cli-test-token' },
      body: JSON.stringify({ pubkey: '11'.repeat(32), balance: '7' }),
    });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).account.balance, '7');
    assert.equal(fs.readFileSync(walPath, 'utf8').trim().split('\n').length, 1);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});