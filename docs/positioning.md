# 项目定位声明（一页纸）

> 状态：2026-12-19，适用于 `main`（v2.0.0）。**定位裁决：派对链游戏（Party Chain Game）**。不再按「双轨仓库 / 两条产品线」二分：派对游戏与链研究会话是**同一个产品的两个硬验收维度，必须同时满足**。

## 1. 一句话定位

**派对链游戏**：用 Pummel Party 风格的联机 / 本地同屏派对桌游做入口，用锁步对战链 + 账本 + EVM 积分结算做**可验证、可复现、可结算**的内核；两者共享同一局对局生命周期，缺任何一侧都不成立。

- **派对游戏维度（必须满足）**：真的能玩——在线 8 人 / 本地同屏 1–4 人 + 机器人、观战与回放、刷新恢复与房主接管、移动端触控、音效与动效预算；由浏览器 E2E 与节点测试双重门禁证明。
- **链研究会话维度（必须满足）**：真的可验证——2 玩家 + 4 矿工 PoA+BFT 锁步链（3-of-4）、确定性决斗内核与状态根、Raft + PostgreSQL 账本、最小 EVM 结算合约 `PummelSettlement`（**积分托管版**：只托管内部不可转让积分，不持有 ETH/ERC-20，owner 演示水龙头 `mintPoints`；Base Sepolia 完成测试网彩排部署与治理交易（仅测试角色、无经济价值积分，`deployments/base-sepolia.json`），未审计、未上主网）；由跨 OS 1000 局确定性门禁、4 浏览器真实对局链 E2E、Foundry + anvil E2E 证明。

**判定规则**：

1. **一票否决**：两个维度是「与」关系——派对侧不可玩 / 不可用，或链侧不可验证 / 不可复现，都视为整体未完成，不能用「反正是研究项目」或「反正是派对游戏」为另一侧缺失开脱。
2. **不拆线**：对外统一称「派对链游戏」，不再使用「双轨仓库」「A 线 / B 线二选一」的表述；仓库内保留 A/B 两个证据栈的说法时，它们只是同一产品的两个验收面，不是两条独立产品线，不得互相降级为可选项。
3. **链侧诚实限定**：链维度当前是参考实现 + 演示级密码学 + 积分托管合约（未审计；Base Sepolia 已完成测试网彩排部署、治理、Safe 2-of-3 治理彩排与两局对局结算彩排（含 challenge/resolveDispute/withdraw），但真实测试网未等待 3600s 挑战窗口走无争议 finalize，该路径由本地 anvil 覆盖，且未上主网）。「已上线主网 / 已审计 / 可接真资产 / 免信任」这类主张在满足 §5 前置条件前不适用于链侧；派对侧的工程完成度与可部署性按 §2 证据陈述。

## 2. 双硬标准与能做什么（均有测试或门禁佐证）

| 维度 | 能做什么 | 证据 |
| --- | --- | --- |
| 派对游戏（必须满足） | 8 人线上联机、本地同屏 1–4 人 + 机器人、观战、回放导出/导入、房主刷新恢复与房主离开接管、踢人封禁、移动端触控、音效/动效预算 | `npm test` 全量单测/集成测；CI `e2e:browser` / `e2e:multi` / `e2e:motion` |
| 链研究会话 · 锁步链（必须满足） | 1000 局确定性门禁：Node 跨 OS（Ubuntu/Windows/macOS）与无头 Chrome Web 运行时同 digest | CI `lockstep-chain-determinism` job 与 `test` job |
| 链研究会话 · 真实页面联调（必须满足） | 4 浏览器真实页面 `?chain=1&duel=1` 自动对局 → EndBlock ≥3 签验签 → Node 账本激活/结算/幂等 | `npm run e2e:chain`（`chain-e2e.yml`：push 触及 `src/chain/**` 等路径 / PR / 每日 19:00 UTC / 手动） |
| 链研究会话 · 跨端输入（必须满足） | 跨 peer 真实回合 + 小游戏输入联合规划（`bundle → plan → ack → go`），两玩家跨端摘要一致 | `npm run e2e:chain:cross-input`（同上工作流） |
| 链研究会话 · 账本（必须满足） | Raft 3 副本账本 + PostgreSQL 16 + TLS 1.3 mTLS + 快照/备份恢复 | 单测 + 真实 PostgreSQL 16 E2E（`e2e:postgres`，CI 每日 18:30 UTC 定时 / 手动） |
| 链研究会话 · EVM 积分结算（必须满足） | EVM 最小结算：open/join/settle/challenge + expire/争议/仲裁/治理 + owner 演示水龙头 | Foundry 用例（53 个 test 函数含 fuzz + 2 个状态机 invariant 函数）+ CI `evm-contract-and-e2e`（anvil 部署/治理/争议 E2E、4 浏览器 `--evm` 结算） |

**验收口径**：每次发布 / 合入主线，两侧证据都必须同时为绿；只满足一侧的改动视为未达标。派对体验可玩性以真实浏览器 E2E 为准，链侧正确性以确定性门禁 + Foundry/anvil E2E 为准。

## 3. 不能做什么（明确边界）

- **不能退化为单侧**：不能把产品做成「去掉链的纯派对游戏」或「去掉可玩性的纯链研究会话」；`?chain=1` 链维度的真实页面闭环与派对玩法必须同时存在。
- **链上不是完整 Pummel 规则锁步**：链上执行确定性 duel 内核，真实页面 turn / mgInput 经安全 planner 映射为合法候选动作；`crossInputTranscript` 只是本地诊断摘要（不签名、不进共识）；Pummel 页面同步仍由房主权威。
- **浏览器链模式密钥是公开推导的**：创世与玩家密钥由 `roomId` + 矿工名单确定性派生，仅 dev 演示，不可用于真实资金或免信任场景。
- **浏览器不托管账本**：账本只在 Node 侧（`?chain=1` 页面只做矿工/玩家演示与结算载荷生成）。
- **自研密码学与协议仅参考用途**：纯 JS Ed25519 / secp256k1（BigInt，非恒定时间）、Blake3/ChaCha20、KCP（无拥塞控制）、PostgreSQL wire（仅 Simple Query）；`tests/fixtures/tls` 证书仅测试用。
- **EVM 合约未审计、未在主网完成交易验证**；Base Sepolia 已有真实测试网部署、治理、Safe 2-of-3 治理彩排与两局对局结算彩排证据（`deployments/base-sepolia.json` 与 `deployments/base-sepolia-rehearsal.json`，测试角色、仅无经济价值积分；真实测试网未等待 3600s 挑战窗口走无争议 finalize，该路径由本地 anvil 覆盖），但仍无外部审计、独立安全评审与生产独立密钥管理；`deployments/mainnet-attestation.json` 与 `deployments/base-mainnet.json` 不存在。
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
2. **真实部署的前置条件**：独立安全评审 + 外部审计完成 + 独立密钥管理；且 `deployments/base-sepolia.json` 已写入真实 `contract` / `txHash` / `chainId`。Base Sepolia 测试网彩排记录已于 2026-12-19 落盘（测试角色/EOA owner，仅测试网用途），但独立评审、外部审计与独立密钥管理尚未完成，因此 README 与文档不得出现「已上线 / 已审计 / 主网就绪」措辞，EVM 文档按「Base Sepolia 测试网彩排完成、未审计/未上主网」口径描述。主网广播（含 Base 8453）另有代码级硬门禁：`EvmRelayer` 默认 `allowMainnet=false`；部署 CLI 还要求 `--mainnet-ack` + `--record` + readiness attestation（绑定外部审计/独立评审/独立密钥管理与当前 artifact `sourceSha256`）+ Base Sepolia 真实部署记录文件 sha256（模板见 `deployments/mainnet-attestation.example.json`，流程见 `docs/mainnet-readiness.md`）。门禁只校验格式与哈希绑定，不等于审计通过；不得伪造外部审计报告、评审报告或测试网部署记录。
3. **禁止把仓库内的 dev 密钥或 fixture 证书当生产凭据**：由 `roomId` 推导的创世/玩家密钥、`tests/fixtures/tls/*` 证书仅用于演示与测试。
4. **改动即门禁**：任何 EVM / 合约 / relayer 相关改动必须通过 CI `evm-contract-and-e2e`（Foundry + 本地 anvil E2E）与 `npm run docs:check`；任何 `src/chain/**` 改动必须通过 `chain-e2e.yml` 的 4 浏览器 `e2e:chain` 与 `e2e:chain:cross-input`。
5. **定位不降级**：任何对外描述必须同时覆盖「可玩的派对游戏」与「可验证的链上会话」两层，不得以单侧成绩宣称整体达标；也不得以「只是派对游戏」或「只是研究演示」为由绕过另一侧的门禁或红线。