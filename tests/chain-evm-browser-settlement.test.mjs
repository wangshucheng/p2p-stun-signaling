import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bytesToHex, hexToBytes, utf8, zeroBytes } from '../src/chain/bytes.js';
import { encodeEndBlock, PROTOCOL_VERSION } from '../src/chain/protocol.js';
import { buildRoomChainSession } from '../src/chain/room-chain.js';
import { keccak256Hex, buildEvmSettlement, settlementDigestHex } from '../src/chain/evm-settlement.js';
import { descriptorToJson } from '../src/chain/evm-relayer.js';
import { verifyDigest, signDigestHex } from '../src/chain/secp256k1.js';
import {
  EVM_UI_DEFAULT_CHAIN_ID,
  EVM_UI_DEFAULT_REWARD_SCALE,
  buildBrowserSettlementBundle,
  signBrowserSettlement,
  settlementExportObject,
  settlementExportJson,
} from '../src/chain/evm-browser-settlement.js';
import { BROWSER_CHAIN_FILES } from '../src/shared/browser-chain-files.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACT = '0xabcdef0123456789abcdef0123456789abcdef01';

const makeDescriptor = (roomId = 'evm-ui-desc') =>
  buildRoomChainSession({ roomId, peerIds: ['p0', 'p1', 'p2', 'p3'] });

const endBlockHexFor = (sessionIdHex, { lastEpoch = 12, result = 0, totalFee = 15n } = {}) => bytesToHex(encodeEndBlock({
  version: PROTOCOL_VERSION,
  sessionId: hexToBytes(sessionIdHex),
  lastEpoch,
  lastBlockHash: hexToBytes(keccak256Hex(utf8('last-block'))),
  rewardsRoot: zeroBytes(32),
  totalFee,
  result,
  minerSigs: [],
}));

const makePayload = (d, overrides = {}) => ({
  sessionIdHex: d.sessionIdHex,
  endBlockHex: endBlockHexFor(d.sessionIdHex),
  rewards: [
    { minerId: 0, epochs: 2, amount: '250' },
    { minerId: 3, epochs: 1, amount: '100' },
  ],
  headersHex: [],
  lastEpoch: 12,
  result: 0,
  winner: 1,
  ...overrides,
});

test('browser settlement bundle matches the canonical buildEvmSettlement + digest path', () => {
  const d = makeDescriptor();
  const payload = makePayload(d);
  const stateRoot = keccak256Hex(utf8('page-tip-state-root'));
  const bundle = buildBrowserSettlementBundle({
    descriptor: d, payload, stateRoot, chainId: '84532', contract: CONTRACT, rewardScale: '1000000000000',
  });
  assert.equal(bundle.chainId, '84532');
  assert.equal(bundle.contract, CONTRACT);
  assert.equal(bundle.stateRoot, stateRoot);
  assert.deepEqual(bundle.descriptorJson, JSON.parse(JSON.stringify(descriptorToJson(d))));
  assert.equal(bundle.descriptorJson.miners.length, 4);
  for (const m of bundle.descriptorJson.miners) assert.match(m.settleAddress, /^0x[0-9a-f]{40}$/);
  // rewards land in slots sorted by miner id: miner 0 -> slot 0, miner 3 -> slot 3
  assert.deepEqual(bundle.settlement.rewards, [250n * 10n ** 12n, 0n, 0n, 100n * 10n ** 12n]);
  const expected = buildEvmSettlement({ descriptor: d, settlement: payload, stateRoot, rewardScale: 10n ** 12n });
  assert.deepEqual(bundle.settlement, expected);
  assert.equal(bundle.digest, '0x' + settlementDigestHex({ chainId: 84532, contract: CONTRACT, settlement: expected }));
  assert.equal(EVM_UI_DEFAULT_CHAIN_ID, 84532);
  assert.equal(EVM_UI_DEFAULT_REWARD_SCALE, 1n); // points-escrow mode: 1 ledger point == 1 on-chain point
  // absent rewardScale falls back to the UI default (1n), matching an explicit 1:1 bundle
  const defaultScale = buildBrowserSettlementBundle({ descriptor: d, payload, stateRoot, chainId: 84532, contract: CONTRACT });
  const unit = buildBrowserSettlementBundle({
    descriptor: d, payload, stateRoot, chainId: 84532, contract: CONTRACT, rewardScale: '1',
  });
  assert.equal(defaultScale.digest, unit.digest);
  assert.deepEqual(defaultScale.settlement.rewards, [250n, 0n, 0n, 100n]);
});

test('bundle builder validates inputs and keeps the 0x-prefixed contract address', () => {
  const d = makeDescriptor();
  const payload = makePayload(d);
  const stateRoot = 'ab'.repeat(32);
  const base = { descriptor: d, payload, stateRoot, chainId: 84532, contract: CONTRACT };
  assert.throws(() => buildBrowserSettlementBundle({ ...base, contract: '' }), /contract address is required/);
  assert.throws(() => buildBrowserSettlementBundle({ ...base, contract: '0x1234' }), /contract|address|hex/i);
  assert.throws(() => buildBrowserSettlementBundle({ ...base, chainId: 'abc' }), /chainId/);
  assert.throws(() => buildBrowserSettlementBundle({ ...base, chainId: 0 }), /chainId/);
  assert.throws(() => buildBrowserSettlementBundle({ ...base, stateRoot: 'zz' }), /stateRoot/);
  assert.throws(() => buildBrowserSettlementBundle({ ...base, stateRoot: '0x' + 'ab'.repeat(31) }), /stateRoot/);
  assert.throws(() => buildBrowserSettlementBundle({ ...base, rewardScale: '0' }), /rewardScale/);
  assert.throws(() => buildBrowserSettlementBundle({ ...base, rewardScale: '1.5' }), /rewardScale/);
  assert.throws(() => buildBrowserSettlementBundle({ ...base, payload: null }), /settlement payload/);
  assert.throws(() => buildBrowserSettlementBundle({ ...base, descriptor: null }), /descriptor/);
  // 0x-prefixed state root is accepted and normalised; address is lowercased
  const mixed = buildBrowserSettlementBundle({
    ...base, contract: '0xABCDEF0123456789ABCDEF0123456789ABCDEF01', stateRoot: '0x' + 'AB'.repeat(32),
  });
  assert.equal(mixed.contract, CONTRACT);
  assert.equal(mixed.stateRoot, 'ab'.repeat(32));
  // different chainId or contract yields a different domain-separated digest
  const otherChain = buildBrowserSettlementBundle({ ...base, chainId: 8453 });
  const otherContract = buildBrowserSettlementBundle({ ...base, contract: '0x' + '12'.repeat(20) });
  assert.notEqual(otherChain.digest, mixed.digest);
  assert.notEqual(otherContract.digest, mixed.digest);
});

test('signBrowserSettlement matches the relayer signer and verifies against settleAddress', () => {
  const d = makeDescriptor();
  const payload = makePayload(d);
  const bundle = buildBrowserSettlementBundle({ descriptor: d, payload, stateRoot: 'cd'.repeat(32), chainId: 84532, contract: CONTRACT });
  const sigs = {};
  for (const id of [0, 2, 3]) {
    const key = d.settleKeyForMiner(id);
    const res = signBrowserSettlement({ digest: bundle.digest, privateKey: key.privateKeyHex });
    assert.equal(res.signer, String(d.settleAddressForMiner(id)).toLowerCase());
    assert.equal(res.signature, signDigestHex(key.privateKeyHex, bundle.digest));
    assert.equal(verifyDigest(d.settleAddressForMiner(id), bundle.digest, res.signature), true);
    // a signature from miner 0 does not verify as miner 1
    assert.equal(verifyDigest(d.settleAddressForMiner((id + 1) % 4), bundle.digest, res.signature), false);
    sigs[res.signer] = res.signature;
  }
  assert.equal(Object.keys(sigs).length, 3);
  assert.match(sigs[d.settleAddressForMiner(0).toLowerCase()], /^0x[0-9a-f]{130}$/);
  assert.throws(() => signBrowserSettlement({ digest: '0x1234', privateKey: d.settleKeyForMiner(0).privateKeyHex }), /digest/);
  assert.throws(() => signBrowserSettlement({ digest: bundle.digest, privateKey: null }), /privateKey/);
});

test('settlementExportJson is bigint-safe and carries descriptor, digest and collected sigs', () => {
  const d = makeDescriptor();
  const payload = makePayload(d);
  const stateRoot = 'ef'.repeat(32);
  const bundle = buildBrowserSettlementBundle({ descriptor: d, payload, stateRoot, chainId: 84532, contract: CONTRACT });
  const sig = '0x' + '11'.repeat(65);
  const addr = String(d.settleAddressForMiner(0)).toLowerCase();
  const obj = settlementExportObject(bundle, { [addr]: sig });
  assert.equal(obj.version, 1);
  assert.equal(obj.chainId, 84532);
  assert.equal(obj.contract, CONTRACT);
  assert.equal(obj.digest, bundle.digest);
  assert.equal(obj.stateRoot, stateRoot);
  assert.equal(obj.descriptor.sessionIdHex, d.sessionIdHex);
  assert.deepEqual(obj.settlement.rewards, ['250', '0', '0', '100']);
  assert.equal(obj.settlement.prize, '0');
  assert.equal(obj.settlement.totalFee, '15');
  assert.equal(obj.settlement.winner, 1);
  assert.equal(obj.settlement.result, 0);
  assert.deepEqual(obj.sigs, { [addr]: sig });
  const parsed = JSON.parse(settlementExportJson(bundle, { [addr]: sig }));
  assert.deepEqual(parsed, obj);
  assert.ok(!JSON.stringify(parsed).includes('privateKey'));
});

test('browser allowlist + UI wiring expose the settlement signing panel safely', () => {
  assert.ok(!BROWSER_CHAIN_FILES.includes('evm-relayer.js'), 'evm-relayer.js must NOT be browser-served');
  for (const file of ['evm-descriptor.js', 'evm-browser-settlement.js']) {
    assert.ok(BROWSER_CHAIN_FILES.includes(file), `${file} must be in the browser chain allowlist`);
    const src = fs.readFileSync(path.join(ROOT, 'src', 'chain', file), 'utf8');
    assert.doesNotMatch(src, /(?:from\s*|import\s*\(\s*)['"]node:/, `${file} must not import node: modules`);
  }
  const browserMod = fs.readFileSync(path.join(ROOT, 'src', 'chain', 'evm-browser-settlement.js'), 'utf8');
  assert.doesNotMatch(browserMod, /evm-relayer\.js/);
  const mainJs = fs.readFileSync(path.join(ROOT, 'public/js/main.js'), 'utf8');
  assert.match(mainJs, /evmSignMode/);
  assert.match(mainJs, /get\('evmSign'\) === '1'/);
  const chainUi = fs.readFileSync(path.join(ROOT, 'public/js/ui/chain.js'), 'utf8');
  assert.match(chainUi, /export function chainSettlementEl\(app\)/);
  assert.match(chainUi, /import\('\/chain\/evm-browser-settlement\.js'\)/);
  assert.match(chainUi, /export function ensureChainSettlementEl\(app\)/);
  assert.match(chainUi, /!app\.evmSignMode/);
  assert.match(chainUi, /dev-only/);
  assert.match(chainUi, /document\.body\.appendChild\(panel\)/);
  assert.match(chainUi, /pummel\.evmSettlement\.v1/);
  assert.match(chainUi, /settleKeyForMiner\(/);
  assert.match(chainUi, /signBrowserSettlement\(/);
  assert.match(chainUi, /settlementExportJson\(/);
  assert.match(chainUi, /rewardScale: '1'/);
  assert.doesNotMatch(chainUi, /\.innerHTML\s*=/);
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  assert.match(css, /\.evm-settlement\s*\{/);
  assert.match(css, /\.evm-out\s*\{/);
});