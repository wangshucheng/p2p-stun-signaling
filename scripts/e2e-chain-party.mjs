// Real-browser E2E for the chain-native party (default mode, N-player consensus + ChainBank).
//
// Zero npm deps: Node >= 22 (global WebSocket/fetch) + a local Chrome/Edge/Chromium.
// Spawns a temporary in-process HTTP app (temp WAL/treasury/identity/ladder under os.tmpdir()),
// launches headless Chrome instances, and drives the real UI + public session APIs:
//   Scenario 1: 3 default-mode pages (host + human guest + spectator) complete a full match through
//               ChainBank (key prebind, signed fees, 4 miner slots, non-empty pid payloads,
//               confirmed root convergence, NORMAL settlement + payout conservation + ladder
//               matchId uniqueness + idempotent duplicate settle).
//   Scenario 2a: reload the host page (2 local miner slots) mid-match, restore miner runtimes/quorum.
//   Scenario 2: reload the non-host human page mid-match and rejoin the same chain session.
//   Scenario 3: background a miner tab (document.hidden) for 30s; consensus keeps advancing.
//   Scenario 4: URL gates: ?chain=0 legacy local, default / local chain-native (2 humans), ?chain=1 demo.
//   Scenario 5: static subpath deploy (build:site output under /pummel-sub/) local chain Worker smoke.
//
// Usage: npm run e2e:chain-party
//        CHROME_PATH="/path/to/chrome" npm run e2e:chain-party

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchChromeCdp } from './lib/cdp-chrome.mjs';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { isForbiddenFetchPort } from '../src/server/port-policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 15000, interval = 150, label = 'condition' } = {}) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < timeout) {
    try { const v = await fn(); if (v) return v; } catch (err) { lastErr = err; }
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label}` + (lastErr ? ` :: ${lastErr.message}` : ''));
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  console.log('  ok - ' + msg);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const tryOnce = (left) => {
      const srv = net.createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        srv.close(() => {
          if (isForbiddenFetchPort(port) && left > 0) tryOnce(left - 1);
          else resolve(port);
        });
      });
    };
    tryOnce(25);
  });
}

function findBrowser() {
  const env = process.env.CHROME_PATH || process.env.BROWSER_PATH;
  if (env && fs.existsSync(env)) return env;
  const candidates = process.platform === 'win32' ? [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ] : [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  return null;
}

class Page {
  constructor(name, ws, cdpPort) {
    this.name = name;
    this.ws = ws;
    this.cdpPort = cdpPort;
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        this.errors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'exception');
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error') {
        this.errors.push('console.error: ' + (m.params.args || []).map((a) => a.value || a.description || '').join(' '));
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async init() {
    await this.send('Runtime.enable');
    await this.send('Page.enable');
    await this.send('Page.bringToFront');
  }
  goto(url) { return this.send('Page.navigate', { url }); }
  reload() { return this.send('Page.reload', {}); }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  waitFor(expr, label, timeout = 15000) {
    return waitFor(() => this.eval(expr), { timeout, label: `${this.name}: ${label}` });
  }
  /** Real key down/up via CDP (for two-human local hotseat input tests). */
  key(type, code, key, vk) {
    return this.send('Input.dispatchKeyEvent', {
      type, code, key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
    });
  }
}

function chromeArgs(cdpPort, profileDir) {
  return [
    '--headless=new', '--no-sandbox', '--no-first-run', '--mute-audio', '--window-size=1280,900',
    '--autoplay-policy=no-user-gesture-required',
    // Intentionally no --disable-background-timer-throttling so scenario 3 exercises real hidden-tab throttling.
    `--remote-debugging-port=${cdpPort}`, '--remote-allow-origins=*', `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
}

async function connectFirstPage(target, name, cdpPort) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('ws open failed')); });
  const page = new Page(name, ws, cdpPort);
  await page.init();
  return page;
}

async function openNewTab(cdpPort, name) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' });
  const target = await res.json();
  const pg = await connectFirstPage(target, name, cdpPort);
  pg.targetId = target.id;
  return pg;
}

async function closeTab(pg) {
  try { pg.ws.close(); } catch { /* ignore */ }
  try { await fetch(`http://127.0.0.1:${pg.cdpPort}/json/close/${pg.targetId}`); } catch { /* ignore */ }
}

async function httpJson(base, method, pathname, { token, body } = {}) {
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

/* ----------------------------- shared browser flows ----------------------------- */

/** Mute + neutralize WebAudio unlock: headless AudioContext init can block the main thread ~200ms,
 * longer than the party consensus commit/reveal windows, so E2E disables it like --mute-audio. */
async function muteAudio(pg) {
  await pg.waitFor(`!!window.__p2pApp && !!window.__p2pApp.sfx`, 'app + sfx ready', 20000);
  await pg.eval(`(() => {
    const app = window.__p2pApp;
    app.sfx.setMuted(true);
    app.sfx.unlock = () => {};
    return true;
  })()`);
}

async function joinRoomViaUi(pg, { base, name, roomName, code, spectator = false, fresh = true }) {
  await pg.goto(base + (fresh ? `/?fresh=${Date.now()}_${Math.random().toString(36).slice(2, 7)}` : '/'));
  await pg.waitFor(`!!document.getElementById('btn-create') && window.__p2pApp.screen === 'home'`, 'home loaded', 20000);
  await muteAudio(pg);
  if (!code) {
    await pg.eval(`(() => {
      document.getElementById('nick').value = ${JSON.stringify(name)};
      document.getElementById('room-name').value = ${JSON.stringify(roomName)};
      document.getElementById('btn-create').click();
      return true;
    })()`);
    await pg.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host lobby', 15000);
    const roomCode = await pg.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);
    return roomCode;
  }
  await pg.eval(`(() => {
    document.getElementById('nick').value = ${JSON.stringify(name)};
    document.getElementById('join-code').value = ${JSON.stringify(code)};
    document.getElementById(${JSON.stringify(spectator ? 'btn-spectate' : 'btn-join')}).click();
    return true;
  })()`);
  await pg.waitFor(`!!document.querySelector('.lobby .room-code .code') && window.__p2pApp.screen === 'lobby'`, 'guest lobby', 15000);
  return code;
}

async function waitLobbyPeers(pages, count, timeout = 15000) {
  await waitFor(async () => {
    for (const pg of pages) {
      const ok = await pg.eval(`window.__p2pApp.lobby && window.__p2pApp.lobby.peers.length === ${count}`);
      if (!ok) return false;
    }
    return true;
  }, { timeout, interval: 150, label: `all ${pages.length} pages see ${count} lobby peers` });
}

async function waitPrebound(base, pages, timeout = 15000) {
  const t0 = Date.now();
  const pids = [];
  for (const pg of pages) pids.push(await pg.eval(`window.__p2pApp.me && window.__p2pApp.me.playerId`));
  try {
    await waitFor(async () => {
      for (const pid of pids) {
        if (!pid) return false;
        const r = await httpJson(base, 'GET', `/api/chain/bank/account?playerId=${encodeURIComponent(pid)}`);
        if (!(r.status === 200 && r.data && r.data.bound === true)) return false;
      }
      return true;
    }, { timeout, interval: 200, label: `all ${pages.length} chain keys prebound` });
  } catch (err) {
    const states = [];
    for (let i = 0; i < pages.length; i += 1) {
      const r = await httpJson(base, 'GET', `/api/chain/bank/account?playerId=${encodeURIComponent(pids[i] || '')}`);
      const extra = await pages[i].eval(`(() => {
        const app = window.__p2pApp;
        return { role: app.lobby && app.lobby.role, peerId: app.lobby && app.lobby.peerId, hasSecret: !!(app.me && app.me.secret), screen: app.screen };
      })()`).catch((e) => ({ evalErr: String(e) }));
      states.push(`${pages[i].name} pid=${pids[i]} acct=${JSON.stringify(r.data)} extra=${JSON.stringify(extra)}`);
    }
    throw new Error(`${err.message} (${Date.now() - t0}ms) :: ${states.join(' || ')}`);
  }
  return pids;
}

async function startOnlineParty(host, { trophiesToWin = 1, minigameEveryRounds = 1 } = {}) {
  await host.eval(`(() => {
    const app = window.__p2pApp;
    app.lobby.settings.trophiesToWin = ${Number(trophiesToWin)};
    app.lobby.settings.minigameEveryRounds = ${Number(minigameEveryRounds)};
    const b = [...document.querySelectorAll('#lobby-actions button')].find((x) => x.textContent.includes('开始游戏'));
    if (!b) throw new Error('start button missing');
    b.click();
    return true;
  })()`);
}

async function waitAllInPlaying(pages, timeout = 60000) {
  await waitFor(async () => {
    for (const pg of pages) {
      const ok = await pg.eval(`(() => {
        const s = window.__p2pApp.session;
        if (!s || s.isChainNative !== true) return false;
        const d = s.debugStats();
        return d.phaseLabel === 'playing' && d.confirmedEpoch >= 0;
      })()`);
      if (!ok) return false;
    }
    return true;
  }, { timeout, interval: 300, label: `all ${pages.length} pages chain-native playing` });
}

/**
 * Drive controlled human seats through the public session API + real InputManager virtual keys
 * (same path as on-screen controls/UI clicks). Runs until stop() is called.
 */
function startDriver(pages, { intervalMs = 240, label = 'driver' } = {}) {
  let stopped = false;
  let ticks = 0;
  let acts = 0;
  const loop = (async () => {
    while (!stopped) {
      for (const pg of pages) {
        try {
          const res = await pg.eval(`(() => {
            const app = window.__p2pApp;
            const s = app && app.session;
            if (!s || !s.isChainNative || !s.state) return null;
            const st = s.state;
            const inp = app.input;
            if (s.mgResult) { try { s.act('dismissResult'); } catch { /* ignore */ } }
            if (st.turn && st.turn.phase === 'minigame') {
              const tick = Math.floor(performance.now() / 280) % 3;
              inp.releaseVirtual('KeyA'); inp.releaseVirtual('KeyD'); inp.releaseVirtual('Space');
              if (tick === 0) inp.pressVirtual('KeyA');
              else if (tick === 1) { inp.pressVirtual('KeyD'); inp.pressVirtual('Space'); }
              else { inp.pressVirtual('KeyA'); inp.pressVirtual('Space'); }
              return { mg: 1 };
            }
            inp.releaseVirtual('KeyA'); inp.releaseVirtual('KeyD'); inp.releaseVirtual('Space');
            if (st.phase === 'finished') return { finished: 1 };
            const controlled = s.controlledIds();
            const cur = st.players && st.players[st.currentSeat];
            if (!cur || !controlled.has(cur.id) || cur.isBot) return { mine: 0 };
            if (st.turn && st.turn.phase === 'roll') {
              const selfItems = ['rocketDice', 'banana', 'teleport', 'shield', 'doubleRoll'];
              if (!st.turn.itemUsed && Array.isArray(cur.items)) {
                const it = cur.items.find((id) => selfItems.includes(id));
                if (it) {
                  const used = s.act('useItem', { itemId: it });
                  if (used) return { used: 1 };
                }
              }
              return { acted: !!s.act('roll') };
            }
            if (st.turn && st.turn.phase === 'shop') return { acted: !!s.act('shopBuy', { itemId: null }) };
            return { wait: 1 };
          })()`);
          if (res) { ticks += 1; if (res.acted || res.used) acts += 1; }
        } catch { /* page may be reloading/navigating */ }
      }
      await sleep(intervalMs);
    }
  })();
  return {
    stats: () => ({ label, ticks, acts }),
    async stop() { stopped = true; try { await loop; } catch { /* ignore */ } },
  };
}

/** Local same-screen driver: presses both P1 (WASD/Space) and P2 (arrows/Enter) key schemes. */
function startLocalDriver(pg, { intervalMs = 220 } = {}) {
  let stopped = false;
  let ticks = 0;
  const loop = (async () => {
    while (!stopped) {
      try {
        await pg.eval(`(() => {
          const app = window.__p2pApp;
          const s = app && app.session;
          if (!s || !s.isChainNative || !s.state) return null;
          const st = s.state;
          const inp = app.input;
          const codes = ['KeyA', 'KeyD', 'KeyW', 'KeyS', 'Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter'];
          for (const c of codes) inp.releaseVirtual(c);
          const tick = Math.floor(performance.now() / 300) % 2;
          if (tick === 0) { inp.pressVirtual('KeyA'); inp.pressVirtual('Space'); inp.pressVirtual('ArrowLeft'); inp.pressVirtual('Enter'); }
          else { inp.pressVirtual('KeyD'); inp.pressVirtual('ArrowRight'); inp.pressVirtual('KeyW'); inp.pressVirtual('ArrowUp'); }
          if (s.mgResult) { try { s.act('dismissResult'); } catch { /* ignore */ } }
          if (st.phase === 'finished') return { finished: 1 };
          if (st.turn && st.turn.phase === 'minigame') return { mg: 1 };
          const cur = st.players && st.players[st.currentSeat];
          if (cur && !cur.isBot) {
            if (st.turn && st.turn.phase === 'roll') return { acted: !!s.act('roll') };
            if (st.turn && st.turn.phase === 'shop') return { acted: !!s.act('shopBuy', { itemId: null }) };
          }
          return { wait: 1 };
        })()`);
        ticks += 1;
      } catch { /* tab may be navigating */ }
      await sleep(intervalMs);
    }
  })();
  return {
    stats: () => ({ ticks }),
    async stop() { stopped = true; try { await loop; } catch { /* ignore */ } },
  };
}

function startHiddenBlocker(pg) {
  const created = (async () => {
    const res = await fetch(`http://127.0.0.1:${pg.cdpPort}/json/new?about:blank`, { method: 'PUT' });
    const tab = await res.json();
    // Activate the new blank tab so the target page becomes a genuinely hidden background tab.
    await fetch(`http://127.0.0.1:${pg.cdpPort}/json/activate/${tab.id}`);
    return tab.id;
  })();
  return {
    async waitHidden() {
      await created;
      await waitFor(() => pg.eval('document.hidden === true'), { timeout: 5000, interval: 100, label: `${pg.name} tab hidden` });
    },
    async restore() {
      const tabId = await created;
      try { await fetch(`http://127.0.0.1:${pg.cdpPort}/json/close/${tabId}`); } catch { /* ignore */ }
      try { await pg.send('Page.bringToFront'); } catch { /* ignore */ }
      await waitFor(() => pg.eval('document.hidden === false'), { timeout: 5000, interval: 100, label: `${pg.name} tab visible` });
    },
  };
}

async function sessionJson(base, sid) {
  const r = await httpJson(base, 'GET', `/api/chain/bank/session/${sid}`);
  if (r.status !== 200 || !r.data) throw new Error('GET session failed: ' + JSON.stringify(r.data));
  return r.data;
}

async function debugStats(pg) {
  return pg.eval(`(() => {
    const s = window.__p2pApp.session;
    if (!s || !s.isChainNative) return null;
    const d = s.debugStats();
    const snap = s._snapshot || {};
    return {
      mode: d.mode, sessionIdHex: d.sessionIdHex, phaseLabel: d.phaseLabel,
      confirmedEpoch: d.confirmedEpoch, confirmedRootHex: d.confirmedRootHex,
      nonEmptyPayloadCounts: d.nonEmptyPayloadCounts, bankSettled: d.bankSettled,
      localMinerCount: d.localMinerCount,
      localMinerStarted: !!(snap.localMinerStarted || d.localMinerStarted),
      localMinerRuntimeCount: Number.isInteger(snap.localMinerRuntimeCount)
        ? snap.localMinerRuntimeCount : (d.localMinerRuntimeCount || 0),
      hidden: document.hidden,
      minerPhase: snap.minerPhase, view: snap.view,
      anomaly: snap.anomaly, needsSync: snap.needsSync, resultCode: snap.resultCode,
      frozenReason: snap.frozenReason, minerDebug: snap.minerDebug,
      game: s.state ? {
        round: s.state.round, phase: s.state.phase, turnPhase: s.state.turn && s.state.turn.phase,
        currentSeat: s.state.currentSeat, trophies: (s.state.players || []).map((p) => p.trophies),
        minigameIndex: s.state.minigameIndex,
      } : null,
      meshLinks: window.__p2pApp.mesh && window.__p2pApp.mesh.stats ? window.__p2pApp.mesh.stats().links : -1,
      meshOpen: window.__p2pApp.mesh && window.__p2pApp.mesh.stats ? window.__p2pApp.mesh.stats().open : -1,
      peerId: window.__p2pApp.lobby ? window.__p2pApp.lobby.peerId : null,
      playerId: window.__p2pApp.me ? window.__p2pApp.me.playerId : null,
      chainStatus: s.chainStatus ? { ...s.chainStatus } : null,
    };
  })()`);
}

/** Capture the worker's settleRequest payload so the test can replay POST /settle idempotently. */
async function captureSettlePayload(pg) {
  await pg.eval(`(() => {
    const s = window.__p2pApp.session;
    if (!s || typeof s._handleSettleRequest !== 'function' || s.__settleWrapped) return true;
    const orig = s._handleSettleRequest.bind(s);
    s.__settleWrapped = true;
    s._handleSettleRequest = function (msg) {
      window.__lastSettlePayload = msg && msg.payload ? msg.payload : null;
      return orig(msg);
    };
    return true;
  })()`);
}

/* --------------------------------- scenarios --------------------------------- */

async function runScenario1(ctx) {
  console.log('--- Scenario 1: 3 default-mode pages (host + human guest + spectator) full chain-native match ---');
  const { base, pages } = ctx;
  const [host, guest, spec] = pages;
  const roomCode = await joinRoomViaUi(host, { base, name: '房主Alice', roomName: '链原生验收房' });
  assert(/^[A-Z0-9_-]{4,32}$/.test(roomCode), `host created room ${roomCode} via default '/' page`);
  assert(await host.eval(`window.__p2pApp.chainMode !== true`), 'default page is not the legacy ?chain=1 demo');
  await joinRoomViaUi(guest, { base, name: '访客Bob', code: roomCode });
  await joinRoomViaUi(spec, { base, name: '观战Carol', code: roomCode, spectator: true });
  await waitLobbyPeers(pages, 3);

  const pids = await waitPrebound(base, pages, 15000);
  assert(pids.length === 3 && new Set(pids).size === 3, '3 pages auto-prebound 3 distinct chain keys');
  const initialAccounts = [];
  for (const pid of pids) {
    const r = await httpJson(base, 'GET', `/api/chain/bank/account?playerId=${encodeURIComponent(pid)}`);
    initialAccounts.push({ pid, pubkey: r.data.chainPubkey, balance: BigInt(r.data.balance || '0') });
  }
  assert(initialAccounts.every((a) => a.balance > 0n), 'all new accounts received a positive welcome balance');

  // 4 trophies (whitelisted 1..10; server rejects >10 with 400 BAD_SETTINGS rather than silently defaulting)
  // survives the 20s idle/hidden window (idle turns take 15 epochs each) and finishes quickly with active driver.
  await startOnlineParty(host, { trophiesToWin: 4, minigameEveryRounds: 1 });
  await waitAllInPlaying(pages, 60000);
  console.log('  ok - all 3 pages entered the chain-native party and confirmed genesis/playing');

  const stats0 = await Promise.all(pages.map((pg) => debugStats(pg)));
  const sid = stats0[0].sessionIdHex;
  assert(typeof sid === 'string' && /^[0-9a-f]{32}$/.test(sid), `chain session id ${sid}`);
  assert(stats0.every((d) => d.sessionIdHex === sid), 'all 3 pages are in the same chain session');
  assert(stats0[0].mode === 'host' && stats0[1].mode === 'guest' && stats0[2].mode === 'guest', 'modes: host / guest / guest(spectator)');

  const sj = await sessionJson(base, sid);
  assert(sj.session && sj.session.status === 'active', 'bank session status is active');
  const slots = sj.minerSlots || [];
  assert(slots.length === 4, '4 miner slots exist');
  const nativeSlots = slots.filter((s) => s.isFallback === false);
  const fallbackSlots = slots.filter((s) => s.isFallback === true);
  assert(nativeSlots.length === 3 && fallbackSlots.length === 1, '3 online peers -> 3 native + 1 fallback miner slot');
  const nativeOwners = nativeSlots.map((s) => s.ownerPeerId).sort();
  assert(new Set(nativeOwners).size === 3, '3 distinct native miner owners (first 3 sorted online peerIds)');
  const hostPeerId = await host.eval(`window.__p2pApp.lobby.peerId`);
  assert(fallbackSlots[0].ownerPeerId === hostPeerId, 'fallback slot is owned by the host peer');
  for (let i = 0; i < pages.length; i += 1) {
    const d = stats0[i];
    const expected = slots.filter((s) => s.ownerPeerId === d.peerId).length;
    assert(d.localMinerCount === expected, `${pages[i].name} localMinerCount=${d.localMinerCount} matches owned slot count ${expected}`);
  }

  const hostPid = await host.eval(`window.__p2pApp.me.playerId`);
  const guestPid = await guest.eval(`window.__p2pApp.me.playerId`);
  const seatIds = (sj.plan && sj.plan.seatPlayerIds) || [];
  assert(seatIds.length === 2 && seatIds[0] === hostPid && seatIds[1] === guestPid, '2 human seats: host pid 0, guest pid 1 (spectator not seated)');
  const poolBefore = BigInt(sj.session.playerPool || '0');
  const stakePerPlayer = BigInt(sj.session.stakePerPlayer || '0');
  assert(poolBefore > 0n && stakePerPlayer > 0n, `active session has a staked player pool (${poolBefore}, stake/player ${stakePerPlayer})`);

  await captureSettlePayload(host);
  await captureSettlePayload(guest);
  const preSettleAccounts = new Map();
  for (const a of initialAccounts) {
    const acct = ctx.app.chainBank && ctx.app.chainBank.ledger ? ctx.app.chainBank.ledger.accounts.get(a.pubkey) : null;
    preSettleAccounts.set(a.pubkey, acct ? acct.balance : 0n);
  }

  let driver = null;
  try {
    // ---------- Scenario 3: background a miner tab for 30s ----------
    // Run before any driver inputs / guest reload so consensus progress is isolated from active
    // driver completion and from the reloaded guest's miner slot (Spec §13.2: 30s background tab).
    console.log('--- Scenario 3: background miner tab (document.hidden) for 30s, consensus keeps advancing ---');
    const blocker = startHiddenBlocker(spec);
    await blocker.waitHidden();
    const hiddenFlag = await spec.eval('({ hidden: document.hidden, visibility: document.visibilityState })');
    assert(hiddenFlag.hidden === true && hiddenFlag.visibility === 'hidden', 'spectator miner tab is genuinely hidden (document.hidden === true)');
    const epochStart = (await debugStats(host)).confirmedEpoch;
    const samples = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      await sleep(1000);
      const d = await debugStats(host);
      if (d) samples.push(d.confirmedEpoch);
    }
    const epochEnd = (await debugStats(host)).confirmedEpoch;
    if (epochEnd < epochStart + 2) {
      const sjStall = await sessionJson(ctx.base, (await debugStats(host)).sessionIdHex).catch(() => null);
      console.log(`  info - stalled session: status=${sjStall && sjStall.session && sjStall.session.status} result=${sjStall && sjStall.session && sjStall.session.result} settledEpoch=${sjStall && sjStall.session && sjStall.session.settledEpoch} winnerSeat=${sjStall && sjStall.session && sjStall.session.winnerSeat}`);
      for (const pg of pages) {
        console.log(`  info - stalled while hidden, ${pg.name}: ${JSON.stringify(await debugStats(pg))}`);
      }
    }
    assert(epochEnd >= epochStart + 2, `confirmedEpoch kept advancing while 1 miner tab was hidden (${epochStart} -> ${epochEnd}, samples ${samples.join(',')})`);
    assert(await spec.eval('document.hidden === true'), 'hidden miner tab stayed hidden for the full 30s window');
    await blocker.restore();
    await waitFor(async () => {
      const ds = await debugStats(spec);
      const dh = await debugStats(host);
      return !!(ds && dh && ds.confirmedEpoch >= dh.confirmedEpoch - 1);
    }, { timeout: 30000, interval: 300, label: 'restored miner tab catches up to chain height' });
    assert(true, 'restored miner tab caught up to the chain tip and rejoined');

    // ---------- Scenario 2a: reload the HOST page (owns 2 miner slots incl. fallback) ----------
    // Host owns 2 of 4 miners, so remaining pages hold only 2 miners (< quorum 3): chain can only
    // resume if the reloaded host recovers the exact genesis miner keys from this tab's sessionStorage
    // and restarts its local miner runtimes. No driver is running yet, and trophiesToWin=4 keeps
    // the match far from finishing on its own during the reload window.
    console.log('--- Scenario 2a: reload host page (multi-miner slots) and restore BFT quorum + runtime miners ---');
    const beforeHostReloadHost = await debugStats(host);
    const beforeHostReloadGuest = await debugStats(guest);
    const hostSlotCount = beforeHostReloadHost.localMinerCount;
    assert(hostSlotCount === 2, `host owns 2 miner slots before reload (got ${hostSlotCount})`);
    await host.reload();
    await muteAudio(host);
    await host.waitFor(`(() => {
      const s = window.__p2pApp.session;
      return !!(s && s.isChainNative === true && s.sessionIdHex === ${JSON.stringify(sid)} && s.mode === 'host');
    })()`, 'host reload auto-resumes same chain session as host', 45000);
    await captureSettlePayload(host);
    await waitFor(async () => {
      const dh = await debugStats(host);
      return !!(dh && dh.localMinerCount === hostSlotCount && dh.localMinerStarted === true
        && dh.localMinerRuntimeCount === hostSlotCount);
    }, { timeout: 30000, interval: 300, label: 'reloaded host restarts all its local miner runtimes with genesis-matching keys' });
    assert(true, 'reloaded host restarted its 2 local miner runtimes (pubkeys match genesis)');
    await waitFor(async () => {
      const ds = await Promise.all(pages.map((pg) => debugStats(pg)));
      if (!ds.every((d) => d && d.confirmedEpoch >= beforeHostReloadGuest.confirmedEpoch + 2 && !d.anomaly)) return false;
      return ds.every((d) => d.confirmedRootHex && d.confirmedRootHex === ds[0].confirmedRootHex);
    }, { timeout: 45000, interval: 300, label: 'chain resumes and converges on all 3 pages after host miner recovery' });
    const afterHostReload = await debugStats(host);
    assert(afterHostReload.confirmedEpoch >= beforeHostReloadGuest.confirmedEpoch + 2 && !afterHostReload.anomaly,
      `chain progressed past pre-reload tip after host recovery (${beforeHostReloadGuest.confirmedEpoch} -> ${afterHostReload.confirmedEpoch})`);

    driver = startDriver([host, guest], { intervalMs: 240, label: 's1' });
    await waitFor(async () => {
      for (const pg of pages) {
        const d = await debugStats(pg);
        if (!d || d.confirmedEpoch < 4) return false;
        const counts = d.nonEmptyPayloadCounts || [];
        if (!(counts[1] > 0)) return false;
      }
      return true;
    }, { timeout: 30000, interval: 400, label: 'confirmedEpoch>=4 && non-empty guest(pid 1) payloads on all 3 pages' });
    console.log(`  ok - non-host human payloads entered confirmed blocks (driver ${JSON.stringify(driver.stats())})`);

    // ---------- Scenario 2: reload the non-host human page mid-match ----------
    // Pause driver input while the guest tab reloads so the short test match cannot finish
    // before the reloaded page resumes submitting pid 1 payloads.
    console.log('--- Scenario 2: reload non-host human page mid-match and rejoin same chain session ---');
    await driver.stop();
    driver = null;
    const beforeReloadHost = await debugStats(host);
    const beforeReloadGuest = await debugStats(guest);
    const guestCountBefore = (beforeReloadHost.nonEmptyPayloadCounts || [])[1] || 0;
    console.log(`  info - before reload: host epoch=${beforeReloadHost.confirmedEpoch}, guest epoch=${beforeReloadGuest.confirmedEpoch}, guest payload blocks=${guestCountBefore}`);
    await guest.reload();
    await muteAudio(guest);
    await guest.waitFor(`(() => {
      const s = window.__p2pApp.session;
      return !!(s && s.isChainNative === true && typeof s.sessionIdHex === 'string' && s.sessionIdHex === ${JSON.stringify(sid)});
    })()`, 'guest reload auto-resumes same chain session', 45000);
    await captureSettlePayload(guest);
    const resumed = await debugStats(guest);
    assert(resumed && resumed.sessionIdHex === sid && resumed.mode === 'guest', `reloaded guest rejoined same session ${sid} as guest`);
    await guest.waitFor(`(() => {
      const s = window.__p2pApp.session;
      if (!s || !s.state) return false;
      const ids = s.controlledIds ? s.controlledIds() : null;
      return !!(ids && ids.size > 0);
    })()`, 'guest controlledIds restored after reload', 45000);
    assert(true, 'guest controlledIds() restored non-empty after reload');
    await waitFor(async () => {
      const dg = await debugStats(guest);
      const dh = await debugStats(host);
      if (!dg || !dh) return false;
      return dg.confirmedEpoch >= dh.confirmedEpoch - 1 && dg.confirmedEpoch >= beforeReloadGuest.confirmedEpoch + 1;
    }, { timeout: 30000, interval: 250, label: 'reloaded guest catches up to chain height' });
    const dhAfterReload = await debugStats(host);
    assert(dhAfterReload.confirmedEpoch + 1 >= beforeReloadHost.confirmedEpoch, 'chain height did not regress during guest reload');
    driver = startDriver([host, guest], { intervalMs: 240, label: 's1b' });
    await waitFor(async () => {
      const dh = await debugStats(host);
      return dh && (dh.nonEmptyPayloadCounts || [])[1] > guestCountBefore;
    }, { timeout: 30000, interval: 300, label: 'reloaded guest continues submitting non-empty pid 1 payloads' });
    const countsAfterReload = (await debugStats(host)).nonEmptyPayloadCounts;
    assert(countsAfterReload[1] > guestCountBefore, `reloaded guest pid 1 payloads continued (${guestCountBefore} -> ${countsAfterReload[1]} confirmed blocks)`);

    // ---------- Scenario 1 continued: convergence, canvas, settlement ----------
    let converged = null;
    await waitFor(async () => {
      const ds = await Promise.all(pages.map((pg) => debugStats(pg)));
      if (ds.every((d) => d && d.confirmedEpoch >= 0)) {
        if (ds.every((d) => d.confirmedEpoch === ds[0].confirmedEpoch && d.confirmedRootHex && d.confirmedRootHex === ds[0].confirmedRootHex)) {
          converged = ds[0];
          return true;
        }
      }
      return false;
    }, { timeout: 45000, interval: 120, label: '3 pages converge on same confirmedEpoch + confirmedRootHex' });
    assert(converged && /^[0-9a-f]{64}$/.test(converged.confirmedRootHex), `3 pages agree on confirmedEpoch=${converged.confirmedEpoch} root=${converged.confirmedRootHex.slice(0, 12)}…`);
    const hostHudTitle = await host.eval(`(() => {
      const el = document.getElementById('chain-native-hud');
      return el ? (el.getAttribute('title') || '') : '';
    })()`);
    assert(hostHudTitle.includes('同机故障域') && hostHudTitle.includes('补位'),
      `host chain HUD exposes fault-domain tooltip (got "${hostHudTitle}")`);

    // Canvas sanity: at least one board/minigame canvas has non-empty pixels drawn.
    const canvasInk = await Promise.all(pages.map((pg) => pg.eval(`(() => {
      const list = [...document.querySelectorAll('canvas')];
      for (const c of list) {
        try {
          const ctx = c.getContext('2d');
          const img = ctx.getImageData(0, 0, c.width, c.height).data;
          let nonZero = 0;
          for (let i = 3; i < img.length; i += 400) if (img[i] !== 0) nonZero += 1;
          if (nonZero > 0) return true;
        } catch { /* ignore */ }
      }
      return false;
    })()`)));
    assert(canvasInk.every(Boolean), 'board/minigame canvas shows drawn pixels on all 3 pages');

    // Wait for bank settlement.
    await waitFor(async () => {
      const cur = await sessionJson(base, sid);
      return cur && cur.session && cur.session.status === 'settled';
    }, { timeout: 150000, interval: 600, label: 'bank session settled' });
    await waitFor(async () => {
      for (const pg of pages) {
        const s = await pg.eval(`(() => {
          const ss = window.__p2pApp.session;
          return !!ss && (ss.debugStats().bankSettled === true || !!(ss.chainStatus && ss.chainStatus.bankSettled));
        })()`);
        if (!s) return false;
      }
      return true;
    }, { timeout: 20000, interval: 300, label: 'all 3 pages observe bankSettled' });
    assert(true, 'all 3 pages observed settlement (bankSettled === true)');
    await waitFor(async () => {
      for (const pg of pages) {
        const ok = await pg.eval(`(() => {
          const el = document.getElementById('chain-settlement-card');
          return !!(el && !el.classList.contains('hidden') && el.textContent.includes('ChainBank') && el.textContent.includes('天梯'));
        })()`);
        if (!ok) return false;
      }
      return true;
    }, { timeout: 15000, interval: 250, label: 'ChainBank settlement detail card visible with ladder info on all 3 pages' });
    assert(true, 'ChainBank settlement detail card rendered on all 3 pages (human payouts, miner rewards, fee, ladder, balance)');

    const settled = await sessionJson(base, sid);
    const st = settled.session || {};
    if (st.result !== 0) {
      console.log(`  info - unexpected settle: result=${st.result} winnerSeat=${st.winnerSeat} settledEpoch=${st.settledEpoch} violations=${JSON.stringify(st.playerViolations || [])}`);
      for (const pg of pages) {
        console.log(`  info - ${pg.name}: ${JSON.stringify(await debugStats(pg))}`);
      }
    }
    assert(st.result === 0, `settlement result is NORMAL (result=${st.result})`);
    assert(Number.isInteger(st.winnerSeat) && st.winnerSeat >= 0 && st.winnerSeat < seatIds.length, `winnerSeat=${st.winnerSeat} is a valid human seat`);
    const payouts = Array.isArray(st.poolPayouts) ? st.poolPayouts : [];
    const payoutSum = payouts.reduce((acc, r) => acc + BigInt(r.amount), 0n);
    const seatPubkeys = st.seatPubkeys || [];
    assert(payouts.length === 1 && payoutSum === poolBefore && poolBefore > 0n,
      `pool payout conserves stake pool: ${payoutSum} == playerPool ${poolBefore}`);
    assert(payouts[0].pubkey === seatPubkeys[st.winnerSeat], 'winner seat pubkey receives the entire pool');

    // Ledger-level conservation: human account deltas from just-before-settle equal
    // pool payout + miner reward credits + miner-budget refund (if that account is the refund target).
    const ledger = ctx.app.chainBank && ctx.app.chainBank.ledger;
    const settlement = ledger && st.settledKey ? ledger.settlements.get(st.settledKey) : null;
    assert(!!settlement, 'ledger stored the settlement record');
    const credits = Array.isArray(settlement.credits) ? settlement.credits : [];
    const creditsByPk = new Map();
    for (const c of credits) creditsByPk.set(c.pubkey, (creditsByPk.get(c.pubkey) || 0n) + BigInt(c.amount));
    const creditSum = [...creditsByPk.values()].reduce((acc, v) => acc + v, 0n);
    assert(creditSum === BigInt(settlement.totalReward || '0'), `miner reward credits conserve totalReward (${creditSum} == ${settlement.totalReward})`);
    const payoutByPk = new Map();
    for (const r of payouts) payoutByPk.set(r.pubkey, (payoutByPk.get(r.pubkey) || 0n) + BigInt(r.amount));
    const refundPk = st.funderPubkey || st.hostPubkey;
    const hostRefund = BigInt(settlement.hostRefund || '0');
    for (const a of initialAccounts) {
      const curAcct = ledger.accounts.get(a.pubkey);
      const nowBal = curAcct ? curAcct.balance : 0n;
      const expectedDelta = (payoutByPk.get(a.pubkey) || 0n)
        + (creditsByPk.get(a.pubkey) || 0n)
        + (a.pubkey === refundPk ? hostRefund : 0n);
      const actualDelta = nowBal - (preSettleAccounts.get(a.pubkey) || 0n);
      assert(actualDelta === expectedDelta,
        `account delta matches payout+credits+refund for pid ${a.pid.slice(0, 8)}… (delta ${actualDelta}, expected ${expectedDelta})`);
    }
    const afterAccounts = [];
    for (const pid of pids) {
      const r = await httpJson(base, 'GET', `/api/chain/bank/account?playerId=${encodeURIComponent(pid)}`);
      afterAccounts.push({ pid, balance: BigInt(r.data.balance || '0') });
    }
    const winnerPid = st.winnerSeat === 0 ? hostPid : guestPid;
    const winnerIdx = pids.indexOf(winnerPid);
    assert(afterAccounts[winnerIdx].balance >= initialAccounts[winnerIdx].balance - stakePerPlayer,
      'winner account balance reflects pool payout');

    // Ladder: exactly one match record for rootMatchId (idempotent, no duplicate award).
    const ladderFile = path.join(ctx.tmpDir, 'ladder.json');
    let ladderMatch = null;
    await waitFor(() => {
      try {
        const raw = JSON.parse(fs.readFileSync(ladderFile, 'utf8'));
        const hits = (raw.matches || []).filter((m) => m.matchId === st.rootMatchId);
        ladderMatch = hits.length === 1 ? hits[0] : { hits: hits.length };
        return hits.length === 1 && Array.isArray(ladderMatch.results);
      } catch { return false; }
    }, { timeout: 15000, interval: 200, label: `ladder match ${st.rootMatchId} persisted once` });
    assert(ladderMatch.results.some((r) => r.isWinner === true && r.playerId === winnerPid),
      `ladder recorded matchId=${st.rootMatchId} once with the human winner`);

    // Duplicate settlement submission must be idempotent (duplicate:true, no balance/ladder change).
    const settlePayload = await host.eval('window.__lastSettlePayload || null').catch(() => null)
      || await guest.eval('window.__lastSettlePayload || null').catch(() => null);
    assert(!!settlePayload && typeof settlePayload.endBlock === 'string' && Array.isArray(settlePayload.blocks),
      `captured settle payload (endBlock ${settlePayload && settlePayload.endBlock ? settlePayload.endBlock.length / 2 : 0}B, blocks ${settlePayload && Array.isArray(settlePayload.blocks) ? settlePayload.blocks.length : 0})`);
    const hostToken = await host.eval('(window.__p2pApp.api && window.__p2pApp.api.token) || (window.__p2pApp.lobby && window.__p2pApp.lobby.token) || ""');
    const dup = await httpJson(base, 'POST', `/api/chain/bank/session/${sid}/settle`, { token: hostToken, body: settlePayload });
    assert(dup.status === 200 && dup.data && dup.data.duplicate === true,
      `duplicate /settle returns duplicate:true (status ${dup.status})`);
    for (let i = 0; i < pids.length; i += 1) {
      const r = await httpJson(base, 'GET', `/api/chain/bank/account?playerId=${encodeURIComponent(pids[i])}`);
      assert(BigInt(r.data.balance || '0') === afterAccounts[i].balance, `balance unchanged after duplicate settle (${pids[i].slice(0, 8)}…)`);
    }
    const rawAfterDup = JSON.parse(fs.readFileSync(ladderFile, 'utf8'));
    assert((rawAfterDup.matches || []).filter((m) => m.matchId === st.rootMatchId).length === 1, 'ladder still has exactly one match record after duplicate settle');
    console.log(`  info - settled: result=NORMAL winnerSeat=${st.winnerSeat} pool=${poolBefore} totalReward=${settlement.totalReward} hostRefund=${settlement.hostRefund}`);
  } finally {
    if (driver) await driver.stop();
  }
  for (const pg of pages) {
    await pg.eval(`(() => { if (window.__p2pApp && window.__p2pApp.leaveRoom) window.__p2pApp.leaveRoom(); return true; })()`).catch(() => {});
  }
}

async function runScenario4(ctx) {
  console.log('--- Scenario 4: URL gates (?chain=0 legacy local, default / local chain-native, ?chain=1 demo) ---');
  const { base, pages } = ctx;
  const cdpPort = pages[0].cdpPort;
  const tabs = [];
  try {
    // 4a. ?chain=0 -> legacy LocalSession
    const legacy = await openNewTab(cdpPort, 's4-legacy');
    tabs.push(legacy);
    await legacy.goto(base + '/?chain=0');
    await legacy.waitFor(`!!document.getElementById('btn-local') && window.__p2pApp && window.__p2pApp.screen === 'home'`, '?chain=0 home', 20000);
    await muteAudio(legacy);
    await legacy.eval(`document.getElementById('btn-local').click(); true`);
    await legacy.waitFor(`(() => { const s = window.__p2pApp.session; return !!(s && s.isChainNative !== true); })()`, '?chain=0 local starts legacy LocalSession', 15000);
    assert(true, '?chain=0 local start uses legacy LocalSession (isChainNative !== true)');
    await closeTab(legacy);
    tabs.pop();

    // 4b. default / -> local chain-native with 4 local miners and 2 human pids
    const local = await openNewTab(cdpPort, 's4-local');
    tabs.push(local);
    await local.goto(base + '/');
    await local.waitFor(`!!document.getElementById('btn-local') && window.__p2pApp && window.__p2pApp.screen === 'home'`, 'default / home', 20000);
    await muteAudio(local);
    assert(await local.eval(`document.getElementById('local-humans').value === '2'`), 'default local form has 2 human players');
    await local.eval(`document.getElementById('btn-local').click(); true`);
    await local.waitFor(`(() => {
      const s = window.__p2pApp.session;
      return !!(s && s.isChainNative === true && s.mode === 'local');
    })()`, 'default / local starts chain-native LocalSession', 30000);
    const localDriver = startLocalDriver(local, { intervalMs: 220 });
    try {
      await waitFor(async () => {
        const d = await debugStats(local);
        return !!(d && d.mode === 'local' && d.confirmedEpoch >= 3 && d.localMinerCount === 4);
      }, { timeout: 45000, interval: 300, label: 'default local chain-native confirmedEpoch>=3 && localMinerCount===4' });
      const dLocal = await debugStats(local);
      assert(dLocal.localMinerCount === 4, `default / local chain has localMinerCount=${dLocal.localMinerCount}`);
      const hud = await local.eval(`(() => { const el = document.getElementById('chain-native-hud'); return el ? el.textContent : ''; })()`);
      assert(hud.includes('本地') || hud.includes('4'), `local HUD mentions 本地/4 (${hud})`);
      await waitFor(async () => {
        const d = await debugStats(local);
        const c = (d && d.nonEmptyPayloadCounts) || [];
        return c[0] >= 1 && c[1] >= 1;
      }, { timeout: 30000, interval: 300, label: 'local two human pids both have non-empty confirmed payloads' });
      const cLocal = (await debugStats(local)).nonEmptyPayloadCounts;
      assert(cLocal[0] >= 1 && cLocal[1] >= 1, `local two-human inputs entered confirmed payloads for pid0/pid1 (${JSON.stringify(cLocal.slice(0, 2))})`);
    } finally {
      await localDriver.stop();
    }
    await closeTab(local);
    tabs.pop();

    // 4c. ?chain=1 -> legacy demo flag, shouldUseChainParty false, no auto ChainPartySession
    const demo = await openNewTab(cdpPort, 's4-demo');
    tabs.push(demo);
    await demo.goto(base + '/?chain=1');
    await demo.waitFor(`!!document.getElementById('btn-create') && window.__p2pApp && window.__p2pApp.screen === 'home'`, '?chain=1 home', 20000);
    const demoInfo = await demo.eval(`(async () => {
      const mod = await import('/js/game/chain-party-session.js');
      const app = window.__p2pApp;
      return { chainMode: app.chainMode === true, should: mod.shouldUseChainParty(), hasSession: !!app.session };
    })()`);
    assert(demoInfo.chainMode === true && demoInfo.should === false && demoInfo.hasSession === false,
      `?chain=1 keeps chainMode demo flag, shouldUseChainParty()=false, no auto ChainPartySession (${JSON.stringify(demoInfo)})`);
    await closeTab(demo);
    tabs.pop();
  } finally {
    for (const t of tabs) await closeTab(t).catch(() => {});
  }
}

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function startSubpathStaticServer(siteRoot) {
  const misses = [];
  const rootAbs = path.resolve(siteRoot);
  const prefix = '/pummel-sub/';
  const srv = http.createServer((req, res) => {
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(u.pathname);
      if (!pathname.startsWith(prefix)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      let rel = pathname.slice(prefix.length);
      if (!rel || rel.endsWith('/')) rel += 'index.html';
      const full = path.resolve(rootAbs, rel);
      if (full !== rootAbs && !full.startsWith(rootAbs + path.sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('forbidden');
        return;
      }
      fs.readFile(full, (err, buf) => {
        if (err) {
          misses.push(pathname);
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('404');
          return;
        }
        res.writeHead(200, { 'Content-Type': STATIC_MIME[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(buf);
      });
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('error');
    }
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port, misses }));
  });
}

async function runScenario5(ctx) {
  console.log('--- Scenario 5: static subpath deploy (/pummel-sub/) local chain Worker smoke ---');
  const siteRoot = path.join(ROOT, 'deploy-site');
  for (const rel of ['index.html', 'js/chain-party-worker.js', 'js/game/chain-party-session.js', 'chain/party-worker-core.js', 'chain/party-engine.js', 'chain/consensus.js', 'chain/party-router.js', 'chain/party-player-driver.js', 'chain/party-input.js', 'chain/verify-cache.js', 'shared/bot-policy.js']) {
    assert(fs.existsSync(path.join(siteRoot, rel)), `deploy-site/${rel} exists (run npm run build:site)`);
  }
  const { server, port, misses } = await startSubpathStaticServer(siteRoot);
  const cdpPort = ctx.pages[0].cdpPort;
  let tab = null;
  try {
    tab = await openNewTab(cdpPort, 's5-subpath');
    await tab.goto(`http://127.0.0.1:${port}/pummel-sub/`);
    await tab.waitFor(`!!document.getElementById('btn-local') && !!window.__p2pApp && window.__p2pApp.screen === 'home'`, 'subpath static home loaded offline', 25000);
    await muteAudio(tab);
    await tab.eval(`document.getElementById('btn-local').click(); true`);
    await tab.waitFor(`(() => {
      const s = window.__p2pApp.session;
      return !!(s && s.isChainNative === true && s.mode === 'local');
    })()`, 'subpath local chain-native session created', 30000);
    const driver = startLocalDriver(tab, { intervalMs: 240 });
    try {
      await waitFor(async () => {
        const d = await debugStats(tab);
        return !!(d && d.confirmedEpoch >= 2 && d.localMinerCount === 4);
      }, { timeout: 45000, interval: 300, label: 'subpath local chain Worker confirmedEpoch>=2 && localMinerCount===4' });
    } finally {
      await driver.stop();
    }
    const d5 = await debugStats(tab);
    assert(d5 && d5.isChainNative !== false && d5.confirmedEpoch >= 2 && d5.localMinerCount === 4,
      `subpath Worker confirmedEpoch=${d5.confirmedEpoch} localMinerCount=${d5.localMinerCount} with no /pummel-sub/ asset 404s`);
    const assetErrors = (tab.errors || []).filter((e) => /pummel-sub|Failed to load resource|Importing a module script failed|chain\/party|shared\/bot-policy/i.test(String(e)));
    assert(assetErrors.length === 0, `no Worker/module import errors in subpath deploy (${assetErrors.slice(0, 3).join(' | ') || 'clean'})`);
    assert(misses.filter((m) => /\.(js|json|html|css)$/.test(m)).length === 0, `static server served every /pummel-sub/ module without 404 (misses: ${misses.join(',') || 'none'})`);
  } finally {
    if (tab) await closeTab(tab);
    await new Promise((resolve) => { try { server.close(resolve); } catch { resolve(); } });
  }
}

async function main() {
  const browser = findBrowser();
  if (!browser || typeof WebSocket !== 'function') {
    console.log('[e2e-chain-party] SKIP: requires Chrome/Edge/Chromium + Node >= 22 (global WebSocket).');
    return 'SKIP';
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-e2e-chain-party-'));
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: crypto.randomBytes(24).toString('hex') },
    rateLimit: { enabled: false },
    log: { level: 'silent' },
    identity: { file: path.join(tmpDir, 'identity.json') },
    ladder: { file: path.join(tmpDir, 'ladder.json'), minMatchMs: 0 },
    chainBank: {
      enabled: true,
      walFile: path.join(tmpDir, 'chain-bank.wal.jsonl'),
      treasuryKeyFile: path.join(tmpDir, 'treasury.json'),
    },
  });
  const app = createApp(cfg, { logger: silentLogger });
  let addr;
  try { addr = await listen(app); } catch (err) { fs.rmSync(tmpDir, { recursive: true, force: true }); throw err; }
  const BASE = `http://127.0.0.1:${addr.port}`;
  console.log(`[e2e-chain-party] server up on ${BASE} (browser: ${path.basename(browser)})`);

  const chromes = [];
  const profiles = [];
  const pages = [];
  const cleanup = async () => {
    for (const p of pages) { try { p.ws.close(); } catch { /* ignore */ } }
    for (const c of chromes) { try { c.kill(); } catch { /* ignore */ } }
    await sleep(400);
    for (const c of chromes) { try { c.kill('SIGKILL'); } catch { /* ignore */ } }
    try { await app.close(); } catch { /* ignore */ }
    for (const d of profiles) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  const startedAt = Date.now();
  try {
    const names = ['host', 'guest', 'spec'];
    const cdpPorts = await Promise.all(names.map(() => freePort()));
    const launches = await Promise.all(names.map((name, i) => launchChromeCdp({
      binary: browser,
      name,
      cdpPort: cdpPorts[i],
      profilePrefix: `p2p-chain-party-${name}-`,
      chromeArgs,
      register: ({ child, dir }) => { chromes.push(child); profiles.push(dir); },
    })));
    const launchedPages = await Promise.all(launches.map((l, i) => connectFirstPage(l.target, names[i], cdpPorts[i])));
    pages.push(...launchedPages);

    const ctx = { base: BASE, pages: launchedPages, app, tmpDir, browser };
    await runScenario1(ctx);
    await runScenario4(ctx);
    await runScenario5(ctx);

    console.log(`[e2e-chain-party] PASS in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  } catch (err) {
    console.error('[e2e-chain-party] FAIL:', err && err.stack ? err.stack : err);
    for (const pg of pages) {
      try { console.log(`  info - ${pg.name}: ${JSON.stringify(await debugStats(pg))}`); } catch { /* ignore */ }
      if (pg.errors && pg.errors.length) console.error(`  page ${pg.name} errors:\n    ` + pg.errors.slice(-12).join('\n    '));
    }
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

await main();