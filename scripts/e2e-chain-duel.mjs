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
// With `--evm` it also settles the same browser duel through PummelSettlement on an
// EVM chain (local anvil/ganache or Base Sepolia):
//   pre-game : optional setValidators(descriptor miners[].settleAddress) → host open() → player1 join()
//   post-game: browser payload + stateRoot → 3-of-4 validator signatures → settle()
//              → assert credits (validators/treasury/host/player1), SessionSettled event,
//                escrow conservation, second settle rejected, host withdraw()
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
const PAGE_PATH = CROSS_INPUT ? '/?chain=1&duel=1&crossInput=1' : '/?chain=1&duel=1';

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
import { EvmRelayer, buildOpenParams, descriptorToJson, descriptorFromJson, openValue } from '../src/chain/evm-relayer.js';
import { buildEvmSettlement, keccak256Hex, settlementDigest } from '../src/chain/evm-settlement.js';
import { encodeSettleCalldata } from '../src/chain/evm-tx.js';
import { addressFromPrivateKey, verifyDigest } from '../src/chain/secp256k1.js';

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

// ---------------------------------------------------------------------------
// EVM settlement stage (--evm): PummelSettlement open → join → settle → withdraw
// ---------------------------------------------------------------------------

const TOPIC = {
  SessionOpened: '0x' + keccak256Hex(utf8('SessionOpened(bytes16,address,address,bytes32,bytes32,uint128,uint128,uint128,uint128,uint32,uint16)')),
  SessionJoined: '0x' + keccak256Hex(utf8('SessionJoined(bytes16,address,uint128)')),
  SessionSettled: '0x' + keccak256Hex(utf8('SessionSettled(bytes16,bytes32,uint8,uint8,uint32,bytes32,bytes32,bytes32,uint128,uint128[4],uint64,uint8)')),
  Withdrawn: '0x' + keccak256Hex(utf8('Withdrawn(address,uint256)')),
  ValidatorsChanged: '0x' + keccak256Hex(utf8('ValidatorsChanged(uint16,address[4])')),
};

function parseFlag(name) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Error(`${name} requires a value`);
  return v;
}

function loadEvmConfig() {
  const get = (flag, env) => {
    const arg = parseFlag(flag);
    if (arg !== null) return arg;
    const e = process.env[env];
    return e !== undefined && e !== '' ? e : null;
  };
  const need = (flag, env) => {
    const v = get(flag, env);
    if (!v) throw new Error(`${flag} (or env ${env}) is required with --evm`);
    return v;
  };
  const cfg = {
    rpcUrl: need('--evm-rpc', 'E2E_EVM_RPC'),
    contract: need('--evm-contract', 'E2E_EVM_CONTRACT'),
    hostKey: need('--evm-host-key', 'E2E_EVM_HOST_KEY'),
    player1Key: need('--evm-player1-key', 'E2E_EVM_PLAYER1_KEY'),
    ownerKey: get('--evm-owner-key', 'E2E_EVM_OWNER_KEY'),
    relayerKey: get('--evm-relayer-key', 'E2E_EVM_RELAYER_KEY'),
    rewardScaleRaw: get('--evm-reward-scale', 'E2E_EVM_REWARD_SCALE'),
    validatorKeysRaw: get('--evm-validator-keys', 'E2E_EVM_VALIDATOR_KEYS'),
    ttlRaw: get('--evm-ttl-secs', 'E2E_EVM_TTL_SECS'),
    timeoutRaw: get('--evm-timeout-ms', 'E2E_EVM_TIMEOUT_MS'),
  };
  cfg.relayerKey = cfg.relayerKey || cfg.hostKey;
  cfg.rewardScale = cfg.rewardScaleRaw ? BigInt(cfg.rewardScaleRaw) : 1000000000000n;
  if (cfg.rewardScale < 1n) throw new Error('--evm-reward-scale must be >= 1');
  cfg.ttlSecs = cfg.ttlRaw ? Number(cfg.ttlRaw) : 3600;
  if (!Number.isFinite(cfg.ttlSecs) || !(cfg.ttlSecs > 0)) throw new Error('--evm-ttl-secs must be > 0');
  cfg.timeoutMs = cfg.timeoutRaw ? Number(cfg.timeoutRaw) : 90000;
  if (!Number.isFinite(cfg.timeoutMs) || !(cfg.timeoutMs > 0)) throw new Error('--evm-timeout-ms must be > 0');
  cfg.pollMs = 250;
  // Validate keys eagerly so a typo fails before spawning four browsers.
  for (const name of ['hostKey', 'player1Key', 'relayerKey', 'ownerKey']) {
    if (cfg[name]) cfg[name + 'Address'] = addressFromPrivateKey(cfg[name]);
  }
  return cfg;
}

function receiptHasEvent(receipt, contract, topic0) {
  const logs = receipt && Array.isArray(receipt.logs) ? receipt.logs : [];
  const addr = String(contract).toLowerCase();
  const t0 = String(topic0).toLowerCase();
  return logs.some((log) => String(log.address || '').toLowerCase() === addr
    && String((log.topics && log.topics[0]) || '').toLowerCase() === t0);
}

/** eth_call a no-arg view returning one address (e.g. treasury(), challengeWindow() as uint). */
async function callWord(relayer, signature) {
  const selector = '0x' + keccak256Hex(utf8(signature)).slice(0, 8);
  const word = String(await relayer.callView(selector)).replace(/^0x/, '').padStart(64, '0');
  return word.slice(-64);
}

async function callAddressView(relayer, signature) {
  return '0x' + (await callWord(relayer, signature)).slice(-40).toLowerCase();
}

/** Pre-game: optional setValidators → host open() → player1 join(); returns the EVM session context. */
async function evmPreGame(evm, descriptor) {
  const descriptorJson = descriptorFromJson(descriptorToJson(descriptor));
  const sortedMiners = [...descriptorJson.miners].sort((a, b) => a.id - b.id);
  const host = new EvmRelayer({ rpcUrl: evm.rpcUrl, contract: evm.contract, privateKey: evm.hostKey });
  const player1 = host.withKey(evm.player1Key);
  const relayer = host.withKey(evm.relayerKey);
  const owner = evm.ownerKey ? host.withKey(evm.ownerKey) : null;
  assert(host.address !== player1.address, `EVM host ${host.address} and player1 ${player1.address} are distinct accounts`);

  const chainId = await host.resolveChainId();
  console.log(`  info - EVM chainId=${chainId} contract=${host.contract} host=${host.address} player1=${player1.address} relayer=${relayer.address}`);
  const challengeWindow = BigInt('0x' + await callWord(host, 'challengeWindow()'));
  if (challengeWindow !== 0n) {
    throw new Error(`EVM contract challengeWindow=${challengeWindow} != 0; --evm expects a one-phase settle contract (setChallengeConfig(0, 0) as owner first)`);
  }

  let valEpoch = await host.getValEpoch();
  if (owner) {
    const nextValidators = sortedMiners.map((m) => m.settleAddress);
    const tx = await owner.setValidators(nextValidators, { timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
    assert(receiptHasEvent(tx.receipt, host.contract, TOPIC.ValidatorsChanged),
      `EVM owner setValidators([${nextValidators.map((v) => v.slice(0, 8) + '…').join(', ')}]) emitted ValidatorsChanged (tx ${tx.hash.slice(0, 14)}…)`);
    const nextEpoch = await host.getValEpoch();
    assert(nextEpoch === valEpoch + 1, `EVM valEpoch advanced ${valEpoch} -> ${nextEpoch}`);
    valEpoch = nextEpoch;
  }
  const validators = await Promise.all([0, 1, 2, 3].map((i) => host.getValidator(valEpoch, i)));
  assert(validators.every((v) => /^0x[0-9a-f]{40}$/.test(v) && !/^0x0{40}$/.test(v)),
    `EVM validators[${valEpoch}] = ${validators.map((v) => v.slice(0, 10) + '…').join(', ')}`);

  // Validator signing keys: default = room-chain dev settle keys (they match descriptor
  // miners[].settleAddress, which --evm-owner-key just registered); override with
  // --evm-validator-keys for an externally configured validator set.
  const candidates = evm.validatorKeysRaw
    ? evm.validatorKeysRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [0, 1, 2, 3].map((id) => descriptor.settleKeyForMiner(id).privateKeyHex);
  const validatorKeys = [];
  for (const key of candidates) {
    const addr = addressFromPrivateKey(key);
    if (validators.includes(addr) && !validatorKeys.some((k) => addressFromPrivateKey(k) === addr)) validatorKeys.push(key);
  }
  assert(validatorKeys.length >= 3,
    `EVM has ${validatorKeys.length}/4 signing keys matching on-chain validators (quorum 3)`
    + (validatorKeys.length < 3 ? ' — pass --evm-owner-key to register miners[].settleAddress, or --evm-validator-keys for external validators' : ''));

  const sid = descriptorJson.sessionIdHex;
  const openParams = buildOpenParams({
    descriptor: descriptorJson,
    player1: player1.address,
    ttlSecs: evm.ttlSecs,
    rewardScale: evm.rewardScale,
  });
  const treasuryAddr = await callAddressView(host, 'treasury()');
  const beforeCredits = await Promise.all(validators.map((a) => host.getCredit(a)));
  const hostCreditBefore = await host.getCredit(host.address);
  const player1CreditBefore = await host.getCredit(player1.address);
  const treasuryBefore = await host.getCredit(treasuryAddr);

  const openTx = await host.openSession(openParams, { timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
  assert(receiptHasEvent(openTx.receipt, host.contract, TOPIC.SessionOpened),
    `EVM host open(sid=${sid.slice(0, 8)}…, budget=${openParams.rewardBudget} wei, fees=${openParams.feeCreate}/${openParams.feeJoin}) emitted SessionOpened (tx ${openTx.hash.slice(0, 14)}…)`);
  let escrow = await host.getEscrow(sid);
  assert(escrow === openValue(openParams), `EVM escrow after open = ${escrow} wei (rewardBudget + prize + feeCreate)`);

  const joinTx = await player1.joinSession({ sid, feeJoin: openParams.feeJoin }, { timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
  assert(receiptHasEvent(joinTx.receipt, host.contract, TOPIC.SessionJoined),
    `EVM player1 join(${sid.slice(0, 8)}…) emitted SessionJoined (tx ${joinTx.hash.slice(0, 14)}…)`);
  escrow = await host.getEscrow(sid);
  assert(escrow === openValue(openParams) + openParams.feeJoin, `EVM escrow after join = ${escrow} wei (session is Active)`);

  return {
    descriptorJson, host, player1, relayer, chainId, valEpoch, validators, validatorKeys,
    beforeCredits, hostCreditBefore, player1CreditBefore, treasuryAddr, treasuryBefore,
    openParams, escrowActive: escrow, openTx, joinTx,
  };
}

/**
 * Browser signing panel: the page builds its own settlement digest from the finished duel,
 * signs it with the local miner's dev-only settlement key, and exports digest+sig JSON;
 * Node re-verifies the signature and compares the digest with the relayer's.
 */
async function checkBrowserSigningPanel(pages, state, evmResult) {
  const contract = state.relayer.contract;
  let picked = null;
  let info = null;
  await waitFor(async () => {
    for (const pg of pages) {
      const got = await pg.eval(`(() => {
        const app = window.__p2pApp;
        const panel = document.getElementById('evm-settlement');
        const st = app && app.chain ? app.chain.stats() : null;
        return {
          hasPanel: !!panel,
          hidden: panel ? panel.classList.contains('hidden') : null,
          localMinerId: st ? st.localMinerId : null,
          settleAddress: app && app.chain && app.chain.descriptor && st && Number.isInteger(st.localMinerId)
            ? app.chain.descriptor.settleAddressForMiner(st.localMinerId) : null,
        };
      })()`);
      if (got.hasPanel && got.hidden === false && Number.isInteger(got.localMinerId)) {
        picked = pg;
        info = got;
        return true;
      }
    }
    return false;
  }, { timeout: 8000, interval: 200, label: 'visible browser signing panel' });
  assert(!!picked, 'browser EVM settlement panel is visible after the duel on a miner page');
  assert(info.localMinerId >= 0 && info.localMinerId < 4 && /^0x[0-9a-f]{40}$/i.test(info.settleAddress || ''),
    `browser signing panel shows local miner #${info.localMinerId} (${String(info.settleAddress).slice(0, 10)}…)`);

  await picked.eval(`(() => {
    document.getElementById('evm-chain-id').value = '${Number(state.chainId)}';
    document.getElementById('evm-contract').value = '${contract}';
    document.getElementById('evm-generate').click();
    return true;
  })()`);
  const digest = await picked.waitFor(`(() => {
    const s = window.__p2pApp && window.__p2pApp._evmSettlement;
    return s && s.bundle ? s.bundle.digest : null;
  })()`, 'browser settlement digest', 8000);
  assert(digest === evmResult.digest,
    `browser settlement panel digest ${digest.slice(0, 18)}… == Node relayer digest ${evmResult.digest.slice(0, 18)}…`);

  await picked.eval(`(() => { document.getElementById('evm-sign').click(); return true; })()`);
  const signer = String(info.settleAddress).toLowerCase();
  const sig = await picked.waitFor(`(() => {
    const s = window.__p2pApp && window.__p2pApp._evmSettlement;
    return s && s.sigs ? (s.sigs['${signer}'] || null) : null;
  })()`, 'browser settlement signature', 8000);
  assert(/^0x[0-9a-f]{130}$/.test(sig), `browser signing panel produced a canonical 65-byte signature (${sig.slice(0, 14)}…)`);
  assert(verifyDigest(info.settleAddress, digest, sig) === true,
    `browser signature verifies against miner #${info.localMinerId} settleAddress ${info.settleAddress.slice(0, 10)}…`);

  const exported = await picked.eval(`(() => {
    const out = document.getElementById('evm-out');
    return out ? out.value : '';
  })()`);
  let parsed = null;
  try { parsed = JSON.parse(exported); } catch { parsed = null; }
  assert(!!(parsed && parsed.digest === digest && parsed.contract === contract.toLowerCase()
    && parsed.sigs && parsed.sigs[signer] === sig),
    'browser signing panel exports JSON with digest, contract and collected signature');
}

/** Post-game: browser payload → Settlement → validator sigs → settle() → assert payouts/events. */
async function evmPostGame(evm, state, payload, stateRootHex) {
  const { host, player1, relayer, validators, validatorKeys, descriptorJson } = state;
  assert(typeof stateRootHex === 'string' && /^[0-9a-f]{64}$/.test(stateRootHex),
    `EVM settlement stateRoot ${String(stateRootHex).slice(0, 16)}… is the 64-hex page tip state root`);
  const settlement = buildEvmSettlement({
    descriptor: descriptorJson,
    settlement: payload,
    stateRoot: stateRootHex,
    rewardScale: evm.rewardScale,
  });
  const res = await relayer.settleFromPayload({
    descriptor: descriptorJson,
    payload,
    stateRoot: stateRootHex,
    rewardScale: evm.rewardScale,
    validatorKeys,
    timeoutMs: evm.timeoutMs,
    pollMs: evm.pollMs,
  });
  const digestHex = bytesToHex(settlementDigest({ chainId: state.chainId, contract: relayer.contract, settlement }));
  assert(res.digest === '0x' + digestHex,
    `EVM settle() digest ${res.digest.slice(0, 18)}… matches local settlementDigest(chainId=${state.chainId}, contract)`);
  assert(res.sigs.length === res.signers.length && res.signers.length >= 3
    && res.sigs.every((s) => /^0x[0-9a-f]{130}$/.test(s))
    && res.signers.every((s) => validators.includes(s)),
    `EVM settle() carries ${res.signers.length}/4 canonical 65-byte validator signatures (${res.signers.map((s) => s.slice(0, 8) + '…').join(', ')})`);
  assert(res.receipt && BigInt(res.receipt.status) === 1n,
    `EVM settle() confirmed status=1 (tx ${res.hash.slice(0, 14)}…, gasUsed=${BigInt(res.receipt.gasUsed).toString()})`);
  assert(receiptHasEvent(res.receipt, relayer.contract, TOPIC.SessionSettled),
    `EVM settle() emitted SessionSettled(lastEpoch=${settlement.lastEpoch}, result=${settlement.result}, winner=${settlement.winner})`);

  const expectedRewards = settlement.rewards;
  const rewardSum = expectedRewards.reduce((a, b) => a + b, 0n);
  const creditsAfter = await Promise.all(validators.map((a) => host.getCredit(a)));
  for (let i = 0; i < 4; i += 1) {
    assert(creditsAfter[i] - state.beforeCredits[i] === expectedRewards[i],
      `EVM validators[${state.valEpoch}][${i}] ${validators[i].slice(0, 10)}… credit +${creditsAfter[i] - state.beforeCredits[i]} == rewards[${i}] ${expectedRewards[i]}`);
  }
  const fee = settlement.totalFee;
  const hostCreditAfter = await host.getCredit(host.address);
  const expectedRefund = state.escrowActive - rewardSum - settlement.prize - fee;
  assert(hostCreditAfter - state.hostCreditBefore === expectedRefund,
    `EVM host credit +${hostCreditAfter - state.hostCreditBefore} == escrow ${state.escrowActive} - rewards ${rewardSum} - prize ${settlement.prize} - fee ${fee}`);
  const treasuryAfter = await host.getCredit(state.treasuryAddr);
  assert(treasuryAfter - state.treasuryBefore === fee,
    `EVM treasury ${state.treasuryAddr.slice(0, 10)}… credit +${treasuryAfter - state.treasuryBefore} == totalFee ${fee}`);
  const player1CreditAfter = await host.getCredit(player1.address);
  assert(player1CreditAfter - state.player1CreditBefore === settlement.prize,
    `EVM player1 credit +${player1CreditAfter - state.player1CreditBefore} == prize ${settlement.prize}`);
  const credited = expectedRewards.reduce((a, b) => a + b, 0n)
    + (hostCreditAfter - state.hostCreditBefore)
    + (treasuryAfter - state.treasuryBefore)
    + (player1CreditAfter - state.player1CreditBefore);
  assert(credited === state.escrowActive,
    `EVM credits conserved: Σvalidators ${rewardSum} + host ${hostCreditAfter - state.hostCreditBefore} + treasury ${fee} + player1 ${settlement.prize} == escrow ${state.escrowActive}`);

  // A second settle for the same sid must be rejected by the contract (state Settled).
  const settleData = encodeSettleCalldata({ sid: settlement.sessionId, settlement, sigs: res.sigs });
  let rejectedErr = null;
  try {
    await relayer.estimateGas({ data: settleData, value: 0n });
  } catch (err) {
    rejectedErr = err;
  }
  assert(!!rejectedErr,
    `EVM replay settle(sid) is rejected on-chain (${rejectedErr ? String(rejectedErr.message).slice(0, 72) : 'unexpectedly accepted'})`);

  // Pull payment: host withdraws refund + any prior credit → credit zeroed.
  assert(hostCreditAfter > 0n, `EVM host has withdrawable credit ${hostCreditAfter}`);
  const withdrawTx = await host.withdraw({ timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
  assert(receiptHasEvent(withdrawTx.receipt, host.contract, TOPIC.Withdrawn),
    `EVM host withdraw() emitted Withdrawn (tx ${withdrawTx.hash.slice(0, 14)}…)`);
  assert((await host.getCredit(host.address)) === 0n, 'EVM host credit is 0 after withdraw');

  return {
    settlement,
    settleTx: res.hash,
    settleGasUsed: BigInt(res.receipt.gasUsed),
    digest: res.digest,
    signers: res.signers,
    rewardSum,
    expectedRefund,
    fee,
    withdrawTx: withdrawTx.hash,
  };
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
}

function startChrome(binary, cdpPort, profileDir) {
  return spawn(binary, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--mute-audio', '--window-size=1280,900',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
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
    for (let i = 0; i < 4; i += 1) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p2p-chain-e2e-${names[i]}-`));
      profiles.push(dir);
      chromes.push(startChrome(browser, cdpPorts[i], dir));
    }
    pages.push(...await Promise.all(cdpPorts.map((p, i) => connectFirstPage(p, names[i]))));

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
      // Let epoch 0..1 finish before loading the real 4-player game UI on all pages.
      // Then wait until all nodes are aligned early in a CommitWindow: building the real
      // online session/UI on the host is a single synchronous ~1s main-thread task, so
      // scheduling it right after the window opens keeps it inside Wc (1800ms) instead of
      // straddling the commit/reveal boundary and desynchronizing consensus phases.
      const warmed = await waitFor(async () => {
        const snaps = await Promise.all(pages.map(readChain));
        if (snaps.some((s) => s.hasChain && s.state === 'error')) throw new Error('chain session error before page input');
        return snaps.every((s) => s.hasChain && s.node && s.node.chainLen >= 2 && !s.node.finished) ? snaps : null;
      }, { timeout: 60000, interval: 150, label: 'chain warms up two blocks before real page input' });
      console.log('  info - chain warmed before real page input: ' + warmed.map((s) => `#${s.node.chainLen}`).join(' '));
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
        if (!poses.every((p) => !p.finished && p.chainLen >= 2)) return null;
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
        `${names[i]} has zero faults/violations/divergences/invalid drops`);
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
    assert(view.escrowRemaining === (budget - rewardSum).toString(), `escrow remaining ${view.escrowRemaining} matches budget ${budget} - rewards ${rewardSum}`);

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