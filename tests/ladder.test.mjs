import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { LadderStore, parseLadderReport } from '../src/server/ladder.js';
import { RoomError } from '../src/server/rooms.js';
import { GameCore } from '../src/shared/game-core.js';
import { PHASE } from '../src/shared/constants.js';
import { isValidRestoreState } from '../src/shared/restore.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';
import {
  LADDER_RULES,
  LADDER_TIERS,
  compareLadderEntries,
  computeWinPoints,
  describeLadderRules,
  ladderTier,
} from '../src/shared/ladder.js';

const SECRET = 'test-secret-abcdefghijklmnop';
const read = (rel) => fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');

async function boot(overrides = {}) {
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-ladder-'));
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: false },
    log: { level: 'silent' },
    // Memory-only ladder by default so tests never touch data/ladder.json in the repo.
    ladder: { file: '' },
  });
  cfg = deepMerge(cfg, overrides);
  const app = createApp(cfg, { logger: silentLogger });
  const addr = await listen(app);
  const base = `http://127.0.0.1:${addr.port}`;
  return { app, base, close: () => app.close() };
}

async function call(base, method, pathname, { token, body, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.Authorization = 'Bearer ' + token;
  let payload;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + pathname, { method, headers: h, body: payload });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

test('ladder rules: win points scale with human opponents, tiers and ordering are deterministic', () => {
  assert.equal(LADDER_RULES.winBase, 20);
  assert.equal(computeWinPoints(1), 0, 'fewer than 2 humans earns nothing');
  assert.equal(computeWinPoints(0), 0);
  assert.equal(computeWinPoints('x'), 0);
  assert.equal(computeWinPoints(2), 30);
  assert.equal(computeWinPoints(3), 40);
  assert.equal(computeWinPoints(4), 50);
  assert.equal(computeWinPoints(8), 90);
  assert.equal(computeWinPoints(20), 90, 'capped at maxPlayers');

  assert.equal(LADDER_TIERS.length, 5);
  let tier = ladderTier(0);
  assert.equal(tier.id, 'bronze');
  assert.equal(tier.next.id, 'silver');
  assert.equal(tier.toNext, 100);
  tier = ladderTier(99);
  assert.equal(tier.id, 'bronze');
  assert.equal(tier.toNext, 1);
  assert.equal(ladderTier(100).id, 'silver');
  assert.equal(ladderTier(299).toNext, 1);
  assert.equal(ladderTier(300).id, 'gold');
  assert.equal(ladderTier(600).id, 'diamond');
  tier = ladderTier(1000);
  assert.equal(tier.id, 'master');
  assert.equal(tier.next, null);
  assert.equal(tier.toNext, 0);
  assert.equal(ladderTier(-50).id, 'bronze');
  assert.equal(ladderTier('nope').id, 'bronze');

  const entries = [
    { playerId: 'player_c', points: 30, wins: 1 },
    { playerId: 'player_b', points: 60, wins: 2 },
    { playerId: 'player_a', points: 60, wins: 2 },
    { playerId: 'player_d', points: 60, wins: 3 },
  ];
  assert.deepEqual(entries.slice().sort(compareLadderEntries).map((e) => e.playerId), ['player_d', 'player_a', 'player_b', 'player_c']);
  const text = describeLadderRules();
  assert.match(text, /20 \+ 10/);
  assert.match(text, /失败不扣分/);
  assert.match(text, /2 人 30 分、4 人 50 分、8 人 90 分/);
});

test('GameCore assigns a per-game id that survives restore validation and changes between games', () => {
  const core = new GameCore({ seed: 7 });
  core.addPlayer({ id: 'p1', name: 'A' });
  core.addPlayer({ id: 'p2', name: 'B' });
  assert.equal(core.state.gameId, null);
  core.startGame();
  const first = core.state.gameId;
  assert.match(first, /^[A-Za-z0-9_-]{6,32}$/);
  assert.equal(core.state.phase, PHASE.PLAYING);
  assert.ok(isValidRestoreState(core.state));
  assert.ok(isValidRestoreState({ ...core.state, gameId: undefined }), 'older checkpoints without gameId stay restorable');
  assert.ok(!isValidRestoreState({ ...core.state, gameId: 'bad id!' }), 'malformed gameId is rejected');
  assert.ok(!isValidRestoreState({ ...core.state, gameId: 123 }));

  const twin = new GameCore({ seed: 7 });
  twin.addPlayer({ id: 'p1', name: 'A' });
  twin.addPlayer({ id: 'p2', name: 'B' });
  twin.startGame();
  assert.notEqual(twin.state.gameId, first, 'gameId is not derived from the seeded game RNG');

  core.state = JSON.parse(JSON.stringify(core.state));
  assert.equal(core.state.gameId, first, 'restored snapshot keeps the same gameId');
});

test('LadderStore: winner earns points, losers earn 0, streaks/tiers/ranks, idempotent matchId, conflict', () => {
  let nowMs = 1_700_000_000_000;
  const store = new LadderStore({ file: '', now: () => nowMs });
  assert.deepEqual(store.profile('player_none'), {
    playerId: 'player_none', name: '', ranked: false, points: 0, wins: 0, games: 0, streak: 0, bestStreak: 0, rank: null, tier: ladderTier(0),
  });
  assert.deepEqual(store.leaderboard(10), { total: 0, totalMatches: 0, players: [] });

  const A = { playerId: 'player_aaa', name: '甲' };
  const B = { playerId: 'player_bbb', name: '乙' };
  const C = { playerId: 'player_ccc', name: '丙' };

  // 3 humans -> 20 + 10*2 = 40 points to the champion only.
  const g1 = store.recordMatch({ matchId: 'room-1-game1', roomId: 'ROOM1', players: [A, B, C], winnerId: A.playerId });
  assert.equal(g1.duplicate, false);
  assert.equal(g1.winPoints, 40);
  assert.equal(store.matchCount, 1);
  const rA = g1.results.find((r) => r.playerId === A.playerId);
  const rB = g1.results.find((r) => r.playerId === B.playerId);
  const rC = g1.results.find((r) => r.playerId === C.playerId);
  assert.equal(rA.isWinner, true);
  assert.equal(rA.delta, 40);
  assert.equal(rA.points, 40);
  assert.equal(rA.wins, 1);
  assert.equal(rA.games, 1);
  assert.equal(rA.streak, 1);
  assert.equal(rA.bestStreak, 1);
  assert.equal(rA.rank, 1);
  assert.equal(rA.tier.id, 'bronze');
  assert.equal(rB.isWinner, false);
  assert.equal(rB.delta, 0);
  assert.equal(rB.points, 0);
  assert.equal(rB.games, 1);
  assert.equal(rB.wins, 0);
  assert.equal(rC.games, 1);
  assert.equal(store.size, 3);

  // Identical re-report is idempotent: no double award, same stored results flagged duplicate.
  nowMs += 1000;
  const dup = store.recordMatch({ matchId: 'room-1-game1', roomId: 'ROOM1', players: [A, B, C], winnerId: A.playerId });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.winPoints, 40);
  assert.deepEqual(dup.results.map((r) => [r.playerId, r.delta, r.points]), g1.results.map((r) => [r.playerId, r.delta, r.points]));
  assert.equal(store.profile(A.playerId).points, 40);
  assert.equal(store.profile(A.playerId).games, 1);
  assert.equal(store.matchCount, 1);

  // Reusing the matchId with another winner (or roster) is a conflict.
  assert.throws(
    () => store.recordMatch({ matchId: 'room-1-game1', roomId: 'ROOM1', players: [A, B, C], winnerId: B.playerId }),
    (err) => err instanceof RoomError && err.status === 409 && err.code === 'MATCH_CONFLICT',
  );
  assert.throws(
    () => store.recordMatch({ matchId: 'room-1-game1', roomId: 'ROOM1', players: [A, B], winnerId: A.playerId }),
    (err) => err instanceof RoomError && err.status === 409 && err.code === 'MATCH_CONFLICT',
  );

  // 2 humans -> 30 points; B wins and A's streak resets.
  const g2 = store.recordMatch({ matchId: 'room-1-game2', roomId: 'ROOM1', players: [A, B], winnerId: B.playerId });
  assert.equal(g2.winPoints, 30);
  assert.equal(store.profile(A.playerId).points, 40);
  assert.equal(store.profile(A.playerId).streak, 0);
  assert.equal(store.profile(A.playerId).bestStreak, 1);
  assert.equal(store.profile(A.playerId).games, 2);
  assert.equal(store.profile(B.playerId).points, 30);
  assert.equal(store.profile(B.playerId).rank, 2);
  // Loser's old name is refreshed from the report.
  assert.equal(store.profile(A.playerId).name, '甲');

  // B wins again: 60 points, 2-win streak, takes rank 1 over A's 40.
  store.recordMatch({ matchId: 'room-1-game3', roomId: 'ROOM1', players: [A, B], winnerId: B.playerId });
  assert.equal(store.profile(B.playerId).points, 60);
  assert.equal(store.profile(B.playerId).wins, 2);
  assert.equal(store.profile(B.playerId).games, 3);
  assert.equal(store.profile(B.playerId).streak, 2);
  assert.equal(store.profile(B.playerId).bestStreak, 2);
  assert.equal(store.profile(B.playerId).rank, 1);
  assert.equal(store.profile(A.playerId).rank, 2);

  // Two more wins push B to 120 -> silver tier.
  store.recordMatch({ matchId: 'room-1-game4', roomId: 'ROOM1', players: [A, B], winnerId: B.playerId });
  store.recordMatch({ matchId: 'room-1-game5', roomId: 'ROOM1', players: [A, B], winnerId: B.playerId });
  const profileB = store.profile(B.playerId);
  assert.equal(profileB.points, 120);
  assert.equal(profileB.tier.id, 'silver');
  assert.equal(profileB.tier.next.id, 'gold');
  assert.equal(profileB.tier.toNext, 180);
  assert.equal(profileB.streak, 4);
  assert.equal(profileB.bestStreak, 4);

  // Leaderboard is capped, ordered and carries ranks.
  const top2 = store.leaderboard(2);
  assert.equal(top2.total, 3);
  assert.equal(top2.totalMatches, 5);
  assert.deepEqual(top2.players.map((p) => [p.rank, p.playerId, p.points]), [[1, B.playerId, 120], [2, A.playerId, 40]]);
  const all = store.leaderboard(10);
  assert.deepEqual(all.players.map((p) => p.playerId), [B.playerId, A.playerId, C.playerId]);
  assert.equal(all.players[0].tier.id, 'silver');
  assert.equal(all.players[2].rank, 3);
  assert.equal(all.players[2].points, 0);
});

test('LadderStore: invalid payloads rejected, caps enforced, JSON file persists and reloads, corrupt file tolerated', async () => {
  const store = new LadderStore({ file: '' });
  const A = { playerId: 'player_aaa', name: '甲' };
  const B = { playerId: 'player_bbb', name: '乙' };
  assert.throws(() => store.recordMatch({ matchId: 'short', players: [A, B], winnerId: A.playerId }), (e) => e.code === 'INVALID_MATCH_ID');
  assert.throws(() => store.recordMatch({ matchId: 'room-1-game1', players: [A], winnerId: A.playerId }), (e) => e.code === 'BAD_PLAYERS');
  assert.throws(() => store.recordMatch({ matchId: 'room-1-game1', players: [A, A], winnerId: A.playerId }), (e) => e.code === 'BAD_PLAYERS');
  assert.throws(() => store.recordMatch({ matchId: 'room-1-game1', players: [A, B], winnerId: 'player_zzz' }), (e) => e.code === 'BAD_WINNER');
  assert.throws(() => store.recordMatch({ matchId: 'room-1-game1', players: [{ playerId: 'bad id!', name: 'x' }, B], winnerId: B.playerId }), (e) => e.code === 'BAD_PLAYERS');
  assert.equal(store.matchCount, 0, 'rejected payloads mutate nothing');
  assert.equal(store.size, 0);

  // maxPlayers: evicts the lowest-ranked non-participant when a newcomer arrives.
  const evict = new LadderStore({ file: '', maxPlayers: 2 });
  evict.recordMatch({ matchId: 'room-e-0001', players: [A, B], winnerId: A.playerId }); // A 30, B 0
  const C = { playerId: 'player_ccc', name: '丙' };
  evict.recordMatch({ matchId: 'room-e-0002', players: [C, A], winnerId: A.playerId }); // B evicted, A 60, C 0
  assert.equal(evict.size, 2);
  assert.equal(evict.profile(B.playerId).ranked, false);
  assert.equal(evict.profile(A.playerId).points, 60);
  assert.equal(evict.profile(C.playerId).ranked, true);

  // maxMatches bounds the idempotency cache to the newest entries.
  const bounded = new LadderStore({ file: '', maxMatches: 2 });
  bounded.recordMatch({ matchId: 'room-b-0001', players: [A, B], winnerId: A.playerId });
  bounded.recordMatch({ matchId: 'room-b-0002', players: [A, B], winnerId: A.playerId });
  bounded.recordMatch({ matchId: 'room-b-0003', players: [A, B], winnerId: B.playerId });
  assert.equal(bounded.matches.size, 2);
  assert.equal(bounded.matches.has('room-b-0001'), false);
  assert.equal(bounded.matches.has('room-b-0003'), true);

  // Persistence: a fresh store reloads players, totals and the match cache from disk.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-ladder-'));
  try {
    const file = path.join(dir, 'nested', 'ladder.json');
    const s1 = new LadderStore({ file, now: () => 1_700_000_000_000 });
    s1.recordMatch({ matchId: 'room-p-0001', roomId: 'ROOMP', players: [A, B], winnerId: A.playerId });
    s1.recordMatch({ matchId: 'room-p-0002', roomId: 'ROOMP', players: [A, B], winnerId: B.playerId });
    assert.equal(fs.existsSync(file), false, 'persist is async (coalesced), not a blocking write per match');
    await s1.flush();
    assert.ok(fs.existsSync(file), 'ladder file written atomically after flush');
    assert.equal(s1.persistWrites, 1, 'two settlements in one turn collapse into one snapshot write');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.version, 1);
    assert.equal(raw.players.length, 2);
    assert.equal(raw.totalMatches, 2);
    assert.equal(raw.players.find((p) => p.playerId === A.playerId).dayPoints, 30, 'daily cap counter is persisted');

    const s2 = new LadderStore({ file });
    assert.equal(s2.size, 2);
    assert.equal(s2.matchCount, 2);
    assert.equal(s2.profile(A.playerId).points, 30);
    assert.equal(s2.profile(B.playerId).points, 30);
    assert.equal(s2.profile(B.playerId).streak, 1);
    assert.equal(s2.leaderboard(5).total, 2);
    const dup = s2.recordMatch({ matchId: 'room-p-0002', roomId: 'ROOMP', players: [A, B], winnerId: B.playerId });
    assert.equal(dup.duplicate, true, 'idempotency survives restart');
    assert.equal(s2.profile(B.playerId).points, 30);

    // Corrupt or foreign-format files must not crash startup: start empty and log.
    const warnLog = { warns: [], info() {}, debug() {}, warn(m) { this.warns.push(m); }, error() {} };
    fs.writeFileSync(file, '{not json', 'utf8');
    const s3 = new LadderStore({ file, logger: warnLog });
    assert.equal(s3.size, 0);
    assert.equal(s3.matchCount, 0);
    assert.ok(warnLog.warns.some((m) => m.includes('ladder store')));
    fs.writeFileSync(file, JSON.stringify({ version: 99, players: [] }), 'utf8');
    assert.equal(new LadderStore({ file }).size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseLadderReport validates roster, spectators, duplicates and winner against the live room', () => {
  const room = {
    id: 'ROOM1',
    peers: new Map([
      ['peer-host-1', { peerId: 'peer-host-1', playerId: 'player_host_01', name: '房主', role: 'player' }],
      ['peer-guest-2', { peerId: 'peer-guest-2', playerId: 'player_guest_02', name: '访客', role: 'player' }],
      ['peer-spec-3', { peerId: 'peer-spec-3', playerId: 'player_spec_03', name: '观众', role: 'spectator' }],
    ]),
  };
  const good = parseLadderReport({ matchId: 'ROOM1-g1', players: ['player_host_01', 'player_guest_02'], winnerId: 'player_guest_02' }, room);
  assert.equal(good.matchId, 'ROOM1-g1');
  assert.deepEqual(good.players, [
    { playerId: 'player_host_01', name: '房主' },
    { playerId: 'player_guest_02', name: '访客' },
  ]);
  assert.equal(good.winnerId, 'player_guest_02');

  const bad = (body, code) => assert.throws(
    () => parseLadderReport(body, room),
    (err) => err instanceof RoomError && err.status === 400 && err.code === code,
  );
  bad(null, 'BAD_REQUEST');
  bad({ matchId: 'bad id!', players: ['player_host_01', 'player_guest_02'], winnerId: 'player_host_01' }, 'INVALID_MATCH_ID');
  // matchId must be bound to this room: another room's (or a pre-claimed) id is rejected.
  bad({ matchId: 'OTHER1-g1', players: ['player_host_01', 'player_guest_02'], winnerId: 'player_host_01' }, 'INVALID_MATCH_ID');
  bad({ matchId: 'room1-g1', players: ['player_host_01', 'player_guest_02'], winnerId: 'player_host_01' }, 'INVALID_MATCH_ID');
  bad({ matchId: 'ROOM1-g1', players: 'player_host_01', winnerId: 'player_host_01' }, 'BAD_PLAYERS');
  bad({ matchId: 'ROOM1-g1', players: ['player_host_01'], winnerId: 'player_host_01' }, 'BAD_PLAYERS');
  bad({ matchId: 'ROOM1-g1', players: ['player_host_01', 'player_host_01'], winnerId: 'player_host_01' }, 'BAD_PLAYERS');
  bad({ matchId: 'ROOM1-g1', players: ['player_host_01', 'player_spec_03'], winnerId: 'player_host_01' }, 'PLAYER_NOT_IN_ROOM');
  bad({ matchId: 'ROOM1-g1', players: ['player_host_01', 'player_ghost_99'], winnerId: 'player_host_01' }, 'PLAYER_NOT_IN_ROOM');
  bad({ matchId: 'ROOM1-g1', players: ['player_host_01', 'player_guest_02'], winnerId: 'player_host_01'.replace('01', '99') }, 'BAD_WINNER');
  bad({ matchId: 'ROOM1-g1', players: ['player_host_01', 'player_guest_02'], winnerId: 'player_spec_03' }, 'BAD_WINNER');
});

test('HTTP ladder API: public board/profile, host-only report, validation, idempotency and disabled mode', async (t) => {
  // Pacing window disabled here so the API contract can be exercised without waiting a minute;
  // the default window itself is covered in tests/hardening.test.mjs.
  const { base, close } = await boot({ ladder: { file: '', minMatchMs: 0 } });
  t.after(close);

  let r = await call(base, 'GET', '/api/config');
  assert.equal(r.data.ladderEnabled, true);
  r = await call(base, 'GET', '/api/health');
  assert.equal(r.data.ladderPlayers, 0);
  assert.equal(r.data.ladderMatches, 0);

  // Empty board and unranked profile.
  r = await call(base, 'GET', '/api/ladder');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.players, []);
  assert.equal(r.data.total, 0);
  assert.equal(r.data.totalMatches, 0);
  assert.equal(r.data.rules.winBase, 20);
  assert.equal(r.data.rules.tiers.length, 5);
  assert.match(r.data.rules.text, /失败不扣分/);
  r = await call(base, 'GET', '/api/ladder/player/player_host_01');
  assert.equal(r.status, 200);
  assert.equal(r.data.player.ranked, false);
  assert.equal(r.data.player.rank, null);
  assert.equal(r.data.player.tier.id, 'bronze');
  r = await call(base, 'GET', '/api/ladder/player/bad id!');
  assert.equal(r.status, 404);

  // Room with host + 2 players + 1 spectator; another unrelated room for token mismatch.
  r = await call(base, 'POST', '/api/rooms', { body: { name: '房主', roomName: 'ladder', maxPeers: 4, playerId: 'player_host_01' } });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  const host = { peerId: r.data.peerId, token: r.data.token, playerId: 'player_host_01' };
  const joinA = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: '红', playerId: 'player_guest_02' } });
  const joinB = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: '刚', playerId: 'player_guest_03' } });
  const joinS = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: '观', playerId: 'player_spec_04', spectator: true } });
  assert.equal(joinA.status, 200);
  assert.equal(joinB.status, 200);
  assert.equal(joinS.status, 200);
  const A = { token: joinA.data.token, playerId: 'player_guest_02' };
  const B = { token: joinB.data.token, playerId: 'player_guest_03' };
  const reportPath = `/api/rooms/${roomId}/ladder/report`;
  const matchId = `${roomId}-g-cafe1234`;

  // Auth + host-only gate.
  r = await call(base, 'POST', reportPath, { body: { matchId, players: [host.playerId, A.playerId], winnerId: A.playerId } });
  assert.equal(r.status, 401);
  r = await call(base, 'POST', reportPath, { token: A.token, body: { matchId, players: [host.playerId, A.playerId], winnerId: A.playerId } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'NOT_HOST');

  // A token minted for another room cannot report into this room, and its own room fails roster validation.
  r = await call(base, 'POST', '/api/rooms', { body: { name: '别处', playerId: 'player_other_09' } });
  const otherRoomId = r.data.room.id;
  const otherToken = r.data.token;
  r = await call(base, 'POST', reportPath, { token: otherToken, body: { matchId, players: [host.playerId, A.playerId], winnerId: A.playerId } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'FORBIDDEN');
  r = await call(base, 'POST', `/api/rooms/${otherRoomId}/ladder/report`, { token: otherToken, body: { matchId: `${otherRoomId}-g-1`, players: ['player_other_09'], winnerId: 'player_other_09' } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'BAD_PLAYERS');

  // Body validation against the live roster.
  r = await call(base, 'POST', reportPath, { token: host.token, body: { matchId: 'x', players: [host.playerId, A.playerId], winnerId: A.playerId } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'INVALID_MATCH_ID');
  r = await call(base, 'POST', reportPath, { token: host.token, body: { matchId, players: [host.playerId], winnerId: host.playerId } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'BAD_PLAYERS');
  r = await call(base, 'POST', reportPath, { token: host.token, body: { matchId, players: [host.playerId, 'player_spec_04'], winnerId: host.playerId } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'PLAYER_NOT_IN_ROOM');
  r = await call(base, 'POST', reportPath, { token: host.token, body: { matchId, players: [host.playerId, A.playerId], winnerId: B.playerId } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'BAD_WINNER');

  // Valid report: 3 humans, guest A is champion -> 40 points; B (not even the champion) still gets a games played row.
  r = await call(base, 'POST', reportPath, { token: host.token, body: { matchId, players: [host.playerId, A.playerId, B.playerId], winnerId: A.playerId } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.duplicate, false);
  assert.equal(r.data.matchId, matchId);
  assert.equal(r.data.roomId, roomId);
  assert.equal(r.data.winnerId, A.playerId);
  assert.equal(r.data.winPoints, 40);
  assert.equal(r.data.results.length, 3);
  const winRow = r.data.results.find((x) => x.playerId === A.playerId);
  const hostRow = r.data.results.find((x) => x.playerId === host.playerId);
  assert.equal(winRow.isWinner, true);
  assert.equal(winRow.delta, 40);
  assert.equal(winRow.points, 40);
  assert.equal(winRow.rank, 1);
  assert.equal(winRow.tier.id, 'bronze');
  assert.equal(winRow.name, '红');
  assert.equal(hostRow.isWinner, false);
  assert.equal(hostRow.delta, 0);
  assert.equal(hostRow.games, 1);
  // 0-point ties break by playerId ascending: player_guest_03 (#2) before player_host_01 (#3).
  assert.equal(hostRow.rank, 3);
  assert.equal(r.data.results.find((x) => x.playerId === B.playerId).rank, 2);

  // Duplicate report: idempotent, no double award.
  r = await call(base, 'POST', reportPath, { token: host.token, body: { matchId, players: [host.playerId, A.playerId, B.playerId], winnerId: A.playerId } });
  assert.equal(r.status, 200);
  assert.equal(r.data.duplicate, true);
  assert.equal(r.data.winPoints, 40);
  assert.equal(r.data.results.find((x) => x.playerId === A.playerId).points, 40);
  // Different outcome under the same matchId is a conflict.
  r = await call(base, 'POST', reportPath, { token: host.token, body: { matchId, players: [host.playerId, A.playerId, B.playerId], winnerId: host.playerId } });
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'MATCH_CONFLICT');

  // Public board + profile + health reflect exactly one settled match.
  r = await call(base, 'GET', '/api/ladder');
  assert.equal(r.data.total, 3);
  assert.equal(r.data.totalMatches, 1);
  assert.equal(r.data.players[0].playerId, A.playerId);
  assert.equal(r.data.players[0].points, 40);
  assert.equal(r.data.players[0].tier.id, 'bronze');
  assert.equal(r.data.players[0].rank, 1);
  r = await call(base, 'GET', '/api/ladder?limit=1');
  assert.equal(r.data.players.length, 1);
  assert.equal(r.data.total, 3);
  r = await call(base, 'GET', '/api/ladder?limit=9999');
  assert.equal(r.data.players.length, 3);
  r = await call(base, 'GET', `/api/ladder/player/${A.playerId}`);
  assert.equal(r.data.player.ranked, true);
  assert.equal(r.data.player.name, '红');
  assert.equal(r.data.player.points, 40);
  assert.equal(r.data.player.wins, 1);
  assert.equal(r.data.player.games, 1);
  assert.equal(r.data.player.rank, 1);
  assert.equal(r.data.player.tier.toNext, 60);
  r = await call(base, 'GET', '/api/health');
  assert.equal(r.data.ladderPlayers, 3);
  assert.equal(r.data.ladderMatches, 1);

  // A second match in another room: 2 humans -> 30 points.
  r = await call(base, 'POST', '/api/rooms', { body: { name: '新房间', maxPeers: 4, playerId: 'player_host_01' } });
  const roomB = r.data.room.id;
  const hostB = { token: r.data.token };
  const joinC = await call(base, 'POST', `/api/rooms/${roomB}/join`, { body: { name: '刚', playerId: 'player_guest_03' } });
  r = await call(base, 'POST', `/api/rooms/${roomB}/ladder/report`, { token: hostB.token, body: { matchId: `${roomB}-g-1`, players: ['player_host_01', 'player_guest_03'], winnerId: 'player_guest_03' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.winPoints, 30);
  assert.equal(r.data.duplicate, false);
  r = await call(base, 'GET', '/api/ladder');
  assert.equal(r.data.totalMatches, 2);
  assert.deepEqual(r.data.players.slice(0, 2).map((p) => [p.playerId, p.points]), [[A.playerId, 40], [B.playerId, 30]]);

  // Disabled ladder: config flag, 503 on all ladder endpoints, no writes.
  const off = await boot({ ladder: { enabled: false, file: '' } });
  t.after(off.close);
  r = await call(off.base, 'GET', '/api/config');
  assert.equal(r.data.ladderEnabled, false);
  r = await call(off.base, 'GET', '/api/ladder');
  assert.equal(r.status, 503);
  assert.equal(r.data.error.code, 'LADDER_DISABLED');
  r = await call(off.base, 'GET', '/api/ladder/player/player_host_01');
  assert.equal(r.status, 503);
  r = await call(off.base, 'POST', '/api/rooms', { body: { name: 'H', playerId: 'player_host_01' } });
  const offRoom = r.data.room.id;
  const offToken = r.data.token;
  await call(off.base, 'POST', `/api/rooms/${offRoom}/join`, { body: { name: 'A', playerId: 'player_guest_02' } });
  r = await call(off.base, 'POST', `/api/rooms/${offRoom}/ladder/report`, { token: offToken, body: { matchId: `${offRoom}-g-1`, players: ['player_host_01', 'player_guest_02'], winnerId: 'player_guest_02' } });
  assert.equal(r.status, 503);
  assert.equal(r.data.error.code, 'LADDER_DISABLED');
});

test('ladder UI wiring: home leaderboard, host report on finish, guest broadcast, winner-overlay result block', () => {
  const api = read('public/js/net/api.js');
  assert.match(api, /getLadder\(limit\)/);
  assert.match(api, /getLadderPlayer\(playerId\)/);
  assert.match(api, /reportLadderResult\(roomId, body\)/);
  assert.match(api, /\/api\/rooms\/' \+ encodeURIComponent\(roomId\) \+ '\/ladder\/report'/);

  const home = read('public/js/ui/home.js');
  assert.match(home, /loadLadder\(app, ladderBox\)/);
  assert.match(home, /app\.api\.getLadder\(20\)/);
  assert.match(home, /app\.api\.getLadderPlayer\(app\.me\.playerId\)/);
  assert.match(home, /describeLadderRules\(\)/);
  assert.match(home, /app\.caps\.ladderEnabled === false/);

  const main = read('public/js/main.js');
  assert.match(main, /_maybeReportLadder\(\)/);
  assert.match(main, /st\.phase !== 'finished' \|\| !st\.winnerId/);
  assert.match(main, /if \(p\.isBot\) continue;/);
  assert.match(main, /this\.api\.reportLadderResult\(l\.roomId, \{ matchId: rep\.matchId, players: humans, winnerId \}\)/);
  assert.match(main, /k: 'ladderResult'/);
  assert.match(main, /data\.k === 'ladderResult'/);
  assert.match(main, /this\.caps\.ladderEnabled === false/);
  assert.match(main, /st\.gameId/);

  const party = read('public/js/ui/party.js');
  assert.match(party, /function ladderResultBlock\(app, st, mode\)/);
  assert.match(party, /ladderResultBlock\(app, st, s\.mode\)/);
  assert.match(party, /app\.ladderResult/);
  assert.match(party, /🏅 天梯积分/);
});