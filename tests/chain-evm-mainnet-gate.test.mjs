import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_ATTESTATION_PATH,
  MAINNET_CHAIN_IDS,
  checkMainnetGate,
  isMainnetChainId,
  sha256FileHex,
  sha256Hex,
  validateReadinessAttestation,
  validateTestnetRecord,
} from '../src/chain/evm-mainnet-gate.js';

const ARTIFACT_SHA = 'b5cd59750b2679c17db005044f612be2d37594f7cc2d9755653c206fbf7af6f4';
const RECORD = {
  version: 1,
  network: 'base-sepolia',
  chainId: '84532',
  contract: `0x${'12'.repeat(20)}`,
  txHash: `0x${'ab'.repeat(32)}`,
  deployedAt: '2026-12-20T00:00:00.000Z',
};
const RECORD_SHA = sha256Hex(JSON.stringify(RECORD, null, 2));

function attestation(overrides = {}) {
  return {
    version: 1,
    network: 'base-mainnet',
    chainId: '8453',
    artifactSourceSha256: ARTIFACT_SHA,
    testnetRecordSha256: RECORD_SHA,
    audit: { completed: true, auditor: 'Audit Co', reportSha256: 'aa'.repeat(32), completedAt: '2026-12-20' },
    independentReview: { completed: true, reviewer: 'Reviewer', reportSha256: 'bb'.repeat(32) },
    keyManagement: { independent: true, custody: 'Safe 2/3 multisig' },
    ...overrides,
  };
}

test('mainnet gate: isMainnetChainId covers public mainnets and not testnets/dev chains', () => {
  for (const id of [1n, 10n, 56n, 137n, 324n, 8453n, 42161n, 59144n, 534352n, 81457n]) {
    assert.equal(isMainnetChainId(id), true, `chain ${id}`);
    assert.equal(MAINNET_CHAIN_IDS.has(id), true);
  }
  for (const id of [8453, '8453', '0x2105']) assert.equal(isMainnetChainId(id), true);
  for (const id of [84532n, 11155111n, 31337n, 845320n, 0n, 'not-a-number', null, undefined]) {
    assert.equal(isMainnetChainId(id), false, String(id));
  }
});

test('mainnet gate: sha256Hex / sha256FileHex match known vectors', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-gate-'));
  const file = path.join(dir, 'record.json');
  fs.writeFileSync(file, JSON.stringify(RECORD, null, 2));
  assert.equal(sha256FileHex(file), RECORD_SHA);
  assert.equal(sha256FileHex(file), sha256Hex(fs.readFileSync(file)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mainnet gate: validateReadinessAttestation accepts a complete attestation', () => {
  assert.deepEqual(validateReadinessAttestation(attestation(), { chainId: 8453n, artifactSourceSha256: ARTIFACT_SHA }), []);
  assert.deepEqual(validateReadinessAttestation(attestation(), { chainId: '8453', artifactSourceSha256: `0x${ARTIFACT_SHA}`.slice(0, 0) + ARTIFACT_SHA.toUpperCase() }), []);
});

test('mainnet gate: validateReadinessAttestation rejects every missing / false / mismatched prerequisite', () => {
  assert.deepEqual(validateReadinessAttestation(null), ['attestation must be a JSON object']);
  const cases = [
    [{ version: 2 }, /version must be 1/],
    [{ network: '' }, /network is required/],
    [{ audit: { completed: false, auditor: 'A', reportSha256: 'a'.repeat(64), completedAt: 'x' } }, /audit\.completed must be true/],
    [{ audit: { completed: true, auditor: '', reportSha256: 'a'.repeat(64), completedAt: 'x' } }, /audit\.auditor is required/],
    [{ audit: { completed: true, auditor: 'A', reportSha256: 'short', completedAt: 'x' } }, /audit\.reportSha256/],
    [{ audit: { completed: true, auditor: 'A', reportSha256: 'a'.repeat(64), completedAt: '' } }, /audit\.completedAt/],
    [{ audit: null }, /attestation\.audit is required/],
    [{ independentReview: { completed: false, reviewer: 'B', reportSha256: 'b'.repeat(64) } }, /independentReview\.completed must be true/],
    [{ independentReview: { completed: true, reviewer: '', reportSha256: 'b'.repeat(64) } }, /independentReview\.reviewer is required/],
    [{ independentReview: { completed: true, reviewer: 'B', reportSha256: 'zz' } }, /independentReview\.reportSha256/],
    [{ keyManagement: { independent: false, custody: 'Safe' } }, /keyManagement\.independent must be true/],
    [{ keyManagement: { independent: true, custody: '' } }, /keyManagement\.custody is required/],
    [{ testnetRecordSha256: '0x1234' }, /testnetRecordSha256/],
  ];
  for (const [patch, re] of cases) {
    const issues = validateReadinessAttestation(attestation(patch));
    assert.ok(issues.some((i) => re.test(i)), `expected ${re} in ${JSON.stringify(issues)}`);
  }
  // chainId / artifact binding mismatches
  assert.match(validateReadinessAttestation(attestation(), { chainId: 84532n }).join('\n'), /chainId 8453 != target chainId 84532/);
  assert.match(validateReadinessAttestation(attestation(), { artifactSourceSha256: 'f'.repeat(64) }).join('\n'), /artifactSourceSha256 does not match/);
});

test('mainnet gate: validateTestnetRecord requires a real Base Sepolia deployment record', () => {
  assert.deepEqual(validateTestnetRecord(RECORD), []);
  assert.match(validateTestnetRecord({ ...RECORD, chainId: '8453' }).join('\n'), /chainId 8453 != 84532/);
  assert.match(validateTestnetRecord({ ...RECORD, contract: `0x${'00'.repeat(20)}` }).join('\n'), /non-zero 0x address/);
  assert.match(validateTestnetRecord({ ...RECORD, contract: '0x1234' }).join('\n'), /non-zero 0x address/);
  assert.match(validateTestnetRecord({ ...RECORD, txHash: `0x${'00'.repeat(32)}` }).join('\n'), /real non-zero 32-byte/);
  assert.match(validateTestnetRecord({ ...RECORD, txHash: 'pending' }).join('\n'), /real non-zero 32-byte/);
  assert.match(validateTestnetRecord({ ...RECORD, deployedAt: '' }).join('\n'), /deployedAt is required/);
});

test('mainnet gate: repository templates are placeholders and can never unlock a mainnet broadcast', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const attestationTemplate = JSON.parse(fs.readFileSync(path.join(root, 'deployments/mainnet-attestation.example.json'), 'utf8'));
  const recordTemplate = JSON.parse(fs.readFileSync(path.join(root, 'deployments/base-mainnet.example.json'), 'utf8'));
  const sepoliaTemplate = JSON.parse(fs.readFileSync(path.join(root, 'deployments/base-sepolia.example.json'), 'utf8'));
  const issues = validateReadinessAttestation(attestationTemplate, { chainId: 8453n, artifactSourceSha256: ARTIFACT_SHA });
  assert.ok(issues.some((i) => /audit\.completed must be true/.test(i)));
  assert.ok(issues.some((i) => /independentReview\.completed must be true/.test(i)));
  assert.ok(issues.some((i) => /keyManagement\.independent must be true/.test(i)));
  assert.equal(attestationTemplate.testnetRecordSha256, '0'.repeat(64));
  assert.equal(recordTemplate.network, 'base-mainnet');
  assert.equal(recordTemplate.chainId, '8453');
  assert.equal(validateTestnetRecord(recordTemplate).length > 0, true);
  assert.equal(validateTestnetRecord(sepoliaTemplate).length > 0, true);
  const text = JSON.stringify([attestationTemplate, recordTemplate]).toLowerCase();
  assert.equal(/privatekey|private_key|passphrase|secret/.test(text), false);
  const gate = checkMainnetGate({
    chainId: 8453n,
    artifact: { sourceSha256: ARTIFACT_SHA },
    attestation: attestationTemplate,
    testnetRecord: sepoliaTemplate,
    testnetRecordFileSha256: sha256Hex(fs.readFileSync(path.join(root, 'deployments/base-sepolia.example.json'))),
    ack: true,
    recordPath: 'deployments/base-mainnet.json',
  });
  assert.equal(gate.ok, false);
  assert.ok(gate.issues.some((i) => /testnetRecordSha256 does not match/.test(i)));
  assert.ok(gate.issues.some((i) => /audit\.completed must be true/.test(i)));
});

test('mainnet gate: checkMainnetGate passes only with ack + record + valid attestation + matching testnet record', () => {
  const artifact = { sourceSha256: ARTIFACT_SHA };
  const base = {
    chainId: 8453n,
    artifact,
    attestation: attestation(),
    testnetRecord: RECORD,
    testnetRecordFileSha256: RECORD_SHA,
    ack: true,
    recordPath: 'deployments/base-mainnet.json',
  };
  assert.deepEqual(checkMainnetGate(base), { ok: true, issues: [] });

  let res = checkMainnetGate({ ...base, ack: false });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /--mainnet-ack is required/);

  res = checkMainnetGate({ ...base, recordPath: null });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /require --record/);

  res = checkMainnetGate({ ...base, attestation: null });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), new RegExp(DEFAULT_ATTESTATION_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  res = checkMainnetGate({ ...base, testnetRecordFileSha256: 'cd'.repeat(32) });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /testnetRecordSha256 does not match/);

  res = checkMainnetGate({ ...base, testnetRecord: null });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /missing verified testnet deployment record/);

  res = checkMainnetGate({ ...base, testnetRecord: { ...RECORD, txHash: `0x${'00'.repeat(32)}` } });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /real non-zero 32-byte/);

  res = checkMainnetGate({ ...base, artifact: { sourceSha256: 'ee'.repeat(32) } });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /artifactSourceSha256 does not match/);

  res = checkMainnetGate({ ...base, artifact: {} });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /artifact\.sourceSha256 is missing/);

  // a pending testnet record (placeholder template copied as-is) can never unlock mainnet
  const placeholder = {
    ...RECORD,
    contract: `0x${'00'.repeat(20)}`,
    txHash: `0x${'00'.repeat(32)}`,
  };
  res = checkMainnetGate({
    ...base,
    testnetRecord: placeholder,
    testnetRecordFileSha256: sha256Hex(JSON.stringify(placeholder, null, 2)),
    attestation: attestation({ testnetRecordSha256: sha256Hex(JSON.stringify(placeholder, null, 2)) }),
  });
  assert.equal(res.ok, false);
  assert.match(res.issues.join('\n'), /non-zero 0x address/);
});