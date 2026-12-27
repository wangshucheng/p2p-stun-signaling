#!/usr/bin/env node
// Unattended relayer daemon for PummelSettlement (docs/evm-l2-settlement.md §13.7).
//
// Watches a spool directory of job files (`*.json`, see src/chain/evm-settlement-queue.js),
// submits them through EvmRelayer, tracks receipt confirmation depth in a durable state file,
// and prints one JSON summary line per pass. Runs until killed unless --once is given.
//
// Usage:
//   node scripts/evm-relayer-daemon.mjs --rpc URL --contract 0x.. --key 0x<relayer> \
//        --spool DIR [--state FILE] [--validator-key 0x<k> ...] \
//        [--confirmations 2] [--max-attempts 3] [--interval-ms 5000] [--chain-id N] \
//        [--once]
//   --key-env VAR | --key-file PATH may replace --key (keeps the gas key out of argv).
//   Mainnet chains (e.g. Base mainnet 8453) require --mainnet-ack and REFUSE --validator-key
//   outright: validators sign off-chain and jobs carry pre-collected `sigs` (daemon holds only
//   a gas key). On non-mainnet chains --validator-key is dev-only and also requires explicit
//   --allow-validator-keys. Both checks run before reading any spool job.
//
// Job file:
//   settle:         { "id": "…", "type": "settle", "sid": "<32hex>", "settlement": { … }, "sigs": ["0x…", …] }
//   challenge:      { "id": "…", "type": "challenge", "sid": "<32hex>", "evidenceHash": "0x<64hex>" }
//   expire:         { "id": "…", "type": "expire", "sid": "<32hex>" }
//   expire-frozen:  { "id": "…", "type": "expire-frozen", "sid": "<32hex>" }
//   expire-disputed:{ "id": "…", "type": "expire-disputed", "sid": "<32hex>", "settlement": { … } }
//
// State file (default: <spool>/../relayer-queue-state.json) is the authoritative record of
// txHash / blockNumber / status per job id; keep it on persistent storage.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { EvmRelayer, JsonRpcClient, toBigInt } from '../src/chain/evm-relayer.js';
import { isMainnetChainId } from '../src/chain/evm-mainnet-gate.js';
import { EvmSettlementQueue } from '../src/chain/evm-settlement-queue.js';

const USAGE = `usage: evm-relayer-daemon.mjs --rpc URL --contract 0x.. --key 0x.. --spool DIR
       [--key-env VAR | --key-file PATH] [--state FILE] [--validator-key 0x.. ...]
       [--confirmations 2] [--max-attempts 3] [--interval-ms 5000] [--chain-id N]
       [--mainnet-ack] [--allow-validator-keys] [--once]`;

function fail(message) {
  console.error(`[evm-relayer-daemon] ${message}\n\n${USAGE}`);
  process.exit(1);
}

function requireOpt(values, name) {
  const v = values[name];
  if (v === undefined || v === null || v === '') fail(`missing required option --${name}`);
  return v;
}

/** Resolve the signing key from --key, --key-env or --key-file (at most one). */
function requireKey(values) {
  const sources = [];
  if (values.key !== undefined) sources.push('--key');
  if (values['key-env'] !== undefined) sources.push('--key-env');
  if (values['key-file'] !== undefined) sources.push('--key-file');
  if (sources.length > 1) fail(`use only one of --key / --key-env / --key-file (got ${sources.join(', ')})`);
  if (sources.length === 0) fail('missing required option --key (or --key-env / --key-file)');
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

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        rpc: { type: 'string' },
        contract: { type: 'string' },
        key: { type: 'string' },
        'key-env': { type: 'string' },
        'key-file': { type: 'string' },
        'mainnet-ack': { type: 'boolean', default: false },
        spool: { type: 'string' },
        state: { type: 'string' },
        'validator-key': { type: 'string', multiple: true, default: [] },
        'allow-validator-keys': { type: 'boolean', default: false },
        confirmations: { type: 'string' },
        'max-attempts': { type: 'string' },
        'interval-ms': { type: 'string' },
        'chain-id': { type: 'string' },
        once: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      allowPositionals: false,
    });
    if (parsed.values.help) {
      console.log(USAGE);
      return;
    }
    const { values } = parsed;
    const rpc = requireOpt(values, 'rpc');
    const contract = requireOpt(values, 'contract');
    const key = requireKey(values);
    const spoolDir = path.resolve(requireOpt(values, 'spool'));
    const statePath = values.state ? path.resolve(values.state) : path.join(path.dirname(spoolDir), 'relayer-queue-state.json');
    const confirmations = values.confirmations !== undefined ? Number(toBigInt(values.confirmations, '--confirmations')) : 2;
    const maxAttempts = values['max-attempts'] !== undefined ? Number(toBigInt(values['max-attempts'], '--max-attempts')) : 3;
    const intervalMs = values['interval-ms'] !== undefined ? Number(toBigInt(values['interval-ms'], '--interval-ms')) : 5000;
    const chainId = values['chain-id'] !== undefined ? toBigInt(values['chain-id'], '--chain-id') : null;

    const client = new JsonRpcClient(rpc);
    const mainnetAck = Boolean(values['mainnet-ack']);
    const probe = new EvmRelayer({ client, contract, privateKey: key, chainId });
    const resolvedChainId = await probe.resolveChainId();
    if (isMainnetChainId(resolvedChainId) && !mainnetAck) {
      fail(`refusing to run on mainnet chainId ${resolvedChainId} without --mainnet-ack (see docs/mainnet-readiness.md)`);
    }
    const validatorKeys = values['validator-key'] || [];
    const allowValidatorKeys = Boolean(values['allow-validator-keys']);
    if (isMainnetChainId(resolvedChainId) && validatorKeys.length > 0) {
      fail(`refusing to run daemon with --validator-key on mainnet chainId ${resolvedChainId}: collect validator signatures off-chain and put pre-collected sigs in spool jobs (daemon holds only a gas key)`);
    }
    if (validatorKeys.length > 0 && !allowValidatorKeys) {
      fail('refusing to run daemon with --validator-key without explicit --allow-validator-keys (dev-only; prefer pre-collected sigs in spool jobs)');
    }
    if (validatorKeys.length > 0) {
      console.error(`[evm-relayer-daemon] WARNING: running with ${validatorKeys.length} validator private key(s) in process (--allow-validator-keys dev-only mode); prefer pre-collected sigs in spool jobs`);
    }
    const relayer = new EvmRelayer({ client, contract, privateKey: key, chainId: resolvedChainId, allowMainnet: mainnetAck });
    const queue = new EvmSettlementQueue({
      relayer,
      spoolDir,
      statePath,
      validatorKeys,
      confirmations,
      maxAttempts,
    });

    for (;;) {
      try {
        const summary = await queue.processOnce();
        console.log(JSON.stringify({ ts: new Date().toISOString(), spoolDir, statePath, validatorKeyCount: validatorKeys.length, ...summary }));
      } catch (err) {
        console.error(`[evm-relayer-daemon] pass failed: ${err && err.message ? err.message : String(err)}`);
        if (values.once) process.exit(1);
      }
      if (values.once) return;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  } catch (err) {
    console.error(`[evm-relayer-daemon] ${err && err.message ? err.message : String(err)}\n\n${USAGE}`);
    process.exit(1);
  }
}

main();