/**
 * Pure-data descriptor serialization for EVM settlement (browser-safe).
 *
 * Carries only plain data needed by buildEvmSettlement / buildOpenParams:
 * function fields (keyPairFor* / settleKeyForMiner) are dropped and private keys
 * never enter the JSON. `miners[i].settleAddress` is kept (the dev-only
 * secp256k1 address derived per miner seat by room-chain.js).
 */
import { bytesToHex, hexToBytes } from './bytes.js';

function normalizeSid(sid) {
  let hex;
  if (typeof sid === 'string') hex = sid.replace(/^0x/i, '');
  else if (sid instanceof Uint8Array) hex = bytesToHex(sid);
  else throw new TypeError('sid must be hex string or 16-byte Uint8Array');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new RangeError('sid must be 16 bytes hex');
  return hex.toLowerCase();
}

function normalizeAddress(value, name) {
  let hex;
  if (typeof value === 'string') hex = value.replace(/^0x/i, '');
  else if (value instanceof Uint8Array) hex = bytesToHex(value);
  else throw new TypeError(`${name} must be a 20-byte address`);
  if (!/^[0-9a-fA-F]{40}$/.test(hex)) throw new RangeError(`${name} must be a 20-byte address`);
  return '0x' + hex.toLowerCase();
}

function parseOptionalUint(value, name) {
  if (value === undefined || value === null) return undefined;
  try {
    const n = BigInt(String(value));
    if (n < 0n || n >= (1n << 256n)) throw new RangeError();
    return n;
  } catch {
    throw new RangeError(`descriptor.${name} must be a non-negative integer`);
  }
}

/** Serialize a room-chain descriptor to a plain JSON object (no private keys). */
export function descriptorToJson(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') throw new TypeError('descriptor is required');
  const hexField = (value, length, name) => {
    const bytes = value instanceof Uint8Array ? value : hexToBytes(value);
    if (bytes.length !== length) throw new RangeError(`${name} must be ${length} bytes`);
    return bytesToHex(bytes);
  };
  const rewardPerEpoch = descriptor.params && descriptor.params.rewardPerEpoch !== undefined
    ? descriptor.params.rewardPerEpoch
    : descriptor.rewardPerEpoch;
  const out = {
    version: 1,
    sessionIdHex: hexField(descriptor.sessionIdHex, 16, 'sessionIdHex'),
    rulesHash: hexField(descriptor.rulesHash, 32, 'rulesHash'),
    genesisHashHex: hexField(descriptor.genesisHashHex, 32, 'genesisHashHex'),
    rewardPerEpoch: rewardPerEpoch !== undefined && rewardPerEpoch !== null ? Number(rewardPerEpoch) : 0,
    escrowRef: descriptor.escrowRef !== undefined ? descriptor.escrowRef : null,
    players: (descriptor.players || []).map((p) => ({ id: Number(p.id), peerId: p.peerId ?? null })),
    miners: (descriptor.miners || []).map((m) => ({
      id: Number(m.id),
      peerId: m.peerId ?? null,
      settleAddress: m.settleAddress ?? null,
    })),
  };
  // Optional v4 settlement fields (multi-seat pool). Absent fields are omitted so legacy
  // JSON keeps its exact shape and pre-v4 descriptors still deserialize.
  if (Array.isArray(descriptor.seatWallets)) {
    if (descriptor.seatWallets.length !== 8) throw new RangeError('descriptor.seatWallets must have 8 addresses');
    out.seatWallets = descriptor.seatWallets.map((w, i) => normalizeAddress(w, `seatWallets[${i}]`));
  }
  for (const field of ['stakePerPlayer', 'playerPool', 'totalFee', 'feeCreate', 'feeJoin', 'rewardBudget']) {
    if (descriptor[field] !== undefined && descriptor[field] !== null) {
      const n = parseOptionalUint(descriptor[field], field);
      out[field] = n.toString();
    }
  }
  return out;
}

/** Inverse of descriptorToJson(): shape accepted by buildEvmSettlement / buildOpenParams. */
export function descriptorFromJson(json) {
  if (!json || typeof json !== 'object') throw new TypeError('descriptor JSON must be an object');
  const sessionIdHex = normalizeSid(json.sessionIdHex);
  const genesisHashHex = String(json.genesisHashHex || '').replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(genesisHashHex)) throw new RangeError('descriptor.genesisHashHex must be 32 bytes hex');
  const rulesHashIn = json.rulesHash ?? null;
  const rulesHash = rulesHashIn
    ? hexToBytes(String(rulesHashIn).replace(/^0x/i, ''))
    : null;
  if (rulesHash && rulesHash.length !== 32) throw new RangeError('descriptor.rulesHash must be 32 bytes hex');
  const rewardPerEpoch = json.rewardPerEpoch ?? json.params?.rewardPerEpoch ?? 0;
  if (!Number.isSafeInteger(Number(rewardPerEpoch)) || Number(rewardPerEpoch) < 0) {
    throw new RangeError('descriptor.rewardPerEpoch must be a non-negative integer');
  }
  return {
    sessionIdHex,
    rulesHash,
    genesisHashHex,
    params: { rewardPerEpoch: Number(rewardPerEpoch) },
    escrowRef: json.escrowRef ?? null,
    players: Array.isArray(json.players) ? json.players : [],
    miners: (Array.isArray(json.miners) ? json.miners : []).map((m) => ({
      id: Number(m.id),
      peerId: m.peerId ?? null,
      settleAddress: m.settleAddress ?? null,
    })),
    ...optionalV4Fields(json),
  };
}

function optionalV4Fields(json) {
  const out = {};
  if (json.seatWallets !== undefined && json.seatWallets !== null) {
    if (!Array.isArray(json.seatWallets) || json.seatWallets.length !== 8) {
      throw new RangeError('descriptor.seatWallets must have 8 addresses');
    }
    out.seatWallets = json.seatWallets.map((w, i) => normalizeAddress(w, `seatWallets[${i}]`));
  }
  for (const field of ['stakePerPlayer', 'playerPool', 'totalFee', 'feeCreate', 'feeJoin', 'rewardBudget']) {
    const n = parseOptionalUint(json[field], field);
    if (n !== undefined) out[field] = n;
  }
  return out;
}