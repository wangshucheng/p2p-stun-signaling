// Real-browser E2E smoke for pummel-p2p (optional, zero npm deps).
//
// Spawns the real server.js, two independent headless Chrome/Edge instances
// (simulating two machines) and drives the full online flow through Chrome
// DevTools Protocol: create room -> invite-link join -> lobby sync -> WebRTC
// DataChannel (or relay fallback) -> chat -> start game -> host roll -> guest
// intent roll -> minigame overlay + mgsync + guest input -> canvas paint check.
//
// Usage:
//   npm run e2e:browser
//   CHROME_PATH="/path/to/chrome" npm run e2e:browser
//
// Requires Node >= 22 (global WebSocket/fetch) and a local Chrome/Edge/Chromium.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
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

function startChrome(binary, cdpPort, profileDir) {
  return spawn(binary, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--mute-audio', '--window-size=1280,900',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${cdpPort}`, '--remote-allow-origins=*', `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: 'ignore' });
}

async function connectFirstPage(cdpPort, name) {
  await waitFor(async () => {
    try { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`); return r.ok; } catch { return false; }
  }, { label: `${name} chrome cdp`, timeout: 15000 });
  let target;
  await waitFor(async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
      return !!target;
    } catch { return false; }
  }, { label: `${name} page target`, timeout: 10000 });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('ws open failed')); });
  const page = new Page(name, ws);
  await page.init();
  return page;
}

async function meshDiag(pg) {
  return pg.eval(`(() => {
    const m = window.__p2pApp.mesh;
    if (!m) return null;
    const links = [...m.links.entries()].map(([id, l]) => ({
      id: id.slice(0, 8), dc: l.dc ? l.dc.readyState : null,
      pc: l.pc.connectionState, ice: l.pc.iceConnectionState, gather: l.pc.iceGatheringState,
      pending: l.pending.length, sig: l.pc.signalingState,
    }));
    return { me: m.peerId.slice(0, 8), host: (m.hostPeerId || '').slice(0, 8), running: m.running, seq: m.seq, links };
  })()`);
}

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log('[e2e-browser] SKIP: no Chrome/Edge/Chromium found. Set CHROME_PATH to run this smoke.');
    return 'SKIP';
  }
  if (typeof WebSocket !== 'function') {
    console.log('[e2e-browser] SKIP: Node >= 22 (global WebSocket) is required.');
    return 'SKIP';
  }

  const port = await freePort();
  const cdpHost = await freePort();
  const cdpGuest = await freePort();
  const BASE = `http://127.0.0.1:${port}`;
  const SECRET = crypto.randomBytes(24).toString('hex');

  const serverLog = [];
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, P2P_HOST: '127.0.0.1', P2P_PORT: String(port), P2P_SECRET: SECRET, P2P_LOG_LEVEL: 'warn' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => serverLog.push(String(d)));
  server.stderr.on('data', (d) => serverLog.push(String(d)));

  const profiles = [];
  const chromes = [];
  const pages = [];
  const cleanup = async () => {
    for (const p of pages) { try { p.ws.close(); } catch { /* ignore */ } }
    for (const c of chromes) { try { c.kill(); } catch { /* ignore */ } }
    try { server.kill(); } catch { /* ignore */ }
    await sleep(500);
    for (const dir of profiles) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  };

  try {
    await waitFor(async () => { try { const r = await fetch(BASE + '/api/health'); return r.ok; } catch { return false; } }, { label: 'server health', timeout: 10000 });
    console.log(`[e2e-browser] server up on ${BASE} (browser: ${path.basename(browser)})`);

    for (const [tag, cdp] of [['host', cdpHost], ['guest', cdpGuest]]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p2p-e2e-${tag}-`));
      profiles.push(dir);
      chromes.push(startChrome(browser, cdp, dir));
    }
    const [host, guest] = await Promise.all([connectFirstPage(cdpHost, 'host'), connectFirstPage(cdpGuest, 'guest')]);
    pages.push(host, guest);

    // 1. host creates room
    await host.goto(BASE + '/');
    await host.waitFor(`!!document.getElementById('btn-create')`, 'home loaded');
    await host.eval(`(() => {
      document.getElementById('nick').value = '房主Alice';
      document.getElementById('room-name').value = 'E2E验收房';
      document.getElementById('btn-create').click();
      return true;
    })()`);
    await host.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host lobby');
    const code = await host.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);
    assert(/^[A-Z0-9_-]{4,32}$/.test(code), `host created room ${code}`);

    // 2. guest joins through the invite link
    await guest.goto(BASE + '/#room=' + code);
    await guest.waitFor(`!!document.getElementById('join-code')`, 'home loaded');
    const prefill = await guest.waitFor(`document.getElementById('join-code').value`, 'invite prefill', 4000);
    assert(prefill === code, `invite link prefilled room code (${prefill})`);
    await guest.eval(`(() => {
      document.getElementById('nick').value = '访客Bob';
      document.getElementById('btn-join').click();
      return true;
    })()`);
    await guest.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest lobby');
    await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2 && document.getElementById('lobby-peers').textContent.includes('访客Bob')`, 'host sees 2 peers');
    await guest.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2 && document.getElementById('lobby-peers').textContent.includes('房主Alice')`, 'guest sees 2 peers');
    console.log('  ok - both lobbies list 2 peers');

    // 3. WebRTC DataChannel (relay fallback is acceptable but report which path is used)
    let dcMs = -1;
    const tLink = Date.now();
    try {
      await waitFor(async () => (await host.eval(`!!window.__p2pApp.mesh && window.__p2pApp.mesh.isOpen(window.__p2pApp.lobby.peers.find(p => p.peerId !== window.__p2pApp.lobby.peerId)?.peerId)`)) &&
        (await guest.eval(`!!window.__p2pApp.mesh && window.__p2pApp.mesh.isOpen(window.__p2pApp.mesh.hostPeerId)`)), { timeout: 15000, interval: 200, label: 'webrtc dc open' });
      dcMs = Date.now() - tLink;
    } catch { dcMs = -1; }
    if (dcMs >= 0) console.log(`  ok - WebRTC DataChannel open in ${dcMs}ms`);
    else {
      console.log('  info - WebRTC DataChannel not open (relay fallback carries messages); diagnostics:');
      console.log('    host:', JSON.stringify(await meshDiag(host)));
      console.log('    guest:', JSON.stringify(await meshDiag(guest)));
    }

    // 4. lobby chat guest -> host + echo
    await guest.eval(`(() => {
      document.getElementById('chat-input').value = '你好房主';
      document.querySelector('.chat-form').requestSubmit();
      return true;
    })()`);
    await host.waitFor(`document.getElementById('chat-log').textContent.includes('你好房主')`, 'host sees guest chat');
    await guest.waitFor(`document.getElementById('chat-log').textContent.includes('你好房主')`, 'guest sees own chat');
    console.log('  ok - lobby chat guest->host and echo');

    // 5. host starts the game
    await host.eval(`(() => {
      const b = [...document.querySelectorAll('#lobby-actions button')].find((x) => x.textContent.includes('开始游戏'));
      if (!b) throw new Error('start button missing');
      b.click();
      return true;
    })()`);
    await host.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'host' && !!window.__p2pApp.session.state`, 'host in party');
    await guest.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest' && !!window.__p2pApp.session.state`, 'guest in party with state', 15000);
    await host.waitFor(`document.getElementById('party-round').textContent.includes('第 1 轮')`, 'host round banner');
    console.log('  ok - both entered party view (host authoritative, guest synced)');

    const summary = (pg) => pg.eval(`(() => {
      const s = window.__p2pApp.session.state;
      return {
        phase: s.phase, round: s.round, currentSeat: s.currentSeat, turnPhase: s.turn.phase,
        players: s.players.map((p) => ({ id: p.id, name: p.name, pos: p.pos, coins: p.coins, trophies: p.trophies, isBot: p.isBot, items: p.items.length })),
        mg: window.__p2pApp.session.mg ? { id: window.__p2pApp.session.mg.id, index: window.__p2pApp.session.mg.index, t: window.__p2pApp.session.mg.snapshot?.t } : null,
      };
    })()`);

    let sHost = await summary(host);
    await waitFor(async () => {
      const g = await summary(guest);
      return JSON.stringify(g.players) === JSON.stringify(sHost.players);
    }, { label: 'guest state matches host' });
    assert(sHost.players.length === 2 && sHost.players.every((p) => !p.isBot), '2 human players on board');
    assert(sHost.phase === 'playing' && sHost.turnPhase === 'roll' && sHost.currentSeat === 0, 'round 1, seat 0 to roll');

    // 6. host rolls locally
    await host.eval(`(() => {
      const b = [...document.querySelectorAll('#action-panel button')].find((x) => x.textContent.includes('掷骰子'));
      if (!b) throw new Error('roll button missing on host');
      b.click();
      return true;
    })()`);
    await waitFor(async () => {
      const h = await summary(host);
      return h.currentSeat !== 0 || h.turnPhase === 'minigame' || h.mg;
    }, { label: 'host turn advanced after roll' });
    await sleep(400);
    sHost = await summary(host);
    const sGuest = await summary(guest);
    assert(JSON.stringify(sHost.players) === JSON.stringify(sGuest.players), 'guest board matches host after host roll');
    assert(sHost.players[0].pos > 0 || sHost.players[0].coins !== 10 || sHost.turnPhase === 'shop' || sHost.mg,
      `host pawn moved/changed (pos=${sHost.players[0].pos}, turnPhase=${sHost.turnPhase}, mg=${sHost.mg?.id || '-'})`);

    // 7. guest's turn: guest click -> intent over mesh -> host applies -> sync back
    if (sHost.turnPhase === 'roll' && sHost.currentSeat === 1) {
      await guest.waitFor(`[...document.querySelectorAll('#action-panel button')].some((x) => x.textContent.includes('掷骰子'))`, 'guest sees roll button');
      const before = JSON.stringify(sHost.players);
      await guest.eval(`(() => {
        const b = [...document.querySelectorAll('#action-panel button')].find((x) => x.textContent.includes('掷骰子'));
        b.click();
        return true;
      })()`);
      await waitFor(async () => {
        const h = await summary(host);
        return JSON.stringify(h.players) !== before || h.round > 1 || h.turnPhase === 'minigame' || h.mg;
      }, { label: 'guest roll applied by host' });
      await sleep(600);
      sHost = await summary(host);
      const sGuest2 = await summary(guest);
      assert(JSON.stringify(sHost.players) === JSON.stringify(sGuest2.players), 'guest board matches host after guest roll');
      console.log(`  ok - guest intent applied: round=${sHost.round} seat=${sHost.currentSeat} turnPhase=${sHost.turnPhase} mg=${sHost.mg?.id || '-'}`);
    } else {
      console.log(`  info - seat 1 not up next (turnPhase=${sHost.turnPhase} seat=${sHost.currentSeat}), skipping guest roll`);
    }

    // 8. minigame: overlay, mgsync ticks, guest input, painted canvas
    if (sHost.mg) {
      await host.waitFor(`!document.getElementById('mg-overlay').classList.contains('hidden')`, 'host minigame overlay shown', 5000);
      await guest.waitFor(`!document.getElementById('mg-overlay').classList.contains('hidden')`, 'guest minigame overlay shown', 5000);
      const t0 = (await summary(guest)).mg?.t ?? 0;
      await sleep(1200);
      const g1 = await summary(guest);
      const h1 = await summary(host);
      assert(g1.mg && g1.mg.id === h1.mg?.id && g1.mg.index === h1.mg?.index, `guest mg id/index matches host (${g1.mg?.id}#${g1.mg?.index})`);
      assert((h1.mg?.t ?? 0) > t0, `minigame sim advances on host (t ${t0.toFixed(2)} -> ${(h1.mg?.t ?? 0).toFixed(2)})`);
      assert((g1.mg?.t ?? 0) > t0, `mgsync advances on guest (t ${t0.toFixed(2)} -> ${(g1.mg?.t ?? 0).toFixed(2)})`);
      const bobId = await guest.eval(`window.__p2pApp.lobby.peerId`);
      await guest.key('keyDown', 'KeyA', 'a', 65);
      await sleep(350);
      const got = await host.eval(`(() => { const s = window.__p2pApp.session; const i = s.guestInputs.get(${JSON.stringify(bobId)}); return !!(i && i.left); })()`);
      await guest.key('keyUp', 'KeyA', 'a', 65);
      assert(got, 'guest minigame input reached host guestInputs');
      const painted = await guest.eval(`(() => { const c = document.getElementById('mg-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 400) if (d[i] !== 0) n++; return n > 50; })()`);
      assert(painted, 'guest minigame canvas is painted');
    } else {
      console.log('  info - no minigame yet after two turns (shop/extra-roll path)');
    }

    // 9. board canvas painted on both
    for (const [pg, nm] of [[host, 'host'], [guest, 'guest']]) {
      const painted = await pg.eval(`(() => { const c = document.getElementById('board-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 400) if (d[i] !== 0) n++; return n > 50; })()`);
      assert(painted, `${nm} board canvas is painted`);
    }

    const errs = [...host.errors, ...guest.errors];
    assert(errs.length === 0, `no JS errors in either page (${errs.slice(0, 3).join(' | ')})`);

    console.log(`[e2e-browser] PASS (${dcMs >= 0 ? 'WebRTC DC ' + dcMs + 'ms' : 'relay fallback'})`);
    return 'PASS';
  } catch (err) {
    console.error('[e2e-browser] FAILED:', err && err.stack ? err.stack : err);
    for (const p of pages) {
      if (p.errors.length) console.error(`--- page ${p.name} errors ---\n` + p.errors.slice(0, 10).join('\n'));
      try { console.error(`--- mesh diag ${p.name} --- ` + JSON.stringify(await meshDiag(p))); } catch { /* ignore */ }
    }
    console.error('--- server log tail ---\n' + serverLog.join('').split('\n').slice(-15).join('\n'));
    return 'FAIL';
  } finally {
    await cleanup();
  }
}

const outcome = await main().catch((err) => { console.error(err); return 'FAIL'; });
process.exit(outcome === 'FAIL' ? 1 : 0);