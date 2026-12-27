/**
 * PartyEngine — deterministic state-transition engine for N-player party chains.
 * Browser-safe pure module: no `node:*` imports and no clock or nondeterministic
 * randomness; all numbers use exact IEEE-754 basic operations only (see spec §2.4).
 *
 * The engine is stateless apart from its bound 16-byte sessionId (used to derive
 * minigame and bot seeds). Every execute() call clones the input state and returns
 * a fresh PartyState.
 */
import { canonicalJson, concatBytes, hexToBytes, utf8 } from './bytes.js';
import { blake3 } from './blake3.js';
import { END_RESULT } from './protocol.js';
import { GameCore, GameError } from '../shared/game-core.js';
import { RNG } from '../shared/rng.js';
import { ITEM_ORDER, ITEMS } from '../shared/items.js';
import { PHASE, TURN_PHASE } from '../shared/constants.js';
import { MINIGAMES, PURE_SIMS } from '../shared/minigames/index.js';
import { chooseBoardBotOps } from '../shared/bot-policy.js';
import {
  PARTY_OP, PARTY_MAX_OPS, SHOP_CLOSE_ARG,
  decodePartyBoardPayload, decodePartyMgPayload, partyMaskToInput,
} from './party-payload.js';

export const PARTY_RULES_HASH_BYTES = blake3(utf8('pummel-chain.rules.party.v1'));
export const PARTY_RULES_HASH_HEX = Array.from(PARTY_RULES_HASH_BYTES, (b) => b.toString(16).padStart(2, '0')).join('');
export const PARTY_DT = 1 / 60;
export const DRAW_WINNER_SEAT = 255;
export const PARTY_DEFAULTS = Object.freeze({
  maxEpochs: 2400,
  botDelayFrames: 12,
  turnTimeoutFrames: 360,
  stakePerPlayer: 50,
  feeCreate: 10,
  rewardPerEpoch: 2,
  k: 24,
});

const MG_WS = utf8('pummel.party.mgseed.v1');
const BOT_WS = utf8('pummel.bot.v1');

/** @param {Uint8Array} bytes @param {number} off */
function u32le(bytes, off) {
  return ((bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0);
}

/** @param {number} n */
function u32leBytes(n) {
  const v = n >>> 0;
  return Uint8Array.of(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

function nonzeroU32(n) {
  const v = n >>> 0;
  return v === 0 ? 1 : v;
}

/** @param {Uint8Array} sessionId16 @param {number} logicFrame @param {number} seat */
function botSeed32(sessionId16, logicFrame, seat) {
  const h = blake3(concatBytes(BOT_WS, sessionId16, u32leBytes(logicFrame), Uint8Array.of(seat & 0xff)));
  return nonzeroU32(u32le(h, 0));
}

/** @param {Uint8Array} sessionId16 @param {number} mgIndex */
function mgSeed32(sessionId16, mgIndex) {
  const h = blake3(concatBytes(MG_WS, sessionId16, u32leBytes(mgIndex)));
  return nonzeroU32(u32le(h, 0));
}

/**
 * Recursively normalize a JSON tree: -0 becomes 0; non-finite numbers throw.
 * @param {unknown} value
 * @returns {unknown}
 */
function canonicalNumbers(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('party state contains a non-finite number');
    return value === 0 ? 0 : value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalNumbers);
  /** @type {Record<string, unknown>} */
  const out = {};
  const obj = /** @type {Record<string, unknown>} */ (value);
  for (const k of Object.keys(obj)) {
    if (obj[k] === undefined) continue;
    out[k] = canonicalNumbers(obj[k]);
  }
  return out;
}

function isNonNegSafeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isPosInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

/**
 * @typedef {{ seat: number, id: string, name?: string, isBot: boolean }} PartyRosterEntry
 * @typedef {{ v: number, seatMap: number[], logicFrame: number, turnFrames: number, rngS: number, mgQueue: unknown[], mgSim: object | null, maxEpochs: number, botDelayFrames: number, turnTimeoutFrames: number, core: Record<string, unknown> }} PartyState plain JSON PartyState (11 fields, see spec §2.3)
 * @typedef {(bytes: Uint8Array, k: number) => { ok: true, masks: number[], empty: boolean } | null} MgDecoder
 */

/**
 * Validate the structural invariants of a PartyState. Throws Error on any violation.
 * @param {PartyState} ps
 * @returns {true}
 */
export function validatePartyState(ps) {
  if (!ps || typeof ps !== 'object') throw new Error('party state must be an object');
  if (ps.v !== 1) throw new Error('party state version must be 1');
  const core = ps.core;
  if (!core || typeof core !== 'object') throw new Error('party state core missing');
  if (!Array.isArray(core.players)) throw new Error('core.players must be an array');
  const n = core.players.length;
  if (n < 2 || n > 8) throw new Error(`core.players length out of range: ${n}`);
  if (!Array.isArray(ps.seatMap) || ps.seatMap.length !== n) throw new Error('seatMap length must equal core.players.length');
  let r = 0;
  while (r < n && ps.seatMap[r] === r) r += 1;
  if (r < 1) throw new Error('seatMap must start with at least one human seat (seatMap[0] === 0)');
  for (let i = r; i < n; i += 1) {
    if (ps.seatMap[i] !== -1) throw new Error('seatMap must be canonical: humans first, then -1 fill');
  }
  if (!isNonNegSafeInt(ps.logicFrame)) throw new Error('logicFrame must be a non-negative safe integer');
  if (!isNonNegSafeInt(ps.turnFrames)) throw new Error('turnFrames must be a non-negative safe integer');
  if (typeof ps.rngS !== 'number' || !Number.isSafeInteger(ps.rngS)) throw new Error('rngS must be a safe integer');
  if (!Array.isArray(ps.mgQueue) || !ps.mgQueue.every((x) => typeof x === 'string')) throw new Error('mgQueue must be a string array');
  if (!isPosInt(ps.maxEpochs)) throw new Error('maxEpochs must be a positive integer');
  if (!isPosInt(ps.botDelayFrames)) throw new Error('botDelayFrames must be a positive integer');
  if (!isPosInt(ps.turnTimeoutFrames)) throw new Error('turnTimeoutFrames must be a positive integer');
  if (ps.mgSim !== null) {
    if (!ps.mgSim || typeof ps.mgSim !== 'object' || typeof ps.mgSim.id !== 'string' || !ps.mgSim.state || typeof ps.mgSim.state !== 'object') {
      throw new Error('mgSim must be null or { id, state }');
    }
  }
  if (!core.board || typeof core.board !== 'object') throw new Error('core.board missing');
  if (core.phase !== PHASE.LOBBY && core.phase !== PHASE.PLAYING && core.phase !== PHASE.FINISHED) {
    throw new Error(`invalid core.phase: ${core.phase}`);
  }
  if (!core.turn || typeof core.turn !== 'object') throw new Error('core.turn missing');
  return true;
}

/**
 * Canonical UTF-8 JSON bytes of a PartyState (sorted keys, -0 normalized, non-finite rejected).
 * @param {PartyState} ps
 * @returns {Uint8Array}
 */
export function serializePartyState(ps) {
  return utf8(canonicalJson(canonicalNumbers(ps)));
}

/**
 * @param {Uint8Array | string} bytes
 * @returns {PartyState}
 */
export function deserializePartyState(bytes) {
  const text = typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
  const ps = JSON.parse(text);
  validatePartyState(ps);
  return ps;
}

/**
 * @param {PartyState} ps
 * @returns {Uint8Array}
 */
export function partyStateRoot(ps) {
  return blake3(serializePartyState(ps));
}

/**
 * Winner's board seat for a terminal state, or 255 when there is no seat winner.
 * @param {PartyState} ps
 * @param {number} resultCode
 * @returns {number}
 */
export function winnerSeatOfParty(ps, resultCode) {
  if (resultCode !== END_RESULT.NORMAL) return DRAW_WINNER_SEAT;
  if (!ps || !ps.core || ps.core.phase !== PHASE.FINISHED || ps.core.winnerId === null) return DRAW_WINNER_SEAT;
  const idx = ps.core.players.findIndex((p) => p.id === ps.core.winnerId);
  return idx >= 0 ? idx : DRAW_WINNER_SEAT;
}

/**
 * Build a fresh initial PartyState from a genesis seed and roster.
 * @param {{ seed32: Uint8Array, sessionIdHex: string, roster: PartyRosterEntry[], rules?: any }} args
 * @returns {PartyState}
 */
export function createInitialPartyState({ seed32, sessionIdHex, roster, rules = {} }) {
  if (!(seed32 instanceof Uint8Array) || seed32.length < 4) throw new Error('seed32 must be a Uint8Array');
  if (typeof sessionIdHex !== 'string' || !/^[0-9a-f]{32}$/.test(sessionIdHex)) throw new Error('sessionIdHex must be 32 lowercase hex chars');
  if (!Array.isArray(roster)) throw new Error('roster must be an array');
  const n = roster.length;
  if (n < 2 || n > 8) throw new Error(`roster size out of range: ${n}`);
  const r = roster.filter((x) => !x.isBot).length;
  if (r < 1 || r > n) throw new Error('roster needs at least one human seat');
  for (let i = 0; i < r; i += 1) if (roster[i].isBot) throw new Error('human seats must come before bots');
  for (let i = r; i < n; i += 1) if (!roster[i].isBot) throw new Error('bot seats must come after humans');
  const ids = new Set();
  for (const entry of roster) {
    if (typeof entry.id !== 'string' || entry.id.length === 0) throw new Error('roster entry id must be a non-empty string');
    if (ids.has(entry.id)) throw new Error(`duplicate roster id: ${entry.id}`);
    ids.add(entry.id);
  }
  const maxEpochs = rules.maxEpochs ?? PARTY_DEFAULTS.maxEpochs;
  const botDelayFrames = rules.botDelayFrames ?? PARTY_DEFAULTS.botDelayFrames;
  const turnTimeoutFrames = rules.turnTimeoutFrames ?? PARTY_DEFAULTS.turnTimeoutFrames;
  if (!isPosInt(maxEpochs)) throw new Error('maxEpochs must be a positive integer');
  if (!isPosInt(botDelayFrames)) throw new Error('botDelayFrames must be a positive integer');
  if (!isPosInt(turnTimeoutFrames)) throw new Error('turnTimeoutFrames must be a positive integer');
  const seed = nonzeroU32(u32le(seed32, 0));
  const core = new GameCore({ settings: structuredClone(rules.settings || {}), seed });
  for (const entry of roster) {
    core.addPlayer({ id: entry.id, name: String(entry.name || '玩家').slice(0, 24), isBot: !!entry.isBot });
  }
  core.startGame({ gameId: 'g' + sessionIdHex });
  /** @type {number[]} */
  const seatMap = [];
  for (let s = 0; s < n; s += 1) seatMap.push(s < r ? s : -1);
  const ps = {
    v: 1,
    seatMap,
    logicFrame: 0,
    turnFrames: 0,
    rngS: core.rng.s,
    mgQueue: structuredClone(core.mgQueue),
    mgSim: null,
    maxEpochs,
    botDelayFrames,
    turnTimeoutFrames,
    core: structuredClone(core.state),
  };
  validatePartyState(ps);
  return ps;
}

/**
 * Run `fn(core)` against a fresh temporary GameCore injected with the PartyState's
 * core state, rng state and minigame queue; sync the results back into `ps`.
 * While `fn` runs, `ps.core` references the live temporary core state object.
 * @param {PartyState} ps
 * @param {(core: GameCore) => any} fn
 * @param {any[] | null} events
 */
function withGameCore(ps, fn, events) {
  const core = new GameCore({ settings: structuredClone(ps.core.settings || {}), seed: 1 });
  core.state = structuredClone(ps.core);
  core.rng.s = ps.rngS;
  core.mgQueue = structuredClone(ps.mgQueue);
  core.events = [];
  ps.core = core.state;
  let ret;
  try {
    ret = fn(core);
  } finally {
    ps.rngS = core.rng.s;
    ps.mgQueue = structuredClone(core.mgQueue);
    if (events) events.push(...core.drainEvents());
  }
  return ret;
}

function turnKey(ps) {
  return [ps.core.currentSeat, ps.core.round, ps.core.turn.phase, ps.core.minigameIndex];
}

function sameKey(a, b) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

/**
 * Try a list of candidate board ops for `playerId` (must be the acting seat).
 * GameError is treated as a rejected candidate (skip, continue); anything else rethrows.
 * @param {PartyState} ps
 * @param {{ events: any[], decodedOps: any[][] | null, mgMode: boolean }} ctx
 * @param {string} playerId
 * @param {number} fixedStartSeat
 * @param {Array<{ op: number, argA: number, argB: number }>} ops
 */
function runCandidates(ps, ctx, playerId, fixedStartSeat, ops) {
  if (!ops || ops.length === 0) return;
  const n = ps.core.players.length;
  withGameCore(ps, (core) => {
    for (let i = 0; i < ops.length && i < PARTY_MAX_OPS; i += 1) {
      if (ps.core.phase !== PHASE.PLAYING || ps.core.currentSeat !== fixedStartSeat) break;
      const { op, argA, argB } = ops[i];
      if (op === PARTY_OP.PASS) return;
      if (op === PARTY_OP.SELF_HOST) continue;
      try {
        if (op === PARTY_OP.ROLL) {
          core.rollDice(playerId);
        } else if (op === PARTY_OP.USE_ITEM) {
          const itemId = ITEM_ORDER[argA];
          if (!itemId) continue;
          const def = ITEMS[itemId];
          if (!def) continue;
          if (def.target === 'other') {
            if (argB < 0 || argB >= n) continue;
            const targetId = ps.core.players[argB].id;
            if (targetId === playerId) continue;
            core.useItem(playerId, itemId, targetId);
          } else {
            core.useItem(playerId, itemId);
          }
        } else if (op === PARTY_OP.SHOP_BUY) {
          if (argA === SHOP_CLOSE_ARG) core.shopBuy(playerId, null);
          else {
            const itemId = ITEM_ORDER[argA];
            if (!itemId) continue;
            core.shopBuy(playerId, itemId);
          }
        }
      } catch (err) {
        if (err instanceof GameError) continue;
        throw err;
      }
    }
  }, ctx.events);
}

/**
 * Bot / timeout-autopilot action for the currently acting seat.
 * @param {PartyState} ps
 * @param {{ events: any[], sessionId: Uint8Array }} ctx
 * @param {string} playerId
 * @param {number} seat
 */
function botAct(ps, ctx, playerId, seat) {
  const botRng = new RNG(botSeed32(ctx.sessionId, ps.logicFrame, seat));
  const botOps = chooseBoardBotOps(ps.core, botRng);
  runCandidates(ps, ctx, playerId, seat, botOps);
  if (ps.core.phase === PHASE.PLAYING && ps.core.currentSeat === seat && ps.core.turn.phase === TURN_PHASE.SHOP) {
    try {
      withGameCore(ps, (core) => core.shopBuy(playerId, null), ctx.events);
    } catch (err) {
      if (!(err instanceof GameError)) throw err;
    }
  }
}

/**
 * Advance one deterministic logic frame in place. Returns true when the caller must
 * reset `turnFrames` to 0 at the end of this frame (a seat switched to bot via SELF_HOST).
 * @param {PartyState} ps
 * @param {{ f: number, k: number, mgMode: boolean, decodedOps: any[][] | null, decodedMasks: number[][] | null, sessionId: Uint8Array, events: any[], mgResults: any[] }} ctx
 * @returns {boolean}
 */
function stepPartyFrame(ps, ctx) {
  const core = ps.core;
  const n = core.players.length;
  const inMg = core.phase === PHASE.PLAYING && core.turn.phase === TURN_PHASE.MINIGAME;
  // 1) Lazy minigame init (based on the live state of this frame).
  if (inMg && ps.mgSim === null) {
    const id = core.minigame.id;
    const pure = PURE_SIMS[id];
    if (!pure) throw new Error(`unknown minigame: ${id}`);
    const simPlayers = core.players.map((p) => ({ id: p.id, isBot: p.isBot }));
    const seed = mgSeed32(ctx.sessionId, core.minigame.index);
    ps.mgSim = { id, state: pure.createState({ players: simPlayers, seed }) };
  }
  // 2A) Minigame branch.
  if (inMg) {
    if (ps.mgSim) {
      const pure = PURE_SIMS[ps.mgSim.id];
      if (!pure) throw new Error(`unknown minigame: ${ps.mgSim.id}`);
      /** @type {Record<string, { left: boolean, right: boolean, up: boolean, down: boolean, action: boolean }>} */
      const inputs = {};
      const r = ps.seatMap.filter((s) => s !== -1).length;
      for (let pid = 0; pid < r; pid += 1) {
        const seat = ps.seatMap.indexOf(pid);
        if (!(seat >= 0 && seat < n && !core.players[seat].isBot)) continue;
        const mask = ctx.mgMode && ctx.decodedMasks ? ctx.decodedMasks[pid][ctx.f] : 0;
        inputs[core.players[seat].id] = partyMaskToInput(mask);
      }
      pure.stepState(ps.mgSim.state, PARTY_DT, inputs);
      if (pure.isFinished(ps.mgSim.state)) {
        const ranking = pure.getRanking(ps.mgSim.state);
        const finishedMgId = core.minigame.id;
        /** @type {{ finished: boolean, winnerId: string | null, rewards: any[] } | null} */
        let ret = null;
        withGameCore(ps, (c) => { ret = c.finishMinigame(ranking); }, ctx.events);
        const meta = MINIGAMES[finishedMgId];
        ctx.mgResults.push({
          id: finishedMgId,
          title: meta ? meta.name : finishedMgId,
          icon: meta ? meta.icon : '🎮',
          ranking,
          rewards: ret ? ret.rewards : [],
          finished: !!(ret && ret.finished),
          winnerId: ret ? ret.winnerId : null,
        });
        ps.mgSim = null;
      }
    }
    return false;
  }
  // 2B) Board branch: a -> b -> c.
  let resetTurnFrames = false;
  if (ctx.f === 0 && !ctx.mgMode && ctx.decodedOps) {
    // a) SELF_HOST (once at frame 0, board mode only)
    const r = ctx.decodedOps.length;
    for (let pid = 0; pid < r; pid += 1) {
      const ops = ctx.decodedOps[pid];
      if (!ops || !ops.some((o) => o.op === PARTY_OP.SELF_HOST)) continue;
      const seat = ps.seatMap[pid];
      if (!(seat >= 0 && seat < n)) continue;
      if (!ps.core.players[seat].isBot) {
        ps.core.players[seat].isBot = true;
        resetTurnFrames = true;
      }
    }
    // b) Human intent of the acting seat (once at frame 0)
    const curSeat = ps.core.currentSeat;
    if (curSeat >= 0 && curSeat < n) {
      const curPlayer = ps.core.players[curSeat];
      if (!curPlayer.isBot && ps.seatMap[curSeat] !== -1) {
        const ownerPid = ps.seatMap[curSeat];
        const ops = ctx.decodedOps[ownerPid] || [];
        runCandidates(ps, ctx, curPlayer.id, curSeat, ops);
      }
    }
  }
  // c) Bot / timeout autopilot every frame, re-reading the acting seat.
  const seatNow = ps.core.currentSeat;
  const playerNow = (seatNow >= 0 && seatNow < n) ? ps.core.players[seatNow] : null;
  if (playerNow) {
    if (playerNow.isBot) {
      if (ps.turnFrames >= ps.botDelayFrames) botAct(ps, ctx, playerNow.id, seatNow);
    } else if (ps.turnFrames >= ps.turnTimeoutFrames) {
      botAct(ps, ctx, playerNow.id, seatNow);
    }
  }
  return resetTurnFrames;
}

/**
 * @param {number | { mask?: number, __mask?: number, left?: boolean, right?: boolean, up?: boolean, down?: boolean, action?: boolean } | null} raw
 */
function frameInputOf(raw) {
  if (typeof raw === 'number') return partyMaskToInput(raw & 31);
  if (raw && typeof raw === 'object') {
    if (typeof raw.mask === 'number') return partyMaskToInput(raw.mask & 31);
    if (typeof raw.__mask === 'number') return partyMaskToInput(raw.__mask & 31);
    return { left: !!raw.left, right: !!raw.right, up: !!raw.up, down: !!raw.down, action: !!raw.action };
  }
  return { left: false, right: false, up: false, down: false, action: false };
}

function normalizeSessionId(sessionId) {
  if (sessionId === undefined || sessionId === null) return null;
  if (typeof sessionId === 'string') {
    if (!/^[0-9a-f]{32}$/.test(sessionId)) throw new Error('sessionId hex must be 32 lowercase hex chars');
    return hexToBytes(sessionId);
  }
  if (sessionId instanceof Uint8Array && sessionId.length === 16) return sessionId.slice();
  throw new Error('sessionId must be a 16-byte Uint8Array or 32 hex chars');
}

/**
 * Create a PartyEngine bound to a sessionId (16B Uint8Array or 32-hex string).
 * @param {{ sessionId?: Uint8Array | string, defaults?: Partial<typeof PARTY_DEFAULTS> }} [options]
 */
export function createPartyEngine({ sessionId, defaults = {} } = {}) {
  const sessionId16 = normalizeSessionId(sessionId);
  const cfg = { ...PARTY_DEFAULTS, ...defaults };

  /** @param {PartyState} ps @returns {PartyState} */
  function cloneState(ps) {
    return structuredClone(ps);
  }

  /** @param {PartyState} ps */
  function stateRoot(ps) {
    return partyStateRoot(ps);
  }

  /** @param {PartyState} ps */
  function serializeState(ps) {
    return serializePartyState(ps);
  }

  /** @param {Uint8Array | string} bytes */
  function deserializeState(bytes) {
    return deserializePartyState(bytes);
  }

  /** @param {PartyState} ps @param {number} resultCode */
  function winnerSeatOf(ps, resultCode) {
    return winnerSeatOfParty(ps, resultCode);
  }

  /**
   * Execute one k-frame epoch.
   * @param {PartyState} basePs
   * @param {{ epoch: number, k: number, playerPayloads: Uint8Array[] }} args
   */
  function execute(basePs, { epoch, k, playerPayloads } = /** @type {any} */ ({})) {
    if (!sessionId16) throw new Error('PartyEngine.execute requires a bound sessionId');
    if (!isPosInt(k)) throw new Error(`invalid k: ${k}`);
    validatePartyState(basePs);
    const ps = structuredClone(basePs);
    const r = ps.seatMap.filter((s) => s !== -1).length;
    const payloads = (Array.isArray(playerPayloads) || ArrayBuffer.isView(playerPayloads)) ? playerPayloads : [];
    /** @type {Uint8Array[]} */
    const raw = [];
    for (let pid = 0; pid < r; pid += 1) {
      const p = payloads[pid];
      raw.push(p instanceof Uint8Array ? p : new Uint8Array(0));
    }
    const inputErrors = new Array(r).fill(null);
    const mgMode = ps.core.phase === PHASE.PLAYING && ps.core.turn.phase === TURN_PHASE.MINIGAME;
    /** @type {any[][] | null} */
    const decodedOps = mgMode ? null : new Array(r);
    /** @type {number[][] | null} */
    const decodedMasks = mgMode ? new Array(r) : null;
    for (let pid = 0; pid < r; pid += 1) {
      if (mgMode) {
        const d = decodePartyMgPayload(raw[pid], k);
        if (d) {
          decodedMasks[pid] = d.masks;
        } else {
          decodedMasks[pid] = new Array(k).fill(0);
          inputErrors[pid] = 'malformed_mg_payload';
        }
      } else {
        const d = decodePartyBoardPayload(raw[pid]);
        if (d) decodedOps[pid] = d.ops;
        else {
          decodedOps[pid] = [];
          inputErrors[pid] = 'malformed_board_payload';
        }
      }
    }
    /** @type {any[]} */
    const events = [];
    /** @type {any[]} */
    const mgResults = [];
    let executedFrames = 0;
    const ctx = { f: 0, k, mgMode, decodedOps, decodedMasks, sessionId: sessionId16, events, mgResults };
    for (let f = 0; f < k; f += 1) {
      if (ps.core.phase !== PHASE.PLAYING) break;
      ctx.f = f;
      const before = turnKey(ps);
      const resetTurnFrames = stepPartyFrame(ps, ctx);
      executedFrames += 1;
      ps.logicFrame += 1;
      const after = turnKey(ps);
      if (resetTurnFrames || !sameKey(before, after)) ps.turnFrames = 0;
      else ps.turnFrames += 1;
      if (ps.core.phase === PHASE.FINISHED) break;
    }
    if (ps.core.turn.phase !== TURN_PHASE.MINIGAME) ps.mgSim = null;

    let finished = false;
    /** @type {number} */
    let resultCode = END_RESULT.NORMAL;
    /** @type {string | null} */
    let winner = null;
    /** @type {number} */
    let winnerSeat = DRAW_WINNER_SEAT;
    if (ps.core.phase === PHASE.FINISHED && ps.core.winnerId !== null) {
      finished = true;
      resultCode = END_RESULT.NORMAL;
      winner = ps.core.winnerId;
      winnerSeat = winnerSeatOfParty(ps, resultCode);
    } else if (epoch + 1 >= ps.maxEpochs) {
      ps.core.phase = PHASE.FINISHED;
      ps.core.turn.phase = TURN_PHASE.IDLE;
      ps.core.winnerId = null;
      ps.mgSim = null;
      finished = true;
      resultCode = END_RESULT.DRAW;
      winner = null;
      winnerSeat = DRAW_WINNER_SEAT;
    } else {
      finished = false;
      resultCode = END_RESULT.NORMAL;
      winner = ps.core.winnerId;
      winnerSeat = DRAW_WINNER_SEAT;
    }
    validatePartyState(ps);
    const stateR = partyStateRoot(ps);
    return {
      state: ps,
      stateRoot: stateR,
      finished,
      resultCode,
      winner,
      winnerSeat,
      results: [],
      inputErrors,
      executedFrames,
      events,
      mgResults,
    };
  }

  /**
   * Optimistic single-frame minigame step for client-side prediction only.
   * Never calls finishMinigame and never touches logicFrame or the board.
   * @param {PartyState} ps
   * @param {Record<string, { left?: boolean, right?: boolean, up?: boolean, down?: boolean, action?: boolean }>} [masksByPid]
   * @returns {{ applied: boolean, state: PartyState }}
   */
  function applyFrame(ps, masksByPid = {}) {
    const next = structuredClone(ps);
    const core = next.core;
    if (!(core.phase === PHASE.PLAYING && core.turn.phase === TURN_PHASE.MINIGAME && next.mgSim)) {
      return { applied: false, state: next };
    }
    const pure = PURE_SIMS[next.mgSim.id];
    if (!pure) return { applied: false, state: next };
    const n = core.players.length;
    /** @type {Record<string, any>} */
    const inputs = {};
    for (let seat = 0; seat < n; seat += 1) {
      if (core.players[seat].isBot) continue;
      inputs[core.players[seat].id] = frameInputOf(masksByPid ? masksByPid[seat] : undefined);
    }
    pure.stepState(next.mgSim.state, PARTY_DT, inputs);
    return { applied: true, state: next };
  }

  return {
    outcomeCommit: true,
    rulesHash: PARTY_RULES_HASH_BYTES.slice(),
    defaults: Object.freeze({ ...cfg }),
    sessionId: sessionId16 ? sessionId16.slice() : null,
    execute,
    stateRoot,
    cloneState,
    serializeState,
    deserializeState,
    applyFrame,
    winnerSeatOf,
  };
}