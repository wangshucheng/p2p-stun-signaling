#!/usr/bin/env node
/**
 * Stage-0 Web runtime determinism gate: runs the same pure-JS 1000-game core harness inside
 * headless Chrome over CDP (served from a tiny ephemeral local static server) and asserts the
 * digest matches the Node/desktop digest. No npm dependencies; uses the local Chrome/Edge.
 *
 * Usage:
 *   node scripts/chain-browser-determinism.mjs [--games=1000] [--k=4] [--salt=ci]
 *     [--expect=<64-hex>] [--chrome=<path>] [--timeout-ms=120000]
 */
import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CDP_READY_TIMEOUT_MS, launchChromeCdp } from './lib/cdp-chrome.mjs';
import { getArg } from './lib/cli-args.mjs';
import { isForbiddenFetchPort } from '../src/server/port-policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHAIN_DIR = path.join(ROOT, 'src', 'chain');

const PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>pummel-chain determinism</title></head>
<body><script type="module">
import { runDeterminism } from '/src/chain/determinism.js';
window.__runChainDeterminism = async (opts) => {
  try { return { ok: true, result: runDeterminism(opts) }; }
  catch (err) { return { ok: false, error: String(err && err.stack ? err.stack : err) }; }
};
window.__chainReady = true;
</script></body></html>`;

function findBrowser(explicit = null) {
  const env = explicit || process.env.CHROME_PATH || process.env.BROWSER_PATH;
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

async function freePort() {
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

function startStaticServer() {
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(PAGE_HTML);
        return;
      }
      const m = /^\/src\/chain\/([a-z0-9-]+\.js)$/.exec(url.pathname);
      if (!m) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
      const file = path.join(CHAIN_DIR, m[1]);
      if (!fs.existsSync(file)) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(data);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(err && err.message ? err.message : err));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function waitFor(fn, { timeout = 15000, interval = 100, label = 'condition' } = {}) {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

class CdpPage {
  constructor(ws) {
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
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
}

export async function runBrowserDeterminism({
  games = 1000, k = 4, salt = 'default', expect = null, chromePath = null, timeoutMs = 120000,
} = {}) {
  const browser = findBrowser(chromePath);
  if (!browser) throw new Error('no local Chrome/Edge found (set CHROME_PATH)');
  const { server, port } = await startStaticServer();
  const cdpPort = await freePort();
  const chromes = [];
  const profileDirs = [];
  let ws = null;
  try {
    // 30s CDP deadline + one relaunch on cold-start timeout (shared with the other browser E2E scripts).
    const { target } = await launchChromeCdp({
      binary: browser,
      name: 'determinism',
      cdpPort,
      profilePrefix: 'p2p-chain-chrome-',
      timeout: Math.min(CDP_READY_TIMEOUT_MS, timeoutMs),
      chromeArgs: (debugPort, profileDir) => [
        '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
        '--disable-background-networking', '--mute-audio', '--window-size=800,600',
        `--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*', `--user-data-dir=${profileDir}`,
        'about:blank',
      ],
      register: ({ child, dir }) => { chromes.push(child); profileDirs.push(dir); },
    });
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('cdp websocket open failed')); });
    const page = new CdpPage(ws);
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    await waitFor(() => page.eval('window.__chainReady === true'), { label: 'browser harness module ready', timeout: 15000 });
    const userAgent = await page.eval('navigator.userAgent');
    const wrapped = await page.eval(`(async () => window.__runChainDeterminism(${JSON.stringify({ games, k, salt })}))()`);
    if (!wrapped || !wrapped.ok) throw new Error(`browser harness failed: ${wrapped ? wrapped.error : 'no result'}`);
    const result = {
      ok: true,
      runtime: 'browser',
      browser: path.basename(browser),
      userAgent,
      ...wrapped.result,
    };
    if (expect && result.digest !== expect) {
      throw new Error(`browser digest mismatch: got ${result.digest}, expected ${expect}`);
    }
    return result;
  } finally {
    try { if (ws) ws.close(); } catch { /* ignore */ }
    for (const child of chromes) { try { child.kill(); } catch { /* ignore */ } }
    await Promise.all(chromes.map((child) => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      child.once('exit', finish);
      setTimeout(finish, 1500);
    })));
    await new Promise((resolve) => server.close(resolve));
    for (const dir of profileDirs) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore locked temp profile */ } }
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const games = Number(getArg(args, 'games', '1000'));
  const k = Number(getArg(args, 'k', '4'));
  const salt = getArg(args, 'salt', 'default');
  const expect = getArg(args, 'expect', null, { requireValue: true });
  const chromePath = getArg(args, 'chrome', null);
  const timeoutMs = Number(getArg(args, 'timeout-ms', '120000'));
  if (!Number.isInteger(games) || games < 1 || games > 100000 || !Number.isInteger(k) || k < 1 || k > 64) {
    console.error('invalid --games/--k');
    process.exit(2);
  }
  runBrowserDeterminism({ games, k, salt, expect, chromePath, timeoutMs })
    .then((res) => { console.log(JSON.stringify(res, null, 2)); })
    .catch((err) => {
      console.error(String(err && err.message ? err.message : err));
      console.log(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }, null, 2));
      process.exit(1);
    });
}