// FX-budget E2E gate (optional, zero npm deps).
//
// The motion layer is decoration with a hard budget: ambient loops must stop on
// the chain demo page and on `?fx=off`, because infinite box-shadow /
// background-position animations starve the main thread that also runs the
// lockstep miner timers (measured: four parallel pages without the budget froze
// all four miners in FrozenAudit).
//
// This gate asserts the budget is actually applied in a real browser instead of
// trusting that the CSS/motion code paths agree:
//   - `?fx=off`      -> html[data-fx=off], zero infinite animations, no aura loop
//   - `/`            -> html[data-fx=full], at least one infinite animation, aura running
//   - `?chain=1`     -> html[data-fx=low], zero infinite animations (miner timers win)
//   - `?chain=1&fxboost=<ms>` -> #fx-boost click lifts to `full` for that long, then
//                       falls back to `low` on its own (chip state included)
//   - `?chain=1&fx=full` -> explicit override wins (visual acceptance only)
//   - `?chain=1&fx=low`  -> explicit low hides the boost chip
//
// Usage:
//   npm run e2e:motion
//   CHROME_PATH="/path/to/chrome" npm run e2e:motion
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
}

function chromeArgs(cdpPort, profileDir) {
  return [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--mute-audio', '--window-size=1280,900',
    // Software WebGL keeps the aura assertion meaningful on CI runners without a GPU.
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

/** Snapshot of everything the budget is supposed to control. */
const PROBE = `(() => {
  const el = document.getElementById('aura');
  const hasHandle = !!(el && el.__p2pAura && typeof el.__p2pAura.stop === 'function');
  const anims = (document.getAnimations ? document.getAnimations() : []);
  let infinite = 0;
  for (const a of anims) {
    const eff = a.effect;
    if (!eff || typeof eff.getTiming !== 'function') continue;
    if (eff.getTiming().iterations === Infinity) infinite += 1;
  }
  return {
    fx: document.documentElement.dataset.fx || null,
    infinite,
    total: anims.length,
    auraHandle: hasHandle,
    noWebgl: document.documentElement.classList.contains('no-webgl'),
    reduced: window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)').matches : false,
    homeReady: !!document.getElementById('btn-create'),
    boostBtn: document.querySelectorAll('#fx-boost').length,
  };
})()`;

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log('[e2e-motion] SKIP: no Chrome/Edge/Chromium found. Set CHROME_PATH to run this gate.');
    return 'SKIP';
  }
  if (typeof WebSocket !== 'function') {
    console.log('[e2e-motion] SKIP: Node >= 22 (global WebSocket) is required.');
    return 'SKIP';
  }

  const port = await freePort();
  const cdpPort = await freePort();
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
    console.log(`[e2e-motion] server up on ${BASE} (browser: ${path.basename(browser)})`);

    const launch = await launchChromeCdp({
      binary: browser,
      name: 'motion',
      cdpPort,
      profilePrefix: 'p2p-e2e-motion-',
      chromeArgs,
      register: ({ child, dir }) => { chromes.push(child); profiles.push(dir); },
    });
    const page = await connectFirstPage(launch.target, 'motion');
    pages.push(page);

    const probe = async (url, label) => {
      await page.goto(url);
      await page.waitFor(`!!document.getElementById('btn-create')`, `${label}: home loaded`);
      // Two frames so entrance animations exist and the budget class is committed.
      await sleep(350);
      const snap = await page.eval(PROBE);
      if (!snap || !snap.fx) throw new Error(`${label}: html[data-fx] missing`);
      return snap;
    };

    // 1. default page keeps the full show
    const full = await probe(BASE + '/', 'default');
    assert(full.fx === 'full', `default page runs html[data-fx=full] (got ${full.fx})`);
    assert(full.infinite > 0, `default page has ambient loops running (${full.infinite} infinite animations)`);
    assert(full.auraHandle || full.noWebgl,
      `default page paints the WebGL backdrop or fell back explicitly (handle=${full.auraHandle}, no-webgl=${full.noWebgl})`);
    assert(full.boostBtn === 0, `default page shows no boost control (got ${full.boostBtn})`);

    // 2. explicit opt-out kills every ambient loop and the backdrop
    const off = await probe(BASE + '/?fx=off', 'fx=off');
    assert(off.fx === 'off', `?fx=off sets html[data-fx=off] (got ${off.fx})`);
    assert(off.infinite === 0, `?fx=off leaves zero infinite animations (got ${off.infinite})`);
    assert(!off.auraHandle, '?fx=off never starts the aura loop');
    assert(off.boostBtn === 0, '?fx=off shows no boost control');

    // 3. the chain demo page defaults to the low budget: miner timers own the thread
    const chain = await probe(BASE + '/?chain=1&fxboost=1500', 'chain=1');
    assert(chain.fx === 'low', `?chain=1 defaults to html[data-fx=low] (got ${chain.fx})`);
    assert(chain.infinite === 0, `?chain=1 freezes every ambient loop (got ${chain.infinite} infinite animations)`);
    assert(chain.auraHandle || chain.noWebgl, '?chain=1 still paints one static backdrop frame (or falls back)');
    assert(chain.boostBtn === 1, `?chain=1 renders the #fx-boost control (got ${chain.boostBtn})`);

    // 3b. one click borrows the full show, then the chip falls back to low on its own
    const clicked = await page.eval(`(() => {
      const b = document.getElementById('fx-boost');
      if (!b) return null;
      b.click();
      return { fx: document.documentElement.dataset.fx, active: b.classList.contains('active'), text: b.textContent };
    })()`);
    assert(clicked && clicked.fx === 'full' && clicked.active,
      `#fx-boost click lifts the page to full and marks the chip active (fx=${clicked && clicked.fx}, text=${clicked && clicked.text})`);
    await sleep(250);
    const boosted = await page.eval(PROBE);
    assert(boosted.fx === 'full' && boosted.infinite > 0,
      `boosted chain page resumes ambient loops (got fx=${boosted.fx}, ${boosted.infinite} infinite animations)`);
    await page.waitFor(`document.documentElement.dataset.fx === 'low' && !document.querySelector('#fx-boost.active')`, 'boost auto-fallback to low', 10000);
    const reverted = await page.eval(PROBE);
    assert(reverted.fx === 'low' && reverted.infinite === 0,
      `boost auto-reverts to the low budget (got fx=${reverted.fx}, ${reverted.infinite} infinite animations)`);

    // 4. ...and the override still works for visual acceptance; explicit levels never show the chip
    const forced = await probe(BASE + '/?chain=1&fx=full', 'chain=1&fx=full');
    assert(forced.fx === 'full', `?chain=1&fx=full wins over the page default (got ${forced.fx})`);
    assert(forced.boostBtn === 0, '?chain=1&fx=full shows no boost control (already full)');
    const explicitLow = await probe(BASE + '/?chain=1&fx=low', 'chain=1&fx=low');
    assert(explicitLow.fx === 'low' && explicitLow.boostBtn === 0,
      `?chain=1&fx=low keeps low and hides the boost control (fx=${explicitLow.fx}, chip=${explicitLow.boostBtn})`);

    // 5. no page threw while toggling the budget
    for (const p of pages) assert(p.errors.length === 0, `${p.name} page had no JS errors${p.errors.length ? ': ' + p.errors.slice(0, 2).join(' | ') : ''}`);

    console.log('[e2e-motion] PASS');
    return 'PASS';
  } catch (err) {
    console.error('[e2e-motion] FAILED:', err && err.stack ? err.stack : err);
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
  console.error('[e2e-motion] FATAL', err);
  process.exitCode = 1;
});