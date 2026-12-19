/**
 * Browser-safe room-chain constants and deterministic dev key derivation
 * (extracted from room-chain.js; PoC-only keys derived from public roomId).
 */
import { blake3 } from './blake3.js';
import { bytesToHex, utf8 } from './bytes.js';
import { addressFromPrivateKey, SECP256K1_N } from './secp256k1.js';
import { DEFAULT_CHAIN_PARAMS } from './params.js';

export const ROOM_CHAIN_MINERS = 4;
export const ROOM_CHAIN_DOMAIN = 'pummel-chain.room.v1';
/**
 * Room demo duel params: wide commit/reveal windows (Wc=3000ms, Wr=3000ms) so
 * 100ms browser ticks, real game UI setup/rendering stalls (~1s on the host),
 * cross-peer input handshakes and PartyMesh direct/relay jitter still land
 * player transactions inside the active window. A lagging player-seat miner
 * can enter epoch E up to about one vote timeout after the other three, so Wr
 * must cover that skew or the quorum finalizes E without its reveal.
 * Propose/vote deadlines are also widened (4000ms) to cover the reliable
 * envelope's full retry + forced relay fallback budget (and occasional
 * guest<->guest direct-link loss falling back to host relay) under 4-page
 * headless browser CPU contention.
 * Used automatically by RoomChainSession when autoMatch=true and no explicit
 * params were supplied.
 */
export const ROOM_DUEL_PARAMS = Object.freeze({
  ...DEFAULT_CHAIN_PARAMS,
  k: 4,
  wcMs: 3000,
  wrMs: 3000,
  proposeTimeoutMs: 4000,
  voteTimeoutMs: 4000,
  heartbeatTimeoutMs: 3000,
  commitReveal: true,
  turnBased: false,
});

export function normalizePeerIds(peers) {
  if (!Array.isArray(peers)) throw new TypeError('peerIds must be an array');
  const unique = new Set();
  for (const entry of peers) {
    const peerId = typeof entry === 'string' ? entry : (entry && typeof entry === 'object' ? entry.peerId : null);
    if (typeof peerId !== 'string' || peerId.length < 1) {
      throw new TypeError('peerIds entries must be non-empty strings or objects with peerId');
    }
    unique.add(peerId);
  }
  return [...unique].sort();
}

/** Deterministic dev-only 32-byte seed bound to roomId and label. */
export function roomChainSeed(roomId, label) {
  if (typeof roomId !== 'string' || roomId.length < 1) throw new TypeError('roomId must be a non-empty string');
  if (typeof label !== 'string' || label.length < 1) throw new TypeError('label must be a non-empty string');
  return blake3(utf8(`${ROOM_CHAIN_DOMAIN}:${roomId}:${label}`));
}

const SETTLE_KEY_CACHE = new Map();
const SETTLE_KEY_CACHE_LIMIT = 512;

/**
 * Deterministic dev-only secp256k1 settlement private key for a miner seat
 * (0x + 64 hex). Uses its own domain label so it never shares material with
 * the Ed25519 miner/player keys. PoC only: every room peer can re-derive it.
 */
export function roomChainSettleKey(roomId, minerId, peerId = '', attempt = 0) {
  if (typeof roomId !== 'string' || roomId.length < 1) throw new TypeError('roomId must be a non-empty string');
  if (!Number.isInteger(minerId) || minerId < 0 || minerId >= ROOM_CHAIN_MINERS) {
    throw new RangeError(`miner id must be an integer in 0..${ROOM_CHAIN_MINERS - 1}`);
  }
  for (let i = attempt; i < attempt + 8; i += 1) {
    const digest = blake3(utf8(`${ROOM_CHAIN_DOMAIN}:${roomId}:settle:${minerId}:${peerId}:${i}`));
    const scalar = BigInt('0x' + bytesToHex(digest)) % SECP256K1_N;
    if (scalar !== 0n) return '0x' + scalar.toString(16).padStart(64, '0');
  }
  throw new Error('failed to derive settle key');
}

/** Cached derive: private key hex + EVM address for (roomId, minerId, peerId). */
export function deriveSettleKey(roomId, minerId, peerId) {
  const cacheKey = `${roomId}\u0000${minerId}\u0000${peerId}`;
  const cached = SETTLE_KEY_CACHE.get(cacheKey);
  if (cached) return cached;
  const privateKeyHex = roomChainSettleKey(roomId, minerId, peerId);
  const entry = { privateKeyHex, address: addressFromPrivateKey(privateKeyHex) };
  if (SETTLE_KEY_CACHE.size >= SETTLE_KEY_CACHE_LIMIT) SETTLE_KEY_CACHE.clear();
  SETTLE_KEY_CACHE.set(cacheKey, entry);
  return entry;
}
