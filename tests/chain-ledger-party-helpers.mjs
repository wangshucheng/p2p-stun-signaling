// Shared fixtures for party-mode ledger / ChainBank tests (not a test file itself).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, hexToBytes, utf8 } from '../src/chain/bytes.js';
import { keyPairFromSeed, signBytes } from '../src/chain/keys.js';
import { LedgerService } from '../src/chain/ledger.js';
import { createInitialPartyState, serializePartyState, partyStateRoot } from '../src/chain/party-engine.js';
import {
  signFeeRecord, signEndBlock, computeRewardsRoot, signBlockHeader, headerHash, END_RESULT, PROTOCOL_VERSION,
  computeProposerRewards,
} from '../src/chain/protocol.js';

export function totalLedgerValueV4(ledger) {
  let sum = BigInt(ledger.feesCollectedTotal || 0n) + BigInt(ledger.slashedTotal || 0n);
  for (const a of ledger.accounts.values()) sum += BigInt(a.balance) + BigInt(a.staked);
  for (const s of ledger.sessions.values()) {
    if (s.status === 'active') sum += BigInt(s.escrowRemaining) + BigInt(s.playerPool || 0n) + BigInt(s.feesCollected);
    else if (s.status === 'settled' && Number(s.result) === 1) sum += BigInt(s.escrowRemaining);
  }
  return sum;
}

export function kp(n) {
  return keyPairFromSeed(new Uint8Array(32).fill(n));
}

export function buildHeaders({ sessionIdHex, initialStateRootHex, minerKeys, proposerSeq, startEpoch = 0, seedTag = 'root' }) {
  const sessionId = hexToBytes(sessionIdHex);
  let prev = hexToBytes(initialStateRootHex);
  const headers = [];
  for (let i = 0; i < proposerSeq.length; i += 1) {
    const proposerId = proposerSeq[i];
    const next = blake3(utf8(`${seedTag}:${startEpoch + i}`));
    const header = signBlockHeader({
      version: PROTOCOL_VERSION, sessionId, epoch: startEpoch + i, prevStateRoot: prev,
      commitRoot: blake3(utf8(`commit:${startEpoch + i}`)), revealRoot: blake3(utf8(`reveal:${startEpoch + i}`)),
      newStateRoot: next, proposerId,
    }, (m) => signBytes(minerKeys[proposerId].privateKey, m));
    headers.push(header);
    prev = next;
  }
  return { headers, lastBlockHash: headerHash(headers[headers.length - 1]), lastBlockHashBytes: blake3(headers[headers.length - 1]), lastEpoch: startEpoch + proposerSeq.length - 1 };
}

export function rewardsFromProposerSeq(proposerSeq, rewardPerEpoch = 2n) {
  const counts = new Map();
  for (const pid of Array.isArray(proposerSeq) ? proposerSeq : []) {
    if (Number.isInteger(pid) && pid >= 0) counts.set(pid, (counts.get(pid) || 0) + 1);
  }
  return computeProposerRewards(counts, rewardPerEpoch);
}

export function makePartyEndBlock({
  sessionIdHex, lastEpoch, lastBlockHash, rewards, totalFee, result = END_RESULT.NORMAL, winnerSeat = 255,
  minerKeys, signerIdx = [0, 1, 2], legacy = false,
}) {
  const fields = {
    version: PROTOCOL_VERSION, sessionId: hexToBytes(sessionIdHex), lastEpoch, lastBlockHash,
    rewardsRoot: computeRewardsRoot(rewards || []), totalFee: BigInt(totalFee), result,
  };
  if (!legacy) { fields.outcomeCommit = true; fields.winnerSeat = winnerSeat; }
  const signers = signerIdx.map((id) => ({ id, sign: (m) => signBytes(minerKeys[id].privateKey, m) }));
  return signEndBlock(fields, signers);
}

export function makePartyFixture(t, {
  R = 3, N = 5, stake = 50n, feeCreate = 10n, rewardPerEpoch = 2n, rewardBudget = 4800n, initialMint = 1_000_000n,
  playerBalance = 500n, sessionIdHex = 'ab'.repeat(16), initialStateRootHex = null, autoActivate = true,
  dir: existingDir = null, walPath: existingWal = null, ledger: existingLedger = null,
} = {}) {
  let dir = existingDir;
  if (!dir) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ledger-party-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  }
  const walPath = existingWal || path.join(dir, 'ledger.wal.jsonl');
  const ledger = existingLedger || new LedgerService({ walPath });
  const funder = kp(1);
  if (!ledger.bankFunderPubkey) ledger.ensureBankMeta({ funderPubkey: funder.publicKeyHex, initialMint });
  const players = [];
  const feeRecords = [];
  const nonces = [];
  for (let i = 0; i < R; i += 1) {
    const k = kp(10 + i);
    players.push(k);
    if (!ledger.getAccount(k.publicKeyHex)) ledger.createAccount(k.publicKeyHex, { balance: playerBalance });
    nonces.push(5000 + i);
  }
  const minerKeys = [kp(21), kp(22), kp(23), kp(24)];
  for (const m of minerKeys) if (!ledger.getAccount(m.publicKeyHex)) ledger.createAccount(m.publicKeyHex, { balance: 0n });
  const params = {
    k: 24, wcMs: 3000, wrMs: 3000, maxView: 3, rewardPerEpoch: Number(rewardPerEpoch), proposeTimeoutMs: 4000, voteTimeoutMs: 4000,
    heartbeatTimeoutMs: 1500, commitReveal: true, turnBased: false, tExecMs: 0, marginMs: 0,
  };
  const roster = Array.from({ length: N }, (_, i) => (i < R
    ? { id: 'p' + (i + 1), name: 'P' + (i + 1), isBot: false }
    : { id: 'bot:' + i, name: 'Bot' + (i - R + 1), isBot: true }));
  const initPs = createInitialPartyState({
    seed32: blake3(utf8('fixture-init:' + sessionIdHex)), sessionIdHex, roster,
    rules: { settings: {}, maxEpochs: 2400 },
  });
  const computedInitHex = bytesToHex(serializePartyState(initPs));
  const computedRootHex = bytesToHex(partyStateRoot(initPs));
  const effInitHex = computedInitHex;
  const effRootHex = initialStateRootHex || computedRootHex;
  if (!ledger.sessions.has(sessionIdHex)) {
    ledger.requestSession({
      hostPubkey: players[0].publicKeyHex, rulesHash: new Uint8Array(32).fill(7), rewardBudget, feeCreate, feeJoin: 0n,
      escrowRef: 'chain-bank:' + sessionIdHex, sessionId: sessionIdHex, kind: 'party', funderPubkey: funder.publicKeyHex,
      stakePerPlayer: stake, seatCount: N, seatIsBot: Array.from({ length: N }, (_, i) => i >= R),
      expectedFeeNonces: nonces, plannedPubkeys: players.map((k) => k.publicKeyHex),
      meta: {
        roomId: 'room-1', seatPlayerIds: players.map((_, i) => 'p' + (i + 1)), initialStateRootHex: effRootHex, initialStateHex: effInitHex,
        params,
        minerSlots: [{ id: 0, ownerPeerId: 'peer-a', endpointKey: 'm:peer-a:s0', isFallback: false }, { id: 1 }, { id: 2 }, { id: 3 }],
      },
    });
  } else {
    const s = ledger.sessions.get(sessionIdHex);
    for (let i = 0; i < R; i += 1) nonces.push(s.expectedFeeNonces[i]);
  }
  for (let pid = 0; pid < R; pid += 1) {
    const k = players[pid];
    const kind = pid === 0 ? 0 : 1;
    const amount = pid === 0 ? feeCreate + stake : stake;
    const rec = signFeeRecord({
      sessionId: hexToBytes(sessionIdHex), pubkey: k.publicKey, playerId: pid, kind, amount, nonce: nonces[pid],
    }, (m) => signBytes(k.privateKey, m));
    feeRecords.push({ ...rec });
  }
  const miners = minerKeys.map((k, id) => ({ id, pubkey: k.publicKeyHex }));
  const genesisHash = bytesToHex(blake3(utf8('genesis:' + sessionIdHex)));
  const fixture = {
    dir, ledger, walPath, funder, players, minerKeys, miners, feeRecords, nonces, params, sessionIdHex,
    initialStateRootHex: effRootHex, initialStateHex: effInitHex, genesisHash, stake, feeCreate, rewardBudget, R, N, initialMint, rewardPerEpoch,
    initialTotal: BigInt(initialMint) + BigInt(R) * BigInt(playerBalance),
  };
  if (autoActivate && ledger.sessions.get(sessionIdHex).status === 'pending') {
    const res = ledger.activateSession(sessionIdHex, {
      players: feeRecords.map((rec, pid) => ({ playerId: pid, pubkey: players[pid].publicKeyHex, feeRecord: rec })),
      miners, params, genesisHash, initialStateRoot: effRootHex, initialStateHex: effInitHex, nowMs: 1000,
    });
    fixture.activated = res;
  }
  return fixture;
}