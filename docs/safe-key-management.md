# Safe 多签与独立密钥管理运行手册（Base 主网）

> **当前状态（2026-12-19）**：尚未创建任何生产 Safe、没有任何独立密钥托管安排；Base Sepolia 测试网彩排已完成部署与治理（`deployments/base-sepolia.json`，owner 为彩排 EOA）；另在 Base Sepolia 完成 **Safe 2-of-3 测试彩排**（测试 Safe `0xb47d9d8080452a2204555b4aa2d928c9981bad4c`，签名人为 owner/arbiter/treasury 测试 EOA；Safe-owned 测试合约 `0x20e83b1ef22d91493d7233c71e6d8da1f47198aa`，经 `governance-calldata → Safe execTransaction → info/sync-record` 验证，证据见 `deployments/base-sepolia-rehearsal.json`）。该测试 Safe 及其测试密钥仅用于测试网流程验证，**不是生产 Safe/独立密钥管理**，绝不能用于主网。本文是操作与职责分离手册，不是已完成的密钥管理事实。`deployments/mainnet-attestation.example.json` 的 `keyManagement.independent` 必须保持 `false`，直到生产 Safe 创建、签名人/阈值/恢复流程真实落地并能提供地址与托管说明。红线见 [docs/positioning.md](./positioning.md) §5；主网门禁见 [docs/mainnet-readiness.md](./mainnet-readiness.md) §2；审计交付包见 [docs/audit-readiness-package.md](./audit-readiness-package.md)。

## 1. 为什么必须做角色分离

`PummelSettlement` 的 `owner` 初始在构造时设定，支持**两步迁移**（`transferOwnership` → `acceptOwnership`；向 `address(0)` 执行 `transferOwnership` 取消 pending，不会转给 0 地址烧死），但没有 `renounceOwnership`、upgrade、pause 或内建 timelock。owner 拥有 `mintPoints`（无限增发）、`setValidators`（轮换 4 个验证者）、`setTreasury`、`setArbiter`、`setChallengeConfig`、`setSettleGrace`、`setDisputeTimeout` 七项治理权力。因此：

- **主网 owner 必须是多签**（推荐 Safe），推荐在部署构造参数 `--owner <safe>` 时就指定；若初始 owner 是部署 EOA 或后续需要换 Safe，可通过两步 `transferOwnership`/`acceptOwnership` 迁移到新 Safe（步骤见 §4.2），无需仅因换 owner 而重部署合约。
- 其它角色（deployer、relayer 热钱包、validator、arbiter、treasury）不得复用 owner 的密钥或 Safe 地址（treasury 可设为独立地址；arbiter 可设为独立多签/冷地址）。
- 任何一把热钥泄露都不应导致 owner 权限失守；最坏情况下也只是有限 gas 损失（relayer/deployer）或可被轮换的验证者席位（仍有 3-of-4 门槛）。

| 角色 | 建议载体 | 权限边界 | 资金/授权 | 泄露影响 | 恢复方式 |
| --- | --- | --- | --- | --- | --- |
| `owner` | Safe 多签（2/3 或 3/5，见 §2） | 全部治理：`setValidators/setTreasury/setArbiter/setChallengeConfig/setSettleGrace/setDisputeTimeout/mintPoints` | Safe 合约本身不需要 ETH；执行交易由 executor EOA 付 gas | 若 Safe 自身签名人仍达阈值，可再经两步 `transferOwnership` 迁移 owner 自救；若 Safe 永久低于阈值则合约无法绕过 Safe 自救（需重部署合约）；若被攻破则积分/验证者/参数治理全部失守 | 离链：Safe 签名人备份与替换（由 Safe 自身交易轮换签名人）+ 合约层两步 `transferOwnership` 迁移到恢复后的新 Safe；彻底无法恢复则新合约 `--force-redeploy` 迁移 |
| `deployer` | 一次性/少量 gas 的 EOA（不放入 owner、不参与治理） | 仅部署交易（不带 `--validators/--challenge-window/--challenge-bond/--settle-grace`）；部署后无任何合约角色 | 只充刚好够部署的 Base ETH | 仅可花掉余额（合约无权限）；若同时泄露 validator 私钥才是大事故 | 换新 EOA 用于后续运维 gas；旧地址不再使用 |
| `relayer` / daemon 热钱包 | 低余额热 EOA（专用，**只持 gas、绝不持验证者私钥**） | 提交已由 ≥3 验证者签名的证书与超时请求（`settle`、`challenge`、`expire`、`expire-frozen`、`expire-disputed`）；可被任意地址取代（均为 permissionless 或提交既有签名）；主网 daemon 代码强制禁 `--validator-key` | 只放 gas（Base ETH），定期补充 | 攻击者可代发合法证书或消耗 gas/spool；不能伪造结算、不能治理 | 换新地址并更新 daemon/部署机配置；旧地址余额转走 |
| 4 个 `validator` | 4 把专用 secp256k1 结算密钥，分散在 4 个独立主体/机器；建议硬件或隔离主机 | 对 `Settlement` 摘要签名（65B r\|\|s\|\|v，low-s，v=27/28）；合约按 `valEpoch` 快照校验 3-of-4 | 不持有 ETH、不参与治理 | 单把泄露不影响（仍需 3 把）；≥2 把泄露导致新会话可被串谋/或无法凑齐 3 签（视攻击者行为）；**不要用 `roomId` 推导的 Ed25519 dev 钥，也不要复用 owner/relayer 密钥** | owner 经 Safe 调 `setValidators` 轮换全部 4 席；`valEpoch+1` 只影响新会话，在途会话按 open 快照继续；见 §7 |
| `arbiter` | 独立地址（建议独立 Safe/硬件；如为 EOA 则与 owner/relayer 分离） | `resolveDispute`（取消或按原 `pendingDigest` 执行）、`resolveFrozen`（冻结会话分发） | 仅 gas | 可取消争议结算或裁决冻结分配（受 escrow/预算约束），但不能直接 mint/改 owner | owner 经 Safe 调 `setArbiter` 轮换 |
| `treasury` | 独立地址（推荐 Safe 或独立托管地址） | 接收 `totalFee` 的 `credit`；需由 treasury 地址自行调 `withdraw()` 才能转成可用积分 | 仅 gas（若为 Safe，则由 executor 付 gas） | 手续费累计在 treasury 的 `credit`；不能治理/仲裁 | owner 经 Safe 调 `setTreasury` 轮换；旧地址剩余 credit 仍只能由旧地址 `withdraw()` 处理 |

> 备注：`arbiter` 若设为 Safe 多签，裁决调用也走离线 calldata 导出（`safe-calldata resolve-dispute / resolve-frozen --batch-only`，见 §4.1）；`treasury` 若设为 Safe，取出手续费走 `safe-calldata withdraw --batch-only`（`withdraw()`）；两者都需要 Safe 交易，executor 付 gas。

## 2. Safe 配置与部署前核验

### 2.1 选型与签名政策（建议）

- 使用官方 Safe{Wallet}（`https://app.safe.global`，Base 网络）创建，不要使用来源不明的分叉或第三方部署器；创建后在 BaseScan 核对 Safe 合约地址、代理实现、`getOwners()` 与 `getThreshold()`。
- 推荐阈值：**2/3**（最小可行）或 **3/5**（更抗单点/双点失守，但可用性要求更高）；主网首次部署前由项目方拍板。签名人应为不同自然人/不同硬件钱包/不同设备，禁止同一助记词派生多个签名人。
- 主网 Safe **不安装未经审计的 Safe Modules / Guard / Fallback Handler**（保持默认）；如未来要加，必须先经独立评审并更新审计交付包与 attestation。
- Safe 创建后先在 Base 上核对地址与阈值，并做一笔 0 ETH 自调用/小额交易演练签名流程（不涉及 PummelSettlement）。

核验命令（需要 `cast`；只读）：

```bash
RPC=https://mainnet.base.org
SAFE=<0xSafeAddress>
cast code "$SAFE" --rpc-url "$RPC" | head -c 20      # 必须非 0x（合约存在）
cast call "$SAFE" "getOwners()(address[])" --rpc-url "$RPC"
cast call "$SAFE" "getThreshold()(uint256)" --rpc-url "$RPC"
cast balance "$SAFE" --rpc-url "$RPC"                 # Safe 不需要常备 ETH（executor 付 gas）
```

记录到 `docs/mainnet-readiness.md` §7 未决决策表 / 部署 PR 描述中：Safe 地址、阈值、签名人（可用别名+公钥地址）、创建交易哈希、是否 proxy 及实现地址。

### 2.2 密钥注入方式（不落库、不进 argv）

- 主网与 Base Sepolia 真实部署均**禁止 `--key 0x..`**（会进 shell 历史与进程表）；使用 `--key-env VAR` 或 `--key-file PATH`。
- 环境变量方式（临时会话）：

  ```bash
  read -rsp 'DEPLOYER_KEY: ' DEPLOYER_KEY; echo
  export DEPLOYER_KEY
  node scripts/evm-relayer.mjs address --key-env DEPLOYER_KEY   # 先核对派生地址
  # ... 使用 --key-env DEPLOYER_KEY 部署/运维 ...
  unset DEPLOYER_KEY
  ```

- 文件方式：私钥放仓库外、权限仅当前用户可读（POSIX `chmod 600`；Windows 用 `icacls` 收紧 ACL），内容单行 `0x` + 64 hex，用后删除；不要把文件放进 `E:\workspace\project\p2p` 或任何同步盘/云笔记。
- CLI 拒绝同时提供 `--key/--key-env/--key-file`（三选一），并在使用前校验 32 字节 hex 与派生地址。

## 3. 部署流程（owner = Safe，deployer 只付 gas）

前置条件：阶段 1–3 全部完成（外部审计、独立评审、生产独立密钥管理）；`deployments/base-sepolia.json` 真实测试网彩排记录已生成（2026-12-19，测试角色，canonical owner 为 EOA）；同日的 Safe 2-of-3 彩排已在单独测试合约上验证（见 `deployments/base-sepolia-rehearsal.json`），但非生产 Safe；`deployments/mainnet-attestation.json` 已填真实字段且所有 `completed/independent` 为 `true`。**当前阶段 1–3 条件未满足，以下命令会被主网门禁拒绝，仅作为模板。**

1. **只读预检（不带治理标志，避免把 deployer ≠ owner 误判为治理权限失败）**

   ```bash
   node scripts/evm-deploy.mjs --network base-mainnet --preflight \
     --from <deployer-address> --owner <safe-address> \
     --arbiter <arbiter-address> --treasury <treasury-address>
   ```

   输出 `ready:true` 且 `issues:[]`；核对 `chainId=8453`、`predictedContract`、`dataBytes（当前 artifact 本地 anvil 实测 14154，真网以重跑预检为准）`、`gasEstimate`/`totalFeeWei` 与 deployer 余额覆盖。注意：不带 `--validators/--challenge-window/...` 时不会要求 `governanceKeyOwner`；这些治理项由 Safe 在部署后执行（§4）。

2. **广播部署（不带任何治理标志；否则 CLI 因 `--key != owner` 直接拒绝）**

   ```bash
   read -rsp 'DEPLOYER_KEY: ' DEPLOYER_KEY; echo; export DEPLOYER_KEY
   node scripts/evm-deploy.mjs --network base-mainnet \
     --key-env DEPLOYER_KEY \
     --owner <safe-address> --arbiter <arbiter-address> --treasury <treasury-address> \
     --mainnet-ack \
     --attestation deployments/mainnet-attestation.json \
     --testnet-record deployments/base-sepolia.json \
     --record deployments/base-mainnet.json
   unset DEPLOYER_KEY
   ```

   通过门禁后广播创建交易并写记录：`owner=<safe>`、`deployer=<deployer EOA>`、`validators: null`、`challengeWindow: null`、`challengeBond: null`、`settleGrace: null`、`txHash`、`deployedAt`、`mainnetGate.{attestationSha256,testnetRecordSha256}`。核对输出 `contract == predictedContract`；在 `https://basescan.org` 查合约创建交易与 runtime bytecode。

3. **首次治理（Safe）**：新合约 `valEpoch == 0` 时 `open` 会 revert `NoValidators`，所以在打开任何会话前必须先由 Safe 执行 `setValidators`，建议一并执行 `setChallengeConfig`、`setSettleGrace`。见 §4。
4. **同步记录**：Safe 执行完治理后，运行只读 `sync-record` 从链上刷新记录并复核：

   ```bash
   node scripts/evm-relayer.mjs sync-record --record deployments/base-mainnet.json --dry-run
   # 核对输出 changes/proposed 无误后去掉 --dry-run 原子写回（owner/arbiter/treasury/validators/challengeWindow/challengeBond/settleGrace/updatedAt）
   node scripts/evm-relayer.mjs sync-record --record deployments/base-mainnet.json
   ```

   `sync-record` 不需要私钥（用内置只读占位 key，只调 `eth_call`/`eth_chainId`），保留 `deployer/txHash/deployedAt/predictedContract/mainnetGate/resumed` 等字段，并校验 RPC chainId 与记录一致；它不会修改 `mainnetGate` 或审计声明。`evm-deploy.mjs` 续跑不会自动回填治理字段，因此以 `sync-record` 的输出为准并复核。

## 4. Safe 多签治理：`governance-calldata` → Transaction Builder

原则：owner 是 Safe 时，**不要**用 `evm-relayer.mjs set-validators/set-treasury/...` 或 `evm-deploy.mjs --validators ...`（它们要求直接用 owner 私钥签名，会失败）。全部改用离线 calldata 导出 + Safe Transaction Builder 执行；不需要导入任何私钥到 CLI。

### 4.1 导出 batch JSON

`governance-calldata`（别名 `safe-calldata`，支持动作：`set-validators`、`set-challenge-config`、`set-settle-grace`、`set-dispute-timeout`、`transfer-ownership`、`accept-ownership`、`set-treasury`、`set-arbiter`、`mint-points`、`withdraw`、`resolve-dispute`、`resolve-frozen`；其中 `accept-ownership` 由 `pendingOwner` 调用而非当前 owner 权限，只是借用同一离线编码器导出 Safe 可执行的 calldata）默认输出包含 `action/chainId/contract/value/selector/data/safeBatch` 的说明 JSON；加 `--batch-only` 且给 `--contract` 时只输出 Safe Transaction Builder 可导入的数组 `[{ "to", "value": "0", "data" }]`：

```bash
# 1) 验证者（必须先做；4 个互不相同的非零地址；也支持 --descriptor d.json）
node scripts/evm-relayer.mjs governance-calldata set-validators \
  --network base-mainnet --contract <deployed-contract> \
  --validators <v0>,<v1>,<v2>,<v3> --batch-only > safe-01-set-validators.json

# 2) 挑战窗口与保证金（points 单位；0 表示一步结算）
node scripts/evm-relayer.mjs governance-calldata set-challenge-config \
  --network base-mainnet --contract <deployed-contract> \
  --window 3600 --bond 1000000000000000 --batch-only > safe-02-set-challenge-config.json

# 3) 结算宽限期（秒）
node scripts/evm-relayer.mjs governance-calldata set-settle-grace \
  --network base-mainnet --contract <deployed-contract> \
  --grace 600 --batch-only > safe-03-set-settle-grace.json

# 4) 可选：轮换 treasury / arbiter
node scripts/evm-relayer.mjs governance-calldata set-treasury \
  --network base-mainnet --contract <deployed-contract> --treasury <addr> --batch-only > safe-04-set-treasury.json
node scripts/evm-relayer.mjs governance-calldata set-arbiter \
  --network base-mainnet --contract <deployed-contract> --arbiter <addr> --batch-only > safe-05-set-arbiter.json

# 5) 演示积分铸造（可重复生成多笔后把数组元素拼接成一个 batch JSON 数组）
node scripts/evm-relayer.mjs governance-calldata mint-points \
  --network base-mainnet --contract <deployed-contract> \
  --to <addr> --amount 1000 --batch-only > safe-06-mint-points.json

# 6) arbiter / treasury 为 Safe 时的动作（同一离线导出机制；resolve-dispute 的 tuple 必须复现 pendingDigest）
node scripts/evm-relayer.mjs safe-calldata resolve-dispute \
  --network base-mainnet --contract <deployed-contract> --sid <32hex> --uphold true|false \
  --descriptor descriptor.json --settlement payload.json --state-root 0x<64hex> \
  [--prize points --reward-scale N --fee-create N --fee-join N --reward-budget points] \
  --batch-only > safe-07-resolve-dispute.json
node scripts/evm-relayer.mjs safe-calldata resolve-frozen \
  --network base-mainnet --contract <deployed-contract> --sid <32hex> \
  --rewards <v0>,<v1>,<v2>,<v3> [--prize points] [--winner 0|1|2] \
  --batch-only > safe-08-resolve-frozen.json
node scripts/evm-relayer.mjs safe-calldata withdraw \
  --network base-mainnet --contract <deployed-contract> --batch-only > safe-09-withdraw.json
```

导出物只是离线数据，不含私钥、不连 RPC；`--network base-mainnet` 仅用于在输出里标注 `chainId: "8453"`（`--batch-only` 会省略该元数据字段，故在文件名/PR 中保留动作与参数记录）。`set-validators` 也可用 `--descriptor descriptor.json` 从 4 个 miner（按 id 排序）的 `settleAddress` 生成；`mint-points` 的批量分配可由 `evm-points-bridge.mjs plan` 计算差额后逐地址生成 `mint-points` batch 并合并。

### 4.2 在 Safe 中执行

1. 打开 `https://app.safe.global` → 连接/选择 Base 上的目标 Safe → Apps → **Transaction Builder** → New Batch。
2. 导入或粘贴 `safe-0x-*.json` 数组；确认每条交易：`to` = 已部署的 PummelSettlement 地址、`value` = `0`、`data` 以正确 selector 开头。
3. **人工解码核对**（不要把未解码的 hex 直接签名）。可用 `cast sig` 对照 selector，或在 Safe UI 的解码视图中核对函数名与参数：
   - `setValidators(address[4])` = `0x58ceba76`
   - `setChallengeConfig(uint32,uint256)` = `0x9bb844b4`
   - `setSettleGrace(uint32)` = `0x7381164e`
   - `setTreasury(address)` = `0xf0f44260`
   - `setArbiter(address)` = `0x1c9c088a`
   - `mintPoints(address,uint256)` = `0x72d1dc94`
   - `resolveDispute(bytes16,bool,(...))` = `0x18a85483`（arbiter 动作；`to` 同为合约地址）
   - `resolveFrozen(bytes16,uint128[4],uint128,uint8)` = `0x29c4f079`（arbiter 动作）
   - `withdraw()` = `0x3ccfd60b`（treasury 取出手续费时由 treasury Safe 发起，`to` 同为合约地址）
4. 创建交易 → 由 ≥ 阈值签名人逐个审核并签名（使用各自硬件钱包/独立设备，在 Safe UI 核对 nonce、to、value、data）→ 达到阈值后由任一持 gas 的 executor 执行（Safe UI 通常用已连接的签名人/owner 提交；也可由 deployer EOA/relayer 在链上直接提交已收集签名的 `execTransaction`，executor 付 Base gas；Safe 交易 `value=0`）。
5. 交易确认后立即核验：

   ```bash
   node scripts/evm-relayer.mjs info --network base-mainnet --contract <deployed-contract>
   # 可选：直接刷新部署记录（只读链上状态，不改 mainnetGate）
   node scripts/evm-relayer.mjs sync-record --record deployments/base-mainnet.json --dry-run
   ```

   `info` 与 `sync-record` 都只调用只读视图，不需要提供私钥（CLI 内部使用只读占位 key，不会广播）。

   核对 `owner == Safe`、`validators[valEpoch]`、`challengeWindow`、`challengeBond`、`settleGrace`、`treasury`、`arbiter`；在 BaseScan 查 Safe 执行交易与合约事件（`ValidatorsChanged`、`ChallengeConfigChanged`、`SettleGraceChanged` 等）。确认后运行 `sync-record`（不带 `--dry-run`）原子更新 `deployments/base-mainnet.json` 并复核 diff。

**执行顺序建议**：`setValidators` → `setChallengeConfig` → `setSettleGrace` →（如有变更）`setTreasury`/`setArbiter` → `mint-points` 批量分配。`setValidators` 每次自增 `valEpoch`，旧 epoch 仍可供在途会话使用；不要为了测试反复乱轮换，先在 Base Sepolia 彩排（见 §8）。

### 4.2 owner 两步迁移（EOA/Safe → 新 Safe）

合约已支持两步 owner 交接（`transferOwnership` → `acceptOwnership`），迁移过程中旧 owner 在第二步完成前始终保留权限，第二步由新 owner 主动确认，避免误填地址立即锁死：

1. 在链下先算出新 Safe 地址并用 `info` / `eth_getCode` 确认它确为已部署、阈值正确的 Safe 多签。
2. **当前 owner 发起**：若当前 owner 是 Safe，用 `node scripts/evm-relayer.mjs governance-calldata transfer-ownership --contract <合约> --to <新Safe> --network <net>` 导出 `safeBatch` 交给当前 Safe 执行；若当前 owner 仍是初始部署 EOA，用 `node scripts/evm-relayer.mjs transfer-ownership --rpc <rpc> --contract <合约> --key-env <OWNER_KEY_ENV> --to <新Safe>`（主网加 `--network base-mainnet --mainnet-ack`）执行。执行后用 `info` 核对 `owner` 未变、`pendingOwner` 已是新 Safe。
3. **新 owner 接受**：由**新 Safe（pendingOwner）**执行一笔交易调用 `acceptOwnership()`。新 Safe 可在 Safe Transaction Builder 直接粘贴 `governance-calldata accept-ownership --contract <合约>` 输出的 `data`（selector `0x79ba5097`），或执行同命令的 `safeBatch`。完成后 `owner == 新 Safe`、`pendingOwner == address(0)`，随后用 `info` / `sync-record` 刷新记录。
4. **取消 pending**：若发现填错 `--to` 或交接取消，当前 owner 执行 `transfer-ownership --to 0x0000000000000000000000000000000000000000`（零地址）即可清空 `pendingOwner`，不会把所有权转给零地址。非 `pendingOwner` 调 `acceptOwnership` 一律 revert `NotPendingOwner`。

## 5. 日常运维中的密钥边界

- **relayer daemon（`npm run evm:daemon -- ...`）**：主网必须带 `--mainnet-ack`，且**主网 daemon 会硬性拒绝任何 `--validator-key`（即使带 `--mainnet-ack`）**；队列库层 `EvmSettlementQueue` 在主网 chainId 下同样拒绝构造 `validatorKeys` 或运行时本地补签（判永久失败 `failed`）。非主网环境如需 daemon 本地补签，必须显式加 dev-only 开关 `--allow-validator-keys`（启动时打 stderr `WARNING`，pass 摘要含 `validatorKeyCount`）。标准生产流程是**预收签名 + 纯 gas 热钱包**：
  1. 每位验证者在各自独立机器/隔离进程执行 `node scripts/evm-relayer.mjs sign --chain-id <id> --contract <c> --descriptor d.json --settlement p.json --state-root 0x.. --validator-key-env VKEY`（私钥只放各自 `VKEY` 环境变量，不进 argv；`--validator-key-env` 与 `--validator-key` 互斥）。也可单台签名机一次传多个 `--validator-key-env`，但不推荐把 ≥3 把钥放同一机。
  2. 收集 ≥3 个不同验证者的 65B `sigs` 写入 `<spool>/<id>.json`：`{ "id": "...", "type": "settle", "sid": "<32hex>", "settlement": { ... }, "sigs": ["0x...", "0x...", "0x..."] }`。活性超时作业：`expire-frozen` 只需 `{ id, type: "expire-frozen", sid }`；`expire-disputed` 需 `{ id, type: "expire-disputed", sid, settlement }`（`settlement` 必须与提案证书一致）。
  3. 启动 daemon 只注入 gas 热钥：`node scripts/evm-relayer-daemon.mjs --rpc <rpc> --contract <c> --key-env RELAYER_GAS_KEY --spool <dir> --state <state.json> --mainnet-ack`。daemon 每轮输出摘要带 `validatorKeyCount`（生产应为 0）。
  - **运维注意**：链上 revert（例如超时前抢跑 `expire-disputed`）是终态 `failed`，**不会自动重试**；确认条件成熟后必须用**新的作业 id** 重新入队（已 `confirmed`/`failed` 的同 id 再扫描会被幂等跳过）。
- **`evm-relayer.mjs` 直接命令**：主网带 `--network base-mainnet --mainnet-ack`；owner-only 动作在 owner 是 Safe 时不可直接执行，改用 §4 `governance-calldata` / `safe-calldata`（arbiter/treasury 为 Safe 时同理）。
- **`evm-points-bridge.mjs apply`**：需 owner 私钥，所以 owner 为 Safe 时**不能**直接 `apply`；只用 `plan` 生成差额，再按 §4 转成 Safe `mint-points` batch。owner 为 EOA 时才可 `--mainnet-ack --key-env ... apply`（不推荐主网用 EOA owner）。
- **indexer（`npm run evm:index -- ... --reconcile`）**：只读，不需要任何私钥；用于对账 `totalMinted/escrowOf/守恒`。
- **treasury**：手续费进入 `credit[treasury]`；treasury 为 EOA 时由 treasury 私钥（小机器/硬件）调 `withdraw()`；为 Safe 时通过 Safe 发起 `withdraw()`（`to=contract, value=0, data=cast calldata "withdraw()"`），executor 付 gas。
- **deployer EOA**：部署完成后不再有合约权限；清空余额（保留必要 gas）或停用，不用于 Safe 签名，不用于 relayer。

## 6. 私钥与签名人卫生清单

- [ ] 每个角色独立生成随机密钥/独立 Safe 签名人；禁止复用同一助记词、同一硬件钱包或同一台日常办公机。
- [ ] 私有键/助记词只存在于硬件钱包、离线备份或操作系统凭据库；不写入仓库、CI、issue、聊天、截图、日志、部署记录。
- [ ] 主网命令行只用 `--key-env` 或 `--key-file`；用后 `unset`/删除临时文件；核对 `evm-relayer address` 派生地址。
- [ ] `.gitignore`/提交前检查确保真实 `deployments/*.json` 不含任何私钥字段；`deployments/mainnet-attestation.json` 只写哈希与公开地址/托管说明。
- [ ] Safe 签名人各自保管助记词/硬件备份与恢复流程；至少做一次离线恢复演练；签名人变更前先确认新地址可用并完成 Safe 自有 `swapOwner`/`addOwner`/`removeOwner` 交易流程演练。
- [ ] 测试/CI 使用的 anvil 默认助记词、`tests/fixtures` 证书、由 `roomId` 推导的 Ed25519 dev 钥**绝对禁止**用于 Base Sepolia/Base 主网任何角色（仅本地彩排）。
- [ ] 部署机与签名机分离；部署/运维终端开启磁盘加密与系统更新；公共 RPC 只用于只读预检，真实广播建议用专用 RPC（并核对 `eth_chainId`）。

## 7. 轮换与应急响应

| 场景 | 立即动作 | 执行方式 | 验证与备注 |
| --- | --- | --- | --- |
| 某个 validator 私钥疑似泄露 | 立即生成 4 把新验证者密钥并轮换整组 | Safe 执行 `governance-calldata set-validators --validators <new0..new3>`（§4） | `valEpoch` +1；`info` 核对；旧 epoch 在途会话仍按旧验证者签名，新会话只用新组；若泄露达到 2 把以上，旧会话可能无法凑齐 3 签，需评估 `expire`/arbiter 路径并按审计意见处置；更新各客户端 `settleAddress` 配置 |
| validator 机器故障/离线（少于 3 席可签） | 恢复节点或轮换替换无效席位；如属于暂时离线，在途会话可能受挑战窗口影响 | 同上 `setValidators`（新组仍可用其余在线席位的备份钥，但不要复用泄露钥） | 合约无单席替换接口，只能整组 4 席轮换；`valEpoch` 自增 |
| arbiter 私钥泄露/失职 | 轮换 arbiter | Safe 执行 `governance-calldata set-arbiter --arbiter <new>` | `info` 核对 `arbiter`；旧 arbiter 失效；结合争议状态处理 |
| treasury 地址泄露/变更 | 轮换 treasury | Safe 执行 `governance-calldata set-treasury --treasury <new>` | 旧 treasury 已累计的 `credit` 仍只可由旧地址 `withdraw()`，按泄露程度决定是否放弃该余额 |
| owner Safe 单个签名人失守/丢失 | 用 Safe 自身 owner 管理替换签名人；若可用签名人仍达阈值立即执行 | 在 Safe UI 发起 `swapOwner`（由现有阈值签名通过） | 合约层 owner 地址不变（仍是 Safe 合约）；替换后核对 `getOwners/getThreshold`；在审计/评审记录中留痕 |
| owner Safe 低于阈值或全部丢失 | 合约支持两步 `transferOwnership`/`acceptOwnership`，但 `transferOwnership` 本身需当前 owner 发起，因此 Safe 低于阈值时无法直接绕过 Safe 改 owner；若在 Safe 仍可控时发起 `transferOwnership` 给恢复 Safe，再由恢复 Safe `acceptOwnership` 可完成迁移 | 若当前 Safe 仍可控：立即执行两步迁移到全新 Safe 并同步轮换 arbiter/validators；若完全失控：准备新合约 `--force-redeploy` 迁移，同时旧合约在途会话按 `expire` / arbiter 裁决 / 新增的 `expireDisputed`/`expireFrozen` 超时兜底处理 | 这是主网前必须准备多套签名人恢复备份与提前设置超时参数的根因；不要在主网演练中测试丢失 |
| relayer 热钥泄露 | 停用旧地址，换新热钱包，转走余额 | 更新 daemon/运维配置；`--key-env` 注入新钥 | 合约无 relayer 白名单；攻击者最多用旧余额发合法证书；监控异常交易 |
| deployer EOA 泄露 | 该地址部署后已无合约权限；停用并转走剩余 gas | 换新运维 EOA | 确认它从未被设为 owner/arbiter/treasury/validator |
| 主网门禁 attestation 失配（如合约改动） | 停止广播；重建 artifact 并重新审计/评审 | 更新 `artifactSourceSha256` 与真实报告哈希，重跑预检 | 旧 attestation 因 `artifactSourceSha256` 不匹配会被门禁拒绝；禁止手改哈希绕过 |
| 发现异常 settle/challenge 活动 | 立即用 indexer `--reconcile` 对照链上状态；保留日志 | 只读对账 + 事件溯源 | 若为验证者合谋伪造证书，按 §7 validator 轮换并走 arbiter/披露流程；无 pause 可冻结合约 |

## 8. 上线前演练与检查清单

- [x] 先在 **Base Sepolia** 用测试角色完成 Safe 2-of-3 彩排（2026-12-19）：测试 Safe `0xb47d9d8080452a2204555b4aa2d928c9981bad4c`（阈值 2，owner/arbiter/treasury 测试 EOA）→ 部署 Safe-owned 测试合约 `0x20e83b1ef22d91493d7233c71e6d8da1f47198aa` → `governance-calldata` 导出并由 Safe `execTransaction` 执行 `set-validators/set-challenge-config/set-settle-grace`（Safe nonce 0/1/2）→ `evm-relayer info` 核对 → `sync-record --dry-run`/`sync-record` 核对；证据见 `deployments/base-sepolia-rehearsal.json`。**注意：该 Safe/密钥仅测试网专用，不是生产 Safe；主网 Safe 仍需按本清单重新创建、演练并写入 attestation。**
- [ ] 主网 Safe 地址、阈值、签名人、创建交易已在部署 PR 与 `keyManagement.custody` 中记录（Base Sepolia 测试 Safe 已演练，但生产 Safe 仍未创建）；`--owner` 与 Safe 地址逐字符核对（建议复制后由第二人复核）。
- [ ] deployer 地址 ≠ owner ≠ relayer ≠ arbiter ≠ treasury ≠ 任一 validator；所有地址非零且校验和正确。
- [ ] preflight（`--owner <safe> --from <deployer>`）`ready:true`；deployer 余额仅够部署与首次 Safe 执行 gas。
- [ ] `deployments/mainnet-attestation.json` 中 `audit.completed=true`、`independentReview.completed=true`、`keyManagement.independent=true`、`keyManagement.custody` 写明 Safe 地址/阈值/签名人分布与 deployer/relayer/validator 托管方式；`testnetRecordSha256` 与真实 `deployments/base-sepolia.json` 字节哈希一致（用 `sha256sum`/PowerShell `Get-FileHash` 计算并第二人复核）。
- [ ] Stage 2 彩排完成后 `sync-record --record deployments/base-sepolia.json --dry-run` 无差异；主网部署命令不带任何治理标志；部署后由 Safe 完成 `setValidators` 等治理，`info` + `sync-record --dry-run` 核对并用 `sync-record` 同步 `deployments/base-mainnet.json`，检查记录无任何私钥字段。
- [ ] daemon 用 `--mainnet-ack --key-env/--key-file` 启动验证（可先空 spool `--once`）；relayer gas 余额监控、spool/state 权限、备份与告警就绪；`evm-indexer --reconcile` 可运行。
- [ ] 应急联系人与决策人明确（谁可召集 Safe 签名人、谁执行轮换、谁对外披露）。

### 8.1 `deployments/mainnet-attestation.json` 的 `keyManagement` 填法（示例结构，地址为占位，禁止照抄）

```json
"keyManagement": {
  "independent": true,
  "custody": "owner=Safe 0x<safe> <threshold>/<owners> signers on separate hardware wallets; deployer=EOA 0x<deployer> gas-only, not owner; relayer=hot EOA 0x<relayer> gas-only; validators=4 dedicated settlement keys held by 4 independent operators (addresses 0x<v0>,0x<v1>,0x<v2>,0x<v3>); arbiter=0x<arbiter>; treasury=0x<treasury>; see docs/safe-key-management.md"
}
```

只有在真实创建 Safe、真实分离全部角色并完成托管交接后，才把 `independent` 从 `false` 改为 `true` 并填写上述 `custody`；否则保持模板占位，门禁会继续拒绝主网广播（这是预期行为）。

## 9. 关联文档

- `docs/mainnet-readiness.md`：阶段清单、门禁、只读预检与本地演练。
- `docs/audit-readiness-package.md`：审计交付包、权限矩阵、威胁模型与问题清单。
- `docs/evm-l2-settlement.md` §13.8：门禁与 `governance-calldata` 架构口径。
- `deployments/README.md`：部署记录字段、Base Sepolia 彩排与主网预置说明。
- `deployments/mainnet-attestation.example.json` / `deployments/base-mainnet.example.json`：模板（非真实声明/部署）。