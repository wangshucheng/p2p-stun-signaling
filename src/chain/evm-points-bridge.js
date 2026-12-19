// Ledger → on-chain points bridge planner (docs/evm-l2-settlement.md §13.5).
//
// Two point systems existed side by side: the off-chain ledger (Ed25519 accounts, WAL-backed)
// and PummelSettlement's on-chain `points` ledger (owner-minted faucet). This module turns the
// off-chain balances into a reconciliation plan against the on-chain `PointsMinted` history:
//
//   delta(address) = Σ ledger balances of pubkeys mapped to `address` − Σ PointsMinted(address)
//
// Positive deltas are minted 1:1 via `mintPoints(address, delta)` (owner key). Because the
// contract has no burn entry point, a negative delta (chain ahead of ledger) is only
// reported — an operator must resolve it out-of-band (e.g. the account spent on-chain while
// the ledger still shows a higher balance, or points were minted manually for testing).
// Minting is naturally idempotent at the plan level: running `plan`/`apply` again recomputes
// from the on-chain PointsMinted events, so an interrupted `apply` never double-mints.
//
// Mapping file shape (`<pubkeyHex>: "<0x address>"`; pubkey keys are case-insensitive hex):
//   { "<64 hex pubkey>": "0x1111…", "<64 hex pubkey>": "0x2222…" }
// Accounts with a positive ledger balance and no mapping entry are reported as `unmapped`
// and never minted.

import { normalizeAddress } from './evm-relayer.js';

/** Extract `{ pubkey, balance }` rows from a LedgerService instance or its accounts map. */
export function ledgerBalances(ledgerOrAccounts) {
  const accounts = ledgerOrAccounts instanceof Map ? ledgerOrAccounts : ledgerOrAccounts?.accounts;
  if (!accounts || typeof accounts.values !== 'function') throw new TypeError('ledger with an accounts Map is required');
  return [...accounts.values()].map((a) => ({ pubkey: String(a.pubkey).toLowerCase(), balance: BigInt(a.balance) }));
}

function normalizePubkey(key) {
  const hex = String(key).toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError(`mapping key is not a 32-byte pubkey hex: ${key}`);
  return hex;
}

/** Normalize + validate a pubkey→address mapping object. Returns lowercase-pubkey → lowercase-address. */
export function normalizeMapping(mapping) {
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw new TypeError('mapping must be an object');
  const out = {};
  for (const [k, v] of Object.entries(mapping)) {
    const pk = normalizePubkey(k);
    if (pk in out) throw new Error(`duplicate pubkey in mapping: ${pk}`);
    out[pk] = normalizeAddress(v).toLowerCase();
  }
  return out;
}

/**
 * @param {object} config
 * @param {Array<{pubkey:string,balance:bigint}>} config.accounts ledger balances
 * @param {object} config.mapping pubkey hex → EVM address
 * @param {Map<string, bigint>|object} [config.minted] cumulative on-chain PointsMinted per address
 * @returns {{allocations:Array, unmapped:Array, surplus:Array, unchanged:Array, totals:object}}
 */
export function computeBridgePlan({ accounts, mapping, minted = new Map() }) {
  const map = normalizeMapping(mapping);
  const mintedMap = minted instanceof Map
    ? minted
    : new Map(Object.entries(minted || {}).map(([k, v]) => [k.toLowerCase(), BigInt(v)]));

  const unmapped = [];
  const byAddress = new Map(); // address → { ledger: bigint, pubkeys: string[] }
  for (const acct of accounts) {
    const pk = String(acct.pubkey).toLowerCase();
    const balance = BigInt(acct.balance);
    const addr = map[pk];
    if (!addr) {
      if (balance !== 0n) unmapped.push({ pubkey: pk, balance: balance.toString() });
      continue;
    }
    const row = byAddress.get(addr) || { ledger: 0n, pubkeys: [] };
    row.ledger += balance;
    row.pubkeys.push(pk);
    byAddress.set(addr, row);
  }

  const allocations = [];
  const surplus = [];
  const unchanged = [];
  const zeroAddresses = new Set([...mintedMap.keys()].map((a) => a.toLowerCase()));
  for (const [addr, row] of byAddress.entries()) {
    const already = mintedMap.get(addr) || 0n;
    const delta = row.ledger - already;
    if (delta > 0n) {
      allocations.push({
        address: addr,
        ledger: row.ledger.toString(),
        minted: already.toString(),
        mint: delta.toString(),
        pubkeys: row.pubkeys,
      });
    } else if (delta < 0n) {
      surplus.push({
        address: addr,
        ledger: row.ledger.toString(),
        minted: already.toString(),
        over: (-delta).toString(),
        note: 'on-chain points exceed ledger balance; contract has no burn — resolve out-of-band',
      });
    } else {
      unchanged.push({ address: addr, ledger: row.ledger.toString(), minted: already.toString() });
    }
    zeroAddresses.delete(addr);
  }
  // Addresses that only appear in PointsMinted events (no ledger account mapped to them).
  for (const addr of [...zeroAddresses].sort()) {
    const already = mintedMap.get(addr) || 0n;
    if (already > 0n) {
      surplus.push({
        address: addr,
        ledger: '0',
        minted: already.toString(),
        over: already.toString(),
        note: 'address holds on-chain points but has no mapped ledger balance',
      });
    }
  }

  allocations.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  surplus.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  const totalMint = allocations.reduce((sum, a) => sum + BigInt(a.mint), 0n);
  const totalLedgerMapped = [...byAddress.values()].reduce((sum, r) => sum + r.ledger, 0n);
  const totalMinted = [...mintedMap.values()].reduce((sum, v) => sum + BigInt(v), 0n);
  return {
    allocations,
    unmapped,
    surplus,
    unchanged,
    totals: {
      accounts: accounts.length,
      mappedAddresses: byAddress.size,
      totalMint: totalMint.toString(),
      totalLedgerMapped: totalLedgerMapped.toString(),
      totalMinted: totalMinted.toString(),
    },
  };
}