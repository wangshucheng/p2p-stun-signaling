/**
 * Explicit browser-safe allowlist of `src/chain` modules.
 *
 * Used by both the static-site builder and the signaling server's `/chain/`
 * static route so Node-only modules (keys.js, simulation.js, ledger*.js,
 * replay.js) are never published or served as browser assets.
 */
export const BROWSER_CHAIN_FILES = [
  'bytes.js',
  'blake3.js',
  'fixed.js',
  'rng.js',
  'state.js',
  'core.js',
  'protocol.js',
  'params.js',
  'finality-outbox.js',
  'consensus.js',
  'transport.js',
  'keys-pure.js',
  'miner-runtime.js',
  'room-chain.js',
  'client.js',
  'party-input.js',
  'cross-peer-input.js',
  'planner.js',
  'player-envelope.js',
  'duel-match.js',
];