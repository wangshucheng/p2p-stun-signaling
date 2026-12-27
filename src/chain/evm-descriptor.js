/**
 * Pure-data descriptor serialization for EVM settlement (browser-safe pure helper, Node + browser).
 *
 * Carries only plain data needed by buildEvmSettlement / buildOpenParams:
 * function fields (keyPairFor* / settleKeyForMiner) are dropped and private keys
 * never enter the JSON. `miners[i].settleAddress` is kept (the dev-only
 * secp256k1 address derived per miner seat by room-chain.js).
 *
 * Schema versions:
 *  - version 1: legacy Duel descriptor (no seatWallets). Optional v4 amount fields may be
 *    present and are validated as uint128 on round-trip.
 *  - version 4: multi-seat v4 descriptor with seatWallets[8], humanCount, stakePerPlayer,
 *    playerPool, totalFee, feeCreate, feeJoin (and optional rewardBudget, nonzeroMask).
 *    Validated by validateEvmDescriptor / validate. Legacy version 1 JSON files that
 *    already carry seatWallets are still accepted and validated for v4 invariants.
 */
import { bytesToHex, hexToBytes } from './bytes.js';

export const V4_AMOUNT_FIELDS = Object.freeze([
  'stakePerPlayer', 'playerPool', 'totalFee', 'feeCreate', 'feeJoin', 'rewardBudget',
]);
const V4_CORE_POOL_FIELDS = Object.freeze(['stakePerPlayer', 'playerPool', 'totalFee', 'feeCreate', 'feeJoin']);
const UINT128_LIMIT = 1n << 128n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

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

function parseUint128(value, name) {
  if (value === undefined || value === null) {
    throw new RangeError(`descriptor.${name} must be a non-negative uint128 integer`);
  }
  let n;
  try {
    n = BigInt(String(value));
  } catch {
    throw new RangeError(`descriptor.${name} must be a non-negative uint128 integer`);
  }
  if (n < 0n || n >= UINT128_LIMIT) {
    throw new RangeError(`descriptor.${name} must be a non-negative uint128 integer (< 2^128)`);
  }
  return n;
}

function parseOptionalUint(value, name) {
  if (value === undefined || value === null) return undefined;
  return parseUint128(value, name);
}

function normalizeSeatWalletsList(list) {
  if (!Array.isArray(list) || list.length !== 8) {
    throw new RangeError('descriptor.seatWallets must have 8 addresses');
  }
  const seatWallets = list.map((w, i) => normalizeAddress(w, `seatWallets[${i}]`));
  const seen = new Set();
  let nonzeroCount = 0;
  let maskBig = 0n;
  for (let i = 0; i < 8; i += 1) {
    const addr = seatWallets[i];
    if (addr === ZERO_ADDRESS) continue;
    if (seen.has(addr)) throw new RangeError(`descriptor.seatWallets duplicate non-zero address ${addr}`);
    seen.add(addr);
    nonzeroCount += 1;
    maskBig |= (1n << BigInt(i));
  }
  return { seatWallets, humanCountFromSeats: nonzeroCount, maskBig };
}

function parseHumanCount(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string' && !/^\d+$/.test(value)) {
    throw new RangeError('descriptor.humanCount must be an integer in 1..8');
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 8) {
    throw new RangeError('descriptor.humanCount must be an integer in 1..8');
  }
  return n;
}

/**
 * Validate a v4 multi-seat descriptor (or JSON object) against Spec §11.5 invariants.
 * Returns normalized `{ seatWallets, humanCount, nonzeroMask, amounts }` (amounts are BigInt).
 */
export function validateEvmDescriptor(json, { requireFields = true } = {}) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new TypeError('descriptor must be an object');
  const seats = normalizeSeatWalletsList(json.seatWallets);
  if (requireFields && (json.humanCount === undefined || json.humanCount === null)) {
    throw new RangeError('descriptor.humanCount is required for v4 descriptor');
  }
  const humanCount = parseHumanCount(json.humanCount, seats.humanCountFromSeats);
  if (humanCount < 1 || humanCount > 8 || humanCount !== seats.humanCountFromSeats) {
    throw new RangeError('descriptor.humanCount must be in 1..8 and equal the non-zero seatWallets count');
  }
  if (json.nonzeroMask !== undefined && json.nonzeroMask !== null) {
    let maskVal;
    try { maskVal = BigInt(String(json.nonzeroMask)); } catch { throw new RangeError('descriptor.nonzeroMask must be an integer bitmask'); }
    if (maskVal !== seats.maskBig) throw new RangeError('descriptor.nonzeroMask does not match seatWallets non-zero bitmask');
  }

  const amounts = {};
  for (const field of V4_CORE_POOL_FIELDS) {
    if (requireFields) amounts[field] = parseUint128(json[field], field);
    else {
      const n = parseOptionalUint(json[field], field);
      if (n !== undefined) amounts[field] = n;
    }
  }
  const rb = parseOptionalUint(json.rewardBudget, 'rewardBudget');
  if (rb !== undefined) amounts.rewardBudget = rb;

  if (amounts.stakePerPlayer !== undefined && amounts.stakePerPlayer * 8n >= UINT128_LIMIT) {
    throw new RangeError('descriptor.stakePerPlayer * 8 must fit in uint128');
  }
  if (amounts.playerPool !== undefined && amounts.stakePerPlayer !== undefined
    && amounts.playerPool !== BigInt(humanCount) * amounts.stakePerPlayer) {
    throw new RangeError('descriptor.playerPool must equal humanCount * stakePerPlayer');
  }
  if (amounts.totalFee !== undefined && amounts.feeCreate !== undefined && amounts.feeJoin !== undefined
    && amounts.totalFee !== amounts.feeCreate + BigInt(humanCount - 1) * amounts.feeJoin) {
    throw new RangeError('descriptor.totalFee must equal feeCreate + (humanCount - 1) * feeJoin');
  }

  return { seatWallets: seats.seatWallets, humanCount, nonzeroMask: Number(seats.maskBig), amounts };
}

export { validateEvmDescriptor as validate };

function writeV4Fields(out, v, { stringAmounts = false, includeMask = false } = {}) {
  out.seatWallets = v.seatWallets;
  out.humanCount = v.humanCount;
  if (includeMask) out.nonzeroMask = v.nonzeroMask;
  for (const field of V4_AMOUNT_FIELDS) {
    if (v.amounts[field] !== undefined) {
      out[field] = stringAmounts ? v.amounts[field].toString() : v.amounts[field];
    }
  }
  return out;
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

  if (descriptor.seatWallets !== undefined && descriptor.seatWallets !== null) {
    if (!Array.isArray(descriptor.seatWallets)) throw new RangeError('descriptor.seatWallets must have 8 addresses');
    const seats = normalizeSeatWalletsList(descriptor.seatWallets);
    const humanCount = parseHumanCount(descriptor.humanCount, seats.humanCountFromSeats);
    const stakePerPlayer = parseUint128(descriptor.stakePerPlayer, 'stakePerPlayer');
    const feeCreate = parseUint128(descriptor.feeCreate, 'feeCreate');
    const feeJoin = parseUint128(descriptor.feeJoin, 'feeJoin');
    const playerPool = descriptor.playerPool !== undefined && descriptor.playerPool !== null
      ? parseUint128(descriptor.playerPool, 'playerPool')
      : BigInt(humanCount) * stakePerPlayer;
    const totalFee = descriptor.totalFee !== undefined && descriptor.totalFee !== null
      ? parseUint128(descriptor.totalFee, 'totalFee')
      : feeCreate + BigInt(humanCount - 1) * feeJoin;
    const candidate = {
      seatWallets: seats.seatWallets,
      humanCount,
      nonzeroMask: descriptor.nonzeroMask !== undefined && descriptor.nonzeroMask !== null ? descriptor.nonzeroMask : Number(seats.maskBig),
      stakePerPlayer: String(stakePerPlayer),
      playerPool: String(playerPool),
      totalFee: String(totalFee),
      feeCreate: String(feeCreate),
      feeJoin: String(feeJoin),
      ...(descriptor.rewardBudget !== undefined && descriptor.rewardBudget !== null
        ? { rewardBudget: String(parseUint128(descriptor.rewardBudget, 'rewardBudget')) } : {}),
    };
    const v = validateEvmDescriptor(candidate, { requireFields: true });
    out.version = 4;
    return writeV4Fields(out, v, { stringAmounts: true, includeMask: true });
  }

  for (const field of V4_AMOUNT_FIELDS) {
    const n = parseOptionalUint(descriptor[field], field);
    if (n !== undefined) out[field] = n.toString();
  }
  return out;
}

/** Inverse of descriptorToJson(): shape accepted by buildEvmSettlement / buildOpenParams. */
export function descriptorFromJson(json) {
  if (!json || typeof json !== 'object') throw new TypeError('descriptor JSON must be an object');
  if (json.version !== undefined && json.version !== 1 && json.version !== 4) {
    throw new RangeError('descriptor.version must be 1 or 4');
  }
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
  const base = {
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
  };

  const isV4 = json.version === 4;
  if (isV4 && (!Array.isArray(json.seatWallets) || json.seatWallets.length !== 8)) {
    throw new RangeError('version 4 descriptor requires seatWallets with 8 addresses');
  }
  if (json.seatWallets !== undefined && json.seatWallets !== null) {
    if (!Array.isArray(json.seatWallets) || json.seatWallets.length !== 8) {
      throw new RangeError('descriptor.seatWallets must have 8 addresses');
    }
    const candidate = { seatWallets: json.seatWallets, humanCount: json.humanCount, nonzeroMask: json.nonzeroMask };
    for (const field of V4_AMOUNT_FIELDS) candidate[field] = json[field];
    const v = validateEvmDescriptor(candidate, { requireFields: isV4 });
    const out = { ...base };
    return writeV4Fields(out, v, { stringAmounts: false, includeMask: false });
  }

  const out = { ...base };
  for (const field of V4_AMOUNT_FIELDS) {
    const n = parseOptionalUint(json[field], field);
    if (n !== undefined) out[field] = n;
  }
  return out;
}
