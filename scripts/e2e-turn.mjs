#!/usr/bin/env node
/**
 * Real TURN dual-client E2E (2 real Chrome pages + real coturn + real signaling server).
 *
 * Unlike `npm run e2e:multi` (which forces the app-level signaling relay with `?relay=1`),
 * this script proves the WebRTC/TURN fallback path from docs/nat-traversal-flow.md §8.2:
 *   - starts an ephemeral `coturn/coturn:4.6-alpine` container (or uses an existing TURN
 *     server via P2P_TURN_E2E_URL / P2P_TURN_E2E_SECRET) with use-auth-secret credentials;
 *   - starts the real signaling server with P2P_TURN_URLS + P2P_TURN_SECRET (no public STUN);
 *   - host opens a room normally, guest joins with `?icepolicy=relay` (forceIcePolicy='relay');
 *   - asserts the guest's selected candidate pair is a TURN relay (local relay / remote host),
 *     host sees the remote relay candidate, pathState === 'turn', and the DataChannel opens;
 *   - sends a chat message guest -> host over the open DataChannel and asserts it did NOT
 *     consume signaling-relay slots (relayTx unchanged) and the host received it;
 *   - re-reads `pc.getStats()` on both pages to confirm a succeeded relay candidate pair
 *     has non-zero bytesSent/bytesReceived.
 *
 * Usage:
 *   npm run e2e:turn
 *   node scripts/e2e-turn.mjs [--transport=udp|tcp|both] [--keep] [--image=coturn/coturn:4.6-alpine]
 *   node scripts/e2e-turn.mjs --turn-urls=turn:turn.example.com:3478?transport=udp --turn-secret=...
 *
 * Optional env: CHROME_PATH/BROWSER_PATH, P2P_TURN_E2E_URL, P2P_TURN_E2E_SECRET,
 *   P2P_TURN_E2E_IMAGE (default coturn/coturn:4.6-alpine), P2P_TURN_E2E_TIMEOUT_MS.
 * If no external TURN is configured and Docker is unavailable (or no Chrome), prints SKIP
 * and exits 0 — matching e2e-multi/e2e-postgres behavior.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchChromeCdp } from './lib/cdp-chrome.mjs';
import { createIsolatedStorageDir, isolatedServerEnv } from './lib/isolated-server-storage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);

if (argv.includes('--help') || argv.includes('-h')) {
  console.log('usage: node scripts/e2e-turn.mjs [--transport=udp|tcp|both] [--keep] [--image=coturn/coturn:4.6-alpine]');
  console.log('       node scripts/e2e-turn.mjs --turn-urls=turn:host:3478?transport=udp --turn-secret=SECRET');
  console.log('external turn: P2P_TURN_E2E_URL (comma separated) + P2P_TURN_E2E_SECRET');
  process.exit(0);
}

const keepContainer = argv.includes('--keep');
const imageArg = argv.find((a) => a.startsWith('--image='));
const dockerImage = imageArg ? imageArg.slice('--image='.length) : (process.env.P2P_TURN_E2E_IMAGE || 'coturn/coturn:4.6-alpine');
const transportArg = argv.find((a) => a.startsWith('--transport='));
const transport = transportArg ? transportArg.slice('--transport='.length) : 'both';
if (!['udp', 'tcp', 'both'].includes(transport)) {
  console.error(`[e2e-turn] invalid --transport=${transport} (expected udp|tcp|both)`);
  process.exit(2);
}
const urlArg = argv.find((a) => a.startsWith('--turn-urls='));
const secretArg = argv.find((a) => a.startsWith('--turn-secret='));
const externalUrls = urlArg ? urlArg.slice('--turn-urls='.length) : (process.env.P2P_TURN_E2E_URL || '');
const externalSecret = secretArg ? secretArg.slice('--turn-secret='.length) : (process.env.P2P_TURN_E2E_SECRET || '');
const timeoutEnv = Number(process.env.P2P_TURN_E2E_TIMEOUT_MS || 30000);
const CONNECT_TIMEOUT_MS = Number.isFinite(timeoutEnv) && timeoutEnv > 0 ? timeoutEnv : 30000;

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  console.log('  ok - ' + msg);
}

async function waitFor(fn, { timeout = 12000, interval = 150, label = 'condition' } = {}) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < timeout) {
    try { const v = await fn(); if (v) return v; } catch (err) { lastErr = err; }
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label}` + (lastErr ? ` :: ${lastErr.message}` : ''));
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
}

function chromeArgs(cdpPort, profileDir) {
  return [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--mute-audio', '--window-size=1280,900',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${cdpPort}`, '--remote-allow-origins=*', `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
}

async function connectFirstPage(target, name) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('ws open failed')); });
  const page = new Page(name, ws);
  await page.init();
  return page;
}

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function canBindUdp(port) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', () => { try { sock.close(); } catch { /* ignore */ } resolve(false); });
    sock.bind(port, '127.0.0.1', () => { sock.close(() => resolve(true)); });
  });
}

function canBindTcp(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

/** Pick a TURN port free on both TCP+UDP and a contiguous UDP relay range (mapped 1:1 to host). */
const RELAY_PORT_COUNT = 16;
async function pickTurnPorts() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const turnPort = await freeTcpPort();
    if (!(await canBindUdp(turnPort))) continue;
    let relayMin = 0;
    for (let base = 50000 + ((turnPort * 7) % 9000); base + RELAY_PORT_COUNT <= 61000; base += RELAY_PORT_COUNT) {
      let ok = true;
      for (let p = base; p < base + RELAY_PORT_COUNT; p += 1) {
        if (!(await canBindUdp(p))) { ok = false; base = p; break; }
      }
      if (ok) { relayMin = base; break; }
    }
    if (relayMin) return { turnPort, relayMin, relayMax: relayMin + RELAY_PORT_COUNT - 1 };
  }
  throw new Error('could not find free TURN / relay ports');
}

function runDocker(args, timeout = 30000) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout });
}

async function startCoturn() {
  const urls = [];
  if (transport === 'udp' || transport === 'both') urls.push('turn:127.0.0.1:__PORT__?transport=udp');
  if (transport === 'tcp' || transport === 'both') urls.push('turn:127.0.0.1:__PORT__?transport=tcp');

  // External TURN (real deployment or already-running coturn): still run the same browser assertions.
  if (externalUrls) {
    if (!externalSecret || externalSecret.length < 8) throw new Error('P2P_TURN_E2E_SECRET/--turn-secret must be >= 8 chars for ephemeral TURN credentials');
    return { urls: externalUrls.split(',').map((s) => s.trim()).filter(Boolean), secret: externalSecret, container: null, docker: false };
  }

  const version = runDocker(['version', '--format', '{{.Server.Version}}'], 10000);
  if (version.error || version.status !== 0) {
    return { skip: 'Docker daemon is unavailable and no external P2P_TURN_E2E_URL is configured' };
  }
  const ports = await pickTurnPorts();
  const secret = crypto.randomBytes(18).toString('hex');
  const container = `p2p-turn-e2e-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const resolvedUrls = urls.map((u) => u.replace('__PORT__', String(ports.turnPort)));
  const run = runDocker([
    'run', '-d', '--name', container,
    '-p', `127.0.0.1:${ports.turnPort}:${ports.turnPort}/udp`,
    '-p', `127.0.0.1:${ports.turnPort}:${ports.turnPort}/tcp`,
    '-p', `127.0.0.1:${ports.relayMin}-${ports.relayMax}:${ports.relayMin}-${ports.relayMax}/udp`,
    dockerImage,
    'turnserver', '-n', '--fingerprint', '--lt-cred-mech', '--use-auth-secret',
    `--static-auth-secret=${secret}`, '--realm=pummel.local',
    `--listening-port=${ports.turnPort}`, '--external-ip=127.0.0.1',
    `--min-port=${ports.relayMin}`, `--max-port=${ports.relayMax}`,
    '--no-cli', '--no-multicast-peers', '--log-file=stdout',
  ], 30000);
  if (run.error || run.status !== 0) {
    throw new Error(`docker run ${dockerImage} failed (pull the image or configure P2P_TURN_E2E_URL): ${(run.stderr || run.stdout || String(run.error || '')).trim()}`);
  }
  // Wait until the container stays up briefly (coturn logs "Total auth threads" then listens).
  await sleep(1200);
  const ps = runDocker(['ps', '--filter', `name=^/${container}$`, '--format', '{{.Status}}'], 10000);
  if (!ps.stdout || !ps.stdout.includes('Up')) {
    const logs = runDocker(['logs', container], 10000);
    runDocker(['rm', '-f', container], 15000);
    throw new Error(`coturn container failed to start: ${(logs.stdout || logs.stderr || '').trim().slice(-400)}`);
  }
  return { urls: resolvedUrls, secret, container, docker: true, turnPort: ports.turnPort, relayMin: ports.relayMin, relayMax: ports.relayMax };
}

async function readSelectedPair(page, peerId) {
  return page.eval(`(async () => {
    const m = window.__p2pApp && window.__p2pApp.mesh;
    if (!m) return { error: 'no mesh' };
    const link = (${JSON.stringify(peerId)} && m.links.get(${JSON.stringify(peerId)})) || [...m.links.values()][0];
    if (!link || !link.pc || typeof link.pc.getStats !== 'function') return { error: 'no link/pc' };
    const report = await link.pc.getStats();
    const pairs = [];
    const cands = new Map();
    const transports = [];
    report.forEach((s) => {
      if (s.type === 'candidate-pair') pairs.push(s);
      else if (s.type === 'local-candidate' || s.type === 'remote-candidate') cands.set(s.id, s);
      else if (s.type === 'transport') transports.push(s);
    });
    const selectedId = transports.map((t) => t.selectedCandidatePairId).find(Boolean);
    const pair = pairs.find((p) => p.id === selectedId && p.state === 'succeeded')
      || pairs.find((p) => p.nominated && p.state === 'succeeded')
      || pairs.find((p) => p.state === 'succeeded')
      || pairs.find((p) => p.id === selectedId)
      || pairs[0];
    if (!pair) return { error: 'no candidate pair', pairs: pairs.length };
    const local = cands.get(pair.localCandidateId) || {};
    const remote = cands.get(pair.remoteCandidateId) || {};
    return {
      id: pair.id,
      state: pair.state,
      nominated: !!pair.nominated,
      selected: !!selectedId && pair.id === selectedId,
      localType: local.candidateType || null,
      localProtocol: local.protocol || null,
      localRelayProtocol: local.relayProtocol || null,
      remoteType: remote.candidateType || null,
      remoteProtocol: remote.protocol || null,
      remoteRelayProtocol: remote.relayProtocol || null,
      bytesSent: Number(pair.bytesSent) || 0,
      bytesReceived: Number(pair.bytesReceived) || 0,
      requestsSent: Number(pair.requestsSent) || 0,
      responsesReceived: Number(pair.responsesReceived) || 0,
    };
  })()`);
}

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log('[e2e-turn] SKIP: no Chrome/Edge/Chromium found. Set CHROME_PATH to run.');
    return 'SKIP';
  }
  if (typeof WebSocket !== 'function') {
    console.log('[e2e-turn] SKIP: Node >= 22 (global WebSocket) is required.');
    return 'SKIP';
  }

  const turn = await startCoturn();
  if (turn.skip) {
    console.log(`[e2e-turn] SKIP: ${turn.skip}`);
    return 'SKIP';
  }
  console.log(`[e2e-turn] TURN: ${turn.urls.join(',')} (${turn.docker ? `docker ${dockerImage} ${turn.container}` : 'external'})`);

  const port = await freeTcpPort();
  const cdpPorts = [await freeTcpPort(), await freeTcpPort()];
  const BASE = `http://127.0.0.1:${port}`;
  const SECRET = crypto.randomBytes(24).toString('hex');

  const serverLog = [];
  const storageDir = createIsolatedStorageDir('p2p-e2e-store-');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: isolatedServerEnv({
      ...process.env,
      P2P_HOST: '127.0.0.1',
      P2P_PORT: String(port),
      P2P_SECRET: SECRET,
      P2P_LOG_LEVEL: 'warn',
      P2P_TURN_URLS: turn.urls.join(','),
      P2P_TURN_SECRET: turn.secret,
      P2P_TURN_TTL_SEC: '3600',
      P2P_STUN_URLS: '',
    }, storageDir),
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
    await sleep(400);
    for (const dir of profiles) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
    if (turn.container && !keepContainer) runDocker(['rm', '-f', turn.container], 15000);
    else if (turn.container && keepContainer) console.log(`[e2e-turn] kept coturn container: ${turn.container}`);
  };

  try {
    await waitFor(async () => { try { const r = await fetch(BASE + '/api/health'); return r.ok; } catch { return false; } }, { label: 'server health', timeout: 10000 });
    console.log(`[e2e-turn] server up on ${BASE} (browser: ${path.basename(browser)}, transport=${transport})`);

    const pageNames = ['host', 'guest'];
    const launches = await Promise.all(pageNames.map((name, i) => launchChromeCdp({
      binary: browser,
      name,
      cdpPort: cdpPorts[i],
      profilePrefix: `p2p-turn-${name}-`,
      chromeArgs,
      register: ({ child, dir }) => { chromes.push(child); profiles.push(dir); },
    })));
    const [host, guest] = await Promise.all(launches.map((l, i) => connectFirstPage(l.target, pageNames[i])));
    pages.push(host, guest);

    /* ------------------------- host creates room ------------------------- */
    const stamp = Date.now();
    await host.goto(`${BASE}/?chain=0&fresh=${stamp}`);
    await host.waitFor(`!!document.getElementById('btn-create')`, 'home loaded');
    const cfg = await host.eval(`fetch('/api/config').then((r) => r.json())`);
    assert(cfg && cfg.maxPeers === 8, '/api/config reachable');
    await host.eval(`(() => {
      document.getElementById('nick').value = 'TURN房主';
      document.getElementById('room-name').value = 'TURN直连验收房';
      document.getElementById('btn-create').click();
      return true;
    })()`);
    await host.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host lobby');
    const roomCode = await host.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);
    assert(/^[A-Z0-9_-]{4,32}$/.test(roomCode), `room created (${roomCode})`);

    // Server-issued ICE config must carry ephemeral TURN credentials (`hasTurn`, username/credential).
    const ice = await host.eval(`window.__p2pApp.api.ice()`);
    assert(ice && ice.hasTurn === true, `/api/ice advertises hasTurn=true (${turn.urls.length} URL${turn.urls.length > 1 ? 's' : ''})`);
    assert(Array.isArray(ice.iceServers) && ice.iceServers.some((s) => (s.urls || []).some((u) => String(u).startsWith('turn')) && s.username && s.credential),
      'ICE servers include TURN URL + ephemeral username/credential');
    assert(ice.pathPolicy && ice.pathPolicy.turnProbeMs === 5000 && ice.pathPolicy.relayOnlyAfterFailures === 2,
      `pathPolicy served by /api/ice (turnProbeMs=${ice.pathPolicy && ice.pathPolicy.turnProbeMs})`);

    /* ------------------------- guest joins with ?icepolicy=relay ------------------------- */
    await guest.goto(`${BASE}/?chain=0&icepolicy=relay&fresh=${stamp + 1}#room=${roomCode}`);
    await guest.waitFor(`!!document.getElementById('join-code')`, 'guest home with icepolicy flag');
    const prefill = await waitFor(() => guest.eval(`document.getElementById('join-code').value`), { label: 'invite prefill' });
    assert(prefill === roomCode, 'invite room code prefilled');
    assert(await guest.eval(`window.__p2pApp.forceIcePolicy === 'relay'`), '?icepolicy=relay parsed into forceIcePolicy=relay');
    await guest.eval(`(() => {
      document.getElementById('nick').value = 'TURN访客';
      document.getElementById('btn-join').click();
      return true;
    })()`);
    await guest.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest lobby');
    await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2`, 'host sees 2 peers');

    // Wait for the relay-only WebRTC attempt to finish ICE + open the DataChannel.
    console.log('--- waiting for TURN-relayed DataChannel (up to ' + CONNECT_TIMEOUT_MS + 'ms) ---');
    const gStats = await waitFor(() => guest.eval(`(() => {
      const m = window.__p2pApp.mesh;
      const s = m && m.stats();
      return (s && s.open === 1 && s.lastPair && s.lastPair.isRelay && s.pathState === 'turn') ? s : null;
    })()`), { timeout: CONNECT_TIMEOUT_MS, interval: 200, label: 'guest TURN DataChannel open (pathState=turn)' });
    const hStats = await waitFor(() => host.eval(`(() => {
      const m = window.__p2pApp.mesh;
      const s = m && m.stats();
      return (s && s.open === 1 && s.lastPair && s.lastPair.isRelay) ? s : null;
    })()`), { timeout: CONNECT_TIMEOUT_MS, interval: 200, label: 'host sees relay candidate pair' });
    const guestId = await guest.eval(`window.__p2pApp.lobby.peerId`);
    const hostId = await host.eval(`window.__p2pApp.lobby.peerId`);

    assert(gStats.forceRelay === false, 'guest is NOT using app-level ?relay=1 (forceRelay=false)');
    assert(gStats.links === 1 && gStats.open === 1, `guest has 1 open WebRTC DataChannel (links=${gStats.links}, open=${gStats.open})`);
    assert(gStats.pathState === 'turn', `guest pathState is "turn" (${gStats.pathState})`);
    assert(gStats.hasTurn === true && gStats.turnUnavailable === false, `guest hasTurn=true, turnUnavailable=false`);
    assert(gStats.lastPair && gStats.lastPair.isRelay === true && gStats.lastPair.relaySide === 'local' && gStats.lastPair.localType === 'relay',
      `guest selected pair is relay-local (local=${gStats.lastPair && gStats.lastPair.localType}, remote=${gStats.lastPair && gStats.lastPair.remoteType}, family=${gStats.lastPair && gStats.lastPair.family})`);
    assert(gStats.turnRelayLinks >= 1, `guest relayCandidateLinks=${gStats.turnRelayLinks}`);
    assert(gStats.attempts >= 1 && gStats.relayOnlyAttempts >= 1, `guest attempted relay-only ICE (attempts=${gStats.attempts}, relayOnlyAttempts=${gStats.relayOnlyAttempts})`);
    assert(gStats.attemptCancels === 0, `guest had no cancelled attempts (attemptCancels=${gStats.attemptCancels})`);
    assert(hStats.links === 1 && hStats.open === 1, `host has 1 open WebRTC DataChannel (links=${hStats.links}, open=${hStats.open})`);
    assert(hStats.lastPair && hStats.lastPair.isRelay === true && hStats.lastPair.remoteType === 'relay',
      `host selected pair hits relay remote (local=${hStats.lastPair && hStats.lastPair.localType}, remote=${hStats.lastPair && hStats.lastPair.remoteType}, relaySide=${hStats.lastPair && hStats.lastPair.relaySide})`);

    // Live pc.getStats(): succeeded/nominated candidate pair really is relay on the expected side.
    const gPair = await waitFor(async () => {
      const p = await readSelectedPair(guest, hostId);
      return !p.error && p.state === 'succeeded' && (p.selected || p.nominated) && p.localType === 'relay' ? p : null;
    }, { timeout: 6000, interval: 150, label: 'guest pc.getStats() succeeded relay-local pair' });
    const hPair = await waitFor(async () => {
      const p = await readSelectedPair(host, guestId);
      return !p.error && p.state === 'succeeded' && (p.selected || p.nominated) && p.remoteType === 'relay' ? p : null;
    }, { timeout: 6000, interval: 150, label: 'host pc.getStats() succeeded relay-remote pair' });
    assert(true, `guest pc.getStats(): selected=${gPair.selected} nominated=${gPair.nominated} state=${gPair.state}, local=${gPair.localType}, relayProtocol=${gPair.localRelayProtocol || gPair.localProtocol}`);
    assert(true, `host pc.getStats(): selected=${hPair.selected} nominated=${hPair.nominated} state=${hPair.state}, remote=${hPair.remoteType}, relayProtocol=${hPair.remoteRelayProtocol || hPair.remoteProtocol}`);

    /* ------------------------- application data over the relayed DC ------------------------- */
    const guestRelayTxBefore = (await guest.eval(`window.__p2pApp.mesh.stats()`)).relayTx;
    const hostRelayRxBefore = (await host.eval(`window.__p2pApp.mesh.stats()`)).relayRx;
    const chatText = 'turn-e2e-hello-' + stamp;
    const sentOverDc = await guest.eval(`window.__p2pApp.mesh.sendTo(${JSON.stringify(hostId)}, { k: 'chat', text: ${JSON.stringify(chatText)} })`);
    assert(sentOverDc === true, 'guest sendTo(host, chat) handed to the open DataChannel (not signaling relay)');
    await host.waitFor(`window.__p2pApp.chat.some((m) => m.text === ${JSON.stringify(chatText)})`, 'host chat log received message', 6000);
    const guestRelayTxAfter = (await guest.eval(`window.__p2pApp.mesh.stats()`)).relayTx;
    const hostRelayRxAfter = (await host.eval(`window.__p2pApp.mesh.stats()`)).relayRx;
    assert(guestRelayTxAfter === guestRelayTxBefore, `guest relayTx unchanged by chat (${guestRelayTxBefore} -> ${guestRelayTxAfter})`);
    assert(hostRelayRxAfter === hostRelayRxBefore, `host relayRx unchanged by chat (${hostRelayRxBefore} -> ${hostRelayRxAfter})`);

    // After real traffic, re-sample pair bytes to prove the relay path carried bytes both ways.
    const gPair2 = await waitFor(async () => {
      const p = await readSelectedPair(guest, hostId);
      return !p.error && p.bytesSent > 0 ? p : null;
    }, { timeout: 5000, interval: 150, label: 'guest relay pair bytesSent > 0' });
    const hPair2 = await waitFor(async () => {
      const p = await readSelectedPair(host, guestId);
      return !p.error && p.bytesReceived > 0 ? p : null;
    }, { timeout: 5000, interval: 150, label: 'host relay pair bytesReceived > 0' });
    assert(gPair2.bytesSent > 0, `guest relay pair bytesSent=${gPair2.bytesSent} (requestsSent=${gPair2.requestsSent})`);
    assert(hPair2.bytesReceived > 0, `host relay pair bytesReceived=${hPair2.bytesReceived}`);

    // The room sync/snapshot still works; both pages report no uncaught errors.
    const hSummary = await host.eval(`({ screen: window.__p2pApp.screen, peers: window.__p2pApp.lobby.peers.length })`);
    assert(hSummary.screen === 'lobby' && hSummary.peers === 2, 'both peers remain in lobby (screen=lobby, peers=2)');
    assert(host.errors.length === 0 && guest.errors.length === 0, `no JS errors in either page (${[...host.errors, ...guest.errors].join('; ')})`);

    console.log(`[e2e-turn] PASS (transport=${transport}, turn=${turn.urls.join(',')}, guest=${gPair2.localType}/${gPair2.localRelayProtocol || gPair2.localProtocol}->${gPair2.remoteType}/${gPair2.remoteProtocol}, host=${hPair2.localType}/${hPair2.localProtocol}->${hPair2.remoteType}/${hPair2.remoteProtocol}, relay-${gPair2.localProtocol}/udp, rttRequests=${gPair2.requestsSent})`);
    return 'PASS';
  } finally {
    await cleanup();
  }
}

main().then((result) => {
  if (result === 'SKIP') process.exit(0);
}).catch((err) => {
  console.error('[e2e-turn] FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});