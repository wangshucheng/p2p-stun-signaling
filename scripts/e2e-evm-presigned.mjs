#!/usr/bin/env node
// Pre-signed EVM settlement + governance/liveness E2E on local anvil (zero npm deps).
//
// Security properties exercised against real chain state and real CLI processes:
//   1. Four independent, freshly random secp256k1 validator keys (NOT anvil mnemonic
//      accounts, NOT room-derived dev keys, NOT relayer keys). Three of them sign in
//      three separate OS subprocesses with keys passed via per-process env only.
//   2. A separate freshly random gas-only relayer EOA funds transactions. The relayer
//      daemon runs WITHOUT any validator private keys (minimal clean env) and settles
//      from pre-collected `sigs` in spool jobs, tracks confirmations and stays idempotent.
//   3. Two-step ownership transfer driven through real `evm-relayer.mjs` CLI commands
//      (transfer-ownership -> info -> accept-ownership -> set-dispute-timeout -> sync-record),
//      with old owner rejected by the chain afterwards.
//   4. Arbiter simulated permanently offline (key discarded): Disputed session falls back
//      via a daemon `expire-disputed` job after disputeTimeout (bond returned to challenger,
//      original pending certificate paid), Frozen (result=1 with non-zero cert rewards)
//      falls back via a daemon `expire-frozen` job (full escrow refunded, zero miner payout).
//   5. After every phase EvmEventIndexer decodes all logs (unknownLogs === 0) and
//      reconcile() matches chain points/credit/escrow/bonds to totalMinted.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { startLocalEvm, rpcCall, sendUnlocked } from './lib/local-evm.mjs';
import { EvmRelayer, JsonRpcClient, descriptorFromJson } from '../src/chain/evm-relayer.js';
import { buildEvmSettlement, settlementDigestHex } from '../src/chain/evm-settlement.js';
import { EvmEventIndexer, createReadonlyViews } from '../src/chain/evm-indexer.js';
import { addressFromPrivateKey, SECP256K1_N, recoverAddress } from '../src/chain/secp256k1.js';
import { keyPairFromSeed, makeSigner } from '../src/chain/keys.js';
import { encodeEndBlock, signEndBlock, computeRewardsRoot, PROTOCOL_VERSION, END_RESULT } from '../src/chain/protocol.js';
import { bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { encodeGetSessionCalldata } from '../src/chain/evm-tx.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);

let passedChecks = 0;
function ok(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  passedChecks += 1;
  console.log('  ok - ' + msg);
}

function randomKey() {
  for (;;) {
    const b = crypto.randomBytes(32);
    const n = BigInt('0x' + b.toString('hex'));
    if (n > 0n && n < SECP256K1_N) return '0x' + b.toString('hex');
  }
}

const addrOf = (key) => addressFromPrivateKey(key).toLowerCase();
const writeJson = (file, obj) => fs.writeFileSync(
  file, JSON.stringify(obj, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n', 'utf8',
);

function cleanEnv(extra = {}) {
  const out = { RELAYER_MODE_SAFE_ENV: '1' };
  for (const k of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME']) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  return { ...out, ...extra };
}

/** Run official `evm-relayer.mjs sign` CLI in an isolated subprocess with key in env only. */
function signAsValidatorInSubprocess({ chainId, contract, descriptorPath, payloadPath, stateRoot, validatorKey }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      'scripts/evm-relayer.mjs', 'sign', '--chain-id', String(chainId), '--contract', contract,
      '--descriptor', descriptorPath, '--settlement', payloadPath, '--state-root', stateRoot,
      '--validator-key-env', 'VALIDATOR_SIGN_KEY',
    ], {
      cwd: ROOT,
      env: cleanEnv({ VALIDATOR_SIGN_KEY: validatorKey }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error('sign subprocess timeout')); }, 20000);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('exit', (c) => {
      clearTimeout(timer);
      if (c !== 0) return reject(new Error(`sign CLI exited ${c}: ${err}`));
      const parsed = JSON.parse(out);
      if (!Array.isArray(parsed.sigs) || parsed.sigs.length !== 1) return reject(new Error('expected 1 signature per single-validator sign CLI call'));
      resolve({ digest: parsed.digest, sig: parsed.sigs[0], signer: parsed.signers[0], settlement: parsed.settlement });
    });
  });
}

function runDaemonOnce({ rpcUrl, contract, relayerKey, spoolDir, statePath }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      'scripts/evm-relayer-daemon.mjs', '--rpc', rpcUrl, '--contract', contract,
      '--key-env', 'DAEMON_GAS_KEY', '--spool', spoolDir, '--state', statePath,
      '--confirmations', '1', '--interval-ms', '50', '--once',
    ], {
      cwd: ROOT,
      env: cleanEnv({ DAEMON_GAS_KEY: relayerKey }), // ONLY gas key in env, zero validator keys
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error('daemon timeout: ' + err)); }, 60000);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('exit', (c) => {
      clearTimeout(timer);
      if (c !== 0) return reject(new Error(`daemon exited ${c}:\n${err}\n${out}`));
      const lines = out.trim().split('\n').filter(Boolean);
      resolve({ summary: JSON.parse(lines[lines.length - 1]), stdout: out, stderr: err });
    });
  });
}

async function getSessionStateWord(rpcUrl, contract, sidHex) {
  const data = '0x' + bytesToHex(encodeGetSessionCalldata({ sid: sidHex }));
  const ret = String(await rpcCall(rpcUrl, 'eth_call', [{ to: contract, data }, 'latest'])).replace(/^0x/, '');
  const word = (i) => BigInt('0x' + ret.slice(i * 64, (i + 1) * 64));
  return { state: Number(word(12)), bond: word(18), disputedAt: Number(word(22)), frozenAt: Number(word(23)) };
}

async function increaseTime(rpcUrl, seconds) {
  await rpcCall(rpcUrl, 'evm_increaseTime', [seconds]);
  await rpcCall(rpcUrl, 'evm_mine', []);
}

function makeEndBlockAndPayload({ sessionIdHex, miners, result, totalFee = 15n, rewards }) {
  const minerSigners = miners.map((m) => makeSigner(m.kp).sign);
  const rewardEntries = rewards.map((r) => ({ minerId: r.minerId, epochs: r.epochs, amount: String(r.amount) }));
  const fields = {
    version: PROTOCOL_VERSION,
    sessionId: hexToBytes(sessionIdHex),
    lastEpoch: 0,
    lastBlockHash: crypto.randomBytes(32),
    rewardsRoot: computeRewardsRoot(rewardEntries),
    totalFee,
    result,
    minerSigs: [],
  };
  // lastEpoch 0 with empty preimage header tip: buildEvmSettlement reads lastEpoch/lastBlockHash/totalFee/result from EndBlock.
  const endBlock = signEndBlock(fields, minerSigners.slice(0, 3).map((sign, id) => ({ id, sign })));
  const payload = {
    sessionIdHex,
    endBlockHex: bytesToHex(endBlock),
    rewards: rewardEntries.map((r) => ({ minerId: r.minerId, epochs: r.epochs, amount: String(r.amount) })),
    headersHex: [],
    lastEpoch: 0,
    result,
    winner: result === END_RESULT.AUDIT_FREEZE ? 2 : 0,
  };
  return { endBlock, payload };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-presigned-evm-'));
  let evm = null;
  try {
    evm = await startLocalEvm({ chainId: 31337 });
    const rpcUrl = evm.rpcUrl;
    console.log('[presigned-e2e] anvil at', rpcUrl);

    const anvilAccounts = await rpcCall(rpcUrl, 'eth_accounts', []);
    const funder = anvilAccounts[0];
    const fundEth = async (to, eth = '0.1') => {
      const wei = BigInt(Math.round(Number(eth) * 1e18));
      await sendUnlocked(rpcUrl, { from: funder, to, value: '0x' + wei.toString(16) });
    };

    // 1. Independent random keys; arbiter key generated then discarded (offline arbiter).
    const validatorKeys = [0, 1, 2, 3].map(() => randomKey());
    const validatorAddrs = validatorKeys.map(addrOf);
    ok(new Set(validatorAddrs).size === 4, '4 distinct random validator addresses');

    const ownerAKey = randomKey();
    const ownerAAddr = addrOf(ownerAKey);
    const ownerBKey = randomKey();
    const ownerBAddr = addrOf(ownerBKey);
    const hostKey = randomKey();
    const hostAddr = addrOf(hostKey);
    const p1Key = randomKey();
    const p1Addr = addrOf(p1Key);
    const challengerKey = randomKey();
    const challengerAddr = addrOf(challengerKey);
    const relayerGasKey = randomKey();
    const relayerGasAddr = addrOf(relayerGasKey);

    const arbiterAddr = addrOf(randomKey()); // key immediately discarded -> arbiter permanently offline
    const treasuryAddr = addrOf(randomKey());

    for (const k of [ownerAKey, ownerBKey, hostKey, p1Key, challengerKey, relayerGasKey]) await fundEth(addrOf(k), '0.2');

    // 2. Deploy real contract via evm-deploy CLI with governance validators and record file.
    const recordPath = path.join(dir, 'deployment-record.json');
    await execFileAsync(process.execPath, [
      'scripts/evm-deploy.mjs', '--rpc', rpcUrl, '--chain-id', '31337',
      '--key-env', 'EVM_DEPLOYER_KEY', '--owner', ownerAAddr, '--arbiter', arbiterAddr,
      '--treasury', treasuryAddr, '--validators', validatorAddrs.join(','), '--record', recordPath,
    ], { cwd: ROOT, env: { ...process.env, EVM_DEPLOYER_KEY: ownerAKey }, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    const recordJson = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    const contract = recordJson.contract.toLowerCase();
    ok(/^0x[0-9a-f]{40}$/.test(contract), 'contract deployed via evm-deploy CLI: ' + contract);

    const client = new JsonRpcClient(rpcUrl);
    const baseRelayer = new EvmRelayer({ client, contract, privateKey: relayerGasKey, chainId: 31337 });
    const ownerRelayer = baseRelayer.withKey(ownerAKey);
    ok((await ownerRelayer.getOwner()).toLowerCase() === ownerAAddr, 'initial owner == independent ownerA');
    const ve = await ownerRelayer.getValEpoch();
    for (let i = 0; i < 4; i += 1) {
      ok((await ownerRelayer.getValidator(ve, i)).toLowerCase() === validatorAddrs[i], `on-chain validator slot ${i} matches random validator`);
    }

    const expectedCredit = Object.create(null);
    const addExpectedCredit = (addr, amt) => {
      const k = addr.toLowerCase();
      expectedCredit[k] = (expectedCredit[k] || 0n) + BigInt(amt);
    };
    const verifyExpectedCredits = async (label) => {
      for (const [addr, exp] of Object.entries(expectedCredit)) {
        const got = await baseRelayer.getCredit(addr);
        ok(got === exp, `${label}: credit[${addr.slice(0, 10)}…] == ${exp} (got ${got})`);
      }
      ok(await baseRelayer.getCredit(relayerGasAddr) === 0n && await baseRelayer.getPoints(relayerGasAddr) === 0n,
        `${label}: gas-only relayer earned zero credit/points`);
    };

    const runIndexerAndReconcile = async (label) => {
      const ix = new EvmEventIndexer({ client, contract, fromBlock: 0 });
      await ix.syncToLatest();
      ok(ix.unknownLogs === 0, `${label}: indexer decoded every log (unknownLogs=0)`);
      const r = await ix.reconcile(createReadonlyViews(client, contract));
      ok(r.ok, `${label}: reconcile conservation OK (${r.issues.join('; ')})`);
      return ix;
    };

    // Off-chain point funding via owner faucet (points only, value: 0).
    await ownerRelayer.mintPoints(hostAddr, 100000n);
    await ownerRelayer.mintPoints(p1Addr, 10000n);
    await ownerRelayer.mintPoints(challengerAddr, 10000n);

    const chainMiners = [0, 1, 2, 3].map((i) => ({ id: i, kp: keyPairFromSeed(crypto.createHash('sha256').update('miner-' + i).digest()) }));
    const writeSessionInputs = (tag, sidHex, rules, genesis, payloadObj) => {
      const descJson = {
        sessionIdHex: sidHex, rulesHash: rules.replace(/^0x/, ''), genesisHashHex: genesis.replace(/^0x/, ''),
        rewardPerEpoch: 100, miners: [0, 1, 2, 3].map((id) => ({ id })),
      };
      const descriptorPath = path.join(dir, `descriptor-${tag}.json`);
      const payloadPath = path.join(dir, `payload-${tag}.json`);
      writeJson(descriptorPath, descJson);
      writeJson(payloadPath, payloadObj);
      return { descriptorPath, payloadPath, descriptor: descriptorFromJson(descJson) };
    };

    // ---------- Phase A: pre-signed settle via gas-only daemon ----------
    const sidA = crypto.randomBytes(16).toString('hex');
    const rulesHash = '0x' + crypto.randomBytes(32).toString('hex');
    const genesisHash = '0x' + crypto.randomBytes(32).toString('hex');
    const openA = {
      sid: sidA, rulesHash, genesisHash, player1: p1Addr,
      deadline: Math.floor(Date.now() / 1000) + 3600,
      rewardBudget: 12000n, prize: 0n, feeCreate: 10n, feeJoin: 5n,
    };
    await baseRelayer.withKey(hostKey).openSession(openA);
    await baseRelayer.withKey(p1Key).joinSession({ sid: sidA });
    ok(await baseRelayer.getEscrow(sidA) === 12015n, 'Phase A escrow = 12,015 points locked on-chain');

    const rA = makeEndBlockAndPayload({
      sessionIdHex: sidA, miners: chainMiners, result: END_RESULT.NORMAL, totalFee: 15n,
      rewards: [{ minerId: 0, epochs: 5, amount: 300 }, { minerId: 1, epochs: 5, amount: 200 }],
    });
    const stateRootA = crypto.randomBytes(32);
    const settlementA = buildEvmSettlement({
      descriptor: descriptorFromJson({ sessionIdHex: sidA, rulesHash: rulesHash.replace(/^0x/, ''), genesisHashHex: genesisHash.replace(/^0x/, ''), rewardPerEpoch: 100, miners: [0, 1, 2, 3].map((id) => ({ id })) }),
      settlement: rA.payload, stateRoot: stateRootA, prize: 0n,
    });
    const inputsA = writeSessionInputs('a', sidA, rulesHash, genesisHash, rA.payload);
    ok(settlementDigestHex({ chainId: 31337, contract, settlement: buildEvmSettlement({ descriptor: inputsA.descriptor, settlement: rA.payload, stateRoot: stateRootA, prize: 0n }) }) === settlementDigestHex({ chainId: 31337, contract, settlement: settlementA }), 'on-disk descriptor/payload reproduce exact Settlement');

    // Three independent official `sign` CLI subprocesses (validators 0, 1, 2); key in env only.
    const signedA = [];
    for (const idx of [0, 1, 2]) {
      const s = await signAsValidatorInSubprocess({
        chainId: 31337, contract, descriptorPath: inputsA.descriptorPath, payloadPath: inputsA.payloadPath,
        stateRoot: '0x' + bytesToHex(stateRootA), validatorKey: validatorKeys[idx],
      });
      ok(s.signer.toLowerCase() === validatorAddrs[idx], `offline signer subprocess ${idx} recovered its own address`);
      ok(s.digest.replace(/^0x/i, '').toLowerCase() === settlementDigestHex({ chainId: 31337, contract, settlement: settlementA }).replace(/^0x/i, '').toLowerCase(), `offline signer ${idx} signed exact digest`);
      const rec = recoverAddress(hexToBytes(s.digest.replace(/^0x/, '')), s.sig).toLowerCase();
      ok(rec === validatorAddrs[idx], `secp256k1 recoverAddress of sig ${idx} matches validator`);
      signedA.push(s.sig);
    }

    const spoolDir = path.join(dir, 'spool');
    const statePath = path.join(dir, 'daemon-state.json');
    fs.mkdirSync(spoolDir, { recursive: true });
    const jobAPath = path.join(spoolDir, 'settle-a.json');
    writeJson(jobAPath, { id: 'ps-settle-a', type: 'settle', sid: sidA, settlement: settlementA, sigs: signedA });

    const runA = await runDaemonOnce({ rpcUrl, contract, relayerKey: relayerGasKey, spoolDir, statePath });
    ok(runA.summary.jobs['ps-settle-a'] === 'confirmed' && runA.summary.confirmed >= 1, 'gas-only daemon confirmed pre-signed settle job');
    ok(runA.summary.validatorKeyCount === 0, 'daemon reported validatorKeyCount = 0');

    const stateText = fs.readFileSync(statePath, 'utf8');
    const spoolText = fs.readFileSync(jobAPath, 'utf8');
    const keyMaterials = [...validatorKeys.map((k) => k.slice(2)), ownerAKey.slice(2), relayerGasKey.slice(2)];
    for (const hexKey of keyMaterials) {
      ok(!stateText.toLowerCase().includes(hexKey) && !spoolText.toLowerCase().includes(hexKey),
        'spool/state files contain no private key material');
    }

    addExpectedCredit(validatorAddrs[0], 300n);
    addExpectedCredit(validatorAddrs[1], 200n);
    addExpectedCredit(treasuryAddr, 15n);
    addExpectedCredit(hostAddr, 12015n - 500n - 15n); // 11500 refund
    await verifyExpectedCredits('Phase A after settle');
    await runIndexerAndReconcile('Phase A');

    // Idempotent re-run: no new transaction sent by relayer.
    const nonceBefore = await rpcCall(rpcUrl, 'eth_getTransactionCount', [relayerGasAddr, 'latest']);
    const runA2 = await runDaemonOnce({ rpcUrl, contract, relayerKey: relayerGasKey, spoolDir, statePath });
    const nonceAfter = await rpcCall(rpcUrl, 'eth_getTransactionCount', [relayerGasAddr, 'latest']);
    ok(runA2.summary.jobs['ps-settle-a'] === 'confirmed' && nonceBefore === nonceAfter, 'second daemon run skips confirmed job (relayer nonce unchanged)');

    // ---------- Phase B: two-step ownership rotation via CLI + sync-record ----------
    await execFileAsync(process.execPath, [
      'scripts/evm-relayer.mjs', 'transfer-ownership', '--rpc', rpcUrl, '--contract', contract,
      '--key-env', 'OLD_OWNER_KEY', '--to', ownerBAddr,
    ], { cwd: ROOT, env: { ...process.env, OLD_OWNER_KEY: ownerAKey }, encoding: 'utf8' });
    ok((await baseRelayer.getOwner()).toLowerCase() === ownerAAddr && (await baseRelayer.getPendingOwner()).toLowerCase() === ownerBAddr,
      'after transferOwnership: owner still A, pendingOwner = B');

    const infoMid = JSON.parse((await execFileAsync(process.execPath, [
      'scripts/evm-relayer.mjs', 'info', '--rpc', rpcUrl, '--contract', contract,
    ], { cwd: ROOT, encoding: 'utf8' })).stdout);
    ok(infoMid.owner.toLowerCase() === ownerAAddr && infoMid.pendingOwner.toLowerCase() === ownerBAddr && infoMid.disputeTimeout === 604800,
      'CLI info exposes owner, pendingOwner and default disputeTimeout (7 days)');

    await execFileAsync(process.execPath, [
      'scripts/evm-relayer.mjs', 'accept-ownership', '--rpc', rpcUrl, '--contract', contract, '--key-env', 'NEW_OWNER_KEY',
    ], { cwd: ROOT, env: { ...process.env, NEW_OWNER_KEY: ownerBKey }, encoding: 'utf8' });
    ok((await baseRelayer.getOwner()).toLowerCase() === ownerBAddr && (await baseRelayer.getPendingOwner()) === '0x0000000000000000000000000000000000000000',
      'after acceptOwnership: owner == B, pendingOwner cleared');

    let oldOwnerRejected = false;
    try {
      await baseRelayer.withKey(ownerAKey).setDisputeTimeout({ timeout: 90000 });
    } catch { oldOwnerRejected = true; }
    ok(oldOwnerRejected, 'previous owner A rejected on-chain after ownership handover');

    await execFileAsync(process.execPath, [
      'scripts/evm-relayer.mjs', 'set-dispute-timeout', '--dispute-timeout', '86400', '--rpc', rpcUrl, '--contract', contract, '--key-env', 'NEW_OWNER_KEY',
    ], { cwd: ROOT, env: { ...process.env, NEW_OWNER_KEY: ownerBKey }, encoding: 'utf8' });
    ok(await baseRelayer.getDisputeTimeout() === 86400, 'new owner B set disputeTimeout = 86,400s via CLI');

    await execFileAsync(process.execPath, [
      'scripts/evm-relayer.mjs', 'sync-record', '--record', recordPath, '--rpc', rpcUrl,
    ], { cwd: ROOT, encoding: 'utf8' });
    const syncedRecord = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    ok(String(syncedRecord.owner).toLowerCase() === ownerBAddr, 'sync-record CLI refreshed deployment record owner to B');

    const ownerBRelayer = baseRelayer.withKey(ownerBKey);
    await ownerBRelayer.setChallengeConfig({ window: 60, bond: 100n });

    // ---------- Phase C: Disputed -> expireDisputed timeout via daemon spool ----------
    const sidC = crypto.randomBytes(16).toString('hex');
    await baseRelayer.withKey(hostKey).openSession({
      sid: sidC, rulesHash, genesisHash, player1: p1Addr,
      deadline: Math.floor(Date.now() / 1000) + 86400 * 2 + 3600,
      rewardBudget: 10000n, prize: 0n, feeCreate: 10n, feeJoin: 5n,
    });
    await baseRelayer.withKey(p1Key).joinSession({ sid: sidC });

    const rC = makeEndBlockAndPayload({
      sessionIdHex: sidC, miners: chainMiners, result: END_RESULT.NORMAL, totalFee: 15n,
      rewards: [{ minerId: 1, epochs: 3, amount: 100 }, { minerId: 2, epochs: 2, amount: 50 }],
    });
    const stateRootC = crypto.randomBytes(32);
    const settlementC = buildEvmSettlement({
      descriptor: descriptorFromJson({ sessionIdHex: sidC, rulesHash: rulesHash.replace(/^0x/, ''), genesisHashHex: genesisHash.replace(/^0x/, ''), rewardPerEpoch: 100, miners: [0, 1, 2, 3].map((id) => ({ id })) }),
      settlement: rC.payload, stateRoot: stateRootC, prize: 0n,
    });
    const inputsC = writeSessionInputs('c', sidC, rulesHash, genesisHash, rC.payload);
    const signedC = [];
    for (const idx of [1, 2, 3]) {
      const s = await signAsValidatorInSubprocess({
        chainId: 31337, contract, descriptorPath: inputsC.descriptorPath, payloadPath: inputsC.payloadPath,
        stateRoot: '0x' + bytesToHex(stateRootC), validatorKey: validatorKeys[idx],
      });
      ok(s.digest.replace(/^0x/i, '').toLowerCase() === settlementDigestHex({ chainId: 31337, contract, settlement: settlementC }).toLowerCase(), `Phase C sign CLI ${idx} digest matches local settlementDigest`);
      signedC.push(s.sig);
    }
    await baseRelayer.settleSession({ sid: sidC, settlement: settlementC, sigs: signedC }); // relayer submits, permissionless
    ok((await getSessionStateWord(rpcUrl, contract, sidC)).state === 3, 'Phase C session entered Pending (window=60s)');

    await baseRelayer.withKey(challengerKey).challengeSession({ sid: sidC, evidenceHash: '0x' + 'ab'.repeat(32) });
    const disputedBefore = await getSessionStateWord(rpcUrl, contract, sidC);
    ok(disputedBefore.state === 6 && disputedBefore.bond === 100n, 'Phase C challenged into Disputed with bond 100');
    ok((await getSessionStateWord(rpcUrl, contract, sidC)).disputedAt > 0, 'disputedAt recorded on Session (appended field)');

    // Advance 1h (< disputeTimeout 24h): expireDisputed must revert and job must be terminal failed.
    await increaseTime(rpcUrl, 3600);
    const earlyJobId = 'ed-early';
    writeJson(path.join(spoolDir, earlyJobId + '.json'), { id: earlyJobId, type: 'expire-disputed', sid: sidC, settlement: settlementC });
    const runEarly = await runDaemonOnce({ rpcUrl, contract, relayerKey: relayerGasKey, spoolDir, statePath });
    ok(runEarly.summary.jobs[earlyJobId] === 'failed' && (await getSessionStateWord(rpcUrl, contract, sidC)).state === 6,
      'daemon expire-disputed job before timeout reverts and is marked failed; session still Disputed');

    // Advance past 24h timeout (total > 86400s since disputedAt).
    await increaseTime(rpcUrl, 86400);
    const efJobId = 'ed-timeout';
    writeJson(path.join(spoolDir, efJobId + '.json'), { id: efJobId, type: 'expire-disputed', sid: sidC, settlement: settlementC });
    const runTimeout = await runDaemonOnce({ rpcUrl, contract, relayerKey: relayerGasKey, spoolDir, statePath });
    ok(runTimeout.summary.jobs[efJobId] === 'confirmed', 'daemon expire-disputed job confirmed after arbiter timeout');
    const sAfterC = await getSessionStateWord(rpcUrl, contract, sidC);
    ok(sAfterC.state === 4 && sAfterC.bond === 0n, 'Phase C session now Settled with bond cleared');

    addExpectedCredit(challengerAddr, 100n); // bond returned to challenger
    addExpectedCredit(validatorAddrs[1], 100n);
    addExpectedCredit(validatorAddrs[2], 50n);
    addExpectedCredit(treasuryAddr, 15n);
    addExpectedCredit(hostAddr, 10015n - 150n - 15n); // 9850 refund
    await verifyExpectedCredits('Phase C after expireDisputed');

    const chPointsBeforeWithdraw = await baseRelayer.getPoints(challengerAddr);
    await baseRelayer.withKey(challengerKey).withdraw();
    ok(await baseRelayer.getPoints(challengerAddr) === chPointsBeforeWithdraw + 100n, 'challenger withdrew returned bond back to full spendable points');
    expectedCredit[challengerAddr.toLowerCase()] = 0n; // withdrawn credit -> points (credit consumed)
    ok(await baseRelayer.getCredit(challengerAddr) === 0n, 'challenger credit zero after withdraw');
    await runIndexerAndReconcile('Phase C after withdraw');

    // ---------- Phase D: result=1 Frozen (with non-zero cert rewards) -> expireFrozen ----------
    const sidD = crypto.randomBytes(16).toString('hex');
    await baseRelayer.withKey(hostKey).openSession({
      sid: sidD, rulesHash, genesisHash, player1: p1Addr,
      deadline: Math.floor(Date.now() / 1000) + 86400 * 2 + 3600,
      rewardBudget: 8000n, prize: 0n, feeCreate: 10n, feeJoin: 5n,
    });
    await baseRelayer.withKey(p1Key).joinSession({ sid: sidD });

    const rD = makeEndBlockAndPayload({
      sessionIdHex: sidD, miners: chainMiners, result: END_RESULT.AUDIT_FREEZE, totalFee: 15n,
      rewards: [{ minerId: 0, epochs: 2, amount: 200 }],
    });
    const stateRootD = crypto.randomBytes(32);
    const settlementD = buildEvmSettlement({
      descriptor: descriptorFromJson({ sessionIdHex: sidD, rulesHash: rulesHash.replace(/^0x/, ''), genesisHashHex: genesisHash.replace(/^0x/, ''), rewardPerEpoch: 100, miners: [0, 1, 2, 3].map((id) => ({ id })) }),
      settlement: rD.payload, stateRoot: stateRootD,
    });
    ok(settlementD.result === 1 && settlementD.winner === 2 && settlementD.prize === 0n, 'frozen buildEvmSettlement normalizes result=1 winner=2 prize=0');
    const inputsD = writeSessionInputs('d', sidD, rulesHash, genesisHash, rD.payload);
    const signedD = [];
    for (const idx of [0, 2, 3]) {
      const s = await signAsValidatorInSubprocess({
        chainId: 31337, contract, descriptorPath: inputsD.descriptorPath, payloadPath: inputsD.payloadPath,
        stateRoot: '0x' + bytesToHex(stateRootD), validatorKey: validatorKeys[idx],
      });
      signedD.push(s.sig);
    }
    await baseRelayer.settleSession({ sid: sidD, settlement: settlementD, sigs: signedD });
    const sFrozen = await getSessionStateWord(rpcUrl, contract, sidD);
    ok(sFrozen.state === 5 && sFrozen.frozenAt > 0, 'Phase D session entered Frozen with frozenAt recorded');

    await increaseTime(rpcUrl, 86401);
    const ezJobId = 'ef-timeout';
    writeJson(path.join(spoolDir, ezJobId + '.json'), { id: ezJobId, type: 'expire-frozen', sid: sidD });
    const runFz = await runDaemonOnce({ rpcUrl, contract, relayerKey: relayerGasKey, spoolDir, statePath });
    ok(runFz.summary.jobs[ezJobId] === 'confirmed', 'daemon expire-frozen job confirmed after timeout');
    ok((await getSessionStateWord(rpcUrl, contract, sidD)).state === 7, 'Phase D session now Cancelled');

    // Host refund for frozen Active session is escrow(8015) - feeJoin(5) = 8010 = 8000 + feeCreate 10.
    addExpectedCredit(hostAddr, 8010n);
    addExpectedCredit(p1Addr, 5n); // feeJoin back to player1
    await verifyExpectedCredits('Phase D after expireFrozen (zero miner reward paid on frozen cert rewards)');
    const finalIx = await runIndexerAndReconcile('Final full-chain');
    ok(finalIx.unknownLogs === 0 && finalIx.eventsProcessed > 20, `final indexer processed ${finalIx.eventsProcessed} contract events with zero unknown`);

    console.log(`[presigned-e2e] PASS (${passedChecks} assertions; independent validator keys + gas-only daemon + 2-step owner + Disputed/Frozen liveness)`);
  } finally {
    if (evm && typeof evm.stop === 'function') await evm.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[presigned-e2e] FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
