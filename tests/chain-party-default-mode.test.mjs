import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { makeTmpDir } from './chain-bank-helpers.mjs';
import { PartyMesh } from '../public/js/net/mesh.js';

// Resolve browser root-absolute `/shared/...` imports when loading public modules in Node.
const SRC_SHARED = path.join(PROJECT_ROOT, 'src', 'shared') + path.sep;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('/shared/')) {
      return nextResolve(pathToFileURL(SRC_SHARED + specifier.slice('/shared/'.length)).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const SECRET = 'test-secret-chain-party-default-0123456789';

async function boot(t) {
  const dir = makeTmpDir(t, 'p2p-chain-party-default-');
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: true },
    log: { level: 'silent' },
    identity: { file: path.join(dir, 'identity.json') },
    ladder: { file: path.join(dir, 'ladder.json'), minMatchMs: 0 },
    chainBank: { enabled: true, walFile: path.join(dir, 'chain-bank.wal.jsonl'), treasuryKeyFile: path.join(dir, 'treasury.json') },
  });
  const app = createApp(cfg, { logger: silentLogger });
  const addr = await listen(app);
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(async () => { await app.close(); });
  return { app, base };
}

async function call(base, method, pathname, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + pathname, { method, headers, body: payload });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

async function newIdentity(base, name) {
  const r = await call(base, 'POST', '/api/identity', { body: { name } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return { playerId: r.data.identity.playerId, playerSecret: r.data.playerSecret, name };
}

test('room poll delivers a lightweight chain-bank lifecycle notice to waiting peers', async (t) => {
  const { app, base } = await boot(t);
  const h1 = await newIdentity(base, '甲');
  const h2 = await newIdentity(base, '乙');
  const cr = await call(base, 'POST', '/api/rooms', {
    body: { name: h1.name, playerId: h1.playerId, playerSecret: h1.playerSecret, roomName: '链默认模式测试房' },
  });
  assert.equal(cr.status, 201, JSON.stringify(cr.data));
  const roomId = cr.data.room.id;
  const jr = await call(base, 'POST', `/api/rooms/${roomId}/join`, {
    body: { name: h2.name, playerId: h2.playerId, playerSecret: h2.playerSecret },
  });
  assert.equal(jr.status, 200, JSON.stringify(jr.data));
  const guestToken = jr.data.token;
  const room = app.rooms.getRoom(roomId);
  assert.ok(room, 'room exists');
  const since = room.seq;
  const payload = { subtype: 'prepare', sessionIdHex: 'a'.repeat(32), status: 'pending' };
  app.rooms.addMessage(room, null, null, 'chain-bank', payload);
  assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') < 1024, 'notice payload stays under 1 KiB');
  const poll = await call(base, 'GET', `/api/poll?since=${since}&wait=0`, { token: guestToken });
  assert.equal(poll.status, 200, JSON.stringify(poll.data));
  const msgs = (poll.data && poll.data.messages) || [];
  const hit = msgs.find((m) => m.type === 'chain-bank');
  assert.ok(hit, 'poll returns the chain-bank room message');
  assert.equal(hit.from, null);
  assert.equal(hit.to, null);
  assert.deepEqual(hit.data, payload);
});

test('PartyMesh dispatches chain-bank room messages as a dedicated event (and ignores unknown types)', () => {
  const mesh = Object.create(PartyMesh.prototype);
  mesh.listeners = new Set();
  mesh.hostPeerId = 'h1';
  const events = [];
  const seenBySubscribe = [];
  mesh.onEvent = (type, payload) => events.push({ type, payload });
  const unsub = mesh.subscribe((type, payload) => seenBySubscribe.push({ type, payload }));
  const payload = { subtype: 'settled', sessionIdHex: 'b'.repeat(32), balance: '123' };
  mesh._dispatch({ type: 'chain-bank', from: null, to: null, data: payload });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'chain-bank');
  assert.deepEqual(events[0].payload, payload);
  assert.equal(seenBySubscribe.length, 1);
  assert.equal(seenBySubscribe[0].type, 'chain-bank');
  assert.deepEqual(seenBySubscribe[0].payload, payload);
  // An unrelated/unknown room message must not be surfaced as chain-bank.
  mesh._dispatch({ type: 'unrelated-room-event', from: null, to: null, data: { x: 1 } });
  assert.equal(events.length, 1);
  unsub();
});

test('formatChainNativeHud renders local, online, preparing and settled HUD lines', async () => {
  const party = await import('../public/js/ui/party.js');
  assert.equal(typeof party.formatChainNativeHud, 'function');
  assert.equal(
    party.formatChainNativeHud({ phaseLabel: 'playing', confirmedEpoch: 3, totalMiners: 4 }, 'local'),
    '本地链 BFT · epoch 3 · 4 本地矿工（同机）',
  );
  const online = party.formatChainNativeHud({ phaseLabel: 'playing', confirmedEpoch: 7, independentMiners: 3, fallbackMiners: 1, playerPool: '120' }, 'guest');
  assert.match(online, /^链原生 · epoch 7 · 独立矿工 3\/4（补位 1） · 奖池 120 积分$/);
  const noFallback = party.formatChainNativeHud({ phaseLabel: 'playing', confirmedEpoch: 0, independentMiners: 4, fallbackMiners: 0, playerPool: 0 }, 'host');
  assert.match(noFallback, /独立矿工 4\/4 · 奖池 0 积分$/);
  assert.equal(party.formatChainNativeHud({ phaseLabel: 'preparing' }, 'guest'), '链对局准备中（等待签名与激活）…');
  const settled = party.formatChainNativeHud({ phaseLabel: 'done', confirmedEpoch: 9, independentMiners: 2, fallbackMiners: 2, playerPool: '40', bankSettled: true }, 'host');
  assert.match(settled, /积分奖池已结算$/);
});

test('default-mode integration source contracts: mesh/main/lobby/home/party/styles stay wired', () => {
  const read = (rel) => fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
  const main = read('public/js/main.js');
  const lobby = read('public/js/ui/lobby.js');
  const home = read('public/js/ui/home.js');
  const party = read('public/js/ui/party.js');
  const mesh = read('public/js/net/mesh.js');
  const styles = read('public/styles.css');

  // mesh: dedicated chain-bank switch case
  assert.match(mesh, /case 'chain-bank':/);
  assert.match(mesh, /this\._emit\('chain-bank', data \|\| \{\}\)/);

  // main: notice pipeline + guards
  assert.match(main, /if \(type === 'chain-bank'\) \{\s*this\._handleChainBankNotice\(payload\);/);
  assert.match(main, /_handleChainBankNotice\(data\)/);
  assert.match(main, /_processChainBankNotice\(data, lobby, mesh\)/);
  assert.match(main, /_createChainSessionFromNotice\(sid\)/);
  assert.match(main, /_resumeChainParty\(\)/);
  assert.match(main, /_resumeLegacyAfterReload\(data, isHost, wasInParty\)/);
  assert.match(main, /_prebindChainKey\(\)/);
  assert.match(main, /chainBindNudge/);
  assert.match(main, /_refreshChainAccount\(\)/);
  assert.match(main, /function isChainPartyUrlEnabled\(\)/);
  assert.match(main, /get\('chain'\) === '1'/);
  assert.match(main, /if \(s && s\.isChainNative\) return;/);
  assert.match(main, /_startGuestSession\(\) \{\s*if \(!this\.lobby\) return;\s*if \(isChainPartyUrlEnabled\(\)\) return;/);
  assert.match(main, /if \(this\.session\.isChainNative\) return;\s*\n\s*if \(this\.session\.mode === 'guest' \|\| this\.session\.mode === 'host'\)/);
  assert.match(main, /chainNativeSessionId: null/);
  assert.match(main, /setHostPeerId\?\.\(l\.hostPeerId\)/);

  // lobby: async default chain-native host start, legacy branch intact
  assert.match(lobby, /export async function startOnlineGame\(app\)/);
  assert.match(lobby, /await import\('\.\.\/game\/chain-party-session\.js'\)/);
  assert.match(lobby, /new mod\.ChainPartySession\(\{/);
  assert.match(lobby, /autoPrepare: true/);
  assert.match(lobby, /new OnlineHostSession\(\{/);
  assert.match(lobby, /onInput: \(entry\) => app\._recordChainPartyInput\(entry\)/);

  // home: async default chain-native local launch, legacy branch intact
  assert.match(home, /export async function launchLocal\(app\)/);
  assert.match(home, /await import\('\.\.\/game\/chain-party-session\.js'\)/);
  assert.match(home, /new mod\.ChainPartySession\(\{/);
  assert.match(home, /mode: 'local'/);
  assert.match(home, /new LocalSession\(\{/);

  // party + styles: HUD element, formatter, mode badge, styles
  assert.match(party, /export function formatChainNativeHud\(chainStatus, mode\)/);
  assert.match(party, /id: 'chain-native-hud'/);
  assert.match(party, /chainNativeHud,/);
  assert.match(party, /renderChainNativeHud\(els, s\);/);
  assert.match(party, /isChainNative \? ' · ⛓ 链原生' : ''/);
  assert.match(party, /链对局准备中（等待签名与激活）…/);
  assert.match(party, /积分奖池已结算/);
  assert.match(styles, /\.chain-native-hud\s*\{/);
  assert.match(styles, /\.chain-native-hud\.hidden\s*\{\s*display:\s*none;/);
  assert.match(styles, /\.chain-native-hud\.preparing\s*\{/);
});
test('docs key-handling red lines are consistent (playerSecret HTTPS auth vs chainSeed never uploaded; Bearer register-key; Worker fee signing)', () => {
  const positioning = fs.readFileSync(path.join(PROJECT_ROOT, 'docs/positioning.md'), 'utf8');
  const protocol = fs.readFileSync(path.join(PROJECT_ROOT, 'docs/protocol.md'), 'utf8');
  const architecture = fs.readFileSync(path.join(PROJECT_ROOT, 'docs/architecture.md'), 'utf8');
  assert.ok(positioning.includes('chainSeed'), 'positioning names chainSeed as the never-uploaded derived key');
  assert.equal(/playerSecret[^\n]{0,40}不得上传/.test(positioning), false, 'positioning must not forbid HTTPS auth upload of playerSecret');
  assert.equal(/\/register-key[^\n]*若附房间 Bearer/.test(protocol), false, 'protocol must not mark register-key Bearer token optional');
  assert.ok(/\/register-key[^\n]*Bearer[^\n]*playerId/.test(protocol), 'protocol register-key requires Bearer matching playerId');
  assert.ok(protocol.includes('feeSignResult') || protocol.includes('signFee'), 'protocol documents Worker fee-signing message');
  assert.ok(architecture.includes('双因子'), 'architecture retains dual-factor register-key statement');
});
