# 部署记录约定

> **红线**：未审计即不接真资产。在独立安全评审 + 外部审计 + 独立密钥管理完成之前，任何文档不得称合约「已上线」或「已审计」；Base Sepolia 的真实记录 `deployments/base-sepolia.json` 与彩排证据 `deployments/base-sepolia-rehearsal.json` 只用于测试网流程验证。红线全文见 [docs/positioning.md](../docs/positioning.md) §5。

每个已部署网络在仓库根 `deployments/<network>.json` 保存一份**机器可读的部署记录**，由
`scripts/evm-deploy.mjs --record deployments/<network>.json` 原子写入（临时文件 + rename）。
当前约定：

- `deployments/base-sepolia.json`：Base Sepolia (chainId `84532`) 的真实测试网彩排记录，**已生成（2026-12-19，旧版 v3 字节码部署记录，非当前 v4 字节码彩排证据）**：contract `0x96ece69da4acede3cb17cb10e2d37350d59a2061`，部署 tx `0x312e5be9e10708b22c3d98211431bbc000973d68b8ec328834bb003abe240c1d`，owner `0x2d6652ee676a450d1a8c459fb385ef6bc5709441`（彩排专用 EOA，不是主网 Safe/独立密钥管理）；已由 owner 设置 4 个 validator、`challengeWindow=3600`、`challengeBond=1000000000000000`、`settleGrace=600`，`valEpoch=1`；`evm-relayer info` / `sync-record --dry-run` 与记录一致，链上 runtime bytecode 12,179 B 与 artifact `deployedBytecode` 逐字节一致。该合约上已完成真实测试网对局结算彩排（2026-12-19：owner `mint-points`、两局 `open/join`、3/4 validator 签名 `settle` 提案、`challenge`、arbiter `resolveDispute` 的驳回与支持两条路径、`withdraw` 把 credit 转回 points；积分守恒、合约 ETH 余额 0）。记录文件 SHA-256：`111c2b93d9a16a0d70e86c122ee71065072dcb8b9f1f969824018812a7db4bb4`（2026-12-19；若再次 `sync-record` 需重算）。真实主网广播仍需外部审计、独立评审、独立密钥管理，当前门禁继续拒绝。仓库里的 `base-sepolia.example.json` 只是字段模板，不是部署结果。
- `deployments/base-sepolia-rehearsal.json`：Base Sepolia 彩排证据日志（**不含私钥**），含两类真实测试网彩排：
  - Safe 2-of-3 彩排：测试 Safe `0xb47d9d8080452a2204555b4aa2d928c9981bad4c`（签名人 owner/arbiter/treasury 测试 EOA，阈值 2；非生产 Safe）→ deployer 部署 Safe-owned 测试合约 `0x20e83b1ef22d91493d7233c71e6d8da1f47198aa` → `governance-calldata` 导出的 `set-validators` / `set-challenge-config` / `set-settle-grace` 三笔 Safe `execTransaction` 上链（safe nonce 0/1/2）→ `info`、`sync-record --dry-run`/`sync-record` 核对；
  - 对局结算彩排：上述 `deployments/base-sepolia.json` 合约上的两局会话（含正常胜诉结算与挑战成立取消退款）及提现交易哈希、最终积分守恒校验。
  - 该文件仅作测试网红线证据，不对应主网部署；生产 Safe/独立密钥管理仍未创建。
- `deployments/base-mainnet.json`：Base 主网 (chainId `8453`) 的真实部署记录，**当前不存在**；字段模板见 `base-mainnet.example.json`（比 Sepolia 记录多 `mainnetGate` 段）。真实主网广播还要求 `mainnet-attestation.json`（字段模板 `mainnet-attestation.example.json`，`completed/independent` 全 `false` 的模板会被门禁拒绝）与 `--mainnet-ack`，详见 `docs/mainnet-readiness.md`。
- 其他网络（如本地 `localhost.json`）同理；测试/临时记录不要提交。
- 记录文件**不含私钥**，可以提交并用于 `evm-relayer.mjs --network base-sepolia --contract <address>`、前端/文档与审计溯源。

## 字段（version 1）

| 字段 | 说明 |
| --- | --- |
| `version` | 记录格式版本，当前为 `1` |
| `network` | 网络名（`base-sepolia` / `custom` 等） |
| `chainId` | 十进制字符串；重跑时必须与 RPC `eth_chainId` 一致，否则拒绝续跑 |
| `contract` / `predictedContract` | 已部署合约地址与部署前预测地址（必须一致） |
| `deployer` | 部署账户地址 |
| `owner` / `arbiter` / `treasury` | 治理与仲裁角色地址；重跑时链上 `owner` 必须与请求/记录一致（否则失败）；`arbiter/treasury` 若已被治理轮换（如 `set-arbiter` / `set-treasury`）且未在命令行显式重声明，则沿用记录值并在输出的 `roleDrift`/`onchainRoles` 中报告漂移；显式 `--arbiter/--treasury` 与记录冲突才失败 |
| `validators` | 4 个验证者地址或 `null` |
| `challengeWindow` / `challengeBond` / `settleGrace` | 十进制字符串，治理参数 |
| `txHash` | 部署交易哈希 |
| `deployedAt` / `updatedAt` / `resumed` | 首次部署/最近一次续跑对账时间与是否续跑 |
| `mainnetGate`（仅 `base-mainnet.json` 写入） | `{ attestationPath, attestationSha256, testnetRecordPath, testnetRecordSha256 }`：本次主网广播通过门禁时的 readiness attestation 与 Base Sepolia 记录文件 sha256 快照，用于审计追溯 |

## 幂等重跑与恢复

同一 `--record`、同一 chainId/owner/arbiter/treasury 再次运行部署命令时：

1. 读记录并校验 `eth_getCode` 非空、链上 runtime bytecode 与 `contracts/PummelSettlement.artifact.json` 的 `deployedBytecode` 逐字节一致；不匹配或链上无代码直接失败（不覆盖旧记录）。
2. 跳过部署交易，`resumed=true`、`txs.deploy.skipped=true`。
3. 对治理三项（`validators`、`challengeWindow/challengeBond`、`settleGrace`）读取链上当前值：相同则跳过（`skipped:true, reason:'already-set'`），不同才补发交易。
4. 校验链上角色：`owner` 必须与请求一致；`arbiter/treasury` 与记录漂移时在输出 `roleDrift` / `onchainRoles` 中报告（不阻断续跑，避免治理轮换后误报失败）。
5. 重写记录（保留原 `deployedAt`，更新 `updatedAt/resumed`）。

前置校验：带治理参数（`--validators`/`--descriptor`/`--challenge-window`/`--challenge-bond`/`--settle-grace`）时，`--key` 必须等于 `--owner`，否则在**广播部署交易之前**直接失败（不再先部署再在治理交易估气处 revert）。

密钥输入：`--key 0x..` 之外可用 `--key-env VAR` 或 `--key-file PATH`（三者互斥，私有键不进 argv；推荐用于真实部署）。

`--force-redeploy` 会忽略旧记录重新部署到新地址并覆盖记录；仅在确认旧合约作废时使用。
记录所在链无代码（例如节点重置）时也需显式 `--force-redeploy`，避免静默换合约。

## Base Sepolia 彩排手册

前置条件：外部提供**有资金的部署私钥**（不得使用仓库任何由 `roomId` 推导的 dev 密钥），且账户在 Base Sepolia 有足够 ETH；Foundry 仅本地彩排需要（`forge`/`anvil`）。注意：`PummelSettlement`（积分托管版）本身**不持有 ETH、无 payable 入口**，只托管无经济价值的内部积分；这里的 ETH 仅用于支付部署与治理交易的 gas，部署后需由 owner 用 relayer CLI `mint-points` 给参与地址发演示积分才能 `open/join/challenge`（批量把链下账本余额 1:1 补齐到链上可用 `npm run evm:points-bridge -- plan/apply`，见 `docs/evm-l2-settlement.md` §13.7）。

1. **只读预检（可随时跑，不签名不广播）**

   ```bash
   node scripts/evm-deploy.mjs --network base-sepolia --preflight \
     --from <deployer-address> --owner <owner-address> \
     --validators <v0>,<v1>,<v2>,<v3> \
     --challenge-window 3600 --challenge-bond 1000000000000000 --settle-grace 600
   ```

   输出 JSON 的 `ready` 必须为 `true`（`checks[]` 全通过：chainId 84532、calldata、预测地址、余额覆盖 `gasLimit*maxFee + l1Fee`、`governanceKeyOwner` 等）。不连接真网也可跑快速冒烟：
   `npm run evm:preflight:base-sepolia`（使用 `0x…dEaD` 占位地址，仅验证 RPC 可达与费用估算）。

2. **本地彩排（零成本，CI 也会跑）**

   ```bash
   npm run e2e:evm:admin-dispute     # 起本地 anvil：部署、治理、open/join/settle/challenge/仲裁、幂等续跑
   npm run e2e:chain:evm:local       # 起本地 anvil：部署 + 4 浏览器 --evm 结算与签名面板
   forge test --match-path "test/foundry/*" -vv   # 79 项：77 个 test 函数含 fuzz + 2 个状态机守恒 invariant 函数
   ```

3. **真实部署（已按彩排流程完成一次，2026-12-19；再次部署/新环境可复用本步骤）**

   说明：当前 `deployments/base-sepolia.json` 已存在；对同一记录重跑会先做链上 runtime bytecode/owner 校验并幂等跳过已完成的部署与治理交易，只有 `--force-redeploy` 才重新部署新地址。

   ```bash
   # 私钥只放环境变量，避免进 shell 历史/argv 回显；用 --key-env 注入
   read -rsp 'DEPLOYER_KEY: ' DEPLOYER_KEY; echo; export DEPLOYER_KEY
   node scripts/evm-relayer.mjs address --key-env DEPLOYER_KEY
   node scripts/evm-deploy.mjs --network base-sepolia --key-env DEPLOYER_KEY \
     --owner <owner> --arbiter <arbiter> --treasury <treasury> \
     --validators <v0>,<v1>,<v2>,<v3> \
     --challenge-window 3600 --challenge-bond 1000000000000000 --settle-grace 600 \
     --record deployments/base-sepolia.json
   unset DEPLOYER_KEY
   ```

   若遇到超时/中断，直接重跑同一命令：会按上节校验已有合约并只补缺失的治理交易。

4. **部署后核验**

   ```bash
   node scripts/evm-relayer.mjs info --network base-sepolia --contract <deployed-contract>
   node scripts/evm-relayer.mjs sync-record --record deployments/base-sepolia.json --dry-run
   ```

   核对 `owner/arbiter/treasury/validators/challengeWindow/challengeBond/settleGrace/valEpoch` 与记录一致（`info`/`sync-record` 只读、无需私钥；确认 `sync-record --dry-run` 无待更新字段或按输出同步），并检查记录里的 `txHash` 与合约地址在 BaseScan（`https://sepolia.basescan.org`）可查。把记录提交 PR 前再次确认无任何私钥字段。

## Base 主网预置与门禁（当前未真实部署，红线保留）

- 预置：`--network base-mainnet` 对应 RPC `https://mainnet.base.org`、chainId `8453`、浏览器 `https://basescan.org`；只读占位预检 `npm run evm:preflight:base-mainnet`（2026-12-19 实测 `ready:true`、`dataBytes: 12,603`（旧版 v3 字节码历史值；当前 v4 artifact initcode 15,710 B、部署 calldata 15,806 B）、`gasEstimate: 2,804,943`、`totalFeeWei: 38,686,722,985,150`；只读不签名不广播；当前 v4 artifact 尚未重跑真网预检）。
- 硬门禁：主网（任何已知 mainnet chainId，含 Base 8453）非 `--dry-run` 广播前，`evm-deploy.mjs` 要求 **`--mainnet-ack` + `--record <path>` + 有效 `--attestation`（默认 `deployments/mainnet-attestation.json`）+ 有效 `--testnet-record`（默认 `deployments/base-sepolia.json`）**：attestation 必须声明外部审计完成（auditor/reportSha256/completedAt）、独立评审完成（reviewer/reportSha256）、独立密钥托管（custody）、`artifact.sourceSha256` 与当前 artifact 一致，且 `testnetRecordSha256` 等于 Base Sepolia 记录文件原始字节 sha256（记录须为 chainId 84532、非零 contract/txHash、deployedAt 非空）。任何一项缺失/false/失配都会在**广播第一笔交易前**以 `mainnet broadcast refused` 退出 1，不写记录。`EvmRelayer` 库层默认也拒绝主网链广播（`allowMainnet=false`，CLI 仅在 `--mainnet-ack` 时打开）；`evm-relayer-daemon.mjs` 在主网链缺 `--mainnet-ack` 时启动即拒绝。
- 模板：`base-mainnet.example.json`（记录字段模板，含 `mainnetGate` 占位）与 `mainnet-attestation.example.json`（就绪声明模板，所有 `completed/independent` 为 `false`，原样使用必被门禁拒绝）。真实使用需按 `docs/mainnet-readiness.md` 阶段 1–3 先取得外部审计、独立评审、独立密钥管理；Base Sepolia 真实记录 `deployments/base-sepolia.json` 已落盘（2026-12-19，测试角色彩排），可计算文件 sha256 绑定；**禁止伪造审计结论或部署记录**。
- Base 主网部署命令模板（阶段 1–3 未完成前不可执行）：

  ```bash
  read -rsp 'DEPLOYER_KEY: ' DEPLOYER_KEY; echo
  node scripts/evm-deploy.mjs --network base-mainnet --key-env DEPLOYER_KEY \
    --owner <safe-or-owner> --arbiter <arbiter> --treasury <treasury> \
    --mainnet-ack --attestation deployments/mainnet-attestation.json \
    --testnet-record deployments/base-sepolia.json \
    --record deployments/base-mainnet.json
  ```

- Safe 多签 owner：合约支持两步 `transferOwnership`/`acceptOwnership`（向零地址转移可取消 pending），主网仍推荐部署时 `--owner <safe>`；若初始为 EOA 也可事后两步迁入 Safe（新 Safe 用 `governance-calldata accept-ownership` 导出接受 calldata）。**注意**：`deployments/base-sepolia.json` 是 2026-12-19 旧版 v3 字节码的部署记录，当前 `artifact.json` 已升级为 v4 多座位（sourceSha256 与字节码均不同），主网 attestation 前必须用当前 artifact 重新做 Base Sepolia 部署彩排并更新该记录，deployer EOA 仅付 gas（不带治理标志）；治理用 `node scripts/evm-relayer.mjs governance-calldata <action> --network base-mainnet --contract <c> ...` 导出 calldata/`safeBatch`，在 Safe Transaction Builder 内执行。部署后核验同 Base Sepolia 第 4 步（`--network base-mainnet`，浏览器 `https://basescan.org`）。
- 本地演练与完整阶段清单见 `docs/mainnet-readiness.md`（2026-12-19：`anvil --chain-id 8453` 门禁演练 28 项断言全过，未向真实主网广播任何交易；Base Sepolia 真实测试网彩排记录已生成（测试角色，未审计/无主网资产）；外部审计、独立评审、独立密钥管理与真实主网部署私钥仍缺失）；交给外部审计/评审方的材料索引见 `docs/audit-readiness-package.md`，Safe 多签创建/治理/轮换/应急预案见 `docs/safe-key-management.md`。

**风险声明**：合约尚未第三方审计、未在 Base 主网完成交易验证；Base Sepolia 已完成真实测试网部署、治理交易、Safe 2-of-3 治理彩排与对局结算彩排（testnet-only 测试角色，仅托管无经济价值内部积分，见 `deployments/base-sepolia.json` 与 `deployments/base-sepolia-rehearsal.json`；真实测试网未等待 3600s 挑战窗口走无争议 finalize 路径，该路径由本地 anvil 覆盖）；浏览器签名面板仅 dev-only（公开房间信息可推导测试钥），不得用于真实资金。真实主网部署/充值/对外托管前需完成外部审计、独立评审与独立密钥管理。真实主网广播当前被 `src/chain/evm-mainnet-gate.js` 门禁拒绝，即使有人伪造本地文件也不能替代外部审计与独立评审。