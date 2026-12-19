# 部署记录约定

> **红线**：未审计即不接真资产。在独立安全评审 + 外部审计完成、且 `deployments/base-sepolia.json` 落真实地址与 txHash 之前，本页的「预检 / 彩排 / 真实部署」只描述工具用法，任何文档不得称合约「已上线」或「已审计」。红线全文见 [docs/positioning.md](../docs/positioning.md) §5。

每个已部署网络在仓库根 `deployments/<network>.json` 保存一份**机器可读的部署记录**，由
`scripts/evm-deploy.mjs --record deployments/<network>.json` 原子写入（临时文件 + rename）。
当前约定：

- `deployments/base-sepolia.json`：Base Sepolia (chainId `84532`) 的真实部署记录。**只有拿到外部提供的有资金私钥并真正广播部署后才产生**；仓库里的 `base-sepolia.example.json` 只是字段模板，不是部署结果。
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
| `owner` / `arbiter` / `treasury` | 治理与仲裁角色地址；用同一 `--record` 重跑时与请求值不一致会直接失败 |
| `validators` | 4 个验证者地址或 `null` |
| `challengeWindow` / `challengeBond` / `settleGrace` | 十进制字符串，治理参数 |
| `txHash` | 部署交易哈希 |
| `deployedAt` / `updatedAt` / `resumed` | 首次部署/最近一次续跑对账时间与是否续跑 |

## 幂等重跑与恢复

同一 `--record`、同一 chainId/owner/arbiter/treasury 再次运行部署命令时：

1. 读记录并校验 `eth_getCode` 非空、链上 runtime bytecode 与 `contracts/PummelSettlement.artifact.json` 的 `deployedBytecode` 逐字节一致；不匹配或链上无代码直接失败（不覆盖旧记录）。
2. 跳过部署交易，`resumed=true`、`txs.deploy.skipped=true`。
3. 对治理三项（`validators`、`challengeWindow/challengeBond`、`settleGrace`）读取链上当前值：相同则跳过（`skipped:true, reason:'already-set'`），不同才补发交易。
4. 重写记录（保留原 `deployedAt`，更新 `updatedAt/resumed`）。

`--force-redeploy` 会忽略旧记录重新部署到新地址并覆盖记录；仅在确认旧合约作废时使用。
记录所在链无代码（例如节点重置）时也需显式 `--force-redeploy`，避免静默换合约。

## Base Sepolia 彩排手册

前置条件：外部提供**有资金的部署私钥**（不得使用仓库任何由 `roomId` 推导的 dev 密钥），且账户在 Base Sepolia 有足够 ETH；Foundry 仅本地彩排需要（`forge`/`anvil`）。注意：`PummelSettlement`（积分托管版）本身**不持有 ETH、无 payable 入口**，只托管无经济价值的内部积分；这里的 ETH 仅用于支付部署与治理交易的 gas，部署后需由 owner 用 relayer CLI `mint-points` 给参与地址发演示积分才能 `open/join/challenge`。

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
   forge test --match-path "test/foundry/*" -vv   # 55 项：53 个 test 函数含 fuzz + 2 个状态机守恒 invariant 函数
   ```

3. **真实部署（需有资金私钥；先备份 `deployments/base-sepolia.json` 不存在）**

   ```bash
   # 私钥只放环境变量，避免进 shell 历史/argv 回显
   read -rsp 'DEPLOYER_KEY: ' DEPLOYER_KEY; echo
   node scripts/evm-deploy.mjs --network base-sepolia --key "$DEPLOYER_KEY" \
     --owner <owner> --arbiter <arbiter> --treasury <treasury> \
     --validators <v0>,<v1>,<v2>,<v3> \
     --challenge-window 3600 --challenge-bond 1000000000000000 --settle-grace 600 \
     --record deployments/base-sepolia.json
   unset DEPLOYER_KEY
   ```

   若遇到超时/中断，直接重跑同一命令：会按上节校验已有合约并只补缺失的治理交易。

4. **部署后核验**

   ```bash
   node scripts/evm-relayer.mjs info --network base-sepolia \
     --contract <deployed-contract> --key "$DEPLOYER_KEY"
   ```

   核对 `owner/arbiter/treasury/validators/challengeWindow/challengeBond/settleGrace/valEpoch` 与记录一致，并检查记录里的 `txHash` 与合约地址在 BaseScan（`https://sepolia.basescan.org`）可查。把记录提交 PR 前再次确认无任何私钥字段。

**风险声明**：合约尚未第三方审计、未在真实测试网完成交易验证（截至 2026-12-19 仅完成预检与本地 anvil 全链路）；浏览器签名面板仅 dev-only（公开房间信息可推导测试钥），不得用于真实资金。真实部署/充值/对外托管前需完成审计与独立密钥管理。