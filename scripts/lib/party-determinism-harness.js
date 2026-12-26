/**
 * Party 1000-game determinism harness (browser-safe: no node:* imports).
 * Used by scripts/party-determinism.mjs (Node) and scripts/party-browser-determinism.mjs (headless Chrome).
 *
 * Each game i derives its own sessionId/seed and a deterministic stream of player payloads
 * (board ops and minigame masks) from blake3(i, epoch, pid), executes epochs through PartyEngine
 * with k=24 until the game finishes, chains every epoch stateRoot into a per-game accumulator,
 * and folds all accumulators into one 32-byte digest.
 */
import { blake3 } from '../../src/chain/blake3.js';
import { bytesToHex, hexToBytes, concatBytes, utf8 } from '../../src/chain/bytes.js';
import { createInitialPartyState, createPartyEngine } from '../../src/chain/party-engine.js';
import { PARTY_OP, encodePartyBoardPayload, encodePartyMgPayload } from '../../src/chain/party-payload.js';

/** Pinned cross-runtime digest (Node === headless Chrome), see Task 10 Step 4. */
export const EXPECTED_PARTY_DIGEST = 'ac8be4ed95bd185020edaa6f3cc30738187beedac59b2a0427a4d544f4e7fdff';

const BOARDS = ['town', 'volcano', 'candy', 'space', 'pirate'];
const K = 24;
const MAX_EPOCHS = 120;
const EMPTY_PAYLOAD = new Uint8Array(0);

/** Counter-mode blake3 byte stream (deterministic across runtimes). */
class DetStream {
  constructor(prefix) {
    this.prefix = prefix;
    this.counter = 0;
    this.buf = null;
    this.pos = 8;
  }
  _refill() {
    this.buf = blake3(utf8(`${this.prefix}:${this.counter}`));
    this.counter += 1;
    this.pos = 0;
  }
  /** @returns {number} integer in [0, 0xffffffff] */
  u32() {
    if (this.pos >= 8) this._refill();
    const p = this.pos * 4;
    this.pos += 1;
    const b = this.buf;
    return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
  }
  /** @returns {number} float in [0, 1) with 32-bit resolution */
  next() {
    return this.u32() / 4294967296;
  }
  /** @param {number} min @param {number} max inclusive */
  int(min, max) {
    return min + Math.floor(this.next() * (max - min + 1));
  }
}

function makeRoster(N, R) {
  const roster = [];
  for (let s = 0; s < N; s += 1) {
    roster.push(s < R
      ? { seat: s, id: 'h' + (s + 1), name: 'P' + (s + 1), isBot: false }
      : { seat: s, id: 'bot:' + s, name: 'B' + s, isBot: true });
  }
  return roster;
}

function genBoardPayload(i, epoch, pid, ps, slow) {
  if (slow) return encodePartyBoardPayload([]);
  if ((i + epoch) % 211 === 0 && pid === i % 2) return EMPTY_PAYLOAD;
  if ((i * 3 + epoch) % 97 === 0 && pid === (i + 1) % 2) return Uint8Array.of(9, 9, 9);
  const s = new DetStream(`pummel-party-det-rng:${i}:${epoch}:${pid}`);
  const core = ps.core;
  const n = core.players.length;
  const curSeat = core.currentSeat;
  const heroPid = ps.seatMap[curSeat];
  /** @type {Array<{ op: number, argA: number, argB: number }>} */
  const ops = [];
  if (s.next() < 0.01) {
    ops.push({ op: PARTY_OP.SELF_HOST, argA: 0, argB: 0 });
    return encodePartyBoardPayload(ops);
  }
  if (pid !== heroPid) return encodePartyBoardPayload([]);
  const r = s.next();
  if (core.turn.phase === 'shop') {
    if (r < 0.6) ops.push({ op: PARTY_OP.SHOP_BUY, argA: s.int(0, 11), argB: 0 });
    ops.push({ op: PARTY_OP.SHOP_BUY, argA: 255, argB: 0 });
    return encodePartyBoardPayload(ops);
  }
  if (r < 0.65) {
    ops.push({ op: PARTY_OP.USE_ITEM, argA: s.int(0, 11), argB: s.int(0, n - 1) });
    ops.push({ op: PARTY_OP.ROLL, argA: 0, argB: 0 });
  } else if (r < 0.9) {
    ops.push({ op: PARTY_OP.ROLL, argA: 0, argB: 0 });
  } else {
    ops.push({ op: PARTY_OP.PASS, argA: 0, argB: 0 });
  }
  return encodePartyBoardPayload(ops);
}

function genMgPayload(i, epoch, pid, slow) {
  if (slow) return encodePartyMgPayload(new Array(K).fill(0), K);
  if ((i + epoch) % 211 === 0 && pid === i % 2) return EMPTY_PAYLOAD;
  if ((i * 3 + epoch) % 97 === 0 && pid === (i + 1) % 2) return Uint8Array.of(3, 1, 2);
  const s = new DetStream(`pummel-party-det-rng:${i}:${epoch}:${pid}`);
  const active = s.next() < 0.75;
  const masks = new Array(K);
  if (!active) {
    for (let f = 0; f < K; f += 1) masks[f] = 0;
  } else {
    for (let f = 0; f < K; f += 1) {
      masks[f] = s.next() < 0.6 ? (16 | (s.u32() & 15)) : (s.u32() & 31);
    }
  }
  return encodePartyMgPayload(masks, K);
}

/**
 * Run the party determinism harness.
 * @param {{ games?: number }} [options]
 * @returns {{ digestHex: string, games: number, finishedCount: number, drawCount: number, totalEpochs: number }}
 */
export function runPartyDeterminism({ games = 1000 } = {}) {
  if (!Number.isInteger(games) || games < 1) throw new Error('games must be a positive integer');
  /** @type {Uint8Array[]} */
  const accs = [];
  let finishedCount = 0;
  let drawCount = 0;
  let totalEpochs = 0;
  for (let i = 0; i < games; i += 1) {
    const N = 2 + (i % 7);
    const R = 1 + (i % N);
    const sessionIdHex = bytesToHex(blake3(utf8('pummel-party-det-session:' + i))).slice(0, 32);
    const seed32 = blake3(utf8('pummel-party-det-seed:' + i));
    const roster = makeRoster(N, R);
    const rules = {
      settings: {
        trophiesToWin: 1 + (i % 3),
        boardId: BOARDS[i % 5],
        minigameEveryRounds: 1,
      },
      maxEpochs: MAX_EPOCHS,
    };
    let ps = createInitialPartyState({ seed32, sessionIdHex, roster, rules });
    const engine = createPartyEngine({ sessionId: hexToBytes(sessionIdHex) });
    let acc = blake3(utf8('pummel-party-det-chain:' + i));
    // All-human large tables that never act: every human seat stalls until the timeout autopilot,
    // so these tables cannot reach trophiesToWin within maxEpochs -> guaranteed draws.
    const slow = R === N && N >= 6;
    let finished = false;
    let resultCode = 0;
    for (let epoch = 0; epoch < MAX_EPOCHS; epoch += 1) {
      const mgMode = ps.core.phase === 'playing' && ps.core.turn.phase === 'minigame';
      /** @type {Uint8Array[]} */
      const playerPayloads = [];
      for (let pid = 0; pid < R; pid += 1) {
        playerPayloads.push(mgMode ? genMgPayload(i, epoch, pid, slow) : genBoardPayload(i, epoch, pid, ps, slow));
      }
      const exec = engine.execute(ps, { epoch, k: K, playerPayloads });
      ps = exec.state;
      acc = blake3(concatBytes(acc, exec.stateRoot));
      totalEpochs += 1;
      if (exec.finished) {
        finished = true;
        resultCode = exec.resultCode;
        break;
      }
    }
    if (!finished) throw new Error(`party determinism game ${i} did not finish within ${MAX_EPOCHS} epochs`);
    if (resultCode === 2) drawCount += 1;
    else finishedCount += 1;
    accs.push(acc);
  }
  const digest = blake3(concatBytes(utf8('pummel-party-determinism.v1'), ...accs));
  return { digestHex: bytesToHex(digest), games, finishedCount, drawCount, totalEpochs };
}