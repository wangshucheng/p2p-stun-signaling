import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, hexToBytes, utf8 } from '../src/chain/bytes.js';
import { verifyBytes } from '../src/chain/keys.js';
import {
  PROTOCOL_VERSION, signBlockHeader, decodeBlockHeader, computeCommitHash, computeCommitRoot, computeRevealRoot,
  decodeEndBlock, signEndBlock, computeRewardsRoot,
} from '../src/chain/protocol.js';
import { encodePlayerPayload, executeDuelEpoch, cloneDuelState } from '../src/chain/core.js';
import { planEpochPayloads } from '../src/chain/simulation.js';
import {
  buildChainReplay, parseChainReplay, replayChain, compareReplays, compareStateShards,
  CHAIN_REPLAY_FORMAT, CHAIN_REPLAY_VERSION, CHAIN_REPLAY_MAX_BLOCKS, CHAIN_REPLAY_MAX_BYTES,
} from '../src/chain/replay.js';
import { makeSim, finishPlannedGame } from './chain-helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPLAY_CLI = path.join(REPO_ROOT, 'scripts', 'chain-replay.mjs');

function makeSingleBlockReplay(sim, payloads) {
  const k = sim.params.k;
  const nonce0 = blake3(utf8('replay:nonce:0')).slice(0, 16);
  const nonce1 = blake3(utf8('replay:nonce:1')).slice(0, 16);
  const commits = [
    computeCommitHash(sim.sessionId, 0, 0, payloads[0], nonce0),
    computeCommitHash(sim.sessionId, 0, 1, payloads[1], nonce1),
  ];
  const commitRoot = computeCommitRoot(sim.sessionId, 0, commits);
  const revealRoot = computeRevealRoot(payloads);
  const exec = executeDuelEpoch(cloneDuelState(sim.initialState), { k, playerPayloads: payloads, epoch: 0 });
  const headerBytes = signBlockHeader({
    version: PROTOCOL_VERSION, sessionId: sim.sessionId, epoch: 0,
    prevStateRoot: sim.initialStateRoot, commitRoot, revealRoot,
    newStateRoot: exec.stateRoot, proposerId: 0,
  }, sim.miners[0].signer.sign);
  return buildChainReplay({
    genesisBytes: sim.genesisBytes,
    blocks: [{ epoch: 0, view: 0, headerBytes, payloads, commits }],
    endBlock: null,
  });
}

test('build/parse/replay: portable replay verifies genesis, blocks, rewards and EndBlock', () => {
  const sim = makeSim();
  const fin = finishPlannedGame(sim);
  const replay = buildChainReplay({ genesisBytes: sim.genesisBytes, blocks: fin.blocks, endBlock: fin.endBlock });
  assert.equal(replay.format, CHAIN_REPLAY_FORMAT);
  assert.equal(replay.version, CHAIN_REPLAY_VERSION);
  assert.equal(replay.sessionId, sim.sessionIdHex);
  assert.equal(replay.blocks.length, fin.epochs);
  assert.ok(replay.endBlock);
  assert.equal(replay.endBlockHash, bytesToHex(blake3(fin.endBlock)));
  // JSON round-trip through parseChainReplay
  const parsed = parseChainReplay(JSON.stringify(replay));
  assert.equal(parsed.ok, true);
  const res = replayChain(parsed.replay, { verify: verifyBytes });
  assert.equal(res.ok, true, res.error || '');
  assert.equal(res.sessionId, sim.sessionIdHex);
  assert.equal(res.blockCount, fin.epochs);
  assert.equal(res.stateRoot, bytesToHex(sim.nodes[0].tipStateRoot));
  assert.equal(res.finished, true);
  assert.equal(res.endBlockResult, fin.endBlockDecoded.result);
  assert.equal(res.endBlockHash, replay.endBlockHash);
  assert.equal(res.state.finished, true);
  assert.equal(res.state.winner, fin.shadowState.winner);
  const totalReward = res.rewards.reduce((a, r) => a + BigInt(r.amount), 0n);
  assert.equal(totalReward, BigInt(fin.rewards.reduce((a, r) => a + r.amount, 0n)));
  assert.deepEqual(
    res.rewards.map((r) => [r.minerId, r.epochs, r.amount]),
    fin.rewards.map((r) => [r.minerId, r.epochs, r.amount.toString()]),
  );
  // a replay without EndBlock verifies blocks but reports no settlement
  const noEnd = { ...replay, endBlock: null, endBlockHash: null };
  const noEndRes = replayChain(noEnd);
  assert.equal(noEndRes.ok, true);
  assert.equal(noEndRes.endBlockResult, null);
  assert.equal(noEndRes.stateRoot, res.stateRoot);
});

test('replay tampering: bad genesis, block header/payload/signature/state root, EndBlock sig/rewards/fee', () => {
  const sim = makeSim();
  const fin = finishPlannedGame(sim);
  const golden = buildChainReplay({ genesisBytes: sim.genesisBytes, blocks: fin.blocks, endBlock: fin.endBlock });
  const clone = () => JSON.parse(JSON.stringify(golden));

  // genesis rules_hash byte flipped -> all miner signatures invalid
  let r = clone();
  const gb = hexToBytes(r.genesis);
  gb[23] ^= 1;
  r.genesis = bytesToHex(gb);
  let res = replayChain(r);
  assert.equal(res.ok, false);
  assert.match(res.error, /^genesis signatures:/);

  // payload extended without changing header -> reveal_root mismatch
  r = clone();
  r.blocks[0].payloads[0] += 'ff';
  res = replayChain(r);
  assert.equal(res.ok, false);
  assert.match(res.error, /block 0: reveal_root mismatch/);

  // signature byte flipped -> proposer signature invalid
  r = clone();
  const hb = hexToBytes(r.blocks[0].header);
  hb[hb.length - 1] ^= 1;
  r.blocks[0].header = bytesToHex(hb);
  res = replayChain(r);
  assert.equal(res.ok, false);
  assert.match(res.error, /block 0: bad proposer signature/);

  // validly re-signed block header with forged new_state_root -> state_root mismatch with expected/actual
  r = clone();
  const orig = decodeBlockHeader(hexToBytes(r.blocks[0].header));
  const forgedBytes = signBlockHeader({
    version: orig.version, sessionId: orig.sessionId, epoch: orig.epoch,
    prevStateRoot: orig.prevStateRoot, commitRoot: orig.commitRoot, revealRoot: orig.revealRoot,
    newStateRoot: blake3(utf8('forged-new-root')), proposerId: orig.proposerId,
  }, sim.miners[orig.proposerId].signer.sign);
  r.blocks[0].header = bytesToHex(forgedBytes);
  res = replayChain(r);
  assert.equal(res.ok, false);
  assert.match(res.error, /block 0: state_root mismatch/);
  assert.equal(res.expected, bytesToHex(blake3(utf8('forged-new-root'))));
  assert.match(res.actual, /^[0-9a-f]{64}$/);

  // EndBlock signature byte flipped
  r = clone();
  const eb = hexToBytes(r.endBlock);
  eb[eb.length - 1] ^= 1;
  r.endBlock = bytesToHex(eb);
  res = replayChain(r);
  assert.equal(res.ok, false);
  assert.match(res.error, /^EndBlock signatures:/);

  // validly re-signed EndBlock with wrong rewards_root
  const decoded = decodeEndBlock(fin.endBlock);
  const signers = sim.miners.slice(0, 3).map((m) => ({ id: m.id, sign: m.signer.sign }));
  const wrongRootEnd = signEndBlock({
    version: decoded.version, sessionId: decoded.sessionId, lastEpoch: decoded.lastEpoch,
    lastBlockHash: decoded.lastBlockHash, rewardsRoot: blake3(utf8('wrong-rewards-root')),
    totalFee: decoded.totalFee, result: decoded.result,
  }, signers);
  r = clone();
  r.endBlock = bytesToHex(wrongRootEnd);
  res = replayChain(r);
  assert.equal(res.ok, false);
  assert.match(res.error, /EndBlock rewards_root mismatch/);

  // validly re-signed EndBlock with wrong total_fee
  const wrongFeeEnd = signEndBlock({
    version: decoded.version, sessionId: decoded.sessionId, lastEpoch: decoded.lastEpoch,
    lastBlockHash: decoded.lastBlockHash, rewardsRoot: decoded.rewardsRoot,
    totalFee: decoded.totalFee + 1n, result: decoded.result,
  }, signers);
  r = clone();
  r.endBlock = bytesToHex(wrongFeeEnd);
  res = replayChain(r);
  assert.equal(res.ok, false);
  assert.match(res.error, /EndBlock total_fee mismatch/);

  // EndBlock missing -> replay still valid but unsettled; last_block_hash tampered in header? covered by signed header.
  r = clone();
  r.endBlock = bytesToHex(fin.endBlock).replace(/.$/, (c) => (c === '0' ? '1' : '0'));
  // that only changes signature/hex; ensure it fails either signatures or hash preimage
  res = replayChain(r);
  assert.equal(res.ok, false);
});

test('fork reproduction: first diverging epoch localized to state shards (not placeholder)', () => {
  const sim = makeSim();
  const k = sim.params.k;
  const empty = [encodePlayerPayload([], k), encodePlayerPayload([], k)];
  const planned = planEpochPayloads(sim.initialState, k, sim.leafOpenings).payloads;
  const replayA = makeSingleBlockReplay(sim, empty);
  const replayB = makeSingleBlockReplay(sim, planned);
  assert.equal(replayChain(replayA).ok, true);
  assert.equal(replayChain(replayB).ok, true);
  assert.notEqual(replayChain(replayA).stateRoot, replayChain(replayB).stateRoot);
  const fork = compareReplays(replayA, replayB);
  assert.equal(fork.aOk, true);
  assert.equal(fork.bOk, true);
  assert.equal(fork.sameSession, true);
  assert.equal(fork.forkEpoch, 0);
  assert.equal(fork.classification, 'divergent_execution');
  assert.ok(fork.differingShards.length > 0, 'shards should differ');
  assert.notEqual(fork.stateRoots.a, fork.stateRoots.b);
  // compareStateShards matches fork's shard localization
  const stA = replayChain(replayA).state;
  const stB = replayChain(replayB).state;
  const direct = compareStateShards(stA, stB);
  assert.deepEqual(direct.differingShards, fork.differingShards);
  // identical replays
  const same = compareReplays(replayA, replayA);
  assert.equal(same.classification, 'identical');
  assert.equal(same.forkEpoch, null);
  assert.deepEqual(same.differingShards, []);
  // divergent length (prefix) fork
  const fin = finishPlannedGame(makeSim());
  const full = buildChainReplay({ genesisBytes: sim.genesisBytes, blocks: fin.blocks, endBlock: fin.endBlock });
  const prefix = { ...full, blocks: full.blocks.slice(0, 1), endBlock: null, endBlockHash: null };
  const lengthFork = compareReplays(prefix, full);
  assert.equal(lengthFork.classification, 'divergent_length');
  assert.equal(lengthFork.forkEpoch, 1);
  // divergent genesis
  const otherSim = makeSim({ sessionId: 'ffeeddccbbaa99887766554433221100' });
  const other = makeSingleBlockReplay(otherSim, empty);
  const genFork = compareReplays(replayA, other);
  assert.equal(genFork.classification, 'divergent_genesis');
  assert.equal(genFork.sameSession, false);
  // invalid chain reported in errors
  const broken = JSON.parse(JSON.stringify(replayB));
  broken.blocks[0].payloads[0] += 'ff';
  const inv = compareReplays(broken, replayB);
  assert.equal(inv.classification, 'invalid_chain');
  assert.equal(inv.aOk, false);
  assert.ok(inv.errors.a);

  // direct shard localization via state mutations
  const state = replayChain(replayA).state;
  const mutUnits = cloneDuelState(state);
  mutUnits.hp[0] -= 1n;
  assert.ok(compareStateShards(state, mutUnits).differingShards.includes('units'));
  const mutHand = cloneDuelState(state);
  mutHand.hands[0][0] = bytesToHex(blake3(utf8('another-card')));
  assert.ok(compareStateShards(state, mutHand).differingShards.includes('hand'));
  assert.deepEqual(compareStateShards(state, cloneDuelState(state)).differingShards, []);
});

test('parseChainReplay rejects malformed, unsupported and oversized inputs', () => {
  assert.equal(parseChainReplay('').ok, false);
  assert.equal(parseChainReplay('{not json').ok, false);
  assert.equal(parseChainReplay('[]').ok, false);
  assert.equal(parseChainReplay({ format: 'other', version: 1 }).ok, false);
  const base = { format: CHAIN_REPLAY_FORMAT, version: CHAIN_REPLAY_VERSION, sessionId: '00', genesis: '00', blocks: [] };
  assert.equal(parseChainReplay(base).ok, true);
  assert.match(parseChainReplay({ ...base, version: 99 }).error, /unsupported version/);
  assert.match(parseChainReplay({ ...base, genesis: undefined }).error, /missing genesis/);
  assert.match(parseChainReplay({ ...base, blocks: null }).error, /missing blocks/);
  assert.match(parseChainReplay({ ...base, blocks: new Array(CHAIN_REPLAY_MAX_BLOCKS + 1).fill({}) }).error, /too many blocks/);
  const huge = 'x'.repeat(CHAIN_REPLAY_MAX_BYTES + 1);
  assert.match(parseChainReplay(huge).error, /too large/);
});

test('CLI: chain-replay.mjs verify/fork exit codes and JSON output', () => {
  const sim = makeSim();
  const fin = finishPlannedGame(sim);
  const golden = buildChainReplay({ genesisBytes: sim.genesisBytes, blocks: fin.blocks, endBlock: fin.endBlock });
  const k = sim.params.k;
  const empty = [encodePlayerPayload([], k), encodePlayerPayload([], k)];
  const planned = planEpochPayloads(sim.initialState, k, sim.leafOpenings).payloads;
  const forkA = makeSingleBlockReplay(sim, empty);
  const forkB = makeSingleBlockReplay(sim, planned);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-chain-cli-'));
  try {
    const goldenPath = path.join(dir, 'golden.json');
    const aPath = path.join(dir, 'a.json');
    const bPath = path.join(dir, 'b.json');
    fs.writeFileSync(goldenPath, JSON.stringify(golden));
    fs.writeFileSync(aPath, JSON.stringify(forkA));
    fs.writeFileSync(bPath, JSON.stringify(forkB));
    const run = (args) => spawnSync(process.execPath, [REPLAY_CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8' });

    let out = run(['verify', goldenPath]);
    assert.equal(out.status, 0, out.stderr || out.stdout);
    let json = JSON.parse(out.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.blockCount, fin.epochs);
    assert.equal(json.endBlockResult, 0);

    out = run(['verify', aPath]);
    assert.equal(out.status, 0, out.stderr || out.stdout);
    json = JSON.parse(out.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.blockCount, 1);

    out = run(['fork', aPath, bPath]);
    assert.equal(out.status, 2, 'fork exits with 2');
    json = JSON.parse(out.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.forkEpoch, 0);
    assert.equal(json.classification, 'divergent_execution');
    assert.ok(json.differingShards.length > 0);

    out = run(['fork', aPath, aPath]);
    assert.equal(out.status, 0, 'identical chains exit 0');
    assert.equal(JSON.parse(out.stdout).classification, 'identical');

    out = run(['verify', path.join(dir, 'missing.json')]);
    assert.equal(out.status, 1);
    assert.equal(JSON.parse(out.stdout).ok, false);

    out = run([]);
    assert.equal(out.status, 2);
    assert.match(out.stderr, /usage/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: false });
  }
});