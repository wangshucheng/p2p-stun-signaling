/**
 * Browser-side EVM settlement helpers (pure JS, no Node built-ins).
 *
 * Bridges a finished browser duel (RoomChainSession descriptor + settlement
 * payload + page tip stateRoot) to the on-chain `Settlement` tuple + digest,
 * and signs that digest with a miner's dev-only settlement key. The exact same
 * digest is what `PummelSettlement.settle()` recomputes on-chain, and what the
 * Node relayer/CLI produces, so signatures created here can be fed straight
 * into `evm-relayer.mjs settle` / `EvmRelayer.settleFromPayload()`.
 *
 * DEV-ONLY: these keys are derived from room info; anyone in the room can
 * recompute them. Never reuse this flow for real funds.
 */
import { settlementDigestHex, buildEvmSettlement, addressToBytes } from './evm-settlement.js';
import { descriptorToJson } from './evm-descriptor.js';
import { addressFromPrivateKey, signDigestHex } from './secp256k1.js';

export const EVM_UI_DEFAULT_CHAIN_ID = 84532; // Base Sepolia
export const EVM_UI_DEFAULT_REWARD_SCALE = 1n; // 1: 1 off-chain point == 1 on-chain point (points-escrow mode)

function normalizeStateRoot(stateRoot) {
  const clean = String(stateRoot === undefined || stateRoot === null ? '' : stateRoot).replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new RangeError('stateRoot must be 32 bytes hex');
  return clean;
}

function normalizeChainId(chainId) {
  if (typeof chainId === 'string') {
    if (!/^\d+$/.test(chainId.trim())) throw new RangeError('chainId must be a positive integer');
    chainId = BigInt(chainId.trim());
  }
  const cid = BigInt(chainId);
  if (cid <= 0n || cid >= (1n << 256n)) throw new RangeError('chainId must be a positive uint256');
  return cid;
}

function normalizeScale(rewardScale) {
  if (rewardScale === undefined || rewardScale === null || rewardScale === '') return EVM_UI_DEFAULT_REWARD_SCALE;
  if (typeof rewardScale === 'string') {
    if (!/^\d+$/.test(rewardScale.trim())) throw new RangeError('rewardScale must be a positive integer');
    rewardScale = BigInt(rewardScale.trim());
  }
  const scale = BigInt(rewardScale);
  if (scale < 1n || scale >= (1n << 128n)) throw new RangeError('rewardScale must be a positive uint128');
  return scale;
}

function normalizeContract(contract) {
  if (typeof contract !== 'string' || contract.trim() === '') {
    throw new RangeError('contract address is required (deployed PummelSettlement address)');
  }
  const clean = contract.trim().toLowerCase();
  addressToBytes(clean); // validates 0x + 40 hex chars
  return clean;
}

/**
 * Build the settlement tuple + domain-separated digest for a finished browser duel.
 *
 * @param {object} args
 * @param {object} args.descriptor   RoomChainSession descriptor (or a plain descriptor object)
 * @param {object} args.payload      settlementPayload() from the finished duel
 * @param {string} args.stateRoot    page tip stateRoot (32-byte hex, with or without 0x)
 * @param {string|number|bigint} args.chainId   target EVM chain id (e.g. 84532 Base Sepolia)
 * @param {string} args.contract     deployed PummelSettlement address
 * @param {string|number|bigint} [args.rewardScale] point multiplier per off-chain reward unit (default 1)
 * @param {bigint|number|string} [args.playerPool] optional v4 player pool override (otherwise descriptor.playerPool)
 * @param {bigint|number|string} [args.expectedTotalFee] optional v4 EVM platform fee override
 * @param {bigint|number|string} [args.expectedChainTotalFee] optional expected EndBlock totalFee
 * @returns {{ chainId: string, contract: string, descriptorJson: object, settlement: object, digest: string, stateRoot: string }}
 */
export function buildBrowserSettlementBundle({
  descriptor,
  payload,
  stateRoot,
  chainId,
  contract,
  rewardScale,
  playerPool,
  expectedTotalFee,
  expectedChainTotalFee,
} = {}) {
  if (!descriptor || typeof descriptor !== 'object') throw new TypeError('descriptor is required');
  if (!payload || typeof payload !== 'object') throw new TypeError('settlement payload is required');
  const cid = normalizeChainId(chainId);
  const contractHex = normalizeContract(contract);
  const scale = normalizeScale(rewardScale);
  const stateRootHex = normalizeStateRoot(stateRoot);
  const settlement = buildEvmSettlement({
    descriptor,
    settlement: payload,
    stateRoot: stateRootHex,
    rewardScale: scale,
    playerPool,
    expectedTotalFee,
    expectedChainTotalFee,
  });
  const digestHex = settlementDigestHex({ chainId: cid, contract: contractHex, settlement });
  if (!/^[0-9a-f]{64}$/.test(digestHex)) throw new Error('unexpected settlement digest encoding');
  return {
    chainId: cid.toString(),
    contract: contractHex,
    descriptorJson: descriptorToJson(descriptor),
    settlement,
    digest: '0x' + digestHex,
    stateRoot: stateRootHex,
  };
}

/**
 * Sign a settlement digest with a miner's dev-only settlement private key.
 * Deterministic (RFC 6979) and canonical low-s, byte-for-byte identical to
 * the Node relayer's `signDigestHex` output.
 *
 * @param {{ digest: string, privateKey: string|Uint8Array }} args
 * @returns {{ signature: string, signer: string }}
 */
export function signBrowserSettlement({ digest, privateKey } = {}) {
  if (typeof digest !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(digest)) {
    throw new RangeError('digest must be a 0x-prefixed 32-byte hex string');
  }
  if (privateKey === undefined || privateKey === null) throw new TypeError('privateKey is required');
  const signature = signDigestHex(privateKey, digest);
  const signer = String(addressFromPrivateKey(privateKey)).toLowerCase();
  return { signature, signer };
}

/**
 * Plain JSON-friendly export of a bundle + collected signatures (bigints as
 * decimal strings, signer addresses lowercase). Suitable for clipboard / file
 * output and for later auditing against chain state.
 */
export function settlementExportObject(bundle, sigs = {}) {
  if (!bundle || typeof bundle !== 'object' || !bundle.settlement) throw new TypeError('bundle is required');
  const s = bundle.settlement;
  const sigOut = {};
  for (const [addr, sig] of Object.entries(sigs || {})) {
    sigOut[String(addr).toLowerCase()] = String(sig);
  }
  return {
    version: 1,
    chainId: Number(bundle.chainId),
    contract: bundle.contract,
    digest: bundle.digest,
    stateRoot: bundle.stateRoot,
    descriptor: bundle.descriptorJson,
    settlement: {
      sessionId: s.sessionId,
      lastEpoch: s.lastEpoch,
      lastBlockHash: s.lastBlockHash,
      stateRoot: s.stateRoot,
      headerRoot: s.headerRoot,
      rewards: s.rewards.map((v) => v.toString()),
      prize: s.prize.toString(),
      totalFee: s.totalFee.toString(),
      winner: s.winner,
      result: s.result,
    },
    sigs: sigOut,
  };
}

/** Pretty-printed JSON string for a bundle + signatures (bigint-safe). */
export function settlementExportJson(bundle, sigs = {}) {
  return JSON.stringify(settlementExportObject(bundle, sigs), null, 2);
}