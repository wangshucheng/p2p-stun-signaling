import { ITEMS, ITEM_HAND_LIMIT } from './items.js';
import { buildBoard, BOARD_DEFS } from './board.js';
import { MINIGAME_IDS } from './minigames/index.js';
import { PHASE, TURN_PHASE } from './constants.js';

const BOARD_IDS = new Set(BOARD_DEFS.map((b) => b.id));
const MINIGAME_ID_SET = new Set(MINIGAME_IDS);
const TURN_PHASES = new Set(Object.values(TURN_PHASE));
const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const TILE_INDEX_RE = /^(0|[1-9]\d*)$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** Deterministic JSON with sorted object keys, used to compare snapshots from different guests. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * Semantic validation for a host snapshot handed back by a guest after a host reload
 * (or during host-leave migration). Structural checks alone are not enough: an invalid
 * but well-typed state (bogus turn phase, out-of-range positions, huge trophies) would
 * soft-lock or corrupt the authoritative session, so every field is range-checked and
 * the board is compared against the deterministic generator.
 */
export function isValidRestoreState(st, hostId = null) {
  if (!isObj(st)) return false;
  if (st.phase !== PHASE.PLAYING && st.phase !== PHASE.FINISHED) return false;
  if (st.gameId !== undefined && st.gameId !== null && (typeof st.gameId !== 'string' || !/^[A-Za-z0-9_-]{6,32}$/.test(st.gameId))) return false;

  // settings + board must match the deterministic board generator exactly
  const settings = st.settings;
  if (!isObj(settings)) return false;
  if (typeof settings.boardId !== 'string' || !BOARD_IDS.has(settings.boardId)) return false;
  if (!isInt(settings.trophiesToWin, 1, 10)) return false;
  if (!isInt(settings.minigameEveryRounds, 0, 20)) return false;
  if (settings.turnTimeoutMs !== undefined && !(Number.isFinite(settings.turnTimeoutMs) && settings.turnTimeoutMs >= 0 && settings.turnTimeoutMs <= 3600000)) return false;
  if (!isObj(st.board) || st.board.id !== settings.boardId) return false;
  if (!Array.isArray(st.board.tiles)) return false;
  const expected = buildBoard(settings.boardId);
  if (canonicalJson(st.board) !== canonicalJson(expected)) return false;
  const tileCount = expected.tiles.length;

  // players
  if (!Array.isArray(st.players) || st.players.length < 2 || st.players.length > 8) return false;
  const ids = new Set();
  for (let i = 0; i < st.players.length; i += 1) {
    const p = st.players[i];
    if (!isObj(p)) return false;
    if (typeof p.id !== 'string' || !ID_RE.test(p.id) || ids.has(p.id)) return false;
    ids.add(p.id);
    if (typeof p.name !== 'string' || p.name.length > 32) return false;
    if (typeof p.isBot !== 'boolean') return false;
    if (p.seat !== i) return false;
    if (!isInt(p.pos, 0, tileCount - 1)) return false;
    if (!isInt(p.laps, 0, 1000000)) return false;
    if (!isInt(p.coins, 0, 10000000)) return false;
    if (!isInt(p.trophies, 0, 100)) return false;
    if (!Array.isArray(p.items) || p.items.length > ITEM_HAND_LIMIT) return false;
    if (!p.items.every((id) => typeof id === 'string' && Object.prototype.hasOwnProperty.call(ITEMS, id))) return false;
    if (typeof p.shield !== 'boolean' || typeof p.curse !== 'boolean') return false;
    if (!isInt(p.skipTurns, 0, 20)) return false;
    if (!isInt(p.bonusMove, 0, 50)) return false;
  }
  if (hostId && !ids.has(hostId)) return false;

  // turn / round bookkeeping
  if (!isInt(st.currentSeat, 0, st.players.length - 1)) return false;
  if (!isInt(st.round, 1, 1000000)) return false;
  if (!isInt(st.minigameIndex, 0, 10000)) return false;
  if (!isInt(st.lastEventId, 0, 1000000000)) return false;
  if (st.winnerId !== null && st.winnerId !== undefined && !ids.has(st.winnerId)) return false;
  if (!isObj(st.turn) || !TURN_PHASES.has(st.turn.phase)) return false;
  if (typeof st.turn.itemUsed !== 'boolean' || typeof st.turn.extraRoll !== 'boolean' || typeof st.turn.extraRollUsed !== 'boolean') return false;

  if (st.phase === PHASE.PLAYING) {
    // 'idle' and 'resolving' are transient engine states that are never broadcast; accepting them
    // would hand the host a session with no possible action (soft-lock).
    if (st.turn.phase !== TURN_PHASE.ROLL && st.turn.phase !== TURN_PHASE.SHOP && st.turn.phase !== TURN_PHASE.MINIGAME) return false;
  } else if (st.turn.phase !== TURN_PHASE.IDLE || st.turn.itemUsed || st.turn.extraRoll || st.turn.extraRollUsed) {
    return false;
  }

  // traps
  if (!isObj(st.traps)) return false;
  const trapKeys = Object.keys(st.traps);
  if (trapKeys.length > tileCount) return false;
  for (const key of trapKeys) {
    if (!TILE_INDEX_RE.test(key) || Number(key) >= tileCount) return false;
    const trap = st.traps[key];
    if (!isObj(trap) || typeof trap.ownerId !== 'string' || !ID_RE.test(trap.ownerId)) return false;
  }

  // minigame / pending minigame invariants
  const mg = st.minigame;
  if (mg !== null && mg !== undefined) {
    if (!isObj(mg) || typeof mg.id !== 'string' || !MINIGAME_ID_SET.has(mg.id)) return false;
    if (!isInt(mg.index, 1, 10000) || typeof mg.afterRoundEnd !== 'boolean') return false;
  }
  const mgActive = mg !== null && mg !== undefined;
  if ((st.turn.phase === TURN_PHASE.MINIGAME) !== mgActive) return false;
  if (st.pendingMinigame !== null && st.pendingMinigame !== undefined) {
    if (!isObj(st.pendingMinigame) || !ids.has(st.pendingMinigame.by)) return false;
  }
  return true;
}

/**
 * Choose one snapshot out of `[{from, state}]` responses to a hostResume request.
 *
 * Selection prefers consensus (the same canonical state reported by the most distinct guests),
 * then the most advanced `lastEventId`. A single guest can still lie when it is the only
 * respondent (P2P trust model), but with 3+ honest guests a forged outlier can no longer win
 * simply by inflating lastEventId.
 */
export function pickRestoreSnapshot(responses, { hostId = null } = {}) {
  if (!Array.isArray(responses)) return null;
  const groups = new Map();
  for (const resp of responses) {
    if (!resp || typeof resp.from !== 'string' || !isValidRestoreState(resp.state, hostId)) continue;
    const key = canonicalJson(resp.state);
    let g = groups.get(key);
    if (!g) {
      g = { state: resp.state, count: 0, from: new Set(), lastEventId: resp.state.lastEventId || 0 };
      groups.set(key, g);
    }
    if (!g.from.has(resp.from)) { g.from.add(resp.from); g.count += 1; }
  }
  if (!groups.size) return null;
  const ranked = [...groups.values()].sort((a, b) => b.count - a.count
    || b.lastEventId - a.lastEventId
    || (a.from.size ? [...a.from][0] : '').localeCompare(b.from.size ? [...b.from][0] : ''));
  const best = ranked[0];
  return { state: best.state, count: best.count, supporters: [...best.from], lastEventId: best.lastEventId };
}

/**
 * Final decision for a reloading host, combining the server-anchored checkpoint (uploaded by
 * the previous host session itself, never guest-controlled) with the guest consensus pick:
 *
 *  - A valid checkpoint wins by default, closing the one-respondent trust gap and also allowing
 *    recovery when zero guests are online (host + bots).
 *  - A guest consensus snapshot may override it only when it is backed by at least TWO distinct
 *    guests (pickRestoreSnapshot's `count`) AND is strictly ahead in `lastEventId`; a single
 *    respondent can therefore never beat the checkpoint even with an inflated lastEventId.
 *  - Without a valid checkpoint the consensus pick is used as before (legacy fallback).
 */
export function chooseRestoreState({ checkpoint = null, consensus = null } = {}) {
  const cpOk = !!checkpoint && isValidRestoreState(checkpoint);
  const consOk = !!consensus && consensus.state && isValidRestoreState(consensus.state);
  if (cpOk) {
    if (consOk && (consensus.count || 0) >= 2 && (consensus.lastEventId || 0) > (checkpoint.lastEventId || 0)) {
      return { state: consensus.state, source: 'consensus', count: consensus.count };
    }
    return { state: checkpoint, source: 'checkpoint', count: 0 };
  }
  if (consOk) return { state: consensus.state, source: 'guest', count: consensus.count || 1 };
  return null;
}

/**
 * Host-leave migration: adopt a valid snapshot and turn the departed host's seat into a bot
 * (托管), mirroring what OnlineHostSession.handlePeerLeft does when a guest leaves.
 * The new host may be a spectator without a seat; that is allowed (the game keeps running
 * with the departed host's seat bot-controlled).
 */
export function buildHostMigrationState(state, { departedHostId = null } = {}) {
  if (!isValidRestoreState(state, null)) return null;
  const st = JSON.parse(JSON.stringify(state));
  if (departedHostId) {
    const p = st.players.find((x) => x.id === departedHostId);
    if (p && !p.isBot) {
      p.isBot = true;
      p.name = (p.name + '(托管)').slice(0, 24);
    }
  }
  return st;
}