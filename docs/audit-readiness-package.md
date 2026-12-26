# 审计交付包（Audit Readiness Package）— PummelSettlement 积分托管版

> **声明（先读）**：本文是交给外部审计方 / 独立安全评审方的**待审材料索引与风险清单**，**不是审计报告，也不代表任何第三方已完成审计或评审**。截至 2026-12-19：未签约审计方、未完成独立安全评审、未配置生产独立密钥管理；Base Sepolia 测试网彩排部署、治理、Safe 2-of-3 治理彩排与两局对局结算彩排（含 `mint-points/open/join/settle 提案/challenge/resolveDispute/withdraw`）已完成（`deployments/base-sepolia.json` 与 `deployments/base-sepolia-rehearsal.json`，测试角色/EOA owner/测试 Safe，仅测试网用途），未在 Base 主网部署；`deployments/mainnet-attestation.example.json` 中所有 `completed/independent` 均为 `false`。红线见 [docs/positioning.md](./positioning.md) §5，主网门禁与阶段清单见 [docs/mainnet-readiness.md](./mainnet-readiness.md) §4。

## 1. 交付目标与待审版本指纹

审计对象是「锁步对战链会话的链上积分结算契约 + 零依赖链下签名/部署/运维工具链」，目标是回答两个问题：**合约是否按 `docs/evm-l2-settlement.md` 的语义安全地守恒积分**，以及**主网广播门禁与密钥边界是否足以防止未授权/事故性真网操作**。

| 项 | 值（2026-12-25 v4 多座位重建，与 `contracts/PummelSettlement.artifact.json` 一致；2026-12-19 Base Sepolia 已部署合约是旧版 v3 字节码） |
| --- | --- |
| 合约 | `contracts/PummelSettlement.sol`（`PummelSettlement`，Solidity `^0.8.24`，v4 多座位积分托管） |
| 编译器 | `solc 0.8.24+commit.e11b9ed9`（`foundry.toml`：optimizer 200 / evm_version cancun） |
| `sourceSha256` | `0cf103c3cc929f89186854575746f094cf9a71d4e2918ec148e94447e5765692` |
| ABI / 字节码 | ABI 96 项；initcode 15,710 B；runtime（deployedBytecode）15,375 B；部署 calldata 15,806 B（+96 B 三地址构造参数） |
| 关键常量 | `DOMAIN = keccak256("PummelSettlement")`、`VERSION = 4`、`QUORUM = 3`、`MAX_SIGS = 4`、`MIN_DISPUTE_TIMEOUT = 1 days` |
| 参考规格 | `docs/evm-l2-settlement.md`（设计稿 v4，§13.11 为 v4 多座位、§13.8 为主网门禁；注意规格与代码不一致时以代码 + 本包问题清单为审计线索） |
| 待审时提交信息 | 交接前补填 git commit / tag（当前工作区为未提交改动，不在此编造哈希） |

**证据复现命令**（本机 2026-12-25 实测，Node ≥ 22 + Foundry `forge`/`anvil`/`cast`）：

```bash
npm test                                        # 707 项全过（79 个测试文件，56 个链测试文件 491 项）
npm run test:chain                              # 491 项（56 文件）
forge test --match-path "test/foundry/*" -vv    # 79 项 = 77 个 test 函数（含 fuzz）+ 2 个状态机 invariant 函数
forge test --match-contract "Invariant" --fuzz-runs 512  # 2 个 invariant 函数 512 runs 通过
npm run lint                                    # OK（文件/导入数以实跑输出为准，全部通过）
npm run docs:check                              # OK（含模板/门禁/文档口径检查，检查数与测试数以实跑输出为准）
npm run e2e:evm:admin-dispute                   # 本地 anvil：部署/治理/争议/仲裁/幂等，184 断言 PASS
npm run e2e:chain:evm:local                     # 本地 anvil + 4 浏览器 --evm + v4 多座位 M1–M4，162 断言 PASS
npm run e2e:evm:presigned                       # 预收签名 + 多座位 Phase E/F，117 断言 PASS
npm run evm:preflight:base-sepolia              # 只读预检（不签名不广播）
npm run evm:preflight:base-mainnet              # Base 主网只读预检（2026-12-19 旧 v3 字节码历史 ready:true；当前 v4 artifact 未重跑真网预检）
```

> `forge test` 终端汇总的“78 tests passed”是 77 个 `test*` 函数 + 1 个 invariant 合约级 pass；`scripts/check-docs.mjs` 按源码计数 `77 test + 2 invariant = 79`，与 README 口径一致。v4 artifact 在本地 anvil `e2e:evm:admin-dispute` 实测部署 `gasUsed = 3,472,947`（`0x34fe33`）；v3 历史 preflight 为 `gasEstimate = 3,115,561`。本地 8453 门禁演练（28 项断言）使用系统临时目录的即弃脚本/anvil，不在仓库内，结果记录在 `docs/mainnet-readiness.md` §6.1。

## 2. 审计范围

### 2.1 In scope（建议）

- `contracts/PummelSettlement.sol` 全部逻辑：存储布局、构造器、4 个业务入口（`open/join/settle/challenge`）、`expire/resolveDispute/resolveFrozen/withdraw`、治理 setter（`setValidators/setTreasury/setArbiter/setChallengeConfig/setSettleGrace/mintPoints`）、视图与摘要、事件、自定义错误、ECDSA 验签与低 s 约束。
- `contracts/PummelSettlement.artifact.json` 与源码/字节码一致性。
- 链下结算与工具链：`src/chain/evm-settlement.js`（摘要/证书编码）、`src/chain/evm-tx.js`（calldata 编码）、`src/chain/evm-relayer.js`（EIP-1559 交易构造/签名/广播、主网拦截）、`src/chain/evm-mainnet-gate.js`（主网门禁）、`src/chain/evm-settlement-queue.js`、`src/chain/evm-indexer.js`、`src/chain/evm-points-bridge.js`、`src/chain/secp256k1.js`（纯 JS 签名参考实现）。
- CLI 与流程：`scripts/evm-deploy.mjs`、`scripts/evm-relayer.mjs`（含 `governance-calldata`/`safe-calldata` 与只读 `sync-record`）、`scripts/evm-relayer-daemon.mjs`、`scripts/evm-indexer.mjs`、`scripts/evm-points-bridge.mjs`、`scripts/check-docs.mjs` 中的门禁/模板校验。
- 部署/密钥治理流程：`docs/safe-key-management.md`、`deployments/README.md`、`docs/mainnet-readiness.md`。

### 2.2 Out of scope（本轮不要求审计，但审计方应知晓边界）

- 派对游戏前端、WebRTC/信令、锁步对战链 v2.0 共识（`docs/lockstep-chain.md` 的 BFT/SYNC/Raft/Postgres 等），除非审计方要核查 `settlementDigest` 输入语义的来源。
- 浏览器 `?evmSign=1` dev-only 签名面板（公开房间信息可推导测试钥，**明确禁止用于真实资金/主网**）。
- Safe 多签合约本身（`safe-global/safe-smart-account`）、Base L2 / OP-Stack 跨层消息与排序器、Basescan/公共 RPC、外部审计方与密钥托管方的物理安保。
- 经济模型/证券属性/税务/法律定性：points 明确无经济价值、不可转让、不可赎回。

## 3. 系统模型与资产

- **无真实资产托管**：合约无 `payable` 函数、无 `receive`/`fallback`，不能接收 ETH；无 ERC-20 接口；`address(this).balance` 恒为 0（invariant 断言）。唯一记账对象是合约内部 `points` / `credit` / `totalMinted`（uint256 内部积分，无经济价值、不可转让、不可提现为资产）。
- **积分来源**：只有 owner 的 `mintPoints(to, amount)`（拒绝零地址/零金额，累加 `totalMinted`）；无 burn、无跨账户转账、无提现出口。`withdraw()` 仅把 `credit[msg.sender]` 转回 `points[msg.sender]`（无外部调用）。
- **会话生命周期**（`enum State`）：`None → Opened`（所有非零座位都加入时直接 `Active`，例如 host 单真人/其余空座位）/ `Active → Pending → Settled`，以及 `Active → Frozen → Settled`（`result == 1` 审计冻结分支）、`Pending → Disputed → Settled/Cancelled`、`Opened/Active → Cancelled`（`expire` 在 `block.timestamp > deadline + settleGraceSnap` 后无许可退款，按已加入座位退 `stakePerPlayer + feeCreate/feeJoin`，余 `rewardBudget` 退 host）。细节：`open` 接收 `address[8] seatWallets`（0 地址=空/机器人座位；非零地址互异且含 `msg.sender` 为 host 座位；`stakePerPlayer*8 < 2^128`）；`join` 仅 `seatWallets` 中未加入座位可调，扣 `stakePerPlayer + feeJoin`，`playerPool += stakePerPlayer`、`joinedMask |= 1<<i`，覆盖全部非零座位才 `Active`；`settle` 仅接受 `Active` 或 `Pending`；`Active` 时先校验 `block.timestamp <= deadline + settleGraceSnap`，再验签/校验派款，`challengeWindowSnap == 0` 直接 `_execute` 进 `Settled`，否则进 `Pending`；`Pending` 成熟（`now >= pendingAt + challengeWindowSnap`）后才可 `_execute`；`challenge` 仅 `Pending` 且窗口未结束；`resolveDispute` 仅 `Disputed`；`resolveFrozen` 仅 `Frozen`；`expire` 仅 `Opened/Active` 且已过 `deadline + settleGraceSnap`。
- **快照语义**：`open` 时快照 `valEpoch`、`challengeWindowSnap`、`settleGraceSnap`、`challengeBondSnap`、`disputeTimeoutSnap`，之后治理改参数/轮换验证者只影响新会话（对应测试见 §6）。
- **派款语义**（`_payout` / `_payoutPlayerPool` / `_execute`，v4）：`Σ rewards[i] ≤ rewardBudget`（否则 `RewardsExceedBudget`）；`prize` 必须恰好等于 `sess.playerPool`（`BadPrizePool`）；`Σ rewards + playerPool + totalFee ≤ escrow`（`Overdraw`）；`totalFee` 必须恰好等于 `feeCreate + (popcount(joinedMask)-1)*feeJoin`（`BadFeeTotal`）；`result == 0 ⇒ winner ∈ 0..7`，`result ∈ {1,2} ⇒ winner == 255`（`BadWinner`）；`rewards[i]` 记入快照 `valEpoch` 第 i 个验证者地址的 `credit`；`totalFee` 记入 `treasury`；`host` 得 `rewardBudget − Σrewards`；`playerPool` 若 `winner` 为已加入的非零真人座位则全额记入 `credit[seatWallets[winner]]`，否则（255 / 空座位 / 未加入座位）按 `stakePerPlayer` 逐一退给已加入座位。取消/裁定退款：`_refundEscrow` 按已加入座位退 `stakePerPlayer + (host ? feeCreate : feeJoin)`，剩余 `rewardBudget` 退 host，并逐收款人 emit `SessionCancelled(uint256)`。
- **挑战/争议**：`challenge` 从调用者 `points` 扣 `challengeBondSnap` 并进入 `Disputed`；`resolveDispute(upheld=true)` 取消并按座位退 escrow + 退 challenger bond；`resolveDispute(upheld=false)` 要求证书摘要等于 `pendingDigest`，执行原结算并把 bond 记入 host credit；`resolveFrozen(bytes16,uint128[4],uint8 winner)` 仅 `Frozen` 状态、由 arbiter 在预算内分配奖励并选择胜者（`winner ∈ 0..7 ∪ {255}`），奖品池固定为 `sess.playerPool`，入参不再含 `prize`。`expire` 在 `deadline + settleGraceSnap` 之后退还未结算托管。

## 4. 权限与信任矩阵

| 角色 | 地址来源 | 权限 | 不拥有 | 风险备注 |
| --- | --- | --- | --- | --- |
| `owner` | 初始构造参数；`transferOwnership(next)` 写 `pendingOwner`（`next=0` 取消），`acceptOwnership()` 由 `pendingOwner` 调用生效；无 `renounceOwnership` | `setValidators`（valEpoch+1）、`setTreasury`、`setArbiter`、`setChallengeConfig`、`setSettleGrace`、`setDisputeTimeout`（下限 1 天）、`mintPoints`（无限增发） | 不能直接转走用户 points/credit、不能改已开会话快照（`disputeTimeoutSnap` 也在 open 快照）、不能提取 ETH（合约为 0） | 仍中心化（可无限 mint/换验证者），但可经两步迁移从 EOA/旧 Safe 迁到新 Safe；建议主网 Safe 多签作 owner（见 `docs/safe-key-management.md`）；无时间锁、无 pause、无升级 |
| `arbiter` | 构造参数，可由 owner 轮换 | `resolveDispute`（uphold 取消/拒绝挑战执行原证书）、`resolveFrozen`（分发冻结会话） | 不能改写 `pendingDigest` 之外证书、不能超过 escrow/预算约束、不能单方面 mint | 单点裁量权；建议独立多签/冷地址，不与 deployer/relayer 共用 |
| `validators[valEpoch][0..3]` | owner 通过 `setValidators` 注册（4 个互不相同的非零地址）；`valEpoch=0` 时禁止 `open` | 对 `Settlement` 摘要做 secp256k1 签名；合约要求 `QUORUM=3` 个不同验证者有效签名（最多 4 个，重复/非验证者/高 s/畸形长度/空或超长均 revert） | 不能直接调用结算入口改写状态；收益由证书 `rewards[i]` 指定到验证者地址的 credit，证书由 ≥3 验证者共同签名 | 3-of-4 合谋即可签发任意合法证书（受预算/托管守恒约束）；验证者密钥必须分散保管；轮换仅影响新会话 |
| `host` / `seatWallets[0..7]` 真人座位 / `challenger` | 用户地址（`host` 必须为 `seatWallets` 之一） | `open`（host）/`join`（其余真人座位）/`challenge`/`withdraw`（任何人可对已签名证书调用 `settle`、到期后 `expire`、超时后 `expireFrozen`/`expireDisputed`） | — | 无许可入口的 gas 由调用者承担；`settle` 是 permissionless 的，但需有效证书；空座位（0 地址）可用于 bot，不参与 `join`；`winner` 命中空座位时质押池原路退给已加入座位 |
| `treasury` | 构造参数，可由 owner 轮换 | 仅作为手续费 `totalFee` 的 `credit` 收款地址；需由 treasury 地址自行调用 `withdraw()` 才能把 credit 转 spendable | 不能发起治理/仲裁 | 若设为 Safe 合约地址，需通过 Safe 执行 `withdraw()` calldata 才能取出 credit |

## 5. 威胁模型与现有缓解

| # | 威胁 | 现有缓解（代码/测试） | 残余风险 / 审计关注 |
| --- | --- | --- | --- |
| T1 | owner 私钥泄露或内部作恶：无限 `mintPoints`、轮换验证者/arbiter/treasury、改参数 | 主网门禁要求独立密钥管理；runbook 要求 Safe 多签；支持两步 `transferOwnership`/`acceptOwnership` 在 Safe 仍可控时快速轮换 owner（零地址取消 pending） | 合约层仍无时间锁、无增发上限、无 pause；若 owner Safe 本身被攻破则攻击者可发起转移或治理，依赖 Safe 阈值/守卫与离链监控；审计需评估该信任假设 |
| T2 | ≥3 个 validator 密钥泄露/合谋，伪造结算证书 | `QUORUM=3` of 4、low-s、去重签名者、摘要绑定 `chainId/address(this)/sessionId+DOMAIN/VERSION=4`、`rewards ≤ rewardBudget`、`prize == playerPool`、`totalFee == feeCreate+(popcount(joinedMask)-1)*feeJoin`、`result/winner` 一致性校验（`result==0 ⇒ winner 0..7`、其余 `winner==255`） | 3-of-4 合谋仍可在托管/预算内改派奖励和选择胜者座位（但不能改 `playerPool` 总额/转到非座位地址）；验证者地址同时是奖励收款槽位，合谋者可把 `rewards` 发给自己；需要独立运维与监控 |
| T3 | 跨链/跨合约/跨会话重放证书 | 摘要域分离含 `DOMAIN`、`VERSION`、`chainId`、`address(this)`、`sessionId` 等；`PayloadSessionMismatch` / `PendingDigestMismatch` 校验 | 审计需逐字段核对 `_digest` 与链下 `settlementDigest` 编码完全一致（JS 编码为独立实现） |
| T4 | 治理参数中途变化影响在途会话 | `open` 快照 `valEpoch/challengeWindow/settleGrace/challengeBond`；`testChallengeWindowSnapshottedAtOpen` 等 3 个回归 | 新会话按新参数；需确认 `setValidators` 的 valEpoch 单调与旧 epoch 存储永远可读 |
| T5 | 算术/溢出/截断（费用、退款、奖励） | 0.8.24 checked arithmetic；`totalFee uint128`（修复旧 uint64 截断，`testSettleWithFeesAboveUint64`）；`SessionCancelled.refund uint256`；`open` 校验 `stakePerPlayer * 8 < 2^128`（`BadSeatWallets`）防 `playerPool` 溢出；`SessionOpened` 17 字/`SessionJoined` 3 字/v4 `getSession` 33 字由 `decodeSessionReturn` 与 indexer 单测对齐；invariant 守恒 | 审计需检查所有 `uint128` 边界（尤其 8 座位 `playerPool` 加法）、`seatWallets` 地址数组/mask 位运算与事件解码一致性 |
| T6 | 托管超额支出、预算被绕过、无 winner 发 prize | `_checkSettlement` 的 `BadResult`/`BadWinner`/`BadPrizePool`/`BadFeeTotal`/`RewardsExceedBudget`/`Overdraw`；`_payoutPlayerPool` 仅向已加入的真人座位地址派奖，否则逐座退 `stakePerPlayer`；`resolveFrozen` 只能用 `sess.playerPool`、`winner <= 7 \|\| 255`；`testRewardsAboveRewardBudgetRevertOnSettle` 等 | 关注取消/裁定/超时路径复用的 `_payout`/`_payoutPlayerPool` 约束覆盖与空座位/未加入座位 winner 的退款守恒；fuzz 仅 `cut`/`extra` 两个参数 |
| T7 | 重入/外部调用攻击 | 合约无外部调用、无 payable、无 ETH 转账；`withdraw` 仅存储更新（`testWithdrawFailureKeepsCredit`） | 审计需确认未来升级/资产化方向不直接复用该假设 |
| T8 | 重放/重复结算/重复挑战/错误状态 | 状态机门与 `testSettleTwiceReverts`、`testChallengeOnlyOnce`、`testResolveDisputeRejectsWrongState`、`testExpireRejectsSettledSession` 等 | 关注 `Pending` 成熟窗口与 `challenge`/`settle` 竞争顺序；时间戳依赖 Base sequencer 秒级漂移 |
| T9 | 链下 relayer / daemon 热钥泄露 | 主网门禁 `--mainnet-ack` + attestation；relayer 只提交有效证书不能伪造；daemon 主网未带 ack 拒绝；**主网 daemon 带 `--mainnet-ack` 也拒绝任何 `--validator-key`**（非主网需显式 `--allow-validator-keys` 且 stderr 告警），队列构造与运行时补签双重拒绝主网 `validatorKeys`；`sign --validator-key-env` 支持环境变量传钥不进 argv | 热钥仍可用于付 gas 代发合法证书或 DoS 队列（低余额 + 监控 + 可换地址），但代码门禁确保 daemon 上不集中存放 quorum 私钥；预收签名由 `e2e:evm:presigned`（117 断言含 v4 多座位 Phase E/F）在真实 anvil 验证 spool/state 无私钥、relayer credit 为 0、重跑 nonce 不变与 indexer 守恒 |
| T10 | 索引器/对账/积分桥错误导致账本与链上不一致 | `reconcile` 校验 `Σ PointsMinted == getTotalMinted`、逐会话 `escrowOf == rewardBudget + playerPool + feeCreate + max(joinedCount-1,0)*feeJoin`、已知地址集包含全部非零 `seatWallets`，守恒 `points+credit+escrow+bond == totalMinted`；bridge 按链上历史重算不重复铸造，负差只报告（无 burn） | v4 事件 `SessionOpened` 17 字/`SessionJoined` 3 字解码假设静态 tuple 无动态偏移；未知地址/日志需审计；链下 WAL 重放与账户模型需审计 |
| T11 | 主网门禁被绕过或自证 | 库层 `allowMainnet=false` + CLI 四条件（ack/record/attestation/testnet record sha256）+ daemon 启动拒绝；attestation 绑定 `artifact.sourceSha256` | 门禁只校验 JSON 格式/哈希绑定，**不验证外部报告真伪**；`--mainnet-ack` 仍是操作者主动行为；审计需验证门禁无法被 `dryRun` 以外的参数组合绕过 |
| T12 | 误用 dev 密钥 / 浏览器签名面板 | `e2e` 用 anvil 确定性助记词；浏览器面板 dev-only，公开房间信息可推导测试钥；文档红线禁止真资金 | 主网必须只用独立生成并注入的密钥；CLI 主网建议 `--key-env/--key-file`，但 `--key` 仍存在 argv 泄露风险 |
| T13 | 私钥/记录泄露 | 部署记录/attestation 模板不含私钥；`check-docs` 检查模板无 `private/secret/passphrase`；`.gitignore` 约定不提交真实记录（按 `deployments/README.md`） | 真实 `deployments/*.json` 提交前仍要人工检查；加密备份口令与 `rekey` 流程另见备份文档/CLI |
| T14 | 单点可用性：owner/arbiter 不可用、验证者少于 3 | 无 pause/升级；支持两步 owner 迁移；`Opened/Active` 超时 `expire` 退款；`Pending` 期满任何人可 `settle` 收尾；新增 `disputeTimeoutSnap`（默认 7 天、下限 `MIN_DISPUTE_TIMEOUT=1 天`，open 快照）后的 permissionless 超时兜底：`expireDisputed` 执行原 pending 证书并把 bond 退 challenger（非没收给 host）、`expireFrozen` 走 `Cancelled` + `_refundEscrow` | 超时兜底消除了 arbiter 永久失效导致 `Disputed`/`Frozen` 积分永久锁死，但 arbiter 在超时前仍拥有完整裁量权，且超时路径不会重放链下状态以推翻已被 3-of-4 签出的 pending 证书；需审计确认 bond 退还与派款分支守恒 |

## 6. 测试证据映射

| 证据层 | 覆盖内容 | 结果 |
| --- | --- | --- |
| Foundry 单元/模糊/不变量（`test/foundry/PummelSettlement.t.sol`） | v4 多座位（`seatWallets[8]` 校验/host 座位/部分 join/空 bot 座位/按人数计费/`playerPool` 胜者与退款/`BadSeatWallets`/`BadPrizePool`/`BadWinner`）+ v3 既有的 open/join 校验、quorum/重复/非验证者/low-s/长度、透支/坏费用/奖励预算、重复结算、过期退款、挑战两阶段与争议裁决、冻结仲裁、验证者轮换快照、治理 setter、digest 绑定、两步 owner 迁移、fuzz 守恒、Disputed/Frozen 超时兜底、2 个状态机 invariant | **79 项 = 77 个 test 函数（含 fuzz）+ 2 个状态机 invariant 函数**全过（2026-12-25 v4 实跑；invariant 默认 256 runs 与 `--fuzz-runs 512` 均 0 revert） |
| node:test 链下单元/集成 | `tests/chain-evm-v4-encoding.test.mjs`（`cast calldata` 交叉校验 516B/196B、`decodeSessionReturn` 33 字、99B/95B 摘要、descriptor 往返）、gate/relayer/settlement/tx/indexer/queue/points-bridge 等：摘要编码、calldata、mock RPC、dryRun/revert/timeout、治理/仲裁/treasury Safe calldata、`sync-record`、主网拦截、门禁字段失配、索引对账、队列确认/重试、桥差额计划 | 合计 707 项全过（79 文件，56 链文件 / 491 链测试） |
| 本地 E2E | `e2e:evm:admin-dispute`（部署 CLI、mint/points、治理、参数快照、Pending/challenge/resolveDispute 拆分退款、resolveFrozen、expire、withdraw、幂等续跑/漂移、积分守恒）184 断言；`e2e:evm:presigned`（独立随机验证者密钥分进程 `sign --validator-key-env` 签名 + 纯 gas daemon 预收 `settle` + 两步 owner/`sync-record` + 仲裁离线 `expire-disputed`/`expire-frozen` 超时 + 全阶段 indexer `reconcile` + v4 Phase E 三人座位赢家结算 / Phase F 空 bot 座位退款）117 断言；`e2e:chain:evm:local`（4 个真实 Chrome 页面走 `--evm` 结算与 dev-only 签名面板、settle/withdraw + v4 非零质押多座位正常真人胜/bot 空座位退款/draw `winner=255`/冻结后 `resolveFrozen` 守恒）162 断言 | 全过（2026-12-27 v4 本地 anvil 复跑） |
| 主网门禁演练 | 本地 `anvil --chain-id 8453`：无 ack/缺 attestation/模板 attestation 均在广播前拒绝且 nonce 不变；完整门禁部署+治理成功、`mainnetGate` 哈希写入、幂等续跑；relayer/daemon 主网拦截；Safe calldata selector 对照 `cast sig` | 28 项断言全过（临时脚本，未入库；见 `docs/mainnet-readiness.md` §6.1） |
| 只读真网预检 | Base Sepolia 与 Base 主网 `--preflight`（不签名不广播） | Base 主网 2026-12-19 旧 v3 字节码历史 `ready:true`（dataBytes 12,603、gasEstimate 2,804,943）；v3 历史本地 preflight `dataBytes 14,154 / gasEstimate 3,115,561`；当前 v4 artifact 未重跑真网预检，本地 anvil deploy 实测 `gasUsed 3,472,947` |

**Foundry 用例名（审计抽样索引）**：`testHappyPathSettleAndWithdraw`、`testFourSignaturesAccepted`、`testOpenRevertsOnInsufficientPoints`、`testJoinRevertsOnInsufficientPoints`、`testChallengeRevertsOnInsufficientPoints`、`testQuorumTwoReverts`、`testDuplicateSignerReverts`、`testNonValidatorSignerReverts`、`testHighSSignatureReverts`、`testMalformedSignatureLengthReverts`、`testEmptyAndOverflowSigListsRevert`、`testPayloadSessionMismatchReverts`、`testOverdrawReverts`、`testBadFeeTotalReverts`、`testBadResultReverts`、`testBadWinnerReverts`、`testSettleTwiceReverts`、`testSettleAfterExpiryReverts`、`testDrawSettlementRefundsHost`、`testExpireRefundsHostActive`、`testExpireRefundsHostOpened`、`testExpireBeforeDeadlineReverts`、`testExpireRejectsSettledSession`、`testChallengeWindowTwoPhaseFlow`、`testPendingDigestMismatchReverts`、`testChallengeUpheldCancelsAndRefunds`、`testChallengeRejectedSettlesAndForfeitsBond`、`testChallengeRevertsAfterWindow`、`testChallengeRevertsOnZeroEvidence`、`testChallengeRevertsWhenNotPending`、`testChallengeOnlyOnce`、`testResolveDisputeOnlyArbiter`、`testResolveDisputeRejectsWrongState`、`testResolveDisputeRejectsDigestMismatch`、`testFrozenResultThenArbiterResolves`、`testResolveFrozenValidation`、`testValidatorRotationUsesSnapshot`、`testSetValidatorsAccessAndValidation`、`testGovernanceSetters`、`testDigestBindsChainAndContract`、`testWithdrawFailureKeepsCredit`、`testFuzzSettleConservation`、`testFuzzOverdrawReverts`、`testChallengeWindowSnapshottedAtOpen`、`testSettleGraceSnapshottedAtOpen`、`testChallengeBondSnapshottedAtOpen`、`testCancelEventRefundIsUint256`、`testSettleWithFeesAboveUint64`、`testRewardsAboveRewardBudgetRevertOnSettle`、`testProposalEventCarriesCertificate`、`testFrozenEventsCarryCertificate`、`testOwnershipDefaultsAndTwoStepTransfer`、`testTransferOwnershipOverwriteCancelAndAccess`、`testFuzzTransferOwnership`、`testSetDisputeTimeoutBoundsAndOpenSnapshot`、`testExpireFrozenRejectsNonFrozenAndBeforeTimeout`、`testExpireFrozenTimeoutRefundsEscrowPermissionless`、`testExpireDisputedBeforeTimeoutAndDigestMismatchRevert`、`testExpireDisputedTimeoutExecutesPendingAndReturnsBondToChallenger`、`testExpireDisputedRejectsNonDisputed`、`testOwnershipRotationDoesNotBreakInFlightSettlement`、`test_OpenMultiSeatAndPartialJoinRules`、`test_TreasuryFeeExcludesHostJoinFeeAndEscrowConservation`、`test_SettleWinnersAcrossSeatsAndBotRefund`、`test_VersionFourDigestDomainIsolation`、`test_FrozenResolveAndTimeoutAndPartialJoinExpireConservation`、`invariant_PointsBackCreditsAndEscrow`、`invariant_NoOrphanValue`（完整列表见 `test/foundry/PummelSettlement.t.sol`）。

## 7. 已知限制与信任假设（审计/评审需明确接受或否决）

1. **中心化治理**：owner 支持两步迁移（零地址取消 pending），但仍无时间锁、无多签内建强制（需部署时设 Safe 或两步迁入 Safe）、无 pause/upgrade；owner 可无限 `mintPoints`。
2. **验证者 PoA 3-of-4**：验证者地址既签名又作为 `rewards` 收款槽位；证书由 ≥3 验证者签名；合谋风险由运维与治理承担。
3. **arbiter 裁量权与超时边界**：`Disputed`/`Frozen` 在各自超时点（`disputedAt`/`frozenAt` + `disputeTimeoutSnap`，下限 1 天、默认 7 天）之前由 arbiter 单点裁决，无内建多签/上诉；`resolveDispute` 仅在 `upheld=false` 时校验 digest 等于 pending，`upheld=true` 取消退款不校验证据内容。超时后任何人可调 `expireDisputed`（强制校验 `digest == pendingDigest` 后执行原 pending 证书、退 bond 给 challenger）或 `expireFrozen`（取消并 `_refundEscrow`）；`disputeTimeout` 只影响 open 之后的新会话快照。
4. **points 非资产**：无经济价值、不可转让、无 burn；主网 gas 是真实 ETH；链下账本与链上 points 通过 `evm-points-bridge` 单向 1:1 补差，链上超前（负差）只能人工报告。
5. **时间源**：`block.timestamp` + Base sequencer；依赖 L2 出块/排序器活性。
6. **链下 JS 独立实现**：`settlementDigest`/ECDSA 恢复/RLP/EIP-1559 编码均为零依赖纯 JS（与 Solidity 独立实现），需要审计方做双实现逐字节对照与测试向量核验（含 `secp256k1.js` 低 s 与 v 值）。
7. **门禁的边界**：`evm-mainnet-gate.js` 校验外部审计/评审/密钥托管的声明字段与 sha256 绑定，不验证报告内容的真实性；真实可信度依赖人工尽调与独立流程。
8. **前端/浏览器签名面板**：仅 dev-only 演示，测试钥可由公开房间信息推导；不属于主网签名路径。

## 8. 给审计方的问题清单（建议逐条书面回答）

1. `PummelSettlement` 是否满足：任意状态下 `totalMinted == Σ_known(points + credit) + Σ escrow + Σ disputed bond`，且 `address(this).balance == 0`？是否存在未覆盖的持久化/事件状态与 invariant 不一致路径？
2. 所有 `state` 转换是否互斥且不可重放？`settle`（window=0 一步终态）、`settle`（Pending 成熟）、`challenge`、`expire`、`resolveDispute` 在同一区块/相邻区块的竞争顺序是否均安全？
3. `_payout` 的 `Σ rewards ≤ rewardBudget`、`totalFee == feeCreate+feeJoin`、`prize/result/winner` 约束是否在所有终态路径（正常结算、争议拒绝、冻结仲裁）上等价；是否存在 fee 超过实际应收费但被证书放大的情况？（合约强制 `totalFee` 等于快照费，审计请确认 `feeCreate/feeJoin` 语义与整数宽度。）
4. `challengeBondSnap` 在 open 快照，但 owner 修改 `challengeBond` 是否影响在途 Disputed 会话的退款/没收金额？
5. `_digest` 字段布局与 JS `settlementDigest`/`buildEvmSettlement` 是否逐字节一致？`DOMAIN`/`VERSION`/`chainId`/`address(this)`/`sessionId` 绑定是否足以阻止跨链/跨合约/跨会话重放？
6. ECDSA 校验：非 65 字节、高 s、v 非 27/28、r/s 为 0/越界、重复签名者、非验证者、签名数量 0 或 >4 是否全部拒绝？`address(0)` 恢复是否可能通过？
7. `setValidators` 的 valEpoch 增长、旧 epoch 保留、零地址/重复拒绝；在途会话使用 `sess.valEpoch` 的快照是否在所有入口（含 `resolveFrozen` 派款给验证者）一致？
8. 事件静态 tuple 布局（`SettlementProposed` 15 字、`SessionFrozen` 14 字、`SessionSettled` 14 字、`FrozenResolved` 7 字、`SessionCancelled` uint256）是否与 `src/chain/evm-indexer.js` 解码和 `docs/evm-l2-settlement.md` 文档完全一致？
9. `mintPoints` 无限增发 + 无 burn 对账本守恒模型的影响；`evm-points-bridge` 的负差处理是否足够透明？
10. 主网广播门禁是否存在绕过（默认 `allowMainnet=false`、CLI 四条件、daemon 启动检查、`--dry-run` 与 `--no-wait` 交互、`governance-calldata` 不广播）；`deploySettlement` 的构造参数与 `predictedContract` 校验是否可被操纵？
11. 链下队列/daemon 的签名校验、状态机（pending/submitted/confirmed/failed/retrying）、重试/幂等/确认深度是否存在双花或漏签；`sigs` 是否可能被伪造/混入重复签名？
12. 密钥与治理流程（`docs/safe-key-management.md`）：Safe owner 支持两步 `transferOwnership`/`acceptOwnership`（含 Safe→Safe 两步迁移与零地址取消）与两步流程职责分离、deployer/relayer/validator 职责分离、轮换与应急是否覆盖单点失效与密钥泄露场景？哪些风险必须由书面政策/多签阈值/监控补偿，哪些应在合约/工具层修复？

13. 两步 owner 迁移（`transferOwnership(address(0))` 取消、`acceptOwnership` 仅 `pendingOwner` 可调）是否在所有分支防止了 owner 被烧到零地址？`disputeTimeout` 下限 1 天与 `disputeTimeoutSnap` open 快照是否足以防止 owner 临时缩短超时配合 `expireDisputed` 绕过挑战审查？`expireDisputed` 把 bond 退 challenger（而非没收给 host）是否会形成“无成本挑战/刷 gas 退积分”之外的激励扭曲（积分无经济价值前提是否成立）？

## 9. 交接清单（准备给外部审计/评审方的材料包）

- [ ] `contracts/PummelSettlement.sol`、`contracts/PummelSettlement.artifact.json`（提交时附带 §1 的 `sourceSha256` 与 git commit）。
- [ ] `test/foundry/PummelSettlement.t.sol`、`tests/chain-evm-*.test.mjs`、`scripts/e2e-evm-admin-dispute.mjs`、`scripts/e2e-chain-evm-local.mjs`。
- [ ] `src/chain/evm-*.js`、`src/chain/secp256k1.js`、`scripts/evm-*.mjs`、`docs/evm-l2-settlement.md`、本文件、`docs/safe-key-management.md`、`docs/mainnet-readiness.md`、`deployments/README.md`。
- [ ] 审计方出具报告后，在 `deployments/mainnet-attestation.json` 记录 `audit.{auditor,reportSha256,completedAt,completed:true}`；独立评审记录 `independentReview.{reviewer,reportSha256,completed:true}`——**禁止在未取得真实报告前填 true 或伪造哈希**。
- [ ] 任何合约/关键链下代码改动后必须重建 artifact、重跑 §1 全部命令并重新审计；旧 attestation 因 `artifactSourceSha256` 不匹配自动失效。
- [ ] 审计前请确认没有把任何真实私钥、助记词、RPC 密钥写入仓库、测试 fixture 或文档。

## 10. 关联文档

- `docs/mainnet-readiness.md`：主网前置阶段清单、门禁、只读预检与本地演练记录。
- `docs/safe-key-management.md`：Safe 多签、独立密钥管理与事故应急预案。
- `docs/evm-l2-settlement.md`：合约规格、编码规范、§13.8 主网门禁与测试矩阵。
- `docs/positioning.md` §5：未审计即不接真资产的五条红线。
- `deployments/README.md`：部署记录与主网/测试网模板。