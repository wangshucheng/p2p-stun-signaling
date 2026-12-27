# 主网前置手册（Mainnet Readiness）

> **2026-12-25 v4 字节码更新与测试网证据对应关系**：2026-12-19 Base Sepolia 彩排（`deployments/base-sepolia.json` 的 `0x96ece69da4acede3cb17cb10e2d37350d59a2061` 及 Safe-owned 彩排合约 `0x20e83b1ef22d91493d7233c71e6d8da1f47198aa`）对应旧版 v3 字节码（initcode 12,507 B；其 sourceSha256 为 `f706a5595ab92a170b5a3de1507e05d053071c0d8ec94f1632cf51e8a99d0b43`；更早治理加固前为 `b5cd…`），是**旧版 v3 字节码部署记录，非当前 v4 字节码彩排证据**。当前 v4 源码新增 8 座位 `seatWallets`/`stakePerPlayer`/`playerPool`/`feeJoin` 按人数计费与 99B `winnerSeat` 派款，`VERSION = 4`，当前 artifact 为 initcode 15,710 B / runtime 15,375 B / ABI 96 项 / `sourceSha256 = 0cf103c3cc929f89186854575746f094cf9a71d4e2918ec148e94447e5765692`。主网门禁的 `testnetRecordSha256` 只绑定记录文件哈希、**不自动比对测试网链上 bytecode 是否等于当前 artifact 字节码**，因此**在任何主网 attestation 之前，必须人工确保用当前 v4 artifact 重新完成一次 Base Sepolia 部署与治理/结算彩排并更新 `deployments/base-sepolia.json`**（否则测试网证据对应的不是待上主网的代码；重部署用 `--force-redeploy` 新地址，不要试图把旧记录改哈希冒充）。

> **当前状态（2026-12-19）**：合约未经过第三方审计、未配置独立密钥管理、未在 Base 主网部署；**Base Sepolia 真实测试网彩排记录 `deployments/base-sepolia.json` 已生成**（测试角色/EOA owner，仅无经济价值积分）；同日在 Base Sepolia 完成了 Safe 2-of-3 治理彩排（测试 Safe `0xb47d9d8080452a2204555b4aa2d928c9981bad4c` → Safe-owned 测试合约 `0x20e83b1ef22d91493d7233c71e6d8da1f47198aa`，`governance-calldata` → Safe 执行 → `info`/`sync-record`）以及对局结算彩排（两局 `mint-points → open → join → settle 提案 → challenge → resolveDispute → withdraw`，含驳回与支持两条裁定路径，积分守恒、合约 ETH 余额 0），证据日志见 `deployments/base-sepolia-rehearsal.json`（不含私钥；真实测试网未等待 3600s 挑战窗口走无争议 finalize 路径，该路径由本地 anvil 覆盖）；**没有在主网广播过任何交易**。`docs/positioning.md` §5 红线「未审计即不接真资产」保持不变。本文只记录主网前的工程门禁、清单与操作模板，不构成任何上线、审计结论或可用性声明。真实主网广播被代码级门禁拒绝，直到下文全部前置条件以可核验文件形式落地。

## 1. 红线与定位

- [docs/positioning.md](./positioning.md) §5 红线：不充值、不对内/对外托管、不以任何演示密钥签名；真实部署的前置条件 = 独立安全评审 + 外部审计完成 + 独立密钥管理 + `deployments/base-sepolia.json` 写入真实 `contract / txHash / chainId`。
- `PummelSettlement` 是**积分托管版**（points-escrow）：合约不持有 ETH、无 payable 入口，只记账无经济价值的内部积分。**主网 gas 是真实 ETH，但链上 points 不是资产、不承诺兑换**。任何主网部署前需先确认这个定位值得付出真实 gas，并且运营方愿意承担 owner 权限带来的信任成本。
- 浏览器签名面板（`?evmSign=1`）仅 dev-only，公开房间信息可推导测试钥，**不得用于真资金或主网**（见 `docs/evm-l2-settlement.md` §13.4）。

## 2. 四层主网广播门禁（代码已落地）

| 层 | 位置 | 行为 |
| --- | --- | --- |
| 库层 | `src/chain/evm-relayer.js` | `EvmRelayer` 构造参数 `allowMainnet` 默认 `false`。`send()` 在 `!dryRun` 且解析出的 chainId 属于已知主网（`1, 10, 56, 137, 324, 8453, 42161, 59144, 534352, 81457`）且未显式开启时，**在估气/签名/广播之前抛出** `refusing to broadcast a transaction on mainnet chainId <id> ...`。`dryRun:true` 只本地签名，不拦截。`withKey()` 透传/可覆盖 `allowMainnet`。 |
| 部署 CLI 层 | `scripts/evm-deploy.mjs` | 新增 `--network base-mainnet` 预置（RPC `https://mainnet.base.org`，chainId `8453`，浏览器 `https://basescan.org`）。非 `--dry-run` 且 RPC 解析出的 chainId 为主网时，在任何广播之前调用 `src/chain/evm-mainnet-gate.js` 的 `checkMainnetGate()`；任何一项不满足即 `mainnet broadcast refused` 退出 1，不写记录、不发交易。 |
| 运维 CLI 层 | `scripts/evm-relayer.mjs`、`scripts/evm-relayer-daemon.mjs`、`scripts/evm-points-bridge.mjs` | 均支持 `--key-env VAR` / `--key-file PATH` 避免私钥进 argv（`sign` 另支持 `--validator-key-env` 传验证者钥）。relayer/daemon/points-bridge 的主网广播都需要显式 `--mainnet-ack`；daemon 在启动时、读取任何任务前即拒绝未带 `--mainnet-ack` 的主网 chainId；**主网 daemon 即使带 `--mainnet-ack` 也拒绝任何 `--validator-key`**（必须预收 `sigs` 提交），非主网 daemon 带 `--validator-key` 也需显式 `--allow-validator-keys`（dev-only 并打 stderr WARNING）。 |
| 文档/CI 层 | `scripts/check-docs.mjs` | 校验主网模板文件存在、schema、无密钥字段，以及 README / 本手册中被引用的 `npm run` 脚本存在。 |

### 2.1 `--mainnet-ack` 之外还必须满足的四项（`checkMainnetGate`）

1. **`--record <path>`**：必须给出持久化部署记录路径（Base 主网约定 `deployments/base-mainnet.json`），避免无记录的匿名广播。
2. **`--attestation FILE`**（默认 `deployments/mainnet-attestation.json`）：主网前置声明（readiness attestation），模板见 `deployments/mainnet-attestation.example.json`。必须同时满足：
   - `version === 1`，`network` 非空，`chainId` 等于目标链（`8453`）；
   - `artifactSourceSha256` 严格等于当前 `contracts/PummelSettlement.artifact.json` 的 `sourceSha256`（字节码/源码一旦改动，旧声明立即失效，必须重审）；
   - `audit.completed === true` + `auditor` 非空 + `reportSha256` 64 位十六进制 + `completedAt` 非空（外部审计）；
   - `independentReview.completed === true` + `reviewer` 非空 + `reportSha256` 64 位十六进制（独立安全评审）；
   - `keyManagement.independent === true` + `custody` 非空（独立密钥托管，例如 Safe 多签地址与签名策略）；
   - `testnetRecordSha256` 必须等于 `--testnet-record` 文件**原始字节**的 sha256。
3. **`--testnet-record FILE`**（默认 `deployments/base-sepolia.json`）：必须是真实 Base Sepolia 部署记录：`chainId === "84532"`、`contract` 为非零 `0x` 地址、`txHash` 为非零 32 字节哈希、`deployedAt` 非空。仓库里的 `deployments/base-sepolia.example.json`（全零占位）与 `deployments/base-mainnet.example.json` 永远无法通过校验。
4. **`--mainnet-ack`**：操作者的显式确认开关。`EvmRelayer` 构造时也会因它设置 `allowMainnet`（库层的第二道拦截不会因此失效：`checkMainnetGate` 在广播前独立校验）。

`deployments/mainnet-attestation.example.json` 中所有 `completed/independent` 均为 `false`；把它原样拷到默认路径也只会得到列出全部缺失项的拒绝信息（见 §6.2 本地演练 (c)）。**门禁模块不验证外部审计报告内容真伪，只绑定报告哈希与声明字段；报告真实有效性依赖人工尽职调查与独立评审流程。**

> 预收签名与 daemon 密钥隔离全链路验证：本地 anvil 运行 `npm run e2e:evm:presigned`（117 断言：4 把随机独立验证者钥、3 个独立 `sign --validator-key-env` 子进程签名、只持 gas 钥的 daemon 完成预收 `settle` 及 `expire-disputed`/`expire-frozen` 超时活性任务、两步 owner 交接与 `sync-record`、各阶段 indexer `reconcile` 守恒且 `unknownLogs=0`）。已纳入 CI `evm-contract-and-e2e`。

## 3. 关键信任模型与已识别风险（批判性清单）

这些是主网前必须向参与方与审计方明确披露的结构性事实，不是待办里的装饰项：

| 风险 | 事实 | 主网影响 / 缓解 |
| --- | --- | --- |
| owner 迁移与治理权力 | 合约支持两步 `transferOwnership` → `acceptOwnership`（向零地址转移取消 pending，不会转给 0 地址烧死 owner）；仍无 `renounceOwnership`、upgrade、pause、timelock。 | 主网仍推荐构造部署时直接把 `--owner` 设为 Safe。若初始是 EOA 或需轮换 Safe owner，可经两步迁移：当前 owner 执行 `transfer-ownership` calldata，新 owner（Safe）执行 `accept-ownership` calldata。迁移本身不削弱 `mintPoints`/验证者轮换等权力，仍需多签策略约束。 |
| owner 权力集中 | owner 可无限 `mintPoints`、轮换 4 个 validators、改 arbiter/treasury、改 challengeWindow/challengeBond/settleGrace。 | owner 私钥泄露 = 积分总量与仲裁角色全部失守；外部审计/评审必须覆盖该治理模型；建议 Safe 多签 + 明确签名人政策，并在 `attestation.keyManagement.custody` 中写清。 |
| PoA 验证者 | settle 证书由 owner 指定的 4 个 validator 地址按合约阈值验签；客户端侧依赖 `settleAddress` 配置。 | validator 私钥运维与轮换是运营责任；4 个地址不要都放在同一台机器/同一人手上；客户端配置与链上 `getValidator` 不一致会导致 settle 失败。 |
| points 无经济价值 | 积分不可赎回、合约无 payable；但主网 gas 为真实 ETH；`challenge` 需要扣 caller 的 points（非 ETH）。 | 先算清主网部署 + 治理 + 运维的 gas 预算（§5 实测部署估算约 0.0000387 ETH @ 当时费率，L1 费会波动）；若无真实用户需求，留在 Base Sepolia 即可。 |
| 公共 RPC 信任 | `--network base-mainnet` 默认 `https://mainnet.base.org` 是公共端点。 | 真实部署前换自有/付费 RPC 并交叉核对 `eth_chainId` 与区块浏览器；CLI 已把 `eth_chainId` 与 preset 做硬校验。 |
| 私钥输入 | `--key` 仍会出现在 argv/进程表/shell 历史。 | 主网强制推荐 `--key-env` 或 `--key-file`（CLI 三者互斥）；部署机临时目录与 shell 变量用后即清；deployer 只放刚好够用的 gas。 |
| attestation 自证 | attestation 是操作者自填 JSON，门禁只做格式/哈希/绑定校验。 | 不能把「门禁通过」当作审计结论；真实有效性由外部审计报告、独立评审与多签治理流程背书。 |
| 浏览器面板 | `?evmSign=1` 的签名面板仅 dev-only，测试钥可从公开房间信息推导。 | 严禁对主网合约启用或对外宣称可用；主网阶段只允许 CLI 显式签名。 |
| 部署器与 owner 分离 | 无治理标志时 deploy CLI 允许 `--key`（deployer EOA）≠ `--owner`（Safe）。带治理标志时 CLI 在部署前要求 `--key == --owner`。 | 推荐主网：deployer EOA 只负责部署（无治理标志），部署后用 `evm-relayer.mjs governance-calldata` 导出 calldata，经 Safe Transaction Builder 在多签内执行 `set-validators / set-challenge-config / set-settle-grace / set-treasury / set-arbiter / mint-points`。 |

## 4. 阶段清单（未完成项即主网阻塞项）

| 阶段 | 内容 | 验收标准 | 状态（2026-12-19） |
| --- | --- | --- | --- |
| 0 | 合约加固、本地 E2E、预检工具、主网门禁、Safe calldata 导出 | `npm test` 464 例全过；Foundry 64 项全过；本地 8453 门禁演练 28 项全过；只读 Base 主网预检 `ready:true` | **已完成（仅代码与只读预检）** |
| 1 | 独立安全评审 | 评审方出具报告（记录 `independentReview.reviewer/reportSha256`）；待审材料见 `docs/audit-readiness-package.md` | 未开始（交付包已备） |
| 2 | 外部审计 | 审计方出具报告并关闭高/中危项（记录 `audit.auditor/reportSha256/completedAt`）；若改代码必须重跑 artifact 并重审 | 未开始（审计交付包已备） |
| 3 | 独立密钥管理 | 确定 owner（推荐 Safe 多签）与 deployer（仅 gas EOA）；明确签名人/阈值/恢复流程；写入 `keyManagement.custody`；操作手册见 `docs/safe-key-management.md` | 未开始（runbook 已备） |
| 4 | Base Sepolia 真实部署 | 用有资金测试网私钥执行 `--network base-sepolia --key-env ... --record deployments/base-sepolia.json`；`evm-relayer info` 核验角色/参数；BaseScan 可查；记录提交入库 | **已完成（2026-12-19 彩排）**：contract `0x96ece69da4acede3cb17cb10e2d37350d59a2061`、部署 tx `0x312e5be9...240c1d`；owner/arbiter/treasury/4 validator 为 Base Sepolia 测试角色（owner 为 EOA，非主网 Safe），治理三项已上链（`valEpoch=1`），`info`/`sync-record --dry-run` 一致，runtime bytecode 12,179 B 与当时旧版 artifact（initcode 12,507 B）一致（当前新 artifact 为 13,723 B，待重新测试网彩排）。同日完成：① Safe 2-of-3 彩排（测试 Safe `0xb47d9d80...bad4c` 拥有测试合约 `0x20e83b1e...198aa`，三笔 `governance-calldata` 经 Safe `execTransaction` 执行并由 `info`/`sync-record` 核对）；② 对局结算彩排（两局 `mint-points/open/join/settle 提案/challenge/resolveDispute/withdraw`，含驳回与支持路径，积分守恒、合约 ETH 余额 0）。证据见 `deployments/base-sepolia-rehearsal.json`；真实测试网未等待 3600s 走无争议 finalize（本地 anvil 已覆盖）。 |
| 5 | 填写主网前置声明（readiness attestation） + 只读主网预检 + 主网部署 | `deployments/mainnet-attestation.json` 全字段真实且 `testnetRecordSha256` 匹配；`npm run evm:preflight:base-mainnet` 按真实参数复核；按 §6 模板执行并写 `deployments/base-mainnet.json` | 门禁与预检就绪；**真实广播阻塞于阶段 1–3（外部审计、独立评审、独立密钥管理）** |
| 6 | 部署后核验与运维 | `evm-relayer info` 对账；relayer daemon 用 `--mainnet-ack` + 纯 gas `--key-env`（预收签名，禁 `--validator-key`）；indexer `--reconcile` 归零；points-bridge 或 Safe `mint-points`；gas 余额与 spool/state 监控；事故预案 | 仅本地演练覆盖（`--once` 启动与空 spool） |

## 5. 只读 Base 主网预检（已实测）

命令（`npm run evm:preflight:base-mainnet` 等价）：

```bash
node scripts/evm-deploy.mjs --network base-mainnet --preflight \
  --from 0x000000000000000000000000000000000000dEaD \
  --owner 0x1111111111111111111111111111111111111111
```

2026-12-19 实测输出（**治理加固前旧字节码** initcode 12,507 B 的历史快照；当前 v4 artifact initcode 15,710 B、runtime 15,375 B、ABI 96 项、部署 calldata 15,806 B（`sourceSha256 = 0cf103c3cc929f89186854575746f094cf9a71d4e2918ec148e94447e5765692`）；本地 anvil `e2e:evm:admin-dispute` 实测 deploy gasUsed 3,472,947（v3 历史预检 gasEstimate=3,115,561）；下表 `gasEstimate`/`dataBytes`/`gasLimit` 为旧版历史值，真网操作前必须重跑预检）。

`--preflight` 只读：不发交易、不签名、不需要 `--mainnet-ack`；`0x…dEaD` 只是占位观察地址，切勿用于真实部署。实测字段如下：

| 字段 | 值 |
| --- | --- |
| `network` / `chainId` / `rpc` / `explorer` | `base-mainnet` / `8453` / `https://mainnet.base.org` / `https://basescan.org` |
| `from` / `nonce` | `0x000000000000000000000000000000000000dead` / `0` |
| `predictedContract` | `0x9b137463d4e7986d7f535f9b79e28b4ef1938e9b`（仅由该占位地址 + nonce 0 推导，换地址/换 nonce 即变） |
| `dataBytes` | `12603`（12,507 B initcode + 96 B 构造参数） |
| `artifactCompiler` | `solc 0.8.24+commit.e11b9ed9` |
| `gasEstimate` / `gasLimit` / `blockGasLimit` | `2804943` / `3511178`（×1.25 余量）/ `40000000` |
| `baseFeePerGas` / `maxPriorityFeePerGas` / `maxFeePerGas` | `5000000` / `1000000` / `11000000` wei（0.005 / 0.001 / 0.011 gwei） |
| `l2FeeWei` / `l1FeeWei` / `totalFeeWei` | `38622958000000` / `63764985150` / `38686722985150` wei（约 0.0000387 ETH） |
| `balanceWei`（占位地址） | `4624558885496724428` wei（Base 上燃烧地址恰有余额，故本次 `ready:true`） |
| `checks` / `issues` | `chainId`、`feeFloor`、`estimateGas`、`balance` 全 `ok:true`；`issues: []` |

**解读边界**：`ready:true` 只说明该发送地址在**当下费率快照**下能覆盖部署估算；L1 数据费随 L2 拥堵波动，换真实 deployer 地址后 `predictedContract`/`balance` 都会变。预检不触发主网门禁，也不代表获准广播。参考：同样只读的 Base Sepolia 预检入口为 `npm run evm:preflight:base-sepolia`。

## 6. 操作手册

### 6.1 本地 8453 主网路径演练（零成本，已实测 28/28 通过）

用 `anvil --port 19545 --chain-id 8453` 起一条 chainId 与 Base 主网相同的本地链，配合临时伪造的 Base Sepolia 记录、临时 attestation、临时密钥文件（均在系统临时目录，不入库），用 `%TEMP%\p2p-mainnet-gate-rehearsal.mjs` 验证（2026-12-19 实测结果）：

- (a) 不带 `--mainnet-ack` 直接 `evm-deploy.mjs --rpc http://127.0.0.1:19545 --key-env <VAR> --owner <acc0> --record <tmp> --settle-grace 3` → 退出 1，stderr 为 `mainnet broadcast refused` 且点名 `--mainnet-ack`；deployer nonce 保持 `0`；未写记录文件。
- (b) 带 `--mainnet-ack --record <tmp>` 但默认 `deployments/mainnet-attestation.json` / `deployments/base-sepolia.json` 不存在 → 退出 1，同时报告 `missing readiness attestation deployments/mainnet-attestation.json` 与 `missing verified testnet deployment record deployments/base-sepolia.json`；nonce 仍为 `0`。（**注**：这是演练当时的结果；`deployments/base-sepolia.json` 已于 2026-12-19 生成真实记录，`mainnet-attestation.json` 仍不存在。）
- (c) 用仓库模板 `deployments/mainnet-attestation.example.json` 充当 attestation → 退出 1，列出 `audit.completed must be true`、`independentReview.completed must be true`、`keyManagement.independent must be true`、`testnetRecordSha256 does not match ...`；nonce 仍为 `0`。
- (d) 完整门禁（`--mainnet-ack` + 临时 attestation + 临时 Base Sepolia 记录）+ `--key-env` + `--owner <acc0>` + `--validators/--challenge-window/--challenge-bond/--settle-grace` → 部署与治理交易成功；合约有 runtime code；记录写入 `mainnetGate.attestationSha256` / `mainnetGate.testnetRecordSha256` 且与文件 sha256 一致；`chainId` 记录为 `"8453"`。
- (e) 同记录同参数重跑 → `resumed:true`，`txs.deploy.skipped:true`，三项治理均 `skipped:true, reason:'already-set'`。
- (f) `evm-relayer.mjs address --key-file <file>` 正确派生地址；`evm-relayer.mjs withdraw --network base-mainnet --rpc http://127.0.0.1:19545 --contract <c> --key-file <file>` 未带 `--mainnet-ack` → 退出 1，报 `refusing to broadcast a transaction on mainnet chainId 8453`。
- (g) `evm-relayer-daemon.mjs ... --chain-id 8453 --once` 未带 `--mainnet-ack` → 启动即拒绝；带 `--mainnet-ack` 且空 spool → `--once` 正常完成（`picked:0, pending:0`）；带 `--mainnet-ack` 但同时带 `--validator-key` → 仍在读 spool 前拒绝（2026-12-25 代码强制）。
- (h) 6 个 `governance-calldata` 动作的 selector 与 `cast sig` 一致：`setValidators(address[4])`=`0x58ceba76`、`setChallengeConfig(uint32,uint256)`=`0x9bb844b4`、`setSettleGrace(uint32)`=`0x7381164e`、`setTreasury(address)`=`0xf0f44260`、`setArbiter(address)`=`0x1c9c088a`、`mintPoints(address,uint256)`=`0x72d1dc94`。

对应单测：`tests/chain-evm-mainnet-gate.test.mjs`（7 例：主网链表、sha256 向量、attestation 各字段拒绝、testnet record 校验、完整门禁、模板永不通过）、`tests/chain-evm-relayer.test.mjs` 新增主网广播拦截用例。临时演练脚本与日志不属于仓库产物。

### 6.2 真实部署前置步骤（Base Sepolia 彩排 → 主网）

1. **已完成**：按 `deployments/README.md`「Base Sepolia 彩排手册」完成 Base Sepolia 真实测试网彩排，`deployments/base-sepolia.json` 已落盘（2026-12-19；contract/txHash/角色见该文件与 `deployments/README.md`），并通过 `evm-relayer info`、`sync-record --dry-run` 与 runtime bytecode 比对核验。同日还完成了 Safe 2-of-3 治理彩排与对局结算彩排（`deployments/base-sepolia-rehearsal.json`）：Safe-owned 测试合约 `0x20e83b1ef22d91493d7233c71e6d8da1f47198aa` 经 `governance-calldata → Safe execTransaction → info/sync-record` 配置成功；canonical 合约完成两局 `mint-points/open/join/settle 提案/challenge/resolveDispute/withdraw` 并验证积分守恒。该记录与 Safe 均为 Base Sepolia 专用测试角色，只用于测试网彩排，不代表主网密钥管理选型；阶段 1–3（独立评审、外部审计、生产独立密钥管理）仍未完成。
2. 完成阶段 1–3（独立评审、外部审计、独立密钥管理）。把审计报告哈希、评审报告哈希、Base Sepolia 记录文件 sha256 填入 `deployments/mainnet-attestation.json`（从示例复制，不要提交任何私钥/助记词）：
   ```bash
   # 记录文件原始字节 sha256（Linux/macOS）
   sha256sum deployments/base-sepolia.json
   # 当前（2026-12-19）实测：111c2b93d9a16a0d70e86c122ee71065072dcb8b9f1f969824018812a7db4bb4
   # 若改动了合约，先重建 artifact 并确认 sourceSha256 与 attestation.artifactSourceSha256 一致
   ```
3. 用真实参数重跑只读预检（见 §5；把 `--from` 换成 deployer 地址，把 `--owner` 换成 Safe 地址，按需带 `--validators/--challenge-window/--challenge-bond/--settle-grace`）。

### 6.3 主网部署命令模板（**当前不可执行：阶段 1–3 未完成时会被门禁拒绝**）

```bash
# 1) 私钥只放环境变量或权限 600 的临时文件，不放 argv
read -rsp 'DEPLOYER_KEY: ' DEPLOYER_KEY; echo
export DEPLOYER_KEY

# 2) 主网部署（owner 若为 Safe，以下用 --owner <safe>；不要带治理标志，治理走 Safe 多签）
node scripts/evm-deploy.mjs --network base-mainnet \
  --key-env DEPLOYER_KEY \
  --owner <safe-or-owner> --arbiter <arbiter> --treasury <treasury> \
  --mainnet-ack \
  --attestation deployments/mainnet-attestation.json \
  --testnet-record deployments/base-sepolia.json \
  --record deployments/base-mainnet.json

unset DEPLOYER_KEY
```

注意：
- 若必须让 deployer 同时执行 `--validators / --challenge-window / --challenge-bond / --settle-grace`，则 `--key` 必须等于 `--owner`；owner 为 Safe 时 `--key` 不可能是 Safe，因此会先在部署前被拒绝（这是有意的：避免部署成功但治理失败留下半成品记录）。
- 中断/超时后直接重跑同一命令：会校验链上 runtime bytecode 与 artifact `deployedBytecode` 逐字节一致，跳过部署并只补缺失治理；`mainnetGate` 信息会在重跑时重新校验并保持写入记录。
- 部署记录写入 `deployments/base-mainnet.json`（结构见 `deployments/base-mainnet.example.json`，额外包含 `mainnetGate.{attestationPath,attestationSha256,testnetRecordPath,testnetRecordSha256}`，不含任何私钥字段）。

### 6.4 Safe 多签 owner 治理（离线 calldata 导出）

主网选 Safe 多签时推荐 `--owner` 在部署构造参数里直接是 Safe 地址；合约已支持两步 `transferOwnership`/`acceptOwnership`（向 `address(0)` 转移取消 pending），初始 owner 为 EOA 或需更换 Safe 时也可事后两步迁移（`governance-calldata transfer-ownership --to <newOwner>`，再由新 owner 执行 `governance-calldata accept-ownership`）。之后所有 owner-only 操作（以及 arbiter/treasury 为 Safe 时的 `withdraw`/`resolve-dispute`/`resolve-frozen`）都用 `evm-relayer.mjs governance-calldata`（别名 `safe-calldata`）离线生成（不需要私钥、不需要 RPC）：

```bash
node scripts/evm-relayer.mjs governance-calldata set-validators --network base-mainnet \
  --contract <deployed-contract> --validators <v0>,<v1>,<v2>,<v3>
node scripts/evm-relayer.mjs governance-calldata set-challenge-config --network base-mainnet \
  --contract <deployed-contract> --window 3600 --bond 1000000000000000
node scripts/evm-relayer.mjs governance-calldata set-settle-grace --network base-mainnet \
  --contract <deployed-contract> --grace 600
node scripts/evm-relayer.mjs governance-calldata set-dispute-timeout --network base-mainnet \
  --contract <deployed-contract> --dispute-timeout 604800
node scripts/evm-relayer.mjs governance-calldata transfer-ownership --network base-mainnet \
  --contract <deployed-contract> --to <newSafe>
# 以下由“新 owner（pendingOwner Safe）”作为一笔 Safe 交易执行，用于完成两步接收：
node scripts/evm-relayer.mjs governance-calldata accept-ownership --network base-mainnet \
  --contract <deployed-contract>
node scripts/evm-relayer.mjs governance-calldata set-treasury --network base-mainnet \
  --contract <deployed-contract> --treasury <address>
node scripts/evm-relayer.mjs governance-calldata set-arbiter --network base-mainnet \
  --contract <deployed-contract> --arbiter <address>
node scripts/evm-relayer.mjs governance-calldata mint-points --network base-mainnet \
  --contract <deployed-contract> --to <address> --amount <points>
```

输出 JSON 含 `action / chainId / contract / value:"0" / selector / data`，带 `--contract` 时额外输出 `safeBatch: [{ to, value:"0", data }]`（加 `--batch-only` 仅输出该数组），可直接粘贴进 Safe Transaction Builder 的交易批次（执行前在 Safe UI 人工核对 `to`、selector 解码出的方法名与参数）。`set-validators` 也支持 `--descriptor descriptor.json`（取 4 个 miner 按 id 排序的 `settleAddress`）。`mint-points` 与 `evm-points-bridge apply` 二选一：owner 为 Safe 时只能用 calldata 方式逐地址/批量执行（`safeBatch` 可追加多条 `mintPoints` 组成一笔多签交易）。arbiter/treasury 为 Safe 时同样导出：`resolve-dispute`（需 `--sid --uphold --descriptor --settlement --state-root` 及可选结算参数复现 pendingDigest）、`resolve-frozen`（`--sid --rewards --prize --winner`）、`withdraw`（treasury 取出手续费）。

### 6.5 部署后核验与运维（主网）

1. `evm-relayer.mjs info --network base-mainnet --contract <c>`（无需私钥）核对 `owner/arbiter/treasury/validators/challengeWindow/challengeBond/settleGrace/valEpoch`；随后 `sync-record --record deployments/base-mainnet.json --dry-run` 核对差异、去掉 `--dry-run` 原子同步记录（保留 deployer/txHash/deployedAt/mainnetGate）；在 `https://basescan.org` 核对合约地址与 `txHash`、runtime bytecode 与 artifact 匹配。
2. 运维三件套在主网的行为：
   - indexer（`npm run evm:index -- --reconcile ...`）只读：对账 `Σ PointsMinted == getTotalMinted`、逐会话承诺额 `escrowOf`、已知地址守恒；不需要私钥。
   - relayer daemon（`npm run evm:daemon -- ...`）：必须 `--mainnet-ack` + `--key-env/--key-file`；relayer 私钥应只有 gas，不持有 owner 权限；**主网严禁传 `--validator-key`（代码强制拒绝，即使带 `--mainnet-ack`）**，结算作业一律用 `sigs` 预收签名（各验证者在独立环境用 `evm-relayer.mjs sign --validator-key-env ...` 离线签名汇总）；spool 目录与 state 文件放持久化磁盘并限制权限；首轮可加 `--once` 核对。
   - points-bridge（`npm run evm:points-bridge -- apply ...`）：owner 为 EOA 时带 `--mainnet-ack` 执行；owner 为 Safe 时只用 `plan` 生成差额，再转成 Safe `mint-points` calldata。
3. 监控/预案：relayer gas 余额告警、spool 积压与 `failed` 任务、challenge 窗口与 settleGrace 参数变更需公告、owner/validator 私钥泄露应急预案（因无 pause/upgrade，预案只能依赖轮换 owner 无法完成——若 owner 是 Safe 则可轮换 Safe owner 角色/新增 owner 地址；若 owner 是单 EOA 泄露则需新合约迁移，这是选择 Safe 的核心理由）。

## 7. 未决决策（需项目方拍板，门禁无法替代）

1. 主网是否确定为 Base mainnet（chainId 8453）？（当前 `base-mainnet` 预设按此实现；其他链需自行加 preset，且同样受主网门禁约束。）
2. owner 用 Safe 多签还是单 EOA？阈值与签名人名单？谁负责部署后向 Safe 提交 calldata？
3. `arbiter` / `treasury` 地址；4 个 validator 的 `settleAddress` 归属与运维方；初始 `challengeWindow` / `challengeBond` / `settleGrace` 主网取值。
4. 是否与外部审计/独立评审方签约并完成；谁签署 `mainnet-attestation.json` 并在 PR 中提交（当前无任何真实报告）。
5. 谁提供有资金的 Base 主网 deployer 私钥（不得入库；CLI 只通过 `--key-env`/`--key-file` 读取）？Base Sepolia 彩排已使用本机仓库外的测试专用密钥完成（不用于主网，也不构成主网密钥管理）；彩排地址见 `deployments/base-sepolia.json`，仅测试用途。
6. 在 points 无经济价值的前提下，是否值得为它支付真实主网 gas 与多签治理成本？若答案是否定，留在 Base Sepolia 彩排阶段即可。

## 8. 关联文档

- `docs/positioning.md` §5：红线与真实部署前置条件全文。
- `docs/audit-readiness-package.md`：交给外部审计/独立评审方的待审交付包（版本指纹、权限矩阵、威胁模型、测试证据映射、审计问题清单）。
- `docs/safe-key-management.md`：Safe 多签与独立密钥管理运行手册（角色分离、Safe 配置、`governance-calldata`/`safe-calldata` → Transaction Builder、`sync-record` 记录同步、轮换与应急预案）。
- `docs/evm-l2-settlement.md` §13.8：主网门禁与预检的架构口径；§13.3 relayer CLI；§13.6 运维化；§13.7 P2 运维三件套。
- `deployments/README.md`：部署记录约定、Base Sepolia 彩排手册与主网预置记录说明。
- `deployments/base-mainnet.example.json` / `deployments/mainnet-attestation.example.json`：记录与就绪声明字段模板（均为占位，不是部署结果）。
- `src/chain/evm-mainnet-gate.js`：门禁校验实现；`scripts/evm-deploy.mjs` / `scripts/evm-relayer.mjs` / `scripts/evm-relayer-daemon.mjs` / `scripts/evm-points-bridge.mjs`：CLI 入口。