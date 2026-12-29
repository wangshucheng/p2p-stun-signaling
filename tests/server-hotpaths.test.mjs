// P1-1: hot-path indexes/caches — Identity discriminator O(1), Ladder sorted/rank cache, Room active playerId index.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { IdentityStore } from '../src/server/identity.js';
import { LadderStore } from '../src/server/ladder.js';
import { RoomManager } from '../src/server/rooms.js';
import { identityNameKey } from '../src/shared/identity.js';

function medianMs(fn, runs = 30) {
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn(i);
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

test('IdentityStore name index: 30k identities load + O(1) discriminator allocation, rename updates index', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-identity-hot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'identities.json');
  const identities = [];
  const NAMES = 3000;
  const PER_NAME = 10;
  for (let i = 0; i < NAMES * PER_NAME; i += 1) {
    identities.push({
      playerId: `u-${i.toString(16).padStart(18, '0')}`,
      name: `玩家${i % NAMES}`,
      discriminator: String(1000 + Math.floor(i / NAMES)),
      secretHash: 'a'.repeat(64),
      createdAt: 1,
      updatedAt: 1,
    });
  }
  fs.writeFileSync(file, JSON.stringify({ version: 1, savedAt: 1, identities }));
  const store = new IdentityStore({ file, now: () => 1000 });
  assert.equal(store.size, identities.length);
  assert.equal(store._usedDiscriminators(identityNameKey('玩家5')).size, PER_NAME);

  const used = new Set();
  const ms = medianMs(() => {
    const res = store.create({ name: '玩家7' });
    used.add(res.identity.discriminator);
  }, 20);
  assert.equal(used.size, 20, 'allocated discriminators are unique');
  assert.ok(ms < 5, `identity create should be O(1) (median ${ms.toFixed(3)}ms, old full-scan ~13ms at 30k)`);

  // Rename moves the discriminator between nickname buckets without collisions.
  const created = store.create({ name: '甲' });
  const pid = created.identity.playerId;
  const oldDisc = created.identity.discriminator;
  assert.equal(store._usedDiscriminators(identityNameKey('甲')).has(oldDisc), true);
  store.setName(pid, '乙');
  assert.equal(store._usedDiscriminators(identityNameKey('甲')).has(oldDisc), false, 'old bucket cleaned');
  const newDisc = store.get(pid).discriminator;
  assert.equal(store._usedDiscriminators(identityNameKey('乙')).has(newDisc), true, 'new bucket indexed');
  assert.equal(identityNameKey(store.get(pid).name), identityNameKey('乙'));

  // Creating many identities with the same nickname never reuses a discriminator.
  const same = new Set();
  for (let i = 0; i < 200; i += 1) same.add(store.create({ name: '热门昵称' }).identity.discriminator);
  assert.equal(same.size, 200);

  await store.flush();
  const reloaded = new IdentityStore({ file, now: () => 1000 });
  assert.equal(reloaded.size, store.size);
  assert.equal(reloaded._usedDiscriminators(identityNameKey('热门昵称')).size, 200);
  assert.equal(reloaded._usedDiscriminators(identityNameKey('乙')).has(newDisc), true);
  reloaded._persist();
  await reloaded.flush();
});

test('LadderStore caches sorted order and ranks, invalidating on recordMatch and rename', () => {
  const ladder = new LadderStore({ file: '', now: () => 1_700_000_000_000 });
  for (let i = 0; i < 5000; i += 1) {
    ladder.players.set(`p-${String(i).padStart(5, '0')}`, {
      playerId: `p-${String(i).padStart(5, '0')}`,
      name: `Player${i}`,
      points: i, wins: 0, games: 0, streak: 0, bestStreak: 0,
      dayKey: '', dayPoints: 0, createdAt: 1, updatedAt: 1,
    });
  }
  // Warm the cache.
  const first = ladder.profile('p-00010');
  assert.equal(first.rank, 4990);
  const ms = medianMs(() => ladder.profile('p-00010'), 200);
  assert.ok(ms < 1, `cached profile should be O(1) (median ${ms.toFixed(4)}ms, old full sort ~0.9ms at 5000)`);
  const lb1 = ladder.leaderboard(3);
  assert.deepEqual(lb1.players.map((p) => p.rank), [1, 2, 3]);
  assert.equal(lb1.players[0].playerId, 'p-04999');

  // New players get a computed rank right after recordMatch (cache invalidated).
  const before = ladder.profile('newbie');
  assert.equal(before.ranked, false);
  const rec = ladder.recordMatch({
    matchId: 'room-x-game-1',
    players: [{ playerId: 'newbie', name: 'Newbie' }, { playerId: 'p-04999', name: 'Top' }],
    winnerId: 'newbie',
  });
  const after = ladder.profile('newbie');
  assert.equal(after.ranked, true);
  assert.equal(after.rank, rec.results.find((r) => r.playerId === 'newbie').rank);
  assert.equal(ladder.leaderboard(10).players.length, 10);

  // Rename changes the cached sorted entry's display name.
  ladder.rename('p-04999', 'RenamedTop');
  assert.equal(ladder.profile('p-04999').name, 'RenamedTop');
  assert.equal(ladder.leaderboard(2).players[0].name, 'RenamedTop');
});

test('RoomManager tracks active playerIds incrementally (O(1) index)', () => {
  const cfg = {
    rateLimit: { enabled: false },
    limits: {
      maxRooms: 20, maxRoomsPerIp: 0, anonymousRoomQuota: 0,
      defaultMaxPeers: 8, maxPeersPerRoom: 8, maxSpectatorsPerRoom: 4,
      maxHistory: 100, maxHistoryBytes: 200000, maxWaitMs: 1000,
      peerStaleMs: 45000, sweepIntervalMs: 15000, roomIdleMs: 900000,
      nameMaxLen: 24, roomNameMaxLen: 32, banMs: 600000, banByIp: false,
    },
  };
  const rooms = new RoomManager(cfg, { now: () => 1000 });
  const { room } = rooms.createRoom({ name: 'host', roomName: 'r', hostName: 'Host', playerId: 'player-a', ip: '1.1.1.1' });
  assert.equal(rooms.isPlayerIdActive('player-a'), true);
  const joined = rooms.joinRoom(room.id, { name: 'guest', playerId: 'player-b', ip: '2.2.2.2' });
  assert.equal(rooms.isPlayerIdActive('player-b'), true);
  rooms.leave(room.id, joined.peer.peerId);
  assert.equal(rooms.isPlayerIdActive('player-b'), false);
  assert.equal(rooms.isPlayerIdActive('player-a'), true);
  rooms.leave(room.id, room.hostPeerId);
  assert.equal(rooms.isPlayerIdActive('player-a'), false);
  assert.equal(rooms.rooms.size, 0);
  assert.equal(rooms.playerIdCounts.size, 0);

  // Two peers sharing a playerId keep the index non-zero until both leave.
  const { room: r2 } = rooms.createRoom({ name: 'host', roomName: 'r2', hostName: 'Host', playerId: 'shared-id', ip: '1.1.1.1' });
  const g = rooms.joinRoom(r2.id, { name: 'guest', playerId: 'shared-id', ip: '2.2.2.2' });
  assert.equal(rooms.playerIdCounts.get('shared-id'), 2);
  rooms.leave(r2.id, g.peer.peerId);
  assert.equal(rooms.isPlayerIdActive('shared-id'), true);
  rooms.leave(r2.id, r2.hostPeerId);
  assert.equal(rooms.isPlayerIdActive('shared-id'), false);
  assert.equal(rooms.playerIdCounts.size, 0);
});