import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EvmSettlementQueue } from '../src/chain/evm-settlement-queue.js';
import { settlementDigestHex } from '../src/chain/evm-settlement.js';

const CONTRACT = '0x' + '11'.repeat(20);
const SID = 'ab'.repeat(16);
const KEYS = ['0x' + '1'.repeat(64), '0x' + '2'.repeat(64), '0x' + '3'.repeat(64)];
const SETTLEMENT = {
  sessionId: '0x' + SID,
  lastEpoch: 7,
  lastBlockHash: '0x' + 'aa'.repeat(32),
  stateRoot: '0x' + 'bb'.repeat(32),
  headerRoot: '0x' + 'cc'.repeat(32),
  rewards: ['10', '20', '30', '40'],
  prize: '5',
  totalFee: '10',
  winner: 1,
  result: 0,
};
const TX_HASH = '0x' + 'de'.repeat(32);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pummel-queue-'));
}

function writeJob(dir, name, job) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(job, null, 2));
}

function makeRelayer({ head = 16, receipts = new Map(), txHash = TX_HASH, includeReceiptInSend = true } = {}) {
  const rpcCalls = [];
  const client = {
    async call(method, params) {
      rpcCalls.push([method, params]);
      if (method === 'eth_blockNumber') return `0x${BigInt(head).toString(16)}`;
      if (method === 'eth_getTransactionReceipt') return receipts.get(String(params[0]).toLowerCase()) ?? null;
      throw new Error(`unexpected rpc method ${method}`);
    },
  };
  const relayer = {
    client,
    chainId: 31337n,
    contract: CONTRACT,
    rpcCalls,
    sent: [],
    failWith: null,
    async settleSession(args, opts) { return this._send('settle', args, opts); },
    async challengeSession(args, opts) { return this._send('challenge', args, opts); },
    async expireSession(args, opts) { return this._send('expire', args, opts); },
    async _send(kind, args, opts) {
      this.sent.push({ kind, args, opts });
      if (this.failWith) throw this.failWith;
      const receipt = { blockNumber: `0x${head.toString(16)}`, status: '0x1', transactionHash: txHash };
      if (includeReceiptInSend) receipts.set(txHash.toLowerCase(), receipt);
      return { hash: txHash, receipt: includeReceiptInSend ? receipt : null };
    },
  };
  return { relayer, receipts };
}

test('queue: signs settle job with validator keys and confirms only after depth', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  const statePath = path.join(dir, 'state.json');
  writeJob(spool, 'j1.json', { id: 'j1', type: 'settle', sid: SID, settlement: SETTLEMENT });
  const { relayer, receipts } = makeRelayer({ head: 16, receipts: new Map() });
  // head is 16 and receipt block is 16 → 16 >= 16 + 2 - 1 = 17 is false → still submitted
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool, statePath, validatorKeys: KEYS, confirmations: 2 });

  const first = await queue.processOnce();
  assert.equal(first.picked, 1);
  assert.equal(first.submitted, 1);
  assert.equal(first.pending, 1);
  assert.equal(relayer.sent.length, 1);
  const call = relayer.sent[0];
  assert.equal(call.kind, 'settle');
  assert.equal(call.args.sid, SID);
  assert.equal(call.args.sigs.length, 3);
  assert.match(call.args.sigs[0], /^0x[0-9a-f]{130}$/);
  assert.deepEqual(call.opts, { wait: true });
  const expectedDigest = settlementDigestHex({ chainId: 31337n, contract: CONTRACT, settlement: SETTLEMENT });
  assert.equal(queue.snapshot().jobs.j1.digest, expectedDigest);
  assert.equal(queue.snapshot().jobs.j1.status, 'submitted');
  assert.equal(queue.snapshot().jobs.j1.blockNumber, 16);
  assert.equal(queue.snapshot().jobs.j1.txHash, TX_HASH);
  assert.equal(queue.snapshot().jobs.j1.attempts, 1);
  // state persisted
  const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.jobs.j1.status, 'submitted');

  // second pass at the same head: no resend, still submitted
  const second = await queue.processOnce();
  assert.equal(relayer.sent.length, 1);
  assert.equal(second.jobs.j1, 'submitted');

  // head advances to 17 → confirmed
  let head = 16;
  relayer.client.call = (orig => async (method, params) => {
    if (method === 'eth_blockNumber') { head = 17; return `0x${head.toString(16)}`; }
    return orig(method, params);
  })(relayer.client.call.bind(relayer.client));
  const third = await queue.processOnce();
  assert.equal(third.confirmed, 1);
  assert.equal(third.pending, 0);
  assert.equal(queue.snapshot().jobs.j1.status, 'confirmed');
  assert.ok(receipts.has(TX_HASH));
  assert.equal(queue.snapshot().jobs.j1.receipt.status, '0x1');
});

test('queue: uses pre-collected sigs without needing validator keys', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  const sigs = ['0x' + 'aa'.repeat(65), '0x' + 'bb'.repeat(65), '0x' + 'cc'.repeat(65)];
  writeJob(spool, 'j.json', { type: 'settle', sid: `0x${SID}`, settlement: SETTLEMENT, sigs });
  const { relayer } = makeRelayer({ head: 20 });
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool, confirmations: 1 });
  const out = await queue.processOnce();
  assert.equal(out.jobs.j, 'confirmed');
  assert.equal(relayer.sent.length, 1);
  assert.deepEqual(relayer.sent[0].args.sigs, sigs);
  assert.equal(relayer.sent[0].args.sid, SID);
});

test('queue: settle job without sigs and without validator keys fails permanently', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  writeJob(spool, 'nosig.json', { sid: SID, settlement: SETTLEMENT });
  const { relayer } = makeRelayer();
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool });
  const out = await queue.processOnce();
  assert.equal(out.jobs.nosig, 'failed');
  assert.equal(relayer.sent.length, 0);
  assert.match(queue.snapshot().jobs.nosig.lastError, />= 3 signatures or >= 3 validatorKeys/);
});

test('queue: reverted submission is terminal (no retry)', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  writeJob(spool, 'rev.json', { id: 'rev', type: 'settle', sid: SID, settlement: SETTLEMENT, sigs: ['0x01', '0x02', '0x03'] });
  const { relayer } = makeRelayer();
  relayer.failWith = new Error('execution reverted: stale digest');
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool, maxAttempts: 3 });
  const out = await queue.processOnce();
  assert.equal(out.jobs.rev, 'failed');
  assert.equal(queue.snapshot().jobs.rev.attempts, 1);
  assert.match(queue.snapshot().jobs.rev.lastError, /reverted/);
  await queue.processOnce();
  assert.equal(relayer.sent.length, 1, 'terminal job must not be resubmitted');
});

test('queue: transient errors retry up to maxAttempts then fail', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  writeJob(spool, 'net.json', { type: 'expire', sid: SID });
  const { relayer } = makeRelayer({ head: 30 });
  relayer.failWith = new Error('connect ECONNREFUSED');
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool, maxAttempts: 2 });

  const first = await queue.processOnce();
  assert.equal(first.jobs.net, 'retrying');
  assert.equal(queue.snapshot().jobs.net.status, 'retrying');
  assert.equal(queue.snapshot().jobs.net.attempts, 1);

  const second = await queue.processOnce();
  assert.equal(second.jobs.net, 'failed');
  assert.equal(queue.snapshot().jobs.net.attempts, 2);
  assert.equal(relayer.sent.length, 2);

  // terminal — no third call
  await queue.processOnce();
  assert.equal(relayer.sent.length, 2);

  // a transient error that heals on the next pass succeeds
  const spool2 = path.join(dir, 'spool2');
  fs.mkdirSync(spool2);
  writeJob(spool2, 'heal.json', { type: 'expire', sid: SID });
  const r2 = makeRelayer({ head: 30 });
  let calls = 0;
  const orig = r2.relayer.expireSession.bind(r2.relayer);
  r2.relayer.expireSession = async (args, opts) => {
    calls += 1;
    if (calls === 1) throw new Error('temporary upstream 502');
    return orig(args, opts);
  };
  const q2 = new EvmSettlementQueue({ relayer: r2.relayer, spoolDir: spool2, maxAttempts: 3, confirmations: 1 });
  assert.equal((await q2.processOnce()).jobs.heal, 'retrying');
  assert.equal((await q2.processOnce()).jobs.heal, 'confirmed');
  assert.equal(q2.snapshot().jobs.heal.attempts, 2);
});

test('queue: dispatches challenge and expire jobs', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  writeJob(spool, 'c.json', { id: 'chal', type: 'challenge', sid: SID, evidenceHash: '0x' + 'ef'.repeat(32) });
  writeJob(spool, 'e.json', { id: 'exp', type: 'expire', sid: SID });
  const { relayer } = makeRelayer({ head: 10 });
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool, confirmations: 1 });
  const out = await queue.processOnce();
  assert.equal(out.jobs.chal, 'confirmed');
  assert.equal(out.jobs.exp, 'confirmed');
  const kinds = relayer.sent.map((s) => s.kind);
  assert.deepEqual(kinds, ['challenge', 'expire']);
  assert.deepEqual(relayer.sent[0].args, { sid: SID, evidenceHash: '0x' + 'ef'.repeat(32) });
  assert.deepEqual(relayer.sent[1].args, { sid: SID });
});

test('queue: state file makes a restarted queue idempotent', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  const statePath = path.join(dir, 'state.json');
  writeJob(spool, 'once.json', { type: 'expire', sid: SID });
  const r1 = makeRelayer({ head: 5 });
  const q1 = new EvmSettlementQueue({ relayer: r1.relayer, spoolDir: spool, statePath, confirmations: 1 });
  const out1 = await q1.processOnce();
  assert.equal(out1.jobs.once, 'confirmed');

  // New process: same state + spool, fresh relayer → must not resend.
  const r2 = makeRelayer({ head: 9 });
  const q2 = new EvmSettlementQueue({ relayer: r2.relayer, spoolDir: spool, statePath, confirmations: 1 });
  const out2 = await q2.processOnce();
  assert.equal(r2.relayer.sent.length, 0);
  assert.equal(out2.jobs.once, 'confirmed');
  assert.equal(q2.snapshot().jobs.once.txHash, TX_HASH);
});

test('queue: submit without receipt stays submitted and is resolved later', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  writeJob(spool, 'noreceipt.json', { type: 'expire', sid: SID });
  const receipts = new Map();
  const { relayer } = makeRelayer({ head: 42, receipts, includeReceiptInSend: false });
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool, confirmations: 2 });
  const first = await queue.processOnce();
  assert.equal(first.jobs.noreceipt, 'submitted');
  assert.equal(queue.snapshot().jobs.noreceipt.blockNumber, null);

  // receipt not visible yet
  assert.equal((await queue.processOnce()).jobs.noreceipt ?? 'submitted', 'submitted');
  assert.equal(queue.snapshot().jobs.noreceipt.status, 'submitted');

  receipts.set(TX_HASH, { blockNumber: '0x29', status: '0x1' }); // 41; head 42 → 42 >= 41 + 2 - 1 = 42 → confirmed
  const third = await queue.processOnce();
  assert.equal(third.jobs.noreceipt ?? 'confirmed', 'confirmed');
  assert.equal(queue.snapshot().jobs.noreceipt.status, 'confirmed');
  assert.equal(relayer.sent.length, 1);
});

test('queue: receipt reverted on chain during confirmation poll marks job failed', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  writeJob(spool, 'drop.json', { type: 'expire', sid: SID });
  const receipts = new Map();
  const { relayer } = makeRelayer({ head: 10, receipts, includeReceiptInSend: false });
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool, confirmations: 5 });
  await queue.processOnce();
  assert.equal(queue.snapshot().jobs.drop.status, 'submitted');
  receipts.set(TX_HASH, { blockNumber: '0x0a', status: '0x0' });
  await queue.processOnce();
  assert.equal(queue.snapshot().jobs.drop.status, 'failed');
  assert.match(queue.snapshot().jobs.drop.lastError, /reverted on chain/);
});

test('queue: malformed job files are marked failed without stopping the pass', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  fs.writeFileSync(path.join(spool, 'broken.json'), '{not json');
  writeJob(spool, 'nosettle.json', { id: 'nosettle', type: 'settle', sid: SID });
  writeJob(spool, 'badtype.json', { id: 'badtype', type: 'claim', sid: SID });
  writeJob(spool, 'ok.json', { id: 'ok', type: 'expire', sid: SID });
  const { relayer } = makeRelayer({ head: 1 });
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool, confirmations: 1 });
  const out = await queue.processOnce();
  assert.equal(out.jobs.broken, 'failed');
  assert.equal(out.jobs.nosettle, 'failed');
  assert.equal(out.jobs.badtype, 'failed');
  assert.equal(out.jobs.ok, 'confirmed');
  assert.equal(relayer.sent.length, 1);
});

test('queue: constructor validation and state file version check', () => {
  assert.throws(() => new EvmSettlementQueue({}), /relayer with an RPC client/);
  const { relayer } = makeRelayer();
  assert.throws(() => new EvmSettlementQueue({ relayer, confirmations: -1 }), /confirmations/);
  assert.throws(() => new EvmSettlementQueue({ relayer, maxAttempts: 0 }), /maxAttempts/);
  const dir = tmpDir();
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify({ version: 99, jobs: {} }));
  assert.throws(() => new EvmSettlementQueue({ relayer, statePath }), /unsupported settlement queue state version 99/);
  fs.writeFileSync(statePath, JSON.stringify({ jobs: null }));
  assert.throws(() => new EvmSettlementQueue({ relayer, statePath }), /malformed/);
});

test('queue: drain loops until confirmations resolve', async () => {
  const dir = tmpDir();
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool);
  writeJob(spool, 'd.json', { id: 'd', type: 'expire', sid: SID });
  const receipts = new Map();
  const { relayer } = makeRelayer({ head: 5, receipts, includeReceiptInSend: false });
  receipts.set(TX_HASH, { blockNumber: '0x5', status: '0x1' }); // head 5, confirmations 1 → immediate
  const queue = new EvmSettlementQueue({ relayer, spoolDir: spool, confirmations: 1 });
  const out = await queue.drain({ pollMs: 1, timeoutMs: 500 });
  assert.equal(out.jobs.d, 'confirmed');
});