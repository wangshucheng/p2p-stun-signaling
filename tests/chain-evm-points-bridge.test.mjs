import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeBridgePlan,
  ledgerBalances,
  normalizeMapping,
} from '../src/chain/evm-points-bridge.js';
import { LedgerService } from '../src/chain/ledger.js';

const PK = (n) => n.toString(16).padStart(64, '0');
const A = '0x' + 'a1'.repeat(20);
const B = '0x' + 'b2'.repeat(20);
const C = '0x' + 'c3'.repeat(20);
const X = '0x' + 'd4'.repeat(20);

test('bridge: plans 1:1 mints by mapped address, reports unmapped and surplus', () => {
  const accounts = [
    { pubkey: PK(1), balance: 100n },
    { pubkey: PK(2), balance: 50n },
    { pubkey: PK(3), balance: 0n }, // zero balance, unmapped → not reported
    { pubkey: PK(4), balance: 25n }, // positive balance, unmapped → reported
    { pubkey: PK(5), balance: 10n }, // second pubkey mapped to A → aggregated
    { pubkey: PK(6), balance: 5n }, // mapped to C where chain already has 20
  ];
  const mapping = { [PK(1)]: A, [PK(2)]: B, [PK(5)]: A, [PK(6)]: C };
  const minted = new Map([[A, 60n], [B, 50n], [C, 20n], [X, 7n]]);

  const plan = computeBridgePlan({ accounts, mapping, minted });
  assert.equal(plan.allocations.length, 1);
  const alloc = plan.allocations[0];
  assert.equal(alloc.address, A);
  assert.equal(alloc.ledger, '110');
  assert.equal(alloc.minted, '60');
  assert.equal(alloc.mint, '50');
  assert.deepEqual([...alloc.pubkeys].sort(), [PK(1), PK(5)].sort());

  assert.deepEqual(plan.unmapped, [{ pubkey: PK(4), balance: '25' }]);

  // C is behind the chain by 15 → reported, never minted; X has chain points but no ledger account
  const surplusByAddr = Object.fromEntries(plan.surplus.map((s) => [s.address, s]));
  assert.equal(surplusByAddr[C].over, '15');
  assert.equal(surplusByAddr[C].ledger, '5');
  assert.equal(surplusByAddr[C].minted, '20');
  assert.equal(surplusByAddr[X].over, '7');
  assert.equal(surplusByAddr[X].ledger, '0');

  assert.deepEqual(plan.unchanged.map((u) => u.address), [B]);
  assert.equal(plan.totals.totalMint, '50');
  assert.equal(plan.totals.totalLedgerMapped, '165');
  assert.equal(plan.totals.totalMinted, '137');
  assert.equal(plan.totals.mappedAddresses, 3);
  assert.equal(plan.totals.accounts, 6);
});

test('bridge: accepts plain-object minted map and case-insensitive mapping keys', () => {
  const accounts = [{ pubkey: PK(0xab), balance: 30n }];
  const mapping = { [PK(0xab).toUpperCase().replace(/^/, '0x')]: A.toUpperCase().replace('0X', '0x') };
  const plan = computeBridgePlan({ accounts, mapping, minted: { [A.toUpperCase().replace('0X', '0x')]: '10' } });
  assert.equal(plan.allocations.length, 1);
  assert.equal(plan.allocations[0].mint, '20');
  assert.equal(plan.allocations[0].address, A);
});

test('bridge: plan is idempotent once mints are reflected on chain', () => {
  const accounts = [{ pubkey: PK(1), balance: 42n }];
  const mapping = { [PK(1)]: A };
  const first = computeBridgePlan({ accounts, mapping, minted: new Map() });
  assert.equal(first.allocations[0].mint, '42');
  const afterApply = computeBridgePlan({ accounts, mapping, minted: new Map([[A, 42n]]) });
  assert.equal(afterApply.allocations.length, 0);
  assert.equal(afterApply.unchanged.length, 1);
  assert.equal(afterApply.surplus.length, 0);
});

test('bridge: normalizeMapping rejects malformed pubkeys and addresses', () => {
  assert.throws(() => normalizeMapping(null), /mapping must be an object/);
  assert.throws(() => normalizeMapping([]), /mapping must be an object/);
  assert.throws(() => normalizeMapping({ '0x1234': A }), /not a 32-byte pubkey hex/);
  assert.throws(() => normalizeMapping({ [PK(1)]: '0x1234' }), /address/i);
  assert.throws(() => normalizeMapping({ [PK(0xaa)]: A, [PK(0xaa).toUpperCase()]: B }), /duplicate pubkey/);
});

test('bridge: ledgerBalances reads live LedgerService accounts and WAL-backed balance', () => {
  const ledger = new LedgerService();
  ledger.createAccount(PK(0x11), { balance: 500n });
  ledger.createAccount(PK(0x22), { balance: 0n });
  ledger.deposit(PK(0x22), 75n);
  const rows = ledgerBalances(ledger);
  assert.equal(rows.length, 2);
  const byPk = Object.fromEntries(rows.map((r) => [r.pubkey, r.balance]));
  assert.equal(byPk[PK(0x11)], 500n);
  assert.equal(byPk[PK(0x22)], 75n);

  const plan = computeBridgePlan({
    accounts: rows,
    mapping: { [PK(0x11)]: A, [PK(0x22)]: B },
    minted: new Map([[A, 200n]]),
  });
  assert.deepEqual(plan.allocations.map((a) => [a.address, a.mint]), [[A, '300'], [B, '75']]);
  assert.equal(plan.totals.totalMint, '375');

  // also accepts a raw accounts Map
  assert.equal(ledgerBalances(ledger.accounts).length, 2);
  assert.throws(() => ledgerBalances({}), /accounts Map/);
});