// Browser background-tab timer throttling gate for lockstep miners (zero npm deps).
//
// Deliberately launches Chrome WITHOUT --disable-background-timer-throttling /
// --disable-backgrounding-occluded-windows / --disable-renderer-backgrounding so
// Chromium applies its production hidden-tab window timer policy. A second tab is
// put in the background and must report document.hidden === true. Inside it:
//   - a plain window setInterval(100ms) counter is compared against
//   - a real RoomChainSession (autoTick, default workerTicker) running a real
//     same-origin Web Worker metronome driving MinerRuntime.tick on the main thread.
// Verifies worker-driven consensus ticks keep ~100ms cadence while window timers
// are throttled, and that close() stops the worker ticker completely.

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
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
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
  async init({ bringToFront = false } = {}) {
    await this.send('Runtime.enable');
    await this.send('Page.enable');
    if (bringToFront) await this.send('Page.bringToFront');
  }
  async goto(url) {
    await this.send('Page.navigate', { url });
    for (let i = 0; i < 100; i += 1) {
      try { if (await this.eval('document.readyState') === 'complete') return; } catch { /* navigating */ }
      await sleep(100);
    }
    throw new Error('navigation did not complete: ' + url);
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error('eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }
}

async function connectPage(wsUrl, name, opts) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('ws open failed'));
  });
  const p = new Page(name, ws);
  await p.init(opts);
  return p;
}

async function main() {
  const browser = findBrowser();
  if (!browser || typeof WebSocket !== 'function') {
    console.log('[e2e-ticker] SKIP: requires Chrome/Edge and Node >= 22 global WebSocket.');
    return;
  }
  const port = await freePort();
  const cdpPort = await freePort();
  const BASE = `http://127.0.0.1:${port}`;
  const SECRET = crypto.randomBytes(24).toString('hex');

  const storageDir = createIsolatedStorageDir('p2p-e2e-store-');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: isolatedServerEnv({ ...process.env, P2P_HOST: '127.0.0.1', P2P_PORT: String(port), P2P_SECRET: SECRET, P2P_LOG_LEVEL: 'warn' }, storageDir),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const resources = { chromes: [], dirs: [storageDir], pages: [] };
  const cleanup = async () => {
    for (const p of resources.pages) { try { p.ws.close(); } catch { /* ignore */ } }
    for (const c of resources.chromes) { try { c.kill(); } catch { /* ignore */ } }
    try { server.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(500);
    for (const c of resources.chromes) { try { c.kill('SIGKILL'); } catch { /* ignore */ } }
    for (const d of resources.dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  };

  try {
    const chrome = await launchChromeCdp({
      binary: browser,
      name: 'ticker',
      cdpPort,
      profilePrefix: 'p2p-ticker-profile-',
      chromeArgs: (cdp, dir) => [
        '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--mute-audio', '--window-size=1280,900',
        // Production throttling intentionally enabled (no --disable-background-timer-throttling).
        `--remote-debugging-port=${cdp}`, '--remote-allow-origins=*', `--user-data-dir=${dir}`,
        'about:blank',
      ],
      register: ({ child, dir }) => { resources.chromes.push(child); resources.dirs.push(dir); },
    });

    const front = await connectPage(chrome.target.webSocketDebuggerUrl, 'front', { bringToFront: true });
    resources.pages.push(front);
    await front.goto(`${BASE}/?fx=off`);

    const created = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${BASE}/?fx=off`)}`, { method: 'PUT' })).json();
    const back = await connectPage(created.webSocketDebuggerUrl, 'background-miner', { bringToFront: false });
    resources.pages.push(back);
    await back.goto(`${BASE}/?fx=off`);
    await fetch(`http://127.0.0.1:${cdpPort}/json/activate/${chrome.target.id}`);

    for (let i = 0; i < 40; i += 1) {
      if (await back.eval('document.hidden === true')) break;
      await sleep(100);
    }
    assert(await back.eval('document.hidden === true'), 'background miner tab reports document.hidden === true');
    assert(await back.eval('typeof Worker === "function"'), 'Worker constructor available in page');

    const setup = await back.eval(`(async () => {
      const mod = await import('/chain/room-chain.js');
      const peers = ['p0', 'p1', 'p2', 'p3'].map((peerId) => ({ peerId }));
      const listeners = new Set();
      const fakeMesh = {
        peerId: 'p0',
        hostPeerId: 'p0',
        sendTo: async () => true,
        sendBroadcast: async () => {},
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      };
      window.__probe = { maxGapMs: 0, lastTickPerf: null, tickCount: 0, hiddenThroughout: true };
      const session = new mod.RoomChainSession({
        mesh: fakeMesh, roomId: 'ticker-e2e-room', localPeerId: 'p0', peers,
        autoTick: true, tickIntervalMs: 100,
        runtimeOptions: {
          onTick: () => {
            const nowPerf = performance.now();
            const p = window.__probe;
            p.tickCount += 1;
            if (p.lastTickPerf !== null) p.maxGapMs = Math.max(p.maxGapMs, nowPerf - p.lastTickPerf);
            p.lastTickPerf = nowPerf;
            if (!document.hidden) p.hiddenThroughout = false;
          },
        },
      });
      window.__session = session;
      window.__savedRuntime = session.runtime;
      window.__mainTicks = 0;
      window.__mainInt = setInterval(() => { window.__mainTicks += 1; }, 100);
      window.__startedPerf = performance.now();
      return {
        hasRuntime: !!session.runtime,
        tickerFactoryIsDefault: session.runtime ? session.runtime.tickerFactory === mod.createWorkerTicker : false,
        timerActive: session.runtime ? session.runtime.stats().timerActive : false,
      };
    })()`);
    assert(setup.hasRuntime && setup.tickerFactoryIsDefault, 'RoomChainSession defaults to createWorkerTicker tickerFactory');
    assert(setup.timerActive, 'session MinerRuntime custom ticker active on start');

    await sleep(5200);
    const snap = await back.eval(`(() => {
      const rtStats = window.__savedRuntime.stats();
      return {
        elapsedMs: performance.now() - window.__startedPerf,
        mainTicks: window.__mainTicks,
        rtTimerTicks: rtStats.timerTicks,
        timerErrors: rtStats.timerErrors,
        sessionErrors: window.__session.errors,
        probeTicks: window.__probe.tickCount,
        maxGapMs: window.__probe.maxGapMs,
        hiddenThroughout: window.__probe.hiddenThroughout,
        hiddenNow: document.hidden,
      };
    })()`);
    console.log('  measured (hidden tab):', JSON.stringify(snap));

    assert(snap.hiddenThroughout && snap.hiddenNow, 'page stayed hidden for the entire measurement window');
    assert(snap.elapsedMs >= 4800, `measurement window >= 4.8s (${Math.round(snap.elapsedMs)}ms)`);
    const expectedTicks = snap.elapsedMs / 100;
    assert(snap.rtTimerTicks >= expectedTicks * 0.75,
      `worker-driven miner runtime kept >=75% of 100ms cadence in hidden tab (${snap.rtTimerTicks}/${expectedTicks.toFixed(1)})`);
    assert(snap.timerErrors === 0 && snap.sessionErrors === 0, 'zero timer/session errors during worker ticking');
    assert(snap.mainTicks < snap.rtTimerTicks * 0.5,
      `window setInterval was genuinely throttled and worker beat it by >2x (main ${snap.mainTicks} vs worker ${snap.rtTimerTicks})`);

    await back.eval(`(() => { clearInterval(window.__mainInt); window.__session.close(); return true; })()`);
    const ticksAtClose = await back.eval('window.__savedRuntime.stats().timerTicks');
    await sleep(600);
    const afterClose = await back.eval(`(() => {
      const s = window.__savedRuntime.stats();
      return { timerTicks: s.timerTicks, timerActive: s.timerActive };
    })()`);
    assert(afterClose.timerActive === false && afterClose.timerTicks === ticksAtClose,
      'session.close() terminates worker ticker and no ticks continue after close');

    console.log('[e2e-ticker] PASS');
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error('[e2e-ticker] FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
