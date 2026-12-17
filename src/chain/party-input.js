/**
 * Browser-safe bridge input adapter for real Pummel party actions / render input.
 *
 * The chain layer itself stays deterministic: this module only normalizes local
 * user actions (turn commands such as roll/useItem/shopBuy and minigame button
 * bitmasks) into a bounded FIFO. The duel planner consumes one record per local
 * frame to choose among otherwise legal duel actions; when the queue is empty it
 * falls back to the deterministic heuristic planner. Records never enter the
 * block protocol and are not shared across peers — each player's own payload is
 * still signed and validated by the core state machine.
 */
import { blake3 } from './blake3.js';
import { utf8 } from './bytes.js';

export const PARTY_INPUT_SOURCES = ['turn', 'render'];
export const PARTY_TURN_OPS = ['roll', 'useItem', 'shopBuy'];
export const PARTY_RENDER_OPS = ['mgInput'];
export const DEFAULT_PARTY_INPUT_MAX_QUEUE = 512;

function cleanId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 40);
}

/** Turn the five Pummel minigame buttons into a stable 0..31 bitmask. */
export function partyInputMask(input) {
  if (!input || typeof input !== 'object') return 0;
  let mask = 0;
  if (input.left) mask |= 1;
  if (input.right) mask |= 2;
  if (input.up) mask |= 4;
  if (input.down) mask |= 8;
  if (input.action) mask |= 16;
  return mask;
}

function normalizeMgIndex(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 0xffff) return 0;
  return Math.floor(n);
}

/** Normalize one UI/session action into a plain deterministic record; null when invalid. */
export function normalizePartyInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw.source === 'render' || raw.op === 'mgInput' ? 'render' : (raw.source === 'turn' ? 'turn' : null);
  if (source === 'turn') {
    const op = String(raw.op || '');
    if (!PARTY_TURN_OPS.includes(op)) return null;
    const itemId = op === 'roll' ? '' : cleanId(raw.itemId);
    if (op === 'useItem' && !itemId) return null;
    const targetId = op === 'useItem' ? cleanId(raw.targetId) : '';
    return { source: 'turn', op, itemId, targetId };
  }
  if (source === 'render') {
    const op = raw.op === undefined ? 'mgInput' : String(raw.op || '');
    if (!PARTY_RENDER_OPS.includes(op)) return null;
    return {
      source: 'render',
      op,
      mask: partyInputMask(raw.input || raw),
      mgId: cleanId(raw.mgId),
      mgIndex: normalizeMgIndex(raw.mgIndex),
    };
  }
  return null;
}

function cloneRecord(rec) {
  if (rec.source === 'render') {
    return { source: rec.source, op: rec.op, mask: rec.mask, mgId: rec.mgId, mgIndex: rec.mgIndex };
  }
  return { source: rec.source, op: rec.op, itemId: rec.itemId, targetId: rec.targetId };
}

/**
 * Bounded FIFO of real party inputs recorded on this page. Invalid records are
 * rejected without throwing so UI event hooks cannot break gameplay.
 */
export class PartyInputFeed {
  constructor({ maxQueue = DEFAULT_PARTY_INPUT_MAX_QUEUE } = {}) {
    if (!Number.isInteger(maxQueue) || maxQueue < 1 || maxQueue > 4096) {
      throw new RangeError('maxQueue must be an integer in 1..4096');
    }
    this.maxQueue = maxQueue;
    this._queue = [];
    this._stats = {
      recorded: 0,
      rejected: 0,
      dropped: 0,
      consumed: 0,
      queued: 0,
      maxQueue,
      bySource: { turn: 0, render: 0 },
      byOp: { roll: 0, useItem: 0, shopBuy: 0, mgInput: 0 },
    };
  }

  record(raw) {
    const rec = normalizePartyInput(raw);
    if (!rec) {
      this._stats.rejected += 1;
      return null;
    }
    if (this._queue.length >= this.maxQueue) {
      this._queue.shift();
      this._stats.dropped += 1;
    }
    this._queue.push(rec);
    this._stats.recorded += 1;
    this._stats.queued = this._queue.length;
    this._stats.bySource[rec.source] = (this._stats.bySource[rec.source] || 0) + 1;
    this._stats.byOp[rec.op] = (this._stats.byOp[rec.op] || 0) + 1;
    return cloneRecord(rec);
  }

  /** Remove and return up to `max` oldest records (FIFO). */
  take(max = 1) {
    if (!Number.isInteger(max) || max < 0) throw new RangeError('max must be a non-negative integer');
    const out = [];
    while (out.length < max && this._queue.length > 0) out.push(cloneRecord(this._queue.shift()));
    this._stats.consumed += out.length;
    this._stats.queued = this._queue.length;
    return out;
  }

  takeOne() {
    const out = this.take(1);
    return out.length ? out[0] : null;
  }

  peek() {
    return this._queue.length ? cloneRecord(this._queue[0]) : null;
  }

  clear() {
    const count = this._queue.length;
    this._queue.length = 0;
    this._stats.queued = 0;
    return count;
  }

  stats() {
    return {
      ...this._stats,
      bySource: { ...this._stats.bySource },
      byOp: { ...this._stats.byOp },
      queued: this._queue.length,
    };
  }
}

/**
 * Choose one candidate index from `candidates` for a real party input.
 * `candidates` items have `{kind:'play'|'draw'|'pass'}`; `defaultIndex` is the
 * deterministic heuristic choice used for roll / fallback semantics.
 */
export function choosePartyInputCandidate(record, candidates, defaultIndex, frame = 0) {
  if (!Array.isArray(candidates) || candidates.length === 0) return 0;
  const def = Number.isInteger(defaultIndex) && defaultIndex >= 0 && defaultIndex < candidates.length ? defaultIndex : 0;
  if (!record || typeof record !== 'object') return def;
  if (record.source === 'turn') {
    if (record.op === 'roll') return def;
    if (record.op === 'shopBuy') {
      const drawIdx = candidates.findIndex((c) => c.kind === 'draw');
      return drawIdx >= 0 ? drawIdx : def;
    }
    if (record.op === 'useItem') {
      const play = [];
      for (let i = 0; i < candidates.length; i += 1) {
        if (candidates[i].kind === 'play') play.push(i);
      }
      if (play.length === 0) return def;
      const h = blake3(utf8(`pummel-party-input:v1:${record.itemId}:${record.targetId}:${frame}`));
      return play[h[0] % play.length];
    }
    return def;
  }
  if (record.source === 'render' && record.op === 'mgInput') {
    const mask = Number.isInteger(record.mask) ? record.mask : 0;
    const mgIndex = Number.isInteger(record.mgIndex) ? record.mgIndex : 0;
    return (mask + mgIndex + frame) % candidates.length;
  }
  return def;
}