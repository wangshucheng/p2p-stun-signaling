/**
 * Memoized wrapper around a pure signature-verification function.
 *
 * Ed25519 verification is expensive and the consensus layer may re-verify the
 * same (pubkey, message, signature) tuple many times (gossip retransmits,
 * replay, sync). This module caches results keyed by
 * `blake3(pubkey || msg || sig)` in a bounded O(1) LRU map. Only the boolean
 * outcome is cached; inputs are never mutated.
 */
import { blake3 } from './blake3.js';
import { bytesToHex, concatBytes } from './bytes.js';

/**
 * @template {(pubkeyBytes: Uint8Array, msgBytes: Uint8Array, sigBytes: Uint8Array) => boolean} V
 * @param {V} baseVerify
 * @param {{ maxEntries?: number }} [options]
 * @returns {V & { stats: () => { hits: number, misses: number, size: number } }}
 */
export function makeCachedVerify(baseVerify, { maxEntries = 16384 } = {}) {
  if (typeof baseVerify !== 'function') throw new RangeError('baseVerify must be a function');
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new RangeError('maxEntries must be a positive integer');
  }
  /** @type {Map<string, boolean>} */
  const cache = new Map();
  let hits = 0;
  let misses = 0;

  /**
   * @param {Uint8Array} pubkeyBytes
   * @param {Uint8Array} msgBytes
   * @param {Uint8Array} sigBytes
   * @returns {boolean}
   */
  function cachedVerify(pubkeyBytes, msgBytes, sigBytes) {
    const key = bytesToHex(blake3(concatBytes(pubkeyBytes, msgBytes, sigBytes)));
    if (cache.has(key)) {
      hits += 1;
      const value = /** @type {boolean} */ (cache.get(key));
      // Move to most-recently-used position.
      cache.delete(key);
      cache.set(key, value);
      return value;
    }
    misses += 1;
    const result = baseVerify(pubkeyBytes, msgBytes, sigBytes) === true;
    cache.set(key, result);
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return result;
  }

  cachedVerify.stats = () => ({ hits, misses, size: cache.size });
  return /** @type {V & { stats: () => { hits: number, misses: number, size: number } }} */ (cachedVerify);
}