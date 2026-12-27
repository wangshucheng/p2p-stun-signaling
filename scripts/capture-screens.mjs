// Visual-acceptance screenshot capture (optional, zero npm deps).
//
// Boots the real server + two headless Chrome pages, drives the same flow the
// browser E2E uses (create room -> guest joins -> chat -> start game -> roll)
// with the `full` FX budget active, and writes PNG screenshots into
// docs/screenshots/ so the motion layer's look is reviewable from the repo
// without running a browser. The chain demo page keeps its `low` default (frozen
// ambient loops); screenshots here are the full-budget reference, not a change
// to that policy.
//
// Usage:
//   npm run screens:fx
//   node scripts/capture-screens.mjs --out=docs/screenshots
//   CHROME_PATH="/path/to/chrome" npm run screens:fx
//
// Requires Node >= 22 (global WebSocket/fetch) and a local Chrome/Edge/Chromium.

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
  async capture(file) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const buf = Buffer.from(data, 'base64');
    fs.writeFileSync(file, buf);
    return buf.length;
  }
}

function chromeArgs(cdpPort, profileDir) {
  return [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--mute-audio',
    '--window-size=1280,900', '--force-device-scale-factor=1', '--hide-scrollbars',
    // Software WebGL keeps the aura backdrop painted on machines without a GPU.
    '--enable-unsafe-swiftshader',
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
  const outArg = process.argv.find((a) => a.startsWith('--out='));
  const outDir = path.resolve(ROOT, outArg ? outArg.slice('--out='.length) : 'docs/screenshots');

  const browser = findBrowser();
  if (!browser) {
    console.log('[screens:fx] SKIP: no Chrome/Edge/Chromium found. Set CHROME_PATH to capture screenshots.');
    return 'SKIP';
  }
  if (typeof WebSocket !== 'function') {
    console.log('[screens:fx] SKIP: Node >= 22 (global WebSocket) is required.');
    return 'SKIP';
  }

  const port = await freePort();
  const cdpHost = await freePort();
  const cdpGuest = await freePort();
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

  try {
    await waitFor(async () => { try { const r = await fetch(BASE + '/api/health'); return r.ok; } catch { return false; } }, { label: 'server health', timeout: 10000 });
    fs.mkdirSync(outDir, { recursive: true });
    console.log(`[screens:fx] server up on ${BASE} (browser: ${path.basename(browser)}, out: ${path.relative(ROOT, outDir) || '.'})`);

    const launchSpecs = [['host', cdpHost], ['guest', cdpGuest]];
    const launches = await Promise.all(launchSpecs.map(([name, cdp]) => launchChromeCdp({
      binary: browser,
      name,
      cdpPort: cdp,
      profilePrefix: `p2p-screens-${name}-`,
      chromeArgs,
      register: ({ child, dir }) => { chromes.push(child); profiles.push(dir); },
    })));
    const [host, guest] = await Promise.all(launches.map((l, i) => connectFirstPage(l.target, launchSpecs[i][0])));
    pages.push(host, guest);

    const shots = [];
    const shot = async (page, name) => {
      const size = await page.capture(path.join(outDir, name));
      shots.push(name);
      console.log(`  ok - ${name} (${Math.round(size / 1024)} KB)`);
    };

    // 1. Home, default full budget (aura + breathing CTA + staggered cards).
    await host.goto(BASE + '/?fx=full');
    await host.waitFor(`!!document.getElementById('btn-create')`, 'home loaded');
    await sleep(1500);
    const fx = await host.eval(`document.documentElement.dataset.fx`);
    if (fx !== 'full') throw new Error(`home page did not keep data-fx=full (got ${fx})`);
    await shot(host, '01-home-fx-full.png');

    // 1b. Same screen with the FX budget switched off, for contrast.
    await host.goto(BASE + '/?fx=off');
    await host.waitFor(`!!document.getElementById('btn-create')`, 'home loaded (fx=off)');
    await sleep(400);
    await shot(host, '02-home-fx-off.png');

    // 2. Lobby: host creates a room, guest joins via invite link, guest chats.
    await host.goto(BASE + '/?fx=full');
    await host.waitFor(`!!document.getElementById('btn-create')`, 'home loaded again');
    await host.eval(`(() => {
      document.getElementById('nick').value = '房主 Alice';
      document.getElementById('room-name').value = '视觉验收房';
      document.getElementById('btn-create').click();
      return true;
    })()`);
    await host.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host lobby');
    const code = await host.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);

    await guest.goto(BASE + '/#room=' + code);
    await guest.waitFor(`!!document.getElementById('join-code')`, 'guest home loaded');
    await guest.waitFor(`document.getElementById('join-code').value === ${JSON.stringify(code)}`, 'invite prefill', 4000);
    await guest.eval(`(() => {
      document.getElementById('nick').value = '访客 Bob';
      document.getElementById('btn-join').click();
      return true;
    })()`);
    await guest.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest lobby');
    await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2`, 'host sees 2 peers');
    await guest.eval(`(() => {
      document.getElementById('chat-input').value = '今晚开黑，冲！';
      document.querySelector('.chat-form').requestSubmit();
      return true;
    })()`);
    await host.waitFor(`document.getElementById('chat-log').textContent.includes('今晚开黑')`, 'host sees guest chat');
    await sleep(900);
    await shot(host, '03-lobby-fx-full.png');

    // 3. Party: host starts the game, round 1 board with both players seated.
    await host.eval(`(() => {
      const b = [...document.querySelectorAll('#lobby-actions button')].find((x) => x.textContent.includes('开始游戏'));
      if (!b) throw new Error('start button missing');
      b.click();
      return true;
    })()`);
    await host.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'host' && !!window.__p2pApp.session.state`, 'host in party');
    await guest.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest' && !!window.__p2pApp.session.state`, 'guest in party with state', 15000);
    await host.waitFor(`document.getElementById('party-round').textContent.includes('第 1 轮')`, 'host round banner');
    await sleep(1200);
    await shot(host, '04-party-start-fx-full.png');

    // 4. After the host rolls: dice face + pawn hop + landing pulse (or the
    //    minigame/shop that the roll led to — whatever the real game shows).
    const rolled = await host.eval(`(() => {
      const b = [...document.querySelectorAll('#action-panel button')].find((x) => x.textContent.includes('掷骰子'));
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (rolled) {
      await sleep(1700);
      await shot(host, '05-party-after-roll-fx-full.png');
    } else {
      console.log('  info - roll button not available on host; skipped after-roll screenshot');
    }

    // 5. Mobile layout (390x844, touch controls visible) on the party screen.
    await host.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await host.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await sleep(900);
    await shot(host, '06-party-mobile-fx-full.png');
    await host.send('Emulation.clearDeviceMetricsOverride', {});
    await host.send('Emulation.setTouchEmulationEnabled', { enabled: false });

    for (const p of pages) {
      if (p.errors.length) throw new Error(`${p.name} page threw: ${p.errors.slice(0, 2).join(' | ')}`);
    }
    console.log(`[screens:fx] PASS (${shots.length} screenshots -> ${path.relative(ROOT, outDir)})`);
    return 'PASS';
  } catch (err) {
    console.error('[screens:fx] FAILED:', err && err.stack ? err.stack : err);
    for (const p of pages) {
      if (p.errors.length) console.error(`--- page ${p.name} errors ---\n` + p.errors.slice(0, 10).join('\n'));
    }
    if (serverLog.length) console.error('--- server log tail ---\n' + serverLog.join('').split('\n').slice(-12).join('\n'));
    process.exitCode = 1;
    return 'FAILED';
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error('[screens:fx] FATAL', err);
  process.exitCode = 1;
});