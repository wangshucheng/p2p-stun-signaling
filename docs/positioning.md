# 项目定位声明（一页纸）

> 状态：2026-12-19，适用于 `main`（v2.0.0）。本页是定位裁决：仓库同时存在两条产品线，边界不得混淆。

## 1. 一句话定位

**双轨仓库：**

- **A. 可玩的派对游戏（主线产品）**：Pummel Party 风格联机 / 本地同屏桌游，零运行时依赖；星型 WebRTC P2P（房主权威）+ 信令中继兜底，单实例信令服务即可部署（单房间 1–8 人 + 观战）。
- **B. 链 / 账本 / EVM 结算参考栈（研究与会话演示，不是生产级金融基础设施）**：锁步对战链 v2.0（2 玩家 + 4 矿工 PoA+BFT，3-of-4）、Raft + PostgreSQL 账本、最小 EVM L2 结算合约 `PummelSettlement`（**积分托管版**：只托管内部不可转让积分，不持有 ETH/ERC-20，owner 演示水龙头 `mintPoints`；Base Sepolia 只读预检就绪，未审计、未上真网）。

**判定规则**：任何「能上线 / 能接真钱 / 能免信任」的主张只适用于 A 线；B 线的一切结论都带「参考实现 / 演示」限定词，直到满足 §5 红线的前置条件。

## 2. 能做什么（均有测试或门禁佐证）

| 能力 | 证据 |
| --- | --- |
| 8 人线上联机、本地同屏 1–4 人 + 机器人、观战、回放导出/导入、房主刷新恢复与房主离开接管、踢人封禁、移动端触控、音效/动效预算 | `npm test` 全量单测/集成测；CI `e2e:browser` / `e2e:multi` / `e2e:motion` |
| 1000 局确定性门禁：Node 跨 OS（Ubuntu/Windows/macOS）与无头 Chrome Web 运行时同 digest | CI `lockstep-chain-determinism` job 与 `test` job |
| 4 浏览器真实页面 `?chain=1&duel=1` 自动对局 → EndBlock ≥3 签验签 → Node 账本激活/结算/幂等 | `npm run e2e:chain`（`chain-e2e.yml`：push 触及 `src/chain/**` 等路径 / PR / 每日 19:00 UTC / 手动） |
| 跨 peer 真实回合 + 小游戏输入联合规划（`bundle → plan → ack → go`），两玩家跨端摘要一致 | `npm run e2e:chain:cross-input`（同上工作流） |
| Raft 3 副本账本 + PostgreSQL 16 + TLS 1.3 mTLS + 快照/备份恢复 | 单测 + 真实 PostgreSQL 16 E2E（`e2e:postgres`，CI 每日 18:30 UTC 定时 / 手动） |
| EVM 最小结算：open/join/settle/challenge + expire/争议/仲裁/治理 | Foundry 用例（53 个 test 函数含 fuzz + 2 个状态机 invariant 函数）+ CI `evm-contract-and-e2e`（anvil 部署/治理/争议 E2E、4 浏览器 `--evm` 结算） |

## 3. 不能做什么（明确边界）

- **链上不是完整 Pummel 规则锁步**：链上执行确定性 duel 内核，真实页面 turn / mgInput 经安全 planner 映射为合法候选动作；`crossInputTranscript` 只是本地诊断摘要（不签名、不进共识）；Pummel 页面同步仍由房主权威。
- **浏览器链模式密钥是公开推导的**：创世与玩家密钥由 `roomId` + 矿工名单确定性派生，仅 dev 演示，不可用于真实资金或免信任场景。
- **浏览器不托管账本**：账本只在 Node 侧（`?chain=1` 页面只做矿工/玩家演示与结算载荷生成）。
- **自研密码学与协议仅参考用途**：纯 JS Ed25519 / secp256k1（BigInt，非恒定时间）、Blake3/ChaCha20、KCP（无拥塞控制）、PostgreSQL wire（仅 Simple Query）；`tests/fixtures/tls` 证书仅测试用。
- **EVM 合约未审计、未在真实测试网完成交易验证**；`deployments/` 只有示例模板，没有真实部署记录。
- **房间状态是单实例内存态**：重启即清空，无横向扩展；无 ZK、无动态 Raft 成员 / pre-vote、无 QUIC / 浏览器 TLS 1.3、跨端输入握手无传输层 ACK（可安全降级）。

## 4. Phase 1 网络指标（待联调；当前均为建议值，需实测校准）

采集口径：`?chain=1&duel=1&crossInput=1` 页面暴露的 `crossInputTranscript()` / `summary()` / `#chain-status` title 统计，以及 `scripts/e2e-chain-duel.mjs` 的逐页链状态输出。当前仓库**没有真实公网网络实测数据**，下表是 Phase 1 联调要填的账本：

| 指标 | 定义 / 采集点 | 建议目标（待实测校准） |
| --- | --- | --- |
| 跨端握手完成时延 p50 / p95 | 玩家 0 从首个 `bundle` 发出到 `go` 生效 | ≤ 1 个 epoch 窗口（Wc + Wr 之内） |
| joint 命中率 | `joint` epoch /（`joint` + `empty` + `safe`）epoch | ≥ 90%（直连或健康中继） |
| 安全回退率 | `empty` + `safe` 回退 epoch 占比 | < 5% |
| 跨端摘要一致率 | 两玩家 `crossInputTranscript().digest` 相同的对局 / 全部对局 | 100% |
| SYNC 追平耗时 | `peer-up` 或落后 tip → 追平至 `Done` 的 `requestSync` 耗时 | ≤ 2 个心跳周期 |
| finality 收敛耗时 | 进入 `Done` → 其余矿工确认（outbox delivered） | ≤ 4 × `finalityRetryMs`（默认 480ms） |
| 4 浏览器链上对局完成率 | `e2e:chain` + `e2e:chain:cross-input` 通过次数 / 运行次数 | 100%（CI 门禁） |

## 5. 红线（钱相关，任何时候不得绕过）

1. **未审计即不接真资产**：不充值、不对内/对外托管、不以任何演示密钥签名。文档里的「预检就绪」只表示只读预检脚本（`--preflight`）可跑通，不等于可上线。
2. **真实部署的前置条件**：独立安全评审 + 外部审计完成 + 独立密钥管理；且 `deployments/base-sepolia.json` 已写入真实 `contract` / `txHash` / `chainId`。在此之前，README 与文档不得出现「已上线 / 已审计 / 主网就绪」措辞，EVM 文档标题里的「Base Sepolia 预检就绪」不得升级为「已部署」。
3. **禁止把仓库内的 dev 密钥或 fixture 证书当生产凭据**：由 `roomId` 推导的创世/玩家密钥、`tests/fixtures/tls/*` 证书仅用于演示与测试。
4. **改动即门禁**：任何 EVM / 合约 / relayer 相关改动必须通过 CI `evm-contract-and-e2e`（Foundry + 本地 anvil E2E）与 `npm run docs:check`；任何 `src/chain/**` 改动必须通过 `chain-e2e.yml` 的 4 浏览器 `e2e:chain` 与 `e2e:chain:cross-input`。