import fs from 'node:fs';
import { RoomError } from './rooms.js';
import { createJsonPersister } from './json-persist.js';
import { LADDER_RULES, compareLadderEntries, computeWinPoints, ladderTier } from '../shared/ladder.js';
import { stripInvisibleChars } from '../shared/identity.js';

export const LADDER_FILE_VERSION = 1;
/** matchId accepted on ladder reports (built by the host from `<roomId>-<state.gameId>`). */
export const MATCH_ID_RE = /^[A-Za-z0-9_.:-]{8,64}$/;
export const LADDER_PLAYER_ID_RE = /^[A-Za-z0-9_-]{6,48}$/;
/** Default per-player daily points cap (UTC day); 0 disables the cap. */
export const DEFAULT_DAILY_POINT_CAP = 500;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

const NAME_MAX = 24;

function sanitizeName(name) {
  const clean = stripInvisibleChars(name).normalize('NFC').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, NAME_MAX);
  return clean || '玩家';
}

function cleanInt(v) {
  return Math.max(0, Math.floor(Number(v) || 0));
}

/**
 * Validate a host-submitted match result against the live room before it is recorded:
 *  - `matchId` must be bound to this room (`<roomId>-...`, built by the host as
 *    `<roomId>-<state.gameId>`), so a result can neither be replayed into another room nor
 *    pre-claimed for one;
 *  - `players` are playerIds (not peerIds) of seated peers still present in the room;
 *  - at least `minPlayers` (>=2) humans, at most `maxPlayers`;
 *  - `winnerId` is one of the reported players.
 * The server cannot re-simulate the host-authoritative P2P match, so the reporting host
 * token + room binding + membership + idempotent matchId are the trust boundary (P2P trust
 * model); time/cooldown and per-player daily-point caps live in the HTTP handler + store.
 */
export function parseLadderReport(body, room, { minPlayers = LADDER_RULES.minPlayers, maxPlayers = LADDER_RULES.maxPlayers } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RoomError(400, 'BAD_REQUEST', 'report body must be an object');
  const matchId = body.matchId;
  if (typeof matchId !== 'string' || !MATCH_ID_RE.test(matchId)) {
    throw new RoomError(400, 'INVALID_MATCH_ID', 'matchId must be 8-64 chars of A-Z a-z 0-9 _ - . :');
  }
  if (!matchId.startsWith(room.id + '-')) {
    throw new RoomError(400, 'INVALID_MATCH_ID', 'matchId must start with the room id (<roomId>-<gameId>)');
  }
  if (!Array.isArray(body.players)) throw new RoomError(400, 'BAD_PLAYERS', 'players must be an array of playerIds');
  const lo = Math.max(LADDER_RULES.minPlayers, Math.floor(Number(minPlayers) || LADDER_RULES.minPlayers));
  const hi = Math.min(LADDER_RULES.maxPlayers, Math.max(lo, Math.floor(Number(maxPlayers) || LADDER_RULES.maxPlayers)));
  if (body.players.length < lo || body.players.length > hi) {
    throw new RoomError(400, 'BAD_PLAYERS', `players must contain ${lo}-${hi} playerIds`);
  }
  const seated = new Map();
  for (const p of room.peers.values()) {
    if ((p.role || 'player') === 'spectator') continue;
    if (!seated.has(p.playerId)) seated.set(p.playerId, p);
  }
  const seen = new Set();
  const players = [];
  for (const id of body.players) {
    if (typeof id !== 'string' || !LADDER_PLAYER_ID_RE.test(id)) throw new RoomError(400, 'BAD_PLAYERS', 'invalid playerId in players');
    if (seen.has(id)) throw new RoomError(400, 'BAD_PLAYERS', 'duplicate playerId in players');
    seen.add(id);
    const peer = seated.get(id);
    if (!peer) throw new RoomError(400, 'PLAYER_NOT_IN_ROOM', 'reported player is not a seated peer in this room');
    players.push({ playerId: id, name: peer.name });
  }
  const winnerId = body.winnerId;
  if (typeof winnerId !== 'string' || !seen.has(winnerId)) throw new RoomError(400, 'BAD_WINNER', 'winnerId must be one of players');
  return { matchId, players, winnerId };
}

/**
 * Persistent ladder store: `playerId -> { points, wins, games, streak, bestStreak, ... }` plus a
 * bounded idempotency cache keyed by matchId. Backed by one JSON file (atomic temp+rename) when
 * `file` is set; `file: ''` keeps everything in memory (tests / ephemeral deployments).
 */
export class LadderStore {
  constructor({ file = '', now = () => Date.now(), maxPlayers = 5000, maxMatches = 500, dailyPointCap = DEFAULT_DAILY_POINT_CAP, logger = null } = {}) {
    this.file = file ? String(file) : '';
    this.now = now;
    this.maxPlayers = Math.max(1, Math.floor(Number(maxPlayers) || 5000));
    this.maxMatches = Math.max(1, Math.floor(Number(maxMatches) || 500));
    this.dailyPointCap = Math.max(0, Math.floor(Number(dailyPointCap) || 0));
    this.logger = logger;
    this.players = new Map();
    this.matches = new Map();
    this.totalMatches = 0;
    this._sortedCache = null;
    this._ranksCache = null;
    this.persister = createJsonPersister({
      file: this.file,
      snapshot: () => this._serialize(),
      label: 'ladder store',
      logger,
    });
    this._load();
  }

  get size() { return this.players.size; }

  get matchCount() { return this.totalMatches; }

  /** Number of snapshot writes performed so far (coalescing diagnostics). */
  get persistWrites() { return this.persister.writes; }

  /** Await pending snapshot writes. */
  flush() { return this.persister.flush(); }

  hasMatch(matchId) { return this.matches.has(matchId); }

  _load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!raw || raw.version !== LADDER_FILE_VERSION || !Array.isArray(raw.players)) throw new Error('unsupported ladder file format');
      for (const p of raw.players) {
        if (!p || typeof p.playerId !== 'string' || !LADDER_PLAYER_ID_RE.test(p.playerId)) continue;
        const entry = {
          playerId: p.playerId,
          name: sanitizeName(p.name),
          points: cleanInt(p.points),
          wins: cleanInt(p.wins),
          games: cleanInt(p.games),
          streak: cleanInt(p.streak),
          bestStreak: cleanInt(p.bestStreak),
          dayKey: typeof p.dayKey === 'string' && DAY_KEY_RE.test(p.dayKey) ? p.dayKey : '',
          dayPoints: cleanInt(p.dayPoints),
          createdAt: cleanInt(p.createdAt),
          updatedAt: cleanInt(p.updatedAt),
        };
        if (entry.wins > entry.games) entry.games = entry.wins;
        if (entry.bestStreak < entry.streak) entry.bestStreak = entry.streak;
        this.players.set(entry.playerId, entry);
      }
      if (Array.isArray(raw.matches)) {
        for (const m of raw.matches) {
          if (!m || typeof m.matchId !== 'string' || !MATCH_ID_RE.test(m.matchId) || !Array.isArray(m.results)) continue;
          const results = [];
          for (const r of m.results) {
            if (!r || typeof r.playerId !== 'string' || !LADDER_PLAYER_ID_RE.test(r.playerId)) continue;
            results.push({
              playerId: r.playerId,
              name: sanitizeName(r.name),
              isWinner: !!r.isWinner,
              delta: cleanInt(r.delta),
              points: cleanInt(r.points),
              wins: cleanInt(r.wins),
              games: cleanInt(r.games),
              streak: cleanInt(r.streak),
              bestStreak: cleanInt(r.bestStreak),
              rank: r.rank === null || r.rank === undefined ? null : cleanInt(r.rank) || null,
            });
          }
          this.matches.set(m.matchId, {
            matchId: m.matchId,
            roomId: typeof m.roomId === 'string' ? m.roomId.slice(0, 32) : '',
            winnerId: typeof m.winnerId === 'string' ? m.winnerId : '',
            winPoints: cleanInt(m.winPoints),
            at: cleanInt(m.at),
            results,
          });
        }
      }
      this.totalMatches = Math.max(cleanInt(raw.totalMatches), this.matches.size);
    } catch (err) {
      if (this.logger) this.logger.warn(`ladder store: ignoring unreadable file ${this.file}: ${err && err.message ? err.message : err}`);
      this.players.clear();
      this.matches.clear();
      this.totalMatches = 0;
      this._invalidateCaches();
    }
  }

  _serialize() {
    return {
      version: LADDER_FILE_VERSION,
      savedAt: this.now(),
      totalMatches: this.totalMatches,
      players: [...this.players.values()],
      matches: [...this.matches.values()],
    };
  }

  _persist() {
    this.persister.persist();
  }

  _invalidateCaches() {
    this._sortedCache = null;
    this._ranksCache = null;
  }

  _sorted() {
    if (!this._sortedCache) this._sortedCache = [...this.players.values()].sort(compareLadderEntries);
    return this._sortedCache;
  }

  _ranks() {
    if (!this._ranksCache) {
      const ranks = new Map();
      this._sorted().forEach((e, i) => ranks.set(e.playerId, i + 1));
      this._ranksCache = ranks;
    }
    return this._ranksCache;
  }

  _evictOne(protectedIds) {
    let victim = null;
    for (const e of this.players.values()) {
      if (protectedIds && protectedIds.has(e.playerId)) continue;
      if (!victim || compareLadderEntries(e, victim) < 0) victim = e;
    }
    if (victim) this.players.delete(victim.playerId);
    return victim;
  }

  _present(rec) {
    return {
      matchId: rec.matchId,
      roomId: rec.roomId,
      winnerId: rec.winnerId,
      winPoints: rec.winPoints,
      at: rec.at,
      results: rec.results.map((r) => ({ ...r, tier: ladderTier(r.points) })),
    };
  }

  /**
   * Record one finished match. Winner gains `computeWinPoints(players.length)`, losers gain 0.
   * Re-reporting the same matchId with the same outcome is idempotent (`duplicate: true`);
   * reusing a matchId with a different outcome is rejected with 409 MATCH_CONFLICT.
   */
  recordMatch({ matchId, roomId = '', players, winnerId }) {
    if (typeof matchId !== 'string' || !MATCH_ID_RE.test(matchId)) throw new RoomError(400, 'INVALID_MATCH_ID', 'invalid matchId');
    if (!Array.isArray(players) || players.length < LADDER_RULES.minPlayers || players.length > LADDER_RULES.maxPlayers) {
      throw new RoomError(400, 'BAD_PLAYERS', `players must contain ${LADDER_RULES.minPlayers}-${LADDER_RULES.maxPlayers} entries`);
    }
    const norm = [];
    const seen = new Set();
    for (const p of players) {
      const pid = p && p.playerId;
      if (typeof pid !== 'string' || !LADDER_PLAYER_ID_RE.test(pid) || seen.has(pid)) throw new RoomError(400, 'BAD_PLAYERS', 'invalid or duplicate playerId');
      seen.add(pid);
      norm.push({ playerId: pid, name: sanitizeName(p.name) });
    }
    if (typeof winnerId !== 'string' || !seen.has(winnerId)) throw new RoomError(400, 'BAD_WINNER', 'winnerId must be one of players');
    const existing = this.matches.get(matchId);
    if (existing) {
      const samePlayers = existing.results.length === norm.length && norm.every((p) => existing.results.some((r) => r.playerId === p.playerId));
      if (existing.winnerId !== winnerId || !samePlayers) throw new RoomError(409, 'MATCH_CONFLICT', 'matchId was already reported with a different result');
      return { ...this._present(existing), duplicate: true };
    }
    const baseWinPoints = computeWinPoints(norm.length);
    const now = this.now();
    const dayKey = utcDayKey(now);
    let winPoints = baseWinPoints;
    for (const p of norm) {
      let e = this.players.get(p.playerId);
      if (!e) {
        if (this.players.size >= this.maxPlayers) this._evictOne(seen);
        e = {
          playerId: p.playerId, name: p.name, points: 0, wins: 0, games: 0, streak: 0, bestStreak: 0,
          dayKey: '', dayPoints: 0, createdAt: now, updatedAt: now,
        };
        this.players.set(p.playerId, e);
      }
      e.name = p.name;
      e.games += 1;
      e.updatedAt = now;
      if (p.playerId === winnerId) {
        // Per-player daily cap (UTC day) bounds single-account farming; wins/streak still count.
        let awarded = baseWinPoints;
        if (this.dailyPointCap > 0) {
          if (e.dayKey !== dayKey) { e.dayKey = dayKey; e.dayPoints = 0; }
          awarded = Math.max(0, Math.min(baseWinPoints, this.dailyPointCap - e.dayPoints));
          e.dayPoints += awarded;
        }
        winPoints = awarded;
        e.wins += 1;
        e.points += awarded;
        e.streak += 1;
        if (e.streak > e.bestStreak) e.bestStreak = e.streak;
      } else {
        e.streak = 0;
      }
    }
    this._invalidateCaches();
    const ranks = this._ranks();
    const results = norm.map((p) => {
      const e = this.players.get(p.playerId);
      const isWinner = p.playerId === winnerId;
      return {
        playerId: p.playerId,
        name: e.name,
        isWinner,
        delta: isWinner ? winPoints : 0,
        points: e.points,
        wins: e.wins,
        games: e.games,
        streak: e.streak,
        bestStreak: e.bestStreak,
        rank: ranks.get(p.playerId) || null,
      };
    });
    const rec = { matchId, roomId: String(roomId || '').slice(0, 32), winnerId, winPoints, at: now, results };
    this.matches.set(matchId, rec);
    this.totalMatches += 1;
    while (this.matches.size > this.maxMatches) {
      const oldest = this.matches.keys().next().value;
      this.matches.delete(oldest);
    }
    this._persist();
    return { ...this._present(rec), duplicate: false };
  }

  /** Keep an identity's ladder display name (昵称#1234) in sync after a rename; no-op when unknown. */
  rename(playerId, name) {
    const e = this.players.get(playerId);
    if (!e) return false;
    const clean = sanitizeName(name);
    if (e.name === clean) return false;
    e.name = clean;
    e.updatedAt = this.now();
    this._invalidateCaches();
    this._persist();
    return true;
  }

  /** Public ladder profile; unranked players get a zeroed card instead of 404. */
  profile(playerId) {
    const e = this.players.get(playerId);
    if (!e) {
      return { playerId, name: '', ranked: false, points: 0, wins: 0, games: 0, streak: 0, bestStreak: 0, rank: null, tier: ladderTier(0) };
    }
    return {
      playerId,
      name: e.name,
      ranked: true,
      points: e.points,
      wins: e.wins,
      games: e.games,
      streak: e.streak,
      bestStreak: e.bestStreak,
      rank: this._ranks().get(playerId) || null,
      tier: ladderTier(e.points),
    };
  }

  /** Top `limit` players ordered by compareLadderEntries, with 1-based `rank`. */
  leaderboard(limit = 20) {
    const sorted = this._sorted();
    const lim = Math.max(1, Math.floor(Number(limit) || 20));
    return {
      total: sorted.length,
      totalMatches: this.totalMatches,
      players: sorted.slice(0, lim).map((e, i) => ({
        rank: i + 1,
        playerId: e.playerId,
        name: e.name,
        points: e.points,
        wins: e.wins,
        games: e.games,
        streak: e.streak,
        bestStreak: e.bestStreak,
        tier: ladderTier(e.points),
      })),
    };
  }
}