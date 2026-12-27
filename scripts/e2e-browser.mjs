// Real-browser E2E smoke for pummel-p2p (optional, zero npm deps).
//
// Spawns the real server.js and headless Chrome/Edge instances (two independent
// browser processes for online flows) and drives via Chrome DevTools Protocol:
//   default chain-native main flow (bare '/' and bare '/#room=' URLs, NO chain query opt-out):
//     default entry selects chain-native -> host creates online room -> guest joins via default
//     invite hash -> ChainPartySession on both (same sessionIdHex, bank session active, genesisHash
//     verified byte-for-byte) -> guest mid-match reload resumes same chain session -> driver rolls
//     board + item/shop + minigame keys -> pid0/pid1 non-empty payloads confirmed -> minigame overlay
//     & canvas painted -> match finishes -> automatic ChainBank /settle (bankSettled on all pages,
//     server status 'settled', NORMAL result, poolPayouts conservation, exact per-player post-activation
//     balance delta = poolShare (activation fee already deducted at active), #chain-settlement-card with
//     ChainBank + ladder result on both pages).
//     Plus standalone default '/' local chain-native smoke (runDefaultChainSmoke).
//   legacy ?chain=0 host-authoritative regression (explicit ?chain=0 URLs; Spec §13.2 legacy carve-out
//     for legacy host-authority mechanisms that chain-native BFT intentionally replaces):
//     room 1: create room -> invite-link join -> lobby sync -> WebRTC DataChannel
//           (or relay fallback) -> chat -> start -> host roll -> guest intent
//           roll -> guest refresh resumes via /api/session + hello/resendSync ->
//           minigame overlay/mgsync/guest input (keyboard + mobile touch D-pad)/
//           canvas -> sound toggle -> host refresh resumes authority from the
//           guest snapshot (hostResume/resumeState + DC renegotiation) -> guest
//           leaves mid-game (host bot 托管) -> host leaves
//   room 2: host leaves mid-game -> guest promoted & game continues from synced
//           state (old host seat becomes bot 托管) -> old host rejoins and watches
//           as spectator -> new host leaves -> old host promoted, back home
//   room 3: kick flow -> kicked guest sent home, rejoin rejected by ban
//   local:  2 humans + 2 bots hotseat -> HUD/board render -> roll advances turn ->
//           replay frames recorded, replay bar scrubs and exits cleanly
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

import { launchChromeCdp } from './lib/cdp-chrome.mjs';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex } from '../src/chain/bytes.js';
import { encodeGenesisPreimage, assembleGenesisFields } from '../src/chain/protocol.js';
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
  reload() { return this.send('Page.reload', {}); }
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
    // Active multi-window input loops run on rAF (party.js partyRaf -> sendMgInput). Overlapping headless
    // windows otherwise trigger OS occlusion -> rAF pauses -> input edges missed. Real hidden-tab timer
    // throttling stays tested separately by e2e:chain-ticker and e2e:chain-party (same flags as e2e-chain-duel).
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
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

/**
 * Standalone smoke for the NEW default entry: bare `/` must boot the chain-native party
 * (local same-screen mode needs no backend/peers and reaches >= 2 confirmed epochs quickly).
 * The legacy host-relay/WebRTC flow below intentionally opts out with `?chain=0`.
 */
async function runDefaultChainSmoke(BASE, browser, chromes, profiles, pages) {
  const cdp = await freePort();
  const launch = await launchChromeCdp({
    binary: browser,
    name: 'chain-smoke',
    cdpPort: cdp,
    profilePrefix: 'p2p-e2e-chain-smoke-',
    chromeArgs,
    register: ({ child, dir }) => { chromes.push(child); profiles.push(dir); },
  });
  const pg = await connectFirstPage(launch.target, 'chain-smoke');
  pages.push(pg);
  await pg.goto(BASE + '/');
  await pg.waitFor(`!!document.getElementById('btn-local') && !!window.__p2pApp`, 'default / home loaded');
  const gate = await pg.eval(`(async () => {
    const mod = await import('/js/game/chain-party-session.js');
    const app = window.__p2pApp;
    return { chainMode: app.chainMode === true, shouldUse: mod.shouldUseChainParty(), hasSession: !!app.session };
  })()`);
  assert(gate.shouldUse === true && gate.chainMode === false && gate.hasSession === false,
    `default / selects chain-native party (${JSON.stringify(gate)})`);
  await pg.eval(`(() => {
    const app = window.__p2pApp;
    if (app.sfx) { app.sfx.setMuted(true); app.sfx.unlock = () => {}; }
    document.getElementById('btn-local').click();
    return true;
  })()`);
  await pg.waitFor(`(() => { const s = window.__p2pApp.session; return !!(s && s.isChainNative === true && s.mode === 'local'); })()`, 'default / local chain-native session', 20000);
  await waitFor(async () => {
    const d = await pg.eval(`(() => { const s = window.__p2pApp.session; return s && s.isChainNative ? s.debugStats() : null; })()`);
    return !!(d && d.confirmedEpoch >= 2);
  }, { timeout: 30000, interval: 250, label: 'default / chain confirmedEpoch>=2' });
  const d = await pg.eval(`window.__p2pApp.session.debugStats()`);
  assert(d.isChainNative === true && d.confirmedEpoch >= 2,
    `default / chain-native smoke reached confirmedEpoch=${d.confirmedEpoch} (local, 4 miners)`);
  await pg.eval(`(() => { if (window.__p2pApp.leaveRoom) window.__p2pApp.leaveRoom(); return true; })()`).catch(() => {});
}

async function httpJsonGet(base, pathname) {
  const r = await fetch(base + pathname);
  const data = await r.json().catch(() => null);
  return { status: r.status, data };
}

async function mutePageAudio(pg) {
  await pg.waitFor('!!window.__p2pApp && !!window.__p2pApp.sfx', 'app + sfx ready for audio mute', 20000);
  await pg.eval(`(() => {
    const app = window.__p2pApp;
    app.sfx._blip = () => {};
    app.sfx.unlock = () => {};
    return true;
  })()`);
}

function startChainPartyDriver(pages, { intervalMs = 220 } = {}) {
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
                if (it && s.act('useItem', { itemId: it })) return { used: 1 };
              }
              return { acted: !!s.act('roll') };
            }
            if (st.turn && st.turn.phase === 'shop') return { acted: !!s.act('shopBuy', { itemId: null }) };
            return { wait: 1 };
          })()`);
          if (res) { ticks += 1; if (res.acted || res.used) acts += 1; }
        } catch { /* page may be reloading */ }
      }
      await sleep(intervalMs);
    }
  })();
  return {
    stats: () => ({ ticks, acts }),
    async stop() { stopped = true; try { await loop; } catch { /* ignore */ } },
  };
}

async function runChainNativeDefaultOnlineParty({ BASE, host, guest }) {
  console.log('--- default chain-native online party main flow (bare / URLs) ---');
  await host.goto(BASE + '/');
  await host.waitFor(`!!document.getElementById('btn-create') && window.__p2pApp.screen === 'home'`, 'default / home loaded', 20000);
  await mutePageAudio(host);
  const hostGate = await host.eval(`(async () => {
    const mod = await import('/js/game/chain-party-session.js');
    return {
      chainParam: new URLSearchParams(location.search).get('chain'),
      shouldUse: mod.shouldUseChainParty(),
      chainMode: window.__p2pApp.chainMode === true,
    };
  })()`);
  assert(hostGate.chainParam === null && hostGate.shouldUse === true && hostGate.chainMode === false,
    `host default URL has no chain query opt-out and chain-native gate enabled (${JSON.stringify(hostGate)})`);

  await host.eval(`(() => {
    document.getElementById('nick').value = '房主Alice';
    document.getElementById('room-name').value = 'E2E链原生默认房';
    document.getElementById('btn-create').click();
    return true;
  })()`);
  await host.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host chain-native lobby', 20000);
  const code = await host.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);
  assert(/^[A-Z0-9_-]{4,32}$/.test(code), `default / host created online room ${code}`);

  await guest.goto(BASE + '/#room=' + code);
  await guest.waitFor(`!!document.getElementById('join-code')`, 'guest default invite home loaded', 20000);
  await mutePageAudio(guest);
  const prefill = await guest.waitFor(`document.getElementById('join-code').value`, 'default invite prefill', 5000);
  const guestChainParam = await guest.eval(`new URLSearchParams(location.search).get('chain')`);
  assert(guestChainParam === null && prefill === code, `default bare invite hash prefilled room ${code} with chain param null`);

  await guest.eval(`(() => {
    document.getElementById('nick').value = '访客Bob';
    document.getElementById('btn-join').click();
    return true;
  })()`);
  await guest.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest chain-native lobby', 20000);
  await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2 && document.getElementById('lobby-peers').textContent.includes('访客Bob')`, 'host sees 2 peers');
  await guest.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2 && document.getElementById('lobby-peers').textContent.includes('房主Alice')`, 'guest sees 2 peers');
  assert(true, 'default / online room lobby synced 2 humans (host Alice + guest Bob)');

  // trophiesToWin=1 and minigameEveryRounds=1 are inside server whitelist (trophiesToWin 1..10, everyRounds 0..5):
  // the first minigame win reaches the trophy target so the full match finishes quickly after exercising a complete minigame.
  await host.eval(`(() => {
    window.__p2pApp.lobby.settings.trophiesToWin = 1;
    window.__p2pApp.lobby.settings.minigameEveryRounds = 1;
    return true;
  })()`);
  await host.eval(`(() => {
    const b = [...document.querySelectorAll('#lobby-actions button')].find((x) => x.textContent.includes('开始游戏'));
    if (!b) throw new Error('start button missing in default chain-native lobby');
    b.click();
    return true;
  })()`);

  await waitFor(async () => {
    const ok = await Promise.all([host, guest].map((pg) => pg.eval(`(() => {
      const s = window.__p2pApp && window.__p2pApp.session;
      return !!(s && s.isChainNative === true && s.chainStatus && s.chainStatus.phaseLabel === 'playing' && s.state);
    })()`)));
    return ok.every(Boolean);
  }, { timeout: 60000, interval: 300, label: 'both default pages enter chain-native playing session' });

  const ids = await Promise.all([host, guest].map((pg) => pg.eval(`({
    sid: window.__p2pApp.session.sessionIdHex,
    mode: window.__p2pApp.session.mode,
  })`)));
  const sid = ids[0].sid;
  assert(typeof sid === 'string' && /^[0-9a-f]{32}$/.test(sid) && ids[1].sid === sid
    && ids[0].mode === 'host' && ids[1].mode === 'guest',
  `both default pages entered same ChainPartySession ${sid} (${ids[0].mode}/${ids[1].mode})`);

  const sjStart = await httpJsonGet(BASE, `/api/chain/bank/session/${sid}`);
  assert(sjStart.status === 200 && sjStart.data.status === 'active' && sjStart.data.session.status === 'active',
    'ChainBank ledger session is active on server');
  assert(sjStart.data.plan.settings.trophiesToWin === 1 && sjStart.data.plan.settings.minigameEveryRounds === 1,
    `server accepted whitelisted non-default settings (${JSON.stringify(sjStart.data.plan.settings)})`);
  const computedGenesisHash = bytesToHex(blake3(encodeGenesisPreimage(assembleGenesisFields(sjStart.data.genesis))));
  assert(computedGenesisHash === sjStart.data.genesisHashHex, `genesisHash verified byte-for-byte (${sjStart.data.genesisHashHex.slice(0, 16)}…)`);

  const activePool = BigInt(sjStart.data.session.playerPool);
  const beforeHost = await host.eval(`window.__p2pApp.session.api.request('GET', '/api/chain/bank/my-account')`);
  const beforeGuest = await guest.eval(`window.__p2pApp.session.api.request('GET', '/api/chain/bank/my-account')`);

  // Mid-match guest reload on its default URL must auto-resume the same chain session.
  await waitFor(async () => {
    const d = await host.eval(`window.__p2pApp.session.debugStats()`);
    return d && d.confirmedEpoch >= 2;
  }, { timeout: 30000, interval: 250, label: 'chain confirmed >=2 epochs before reload' });
  await guest.reload();
  await guest.waitFor(`(() => { const s = window.__p2pApp.session; return !!(s && s.isChainNative === true && s.sessionIdHex === ${JSON.stringify(sid)} && s.state); })()`, 'guest default reload auto-resumed chain session', 45000);
  assert(true, 'guest reload on default URL auto-resumed same chain session (no manual click, no query flag)');

  let bothSettled = false;
  let sawMinigame = false;
  let mgCanvasPainted = false;
  let lastSample = null;
  const driver = startChainPartyDriver([host, guest], { intervalMs: 220 });
  try {
    const t0 = Date.now();
    while (Date.now() - t0 < 120000) {
      let rH = null;
      let rG = null;
      try {
        rH = await host.eval(`(() => {
          const s = window.__p2pApp.session;
          if (!s || !s.isChainNative) return null;
          const d = s.debugStats();
          const inMg = !!s.mg;
          let mgPainted = false;
          if (inMg) {
            const c = document.getElementById('mg-canvas');
            if (c && c.width > 0) {
              const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
              let n = 0;
              for (let i = 3; i < px.length; i += 400) if (px[i] !== 0) n++;
              mgPainted = n > 50;
            }
          }
          return { bankSettled: !!d.bankSettled, mg: inMg, mgPainted, nonEmpty: d.nonEmptyPayloadCounts, epoch: d.confirmedEpoch };
        })()`);
        rG = await guest.eval(`(() => {
          const s = window.__p2pApp.session;
          if (!s || !s.isChainNative) return null;
          const d = s.debugStats();
          return { bankSettled: !!d.bankSettled, nonEmpty: d.nonEmptyPayloadCounts };
        })()`);
      } catch { /* retry next poll */ }
      if (rH && rH.mg) sawMinigame = true;
      if (rH && rH.mgPainted) mgCanvasPainted = true;
      if (rH && rG) lastSample = { h: rH, g: rG };
      if (rH && rG && rH.bankSettled && rG.bankSettled) { bothSettled = true; break; }
      await sleep(300);
    }
  } finally {
    await driver.stop();
  }

  if (!bothSettled) {
    const sjFail = await httpJsonGet(BASE, `/api/chain/bank/session/${sid}`).catch(() => null);
    console.error(`  info - chain-native match did not settle in 120s: server status=${sjFail && sjFail.data && sjFail.data.status} driver=${JSON.stringify(driver.stats())} sample=${JSON.stringify(lastSample)}`);
  }
  assert(bothSettled, 'chain-native match auto-settled via ChainBank (bankSettled true on both pages)');
  assert(sawMinigame, 'default chain-native match entered a playable minigame (session.mg non-null observed)');
  assert(mgCanvasPainted, 'minigame canvas was painted with non-zero pixels during chain-native minigame');
  assert(!!lastSample && lastSample.h.nonEmpty[0] > 0 && lastSample.g.nonEmpty[1] > 0,
    `both humans' non-empty payloads confirmed into chain blocks (counts=${JSON.stringify(lastSample && lastSample.h.nonEmpty)} vs guest ${JSON.stringify(lastSample && lastSample.g.nonEmpty)})`);

  const sjEnd = await httpJsonGet(BASE, `/api/chain/bank/session/${sid}`);
  assert(sjEnd.status === 200 && sjEnd.data.status === 'settled' && sjEnd.data.session.status === 'settled',
    'server ChainBank session status is settled after automatic /settle');
  const st = sjEnd.data.settlement || {};
  const resultCode = st.result !== undefined && st.result !== null ? Number(st.result) : Number(sjEnd.data.session.result);
  assert(resultCode === 0, `chain-native settlement result is NORMAL (result=${resultCode})`);
  const poolPayouts = Array.isArray(st.poolPayouts) ? st.poolPayouts : (sjEnd.data.session.poolPayouts || []);
  const poolSum = poolPayouts.reduce((acc, p) => acc + BigInt(p.amount), 0n);
  assert(poolSum === activePool && BigInt(sjEnd.data.session.playerPoolInitial) === activePool,
    `poolPayouts conservation: sum ${poolSum} == active playerPool / playerPoolInitial ${activePool}`);

  for (const [pg, label] of [[host, 'host'], [guest, 'guest']]) {
    await pg.waitFor(`(() => {
      const el = document.getElementById('chain-settlement-card');
      return !!(el && !el.classList.contains('hidden') && el.textContent.includes('ChainBank') && el.textContent.includes('天梯'));
    })()`, `${label} ChainBank settlement card visible`, 15000);
  }
  assert(true, '#chain-settlement-card with ChainBank payout details and 天梯 result rendered on both pages');

  const feeByPubkey = new Map(sjEnd.data.plan.feePlan.map((f) => [String(f.pubkeyHex).toLowerCase(), BigInt(f.amount)]));
  const poolByPubkey = new Map();
  for (const p of poolPayouts) {
    const k = String(p.pubkey).toLowerCase();
    poolByPubkey.set(k, (poolByPubkey.get(k) || 0n) + BigInt(p.amount));
  }
  const accountsAfter = [
    [host, beforeHost],
    [guest, beforeGuest],
  ];
  for (const [pg, before] of accountsAfter) {
    const after = await pg.eval(`window.__p2pApp.session.api.request('GET', '/api/chain/bank/my-account')`);
    const key = String(after.chainPubkey).toLowerCase();
    const expected = BigInt(before.balance) + (poolByPubkey.get(key) || 0n);
    assert(key === String(before.chainPubkey).toLowerCase() && (feeByPubkey.get(key) || 0n) > 0n && BigInt(after.balance) === expected,
      `human post-activation balance ${before.balance} -> ${after.balance} increases by exact poolPayout ${poolByPubkey.get(key) || 0n}`);
  }
  for (const pg of [host, guest]) {
    const ladderOk = await pg.eval(`(() => {
      const info = window.__p2pApp.session.settlementInfo;
      return !!info && (info.ladderRecorded === true || typeof info.ladderSkipped === 'string');
    })()`);
    assert(ladderOk, 'settlementInfo carries ladderRecorded or explicit ladderSkipped reason');
  }
  const chainErrs = [...host.errors, ...guest.errors];
  assert(chainErrs.length === 0, `default chain-native main flow had zero JS/console errors (${chainErrs.slice(0, 2).join(' | ')})`);

  // Cleanly leave rooms (clears sessionStorage resume token, mesh and lobby state) before legacy regression navigations.
  await Promise.all([host, guest].map(async (pg) => {
    await pg.eval(`window.__p2pApp.leaveRoom()`).catch(() => {});
    await pg.waitFor(`window.__p2pApp.screen === 'home' && !window.__p2pApp.lobby && !window.__p2pApp.session`, 'clean home after leaveRoom', 15000);
  }));
  assert(true, 'both pages cleanly left chain rooms to home before legacy regression');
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
    console.log(`[e2e-browser] server up on ${BASE} (browser: ${path.basename(browser)})`);

    await runDefaultChainSmoke(BASE, browser, chromes, profiles, pages);

    const launchSpecs = [['host', cdpHost], ['guest', cdpGuest]];
    const launches = await Promise.all(launchSpecs.map(([name, cdp]) => launchChromeCdp({
      binary: browser,
      name,
      cdpPort: cdp,
      profilePrefix: `p2p-e2e-${name}-`,
      chromeArgs,
      register: ({ child, dir }) => { chromes.push(child); profiles.push(dir); },
    })));
    const [host, guest] = await Promise.all(launches.map((l, i) => connectFirstPage(l.target, launchSpecs[i][0])));
    pages.push(host, guest);

    await runChainNativeDefaultOnlineParty({ BASE, host, guest });
    const legacyInfo = await runLegacyHostAuthoritativeFlow({ BASE, host, guest });
    console.log(`[e2e-browser] PASS (default chain-native online party + legacy ?chain=0 host-authority regression; ${legacyInfo})`);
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

async function runLegacyHostAuthoritativeFlow({ BASE, host, guest }) {
    console.log('--- legacy ?chain=0 host-authority regression flow ---');
    // 1. host creates room (legacy host-relay session; explicit ?chain=0 opt-out per Spec §13.2)
    await host.goto(BASE + '/?chain=0');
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
    // Regression: a conditional null child in settings.replaceChildren() used to
    // render as the literal text "null" for the host.
    const settingsText = await host.eval(`document.getElementById('lobby-settings').textContent`);
    assert(!/null|undefined/.test(settingsText), `host lobby settings has no stray null/undefined text (got ${JSON.stringify(settingsText)})`);

    // 2. guest joins through the invite link (same ?chain=0 legacy opt-out)
    await guest.goto(BASE + '/?chain=0#room=' + code);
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
        phase: s.phase, round: s.round, currentSeat: s.currentSeat, turnPhase: s.turn.phase, lastEventId: s.lastEventId,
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
    assert(sHost.players[0].pos > 0 || sHost.players[1].pos > 0 || sHost.players[0].coins !== 10 || sHost.turnPhase === 'shop' || sHost.mg,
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

    // 7a. sound effects: synthesized dice sfx counted on both host and guest
    await host.waitFor(`(window.__p2pApp.sfx.stats.dice || 0) >= 1`, 'host dice sfx');
    await guest.waitFor(`(window.__p2pApp.sfx.stats.dice || 0) >= 1`, 'guest dice sfx');
    assert(true, 'WebAudio dice sfx triggered on host and guest');

    // 7b. guest refresh mid-game -> token from sessionStorage restores peer identity + hello -> resendSync
    const bobIdBefore = await guest.eval(`window.__p2pApp.lobby.peerId`);
    const hostPlayersBefore = (await summary(host)).players;
    await guest.reload();
    await guest.waitFor(`!!window.__p2pApp && window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest' && !!window.__p2pApp.session.state`, 'guest resumed into party after reload', 15000);
    const bobIdAfter = await guest.eval(`window.__p2pApp.lobby.peerId`);
    assert(bobIdAfter === bobIdBefore, `reloaded guest kept its peer identity (${bobIdBefore.slice(0, 8)})`);
    sHost = await summary(host);
    assert(sHost.players.length === 2 && sHost.players[1].isBot === false && !sHost.players[1].name.includes('托管'), 'host kept the guest seat as human (no bot takeover)');
    assert(JSON.stringify(sHost.players) === JSON.stringify(hostPlayersBefore), 'host state uninterrupted across guest reload');
    await waitFor(async () => {
      const g = await summary(guest);
      return JSON.stringify(g.players) === JSON.stringify(sHost.players);
    }, { label: 'resumed guest state matches host' });
    assert(true, 'resumed guest received fresh sync (hello -> resendSync)');
    console.log(`  ok - guest reload resumed via /api/session + hello (peerId ${bobIdAfter.slice(0, 8)})`);

    let dcAgain = false;
    try {
      await waitFor(async () => (await host.eval(`window.__p2pApp.mesh.isOpen(window.__p2pApp.lobby.peers.find(p => p.peerId !== window.__p2pApp.lobby.peerId)?.peerId)`)) &&
        (await guest.eval(`window.__p2pApp.mesh.isOpen(window.__p2pApp.mesh.hostPeerId)`)), { timeout: 15000, interval: 200, label: 'dc open after reload' });
      dcAgain = true;
    } catch { dcAgain = false; }
    assert(dcAgain, 'WebRTC DataChannel re-established after reload');

    // 8. minigame: overlay, mgsync ticks, guest input (keyboard + mobile touch D-pad), painted canvas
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
      assert(await host.eval(`(window.__p2pApp.sfx.stats.start || 0) >= 1`), 'minigame start sfx triggered on host');
      const bobId = bobIdAfter;
      const hostLeft = () => host.eval(`(() => { const s = window.__p2pApp.session; const i = s.guestInputs.get(${JSON.stringify(bobId)}); return !!(i && i.left); })()`);
      await guest.send('Page.bringToFront').catch(() => {});
      await guest.key('keyDown', 'KeyA', 'a', 65);
      // Held physical keys auto-repeat keydown; repeat while waiting so neither a window blur clearing
      // InputManager.down nor a >350ms renderer/rAF stall can drop a single-shot press edge.
      try {
        await waitFor(async () => {
          if (await hostLeft()) return true;
          await guest.key('keyDown', 'KeyA', 'a', 65);
          return hostLeft();
        }, { label: 'guest keyboard minigame input reached host guestInputs', timeout: 4000, interval: 200 });
      } catch (e) {
        const kd = await guest.eval(`({ downHasA: window.__p2pApp.input.down.has('KeyA'), vis: document.visibilityState, hasFocus: document.hasFocus(), mgIndex: window.__p2pApp.session && window.__p2pApp.session.mg ? window.__p2pApp.session.mg.index : null, lastKey: window.__p2pApp._lastMgKey })`).catch(() => null);
        const hd = await host.eval(`(() => { const s = window.__p2pApp.session; return { mgIndex: s ? s.mgIndex : null, inputs: s && s.guestInputs ? [...s.guestInputs.entries()] : [], bobInCore: !!(s && s.core && s.core.getPlayer(${JSON.stringify(bobId)})) }; })()`).catch(() => null);
        console.error('  info - keyboard debug guest:', JSON.stringify(kd), 'host:', JSON.stringify(hd));
        await guest.key('keyUp', 'KeyA', 'a', 65).catch(() => {});
        throw e;
      }
      assert(await hostLeft(), 'guest keyboard minigame input reached host guestInputs');
      await guest.key('keyUp', 'KeyA', 'a', 65);
      await waitFor(async () => !(await hostLeft()), { label: 'host sees key released', timeout: 3000 });
      const painted = await guest.eval(`(() => { const c = document.getElementById('mg-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 400) if (d[i] !== 0) n++; return n > 50; })()`);
      assert(painted, 'guest minigame canvas is painted');

      // mobile emulation: responsive layout + virtual D-pad touch drives the same input path
      await guest.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await guest.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await sleep(250);
      const touchVisible = await guest.eval(`(() => { const el = document.getElementById('touch-controls'); if (!el) return false; const r = el.getBoundingClientRect(); return getComputedStyle(el).display !== 'none' && r.height > 40; })()`);
      assert(touchVisible, 'virtual D-pad visible at 390px touch viewport');
      const noOverflow = await guest.eval(`document.documentElement.scrollWidth <= window.innerWidth + 1`);
      assert(noOverflow, 'no horizontal overflow on 390px mobile viewport');
      const pt = await guest.eval(`(() => { const b = document.querySelector('.touch-btn[data-touch="left"]'); b.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      await guest.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y, id: 1 }] });
      try {
        await waitFor(hostLeft, { label: 'touch D-pad press reached host', timeout: 3000 });
      } catch (e) {
        const dbg = await guest.eval(`(() => {
          const b = document.querySelector('.touch-btn[data-touch="left"]');
          const hit = document.elementFromPoint(${pt.x}, ${pt.y});
          const s = window.__p2pApp.session;
          return {
            pt: ${JSON.stringify(pt)},
            vvScale: window.visualViewport ? window.visualViewport.scale : null,
            rect: b ? JSON.parse(JSON.stringify(b.getBoundingClientRect())) : null,
            hitTag: hit ? hit.tagName + '.' + hit.className : null,
            btnPressedLocal: b ? b.classList.contains('pressed') : null,
            localAnyKeyA: window.__p2pApp.input.any(['KeyA']),
            guestMgIndex: s ? s.mgIndex : null,
            sessionMode: s ? s.constructor.name : null,
          };
        })()`);
        const hostInfo = await host.eval(`(() => { const s = window.__p2pApp.session; return { hostMgIndex: s ? s.mgIndex : null, keys: s && s.guestInputs ? [...s.guestInputs.keys()] : [] }; })()`).catch((err) => String(err));
        console.error('  info - touch debug guest:', JSON.stringify(dbg), 'host:', JSON.stringify(hostInfo));
        try { await guest.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); } catch { /* ignore */ }
        throw e;
      }
      assert(true, 'touch D-pad press reached host guestInputs (touch -> pointer -> virtual key -> mgInput)');
      const btnPressed = await guest.eval(`!!document.querySelector('.touch-btn[data-touch="left"].pressed') && window.__p2pApp.input.any(['KeyA'])`);
      assert(btnPressed, 'pressed touch button visual + virtual key state set');
      await guest.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await waitFor(async () => !(await hostLeft()), { label: 'host sees touch released', timeout: 3000 });
      assert(true, 'touch release cleared the virtual key');
      await guest.send('Emulation.clearDeviceMetricsOverride');
      await guest.send('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 });
    } else {
      console.log('  info - no minigame yet after two turns (shop/extra-roll path)');
    }

    // 9. active canvas painted on both (board when idle, minigame canvas while a minigame is running)
    for (const [pg, nm] of [[host, 'host'], [guest, 'guest']]) {
      const painted = await pg.eval(`(() => { const inMg = !!window.__p2pApp.session?.mg; const c = document.getElementById(inMg ? 'mg-canvas' : 'board-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 400) if (d[i] !== 0) n++; return n > 50; })()`);
      assert(painted, `${nm} active canvas is painted`);
    }

    // 9b. sound toggle mutes + persists in localStorage
    await host.eval(`document.getElementById('btn-sound').click(); true`);
    let snd = await host.eval(`({ muted: window.__p2pApp.sfx.muted, stored: localStorage.getItem('pummel-p2p.muted'), pressed: document.getElementById('btn-sound').getAttribute('aria-pressed') })`);
    assert(snd.muted === true && snd.stored === '1' && snd.pressed === 'false', 'sound toggle mutes and persists');
    await host.eval(`document.getElementById('btn-sound').click(); true`);
    snd = await host.eval(`({ muted: window.__p2pApp.sfx.muted, stored: localStorage.getItem('pummel-p2p.muted'), pressed: document.getElementById('btn-sound').getAttribute('aria-pressed') })`);
    assert(snd.muted === false && snd.stored === '0' && snd.pressed === 'true', 'sound toggle unmutes');

    // 9c. host refresh mid-game -> identity kept, authority restored from the guest's latest snapshot
    const hostIdBefore = await host.eval(`window.__p2pApp.lobby.peerId`);
    const preReload = await summary(host);
    await host.reload();
    await host.waitFor(`!!window.__p2pApp && window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'host' && !!window.__p2pApp.session.state`, 'host resumed into party after reload', 15000);
    const hostIdAfter = await host.eval(`window.__p2pApp.lobby.peerId`);
    assert(hostIdAfter === hostIdBefore, `reloaded host kept its peer identity (${hostIdBefore.slice(0, 8)})`);
    const hostAfter = await summary(host);
    assert(hostAfter.phase === preReload.phase && hostAfter.round === preReload.round && hostAfter.currentSeat === preReload.currentSeat && hostAfter.turnPhase === preReload.turnPhase,
      `host restored board/turn state from guest snapshot (round=${hostAfter.round} seat=${hostAfter.currentSeat} turn=${hostAfter.turnPhase} mg=${hostAfter.mg?.id || '-'})`);
    assert(JSON.stringify(hostAfter.players) === JSON.stringify(preReload.players), 'host restored player positions/coins/items from guest snapshot');
    assert(hostAfter.players.length === 2 && hostAfter.players.every((p) => !p.isBot && !p.name.includes('托管')), 'host restore kept both players human (no bot takeover)');
    const guestAfterHostReload = await summary(guest);
    assert(await guest.eval(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest'`), 'guest stayed in party view during host reload');
    assert(guestAfterHostReload.round === hostAfter.round && guestAfterHostReload.currentSeat === hostAfter.currentSeat && guestAfterHostReload.turnPhase === hostAfter.turnPhase && JSON.stringify(guestAfterHostReload.players) === JSON.stringify(hostAfter.players),
      'guest state consistent with restored host');
    await waitFor(async () => (await host.eval(`window.__p2pApp.mesh.isOpen(window.__p2pApp.lobby.peers.find(p => p.peerId !== window.__p2pApp.lobby.peerId)?.peerId)`)) &&
      (await guest.eval(`window.__p2pApp.mesh.isOpen(window.__p2pApp.mesh.hostPeerId)`)), { timeout: 15000, interval: 200, label: 'dc open after host reload' });
    assert(true, 'WebRTC DataChannel re-negotiated after host reload (reset -> re-offer)');
    if (hostAfter.mg) {
      await guest.waitFor(`!document.getElementById('mg-overlay').classList.contains('hidden')`, 'guest minigame overlay after host restore', 5000);
      const gt0 = (await summary(guest)).mg?.t ?? 0;
      await sleep(900);
      const gt1 = (await summary(guest)).mg?.t ?? 0;
      const ht1 = (await summary(host)).mg?.t ?? 0;
      assert(gt1 > gt0 && ht1 > 0, `minigame resumed on restored host (guest t ${gt0.toFixed(2)} -> ${gt1.toFixed(2)})`);
    }
    console.log(`  ok - host reload restored authority via guest snapshot (hostResume/resumeState, peerId ${hostIdAfter.slice(0, 8)})`);

    // 10. guest leaves mid-game -> host converts the departed player into a bot (托管)
    await guest.eval(`(() => { const b = document.querySelector('.party-top button'); if (!b) throw new Error('leave button missing'); b.click(); return true; })()`);
    await guest.waitFor(`window.__p2pApp.screen === 'home'`, 'guest back home after leaving');
    await host.waitFor(`(() => { const s = window.__p2pApp.session?.state; const p = s?.players?.find((x) => x.name.includes('访客Bob')); return !!(p && p.isBot && p.name.includes('托管')); })()`, 'host converts departed guest to bot', 8000);
    console.log('  ok - guest left mid-game, host took over with bot (托管)');

    await host.eval(`(() => { document.querySelector('.party-top button').click(); return true; })()`);
    await host.waitFor(`window.__p2pApp.screen === 'home'`, 'host back home after leaving');
    console.log('  ok - host left room after guest, back to home');

    // 11. room 2: host leaves mid-game -> guest promoted AND game continues (departed host seat becomes a bot 托管)
    await host.eval(`(() => {
      document.getElementById('nick').value = '房主Alice';
      document.getElementById('room-name').value = 'E2E迁移房';
      document.getElementById('btn-create').click();
      return true;
    })()`);
    await host.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host lobby (room 2)');
    const code2 = await host.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);
    await guest.waitFor(`!!document.getElementById('join-code')`, 'guest on home');
    await guest.eval(`(() => { document.getElementById('join-code').value = ${JSON.stringify(code2)}; document.getElementById('btn-join').click(); return true; })()`);
    await guest.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest lobby (room 2)');
    await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2`, 'host sees 2 peers (room 2)');
    await guest.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2`, 'guest sees 2 peers (room 2)');

    await host.eval(`(() => { const b = [...document.querySelectorAll('#lobby-actions button')].find((x) => x.textContent.includes('开始游戏')); if (!b) throw new Error('start button missing (room 2)'); b.click(); return true; })()`);
    await host.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'host'`, 'host in party (room 2)');
    await guest.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest' && window.__p2pApp.session.state?.players?.length === 2`, 'guest in party (room 2)', 15000);
    const preLeave = await summary(host);
    const hostOldPeerId = await host.eval(`window.__p2pApp.lobby.peerId`);

    // old host leaves the party entirely
    await host.eval(`(() => { document.querySelector('.party-top button').click(); return true; })()`);
    await host.waitFor(`window.__p2pApp.screen === 'home'`, 'old host back home');

    // guest is promoted to host and KEEPS PLAYING from its synced state; old host seat is now a bot 托管
    await guest.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'host' && window.__p2pApp.lobby?.hostPeerId === window.__p2pApp.lobby?.peerId`, 'guest promoted to host, game continues', 8000);
    await guest.waitFor(`(() => { const s = window.__p2pApp.session?.state; const p = s?.players?.find((x) => x.id === ${JSON.stringify(hostOldPeerId)}); return !!(p && p.isBot && p.name.includes('托管')); })()`, 'departed host seat converted to bot 托管');
    const migrated = await summary(guest);
    assert(migrated.players.length === 2 && migrated.players.some((p) => p.isBot && p.name.includes('托管')), 'migrated game keeps 2 seats with old host as bot');
    assert(migrated.round === preLeave.round && migrated.lastEventId >= preLeave.lastEventId, `migrated state preserved round/lastEventId (round ${preLeave.round} -> ${migrated.round})`);
    const migrateToast = await guest.eval(`document.querySelector('.toast-box')?.textContent || ''`);
    assert(migrateToast.includes('新房主'), `promoted guest notified (${migrateToast.slice(0, 60)})`);
    console.log('  ok - host left mid-game -> guest promoted to host and game continued (old host seat became a bot)');

    // old host rejoins the running room as a spectator: auto-switched to party view watching as 👁 观战
    await host.eval(`(() => { document.getElementById('join-code').value = ${JSON.stringify(code2)}; document.getElementById('btn-join').click(); return true; })()`);
    await host.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'guest' && window.__p2pApp.session.state?.players?.length === 2`, 'rejoined old host auto-enters party as spectator', 15000);
    await host.waitFor(`(() => { const s = window.__p2pApp.session; return !!s && !s.state.players.some((p) => p.id === window.__p2pApp.lobby.peerId) && document.getElementById('party-title').textContent.includes('观战'); })()`, 'rejoined old host sees spectator title', 8000);
    await guest.waitFor(`document.querySelectorAll('#players-panel .pcard').length === 2`, 'new host still in party with 2 seats');

    // new host leaves too -> the rejoined old host (currently spectator) becomes host and stays in the party
    await guest.eval(`(() => { document.querySelector('.party-top button').click(); return true; })()`);
    await guest.waitFor(`window.__p2pApp.screen === 'home'`, 'new host left party to home');
    await host.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'host' && window.__p2pApp.lobby?.hostPeerId === window.__p2pApp.lobby?.peerId`, 'spectator-turned-host stays in party', 8000);
    await host.eval(`(() => { document.querySelector('.party-top button').click(); return true; })()`);
    await host.waitFor(`window.__p2pApp.screen === 'home'`, 'old host back home after room 2');
    console.log('  ok - host migration kept the game alive; rejoined player watched as spectator then took over');

    await host.eval(`(() => {
      document.getElementById('nick').value = '房主Alice';
      document.getElementById('room-name').value = 'E2E踢人房';
      document.getElementById('btn-create').click();
      return true;
    })()`);
    await host.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host lobby (room 3)');
    const code3 = await host.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);
    await guest.waitFor(`!!document.getElementById('join-code')`, 'guest on home (room 3)');
    await guest.eval(`(() => { document.getElementById('join-code').value = ${JSON.stringify(code3)}; document.getElementById('btn-join').click(); return true; })()`);
    await guest.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest lobby (room 3)');
    await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2`, 'host sees 2 peers (room 3)');
    await guest.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 2`, 'guest sees 2 peers (room 3)');

    await host.eval(`(() => {
      const row = [...document.querySelectorAll('#lobby-peers .peer-row')].find((r) => r.textContent.includes('访客Bob'));
      const btn = row && row.querySelector('button.danger');
      if (!btn) throw new Error('kick button missing');
      btn.click();
      return true;
    })()`);
    await guest.waitFor(`window.__p2pApp.screen === 'home'`, 'kicked guest sent back home', 8000);
    // The kick notice and the socket-close notice can land in either order, so wait for
    // the specific toast instead of reading the box once (this used to flake ~1 in 5 runs).
    const kickToast = await waitFor(async () => {
      const t = await guest.eval(`document.querySelector('.toast-box')?.textContent || ''`);
      return t.includes('移出') ? t : false;
    }, { label: 'kicked guest notified', timeout: 4000 });
    assert(kickToast.includes('移出'), `kicked guest notified (${kickToast.slice(0, 60)})`);
    await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === 1`, 'host lobby shows 1 peer after kick');

    await guest.eval(`(() => { document.getElementById('join-code').value = ${JSON.stringify(code3)}; document.getElementById('btn-join').click(); return true; })()`);
    await waitFor(async () => {
      const t = await guest.eval(`document.querySelector('.toast-box')?.textContent || ''`);
      const scr = await guest.eval(`window.__p2pApp.screen`);
      return scr === 'home' && /kicked|踢/i.test(t) ? t : false;
    }, { label: 'banned player rejected on rejoin', timeout: 6000 });
    assert(await guest.eval(`window.__p2pApp.screen === 'home'`), 'kicked player stays on home when rejoining (BANNED)');
    console.log('  ok - kick flow: guest removed, notified, rejoin rejected by ban');

    await host.eval(`(() => { document.querySelector('.lobby-head button').click(); return true; })()`);
    await host.waitFor(`window.__p2pApp.screen === 'home'`, 'host back home after room 3');

    // 13. local hotseat in a real page: 2 humans + 2 bots, roll works
    await host.waitFor(`!!document.getElementById('btn-local')`, 'local controls visible');
    await host.eval(`(() => {
      document.getElementById('local-humans').value = '2';
      document.getElementById('local-bots').value = '2';
      document.getElementById('local-board').value = 'town';
      document.getElementById('btn-local').click();
      return true;
    })()`);
    await host.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'local' && window.__p2pApp.session.state?.players?.length === 4`, 'local session with 4 players');
    await host.waitFor(`document.querySelectorAll('#players-panel .pcard').length === 4 && document.getElementById('players-panel').textContent.includes('机器人')`, 'local HUD rendered');
    const localPainted = await host.eval(`(() => { const c = document.getElementById('board-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 400) if (d[i] !== 0) n++; return n > 50; })()`);
    assert(localPainted, 'local board canvas is painted');
    const localSeatBefore = await host.eval(`window.__p2pApp.session.state.currentSeat`);
    await host.eval(`(() => { const b = [...document.querySelectorAll('#action-panel button')].find((x) => x.textContent.includes('掷骰子')); if (!b) throw new Error('local roll button missing'); b.click(); return true; })()`);
    await waitFor(async () => {
      const s = await host.eval(`(() => { const st = window.__p2pApp.session?.state; return st ? { seat: st.currentSeat, turn: st.turn.phase, mg: !!window.__p2pApp.session.mg } : null; })()`);
      return s && (s.seat !== localSeatBefore || s.turn === 'minigame' || s.mg);
    }, { label: 'local roll advanced the turn', timeout: 6000 });
    assert(true, 'local hotseat (2 humans + 2 bots) rolls and advances');

    // 13b. replay: scrub through recorded frames and exit back to the live view
    await host.waitFor(`window.__p2pApp.session.replay.length >= 2`, 'replay frames recorded');
    const replayCount = await host.eval(`window.__p2pApp.session.replay.length`);
    await host.eval(`document.getElementById('btn-replay').click(); true`);
    await host.waitFor(`!document.getElementById('replay-bar').classList.contains('hidden')`, 'replay bar shown');
    const replayInfo = await host.eval(`document.getElementById('replay-info').textContent`);
    assert(replayInfo.includes(`1/${replayCount}`) || replayInfo.includes('回放'), `replay bar shows frame info (${replayInfo.slice(0, 50)})`);
    await host.waitFor(`!document.getElementById('replay-prev').disabled || window.__p2pApp.replay.idx === 0`, 'replay prev state');
    await host.eval(`document.getElementById('replay-next').click(); true`);
    const idxAfterNext = await host.eval(`window.__p2pApp.replay.idx`);
    assert(idxAfterNext === 1, `replay next steps to frame 2 (idx=${idxAfterNext})`);
    await host.waitFor(`document.getElementById('replay-prev').disabled === false`, 'replay prev enabled after step');
    const replayPainted = await host.eval(`(() => { const c = document.getElementById('board-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 400) if (d[i] !== 0) n++; return n > 50; })()`);
    assert(replayPainted, 'replay frame renders the board');
    await host.eval(`document.getElementById('replay-exit').click(); true`);
    await host.waitFor(`window.__p2pApp.replay === null && document.getElementById('replay-bar').classList.contains('hidden')`, 'replay exited');
    assert(true, `replay recorded ${replayCount} frames, stepped and exited cleanly`);
    // Capture a portable export payload before the local session is torn down.
    const localReplayJson = await host.eval(`(() => {
      const s = window.__p2pApp.session;
      return JSON.stringify({ format: 'pummel-p2p.replay', version: 1, mode: s.mode, room: null, frameCount: s.replay.length, frames: s.replay.map((f) => ({ label: f.label || '', state: f.state })) });
    })()`);
    await host.eval(`(() => { document.querySelector('.party-top button').click(); return true; })()`);
    await host.waitFor(`window.__p2pApp.screen === 'home'`, 'local session exited to home');

    // 13c. replay import: feed the exported JSON back through the home-screen import path (File.text → parseReplayImport → replay viewer)
    await host.waitFor(`!!document.getElementById('btn-import-replay') && !!document.getElementById('replay-file')`, 'replay import controls visible');
    await host.eval(`(() => {
      const file = new File([${JSON.stringify(localReplayJson)}], 'local-replay.json', { type: 'application/json' });
      window.__p2pApp._importReplayFile(file);
      return true;
    })()`);
    await host.waitFor(`window.__p2pApp.screen === 'party' && window.__p2pApp.session?.mode === 'replay' && !!window.__p2pApp.replay`, 'imported replay opened in viewer', 5000);
    const viewer = await host.eval(`({ title: document.getElementById('party-title').textContent, barShown: !document.getElementById('replay-bar').classList.contains('hidden'), frames: window.__p2pApp.replay.frames.length, idx: window.__p2pApp.replay.idx })`);
    assert(viewer.barShown && viewer.frames === replayCount && viewer.idx === 0, `imported replay loaded (${viewer.frames} frames)`);
    assert(viewer.title.includes('回放'), `viewer title marks replay mode (${viewer.title})`);
    await host.eval(`document.getElementById('replay-next').click(); true`);
    assert(await host.eval(`window.__p2pApp.replay.idx`) === 1, 'imported replay steps to frame 2');
    const importedPainted = await waitFor(async () => host.eval(`(() => { const c = document.getElementById('board-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 400) if (d[i] !== 0) n++; return n > 50; })()`), { label: 'imported replay frame renders the board', timeout: 3000 });
    assert(importedPainted, 'imported replay frame renders the board');
    // An invalid file is rejected with a toast and does not open the viewer.
    await host.eval(`window.__p2pApp._exitReplay(); true`);
    await host.waitFor(`window.__p2pApp.screen === 'home'`, 'replay viewer exited to home');
    await host.eval(`(() => { window.__p2pApp._importReplayFile(new File(['{"format":"bogus"}'], 'bad.json', { type: 'application/json' })); return true; })()`);
    await waitFor(async () => (await host.eval(`document.querySelector('.toast-box')?.textContent || ''`)).includes('导入回放失败'), { label: 'invalid replay toast shown', timeout: 5000 });
    assert(await host.eval(`window.__p2pApp.screen === 'home' && window.__p2pApp.session === null`), 'invalid replay leaves the app on home');
    console.log(`  ok - replay export/import round-trip in the browser (${replayCount} frames)`);

    const errs = [...host.errors, ...guest.errors];
    assert(errs.length === 0, `no JS errors in either page (${errs.slice(0, 3).join(' | ')})`);

    console.log('  ok - legacy ?chain=0 host-authority regression flow complete');
    return dcMs >= 0 ? 'WebRTC DC ' + dcMs + 'ms' : 'relay fallback';
}

const outcome = await main().catch((err) => { console.error(err); return 'FAIL'; });
process.exit(outcome === 'FAIL' ? 1 : 0);