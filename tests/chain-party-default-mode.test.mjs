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
  assert.match(lobby, /new mod\.ChainPartySession\(buildChainPartySessionOptions\(\{/);
  assert.match(lobby, /autoPrepare: true/);
  assert.match(lobby, /new OnlineHostSession\(\{/);
  assert.match(lobby, /onInput: \(entry\) => app\._recordChainPartyInput\(entry\)/);

  // home: async default chain-native local launch, legacy branch intact
  assert.match(home, /export async function launchLocal\(app\)/);
  assert.match(home, /await import\('\.\.\/game\/chain-party-session\.js'\)/);
  assert.match(home, /new mod\.ChainPartySession\(buildChainPartySessionOptions\(\{/);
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

test('chain-native fault domain tooltip, ladder skip text, banner model and settlement view model match spec §12.2', async () => {
  const party = await import('../public/js/ui/party.js');
  assert.equal(typeof party.formatChainFaultDomainTooltip, 'function');
  assert.equal(typeof party.formatLadderSkipReason, 'function');
  assert.equal(typeof party.chainBannerModel, 'function');
  assert.equal(typeof party.chainSettlementViewModel, 'function');
  assert.equal(typeof party.renderChainStatusExtras, 'function');

  const tip = party.formatChainFaultDomainTooltip({ independentMiners: 3, fallbackMiners: 1 }, 'host');
  assert.ok(tip.includes('在线独立矿工 3 个') && tip.includes('房主本机补位 1 个') && tip.includes('同机故障域'), `tooltip: ${tip}`);
  assert.ok(party.formatChainFaultDomainTooltip({}, 'local').includes('本地同屏'));
  const tipWithBal = party.formatChainHudTitleTooltip({ independentMiners: 3, fallbackMiners: 1 }, 'host', { balance: '12345' });
  assert.ok(tipWithBal.includes('同机故障域') && tipWithBal.includes('我的积分余额 12345'), `tooltip with balance: ${tipWithBal}`);
  assert.equal(party.formatChainHudTitleTooltip({ independentMiners: 3, fallbackMiners: 1 }, 'host', null), party.formatChainFaultDomainTooltip({ independentMiners: 3, fallbackMiners: 1 }, 'host'));
  assert.ok(party.formatChainFaultDomainTooltip({ independentMiners: 4, fallbackMiners: 0 }, 'guest').includes('独立'));

  for (const code of ['MIN_HUMANS', 'BOT_OR_DRAW', 'MIN_MATCH_DURATION', 'LADDER_DISABLED', 'LADDER_ERROR']) {
    const txt = party.formatLadderSkipReason(code);
    assert.ok(typeof txt === 'string' && txt.length >= 4, `skip text for ${code}`);
  }
  assert.ok(party.formatLadderSkipReason('CUSTOM_X').includes('CUSTOM_X'));

  const prepBanner = party.chainBannerModel({
    chainStatus: { phaseLabel: 'preparing', feeSignedCount: 2, feeRequiredCount: 3, minerKeyCount: 1 },
  });
  assert.ok(prepBanner.statusText.includes('2/3') && prepBanner.statusText.includes('1/4'), `prep banner: ${prepBanner.statusText}`);

  const anomBanner = party.chainBannerModel({ chainStatus: { phaseLabel: 'playing', anomaly: true } });
  assert.ok(anomBanner.anomalyText && /anomaly|分歧|异常/.test(anomBanner.anomalyText), 'anomaly red banner text');
  assert.ok(!anomBanner.anomalyText.includes('已标记异常/审计') && anomBanner.anomalyText.includes('服务端'),
    'anomaly banner accurately describes local detection and server-side independent replay (no false audit-upload claim)');

  const stallBanner = party.chainBannerModel({ chainStatus: { phaseLabel: 'playing', needsSync: true, continuing: false } });
  assert.ok(stallBanner.statusText && /同步|恢复/.test(stallBanner.statusText));
  const contBanner = party.chainBannerModel({ chainStatus: { phaseLabel: 'playing', continuing: true } });
  assert.ok(contBanner.statusText && contBanner.statusText.includes('续链') && contBanner.statusText.includes('本金'));

  const vm = party.chainSettlementViewModel({
    chainStatus: { bankSettled: true },
    settlementInfo: {
      result: 0, winnerSeat: 1, platformFee: '10', ladderRecorded: false, ladderSkipped: 'MIN_MATCH_DURATION',
      humanPayouts: [{ seat: 0, name: '甲', amount: '0' }, { seat: 1, name: '乙', amount: '150' }],
      minerRewards: [{ minerId: 0, amount: '20' }, { minerId: 1, amount: '10' }],
      balanceBefore: '100', balanceAfter: '240', balanceDelta: '140',
    },
  }, { chainAccount: { balance: '240' } });
  assert.ok(vm && vm.title.includes('ChainBank'));
  assert.equal(vm.humanRows.length, 2);
  assert.equal(vm.minerRows.length, 2);
  assert.ok(vm.feeText.includes('10'));
  assert.ok(vm.ladderText.includes(party.formatLadderSkipReason('MIN_MATCH_DURATION')) || vm.ladderText.includes('时长'));
  assert.ok(vm.balanceText.includes('100') && vm.balanceText.includes('240') && vm.balanceText.includes('+140'));
});

test('renderChainStatusExtras + HUD tooltip render real DOM nodes for progress, anomaly, tooltip and settlement card', async () => {
  const party = await import('../public/js/ui/party.js');
  const prevDoc = globalThis.document;
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      children: [],
      attributes: {},
      style: { setProperty() {} },
      _ownText: '',
      listeners: {},
      classList: {
        _set: () => new Set(el.className.split(/\s+/).filter(Boolean)),
        _sync(set) { el.className = [...set].join(' '); },
        add(c) { const s = el.classList._set(); s.add(c); el.classList._sync(s); },
        remove(c) { const s = el.classList._set(); s.delete(c); el.classList._sync(s); },
        contains(c) { return el.classList._set().has(c); },
        toggle(c, force) {
          const s = el.classList._set();
          const on = force === undefined ? !s.has(c) : !!force;
          if (on) s.add(c); else s.delete(c);
          el.classList._sync(s);
          return on;
        },
      },
      setAttribute(k, v) { el.attributes[k] = String(v); if (k === 'title') el.title = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(el.attributes, k) ? el.attributes[k] : null; },
      addEventListener(t, fn) { el.listeners[t] = fn; },
      appendChild(c) { el.children.push(c); return c; },
      replaceChildren(...cs) { el.children = []; el._ownText = ''; for (const c of cs.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.children.push(c); },
    };
    Object.defineProperty(el, 'textContent', {
      get() { return el._ownText + el.children.map((c) => c.textContent).join(''); },
      set(v) { el._ownText = String(v ?? ''); el.children = []; },
    });
    return el;
  };
  globalThis.document = {
    createElement: (tag) => makeEl(tag),
    createTextNode: (txt) => { const n = makeEl('#text'); n._ownText = String(txt); return n; },
  };
  try {
    const hud = makeEl('div');
    hud.classList.add('chain-native-hud', 'hidden');
    const anomalyBanner = makeEl('div');
    anomalyBanner.className = 'chain-banner danger hidden';
    const statusBanner = makeEl('div');
    statusBanner.className = 'chain-banner hidden';
    const card = makeEl('div');
    card.className = 'chain-settlement-card hidden';
    const els = { chainNativeHud: hud, chainAnomalyBanner: anomalyBanner, chainStatusBanner: statusBanner, chainSettlementCard: card };

    // Preparing + fallback topology tooltip
    const prepS = {
      mode: 'host', isChainNative: true, chainStatus: { phaseLabel: 'preparing', independentMiners: 3, fallbackMiners: 1, feeSignedCount: 1, feeRequiredCount: 2, minerKeyCount: 2 },
      settlementInfo: null,
    };
    party.renderPartyChrome({ session: prepS, partyEls: { ...els, title: makeEl('div'), round: makeEl('div') }, _renderChainStatus() {}, replay: null });
    assert.ok(hud.getAttribute('title') && hud.getAttribute('title').includes('同机故障域'), `hud title=${hud.getAttribute('title')}`);
    assert.equal(statusBanner.classList.contains('hidden'), false, 'preparing status banner visible');
    assert.ok(statusBanner.textContent.includes('1/2') && statusBanner.textContent.includes('2/4'), `banner text: ${statusBanner.textContent}`);

    // Anomaly red banner
    const anomS = { mode: 'guest', isChainNative: true, chainStatus: { phaseLabel: 'playing', anomaly: true, independentMiners: 3, fallbackMiners: 1 }, settlementInfo: null };
    party.renderPartyChrome({ session: anomS, partyEls: { ...els, title: makeEl('div'), round: makeEl('div'), players: makeEl('div'), action: makeEl('div'), resultOverlay: makeEl('div'), winnerOverlay: makeEl('div') }, _renderChainStatus() {}, replay: null });
    assert.equal(anomalyBanner.classList.contains('hidden'), false, 'anomaly banner visible');
    assert.ok(anomalyBanner.textContent.includes('anomaly') || anomalyBanner.textContent.includes('分歧'));

    // Settlement card
    const doneS = {
      mode: 'guest', isChainNative: true,
      chainStatus: { phaseLabel: 'done', bankSettled: true, independentMiners: 2, fallbackMiners: 2, playerPool: '0' },
      settlementInfo: {
        result: 0, winnerSeat: 0, platformFee: '10', ladderRecorded: true, ladderSkipped: null,
        humanPayouts: [{ seat: 0, name: '甲', amount: '100' }],
        minerRewards: [{ minerId: 0, amount: '8' }],
        balanceBefore: '1000', balanceAfter: '1090', balanceDelta: '90',
      },
    };
    party.renderPartyChrome({ session: doneS, partyEls: { ...els, title: makeEl('div'), round: makeEl('div'), players: makeEl('div'), action: makeEl('div'), resultOverlay: makeEl('div'), winnerOverlay: makeEl('div') }, _renderChainStatus() {}, replay: null });
    assert.equal(card.classList.contains('hidden'), false, 'settlement card visible when bankSettled');
    const cardText = card.textContent;
    assert.ok(cardText.includes('ChainBank') && cardText.includes('100') && cardText.includes('8') && cardText.includes('10') && cardText.includes('天梯') && cardText.includes('+90'), `card text: ${cardText}`);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('e2e:browser contract: default chain-native online party flow on bare / + explicit ?chain=0 legacy scope', () => {
  const src = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts/e2e-browser.mjs'), 'utf8');
  assert.match(src, /async function runChainNativeDefaultOnlineParty\(/, 'defines runChainNativeDefaultOnlineParty');
  assert.ok(src.includes('await runChainNativeDefaultOnlineParty('), 'main flow awaits runChainNativeDefaultOnlineParty');
  assert.match(src, /async function runLegacyHostAuthoritativeFlow\(/, 'legacy host-authority flow isolated in named function');
  assert.ok(src.includes('await runLegacyHostAuthoritativeFlow('), 'main flow awaits legacy regression explicitly');

  const chainStart = src.indexOf('async function runChainNativeDefaultOnlineParty(');
  const chainEnd = src.indexOf('\nasync function main(', chainStart + 20);
  const legacyStart = src.indexOf('async function runLegacyHostAuthoritativeFlow(');
  assert.ok(chainStart >= 0 && chainEnd > chainStart && legacyStart > chainEnd, 'chain-native and legacy functions are separate top-level functions in source');
  const chainBody = src.slice(chainStart, chainEnd);
  assert.equal(chainBody.includes('?chain=0'), false, 'default chain-native flow body contains NO ?chain=0 opt-out anywhere');
  assert.ok(chainBody.includes('host.goto(BASE + \'/\')'), 'host enters default / without chain query flag');
  assert.ok(chainBody.includes('guest.goto(BASE + \'/#room=\''), 'guest enters via default invite hash on bare /');
  for (const marker of ['isChainNative', 'bankSettled', 'chain-settlement-card', 'ChainBank', 'poolPayouts']) {
    assert.ok(chainBody.includes(marker), `default chain-native flow asserts ${marker}`);
  }
  const legacyBody = src.slice(legacyStart);
  assert.ok(legacyBody.includes("host.goto(BASE + '/?chain=0')") && legacyBody.includes("guest.goto(BASE + '/?chain=0#room=' + code)"),
    'legacy host-authority regression explicitly navigates ?chain=0');
  assert.ok(src.includes('legacy 房主权威') || src.includes('legacy host-authoritative') || src.includes('legacy host-authority'),
    'file header documents legacy ?chain=0 scope per Spec §13.2');
});

test('online party wiring passes getInput on resume mount and avoids duplicate chain sendMgInput loop', () => {
  const mainSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'public/js/main.js'), 'utf8');
  const mStart = mainSrc.indexOf('_mountChainPartyFacade(mod, sid, lobby, mesh) {');
  assert.ok(mStart >= 0, '_mountChainPartyFacade method found');
  const mEnd = mainSrc.indexOf('\n  _', mStart + 10);
  const mBody = mainSrc.slice(mStart, mEnd > mStart ? mEnd : mStart + 1500);
  assert.ok(/getInput:\s*\(scheme\)\s*=>\s*this\.input\.inputFor\(scheme\)/.test(mBody),
    '_mountChainPartyFacade passes getInput so resumed host/guest sample real keyboard/touch input');

  const partySrc = fs.readFileSync(path.join(PROJECT_ROOT, 'public/js/ui/party.js'), 'utf8');
  assert.ok(/if \(s\.mode === 'guest' && !s\.isChainNative\b/.test(partySrc),
    'party.js legacy guest rAF sendMgInput skips chain-native sessions (facade _sampleInputs is single source)');
});

const { chainPartyDefaultEnabled: chainGateFn } = await import('../public/js/game/chain-party-gate.js');

test('chainPartyDefaultEnabled honors ?chain=0/1 before touching localStorage even when getter throws', () => {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    if (!prevDesc || prevDesc.configurable) {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get() { throw new Error('SecurityError: storage disabled'); },
      });
      assert.equal(chainGateFn({ search: '?chain=0' }), false, '?chain=0 opt-out survives throwing localStorage getter');
      assert.equal(chainGateFn({ search: '?chain=1&duel=1' }), false, '?chain=1 survives throwing localStorage getter');
      assert.equal(chainGateFn({ search: '' }), true, 'no explicit opt-out still defaults to chain-native when storage unavailable');
    }
    assert.equal(chainGateFn({ search: '?chain=0', storage: { getItem() { throw new Error('denied'); } } }), false);
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
  }
});

test('main.js shares chainPartyDefaultEnabled gate, refreshes chainAccount and has single HUD tooltip writer', () => {
  const mainSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'public/js/main.js'), 'utf8');
  const gateRel = './game/' + 'chain-party-gate.js';
  assert.ok(mainSrc.includes("chainPartyDefaultEnabled } from '" + gateRel + "';"),
    'main.js statically imports pure chain-party-gate (no chain runtime)');
  const fnStart = mainSrc.indexOf('function isChainPartyUrlEnabled() {');
  assert.ok(fnStart >= 0);
  const fnBody = mainSrc.slice(fnStart, fnStart + 260);
  assert.ok(fnBody.includes('chainPartyDefaultEnabled('), 'isChainPartyUrlEnabled delegates to shared chainPartyDefaultEnabled');

  const joinedStart = mainSrc.indexOf('_onJoined(data, { resumed = false, wasInParty = false } = {}) {');
  assert.ok(joinedStart >= 0);
  assert.ok(mainSrc.slice(joinedStart, joinedStart + 2600).includes('this._refreshChainAccount()'),
    '_onJoined refreshes chainAccount so first HUD balance tooltip has data');
  const mountStart = mainSrc.indexOf('_mountChainPartyFacade(mod, sid, lobby, mesh) {');
  assert.ok(mainSrc.slice(mountStart, mountStart + 1400).includes('this._refreshChainAccount()'),
    '_mountChainPartyFacade refreshes chainAccount');
  const chromeStart = mainSrc.indexOf('  _renderPartyChrome() {');
  assert.ok(chromeStart >= 0);
  assert.ok(mainSrc.slice(chromeStart, chromeStart + 500).includes('this._refreshChainAccount()'),
    '_renderPartyChrome periodically refreshes chainAccount during chain-native play');

  const partySrc = fs.readFileSync(path.join(PROJECT_ROOT, 'public/js/ui/party.js'), 'utf8');
  const hudStart = partySrc.indexOf('function renderChainNativeHud(els, s) {');
  assert.ok(hudStart >= 0);
  const hudEnd = partySrc.indexOf('\nexport function ', hudStart + 10);
  const hudBody = partySrc.slice(hudStart, hudEnd > hudStart ? hudEnd : hudStart + 600);
  assert.equal(hudBody.includes("setAttribute('title'"), false, 'renderChainNativeHud does not write title (renderChainStatusExtras owns it)');
  const extrasStart = partySrc.indexOf('export function renderChainStatusExtras(app, els) {');
  assert.ok(partySrc.slice(extrasStart, extrasStart + 1500).includes('formatChainHudTitleTooltip('),
    'renderChainStatusExtras writes formatChainHudTitleTooltip with chainAccount');
});

test('docs red-line consistency: register-key Bearer mandatory in lockstep too, freeze refund wording, honest EVM backend boundary', () => {
  const lockstep = fs.readFileSync(path.join(PROJECT_ROOT, 'docs/lockstep-chain.md'), 'utf8');
  assert.equal(/\/register-key[^\n]*若附房间 Bearer|可选附房间 Bearer/.test(lockstep), false, 'lockstep-chain.md must not claim register-key Bearer optional');
  const checkDocsSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts/check-docs.mjs'), 'utf8');
  assert.ok(checkDocsSrc.includes('lockstepDoc') && checkDocsSrc.includes('可选附房间 Bearer|若附房间 Bearer') || checkDocsSrc.includes('lockstepDocForKeys'),
    'check-docs.mjs enforces register-key Bearer rule on lockstep-chain.md as well as protocol.md');

  const positioning = fs.readFileSync(path.join(PROJECT_ROOT, 'docs/positioning.md'), 'utf8');
  const arch = fs.readFileSync(path.join(PROJECT_ROOT, 'docs/architecture.md'), 'utf8');
  for (const [name, text] of [['positioning.md', positioning], ['architecture.md', arch], ['lockstep-chain.md', lockstep]]) {
    assert.equal(/不派奖/.test(text), false, `${name} must not say unqualified 不派奖 for AUDIT_FREEZE (player pool refunds immediately)`);
    assert.ok(text.includes('玩家池') && text.includes('退'), `${name} states player pool is refunded on AUDIT_FREEZE`);
  }
  assert.ok(positioning.includes('settlementBackend') && positioning.includes('尚未实现'),
    'positioning.md explicitly discloses Party settlementBackend=evm switch is not yet implemented');
  assert.ok(positioning.includes('pummel-chain.evm-wallet.v1') && positioning.includes('尚未实现'),
    'positioning.md explicitly discloses browser EVM wallet derivation is not yet implemented');
});

test('C2 wiring: lobby/home/main all construct ChainPartySession via shared pure buildChainPartySessionOptions', () => {
  const optFile = 'chain-party-' + 'options.js';
  const callSites = ['public/js/ui/lobby.js', 'public/js/ui/home.js', 'public/js/main.js'];
  for (const rel of callSites) {
    const src = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.ok(src.includes('buildChainPartySessionOptions') && src.includes(optFile), `${rel} imports shared options factory module`);
    assert.ok(src.includes('new mod.ChainPartySession(buildChainPartySessionOptions('), `${rel} constructs ChainPartySession with factory options`);
    assert.equal(/new\s+mod\.ChainPartySession\(\{/.test(src), false, `${rel} has no hand-written ChainPartySession options bag left`);
  }
  const factorySrc = fs.readFileSync(path.join(PROJECT_ROOT, 'public/js/game/chain-party-options.js'), 'utf8');
  const facadeMod = 'chain-party-' + 'session';
  assert.ok(!factorySrc.includes(facadeMod), 'options factory source never mentions chain-party-session module (no type or runtime pull-in)');
});
