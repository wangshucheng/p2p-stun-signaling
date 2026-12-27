// Headless-browser E2E for the page-driven on-chain auto duel (optional, zero npm deps).
//
// Spawns the real server.js and four independent headless Chrome/Edge instances
// (one host + three guests), opens the real app with `?chain=1&duel=1`, joins
// them into one room, and waits for the first two miner peers to auto-play the
// deterministic duel all the way to EndBlock while the other two miners follow
// consensus + finality. It then:
//   - asserts all four browser pages reached Done with identical chain tip and
//     no faults/violations/divergences/invalid drops;
//   - checks player transaction envelopes were broadcast and injected on chain;
//   - extracts the settlement payloads from both player pages, verifies their
//     EndBlocks with the descriptor miner keys, and compares their semantics
//     (signature subsets may differ);
//   - activates a fresh Node-only LedgerService for the same room descriptor,
//     settles the browser payload, and replays the second player payload
//     idempotently to confirm the UI -> Node ledger loop end to end.
//
// With `--evm` it also settles the same browser duel through PummelSettlement (points-escrow
// mode: internal points, no ETH value) on an EVM chain (local anvil/ganache or Base Sepolia):
//   pre-game : owner mintPoints demo faucet → optional setValidators → host open() → player1 join()
//              (open/join debit spendable points; the contract never receives ETH)
//   post-game: browser payload + stateRoot → 3-of-4 validator signatures → settle()
//              → assert credits (validators/treasury/host/player1), SessionSettled event,
//                escrow conservation, second settle rejected, host withdraw() (credit -> points)
//
// Usage:
//   npm run e2e:chain
//   npm run e2e:chain:cross-input   # adds &crossInput=1 and drives real page turns
//   npm run e2e:chain:evm -- --evm-rpc http://127.0.0.1:8545 --evm-contract 0x<deployed> \
//        --evm-owner-key 0x<owner> --evm-host-key 0x<host> --evm-player1-key 0x<player1> \
//        [--evm-relayer-key 0x..] [--evm-validator-keys k0,k1,k2,k3] \
//        [--evm-reward-scale N] [--evm-ttl-secs N] [--evm-timeout-ms N]
//   (env equivalents: E2E_CHAIN_EVM=1 E2E_EVM_RPC E2E_EVM_CONTRACT E2E_EVM_OWNER_KEY
//        E2E_EVM_HOST_KEY E2E_EVM_PLAYER1_KEY E2E_EVM_RELAYER_KEY E2E_EVM_VALIDATOR_KEYS ...)
//   CHROME_PATH="/path/to/chrome" npm run e2e:chain
//
// Requires Node >= 22 (global WebSocket/fetch) and a local Chrome/Edge/Chromium.

const CROSS_INPUT = process.argv.includes('--cross-input') || process.env.E2E_CHAIN_CROSS_INPUT === '1';
const EVM = process.argv.includes('--evm') || process.env.E2E_CHAIN_EVM === '1';
const PAGE_PATH = '/' + '?chain=1&duel=1'
  + (CROSS_INPUT ? '&crossInput=1' : '')
  + (EVM ? '&evmSign=1' : '');

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LedgerService } from '../src/chain/ledger.js';
import { ROOM_DUEL_PARAMS, buildRoomChainSession } from '../src/chain/room-chain.js';
import { PHASE } from '../src/chain/consensus.js';
import { activateRoomLedgerSession, settleRoomLedgerSession } from '../src/chain/room-ledger.js';
import { decodeEndBlock, verifyEndBlock } from '../src/chain/protocol.js';
import { bytesToHex, hexToBytes, utf8 } from '../src/chain/bytes.js';
import { verifyBytes as pureVerifyBytes } from '../src/chain/keys-pure.js';
import { EvmRelayer, buildOpenParams, descriptorToJson, descriptorFromJson } from '../src/chain/evm-relayer.js';
import { buildEvmSettlement, keccak256Hex, settlementDigest } from '../src/chain/evm-settlement.js';
import { encodeSettleCalldata } from '../src/chain/evm-tx.js';
import { addressFromPrivateKey, verifyDigest } from '../src/chain/secp256k1.js';
import {
  loadEvmConfig, evmPreGame, checkBrowserSigningPanel, evmPostGame,
} from './lib/e2e-evm-stage.mjs';
import { launchChromeCdp } from './lib/cdp-chrome.mjs';
import { createIsolatedStorageDir, isolatedServerEnv } from './lib/isolated-server-storage.mjs';
import { isForbiddenFetchPort } from '../src/server/port-policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 12000, interval = 150, label = 'condition' } = {}) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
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
}

function chromeArgs(cdpPort, profileDir) {
  return [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--mute-audio', '--window-size=1280,900',
    '--autoplay-policy=no-user-gesture-required',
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

/** Read the live RoomChainSession summary from one browser page (null-safe before load). */
async function readChain(pg) {
  return pg.eval(`(() => {
    const app = window.__p2pApp;
    const chain = app && app.chain;
    if (!chain) {
      return {
        hasChain: false,
        screen: app ? app.screen : null,
        loadError: app ? app.chainLoadError : 'no app',
        lobbyPeerId: app && app.lobby ? app.lobby.peerId : null,
        lobbyPeers: app && app.lobby ? app.lobby.peers.length : 0,
      };
    }
    const st = chain.stats();
    const node = st.runtime && st.runtime.node ? st.runtime.node : null;
    const el = document.getElementById('chain-status');
    const m = st.match;
    return {
      hasChain: true,
      screen: app.screen,
      loadError: app.chainLoadError,
      lobbyPeerId: app.lobby ? app.lobby.peerId : null,
      lobbyPeers: app.lobby ? app.lobby.peers.length : 0,
      state: st.state,
      roomId: st.roomId,
      peerCount: st.peerCount,
      peerIds: st.peerIds,
      localPeerId: st.localPeerId,
      localMinerId: st.localMinerId,
      localPlayerId: st.localPlayerId,
      playerPeers: st.playerPeers,
      sessionIdHex: st.sessionIdHex,
      genesisHashHex: st.genesisHashHex,
      autoMatch: st.autoMatch,
      crossInputMode: app.crossInputMode === true,
      errors: st.errors,
      callbackErrors: st.callbackErrors,
      lastError: st.lastError,
      playerTx: st.playerTx,
      inputEnvelopes: st.inputEnvelopes,
      partyInput: chain && typeof chain.partyInputStats === 'function' ? chain.partyInputStats() : null,
      match: m ? {
        playerId: m.playerId,
        epoch: m.epoch,
        chainLen: m.chainLen,
        blocksApplied: m.blocksApplied,
        mismatches: m.mismatches,
        errors: m.errors,
        lastError: m.lastError,
        commitEpochs: m.commitEpochs,
        revealEpochs: m.revealEpochs,
        commitTxSends: m.commitTxSends,
        revealTxSends: m.revealTxSends,
        txRetries: m.txRetries,
        txConfirmed: m.txConfirmed,
        revealsSkipped: m.revealsSkipped,
        finished: m.finished,
        settlementReady: m.settlementReady,
        winner: m.winner,
        resultCode: m.resultCode,
        result: m.result,
        lastEpoch: m.lastEpoch,
        rewardTotal: m.rewardTotal,
        partyInputConsumed: m.partyInputConsumed,
        partyInputBySource: m.partyInputBySource,
        partyInputByOp: m.partyInputByOp,
        crossPeerInputEnabled: m.crossPeerInputEnabled,
        crossPeerInput: m.crossPeerInput,
        crossPeerModes: m.crossPeerModes,
        crossPeerLastMode: m.crossPeerLastMode,
        crossPeerTranscript: m.crossPeerTranscript,
        inputWindows: m.inputWindows,
        crossInputLeftover: m.crossInputLeftover,
        player: m.player ? {
          confirmedEpoch: m.player.confirmedEpoch,
          blocksApplied: m.player.blocksApplied,
          mismatches: m.player.mismatches,
          endBlockReady: m.player.endBlockReady,
          endBlockValidSigs: m.player.endBlockValidSigs,
          errors: m.player.errors,
          inputUsage: m.player.inputUsage,
        } : null,
      } : null,
      node: node ? {
        started: !!node.started,
        finished: !!node.finished,
        phaseName: node.phaseName,
        epoch: node.epoch,
        chainLen: node.chainLen,
        stateRoot: node.stateRoot,
        faults: node.faults,
        violations: node.violations,
        divergences: node.divergences,
        dropped: node.dropped,
        finalityDelivered: node.finalityDelivered,
        finalityPending: node.finalityPending,
        syncActive: node.syncActive,
        syncPages: node.syncPages,
        frozenRecoveryRequests: node.frozenRecoveryRequests,
        frozenRecoveries: node.frozenRecoveries,
        frozenRecoveryPending: node.frozenRecoveryPending,
        frozenReason: node.frozenReason,
        endBlock: node.endBlock,
      } : null,
      uiText: el ? el.textContent : '',
      uiTitle: el ? el.title : '',
      uiVisible: !!el && !el.classList.contains('hidden'),
      uiClass: el ? el.className : '',
    };
  })()`);
}

function progressLine(snaps) {
  return snaps.map((s, i) => {
    if (!s.hasChain) return `p${i}:loading`;
    const m = s.match ? ` m:ep${s.match.epoch}/blk${s.match.blocksApplied}/${s.match.finished ? 'fin' : 'run'}` : '';
    const n = s.node ? ` n:${s.node.phaseName}#${s.node.chainLen}/${s.node.finished ? 'Done' : '...'}` : '';
    return `p${i}:${s.state}/m${s.localMinerId}${m}${n}`;
  }).join(' | ');
}

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log('[e2e-chain] SKIP: no Chrome/Edge/Chromium found. Set CHROME_PATH to run this E2E.');
    return 'SKIP';
  }
  if (typeof WebSocket !== 'function') {
    console.log('[e2e-chain] SKIP: Node >= 22 (global WebSocket) is required.');
    return 'SKIP';
  }

  let evm = null;
  if (EVM) {
    try {
      evm = loadEvmConfig();
    } catch (err) {
      console.error('[e2e-chain] EVM config error: ' + err.message);
      return 'FAIL';
    }
  }

  const port = await freePort();
  const BASE = `http://127.0.0.1:${port}`;
  const SECRET = crypto.randomBytes(24).toString('hex');
  const names = ['host', 'g1', 'g2', 'g3'];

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
  let ledgerDir = null;
  const cleanup = async () => {
    for (const p of pages) { try { p.ws.close(); } catch { /* ignore */ } }
    for (const c of chromes) { try { c.kill(); } catch { /* ignore */ } }
    try { server.kill(); } catch { /* ignore */ }
    await sleep(600);
    for (const dir of profiles) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
    if (ledgerDir) { try { fs.rmSync(ledgerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ } }
  };

  try {
    await waitFor(async () => { try { const r = await fetch(BASE + '/api/health'); return r.ok; } catch { return false; } }, { label: 'server health', timeout: 10000 });
    console.log(`[e2e-chain] server up on ${BASE} (browser: ${path.basename(browser)})`);

    const cdpPorts = [];
    for (let i = 0; i < 4; i += 1) cdpPorts.push(await freePort());
    const launches = await Promise.all(names.map((name, i) => launchChromeCdp({
      binary: browser,
      name,
      cdpPort: cdpPorts[i],
      profilePrefix: `p2p-chain-e2e-${name}-`,
      chromeArgs,
      register: ({ child, dir }) => { chromes.push(child); profiles.push(dir); },
    })));
    pages.push(...await Promise.all(launches.map((l, i) => connectFirstPage(l.target, names[i]))));

    // 1. Host creates a room from the `?chain=1&duel=1` page.
    const host = pages[0];
    await host.goto(BASE + PAGE_PATH);
    await host.waitFor(`!!document.getElementById('btn-create')`, 'home loaded');
    await host.eval(`(() => {
      document.getElementById('nick').value = 'ChainHost';
      document.getElementById('room-name').value = 'BrowserDuelE2E';
      document.getElementById('btn-create').click();
      return true;
    })()`);
    await host.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'host lobby');
    const code = await host.eval(`document.querySelector('.lobby .room-code .code').textContent.trim()`);
    assert(/^[A-Z0-9_-]{4,32}$/.test(code), `host created room ${code} on ?chain=1&duel=1`);

    // 2. Three guests join through invite links preserving ?chain=1&duel=1.
    for (let i = 1; i < 4; i += 1) {
      const pg = pages[i];
      await pg.goto(`${BASE}${PAGE_PATH}#room=${code}`);
      await pg.waitFor(`!!document.getElementById('join-code')`, 'home loaded');
      await pg.waitFor(`document.getElementById('join-code').value === ${JSON.stringify(code)}`, 'invite code prefilled', 5000);
      await pg.eval(`(() => {
        document.getElementById('nick').value = ${JSON.stringify('DuelGuest' + i)};
        document.getElementById('btn-join').click();
        return true;
      })()`);
      await pg.waitFor(`!!document.querySelector('.lobby .room-code .code')`, 'guest lobby');
      await host.waitFor(`document.querySelectorAll('#lobby-peers .peer-row').length === ${i + 1}`, `host sees ${i + 1} peers`);
    }
    await Promise.all(pages.map((pg) => pg.waitFor(`window.__p2pApp.lobby?.peers?.length === 4`, 'lobby has 4 peers')));

    // 3. All four peers become active room miners (the first two sorted peerIds own player 0/1).
    const active = await waitFor(async () => {
      const snaps = await Promise.all(pages.map(readChain));
      if (snaps.some((s) => s.hasChain && s.state === 'error')) {
        throw new Error('chain session error: ' + snaps.map((s) => s.lastError || s.loadError || '').join(' | '));
      }
      return snaps.every((s) => s.hasChain && s.state === 'active' && s.peerCount === 4) ? snaps : null;
    }, { timeout: 30000, interval: 250, label: 'four active browser chain sessions' });
    assert(active.every((s) => s.autoMatch === true), 'all pages autoMatch enabled via ?chain=1&duel=1');
    assert(active.every((s) => s.crossInputMode === CROSS_INPUT),
      `all pages crossInputMode=${CROSS_INPUT} matches explicit page opt-in`);
    assert(new Set(active.map((s) => s.localMinerId)).size === 4, `four peers hold unique miner seats (${active.map((s) => s.localMinerId).join(',')})`);
    const sessionIdHex = active[0].sessionIdHex;
    assert(active.every((s) => s.sessionIdHex === sessionIdHex && s.genesisHashHex === active[0].genesisHashHex), 'all pages derive the same session id and genesis hash');
    const playerSeats = active.filter((s) => s.localPlayerId !== null && s.localPlayerId !== undefined);
    assert(playerSeats.length === 2 && playerSeats.some((s) => s.localPlayerId === 0) && playerSeats.some((s) => s.localPlayerId === 1), 'two player seats active (player 0/1 on first two miner peers)');
    console.log('  info - miner map: ' + active.map((s) => `${s.localPeerId.slice(0, 8)}#m${s.localMinerId}${s.localPlayerId === null ? '' : '/p' + s.localPlayerId}`).join(' '));

    // Deterministic room descriptor rebuilt in Node from the live room roster
    // (also carries miners[].settleAddress + dev secp256k1 settle keys for --evm).
    const descriptor = buildRoomChainSession({
      roomId: active[0].roomId,
      peerIds: active[0].peerIds,
      params: ROOM_DUEL_PARAMS,
    });
    assert(descriptor.ready && descriptor.sessionIdHex === sessionIdHex && descriptor.genesisHashHex === active[0].genesisHashHex,
      'Node rebuilds the exact browser room descriptor (session id + genesis hash + settle addresses)');
    assert(descriptor.miners.every((m) => /^0x[0-9a-f]{40}$/.test(m.settleAddress)),
      `room descriptor carries 4 miner settleAddresses (${descriptor.miners.map((m) => m.settleAddress.slice(0, 8) + '…').join(', ')})`);

    let evmState = null;
    if (evm) {
      // Pre-game EVM stage runs while the four browsers play the duel: validators, open, join.
      evmState = await evmPreGame(evm, descriptor);
    }

    if (CROSS_INPUT) {
      // Start the real 4-player game and its turn/minigame inputs at the first aligned
      // CommitWindow (epoch 0 when caught, otherwise the next one) instead of waiting for
      // two warm-up blocks. The seeded duel core can finish in as few as ~4 blocks, so
      // pre-warming lets the heuristic consume HP before any real input is frozen, and a
      // short game then ends before the two turn rounds + minigame render inputs can all
      // be consumed by joint planners. Starting early keeps the same assertions while
      // giving real inputs the whole duel horizon.
      // Building the real online session/UI on the host is a single synchronous ~1s
      // main-thread task, so scheduling it right after the window opens keeps it inside
      // Wc (>=1800ms remaining).
      const commitReady = await waitFor(async () => {
        const poses = await Promise.all(pages.map((pg) => pg.eval(`(() => {
          const n = window.__p2pApp && window.__p2pApp.chain && window.__p2pApp.chain.runtime && window.__p2pApp.chain.runtime.node;
          if (!n) return null;
          return {
            isCommit: n.phase === ${PHASE.CommitWindow},
            epoch: n.epoch,
            remain: n.phaseDeadline - n.now,
            chainLen: Array.isArray(n.chain) ? n.chain.length : 0,
            finished: !!n.finished,
          };
        })()`)));
        if (!poses.every(Boolean)) return null;
        if (!poses.every((p) => !p.finished)) return null;
        return poses.every((p) => p.isCommit && p.epoch === poses[0].epoch && p.remain >= 1800) ? poses : null;
      }, { timeout: 40000, interval: 30, label: 'all pages aligned early in a block CommitWindow' });
      console.log('  info - starting real game inside aligned CommitWindow: ' + commitReady.map((p) => `#${p.chainLen}@${p.epoch}/${Math.round(p.remain)}ms`).join(' '));
      // 3b. Start a real online party game on the page (4 human players) and drive
      // two complete real rounds on all four pages, then real minigame input while the
      // round-2 minigame runs. Each page action calls OnlineHost/GuestSession.onInput
      // -> RoomChainSession.recordPartyInput -> signed cross-peer input protocol.
      // Patch Date.now/Math.random only around the synchronous host session construction
      // so GameCore starts from a fixed seed: with minigameEveryRounds=2 its first two
      // rounds contain no skips/shop/minigame tiles, then the round-2 minigame (tug-war)
      // starts after every seat has acted twice. This keeps the real input-path E2E
      // deterministic without touching chain or game logic.
      await host.eval(`(() => {
        const app = window.__p2pApp;
        if (app && app.lobby && app.lobby.settings) app.lobby.settings.minigameEveryRounds = 2;
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent && b.textContent.includes('开始游戏'));
        if (!btn) throw new Error('start online game button not found');
        const realNow = Date.now;
        const realRandom = Math.random;
        Date.now = () => 0;
        Math.random = () => 0.001;
        try { btn.click(); } finally { Date.now = realNow; Math.random = realRandom; }
        return true;
      })()`);
      await Promise.all(pages.map((pg, i) => pg.waitFor(
        `!!(window.__p2pApp && window.__p2pApp.screen === 'party' && window.__p2pApp.session && window.__p2pApp.session.state && window.__p2pApp.session.state.players && window.__p2pApp.session.state.players.length === 4 && window.__p2pApp.session.state.phase === 'playing')`,
        `${names[i]} real online party session playing`,
        15000,
      )));
      const inputT0 = Date.now();
      const driveTurns = await waitFor(async () => {
        const results = await Promise.all(pages.map((pg) => pg.eval(`(() => {
          const app = window.__p2pApp;
          const s = app && app.session;
          const l = app && app.lobby;
          if (!s || !s.state || !l) return { wait: true, why: 'no-session' };
          const st = s.state;
          const chain = app.chain;
          const pi = chain && typeof chain.partyInputStats === 'function' ? chain.partyInputStats() : null;
          const inMinigame = !!(st.turn && st.turn.phase === 'minigame') || !!(s.mg && s.mg.id);
          if (st.phase === 'playing' && !inMinigame) {
            const cur = st.players[st.currentSeat];
            if (cur && cur.id === l.peerId && (st.turn.phase === 'roll' || st.turn.phase === 'shop')) {
              const key = st.round + ':' + st.currentSeat + ':' + st.turn.phase + ':' + st.lastEventId;
              window.__e2eDriveKeys = window.__e2eDriveKeys || [];
              if (!window.__e2eDriveKeys.includes(key)) {
                window.__e2eDriveKeys.push(key);
                if (window.__e2eDriveKeys.length > 128) window.__e2eDriveKeys.shift();
                if (st.turn.phase === 'roll') s.act('roll'); else s.act('shopBuy', { itemId: null });
                return { acted: st.turn.phase, round: st.round, inMinigame, turn: pi ? pi.bySource.turn : 0, render: pi ? pi.bySource.render : 0, mgInput: pi ? pi.byOp.mgInput : 0 };
              }
            }
          }
          return { wait: true, why: inMinigame ? 'in-minigame' : 'waiting-turn', inMinigame, turn: pi ? pi.bySource.turn : 0, render: pi ? pi.bySource.render : 0, mgInput: pi ? pi.byOp.mgInput : 0 };
        })()`)));
        const allTurns = results.every((r) => r && r.turn >= 2);
        const allMinigame = results.every((r) => r && r.inMinigame === true);
        return allTurns && allMinigame ? results : null;
      }, { timeout: 25000, interval: 50, label: 'all four pages played two real rounds and entered the round-2 minigame' });
      console.log(`  ok - four pages played two real rounds into minigame in ${((Date.now() - inputT0) / 1000).toFixed(2)}s: turns=${driveTurns.map((r) => r.turn).join('/')} mg=${driveTurns.map((r) => r.mgInput).join('/')}`);
      // Drive real minigame input through the page InputManager/virtual controls on all
      // four pages; host records via getInput(), guests via the party render loop's
      // OnlineGuestSession.sendMgInput() -> _noteInput -> RoomChainSession feed.
      const keyAll = (kind, code) => Promise.all(pages.map((pg) => pg.eval(`(() => { window.__p2pApp.input.${kind}(${JSON.stringify(code)}); return true; })()`)));
      await keyAll('pressVirtual', 'Space');
      await sleep(180);
      await keyAll('pressVirtual', 'KeyD');
      await sleep(180);
      await keyAll('releaseVirtual', 'Space');
      await sleep(180);
      await keyAll('releaseVirtual', 'KeyD');
      const mgStats = await waitFor(async () => {
        const stats = await Promise.all(pages.map((pg) => pg.eval(`(() => {
          const app = window.__p2pApp;
          const chain = app && app.chain;
          const pi = chain && typeof chain.partyInputStats === 'function' ? chain.partyInputStats() : null;
          if (!pi) return null;
          return { recorded: pi.recorded, turn: pi.bySource.turn, render: pi.bySource.render, mgInput: pi.byOp.mgInput, queued: pi.queued };
        })()`)));
        return stats.every((st) => st && st.turn >= 2 && st.render >= 1 && st.mgInput >= 1) ? stats : null;
      }, { timeout: 8000, interval: 60, label: 'all four pages recorded two turn rounds and real minigame inputs' });
      console.log(`  ok - real page inputs recorded in ${((Date.now() - inputT0) / 1000).toFixed(2)}s: turns=${mgStats.map((st) => st.turn).join('/')} render=${mgStats.map((st) => st.render).join('/')} mgInput=${mgStats.map((st) => st.mgInput).join('/')}`);
    }

    // 4. Wait for the deterministic auto duel to reach EndBlock on all four pages.
    const duelT0 = Date.now();
    const duelTimeout = Number(process.env.E2E_CHAIN_TIMEOUT_MS || 180000);
    let lastLog = 0;
    let lastSnaps = active;
    const finished = await waitFor(async () => {
      const snaps = await Promise.all(pages.map(readChain));
      lastSnaps = snaps;
      if (Date.now() - lastLog >= 5000) {
        lastLog = Date.now();
        console.log(`  info - duel ${((Date.now() - duelT0) / 1000).toFixed(1)}s: ${progressLine(snaps)}`);
      }
      if (snaps.some((s) => s.hasChain && s.state === 'error')) {
        throw new Error('chain session fell into error: ' + snaps.map((s) => s.lastError || s.loadError || '').join(' | '));
      }
      return snaps.every((s) => s.hasChain && s.node && s.node.finished && (!s.match || s.match.finished)) ? snaps : null;
    }, { timeout: duelTimeout, interval: 300, label: 'full browser auto duel to EndBlock' });
    console.log(`  ok - full auto duel finished on all pages in ${((Date.now() - duelT0) / 1000).toFixed(1)}s: ${progressLine(finished)}`);
    await sleep(400); // allow the final onUpdate render of the badge
    const finalSnaps = await Promise.all(pages.map(readChain));
    const crossTranscripts = CROSS_INPUT
      ? await Promise.all(pages.map((pg) => pg.eval(`(() => {
        const chain = window.__p2pApp && window.__p2pApp.chain;
        return chain && typeof chain.crossInputTranscript === 'function' ? chain.crossInputTranscript() : null;
      })()`)))
      : null;

    // 5. Per-page invariants + settlement payload extraction.
    const payloads = await Promise.all(pages.map((pg) => pg.eval(`(() => {
      const chain = window.__p2pApp.chain;
      return chain && typeof chain.settlementPayload === 'function' ? chain.settlementPayload() : null;
    })()`)));

    const chainLen = finalSnaps[0].node.chainLen;
    const stateRoot = finalSnaps[0].node.stateRoot;
    assert(Number.isInteger(chainLen) && chainLen > 0 && chainLen < 80, `duel produced a finished chain of ${chainLen} blocks`);
    for (let i = 0; i < 4; i += 1) {
      const s = finalSnaps[i];
      assert(s.state === 'active' && s.errors === 0 && s.callbackErrors === 0 && !s.lastError,
        `${names[i]} chain session clean (state=${s.state}, errors=${s.errors}, callbacks=${s.callbackErrors})`);
      assert(s.node.finished === true && s.node.phaseName === 'Done' && s.node.chainLen === chainLen && s.node.stateRoot === stateRoot,
        `${names[i]} reached Done at chainLen=${s.node.chainLen} with shared stateRoot`);
      assert(s.node.faults === 0 && s.node.violations === 0 && s.node.divergences === 0 && s.node.dropped.invalid === 0,
        `${names[i]} has zero faults/violations/divergences/invalid drops (faults=${s.node.faults}, violations=${s.node.violations}, divergences=${s.node.divergences}, invalidDrops=${s.node.dropped.invalid}, phase=${s.node.phaseName}, chainLen=${s.node.chainLen})`);
      assert(s.playerTx.received > 0 && s.playerTx.injected > 0 && s.playerTx.invalid === 0
        && s.playerTx.acksInvalid === 0 && s.playerTx.ackSendFailures === 0,
        `${names[i]} received/injected player TX envelopes without invalid ones (received=${s.playerTx.received}, injected=${s.playerTx.injected}, ackInvalid=${s.playerTx.acksInvalid})`);
      const terminalBadge = s.localPlayerId === null ? s.uiText.includes('Done') : s.uiText.includes('对局结束');
      assert(s.uiVisible && s.uiText.includes('链演示') && terminalBadge && s.uiText.includes(`链高 ${chainLen}`),
        `${names[i]} chain status badge reflects the finished chain height ${chainLen} (${s.uiText.slice(0, 64)})`);
      if (s.localPlayerId === 0 || s.localPlayerId === 1) {
        const m = s.match;
        assert(m && m.playerId === s.localPlayerId, `${names[i]} has player bridge stats for its own seat`);
        assert(m.finished && m.settlementReady && m.mismatches === 0 && m.errors === 0 && m.revealsSkipped === 0,
          `${names[i]} player #${m.playerId} bridge finished cleanly (epochs=${m.commitEpochs}/${m.revealEpochs}, mismatch=${m.mismatches})`);
        assert(m.blocksApplied === chainLen && m.commitEpochs === chainLen && m.revealEpochs === chainLen,
          `${names[i]} player verified every block and committed/revealed every epoch`);
        assert(m.commitTxSends >= chainLen && m.revealTxSends >= chainLen && s.playerTx.broadcasts > 0 && s.playerTx.networkSends > 0,
          `${names[i]} player broadcast signed commit/reveal envelopes over the floor (sends=${s.playerTx.networkSends}, retries=${m.txRetries})`);
        assert(s.playerTx.acksReceived > 0 && s.playerTx.confirmed > 0 && m.txConfirmed > 0,
          `${names[i]} player TX ACK hints confirmed phases (acks=${s.playerTx.acksReceived}, confirmed=${s.playerTx.confirmed}, bridgeConfirmed=${m.txConfirmed})`);
        assert(m.player && m.player.endBlockReady && m.player.endBlockValidSigs >= 3,
          `${names[i]} player verified EndBlock quorum signatures (${m.player ? m.player.endBlockValidSigs : 0} valid)`);
        assert(s.uiText.includes('对局结束'), `${names[i]} UI reports duel finished (${s.uiText.slice(0, 64)})`);
        if (CROSS_INPUT) {
          assert(s.partyInput && s.partyInput.recorded >= 3 && s.partyInput.bySource.turn >= 2
            && s.partyInput.bySource.render >= 1 && s.partyInput.byOp.mgInput >= 1,
            `${names[i]} page recorded two turn rounds and real minigame input into chain feed (turn=${s.partyInput ? s.partyInput.bySource.turn : 0}, render=${s.partyInput ? s.partyInput.bySource.render : 0}, mgInput=${s.partyInput ? s.partyInput.byOp.mgInput : 0})`);
          assert(m.crossPeerInputEnabled === true, `${names[i]} cross-peer input protocol was enabled on the page bridge`);
          assert(m.crossPeerModes && m.crossPeerModes.joint >= 2,
            `${names[i]} reached multiple joint cross-peer epochs (joint=${m.crossPeerModes ? m.crossPeerModes.joint : 0}, empty=${m.crossPeerModes ? m.crossPeerModes.empty : 0}, safe=${m.crossPeerModes ? m.crossPeerModes.safe : 0})`);
          assert(m.crossPeerInput && m.crossPeerInput.sent.bundle >= 2 && m.crossPeerInput.received.bundle >= 2,
            `${names[i]} exchanged signed input bundles across epochs with the opponent player peer`);
          assert(m.crossPeerInput.invalid === 0 && m.crossPeerInput.rejected === 0,
            `${names[i]} cross-peer protocol had zero invalid/rejected envelopes`);
          if (m.playerId === 0) {
            assert(m.crossPeerInput.sent.plan >= 2 && m.crossPeerInput.sent.go >= 2 && m.crossPeerInput.received.ack >= 2,
              `${names[i]} player 0 coordinated multiple plan/go rounds and received ack`);
          } else {
            assert(m.crossPeerInput.sent.ack >= 2 && m.crossPeerInput.received.plan >= 2 && m.crossPeerInput.received.go >= 2,
              `${names[i]} player 1 received multiple plan/go rounds and sent ack`);
          }
          assert(s.inputEnvelopes && s.inputEnvelopes.sent >= 2 && s.inputEnvelopes.networkSends >= 2 && s.inputEnvelopes.received >= 2,
            `${names[i]} RoomChainSession routed __chainInput envelopes across epochs (sent=${s.inputEnvelopes ? s.inputEnvelopes.sent : 0}, recv=${s.inputEnvelopes ? s.inputEnvelopes.received : 0})`);
          assert(s.inputEnvelopes.invalid === 0 && s.inputEnvelopes.sendFailures === 0,
            `${names[i]} __chainInput routing had zero invalid/failed envelopes`);
          assert(m.partyInputConsumed >= 2 && m.partyInputBySource.turn >= 2
            && m.partyInputBySource.render >= 1 && m.partyInputByOp.mgInput >= 1,
            `${names[i]} joint planner consumed multi-round turn and minigame inputs (consumed=${m.partyInputConsumed}, turn=${m.partyInputBySource.turn}, render=${m.partyInputBySource.render}, mgInput=${m.partyInputByOp.mgInput})`);
          assert(m.player && m.player.inputUsage && m.player.inputUsage.consumed === m.partyInputConsumed,
            `${names[i]} player inputUsage consumed matches bridge stats`);
          assert(m.inputWindows && m.inputWindows.plannedEpochs >= 2 && m.inputWindows.frozenEpochs >= 2
            && m.inputWindows.jointWithInput >= 2 && m.inputWindows.jointWithTurn >= 1 && m.inputWindows.jointWithRender >= 1,
            `${names[i]} input windows advanced across epochs (frozen=${m.inputWindows ? m.inputWindows.frozenEpochs : 0}, planned=${m.inputWindows ? m.inputWindows.plannedEpochs : 0}, jointWithInput=${m.inputWindows ? m.inputWindows.jointWithInput : 0})`);
          assert(s.partyInput.consumed === m.partyInputConsumed + m.crossInputLeftover,
            `${names[i]} feed consumed equals planned inputs + carried leftover (${s.partyInput.consumed} = ${m.partyInputConsumed} + ${m.crossInputLeftover})`);
          const tr = crossTranscripts && crossTranscripts[i];
          assert(tr && tr.version === 1 && /^[0-9a-f]{64}$/.test(tr.digest || ''),
            `${names[i]} exposes a versioned joint transcript digest (${tr && tr.digest ? tr.digest.slice(0, 12) : 'none'}…)`);
          assert(m.crossPeerTranscript && m.crossPeerTranscript.digest === tr.digest && m.crossPeerTranscript.jointEpochs === tr.jointEpochs,
            `${names[i]} bridge stats bind the same transcript digest/epoch count`);
          assert(s.uiText.includes('跨端输入 联合') && s.uiTitle.includes('跨端输入 联合'),
            `${names[i]} chain badge exposes cross-input joint/empty/safe status`);
          assert(s.uiTitle.includes('联合摘要 ' + tr.digest.slice(0, 8)) && s.uiTitle.includes('输入窗口 冻结'),
            `${names[i]} chain badge title exposes joint transcript digest and input window counters`);
        }
      } else {
        assert(s.match === null, `${names[i]} miner #${s.localMinerId} runs no player bridge`);
        if (CROSS_INPUT) {
          assert(s.inputEnvelopes && s.inputEnvelopes.sent === 0 && s.inputEnvelopes.received === 0 && s.inputEnvelopes.invalid === 0,
            `${names[i]} non-player miner relayed no __chainInput envelopes`);
        }
      }
    }
    assert(finalSnaps.every((s) => s.genesisHashHex === finalSnaps[0].genesisHashHex && s.roomId === finalSnaps[0].roomId), 'all four pages stayed on the same room/session');

    let crossSyncInfo = '';
    if (CROSS_INPUT) {
      const i0 = finalSnaps.findIndex((s) => s.localPlayerId === 0);
      const i1 = finalSnaps.findIndex((s) => s.localPlayerId === 1);
      const t0 = crossTranscripts[i0];
      const t1 = crossTranscripts[i1];
      assert(!!t0 && !!t1, 'both player pages expose a cross-input transcript');
      assert(t0.digest === t1.digest, `cross-end joint transcript digests match (${String(t0.digest).slice(0, 12)}… vs ${String(t1.digest).slice(0, 12)}…)`);
      assert(JSON.stringify(t0.entries) === JSON.stringify(t1.entries),
        'both player pages agree epoch-by-epoch on planId, payload digest, state roots and consumed input usage');
      assert(t0.entries.length >= 2, `joint transcript covers multiple epochs (${t0.entries.length})`);
      const totals = [{ turn: 0, render: 0 }, { turn: 0, render: 0 }];
      let activeJointEpochs = 0;
      let consumedSum = 0;
      for (const entry of t0.entries) {
        assert(Number.isInteger(entry.epoch) && entry.epoch >= 0 && /^[0-9a-f]{64}$/.test(entry.planId || '')
          && /^[0-9a-f]{64}$/.test(entry.payloadDigest || '') && /^[0-9a-f]{64}$/.test(entry.stateRootBefore || '')
          && /^[0-9a-f]{64}$/.test(entry.stateRootAfter || ''), `joint transcript entry epoch ${entry.epoch} is well-formed`);
        const epochConsumed = entry.consumed[0] + entry.consumed[1];
        assert(epochConsumed === (entry.bySource[0].turn + entry.bySource[0].render + entry.bySource[1].turn + entry.bySource[1].render)
          && entry.bySource[0].render === entry.byOp[0].mgInput && entry.bySource[1].render === entry.byOp[1].mgInput,
          `joint transcript epoch ${entry.epoch} source/op counters are consistent`);
        consumedSum += epochConsumed;
        if (epochConsumed > 0) activeJointEpochs += 1;
        for (let pid = 0; pid < 2; pid += 1) {
          totals[pid].turn += entry.bySource[pid].turn;
          totals[pid].render += entry.bySource[pid].render;
        }
      }
      assert(activeJointEpochs >= 2, `joint inputs were consumed in multiple epochs (${activeJointEpochs})`);
      for (let pid = 0; pid < 2; pid += 1) {
        assert(totals[pid].turn >= 2, `player ${pid} consumed both real round turns across joint epochs (${totals[pid].turn})`);
        assert(totals[pid].render >= 1, `player ${pid} consumed real minigame input across joint epochs (${totals[pid].render})`);
      }
      assert(t0.inputWindows.jointWithInput >= 2 && t0.inputWindows.jointWithTurn >= 1 && t0.inputWindows.jointWithRender >= 1,
        `both input windows advanced with turn and minigame inputs (jointWithInput=${t0.inputWindows.jointWithInput}, turn=${t0.inputWindows.jointWithTurn}, render=${t0.inputWindows.jointWithRender})`);
      assert(t0.inputWindows.leftoverMax >= 1 && t0.inputWindows.leftoverCarried >= 1,
        `input window carried leftover records across epochs (max=${t0.inputWindows.leftoverMax}, carried=${t0.inputWindows.leftoverCarried})`);
      assert(t0.inputWindows.jointConsumed === consumedSum && t0.inputWindows.jointConsumedBySource.turn === totals[0].turn + totals[1].turn
        && t0.inputWindows.jointConsumedBySource.render === totals[0].render + totals[1].render,
        `input window totals match transcript consumption (${t0.inputWindows.jointConsumed})`);
      crossSyncInfo = `, jointEpochs=${t0.entries.length}/active=${activeJointEpochs}, turn=${totals[0].turn}/${totals[1].turn}, mgInput=${totals[0].render}/${totals[1].render}, inputDigest=${t0.digest.slice(0, 8)}`;
    }

    // 6. Verify browser payloads against the deterministic descriptor + Node ledger.
    assert(descriptor.sessionIdHex === sessionIdHex && descriptor.genesisHashHex === finalSnaps[0].genesisHashHex
      && descriptor.roomId === finalSnaps[0].roomId,
      'Node-rebuilt room descriptor still matches every finished page (room/session/genesis)');
    const p0 = finalSnaps.find((s) => s.localPlayerId === 0);
    const p1 = finalSnaps.find((s) => s.localPlayerId === 1);
    const sp0 = payloads[finalSnaps.indexOf(p0)];
    const sp1 = payloads[finalSnaps.indexOf(p1)];
    assert(!!sp0 && !!sp1, 'both player pages expose settlement payloads');
    assert(sp0.sessionIdHex === descriptor.sessionIdHex && sp1.sessionIdHex === descriptor.sessionIdHex, 'settlement payloads bind the room session id');
    assert(sp0.lastEpoch === chainLen - 1 && sp1.lastEpoch === chainLen - 1 && sp0.headersHex.length === chainLen && sp1.headersHex.length === chainLen,
      `settlement payloads carry all ${chainLen} block headers and final epoch`);
    assert(sp0.result === sp1.result && sp0.winner === sp1.winner && sp0.resultCode === sp1.resultCode
      && JSON.stringify(sp0.rewards) === JSON.stringify(sp1.rewards) && JSON.stringify(sp0.headersHex) === JSON.stringify(sp1.headersHex),
      'player settlement payloads agree on result, winner, rewards and headers');
    const rewardSum = sp0.rewards.reduce((sum, r) => sum + BigInt(r.amount), 0n);
    assert(sp0.rewards.reduce((sum, r) => sum + r.epochs, 0) === chainLen && rewardSum === BigInt(chainLen) * BigInt(descriptor.params.rewardPerEpoch),
      `Rewards cover every epoch (${rewardSum.toString()} total)`);
    const pubById = Object.fromEntries(descriptor.miners.map((m) => [m.id, hexToBytes(m.publicKeyHex)]));
    const dec0 = decodeEndBlock(hexToBytes(sp0.endBlockHex));
    const dec1 = decodeEndBlock(hexToBytes(sp1.endBlockHex));
    for (const [label, decoded, payload] of [['player0', dec0, sp0], ['player1', dec1, sp1]]) {
      const check = verifyEndBlock(decoded, pubById, pureVerifyBytes, 3);
      assert(check.ok && check.valid >= 3, `${label} EndBlock verifies with >=3 miner signatures (${check.valid})`);
      assert(decoded.lastEpoch === chainLen - 1, `${label} EndBlock binds the final epoch`);
    }
    assert(bytesToHex(dec0.preimage) === bytesToHex(dec1.preimage),
      `both EndBlock variants share the same 95B signed preimage${sp0.endBlockHex === sp1.endBlockHex ? ' (identical bytes)' : ' (different signature subsets)'}`);
    assert(p0.match && sp0.winner === p0.match.winner, `payload winner matches player bridge settlement (${sp0.winner === null ? 'draw/none' : sp0.winner})`);

    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-chain-e2e-ledger-'));
    const ledger = new LedgerService({ walPath: path.join(ledgerDir, 'ledger.wal.jsonl') });
    const activated = activateRoomLedgerSession(ledger, descriptor);
    assert(activated && activated.ok, 'Node ledger activated the browser room session');
    const settled = settleRoomLedgerSession(ledger, descriptor, sp0);
    assert(settled.ok && settled.duplicate === false, 'Node ledger settled the browser payload');
    assert(settled.settlement.totalReward === rewardSum.toString() && settled.settlement.totalReward === (BigInt(chainLen) * BigInt(descriptor.params.rewardPerEpoch)).toString(),
      `ledger credited totalReward=${settled.settlement.totalReward}`);
    const settledAgain = settleRoomLedgerSession(ledger, descriptor, sp1);
    assert(settledAgain.ok && settledAgain.duplicate === true && settledAgain.settlement.endBlockHash === settled.settlement.endBlockHash,
      'second player payload replays idempotently against the same ledger settlement');
    const budget = BigInt(descriptor.params.rewardPerEpoch) * 120n;
    const view = ledger.getSession(descriptor.sessionIdHex);
    assert(view.escrowRemaining === '0' && view.hostRefund === (budget - rewardSum).toString(),
      `settled escrow fully distributed: hostRefund ${view.hostRefund} matches budget ${budget} - rewards ${rewardSum}, escrowRemaining=${view.escrowRemaining}`);

    // 6b. Optional EVM settlement stage: browser payload → PummelSettlement settle → payouts.
    let evmInfo = '';
    if (evm) {
      assert(!!evmState, 'EVM pre-game session context is present');
      const evmResult = await evmPostGame(evm, evmState, sp0, finalSnaps[0].node.stateRoot);
      await checkBrowserSigningPanel(pages, evmState, evmResult);
      evmInfo = `, evmChain=${evmState.chainId}, settleTx=${evmResult.settleTx.slice(0, 14)}…, gas=${evmResult.settleGasUsed},`
        + ` rewards=${evmResult.rewardSum}, refund=${evmResult.expectedRefund}, fee=${evmResult.fee},`
        + ` sigs=${evmResult.signers.length}, withdrawTx=${evmResult.withdrawTx.slice(0, 14)}…`;
    }

    // 7. No uncaught JS errors on any page.
    for (let i = 0; i < 4; i += 1) {
      assert(pages[i].errors.length === 0, `${names[i]} page had no JS errors${pages[i].errors.length ? ': ' + pages[i].errors.slice(0, 2).join(' | ') : ''}`);
    }

    const crossInfo = CROSS_INPUT
      ? `, crossInput=joint${finalSnaps.filter((s) => s.localPlayerId === 0 || s.localPlayerId === 1).map((s) => s.match.crossPeerModes.joint).join('/')}${crossSyncInfo}`
      : '';
    console.log(`[e2e-chain] PASS (chainLen=${chainLen}, stateRoot=${stateRoot.slice(0, 12)}…, totalReward=${settled.settlement.totalReward}, endBlock=${sp0.endBlockHex === sp1.endBlockHex ? 'identical' : 'variant'}${crossInfo}${evmInfo})`);
    return 'PASS';
  } catch (err) {
    console.error('[e2e-chain] FAILED:', err && err.stack ? err.stack : err);
    for (const p of pages) {
      if (p.errors.length) console.error(`--- page ${p.name} errors ---\n` + p.errors.slice(0, 10).join('\n'));
      try { console.error(`--- chain ${p.name} --- ` + JSON.stringify(await readChain(p))); } catch { /* ignore */ }
      try {
        const debug = await p.eval(`(() => {
          const app = window.__p2pApp;
          const n = app && app.chain && app.chain.runtime && app.chain.runtime.node;
          if (!n) return null;
          const rt = app.chain.runtime.stats ? app.chain.runtime.stats() : null;
          return {
            phase: n.phase, epoch: n.epoch, view: n.view, now: n.now, phaseDeadline: n.phaseDeadline,
            faults: n.faults.slice(-6), violations: n.violations.slice(-6), divergences: n.divergences.slice(-6),
            lastSeen: [...n.lastSeen.entries()].map(([id, t]) => [id, t]),
            mesh: app.mesh && app.mesh.stats ? app.mesh.stats() : null,
            transport: rt ? rt.transport : null,
          };
        })()`);
        console.error(`--- node debug ${p.name} --- ` + JSON.stringify(debug));
      } catch { /* ignore */ }
    }
    try { console.error('--- health --- ' + await (await fetch(BASE + '/api/health')).text()); } catch { /* ignore */ }
    console.error('--- server log tail ---\n' + serverLog.join('').split('\n').slice(-20).join('\n'));
    return 'FAIL';
  } finally {
    await cleanup();
  }
}

const outcome = await main().catch((err) => { console.error(err); return 'FAIL'; });
process.exit(outcome === 'FAIL' ? 1 : 0);
