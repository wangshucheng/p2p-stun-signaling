# 项目定位声明（一页纸）

> 状态：2026-12-25 修订，适用于 `main`（v2.0.0）后续开发分支。定位裁决：**可玩的 P2P 派对游戏 + 可插拔、可独立验证的锁步对战链与积分结算内核（模块化定位）**。派对游戏是默认开箱即玩的入口产品；锁步链、账本与 EVM 结算是显式开启的可验证参考内核，二者通过房间/会话标识与输入适配层连接，但**不是同一个状态机，也不默认共享同一局对局生命周期**。

## 1. 一句话定位与两侧关系

**派对游戏 + 可插拔的可验证对战链与积分结算内核**：用 Pummel Party 风格的联机 / 本地同屏派对桌游提供完整可玩入口，同时提供一套可在真实房间 `PartyMesh` 链路上运行、可复现、可出证并对接账本与 EVM 积分结算的锁步对战链参考实现。

- **派对游戏维度（默认产品，开箱即玩）**：本地同屏 1–4 人 + 机器人、线上 8 人星型 WebRTC 联机、观战与回放、刷新恢复与房主接管、移动端触控、音效与动效预算。打开首页创建/加入房间游玩时，**不需要** `?chain=1` 或任何链参数，也不会隐式启动链矿工。
- **可验证链内核维度（显式 opt-in 的参考层）**：URL 带 `?chain=1` 时 `RoomChainSession` 才把浏览器矿工接入房间 `PartyMesh`（`&duel=1` 自动决斗、`&crossInput=1` 跨端输入、`&evmSign=1` dev-only 签名面板，均默认关闭）。链上执行的是确定性卡牌决斗内核 `DuelCore`（2 玩家 + 4 矿工 3-of-4 PoA+BFT），Pummel 棋盘与 9 个小游戏状态机（`GameCore`）仍由房主权威运行。
- **两侧如何连接、连接到哪一步**：
  - 连接点：房间 `roomId` 与前 4 个 `peerId` 派生确定性 dev 创世/会话 ID；页面回合/小游戏输入经 `PartyInputFeed`（可选 `__chainInput` 跨 peer 联合规划）映射为合法卡牌决斗动作；矿工在 `Done` 后产出带 ≥3 矿工签名的 `EndBlock` 与 `settlementPayload`。
  - 链外执行边界：`LedgerService` 的激活/结算适配（`room-ledger.js`）与 EVM `open/join/settle` 当前由 **Node 侧运行器**（E2E 脚本、`evm-relayer` CLI / 队列守护进程）驱动；浏览器链会话本身不托管账本、不自动写链下账本、也不自动广播 EVM 交易。`room-ledger.js` 采用公开可推导的 `sessionId` 与演示账户注资，是演示胶水而非真实托管银行。
  - 人数与席位边界：链会话需房间在线 peer **≥4** 才离开 `waiting`，取字典序前 4 个 `peerId` 为矿工、其中前 2 个兼任决斗玩家 0/1；普通 2 人 Pummel 对局不会触发链共识，8 人 Pummel 对局也不会把 8 人棋盘规则放上链。

**“双硬标准”的准确含义（CI 验收门禁，而非默认对局已上链的承诺）**：

1. **派对侧硬门禁**：派对玩法、信令安全、恢复/迁移、回放与触控等由全量 `node:test` 与真实浏览器 E2E（`e2e:browser` / `e2e:multi` / `e2e:motion`）强制验收。
2. **链/EVM 侧硬门禁**：触及 `src/chain/**`、共享内核或 EVM 结算的改动，必须通过跨平台 1000 局确定性门禁、4 浏览器 `e2e:chain` 与 `e2e:chain:cross-input`、Foundry 合约测试与本地 anvil EVM 结算 E2E（`e2e:chain:evm:local`）。两侧测试面互不豁免——任何一侧的测试红都不允许合入相关改动。
3. **诚实表述规则**：不得把参考链描述成“已把完整 Pummel 棋盘/小游戏规则锁步上链”，不得把公开推导的 dev 密钥或演示账本描述成“生产级免信任托管”，不得把测试门禁通过描述成“已审计 / 已上线主网”。

## 2. 能做什么（均有测试或门禁佐证）

| 维度 | 能做什么 | 证据 |
| --- | --- | --- |
| 派对游戏（默认可玩入口） | 8 人线上联机、本地同屏 1–4 人 + 机器人、观战、回放导出/导入、房主刷新恢复与房主离开接管、踢人封禁、移动端触控、音效/动效预算 | `npm test` 全量单测/集成测；CI `e2e:browser` / `e2e:multi` / `e2e:motion` |
| 锁步链确定性（opt-in 内核） | 1000 局确定性门禁：Node 跨 OS（Ubuntu/Windows/macOS）与无头 Chrome Web 运行时同 digest | CI `lockstep-chain-determinism` job 与 `test` job |
| 链真实页面联调（opt-in） | 4 浏览器真实房间 `?chain=1&duel=1` 自动对局 → EndBlock ≥3 签验签 → E2E 在 Node 侧调 `room-ledger.js` 完成账本激活/结算/幂等 | `npm run e2e:chain`（`chain-e2e.yml`） |
| 跨端输入适配（opt-in） | 真实回合 + 小游戏输入经跨 peer `__chainInput` 联合规划进入决斗链执行，两玩家跨端摘要一致 | `npm run e2e:chain:cross-input`（`chain-e2e.yml`） |
| 链下账本与高可用（Node 侧） | 事件溯源 WAL 账本（含 FrozenAudit 冻结托管守恒与人工仲裁）、Raft 3 副本 + PostgreSQL 16 + TLS 1.3 mTLS + 快照/备份恢复 | `node:test` 链测试 + 真实 PostgreSQL 16 E2E（`e2e:postgres`） |
| EVM 积分结算（结算层） | 最小积分托管结算 `open/join/settle/challenge` + 超时退款/争议超时/冻结超时兜底/治理（含两步 owner 迁移）；链下 relayer、预收签名队列守护、索引对账与积分桥 | Foundry 测试 + CI `evm-contract-and-e2e`（anvil 部署/治理/争议/预收签名 E2E） |

## 3. 不能做什么（明确边界）

- **不能宣称默认 Pummel 对局已在链上结算**：默认对局是房主权威 P2P 同步；链是显式 `?chain=1` 开启的并行参考内核。链上不是完整 Pummel 规则锁步：链上执行 `DuelCore`，真实 Pummel 输入经 planner 映射为决斗动作；`crossInputTranscript` 只是本地诊断摘要（不签名、不进共识）。
- **不能把 E2E 串联当成产品内自动托管闭环**：当前房间页面的链对局结束后，写 `LedgerService` 或 EVM 合约的动作由外部 Node 运行器/CLI 触发，不是在浏览器或信令服务器内自动发生。
- **浏览器链模式密钥不可用于真实价值**：创世、玩家、矿工与 secp256k1 结算密钥均可由公开房间信息推导，仅 dev 演示，不可用于真资产或免信任场景。
- **浏览器不托管账本**：账本只在 Node 侧（浏览器页面只做矿工/玩家演示、结算载荷生成与 dev-only 签名面板）。
- **自研密码学与协议仅参考用途**：纯 JS Ed25519 / secp256k1（BigInt，非恒定时间）、Blake3/ChaCha20、KCP（无拥塞控制）、PostgreSQL wire（仅 Simple Query）；`tests/fixtures/tls` 证书仅测试用。
- **EVM 合约未审计、未上主网**：Base Sepolia 已完成的部署、Safe 治理与结算彩排（`deployments/base-sepolia.json`、`deployments/base-sepolia-rehearsal.json`）对应**当时部署的字节码版本**；后续对 `PummelSettlement.sol` 的治理/超时兜底改动会产生新的字节码与 `sourceSha256`，必须重新做 Base Sepolia 彩排部署后才能用于主网门禁声明。真实测试网彩排未等待 3600s 挑战窗口走无争议 finalize（该路径由本地 anvil 覆盖），且仍无外部审计、独立安全评审与生产独立密钥管理。
- **基础设施规模边界**：房间状态与恢复检查点是单实例内存态，重启即清空、无横向扩容；无 ZK、无动态 Raft 成员 / pre-vote、无 QUIC / 浏览器 TLS 1.3、跨端输入握手无传输层可靠流（可安全降级）。

## 4. Phase 1 网络指标（待联调；当前均为建议值，需实测校准）

采集口径：`?chain=1&duel=1&crossInput=1` 页面暴露的 `crossInputTranscript()` / `summary()` / `#chain-status` title 统计，以及 `scripts/e2e-chain-duel.mjs` 的逐页链状态输出。当前仓库**没有真实公网多机网络实测数据**，下表是 Phase 1 公网多机联调要填的账本（本地无头多实例/同机回环指标不能替代公网跨 NAT 实测）：

| 指标 | 定义 / 采集点 | 建议目标（待实测校准） |
| --- | --- | --- |
| 跨端握手完成时延 p50 / p95 | 玩家 0 从首个 `bundle` 发出到 `go` 生效 | ≤ 1 个 epoch 窗口（Wc + Wr 之内） |
| joint 命中率 | `joint` epoch /（`joint` + `empty` + `safe`）epoch | ≥ 90%（直连或健康中继） |
| 安全回退率 | `empty` + `safe` 回退 epoch 占比 | < 5% |
| 跨端摘要一致率 | 两玩家 `crossInputTranscript().digest` 相同的对局 / 全部对局 | 100% |
| SYNC 追平耗时 | `peer-up` 或落后 tip → 追平至 `Done` 的 `requestSync` 耗时 | ≤ 2 个心跳周期 |
| finality 收敛耗时 | 进入 `Done` → 其余矿工确认（outbox delivered） | ≤ 4 × `finalityRetryMs`（默认 480ms） |
| 4 浏览器链上对局完成率 | `e2e:chain` + `e2e:chain:cross-input` 通过次数 / 运行次数 | 100%（CI 门禁） |

浏览器矿工默认使用同源 Web Worker 节拍器驱动 `tick`（不可用时回退 `setInterval`），降低后台标签页窗口定时器 1Hz 节流对心跳/窗口推进的影响；即便如此，矿工页面长期冻结/系统休眠仍可能触发 `FrozenAudit` 与自动 SYNC/finality 恢复，需在真实公网联调中观测。

## 5. 红线（钱相关，任何时候不得绕过）

1. **未审计即不接真资产**：不充值、不对内/对外托管、不以任何演示密钥签名。合约当前只托管内部不可转让积分（无 ETH、无 ERC-20），且积分无经济价值；文档里的「预检就绪」只表示只读预检脚本（`--preflight`）可跑通，不等于可上线。
2. **真实部署的前置条件**：独立安全评审 + 外部审计完成 + 独立密钥管理 + 当前 `artifact` 对应的 Base Sepolia 真实部署记录（若 `PummelSettlement.sol` 在彩排后又有改动，旧测试网记录与旧审计绑定全部失效，必须重部署彩排与重审）。`PummelSettlement` 主网广播有代码级硬门禁：`EvmRelayer` 默认 `allowMainnet=false`；deploy CLI 另要求 `--mainnet-ack` + `--record` + readiness attestation（绑定外部审计/独立评审/独立密钥管理与当前 `artifact.sourceSha256`）+ Base Sepolia 真实部署记录文件 sha256（见 `docs/mainnet-readiness.md`）。门禁只校验格式与哈希绑定，不等于审计通过；不得伪造外部审计报告、评审报告或测试网部署记录。
3. **禁止把仓库内的 dev 密钥或 fixture 证书当生产凭据**：由 `roomId` 推导的创世/玩家/矿工/结算密钥、`tests/fixtures/tls/*` 证书仅用于演示与测试。relayer/队列守护进程在主网上禁止配置验证者私钥（只用预收签名提交），非主网也需显式开关才允许本地持验证者钥签名。
4. **改动即门禁**：任何 EVM / 合约 / relayer 相关改动必须通过 CI `evm-contract-and-e2e`（Foundry + 本地 anvil E2E）与 `npm run docs:check`；任何 `src/chain/**` 改动必须通过 `chain-e2e.yml` 的 4 浏览器 `e2e:chain` 与 `e2e:chain:cross-input`；所有改动必须通过 `npm test`、`npm run lint`、`npm run typecheck`。
5. **表述不越界**：对外介绍本项目时，既要讲清可玩的 P2P 派对游戏，也要如实说明链/账本是显式开启的参考内核、当前由 Node 运行器完成账本/链上写入，不得用「默认对局已上链结算」「已审计」「主网就绪」等不实措辞拔高完成度。
