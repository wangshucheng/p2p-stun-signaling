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
  'verify-cache.js',
  // N 玩家派对链原生执行：棋盘/小游戏负载编解码（纯字节、无 node 依赖）
  'party-payload.js',
  // N 玩家派对确定性状态机（依赖上面 party-payload.js 与共享模拟器/机器人策略，无 node 依赖）
  'party-engine.js',
  // 端点路由与多矿工网络隔离（同一页面多个虚拟矿工各自独立 VirtualMinerMesh + MinerBusRouter）
  'party-router.js',
  // 同一页面多矿工宿主 LocalMinerSet（随机密钥仅留本页，MinerRuntime 隔离 mesh）
  'party-miner-host.js',
  // 玩家 commit/reveal 打包与重试驱动（每个 epoch 冻结一份 TX 计划）
  'party-player-driver.js',
  // PartyWorkerHost：Worker 内总控（矿工总线、创世签名、玩家驱动、区块中继与结算请求）
  'party-worker-core.js',
];