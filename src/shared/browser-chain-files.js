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
  // EVM 结算编码 + 纯 JS secp256k1（room-chain 的 miners[].settleAddress 依赖它们，浏览器内也可直接签 settlement）
  'secp256k1.js',
  'evm-settlement.js',
  'evm-tx.js',
  // 浏览器端结算签名面板：descriptorToJson + 结算 bundle/digest/签名导出。
  // evm-relayer.js 只用 fetch/AbortController/globalThis，无 Node 内建依赖；
  // 浏览器里只把它当纯编码/JSON 工具用，绝不保存真实资产私钥（演示钥由 roomId 推导，dev-only）。
  'evm-relayer.js',
  'evm-browser-settlement.js',
];