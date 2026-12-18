/**
 * Browser-safe player transaction envelopes carried over PartyMesh.
 *
 * Player transactions are signed protocol messages (TX_COMMIT / TX_REVEAL) sent by
 * the two on-chain players to all four miners. They travel as a small JSON envelope
 * on the PartyMesh data channel (`__chainTx`), separate from the binary miner
 * transport envelope (`__chainMsg`) used by MeshChainTransport.
 *
 * Miners acknowledge accepted/duplicate player transactions back to the sender via
 * a separate `__chainTxAck` envelope. The ACK is an unsigned application-layer
 * delivery hint used only to stop redundant retries and target unacknowledged peers;
 * it never replaces protocol signature verification or miner gossip and cannot
 * affect consensus safety if forged, lost or suppressed.
 */
import { bytesToHex, hexToBytes } from './bytes.js';

export const PLAYER_TX_ENVELOPE_KEY = '__chainTx';
export const PLAYER_TX_ENVELOPE_VERSION = 1;
export const PLAYER_TX_ACK_KEY = '__chainTxAck';
export const PLAYER_TX_ACK_VERSION = 1;
/** Largest valid TX_REVEAL = 105 byte overhead + 65535 byte payload. */
export const MAX_PLAYER_TX_BYTES = 105 + 65535;
const TX_COMMIT_TYPE = 0x02;
const TX_REVEAL_TYPE = 0x03;
const TX_COMMIT_MIN_BYTES = 119;
const TX_REVEAL_MIN_BYTES = 105;
const SESSION_HEX_RE = /^[0-9a-f]{32}$/;
const HASH_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Parse the signed protocol header shared by TX_COMMIT and TX_REVEAL.
 * Returns null for anything that is not a well-formed player transaction header.
 */
export function parsePlayerTxHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < TX_REVEAL_MIN_BYTES) return null;
  if (bytes[0] !== 1) return null;
  const type = bytes[1];
  let kind;
  if (type === TX_COMMIT_TYPE) {
    if (bytes.length !== TX_COMMIT_MIN_BYTES) return null;
    kind = 'commit';
  } else if (type === TX_REVEAL_TYPE) {
    kind = 'reveal';
    const payloadLen = bytes[23] | (bytes[24] << 8);
    if (bytes.length !== TX_REVEAL_MIN_BYTES + payloadLen) return null;
  } else {
    return null;
  }
  const sessionIdHex = bytesToHex(bytes.slice(2, 18));
  const epoch = (bytes[18] | (bytes[19] << 8) | (bytes[20] << 16) | (bytes[21] << 24)) >>> 0;
  const playerId = bytes[22];
  if (playerId !== 0 && playerId !== 1) return null;
  return { version: 1, type, kind, sessionIdHex, epoch, playerId };
}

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

/** Encode a miner's application-layer ACK hint for one accepted player tx. */
export function encodePlayerTxAck({ sessionIdHex, epoch, playerId, kind, txHashHex, minerId }) {
  if (typeof sessionIdHex !== 'string' || !SESSION_HEX_RE.test(sessionIdHex)) {
    throw new TypeError('sessionIdHex must be 16-byte lowercase hex');
  }
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) {
    throw new RangeError('epoch must be uint32');
  }
  if (playerId !== 0 && playerId !== 1) throw new RangeError('playerId must be 0 or 1');
  if (kind !== 'commit' && kind !== 'reveal') throw new RangeError('kind must be commit or reveal');
  if (typeof txHashHex !== 'string' || !HASH_HEX_RE.test(txHashHex)) {
    throw new TypeError('txHashHex must be 32-byte lowercase hex');
  }
  if (!Number.isInteger(minerId) || minerId < 0 || minerId > 255) {
    throw new RangeError('minerId must be an integer in 0..255');
  }
  return {
    [PLAYER_TX_ACK_KEY]: {
      v: PLAYER_TX_ACK_VERSION,
      s: sessionIdHex,
      e: epoch,
      p: playerId,
      k: kind,
      h: txHashHex,
      m: minerId,
    },
  };
}

export function hasPlayerTxAckEnvelope(data) {
  return !!data && typeof data === 'object' && !Array.isArray(data)
    && Object.prototype.hasOwnProperty.call(data, PLAYER_TX_ACK_KEY);
}

/** Strictly decode a player tx ACK envelope; returns normalized fields or null. */
export function decodePlayerTxAckEnvelope(data) {
  if (!hasPlayerTxAckEnvelope(data)) return null;
  const inner = data[PLAYER_TX_ACK_KEY];
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return null;
  if (inner.v !== PLAYER_TX_ACK_VERSION) return null;
  if (typeof inner.s !== 'string' || !SESSION_HEX_RE.test(inner.s)) return null;
  if (!Number.isInteger(inner.e) || inner.e < 0 || inner.e > 0xffffffff) return null;
  if (inner.p !== 0 && inner.p !== 1) return null;
  if (inner.k !== 'commit' && inner.k !== 'reveal') return null;
  if (typeof inner.h !== 'string' || !HASH_HEX_RE.test(inner.h)) return null;
  if (!Number.isInteger(inner.m) || inner.m < 0 || inner.m > 255) return null;
  return {
    version: PLAYER_TX_ACK_VERSION,
    sessionIdHex: inner.s,
    epoch: inner.e,
    playerId: inner.p,
    kind: inner.k,
    txHashHex: inner.h,
    minerId: inner.m,
  };
}
