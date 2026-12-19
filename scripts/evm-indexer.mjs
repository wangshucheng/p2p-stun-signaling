#!/usr/bin/env node
// Event indexer + reconciliation CLI for PummelSettlement (docs/evm-l2-settlement.md §13.7).
//
// Replays contract logs into the projection implemented by src/chain/evm-indexer.js, prints
// a JSON summary, optionally writes the full snapshot to --out, and optionally reconciles the
// projection against the contract's live view functions (getEscrow / getPoints /
// getTotalMinted) with read-only eth_call (no signing key needed).
//
// Usage:
//   node scripts/evm-indexer.mjs --rpc URL --contract 0x.. [--from-block 0]
//        [--to-block latest|N] [--chunk-size 2000] [--out snapshot.json] [--reconcile] [--full]

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { JsonRpcClient } from '../src/chain/evm-relayer.js';
import { EvmEventIndexer, createReadonlyViews } from '../src/chain/evm-indexer.js';

const USAGE = `usage: evm-indexer.mjs --rpc URL --contract 0x.. [--from-block 0]
       [--to-block latest|N] [--chunk-size 2000] [--out snapshot.json] [--reconcile] [--full]`;

function fail(message) {
  console.error(`[evm-indexer] ${message}\n\n${USAGE}`);
  process.exit(1);
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        rpc: { type: 'string' },
        contract: { type: 'string' },
        'from-block': { type: 'string' },
        'to-block': { type: 'string' },
        'chunk-size': { type: 'string' },
        out: { type: 'string' },
        reconcile: { type: 'boolean', default: false },
        full: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      allowPositionals: false,
    }));
  } catch (err) {
    fail(err.message);
  }
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!values.rpc) fail('missing required option --rpc');
  if (!values.contract) fail('missing required option --contract');

  const client = new JsonRpcClient(values.rpc);
  const indexer = new EvmEventIndexer({
    client,
    contract: values.contract,
    fromBlock: values['from-block'] !== undefined ? Number(values['from-block']) : 0,
    chunkSize: values['chunk-size'] !== undefined ? Number(values['chunk-size']) : 2000,
  });

  let head = null;
  if (values['to-block'] === undefined || values['to-block'] === 'latest') {
    head = await indexer.syncToLatest();
  } else {
    const to = Number(values['to-block']);
    if (!Number.isFinite(to) || to < 0) fail('--to-block must be a non-negative integer or "latest"');
    head = to;
    await indexer.sync(to);
  }

  const snapshot = indexer.snapshot();
  if (values.out) {
    fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    fs.writeFileSync(values.out, `${JSON.stringify(snapshot, null, 2)}\n`);
  }

  let reconcile = null;
  if (values.reconcile) {
    reconcile = await indexer.reconcile(createReadonlyViews(client, values.contract));
  }

  const summary = {
    contract: indexer.contract,
    scannedTo: head,
    sessions: snapshot.sessions.length,
    settlements: snapshot.settlements.length,
    refunds: snapshot.refunds.length,
    withdrawals: snapshot.withdrawals.length,
    mintedAddresses: Object.keys(snapshot.minted).length,
    unknownLogs: snapshot.unknownLogs,
    out: values.out || null,
    reconcile,
  };
  if (values.full) console.log(JSON.stringify(snapshot, null, 2));
  else console.log(JSON.stringify(summary, null, 2));
  if (reconcile && !reconcile.ok) process.exitCode = 2;
}

main().catch((err) => {
  console.error(`[evm-indexer] ${err && err.message ? err.message : String(err)}`);
  process.exit(1);
});