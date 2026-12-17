/**
 * Portable chain replay format, offline verification and fork reproduction tools.
 * replay file: { format: 'pummel-chain.replay', version: 1, sessionId, genesis(hex),
 *                blocks:[{epoch,view,header,payloads,commits}], endBlock(hex|null) }
 */
import { blake3 } from './blake3.js';
import { bytesToHex, hexToBytes, bytesEqual, utf8 } from './bytes.js';
import { verifyBytes } from './keys.js';
import {
  decodeGenesis, verifyGenesis, decodeBlockHeader, headerHash, headerPreimageFromBytes,
  computeCommitRoot, computeRevealRoot, decodeEndBlock, verifyEndBlock, computeRewardsRoot, PROTOCOL_VERSION,
} from './protocol.js';
import {
  deserializeCoreState, cloneDuelState, executeDuelEpoch, duelStateRoot, duelShardRoots,
} from './core.js';
import { diffShards } from './state.js';
import { aggregateRewards } from './consensus.js';

export const CHAIN_REPLAY_FORMAT = 'pummel-chain.replay';
export const CHAIN_REPLAY_VERSION = 1;
export const CHAIN_REPLAY_MAX_BYTES = 8 * 1024 * 1024;
export const CHAIN_REPLAY_MAX_BLOCKS = 10000;

export function buildChainReplay({ genesisBytes, blocks = [], endBlock = null, rewards = null }) {
  const genesis = decodeGenesis(genesisBytes);
  const sessionId = bytesToHex(genesis.sessionId);
  const blockRecords = blocks.map((b) => ({
    epoch: b.epoch,
    view: b.view,
    header: bytesToHex(b.headerBytes || b.header),
    payloads: (b.payloads || []).map((p) => bytesToHex(p)),
    commits: (b.commits || []).map((c) => bytesToHex(c)),
  }));
  return {
    format: CHAIN_REPLAY_FORMAT,
    version: CHAIN_REPLAY_VERSION,
    sessionId,
    genesis: bytesToHex(genesisBytes),
    blocks: blockRecords,
    endBlock: endBlock ? bytesToHex(endBlock) : null,
    endBlockHash: endBlock ? bytesToHex(blake3(endBlock)) : null,
  };
}

export function parseChainReplay(input) {
  let obj = input;
  if (typeof input === 'string') {
    const size = utf8(input).length;
    if (size > CHAIN_REPLAY_MAX_BYTES) return { ok: false, error: 'replay file too large' };
    if (!input.trim()) return { ok: false, error: 'empty replay file' };
    try { obj = JSON.parse(input); } catch { return { ok: false, error: 'invalid JSON' }; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'invalid replay object' };
  if (obj.format !== CHAIN_REPLAY_FORMAT) return { ok: false, error: 'not a pummel-chain replay' };
  if (obj.version !== CHAIN_REPLAY_VERSION) return { ok: false, error: `unsupported version ${obj.version}` };
  if (typeof obj.genesis !== 'string') return { ok: false, error: 'missing genesis' };
  if (!Array.isArray(obj.blocks)) return { ok: false, error: 'missing blocks' };
  if (obj.blocks.length > CHAIN_REPLAY_MAX_BLOCKS) return { ok: false, error: 'too many blocks' };
  return { ok: true, replay: obj };
}

/**
 * Verify a chain replay from genesis through blocks (and EndBlock if included).
 * Uses the same deterministic core as miners; any divergence is reported with shard roots.
 */
export function replayChain(replay, { verify = verifyBytes, quorum = 3 } = {}) {
  if (!replay || typeof replay !== 'object' || !Array.isArray(replay.blocks)) {
    return { ok: false, error: 'replay object with blocks required' };
  }
  let genesisBytes;
  let genesis;
  try {
    genesisBytes = hexToBytes(replay.genesis);
    genesis = decodeGenesis(genesisBytes);
  } catch (err) {
    return { ok: false, error: `bad genesis: ${err.message}` };
  }
  const gv = verifyGenesis(genesis, verify, quorum);
  if (!gv.ok) return { ok: false, error: `genesis signatures: ${gv.error}` };
  const sessionId = genesis.sessionId;
  const minerIds = genesis.miners.map((m) => m.id);
  const pubById = {};
  for (const m of genesis.miners) pubById[m.id] = m.pubkey;
  let state;
  try {
    state = deserializeCoreState(genesis.initialState);
  } catch (err) {
    return { ok: false, error: `bad initial state: ${err.message}` };
  }
  let root = duelStateRoot(state);
  if (!bytesEqual(root, genesis.initialStateRoot)) return { ok: false, error: 'initial state root mismatch' };
  let prevHeaderHash = blake3(genesis.preimage);
  let lastEpoch = 0;
  let finished = false;
  let winner = null;
  const rewards = [];
  for (let i = 0; i < replay.blocks.length; i += 1) {
    const rec = replay.blocks[i];
    let headerBytes;
    let header;
    let payloads;
    let commits;
    try {
      headerBytes = hexToBytes(rec.header);
      header = decodeBlockHeader(headerBytes);
      payloads = [hexToBytes(rec.payloads[0] || ''), hexToBytes(rec.payloads[1] || '')];
      commits = [hexToBytes(rec.commits[0] || ''), hexToBytes(rec.commits[1] || '')];
    } catch (err) {
      return { ok: false, error: `block ${i}: malformed (${err.message})` };
    }
    const view = Number(rec.view || 0);
    if (header.version !== PROTOCOL_VERSION || !bytesEqual(header.sessionId, sessionId) || header.epoch !== i) {
      return { ok: false, error: `block ${i}: session/epoch mismatch` };
    }
    const proposer = minerIds[(i + view) % minerIds.length];
    if (header.proposerId !== proposer) return { ok: false, error: `block ${i}: wrong proposer` };
    if (!verify(pubById[proposer], headerPreimageFromBytes(headerBytes), header.sig)) {
      return { ok: false, error: `block ${i}: bad proposer signature` };
    }
    if (!bytesEqual(header.prevStateRoot, root)) return { ok: false, error: `block ${i}: prev_state_root mismatch` };
    if (!bytesEqual(header.commitRoot, computeCommitRoot(sessionId, i, commits))) return { ok: false, error: `block ${i}: commit_root mismatch` };
    if (!bytesEqual(header.revealRoot, computeRevealRoot(payloads))) return { ok: false, error: `block ${i}: reveal_root mismatch` };
    let exec;
    try {
      exec = executeDuelEpoch(cloneDuelState(state), { epoch: i, k: genesis.params.k, playerPayloads: payloads });
    } catch (err) {
      return { ok: false, error: `block ${i}: execution failed (${err.message})` };
    }
    if (!bytesEqual(exec.stateRoot, header.newStateRoot)) {
      return {
        ok: false,
        error: `block ${i}: state_root mismatch`,
        expected: bytesToHex(header.newStateRoot),
        actual: bytesToHex(exec.stateRoot),
      };
    }
    state = exec.state;
    root = header.newStateRoot.slice();
    prevHeaderHash = headerHash(headerBytes);
    lastEpoch = i;
    finished = exec.finished;
    winner = exec.winner;
    rewards.push({ minerId: proposer, epoch: i, amount: BigInt(genesis.params.rewardPerEpoch) });
  }
  let endBlockResult = null;
  if (replay.endBlock) {
    let eb;
    let ebBytes;
    try {
      ebBytes = hexToBytes(replay.endBlock);
      eb = decodeEndBlock(ebBytes);
    } catch (err) {
      return { ok: false, error: `bad EndBlock: ${err.message}` };
    }
    if (!bytesEqual(eb.sessionId, sessionId)) return { ok: false, error: 'EndBlock session mismatch' };
    if (eb.lastEpoch !== lastEpoch) return { ok: false, error: `EndBlock lastEpoch ${eb.lastEpoch} != ${lastEpoch}` };
    if (!bytesEqual(eb.lastBlockHash, prevHeaderHash)) return { ok: false, error: 'EndBlock last_block_hash mismatch' };
    const agg = aggregateRewards(rewards);
    const rr = computeRewardsRoot(agg);
    if (!bytesEqual(rr, eb.rewardsRoot)) return { ok: false, error: 'EndBlock rewards_root mismatch' };
    const totalFee = genesis.players.reduce((a, p) => a + BigInt(p.feeRecord.amount), 0n);
    if (BigInt(eb.totalFee) !== totalFee) return { ok: false, error: 'EndBlock total_fee mismatch' };
    const sigCheck = verifyEndBlock(eb, pubById, verify, quorum);
    if (!sigCheck.ok) return { ok: false, error: `EndBlock signatures: ${sigCheck.error}` };
    endBlockResult = eb.result;
  }
  return {
    ok: true,
    sessionId: bytesToHex(sessionId),
    blockCount: replay.blocks.length,
    stateRoot: bytesToHex(root),
    state,
    finished,
    winner,
    endBlockResult,
    endBlockHash: replay.endBlock ? bytesToHex(blake3(hexToBytes(replay.endBlock))) : null,
    rewards: aggregateRewards(rewards).map((r) => ({ minerId: r.minerId, epochs: r.epochs, amount: r.amount.toString() })),
  };
}

/**
 * Fork reproduction: compare two replays that share genesis and find the first diverging epoch;
 * report whether the divergence is in signature/format (cheat) or in state execution shards (bug).
 */
export function compareReplays(replayA, replayB, opts = {}) {
  const a = replayChain(replayA, opts);
  const b = replayChain(replayB, opts);
  const result = {
    aOk: a.ok, bOk: b.ok, forkEpoch: null, differingShards: [], classification: null,
    sameSession: false, stateRoots: null, length: { a: replayA.blocks.length, b: replayB.blocks.length },
  };
  if (!a.ok || !b.ok) {
    result.classification = 'invalid_chain';
    result.errors = { a: a.error || null, b: b.error || null };
    return result;
  }
  result.sameSession = replayA.genesis === replayB.genesis;
  if (!result.sameSession) {
    result.forkEpoch = 0;
    result.classification = 'divergent_genesis';
    return result;
  }
  const n = Math.min(replayA.blocks.length, replayB.blocks.length);
  for (let i = 0; i < n; i += 1) {
    if (replayA.blocks[i].header !== replayB.blocks[i].header) {
      result.forkEpoch = i;
      break;
    }
  }
  if (result.forkEpoch === null) {
    if (replayA.blocks.length !== replayB.blocks.length) {
      result.forkEpoch = n;
      result.classification = 'divergent_length';
    } else {
      result.classification = 'identical';
    }
    return result;
  }
  // Both chains validated individually; re-execute both diverging blocks from the shared prefix
  // state to localize which state shards differ (deterministic-bug vs different-input fork).
  const prefix = { ...replayA, blocks: replayA.blocks.slice(0, result.forkEpoch), endBlock: null };
  const pre = replayChain(prefix, opts);
  if (!pre.ok) {
    result.classification = 'prefix_invalid';
    result.errors = { prefix: pre.error || null };
    return result;
  }
  const k = decodeGenesis(hexToBytes(replayA.genesis)).params.k;
  const ha = replayA.blocks[result.forkEpoch];
  const hb = replayB.blocks[result.forkEpoch];
  const payA = [hexToBytes(ha.payloads[0] || ''), hexToBytes(ha.payloads[1] || '')];
  const payB = [hexToBytes(hb.payloads[0] || ''), hexToBytes(hb.payloads[1] || '')];
  let ea;
  let eb;
  try {
    ea = executeDuelEpoch(cloneDuelState(pre.state), { epoch: result.forkEpoch, k, playerPayloads: payA });
    eb = executeDuelEpoch(cloneDuelState(pre.state), { epoch: result.forkEpoch, k, playerPayloads: payB });
  } catch (err) {
    result.classification = 'execution_error';
    result.errors = { execution: String(err.message || err) };
    return result;
  }
  result.differingShards = diffShards(duelShardRoots(ea.state), duelShardRoots(eb.state));
  result.stateRoots = { a: bytesToHex(ea.stateRoot), b: bytesToHex(eb.stateRoot) };
  result.classification = result.differingShards.length > 0 ? 'divergent_execution' : 'divergent_header_only';
  return result;
}

/** Compare two core states and return which shard roots differ. */
export function compareStateShards(stateA, stateB) {
  const ra = duelShardRoots(stateA);
  const rb = duelShardRoots(stateB);
  return { differingShards: diffShards(ra, rb), rootsA: ra, rootsB: rb };
}