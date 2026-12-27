#!/usr/bin/env node
// EVM settlement relayer CLI for PummelSettlement (points-escrow mode;
// docs/evm-l2-settlement.md §13.2). The contract custodies internal points only — it is
// non-payable and holds no ETH, so no command below ever sends tx value.
//
// Zero runtime dependencies: JSON-RPC over global fetch, calldata + EIP-1559 transactions
// signed locally with the pure-JS secp256k1 in src/chain/secp256k1.js, settlement digests
// computed by src/chain/evm-settlement.js. Every command prints one JSON object on stdout.
//
// Usage:
//   node scripts/evm-relayer.mjs address --key 0x<priv> [--rpc URL --contract 0x..]
//
//   # Offline: settlement tuple + digest (no tx sent)
//   node scripts/evm-relayer.mjs digest --chain-id 84532 --contract 0x<contract> \
//        --descriptor descriptor.json --settlement payload.json --state-root 0x<64hex> \
//        [--player-pool points] [--prize points] [--expected-total-fee N] [--expected-chain-total-fee N]
//        [--reward-scale N] [--fee-create N] [--fee-join N] [--reward-budget points]
//
//   # Offline: digest + 65-byte validator signatures (65B r||s||v, low-s, v=27/28)
//   node scripts/evm-relayer.mjs sign ...same as digest... --validator-key-env KEY1_ENV --validator-key-env KEY2_ENV
//   (or --validator-key for dev only; --validator-key and --validator-key-env are mutually exclusive)
//
//   # Transactions (--dry-run → build + sign + estimate, print tx without broadcasting)
//   node scripts/evm-relayer.mjs mint-points --rpc URL --contract 0x.. --key 0x<owner> \
//        --to 0x.. --amount points [--dry-run]
//   node scripts/evm-relayer.mjs points  --rpc URL --contract 0x.. --key 0x.. [--to 0x..]
//   node scripts/evm-relayer.mjs open    --rpc URL --contract 0x.. --key 0x<host> --descriptor d.json \
//        [--seat-wallets a,b,... | '["0x..",...]' | seats.json | --player1 0x..] [--host-address 0x..]
//        (--deadline unix | --ttl secs) [--reward-budget points] [--stake-per-player points]
//        [--reward-scale N] [--fee-create N] [--fee-join N] [--dry-run]
//   node scripts/evm-relayer.mjs join    --rpc URL --contract 0x.. --key 0x<seat> --sid <32hex>
//   node scripts/evm-relayer.mjs settle  --rpc URL --contract 0x.. --key 0x.. --descriptor d.json \
//        --settlement payload.json --state-root 0x<64hex> [--player-pool points] [--prize points]
//        [--expected-total-fee N] [--expected-chain-total-fee N] [--reward-scale N]
//        [--fee-create N] [--fee-join N] [--validator-key 0x.. (repeatable) | --sigs 0x..,0x..,0x..]
//   node scripts/evm-relayer.mjs challenge --rpc URL --contract 0x.. --key 0x.. --sid <32hex> \
//        --evidence-hash 0x<64hex>   (bond is debited from the caller's points per challengeBond())
//   node scripts/evm-relayer.mjs expire    --rpc URL --contract 0x.. --key 0x.. --sid <32hex>
//   node scripts/evm-relayer.mjs resolve-dispute --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex> \
//        --uphold true|false --descriptor d.json --settlement payload.json --state-root 0x<64hex> [...]
//   node scripts/evm-relayer.mjs resolve-frozen --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex> \
//        --rewards v0,v1,v2,v3 [--winner 0..7|255]   (default 255 = refund every joined seat)
//   node scripts/evm-relayer.mjs withdraw  --rpc URL --contract 0x.. --key 0x..   (credit -> spendable points)
//   node scripts/evm-relayer.mjs set-validators --rpc URL --contract 0x.. --key 0x<owner> \
//        --validators 0x..,0x..,0x..,0x.. | --descriptor descriptor.json
//   node scripts/evm-relayer.mjs set-treasury --rpc URL --contract 0x.. --key 0x<owner> --treasury 0x..
//   node scripts/evm-relayer.mjs set-arbiter  --rpc URL --contract 0x.. --key 0x<owner> --arbiter 0x..
//   node scripts/evm-relayer.mjs set-challenge-config --rpc URL --contract 0x.. --key 0x<owner> \
//        --window secs --bond points
//   node scripts/evm-relayer.mjs set-settle-grace --rpc URL --contract 0x.. --key 0x<owner> --grace secs
//   node scripts/evm-relayer.mjs info      --rpc URL --contract 0x.. --key 0x..  (owner/arbiter/treasury/params/validators; --key 仅用于构造 relayer，不发交易)
//
// Key input: --key 0x.. | --key-env VAR | --key-file PATH (pick one; env/file keep the key
// out of argv and shell history — recommended for Base Sepolia / mainnet).
// Networks: --network base-sepolia (84532 preset) | --network base-mainnet (8453 preset).
// Mainnet broadcast gate: on any known mainnet chain id the relayer refuses to broadcast
// unless --mainnet-ack is passed (EvmRelayer allowMainnet; see docs/mainnet-readiness.md).
// Production deployments should use the stricter deploy CLI gate (src/chain/evm-mainnet-gate.js).
//
// Offline governance calldata export (for a Safe multisig owner; never signs or broadcasts):
//   node scripts/evm-relayer.mjs governance-calldata set-validators --contract 0x.. \
//        --validators 0x..,0x..,0x..,0x.. | --descriptor descriptor.json
//   node scripts/evm-relayer.mjs governance-calldata set-challenge-config --window secs --bond points
//   node scripts/evm-relayer.mjs governance-calldata set-settle-grace --grace secs
//   node scripts/evm-relayer.mjs governance-calldata set-treasury --treasury 0x..
//   node scripts/evm-relayer.mjs governance-calldata set-arbiter --arbiter 0x..
//   node scripts/evm-relayer.mjs governance-calldata mint-points --to 0x.. --amount points
//   node scripts/evm-relayer.mjs governance-calldata withdraw
//   node scripts/evm-relayer.mjs governance-calldata resolve-dispute --sid <32hex> --uphold true|false \
//        --descriptor d.json --settlement payload.json --state-root 0x<64hex> [...]
//   node scripts/evm-relayer.mjs governance-calldata resolve-frozen --sid <32hex> \
//        --rewards v0,v1,v2,v3 [--winner 0..7|255]   (default 255 = refund every joined seat)
// `safe-calldata` is an alias of `governance-calldata`. Prints
// { action, chainId, contract, value:'0', selector, data, safeBatch? } as JSON.
//
//   node scripts/evm-relayer.mjs sync-record --record deployments/base-mainnet.json [--rpc URL]
//        Read-only: refresh owner/arbiter/treasury/validators/challengeWindow/challengeBond/
//        settleGrace from the chain after Safe governance, then atomically rewrite the record
//        (use --dry-run to print the proposed record without writing; no private key needed).
//
// Deployment is a separate CLI: `node scripts/evm-deploy.mjs --rpc URL --key 0x.. --owner 0x.. ...`
//
// Common tx options: --chain-id N (default eth_chainId), --gas-limit N, --max-fee wei,
//   --priority-fee wei, --nonce N, --dry-run, --no-wait, --timeout-ms N
//
// descriptor.json = descriptorToJson(buildRoomChainSession(...)) output:
//   { sessionIdHex, rulesHash, genesisHashHex, rewardPerEpoch, escrowRef, players[], miners[] }
// payload.json    = room-chain settlement payload (buildSettlementPayload output).
//
// Example (local anvil/ganache, chainId 31337):
//   node scripts/evm-relayer.mjs set-validators --rpc http://127.0.0.1:8545 --contract 0x.. --key 0x<owner> \
//        --validators 0x<v0>,0x<v1>,0x<v2>,0x<v3>
//   node scripts/evm-relayer.mjs mint-points --rpc .. --contract 0x.. --key 0x<owner> --to 0x<host> --amount 1000000
//   node scripts/evm-relayer.mjs open   --rpc .. --contract 0x.. --key 0x<host> \
//        --descriptor descriptor.json --player1 0x<player1> --ttl 3600
//   node scripts/evm-relayer.mjs join   --rpc .. --contract 0x.. --key 0x<player1> --sid <32hex>
//   node scripts/evm-relayer.mjs settle --rpc .. --contract 0x.. --key 0x<relayer> \
//        --descriptor descriptor.json --settlement payload.json --state-root 0x.. \
//        --validator-key 0x<k0> --validator-key 0x<k1> --validator-key 0x<k2>

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import {
  EvmRelayer,
  buildOpenParams,
  descriptorFromJson,
  normalizeAddress,
  normalizeHex,
  openValue,
  signSettlement,
  toBigInt,
} from '../src/chain/evm-relayer.js';
import { buildEvmSettlement, settlementDigest } from '../src/chain/evm-settlement.js';
import {
  encodeMintPointsCalldata,
  encodeResolveDisputeCalldata,
  encodeResolveFrozenCalldata,
  encodeSetArbiterCalldata,
  encodeSetChallengeConfigCalldata,
  encodeSetSettleGraceCalldata,
  encodeSetDisputeTimeoutCalldata,
  encodeTransferOwnershipCalldata,
  encodeAcceptOwnershipCalldata,
  encodeExpireFrozenCalldata,
  encodeExpireDisputedCalldata,
  encodeSetTreasuryCalldata,
  encodeSetValidatorsCalldata,
  encodeWithdrawCalldata,
} from '../src/chain/evm-tx.js';
import { bytesToHex } from '../src/chain/bytes.js';
import { addressFromPrivateKey } from '../src/chain/secp256k1.js';

const NETWORK_PRESETS = {
  'base-sepolia': { rpc: 'https://sepolia.base.org', chainId: 84532n },
  'base-mainnet': { rpc: 'https://mainnet.base.org', chainId: 8453n },
};

const OPTIONS = {
  network: { type: 'string' },
  rpc: { type: 'string' },
  contract: { type: 'string' },
  record: { type: 'string' },
  key: { type: 'string' },
  'key-env': { type: 'string' },
  'key-file': { type: 'string' },
  'mainnet-ack': { type: 'boolean', default: false },
  'batch-only': { type: 'boolean', default: false },
  'chain-id': { type: 'string' },
  descriptor: { type: 'string' },
  settlement: { type: 'string' },
  'state-root': { type: 'string' },
  player1: { type: 'string' },
  'seat-wallets': { type: 'string' },
  'host-address': { type: 'string' },
  deadline: { type: 'string' },
  ttl: { type: 'string' },
  'reward-budget': { type: 'string' },
  prize: { type: 'string' },
  'player-pool': { type: 'string' },
  'expected-total-fee': { type: 'string' },
  'expected-chain-total-fee': { type: 'string' },
  'stake-per-player': { type: 'string' },
  'reward-scale': { type: 'string' },
  'fee-create': { type: 'string' },
  'fee-join': { type: 'string' },
  sid: { type: 'string' },
  'evidence-hash': { type: 'string' },
  bond: { type: 'string' },
  validators: { type: 'string' },
  window: { type: 'string' },
  grace: { type: 'string' },
  'dispute-timeout': { type: 'string' },
  uphold: { type: 'string' },
  rewards: { type: 'string' },
  winner: { type: 'string' },
  treasury: { type: 'string' },
  arbiter: { type: 'string' },
  to: { type: 'string' },
  amount: { type: 'string' },
  'validator-key': { type: 'string', multiple: true },
  'validator-key-env': { type: 'string', multiple: true },
  sigs: { type: 'string' },
  'gas-limit': { type: 'string' },
  'max-fee': { type: 'string' },
  'priority-fee': { type: 'string' },
  nonce: { type: 'string' },
  'dry-run': { type: 'boolean' },
  'no-wait': { type: 'boolean' },
  'timeout-ms': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

function fail(message) {
  console.error('[evm-relayer] ' + message);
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

function requireKey(values) {
  const key = resolveKey(values);
  if (!key) fail('missing required option --key (or --key-env / --key-file)');
  return key;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (err) {
    fail(`cannot read JSON ${file}: ${err.message}`);
    return null;
  }
}

function jsonOut(value, replacer = null) {
  const text = JSON.stringify(value, (key, val) => {
    if (typeof val === 'bigint') return val.toString();
    return replacer ? replacer(key, val) : val;
  }, 2);
  console.log(text);
}

function resolveNetwork(values) {
  if (values.network === undefined) return null;
  const preset = NETWORK_PRESETS[values.network];
  if (!preset) fail(`unknown --network ${values.network} (supported: ${Object.keys(NETWORK_PRESETS).join(', ')})`);
  if (values['chain-id'] !== undefined && toBigInt(values['chain-id'], '--chain-id') !== preset.chainId) {
    fail(`--chain-id ${values['chain-id']} does not match --network ${values.network} (${preset.chainId})`);
  }
  return preset;
}

const READ_ONLY_KEY = '0x' + '00'.repeat(31) + '01';

function makeReadOnlyRelayer(values) {
  const net = resolveNetwork(values);
  const rpc = values.rpc !== undefined ? values.rpc : (net ? net.rpc : requireOpt(values, 'rpc'));
  const chainId = values['chain-id'] !== undefined ? values['chain-id'] : (net ? net.chainId : null);
  return new EvmRelayer({
    rpcUrl: rpc,
    contract: requireOpt(values, 'contract'),
    privateKey: READ_ONLY_KEY,
    chainId,
  });
}

function makeRelayer(values) {
  const net = resolveNetwork(values);
  const rpc = values.rpc !== undefined ? values.rpc : (net ? net.rpc : requireOpt(values, 'rpc'));
  const chainId = values['chain-id'] !== undefined ? values['chain-id'] : (net ? net.chainId : null);
  return new EvmRelayer({
    rpcUrl: rpc,
    contract: requireOpt(values, 'contract'),
    privateKey: requireKey(values),
    chainId,
    allowMainnet: Boolean(values['mainnet-ack']),
  });
}

function txOpts(values) {
  const o = {};
  if (values['gas-limit'] !== undefined) o.gasLimit = toBigInt(values['gas-limit'], '--gas-limit');
  if (values['max-fee'] !== undefined) o.maxFeePerGas = toBigInt(values['max-fee'], '--max-fee');
  if (values['priority-fee'] !== undefined) o.maxPriorityFeePerGas = toBigInt(values['priority-fee'], '--priority-fee');
  if (values.nonce !== undefined) o.nonce = toBigInt(values.nonce, '--nonce');
  if (values['dry-run']) o.dryRun = true;
  if (values['no-wait']) o.wait = false;
  if (values['timeout-ms'] !== undefined) o.timeoutMs = Number(values['timeout-ms']);
  return o;
}

function loadDescriptor(file) {
  if (!file) fail('missing required option --descriptor');
  return descriptorFromJson(readJson(file));
}

/** Shared settlement-tuple options for digest / sign / settle (shape accepted by buildEvmSettlement). */
function settlementArgs(values) {
  const descriptor = loadDescriptor(requireOpt(values, 'descriptor'));
  const payload = readJson(requireOpt(values, 'settlement'));
  const args = { descriptor, settlement: payload };
  if (values['state-root'] !== undefined) args.stateRoot = normalizeHex(values['state-root']);
  if (values.prize !== undefined) args.prize = toBigInt(values.prize, '--prize');
  if (values['player-pool'] !== undefined) args.playerPool = toBigInt(values['player-pool'], '--player-pool');
  if (values['expected-total-fee'] !== undefined) args.expectedTotalFee = toBigInt(values['expected-total-fee'], '--expected-total-fee');
  if (values['expected-chain-total-fee'] !== undefined) args.expectedChainTotalFee = toBigInt(values['expected-chain-total-fee'], '--expected-chain-total-fee');
  if (values['reward-scale'] !== undefined) args.rewardScale = toBigInt(values['reward-scale'], '--reward-scale');
  if (values['fee-create'] !== undefined) args.feeCreate = toBigInt(values['fee-create'], '--fee-create');
  if (values['fee-join'] !== undefined) args.feeJoin = toBigInt(values['fee-join'], '--fee-join');
  if (values['reward-budget'] !== undefined) args.rewardBudget = toBigInt(values['reward-budget'], '--reward-budget');
  return args;
}

function parseUphold(values) {
  const raw = requireOpt(values, 'uphold').trim().toLowerCase();
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  fail('--uphold must be true or false');
}

/** resolveFrozen winner: seat 0..7 or 255 (refund every joined seat); default 255. */
function parseFrozenWinner(values) {
  if (values.prize !== undefined) fail('--prize was removed from resolve-frozen in v4 (the stored playerPool is paid out)');
  if (values.winner === undefined) return 255;
  const w = Number(toBigInt(values.winner, '--winner'));
  if (!Number.isInteger(w) || !((w >= 0 && w <= 7) || w === 255)) {
    fail('--winner must be a seat 0..7 or 255 (no winner / refund every joined seat)');
  }
  return w;
}

/**
 * --seat-wallets accepts comma-separated 1..8 addresses, a JSON array string, or a path to a
 * JSON file containing an address array; fewer than 8 entries are zero-padded to 8.
 * Returns null when omitted.
 */
function parseSeatWallets(values) {
  if (values['seat-wallets'] === undefined) return null;
  const raw = values['seat-wallets'];
  let parts = null;
  if (Array.isArray(raw)) {
    parts = raw.map((s) => String(s).trim());
  } else {
    const trimmed = String(raw).trim();
    if (!trimmed) fail('--seat-wallets needs 1..8 addresses (CSV, JSON array string or JSON file array)');
    if (trimmed.startsWith('[')) {
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch (err) { fail(`--seat-wallets invalid JSON array: ${err.message}`); return null; }
      if (!Array.isArray(parsed)) fail('--seat-wallets JSON value must be an array of addresses');
      parts = parsed.map((s) => String(s).trim());
    } else if (trimmed.endsWith('.json') || fs.existsSync(path.resolve(trimmed))) {
      if (!fs.existsSync(path.resolve(trimmed)) || !fs.statSync(path.resolve(trimmed)).isFile()) {
        fail(`--seat-wallets JSON file not found: ${trimmed}`);
      }
      const parsed = readJson(trimmed);
      if (!Array.isArray(parsed)) fail('--seat-wallets JSON file must contain an array of addresses');
      parts = parsed.map((s) => String(s).trim());
    } else {
      const csvParts = trimmed.split(',').map((s) => s.trim());
      if (csvParts.some((s) => !s)) fail('--seat-wallets CSV contains an empty seat segment (refusing to shift seat positions)');
      parts = csvParts;
    }
  }
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > 8) fail('--seat-wallets needs 1..8 addresses');
  const out = parts.map((s) => {
    try {
      return normalizeAddress(s);
    } catch (err) {
      fail(`invalid --seat-wallets address '${s}': ${err.message}`);
      return s;
    }
  });
  while (out.length < 8) out.push('0x' + '00'.repeat(20));
  return out;
}

function commonSettlementContract(values) {
  const net = resolveNetwork(values);
  if (values['chain-id'] === undefined && !net) fail('missing required option --chain-id');
  const chainId = values['chain-id'] !== undefined ? toBigInt(values['chain-id'], '--chain-id') : net.chainId;
  const contract = normalizeAddress(requireOpt(values, 'contract'));
  return { chainId, contract };
}

const USAGE = `PummelSettlement EVM relayer CLI (zero-dependency, points-escrow mode — no ETH value is ever sent)

Commands:
  address        --key 0x..                                     print the sending address
  digest         --chain-id N --contract 0x.. --descriptor d.json --settlement p.json
                 --state-root 0x.. [--player-pool points] [--prize points] [--expected-total-fee N]
                 [--expected-chain-total-fee N] [--reward-scale N] [--fee-create N]
                 [--fee-join N] [--reward-budget points]        print settlement tuple + digest
  sign           ...same as digest... (--validator-key-env ENV ... | --validator-key 0x.. ...)  digest + validator signatures
  mint-points    --rpc URL --contract 0x.. --key 0x<owner> --to 0x.. --amount points [tx opts]
                                                                 owner-only demo point faucet
  points         --rpc URL --contract 0x.. --key 0x.. [--to 0x..] spendable points / credit / totalMinted
  open           --rpc URL --contract 0x.. --key 0x<host> --descriptor d.json
                 [--seat-wallets a,b,... | '["0x..",...]' | seats.json | --player1 0x..] [--host-address 0x..]
                 (--deadline unix | --ttl secs) [--reward-budget points] [--stake-per-player points]
                 [--reward-scale N] [--fee-create N] [--fee-join N] [tx opts]
  join           --rpc URL --contract 0x.. --key 0x<seat> --sid <32hex> [tx opts]
  settle         --rpc URL --contract 0x.. --key 0x.. --descriptor d.json --settlement p.json
                 --state-root 0x.. [--player-pool points] [--prize points] [--expected-total-fee N]
                 [--expected-chain-total-fee N] [--reward-scale N] [--fee-create N]
                 [--fee-join N] [--validator-key 0x.. ...] [--sigs 0x..,0x..,0x..] [tx opts]
  challenge      --rpc URL --contract 0x.. --key 0x.. --sid <32hex> --evidence-hash 0x.. [tx opts]
                 (bond is debited from the caller's points per challengeBond())
  expire         --rpc URL --contract 0x.. --key 0x.. --sid <32hex> [tx opts]
  expire-frozen  --rpc URL --contract 0x.. --key 0x.. --sid <32hex> [tx opts] (permissionless after disputeTimeout)
  expire-disputed --rpc URL --contract 0x.. --key 0x.. --sid <32hex> --descriptor d.json
                 --settlement p.json --state-root 0x.. [settlement opts] [tx opts] (permissionless after disputeTimeout;
                 executes pending certificate and returns bond to challenger)
  resolve-dispute --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex> --uphold true|false
                 --descriptor d.json --settlement p.json --state-root 0x.. [settlement opts] [tx opts]
  resolve-frozen --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex>
                 --rewards v0,v1,v2,v3 [--winner 0..7|255] [tx opts] (default 255 = refund seats)
  withdraw       --rpc URL --contract 0x.. --key 0x..           credit -> spendable points [tx opts]
  set-validators --rpc URL --contract 0x.. --key 0x.. (--validators a,b,c,d | --descriptor d.json) [tx opts]
  set-treasury   --rpc URL --contract 0x.. --key 0x<owner> --treasury 0x.. [tx opts]
  set-arbiter    --rpc URL --contract 0x.. --key 0x<owner> --arbiter 0x.. [tx opts]
  set-challenge-config --rpc URL --contract 0x.. --key 0x.. --window secs --bond points [tx opts]
  set-settle-grace     --rpc URL --contract 0x.. --key 0x.. --grace secs [tx opts]
  set-dispute-timeout  --rpc URL --contract 0x.. --key 0x<owner> --dispute-timeout secs (>= 86400) [tx opts]
  transfer-ownership   --rpc URL --contract 0x.. --key 0x<owner> --to 0x<nextOwner|0x0 cancels> [tx opts]
  accept-ownership     --rpc URL --contract 0x.. --key 0x<pendingOwner> [tx opts]
  info           --rpc URL --contract 0x..                     owner/arbiter/treasury/params/validators (read-only)
  sync-record    --record deployments/<network>.json [--rpc URL] [--dry-run]
                 read chain roles/params and atomically refresh the deployment record (no key needed;
                 --dry-run prints the proposed record without writing)
  governance-calldata <action> [--network base-mainnet|base-sepolia | --chain-id N] [--contract 0x..]
                 [--batch-only] (prints only the Safe Transaction Builder batch JSON array)
                 (alias: safe-calldata) offline: encodes owner/arbiter/treasury calldata
                 (no key, no RPC); action =
                   set-validators (--validators a,b,c,d | --descriptor d.json)
                 | set-challenge-config --window secs --bond points
                 | set-settle-grace --grace secs
                 | set-dispute-timeout --dispute-timeout secs
                 | transfer-ownership --to 0x.. | accept-ownership
                 | set-treasury --treasury 0x.. | set-arbiter --arbiter 0x..
                 | mint-points --to 0x.. --amount points
                 | withdraw
                 | resolve-dispute --sid <32hex> --uphold true|false --descriptor d.json
                   --settlement p.json --state-root 0x.. [settlement opts]
                 | resolve-frozen --sid <32hex> --rewards v0,v1,v2,v3 [--winner 0..7|255]

key input: --key 0x.. | --key-env VAR | --key-file PATH (pick one; env/file keep the key out of argv)
tx opts: --network base-sepolia (rpc+chainId 84532 preset) | --network base-mainnet (rpc+chainId 8453 preset)
         --mainnet-ack (required to broadcast on known mainnet chain ids; see docs/mainnet-readiness.md)
         --chain-id N  --gas-limit N  --max-fee wei  --priority-fee wei  --nonce N
         --dry-run  --no-wait  --timeout-ms N
`;

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true });
  } catch (err) {
    fail(err.message);
  }
  const { values, positionals } = parsed;
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }

  switch (command) {
    case 'address': {
      const key = requireKey(values);
      const out = { address: addressFromPrivateKey(key) };
      if ((values.rpc || values.network) && values.contract) {
        const relayer = makeRelayer(values);
        const chainId = await relayer.resolveChainId();
        out.contract = relayer.contract;
        out.chainId = chainId.toString();
        out.credit = (await relayer.getCredit(relayer.address)).toString();
        out.points = (await relayer.getPoints(relayer.address)).toString();
      }
      jsonOut(out);
      return;
    }

    case 'governance-calldata':
    case 'safe-calldata': {
      const action = positionals[1];
      if (!action) {
        fail('usage: governance-calldata <set-validators|set-challenge-config|set-settle-grace|set-dispute-timeout|transfer-ownership|accept-ownership|set-treasury|set-arbiter|mint-points|withdraw|resolve-dispute|resolve-frozen> [options]');
      }
      let data;
      let summary;
      switch (action) {
        case 'set-validators': {
          let validators;
          if (values.validators !== undefined) {
            validators = values.validators.split(',').map((s) => s.trim()).filter(Boolean).map(normalizeAddress);
          } else if (values.descriptor !== undefined) {
            const d = loadDescriptor(values.descriptor);
            const sorted = [...d.miners].sort((a, b) => a.id - b.id);
            validators = sorted.map((m) => m.settleAddress);
            if (sorted.length !== 4 || validators.some((v) => !v)) fail('descriptor needs 4 miners with settleAddress');
            validators = validators.map(normalizeAddress);
          } else {
            fail('missing required option --validators (or --descriptor)');
          }
          if (validators.length !== 4) fail('--validators needs 4 comma-separated addresses');
          data = encodeSetValidatorsCalldata(validators);
          summary = { validators };
          break;
        }
        case 'set-challenge-config': {
          const window = toBigInt(requireOpt(values, 'window'), '--window');
          const bond = toBigInt(requireOpt(values, 'bond'), '--bond');
          data = encodeSetChallengeConfigCalldata(window, bond);
          summary = { window: window.toString(), bond: bond.toString() };
          break;
        }
        case 'set-settle-grace': {
          const grace = toBigInt(requireOpt(values, 'grace'), '--grace');
          data = encodeSetSettleGraceCalldata(grace);
          summary = { grace: grace.toString() };
          break;
        }
        case 'set-dispute-timeout': {
          const timeout = toBigInt(requireOpt(values, 'dispute-timeout'), '--dispute-timeout');
          data = encodeSetDisputeTimeoutCalldata(timeout);
          summary = { disputeTimeout: timeout.toString() };
          break;
        }
        case 'transfer-ownership': {
          const next = normalizeAddress(requireOpt(values, 'to'));
          data = encodeTransferOwnershipCalldata(next);
          summary = { next };
          break;
        }
        case 'accept-ownership': {
          data = encodeAcceptOwnershipCalldata();
          summary = {};
          break;
        }
        case 'set-treasury': {
          const treasury = normalizeAddress(requireOpt(values, 'treasury'));
          data = encodeSetTreasuryCalldata(treasury);
          summary = { treasury };
          break;
        }
        case 'set-arbiter': {
          const arbiter = normalizeAddress(requireOpt(values, 'arbiter'));
          data = encodeSetArbiterCalldata(arbiter);
          summary = { arbiter };
          break;
        }
        case 'mint-points': {
          const to = normalizeAddress(requireOpt(values, 'to'));
          const amount = toBigInt(requireOpt(values, 'amount'), '--amount');
          data = encodeMintPointsCalldata(to, amount);
          summary = { to, amount: amount.toString() };
          break;
        }
        case 'withdraw': {
          data = encodeWithdrawCalldata();
          summary = {};
          break;
        }
        case 'resolve-dispute': {
          const sid = requireOpt(values, 'sid');
          const uphold = parseUphold(values);
          const settlement = buildEvmSettlement(settlementArgs(values));
          data = encodeResolveDisputeCalldata({ sid, uphold, settlement });
          summary = { sid, uphold, settlement };
          break;
        }
        case 'resolve-frozen': {
          const sid = requireOpt(values, 'sid');
          const rewards = requireOpt(values, 'rewards').split(',').map((s) => s.trim()).filter(Boolean);
          if (rewards.length !== 4) fail('--rewards needs 4 comma-separated uint128 values');
          const normalizedRewards = rewards.map((r) => toBigInt(r, '--rewards'));
          const winner = parseFrozenWinner(values);
          data = encodeResolveFrozenCalldata({ sid, rewards: normalizedRewards, winner });
          summary = { sid, rewards: normalizedRewards.map(String), winner };
          break;
        }
        default:
          fail(`unknown governance-calldata action ${action} (supported: set-validators, set-challenge-config, set-settle-grace, set-dispute-timeout, transfer-ownership, accept-ownership, set-treasury, set-arbiter, mint-points, withdraw, resolve-dispute, resolve-frozen)`);
      }
      const net = resolveNetwork(values);
      let chainId = null;
      if (values['chain-id'] !== undefined) chainId = toBigInt(values['chain-id'], '--chain-id');
      else if (net) chainId = net.chainId;
      const contract = values.contract !== undefined ? normalizeAddress(values.contract) : null;
      const dataHex = '0x' + bytesToHex(data);
      const out = {
        action,
        ...summary,
        chainId: chainId === null ? null : chainId.toString(),
        contract,
        value: '0',
        selector: dataHex.slice(0, 10),
        data: dataHex,
      };
      if (contract) out.safeBatch = [{ to: contract, value: '0', data: dataHex }];
      if (values['batch-only']) {
        if (!contract) fail('--batch-only requires --contract');
        jsonOut(out.safeBatch);
        return;
      }
      jsonOut(out);
      return;
    }

    case 'digest': {
      const { chainId, contract } = commonSettlementContract(values);
      const args = settlementArgs(values);
      const settlement = buildEvmSettlement(args);
      const digest = settlementDigest({ chainId, contract, settlement });
      jsonOut({ chainId: chainId.toString(), contract, digest: '0x' + bytesToHex(digest), digestHex: bytesToHex(digest), settlement });
      return;
    }

    case 'sign': {
      const { chainId, contract } = commonSettlementContract(values);
      const inlineKeys = values['validator-key'] || [];
      const keyEnvs = values['validator-key-env'] || [];
      if (inlineKeys.length > 0 && keyEnvs.length > 0) fail('use only one of --validator-key / --validator-key-env (not both)');
      const validatorKeys = [...inlineKeys];
      for (const name of keyEnvs) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`invalid --validator-key-env variable name '${name}'`);
        const raw = process.env[name];
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        if (!trimmed) fail(`--validator-key-env ${name} is unset or blank`);
        validatorKeys.push(trimmed);
      }
      if (validatorKeys.length === 0) fail('missing required option --validator-key (or --validator-key-env)');
      const args = settlementArgs(values);
      const settlement = buildEvmSettlement(args);
      const signed = signSettlement({ chainId, contract, settlement, validatorKeys });
      jsonOut({ chainId: chainId.toString(), contract, settlement, ...signed });
      return;
    }

    case 'open': {
      if (values.prize !== undefined) fail('--prize was removed from open in v4; use --stake-per-player');
      const descriptor = loadDescriptor(requireOpt(values, 'descriptor'));
      const relayer = makeRelayer(values);
      const seatWallets = parseSeatWallets(values);
      const hostAddress = values['host-address'] !== undefined ? normalizeAddress(values['host-address']) : relayer.address;
      const openParams = buildOpenParams({
        descriptor,
        ...(seatWallets !== null ? { seatWallets } : { hostAddress, player1: values.player1 ?? null }),
        deadline: values.deadline ?? null,
        ttlSecs: values.ttl ?? 0,
        rewardBudget: values['reward-budget'] ?? null,
        stakePerPlayer: values['stake-per-player'] ?? '0',
        ...(values['fee-create'] !== undefined ? { feeCreate: toBigInt(values['fee-create'], '--fee-create') } : {}),
        ...(values['fee-join'] !== undefined ? { feeJoin: toBigInt(values['fee-join'], '--fee-join') } : {}),
        rewardScale: values['reward-scale'] ?? 1n,
      });
      const tx = await relayer.openSession(openParams, txOpts(values));
      jsonOut({ params: openParams, pointsRequired: openValue(openParams), tx });
      return;
    }

    case 'mint-points': {
      const relayer = makeRelayer(values);
      const to = normalizeAddress(requireOpt(values, 'to'));
      const amount = toBigInt(requireOpt(values, 'amount'), '--amount');
      const tx = await relayer.mintPoints(to, amount, txOpts(values));
      jsonOut({ to, amount, tx });
      return;
    }

    case 'points': {
      const relayer = makeRelayer(values);
      const who = values.to !== undefined ? normalizeAddress(values.to) : relayer.address;
      jsonOut({
        address: who,
        points: (await relayer.getPoints(who)).toString(),
        credit: (await relayer.getCredit(who)).toString(),
        totalMinted: (await relayer.getTotalMinted()).toString(),
      });
      return;
    }

    case 'join': {
      const relayer = makeRelayer(values);
      const sid = requireOpt(values, 'sid');
      const tx = await relayer.joinSession({ sid }, txOpts(values));
      jsonOut({ sid, tx });
      return;
    }

    case 'settle': {
      if (values['validator-key-env'] && values['validator-key-env'].length) {
        fail('settle does not support --validator-key-env; sign offline with evm-relayer.mjs sign --validator-key-env and pass --sigs');
      }
      const relayer = makeRelayer(values);
      const build = settlementArgs(values);
      const payload = build.settlement;
      const validatorKeys = values['validator-key'] && values['validator-key'].length ? values['validator-key'] : null;
      let sigs = null;
      if (values.sigs !== undefined) {
        sigs = values.sigs.split(',').map((s) => s.trim()).filter(Boolean).map((s) => normalizeHex(s));
        if (sigs.length === 0) fail('--sigs is empty');
      }
      if (!validatorKeys && !sigs) fail('settle needs --validator-key and/or --sigs');
      const result = await relayer.settleFromPayload({ ...build, payload, validatorKeys, sigs, ...txOpts(values) });
      jsonOut(result);
      return;
    }

    case 'challenge': {
      const relayer = makeRelayer(values);
      const tx = await relayer.challengeSession({
        sid: requireOpt(values, 'sid'),
        evidenceHash: normalizeHex(requireOpt(values, 'evidence-hash')),
      }, txOpts(values));
      jsonOut(tx);
      return;
    }

    case 'expire': {
      const relayer = makeRelayer(values);
      const tx = await relayer.expireSession({ sid: requireOpt(values, 'sid') }, txOpts(values));
      jsonOut(tx);
      return;
    }

    case 'expire-frozen': {
      const relayer = makeRelayer(values);
      const tx = await relayer.expireFrozenSession({ sid: requireOpt(values, 'sid') }, txOpts(values));
      jsonOut(tx);
      return;
    }

    case 'expire-disputed': {
      const relayer = makeRelayer(values);
      const sid = requireOpt(values, 'sid');
      const settlement = buildEvmSettlement(settlementArgs(values));
      const tx = await relayer.expireDisputedSession({ sid, settlement }, txOpts(values));
      jsonOut({ sid, settlement, tx });
      return;
    }

    case 'resolve-dispute': {
      const relayer = makeRelayer(values);
      // The tuple must reproduce the pendingDigest → use the same descriptor/payload/scale/prize as settle.
      const uphold = parseUphold(values);
      const settlement = buildEvmSettlement(settlementArgs(values));
      const sid = requireOpt(values, 'sid');
      const tx = await relayer.resolveDisputeSession({ sid, uphold, settlement }, txOpts(values));
      jsonOut({ sid, uphold, settlement, tx });
      return;
    }

    case 'resolve-frozen': {
      const relayer = makeRelayer(values);
      const rewards = requireOpt(values, 'rewards').split(',').map((s) => s.trim()).filter(Boolean);
      if (rewards.length !== 4) fail('--rewards needs 4 comma-separated uint128 values');
      const sid = requireOpt(values, 'sid');
      const winner = parseFrozenWinner(values);
      const tx = await relayer.resolveFrozenSession({ sid, rewards, winner }, txOpts(values));
      jsonOut({ sid, rewards: rewards.map((r) => toBigInt(r, '--rewards').toString()), winner, tx });
      return;
    }

    case 'withdraw': {
      const relayer = makeRelayer(values);
      const tx = await relayer.withdraw(txOpts(values));
      jsonOut(tx);
      return;
    }

    case 'set-validators': {
      const relayer = makeRelayer(values);
      let validators;
      if (values.validators !== undefined) {
        validators = values.validators.split(',').map((s) => s.trim()).filter(Boolean);
      } else if (values.descriptor !== undefined) {
        // Consume descriptor.miners[i].settleAddress (sorted by miner id = payout slot order).
        const d = loadDescriptor(values.descriptor);
        const sorted = [...d.miners].sort((a, b) => a.id - b.id);
        validators = sorted.map((m) => m.settleAddress);
        if (sorted.length !== 4 || validators.some((v) => !v)) {
          fail('descriptor needs 4 miners with settleAddress');
        }
      } else {
        fail('missing required option --validators (or --descriptor)');
      }
      if (validators.length !== 4) fail('--validators needs 4 comma-separated addresses');
      const tx = await relayer.setValidators(validators, txOpts(values));
      jsonOut({ validators, tx });
      return;
    }

    case 'set-challenge-config': {
      const relayer = makeRelayer(values);
      const tx = await relayer.setChallengeConfig({
        window: toBigInt(requireOpt(values, 'window'), '--window'),
        bond: toBigInt(requireOpt(values, 'bond'), '--bond'),
      }, txOpts(values));
      jsonOut(tx);
      return;
    }

    case 'set-settle-grace': {
      const relayer = makeRelayer(values);
      const tx = await relayer.setSettleGrace({ grace: toBigInt(requireOpt(values, 'grace'), '--grace') }, txOpts(values));
      jsonOut(tx);
      return;
    }

    case 'set-dispute-timeout': {
      const relayer = makeRelayer(values);
      const tx = await relayer.setDisputeTimeout({ timeout: toBigInt(requireOpt(values, 'dispute-timeout'), '--dispute-timeout') }, txOpts(values));
      jsonOut(tx);
      return;
    }

    case 'transfer-ownership': {
      const relayer = makeRelayer(values);
      const next = normalizeAddress(requireOpt(values, 'to'));
      const tx = await relayer.transferOwnership(next, txOpts(values));
      jsonOut({ next, tx });
      return;
    }

    case 'accept-ownership': {
      const relayer = makeRelayer(values);
      const tx = await relayer.acceptOwnership(txOpts(values));
      jsonOut(tx);
      return;
    }

    case 'set-treasury': {
      const relayer = makeRelayer(values);
      const treasury = normalizeAddress(requireOpt(values, 'treasury'));
      const tx = await relayer.setTreasury(treasury, txOpts(values));
      jsonOut({ treasury, tx });
      return;
    }

    case 'set-arbiter': {
      const relayer = makeRelayer(values);
      const arbiter = normalizeAddress(requireOpt(values, 'arbiter'));
      const tx = await relayer.setArbiter(arbiter, txOpts(values));
      jsonOut({ arbiter, tx });
      return;
    }

    case 'info': {
      const relayer = makeReadOnlyRelayer(values);
      const chainId = await relayer.resolveChainId();
      const valEpoch = await relayer.getValEpoch();
      const validators = [];
      for (let i = 0; i < 4; i += 1) validators.push(await relayer.getValidator(valEpoch, i));
      jsonOut({
        contract: relayer.contract,
        chainId: chainId.toString(),
        owner: await relayer.getOwner(),
        pendingOwner: await relayer.getPendingOwner(),
        arbiter: await relayer.getArbiter(),
        treasury: await relayer.getTreasury(),
        challengeWindow: await relayer.getChallengeWindow(),
        challengeBond: (await relayer.getChallengeBond()).toString(),
        settleGrace: await relayer.getSettleGrace(),
        disputeTimeout: await relayer.getDisputeTimeout(),
        valEpoch,
        validators,
      });
      return;
    }

    case 'sync-record': {
      const recordPath = requireOpt(values, 'record');
      let record;
      try {
        record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      } catch (err) {
        fail(`cannot read record ${recordPath}: ${err.message}`);
      }
      if (!record || typeof record !== 'object' || Array.isArray(record)) fail('record must be a JSON object');
      if (!record.contract || /^0x0+$/i.test(record.contract)) fail('record.contract is missing or zero');
      const contract = normalizeAddress(record.contract);
      if (values.contract !== undefined && normalizeAddress(values.contract) !== contract) {
        fail(`--contract ${values.contract} does not match record.contract ${record.contract}`);
      }
      const net = resolveNetwork(values)
        || (record.network && NETWORK_PRESETS[record.network] ? NETWORK_PRESETS[record.network] : null);
      const rpc = values.rpc !== undefined ? values.rpc : (net ? net.rpc : null);
      if (!rpc) fail('missing --rpc (record.network has no RPC preset)');
      const chainId = values['chain-id'] !== undefined
        ? values['chain-id']
        : (record.chainId !== undefined ? record.chainId : (net ? net.chainId : null));
      if (chainId === null || chainId === undefined || chainId === '') fail('missing chainId in record/--chain-id/--network');
      const relayer = new EvmRelayer({ rpcUrl: rpc, contract, privateKey: READ_ONLY_KEY, chainId });
      const actualChainId = await relayer.resolveChainId();
      if (record.chainId !== undefined && String(record.chainId) !== actualChainId.toString()) {
        fail(`record.chainId ${record.chainId} does not match RPC chainId ${actualChainId.toString()}`);
      }
      const valEpoch = await relayer.getValEpoch();
      const validators = [];
      for (let i = 0; i < 4; i += 1) validators.push(await relayer.getValidator(valEpoch, i));
      const onchain = {
        owner: await relayer.getOwner(),
        arbiter: await relayer.getArbiter(),
        treasury: await relayer.getTreasury(),
        validators,
        challengeWindow: String(await relayer.getChallengeWindow()),
        challengeBond: (await relayer.getChallengeBond()).toString(),
        settleGrace: String(await relayer.getSettleGrace()),
      };
      const changes = {};
      for (const [key, value] of Object.entries(onchain)) {
        if (JSON.stringify(record[key]) !== JSON.stringify(value)) changes[key] = { from: record[key] ?? null, to: value };
      }
      const updatedAt = new Date().toISOString();
      const next = { ...record, ...onchain, updatedAt };
      if (values['dry-run']) {
        jsonOut({ path: recordPath, dryRun: true, changed: Object.keys(changes).length > 0, changes, onchain, proposed: next });
        return;
      }
      const tmp = `${recordPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
      fs.renameSync(tmp, recordPath);
      jsonOut({ path: recordPath, dryRun: false, changed: Object.keys(changes).length > 0, changes, onchain, updatedAt });
      return;
    }

    default:
      fail(`unknown command '${command}'\n\n${USAGE}`);
  }
}

main().catch((err) => {
  const detail = {
    error: err && err.message ? err.message : String(err),
    code: err && err.code !== undefined ? err.code : undefined,
    data: err && err.data !== undefined ? err.data : undefined,
    hash: err && err.hash !== undefined ? err.hash : undefined,
  };
  console.error('[evm-relayer] ' + JSON.stringify(detail, null, 2));
  process.exit(1);
});