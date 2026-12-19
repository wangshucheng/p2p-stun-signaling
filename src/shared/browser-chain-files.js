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
  'consensus-config.js',
  'consensus-sync.js',
  // 玩家交易接收 + 矿工环形 gossip 重传 mixin（从 consensus.js 拆出）
  'consensus-gossip.js',
  // EndBlock 结算 / finality / 心跳 mixin（从 consensus.js 拆出，MinerNode 继承它）
  'consensus-finality.js',
  'consensus.js',
  'transport.js',
  'keys-pure.js',
  'miner-runtime.js',
  'room-chain-config.js',
  'room-chain-messaging.js',
  'room-chain.js',
  'client.js',
  'party-input.js',
  'cross-peer-input.js',
  'planner.js',
  'player-envelope.js',
  // 结算载荷编解码 + 跨端输入摘要链（从 duel-match.js 拆出，duel-match.js 原样 re-export）
  'duel-payload.js',
  'duel-match.js',
  // EVM 结算编码 + 纯 JS secp256k1（room-chain 的 miners[].settleAddress 依赖它们，浏览器内也可直接签 settlement）
  'secp256k1.js',
  'evm-settlement.js',
  'evm-tx.js',
  // 浏览器端结算签名面板：纯数据 descriptor 序列化 + 结算 bundle/digest/签名导出。
  // 注意：evm-relayer.js（RPC 发送/交易签名/管理入口）**不**下发浏览器，只允许纯编码/签名原语。
  'evm-descriptor.js',
  'evm-browser-settlement.js',
];