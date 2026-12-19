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
//        [--prize points] [--reward-scale N] [--fee-create N] [--fee-join N] [--reward-budget points]
//
//   # Offline: digest + 65-byte validator signatures (65B r||s||v, low-s, v=27/28)
//   node scripts/evm-relayer.mjs sign ...same as digest... --validator-key 0x<k1> --validator-key 0x<k2> ...
//
//   # Transactions (--dry-run → build + sign + estimate, print tx without broadcasting)
//   node scripts/evm-relayer.mjs mint-points --rpc URL --contract 0x.. --key 0x<owner> \
//        --to 0x.. --amount points [--dry-run]
//   node scripts/evm-relayer.mjs points  --rpc URL --contract 0x.. --key 0x.. [--to 0x..]
//   node scripts/evm-relayer.mjs open    --rpc URL --contract 0x.. --key 0x<host> --descriptor d.json \
//        --player1 0x.. (--deadline unix | --ttl secs) [--reward-budget points] [--prize points]
//        [--reward-scale N] [--fee-create N] [--fee-join N] [--dry-run]
//   node scripts/evm-relayer.mjs join    --rpc URL --contract 0x.. --key 0x<player1> --sid <32hex>
//   node scripts/evm-relayer.mjs settle  --rpc URL --contract 0x.. --key 0x.. --descriptor d.json \
//        --settlement payload.json --state-root 0x<64hex> [--prize points] [--reward-scale N]
//        [--fee-create N] [--fee-join N] [--validator-key 0x.. (repeatable) | --sigs 0x..,0x..,0x..]
//   node scripts/evm-relayer.mjs challenge --rpc URL --contract 0x.. --key 0x.. --sid <32hex> \
//        --evidence-hash 0x<64hex>   (bond is debited from the caller's points per challengeBond())
//   node scripts/evm-relayer.mjs expire    --rpc URL --contract 0x.. --key 0x.. --sid <32hex>
//   node scripts/evm-relayer.mjs resolve-dispute --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex> \
//        --uphold true|false --descriptor d.json --settlement payload.json --state-root 0x<64hex> [...]
//   node scripts/evm-relayer.mjs resolve-frozen --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex> \
//        --rewards v0,v1,v2,v3 [--prize points] [--winner 0|1|2]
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
import { bytesToHex } from '../src/chain/bytes.js';
import { addressFromPrivateKey } from '../src/chain/secp256k1.js';

const NETWORK_PRESETS = {
  'base-sepolia': { rpc: 'https://sepolia.base.org', chainId: 84532n },
};

const OPTIONS = {
  network: { type: 'string' },
  rpc: { type: 'string' },
  contract: { type: 'string' },
  key: { type: 'string' },
  'chain-id': { type: 'string' },
  descriptor: { type: 'string' },
  settlement: { type: 'string' },
  'state-root': { type: 'string' },
  player1: { type: 'string' },
  deadline: { type: 'string' },
  ttl: { type: 'string' },
  'reward-budget': { type: 'string' },
  prize: { type: 'string' },
  'reward-scale': { type: 'string' },
  'fee-create': { type: 'string' },
  'fee-join': { type: 'string' },
  sid: { type: 'string' },
  'evidence-hash': { type: 'string' },
  bond: { type: 'string' },
  validators: { type: 'string' },
  window: { type: 'string' },
  grace: { type: 'string' },
  uphold: { type: 'string' },
  rewards: { type: 'string' },
  winner: { type: 'string' },
  treasury: { type: 'string' },
  arbiter: { type: 'string' },
  to: { type: 'string' },
  amount: { type: 'string' },
  'validator-key': { type: 'string', multiple: true },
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

function makeRelayer(values) {
  const net = resolveNetwork(values);
  const rpc = values.rpc !== undefined ? values.rpc : (net ? net.rpc : requireOpt(values, 'rpc'));
  const chainId = values['chain-id'] !== undefined ? values['chain-id'] : (net ? net.chainId : null);
  return new EvmRelayer({
    rpcUrl: rpc,
    contract: requireOpt(values, 'contract'),
    privateKey: requireOpt(values, 'key'),
    chainId,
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
  if (values['reward-scale'] !== undefined) args.rewardScale = toBigInt(values['reward-scale'], '--reward-scale');
  if (values['fee-create'] !== undefined) args.feeCreate = toBigInt(values['fee-create'], '--fee-create');
  if (values['fee-join'] !== undefined) args.feeJoin = toBigInt(values['fee-join'], '--fee-join');
  if (values['reward-budget'] !== undefined) args.rewardBudget = toBigInt(values['reward-budget'], '--reward-budget');
  return args;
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
                 --state-root 0x.. [--prize points] [--reward-scale N] [--fee-create N]
                 [--fee-join N] [--reward-budget points]        print settlement tuple + digest
  sign           ...same as digest... --validator-key 0x.. ...  digest + validator signatures
  mint-points    --rpc URL --contract 0x.. --key 0x<owner> --to 0x.. --amount points [tx opts]
                                                                 owner-only demo point faucet
  points         --rpc URL --contract 0x.. --key 0x.. [--to 0x..] spendable points / credit / totalMinted
  open           --rpc URL --contract 0x.. --key 0x<host> --descriptor d.json --player1 0x..
                 (--deadline unix | --ttl secs) [--reward-budget points] [--prize points]
                 [--reward-scale N] [--fee-create N] [--fee-join N] [tx opts]
  join           --rpc URL --contract 0x.. --key 0x<player1> --sid <32hex> [tx opts]
  settle         --rpc URL --contract 0x.. --key 0x.. --descriptor d.json --settlement p.json
                 --state-root 0x.. [--prize points] [--reward-scale N] [--fee-create N]
                 [--fee-join N] [--validator-key 0x.. ...] [--sigs 0x..,0x..,0x..] [tx opts]
  challenge      --rpc URL --contract 0x.. --key 0x.. --sid <32hex> --evidence-hash 0x.. [tx opts]
                 (bond is debited from the caller's points per challengeBond())
  expire         --rpc URL --contract 0x.. --key 0x.. --sid <32hex> [tx opts]
  resolve-dispute --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex> --uphold true|false
                 --descriptor d.json --settlement p.json --state-root 0x.. [settlement opts] [tx opts]
  resolve-frozen --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex>
                 --rewards v0,v1,v2,v3 [--prize points] [--winner 0|1|2] [tx opts]
  withdraw       --rpc URL --contract 0x.. --key 0x..           credit -> spendable points [tx opts]
  set-validators --rpc URL --contract 0x.. --key 0x.. (--validators a,b,c,d | --descriptor d.json) [tx opts]
  set-treasury   --rpc URL --contract 0x.. --key 0x<owner> --treasury 0x.. [tx opts]
  set-arbiter    --rpc URL --contract 0x.. --key 0x<owner> --arbiter 0x.. [tx opts]
  set-challenge-config --rpc URL --contract 0x.. --key 0x.. --window secs --bond points [tx opts]
  set-settle-grace     --rpc URL --contract 0x.. --key 0x.. --grace secs [tx opts]
  info           --rpc URL --contract 0x.. --key 0x..            owner/arbiter/treasury/params/validators

tx opts: --network base-sepolia (rpc+chainId 84532 preset) --chain-id N  --gas-limit N  --max-fee wei  --priority-fee wei  --nonce N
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
      const key = requireOpt(values, 'key');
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
      const validatorKeys = values['validator-key'];
      if (!validatorKeys || validatorKeys.length === 0) fail('missing required option --validator-key');
      const args = settlementArgs(values);
      const settlement = buildEvmSettlement(args);
      const signed = signSettlement({ chainId, contract, settlement, validatorKeys });
      jsonOut({ chainId: chainId.toString(), contract, settlement, ...signed });
      return;
    }

    case 'open': {
      const descriptor = loadDescriptor(requireOpt(values, 'descriptor'));
      const openParams = buildOpenParams({
        descriptor,
        player1: requireOpt(values, 'player1'),
        deadline: values.deadline ?? null,
        ttlSecs: values.ttl ?? 0,
        rewardBudget: values['reward-budget'] ?? null,
        prize: values.prize ?? 0n,
        ...(values['fee-create'] !== undefined ? { feeCreate: toBigInt(values['fee-create'], '--fee-create') } : {}),
        ...(values['fee-join'] !== undefined ? { feeJoin: toBigInt(values['fee-join'], '--fee-join') } : {}),
        rewardScale: values['reward-scale'] ?? 1n,
      });
      const relayer = makeRelayer(values);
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

    case 'resolve-dispute': {
      const relayer = makeRelayer(values);
      const raw = requireOpt(values, 'uphold').trim().toLowerCase();
      let uphold;
      if (raw === 'true' || raw === '1' || raw === 'yes') uphold = true;
      else if (raw === 'false' || raw === '0' || raw === 'no') uphold = false;
      else fail('--uphold must be true or false');
      // The tuple must reproduce the pendingDigest → use the same descriptor/payload/scale/prize as settle.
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
      const prize = values.prize !== undefined ? toBigInt(values.prize, '--prize') : 0n;
      const winner = values.winner !== undefined ? Number(toBigInt(values.winner, '--winner')) : 2;
      const tx = await relayer.resolveFrozenSession({ sid, rewards, prize, winner }, txOpts(values));
      jsonOut({ sid, rewards: rewards.map((r) => toBigInt(r, '--rewards').toString()), prize, winner, tx });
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
      const relayer = makeRelayer(values);
      const chainId = await relayer.resolveChainId();
      const valEpoch = await relayer.getValEpoch();
      const validators = [];
      for (let i = 0; i < 4; i += 1) validators.push(await relayer.getValidator(valEpoch, i));
      jsonOut({
        contract: relayer.contract,
        chainId: chainId.toString(),
        owner: await relayer.getOwner(),
        arbiter: await relayer.getArbiter(),
        treasury: await relayer.getTreasury(),
        challengeWindow: await relayer.getChallengeWindow(),
        challengeBond: (await relayer.getChallengeBond()).toString(),
        settleGrace: await relayer.getSettleGrace(),
        valEpoch,
        validators,
      });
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