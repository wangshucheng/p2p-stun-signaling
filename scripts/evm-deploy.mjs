#!/usr/bin/env node
// Deployment CLI for PummelSettlement (docs/evm-l2-settlement.md §13.5) — zero dependencies.
//
// Builds a contract-creation EIP-1559 tx (bytecode ++ abi.encode(owner, arbiter, treasury))
// from a compiled artifact JSON, signs it locally with src/chain/secp256k1.js, broadcasts it
// over JSON-RPC, and optionally runs the owner governance calls right after deployment.
//
// Usage:
//   node scripts/evm-deploy.mjs --rpc URL --key 0x<deployer> --owner 0x.. \
//        [--arbiter 0x..] [--treasury 0x..] \
//        [--artifact contracts/PummelSettlement.artifact.json] \
//        [--validators a,b,c,d | --descriptor d.json] \
//        [--challenge-window secs --challenge-bond points] [--settle-grace secs] [tx opts]
//
//   Base Sepolia preflight (read-only, needs only --from watch address or --key):
//   node scripts/evm-deploy.mjs --network base-sepolia --preflight --from 0x.. --owner 0x..
//
//   Base Sepolia deploy:
//   node scripts/evm-deploy.mjs --network base-sepolia --key 0x<funded> --owner 0x.. [...]
//
//   Base mainnet preflight (read-only, mainnet gate does not apply to preflight):
//   node scripts/evm-deploy.mjs --network base-mainnet --preflight --from 0x.. --owner 0x..
//
//   Base mainnet deploy (gated, see docs/mainnet-readiness.md):
//   node scripts/evm-deploy.mjs --network base-mainnet --key-env DEPLOYER_KEY --mainnet-ack \
//        --owner <owner> --attestation deployments/mainnet-attestation.json \
//        --record deployments/base-mainnet.json [...]
//
// --arbiter / --treasury default to --owner. Optional governance txs execute right after the
// deploy tx is mined and require --key to be the owner address. Prints one JSON object.
// --artifact accepts contracts/PummelSettlement.artifact.json, a Foundry artifact
// (bytecode.object) or solc standard-json contract output (evm.bytecode.object).
// --network presets: base-sepolia (chainId 84532, https://sepolia.base.org),
//   base-mainnet (chainId 8453, https://mainnet.base.org).
// --key-env VAR / --key-file PATH read the private key without putting it in argv (recommended
//   for mainnet); give at most one of --key / --key-env / --key-file.
// --preflight never signs or broadcasts: it reports chainId, nonce, predicted CREATE address,
//   eth_estimateGas, EIP-1559 fee floor, OP-Stack L1 data fee (GasPriceOracle when present),
//   balance sufficiency and governance key checks. Exit code 0 = ready, 2 = preflight ran but
//   found blocking issues (see `issues`).
// Mainnet broadcast gate (any known mainnet chain id, incl. base-mainnet 8453): before any
//   broadcast (not --dry-run) the CLI requires --mainnet-ack, --record <path>, and a valid
//   readiness attestation (--attestation, default deployments/mainnet-attestation.json) that
//   binds the current artifact sourceSha256, the external audit + independent review reports,
//   independent key custody and the sha256 of a real Base Sepolia deployment record
//   (--testnet-record, default deployments/base-sepolia.json). Any missing/false item refuses
//   the broadcast before the first transaction is signed (see src/chain/evm-mainnet-gate.js).
//
// tx opts: --chain-id N  --gas-limit N  --max-fee wei  --priority-fee wei  --nonce N
//          --dry-run  --no-wait  --timeout-ms N
//          --record path/to/deployment.json  --force-redeploy
//
// --record writes an idempotent deployment record (atomic rename). Re-running with the
// same --record on the same chain/owner set skips deployment after verifying runtime
// bytecode, then reconciles governance by comparing current on-chain values and only
// sending transactions that differ. Use --force-redeploy to ignore the record.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  EvmRelayer,
  JsonRpcClient,
  descriptorFromJson,
  extractArtifactBytecode,
  normalizeAddress,
  normalizeHex,
  toBigInt,
} from '../src/chain/evm-relayer.js';
import { computeCreateAddress, encodeSettlementDeployData } from '../src/chain/evm-tx.js';
import { addressFromPrivateKey } from '../src/chain/secp256k1.js';
import {
  DEFAULT_ATTESTATION_PATH,
  DEFAULT_TESTNET_RECORD_PATH,
  checkMainnetGate,
  isMainnetChainId,
  sha256Hex,
} from '../src/chain/evm-mainnet-gate.js';

const DEFAULT_ARTIFACT = fileURLToPath(new URL('../contracts/PummelSettlement.artifact.json', import.meta.url));

const NETWORKS = {
  'base-sepolia': { chainId: 84532n, rpc: 'https://sepolia.base.org', explorer: 'https://sepolia.basescan.org' },
  'base-mainnet': { chainId: 8453n, rpc: 'https://mainnet.base.org', explorer: 'https://basescan.org' },
};
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F';
const GET_L1_FEE_SELECTOR = '0x49948e0e'; // keccak256('getL1Fee(bytes)')[:4]

const OPTIONS = {
  rpc: { type: 'string' },
  key: { type: 'string' },
  'key-env': { type: 'string' },
  'key-file': { type: 'string' },
  'mainnet-ack': { type: 'boolean', default: false },
  attestation: { type: 'string' },
  'testnet-record': { type: 'string' },
  owner: { type: 'string' },
  arbiter: { type: 'string' },
  treasury: { type: 'string' },
  artifact: { type: 'string' },
  validators: { type: 'string' },
  descriptor: { type: 'string' },
  'challenge-window': { type: 'string' },
  'challenge-bond': { type: 'string' },
  'settle-grace': { type: 'string' },
  network: { type: 'string' },
  preflight: { type: 'boolean' },
  from: { type: 'string' },
  'chain-id': { type: 'string' },
  'gas-limit': { type: 'string' },
  'max-fee': { type: 'string' },
  'priority-fee': { type: 'string' },
  nonce: { type: 'string' },
  'dry-run': { type: 'boolean' },
  'no-wait': { type: 'boolean' },
  'timeout-ms': { type: 'string' },
  record: { type: 'string' },
  'force-redeploy': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

const USAGE = `PummelSettlement deployment CLI (zero-dependency)

  node scripts/evm-deploy.mjs --rpc URL --key 0x<deployer> --owner 0x.. [--arbiter 0x..] [--treasury 0x..]
       [--artifact file.json] [--validators a,b,c,d | --descriptor d.json]
       [--challenge-window secs --challenge-bond points] [--settle-grace secs] [tx opts]

  --network base-sepolia   preset RPC https://sepolia.base.org + chainId 84532
  --network base-mainnet   preset RPC https://mainnet.base.org + chainId 8453 (gated, see below)
  --key 0x.. | --key-env VAR | --key-file PATH   private key (argv / env var / file; pick one)
  --preflight              read-only dry run (no signing/broadcast): needs --from 0x.. or a key
                           reports predictedContract, gas estimate, L2+L1 fee, balance check
  --from 0x..              watch-only sender address for --preflight (or assert --key address)
  --mainnet-ack            required (with --record + readiness attestation) to broadcast on a
                           known mainnet chain id; missing items refuse before any broadcast
  --attestation FILE       readiness attestation (default deployments/mainnet-attestation.json)
  --testnet-record FILE    Base Sepolia deployment record (default deployments/base-sepolia.json)

  --arbiter / --treasury default to --owner. Governance flags run as the owner right after deploy.
  tx opts: --chain-id N  --gas-limit N  --max-fee wei  --priority-fee wei  --nonce N
           --dry-run  --no-wait  --timeout-ms N
`;

function fail(message) {
  console.error('[evm-deploy] ' + message);
  process.exit(1);
}

function requireOpt(values, name) {
  const v = values[name];
  if (v === undefined || v === null || v === '') fail(`missing required option --${name}`);
  return v;
}

/** Resolve the signing key from --key, --key-env or --key-file (at most one). Returns null when absent. */
function resolveKey(values) {
  const sources = [];
  if (values.key !== undefined) sources.push('--key');
  if (values['key-env'] !== undefined) sources.push('--key-env');
  if (values['key-file'] !== undefined) sources.push('--key-file');
  if (sources.length > 1) fail(`use only one of --key / --key-env / --key-file (got ${sources.join(', ')})`);
  if (sources.length === 0) return null;
  let raw;
  if (values['key-env'] !== undefined) {
    const name = values['key-env'];
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`invalid --key-env variable name '${name}'`);
    raw = process.env[name];
    if (raw === undefined || raw === '') fail(`--key-env ${name} is unset or empty`);
  } else if (values['key-file'] !== undefined) {
    try {
      raw = fs.readFileSync(path.resolve(values['key-file']), 'utf8');
    } catch (err) {
      fail(`cannot read --key-file ${values['key-file']}: ${err.message}`);
    }
  } else {
    raw = values.key;
  }
  const key = String(raw).trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) fail('private key must be 0x-prefixed 32-byte hex');
  return key;
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (err) {
    fail(`cannot read ${label} ${file}: ${err.message}`);
    return null;
  }
}

function jsonOut(value) {
  console.log(JSON.stringify(value, (key, val) => (typeof val === 'bigint' ? val.toString() : val), 2));
}

function txOpts(values, { includeNonce = true } = {}) {
  const o = {};
  if (values['gas-limit'] !== undefined) o.gasLimit = toBigInt(values['gas-limit'], '--gas-limit');
  if (values['max-fee'] !== undefined) o.maxFeePerGas = toBigInt(values['max-fee'], '--max-fee');
  if (values['priority-fee'] !== undefined) o.maxPriorityFeePerGas = toBigInt(values['priority-fee'], '--priority-fee');
  if (includeNonce && values.nonce !== undefined) o.nonce = toBigInt(values.nonce, '--nonce');
  if (values['dry-run']) o.dryRun = true;
  if (values['no-wait']) o.wait = false;
  if (values['timeout-ms'] !== undefined) o.timeoutMs = Number(values['timeout-ms']);
  return o;
}

function txSummary(tx) {
  if (!tx) return null;
  const receipt = tx.receipt || null;
  return {
    hash: tx.hash,
    from: tx.from,
    to: tx.to ?? null,
    nonce: tx.nonce,
    blockNumber: receipt ? receipt.blockNumber : null,
    gasUsed: receipt ? receipt.gasUsed : null,
    status: receipt ? receipt.status : null,
  };
}

function loadValidators(values) {
  if (values.validators !== undefined) {
    const list = values.validators.split(',').map((s) => s.trim()).filter(Boolean).map((a) => normalizeAddress(a));
    if (list.length !== 4) fail('--validators needs 4 comma-separated addresses');
    return list;
  }
  if (values.descriptor !== undefined) {
    const d = descriptorFromJson(readJson(values.descriptor, 'descriptor'));
    const sorted = [...d.miners].sort((a, b) => a.id - b.id);
    const list = sorted.map((m) => m.settleAddress);
    if (sorted.length !== 4 || list.some((v) => !v)) fail('descriptor needs 4 miners with settleAddress');
    return list.map((a) => normalizeAddress(a));
  }
  return null;
}

/** OP-Stack L1 data fee for `dataHex` via GasPriceOracle.getL1Fee(bytes); null when unavailable. */
async function estimateL1Fee(client, dataHex) {
  try {
    const hex = dataHex.replace(/^0x/i, '');
    const word = (n) => n.toString(16).padStart(64, '0');
    const callData = GET_L1_FEE_SELECTOR + word(32) + word(hex.length / 2) + hex;
    const out = await client.call('eth_call', [{ to: GAS_PRICE_ORACLE, data: callData }, 'latest']);
    if (typeof out !== 'string' || !/^0x[0-9a-fA-F]+$/.test(out) || out === '0x') return null;
    return BigInt(out);
  } catch {
    return null;
  }
}

/** Read-only deployment rehearsal: never signs or broadcasts. */
async function runPreflight({
  values, key, rpc, preset, networkName, chainId: pinnedChainId, owner, arbiter, treasury,
  artifact, validators, challengeConfig, settleGrace, wantsGovernance,
}) {
  let from;
  if (key !== null) {
    from = normalizeAddress(addressFromPrivateKey(key));
    if (values.from !== undefined && normalizeAddress(values.from) !== from) {
      fail('--from does not match the address derived from --key');
    }
  } else if (values.from !== undefined) {
    from = normalizeAddress(values.from);
  } else {
    fail('--preflight requires --key 0x.. (sender) or --from 0x.. (watch-only sender address)');
  }

  const timeoutMs = values['timeout-ms'] !== undefined ? Number(values['timeout-ms']) : 20000;
  const client = new JsonRpcClient(rpc, { timeoutMs });
  const checks = [];
  const issues = [];
  const addCheck = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    if (!ok) issues.push(`${name}: ${detail}`);
  };

  const deployData = normalizeHex(encodeSettlementDeployData({
    bytecode: extractArtifactBytecode(artifact), owner, arbiter, treasury,
  }));
  const dataBytes = (deployData.length - 2) / 2;

  const chainIdRpc = BigInt(await client.call('eth_chainId', []));
  if (pinnedChainId !== null) {
    addCheck('chainId', chainIdRpc === pinnedChainId, `rpc=${chainIdRpc} expected=${pinnedChainId}`);
  } else {
    checks.push({ name: 'chainId', ok: true, detail: `rpc=${chainIdRpc} (未固定 --chain-id / --network)` });
  }

  const nonce = values.nonce !== undefined
    ? toBigInt(values.nonce, '--nonce')
    : BigInt(await client.call('eth_getTransactionCount', [from, 'pending']));
  const predictedContract = computeCreateAddress(from, nonce);
  const balance = BigInt(await client.call('eth_getBalance', [from, 'latest']));

  const block = await client.call('eth_getBlockByNumber', ['latest', false]);
  const baseFee = block && block.baseFeePerGas ? BigInt(block.baseFeePerGas) : 0n;
  const blockGasLimit = block && block.gasLimit ? BigInt(block.gasLimit) : null;

  let tip;
  if (values['priority-fee'] !== undefined) {
    tip = toBigInt(values['priority-fee'], '--priority-fee');
  } else {
    try { tip = BigInt(await client.call('eth_maxPriorityFeePerGas', [])); } catch { tip = 1000000000n; }
  }
  let maxFee;
  if (values['max-fee'] !== undefined) {
    maxFee = toBigInt(values['max-fee'], '--max-fee');
    if (maxFee < tip) fail(`--max-fee ${maxFee} is lower than --priority-fee ${tip}`);
  } else {
    maxFee = baseFee * 2n + tip;
  }
  addCheck('feeFloor', maxFee >= baseFee, `maxFee=${maxFee} baseFee=${baseFee} tip=${tip}`);

  let gasEstimate = null;
  let gasEstimateError = null;
  try {
    gasEstimate = BigInt(await client.call('eth_estimateGas', [{ from, data: deployData }]));
  } catch (err) {
    gasEstimateError = err && err.message ? err.message : String(err);
  }
  if (gasEstimate === null) {
    addCheck('estimateGas', false, gasEstimateError || 'eth_estimateGas failed');
  } else {
    addCheck('estimateGas', true, `${gasEstimate} gas`);
  }

  let gasLimit;
  if (values['gas-limit'] !== undefined) gasLimit = toBigInt(values['gas-limit'], '--gas-limit');
  else if (gasEstimate !== null) gasLimit = (gasEstimate * 125n) / 100n + 5000n;
  else gasLimit = null;
  if (gasLimit !== null && blockGasLimit !== null && gasLimit > blockGasLimit) {
    addCheck('blockGasLimit', false, `gasLimit=${gasLimit} > block gasLimit=${blockGasLimit}`);
  }

  const l2Fee = gasLimit !== null ? gasLimit * maxFee : null;
  const l1Fee = await estimateL1Fee(client, deployData);
  const totalFee = l2Fee !== null ? l2Fee + (l1Fee || 0n) : null;
  if (totalFee !== null) {
    addCheck('balance', balance >= totalFee, `balance=${balance} wei, required≈${totalFee} wei`);
  }

  if (wantsGovernance) {
    if (key !== null) {
      addCheck('governanceKeyOwner', from === owner, `sender=${from} owner=${owner}`);
    } else {
      addCheck('governanceKeyOwner', false, '只读 --from 无法验证治理权限：实际部署需 --key == --owner');
    }
  }

  const ready = issues.length === 0;
  jsonOut({
    mode: 'preflight',
    ready,
    issues,
    network: networkName,
    explorer: preset ? preset.explorer : null,
    rpc,
    chainId: chainIdRpc,
    from,
    balanceWei: balance,
    nonce,
    predictedContract,
    owner,
    arbiter,
    treasury,
    dataBytes,
    artifactCompiler: artifact.compiler || null,
    gasEstimate,
    gasEstimateError,
    gasLimit,
    blockGasLimit,
    baseFeePerGas: baseFee,
    maxPriorityFeePerGas: tip,
    maxFeePerGas: maxFee,
    l2FeeWei: l2Fee,
    l1FeeWei: l1Fee,
    totalFeeWei: totalFee,
    governance: wantsGovernance ? {
      validators: validators || null,
      challengeWindow: challengeConfig ? challengeConfig.window : null,
      challengeBond: challengeConfig ? challengeConfig.bond : null,
      settleGrace,
    } : null,
    checks,
  });
  if (!ready) process.exitCode = 2;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ args: process.argv.slice(2), options: OPTIONS });
  } catch (err) {
    fail(err.message);
  }
  const { values } = parsed;
  if (values.help) {
    console.log(USAGE);
    return;
  }

  const networkName = values.network !== undefined ? values.network : null;
  const preset = networkName !== null ? NETWORKS[networkName] : null;
  if (networkName !== null && !preset) fail(`unknown --network ${networkName} (supported: ${Object.keys(NETWORKS).join(', ')})`);
  const rpc = values.rpc !== undefined ? values.rpc : (preset ? preset.rpc : requireOpt(values, 'rpc'));
  let pinnedChainId = values['chain-id'] !== undefined ? toBigInt(values['chain-id'], '--chain-id') : null;
  if (preset) {
    if (pinnedChainId !== null && pinnedChainId !== preset.chainId) {
      fail(`--chain-id ${pinnedChainId} does not match --network ${networkName} (${preset.chainId})`);
    }
    pinnedChainId = preset.chainId;
  }
  const owner = normalizeAddress(requireOpt(values, 'owner'));
  let arbiter = normalizeAddress(values.arbiter !== undefined ? values.arbiter : owner);
  let treasury = normalizeAddress(values.treasury !== undefined ? values.treasury : owner);
  const explicitArbiter = values.arbiter !== undefined;
  const explicitTreasury = values.treasury !== undefined;
  const artifact = readJson(values.artifact !== undefined ? values.artifact : DEFAULT_ARTIFACT, 'artifact');

  const validators = loadValidators(values);
  const hasWindow = values['challenge-window'] !== undefined;
  const hasBond = values['challenge-bond'] !== undefined;
  if (hasWindow !== hasBond) fail('--challenge-window and --challenge-bond must be given together');
  const challengeConfig = hasWindow
    ? { window: toBigInt(values['challenge-window'], '--challenge-window'), bond: toBigInt(values['challenge-bond'], '--challenge-bond') }
    : null;
  const settleGrace = values['settle-grace'] !== undefined ? toBigInt(values['settle-grace'], '--settle-grace') : null;
  const wantsGovernance = Boolean(validators || challengeConfig || settleGrace !== null);

  const key = resolveKey(values);
  if (values.preflight) {
    if (values['dry-run']) fail('--preflight cannot be combined with --dry-run');
    await runPreflight({
      values, key, rpc, preset, networkName, chainId: pinnedChainId, owner, arbiter, treasury,
      artifact, validators, challengeConfig, settleGrace, wantsGovernance,
    });
    return;
  }

  if (!key) fail('missing required option --key (or --key-env / --key-file)');
  if (wantsGovernance && values['dry-run']) fail('governance flags cannot be combined with --dry-run');

  const deployer = new EvmRelayer({
    rpcUrl: rpc,
    privateKey: key,
    chainId: pinnedChainId,
    allowMainnet: Boolean(values['mainnet-ack']),
  });
  const recordPath = values.record !== undefined ? path.resolve(values.record) : null;
  const resolvedChainId = await deployer.resolveChainId();
  let mainnetGate = null;
  if (isMainnetChainId(resolvedChainId) && !values['dry-run']) {
    // Red line gate (docs/mainnet-readiness.md): explicit ack + durable record + readiness
    // attestation bound to this artifact + a real Base Sepolia deployment record.
    const attestationPath = values.attestation !== undefined
      ? path.resolve(values.attestation)
      : path.resolve(DEFAULT_ATTESTATION_PATH);
    const testnetRecordPath = values['testnet-record'] !== undefined
      ? path.resolve(values['testnet-record'])
      : path.resolve(DEFAULT_TESTNET_RECORD_PATH);
    let attestation = null;
    let attestationSha256 = null;
    if (fs.existsSync(attestationPath)) {
      const raw = fs.readFileSync(attestationPath);
      attestationSha256 = sha256Hex(raw);
      try {
        attestation = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        fail(`cannot parse --attestation ${attestationPath}: ${err.message}`);
      }
    }
    let testnetRecord = null;
    let testnetRecordFileSha256 = null;
    if (fs.existsSync(testnetRecordPath)) {
      const raw = fs.readFileSync(testnetRecordPath);
      testnetRecordFileSha256 = sha256Hex(raw);
      try {
        testnetRecord = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        fail(`cannot parse --testnet-record ${testnetRecordPath}: ${err.message}`);
      }
    }
    const gate = checkMainnetGate({
      chainId: resolvedChainId,
      artifact,
      attestation,
      testnetRecord,
      testnetRecordFileSha256,
      ack: Boolean(values['mainnet-ack']),
      recordPath,
      attestationPath: values.attestation !== undefined ? values.attestation : DEFAULT_ATTESTATION_PATH,
    });
    if (!gate.ok) {
      fail(`mainnet broadcast refused (chainId ${resolvedChainId}):\n  - ${gate.issues.join('\n  - ')}`);
    }
    mainnetGate = {
      attestationPath: values.attestation !== undefined ? values.attestation : DEFAULT_ATTESTATION_PATH,
      attestationSha256,
      testnetRecordPath: values['testnet-record'] !== undefined ? values['testnet-record'] : DEFAULT_TESTNET_RECORD_PATH,
      testnetRecordSha256: testnetRecordFileSha256,
    };
  }
  // Fail before broadcasting anything: post-deploy governance (validators / challenge config /
  // settle grace) can only be sent by the owner, so a non-owner --key with governance flags
  // would otherwise deploy a contract and then exit without writing the record.
  if (wantsGovernance && deployer.address !== owner) {
    fail('post-deploy governance requires --key to be the owner address (checked before deploying)');
  }
  let prior = null;
  if (recordPath && !values['force-redeploy'] && !values['dry-run'] && fs.existsSync(recordPath)) {
    try { prior = JSON.parse(fs.readFileSync(recordPath, 'utf8')); } catch (err) {
      fail(`cannot read --record ${recordPath}: ${err.message}`);
    }
    if (String(prior.chainId) !== String(resolvedChainId)) {
      fail(`--record chainId ${prior.chainId} != rpc chainId ${resolvedChainId}`);
    }
    // The owner is the deployment authority: it must always match the record. Arbiter and
    // treasury may legitimately have been rotated by later governance (setArbiter / setTreasury),
    // so a conflict with the record is only fatal when the operator re-asserts the role
    // explicitly on the command line; otherwise the recorded role is carried forward and any
    // on-chain drift is reported (roleDrift) instead of silently ignored.
    if (prior.owner && normalizeAddress(prior.owner) !== owner) {
      fail(`--record owner ${prior.owner} != requested ${owner} (use --force-redeploy for a fresh deployment)`);
    }
    if (explicitArbiter && prior.arbiter && normalizeAddress(prior.arbiter) !== arbiter) {
      fail(`--record arbiter ${prior.arbiter} != requested ${arbiter} (use --force-redeploy for a fresh deployment)`);
    }
    if (explicitTreasury && prior.treasury && normalizeAddress(prior.treasury) !== treasury) {
      fail(`--record treasury ${prior.treasury} != requested ${treasury} (use --force-redeploy for a fresh deployment)`);
    }
    if (!explicitArbiter && prior.arbiter) arbiter = normalizeAddress(prior.arbiter);
    if (!explicitTreasury && prior.treasury) treasury = normalizeAddress(prior.treasury);
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(prior.contract || ''))) fail('--record has invalid contract address');
    const code = await deployer.client.call('eth_getCode', [prior.contract, 'latest']);
    if (!code || code === '0x' || code === '0x0') {
      fail(`--record contract ${prior.contract} has no code on chain ${resolvedChainId} (stale record? use --force-redeploy)`);
    }
    if (artifact.deployedBytecode && String(code).toLowerCase() !== String(artifact.deployedBytecode).toLowerCase()) {
      fail('--record on-chain runtime bytecode differs from artifact.deployedBytecode');
    }
  }

  let deployed;
  let resumed = false;
  let onchainRoles = null;
  const roleDrift = [];
  if (prior) {
    resumed = true;
    deployed = {
      contract: normalizeAddress(prior.contract),
      predictedContract: prior.predictedContract || normalizeAddress(prior.contract),
      deployer: deployer.address,
      chainId: resolvedChainId,
      skipped: true,
      hash: prior.txHash || null,
      receipt: null,
    };
    // A record only proves what was requested at deploy time; verify the contract's live
    // roles so a resumed run cannot silently report drift as success. Owner drift is always
    // fatal; arbiter/treasury drift is fatal only when re-asserted explicitly on the CLI.
    const roleReader = new EvmRelayer({
      client: deployer.client,
      contract: deployed.contract,
      privateKey: key,
      chainId: deployed.chainId,
      allowMainnet: Boolean(values['mainnet-ack']),
    });
    onchainRoles = {
      owner: await roleReader.getOwner(),
      arbiter: await roleReader.getArbiter(),
      treasury: await roleReader.getTreasury(),
    };
    if (onchainRoles.owner !== owner) {
      fail(`--record on-chain owner ${onchainRoles.owner} != requested ${owner} (role drifted on chain; use --force-redeploy or reconcile governance)`);
    }
    for (const [k, expected, explicit] of [['arbiter', arbiter, explicitArbiter], ['treasury', treasury, explicitTreasury]]) {
      if (onchainRoles[k] === expected) continue;
      if (explicit) {
        fail(`--record on-chain ${k} ${onchainRoles[k]} != requested ${expected} (role drifted on chain; use --force-redeploy or reconcile governance)`);
      }
      roleDrift.push({ role: k, record: expected, onchain: onchainRoles[k], note: 'rotated by governance after deployment' });
    }
  } else {
    deployed = await deployer.deploySettlement({ artifact, owner, arbiter, treasury }, txOpts(values));
  }

  const txs = {
    deploy: prior
      ? { skipped: true, resumed: true, hash: prior.txHash || null, to: null, contract: deployed.contract }
      : txSummary(deployed),
    setValidators: null,
    setChallengeConfig: null,
    setSettleGrace: null,
  };

  if (wantsGovernance) {
    if (deployer.address !== owner) fail('post-deploy governance requires --key to be the owner address');
    if (!deployed.contract) fail('deploy tx is not mined (--no-wait); run governance separately once it is mined');
    const relayer = new EvmRelayer({
      client: deployer.client,
      contract: deployed.contract,
      privateKey: key,
      chainId: deployed.chainId,
      allowMainnet: Boolean(values['mainnet-ack']),
    });
    const govOpts = txOpts(values, { includeNonce: false });
    if (validators) {
      const ve = await relayer.getValEpoch();
      const current = [];
      for (let i = 0; i < 4; i += 1) current.push(await relayer.getValidator(ve, i));
      const same = current.length === validators.length && current.every((a, i) => a === validators[i]);
      txs.setValidators = same
        ? { skipped: true, reason: 'already-set', valEpoch: ve, validators: current }
        : txSummary(await relayer.setValidators(validators, govOpts));
    }
    if (challengeConfig) {
      const curWindow = await relayer.getChallengeWindow();
      const curBond = await relayer.getChallengeBond();
      const same = BigInt(curWindow) === challengeConfig.window && curBond === challengeConfig.bond;
      txs.setChallengeConfig = same
        ? { skipped: true, reason: 'already-set', challengeWindow: curWindow, challengeBond: curBond }
        : txSummary(await relayer.setChallengeConfig(challengeConfig, govOpts));
    }
    if (settleGrace !== null) {
      const curGrace = await relayer.getSettleGrace();
      const same = BigInt(curGrace) === settleGrace;
      txs.setSettleGrace = same
        ? { skipped: true, reason: 'already-set', settleGrace: curGrace }
        : txSummary(await relayer.setSettleGrace({ grace: settleGrace }, govOpts));
    }
  }

  let recordWritten = null;
  if (recordPath && !values['dry-run']) {
    const recordObj = {
      version: 1,
      network: networkName || 'custom',
      chainId: String(deployed.chainId),
      contract: deployed.contract,
      predictedContract: deployed.predictedContract,
      deployer: deployer.address,
      owner,
      arbiter,
      treasury,
      validators: validators || (prior && prior.validators) || null,
      challengeWindow: challengeConfig ? String(challengeConfig.window) : (prior && prior.challengeWindow) || null,
      challengeBond: challengeConfig ? String(challengeConfig.bond) : (prior && prior.challengeBond) || null,
      settleGrace: settleGrace !== null ? String(settleGrace) : (prior && prior.settleGrace) || null,
      txHash: deployed.hash || (prior && prior.txHash) || null,
      deployedAt: (prior && prior.deployedAt) || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      resumed,
      ...(mainnetGate ? { mainnetGate } : {}),
    };
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    const tmp = `${recordPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(recordObj, null, 2) + '\n');
    fs.renameSync(tmp, recordPath);
    recordWritten = recordPath;
  }

  jsonOut({
    contract: deployed.contract,
    predictedContract: deployed.predictedContract,
    deployer: deployer.address,
    chainId: deployed.chainId,
    owner,
    arbiter,
    treasury,
    validators: validators || null,
    challengeWindow: challengeConfig ? challengeConfig.window : null,
    challengeBond: challengeConfig ? challengeConfig.bond : null,
    settleGrace,
    dryRun: Boolean(values['dry-run']),
    resumed,
    roleDrift,
    onchainRoles,
    mainnetGate,
    record: recordWritten,
    txs,
  });
}

main().catch((err) => {
  const detail = {
    error: err && err.message ? err.message : String(err),
    code: err && err.code !== undefined ? err.code : undefined,
    data: err && err.data !== undefined ? err.data : undefined,
    hash: err && err.hash !== undefined ? err.hash : undefined,
  };
  console.error('[evm-deploy] ' + JSON.stringify(detail, null, 2));
  process.exit(1);
});