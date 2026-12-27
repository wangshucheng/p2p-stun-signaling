// Shared helpers for ChainBank tests: temp dirs, real identities, real PartyEngine chain generation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IdentityStore } from '../src/server/identity.js';
import { LadderStore } from '../src/server/ladder.js';
import { ChainBank } from '../src/server/chain-bank.js';
import { bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { keyPairFromSeed, signBytes } from '../src/chain/keys.js';
import { createPartyEngine, PARTY_DEFAULTS } from '../src/chain/party-engine.js';
import { encodePartyBoardPayload, encodePartyMgPayload, PARTY_OP, SHOP_CLOSE_ARG } from '../src/chain/party-payload.js';
import crypto from 'node:crypto';
import {
  computeCommitRoot, computeRevealRoot, computeCommitHash, signBlockHeader, signEndBlock, computeRewardsRoot, headerHash,
  PROTOCOL_VERSION, END_RESULT, EMPTY_PAYLOAD, EMPTY_NONCE, computeProposerRewards,
} from '../src/chain/protocol.js';

/** Temporary directory with automatic cleanup. */
export function makeTmpDir(t, prefix = 'p2p-chain-bank-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Mutable fake clock: `clock.t` + advance(ms). */
export function makeClock(start = 1_700_000_000_000) {
  const clock = { t: start, now: () => clock.t, advance: (ms) => { clock.t += ms; return clock.t; }, set: (v) => { clock.t = v; return clock.t; } };
  return clock;
}

/** Create `n` identities in a real IdentityStore backed by `dir`. Returns [{playerId, playerSecret, name}]. */
export function makeIdentities(dir, clock, n, prefix = 'P') {
  const file = path.join(dir, 'identities.json');
  const identity = new IdentityStore({ file, now: () => clock.t });
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const res = identity.create({ name: `${prefix}${i + 1}` });
    out.push({ playerId: res.identity.playerId, playerSecret: res.playerSecret, name: res.identity.name, identity: res.identity });
  }
  return { identity, accounts: out };
}

/** Build a ChainBank with temp WAL/treasury, given identity store + optional ladder. */
export function makeBank({ dir, clock, identity, ladder = null, onRoomEvent = () => {}, configPatch = {}, ladderCfg = {} }) {
  const cfg = {
    chainBank: {
      enabled: true,
      walFile: path.join(dir, 'chain-bank.wal.jsonl'),
      treasuryKeyFile: path.join(dir, 'chain-bank-treasury.json'),
      initialTreasuryBalance: 100000000,
      welcomeGrant: 10000,
      faucetDaily: 500,
      stakePerPlayer: 50,
      feeCreate: 10,
      rewardPerEpoch: 2,
      rebindCooldownMs: 60000,
      pendingTtlMs: 120000,
      activeTtlMs: 7200000,
      maxSettleBodyBytes: 8388608,
      maxSyncBodyBytes: 2097152,
      continueMinIdleMs: 15000,
      ...configPatch,
    },
    ladder: { enabled: !!ladder, minMatchMs: 0, ...ladderCfg },
  };
  const bank = new ChainBank({
    config: cfg, now: () => clock.t, identity, ladder, onRoomEvent,
    walPath: cfg.chainBank.walFile, treasuryKeyFile: cfg.chainBank.treasuryKeyFile,
  });
  bank._testCfg = cfg;
  return bank;
}

export function makeLadder(dir, clock) {
  return new LadderStore({ file: path.join(dir, 'ladder.json'), now: () => clock.t, dailyPointCap: 500 });
}

/** Deterministic Ed25519 miner keys from a fixed tag byte. */
export function minerKeys(seedBase = 60) {
  return [0, 1, 2, 3].map((i) => keyPairFromSeed(new Uint8Array(32).fill(seedBase + i)));
}

/** Deterministic non-browser Ed25519 key (for player chain keys in tests). */
export function chainKeyPair(seedByte) {
  return keyPairFromSeed(new Uint8Array(32).fill(seedByte));
}

/**
 * Generate a real, fully valid PartyEngine chain for an active ChainBank session.
 * `trophiesToWin` / `settings` come from the session; humans ROLL when it is their turn and
 * mash in minigames; bots act through PartyEngine's built-in policy.
 * Returns { blocks, rewards, endBlockHex, lastEpoch, finished, resultCode, winnerSeat, frames }.
 */
export function buildPartyChain({ session, minerKeyPairs, proposerSeq = [0, 1, 2, 3], maxEpochsCap = 400, idleHumans = false }) {
  const meta = session.meta;
  const sid = session.sessionIdHex;
  const sessionIdBytes = hexToBytes(sid);
  const R = session.plannedPubkeys.length;
  const params = meta.params;
  const k = params.k;
  const engine = createPartyEngine({ sessionId: sessionIdBytes });
  let ps = engine.deserializeState(hexToBytes(meta.initialStateHex));
  let prevRoot = hexToBytes(meta.initialStateRootHex);
  const blocks = [];
  const proposerCounts = new Map();
  let lastExec = null;
  const maxEpochs = Math.min(PARTY_DEFAULTS.maxEpochs, maxEpochsCap);
  for (let e = 0; e < maxEpochs; e += 1) {
    const phase = ps.core.turn.phase;
    const payloads = Array.from({ length: R }, () => encodePartyBoardPayload([]));
    if (phase === 'minigame') {
      const masks = Array.from({ length: k }, () => (idleHumans ? 0 : (16 | 1)));
      for (let pid = 0; pid < R; pid += 1) payloads[pid] = encodePartyMgPayload(masks, k);
    } else if (ps.core.phase === 'playing' && !idleHumans) {
      const cur = ps.core.currentSeat;
      const humanPid = ps.seatMap.indexOf(cur);
      if (humanPid >= 0 && humanPid < R) {
        const ops = [];
        if (phase === 'shop') ops.push({ op: PARTY_OP.SHOP_BUY, argA: SHOP_CLOSE_ARG, argB: 0 });
        if (phase === 'shop' || phase === 'roll') ops.push({ op: PARTY_OP.ROLL, argA: 0, argB: 0 });
        payloads[humanPid] = encodePartyBoardPayload(ops);
      }
    }
    const commits = Array.from({ length: R }, (_, pid) => computeCommitHash(sessionIdBytes, e, pid, EMPTY_PAYLOAD, EMPTY_NONCE));
    const exec = engine.execute(ps, { epoch: e, k, playerPayloads: payloads });
    const proposerId = proposerSeq[e % proposerSeq.length];
    const header = signBlockHeader({
      version: PROTOCOL_VERSION, sessionId: sessionIdBytes, epoch: e, prevStateRoot: prevRoot,
      commitRoot: computeCommitRoot(sessionIdBytes, e, commits, R), revealRoot: computeRevealRoot(payloads, R),
      newStateRoot: exec.stateRoot, proposerId,
    }, (m) => signBytes(minerKeyPairs[proposerId].privateKey, m));
    blocks.push({ headerHex: bytesToHex(header), payloadsHex: payloads.map((p) => bytesToHex(p)), commitsHex: commits.map((c) => bytesToHex(c)) });
    proposerCounts.set(proposerId, (proposerCounts.get(proposerId) || 0) + 1);
    prevRoot = exec.stateRoot;
    ps = exec.state;
    lastExec = exec;
    if (exec.finished) break;
  }
  if (!lastExec || !lastExec.finished) throw new Error('buildPartyChain: chain did not finish within cap');
  const lastEpoch = blocks.length - 1;
  const lastBlockHash = headerHash(hexToBytes(blocks[blocks.length - 1].headerHex));
  const rewards = computeProposerRewards(proposerCounts, params.rewardPerEpoch);
  const totalFee = (session.feeCreate + session.playerPool).toString();
  const buildEnd = (result, winnerSeat, signerIdx = [0, 1, 2, 3]) => {
    const preimageFields = {
      version: PROTOCOL_VERSION, sessionId: sessionIdBytes, lastEpoch, lastBlockHash,
      rewardsRoot: computeRewardsRoot(rewards), totalFee: BigInt(totalFee), result,
      outcomeCommit: true, winnerSeat,
    };
    const signers = signerIdx.map((id) => ({ id, sign: (m) => signBytes(minerKeyPairs[id].privateKey, m) }));
    return bytesToHex(signEndBlock(preimageFields, signers));
  };
  const result = lastExec.resultCode === 2 ? END_RESULT.DRAW : END_RESULT.NORMAL;
  const winnerSeat = lastExec.winnerSeat;
  return {
    blocks, rewards, lastEpoch, result, winnerSeat, totalFee,
    endBlockHex: buildEnd(result, winnerSeat), buildEnd,
    lastExec,
  };
}
// Pin server-generated sessionId/genesisSeed/nonces via t.mock (auto-restored after test).
export function mockDeterministicRandom(t, label) {
  let counter = 0;
  t.mock.method(crypto, 'randomBytes', (size) => {
    const out = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const chunk = crypto.createHash('sha256').update(`${label}:${counter++}`).digest();
      const n = Math.min(chunk.length, size - offset);
      chunk.copy(out, offset, 0, n);
      offset += n;
    }
    return out;
  });
}
