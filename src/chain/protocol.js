/**
 * P2P 锁步对战链 v2.0 协议结构与定长消息编解码。
 *
 * Layouts (little-endian):
 *  BlockHeader 214 B: version(1) | session_id(16) | epoch(4) | prev_state_root(32) |
 *                     commit_root(32) | reveal_root(32) | new_state_root(32) |
 *                     proposer_id(1) | sig(64, over bytes[0..150))
 *  Vote 120 B:        version(1) | type(1) | session_id(16) | epoch(4) | header_hash(32) |
 *                     voter_id(1) | vote_type(1) | sig(64, over bytes[0..56))
 *  TX_COMMIT 119 B:   version(1) | type(1) | session_id(16) | epoch(4) | player_id(1) |
 *                     commit(32) | sig(64, over bytes[0..55))
 *  TX_REVEAL 105+N B: version(1) | type(1) | session_id(16) | epoch(4) | player_id(1) |
 *                     payload_len(2) | payload(N) | nonce(16) | sig(64, over bytes[0..41+N))
 *  EndBlock 96+n*65 B: version(1) | type(1) | session_id(16) | last_epoch(4) |
 *                     last_block_hash(32) | rewards_root(32) | total_fee(8) | result(1) |
 *                     miner_sig_count(1) | n*(miner_id(1) + sig(64))
 *  Genesis (type 0x01): version(1) | type(1) | session_id(16) | rules_hash(32) |
 *                     player_count(1) | (pubkey32 + SessionFeeRecord 109)*2 |
 *                     miner_count(1) | (miner_id1 + pubkey32)*4 |
 *                     initial_state_root(32) | seed(32) | params(22) |
 *                     escrow_ref(str u16) | initial_state(u32 len + bytes) |
 *                     miner_sig_count(1) | n*(miner_id1 + sig64)
 *  Sync 0x06:         version(1) | type(1) | subtype(1: 0 req / 1 resp) | session_id(16) |
 *                     epoch(4) | payload_len(4) | payload (JSON):
 *                     req {fromEpoch,maxBlocks?} / resp {blocks,endBlock?,more?,nextEpoch?}
 *  Heartbeat 0x08:    version(1) | type(1) | session_id(16) | epoch(4) | view(1) |
 *                     phase(1) | miner_id(1) | tip_hash(32) | sig(64)
 */
import { blake3 } from './blake3.js';
import {
  ByteWriter, ByteReader, concatBytes, bytesEqual, utf8, fromUtf8, canonicalJson, hexToBytes, bytesToHex,
} from './bytes.js';
import { merkleRootFromNodes } from './state.js';

export const PROTOCOL_VERSION = 1;
export const SESSION_ID_LEN = 16;
export const HASH_LEN = 32;
export const PUBKEY_LEN = 32;
export const SIG_LEN = 64;

export const MSG = {
  GENESIS: 0x01,
  TX_COMMIT: 0x02,
  TX_REVEAL: 0x03,
  BLOCK_HEADER: 0x04,
  VOTE: 0x05,
  SYNC: 0x06,
  END_BLOCK: 0x07,
  HEARTBEAT: 0x08,
};

export const VOTE = { APPROVE: 0, REJECT: 1 };
export const END_RESULT = { NORMAL: 0, AUDIT_FREEZE: 1, DRAW: 2 };
export const SYNC_SUBTYPE = { REQ: 0, RESP: 1 };

export const BLOCK_HEADER_SIZE = 214;
export const VOTE_SIZE = 120;
export const TX_COMMIT_SIZE = 119;
export const TX_REVEAL_OVERHEAD = 105;
export const END_BLOCK_BASE_SIZE = 96;
export const END_BLOCK_SIG_SIZE = 65;
export const END_BLOCK_PARTY_PREIMAGE_SIZE = 99;
export const END_BLOCK_PARTY_BASE_SIZE = 100;
export const WINNER_SEAT_NONE = 255;
export const HEARTBEAT_SIZE = 121;
export const SESSION_FEE_RECORD_SIZE = 109;

export function fixed16(v, name) {
  if (!v || v.length !== 16) throw new RangeError(`${name} must be 16 bytes`);
  return v;
}
export function fixed32(v, name) {
  if (!v || v.length !== 32) throw new RangeError(`${name} must be 32 bytes`);
  return v;
}
export function fixed64(v, name) {
  if (!v || v.length !== 64) throw new RangeError(`${name} must be 64 bytes`);
  return v;
}
export function sessionIdBytes(v) {
  if (typeof v === 'string') return fixed16(hexToBytes(v), 'sessionId');
  return fixed16(v, 'sessionId');
}

// ---------------------------------------------------------------------------
// BlockHeader
// ---------------------------------------------------------------------------

export function encodeBlockHeaderPreimage(f) {
  const w = new ByteWriter();
  w.u8(f.version === undefined ? PROTOCOL_VERSION : f.version);
  w.fixed(f.sessionId, 16, 'sessionId');
  w.u32(f.epoch);
  w.fixed(f.prevStateRoot, 32, 'prevStateRoot');
  w.fixed(f.commitRoot, 32, 'commitRoot');
  w.fixed(f.revealRoot, 32, 'revealRoot');
  w.fixed(f.newStateRoot, 32, 'newStateRoot');
  w.u8(f.proposerId);
  return w.finish();
}

export function encodeBlockHeader(f) {
  const pre = encodeBlockHeaderPreimage(f);
  const w = new ByteWriter();
  w.bytes(pre).fixed(f.sig, 64, 'header sig');
  const out = w.finish();
  if (out.length !== BLOCK_HEADER_SIZE) throw new Error('bad header size');
  return out;
}

export function signBlockHeader(f, signFn) {
  const pre = encodeBlockHeaderPreimage(f);
  const sig = signFn(pre);
  fixed64(sig, 'header sig');
  return encodeBlockHeader({ ...f, sig });
}

export function decodeBlockHeader(bytes) {
  const r = new ByteReader(bytes);
  if (bytes.length !== BLOCK_HEADER_SIZE) throw new RangeError(`block header must be ${BLOCK_HEADER_SIZE} bytes`);
  const version = r.u8();
  const sessionId = r.fixed(16, 'sessionId');
  const epoch = r.u32();
  const prevStateRoot = r.fixed(32, 'prevStateRoot');
  const commitRoot = r.fixed(32, 'commitRoot');
  const revealRoot = r.fixed(32, 'revealRoot');
  const newStateRoot = r.fixed(32, 'newStateRoot');
  const proposerId = r.u8();
  const sig = r.fixed(64, 'sig');
  r.expectEnd('block header');
  return { version, sessionId, epoch, prevStateRoot, commitRoot, revealRoot, newStateRoot, proposerId, sig };
}

export function headerHash(headerBytes) {
  return blake3(headerBytes);
}

export function headerPreimageFromBytes(headerBytes) {
  return headerBytes.slice(0, 150);
}

// ---------------------------------------------------------------------------
// Vote
// ---------------------------------------------------------------------------

export function encodeVotePreimage(v) {
  const w = new ByteWriter();
  w.u8(v.version === undefined ? PROTOCOL_VERSION : v.version);
  w.u8(MSG.VOTE);
  w.fixed(v.sessionId, 16, 'sessionId');
  w.u32(v.epoch);
  w.fixed(v.headerHash, 32, 'headerHash');
  w.u8(v.voterId);
  w.u8(v.voteType);
  return w.finish();
}

export function encodeVote(v) {
  const w = new ByteWriter();
  w.bytes(encodeVotePreimage(v)).fixed(v.sig, 64, 'vote sig');
  const out = w.finish();
  if (out.length !== VOTE_SIZE) throw new Error('bad vote size');
  return out;
}

export function signVote(v, signFn) {
  return encodeVote({ ...v, sig: signFn(encodeVotePreimage(v)) });
}

export function decodeVote(bytes) {
  if (bytes.length !== VOTE_SIZE) throw new RangeError(`vote must be ${VOTE_SIZE} bytes`);
  const r = new ByteReader(bytes);
  const version = r.u8();
  const type = r.u8();
  if (type !== MSG.VOTE) throw new RangeError('not a vote message');
  const sessionId = r.fixed(16, 'sessionId');
  const epoch = r.u32();
  const hash = r.fixed(32, 'headerHash');
  const voterId = r.u8();
  const voteType = r.u8();
  const sig = r.fixed(64, 'sig');
  r.expectEnd('vote');
  const preimage = bytes.slice(0, 56);
  return { version, type, sessionId, epoch, headerHash: hash, voterId, voteType, sig, preimage };
}

// ---------------------------------------------------------------------------
// TX_COMMIT / TX_REVEAL
// ---------------------------------------------------------------------------

export function encodeCommitPreimage(tx) {
  const w = new ByteWriter();
  w.u8(tx.version === undefined ? PROTOCOL_VERSION : tx.version);
  w.u8(MSG.TX_COMMIT);
  w.fixed(tx.sessionId, 16, 'sessionId');
  w.u32(tx.epoch);
  w.u8(tx.playerId);
  w.fixed(tx.commit, 32, 'commit');
  return w.finish();
}

export function encodeTxCommit(tx) {
  const w = new ByteWriter();
  w.bytes(encodeCommitPreimage(tx)).fixed(tx.sig, 64, 'commit sig');
  const out = w.finish();
  if (out.length !== TX_COMMIT_SIZE) throw new Error('bad TX_COMMIT size');
  return out;
}

export function signTxCommit(tx, signFn) {
  return encodeTxCommit({ ...tx, sig: signFn(encodeCommitPreimage(tx)) });
}

export function decodeTxCommit(bytes) {
  if (bytes.length !== TX_COMMIT_SIZE) throw new RangeError(`TX_COMMIT must be ${TX_COMMIT_SIZE} bytes`);
  const r = new ByteReader(bytes);
  const version = r.u8();
  const type = r.u8();
  if (type !== MSG.TX_COMMIT) throw new RangeError('not a TX_COMMIT');
  const sessionId = r.fixed(16, 'sessionId');
  const epoch = r.u32();
  const playerId = r.u8();
  const commit = r.fixed(32, 'commit');
  const sig = r.fixed(64, 'sig');
  r.expectEnd('TX_COMMIT');
  return { version, type, sessionId, epoch, playerId, commit, sig, preimage: bytes.slice(0, 55) };
}

export function encodeRevealPreimage(tx) {
  const w = new ByteWriter();
  w.u8(tx.version === undefined ? PROTOCOL_VERSION : tx.version);
  w.u8(MSG.TX_REVEAL);
  w.fixed(tx.sessionId, 16, 'sessionId');
  w.u32(tx.epoch);
  w.u8(tx.playerId);
  const payload = tx.payload || new Uint8Array(0);
  if (payload.length > 0xffff) throw new RangeError('reveal payload too long for u16');
  w.u16(payload.length).bytes(payload);
  w.fixed(tx.nonce, 16, 'nonce');
  return w.finish();
}

export function encodeTxReveal(tx) {
  const pre = encodeRevealPreimage(tx);
  const w = new ByteWriter();
  w.bytes(pre).fixed(tx.sig, 64, 'reveal sig');
  const out = w.finish();
  const expected = TX_REVEAL_OVERHEAD + (tx.payload ? tx.payload.length : 0);
  if (out.length !== expected) throw new Error('bad TX_REVEAL size');
  return out;
}

export function signTxReveal(tx, signFn) {
  const pre = encodeRevealPreimage(tx);
  return encodeTxReveal({ ...tx, sig: signFn(pre) });
}

export function decodeTxReveal(bytes) {
  if (bytes.length < TX_REVEAL_OVERHEAD) throw new RangeError('TX_REVEAL too short');
  const r = new ByteReader(bytes);
  const version = r.u8();
  const type = r.u8();
  if (type !== MSG.TX_REVEAL) throw new RangeError('not a TX_REVEAL');
  const sessionId = r.fixed(16, 'sessionId');
  const epoch = r.u32();
  const playerId = r.u8();
  const payloadLen = r.u16();
  if (bytes.length !== TX_REVEAL_OVERHEAD + payloadLen) throw new RangeError('TX_REVEAL length mismatch');
  const payload = r.fixed(payloadLen, 'payload');
  const nonce = r.fixed(16, 'nonce');
  const sig = r.fixed(64, 'sig');
  r.expectEnd('TX_REVEAL');
  const preimage = bytes.slice(0, 41 + payloadLen);
  return { version, type, sessionId, epoch, playerId, payloadLen, payload, nonce, sig, preimage };
}

/** commit = Blake3(session_id || epoch(u32 LE) || player_id(u8) || payload || nonce16) */
export function computeCommitHash(sessionId, epoch, playerId, payload, nonce16) {
  const p = payload || new Uint8Array(0);
  const n = nonce16 || new Uint8Array(16);
  fixed16(n, 'nonce');
  const w = new ByteWriter();
  w.fixed(sessionId, 16, 'sessionId').u32(epoch).u8(playerId).bytes(p).fixed(n, 16, 'nonce');
  return blake3(w.finish());
}

export const EMPTY_PAYLOAD = new Uint8Array(0);
export const EMPTY_NONCE = new Uint8Array(16);

function derivePlayerCount(list, playerCount) {
  const n = playerCount === undefined || playerCount === null
    ? (Array.isArray(list) && list.length ? list.length : 2)
    : playerCount;
  if (!Number.isInteger(n) || n < 1 || n > 8) throw new RangeError('playerCount must be an integer in 1..8');
  return n;
}

/** Commitment root = Merkle(commit[0..R-1]) over effective commits (missing → empty-input commit). */
export function computeCommitRoot(sessionId, epoch, commitsByPlayer, playerCount = null) {
  const r = derivePlayerCount(commitsByPlayer, playerCount);
  const nodes = [];
  for (let pid = 0; pid < r; pid += 1) {
    nodes.push((commitsByPlayer && commitsByPlayer[pid]) || computeCommitHash(sessionId, epoch, pid, EMPTY_PAYLOAD, EMPTY_NONCE));
  }
  return merkleRootFromNodes(nodes);
}

/** Reveal root = Merkle(Blake3(effectivePayload[0..R-1])). */
export function computeRevealRoot(effectivePayloads, playerCount = null) {
  const r = derivePlayerCount(effectivePayloads, playerCount);
  const nodes = [];
  for (let pid = 0; pid < r; pid += 1) {
    nodes.push(blake3((effectivePayloads && effectivePayloads[pid]) || EMPTY_PAYLOAD));
  }
  return merkleRootFromNodes(nodes);
}

// ---------------------------------------------------------------------------
// EndBlock
// ---------------------------------------------------------------------------

export function encodeEndBlockPreimage(f) {
  const w = new ByteWriter();
  w.u8(f.version === undefined ? PROTOCOL_VERSION : f.version);
  w.u8(MSG.END_BLOCK);
  w.fixed(f.sessionId, 16, 'sessionId');
  w.u32(f.lastEpoch);
  w.fixed(f.lastBlockHash, 32, 'lastBlockHash');
  w.fixed(f.rewardsRoot, 32, 'rewardsRoot');
  w.u64(f.totalFee);
  w.u8(f.result);
  // miner_sig_count and signatures are excluded from the signed preimage so partial
  // signatures can be merged without invalidating earlier signers.
  if (f.outcomeCommit === true) {
    if (!Number.isInteger(f.winnerSeat) || f.winnerSeat < 0 || f.winnerSeat > 255) {
      throw new RangeError('winnerSeat must be an integer in 0..255');
    }
    w.u8(f.winnerSeat).fixed(new Uint8Array(3), 3, 'reserved');
    return w.finish(); // 99 bytes
  }
  return w.finish(); // 95 bytes
}

export function encodeEndBlock(f) {
  const sigs = f.minerSigs || [];
  if (sigs.length > 255) throw new RangeError('too many miner sigs');
  const pre = encodeEndBlockPreimage(f);
  const w = new ByteWriter();
  w.bytes(pre);
  w.u8(sigs.length);
  for (const s of sigs) {
    w.u8(s.minerId).fixed(s.sig, 64, 'miner sig');
  }
  const out = w.finish();
  if (out.length !== pre.length + 1 + sigs.length * END_BLOCK_SIG_SIZE) throw new Error('bad EndBlock size');
  return out;
}

export function signEndBlock(f, signers) {
  const preimage = encodeEndBlockPreimage({ ...f, minerSigs: [] });
  const minerSigs = signers.map((s) => ({ minerId: s.id, sig: s.sign(preimage) }));
  return encodeEndBlock({ ...f, minerSigs });
}

export function decodeEndBlock(bytes) {
  if (bytes.length < END_BLOCK_BASE_SIZE) throw new RangeError('EndBlock too short');
  const mod = bytes.length % END_BLOCK_SIG_SIZE;
  if (mod !== 31 && mod !== 35) throw new RangeError('EndBlock length mismatch');
  const party = mod === 35;
  const r = new ByteReader(bytes);
  const version = r.u8();
  const type = r.u8();
  if (type !== MSG.END_BLOCK) throw new RangeError('not an EndBlock');
  const sessionId = r.fixed(16, 'sessionId');
  const lastEpoch = r.u32();
  const lastBlockHash = r.fixed(32, 'lastBlockHash');
  const rewardsRoot = r.fixed(32, 'rewardsRoot');
  const totalFee = r.u64();
  const result = r.u8();
  let outcomeCommit = false;
  let winnerSeat = WINNER_SEAT_NONE;
  let base = END_BLOCK_BASE_SIZE;
  if (party) {
    outcomeCommit = true;
    winnerSeat = r.u8();
    const reserved = r.fixed(3, 'reserved');
    if (reserved[0] !== 0 || reserved[1] !== 0 || reserved[2] !== 0) throw new RangeError('EndBlock reserved bytes must be zero');
    base = END_BLOCK_PARTY_BASE_SIZE;
    if (result === 0) {
      if (winnerSeat > 7) throw new RangeError('invalid winnerSeat for NORMAL EndBlock');
    } else if (result === 1 || result === 2) {
      if (winnerSeat !== WINNER_SEAT_NONE) throw new RangeError('winnerSeat must be 255 for non-normal EndBlock');
    } else {
      throw new RangeError('invalid EndBlock result');
    }
  }
  const preimageLen = party ? END_BLOCK_PARTY_PREIMAGE_SIZE : 95;
  const minerSigCount = r.u8();
  if (bytes.length !== base + minerSigCount * END_BLOCK_SIG_SIZE) throw new RangeError('EndBlock length mismatch');
  const minerSigs = [];
  for (let i = 0; i < minerSigCount; i += 1) {
    const minerId = r.u8();
    const sig = r.fixed(64, 'miner sig');
    minerSigs.push({ minerId, sig });
  }
  r.expectEnd('EndBlock');
  return {
    version, type, sessionId, lastEpoch, lastBlockHash, rewardsRoot, totalFee, result,
    minerSigCount, minerSigs, preimage: bytes.slice(0, preimageLen), outcomeCommit, winnerSeat,
  };
}

/** Compare the signed fields of two EndBlock objects (legacy EndBlock has no outcomeCommit/winnerSeat keys). */
export function sameEndBlockFields(a, b) {
  if (!a || !b) return false;
  if (a.lastEpoch !== b.lastEpoch || a.totalFee !== b.totalFee || a.result !== b.result) return false;
  if (!bytesEqual(a.lastBlockHash, b.lastBlockHash) || !bytesEqual(a.rewardsRoot, b.rewardsRoot)) return false;
  const ocA = a.outcomeCommit === true;
  const ocB = b.outcomeCommit === true;
  if (ocA !== ocB) return false;
  return !ocA || a.winnerSeat === b.winnerSeat;
}

/** Verify EndBlock has ≥3 valid signatures from distinct listed miner ids (quorum). */
export function verifyEndBlock(block, minerPubKeysById, verifyFn, quorum = 3) {
  if (!block || !Array.isArray(block.minerSigs)) return { ok: false, error: 'malformed EndBlock' };
  const seen = new Set();
  let valid = 0;
  for (const ms of block.minerSigs) {
    if (seen.has(ms.minerId)) return { ok: false, error: 'duplicate miner signature' };
    seen.add(ms.minerId);
    const pk = minerPubKeysById[ms.minerId];
    if (!pk) return { ok: false, error: `unknown miner id ${ms.minerId}` };
    if (!verifyFn(pk, block.preimage, ms.sig)) return { ok: false, error: `bad signature from miner ${ms.minerId}` };
    valid += 1;
  }
  if (valid < quorum) return { ok: false, error: `insufficient miner signatures (${valid} < ${quorum})` };
  return { ok: true, valid };
}

/** Merkle root over reward records {minerId, epochs, amount} canonical leaves. */
export function computeRewardsRoot(rewards) {
  const list = (rewards || []).slice().sort((a, b) => a.minerId - b.minerId);
  const nodes = list.map((r) => blake3(utf8(canonicalJson({ minerId: r.minerId, epochs: r.epochs, amount: String(r.amount) }))));
  return merkleRootFromNodes(nodes);
}

// ---------------------------------------------------------------------------
// SessionFeeRecord + Genesis
// ---------------------------------------------------------------------------

export function encodeFeeRecordPreimage(r) {
  const w = new ByteWriter();
  w.str('pummel-chain.session-fee.v1');
  w.fixed(r.sessionId || new Uint8Array(16), 16, 'sessionId');
  w.u8(r.playerId);
  w.u8(r.kind); // 0 CREATE, 1 JOIN
  w.u64(r.amount);
  w.u32(r.nonce);
  return w.finish();
}

export function signFeeRecord(r, signFn) {
  const preimage = encodeFeeRecordPreimage(r);
  const sig = signFn(preimage);
  const w = new ByteWriter();
  w.fixed(r.pubkey, 32, 'pubkey').u8(r.kind).u64(r.amount).u32(r.nonce).fixed(sig, 64, 'fee sig');
  const body = w.finish();
  if (body.length !== SESSION_FEE_RECORD_SIZE) throw new Error('bad SessionFeeRecord size');
  return { ...r, sig, bytes: body };
}

export function decodeFeeRecord(bytes) {
  if (bytes.length !== SESSION_FEE_RECORD_SIZE) throw new RangeError('bad SessionFeeRecord size');
  const r = new ByteReader(bytes);
  const pubkey = r.fixed(32, 'pubkey');
  const kind = r.u8();
  const amount = r.u64();
  const nonce = r.u32();
  const sig = r.fixed(64, 'fee sig');
  r.expectEnd('SessionFeeRecord');
  return { pubkey, kind, amount, nonce, sig };
}

export function verifyFeeRecord(record, sessionId, playerId, verifyFn) {
  const preimage = encodeFeeRecordPreimage({ sessionId, playerId, kind: record.kind, amount: record.amount, nonce: record.nonce });
  return verifyFn(record.pubkey, preimage, record.sig);
}

function encodeParams(p) {
  const w = new ByteWriter();
  w.u16(p.k);
  w.u16(p.wcMs);
  w.u16(p.wrMs);
  w.u8(p.maxView);
  w.u64(p.rewardPerEpoch);
  w.u16(p.proposeTimeoutMs);
  w.u16(p.voteTimeoutMs);
  w.u16(p.heartbeatTimeoutMs);
  w.u8(p.commitReveal ? 1 : 0);
  w.u8(p.turnBased ? 1 : 0);
  w.u16(p.tExecMs);
  w.u16(p.marginMs);
  return w.finish(); // 22 bytes
}

function decodeParams(r) {
  const k = r.u16();
  const wcMs = r.u16();
  const wrMs = r.u16();
  const maxView = r.u8();
  const rewardPerEpoch = r.u64();
  const proposeTimeoutMs = r.u16();
  const voteTimeoutMs = r.u16();
  const heartbeatTimeoutMs = r.u16();
  const commitReveal = r.u8() !== 0;
  const turnBased = r.u8() !== 0;
  const tExecMs = r.u16();
  const marginMs = r.u16();
  return { k, wcMs, wrMs, maxView, rewardPerEpoch, proposeTimeoutMs, voteTimeoutMs, heartbeatTimeoutMs, commitReveal, turnBased, tExecMs, marginMs };
}

/**
 * Genesis fields:
 * { sessionId, rulesHash, players:[{pubkey, feeRecord}], miners:[{id,pubkey}], initialStateRoot,
 *   seed, params, escrowRef, initialState (Uint8Array canonical bytes) }
 */
export function encodeGenesisPreimage(g) {
  const w = new ByteWriter();
  w.u8(PROTOCOL_VERSION);
  w.u8(MSG.GENESIS);
  w.fixed(g.sessionId, 16, 'sessionId');
  w.fixed(g.rulesHash, 32, 'rulesHash');
  const players = g.players || [];
  w.u8(players.length);
  for (const p of players) {
    const rec = p.feeRecord;
    fixed32(p.pubkey, 'player pubkey');
    w.fixed(p.pubkey, 32, 'player pubkey');
    w.fixed(rec.bytes, SESSION_FEE_RECORD_SIZE, 'fee record');
  }
  const miners = g.miners || [];
  w.u8(miners.length);
  for (const m of miners) {
    w.u8(m.id).fixed(m.pubkey, 32, 'miner pubkey');
  }
  w.fixed(g.initialStateRoot, 32, 'initialStateRoot');
  w.fixed(g.seed, 32, 'seed');
  w.bytes(encodeParams(g.params));
  w.str(g.escrowRef || '');
  const stateBytes = g.initialState instanceof Uint8Array ? g.initialState : utf8(String(g.initialState || ''));
  w.u32(stateBytes.length).bytes(stateBytes);
  return w.finish();
}

export function encodeGenesis(g) {
  const pre = encodeGenesisPreimage(g);
  const sigs = g.minerSigs || [];
  const w = new ByteWriter();
  w.bytes(pre).u8(sigs.length);
  for (const s of sigs) {
    w.u8(s.minerId).fixed(s.sig, 64, 'genesis miner sig');
  }
  return w.finish();
}

/** Sign genesis preimage and return {preimage, minerSigs}. */
export function collectGenesisSigs(g, signers) {
  const preimage = encodeGenesisPreimage(g);
  return signers.map((s) => ({ minerId: s.id, sig: s.sign(preimage) }));
}

export function decodeGenesis(bytes) {
  const r = new ByteReader(bytes);
  const version = r.u8();
  const type = r.u8();
  if (type !== MSG.GENESIS) throw new RangeError('not a genesis message');
  const sessionId = r.fixed(16, 'sessionId');
  const rulesHash = r.fixed(32, 'rulesHash');
  const playerCount = r.u8();
  const players = [];
  for (let i = 0; i < playerCount; i += 1) {
    const pubkey = r.fixed(32, 'player pubkey');
    const recordBytes = r.fixed(SESSION_FEE_RECORD_SIZE, 'fee record');
    const rec = decodeFeeRecord(recordBytes);
    players.push({ pubkey, feeRecord: { ...rec, bytes: recordBytes } });
  }
  const minerCount = r.u8();
  const miners = [];
  for (let i = 0; i < minerCount; i += 1) {
    const id = r.u8();
    const pubkey = r.fixed(32, 'miner pubkey');
    miners.push({ id, pubkey });
  }
  const initialStateRoot = r.fixed(32, 'initialStateRoot');
  const seed = r.fixed(32, 'seed');
  const params = decodeParams(r);
  const escrowRef = r.str();
  const stateLen = r.u32();
  const initialState = r.fixed(stateLen, 'initialState');
  const preimageLen = r.off;
  const sigCount = r.u8();
  const minerSigs = [];
  for (let i = 0; i < sigCount; i += 1) {
    const minerId = r.u8();
    const sig = r.fixed(64, 'genesis sig');
    minerSigs.push({ minerId, sig });
  }
  r.expectEnd('genesis');
  return {
    version, type, sessionId, rulesHash, players, miners, initialStateRoot, seed, params, escrowRef,
    initialState, preimage: bytes.slice(0, preimageLen), minerSigs,
  };
}

export function verifyGenesis(genesis, verifyFn, quorum = 3) {
  const pubById = {};
  for (const m of genesis.miners || []) pubById[m.id] = m.pubkey;
  const seen = new Set();
  let valid = 0;
  for (const ms of genesis.minerSigs || []) {
    if (seen.has(ms.minerId)) return { ok: false, error: 'duplicate genesis signature' };
    seen.add(ms.minerId);
    const pk = pubById[ms.minerId];
    if (!pk) return { ok: false, error: `unknown genesis signer ${ms.minerId}` };
    if (!verifyFn(pk, genesis.preimage, ms.sig)) return { ok: false, error: `bad genesis signature from ${ms.minerId}` };
    valid += 1;
  }
  if (valid < quorum) return { ok: false, error: `insufficient genesis signatures (${valid} < ${quorum})` };
  return { ok: true, valid };
}

// ---------------------------------------------------------------------------
// Sync / Heartbeat
// ---------------------------------------------------------------------------

export const MAX_SYNC_PAGE_BLOCKS = 256;
export const MAX_SYNC_PAYLOAD_BYTES = 256 * 1024;

export function encodeSyncReq({ sessionId, epoch = 0, maxBlocks = null }) {
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) throw new RangeError('invalid sync epoch');
  const data = { fromEpoch: epoch };
  if (maxBlocks !== null && maxBlocks !== undefined) {
    if (!Number.isInteger(maxBlocks) || maxBlocks < 1 || maxBlocks > MAX_SYNC_PAGE_BLOCKS) {
      throw new RangeError(`maxBlocks must be an integer in 1..${MAX_SYNC_PAGE_BLOCKS}`);
    }
    data.maxBlocks = maxBlocks;
  }
  const w = new ByteWriter();
  w.u8(PROTOCOL_VERSION).u8(MSG.SYNC).u8(SYNC_SUBTYPE.REQ);
  w.fixed(sessionId, 16, 'sessionId').u32(epoch);
  const payload = utf8(JSON.stringify(data));
  w.u32(payload.length).bytes(payload);
  return w.finish();
}

export function encodeSyncResp({
  sessionId, epoch = 0, blocks = [], endBlock = null, more = null, nextEpoch = null,
}) {
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) throw new RangeError('invalid sync epoch');
  if (!Array.isArray(blocks)) throw new TypeError('sync blocks must be an array');
  if (blocks.length > MAX_SYNC_PAGE_BLOCKS) throw new RangeError(`sync page exceeds ${MAX_SYNC_PAGE_BLOCKS} blocks`);
  const hasMore = more !== null && more !== undefined;
  if (hasMore && typeof more !== 'boolean') throw new TypeError('sync more must be a boolean');
  if (nextEpoch !== null && nextEpoch !== undefined) {
    if (!Number.isInteger(nextEpoch) || nextEpoch < 0 || nextEpoch > 0xffffffff) throw new RangeError('invalid sync nextEpoch');
  }
  if (hasMore && more === true) {
    if (nextEpoch === null || nextEpoch === undefined) throw new RangeError('nextEpoch required when more=true');
    if (typeof endBlock === 'string' && endBlock.length > 0) throw new RangeError('endBlock not allowed on non-final sync page');
  }
  const data = { blocks };
  if (typeof endBlock === 'string' && endBlock.length > 0) data.endBlock = endBlock;
  if (hasMore) data.more = more;
  if (nextEpoch !== null && nextEpoch !== undefined) data.nextEpoch = nextEpoch;
  const payload = utf8(canonicalJson(data));
  if (payload.length > MAX_SYNC_PAYLOAD_BYTES) throw new RangeError('sync payload too large');
  const w = new ByteWriter();
  w.u8(PROTOCOL_VERSION).u8(MSG.SYNC).u8(SYNC_SUBTYPE.RESP);
  w.fixed(sessionId, 16, 'sessionId').u32(epoch);
  w.u32(payload.length).bytes(payload);
  return w.finish();
}

export function decodeSync(bytes) {
  const r = new ByteReader(bytes);
  const version = r.u8();
  const type = r.u8();
  if (type !== MSG.SYNC) throw new RangeError('not a SYNC message');
  const subtype = r.u8();
  const sessionId = r.fixed(16, 'sessionId');
  const epoch = r.u32();
  const len = r.u32();
  if (len > MAX_SYNC_PAYLOAD_BYTES) throw new RangeError('sync payload too large');
  const payload = r.fixed(len, 'sync payload');
  r.expectEnd('sync');
  let data = null;
  try { data = JSON.parse(fromUtf8(payload)); } catch { data = null; }
  return { version, type, subtype, sessionId, epoch, payload, data };
}

export function encodeHeartbeatPreimage(h) {
  const w = new ByteWriter();
  w.u8(PROTOCOL_VERSION).u8(MSG.HEARTBEAT);
  w.fixed(h.sessionId, 16, 'sessionId');
  w.u32(h.epoch).u8(h.view).u8(h.phase).u8(h.minerId);
  w.fixed(h.tipHash, 32, 'tipHash');
  return w.finish();
}

export function signHeartbeat(h, signFn) {
  const pre = encodeHeartbeatPreimage(h);
  const w = new ByteWriter();
  w.bytes(pre).fixed(signFn(pre), 64, 'heartbeat sig');
  const out = w.finish();
  if (out.length !== HEARTBEAT_SIZE) throw new Error('bad heartbeat size');
  return out;
}

export function decodeHeartbeat(bytes) {
  if (bytes.length !== HEARTBEAT_SIZE) throw new RangeError(`heartbeat must be ${HEARTBEAT_SIZE} bytes`);
  const r = new ByteReader(bytes);
  const version = r.u8();
  const type = r.u8();
  if (type !== MSG.HEARTBEAT) throw new RangeError('not a heartbeat');
  const sessionId = r.fixed(16, 'sessionId');
  const epoch = r.u32();
  const view = r.u8();
  const phase = r.u8();
  const minerId = r.u8();
  const tipHash = r.fixed(32, 'tipHash');
  const sig = r.fixed(64, 'sig');
  r.expectEnd('heartbeat');
  return { version, type, sessionId, epoch, view, phase, minerId, tipHash, sig, preimage: bytes.slice(0, 57) };
}

/** Detect message kind from raw bytes (not all messages carry a type byte; header has version only). */
export function sniffMessage(bytes) {
  if (bytes.length === BLOCK_HEADER_SIZE && bytes[0] === PROTOCOL_VERSION) return MSG.BLOCK_HEADER;
  if (bytes.length >= 2) {
    const type = bytes[1];
    if (type === MSG.TX_REVEAL) {
      try { decodeTxReveal(bytes); return MSG.TX_REVEAL; } catch { return null; }
    }
    if (Object.values(MSG).includes(type)) return type;
  }
  return null;
}

/** Rebuild the Uint8Array genesis fields from the JSON-safe genesis object (shared Worker + ChainBank). */
export function assembleGenesisFields(genesisJson) {
  if (!genesisJson || typeof genesisJson !== 'object') throw new TypeError('genesis must be an object');
  const players = (Array.isArray(genesisJson.players) ? genesisJson.players : []).map((p) => {
    const bytes = hexToBytes(p.feeRecordHex);
    const decoded = decodeFeeRecord(bytes);
    return { pubkey: hexToBytes(p.pubkeyHex), feeRecord: { ...decoded, bytes } };
  });
  const miners = (Array.isArray(genesisJson.miners) ? genesisJson.miners : [])
    .map((m) => ({ id: Number(m.id), pubkey: hexToBytes(m.pubkeyHex) }))
    .sort((a, b) => a.id - b.id);
  return {
    sessionId: hexToBytes(genesisJson.sessionIdHex),
    rulesHash: hexToBytes(genesisJson.rulesHashHex),
    players,
    miners,
    initialStateRoot: hexToBytes(genesisJson.initialStateRootHex),
    seed: hexToBytes(genesisJson.seedHex),
    params: genesisJson.params,
    escrowRef: genesisJson.escrowRef,
    initialState: hexToBytes(genesisJson.initialStateHex),
  };
}

/**
 * Aggregate proposer epoch counts into minerId-sorted reward rows.
 * Accepts a Map (minerId -> epochs) or an iterable of proposerId numbers / `{ proposerId }` headers /
 * `{ header: { proposerId } }` blocks. Pure and non-mutating.
 * @param {Map<number, number>|Iterable<any>} source
 * @param {bigint|number|string} rewardPerEpoch
 * @returns {Array<{ minerId: number, epochs: number, amount: string }>}
 */
export function computeProposerRewards(source, rewardPerEpoch) {
  const counts = new Map();
  const bump = (pid) => {
    if (!Number.isInteger(pid) || pid < 0) return;
    counts.set(pid, (counts.get(pid) || 0) + 1);
  };
  if (source instanceof Map) {
    for (const [k, v] of source) {
      const n = Number(k);
      const epochs = Number(v);
      if (Number.isInteger(n) && epochs > 0) counts.set(n, epochs);
    }
  } else if (source && typeof source[Symbol.iterator] === 'function') {
    for (const item of source) {
      if (typeof item === 'number') bump(item);
      else if (item && typeof item.proposerId === 'number') bump(item.proposerId);
      else if (item && item.header && typeof item.header.proposerId === 'number') bump(item.header.proposerId);
    }
  }
  const rpe = BigInt(rewardPerEpoch);
  return [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([minerId, epochs]) => ({ minerId, epochs, amount: (BigInt(epochs) * rpe).toString() }));
}

export { bytesEqual, bytesToHex, hexToBytes };