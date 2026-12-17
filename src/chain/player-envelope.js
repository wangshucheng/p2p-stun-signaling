/**
 * Browser-safe player transaction envelope carried over PartyMesh.
 *
 * Player transactions are signed protocol messages (TX_COMMIT / TX_REVEAL) sent by
 * the two on-chain players to all four miners. They travel as a small JSON envelope
 * on the PartyMesh data channel (`__chainTx`), separate from the binary miner
 * transport envelope (`__chainMsg`) used by MeshChainTransport.
 */
import { bytesToHex, hexToBytes } from './bytes.js';

export const PLAYER_TX_ENVELOPE_KEY = '__chainTx';
export const PLAYER_TX_ENVELOPE_VERSION = 1;
/** Largest valid TX_REVEAL = 105 byte overhead + 65535 byte payload. */
export const MAX_PLAYER_TX_BYTES = 105 + 65535;

export function encodePlayerTxEnvelope(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new TypeError('player tx bytes must be a non-empty Uint8Array');
  }
  if (bytes.length > MAX_PLAYER_TX_BYTES) {
    throw new RangeError(`player tx too large: ${bytes.length} > ${MAX_PLAYER_TX_BYTES}`);
  }
  return { [PLAYER_TX_ENVELOPE_KEY]: { v: PLAYER_TX_ENVELOPE_VERSION, d: bytesToHex(bytes) } };
}

export function hasPlayerTxEnvelope(data) {
  return !!data && typeof data === 'object' && !Array.isArray(data)
    && Object.prototype.hasOwnProperty.call(data, PLAYER_TX_ENVELOPE_KEY);
}

/** Strictly decode a player tx envelope; returns a Uint8Array or null for malformed input. */
export function decodePlayerTxEnvelope(data) {
  if (!hasPlayerTxEnvelope(data)) return null;
  const inner = data[PLAYER_TX_ENVELOPE_KEY];
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return null;
  if (inner.v !== PLAYER_TX_ENVELOPE_VERSION) return null;
  if (typeof inner.d !== 'string' || inner.d.length === 0 || inner.d.length % 2 !== 0) return null;
  if (inner.d.length > MAX_PLAYER_TX_BYTES * 2) return null;
  if (!/^[0-9a-f]+$/.test(inner.d)) return null;
  try {
    return hexToBytes(inner.d);
  } catch {
    return null;
  }
}