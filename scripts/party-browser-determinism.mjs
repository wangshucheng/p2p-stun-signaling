#!/usr/bin/env node
/**
 * Party determinism gate in a Web runtime: serves the repo's /src and /scripts/lib modules
 * to headless Chrome over CDP and runs the same runPartyDeterminism harness there, asserting
 * the digest matches the Node digest. No npm dependencies; uses the local Chrome/Edge.
 *
 * Usage:
 *   node scripts/party-browser-determinism.mjs [--games=1000] [--expect=<64-hex>]
 *     [--chrome=<path>] [--timeout-ms=180000]
 */
import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CDP_READY_TIMEOUT_MS, launchChromeCdp } from './lib/cdp-chrome.mjs';
import { EXPECTED_PARTY_DIGEST } from './lib/party-determinism-harness.js';
import { getArg } from './lib/cli-args.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>pummel party determinism</title></head>
<body><script type="module">
import { runPartyDeterminism } from '/scripts/lib/party-determinism-harness.js';
import { isForbiddenFetchPort } from '../src/server/port-policy.js';
window.__runPartyDeterminism = async (opts) => {
  try { return { ok: true, result: runPartyDeterminism(opts) }; }
  catch (err) { return { ok: false, error: String(err && err.stack ? err.stack : err) }; }
};
window.__partyReady = true;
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
      const m = /^\/(src|scripts\/lib)\/((?:[a-z0-9-]+\/)*[a-z0-9-]+\.js)$/.exec(url.pathname);
      if (!m) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
      const file = path.resolve(ROOT, m[1], m[2]);
      const allowedRoot = path.resolve(ROOT, m[1]) + path.sep;
      if (!file.startsWith(allowedRoot) || !fs.existsSync(file)) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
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

export async function runPartyBrowserDeterminism({
  games = 1000, expect = null, chromePath = null, timeoutMs = 180000,
} = {}) {
  const browser = findBrowser(chromePath);
  if (!browser) throw new Error('no local Chrome/Edge found (set CHROME_PATH)');
  const expected = expect || (games === 1000 ? EXPECTED_PARTY_DIGEST : null);
  const { server, port } = await startStaticServer();
  const cdpPort = await freePort();
  const chromes = [];
  const profileDirs = [];
  let ws = null;
  try {
    const { target } = await launchChromeCdp({
      binary: browser,
      name: 'party-determinism',
      cdpPort,
      profilePrefix: 'p2p-party-chrome-',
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
    await waitFor(() => page.eval('window.__partyReady === true'), { label: 'party harness module ready', timeout: 15000 });
    const userAgent = await page.eval('navigator.userAgent');
    const started = Date.now();
    const wrapped = await page.eval(`(async () => window.__runPartyDeterminism(${JSON.stringify({ games })}))()`);
    if (!wrapped || !wrapped.ok) throw new Error(`browser harness failed: ${wrapped ? wrapped.error : 'no result'}`);
    const result = {
      ok: true,
      runtime: 'browser',
      browser: path.basename(browser),
      userAgent,
      ...wrapped.result,
      elapsedMs: Date.now() - started,
    };
    if (expected && result.digestHex !== expected) {
      throw new Error(`browser party digest mismatch: got ${result.digestHex}, expected ${expected}`);
    }
    if (!expected && games === 1000) throw new Error('EXPECTED_PARTY_DIGEST is not pinned yet; run with --expect or --games');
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
  const expect = getArg(args, 'expect', null, { requireValue: true });
  const chromePath = getArg(args, 'chrome', null);
  const timeoutMs = Number(getArg(args, 'timeout-ms', '180000'));
  if (!Number.isInteger(games) || games < 1 || games > 100000) {
    console.error('invalid --games');
    process.exit(2);
  }
  runPartyBrowserDeterminism({ games, expect, chromePath, timeoutMs })
    .then((res) => { console.log(JSON.stringify(res, null, 2)); })
    .catch((err) => {
      console.error(String(err && err.message ? err.message : err));
      console.log(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }, null, 2));
      process.exit(1);
    });
}