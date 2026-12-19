// Mainnet broadcast gate for PummelSettlement (docs/mainnet-readiness.md,
// docs/evm-l2-settlement.md §13.8).
//
// Red line (docs/positioning.md §5): 未审计即不接真资产. Broadcasting to a public mainnet chain
// therefore requires, mechanically:
//   1. an explicit operator opt-in (`--mainnet-ack` / `allowMainnet: true`) at both the library
//      and CLI layer;
//   2. a durable deployment record (`--record`);
//   3. a readiness attestation JSON that binds the current artifact sourceSha256, a completed
//      external audit report (sha256), a completed independent security review (sha256),
//      independent key custody, and the sha256 of a real Base Sepolia deployment record.
//
// This module does not read external audit reports (only their hashes are recorded); its job is
// to make an accidental or unreviewed mainnet broadcast impossible and to leave an auditable
// paper trail for the one that is intentionally signed off.

import { createHash } from 'node:crypto';
import fs from 'node:fs';

/** Known public mainnet chain ids: broadcasting on any of these is gated. */
export const MAINNET_CHAIN_IDS = new Set([
  1n, // Ethereum
  10n, // OP Mainnet
  56n, // BNB Chain
  137n, // Polygon PoS
  324n, // zkSync Era
  8453n, // Base
  42161n, // Arbitrum One
  59144n, // Linea
  534352n, // Scroll
  81457n, // Blast
]);

export const DEFAULT_ATTESTATION_PATH = 'deployments/mainnet-attestation.json';
export const DEFAULT_TESTNET_RECORD_PATH = 'deployments/base-sepolia.json';
export const REQUIRED_MAINNET_ACK_FLAG = '--mainnet-ack';

export function isMainnetChainId(chainId) {
  try {
    return MAINNET_CHAIN_IDS.has(BigInt(chainId));
  } catch {
    return false;
  }
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256FileHex(file) {
  return sha256Hex(fs.readFileSync(file));
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const HASH64_RE = /^[0-9a-fA-F]{64}$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const isSha256Hex = (v) => typeof v === 'string' && HASH64_RE.test(v.replace(/^0x/i, ''));
const normHash = (v) => String(v || '').replace(/^0x/i, '').toLowerCase();

/**
 * Validate a mainnet readiness attestation object.
 * @param {object} attestation parsed JSON
 * @param {{chainId?: string|number|bigint, artifactSourceSha256?: string}} [expected]
 * @returns {string[]} list of issues (empty = valid)
 */
export function validateReadinessAttestation(attestation, { chainId = null, artifactSourceSha256 = null } = {}) {
  const issues = [];
  if (!isObject(attestation)) return ['attestation must be a JSON object'];
  if (attestation.version !== 1) issues.push('attestation.version must be 1');
  if (!nonEmpty(attestation.network)) issues.push('attestation.network is required (e.g. "base-mainnet")');
  if (chainId !== null && String(attestation.chainId) !== String(chainId)) {
    issues.push(`attestation.chainId ${attestation.chainId} != target chainId ${chainId}`);
  }
  if (artifactSourceSha256 !== null
    && String(attestation.artifactSourceSha256 || '').toLowerCase() !== String(artifactSourceSha256).toLowerCase()) {
    issues.push('attestation.artifactSourceSha256 does not match the current artifact (re-audit the changed bytecode)');
  }

  const audit = attestation.audit;
  if (!isObject(audit)) {
    issues.push('attestation.audit is required');
  } else {
    if (audit.completed !== true) issues.push('attestation.audit.completed must be true (external audit)');
    if (!nonEmpty(audit.auditor)) issues.push('attestation.audit.auditor is required');
    if (!isSha256Hex(audit.reportSha256)) issues.push('attestation.audit.reportSha256 must be a 32-byte hex sha256');
    if (!nonEmpty(audit.completedAt)) issues.push('attestation.audit.completedAt is required');
  }

  const review = attestation.independentReview;
  if (!isObject(review)) {
    issues.push('attestation.independentReview is required');
  } else {
    if (review.completed !== true) issues.push('attestation.independentReview.completed must be true');
    if (!nonEmpty(review.reviewer)) issues.push('attestation.independentReview.reviewer is required');
    if (!isSha256Hex(review.reportSha256)) issues.push('attestation.independentReview.reportSha256 must be a 32-byte hex sha256');
  }

  const keys = attestation.keyManagement;
  if (!isObject(keys)) {
    issues.push('attestation.keyManagement is required');
  } else {
    if (keys.independent !== true) issues.push('attestation.keyManagement.independent must be true');
    if (!nonEmpty(keys.custody)) issues.push('attestation.keyManagement.custody is required (e.g. Safe multisig address + signer policy)');
  }

  if (!isSha256Hex(attestation.testnetRecordSha256)) {
    issues.push('attestation.testnetRecordSha256 must be the sha256 of deployments/base-sepolia.json');
  }
  return issues;
}

/**
 * Validate a real Base Sepolia deployment record (the last gate before mainnet).
 * @param {object} record parsed JSON of deployments/base-sepolia.json
 * @returns {string[]} list of issues (empty = valid)
 */
export function validateTestnetRecord(record) {
  const issues = [];
  if (!isObject(record)) return ['testnet record must be a JSON object'];
  if (String(record.chainId) !== '84532') issues.push(`testnet record chainId ${record.chainId} != 84532 (Base Sepolia)`);
  if (!ADDRESS_RE.test(String(record.contract || '')) || String(record.contract).toLowerCase() === ZERO_ADDRESS) {
    issues.push('testnet record contract must be a non-zero 0x address of a real deployment');
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(record.txHash || '')) || /^0x0+$/.test(String(record.txHash || ''))) {
    issues.push('testnet record txHash must be a real non-zero 32-byte transaction hash');
  }
  if (!nonEmpty(record.deployedAt)) issues.push('testnet record deployedAt is required');
  return issues;
}

/**
 * Full mainnet gate evaluated by evm-deploy.mjs before any broadcast on a mainnet chain id.
 * @param {object} input
 * @param {string|number|bigint} input.chainId resolved RPC chain id
 * @param {object|null} input.artifact compiled artifact JSON (needs sourceSha256)
 * @param {object|null} input.attestation parsed readiness attestation (null if file missing)
 * @param {object|null} input.testnetRecord parsed Base Sepolia record (null if missing)
 * @param {string|null} input.testnetRecordFileSha256 sha256 of the testnet record file bytes
 * @param {boolean} input.ack whether the operator passed --mainnet-ack
 * @param {string|null} input.recordPath --record path (required on mainnet)
 * @param {string} [input.attestationPath] path shown in the missing-attestation message
 * @returns {{ok: boolean, issues: string[]}}
 */
export function checkMainnetGate({
  chainId,
  artifact = null,
  attestation = null,
  testnetRecord = null,
  testnetRecordFileSha256 = null,
  ack = false,
  recordPath = null,
  attestationPath = DEFAULT_ATTESTATION_PATH,
} = {}) {
  const issues = [];
  if (ack !== true) issues.push(`explicit ${REQUIRED_MAINNET_ACK_FLAG} is required to broadcast on mainnet chain ${chainId}`);
  if (!nonEmpty(recordPath)) issues.push('mainnet broadcasts require --record <path> (durable deployment record)');

  const artifactSource = artifact && typeof artifact.sourceSha256 === 'string' ? artifact.sourceSha256 : null;
  if (!artifactSource) issues.push('artifact.sourceSha256 is missing; cannot bind the readiness attestation to the bytecode');

  if (!isObject(attestation)) {
    issues.push(`missing readiness attestation ${attestationPath} (template: deployments/mainnet-attestation.example.json)`);
  } else {
    issues.push(...validateReadinessAttestation(attestation, { chainId, artifactSourceSha256: artifactSource }));
    if (isSha256Hex(attestation.testnetRecordSha256)) {
      if (isObject(testnetRecord)) {
        if (!isSha256Hex(testnetRecordFileSha256)
          || normHash(attestation.testnetRecordSha256) !== normHash(testnetRecordFileSha256)) {
          issues.push('attestation.testnetRecordSha256 does not match the supplied Base Sepolia deployment record file');
        }
      }
    }
  }

  if (isObject(testnetRecord)) {
    issues.push(...validateTestnetRecord(testnetRecord));
  } else {
    issues.push(`missing verified testnet deployment record ${DEFAULT_TESTNET_RECORD_PATH}`);
  }
  return { ok: issues.length === 0, issues };
}