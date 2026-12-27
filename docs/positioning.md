# 项目定位声明（一页纸）

> 状态：2026-12-25 修订（链原生统一派对收口），适用于 `main`（v2.0.0）后续开发分支。定位：**链原生统一派对**——普通页面默认由 4 矿工 3-of-4 共识 + `PartyEngine` 直接执行 Pummel 棋盘与 9 个小游戏，取代房主规则权威；`ChainBank` 在服务端 WAL 账本中自动完成积分托管、派奖与天梯记录。旧房主权威同步模式保留为 `?chain=0` 回退，旧 `DuelCore` 链演示保留为 `?chain=1`（`&duel=1` 自动对局/`&evm=1&evmSign=1` dev-only 签名面板）。准确边界与钱相关红线见下文。

## 1. 一句话定位与运行形态

**链原生统一派对**：打开首页创建/加入房间或本地同屏，无需任何 URL 参数即进入链原生派对——链上执行确定性 `PartyEngine`（Pummel 棋盘回合、12 种道具、命运事件、9 个纯状态小游戏与 bot/超时托管），每个 epoch（`k=24` 逻辑帧 = 0.4s 逻辑时间）commit-reveal 批量确认一次状态根；客户端在确认间隙以 60fps 本地小游戏/动画预测 overlay 维持手感。**不是“每 16ms 一个链区块”**，确认延迟与预测帧数由 UI 徽标如实展示。

- **矿工拓扑与故障域**：4 个矿工席位与玩家座位解耦。在线 peer 按 `peerId` 字典序最多各任 1 席（`independentMiners`）；不足 4 席时由房主同页面的 Chain Web Worker 内补位矿工（`isFallback`，`endpointKey` 形如 `m:host:local:<id>`）补足。UI 显示独立矿工数与补位数，绝不把同机补位冒充独立分布式节点。
- **状态与结算权威**：矿工执行 `PartyEngine` 并产出 99B `EndBlock`（`outcomeCommit/winnerSeat`）与 ≥3 矿工签名；`ChainBank` 在服务端独立重放整条 `blocks` 链校验 `newStateRoot`、终局与 `winnerSeat`，再原子结算积分与天梯（`rootMatchId` 家族幂等），不信任客户端自报状态根或名册。
- **旧模式**：`?chain=0` 回退旧房主权威 WebRTC/本地会话；`?chain=1` 为旧 `DuelCore` 锁步链演示（`&duel=1` 自动对局，`&crossInput=1` 跨端输入，见 [docs/lockstep-chain.md](lockstep-chain.md)），默认不再启用。
- **账户与密钥**：玩家链 Ed25519 私钥由浏览器本地 `playerSecret` 域分离派生，可恢复；服务端只保存 `playerId ↔ chainPubkey` 绑定关系与 WAL 账本，不接触链私钥 `chainSeed`。本地同屏 4 矿工在同一浏览器页面 Worker 内运行，各有独立密钥与 `MinerNode` 状态机。

**“双硬标准”的准确含义（CI 验收门禁）**：

1. **玩法/链原生侧**：链原生派对、刷新恢复、后台 Worker 节拍、`ChainBank` 派奖守恒与防冒领由 `node:test`（750 项）与真实浏览器 E2E（`e2e:chain-party`、`e2e:browser`、`e2e:multi`、`e2e:motion`、`e2e:chain-ticker`）验收。
2. **确定性/合约侧**：触及 `src/chain/**`、`PartyEngine`、小游戏纯状态化或 EVM 结算的改动，必须通过 Duel 与 Party 两套 1000 局跨运行时同 digest 门禁、4 浏览器 `e2e:chain`/`e2e:chain:cross-input`、Foundry 79 项（77 test + 2 invariant）与三条本地 anvil EVM E2E（`e2e:evm:admin-dispute`、`e2e:chain:evm:local`、`e2e:evm:presigned`）。
3. **诚实表述规则**：不得把客户端 60fps 预测说成链已确认；不得把同机补位说成 4 个独立分布式节点；不得把内部积分、公开房间信息推导的 dev 密钥或演示账本说成生产级免信任托管；不得把测试门禁通过说成“已审计 / 已上线主网”。

## 2. 能做什么（均有测试或门禁佐证）

| 维度 | 能做什么 | 证据 |
| --- | --- | --- |
| 链原生派对（默认） | 2–8 座位派对（至少 1 名真人、其余 bot），4 矿工在浏览器 Chain Worker 内直接执行棋盘与 9 个小游戏；真人与 bot 输入经 `PartyEngine` 纯状态模拟，链上每 24 逻辑帧确认状态根 | `npm test` 750 项；`npm run e2e:chain-party`（3 页默认模式完整对局、刷新恢复、后台矿工、静态子路径 Worker） |
| 多矿工与混合拓扑 | 在线 peer 各任 1 独立矿工；不足 4 席由房主页面补位矿工补齐；`MinerBusRouter` 按 `endpointKey` 路由，每个矿工独立 `MinerRuntime`/`MeshChainTransport`/`VirtualMinerMesh`，私钥留在 Worker 内 | `tests/chain-party-router.test.mjs`、`chain-party-worker-core.test.mjs`、`e2e:chain-party` 非房主输入/补位断言 |
| 确定性跨运行时 | Duel 与 Party 各一套 1000 局同 digest：Node 跨 OS 与无头 Chrome 同值；Party 固定 digest `ac8be4ed95bd185020edaa6f3cc30738187beedac59b2a0427a4d544f4e7fdff`（`maxEpochs=120,k=24`） | `npm run chain:determinism` / `chain:determinism:browser`、`npm run chain:party-determinism` / `chain:party-determinism:browser` |
| `ChainBank` 账本与自动派奖 | 服务端 WAL 事件溯源：入金/欢迎金/每日水龙头、注册绑钥（双因子：身份 `playerId + playerSecret` 认证 + 房间 Bearer token 且 `peer.playerId` 与 `playerId` 一致）、激活时托管扣款（房主付 `stakePerPlayer + feeCreate`、其他真人付 `stakePerPlayer`；奖励预算由金库按 `rewardPerEpoch × maxEpochs` 出资）、`settle` 全链重放校验后自动派奖与天梯记录（真人冠军得 `playerPool`、bot 胜/平局退真人本金、`feeCreate` 计平台费、未用奖励预算退金库、`frozen` 不入账）、TTL 过期/取消退款、3-of-4 不足时 `continue` 托管责任结转续链（旧会话一次性 `continued`，单条复合 WAL 事件原子结转） | `tests/chain-bank-*.test.mjs`、`chain-ledger-party-*.test.mjs`、`e2e:chain-party` |
| 天梯与身份防冒用 | 链上结算与既有天梯打通（`rootMatchId` 家族幂等），`playerId ↔ chainPubkey` 绑定防冒领；身份码可跨设备恢复同一身份与链私钥派生 | `tests/chain-bank-http.test.mjs`、`tests/chain-identity*.test.mjs`、`e2e:chain-party` |
| EVM 积分结算（独立 relayer/CLI 链路） | `PummelSettlement.sol` v4 多座位（`seatWallets[8]`、`stakePerPlayer/playerPool`、`VERSION=4` 域隔离、`winner 0..7|255`、`prize==playerPool`、`totalFee=feeCreate+(popcount(joinedMask)-1)*feeJoin`）；链下 relayer/CLI、预收签名队列守护、索引对账与积分桥；独立于 Party 默认 `ChainBank` 账本路径、不与 Party 对局同时派发（Party 级 `settlementBackend='evm'` 切换开关**尚未实现**） | Foundry 79 项与下列 E2E 佐证 EVM 合约/relayer 链路本身（不佐证 Party 后端切换开关）：三条本地 anvil E2E（184/162/117 断言）；`tests/chain-evm-*.test.mjs` |
| 旧房主权威 / 旧 Duel（回退） | `?chain=0` 保留原 8 人线上联机、房主恢复/迁移、观战、回放、触控与音效；`?chain=1` 保留 `DuelCore` 链演示与 dev-only 签名面板 | `e2e:browser`（链原生 + `?chain=0`）、`e2e:chain`、`e2e:chain:cross-input`、`e2e:chain-ticker` |
| 账本高可用与备份 | 事件溯源 WAL（JSONL）+ 可选 Raft 3 副本/PostgreSQL 16/TLS 1.3 mTLS + 签名快照备份恢复；`data/chain-bank.wal.jsonl` 与 `data/chain-bank-treasury.json` 持久化 | `node:test` 链测试 + 可选 `npm run e2e:postgres` |

## 3. 不能做什么（明确边界）

- **不是每 16ms 出块**：链确认是 epoch 级（每 epoch 24 逻辑帧 = 0.4s 逻辑时间，含密码学 CPU 与网络约 0.5–1.5s 墙钟），客户端在确认间隙用本地 `PartyEngine` 预测与小游戏 overlay 维持 60fps；链确认与本地预测可能短暂不一致，以确认后的状态根为准。
- **矿工拓扑的残余故障域**：独立 peer 不足时，补位矿工与房主在同一台机器、同一页面 Worker 内。房主若控制自己页面内 ≥3 个签名矿工，**无法**靠伪造 `newStateRoot` 或篡改 `winnerSeat` 骗过 `ChainBank`（服务端对已验签 blocks 全链重放 `PartyEngine` 校验状态根、终局与 `winnerSeat`，客户端的 `ChainClient` 也独立重放）；但房主理论上仍可拒绝打包某真人的合法 commit/reveal（`missing_reveal` 按空输入执行）或拒绝出块迫使停滞——此时走续链（新委员会重新信任假设）或 TTL 全额退款，玩家本金不会被没收。这是当前“房主可补位”拓扑的真实信任边界，不宣称完全抗房主审查。
- **BFT 假设与停滞**：4 矿工 3-of-4 法定人数，前提是 ≥3 席诚实且对同一区块头投票；≥2 席离线/quorum 不足时链停止确认（已确认历史不改变，不会以牺牲一致性换取错误出块）。此时未结算会话可由房主触发 `ChainBank` 验证连续前缀后做托管责任结转续链（新委员会、新信任假设，玩家本金与平台费不重复扣）；或等待 `activeTtlMs` 到期由服务端 TTL 清扫取消并退款。`EndBlock` 的 `AUDIT_FREEZE(1)` 是审计冻结结果：不付矿工奖励，玩家池 `playerPool` 立即按原质押全退真人，矿工奖励预算托管余款锁定待仲裁。
- **积分红线**：所有积分（`ChainBank` 账本与 EVM 合约 `points/credit/totalMinted`）都是应用内部不可转让、不可提现的演示/天梯积分，不接 ETH/ERC-20、不对接法币；`PummelSettlement` 合约无 `payable`/receive/fallback、不持有任何真资产，部署/交易 gas 仍需 ETH。**未审计即不接真资产**；链下 `LedgerService`/`ChainBank`（Party 默认账本后端）与链上 `PummelSettlement`（独立 relayer/CLI 链路）不在同一局同时派发；玩家本金永不分配给小费、矿工奖励或仲裁池（矿工奖励只出自 `rewardBudget`，冻结结算不付矿工奖励、玩家池立即退真人）。v4 只做了本地 anvil E2E 与 Foundry 测试，**未做公网部署**；`deployments/base-sepolia.json` 是 2026-12-19 旧版 v3 字节码历史记录，不是 v4 彩排证据，主网 attestation 前必须用当前 v4 artifact 重新做 Base Sepolia 部署彩排并完成外部审计/独立评审/独立密钥管理。
- **Party EVM opt-in 尚未实现**：Spec §11.4 描述的 `settlementBackend` 会话字段与互斥后端切换机制（`settlementBackend === 'evm'` 时不调 `ChainBank`）**尚未实现**；浏览器 `pummel-chain.evm-wallet.v1` 域分离 secp256k1 钱包派生也**尚未实现**。当前 Party 链原生会话一律使用 `ChainBank` 账本后端，EVM v4 仅由独立的 Duel/relayer/daemon/CLI 路径使用；因此现有测试覆盖 EVM 合约与 relayer 链路本身，不存在、也不声称验证了 Party 级后端互斥开关。`ChainBank` 侧另有同房单活跃会话守卫（`active` 或未过期 `pending` 阻断新会话，超龄 `pending` 先原子取消置 `cancelled` 再允许新房会话，`SESSION_EXPIRED` 拒绝迟到激活）。
- **身份与密钥边界**：玩家链私钥由本地 `playerSecret` 域分离派生可恢复，服务端只存绑定关系与账本 WAL；`playerSecret` 存在浏览器 `localStorage`，设备 XSS/恶意扩展属于浏览器环境信任边界。公开房间信息可推导旧 `?chain=1` 演示与 dev 创世密钥，仅用于本地演示，不可用于真实资金或免信任场景。
- **账本不在浏览器**：浏览器只运行 Chain Worker 的矿工/玩家驱动、主线程预测与输入采样；`ChainBank` 账本与 WAL 在 Node 服务端，静态纯托管无 API 时可玩本地链但无法入金/结算，或使用 `?chain=0`。
- **自研密码学与基础设施边界**：纯 JS Ed25519 / secp256k1（BigInt，非恒定时间）、Blake3/ChaCha20、KCP（无拥塞控制）、PostgreSQL wire（Simple Query）仅参考/演示用途；无 ZK、无动态 Raft 成员/pre-vote、无 QUIC/浏览器 TLS 1.3；房间状态与恢复检查点为单实例内存态。

## 4. Phase 1 网络指标（待联调；当前均为建议值，需实测校准）

采集口径：链原生派对页面徽标暴露的 `已确认 epoch / 本地预测帧 / 链延迟 / 独立矿工数 / 补位数` 与 `ChainBank` 结算记录；旧 `?chain=1&duel=1&crossInput=1` 页面的 `crossInputTranscript()`/`summary()` 作为对照。当前仓库**没有真实公网多机网络实测数据**，下表是 Phase 1 公网多机联调要填的账本（本地无头多实例/同机回环指标不能替代公网跨 NAT 实测）：

| 指标 | 定义 / 采集点 | 建议目标（待实测校准） |
| --- | --- | --- |
| epoch 确认延迟 p50 / p95 | 逻辑帧进入 epoch → 交付对应 `EndBlock` 确认 | `online`：墙钟 ≤ 1.5s（约 0.5–0.9s）；`online-far`：≤ 3.0s |
| 预测帧回滚率 | 本地预测被确认状态根纠正的帧数 / 总逻辑帧 | < 1% |
| 独立矿工数 / 补位数 | 会话激活响应 `minerSlots` 的 `independentMiners` 与 `isFallback` 计数 | 线上 4 独立；不足时如实显示补位 |
| 链上对局完成率 | 默认房间开局 → `ChainBank` NORMAL 结算成功 / 开局 | ≥ 99%（本地 E2E 100%） |
| 续链成功率 | quorum 不足 → `continue` 结转 → 新会话完成结算 / 触发次数 | 100%（本金守恒） |
| 结算重放耗时 p50 / p95 | `ChainBank.settle` 收到 EndBlock → 重放校验 + WAL 落盘完成 | 8 人满局 ≤ 500ms（本地目标） |
| 旧 Duel 跨端指标（对照） | 旧 `?chain=1&duel=1&crossInput=1` 的握手时延、joint 命中率、安全回退率、跨端摘要一致率 | 见 [docs/lockstep-chain.md](lockstep-chain.md)，仅作回退路径观测 |

## 5. 红线（钱相关，任何时候不得绕过）

1. **未审计即不接真资产**：不充值、不对内/对外托管、不以任何演示密钥签名。`ChainBank` 与 `PummelSettlement` 只操作内部不可转让积分（无 ETH、无 ERC-20），积分无经济价值；文档里的「预检就绪」只表示只读预检脚本可跑通，不等于可上线。
2. **真实部署的前置条件**：独立安全评审 + 外部审计完成 + 独立密钥管理 + 当前 v4 `artifact` 对应的 Base Sepolia 真实部署记录（v4 改动后旧 v3 测试网记录与旧审计绑定全部失效，必须重部署彩排与重审）。`PummelSettlement` 主网广播有代码级硬门禁：`EvmRelayer` 默认 `allowMainnet=false`；deploy CLI 另要求 `--mainnet-ack` + `--record` + readiness attestation（绑定外部审计/独立评审/独立密钥管理与当前 `artifact.sourceSha256`）+ Base Sepolia 真实部署记录文件 sha256。门禁只校验格式与哈希绑定，不等于审计通过；不得伪造外部审计报告、评审报告或测试网部署记录。
3. **禁止把仓库内的 dev 密钥或 fixture 证书当生产凭据**：由 `roomId` 推导的创世/玩家/矿工/结算密钥、`tests/fixtures/tls/*` 证书仅用于演示与测试；relayer/队列守护进程在主网上禁止配置验证者私钥（只用预收签名提交），非主网也需显式开关才允许本地持验证者钥签名。玩家 `playerSecret` 由服务端签发，与建房/入房一致地作为登录身份凭证仅经 HTTPS 提交服务端 `IdentityStore` 鉴权（不写日志、不经 P2P 发给 peer）；**绝不上传**的是域分离派生的链私钥 seed `chainSeed` 与矿工私钥 seed（玩家费用记录 `feeRecord` 与链上签名都只在 Chain Worker 内完成，服务端与对端 peer 永不接触链私钥）。
4. **改动即门禁**：任何 EVM / 合约 / relayer 相关改动必须通过 CI `evm-contract-and-e2e`（Foundry + 本地 anvil E2E）与 `npm run docs:check`；任何 `src/chain/**` 改动必须通过 `npm test`（含链测试 522 项）、Duel/Party 两套 1000 局确定性门禁、`e2e:chain-party` 与 `e2e:chain*`；所有改动必须通过 `npm run lint`、`npm run typecheck`。
5. **表述不越界**：对外介绍本项目时，既要讲清默认已是链原生统一派对，也要如实说明 epoch 级确认 + 60fps 本地预测、补位矿工同机故障域与房主可审查输入的残余边界、积分不可转让、Party 默认账本后端与独立 EVM 链路的边界（Party 级 `settlementBackend` EVM 切换尚未实现）、**未审计即不接真资产**；不得用「完全去信任」「已审计」「主网就绪」等不实措辞拔高完成度。