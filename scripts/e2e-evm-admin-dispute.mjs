// Repo-owned local EVM verification harness (anvil, zero npm deps) for deploy/governance/dispute,
// points-escrow mode (PummelSettlement holds no ETH; escrow/payouts are internal points):
//   anvil HTTP (chainId 31337) + zero-dependency CLIs (scripts/evm-deploy.mjs, scripts/evm-relayer.mjs)
//   + EvmRelayer / evm-tx / evm-settlement modules.
//
// Scenarios
//   S0  CLI deploy (default artifact, cwd outside repo) with validators/challengeConfig/settleGrace
//       → info CLI → mint-points CLI faucet + points CLI → set-arbiter / set-treasury CLI
//       → unauthorized set-arbiter / mint-points rejected
//   S1  two-phase settle: Pending → early finalize rejected → mature → empty-sigs finalize → payouts
//   S2  Pending → challenge → resolveDispute(uphold=false) via CLI (bond forfeited to host)
//   S3  Pending → challenge → resolveDispute(uphold=true) → Cancelled + withdraws (credit -> points)
//   S4  settle(result=1) → Frozen → negative checks → resolveFrozen via CLI → payouts
//   S5  open (Opened, no join) → early expire rejected → advance → expire → full refund credit
//   S6  idempotent deploy record resume + totalMinted points-conservation check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startLocalEvm, rpcCall, waitForReceipt, sendUnlocked } from './lib/local-evm.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HERE = fs.mkdtempSync(path.join(os.tmpdir(), 'pummel-evm-admin-'));
const mod = async (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const SK = await mod('src/chain/secp256k1.js');
const B = await mod('src/chain/bytes.js');
const SET = await mod('src/chain/evm-settlement.js');
const PROTO = await mod('src/chain/protocol.js');
const TX = await mod('src/chain/evm-tx.js');
const REL = await mod('src/chain/evm-relayer.js');

const { bytesToHex, hexToBytes, utf8, zeroBytes } = B;
const { keccak256Hex } = SET;

// ---------------------------------------------------------------------------
// assertion helpers
// ---------------------------------------------------------------------------
let checks = 0;
function ok(cond, label) {
  checks += 1;
  if (!cond) throw new Error('ASSERT FAILED: ' + label);
}
function eq(actual, expected, label) {
  checks += 1;
  const a = actual && typeof actual === 'object' && actual._isBigInt ? actual : String(actual);
  const b = String(expected);
  if (String(a).toLowerCase() !== b.toLowerCase()) throw new Error(`ASSERT FAILED ${label}: got ${actual}, expected ${expected}`);
}
function eqNum(actual, expected, label) {
  checks += 1;
  if (Number(actual) !== Number(expected)) throw new Error(`ASSERT FAILED ${label}: got ${actual}, expected ${expected}`);
}
function arrEq(actual, expected, label, { lower = false } = {}) {
  checks += 1;
  const a = actual.map((x) => (lower ? String(x).toLowerCase() : String(x)));
  const b = expected.map((x) => (lower ? String(x).toLowerCase() : String(x)));
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`ASSERT FAILED ${label}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
}
function arrDeep(actual, expected, label) {
  checks += 1;
  const a = actual.map((x) => (x && typeof x === 'object' ? String(x) : typeof x === 'bigint' ? x.toString() : JSON.stringify(x)));
  const b = expected.map((x) => (x && typeof x === 'object' ? String(x) : typeof x === 'bigint' ? x.toString() : JSON.stringify(x)));
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`ASSERT FAILED ${label}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (b) => '0x' + b.repeat(32);
const KEYS = {
  owner: keyOf('11'),
  host: keyOf('22'),
  player1: keyOf('33'),
  relayer: keyOf('44'),
  challenger: keyOf('55'),
  arbiter: keyOf('66'),
  treasury: keyOf('77'),
};
const VALIDATOR_KEYS = ['a1', 'a2', 'a3', 'a4'].map(keyOf);
const ADDR = Object.fromEntries(Object.entries(KEYS).map(([k, key]) => [k, SK.addressFromPrivateKey(key)]));
ADDR.validator = VALIDATOR_KEYS.map((k) => SK.addressFromPrivateKey(k));

// ---------------------------------------------------------------------------
// anvil + raw RPC helpers
// ---------------------------------------------------------------------------
const evm = await startLocalEvm({ chainId: 31337 });
const rpcUrl = evm.rpcUrl;
process.on('exit', () => { try { evm.process?.kill(); } catch { /* ignore */ } });
console.log('[harness] anvil', rpcUrl);

const rpc = (method, params = []) => rpcCall(rpcUrl, method, params);
const waitReceipt = (hash) => waitForReceipt(rpcUrl, hash, { timeoutMs: 30000 });
const unlockedSend = (tx) => sendUnlocked(rpcUrl, tx);
async function chainNow() {
  const blk = await rpc('eth_getBlockByNumber', ['latest', false]);
  return Number(BigInt(blk.timestamp));
}
async function advance(seconds) {
  await rpc('evm_increaseTime', [seconds]);
  await rpc('evm_mine', []);
}
const balance = async (addr) => BigInt(await rpc('eth_getBalance', [addr, 'latest']));
const topic = (sig) => '0x' + keccak256Hex(utf8(sig));
const TOPIC = {
  SessionOpened: topic('SessionOpened(bytes16,address,address[8],uint128,uint128,uint128,uint128,uint128,uint32,uint16,bytes32,bytes32)'),
  SessionJoined: topic('SessionJoined(bytes16,address,uint8,uint128,uint128)'),
  SettlementProposed: topic('SettlementProposed(bytes16,bytes32,uint32,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8))'),
  SessionSettled: topic('SessionSettled(bytes16,bytes32,uint8,uint8,uint32,bytes32,bytes32,bytes32,uint128,uint128[4],uint128,uint8)'),
  SessionFrozen: topic('SessionFrozen(bytes16,bytes32,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8))'),
  SessionChallenged: topic('SessionChallenged(bytes16,address,bytes32,uint256)'),
  DisputeResolved: topic('DisputeResolved(bytes16,bool)'),
  SessionCancelled: topic('SessionCancelled(bytes16,address,uint256)'),
  FrozenResolved: topic('FrozenResolved(bytes16,bytes32,uint128[4],uint128,uint8)'),
  Withdrawn: topic('Withdrawn(address,uint256)'),
  TreasuryChanged: topic('TreasuryChanged(address)'),
  ArbiterChanged: topic('ArbiterChanged(address)'),
  ValidatorsChanged: topic('ValidatorsChanged(uint16,address[4])'),
  ChallengeConfigChanged: topic('ChallengeConfigChanged(uint32,uint256)'),
  SettleGraceChanged: topic('SettleGraceChanged(uint32)'),
  PointsMinted: topic('PointsMinted(address,uint256)'),
};
function hasEvent(receipt, topic0, contractAddr = null) {
  const logs = (receipt && receipt.logs) || [];
  return logs.some((log) => (!contractAddr || String(log.address).toLowerCase() === contractAddr.toLowerCase())
    && String(log.topics[0]).toLowerCase() === topic0.toLowerCase());
}

function runCli(relScript, args, { cwd = ROOT } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, relScript), ...args], { cwd, env: { ...process.env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// ---------------------------------------------------------------------------
// fund test keys from an anvil unlocked account
// ---------------------------------------------------------------------------
const nodeAccounts = await rpc('eth_accounts', []);
for (const addr of [...Object.values(ADDR).flat(), ADDR.validator[0], ADDR.validator[1], ADDR.validator[2], ADDR.validator[3]]) {
  await unlockedSend({ from: nodeAccounts[0], to: addr, value: '0x' + (1n * 10n ** 18n).toString(16) });
}

// ===========================================================================
// S0 — deploy CLI + info CLI + governance CLI
// ===========================================================================
console.log('\n[S0] deploy CLI + governance');
const BOND = 1000000000000000n; // 1e15 points (demo magnitude)
const WINDOW = 10;
const GRACE = 2;
const deployArgs = [
  '--rpc', rpcUrl,
  '--key', KEYS.owner,
  '--owner', ADDR.owner,
  '--validators', ADDR.validator.join(','),
  '--challenge-window', String(WINDOW),
  '--challenge-bond', String(BOND),
  '--settle-grace', String(GRACE),
  '--record', path.join(HERE, 'deployment-record.json'),
];
const deployRun = await runCli('scripts/evm-deploy.mjs', deployArgs, { cwd: HERE });
if (deployRun.code !== 0) throw new Error('deploy CLI failed: ' + deployRun.stderr + deployRun.stdout);
const dep = JSON.parse(deployRun.stdout);
const contract = String(dep.contract).toLowerCase();
ok(/^0x[0-9a-f]{40}$/.test(contract), 'deploy contract address format');
eq(dep.predictedContract, contract, 'predicted CREATE address == receipt.contractAddress');
eq(dep.deployer, ADDR.owner, 'deployer address');
eq(dep.chainId, '31337', 'deploy chainId');
eq(dep.owner, ADDR.owner, 'owner');
eq(dep.arbiter, ADDR.owner, 'arbiter defaults to owner');
eq(dep.treasury, ADDR.owner, 'treasury defaults to owner');
arrEq(dep.validators, ADDR.validator, 'deploy validators echoed', { lower: true });
eq(dep.txs.deploy.status, '0x1', 'deploy tx status');
ok(BigInt(dep.txs.deploy.gasUsed) > 1_000_000n, 'deploy gasUsed > 1M');
for (const k of ['setValidators', 'setChallengeConfig', 'setSettleGrace']) {
  ok(dep.txs[k] && dep.txs[k].status === '0x1', `governance tx ${k} mined ok`);
  ok(BigInt(dep.txs[k].nonce) > BigInt(dep.txs.deploy.nonce), `${k} nonce increments`);
}
// BYTECODE_IDENTICAL
const artifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/PummelSettlement.artifact.json'), 'utf8'));
const codeOnChain = String(await rpc('eth_getCode', [contract, 'latest'])).toLowerCase();
eq(codeOnChain, artifact.deployedBytecode.toLowerCase(), 'deployed runtime bytecode == artifact.deployedBytecode');
console.log('  deployed', contract, 'deploy gas', BigInt(dep.txs.deploy.gasUsed).toString());

const infoRun = await runCli('scripts/evm-relayer.mjs', ['info', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.owner]);
if (infoRun.code !== 0) throw new Error('info CLI failed: ' + infoRun.stderr);
const info0 = JSON.parse(infoRun.stdout);
eq(info0.contract, contract, 'info.contract');
eq(info0.owner, ADDR.owner, 'info.owner');
eq(info0.arbiter, ADDR.owner, 'info.arbiter');
eq(info0.treasury, ADDR.owner, 'info.treasury');
eqNum(info0.challengeWindow, WINDOW, 'info.challengeWindow');
eq(info0.challengeBond, BOND.toString(), 'info.challengeBond');
eqNum(info0.settleGrace, GRACE, 'info.settleGrace');
eqNum(info0.valEpoch, 1, 'info.valEpoch');
arrEq(info0.validators, ADDR.validator, 'info.validators', { lower: true });

// set-arbiter → rotate to KEYS.arbiter
const saRun = await runCli('scripts/evm-relayer.mjs', [
  'set-arbiter', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.owner, '--arbiter', ADDR.arbiter,
]);
if (saRun.code !== 0) throw new Error('set-arbiter CLI failed: ' + saRun.stderr);
const saOut = JSON.parse(saRun.stdout);
eq(saOut.arbiter, ADDR.arbiter, 'set-arbiter output');
eq(saOut.tx.receipt.status, '0x1', 'set-arbiter status');
ok(hasEvent(saOut.tx.receipt, TOPIC.ArbiterChanged, contract), 'ArbiterChanged event');

// set-treasury → rotate to KEYS.treasury
const stRun = await runCli('scripts/evm-relayer.mjs', [
  'set-treasury', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.owner, '--treasury', ADDR.treasury,
]);
if (stRun.code !== 0) throw new Error('set-treasury CLI failed: ' + stRun.stderr);
const stOut = JSON.parse(stRun.stdout);
eq(stOut.treasury, ADDR.treasury, 'set-treasury output');
eq(stOut.tx.receipt.status, '0x1', 'set-treasury status');
ok(hasEvent(stOut.tx.receipt, TOPIC.TreasuryChanged, contract), 'TreasuryChanged event');

// unauthorized set-arbiter (host key) must fail at estimateGas
const badRun = await runCli('scripts/evm-relayer.mjs', [
  'set-arbiter', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.host, '--arbiter', ADDR.host,
]);
ok(badRun.code !== 0, 'non-owner set-arbiter exits non-zero');
ok(/revert|NotOwner/i.test(badRun.stderr), 'non-owner set-arbiter revert message');

const info1 = JSON.parse((await runCli('scripts/evm-relayer.mjs', ['info', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.owner])).stdout);
eq(info1.arbiter, ADDR.arbiter, 'rotated arbiter');
eq(info1.treasury, ADDR.treasury, 'rotated treasury');
eq(info1.owner, ADDR.owner, 'owner unchanged');

// ---------------------------------------------------------------------------
// relayer instances + contract helpers
// ---------------------------------------------------------------------------
const gasLog = { deploy: dep.txs.deploy.gasUsed, setValidators: dep.txs.setValidators.gasUsed, setChallengeConfig: dep.txs.setChallengeConfig.gasUsed };
const mk = (privateKey) => new REL.EvmRelayer({ rpcUrl, contract, privateKey, chainId: 31337 });
const ownerR = mk(KEYS.owner);
const arbiterR = mk(KEYS.arbiter);
const hostR = mk(KEYS.host);
const player1R = mk(KEYS.player1);
const relayerR = mk(KEYS.relayer);
const challengerR = mk(KEYS.challenger);
const treasuryR = mk(KEYS.treasury);

// ---------------------------------------------------------------------------
// S0b — owner faucet mintPoints (CLI + relayer) and points CLI reads
// ---------------------------------------------------------------------------
console.log('[S0b] mint-points faucet + points CLI');
const HOST_MINT = 1000000n;
const P1_MINT = 1000000n;
const CH_MINT = BOND * 4n + 1000000n;
const mintHostRun = await runCli('scripts/evm-relayer.mjs', [
  'mint-points', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.owner, '--to', ADDR.host, '--amount', String(HOST_MINT),
]);
if (mintHostRun.code !== 0) throw new Error('mint-points CLI failed: ' + mintHostRun.stderr + mintHostRun.stdout);
const mintHostOut = JSON.parse(mintHostRun.stdout);
eq(mintHostOut.to, ADDR.host, 'S0b mint-points CLI to');
eq(mintHostOut.amount, String(HOST_MINT), 'S0b mint-points CLI amount');
eq(mintHostOut.tx.receipt.status, '0x1', 'S0b mint-points CLI tx status');
ok(hasEvent(mintHostOut.tx.receipt, TOPIC.PointsMinted, contract), 'S0b PointsMinted event');
eq(await ownerR.getPoints(ADDR.host), HOST_MINT, 'S0b host spendable points after CLI mint');
await ownerR.mintPoints(ADDR.player1, P1_MINT);
await ownerR.mintPoints(ADDR.challenger, CH_MINT);
eq(await ownerR.getPoints(ADDR.player1), P1_MINT, 'S0b player1 spendable points after mint');
eq(await ownerR.getPoints(ADDR.challenger), CH_MINT, 'S0b challenger spendable points after mint');
const totalMinted0 = HOST_MINT + P1_MINT + CH_MINT;
eq(await ownerR.getTotalMinted(), totalMinted0, 'S0b totalMinted == sum of faucet mints');
const pointsRun = await runCli('scripts/evm-relayer.mjs', [
  'points', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.owner, '--to', ADDR.host,
]);
if (pointsRun.code !== 0) throw new Error('points CLI failed: ' + pointsRun.stderr);
const pointsOut = JSON.parse(pointsRun.stdout);
eq(pointsOut.address, ADDR.host, 'S0b points CLI address');
eq(pointsOut.points, String(HOST_MINT), 'S0b points CLI spendable points');
eq(pointsOut.credit, '0', 'S0b points CLI credit 0');
eq(pointsOut.totalMinted, String(totalMinted0), 'S0b points CLI totalMinted');
const badMintRun = await runCli('scripts/evm-relayer.mjs', [
  'mint-points', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.host, '--to', ADDR.host, '--amount', '1',
]);
ok(badMintRun.code !== 0, 'S0b non-owner mint-points exits non-zero');
ok(/revert|NotOwner/i.test(badMintRun.stderr), 'S0b non-owner mint-points revert message');

async function readSession(sid) {
  const data = '0x' + bytesToHex(TX.encodeGetSessionCalldata({ sid }));
  const ret = String(await rpc('eth_call', [{ to: contract, data }, 'latest']));
  const s = TX.decodeSessionReturn(ret);
  return { ...s, joined: (s.joinedMask & 1n) === 1n };
}
function settleTuple(sid, { rewards = [100n, 50n, 50n, 50n], prize = 0n, winner = 0, result = 0, lastEpoch = 7 } = {}) {
  return {
    sessionId: sid,
    lastEpoch,
    lastBlockHash: '11'.repeat(32),
    stateRoot: '22'.repeat(32),
    headerRoot: '33'.repeat(32),
    rewards,
    prize,
    totalFee: 15n,
    winner,
    result,
  };
}
async function openJoin(sid, { deadlineOffset = 3600, join = true, feeJoin = 5n, rewardBudget = 300n, stakePerPlayer = 0n } = {}) {
  const now = await chainNow();
  const params = REL.buildOpenParams({
    descriptor: { sessionIdHex: sid, rulesHash: 'aa'.repeat(32), genesisHashHex: 'bb'.repeat(32), params: { rewardPerEpoch: 0 } },
    hostAddress: ADDR.host,
    player1: ADDR.player1,
    deadline: now + deadlineOffset,
    rewardBudget,
    stakePerPlayer,
    feeCreate: 10n,
    feeJoin,
  });
  await hostR.openSession(params);
  if (join) await player1R.joinSession({ sid });
}
const TRACKED = [
  ['host', ADDR.host], ['player1', ADDR.player1], ['treasury', ADDR.treasury], ['challenger', ADDR.challenger],
  ['v0', ADDR.validator[0]], ['v1', ADDR.validator[1]], ['v2', ADDR.validator[2]], ['v3', ADDR.validator[3]],
];
async function snapCredits() {
  const out = {};
  for (const [label, addr] of TRACKED) out[label] = await ownerR.getCredit(addr);
  return out;
}
async function rejectsGas(relayer, data, pattern, label) {
  checks += 1;
  let err = null;
  try {
    await relayer.estimateGas({ data });
  } catch (e) {
    err = e;
  }
  if (!err) throw new Error(`ASSERT FAILED ${label}: expected revert, estimateGas succeeded`);
  if (!pattern.test(err.message)) throw new Error(`ASSERT FAILED ${label}: got ${JSON.stringify(err.message)}, want ${pattern}`);
  return err;
}

// ===========================================================================
// S1 — two-phase Pending → mature → finalize (empty sigs)
// ===========================================================================
console.log('[S1] two-phase settle: Pending → mature finalize');
const sid1 = '10'.repeat(16);
await openJoin(sid1);
eq(await ownerR.getEscrow(sid1), 315n, 'S1 escrow after join');
eqNum((await readSession(sid1)).state, 2, 'S1 Active');
const set1 = settleTuple(sid1);
const signed1 = REL.signSettlement({ chainId: 31337, contract, settlement: set1, validatorKeys: VALIDATOR_KEYS.slice(0, 3) });
const snap1 = await snapCredits();
const tx1 = await relayerR.settleSession({ sid: sid1, settlement: set1, sigs: signed1.sigs });
gasLog.propose = tx1.receipt.gasUsed;
eq(tx1.receipt.status, '0x1', 'S1 propose status');
ok(hasEvent(tx1.receipt, TOPIC.SettlementProposed, contract), 'S1 SettlementProposed event');
ok(!hasEvent(tx1.receipt, TOPIC.SessionSettled, contract), 'S1 no SessionSettled at proposal');
const s1p = await readSession(sid1);
eqNum(s1p.state, 3, 'S1 Pending state');
eq(s1p.pendingDigest, signed1.digest, 'S1 pendingDigest == signed digest');
eqNum(s1p.pendingValidSigs, 3, 'S1 pendingValidSigs cached 3');
eqNum(s1p.challengeWindowSnap, WINDOW, 'S1 challengeWindow snapshotted at open');
eqNum(s1p.settleGraceSnap, GRACE, 'S1 settleGrace snapshotted at open');
eq(s1p.challengeBondSnap, BOND, 'S1 challengeBond snapshotted at open');
const afterPropose1 = await snapCredits();
arrDeep(Object.values(afterPropose1), Object.values(snap1), 'S1 credits unchanged while Pending');
await rejectsGas(relayerR, TX.encodeSettleCalldata({ sid: sid1, settlement: set1, sigs: [] }), /revert|PendingNotMature/i, 'S1 early finalize rejected');
await advance(WINDOW + 1);
const fin1 = await relayerR.settleSession({ sid: sid1, settlement: set1, sigs: [] });
gasLog.finalize = fin1.receipt.gasUsed;
eq(fin1.receipt.status, '0x1', 'S1 finalize status');
ok(hasEvent(fin1.receipt, TOPIC.SessionSettled, contract), 'S1 SessionSettled event');
ok(!hasEvent(fin1.receipt, TOPIC.SettlementProposed, contract), 'S1 finalize does not re-propose');
eqNum((await readSession(sid1)).state, 4, 'S1 Settled state');
const snap1b = await snapCredits();
eq(snap1b.host - snap1.host, 50n, 'S1 host refund 50');
eq(snap1b.player1 - snap1.player1, 0n, 'S1 player1 prize 0');
eq(snap1b.treasury - snap1.treasury, 15n, 'S1 treasury fee 15');
eq(snap1b.v0 - snap1.v0, 100n, 'S1 validator0 reward');
eq(snap1b.v1 - snap1.v1, 50n, 'S1 validator1 reward');
eq(snap1b.v2 - snap1.v2, 50n, 'S1 validator2 reward');
eq(snap1b.v3 - snap1.v3, 50n, 'S1 validator3 reward');
eq((snap1b.host - snap1.host) + (snap1b.treasury - snap1.treasury) + (snap1b.v0 - snap1.v0) + (snap1b.v1 - snap1.v1) + (snap1b.v2 - snap1.v2) + (snap1b.v3 - snap1.v3), 315n, 'S1 payout conservation');
await rejectsGas(relayerR, TX.encodeSettleCalldata({ sid: sid1, settlement: set1, sigs: [] }), /revert|BadState/i, 'S1 replay after Settled rejected');

// ===========================================================================
// S2 — Pending → challenge → resolveDispute(uphold=false) via CLI
// ===========================================================================
console.log('[S2] challenge → resolveDispute(uphold=false) CLI');
const sid2 = '20'.repeat(16);
await openJoin(sid2);
const desc2Json = {
  version: 1,
  sessionIdHex: sid2,
  rulesHash: 'aa'.repeat(32),
  genesisHashHex: 'bb'.repeat(32),
  rewardPerEpoch: 0,
  escrowRef: null,
  players: [{ id: 0, peerId: 'p0' }, { id: 1, peerId: 'p1' }],
  miners: [0, 1, 2, 3].map((id) => ({ id, peerId: `p${id}`, settleAddress: ADDR.validator[id] })),
};
const endBlock2Hex = bytesToHex(PROTO.encodeEndBlock({
  version: PROTO.PROTOCOL_VERSION,
  sessionId: hexToBytes(sid2),
  lastEpoch: 20,
  lastBlockHash: hexToBytes('11'.repeat(32)),
  rewardsRoot: zeroBytes(32),
  totalFee: 15n,
  result: 0,
  minerSigs: [],
}));
const payload2Json = {
  sessionIdHex: sid2,
  endBlockHex: endBlock2Hex,
  rewards: [0, 1, 2, 3].map((minerId) => ({ minerId, epochs: 1, amount: '60' })),
  headersHex: [],
  lastEpoch: 20,
  result: 0,
  winner: 0,
};
const desc2Path = path.join(HERE, 'tmp_desc2.json');
const payload2Path = path.join(HERE, 'tmp_payload2.json');
fs.writeFileSync(desc2Path, JSON.stringify(desc2Json));
fs.writeFileSync(payload2Path, JSON.stringify(payload2Json));
const stateRoot2 = '22'.repeat(32);
const d2 = REL.descriptorFromJson(desc2Json);
const snap2 = await snapCredits();
const res2 = await relayerR.settleFromPayload({
  descriptor: d2,
  payload: payload2Json,
  stateRoot: stateRoot2,
  rewardBudget: 300n,
  validatorKeys: VALIDATOR_KEYS.slice(1, 4), // quorum k1,k2,k3
});
eq(res2.receipt.status, '0x1', 'S2 propose status');
ok(hasEvent(res2.receipt, TOPIC.SettlementProposed, contract), 'S2 SettlementProposed');
arrEq(res2.settlement.rewards, [60n, 60n, 60n, 60n], 'S2 tuple rewards 60×4');
eqNum(res2.settlement.lastEpoch, 20, 'S2 tuple lastEpoch');
const s2p = await readSession(sid2);
eqNum(s2p.state, 3, 'S2 Pending');
eq(s2p.pendingDigest, res2.digest, 'S2 pendingDigest matches');
const evidence2 = '0x' + keccak256Hex(utf8('evidence-2'));
const ch2 = await challengerR.challengeSession({ sid: sid2, evidenceHash: evidence2 });
eq(ch2.receipt.status, '0x1', 'S2 challenge status');
ok(hasEvent(ch2.receipt, TOPIC.SessionChallenged, contract), 'S2 SessionChallenged event');
const s2d = await readSession(sid2);
eqNum(s2d.state, 6, 'S2 Disputed state');
eq(s2d.challenger, ADDR.challenger, 'S2 challenger recorded');
eq(s2d.bond, BOND, 'S2 bond recorded');
eq(s2d.evidenceHash, evidence2, 'S2 evidenceHash recorded');
const afterChallenge2 = await snapCredits();
arrDeep(Object.values(afterChallenge2), Object.values(snap2), 'S2 credits unchanged while Disputed');

await rejectsGas(hostR, TX.encodeResolveDisputeCalldata({ sid: sid2, uphold: false, settlement: res2.settlement }), /revert|NotArbiter/i, 'S2 non-arbiter resolveDispute rejected');
await rejectsGas(arbiterR, TX.encodeResolveDisputeCalldata({ sid: sid2, uphold: false, settlement: { ...res2.settlement, lastEpoch: 21 } }), /revert|PendingDigestMismatch/i, 'S2 altered settlement digest rejected');

const rdRun = await runCli('scripts/evm-relayer.mjs', [
  'resolve-dispute', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.arbiter,
  '--sid', sid2, '--uphold', 'false',
  '--descriptor', desc2Path, '--settlement', payload2Path,
  '--state-root', '0x' + stateRoot2, '--reward-budget', '300',
]);
if (rdRun.code !== 0) throw new Error('resolve-dispute CLI failed: ' + rdRun.stderr + rdRun.stdout);
const rdOut = JSON.parse(rdRun.stdout);
eq(rdOut.uphold, false, 'S2 CLI uphold=false');
arrEq(rdOut.settlement.rewards, ['60', '60', '60', '60'], 'S2 CLI settlement rewards');
eq(rdOut.settlement.totalFee, '15', 'S2 CLI settlement totalFee');
eq(rdOut.settlement.lastEpoch, '20', 'S2 CLI settlement lastEpoch');
eq(rdOut.tx.receipt.status, '0x1', 'S2 resolveDispute tx status');
gasLog.resolveDispute = rdOut.tx.receipt.gasUsed;
ok(hasEvent(rdOut.tx.receipt, TOPIC.DisputeResolved, contract), 'S2 DisputeResolved event');
ok(hasEvent(rdOut.tx.receipt, TOPIC.SessionSettled, contract), 'S2 SessionSettled event');
eqNum((await readSession(sid2)).state, 4, 'S2 Settled after uphold=false');
const snap2b = await snapCredits();
eq(snap2b.host - snap2.host, 60n + BOND, 'S2 host refund 60 + forfeited bond');
eq(snap2b.challenger - snap2.challenger, 0n, 'S2 challenger bond forfeited');
eq(snap2b.treasury - snap2.treasury, 15n, 'S2 treasury fee');
eq(snap2b.v0 - snap2.v0, 60n, 'S2 v0 reward');
eq(snap2b.v1 - snap2.v1, 60n, 'S2 v1 reward');
eq(snap2b.v2 - snap2.v2, 60n, 'S2 v2 reward');
eq(snap2b.v3 - snap2.v3, 60n, 'S2 v3 reward');
eq((snap2b.host - snap2.host) + (snap2b.treasury - snap2.treasury) + (snap2b.v0 - snap2.v0) + (snap2b.v1 - snap2.v1) + (snap2b.v2 - snap2.v2) + (snap2b.v3 - snap2.v3) + (snap2b.player1 - snap2.player1), 315n + BOND, 'S2 conservation incl. bond');

// ===========================================================================
// S3 — Pending → challenge → resolveDispute(uphold=true) → Cancelled + withdraw
// ===========================================================================
console.log('[S3] challenge → resolveDispute(uphold=true) → cancel + withdraw');
const sid3 = '30'.repeat(16);
await openJoin(sid3);
const set3 = settleTuple(sid3, { rewards: [70n, 70n, 70n, 70n] });
const signed3 = REL.signSettlement({ chainId: 31337, contract, settlement: set3, validatorKeys: [VALIDATOR_KEYS[0], VALIDATOR_KEYS[1], VALIDATOR_KEYS[3]] });
const snap3 = await snapCredits();
await relayerR.settleSession({ sid: sid3, settlement: set3, sigs: signed3.sigs });
eqNum((await readSession(sid3)).state, 3, 'S3 Pending');
await challengerR.challengeSession({ sid: sid3, evidenceHash: '0x' + keccak256Hex(utf8('evidence-3')) });
eqNum((await readSession(sid3)).state, 6, 'S3 Disputed');
// negative: resolveDispute on a non-Disputed session is rejected
await rejectsGas(arbiterR, TX.encodeResolveDisputeCalldata({ sid: sid1, uphold: false, settlement: set1 }), /revert|BadState/i, 'S3 resolveDispute on Settled rejected');
const upTx = await arbiterR.resolveDisputeSession({ sid: sid3, uphold: true, settlement: set3 });
gasLog.resolveUphold = upTx.receipt.gasUsed;
eq(upTx.receipt.status, '0x1', 'S3 uphold resolve status');
ok(hasEvent(upTx.receipt, TOPIC.DisputeResolved, contract), 'S3 DisputeResolved event');
ok(hasEvent(upTx.receipt, TOPIC.SessionCancelled, contract), 'S3 SessionCancelled event');
ok(!hasEvent(upTx.receipt, TOPIC.SessionSettled, contract), 'S3 no SessionSettled on cancel');
eqNum((await readSession(sid3)).state, 7, 'S3 Cancelled state');
const snap3b = await snapCredits();
eq(snap3b.host - snap3.host, 310n, 'S3 host refund = escrow - feeJoin');
eq(snap3b.challenger - snap3.challenger, BOND, 'S3 challenger bond returned');
eq(snap3b.treasury - snap3.treasury, 0n, 'S3 treasury untouched');
eq(snap3b.v0 - snap3.v0, 0n, 'S3 validator untouched');
eq(snap3b.player1 - snap3.player1, 5n, 'S3 player1 join fee returned');
eq((snap3b.host - snap3.host) + (snap3b.player1 - snap3.player1), 315n, 'S3 cancellation refunds the full escrow');

// withdraw host credit: credit -> spendable points (contract holds no ETH, nothing is transferred)
{
  const hostCredit = await ownerR.getCredit(ADDR.host);
  ok(hostCredit > 0n, 'S3 host has credit to withdraw');
  const pBefore = await ownerR.getPoints(ADDR.host);
  const ethBefore = await balance(ADDR.host);
  const wd = await hostR.withdraw();
  gasLog.withdraw = wd.receipt.gasUsed;
  eq(wd.receipt.status, '0x1', 'S3 host withdraw status');
  ok(hasEvent(wd.receipt, TOPIC.Withdrawn, contract), 'S3 host Withdrawn event');
  eq(await ownerR.getCredit(ADDR.host), 0n, 'S3 host credit cleared');
  const pAfter = await ownerR.getPoints(ADDR.host);
  eq(pAfter - pBefore, hostCredit, 'S3 host points delta == claimed credit');
  const ethAfter = await balance(ADDR.host);
  ok(ethAfter < ethBefore, 'S3 host ETH balance only drops by gas (no ETH received)');
  // challenger withdraw
  const chCredit = await ownerR.getCredit(ADDR.challenger);
  eq(chCredit, BOND, 'S3 challenger credit == bond');
  const chPBefore = await ownerR.getPoints(ADDR.challenger);
  const chWd = await challengerR.withdraw();
  eq(chWd.receipt.status, '0x1', 'S3 challenger withdraw status');
  eq(await ownerR.getCredit(ADDR.challenger), 0n, 'S3 challenger credit cleared');
  const chPAfter = await ownerR.getPoints(ADDR.challenger);
  eq(chPAfter - chPBefore, BOND, 'S3 challenger points delta == bond');
  // double withdraw → NoCredit
  await rejectsGas(hostR, TX.encodeWithdrawCalldata(), /revert|NoCredit/i, 'S3 second withdraw rejected');
}

// ===========================================================================
// S4 — result=1 AUDIT_FREEZE → Frozen → resolveFrozen via CLI
// ===========================================================================
console.log('[S4] result=1 → Frozen → resolveFrozen CLI');
const sid4 = '40'.repeat(16);
await openJoin(sid4);
const set4 = settleTuple(sid4, { rewards: [50n, 50n, 50n, 50n], result: 1, winner: 255, prize: 0n });
const signed4 = REL.signSettlement({ chainId: 31337, contract, settlement: set4, validatorKeys: VALIDATOR_KEYS.slice(0, 3) });
const snap4 = await snapCredits();
const frzTx = await relayerR.settleSession({ sid: sid4, settlement: set4, sigs: signed4.sigs });
gasLog.freeze = frzTx.receipt.gasUsed;
eq(frzTx.receipt.status, '0x1', 'S4 freeze status');
ok(hasEvent(frzTx.receipt, TOPIC.SessionFrozen, contract), 'S4 SessionFrozen event');
ok(!hasEvent(frzTx.receipt, TOPIC.SessionSettled, contract), 'S4 no payout on freeze');
eqNum((await readSession(sid4)).state, 5, 'S4 Frozen state');
const afterFrz4 = await snapCredits();
arrDeep(Object.values(afterFrz4), Object.values(snap4), 'S4 credits unchanged while Frozen');

await rejectsGas(hostR, TX.encodeResolveFrozenCalldata({ sid: sid4, rewards: [80n, 60n, 40n, 20n] }), /revert|NotArbiter/i, 'S4 non-arbiter resolveFrozen rejected');
await rejectsGas(arbiterR, TX.encodeResolveFrozenCalldata({ sid: sid4, rewards: [400n, 0n, 0n, 0n] }), /revert|RewardsExceedBudget/i, 'S4 rewards above rewardBudget rejected');
await rejectsGas(arbiterR, TX.encodeResolveFrozenCalldata({ sid: sid4, rewards: [80n, 60n, 40n, 20n], winner: 8 }), /revert|BadWinner/i, 'S4 invalid winner 8 rejected (BadWinner)');
await rejectsGas(arbiterR, TX.encodeResolveFrozenCalldata({ sid: sid2, rewards: [80n, 60n, 40n, 20n] }), /revert|BadState/i, 'S4 resolveFrozen on Settled rejected');
const badCliWinner = await runCli('scripts/evm-relayer.mjs', [
  'resolve-frozen', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.arbiter,
  '--sid', sid4, '--rewards', '80,60,40,20', '--winner', '8',
]);
ok(badCliWinner.code !== 0 && /--winner must be a seat 0\.\.7 or 255/.test(badCliWinner.stderr), 'S4 CLI rejects --winner 8 (0..7 seat | 255 none)');

const rfRun = await runCli('scripts/evm-relayer.mjs', [
  'resolve-frozen', '--rpc', rpcUrl, '--contract', contract, '--key', KEYS.arbiter,
  '--sid', sid4, '--rewards', '80,60,40,20',
]);
if (rfRun.code !== 0) throw new Error('resolve-frozen CLI failed: ' + rfRun.stderr + rfRun.stdout);
const rfOut = JSON.parse(rfRun.stdout);
arrEq(rfOut.rewards, ['80', '60', '40', '20'], 'S4 CLI rewards echoed');
eq('prize' in rfOut, false, 'S4 CLI resolve-frozen has no prize field in v4');
eqNum(rfOut.winner, 255, 'S4 CLI default winner 255 (refund seats)');
eq(rfOut.tx.receipt.status, '0x1', 'S4 resolveFrozen tx status');
gasLog.resolveFrozen = rfOut.tx.receipt.gasUsed;
ok(hasEvent(rfOut.tx.receipt, TOPIC.FrozenResolved, contract), 'S4 FrozenResolved event');
eqNum((await readSession(sid4)).state, 4, 'S4 Settled after resolveFrozen');
const snap4b = await snapCredits();
eq(snap4b.v0 - snap4.v0, 80n, 'S4 v0 80');
eq(snap4b.v1 - snap4.v1, 60n, 'S4 v1 60');
eq(snap4b.v2 - snap4.v2, 40n, 'S4 v2 40');
eq(snap4b.v3 - snap4.v3, 20n, 'S4 v3 20');
eq(snap4b.treasury - snap4.treasury, 15n, 'S4 treasury fee');
eq(snap4b.host - snap4.host, 100n, 'S4 host refund 100');
eq(snap4b.player1 - snap4.player1, 0n, 'S4 player1 0');
eq((snap4b.v0 - snap4.v0) + (snap4b.v1 - snap4.v1) + (snap4b.v2 - snap4.v2) + (snap4b.v3 - snap4.v3) + (snap4b.treasury - snap4.treasury) + (snap4b.host - snap4.host), 315n, 'S4 conservation');

// ===========================================================================
// S5 — expire (Opened, no join)
// ===========================================================================
console.log('[S5] expire (Opened → Cancelled)');
const sid5 = '50'.repeat(16);
await openJoin(sid5, { deadlineOffset: 5, join: false });
const s5o = await readSession(sid5);
eqNum(s5o.state, 1, 'S5 Opened state');
eq(s5o.joined, true, 'S5 host seat joined at open');
eq(s5o.joinedMask, 1n, 'S5 joinedMask = seat 0 only');
eq(s5o.nonzeroMask, 3n, 'S5 nonzeroMask = seats 0,1');
eq(s5o.playerPool, 0n, 'S5 playerPool 0 (stakePerPlayer 0)');
eq(await ownerR.getEscrow(sid5), 310n, 'S5 escrow 310 (no feeJoin)');
const snap5 = await snapCredits();
await rejectsGas(relayerR, TX.encodeExpireCalldata({ sid: sid5 }), /revert|NotExpired/i, 'S5 early expire rejected');
await advance(5 + GRACE + 1);
const expTx = await relayerR.expireSession({ sid: sid5 });
gasLog.expire = expTx.receipt.gasUsed;
eq(expTx.receipt.status, '0x1', 'S5 expire status');
ok(hasEvent(expTx.receipt, TOPIC.SessionCancelled, contract), 'S5 SessionCancelled event');
eqNum((await readSession(sid5)).state, 7, 'S5 Cancelled state');
const snap5b = await snapCredits();
eq(snap5b.host - snap5.host, 310n, 'S5 host refund = budget + feeCreate');
eq(snap5b.treasury - snap5.treasury, 0n, 'S5 treasury untouched');
eq(snap5b.v0 - snap5.v0, 0n, 'S5 validator untouched');
await rejectsGas(relayerR, TX.encodeExpireCalldata({ sid: sid5 }), /revert|BadState/i, 'S5 expire again rejected');

// ===========================================================================
// S6 — idempotent deploy record resume (no duplicate deploy / governance txs)
// ===========================================================================
console.log('\n[S6] idempotent deploy record resume');
const recordPath = path.join(HERE, 'deployment-record.json');
ok(fs.existsSync(recordPath), 'S6 deployment record written');
const rec = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
eq(String(rec.chainId), '31337', 'S6 record chainId');
eq(rec.contract, contract, 'S6 record contract');
const beforeResumeHead = await rpc('eth_blockNumber', []);
const rerun = await runCli('scripts/evm-deploy.mjs', deployArgs, { cwd: HERE });
if (rerun.code !== 0) throw new Error('S6 rerun failed: ' + rerun.stderr + rerun.stdout);
const dep2 = JSON.parse(rerun.stdout);
ok(dep2.resumed === true, 'S6 second run resumed');
eq(dep2.contract, contract, 'S6 resumed same contract');
ok(dep2.txs.deploy && dep2.txs.deploy.skipped === true, 'S6 deploy skipped');
eq(dep2.txs.setValidators.skipped, true, 'S6 validators already-set skipped');
eq(dep2.txs.setChallengeConfig.skipped, true, 'S6 challenge config already-set skipped');
eq(dep2.txs.setSettleGrace.skipped, true, 'S6 settle grace already-set skipped');
eq(await rpc('eth_blockNumber', []), beforeResumeHead, 'S6 rerun sent zero transactions');
const mismatch = await runCli('scripts/evm-deploy.mjs', ['--rpc', rpcUrl, '--key', KEYS.owner, '--owner', ADDR.owner, '--arbiter', ADDR.validator[1], '--record', recordPath], { cwd: HERE });
ok(mismatch.code !== 0 && /owner|arbiter|--record/.test(mismatch.stderr), 'S6 record owner mismatch rejected');

// Points conservation across every tracked account (all sessions are settled/cancelled by now).
{
  let accounted = 0n;
  for (const [, addr] of TRACKED) accounted += await ownerR.getPoints(addr) + await ownerR.getCredit(addr);
  eq(await ownerR.getTotalMinted(), accounted, 'S6 totalMinted == Σ tracked points + credit (conservation)');
  eq(await balance(contract), 0n, 'S6 PummelSettlement contract holds 0 ETH');
}

// ===========================================================================
console.log(`\n[harness] PASS — ${checks} assertions across S0..S6`);
console.log('[harness] gas', JSON.stringify(gasLog));
try { await evm.stop(); } catch { /* ignore */ }
try { fs.rmSync(HERE, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(0);
