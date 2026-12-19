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
  return {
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
  };
}