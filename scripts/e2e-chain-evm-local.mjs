#!/usr/bin/env node
// One-command local EVM E2E (points-escrow mode):
//   anvil (Foundry) → fund deterministic test keys (gas only) → deploy PummelSettlement with
//   the zero-dependency EvmRelayer → run scripts/e2e-chain-duel.mjs --evm (the stage mints
//   demo points from the owner faucet before open/join) → run scripts/lib/e2e-evm-multiseat.mjs
//   (v4 non-zero stakePerPlayer multi-seat human win / bot-seat refund / draw winner=255 /
//   audit-freeze + resolveFrozen payout conservation).
//
// Requires `anvil` on PATH (or ANVIL_PATH / %TEMP%\foundry-bin / ~/.foundry/bin).
// No npm dependencies. Used by CI after installing Foundry and locally as:
//   npm run e2e:chain:evm:local
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { startLocalEvm, rpcCall, sendUnlocked } from './lib/local-evm.mjs';
import { runEvmMultiSeatV4 } from './lib/e2e-evm-multiseat.mjs';
import { EvmRelayer } from '../src/chain/evm-relayer.js';
import { addressFromPrivateKey } from '../src/chain/secp256k1.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/PummelSettlement.artifact.json'), 'utf8'));
const keyOf = (b) => '0x' + b.repeat(32);
const KEYS = {
  owner: keyOf('11'),
  host: keyOf('22'),
  player1: keyOf('33'),
  relayer: keyOf('44'),
  seat2: keyOf('55'),
  seat3: keyOf('66'),
};
const ADDR = Object.fromEntries(Object.entries(KEYS).map(([k, key]) => [k, addressFromPrivateKey(key)]));

const keep = process.argv.includes('--keep');
const chainId = 31337;
const evm = await startLocalEvm({ chainId });
console.log('[local-evm] anvil', evm.rpcUrl, 'chainId', chainId);

let exitCode = 1;
try {
  const accounts = await rpcCall(evm.rpcUrl, 'eth_accounts', []);
  if (!accounts.length) throw new Error('anvil returned no unlocked accounts');
  for (const addr of Object.values(ADDR)) {
    await sendUnlocked(evm.rpcUrl, {
      from: accounts[0],
      to: addr,
      value: '0x' + (10n * 10n ** 18n).toString(16),
    });
  }

  const deployer = new EvmRelayer({ rpcUrl: evm.rpcUrl, privateKey: KEYS.owner, chainId });
  const deployed = await deployer.deploySettlement({
    artifact: ARTIFACT,
    owner: ADDR.owner,
    arbiter: ADDR.owner,
    treasury: ADDR.owner,
  });
  const contract = deployed.contract;
  if (!contract) throw new Error('deploy produced no contract address');
  console.log('[local-evm] deployed PummelSettlement at', contract, 'gasUsed', String(deployed.receipt.gasUsed));

  const args = [
    'scripts/e2e-chain-duel.mjs', '--evm',
    '--evm-rpc', evm.rpcUrl,
    '--evm-contract', contract,
    '--evm-owner-key', KEYS.owner,
    '--evm-host-key', KEYS.host,
    '--evm-player1-key', KEYS.player1,
    '--evm-relayer-key', KEYS.relayer,
    '--evm-ttl-secs', '3600',
  ];
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env }, stdio: 'inherit' });
  exitCode = await new Promise((resolve) => child.on('close', (code) => resolve(code ?? 1)));
  if (exitCode === 0) {
    const multiSeatResult = await runEvmMultiSeatV4({
      rpcUrl: evm.rpcUrl,
      contract,
      chainId,
      ownerKey: KEYS.owner,
      relayerKey: KEYS.relayer,
      humanKeys: [KEYS.host, KEYS.seat2, KEYS.seat3],
      validatorKeys: [keyOf('a1'), keyOf('a2'), keyOf('a3'), keyOf('a4')],
    });
    if (!multiSeatResult || multiSeatResult.count !== 49) {
      throw new Error(`[local-evm] multi-seat phase assertion count mismatch: expected 49, got ${multiSeatResult && multiSeatResult.count}`);
    }
  }
} catch (err) {
  console.error('[local-evm] FAIL:', err && err.stack ? err.stack : err);
  exitCode = 1;
} finally {
  if (!keep) await evm.stop();
  else console.log('[local-evm] keeping anvil running at', evm.rpcUrl);
}
process.exit(exitCode === 0 ? 0 : 1);