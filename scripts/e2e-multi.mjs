// 3-browser E2E: multiplayer room with 3 real Chrome instances + relay-only path.
//
// Scenario A (spectator / late join):
//   host + guest1 start a 2-player game; guest2 joins mid-game via ?relay=1 and
//   becomes a spectator: enters the party view, sees the 2 active players, gets a
//   live sync after the host rolls, shows the spectator hint and no action buttons,
//   and never opens a WebRTC DataChannel (all traffic via signaling relay).
//
// Scenario B (3 humans, one relay-only):
//   host + guest1 + guest2(?relay=1) join the lobby before the game starts, host
//   starts a 3-player game. guest2 stays relay-only (links=0, open=0), the room
//   syncs to all three, turns are driven through the real UI on the page that owns
//   the current seat until guest2's turn, guest2's roll intent is carried over the
//   relay and applied by the host, state converges on all three clients, the
//   end-of-round minigame starts, guest2's mgInput and mgsync also flow over the
//   relay, and after the minigame finishes everyone converges on round 2.
//
// Legacy host-authoritative relay/spectator coverage: every navigation explicitly opts out of the\n// default chain-native party with ?chain=0 (chain-native E2E lives in scripts/e2e-chain-party.mjs).\n//\n// Usage: npm run e2e:multi   (Node >= 22 + local Chrome/Edge/Chromium)
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchChromeCdp } from './lib/cdp-chrome.mjs';
import { createIsolatedStorageDir, isolatedServerEnv } from './lib/isolated-server-storage.mjs';
import { isForbiddenFetchPort } from '../src/server/port-policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 12000, interval = 150, label = 'condition' } = {}) {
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
  constructor(name, ws) {
    this.name = name;
    this.ws = ws;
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
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  waitFor(expr, label, timeout = 12000) {
    return waitFor(() => this.eval(expr), { timeout, label: `${this.name}: ${label}` });
  }
  key(type, code, key, vk) {
    return this.send('Input.dispatchKeyEvent', { type, code, key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  }
}

function chromeArgs(cdpPort, profileDir) {
  return [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--mute-audio', '--window-size=1280,900',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${cdpPort}`, '--remote-allow-origins=*', `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
}

// The CDP wait/relaunch lives in scripts/lib/cdp-chrome.mjs (30s deadline, one relaunch on timeout).
async function connectFirstPage(target, name) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('ws open failed')); });
  const page = new Page(name, ws);
  await page.init();
  return page;
}

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log('[e2e-multi] SKIP: no Chrome/Edge/Chromium found. Set CHROME_PATH to run.');
    return 'SKIP';
  }
  if (typeof WebSocket !== 'function') {
    console.log('[e2e-multi] SKIP: Node >= 22 (global WebSocket) is required.');
    return 'SKIP';
  }

  const port = await freePort();
  const cdpPorts = [await freePort(), await freePort(), await freePort()];
  const BASE = `http://127.0.0.1:${port}`;
  const SECRET = crypto.randomBytes(24).toString('hex');

  const serverLog = [];
  const storageDir = createIsolatedStorageDir('p2p-e2e-store-');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: isolatedServerEnv({ ...process.env, P2P_HOST: '127.0.0.1', P2P_PORT: String(port), P2P_SECRET: SECRET, P2P_LOG_LEVEL: 'warn' }, storageDir),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => serverLog.push(String(d)));
  server.stderr.on('data', (d) => serverLog.push(String(d)));

  const profiles = [storageDir];
  const chromes = [];
  const pages = [];
  const cleanup = async () => {
    for (const p of pages) { try { p.ws.close(); } catch { /* ignore */ } }
    for (const c of chromes) { try { c.kill(); } catch { /* ignore */ } }
    try { server.kill(); } catch { /* ignore */ }
    await sleep(500);
    for (const dir of profiles) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  };

  const summary = (pg) => pg.eval(`(() => {
    const a = window.__p2pApp;
    const s = a.session && a.session.state;
    if (!s) return null;
    const m = a.mesh;
    return {
      screen: a.screen, mode: a.session.mode, lastEventId: s.lastEventId, phase: s.phase, round: s.round,
      currentSeat: s.currentSeat, turnPhase: s.turn.phase,
      players: s.players.map((p) => ({ id: p.id, name: p.name, pos: p.pos, coins: p.coins, trophies: p.trophies, isBot: p.isBot, items: p.items.length })),
      mg: a.session.mg ? { id: a.session.mg.id, index: a.session.mg.index, t: a.session.mg.snapshot ? a.session.mg.snapshot.t : 0 } : null,
      stats: m && typeof m.stats === 'function' ? m.stats() : null,
    };
  })()`);

  const clickButton = (pg, text) => pg.eval(`(() => {
    const b = [...document.querySelectorAll('#action-panel button')].find((x) => x.textContent.includes(${JSON.stringify(text)}));
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`);

  const waitBtn = (pg, text, timeout = 8000) => pg.waitFor(
    `[...document.querySelectorAll('#action-panel button')].some((x) => x.textContent.includes(${JSON.stringify(text)}) && !x.disabled)`,
    `button "${text}"`, timeout
  );

  try {
    await waitFor(async () => { try { const r = await fetch(BASE + '/api/health'); return r.ok; } catch { return false; } }, { label: 'server health', timeout: 10000 });
    console.log(`[e2e-multi] server up on ${BASE} (browser: ${path.basename(browser)})`);

    const pageNames = ['host', 'guest1', 'guest2'];
    const launches = await Promise.all(pageNames.map((name, i) => launchChromeCdp({
      binary: browser,
      name,
      cdpPort: cdpPorts[i],
      profilePrefix: `p2p-multi-${name}-`,
      chromeArgs,
      register: ({ child, dir }) => { chromes.push(child); profiles.push(dir); },
    })));
    const [host, guest1, guest2] = await Promise.all(launches.map((l, i) => connectFirstPage(l.target, pageNames[i])));
    pages.push(host, guest1, guest2);

    /* ------------------------- Scenario A: spectator ------------------------- */
    console.log('--- Scenario A: late joiner (relay-only) becomes spectator ---');
    await host.goto(BASE + '/?chain=0');
    await host.waitFor(`!!document.getElementById('btn-create')`, 'home loaded');
    await host.eval(`(() => {
      document.getElementById('nick').value = '房主Alice';
      document.getElementById('room-name').value = '观战验收房';
      document.getElementById('btn-create').click();
      return true;
    })()`);
    await host.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host lobby');
    const codeA = await host.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);
    assert(/^[A-Z0-9_-]{4,32}$/.test(codeA), `room A created (${codeA})`);

    await guest1.goto(BASE + '/?chain=0#room=' + codeA);
    await guest1.waitFor(`!!document.getElementById('join-code')`, 'guest1 home');
    await guest1.eval(`(() => {
      document.getElementById('nick').value = '访客Bob';
      document.getElementById('btn-join').click();
      return true;
    })()`);
    await guest1.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest1 lobby');
    await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2`, 'host sees 2 peers');

    await host.eval(`(() => {
      const b = [...document.querySelectorAll('#lobby-actions button')].find((x) => x.textContent.includes('开始游戏'));
      if (!b) throw new Error('start button missing');
      b.click();
      return true;
    })()`);
    await host.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'host' && !!window.__p2pApp.session.state`, 'host in party');
    await guest1.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest' && !!window.__p2pApp.session.state`, 'guest1 in party', 15000);
    console.log('  ok - 2-player game started before the spectator joins');

    // guest2 opens the invite link forced onto the relay-only path (?relay=1)
    await guest2.goto(BASE + '/?relay=1&chain=0#room=' + codeA);
    await guest2.waitFor(`!!document.getElementById('join-code')`, 'guest2 home with relay flag');
    const prefill = await waitFor(() => guest2.eval(`document.getElementById('join-code').value`), { label: 'invite prefill' });
    assert(prefill === codeA, 'invite link prefilled for guest2');
    await guest2.eval(`(() => {
      document.getElementById('nick').value = '观众Carol';
      document.getElementById('btn-join').click();
      return true;
    })()`);
    await guest2.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest' && !!window.__p2pApp.session.state`, 'late joiner entered party as spectator', 15000);
    const g2Spec = await summary(guest2);
    assert(g2Spec && g2Spec.players.length === 2, 'spectator sees the 2 active players');
    assert(await guest2.eval(`window.__p2pApp.lobby.peers.length === 3`), 'room lists 3 peers (2 players + spectator)');
    const titleA = await guest2.eval(`document.getElementById('party-title').textContent`);
    assert(titleA.includes('观战') && !titleA.includes('玩家'), `spectator title indicates 观战 (${titleA})`);
    const actionA = await guest2.eval(`document.getElementById('action-panel').textContent`);
    assert(actionA.includes('观战中'), 'spectator action panel shows spectator hint');
    assert(await guest2.eval(`document.querySelectorAll('#action-panel button').length === 0`), 'spectator has no action controls');
    await waitFor(async () => (await guest2.eval(`window.__p2pApp.mesh.stats()`)).relayRx > 0, { label: 'spectator received relayed sync', timeout: 6000 });
    const specStats = await guest2.eval(`window.__p2pApp.mesh.stats()`);
    assert(specStats.forceRelay === true && specStats.links === 0 && specStats.open === 0,
      `spectator stays relay-only (links=${specStats.links}, open=${specStats.open}, rx=${specStats.relayRx})`);
    const hostDuringSpec = await summary(host);
    assert(hostDuringSpec.players.length === 2 && hostDuringSpec.players.every((p) => !p.isBot), 'host gameplay unchanged by the spectator (2 humans, no ghost seat)');
    assert(!(await host.eval(`document.getElementById('party-title').textContent`)).includes('观战'), 'host title stays a player title');

    // host rolls: the resulting authoritative state reaches the spectator over the relay
    await waitBtn(host, '掷骰子');
    const beforeRollA = await summary(host);
    assert(await clickButton(host, '掷骰子'), 'host rolled while spectator watches');
    await waitFor(async () => (await summary(host)).lastEventId > beforeRollA.lastEventId, { label: 'host roll applied' });
    await waitFor(async () => {
      const h = await summary(host);
      const g = await summary(guest2);
      return g && g.lastEventId === h.lastEventId && JSON.stringify(g.players) === JSON.stringify(h.players);
    }, { label: 'spectator synced with host after roll', timeout: 8000 });
    assert(true, 'spectator received the live post-roll snapshot over relay');

    // reset all three pages to home for scenario B: drop stored resume tokens, then force a fresh document
    const resetUrl = BASE + '/?fresh=' + Date.now() + '&chain=0';
    for (const pg of [host, guest1, guest2]) {
      await pg.eval(`(() => { try { sessionStorage.clear(); localStorage.clear(); } catch { /* ignore */ } return true; })()`);
      await pg.goto(resetUrl);
    }
    for (const pg of [host, guest1, guest2]) await pg.waitFor(`!!document.getElementById('btn-create') && window.__p2pApp.screen === 'home'`, 'home reloaded');

    /* ------------------ Scenario B: 3 humans, one relay-only ------------------ */
    console.log('--- Scenario B: 3-player room with guest2 relay-only ---');
    await host.eval(`(() => {
      document.getElementById('nick').value = '房主Alice';
      document.getElementById('room-name').value = '三人中继房';
      document.getElementById('btn-create').click();
      return true;
    })()`);
    await host.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host lobby B');
    const codeB = await host.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);
    assert(/^[A-Z0-9_-]{4,32}$/.test(codeB), `room B created (${codeB})`);

    await guest1.goto(BASE + '/?chain=0#room=' + codeB);
    await guest1.waitFor(`!!document.getElementById('join-code')`, 'guest1 home B');
    await guest1.eval(`(() => {
      document.getElementById('nick').value = '访客Bob';
      document.getElementById('btn-join').click();
      return true;
    })()`);
    await guest1.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest1 lobby B');

    await guest2.goto(BASE + '/?relay=1&chain=0#room=' + codeB);
    await guest2.waitFor(`!!document.getElementById('join-code')`, 'guest2 home B');
    await guest2.eval(`(() => {
      document.getElementById('nick').value = '中继Carol';
      document.getElementById('btn-join').click();
      return true;
    })()`);
    await guest2.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest2 lobby B');
    await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 3 && document.getElementById('lobby-peers').textContent.includes('中继Carol')`, 'host sees 3 peers incl. Carol', 10000);
    await guest1.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 3 && document.getElementById('lobby-peers').textContent.includes('中继Carol')`, 'guest1 sees 3 peers');
    await guest2.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 3 && document.getElementById('lobby-peers').textContent.includes('访客Bob')`, 'guest2 sees 3 peers');
    assert(await guest2.eval(`window.__p2pApp.forceRelay === true && window.__p2pApp.mesh.stats().links === 0`), 'guest2 joined relay-only (no WebRTC links)');
    console.log('  ok - 3-browser lobby formed');

    await host.eval(`(() => {
      const b = [...document.querySelectorAll('#lobby-actions button')].find((x) => x.textContent.includes('开始游戏'));
      if (!b) throw new Error('start button missing (room B)');
      b.click();
      return true;
    })()`);
    await host.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'host' && window.__p2pApp.session.state?.players?.length === 3`, 'host in 3-player party');
    await guest1.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest' && window.__p2pApp.session.state?.players?.length === 3`, 'guest1 in 3-player party', 15000);
    await guest2.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest' && window.__p2pApp.session.state?.players?.length === 3`, 'guest2 in 3-player party', 15000);

    const init = await summary(host);
    assert(init.players.length === 3 && init.players.every((p) => !p.isBot), '3 human players on the board (no bots)');
    assert(init.players.some((p) => p.name.includes('房主Alice')) && init.players.some((p) => p.name.includes('访客Bob')) && init.players.some((p) => p.name.includes('中继Carol')), 'all three players present by name');
    const seatHost = init.players.findIndex((p) => p.name.includes('房主Alice'));
    const seatBob = init.players.findIndex((p) => p.name.includes('访客Bob'));
    const seatCarol = init.players.findIndex((p) => p.name.includes('中继Carol'));
    assert(seatHost >= 0 && seatBob >= 0 && seatCarol >= 0 && new Set([seatHost, seatBob, seatCarol]).size === 3, `seat mapping host=${seatHost} bob=${seatBob} carol=${seatCarol}`);
    const controllers = [];
    controllers[seatHost] = host;
    controllers[seatBob] = guest1;
    controllers[seatCarol] = guest2;

    await waitFor(async () => {
      const h = await summary(host); const b = await summary(guest1); const c = await summary(guest2);
      return JSON.stringify(b.players) === JSON.stringify(h.players) && JSON.stringify(c.players) === JSON.stringify(h.players) && b.lastEventId === h.lastEventId && c.lastEventId === h.lastEventId;
    }, { label: 'all 3 clients synced initially', timeout: 10000 });
    assert(true, 'all 3 clients agree on the initial state');
    const g2InitStats = await guest2.eval(`window.__p2pApp.mesh.stats()`);
    const hostInitStats = await host.eval(`window.__p2pApp.mesh.stats()`);
    assert(g2InitStats.forceRelay === true && g2InitStats.links === 0 && g2InitStats.open === 0, `guest2 has no WebRTC link (links=${g2InitStats.links}, open=${g2InitStats.open})`);
    assert(g2InitStats.relayRx > 0 && hostInitStats.relayTx > 0, `sync reached guest2 over relay (host tx=${hostInitStats.relayTx}, guest2 rx=${g2InitStats.relayRx})`);
    assert(!(await guest2.eval(`document.getElementById('party-title').textContent`)).includes('观战'), 'guest2 is an active player, not a spectator');
    assert((await guest2.eval(`document.getElementById('action-panel').textContent`)).length > 0, 'guest2 gets the normal action panel');

    const waitEventAfter = (beforeId, label, timeout = 10000) => waitFor(async () => {
      const s = await summary(host);
      return s && s.lastEventId > beforeId;
    }, { label, timeout, interval: 120 });

    // Drive the next seat phase through the real UI on whichever page owns it.
    async function driveTurn() {
      const s = await summary(host);
      if (!s || s.phase !== 'playing' || s.mg || s.turnPhase === 'minigame') return false;
      const pg = controllers[s.currentSeat];
      const seat = s.currentSeat;
      if (!pg) return false;
      if (s.turnPhase === 'shop') {
        await waitBtn(pg, '离开商店');
        const before = s.lastEventId;
        assert(await clickButton(pg, '离开商店'), `${pg.name} closes shop (seat ${seat})`);
        await waitEventAfter(before, 'shop closed');
        return true;
      }
      if (s.turnPhase === 'roll') {
        await waitBtn(pg, '掷骰子');
        const before = s.lastEventId;
        assert(await clickButton(pg, '掷骰子'), `${pg.name} rolls dice (seat ${seat})`);
        await waitEventAfter(before, `roll applied (seat ${seat})`);
        const after = await summary(host);
        if (after && after.turnPhase === 'shop' && after.currentSeat === seat) {
          await waitBtn(pg, '离开商店');
          const before2 = after.lastEventId;
          assert(await clickButton(pg, '离开商店'), `${pg.name} closes shop (seat ${seat})`);
          await waitEventAfter(before2, 'shop closed after roll');
        }
        return true;
      }
      return false;
    }

    // Advance play (host seat -> guest1 seat -> ...) until it is Carol's (relay-only) turn.
    let atCarol = false;
    for (let guard = 0; guard < 16; guard += 1) {
      const s = await summary(host);
      if (s.currentSeat === seatCarol && s.turnPhase === 'roll' && !s.mg) { atCarol = true; break; }
      if (s.phase !== 'playing') break;
      if (s.mg || s.turnPhase === 'minigame') {
        // A mid-round minigame tile interrupted turn order (random board outcome): let it
        // run to completion with idle inputs, dismiss the result overlay, then keep going.
        console.log('  info - mid-round minigame interrupted turn order; waiting for it to finish');
        await waitFor(async () => {
          const x = await summary(host);
          return !x.mg && x.turnPhase !== 'minigame';
        }, { label: 'interrupted minigame finished', timeout: 70000, interval: 400 });
        await host.eval(`(() => { const b = document.querySelector('#result-overlay button'); if (b) b.click(); return true; })()`);
        await waitFor(async () => {
          const x = await summary(host);
          // `summary()` exposes `turnPhase`; the old `turn` read was always
          // undefined, so this branch could only ever time out (latent since it
          // needs a random mid-round minigame tile to be reached at all).
          return x.turnPhase === 'roll' || x.turnPhase === 'shop';
        }, { label: 'turn resumed after interrupted minigame', timeout: 15000 });
        continue;
      }
      const ok = await driveTurn();
      if (!ok) break;
    }
    const sAtCarol = await summary(host);
    assert(atCarol, `guest2's turn reached via UI turns (round=${sAtCarol.round}, seat=${sAtCarol.currentSeat}, phase=${sAtCarol.turnPhase})`);

    // guest2 rolls: intent travels over the signaling relay, host applies, all converge.
    const g2StatsBefore = await guest2.eval(`window.__p2pApp.mesh.stats()`);
    const hostStatsBefore = await host.eval(`window.__p2pApp.mesh.stats()`);
    const beforeCarolRoll = await summary(host);
    await waitBtn(guest2, '掷骰子');
    assert(await clickButton(guest2, '掷骰子'), 'guest2 (relay-only) clicked roll');
    await waitEventAfter(beforeCarolRoll.lastEventId, 'guest2 roll intent applied by host', 8000);
    const g2StatsAfter = await guest2.eval(`window.__p2pApp.mesh.stats()`);
    const hostStatsAfter = await host.eval(`window.__p2pApp.mesh.stats()`);
    assert(g2StatsAfter.relayTx > g2StatsBefore.relayTx, `guest2 roll intent sent over relay (tx ${g2StatsBefore.relayTx} -> ${g2StatsAfter.relayTx})`);
    assert(hostStatsAfter.relayRx > hostStatsBefore.relayRx, `host received guest2 intent via relay (rx ${hostStatsBefore.relayRx} -> ${hostStatsAfter.relayRx})`);

    let sAfterCarol = await summary(host);
    if (sAfterCarol.turnPhase === 'shop' && sAfterCarol.currentSeat === seatCarol) {
      await waitBtn(guest2, '离开商店');
      const beforeShop = sAfterCarol.lastEventId;
      assert(await clickButton(guest2, '离开商店'), 'guest2 closed shop over relay');
      await waitEventAfter(beforeShop, 'guest2 shop closed');
      sAfterCarol = await summary(host);
    }
    await waitFor(async () => {
      const h = await summary(host); const b = await summary(guest1); const c = await summary(guest2);
      return b.lastEventId === h.lastEventId && c.lastEventId === h.lastEventId && JSON.stringify(b.players) === JSON.stringify(h.players) && JSON.stringify(c.players) === JSON.stringify(h.players);
    }, { label: 'guest2 roll synced to all three players', timeout: 10000 });
    const postRoll = await summary(host);
    assert(true, `all 3 clients converged after guest2's turn (round=${postRoll.round}, seat=${postRoll.currentSeat}, phase=${postRoll.turnPhase})`);

    // End of round 1 -> minigame. Keep driving if the turn did not end the round.
    let mgSeen = false;
    for (let guard = 0; guard < 6; guard += 1) {
      const s = await summary(host);
      if (s.mg || s.turnPhase === 'minigame') { mgSeen = true; break; }
      if (s.phase !== 'playing') break;
      const ok = await driveTurn();
      if (!ok) break;
    }
    let hMg = await summary(host);
    if (!mgSeen && hMg.phase === 'playing' && (hMg.turnPhase === 'minigame' || hMg.mg)) mgSeen = true;
    assert(mgSeen, `end-of-round minigame started (${hMg.mg?.id || '-'})`);
    await guest2.waitFor(`!!window.__p2pApp.session?.mg`, 'guest2 received minigame over relay', 8000);
    await guest1.waitFor(`!!window.__p2pApp.session?.mg`, 'guest1 received minigame', 8000);
    assert(true, 'minigame snapshot reached all three clients');

    // guest2's minigame input travels over the relay and host guestInputs reflects it.
    const carolId = await guest2.eval(`window.__p2pApp.lobby.peerId`);
    const hostGotLeft = `(() => {
      const s = window.__p2pApp.session;
      const i = s && s.guestInputs && s.guestInputs.get(${JSON.stringify(carolId)});
      return !!(i && i.left);
    })()`;
    const g2RxBeforeMg = (await guest2.eval(`window.__p2pApp.mesh.stats()`)).relayRx;
    await guest2.key('keyDown', 'KeyA', 'a', 65);
    await waitFor(() => host.eval(hostGotLeft), { label: 'guest2 mgInput over relay reached host', timeout: 5000 });
    assert(true, 'guest2 minigame input reached host over relay');
    const mgT0 = (await summary(guest2)).mg?.t ?? 0;
    await sleep(900);
    const mgT1 = (await summary(guest2)).mg?.t ?? 0;
    assert(mgT1 > mgT0, `mgsync over relay advances guest2 snapshot (t ${mgT0.toFixed(2)} -> ${mgT1.toFixed(2)})`);
    const g2RxAfterMg = (await guest2.eval(`window.__p2pApp.mesh.stats()`)).relayRx;
    assert(g2RxAfterMg > g2RxBeforeMg, `guest2 received relayed minigame frames (rx ${g2RxBeforeMg} -> ${g2RxAfterMg})`);
    await guest2.key('keyUp', 'KeyA', 'a', 65);
    await waitFor(async () => !(await host.eval(hostGotLeft)), { label: 'guest2 key release reached host', timeout: 5000 });
    assert(true, 'guest2 release over relay cleared host input');

    // Minigame runs to its time limit; afterwards everyone converges on round 2.
    await waitFor(async () => {
      const s = await summary(host);
      return s && !s.mg && s.turnPhase !== 'minigame';
    }, { label: 'minigame finished on host', timeout: 60000, interval: 400 });
    await sleep(500);
    for (const pg of [host, guest1, guest2]) {
      await pg.eval(`(() => { const b = document.querySelector('#result-overlay:not(.hidden) button'); if (b) b.click(); return true; })()`);
    }
    await waitFor(async () => {
      const h = await summary(host); const b = await summary(guest1); const c = await summary(guest2);
      return h.phase === 'playing' && h.round >= 2 && b.lastEventId === h.lastEventId && c.lastEventId === h.lastEventId &&
        JSON.stringify(b.players) === JSON.stringify(h.players) && JSON.stringify(c.players) === JSON.stringify(h.players);
    }, { label: 'all 3 players converged on round 2', timeout: 12000 });
    const finals = await summary(host);
    assert(finals.round >= 2 && finals.players.length === 3, `round advanced after minigame (round=${finals.round}) and 3 players remain`);

    const g2Final = await guest2.eval(`window.__p2pApp.mesh.stats()`);
    const hostFinal = await host.eval(`window.__p2pApp.mesh.stats()`);
    assert(g2Final.forceRelay === true && g2Final.links === 0 && g2Final.open === 0, `guest2 never created a WebRTC link (links=${g2Final.links}, open=${g2Final.open})`);
    assert(hostFinal.relayTx >= 1 && g2Final.relayTx >= 2 && g2Final.relayRx >= 1,
      `relay carried full duplex traffic (host tx=${hostFinal.relayTx}, guest2 tx=${g2Final.relayTx}, rx=${g2Final.relayRx})`);

    const errs = [...host.errors, ...guest1.errors, ...guest2.errors];
    assert(errs.length === 0, `no JS errors in any of the 3 pages (${errs.slice(0, 3).join(' | ')})`);
    console.log('[e2e-multi] PASS');
    return 'PASS';
  } catch (err) {
    console.error('[e2e-multi] FAILED:', err && err.stack ? err.stack : err);
    for (const p of pages) {
      if (p.errors.length) console.error(`--- page ${p.name} errors ---\n` + p.errors.slice(0, 10).join('\n'));
      try {
        console.error(`--- state ${p.name} --- ` + JSON.stringify(await p.eval(`(() => {
          const a = window.__p2pApp; const s = a.session && a.session.state;
          return { screen: a.screen, mode: a.session && a.session.mode, state: s ? { round: s.round, seat: s.currentSeat, turn: s.turn.phase, lastEventId: s.lastEventId, players: s.players.length } : null, mg: a.session && a.session.mg ? a.session.mg.id : null, stats: a.mesh && a.mesh.stats ? a.mesh.stats() : null };
        })()`)));
      } catch { /* ignore */ }
    }
    console.error('--- server log tail ---\n' + serverLog.join('').split('\n').slice(-15).join('\n'));
    return 'FAIL';
  } finally {
    await cleanup();
  }
}

const outcome = await main().catch((err) => { console.error(err); return 'FAIL'; });
process.exit(outcome === 'FAIL' ? 1 : 0);