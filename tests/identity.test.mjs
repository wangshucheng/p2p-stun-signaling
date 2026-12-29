import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, deepMerge, applyEnv, validateConfig, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { IdentityStore } from '../src/server/identity.js';
import { RoomError } from '../src/server/rooms.js';
import { freshIsolatedStorageConfig } from '../scripts/lib/isolated-server-storage.mjs';
import {
  IDENTITY_NAME_MAX,
  buildIdentityCode,
  formatDisplayName,
  normalizeIdentityName,
  parseIdentityCode,
} from '../src/shared/identity.js';

const SECRET = 'test-secret-abcdefghijklmnop';
const read = (rel) => fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');

async function boot(overrides = {}) {
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, freshIsolatedStorageConfig('p2p-identity-'));
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: false },
    log: { level: 'silent' },
    // Memory-only stores by default so tests never touch data/*.json in the repo.
    ladder: { file: '' },
    identity: { file: '' },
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

async function newIdentity(base, name) {
  const r = await call(base, 'POST', '/api/identity', { body: { name } });
  assert.equal(r.status, 201);
  return {
    playerId: r.data.identity.playerId,
    secret: r.data.playerSecret,
    discriminator: r.data.identity.discriminator,
    displayName: r.data.identity.displayName,
    code: r.data.identityCode,
  };
}

test('identity helpers: Hearthstone-style #tag, nickname sanitizing and portable identity code', () => {
  assert.equal(normalizeIdentityName('  小明#1234  '), '小明1234', 'user-supplied # digits are stripped');
  assert.equal(normalizeIdentityName('a<b>c\u0000\n'), 'abc');
  assert.equal(normalizeIdentityName('x'.repeat(60)).length, IDENTITY_NAME_MAX);
  assert.equal(normalizeIdentityName(null), '');

  assert.equal(formatDisplayName('小明', '4821'), '小明#4821');
  assert.equal(formatDisplayName('小明', ''), '小明');
  assert.equal(formatDisplayName('小明', '12'), '小明');
  assert.equal(formatDisplayName('小明', 4821), '小明', 'discriminator must be a 4-digit string');

  assert.equal(buildIdentityCode({ playerId: 'u-abc123', secret: 's'.repeat(43) }), `p2p1.u-abc123.${'s'.repeat(43)}`);
  assert.deepEqual(parseIdentityCode(` p2p1.u-abc123.${'s'.repeat(43)} `), { playerId: 'u-abc123', secret: 's'.repeat(43) });
  assert.equal(parseIdentityCode('p2p2.u-abc123.' + 's'.repeat(43)), null);
  assert.equal(parseIdentityCode('garbage'), null);
  assert.equal(parseIdentityCode(null), null);
  assert.throws(() => buildIdentityCode({ playerId: 'bad id!', secret: 's'.repeat(43) }), /invalid playerId/);
  assert.throws(() => buildIdentityCode({ playerId: 'u-abc123', secret: 'short' }), /invalid secret/);

  const base = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  assert.equal(base.identity.file, 'data/identities.json');
  assert.equal(base.identity.maxIdentities, 100000);
  const envCfg = applyEnv(base, { P2P_IDENTITY_FILE: '/tmp/ids.json' });
  assert.equal(envCfg.identity.file, '/tmp/ids.json');
  const bad = structuredClone(base);
  bad.identity.maxIdentities = 0;
  assert.throws(() => validateConfig(bad), /identity\.maxIdentities/);
  const missing = structuredClone(base);
  delete missing.identity;
  assert.throws(() => validateConfig(missing), /identity section missing/);
});

test('IdentityStore: server-generated ids/secrets, duplicate nicknames get unique #tags, rename, persistence and caps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-identity-'));
  try {
    const file = path.join(dir, 'nested', 'identities.json');
    let nowMs = 1_700_000_000_000;
    const store = new IdentityStore({ file, now: () => nowMs });
    assert.equal(store.size, 0);

    // Duplicate nicknames are allowed: each identity gets its own server-assigned 4-digit tag.
    const made = [];
    for (let i = 0; i < 25; i += 1) made.push(store.create({ name: '重名' }));
    const tags = new Set(made.map((m) => m.identity.discriminator));
    assert.equal(tags.size, 25, 'discriminators are unique per nickname');
    for (const m of made) {
      assert.match(m.identity.playerId, /^u-[a-f0-9]{18}$/);
      assert.match(m.identity.discriminator, /^\d{4}$/);
      assert.equal(m.identity.name, '重名');
      assert.equal(m.identity.displayName, `重名#${m.identity.discriminator}`);
      assert.match(m.playerSecret, /^[A-Za-z0-9_-]{32,64}$/);
    }
    assert.equal(store.size, 25);

    // Authenticate with the one-time secret; wrong/short/unknown credentials are rejected.
    const rec = store.authenticate(made[0].identity.playerId, made[0].playerSecret);
    assert.equal(rec.playerId, made[0].identity.playerId);
    assert.equal(store.authenticate(made[0].identity.playerId, made[1].playerSecret), null);
    assert.equal(store.authenticate(made[0].identity.playerId, ''), null);
    assert.equal(store.authenticate('u-unknown', made[0].playerSecret), null);
    assert.equal(store.authenticate(made[0].identity.playerId, 'short'), null);

    // Persistence is coalesced off the request path: 25 creates collapse into very few snapshot
    // writes, and nothing is on disk until the scheduled writer runs (flush() awaits it).
    assert.equal(fs.existsSync(file), false, 'persist is async, not a blocking write per create');
    await store.flush();
    assert.ok(store.persistWrites >= 1 && store.persistWrites < 25, `snapshot writes coalesced (${store.persistWrites})`);

    // Secret is returned once and never stored in clear text; only its sha256 hash is persisted.
    const rawText = fs.readFileSync(file, 'utf8');
    assert.ok(!rawText.includes(made[0].playerSecret), 'plaintext secret is not persisted');
    const raw = JSON.parse(rawText);
    assert.equal(raw.version, 1);
    assert.equal(raw.identities.length, 25);
    assert.match(raw.identities[0].secretHash, /^[a-f0-9]{64}$/);
    assert.equal(raw.identities[0].secret, undefined);

    // Rename: same nickname (case-insensitive) keeps the tag; a different nickname allocates a new one.
    const alice = store.create({ name: 'Alice' });
    const bob1 = store.create({ name: 'Bob' });
    const bob2 = store.create({ name: 'Bob' });
    nowMs += 1000;
    let renamed = store.setName(alice.identity.playerId, 'alice');
    assert.equal(renamed.discriminator, alice.identity.discriminator, 'same normalized nickname keeps its #tag');
    assert.equal(renamed.name, 'alice');
    renamed = store.setName(alice.identity.playerId, 'Bob');
    assert.equal(renamed.name, 'Bob');
    assert.notEqual(renamed.discriminator, bob1.identity.discriminator);
    assert.notEqual(renamed.discriminator, bob2.identity.discriminator);
    assert.equal(store.setName('u-does-not-exist', 'X'), null);

    // Legacy claim: a preferred unused playerId is honored once, reused/registered ids fall back to a fresh id.
    const claimed = store.create({ name: '旧玩家', playerId: 'legacy_player_01' });
    assert.equal(claimed.identity.playerId, 'legacy_player_01');
    const reclaimed = store.create({ name: '旧玩家', playerId: 'legacy_player_01' });
    assert.notEqual(reclaimed.identity.playerId, 'legacy_player_01');

    // Persistence: a fresh store reloads identities and secrets still verify; tags remain stable.
    await store.flush();
    const reloaded = new IdentityStore({ file });
    assert.equal(reloaded.size, store.size);
    const after = reloaded.authenticate(made[0].identity.playerId, made[0].playerSecret);
    assert.ok(after);
    assert.equal(after.discriminator, made[0].identity.discriminator);
    assert.equal(reloaded.view(after).displayName, made[0].identity.displayName);
    assert.equal(reloaded.authenticate(alice.identity.playerId, alice.playerSecret).name, 'Bob');

    // Capacity cap.
    const tiny = new IdentityStore({ file: '', maxIdentities: 2 });
    tiny.create({ name: 'A' });
    tiny.create({ name: 'A' });
    assert.throws(() => tiny.create({ name: 'A' }), (e) => e instanceof RoomError && e.status === 503 && e.code === 'IDENTITY_LIMIT');

    // Corrupt or foreign-format files never crash startup: warn and start empty.
    const warnLog = { warns: [], info() {}, debug() {}, warn(m) { this.warns.push(m); }, error() {} };
    await reloaded.flush();
    fs.writeFileSync(file, '{not json', 'utf8');
    const broken = new IdentityStore({ file, logger: warnLog });
    assert.equal(broken.size, 0);
    assert.ok(warnLog.warns.some((m) => m.includes('identity store')));
    fs.writeFileSync(file, JSON.stringify({ version: 99, identities: [] }), 'utf8');
    assert.equal(new IdentityStore({ file }).size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP identity API: duplicate nicknames get #tags, device switch via identity code, authenticated rename', async (t) => {
  const { base, close } = await boot();
  t.after(close);

  let r = await call(base, 'GET', '/api/config');
  assert.equal(r.data.identityNameMax, IDENTITY_NAME_MAX);

  // Same nickname twice -> different identities and different #tags; discriminator is server-assigned.
  const a = await newIdentity(base, '小明');
  const b = await newIdentity(base, '小明');
  assert.notEqual(a.playerId, b.playerId);
  assert.notEqual(a.discriminator, b.discriminator);
  assert.equal(a.displayName, `小明#${a.discriminator}`);
  assert.equal(b.displayName, `小明#${b.discriminator}`);
  assert.match(a.code, /^p2p1\./);
  assert.deepEqual(parseIdentityCode(a.code), { playerId: a.playerId, secret: a.secret });

  // Device switch: the identity code restores the same identity (name + #tag + playerId) elsewhere.
  r = await call(base, 'POST', '/api/identity/login', { body: { code: a.code } });
  assert.equal(r.status, 200);
  assert.equal(r.data.identity.playerId, a.playerId);
  assert.equal(r.data.identity.displayName, a.displayName);
  assert.equal(r.data.identity.discriminator, a.discriminator);
  r = await call(base, 'POST', '/api/identity/login', { body: { code: `p2p1.${a.playerId}.${b.secret}` } });
  assert.equal(r.status, 401);
  assert.equal(r.data.error.code, 'IDENTITY_INVALID');
  r = await call(base, 'POST', '/api/identity/login', { body: { code: 'not-a-code' } });
  assert.equal(r.status, 401);

  // Rename: wrong secret rejected; same nickname keeps the #tag; a new nickname gets a new #tag.
  r = await call(base, 'PATCH', '/api/identity', { body: { playerId: a.playerId, playerSecret: b.secret, name: '小红' } });
  assert.equal(r.status, 401);
  assert.equal(r.data.error.code, 'IDENTITY_MISMATCH');
  r = await call(base, 'PATCH', '/api/identity', { body: { playerId: a.playerId, playerSecret: a.secret, name: '小明' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.identity.discriminator, a.discriminator, 'same nickname keeps its discriminator');
  r = await call(base, 'PATCH', '/api/identity', { body: { playerId: a.playerId, playerSecret: a.secret, name: '小红' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.identity.name, '小红');
  assert.match(r.data.identity.discriminator, /^\d{4}$/);
  assert.equal(r.data.identity.displayName, `小红#${r.data.identity.discriminator}`);
  const aRenamed = r.data.identity;
  r = await call(base, 'PATCH', '/api/identity', { body: { playerId: a.playerId, playerSecret: a.secret, name: '小红' } });
  assert.equal(r.data.identity.discriminator, aRenamed.discriminator, 'renaming to the same nickname is stable');
  r = await call(base, 'PATCH', '/api/identity', { body: { playerId: a.playerId, playerSecret: a.secret, name: '###' } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'INVALID_NAME');
  r = await call(base, 'PATCH', '/api/identity', { body: { playerId: a.playerId, playerSecret: a.secret } });
  assert.equal(r.status, 200);
  assert.equal(r.data.identity.displayName, aRenamed.displayName);

  // The identity code still works after rename (the credential did not change).
  r = await call(base, 'POST', '/api/identity/login', { body: { code: a.code } });
  assert.equal(r.status, 200);
  assert.equal(r.data.identity.displayName, aRenamed.displayName);
});

test('anti-impersonation: registered playerId needs its secret; rooms seat the server-issued 昵称#数字; legacy ids still work', async (t) => {
  const { base, close } = await boot();
  t.after(close);

  const victim = await newIdentity(base, '受害者');
  const attacker = await newIdentity(base, '路人');
  const friend = await newIdentity(base, '朋友');

  // Copying the public playerId is not enough: no secret / wrong secret -> 401 IDENTITY_MISMATCH.
  let r = await call(base, 'POST', '/api/rooms', { body: { name: '受害者', playerId: victim.playerId, roomName: '冒用' } });
  assert.equal(r.status, 401);
  assert.equal(r.data.error.code, 'IDENTITY_MISMATCH');
  r = await call(base, 'POST', '/api/rooms', { body: { name: '受害者', playerId: victim.playerId, playerSecret: attacker.secret, roomName: '冒用' } });
  assert.equal(r.status, 401);
  assert.equal(r.data.error.code, 'IDENTITY_MISMATCH');

  // The real owner (secret included) is seated with the authoritative tagged name, ignoring a spoofed body.name.
  r = await call(base, 'POST', '/api/rooms', {
    body: { name: '冒名昵称', playerId: victim.playerId, playerSecret: victim.secret, roomName: '真实房间', maxPeers: 4 },
  });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  const hostToken = r.data.token;
  assert.equal(r.data.room.name, '真实房间');
  assert.equal(r.data.peers[0].name, victim.displayName);
  assert.equal(r.data.peers[0].playerId, victim.playerId);

  // A guest cannot join with the victim's playerId either (with or without a secret).
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'X', playerId: victim.playerId } });
  assert.equal(r.status, 401);
  assert.equal(r.data.error.code, 'IDENTITY_MISMATCH');
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'X', playerId: victim.playerId, playerSecret: friend.secret } });
  assert.equal(r.status, 401);

  // Two different people with the same nickname sit side by side, distinguished by their #tags.
  const twin1 = await newIdentity(base, '重名');
  const twin2 = await newIdentity(base, '重名');
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: '重名', playerId: friend.playerId, playerSecret: friend.secret } });
  assert.equal(r.status, 200);
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: '重名', playerId: twin1.playerId, playerSecret: twin1.secret } });
  assert.equal(r.status, 200);
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: '重名', playerId: twin2.playerId, playerSecret: twin2.secret } });
  assert.equal(r.status, 200);
  const names = r.data.peers.map((p) => p.name);
  assert.ok(names.includes(twin1.displayName));
  assert.ok(names.includes(twin2.displayName));
  assert.notEqual(twin1.displayName, twin2.displayName);

  // Cross-device: the same identity+secret may join from "another device" (separate room/connection).
  r = await call(base, 'POST', '/api/rooms', { body: { name: 'ignored', playerId: victim.playerId, playerSecret: victim.secret, roomName: '设备二' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.peers[0].name, victim.displayName);
  // Its token still authenticates normally.
  r = await call(base, 'GET', '/api/session', { token: hostToken });
  assert.equal(r.status, 200);
  assert.equal(r.data.peers[0].name, victim.displayName);

  // Backward compatibility: an unregistered legacy playerId without a secret is seated untagged.
  r = await call(base, 'POST', '/api/rooms', { body: { name: '旧客户端', playerId: 'legacy_peer_01', roomName: '旧房' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.peers[0].name, '旧客户端');
  assert.equal(r.data.peers[0].playerId, 'legacy_peer_01');

  // Legacy claim via /api/identity keeps an unregistered local id (so old local users keep their id).
  r = await call(base, 'POST', '/api/identity', { body: { name: '老朋友', claimPlayerId: 'legacy_local_99' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.identity.playerId, 'legacy_local_99');
  // But a claimed/registered id can no longer be claimed by someone else.
  r = await call(base, 'POST', '/api/identity', { body: { name: '骗子', claimPlayerId: 'legacy_local_99' } });
  assert.equal(r.status, 201);
  assert.notEqual(r.data.identity.playerId, 'legacy_local_99');
});

test('ladder + identity: settled matches store 昵称#数字 display names and rename keeps the leaderboard in sync', async (t) => {
  const { base, close } = await boot({ ladder: { minMatchMs: 0 } });
  t.after(close);

  const same1 = await newIdentity(base, '同名');
  const same2 = await newIdentity(base, '同名');
  let r = await call(base, 'POST', '/api/rooms', {
    body: { name: 'x', playerId: same1.playerId, playerSecret: same1.secret, roomName: '天梯同名', maxPeers: 4 },
  });
  assert.equal(r.status, 201);
  const roomId = r.data.room.id;
  const hostToken = r.data.token;
  r = await call(base, 'POST', `/api/rooms/${roomId}/join`, { body: { name: 'x', playerId: same2.playerId, playerSecret: same2.secret } });
  assert.equal(r.status, 200);

  const matchId = `${roomId}-g-tag0001`;
  r = await call(base, 'POST', `/api/rooms/${roomId}/ladder/report`, {
    token: hostToken,
    body: { matchId, players: [same1.playerId, same2.playerId], winnerId: same2.playerId },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.winPoints, 30);
  const row1 = r.data.results.find((x) => x.playerId === same1.playerId);
  const row2 = r.data.results.find((x) => x.playerId === same2.playerId);
  assert.equal(row1.name, same1.displayName);
  assert.equal(row2.name, same2.displayName);
  assert.notEqual(row1.name, row2.name);

  // Leaderboard and profile expose the tagged names (duplicate nicknames stay distinguishable).
  r = await call(base, 'GET', '/api/ladder');
  assert.equal(r.data.players[0].playerId, same2.playerId);
  assert.equal(r.data.players[0].name, same2.displayName);
  assert.equal(r.data.players[1].name, same1.displayName);
  r = await call(base, 'GET', `/api/ladder/player/${same2.playerId}`);
  assert.equal(r.data.player.name, same2.displayName);
  assert.equal(r.data.player.points, 30);

  // Renaming the ranked winner updates the stored ladder display name to the new 昵称#新数字.
  r = await call(base, 'PATCH', '/api/identity', { body: { playerId: same2.playerId, playerSecret: same2.secret, name: '改名赢家' } });
  assert.equal(r.status, 200);
  const renamed = r.data.identity;
  assert.notEqual(renamed.discriminator, same2.discriminator);
  r = await call(base, 'GET', '/api/ladder');
  assert.equal(r.data.players[0].name, renamed.displayName);
  r = await call(base, 'GET', `/api/ladder/player/${same2.playerId}`);
  assert.equal(r.data.player.name, renamed.displayName);
});

test('identity UI wiring: api client, boot/ensure/import, home #tag + copy/switch-device controls and room credentials', () => {
  const api = read('public/js/net/api.js');
  assert.match(api, /createIdentity\(body\)/);
  assert.match(api, /loginIdentity\(body\)/);
  assert.match(api, /updateIdentity\(body\)/);
  assert.match(api, /\/api\/identity\/login/);
  assert.match(api, /'\/api\/identity'/);

  const main = read('public/js/main.js');
  assert.match(main, /pummel-p2p\.identity/);
  assert.match(main, /ensureIdentity\(\)/);
  assert.match(main, /_createIdentity\(\)/);
  assert.match(main, /importIdentity\(code\)/);
  assert.match(main, /identityCode\(\)/);
  assert.match(main, /parseIdentityCode/);
  assert.match(main, /buildIdentityCode/);
  assert.match(main, /formatDisplayName/);
  assert.match(main, /await this\.ensureIdentity\(\)/);

  const home = read('public/js/ui/home.js');
  assert.match(home, /identity-tag/);
  assert.match(home, /btn-copy-identity/);
  assert.match(home, /btn-switch-device/);
  assert.match(home, /btn-import-identity/);
  assert.match(home, /app\.identityCode\(\)/);
  assert.match(home, /await app\.importIdentity\(code\)/);
  assert.match(home, /app\.joinRoom\(code,/);
  assert.match(home, /app\.createRoom\(/);
  assert.match(main, /_withIdentity\(/);
  assert.match(main, /IDENTITY_MISMATCH/);
  assert.match(main, /playerSecret: me\.secret/);
  assert.match(home, /昵称可以重复/);
  assert.match(home, /#四位数字/);

  const server = read('src/server/http-app.js');
  assert.match(server, /resolvePeerIdentity/);
  assert.match(server, /IDENTITY_MISMATCH/);
  assert.match(server, /IDENTITY_INVALID/);
  assert.match(server, /\/api\/identity\/login/);
  assert.match(server, /handleIdentityCreate/);
  assert.match(server, /handleIdentityUpdate/);
});