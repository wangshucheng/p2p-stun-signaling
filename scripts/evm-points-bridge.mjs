#!/usr/bin/env node
// Ledger → on-chain points bridge CLI (docs/evm-l2-settlement.md §13.7).
//
// Plans (and with `apply`, executes) a 1:1 mint of off-chain ledger balances into
// PummelSettlement's on-chain `points` using the owner's `mintPoints`. The plan is computed
// from the on-chain PointsMinted history (replayed with EvmEventIndexer), so re-running after
// an interrupted apply never double-mints. Negative deltas (chain ahead of ledger) cannot be
// burned — the contract has no burn entry point — and are reported for manual follow-up.
//
// Usage:
//   node scripts/evm-points-bridge.mjs plan --ledger-wal ledgers/ledger.wal.jsonl --mapping accounts.json \
//        [--rpc URL --contract 0x.. [--from-block 0] [--to-block latest]] [--out plan.json]
//   node scripts/evm-points-bridge.mjs apply --rpc URL --contract 0x.. --key 0x<owner> \
//        --ledger-wal ledgers/ledger.wal.jsonl --mapping accounts.json \
//        [--from-block 0] [--dry-run] [--out plan.json]
//   --key-env VAR | --key-file PATH may replace --key. On a known mainnet chain id (e.g. Base
//   8453) apply refuses to broadcast unless --mainnet-ack is also given (docs/mainnet-readiness.md).
//   If the contract owner is a Safe multisig, use `evm-relayer.mjs governance-calldata mint-points`
//   per allocation instead of apply (the CLI cannot sign as a multisig).
//
// mapping JSON: { "<64-hex Ed25519 pubkey>": "0x<evm address>", ... }

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { EvmRelayer, JsonRpcClient } from '../src/chain/evm-relayer.js';
import { EvmEventIndexer } from '../src/chain/evm-indexer.js';
import { computeBridgePlan, ledgerBalances } from '../src/chain/evm-points-bridge.js';
import { LedgerService } from '../src/chain/ledger.js';

const USAGE = `usage:
  evm-points-bridge.mjs plan  --ledger-wal FILE --mapping FILE [--rpc URL --contract 0x..] [--from-block 0] [--to-block latest] [--out plan.json]
  evm-points-bridge.mjs apply --rpc URL --contract 0x.. (--key 0x<owner> | --key-env VAR | --key-file PATH) --ledger-wal FILE --mapping FILE [--from-block 0] [--dry-run] [--out plan.json] [--mainnet-ack]`;

function fail(message) {
  console.error(`[evm-points-bridge] ${message}\n\n${USAGE}`);
  process.exit(1);
}

/** Resolve the signing key from --key, --key-env or --key-file (at most one). */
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

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`cannot read JSON ${file}: ${err.message}`);
  }
}

async function computeOnchainMinted({ rpc, contract, fromBlock = 0, toBlock = 'latest' }) {
  if (!rpc || !contract) return new Map();
  const client = new JsonRpcClient(rpc);
  const indexer = new EvmEventIndexer({ client, contract, fromBlock });
  if (toBlock === 'latest' || toBlock === undefined) await indexer.syncToLatest();
  else await indexer.sync(Number(toBlock));
  return indexer.minted;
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
        'ledger-wal': { type: 'string' },
        mapping: { type: 'string' },
        'from-block': { type: 'string' },
        'to-block': { type: 'string' },
        out: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
  } catch (err) {
    fail(err.message);
  }
  const { values, positionals } = parsed;
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    if (!command && !values.help) process.exit(1);
    return;
  }
  if (command !== 'plan' && command !== 'apply') fail(`unknown command '${command}'`);
  if (!values['ledger-wal']) fail('missing required option --ledger-wal');
  if (!values.mapping) fail('missing required option --mapping');
  if (command === 'apply') {
    if (!values.rpc) fail('missing required option --rpc');
    if (!values.contract) fail('missing required option --contract');
    if (!resolveKey(values)) fail('missing required option --key (or --key-env / --key-file)');
  }

  const ledger = new LedgerService({ walPath: values['ledger-wal'] });
  const accounts = ledgerBalances(ledger);
  const mapping = readJson(values.mapping);
  const fromBlock = values['from-block'] !== undefined ? Number(values['from-block']) : 0;
  const toBlock = values['to-block'] !== undefined ? values['to-block'] : 'latest';
  const minted = await computeOnchainMinted({ rpc: values.rpc, contract: values.contract, fromBlock, toBlock });

  const plan = computeBridgePlan({ accounts, mapping, minted });

  if (values.out) {
    fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    fs.writeFileSync(values.out, `${JSON.stringify(plan, null, 2)}\n`);
  }

  if (command === 'plan') {
    console.log(JSON.stringify(plan, null, 2));
    if (plan.unmapped.length > 0 || plan.surplus.length > 0) process.exitCode = 2;
    return;
  }

  const relayer = new EvmRelayer({
    client: new JsonRpcClient(values.rpc),
    contract: values.contract,
    privateKey: resolveKey(values),
    allowMainnet: Boolean(values['mainnet-ack']),
  });
  const owner = await relayer.getOwner();
  if (owner.toLowerCase() !== relayer.address.toLowerCase()) {
    fail(`--key ${relayer.address} is not the contract owner ${owner}; mintPoints would revert`);
  }
  const results = [];
  for (const alloc of plan.allocations) {
    const tx = await relayer.mintPoints(alloc.address, alloc.mint, values['dry-run'] ? { dryRun: true } : {});
    results.push({ address: alloc.address, amount: alloc.mint, txHash: tx.hash || null, dryRun: values['dry-run'] });
    if (!values['dry-run']) console.error(`minted ${alloc.mint} points -> ${alloc.address} (tx ${tx.hash})`);
  }
  console.log(JSON.stringify({
    applied: values['dry-run'] ? 0 : results.length,
    dryRun: values['dry-run'],
    results,
    unmapped: plan.unmapped,
    surplus: plan.surplus,
    totals: plan.totals,
  }, null, 2));
}

main().catch((err) => {
  console.error(`[evm-points-bridge] ${err && err.message ? err.message : String(err)}`);
  process.exit(1);
});