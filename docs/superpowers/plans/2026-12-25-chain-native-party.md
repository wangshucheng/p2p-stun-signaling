# 链原生 Pummel 派对游戏 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `PartyEngine`（真实 `GameCore` + 9 小游戏）作为默认链引擎接入 4 矿工 3-of-4 BFT 共识，使线上派对与本地同屏默认由链原生会话驱动，并由服务端内嵌 `ChainBank` 自动验签派奖与写天梯，EVM 合约同步升级 `VERSION=4` 支持 N 座位。

**Architecture:** 泛化现有 `MinerNode`/`ChainClient`/`protocol.js` 的 `playerCount`（1..8）与插件式引擎接口，新增插件式 `PartyEngine` 与纯状态化小游戏模拟器；每个页面在单个 Chain Web Worker 内运行本地矿工实例（在线 peer 原生矿工 + 房主本地补位矿工，各自独立 `MinerRuntime` + `MeshChainTransport` + `VirtualMinerMesh`，通过 `endpointKey` 路由）、玩家 commit/reveal 驱动器与验证客户端，全部密码学与链重放在 Worker 完成；服务端进程内嵌 `ChainBank`（包装 `LedgerService` WAL，单写者、先验证后单事件 `_commit`），提供绑钥、开局托管、自动重放派奖、续链与过期兜底；EVM `PummelSettlement.sol` 升级 `VERSION=4` 多座位奖池规则。

**Tech Stack:** Node.js `>=20`（`node:test`、`node:assert/strict`、`node:http`、ESM），原生浏览器 ES Modules / Web Worker / WebRTC `PartyMesh` / `fetch`，纯 JS BigInt Ed25519（`keys-pure.js`）、Blake3、secp256k1，Solidity + Foundry（`forge`/`anvil`/`cast`，位于 `~/.foundry/bin`），TypeScript 5.9.3（仅 CI `npm exec` 类型检查）。**零新增 npm 依赖**。

**Spec:** `docs/superpowers/specs/2026-12-25-chain-native-party-design.md`（计划引用其章节号作为公式与协议细节的权威来源；执行任务时同时读本文件与 Spec）

## Global Constraints

- **禁止 git 提交/破坏性 git 操作**：本计划所有任务末尾的“检查点”只做测试与 `git status --short` 核对，**绝不执行 `git add`、`git commit`、`git reset`、`git stash`、`git checkout --`**（运行环境规则优先于技能默认 commit 步骤；用户未要求提交）。当前分支 `feat/priority-hardening` 上 Phase A 的未提交成果必须全部保留。
- **零 npm 依赖**：不修改 `package.json` 的 `dependencies`/`devDependencies`（只允许在 `scripts` 中新增命令），不生成 `node_modules` 或任何 lockfile，不 `npm install`。
- **未审计即不接真资产**：合约与账本只处理内部不可转让积分，不加 ETH/ERC-20/`payable`。`README.md`、`docs/evm-l2-settlement.md`、`deployments/README.md` 必须始终含 `未审计即不接真资产`；`docs/positioning.md` 必须始终含 `Phase 1 网络指标`、`能做什么`、`不能做什么`、`红线`；README 含 `docs/positioning.md` 链接，`docs/evm-l2-settlement.md` 含 `positioning.md` 链接。`docs/lockstep-chain.md` 必须始终含 `冻结结算时不向矿工入账` 且绝不含 `已确认 epoch 的奖励照发`。
- **Duel 基线摘要不变**：`chain:determinism` 与 Chrome 确定性脚本的两个固定 digest（core `06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d`、consensus `5f73d7a14d2d5b51ac317f4254c0df04fbca39dfab3e38cfbd0e4bb6b0591c33`）必须原样通过。旧 `RoomChainSession`、`DuelMatchBridge`、`DuelCore` 导出与默认行为不变。
- **URL 模式矩阵（避免新旧链会话同页冲突）**：
  - `?chain=1`（含 `?chain=1&duel=1`、`&evmSign=1`）：**保留为旧 `RoomChainSession` 演示与 Duel 桥专用页**——`main.js` 现有 `chainMode`（`searchParams.get('chain') === '1'`）逻辑、`ui/chain.js` 面板、`ui/motion.js` 的 `?chain=1` FX 行为**完全不改**；此类页面上派对开局仍走旧 `OnlineHostSession`/`OnlineGuestSession`，绝不创建 `ChainPartySession`（保证 `e2e:chain`、`e2e:chain:cross-input`、`e2e:chain:evm`、`e2e:chain:evm:local` 的浏览器 duel 演示与 `e2e:motion` 不被抢占）。
  - 普通 URL（`/`、`/?fx=off` 等无 `chain` 参数）：派对线上开局与本地同屏**默认使用 `ChainPartySession`**。
  - `?chain=0`（或 `localStorage.pummel_chain_disabled === '1'`）：显式关闭链原生派对，回退旧 `OnlineHostSession`/`OnlineGuestSession`/`LocalSession`。`?chain=1` 与 `?chain=0` 同现时 `chain=1` 优先走演示页（二者互斥测试）。
- **工具与执行环境**：Windows + Git Bash，路径用正斜杠。Foundry 命令前先 `export PATH="$HOME/.foundry/bin:$PATH"`；本地 anvil 用 `scripts/lib/local-evm.mjs` 的 `startLocalEvm` 自动定位；无头 Chrome 用 `scripts/lib/cdp-chrome.mjs` 的 `launchChromeCdp`（`C:/Program Files/Google/Chrome/Application/chrome.exe`）。
  - **写文件规则**：新建/大段文件一律用 `Write` 工具、局部修改用 `Edit` 工具；**追加多个分段到一个 Markdown 文件时必须显式传 `mode: "append"`（默认是覆盖！）**；禁止用 bash heredoc 写大文件（单次 Bash 超约 13KB 会被截断）。不要在同一并行工具批次里同时发“Edit 某源码”和“运行依赖该源码的测试”（并行会跑旧代码），也不要对同一文件并行发 Edit 和 Write-append。先完成文件修改，下一批次再跑测试。
  - 链代码（浏览器/Worker 可达模块）禁止 import `node:*`、`window`/`document` 顶层访问、`ledger.js`/`evm-relayer.js` 等 Node-only 模块；`src/shared/` 禁止 import `src/chain/`。
- **索引与字段铁律**（Spec §2）：棋盘座位 `seat ∈ 0..N-1`（`N ∈ 2..8`）；链签名玩家 `pid ∈ 0..R-1`（`R = genesis.players.length ∈ 1..8` 等于真人座位数）；`seatMap` 位于 `PartyState`（11 字段：`v, seatMap, logicFrame, turnFrames, rngS, mgQueue, mgSim, maxEpochs, botDelayFrames, turnTimeoutFrames, core`）且恒为 `[0..R-1, -1..]`；人类座位是 `0..R-1`、bot 座位是 `R..N-1`；`GameCore` 玩家 `id`：线上真人为 `peerId`、本地真人为 `'h'+(seat+1)`、bot 为 `'bot:'+seat`；`PartyState.rngS` 保存精确 `core.rng.s` 不做 `>>>0`；`turnTimeoutFrames` 默认 `360`、`botDelayFrames` 默认 `12`、`maxEpochs` 默认 `2400`（服务端强制 2400）；`PartyEngine` 引擎种子派生绑定本链 `sessionId`（不同链绝不共用同一引擎闭包实例）。
- **类型检查**：所有新增/修改的 `src/shared/**/*.js` 与 `public/js/**/*.js` 及 `jsconfig.json` 覆盖文件必须通过 `npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json`（写规范 JSDoc 类型，不用 `@ts-ignore` 或 `any` 逃避类型检查）；`npm run lint` 每里程碑末通过。
- **`BROWSER_CHAIN_FILES`（`src/shared/browser-chain-files.js`）目标清单**：新增且仅新增以下 **7** 个浏览器安全链模块，最终白名单总数由 `32` 变为 **`39`**（不得加入任何 `node:*`/`ledger*`/`evm-relayer`/`scripts` 文件）：
  1. `verify-cache.js`（Task 1 加入）
  2. `party-payload.js`（Task 8 加入）
  3. `party-engine.js`（Task 9 加入）
  4. `party-router.js`（Task 17 加入）
  5. `party-miner-host.js`（Task 18 加入）
  6. `party-player-driver.js`（Task 19 加入）
  7. `party-worker-core.js`（Task 20 加入）
  新增模块时在对应任务即时追加到数组末尾并保持无重复；文档里的白名单数、测试总数/链数/文件数/Foundry 计数集中在**每个里程碑末任务的出口步骤**统一同步（M1 末预期 33、M2 末 35、M3 末 35、M4 末 39、M5/M6 末 39——始终按数组实际长度核对）。中间任务只要求本任务与相关测试通过。
- **里程碑末 `docs:check` 精确同步模板**（详见 Spec §13.3，逐字按 `scripts/check-docs.mjs` 公式替换数字）：
  - 先跑 `npm test` 生成新鲜 `.test-summary.json`（`T.total`、`T.chain`），从 `tests/` 目录统计 `allTestFiles.length` 与 `chainCountFiles`（`/^chain-.*\.test\.mjs$/`）。
  - 同步 README 四处（测试树括号串、`npm test` + 原空格数 + `# N 个自动化测试`、``锁步对战链专项（`npm run test:chain`，C 项，CF 个测试文件）``、`` `node:test` T 项单测/集成测（含锁步对战链 C 项 ``）、`docs/evm-l2-settlement.md`（``npm test` T 例全过（F 个测试文件、CF 个链测试文件 C 例）`` 与两处 `白名单共 M 个模块`）、`docs/lockstep-chain.md`（`链测试 C 项 = T 项`、`（C 项 / CF 个测试文件）`、`${M} 个文件`、`仅按共享 allowlist（${M} 个文件）`）。
  - Foundry 函数数变化时同步 README、`docs/evm-l2-settlement.md`、`deployments/README.md`、`.github/workflows/ci.yml` 的 `Foundry test (...)` 步骤标签四处精确字符串。
  - 严守 `stalePatterns`（Spec §13.3 第 4 条列出的全部正则，三份文档中绝不误写 `20 个文件`、`20 文件` 等串）。`docs/evm-l2-settlement.md` 的 `sourceSha256` 后 64hex 引用至少 3 处且非当前 sha 的值前 60 字符内含 `旧字节码|此前版本|旧版|历史`。`artifact.sourceSha256` 同步 `docs/audit-readiness-package.md` 与 `deployments/mainnet-attestation.example.json` 的 `artifactSourceSha256`。文档出现的 `npm run X` 必须有对应 `package.json.scripts.X`。`.github/workflows/chain-e2e.yml` 必须保留 `npm run e2e:chain`、`run: npm run e2e:chain:cross-input` 行与 `'src/chain/**'`、`schedule:`、`cron:`、`pull_request:`、`workflow_dispatch:`。
- **新增测试文件计数归属**：`tests/chain-*.test.mjs` 同时计入链测试（`chainCountFiles`/`T.chain`/`npm run test:chain`）；其余 `tests/*.test.mjs` 只计入总测试数。新测试一律 `import test from 'node:test'`、`import assert from 'node:assert/strict'`，TDD 严格 RED → GREEN（先运行新测试确认预期失败，再写最小实现到通过）。
- **测试隔离**：涉及 `ChainBank`/WAL/账本备份/Identity/Ladder 的测试一律把 `walFile`、`treasuryKeyFile`、`identity.file`、`ladder.file` 指向 `fs.mkdtempSync(path.join(os.tmpdir(), ...))` 临时目录并在 `t.after` 关闭定时器/server 后 `fs.rmSync(dir, { recursive: true, force: true })`，绝不污染仓库 `data/`。

## Review Focus

以下 5 类输入/失效模式是 Spec 愿景背后最容易在实际使用中咬人的缺口，每条都已在 owning task 中安排了直接测试：

1. **EVM/账本手续费与奖池守恒的错账边界**：host 只缴 `feeCreate` 不缴 `feeJoin`（`feeJoin` 份数须为 `popcount-1` 而非 `popcount`），`AUDIT_FREEZE` 时矿工不拿奖励而玩家本金应立即退还，部分 `join` 过期取消只退已缴者。→ **测试落点**：Task 12 Step 1 的 `poolPayouts 全矩阵`（含 `AUDIT_FREEZE` 玩家池立退真人且矿工不入账、仲裁限制）与 `取消退款与总账守恒`、Task 24 Step 1 的 Foundry 测试 `test_TreasuryFeeExcludesHostJoinFeeAndEscrowConservation`（`treasury` 恰得 `feeCreate + (humanCount-1)*feeJoin`）与 `test_FrozenResolveAndTimeoutAndPartialJoinExpireConservation`（`expire`/`expireFrozen` 部分 join 与超时守恒）。
2. **`pid`/`seat`/`winnerSeat` 跨层错位与异格式 EndBlock 混签**：A 玩家 payload 驱动 B 座位、`winnerSeat >= N`（落在 `0..7` 但超出本局座位数）、不同 `winnerSeat` 的 partial 签名被合并、Party 矿工接受 95B EndBlock。→ **测试落点**：Task 9 Step 1 的 `playerPayloads 交换只作用于各自 seatMap 座位`、Task 2 Step 1 的 `EndBlock winnerSeat 域与长度同余`、Task 4 Step 1 的 `不同 winnerSeat partial 合并拒绝与 outcomeCommit 格式准入守卫`、Task 12 Step 1 的 `winnerSeat >= N 拒绝`。
3. **同 Worker 多矿工分片/ACK/`selfPeerId` 串扰与私钥外泄**：房主原生 + 多个补位矿工在同一 Worker 内，消息互相覆盖重组缓冲或被 `pid === selfPeerId` 过滤，或调试输出把私钥 seed 发到主线程。→ **测试落点**：Task 17 Step 1 的 `多虚拟矿工分片交错重组与 selfPeerId 隔离`、Task 20 Step 1 的 `outbound 消息全文不含任何矿工或玩家私钥 seed hex`。
4. **0 矿工纯玩家页的窗口同步与 view 轮换合法块被拒**：第 5 名真人（不在 4 矿工席内）commit/reveal 到不了窗口或 `view > 0` 轮换 proposer 被 `ChainClient` 硬编码拒绝。→ **测试落点**：Task 4 Step 1 的 `view 轮换 proposer 经签名验证被接受`、Task 20 Step 1 的 `R=5 第 5 个真人纯玩家页 0 矿工输入进入共识状态根`。
5. **长对局结算包超默认 64KB body 上限被拒（413）或链停滞后无法续链**：默认 `limits.maxBodyBytes=65536` 拒绝上千 epoch 的 `blocks`，或矿工全离线后无数据续链。→ **测试落点**：Task 16 Step 1 的 `settle 大于 64KB 请求体返回非 413 且普通路由仍 413`、Task 15 Step 1 的 `所有矿工离线后 ChainBank 凭已验证前缀完成重放续链且本金不重复扣`。

---

## File Structure（文件职责总览）

- **共识/协议基础（M1）**：`src/chain/verify-cache.js`（纯函数验签记忆缓存）、`src/chain/protocol.js`（Merkle 根 `playerCount` 参数、`EndBlock` 99B 编解码、`sameEndBlockFields`）、`src/chain/consensus*.js`（N 玩家泛化、引擎状态回退、99B finality 合并守卫）、`src/chain/client.js`（N 玩家客户端 + 导出共享纯函数 `applyVerifiedBlockToState`）。
- **确定性内核（M2）**：`src/shared/minigames/*.js` + `common.js` + `index.js`（5 个纯函数导出 + `createSim` 薄包装 + `PURE_SIMS` 表，`common.js`/`bomb-pass`/`sumo-push` 消除非精确数学）、`src/shared/bot-policy.js`（纯棋盘 bot 候选策略）、`src/shared/game-core.js`（`startGame(options)` 支持显式 `gameId`）、`src/chain/party-payload.js`（负载编解码）、`src/chain/party-engine.js`（`PartyEngine` 纯状态执行器与状态根/创世状态工厂）、`scripts/lib/party-determinism-harness.js` + `scripts/party-determinism.mjs` + `scripts/party-browser-determinism.mjs`（Node/Chrome 共用的 1000 局摘要门禁，不进浏览器白名单）。
- **账本与自动银行（M3）**：`src/chain/ledger.js`（Party WAL 事件、账户绑定/金库/奖池/`session_continue`、先落盘后应用）、`src/chain/ledger-common.js`（`sessionView` party 字段）、`src/chain/ledger-arbitration.js`（party 仲裁参与者限制）、`src/server/chain-bank.js`（服务端 `ChainBank` 业务封装：金库/绑钥/委员会分配/收集激活/前缀验证缓存/重放派奖/天梯/续链/过期 sweep）、`src/server/http-app.js`（`readJsonBody` `maxBytes` 选项 + `/api/chain/bank/*` 路由 + 轻量 `chain-bank` 房间消息）、`src/server/config.js` + `config/default.json`（`chainBank` 配置与 `rateLimit.chainBank` 桶）。
- **Worker、会话门面与默认集成（M4）**：`src/chain/party-router.js`（`MinerBusRouter` + `VirtualMinerMesh` + `endpointKey`）、`src/chain/party-miner-host.js`（`LocalMinerSet`：本页矿工密钥/创世签名/`MinerRuntime` 生命周期/区块回调）、`src/chain/party-player-driver.js`（`PartyPlayerDriver`：单 `pid` commit/reveal 时序重传与 `computePartyTxPair`）、`src/chain/party-worker-core.js`（`PartyWorkerHost`：统一信封分发、`ChainClient`、预测 overlay、区块/创世/EndBlock 分发与结算材料组装）、`public/js/chain-party-worker.js`（薄 Worker 入口）、`public/js/game/chain-party-session.js`（`ChainPartySession` UI 契约门面与 `PartyMesh` 桥）、`public/js/net/mesh.js`（`_dispatch` 加 `chain-bank` case）、`public/js/main.js`、`public/js/ui/lobby.js`、`public/js/ui/home.js`、`public/js/ui/party.js`、`public/styles.css`（默认分发、`?chain=0`/`?chain=1` 守卫、旧 checkpoint/手动天梯跳过、`chain-bank` 房间消息处理、链徽标与奖池 HUD）、`scripts/e2e-chain-party.mjs` 与 `scripts/e2e-browser.mjs`/`scripts/e2e-multi.mjs`（E2E 验收/显式 `?chain=0` 隔离）。
- **EVM v4（M5）**：`contracts/PummelSettlement.sol`、`test/foundry/PummelSettlement.t.sol`（单文件含 `PummelSettlementTest`、`SettlementInvariantHandler`、`PummelSettlementInvariantTest`）、`src/chain/evm-settlement.js`、`src/chain/evm-tx.js`、`src/chain/evm-descriptor.js`、`src/chain/evm-browser-settlement.js`、`src/chain/evm-relayer.js`、`src/chain/evm-indexer.js`、`src/chain/evm-points-bridge.js`、`src/chain/evm-settlement-queue.js`、`scripts/evm-relayer.mjs`、`scripts/evm-relayer-daemon.mjs`、三条 anvil E2E 脚本（`scripts/e2e-chain-evm-local.mjs` 包装链的 `scripts/e2e-chain-duel.mjs --evm` EVM 参数段、`scripts/e2e-evm-presigned.mjs`、`scripts/e2e-evm-admin-dispute.mjs`）。
- **文档与收口（M6）**：`README.md`、`docs/positioning.md`、`docs/lockstep-chain.md`、`docs/evm-l2-settlement.md`、`docs/architecture.md`、`docs/protocol.md`、`docs/game-design.md`、`docs/deployment.md`、`docs/audit-readiness-package.md`、`deployments/README.md`、`deployments/mainnet-attestation.example.json`、`.github/workflows/ci.yml`、`.github/workflows/chain-e2e.yml`。

---

## Milestone M1：共识 N 玩家泛化、99B `EndBlock` 与验签缓存

> M1 出口（Task 4 末尾）必须达到：`npm test` 全绿、旧 Duel 两个固定 digest（Node + Chrome）不变、`lint`/TS 5.9.3 typecheck/`docs:check` 全绿（白名单预期 33）。

### Task 1: 共享验签缓存 `verify-cache.js`

**Files:**
- Create: `src/chain/verify-cache.js`
- Modify: `src/shared/browser-chain-files.js`（数组末尾追加 `'verify-cache.js'`，当前共 33 项）
- Test: `tests/chain-verify-cache.test.mjs`

**Interfaces:**
- Consumes: `blake3`（`./blake3.js`）、`bytesToHex`/`concatBytes`（`./bytes.js`）。
- Produces: `export function makeCachedVerify(baseVerify, { maxEntries = 16384 } = {})` → 可调用的函数 `(pubkeyBytes: Uint8Array, msgBytes: Uint8Array, sigBytes: Uint8Array) => boolean`，并挂载属性 `cachedVerify.stats()` 返回 `{ hits: number, misses: number, size: number }` 供诊断读取。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-verify-cache.test.mjs` 写测试：
  - 用 `keyPairFromSeed`/`signBytes`（`src/chain/keys-pure.js`）生成真实签名：第一次调用 miss=1、第二次同 `(pk,msg,sig)` hit=1 且结果相同（true）；篡改 1 bit `msg` 或 `sig` 返回 false 且再次调用命中缓存的 false（`baseVerify` 调用次数不增）。
  - `maxEntries: 16` 时写入 40 个不同消息：验证 `stats().size` 不超过 16 且淘汰后重算结果仍与原 `baseVerify` 完全一致；`maxEntries` 非正整数或 `baseVerify` 非函数抛 `RangeError`。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-verify-cache.test.mjs`
  Expected: FAIL（`Cannot find module '../src/chain/verify-cache.js'`）。
- [ ] **Step 3: 实现 `makeCachedVerify`**
  键为 `bytesToHex(blake3(concatBytes(pubkeyBytes, msgBytes, sigBytes)))`；内部用 `Map<string, boolean>` 做 O(1) LRU：命中时 `get` 后 `delete` 再 `set` 移到末尾；插入新项使 `size > maxEntries` 时循环删除 `map.keys().next().value` 直到 `size <= maxEntries`。缓存纯函数结果（含 false 负结果）不改变任何输入下的返回值。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test tests/chain-verify-cache.test.mjs`
  Expected: PASS。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/chain/verify-cache.js src/shared/browser-chain-files.js tests/chain-verify-cache.test.mjs`
  Expected: 显示对应新增/修改文件，无其他改动。

### Task 2: `protocol.js` Merkle 根 N 玩家、`sameEndBlockFields` 与 99B `EndBlock`

**Files:**
- Modify: `src/chain/protocol.js`（`:284-298` 根函数、`:300-377` EndBlock 段、常量导出区）
- Test: `tests/chain-party-protocol.test.mjs`

**Interfaces:**
- Consumes: 现有 `ByteWriter`、`ByteReader`、`blake3`、`merkleRootFromNodes`、`END_BLOCK_BASE_SIZE`（96）、`END_BLOCK_SIG_SIZE`（65）、`MSG.END_BLOCK`。
- Produces:
  - `computeCommitRoot(sessionId, epoch, commitsByPlayer, playerCount = null)` → `Uint8Array(32)`（`playerCount == null` 时取 `Array.isArray(commitsByPlayer) && commitsByPlayer.length ? commitsByPlayer.length : 2`；校验整数 `1..8`，节点数组长度 `playerCount`，缺槽填 `computeCommitHash(sessionId, epoch, pid, EMPTY_PAYLOAD, EMPTY_NONCE)`）。
  - `computeRevealRoot(effectivePayloads, playerCount = null)` → `Uint8Array(32)`（默认长度推导同上；叶子 `blake3((effectivePayloads && effectivePayloads[pid]) || EMPTY_PAYLOAD)`）。
  - `export const END_BLOCK_PARTY_PREIMAGE_SIZE = 99;`、`export const END_BLOCK_PARTY_BASE_SIZE = 100;`、`export const WINNER_SEAT_NONE = 255;`
  - `encodeEndBlockPreimage(f)`：`f.outcomeCommit === true` 时在原 95B 后追加 `w.u8(f.winnerSeat)` 与 3 字节全零（`w.fixed(new Uint8Array(3), 3, 'reserved')`），返回 99B（`f.winnerSeat` 非整数 `0..255` 抛 `RangeError`）；`f.outcomeCommit !== true` 返回原 95B（逐字节不变）。
  - `encodeEndBlock(f)`：`const pre = encodeEndBlockPreimage(f)`，长度断言改为 `out.length !== pre.length + 1 + sigs.length * END_BLOCK_SIG_SIZE`。
  - `decodeEndBlock(bytes)`：返回对象含原有字段 + `outcomeCommit: boolean` + `winnerSeat: number`（legacy 时 `false`/`255`）；party 时 `preimage` 为 `bytes.slice(0, 99)`。
  - `export function sameEndBlockFields(a, b)` → `boolean`。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-party-protocol.test.mjs` 写：
  - `computeCommitRoot(sid, 3, [c0])` 与 `merkleRootFromNodes([c0])`（从 `./state.js` import `merkleRootFromNodes` 对比）相等（单叶原样）；`R=3` 时按奇数提升规则手算期望根一致；不传 `playerCount` 的长度 2 旧调用与旧版固定向量逐字节相等；`playerCount=0` 或 `9` 抛 `RangeError`。
  - `R=1..8` `computeRevealRoot` 根长度 32 且不同 payload 数组产生不同根。
  - 99B EndBlock（`outcomeCommit: true, winnerSeat: 5, result: 0`）4 签名编码长度 `100 + 4*65 = 360`，解码往返 `encodeEndBlock(decodeEndBlock(bytes))` 逐字节相等，`preimage.length === 99`；`winnerSeat: 255, result: 2` 合法；`result: 0, winnerSeat: 255`、`result: 2, winnerSeat: 1`、`result: 1, winnerSeat: 0`、`result: 3, winnerSeat: 255`、reserved 任一字节非零均抛 `RangeError`。
  - 两类长度同余断言：对每个 `n=0..4`，`(96 + n*65) % 65 === 31`，`(100 + n*65) % 65 === 35` 且两组永不相交；非法长度（如 101）抛 `RangeError`。
  - 95B legacy EndBlock 编码与升级前固定向量逐字节相等，`outcomeCommit === false`、`winnerSeat === 255`；篡改 99B bytes 中 `winnerSeat` 字节后 `verifyEndBlock(decoded, pubById, verifyBytes, 3)` 返回 `ok:false`（原签名失效）。
  - `sameEndBlockFields`：`winnerSeat` 不同返回 false，`outcomeCommit` 不同返回 false，legacy 两对象无 `winnerSeat` 属性时返回 true。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-protocol.test.mjs`
  Expected: FAIL（导出常量/字段缺失或断言不相等）。
- [ ] **Step 3: 实现 `protocol.js` 改动**
  - `decodeEndBlock` **先按总长 `% 65` 分流**（用 `ByteReader` 游标顺序读，读完 `result` 时 `r.off` 为 95）：若 `(bytes.length % 65) === 31`（legacy）直接 `minerSigCount = r.u8()`、`preimage = bytes.slice(0, 95)`；否则若 `(bytes.length % 65) === 35`（party）先 `winnerSeat = r.u8()`、校验 `r.fixed(3, 'reserved')` 三字节全 0（非全零抛 `RangeError`）再 `minerSigCount = r.u8()`、`preimage = bytes.slice(0, 99)`；其余长度直接抛 `RangeError('EndBlock length mismatch')`。随后都验证 `bytes.length === base + minerSigCount * END_BLOCK_SIG_SIZE`、循环读 `minerId`/`sig` 后 `r.expectEnd('EndBlock')`。party 分支域校验：`result === 0` 要求 `winnerSeat` 整数 `0..7`，`result === 1 || result === 2` 要求 `winnerSeat === 255`，`result > 2` 仅在 party 分支抛 `RangeError`；legacy 分支不加新域校验保持原行为。
  - `sameEndBlockFields` 按 Spec §6.4 比较 `lastEpoch`、`totalFee`、`result`、`lastBlockHash`/`rewardsRoot`（`bytesEqual`）以及 `outcomeCommit` 布尔一致（两者都 true 时比 `winnerSeat`）。
- [ ] **Step 4: 运行确认通过 + 协议旧测回归**
  Run: `node --test tests/chain-party-protocol.test.mjs` 加上 `Glob tests/*protocol*.test.mjs` 与 `Glob tests/*finality*.test.mjs` 找出的现有测试文件
  Expected: PASS（旧 `EndBlock`/finality 测试原样通过）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/chain/protocol.js tests/chain-party-protocol.test.mjs`
  Expected: 仅这两个文件变更。

### Task 3: `MinerNode` N 玩家泛化与引擎状态方法回退

**Files:**
- Modify: `src/chain/consensus.js`（构造器 `:130-150`、`_resetEpochState` `:191-220`、`_localInputsIncomplete` `:230-235`、`_noteViolation` `:388-393`、`_reconcileLocalMissingReveals` `:408-419`、`_localRevealSkips` `:443-448`、`_collectExecutionViolations` `:450-466`、`adaptWindows` `:376-381`、执行点 `:666` 与 `:799` 及 `:676,:805` `skipMalformedPlayers`、`_closeCommitWindow` `:609`、`_beginEpoch` `:532`、`_closeRevealWindow` `:630`、其余 `pid < 2` 循环）、`src/chain/consensus-gossip.js`（`:40,:44,:121,:125`）、`src/chain/consensus-sync.js`（`:274,:292,:309-316`）、`src/chain/params.js`（`adaptiveWindowMs` `:26`、`EpochTuner` `:144-199`）
- Test: `tests/chain-n-player-consensus.test.mjs`（并在其中加窗口参数化与默认不变断言，或放独立 `tests/chain-window-params.test.mjs`——独立文件更清晰）

**Interfaces:**
- Consumes: 现有 `defaultEngine`（Duel `execute`）、`cloneDuelState`/`deserializeCoreState`/`duelStateRoot`（回退用）、`computeCommitHash`。
- Produces:
  - `MinerNode` 实例新属性 `this.playerCount`（整数 `1..8` = `genesis.players.length`），构造器 `playerPubKeys` 校验长度 `1..8` 且公钥两两不同。
  - `MinerNode` 私有辅助：`_cloneCoreState(s)`（`this.engine.cloneState ? this.engine.cloneState(s) : cloneDuelState(s)`）、`_deserializeCoreState(bytes)`（`this.engine.deserializeState ? ... : deserializeCoreState(bytes)`）、`_stateRootOf(s)`（`this.engine.stateRoot ? ... : duelStateRoot(s)`）。
  - 若 `this.engine.rulesHash instanceof Uint8Array`，构造器要求 `bytesEqual(genesis.rulesHash, this.engine.rulesHash)` 否则抛 `'genesis rulesHash mismatch with engine'`。

**Interfaces 补充（窗口参数化，默认参数保持旧值）**：
- `params.js`：`export function adaptiveWindowMs(ewmaOneWayMs, { minMs = WINDOW_MIN_MS, maxMs = WINDOW_MAX_MS, factor = 1.5 } = {})`（非正/非有限输入返回 `minMs`；否则 `Math.max(minMs, Math.min(maxMs, Math.round(ewmaOneWayMs * factor)))`）；`EpochTuner` 构造器新增可选 `windowBounds = { minMs: WINDOW_MIN_MS, maxMs: WINDOW_MAX_MS, factor: 1.5 }` 存实例字段，在 `:176`、`:199` 两处调 `adaptiveWindowMs` 时传入该 bounds；`recommendParams` 不改。
- `consensus.js` `MinerNode.adaptWindows(ewmaOneWayMs, bounds = undefined)` 内部用 `adaptiveWindowMs(ewmaOneWayMs, bounds || {})` 计算 `w`（从 `./params.js` 顶部 import `adaptiveWindowMs`），JSDoc 注明多人 BFT 会话禁止节点各自调用；Party 会话（`PartyWorkerHost`）不调用 `adaptWindows` 使 `node.wcMs/wrMs` 恒等于创世 `params.wcMs/wrMs`。

- [ ] **Step 1: 写失败测试**
  另建 `tests/chain-window-params.test.mjs`（归入 `chain-` 链测试）：断言无参 `adaptiveWindowMs(ewma)` 与原 `Math.max(20, Math.min(150, Math.round(ewma*1.5)))` 完全相等（含异常输入 0/NaN/负数返回 20）；传 `{ minMs: 100, maxMs: 800, factor: 2 }` 时上下限与倍率按参数生效；`MinerNode.adaptWindows(ewma)` 不传 bounds 与旧结果一致、传 bounds 走自定义区间；`EpochTuner` 传 `windowBounds` 推荐值使用新 bounds 而不传用原 bounds。`MinerNode` 实例在跑若干 tick 且从不调 `adaptWindows` 时 `wcMs/wrMs` 始终等于创世 `params` 初值。
  在 `tests/chain-n-player-consensus.test.mjs` 写：
  - 自定义 `makeMockNEngine()`（`cloneState` 深拷贝、`deserializeState`/`serializeState` JSON UTF-8、`stateRoot` 用 `blake3` 哈希序列化、`execute` 把每个 `playerPayloads[pid]` 首字节累加进状态数组对应槽位后产出确定 `stateRoot`）：在 `R = 1, 3, 5, 8` 下各跑 4 个 `MinerNode`（`keys-pure.js` 派生密钥，`send` 用内存转发模拟 mesh 并驱动 `tick`）跑过 ≥6 个 epoch（`params` 用 `DEFAULT_CHAIN_PARAMS` 覆盖 `k:4, wcMs:40, wrMs:40, proposeTimeoutMs:160, voteTimeoutMs:160, commitReveal:true, turnBased:false`，玩家 TX 用 `signTxCommit`/`signTxReveal` 按槽位真实签名发入），断言 4 个矿工 `coreState` 与 `stateRoot` 完全一致、各确认块 `newStateRoot` 一致；`R=1` 单叶 commit/reveal root 正常达成 quorum。
  - 静态源码守卫测试：读取 `src/chain/consensus.js`、`consensus-gossip.js`、`consensus-sync.js` 文本，断言不含正则 `\bpid\s*<\s*2\b`、`playerId\s*>\s*1`、`r\.player\s*===\s*0\s*\|\|\s*r\.player\s*===\s*1`、`\[null,\s*null\]`、`\[false,\s*false\]`、`\[0,\s*1\]`（`[0, 1]` 在共识文件里都是玩家槽位映射，替换后应为 0 命中）。
  - 违规泛化测试：对 `R=5` 会话让 `pid=4` 连续在多个 epoch 提交触发 mock engine `inputErrors[4]` 的非空畸形 payload，确认 `_noteViolation` 记录 `playerStreaks[4]` 增长并触发 `onPlayerAudit`；直接调 `_noteViolation(9, 'x')` 越界安全忽略不抛错。
  - `rulesHash` 不匹配测试：engine 带 `rulesHash` 而 `genesis.rulesHash` 不同字节时 `new MinerNode` 抛 `'genesis rulesHash mismatch with engine'`。
  - 默认引擎 `playerCount === 2` 时 `_cloneCoreState`/`_stateRootOf` 与原 `cloneDuelState`/`duelStateRoot` 结果逐字节一致。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-n-player-consensus.test.mjs tests/chain-window-params.test.mjs`
  Expected: FAIL（构造器报 `genesis must declare exactly 2 players` 或静态扫描命中 `pid < 2` 或窗口参数化断言失败）。
- [ ] **Step 3: 实现泛化与窗口参数化**
  先按上述 Interfaces 补充完成 `src/chain/params.js` 的 `adaptiveWindowMs`/`EpochTuner` 参数化与 `consensus.js` 的 `adaptWindows(ewmaOneWayMs, bounds)` 参数化（import `adaptiveWindowMs` 复用同一公式，默认 `20..150/1.5` 逐值不变）。再严格按 Spec §6.1 逐文件行号清单替换全部写死 2 玩家点（`this.playerStreaks`/`lastViolationEpoch` 初始化、`_resetEpochState` 所有定长 2 数组、`effectiveNonces` 用 `Array(this.playerCount).fill(EMPTY_NONCE)`；`_noteViolation` 第 389 行范围改 `0 <= playerId < this.playerCount`；`_localInputsIncomplete`、`_reconcileLocalMissingReveals`、`_localRevealSkips`、`_collectExecutionViolations`（含 `r.player` 范围改为 `0 <= r.player < this.playerCount`）、`_beginEpoch:532`、`_closeCommitWindow:609`、`_closeRevealWindow:630`、第 432 行循环等全部改 `this.playerCount`）；`_cloneCoreState` 替换三处执行前的 `cloneDuelState(this.coreState)`（`consensus.js:666,799` 与 `consensus-sync.js:292`），`_deserializeCoreState`/`_stateRootOf` 替换 `:136-138` 创世根初始化；`consensus-gossip.js:40,121` 的 `tx.playerId > 1` 改为 `tx.playerId >= this.playerCount`、`:44,125` 的 `[null, null]` 改为 `new Array(this.playerCount).fill(null)`；`consensus-sync.js:274,309-316` 改 `this.playerCount` 长度数组与循环。`_localInputsIncomplete` 注释/条件同步泛化。
- [ ] **Step 4: 运行确认通过 + Duel 共识与参数回归**
  Run: `node --test tests/chain-n-player-consensus.test.mjs tests/chain-window-params.test.mjs` 加上 `Glob tests/*params*.test.mjs` 与现有共识测试文件（如 `tests/chain-consensus.test.mjs`、`tests/chain-cross-peer-input.test.mjs`、`tests/chain-cross-transcript.test.mjs`，不存在的用 Glob 找真实文件替代）
  Expected: PASS（Duel 旧共识测试原样通过）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `node scripts/chain-determinism.mjs --games=1000 --k=4 --salt=ci --consensus-games=1 --expect=06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d --expect-consensus=5f73d7a14d2d5b51ac317f4254c0df04fbca39dfab3e38cfbd0e4bb6b0591c33`
  Expected: 退出码 0，core 与 consensus digest 均匹配旧固定值。

### Task 4: 99B finality 合并守卫与 `ChainClient` N 玩家 + 共享区块验证纯函数（M1 出口）

**Files:**
- Modify: `src/chain/consensus-finality.js`（`:23-42`、`:60`、`:110-133`、`_enterDone` 字段一致性比较处）、`src/chain/client.js`（全文件泛化并导出 `applyVerifiedBlockToState`）
- Test: `tests/chain-n-player-finality.test.mjs`、`tests/chain-n-player-client.test.mjs`

**Interfaces:**
- Consumes: Task 2 的 `sameEndBlockFields`/`decodeEndBlock`/`encodeEndBlock`/`verifyEndBlock`/`computeCommitRoot`/`computeRevealRoot`；Task 3 的 `MinerNode.playerCount`。
- Produces:
  - `MinerNode` `endBlockBase`（当 `this.engine.outcomeCommit === true` 时）含 `outcomeCommit: true` 与 `winnerSeat`；`_startEndBlock` 在 `result===0` 时取 `ws = this.engine.winnerSeatOf(this.coreState, result)`，若 `ws` 不在 `0..7` 抛 `'missing winner seat at finality'` 不签名，`result !== 0` 时 `winnerSeat = 255`；非 `outcomeCommit` 时 `fields` 对象不添加这两个键（`Object.keys` 与旧一致）。`_onEndBlock` 在 `decodeEndBlock` 成功与基本版本/session 检查后加格式准入守卫：`if ((block.outcomeCommit === true) !== (this.engine.outcomeCommit === true)) { this.dropped.invalid += 1; return; }`。
  - 所有字段一致性比较改用 `sameEndBlockFields`：`:60-64` `sameFields = sameEndBlockFields(block, final)`、`:127-128` 改 `if (!sameEndBlockFields(block, base))`，`:120-123` `endBlockBase` 构造对象加 `...(block.outcomeCommit === true ? { outcomeCommit: true, winnerSeat: block.winnerSeat } : {})`；读 `_enterDone`（同文件下半部）若内部有与已有 `endBlockFinal` 字段比较也改用 `sameEndBlockFields`。
  - `ChainClient`（构造器 `engine = defaultEngine` 已有，内部设 `this.playerCount = genesis.players.length`）支持任意引擎 `engine.deserializeState`/`cloneState`/`stateRoot`（缺省回退 Duel 函数）；确认块 `block` 与 `this.blocks` 条目包含 `epoch, view, headerBytes, header, hash, payloads, commits, stateRoot, finished, winner, winnerSeat, resultCode, events, mgResults`（`commits`、`events`、`mgResults`、`winnerSeat` 为新增字段）。
  - `export function applyVerifiedBlockToState(stateObj, record, verifyFn, engine)`（从 `./client.js` 导出，纯 JS 无 `node:*`）：
    - `stateObj` 字段：`{ sessionId, k, minerIds, minerPubKeys, confirmedState, confirmedEpoch, confirmedTipHash, confirmedStateRoot, blocks, consecutiveMismatches, anomaly, auditTriggered, needsSync, mismatchThreshold, onAnomaly?, divergences }`（`ChainClient` 实例自身直接满足，传 `this` 即可）。
    - 逻辑（基于原 `client.js:66-157` 泛化）：解码 header（失败返回 `{ ok:false, error }`）；检查 `header.version === PROTOCOL_VERSION` 与 `sessionId`；`header.epoch <= confirmedEpoch` 返回 `{ ok:true, duplicate:true, epoch:confirmedEpoch }`；`header.epoch > confirmedEpoch + 1` 置 `stateObj.needsSync = true` 返回 `{ ok:false, gap:true, error }`；proposer 校验改为 `minerIds.includes(header.proposerId)` 且 `verifyFn(minerPubKeys[header.proposerId], headerBytes.slice(0, 150), header.sig)` 为 true（`verifyFn` 非空且 `minerPubKeys` 无该 key 时拒签失败，`view` 只作记录元信息存 `view: record.view || 0`，**不再用外部未签名 `record.view` 计算期望 proposer 拒绝合法 view 轮换块**）；检查 `prevStateRoot` 等于 `confirmedStateRoot`；取 `const playerCount = stateObj.playerCount;`（`stateObj.playerCount` 为必填字段：整数 `1..8`，非此范围直接返回 `{ ok:false, error:'invalid playerCount' }`；`ChainClient` 构造器已设 `this.playerCount = genesis.players.length`，服务端 `ChainBank` 构造 `stateObj` 时显式传 `playerCount: R`）。按该 `playerCount` 组装 `payloads`/`commits` 并核对 `computeCommitRoot(sessionId, epoch, commits, playerCount)` 与 `computeRevealRoot(payloads, playerCount)`；调 `engine.execute(engine.cloneState ? engine.cloneState(confirmedState) : cloneDuelState(confirmedState), { epoch, k, playerPayloads: payloads })` 比对 `exec.stateRoot` 与 `header.newStateRoot`；失败时调用内部 mismatch 记录（`consecutiveMismatches` 加 1、push `{ epoch, reason, consecutive, ... }` 到 `divergences`、达到 `mismatchThreshold` 置 `anomaly`/`auditTriggered` 并调 `onAnomaly`，返回 `{ ok:false, mismatch:true, reason, anomaly }`）；成功更新 `confirmedState = exec.state`、`confirmedEpoch = header.epoch`、`confirmedTipHash = headerHash(headerBytes).slice()`、`confirmedStateRoot = header.newStateRoot.slice()`、`consecutiveMismatches = 0`、prediction 重置（`stateObj.predictedState` 存在时克隆新 `confirmedState`、`stateObj.predictedDirty = false`）、`needsSync = false` 并构造 block push 到 `stateObj.blocks`，返回 `{ ok: true, block, finished: !!exec.finished, winner: exec.winner, winnerSeat: (typeof exec.winnerSeat === 'number' ? exec.winnerSeat : 255), resultCode: exec.resultCode }`（失败 mismatch 路径返回 `{ ok: false, mismatch: true, reason, anomaly: !!stateObj.anomaly }`，不改 `confirmedState`/`confirmedEpoch`/`confirmedStateRoot`/`blocks`）。
    - `ChainClient.applyConfirmedBlock(record)` 改为一行委托 `return applyVerifiedBlockToState(this, record, this.verify, this.engine);`（`this.verify` 为空时 `applyVerifiedBlockToState` 兼容 `!verifyFn` 跳过验签，与原 `:84` `!this.verify || ...` 行为一致）。`ChainClient` 的 `predict`/`rollbackToLastConfirmed`/`getRenderState` 内部 `cloneDuelState`/`duelStateRoot` 换引擎回退辅助（`applyDuelFrame` 在 `engine.applyFrame` 存在时不混用签名——`predict` 若调 `applyFrame` 只在引擎为默认时调原 `applyDuelFrame`，否则返回 `{ applied:false, state }` 由外层 `PartyWorkerHost` 负责预测，保持简单安全）。

- [ ] **Step 1: 写失败测试**
  `tests/chain-n-player-finality.test.mjs`：
  - `outcomeCommit` mock 引擎（`cloneState`/`deserializeState`/`stateRoot` 提供，`execute` 在 epoch ≥1 后返回 `finished:true, resultCode:0, state` 使 `winnerSeatOf` 返回座位 `3`，另测 `resultCode:2` 返回 `winnerSeat:255`）：4 矿工跑出 quorum EndBlock，断言 `decodeEndBlock(node.endBlockFinal)` 得 `outcomeCommit === true`、`winnerSeat === 3`（平局为 255）、`preimage.length === 99`、≥3 有效签名；模拟一个节点通过 SYNC 路径执行到末块触发 `_startEndBlock`（直接灌入已验证块到 `chain` 更新 `coreState` 后调 `_startEndBlock` 或走 sync 消息）产出的 `preimage` 与实时节点逐字节相等。
  - 构造 `winnerSeat: 2` 和 `winnerSeat: 3` 两个各自带不同矿工合法签名的 partial 99B EndBlock 交给 `endBlockBase` 已是 `winnerSeat: 2` 的节点 `_onEndBlock`：第二份被拒合并（`endBlockSigs` 不混入其签名、`divergences` 记录 `endblock_fields_mismatch`）。
  - `outcomeCommit: true` 节点收到 95B EndBlock（或反之）直接计入 `dropped.invalid` 且不合并签名；`result: 0` 但 `winnerSeatOf` 返回 255 时 `_startEndBlock` 抛错且不发送签名 EndBlock。
  `tests/chain-n-player-client.test.mjs`：
  - 用 N 玩家 mock engine（`playerCount = 5`，含 `cloneState`/`stateRoot`/`deserializeState`，`execute` 返回 `mgResults`/`events`/`winnerSeat`）：构造有效签名区块头链喂给 `ChainClient`，`applyConfirmedBlock` 接受 `epoch 0..3` 并推进 `confirmedState`，`payloads` 按 5 处理，`block.commits` 长度 5、`block.mgResults`/`events` 存在；`record.view = 2` 且 `proposerId` 是某委员会成员的合法签名 header 被接受（`ok:true`）。
  - 共享纯函数直测：普通 `stateObj`（显式传 `playerCount: 5`）传给 `applyVerifiedBlockToState` 与 `ChainClient` 实例结果 deepStrictEqual（关键字段）；篡改签名或 `prevStateRoot` 被拒且 `confirmedState` 不变，`consecutiveMismatches` 达阈值触发 `onAnomaly`。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-n-player-finality.test.mjs tests/chain-n-player-client.test.mjs`
  Expected: FAIL（99B 未生成/`sameFields` 未含 `winnerSeat`/`ChainClient` 仍硬编码 2 槽）。
- [ ] **Step 3: 实现 finality 与 `client.js` 改动**
  按 Interfaces 实现（注意 `stateObj.sessionId` 在 `ChainClient` 是 `Uint8Array`，外部 `stateObj` 也传 `Uint8Array` 的 16B sessionId；`applyVerifiedBlockToState` 内部不修改 `record`，返回新状态推进原 `stateObj` 各字段与 `ChainClient` 原实现完全对齐）。
- [ ] **Step 4: 运行新测与 M1 相关回归**
  Run: `node --test tests/chain-n-player-finality.test.mjs tests/chain-n-player-client.test.mjs tests/chain-client.test.mjs tests/chain-party-protocol.test.mjs`
  Expected: PASS（若旧 `chain-client.test.mjs` 有用外部 `view` 伪造非轮换 proposer 期望被拒的用例，把该用例改为用错误状态根/坏签名验证拒绝路径，合法 view 轮换签名块按新规则应被接受，并在最终汇报中说明这一条有意修正的安全语义）。
- [ ] **Step 5: M1 出口全量门禁与 `docs:check` 计数同步（不 commit）**
  - 运行 `npm test` 生成新鲜 `.test-summary.json` 确认 0 失败，按 Global Constraints 模板同步白名单数（当前实际 `33`）与全部测试计数到 README、`docs/lockstep-chain.md`、`docs/evm-l2-settlement.md`。
  - Run: `npm test && npm run test:chain && npm run lint && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm run docs:check && node scripts/chain-determinism.mjs --games=1000 --k=4 --salt=ci --consensus-games=1 --expect=06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d --expect-consensus=5f73d7a14d2d5b51ac317f4254c0df04fbca39dfab3e38cfbd0e4bb6b0591c33 && node scripts/chain-browser-determinism.mjs --games=1000 --k=4 --salt=ci --expect=06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d`
  Expected: 全部退出码 0，`docs:check` OK，两个 Duel digest 匹配；`git status --short` 只有预期 M1 文件与文档修改（无 commit）。

---


## Milestone M2：确定性内核（小游戏纯状态化 + `PartyEngine`）与 1000 局跨运行时摘要

> M2 出口（Task 10 末尾）必须达到：9 个小游戏 `createSim` 薄包装旧测通过、`PartyEngine` 单测全绿、Party 1000 局 digest 在 Node（连跑两次）与无头 Chrome 完全相同并固化为常量、`BROWSER_CHAIN_FILES` 含 `verify-cache`/`party-payload`/`party-engine`（共 35 项）、`npm test`/`lint`/typecheck/`docs:check` 全绿、旧 Duel digest 不变。

### Task 5: 小游戏纯状态化第一批（`common.js` + 5 个模拟器）

**Files:**
- Modify: `src/shared/minigames/common.js`、`src/shared/minigames/mash-race.js`、`src/shared/minigames/tug-war.js`、`src/shared/minigames/meteor-dodge.js`、`src/shared/minigames/coin-grab.js`、`src/shared/minigames/whack-mole.js`
- Test: `tests/party-minigame-state.test.mjs`（新建，本任务先测这 5 个，Task 6 扩充为 9 个）

**Interfaces:**
- Consumes: `RNG`（`../rng.js`，内部 `rng.s` 精确读写不 `>>>0`）、`common.js` 的 `WORLD`/`clamp`/`normalizeInput`/`edge`/`dirFromInput`/`survivalRanking`。
- Produces: 上述 5 个模拟器模块各自新增同名导出（`meta` 与 `createSim` 签名保持不变）：
  - `createState({ players, seed })` → 纯 JSON `state`（含 `rngS` 精确初值与全部原闭包变量）
  - `stepState(state, dt, inputs = {})` → `state`（原地修改并返回）
  - `isFinished(state)` → `boolean`
  - `getRanking(state)` → `string[]`
  - `getSnapshot(state)` → 普通对象（与旧 `sim.snapshot()` 结构一致）
  且 `createSim({ players, seed })` 内部改为持有 `const state = createState(...)` 并委托这 5 个函数（返回 `{ id, durationMs, world, step, finished, ranking, snapshot }`）。
  `common.js` `dist` 改为 `Math.sqrt(dx * dx + dy * dy)`（`dx = ax - bx, dy = ay - by`）。

- [ ] **Step 1: 写失败测试**
  在 `tests/party-minigame-state.test.mjs` 定义本批 5 个纯模块映射 `P1`（直接 import 各模块的 5 个纯函数与 `createSim`），写参数化测试：
  - 每个游戏 `players` 用 `[{id:'a',isBot:false},{id:'b',isBot:false},{id:'c',isBot:true},{id:'d',isBot:true}]`（另测 2 人与 8 人各一轮），固定 `seed = 12345`，对第 `f = 0..ceil(durationMs/1000*60)` 帧用确定性伪随机 `inputs`（按 `(f*7+pidIdx*13) % 7` 生成各键布尔，仅非 bot 玩家给键）驱动：
    - **薄包装 `createSim` 与纯函数路径逐帧等价**：`sim.step(1/60, inputs)` 与 `stepState(st, 1/60, inputs)` 后每一步 `sim.snapshot()` deepStrictEqual `getSnapshot(st)`、`sim.finished() === isFinished(st)`，结束时 `sim.ranking()` deepStrictEqual `getRanking(st)`。
    - **断点 JSON 深拷贝恢复一致**：分别在 `f = 0`、总帧数 `1/3`、`2/3` 处把 `st` 替换为 `JSON.parse(JSON.stringify(st))`（并断言 `JSON.stringify(getSnapshot(parsed))` 与断点处 `JSON.stringify(getSnapshot(st))` 一致证明无非 JSON 字段丢失）继续执行，最终 `getRanking` 与最终 `getSnapshot` 的 `JSON.stringify` 与不间断纯函数执行逐字节相等（抓内部 bot `rngS` 漏存）。
    - `getRanking(st)` 恒为全部玩家 `id` 的无重复排列。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/party-minigame-state.test.mjs`
  Expected: FAIL（`createState` 等导出不存在）。
- [ ] **Step 3: 实现纯状态化与 `dist` 替换**
  - 逐文件把原 `createSim` 闭包变量全部搬入 `createState` 返回对象（每个可变变量一一对应字段名；内部 `new RNG(...)` 的实例状态用 `state.rngS` 保存：`createState` 时 `const r = new RNG(seed ^ CONST); ...初始化用到 r 的字段初值...; state.rngS = r.s`，`stepState` 开头 `const rng = new RNG(1); rng.s = state.rngS;` 步进中调 `rng.next()`/`rng.int()`，函数末尾（包括所有 return 分支前）`state.rngS = rng.s;`）；玩家列表放 `state` 内（如 `state.list` 或 `state.players`），`t`/`finished`/`finishOrder` 等全部入 `state`。`createSim` 按 Spec §3.3 薄包装模板改写（`world: WORLD` 字段保留原导出值）。
  - 注意源码注释中**不要写** `Math.hypot`、`Math.sin` 等字面标识符（后续静态扫描包含注释文本）。
- [ ] **Step 4: 运行确认通过 + 旧 minigames 测试**
  Run: `node --test tests/party-minigame-state.test.mjs tests/minigames.test.mjs`
  Expected: PASS（旧 `tests/minigames.test.mjs` 未修改通过）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/shared/minigames tests/party-minigame-state.test.mjs`
  Expected: 仅上述 6 个源文件与新测试文件。

### Task 6: 小游戏纯状态化第二批（`sumo-push`、`bomb-pass`、`rps-arena`、`speed-tetris`）与禁用函数扫描

**Files:**
- Modify: `src/shared/minigames/sumo-push.js`、`src/shared/minigames/bomb-pass.js`、`src/shared/minigames/rps-arena.js`、`src/shared/minigames/speed-tetris.js`
- Modify: `tests/party-minigame-state.test.mjs`

**Interfaces:**
- Consumes: Task 5 的纯函数接口约定与 `common.js`。
- Produces: 其余 4 个模块同样导出 `createState/stepState/isFinished/getRanking/getSnapshot` 并把 `createSim` 改为薄包装。`sumo-push` 初始站位使用固定公式（Spec §3.3）：`SPAWN_DIRS = [[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1],[0,-1],[1,-1]]` → `SPAWN_UNITS`（`dx/len, dy/len`，`len = Math.sqrt(dx*dx+dy*dy)`），槽位 `slot = Math.floor((i * 8) / n)`，`x = CX + ux*R0*0.62, y = CY + uy*R0*0.62`。`bomb-pass.js:66` 距离改 `Math.sqrt(dx * dx + dy * dy) || 1`。

- [ ] **Step 1: 扩展失败测试**
  把 `tests/party-minigame-state.test.mjs` 的映射扩到全部 9 个模拟器，原参数化测试自动覆盖全部 9 个；并新增：
  - `rps-arena` 中间锁定帧做 JSON 深拷贝恢复后排名与快照不变；`speed-tetris` 棋盘二维字符串数组 JSON 往返后 `JSON.stringify(getSnapshot)` 不变。
  - **禁用非确定性/近似函数源码静态扫描测试**：读取 `src/shared/minigames/*.js` 全部 `.js` 文件文本（本任务扫 minigames 目录，Task 9 再把 `src/chain/party-engine.js` 与 `src/chain/party-payload.js` 加进扫描列表），断言不匹配 `/Math\.(hypot|sin|cos|tan|atan2?|asin|acos|exp|log|pow)\b|Math\.random\b|Date\.now\b|performance\.now\b/`。
  - `sumo-push` 在 `n = 2, 3, 5, 8` 各跑一次前 60 帧不抛错且初始 `list` 坐标两两不重叠（`Math.floor(i*8/n)` 槽位唯一）。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/party-minigame-state.test.mjs`
  Expected: FAIL（4 个新模块缺纯函数导出或命中禁用函数扫描）。
- [ ] **Step 3: 实现第二批纯状态化与数学替换**
  按 Task 5 同一方法把 4 个模拟器闭包状态全部搬入 `state`（`speed-tetris` 的 `p.plan` 若是纯数据直接入 `state`，若含函数引用改成纯数据字段或帧内局部重算；二维 board 保持普通数组数组）；按精确公式改 `sumo-push` 初始站位与 `bomb-pass` 距离；`createSim` 全部薄包装。
- [ ] **Step 4: 运行确认通过 + 旧测试**
  Run: `node --test tests/party-minigame-state.test.mjs tests/minigames.test.mjs`
  Expected: 9 个游戏全部 PASS，旧 `minigames.test.mjs` 通过（若个别断言写死旧 `sumo-push` 三角函数初始 x/y 精确值：同步更新该初始坐标断言为新 `SPAWN_UNITS` 公式计算值，其余断言不改）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/shared/minigames tests/`
  Expected: 仅本任务 4 源文件与两个测试文件变更。

### Task 7: `PURE_SIMS` 映射与纯棋盘 `bot-policy.js`

**Files:**
- Modify: `src/shared/minigames/index.js`（增加 `PURE_SIMS` 导出，`MINIGAMES`/`MINIGAME_IDS`/`createMinigame` 原样保留）
- Create: `src/shared/bot-policy.js`
- Test: `tests/bot-policy.test.mjs`

**Interfaces:**
- Consumes: 9 个模拟器纯函数导出、`ITEMS`/`ITEM_ORDER`（`./items.js`）。
- Produces:
  - `index.js` 导出 `export const PURE_SIMS = { ... }`（键为全部 `MINIGAME_IDS`，每项为只含 `{ createState, stepState, isFinished, getRanking, getSnapshot }` 5 个函数的对象）。
  - `src/shared/bot-policy.js` 导出：
    - `export const BOT_OP = Object.freeze({ ROLL: 1, USE_ITEM: 2, SHOP_BUY: 3 });`
    - `export function chooseBoardBotOps(coreState, rng)` → `Array<{ op: number, argA: number, argB: number }>`（长度 `0..4`；只读 `coreState`，随机只通过传入 `rng` 消费）。规则（对应 `online-session.js:292-313` 启发式）：
      - `coreState.phase !== 'playing'` 或当前玩家为空返回 `[]`（当前玩家取 `coreState.players[coreState.currentSeat]`）。
      - `turn.phase === 'shop'`：若 `rng.next() < 0.75` 且 `cur.items.length < 3`，筛 `ITEM_ORDER` 下标中 `ITEMS[id].cost <= cur.coins` 的可负担下标数组，非空则 `rng.int(0, affordable.length - 1)` 选一个 push `{ op: 3, argA: itemIdx, argB: 0 }`；末尾 push `{ op: 3, argA: 255, argB: 0 }`。
      - `turn.phase === 'roll'`：若 `!turn.itemUsed && cur.items.length > 0` 且 `rng.next() < 0.55`，从手牌 `cur.items[rng.int(0, cur.items.length - 1)]` 选 `itemId`，`argA = ITEM_ORDER.indexOf(itemId)`；若 `argA >= 0` 且 `ITEMS[itemId].target === 'other'`，收集除当前座位外座位下标 `others`，非空时选 `argB = others[rng.int(0, others.length - 1)]` 并 push `{ op: 2, argA, argB }`（`others` 为空则不 push）；非 `'other'` 道具 push `{ op: 2, argA, argB: 0 }`；随后 push `{ op: 1, argA: 0, argB: 0 }`。
      - 其余相位返回 `[]`。

- [ ] **Step 1: 写失败测试**
  `tests/bot-policy.test.mjs`：
  - `PURE_SIMS` 键集合与 `MINIGAME_IDS` 完全一致，每个值有全部 5 个函数且不含 `createSim`。
  - 构造纯 JSON `coreState`（`phase:'playing'`, `currentSeat:0`, `turn:{ phase:'shop'|'roll', itemUsed:false }`, `players:[{id:'p0',isBot:false,coins:50,items:['rocketDice']}, {id:'b1',isBot:true,...}]`）搭配 stub `rng`（`next()` 依次返回给定序列，`int(min,max)` 返回 `min`）：断言 `shop` 在 `next < 0.75` 时产出 `[{op:3, argA:期望itemIdx, argB:0}, {op:3, argA:255, argB:0}]`，`next >= 0.75` 时仅关店项；`roll` 在 `<0.55` 时产出 `[USE_ITEM, ROLL]`，否则 `[ROLL]`；`target:'other'` 道具的 `argB` 是他人座位下标（`!== 0` 当 `curSeat = 0`）。
  - 相同 `coreState` 与 `new RNG(777)` 两次调用返回 deepStrictEqual ops 且长度 `<= 4`；返回项键集合严格为 `['argA','argB','op']` 排序后集合且全为整数；`argA` 在 `0..11` 或（仅 SHOP_BUY 时）`255`；`bot-policy.js` 源码不含 `Math.random`/`Date.now` 且不 import `src/chain/` 或 `node:`。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/bot-policy.test.mjs`
  Expected: FAIL（模块/`PURE_SIMS` 不存在）。
- [ ] **Step 3: 实现 `PURE_SIMS` 与 `chooseBoardBotOps`**
  `index.js` 从各模拟器模块 import 5 个纯函数组成对象映射；`bot-policy.js` 按上述精确分支实现并写完整 JSDoc（`coreState` 用通用对象结构 JSDoc，`rng` 标 `{ next(): number, int(min: number, max: number): number }`）保证 TS 5.9.3 typecheck 通过。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test tests/bot-policy.test.mjs tests/party-minigame-state.test.mjs tests/minigames.test.mjs`
  Expected: PASS。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm run lint`
  Expected: 退出码 0。

### Task 8: `GameCore.startGame({ gameId })` 与链负载编码 `party-payload.js`

**Files:**
- Modify: `src/shared/game-core.js`（仅 `startGame` `:107-110`）
- Create: `src/chain/party-payload.js`
- Modify: `src/shared/browser-chain-files.js`（追加 `'party-payload.js'`）
- Test: `tests/chain-party-payload.test.mjs`、`tests/game-core-start-options.test.mjs`

**Interfaces:**
- Consumes: `ITEM_ORDER`（`../shared/items.js`）；不依赖 `node:*`。
- Produces:
  - `GameCore.startGame(options = {})`：`options && typeof options.gameId === 'string' && options.gameId.length > 0` 时 `this.state.gameId = options.gameId`，否则调原 `makeGameId()`；无参调用行为与升级前一致。
  - `src/chain/party-payload.js` 导出：
    - `PARTY_OP = Object.freeze({ PASS: 0, ROLL: 1, USE_ITEM: 2, SHOP_BUY: 3, SELF_HOST: 4 })`
    - `PARTY_MAX_OPS = 4`、`SHOP_CLOSE_ARG = 255`
    - `MG_MASK = Object.freeze({ LEFT: 1, RIGHT: 2, UP: 4, DOWN: 8, ACTION: 16 })`
    - `encodePartyBoardPayload(ops)` → `Uint8Array`（校验 `Array.isArray(ops)` 且长度 `0..4` 且每项符合 Spec §4.3 字段/零填充约束，非法抛 `RangeError`）
    - `decodePartyBoardPayload(bytes)` → `{ ok: true, ops: [{ op, argA, argB }], empty: boolean } | null`
    - `encodePartyMgPayload(masks, k)` → `Uint8Array`（`masks` 数组长度 `=== k` 且每项整数 `0..31`，`k` 整数 `1..64`，否则抛 `RangeError`）
    - `decodePartyMgPayload(bytes, k)` → `{ ok: true, masks: number[], empty: boolean } | null`
    - `partyMaskToInput(mask)` → `{ left: boolean, right: boolean, up: boolean, down: boolean, action: boolean }`（位运算 `!!(mask & 1)` 等）。

- [ ] **Step 1: 写失败测试**
  - `tests/game-core-start-options.test.mjs`：显式 `gameId: 'gtest123'` 时 `core.state.gameId === 'gtest123'`；无参 `startGame()` 的 `gameId` 为非空字符串且匹配 `/^g[a-z0-9]+$/`。
  - `tests/chain-party-payload.test.mjs`（按 Spec §4.3–4.4 全部规则）：
    - 棋盘 5 种 op 合法组合往返 deepStrictEqual；`ops: []` 编码恰好为 `Uint8Array.of(0)`（长度 1 非空）。
    - `encodePartyBoardPayload` 对 `count=5`、`USE_ITEM` `argA=12`、`SHOP_BUY` `argA=13`（`12..254` 均非法）、`ROLL` 带非零 `argA` 抛 `RangeError`。
    - `decodePartyBoardPayload` 对非空坏长度（如 `[1]`）、尾部多 1 字节、`op=5`、`USE_ITEM` `argA=12`、`PASS` 非零 `argA` 返回 `null`；`new Uint8Array(0)` 返回 `{ ok:true, empty:true, ops:[] }`。
    - 小游戏 `k=24` 全 0 编码长度 25 且首字节 24；`bytes[0] !== k`、长度 `!== k+1`、`mask = 32` 均返回 `null`；`encodePartyMgPayload([32], 1)` 抛 `RangeError`；`partyMaskToInput(31)` 全 true、`partyMaskToInput(0)` 全 false。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-payload.test.mjs tests/game-core-start-options.test.mjs`
  Expected: FAIL（`party-payload.js` 不存在，`startGame` 忽略参数）。
- [ ] **Step 3: 实现编码器与 `startGame` 参数**
  用 `Uint8Array` 直接索引读写（棋盘 ≤ 13 字节、小游戏 `1+k` ≤ 65 字节），严格按 §4.3/4.4 校验字段；写 JSDoc typedef `PartyBoardOp` 供后续任务复用类型。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test tests/chain-party-payload.test.mjs tests/game-core-start-options.test.mjs tests/minigames.test.mjs tests/board.test.mjs`
  Expected: PASS。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/chain/party-payload.js src/shared/game-core.js src/shared/browser-chain-files.js tests/chain-party-payload.test.mjs tests/game-core-start-options.test.mjs`
  Expected: 仅列出的预期文件。

### Task 9: `PartyEngine` 纯状态执行器 `src/chain/party-engine.js`

**Files:**
- Create: `src/chain/party-engine.js`
- Modify: `src/shared/browser-chain-files.js`（追加 `'party-engine.js'`）
- Test: `tests/chain-party-engine.test.mjs`

**Interfaces:**
- Consumes: `./bytes.js`（`utf8`）、`./blake3.js`（`blake3`）、`./state.js`（`canonicalJson`——`protocol.js` 已从 `./state.js` 导入该同名函数，直接确认使用）、`./protocol.js`（`END_RESULT`）、`../shared/game-core.js`（`GameCore`、`GameError`）、`../shared/rng.js`（`RNG`）、`../shared/items.js`（`ITEM_ORDER`、`ITEMS`）、`../shared/constants.js`（`PHASE`、`TURN_PHASE`）、`../shared/minigames/index.js`（`MINIGAMES`、`PURE_SIMS`）、`../shared/bot-policy.js`（`chooseBoardBotOps`）、`./party-payload.js`。
- Produces:
  - 常量：`PARTY_RULES_HASH_BYTES`（`blake3(utf8('pummel-chain.rules.party.v1'))`，32B `Uint8Array`）、`PARTY_RULES_HASH_HEX`（64hex）、`PARTY_DT = 1 / 60`、`DRAW_WINNER_SEAT = 255`、`PARTY_DEFAULTS = Object.freeze({ maxEpochs: 2400, botDelayFrames: 12, turnTimeoutFrames: 360, stakePerPlayer: 50, feeCreate: 10, rewardPerEpoch: 2, k: 24 })`。
  - `createInitialPartyState({ seed32, sessionIdHex, roster, rules = {} })` → `PartyState`（`N = roster.length ∈ 2..8`、`R = roster.filter(r => !r.isBot).length ∈ 1..N`、前 R 项非 bot 后 N-R 项 bot、各 `id` 唯一非空；`settings = rules.settings || {}`、`seed = nonzeroU32(seed32)`；`core.startGame({ gameId: 'g' + sessionIdHex })`；`seatMap` canonical；`rngS = core.rng.s` 精确值；`maxEpochs = rules.maxEpochs ?? 2400`（正整数校验）、`botDelayFrames = rules.botDelayFrames ?? 12`、`turnTimeoutFrames = rules.turnTimeoutFrames ?? 360`）。
  - `validatePartyState(ps)` → `true`（非法抛 `Error`）；`serializePartyState(ps)` → `Uint8Array`（递归 `-0`→`0`、非有限 number 抛错后 `utf8(canonicalJson(clean))`）；`deserializePartyState(bytes)` → `PartyState`（解析后 `validatePartyState`）；`partyStateRoot(ps)` → `Uint8Array(32)`。
  - `winnerSeatOfParty(ps, resultCode)` → 座位整数或 `255`。
  - `createPartyEngine({ sessionId })`（`sessionId` 16B `Uint8Array` 或 32hex 字符串）→ 引擎对象：
    - 属性：`outcomeCommit: true`、`rulesHash: PARTY_RULES_HASH_BYTES.slice()`。
    - `execute(basePs, { epoch, k, playerPayloads })` → `{ state, stateRoot, finished, resultCode, winner, winnerSeat, results: [], inputErrors, executedFrames, events, mgResults }`（严格按 Spec §5.3 全流程；`inputErrors` 长度恒等于状态真人座位数 `R`；`mgResults` 每项 `{ id, title, icon, ranking, rewards, finished, winnerId }`）。
    - `stateRoot(ps)`、`cloneState(ps)`（`structuredClone`）、`serializeState(ps)`、`deserializeState(bytes)`、`winnerSeatOf(ps, resultCode)`。
    - `applyFrame(ps, masksByPid = {})` → `{ applied: boolean, state: nextPs }`（专供客户端小游戏本地 1 帧视觉预测：克隆后若 `next.core.phase === 'playing' && next.core.turn.phase === 'minigame'` 且 `next.mgSim` 非空，用 `PURE_SIMS[next.mgSim.id]` 对非 bot 座位按 `masksByPid` 步进 1 帧 `PARTY_DT` 更新 `next.mgSim.state`，返回 `{ applied: true, state: next }`；**不调 `finishMinigame`、不改 `logicFrame`/棋盘**；非小游戏相位或 `mgSim` 为 null 返回 `{ applied: false, state: clone }`）。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-party-engine.test.mjs` 写（构造 roster 辅助 `makeRoster(N, R)` 生成前 R 个人类 `id = 'p'+s`、后 `N-R` 个 bot `id = 'bot:'+s`）：
  - **初始化与序列化**：`R=1 (N=2), R=4 (N=8), R=8 (N=8)` 初始状态过 `validatePartyState`，序列化反序列化后 `partyStateRoot` 一致；含 `-0` 值的对象经 `serializePartyState` 与 `0` 根相同；`NaN`/`Infinity` 序列化抛错。
  - **`pid` 隔离与 `SELF_HOST` 安全**：
    - `currentSeat = 0`（座位 0 属 `pid=0`）时：`pid=1` 的 payload 提交 `ROLL` 而 `pid=0` 提交 `Uint8Array.of(0)`（空 ops PASS 非动作）→ 在 `turnTimeoutFrames`（360）帧以内座位 0 未被 `pid=1` 驱动掷骰（用 `events` 无 `roll` 事件或 `turnFrames` 推进断言座位 0 未行动）；`pid=0` 提交 `ROLL` 则触发座位 0 的 `roll`。
    - `pid=2`（座位 2）提交 `SELF_HOST` 而座位 2 非当前回合：`execute` 后 `core.players[2].isBot === true`，`seatMap` 不变，其余玩家 `isBot` 不变；随后轮到座位 2 时按 bot 分支由 `bot-policy` 自动行动。
  - **epoch 起始模式一次解码**：起始棋盘模式 epoch 中若中途 `roll` 进入 `minigame`（可构造 `pendingMinigame` 或直接把棋盘状态调到末座位触发回合末小游戏），后续帧人类 mask 按 0 处理；起始 `minigame` 模式 epoch 传入非零 mask（如 16）与全 0 mask 两组 `execute` 后 `stateRoot` 不同且 `inputErrors` 全 `null`；非空畸形 payload 时对应槽 `inputErrors[pid]` 为 `'malformed_board_payload'`/`'malformed_mg_payload'` 而 `0` 长度槽 `inputErrors[pid] === null`。
  - **候选连招与 `GameError` 跳过**：手牌含 `rocketDice`（或背包任一 `target:'self'` 道具）且 `roll` 相位，`ops = [USE_ITEM, ROLL]` 执行后道具被使用且随后掷骰推进；`ops = [USE_ITEM(背包没有的另一件道具 itemIdx), USE_ITEM(背包有的), ROLL]` 第一个因 `GameError` 跳过、后续成功，`results` 为 `[]` 且无 `inputErrors`。
  - **超时托管与 bot 延迟**：真人座位连续空 payload 跑满 `maxEpochs`（测试传 `rules.maxEpochs = 30`）不会死锁且产生 `turnTimeoutFrames` 代打（或终局平局），断言 `executedFrames === ps.logicFrame - initPs.logicFrame`；`botDelayFrames = 12` 时 bot 当前座位在前 12 帧（`turnFrames` 0..11）不动、第 13 帧（`f = 12` 时 `turnFrames` 为 12）执行 bot 动作。
  - **终局 `winnerSeat` 与 `maxEpochs` 平局**：构造小游戏即将结束且某人奖杯达标的状态验证 `finished: true, resultCode: 0, winnerSeat` 等于 `winnerId` 在 `players` 中的下标（测非 0 座位冠军）；`maxEpochs: 3` 跑到 `epoch = 2` 返回 `finished: true, resultCode: 2, winnerSeat: 255, winner: null`、`state.core.phase === 'finished'`。
  - **`mgResults` 精确结构**：完成一场小游戏后 `exec.mgResults[0]` 的 `rewards` 非空数组、`ranking` 为全玩家排列、`title`/`icon` 与 `MINIGAMES[id]` 一致。
  - **入参不可变与确定性**：深递归 `Object.freeze(basePs)` 后 `execute` 不抛错且返回新 `state`；同输入跑 20 次 `stateRoot` 相同；绑定不同 `sessionId` 的两个 `PartyEngine` 在同一 `PartyState` 下 bot/小游戏 seed 派生不同结果（或至少引擎各自使用各自 `sessionId`——通过含随机小游戏种子派生路径构造状态使两者结果可区分）。
  - `applyFrame`：在 `minigame` 相位返回 `applied: true` 且 `logicFrame` 与 `core.coins` 不变；棋盘相位返回 `applied: false` 且状态与输入一致。

- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-engine.test.mjs`
  Expected: FAIL（`party-engine.js` 不存在）。
- [ ] **Step 3: 实现 `PartyEngine`**
  按 Spec §5.1–§5.3 与上述 `applyFrame` 契约实现：
  - 内部纯辅助：`u32le(bytes, off)`（`(bytes[off] + bytes[off+1]*256 + bytes[off+2]*65536 + bytes[off+3]*16777216) >>> 0`）、`u32leBytes(n)`（4B 小端 `Uint8Array`）、`botSeed32(sessionId16, logicFrame, seat)`（`blake3(concatBytes(utf8('pummel.bot.v1'), sessionId16, u32leBytes(logicFrame), Uint8Array.of(seat)))` 前 4 字节 LE，0 则置 1）、`mgSeed(sessionId16, mgIndex)`（`blake3(concatBytes(utf8('pummel.party.mgseed.v1'), sessionId16, u32leBytes(mgIndex)))` 前 4 字节 LE，0 则置 1）——确认 `bytes.js` 是否导出 `concatBytes`（`keys-pure.js`/`protocol.js` 均 import 过 `concatBytes` from `./bytes.js`，直接使用）。
  - `withGameCore(ps, fn)` 按 Spec §3.2 创建临时 `GameCore`、注入 `state`/`rng.s`/`mgQueue`/`events`、执行 `fn(core)`、取回 `ps.core = core.state`、`ps.rngS = core.rng.s`、`ps.mgQueue = structuredClone(core.mgQueue)` 并收集 `core.drainEvents()`。
  - `execute` 帧循环按 Spec §5.3 实现：`mgMode` 在循环前判定一次解码 `R` 个槽；帧首若 `ps.core.phase !== 'playing'` break；`stepPartyFrame` 顺序 = 惰性 `mgSim` 初始化（基于当前帧实时 `core.turn.phase === 'minigame'`）→ 分支 A 小游戏步进（完成时保存 `finishedMgId` 与 `meta` 后 `finishMinigame`、push `mgResults`、清 `mgSim`）或分支 B（a `SELF_HOST` 仅 `f === 0 && !mgMode` 处理并设局部 `resetTurnFrames = true`；b 人类候选仅 `f === 0 && !mgMode` 且当前座位非 bot；c bot（`turnFrames >= botDelayFrames`）与超时真人（`turnFrames >= turnTimeoutFrames`）策略每帧检查执行，bot 与超时都用同一 `new RNG(botSeed32(sessionId, ps.logicFrame, curSeat))` 调 `chooseBoardBotOps` 进 `runCandidates` + shop 未关兜底 `shopBuy(null)`）；帧末统一 `executedFrames += 1; ps.logicFrame += 1;`，`turnFrames` 若本帧 `resetTurnFrames` 或四元组 `(currentSeat, round, turn.phase, minigameIndex)` 变化则置 0 否则 `+1`；若 `ps.core.phase === 'finished'` break。循环后按 Spec §5.3 第 4 条计算 `finished/resultCode/winner/winnerSeat`（`resultCode` 非终局 epoch 返回 `END_RESULT.NORMAL` 但 `finished: false`，`MinerNode` 只在 `finished` 时结算），并保证非小游戏相位 `ps.mgSim = null`。`runCandidates` 每次尝试下一个候选前检查 `ps.core.phase === 'playing' && ps.core.currentSeat === fixedStartSeat`（否则 break），只捕获 `err instanceof GameError` 继续下一候选，其余异常 rethrow；`PASS` 直接停止遍历；`USE_ITEM` 检查 `ITEMS[itemId].target === 'other'` 时 `argB` 在 `0..N-1` 且目标 `id !== playerId` 否则跳过候选，`useItem` 第三参数传对应 `targetId`（非 other 传 `undefined`）。
- [ ] **Step 4: 运行确认通过 + 类型与 lint**
  Run: `node --test tests/chain-party-engine.test.mjs tests/chain-party-payload.test.mjs tests/party-minigame-state.test.mjs && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm run lint`
  Expected: PASS。将 `tests/party-minigame-state.test.mjs` 禁用函数源码扫描列表补上 `src/chain/party-engine.js` 与 `src/chain/party-payload.js` 后重跑通过。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `node --test tests/chain-party-engine.test.mjs tests/minigames.test.mjs tests/board.test.mjs`
  Expected: PASS；`git status --short` 仅本任务文件与扫描测试文件改动。

### Task 10: Party 1000 局确定性门禁（Node + Chrome）与 M2 出口（M2 收口）

**Files:**
- Create: `scripts/lib/party-determinism-harness.js`（纯 ESM `.js`，无 `node:` import，Node 与浏览器共用）
- Create: `scripts/party-determinism.mjs`（Node CLI）
- Create: `scripts/party-browser-determinism.mjs`（无头 Chrome CDP CLI，参考 `scripts/chain-browser-determinism.mjs` 的临时静态服务与 `launchChromeCdp` 模式）
- Modify: `package.json`（`scripts` 增加 `"chain:party-determinism": "node scripts/party-determinism.mjs"` 与 `"chain:party-determinism:browser": "node scripts/party-browser-determinism.mjs"`）
- Modify: `.github/workflows/ci.yml`（主 job 在现有 Duel Chrome determinism 步骤后增加 `Party determinism (Node)`（`run: node scripts/party-determinism.mjs`）与 `Party determinism (headless Chrome)`（`run: node scripts/party-browser-determinism.mjs`）两步；跨 OS matrix job 增加一步 `run: node scripts/party-determinism.mjs`）
- Modify: `README.md`、`docs/lockstep-chain.md`（记录 Party 1000 局门禁命令、digest 常量与玩法参数说明——不触碰 `stalePatterns`）

**Interfaces:**
- Consumes: `createInitialPartyState`/`partyStateRoot`/`createPartyEngine`（Task 9），`encodePartyBoardPayload`/`encodePartyMgPayload`（Task 8），`blake3`/`bytesToHex`/`hexToBytes`/`concatBytes`/`utf8`。
- Produces:
  - `scripts/lib/party-determinism-harness.js` 导出 `EXPECTED_PARTY_DIGEST`（字符串常量，初始先写 `null` 配合 `--print` 生成，Step 4 内替换为实测 64hex 常量）与 `runPartyDeterminism({ games = 1000 } = {})` → `{ digestHex, games, finishedCount, drawCount, totalEpochs }`（同步纯 JS 返回）。
  - `scripts/party-determinism.mjs` CLI：默认跑 `games = 1000` 并断言 `digestHex === EXPECTED_PARTY_DIGEST`（`--expect=<hex>` 可覆盖，`--games=N` 非 1000 时打印不断言常量）；支持 `--print` 只打印结果 JSON 不断言。
  - `scripts/party-browser-determinism.mjs`：临时 `http.createServer` 伺服仓库内 `/src/...` 与 `/scripts/lib/...` 请求（MIME `.js`/`.mjs` 为 `text/javascript`，用 `path.resolve(ROOT, '.' + pathname)` 并校验解析后路径在 `ROOT` 内防目录穿越），内嵌 HTML `<script type="module">` 从 `/scripts/lib/party-determinism-harness.js` import `runPartyDeterminism` 挂到 `window.__runPartyDeterminism`，用 `launchChromeCdp` 启动无头 Chrome 执行取回结果；默认断言 `digestHex === EXPECTED_PARTY_DIGEST`（支持 `--expect` 覆盖），超时默认 180s 并在 `finally` 清理 Chrome 与 server。

- [ ] **Step 1: 写失败测试（Node 确定性自洽测试）**
  在 `tests/chain-party-determinism.test.mjs` 写：
  - `runPartyDeterminism({ games: 20 })` 连跑两次返回对象 deepStrictEqual 且 `digestHex` 匹配 `^[0-9a-f]{64}$`；`games: 21` 的 `digestHex` 不同。
  - 1000 局 `runPartyDeterminism({ games: 1000 })`（超时设 `timeout: 120000`）断言 `finishedCount + drawCount === 1000` 且 `finishedCount > 0` 和 `drawCount > 0` 均成立（两类结局真实覆盖）。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-determinism.test.mjs`
  Expected: FAIL（harness 模块不存在）。
- [ ] **Step 3: 实现 harness 与两个 CLI 脚本**
  - `runPartyDeterminism` 实现：`for (let i = 0; i < games; i++)`：`N = 2 + (i % 7)`、`R = 1 + (i % N)`，`sessionIdHex` 为 `blake3(utf8('pummel-party-det-session:' + i))` hex 前 32 字符，`seed32 = blake3(utf8('pummel-party-det-seed:' + i))`；`roster` 前 `R` 真人 `{ seat: s, id: 'h' + (s+1), name: 'P' + (s+1), isBot: false }`、后 `N-R` bot `{ seat: s, id: 'bot:' + s, name: 'B' + s, isBot: true }`；`ps = createInitialPartyState({ seed32, sessionIdHex, roster, rules: { settings: { trophiesToWin: 1 + (i % 3), boardId: ['town','volcano','candy','space','pirate'][i % 5], minigameEveryRounds: 1 }, maxEpochs: 120 } })`；`engine = createPartyEngine({ sessionId: hexToBytes(sessionIdHex) })`；`let acc = blake3(utf8('pummel-party-det-chain:' + i))`；循环 `epoch = 0..119`：用确定性整数 hash（如 mulberry32 局部序列由 `i*1000003 + epoch` 播种或 `blake3` 派生 4B 整数）为每个 `pid` 生成 payload：判定 `mgMode = ps.core.phase === 'playing' && ps.core.turn.phase === 'minigame'`（与引擎完全一致），小游戏生成 `k=24` 个 `0..31` mask（部分槽偏好多发 action 加速结束，另留少量槽倾向 0 制造差异使部分局拖到 `maxEpochs` 平局），棋盘生成 0..2 个 op（当前座位 `pid` 以高概率给 `ROLL`、随机 `USE_ITEM`/`SHOP_BUY`/`SHOP_CLOSE`、约 1% 概率给 `SELF_HOST`）；偶发（如 `(i + epoch) % 211 === 0`）给某槽 0 长度 `Uint8Array(0)` 缺失、偶发给非 0 畸形字节；调 `exec = engine.execute(ps, { epoch, k: 24, playerPayloads })`，更新 `ps = exec.state`，`acc = blake3(concatBytes(acc, exec.stateRoot))`，`totalEpochs += exec.executedFrames`（或累计 epoch 数单独计——返回字段 `totalEpochs` 累计实际执行的 epoch 个数即可），若 `exec.finished` 按 `exec.resultCode === 2 ? drawCount++ : finishedCount++` 并 break；每局把 `acc` push 进数组。最后 `digestHex = bytesToHex(blake3(concatBytes(utf8('pummel-party-determinism.v1'), ...acc 列表拼接)))`（用一次 `concatBytes(utf8(...), ...accs)` 展开参数不超过 1000 个安全，或拼成单个大 `Uint8Array` 再 `blake3` 更稳妥）。`finishedCount + drawCount` 必须等于 `games`（若循环跑完 120 epoch 而未 `finished` 属于 bug——`PartyEngine` 在 `epoch + 1 >= ps.maxEpochs` 必然返回 `finished:true`，`maxEpochs = 120` 第 120 个 epoch `epoch = 119` 必触发，保证所有局都有结局）。
  - 实现两个 CLI 脚本、`package.json` scripts 与 `ci.yml` 步骤。
- [ ] **Step 4: 生成并固化跨运行时摘要常量**
  1. Run: `node scripts/party-determinism.mjs --print` 两次，确认输出 `digestHex`（记为 `D`）两次完全相同且 `finishedCount > 0`、`drawCount > 0`、`finishedCount + drawCount === 1000`（若 `drawCount === 0` 调整小游戏/棋盘合成输入比例让一部分局拖满 120 epoch 平局，再重测）。
  2. 用 `Edit` 把 `EXPECTED_PARTY_DIGEST` 值填为实测的 `D`（64hex 字符串字面量），在 `tests/chain-party-determinism.test.mjs` 加断言 `runPartyDeterminism({ games: 1000 }).digestHex === EXPECTED_PARTY_DIGEST` 并运行该测试确认 PASS。
  3. Run: `node scripts/party-determinism.mjs && node scripts/party-browser-determinism.mjs`。
     Expected: 两者退出码均为 0，`digestHex` 都严格等于常量 `D`（若 Chrome 不同，说明链内仍有跨运行时非确定性差异，逐 epoch 对比 Node 与 Chrome 中间 `stateRoot` 定位差异源（近似数学函数、键遍历顺序、`-0` 或闭包漏状态）并修复后重跑第 1–3 步重新固化，直到两端同一常量通过）。
  4. 把 `D` 与命令写进 `README.md` 和 `docs/lockstep-chain.md`。
- [ ] **Step 5: M2 出口全量门禁与 `docs:check` 同步（不 commit）**
  - 跑 `npm test` 生成新鲜 `.test-summary.json`，按 Global Constraints 模板同步白名单数（当前实际 `35`）与测试计数到 README、`docs/lockstep-chain.md`、`docs/evm-l2-settlement.md`。
  - Run: `npm test && npm run test:chain && npm run lint && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm run docs:check && node scripts/party-determinism.mjs && node scripts/party-browser-determinism.mjs && node scripts/chain-determinism.mjs --games=1000 --k=4 --salt=ci --consensus-games=1 --expect=06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d --expect-consensus=5f73d7a14d2d5b51ac317f4254c0df04fbca39dfab3e38cfbd0e4bb6b0591c33`
  Expected: 全部退出码 0，`docs:check` OK，`git status --short` 无意外文件（无 commit）。

---


## Milestone M3：`LedgerService` Party 扩展、`ChainBank` 与自动派奖/天梯/续链 HTTP

> M3 出口（Task 16 末尾）必须达到：账本与 `ChainBank` 全部派奖矩阵/总账守恒/WAL 重放/备份恢复/幂等/续链原子性/防冒领测试全绿，全部 HTTP 路由真实请求测试全绿，`npm test` 全绿，`data/` 无测试遗留文件，`lint`/TS 5.9.3 typecheck/`docs:check` 通过（白名单仍 35）。

### Task 11: `LedgerService` 写前落盘顺序、金库/绑钥/转账与 Party `session_request` 扩展

**Files:**
- Modify: `src/chain/ledger.js`（构造器 `:52-67`、`_commit` `:82-89`、`_applyEvent` `:124-305`、`requestSession` `:363-398`；import 区从 `./protocol.js` 补 `verifyFeeRecord`/`decodeFeeRecord`）
- Modify: `src/chain/ledger-common.js`（`sessionView` 函数）
- Test: `tests/chain-ledger-party-base.test.mjs`

**Interfaces:**
- Consumes: 现有 `keyPairFromSeed`/`verifyBytes`（`keys-pure.js`）、`normPubkey`/`toAmount`/`amountStr`/`toBytes32`/`normalizeNowMs`（`ledger-common.js`）、`LedgerError`。
- Produces（后续 Task 12–16 与 `ChainBank` 依赖的精确公共接口）：
  - `LedgerService` 新实例字段：`bankFunderPubkey`（初值 `null`）、`accountBindings`（`Map` playerId→pubkeyHex）、`bindingOwners`（`Map` pubkeyHex→playerId）、`accountBindingMeta`（`Map` playerId→`{ chainPubkey, boundAtMs }`）、`bankClaims`（`Map` claimKey→`{ playerId, amount, atMs }`）。
  - `_commit(ev)` 新顺序：构造 `event = { seq: this.seq + 1, ...ev }` → **若 `this.walPath` 先 `fs.appendFileSync(this.walPath, JSON.stringify(event) + '\n')`** → `this._applyEvent(event)` → `this.seq += 1` → `this.events.push(event)` → 返回 `event`。
  - 新增公共方法（全部先校验后单次 `_commit`，`_applyEvent` 纯赋值/加减不抛业务错）：
    - `ensureBankMeta({ funderPubkey, initialMint })` → `{ ok, created: boolean, funderPubkey }`：`this.bankFunderPubkey` 非空时校验等于 `funderPubkey` 并幂等返回 `created:false`；为空时校验 `initialMint` 非负金额且金库账户当前不存在，写 `bank_meta_init` 事件（`_applyEvent`：`this.bankFunderPubkey = ev.funderPubkey; if (!this.accounts.has(ev.funderPubkey)) this.accounts.set(ev.funderPubkey, { pubkey: ev.funderPubkey, balance: BigInt(ev.initialMint), staked: 0n, reputation: 0 });`）。
    - `bankTransfer({ fromPubkey, toPubkey, amount, claimKey = null, playerId = null, reason = '' })` → `{ ok, duplicate, from, to, amount: string }`：校验两账户存在、`amount` 为正整数（`> 0n`）、`from.balance >= amt`；若 `claimKey` 非空且 `this.bankClaims.has(claimKey)` 直接返回 `{ ok: true, duplicate: true }`（不动余额）；事件 `type:'bank_transfer'` 带全部参数与 `atMs`（`_applyEvent` 做 `from.balance -= BigInt(ev.amount); to.balance += BigInt(ev.amount); if (ev.claimKey) this.bankClaims.set(ev.claimKey, { playerId: ev.playerId ?? null, amount: String(ev.amount), atMs: ev.atMs || 0 });`）。
    - `bindAccountKey({ playerId, chainPubkey, nowMs = null, cooldownMs = 0, welcomeGrant = 0n, funderPubkey = null })` → `{ ok, duplicate, rebound, chainPubkey, welcomeGranted, account }`：
      - 预检：已有绑定同 `chainPubkey` → 幂等返回（`duplicate:true, rebound:false, welcomeGranted:0`）。换绑（已绑不同公钥）：要求距上次 `boundAtMs` 已满 `cooldownMs` 且该 `playerId` 旧公钥不在任何 `status` 为 `'pending'` 或 `'active'` 会话的 `plannedPubkeys`/`seatPubkeys`/`players` pubkey 中（否则抛 `LedgerError('KEY_REBIND_BLOCKED', ...)`）。若 `chainPubkey` 被其他 `playerId` 占用（`bindingOwners.get(chainPubkey)` 存在且不等）抛 `LedgerError('KEY_ALREADY_BOUND', ...)`。
      - 单条 `bank_account_bind` 复合事件字段：`{ playerId, chainPubkey, previousPubkey, boundAtMs, createAccountBalance, welcomeTransfer }`（`createAccountBalance` 账户不存在时 `'0'`、已存在时 `null`；`welcomeTransfer` 仅在 `welcomeGrant > 0n`、`funderPubkey` 非空、账户此前不存在且 `funder.balance >= welcomeGrant` 时 `{ fromPubkey: funderPubkey, toPubkey: chainPubkey, amount: String(welcomeGrant) }`，否则 `null`；预检金库余额充足）。
      - `_applyEvent` 固定顺序：若 `previousPubkey` 非空且 `bindingOwners.get(previousPubkey) === ev.playerId` 则 `bindingOwners.delete(previousPubkey)` → `accountBindings.set`、`bindingOwners.set`、`accountBindingMeta.set` → `if (ev.createAccountBalance !== null)` 创建账户（`staked:0n, reputation:0`）→ `if (ev.welcomeTransfer)` 从 `from` 减、给 `to` 加 `BigInt(amount)`。
  - `requestSession` 新增可选参数：`kind = 'duel'`、`funderPubkey = null`、`stakePerPlayer = 0n`、`seatCount = null`、`seatIsBot = null`、`expectedFeeNonces = null`、`plannedPubkeys = null`、`meta = null`、`rootMatchId = null`（原有 `sessionId`、`hostPubkey`、`rulesHash`、`rewardBudget`、`feeCreate`、`feeJoin`、`escrowRef`、`nowMs` 不变；`outcomeCommit` 内部按 `kind === 'party'` 置 true 不用外部传）。
    - party 预检（Spec §10.4）：`host` 账户与 `funder` 账户均存在；`N = seatCount` 整数 `2..8`；`R = plannedPubkeys.length` 整数 `1..8` 且 `R <= N`、`plannedPubkeys[0]` 小写 hex 等于 `hostPubkey`、`R` 个 `plannedPubkeys` 两两不同；`stakePerPlayer` 正整数；`expectedFeeNonces` 长度 `R` 且每项整数 `0..0xffffffff`；`seatIsBot` 长度 `N` 布尔数组前 `R` false 其余 true；`rewardBudget` 非负金额且金库 `balance >= rewardBudget`；`meta` 为对象且 `meta.minerSlots` 长度 4 且 `id` 恰为 `0,1,2,3`；`feeJoin` 传 `0n`（强制按 `0n` 写）；`host` 余额预检改为 `host.balance >= stakePerPlayer + feeCreate`（**party 不在 `requestSession` 第 374 行按 `budget + fc` 预检房主**——加 `if (kind === 'party')` 分支用上述新预检替代原第 374 行预检，duel 保持原 `h.balance < budget + fc` 预检原样）。
    - 公共方法写 `session_request` 事件时把 `kind`、`funderPubkey`、`stakePerPlayer: amountStr(stakePerPlayer)`、`seatCount: N`、`seatIsBot`、`seatPubkeys: plannedPubkeys.concat(new Array(N-R).fill(null))`、`outcomeCommit: kind === 'party'`、`expectedFeeNonces`、`plannedPubkeys`、`meta`、`rootMatchId: rootMatchId || ('chain-' + sessionIdHex)` 一并写入。
    - `_applyEvent('session_request')` 保留原有字段赋值并补：`kind: ev.kind || 'duel'`（写进同一对象字面量字段或 `s` 赋值统一——在 `this.sessions.set(ev.sessionIdHex, { ... })` 的对象字面量里加字段最干净，直接加 `kind: ev.kind || 'duel', funderPubkey: ev.funderPubkey || ev.hostPubkey, stakePerPlayer: BigInt(ev.stakePerPlayer || 0), playerPool: 0n, playerPoolInitial: 0n, seatPubkeys: ev.seatPubkeys || [], seatIsBot: ev.seatIsBot || [], seatCount: ev.seatCount || 2, outcomeCommit: !!ev.outcomeCommit, expectedFeeNonces: ev.expectedFeeNonces || [], plannedPubkeys: ev.plannedPubkeys || [], parentSessionId: ev.parentSessionId || null, continuedToSessionId: null, rootActivatedAtMs: null, winnerSeat: null, poolPayouts: [], meta: ev.meta || null, pendingMinerKeys: {}, pendingFeeRecords: {}, feeRecordBytesList: [], initialStateHex: null, rootMatchId: ev.rootMatchId || ('chain-' + ev.sessionIdHex)`）。`parentSessionId` 在 duel 默认 `null`。
  - 新增轻量记录公共方法与 `_applyEvent` case（注册在 `default:` 前）：
    - `recordPendingMinerKey(sessionId, { minerId, pubkeyHex })` → `{ ok, duplicate }`（仅 `s.status === 'pending'`；校验 `minerId` 在 `s.meta.minerSlots` 的 4 个 `id` 内、`pubkeyHex` 为合法 32B hex 且不与 `plannedPubkeys` 或 `funderPubkey` 相同；同 `minerId` 已记录不同公钥抛 `MINER_KEY_LOCKED`，相同则幂等返回 `duplicate:true`；不同 `minerId` 已有相同 `pubkeyHex` 抛错；写 `session_miner_key` 事件，`_applyEvent` 设 `s.pendingMinerKeys[String(ev.minerId)] = ev.pubkeyHex`）。
    - `recordPendingFeeRecord(sessionId, { pid, feeRecordHex })` → `{ ok, duplicate }`（仅 `s.status === 'pending'`；`pid` 整数 `0..R-1`；`raw = hexToBytes(feeRecordHex)` 构造 `rec = { ...decodeFeeRecord(raw), bytes: raw }`，调内部纯函数 `validatePartyFeeRecord(s, pid, rec)` 预验：`rec.pubkey` hex 等于 `s.plannedPubkeys[pid]`、`rec.kind === (pid===0?0:1)`、`BigInt(rec.amount) === (pid===0 ? s.feeCreate + s.stakePerPlayer : s.stakePerPlayer)`、`rec.nonce === s.expectedFeeNonces[pid]`、`verifyFeeRecord(rec, s.sessionId, pid, (pub,pre,sig) => verifyBytes(pub,pre,sig))` 为 true，否则抛对应 `LedgerError`（**不写 WAL**）；同 `pid` 相同 hex 幂等返回 `duplicate:true`、不同 hex 抛 `FEE_ALREADY_SUBMITTED`；写 `session_fee_submit` 事件，`_applyEvent` 设 `s.pendingFeeRecords[String(ev.pid)] = ev.feeRecordHex`）。
  - `sessionView(s)` 追加输出字段（保持原有字段不动）：`kind: s.kind || 'duel'`、`funderPubkey: s.funderPubkey || s.hostPubkey`、`stakePerPlayer: String(s.stakePerPlayer ?? 0n)`、`playerPool: String(s.playerPool ?? 0n)`、`playerPoolInitial: String(s.playerPoolInitial ?? 0n)`、`seatPubkeys: s.seatPubkeys || []`、`seatIsBot: s.seatIsBot || []`、`seatCount: s.seatCount || 2`、`outcomeCommit: !!s.outcomeCommit`、`parentSessionId: s.parentSessionId || null`、`continuedToSessionId: s.continuedToSessionId || null`、`winnerSeat: s.winnerSeat ?? null`、`poolPayouts: s.poolPayouts || []`、`rootActivatedAtMs: s.rootActivatedAtMs ?? null`、`rootMatchId: s.rootMatchId || ('chain-' + s.sessionIdHex)`、`minerSlots: s.meta ? s.meta.minerSlots : null`、`feeRecordBytesList: s.feeRecordBytesList || []`（`sessionView` 其余既有字段如 `hostPubkey`、`rewardBudget`、`escrowRemaining`、`feesCollected` 格式保持原样——先读 `ledger-common.js` 现有 `sessionView` 确认它是返回对象字面量后在其中追加键）。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-ledger-party-base.test.mjs`（所有 WAL 用临时目录并在 `t.after` 清理）写：
  - `_commit` 落盘顺序：在实例上包装原 `_applyEvent` 方法 spy，在每次 `_applyEvent` 被调用瞬间同步 `fs.readFileSync(walPath, 'utf8')` 断言已包含当前 `event.seq` 对应事件行——验证先写盘后应用内存；跑正常事件确认 spy 断言成立。
  - `ensureBankMeta` 首次建金库初始余额，重复调 `created:false` 不加钱；重开 WAL 后 `bankFunderPubkey` 与金库余额不变。
  - `bankTransfer`：正常转账增减正确；同 `claimKey` 第二次 `duplicate:true` 且跨 WAL 重载仍幂等不扣款；余额不足抛错且余额与 WAL 行数不变。
  - `bindAccountKey`：首次绑定发 `welcomeGrant` 只产生 1 条 WAL 事件（`ledger.events.length` 增量为 1）且账户余额 = welcomeGrant；重复绑定幂等不增发；A 公钥被 B 绑定抛 `KEY_ALREADY_BOUND`；模拟 `pending`/`active` 会话含该玩家旧公钥时换绑抛 `KEY_REBIND_BLOCKED`；无活跃会话且过冷却换绑成功但旧账户余额留在旧公钥不搬到新公钥（新公钥账户新建余额 0 且无 welcome）。
  - `requestSession` party：传入完整 party 参数后 `status === 'pending'`、各玩家与金库余额**分文未动**、`s.meta` 与 `rootMatchId` 正确持久化；原 duel 余额预检在 `kind:'duel'` 下保持原样（房主余额不够 `budget + feeCreate` 抛 `INSUFFICIENT_BALANCE`），party 下房主余额够 `stakePerPlayer + feeCreate` 且金库够 `rewardBudget` 即可通过（房主无需自己拥有 `rewardBudget`！专测这一条验证分账预算由金库出）。
  - `recordPendingMinerKey`/`recordPendingFeeRecord`：合法写入可重放恢复；错签名/错 kind/错 amount/错 nonce 的 feeRecord 在写 WAL 前抛错且 `ledger.events.length` 不变、`pendingFeeRecords` 仍空；重复矿工公钥给另一 `minerId` 抛错；同 pid 不同 feeRecord 抛 `FEE_ALREADY_SUBMITTED`。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-ledger-party-base.test.mjs`
  Expected: FAIL（方法不存在或字段缺失）。
- [ ] **Step 3: 实现 `ledger.js`/`ledger-common.js` 扩展**
  按 Interfaces 与 Spec §10.1–10.4 实现。注意 `ledger-common.js` 的 `sessionView` 若用 `BigInt` 字段 `.toString()` 确保对新 BigInt 字段直接 `.toString()` 已非空（`_applyEvent` 初始化为 `0n`）；`session_cancel` 等旧 case 暂不碰（Task 12 改）。先跑旧 `chain-ledger.test.mjs` 确认新 `requestSession` 默认值不改变 duel WAL 编码与行为。
- [ ] **Step 4: 运行确认通过 + 旧账本/备份/守恒回归**
  Run: `node --test tests/chain-ledger-party-base.test.mjs tests/chain-ledger.test.mjs` 加上 `Glob tests/chain-*backup*.test.mjs` 与 `Glob tests/chain-*arbitration*.test.mjs` 匹配的文件
  Expected: 全部 PASS（Phase A 冻结守恒与旧 WAL 重放原样通过）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/chain/ledger.js src/chain/ledger-common.js tests/chain-ledger-party-base.test.mjs data/`
  Expected: 前三个源/测试文件变更，`data/` 下无新增未跟踪文件。

### Task 12: `activateSession`/`settleSession`/`cancelSession` Party 分支与仲裁参与者限制

**Files:**
- Modify: `src/chain/ledger.js`（`activateSession` `:404-467`、`_applyEvent` 中 `session_activate` `:197-218`、`settle` `:251-302`、`session_cancel` `:219-237`、`settleSession` `:592-702`、`cancelSession` `:517-552`）
- Modify: `src/chain/ledger-arbitration.js`（`proposeArbitration` `:142-144` 及 `_applyArbitrationEvent` 若重算 participants 处）
- Test: `tests/chain-ledger-party-settle.test.mjs`

**Interfaces:**
- Consumes: Task 11 的 `validatePartyFeeRecord`、party `session_request` 字段、`sessionView`；`protocol.js` `decodeEndBlock`/`encodeEndBlock`/`verifyEndBlock`/`computeRewardsRoot`。
- Produces:
  - `activateSession(sessionId, { players, miners, params, genesisHash = null, initialStateRoot = null, initialStateHex = null, nowMs = null })`（签名兼容原参数并新增可选 `initialStateHex`）对 `s.kind === 'party'`：
    - 预检按 Spec §10.3/10.4：`players` 长度 `R`、每槽 `playerId === i`、`normPubkey(p.pubkey)` 等于 `s.plannedPubkeys[i]`、`validatePartyFeeRecord(s, i, rec)` 通过（复用同一函数）、`R` 个 pubkey 两两不同（`plannedPubkeys` 已保证，复核）、不等于 `funderPubkey` 或任一矿工 pubkey、`miners.length === 4` 且 `id` 在 `0..255` 不同（ChainBank 用 0..3）、矿工 pubkey 两两不同、矿工账户均已存在于 `accounts`、各真人账户 `balance >= 各自 feeRecord.amount`、金库 `balance >= s.rewardBudget`、`params.commitReveal === true && params.turnBased === false`、`s.meta.initialStateRootHex` 与传入 `initialStateRoot`（hex 或 bytes 转 hex）一致（若 `s.meta` 有该字段）。同时校验 `initialStateHex` 若非空写入 `s.initialStateHex`。
    - 单条 `session_activate` 事件字段（party 分支）：`type:'session_activate'`、`sessionIdHex`、`players: normalizedPlayers`（`{ playerId: i, pubkey, feeNonce: rec.nonce, feeAmount: amountStr(expectedAmount) }` 与原结构一致）、`miners: normMiners`、`params`、`genesisHash`、`initialStateRoot`、`activatedAtMs`、外加 `debits`（`R` 条 `{ pubkey: normalizedPlayers[pid].pubkey, amount: normalizedPlayers[pid].feeAmount }` + 金库 `{ pubkey: s.funderPubkey, amount: s.rewardBudget.toString() }`）、`totalFee: (s.feeCreate + playerPool).toString()`、`playerPool: playerPool.toString()`、`feesCollectedAmount: s.feeCreate.toString()`、`seatPubkeys`（前 `R` 个 `normalizedPlayers[s].pubkey`、后 `N-R` 个 `null`）、`feeRecordBytesList`（`R` 条 `bytesToHex(rec.bytes)` 109B hex）、`initialStateHex: initialStateHex || (s.meta && s.meta.initialStateHex) || null`。
    - `_applyEvent('session_activate')` 开头 `if (s.kind === 'party') { ...; break; }`（switch case 内 `break` 跳出 switch，放在原 duel 扣款代码之前使 duel 原代码只在 `else` 或条件跳过下执行——干净写法：把原 duel 代码包在 `if (s.kind !== 'party') { 原 duel 代码 } else { party 代码 }` 或 `if (s.kind === 'party') { ... } else { 原 duel 代码 }`，保证旧 duel WAL 走原分支逐字节语义不变）：party 分支按 `ev.debits` 扣 `acct.balance -= BigInt(d.amount)`，设 `status='active'`、`players`、`miners`、`params`、`totalFee = BigInt(ev.totalFee)`、`playerPool = BigInt(ev.playerPool)`、`playerPoolInitial = s.playerPool`、`feesCollected = BigInt(ev.feesCollectedAmount)`、`seatPubkeys = ev.seatPubkeys`、`feeRecordBytesList = ev.feeRecordBytesList || []`、`genesisHash`/`initialStateRoot`（`hexToBytes`）/`initialStateHex`/`activatedAtSeq`/`activatedAtMs` 以及 `rootActivatedAtMs = ev.activatedAtMs ?? null`。
  - `settleSession`：
    - party 预检（在 `_commit` 前）：`decoded.outcomeCommit === true`（否则 `LedgerError('OUTCOME_COMMIT_REQUIRED', ...)`）；`decoded.result === 0` 时要求 `decoded.winnerSeat < s.seatCount`（否则 `BAD_WINNER_SEAT`）；若 `ev` 前计算 `poolPayouts`：
      - `result === 0 && s.seatPubkeys[winnerSeat] != null` → `[{ pubkey: s.seatPubkeys[winnerSeat], amount: s.playerPool.toString() }]`；
      - 否则 → `s.seatPubkeys.filter(pk => pk != null).map(pk => ({ pubkey: pk, amount: s.stakePerPlayer.toString() }))`；
      - 断言 `poolPayouts.reduce((a, r) => a + BigInt(r.amount), 0n) === s.playerPool`（不等抛内部 `LedgerError` 不提交）。
    - `settle` 事件补字段：`poolPayouts`（party 计算值，duel `[]`）、`winnerSeat`（party `decoded.winnerSeat`，duel `null`）、`platformFee`（party `s.feeCreate.toString()`，duel `amountStr(totalFee)`）、`minerBudgetRefundTo`（`s.funderPubkey || s.hostPubkey`）。duel 的 `totalFee`/`poolPayouts` 值不改变 duel 结果。
    - `_applyEvent('settle')` 修改点：`if (!isFreeze)` 矿工 `credits` 加余额/信誉原样；非冻结矿工预算 `refund` 退回账户由 `s.hostPubkey` 改为 `this.accounts.get(ev.minerBudgetRefundTo || s.hostPubkey)`（`s.hostRefund = refund` 字段名保留记同一值）；新增循环 `for (const r of ev.poolPayouts || []) this.accounts.get(r.pubkey).balance += BigInt(r.amount)`；设 `s.playerPool = 0n`、`s.poolPayouts = (ev.poolPayouts || []).map(r => ({ pubkey: r.pubkey, amount: String(r.amount) }))`、`s.winnerSeat = ev.winnerSeat !== undefined ? ev.winnerSeat : null`；把原 `s.feesCollected = BigInt(ev.totalFee); this.feesCollectedTotal += BigInt(ev.totalFee)` 改为 `s.feesCollected = BigInt(ev.platformFee !== undefined ? ev.platformFee : ev.totalFee); this.feesCollectedTotal += s.feesCollected;`；`this.settlements.set` 视图对象里加 `winnerSeat: s.winnerSeat, poolPayouts: s.poolPayouts`。
  - `cancelSession`：`s.status === 'active' && s.kind === 'party'` 时 `refunds` = 各非空 `s.seatPubkeys` 项 `{ pubkey: pk, amount: s.stakePerPlayer.toString() }`（金额 >0 时）+ `{ pubkey: s.players[0].pubkey, amount: s.feeCreate.toString() }`（`feeCreate > 0n` 时）+ `{ pubkey: s.funderPubkey, amount: s.escrowRemaining.toString() }`（`escrowRemaining > 0n` 时）；`_applyEvent('session_cancel')` 在 `s.feesCollected = 0n` 后加 `s.playerPool = 0n; s.poolPayouts = refundList.map(r => ({ pubkey: r.pubkey, amount: String(r.amount) }));`（对 duel `refunds` 与 `playerPool=0n` 兼容——duel `poolPayouts` 写成 `refunds` 副本或 `[]`？写 `s.kind === 'party' ? ... : (s.poolPayouts || [])` 避免改变旧 duel `poolPayouts` 预期，duel 本就 `[]` 保持 `[]`）。
  - `ledger-arbitration.js` `proposeArbitration`：`const participants = s.kind === 'party' ? new Set([...(s.miners || []).map(m => m.pubkey), s.funderPubkey].filter(Boolean)) : new Set([s.hostPubkey]);`（duel 分支保留原 `host + players + miners` 三段构建原样）；Grep `ledger-arbitration.js` 全部 `participants` 出现处确保只有这一处（若 `_applyArbitrationEvent` 也有重复集合构建同步处理）。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-ledger-party-settle.test.mjs` 写（工具构造 `LedgerService` + 临时 WAL、金库、真人账户与 4 矿工账户，真实密钥签 109B feeRecord 与 99B `EndBlock`（用 `protocol.js` `encodeEndBlock` + `encodeEndBlockPreimage` + `keyPairFromSeed`/`signBytes` 组装 ≥3 签名，以及 1 个真实 proposer 签名的 214B block header（用 `protocol.js` `signBlockHeader` 或 `encodeBlockHeader`）使 `headers` 非空走完整头链连续性验证））：
  - `activate` 精确扣款与守恒：`R=3, N=5, stakePerPlayer=50, feeCreate=10, rewardBudget=4800`：房主扣 60、其余各扣 50、金库扣 4800 进 `escrowRemaining`，`s.playerPool === 150n`、`s.totalFee === 160n`、`active` 时 `feesCollected === 10n` 且 `feesCollectedTotal` 尚未加 10（结算后才加）；WAL 重载一致；非 `plannedPubkeys` 公钥/金额少 1/矿工公钥与玩家重复/余额不足全部 commit 前拒绝且余额与事件数不变。
  - `poolPayouts` 全矩阵：真人座位 `0/1/2` 各胜 → 该真人得全额 `150`；bot 座位 `winnerSeat = 3` 或 `4` 胜 → 三真人各退 50；`result = 2, winnerSeat = 255` → 各退 50；`result = 1, winnerSeat = 255`（`AUDIT_FREEZE`）→ 三真人立即各得 50 退回、矿工 `balance`/`reputation` 未增、`escrowRemaining` 仍 `4800`，随后 `openArbitration`/`proposeArbitration`/`finalizeArbitration` 把矿工预算分配完归零；`proposeArbitration` allocations 含任一玩家公钥抛 `BAD_ALLOCATION`，含矿工或 `funderPubkey` 允许。
  - `winnerSeat >= N` 拒绝（`N=3` 签 `winnerSeat = 5` 抛 `BAD_WINNER_SEAT`）与 95B EndBlock 抛 `OUTCOME_COMMIT_REQUIRED`（状态保持 `active` 未动账）。
  - 幂等与防双结：同 EndBlock 重复提交 `duplicate:true` 不重复加余额/信誉/`feesCollectedTotal`（且返回的 `settlement` 含 `poolPayouts`/`winnerSeat`）；同 tip 不同 `winnerSeat` 两份各自合法 ≥3 签名 EndBlock 第二次抛 `ALREADY_SETTLED`；`settled` 后 `cancelSession` 抛 `ALREADY_SETTLED`。
  - 取消退款与总账守恒：`active` 取消后各真人拿回 `stakePerPlayer`、房主再拿回 `feeCreate`、金库拿回 `escrowRemaining`、`playerPool === 0n`；定义测试内 helper `totalLedgerValueV4`（Spec §10.2 公式）在每一步操作与 WAL 重载后断言恒等于初始总铸造额。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-ledger-party-settle.test.mjs`
  Expected: FAIL（`activateSession` 报 `exactly 2 players required` 或 `poolPayouts` 未实现）。
- [ ] **Step 3: 实现 party 激活/结算/取消与仲裁限制**
  按 Interfaces 与 Spec §10.4 实现（严格保证 `_applyEvent` 对无新字段的旧 duel WAL 行回退值完全等价旧行为）。`markPlayerViolation`（`ledger.js:481` 写死 `pid !== 0 && pid !== 1`）：ChainBank 线上违规如需记录可泛化——将 `markPlayerViolation` 第 481 行对 party 会话改为 `pid < 0 || pid >= s.players.length` 拒绝（duel `s.players.length === 2` 行为不变），顺手补上防 N 玩家违规入账报错。
- [ ] **Step 4: 运行确认通过 + 全部旧账本测试**
  Run: `node --test tests/chain-ledger-party-settle.test.mjs` 加上 `Glob tests/chain-*ledger*.test.mjs` 与 `Glob tests/chain-*backup*.test.mjs` 与 `Glob tests/chain-*arbitration*.test.mjs` 的全部文件
  Expected: 全部 PASS。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/chain/ledger.js src/chain/ledger-arbitration.js tests/chain-ledger-party-settle.test.mjs data/`
  Expected: 无 `data/` 临时残留，无 commit。

### Task 13: `LedgerService.continueSession` 与 `session_continue` 单事件原子结转

**Files:**
- Modify: `src/chain/ledger.js`（新增公共方法 `continueSession` 与 `_applyEvent` 的 `case 'session_continue'`；`ledger.js` 不 import `party-engine.js`，保持账本层零引擎耦合）
- Test: `tests/chain-ledger-continue.test.mjs`

**Interfaces:**
- Consumes: Task 11–12 的 session 字段、金库、矿工账户与 WAL 机制；`PartyEngine` 重放在上层 `ChainBank` 完成，`LedgerService.continueSession` 只接收预计算状态字节/根/区块出块奖励并做金额校验与原子写入。
- Produces:
  - `continueSession(oldSessionId, { newSessionId, newMiners, newParams, newGenesisHash, newInitialStateRoot, newInitialStateHex, prevCredits, newRewardBudget, newMeta, nowMs = null })` → `{ ok, oldSession, session, prevCredits }`（`oldSession`/`session` 均为 `sessionView` 视图）。
    - 预检（commit 前全部完成）：旧会话存在、`kind === 'party'`、`status === 'active'`、无 `continuedToSessionId`；`newSessionId` 为合法 16B hex（32 字符）且不在 `this.sessions`；`newMiners` 长度 4 且 `id` 为 `0,1,2,3`、pubkey 两两不同且均不与 `s.plannedPubkeys`（或 `s.players` pubkey）/ `s.funderPubkey` 重叠；`prevCredits` 为数组（允许空 `[]`），每项 `pubkey` 属于 `s.miners` 的 `pubkey`、`amount` 为正整数字符串（BigInt `> 0n`），算 `totalRewardPrev = sum(BigInt(c.amount))` 且 `totalRewardPrev <= s.escrowRemaining`；`oldMinerBudgetRefund = s.escrowRemaining - totalRewardPrev`；`newRewardBudget` 非负 BigInt 金额且金库 `f.balance + oldMinerBudgetRefund >= newRewardBudget`（同事件内先加退款再扣预算保证中间值非负）；`nowMs` 经 `normalizeNowMs` 规范化（`nowMs` 默认 `Date.now()` 或传入值——在 `LedgerService` 里现有用 `normalizeNowMs(nowMs)` 默认回退 `Date.now()` 行为保持一致）。
    - 内部常量：`P = s.playerPool`（BigInt）、`F = s.feesCollected`（BigInt，等于 `s.feeCreate`）。
    - 单条 `session_continue` 事件字段：
      `{ type: 'session_continue', sessionIdHex: oldSid, oldSessionIdHex: oldSid, newSessionIdHex: newSid, continuedAtMs, prevCredits, totalRewardPrev: totalRewardPrev.toString(), oldMinerBudgetRefund: oldMinerBudgetRefund.toString(), newRewardBudget: newRewardBudget.toString(), newMinerAccounts: newMiners.map(m => m.pubkey).filter(pk => !this.accounts.has(pk)), newSession: { sessionIdHex: newSid, hostPubkey: s.hostPubkey, rulesHash: bytesToHex(s.rulesHash), escrowRef: newMeta.escrowRef || ('chain-bank:' + newSid), rewardBudget: newRewardBudget.toString(), feeCreate: s.feeCreate.toString(), feeJoin: '0', totalFee: (s.feeCreate + P).toString(), playerPool: P.toString(), playerPoolInitial: P.toString(), feesCollected: F.toString(), stakePerPlayer: s.stakePerPlayer.toString(), players: JSON.parse(JSON.stringify(s.players)), miners: JSON.parse(JSON.stringify(newMiners)), params: JSON.parse(JSON.stringify(newParams)), genesisHash: newGenesisHash, initialStateRoot: newInitialStateRoot, initialStateHex: newInitialStateHex, seatPubkeys: [...s.seatPubkeys], seatIsBot: [...s.seatIsBot], seatCount: s.seatCount, outcomeCommit: true, parentSessionId: oldSid, rootActivatedAtMs: s.rootActivatedAtMs ?? s.activatedAtMs, rootMatchId: s.rootMatchId || ('chain-' + oldSid), createdAtMs: continuedAtMs, activatedAtMs: continuedAtMs, meta: JSON.parse(JSON.stringify(newMeta)), feeRecordBytesList: [...s.feeRecordBytesList], expectedFeeNonces: [...(s.expectedFeeNonces || [])], plannedPubkeys: [...(s.plannedPubkeys || [])] } }`（`rulesHash` 在 `session` 内部是 `Uint8Array` 存 `s.rulesHash` 转 hex 确认类型：`session_request` `_applyEvent` 里 `rulesHash: hexToBytes(ev.rulesHash)` 所以 `s.rulesHash` 是 `Uint8Array`，用 `bytesToHex(s.rulesHash)` 正确）。
    - `_applyEvent('session_continue')` 纯按事件字段执行（顺序固定）：
      1. `for (const c of ev.prevCredits) { const a = this.accounts.get(c.pubkey); a.balance += BigInt(c.amount); }`（不动 `reputation`）。
      2. 金库 `const f = this.accounts.get(ev.newSession.meta ? ev.newSession.meta.funderPubkey || this.bankFunderPubkey : this.bankFunderPubkey)`——**更简单稳妥**：事件顶层直接带 `funderPubkey: s.funderPubkey` 字段，`_applyEvent` 取 `this.accounts.get(ev.funderPubkey)`，先 `f.balance += BigInt(ev.oldMinerBudgetRefund)` 再 `f.balance -= BigInt(ev.newRewardBudget)`。
      3. `for (const pk of ev.newMinerAccounts || []) if (!this.accounts.has(pk)) this.accounts.set(pk, { pubkey: pk, balance: 0n, staked: 0n, reputation: 0 });`
      4. 改旧会话对象字段（直接从 `this.sessions.get(ev.oldSessionIdHex)`）：`status = 'continued'`、`escrowRemaining = 0n`、`playerPool = 0n`、`feesCollected = 0n`、`continuedToSessionId = ev.newSessionIdHex`、`continuedAtMs = ev.continuedAtMs`、`prevMinerCredits = ev.prevCredits`（**深拷贝赋值** `JSON.parse(JSON.stringify(ev.prevCredits))` 避免新旧共享引用）。
      5. 用 `ev.newSession` 字段构造全新 `ns` 并 `this.sessions.set(ev.newSessionIdHex, ns)`：`ns` 包含原 `session_request`/`session_activate` 创建的所有字段（对照 `ledger.js:152-184` 补齐 `playerViolations: []`、`cancelledAtSeq: null`、`cancelledAtMs: null`、`cancelReason: null`、`result: null`、`settledEpoch: null`、`settledKey: null`、`hostRefund: 0n`、`createdAtSeq: ev.seq`? 注意 `_applyEvent(ev)` 的 `ev` 带 `ev.seq` 可直接用 `ev.seq`，`activatedAtSeq: ev.seq`、`settledKey: null` 等），BigInt 字段转 `BigInt`、`rulesHash`/`genesisHash`/`initialStateRoot`/`sessionId` 转 `Uint8Array`、对象/数组字段 `JSON.parse(JSON.stringify(...))` 深拷贝、`expectedFeeNonces`/`plannedPubkeys`/`feeRecordBytesList` 数组拷贝、`pendingMinerKeys: {}`、`pendingFeeRecords: {}`、`continuedToSessionId: null`、`continuedAtMs: null`、`prevMinerCredits: []`。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-ledger-continue.test.mjs` 写（激活 `R=2, N=4` party 会话并构建 `prevCredits` 按不等出块数如矿工 0 得 3 块、矿工 1 得 2 块各 `rewardPerEpoch = 2` → `prevCredits` 总额 10，调用 `continueSession` 传新参数 `newRewardBudget = 4800`）：
  - 各真人 `balance` 与旧激活后完全相等（零二次扣款）；旧会话 `status === 'continued'`、三项负债 `0n`、`continuedToSessionId` 为新 sid；新会话 `status === 'active'`、`playerPool === P`、`feesCollected === F`、`totalFee === F + P`、`rootMatchId`/`rootActivatedAtMs` 继承、`parentSessionId` 为旧 sid、`feeRecordBytesList` 与旧相等。
  - 出块矿工账户各收到对应 `prevCredits` 奖励；金库余额净变化 = `-newRewardBudget + oldMinerBudgetRefund`；`totalLedgerValueV4` 在 commit 前后与 WAL 重载后精确等于初始铸造额。
  - 二次对旧会话 `settleSession` 抛 `BAD_STATUS`、`cancelSession` 抛 `BAD_STATUS`、再次 `continueSession` 抛 `BAD_STATUS`。
  - 负例原子性：`totalRewardPrev > escrowRemaining` 或金库 `balance + oldMinerBudgetRefund < newRewardBudget` 时抛错且内存状态与 WAL 行数完全未变；`newMiners` 与真人公钥重叠拒绝；修改新会话 `meta`/`players` 不影响旧会话对应对象（无引用共享）。
  - 续链后的新会话可正常 `settleSession`（新 `miners` 签新 99B EndBlock（`totalFee` 用新会话 `totalFee = F + P` 编码进 EndBlock 使账本 `FEES_MISMATCH` 通过）+ 从新 `initialStateRoot` 链接的新 header）成功派奖一次且 `totalLedgerValueV4` 守恒；`LedgerService.fromEvents(ledger.exportEvents())` 重建后状态一致。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-ledger-continue.test.mjs`
  Expected: FAIL（`continueSession is not a function`）。
- [ ] **Step 3: 实现 `continueSession` 与 `case 'session_continue'`**
  按 Interfaces 实现，特别核对 `ns` 字段与 `sessionView`/`settleSession`/`ledger-arbitration` 读取的所有内部字段（如 `s.rulesHash` 为 `Uint8Array`、`s.genesisHash`/`initialStateRoot` 为 `Uint8Array | null`、`totalFee`/`escrowRemaining`/`rewardBudget` 等为 `BigInt`、`settledEpoch` 等 `null`）完整无缺。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test tests/chain-ledger-continue.test.mjs tests/chain-ledger-party-settle.test.mjs tests/chain-ledger-party-base.test.mjs`
  Expected: PASS。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `npm run test:chain`
  Expected: 全部 PASS（文档计数留 M3 末统一同步）。

### Task 14: `chainBank` 配置与 `ChainBank` 账户/金库/开局激活管理核心

**Files:**
- Modify: `config/default.json`（加 `chainBank` 对象与 `rateLimit.chainBank` 桶）
- Modify: `src/server/config.js`（`DEFAULT_CHAIN_BANK_CONFIG`、`applyEnv`、`validateConfig`）
- Create: `src/server/chain-bank.js`
- Test: `tests/chain-bank-core.test.mjs`

**Interfaces:**
- Consumes: `LedgerService`（Task 11–13）、`createInitialPartyState`/`partyStateRoot`/`serializePartyState`/`PARTY_RULES_HASH_HEX`/`PARTY_RULES_HASH_BYTES`/`PARTY_DEFAULTS`（Task 9）、`keyPairFromSeed`/`verifyBytes`（`keys-pure.js`）、`encodeGenesisPreimage`/`decodeFeeRecord`（`protocol.js`）、`validateChainParams`（`params.js`）、`blake3`/`bytesToHex`/`hexToBytes`（`bytes.js`）。
- Produces:
  - `src/server/config.js`（已核实导出 `deepMerge`（`:11`）、`applyEnv`（`:53`）、`validateConfig`（`:104`）、`loadConfig`（`:161`））：
    - 新增导出 `DEFAULT_CHAIN_BANK_CONFIG`（键值与 Spec §10.6 的 `chainBank` JSON 完全一致）与 `DEFAULT_CHAIN_BANK_RATE_LIMIT = { capacity: 120, refillPerSec: 2 }`（可导出常量或内联对象）。
    - `validateConfig(cfg)` 开头先用 `cfg.chainBank = deepMerge(DEFAULT_CHAIN_BANK_CONFIG, cfg.chainBank || {})` 合并补齐再做字段校验（`enabled` 布尔、`walFile`/`treasuryKeyFile` 非空字符串、`initialTreasuryBalance`/`welcomeGrant`/`faucetDaily` 非负整数、`stakePerPlayer` 正整数 `1..100000`、`feeCreate` 非负 `0..100000`、`rewardPerEpoch` 非负整数、`rebindCooldownMs`/`pendingTtlMs`/`activeTtlMs`/`continueMinIdleMs` 正整数、`maxSettleBodyBytes`/`maxSyncBodyBytes` 整数 `65536..33554432`）；在 `config.js:132` 的 `for (const name of [...])` 列表中加入 `'chainBank'` 并在循环前确保 `if (cfg.rateLimit && !cfg.rateLimit.chainBank) cfg.rateLimit.chainBank = { ...DEFAULT_CHAIN_BANK_RATE_LIMIT };`（校验失败抛 `Error` 沿用原 `fail()`）。
    - `applyEnv` 支持 `P2P_CHAIN_BANK`（布尔）、`P2P_CHAIN_BANK_WAL`、`P2P_CHAIN_STAKE_PER_PLAYER`、`P2P_CHAIN_FEE_CREATE`、`P2P_CHAIN_REWARD_PER_EPOCH`、`P2P_CHAIN_FAUCET_DAILY`、`P2P_CHAIN_WELCOME_GRANT`（沿用文件内 `has/num/bool` 辅助风格，先读 `applyEnv` 现有辅助闭包写法对齐）。
    - `config/default.json` 显式写入标准 `chainBank` 对象与 `"chainBank": { "capacity": 120, "refillPerSec": 2 }` 到 `rateLimit` 中（保持 JSON 格式 2 空格缩进）。
  - `src/server/chain-bank.js`（Node-only，可用 `node:crypto`/`node:fs`/`node:path`）导出：
    - `PARTY_PROFILES`（冻结对象，`online`/`online-far`/`local` 的完整 `params`，数值与 Spec §7.3 表一致，`rewardPerEpoch` 由 `ChainBank` 用 `cfg.rewardPerEpoch` 覆盖）与 `DEFAULT_CHAIN_BANK_CONFIG` 同源引用（直接 `import { DEFAULT_CHAIN_BANK_CONFIG } from './config.js'` 不重复定义防漂移）。
    - `export class ChainBank`：
      - `constructor({ config, walPath = null, treasuryKeyFile = null, ledger = null, now = () => Date.now(), identity = null, ladder = null, onRoomEvent = () => {}, logger = null })`：`cfg = deepMerge(DEFAULT_CHAIN_BANK_CONFIG, config?.chainBank || config || {})`（支持传整个 config 或 `config.chainBank` 子对象——统一取 `const rawCfg = config && config.chainBank ? config.chainBank : (config || {})`，同时把 `ladder` 配置单独存 `this.ladderCfg = config?.ladder || null` 供天梯 `enabled`/`minMatchMs` 判断）；`this.ledger` 用传入 `ledger` 或 `new LedgerService({ walPath: walPath || cfg.walFile })`；`this.treasuryKeyFile = treasuryKeyFile || cfg.treasuryKeyFile`；内存 Maps：`activeRoomSession`、`verifiedPrefixes`（Map 值 `{ records: [], stateObj: 前缀验证状态或 null, lastBlockAtMs: 0 }`）、`continuePlans`、`lastContinueAtByRoom`、`roomContinuationGen`、`_sessionGenesisCache`；`this.chainBankStartedAtMs = this.now()`；`this.timer = null`；调 `this._initTreasury()`：若 `treasuryKeyFile` 存在读取 JSON 取 `seedHex` 否则生成 `randomBytes(32)` 写 `{ version: 1, seedHex }`（`mkdirSync(dirname, { recursive: true })`、`chmodSync(file, 0o600)` 包 try/catch 权限失败仅记 debug 日志）；`funderPubkey = bytesToHex(keyPairFromSeed(hexToBytes(seedHex)).publicKey)`；若 `ledger.bankFunderPubkey` 非空则校验等于该 `funderPubkey`（不等抛 `LedgerError('TREASURY_KEY_MISMATCH', ...)` 防重启换错 treasury key 文件造成金库对不上账），否则调 `ledger.ensureBankMeta({ funderPubkey, initialMint: BigInt(cfg.initialTreasuryBalance) })`；设 `this.funderPubkey`；遍历 `ledger.sessions` 把 `kind === 'party' && status === 'active'` 的会话按 `meta.roomId` 重建 `activeRoomSession`（若同房间多个 active 取 `activatedAtMs` 最大者——正常只有一个因为续链会把旧会话置 `continued`）。
      - `bindKey({ playerId, playerSecret, chainPubkey })`：`this.identity` 必须存在且 `identity.authenticate(playerId, playerSecret)` 非 null（否则抛 `bankError(401, 'UNAUTHORIZED', ...)`——文件顶部 `function bankError(status, code, message) { return Object.assign(new Error(message), { status, code }); }` 并复用 `LedgerError` 时将其 `.status` 在 HTTP 层映射默认 400/409）；校验 `chainPubkey` `/^[0-9a-fA-F]{64}$/`；调 `ledger.bindAccountKey({ playerId, chainPubkey: chainPubkey.toLowerCase(), nowMs: this.now(), cooldownMs: cfg.rebindCooldownMs, welcomeGrant: BigInt(cfg.welcomeGrant), funderPubkey: this.funderPubkey })`，返回 `{ ok, duplicate, rebound, chainPubkey, welcomeGranted, balance: 账户最新balance字符串 }`（从 `ledger.getAccount(chainPubkey)` 取 `balance`）。
      - `accountView(playerId)` → `{ ok, bound, playerId, chainPubkey, balance }`（未绑 `chainPubkey: null, balance: null` 或 `'0'`，统一 `balance: chainPubkey ? 账户balance字符串 : '0'`）。
      - `claimDailyFaucet(playerId)`：已绑检查；`dayKey = new Date(this.now()).toISOString().slice(0, 10)`、`claimKey = 'daily:' + playerId + ':' + dayKey`；若 `ledger.bankClaims.has(claimKey)` 返回 `{ ok: true, duplicate: true, amount: '0', balance }`；否则 `ledger.bankTransfer` 转 `BigInt(cfg.faucetDaily)`（金库余额不足时 `bankTransfer` 抛 `INSUFFICIENT_BALANCE`，捕获转为 status 409 业务错）返回 `{ ok: true, duplicate: false, amount: String(cfg.faucetDaily), balance: 最新balance }`。
      - `getSessionJson(sessionIdHex)` → `{ ok: true, roomId: s.meta ? s.meta.roomId : null, session: ledger.getSession(sid), minerSlots: s.meta ? s.meta.minerSlots : [], plan: { roster, seatPlayerIds, profile, settings, botCount, params: s.meta.params || s.params, genesisSeedHex: s.meta.genesisSeedHex, initialStateRootHex: s.meta.initialStateRootHex || (s.initialStateRoot ? bytesToHex(s.initialStateRoot) : null), initialStateHex: s.meta.initialStateHex || s.initialStateHex, rulesHashHex: s.meta.rulesHashHex || PARTY_RULES_HASH_HEX, escrowRef, feePlan, feeRecords: 已提交或激活后的 feeRecordHex 按 pid 数组/映射, feeSubmittedPids: [...], minerKeySubmittedIds: [...], pendingFeePids: [...], pendingMinerIds: [...] }, continuePlanSummary }`；当 `s.status === 'active'` 时另附顶层 `genesis`（JSON-safe 字段 `{ sessionIdHex, rulesHashHex, players: [{ pubkeyHex, feeRecordHex }], miners: [{ id, pubkeyHex }], initialStateRootHex, seedHex, params, escrowRef, initialStateHex }`）、`genesisPreimageHex` 与 `genesisHashHex`（从持久化字段重新组装 `genesisFields` 算 `encodeGenesisPreimage` 与 `blake3`——即使重启无内存缓存也能精确重算，与激活时绑定值一致）。`feePlan` 若未持久化单存可在 `meta` 里也存一份 `feePlan`（在 `createSessionRequest` 时把 `feePlan` 放进 `meta.feePlan` 持久化，重启后 `getSessionJson` 直接读 `s.meta.feePlan`，最省事可靠！）。
      - `activeSessionForRoom(roomId)` → `{ ok: true, session }`（`session` 为 `activeSessionId` 对应 `getSessionJson(id).session`（`sessionView`）或 `null`）。
      - `computeMinerSlots(onlinePeerIds, hostPeerId, continuationGen = 0)` → Spec Q2 规则 4 槽数组（去重排序在线 `peerId`，前 `min(4, len)` 个 `isFallback:false` `id` 依次 `0..k-1` `endpointKey` 用 `m:${owner}:s${id}`；其余 `id` `k..3` 为 `ownerPeerId = hostPeerId` 补位 `m:${hostPeerId}:local:${id}`；`continuationGen > 0` 末尾加 `:r${continuationGen}`；`endpointKey` 生成在模块内小函数与前端 `makeEndpointKey` 格式一致——`chain-bank.js` 是 Node 服务端可以 import 浏览器安全的 `./../chain/party-router.js` 吗？`party-router.js` 零 Node 依赖纯 JS，**可以直接 import `{ makeEndpointKey }` from `'../chain/party-router.js'`**！直接复用同一个 `makeEndpointKey` 保证前后端 `endpointKey` 格式 100% 一致，零重复实现！）。
      - `createSessionRequest({ roomId, onlinePeers, hostPlayerId, hostPeerId, seatPlayerIds, botCount, settings = {}, profile = 'online' })`：按 Spec §10.6 路由 4 规则预检（房间无其他 `pending`/`active` 链会话占用 `activeRoomSession`（若有先查对应会话 `ledger.getSession` 状态，若已非 `pending`/`active` 自动清除占用允许开新局）、房主校验、`seatPlayerIds` 首项房主且其余等于房内在线非 spectator 其他人 `playerId` 排序结果、`botCount` 使 `N ∈ 2..8`、`profile ∈ 'online' | 'online-far'`、白名单清洗 `settings`、全部真人已 `accountBindings` 绑公钥否则 409 `PLAYER_KEY_NOT_BOUND` 带 `missingPlayerIds`）；生成 `sessionIdHex`（`randomBytes(16)`）、`genesisSeed`（`randomBytes(32)`）、`roster`（前 `R` 项 `id` 取 `onlinePeers` 对应成员 `peerId`、`name` 取 `peer.name` 截 24 字符，`isBot:false`；bot 后段 `id:'bot:'+s`、`name:'机器人'+n`、`isBot:true`）、`initialState`/`initialStateHex`/`initialStateRootHex`、`params`（`{ ...PARTY_PROFILES[profile], rewardPerEpoch: Number(cfg.rewardPerEpoch) }`）、`feePlan`、`minerSlots = this.computeMinerSlots(onlinePeerIds, hostPeerId, 0)`；调 `ledger.requestSession` 传齐参数与完整 `meta`（`meta` 含 `roomId, profile, settings: cleanSettings, botCount, seatPlayerIds, roster, genesisSeedHex, initialStateHex, initialStateRootHex, rulesHashHex: PARTY_RULES_HASH_HEX, escrowRef, params, feePlan, minerSlots, continuationGen: 0`）；`activeRoomSession.set(roomId, sessionIdHex)`；调 `onRoomEvent(roomId, 'chain-bank', { subtype:'prepare', sessionIdHex, status:'pending' })`；返回 `getSessionJson(sessionIdHex)`。
      - `submitMinerKey({ sessionIdHex, peerId, minerId, pubkeyHex, phase = 'initial' })`：`phase === 'continue'` 分支在本任务实现完整内存 `continuePlans` 公钥收集（Task 15 只调用）：找 `continuePlans.get(sessionIdHex)` 的 slot 校验 `peerId === slot.ownerPeerId`，校验 `pubkeyHex` 64hex 且不与其他已收 continue 公钥或会话玩家公钥重复，同 `minerId` 不同公钥拒绝，写 `plan.pubkeys[String(minerId)] = pubkeyHex.toLowerCase()` 返回 `{ ok, ready: Object.keys(plan.pubkeys).length === 4 }`。`phase === 'initial'`：校验 `s.status === 'pending'`、`s.meta.minerSlots` 中该 slot `ownerPeerId === peerId`（注意 `minerId` 参数为 slot 的 `id`），调 `ledger.recordPendingMinerKey`，随后 `await` 不需要——同步调 `this.activateSessionIfReady(sessionIdHex)` 并返回 `{ ok: true, ready: 激活结果 }` 或 `{ ok: true, submitted: true }`（统一返回 `{ ok, submitted: true, activated: boolean, sessionIdHex }`）。
      - `submitFee({ sessionIdHex, playerId, pid, feeRecordHex })`：校验 `s.meta.seatPlayerIds[pid] === playerId`（不等抛 403 `FEE_PID_NOT_YOURS`），调 `ledger.recordPendingFeeRecord` 后调 `this.activateSessionIfReady(sessionIdHex)`，返回 `{ ok, submitted: true, activated: boolean, sessionIdHex }`。
      - `activateSessionIfReady(sessionIdHex)`（及手动 activate 调用）：已 `active` 返回 `{ ok:true, ready:true, duplicate:true }`；`s.status !== 'pending'` 抛 409；检查 `pendingMinerKeys` 4 项齐且 `pendingFeeRecords` `R` 项齐否则返回 `{ ok:true, ready:false, missingMinerIds, missingFeePids }`。齐时：为 4 矿工 pubkey 各确保 `ledger` 账户存在（`if (!ledger.getAccount(pk)) ledger.createAccount(pk, { balance: 0n })`）；从 `s.meta` 与 `pendingMinerKeys`/`pendingFeeRecords` 组装 `genesisFields`（按 Spec §10.6 step 6 精确组装，含 `rulesHash: PARTY_RULES_HASH_BYTES`），`genesisPreimage = encodeGenesisPreimage(genesisFields)`，`genesisHashHex = bytesToHex(blake3(genesisPreimage))`；调 `ledger.activateSession`（传 `initialStateHex: s.meta.initialStateHex`）；缓存 `_sessionGenesisCache.set(sid, { genesisPreimageHex, genesisHashHex })`；广播 `{ subtype:'activated', sessionIdHex, status:'active' }`（`onRoomEvent(s.meta.roomId, 'chain-bank', ...)`）；返回 `{ ok:true, ready:true, activated:true, session: getSessionJson(sid) }`。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-bank-core.test.mjs` 写（临时目录注入 `walPath`/`treasuryKeyFile`/`identity`（真实 `IdentityStore`——先读 `src/server/identity.js` 构造参数 `{ file, ... }` 创建并调其创建身份方法 `create`/`register`（`Glob tests/auth.test.mjs` 看现有测试怎么创建 `IdentityStore` 身份）拿真实 `playerId`/`playerSecret`；`onRoomEvent` 收集广播数组；`now` 用可变假时间变量）：
  - `config`：`loadConfig` 与直接 `validateConfig` 对缺 `chainBank`/`rateLimit.chainBank` 的配置补齐默认通过；`applyEnv` 对 `P2P_CHAIN_STAKE_PER_PLAYER` 等覆盖生效；负 stake 校验抛错；`config/default.json` 含合法 `chainBank` 段。
  - `computeMinerSlots`：2 在线 peer（1 玩家 1 观战）→ 2 原生（按字典序 id 0/1）+ 2 房主补位（id 2/3）且 4 `endpointKey` 不同；5 在线 peer 只取前 4 字典序；`continuationGen = 2` 带 `:r2` 后缀且与 `makeEndpointKey` 结果一致。
  - 绑钥与 faucet：正确 `playerSecret` 首次 `bindKey` 得 `welcomeGrant` 且只增 1 条 WAL 事件；错 secret status 401；重复绑定不增发；同日 faucet 第二次 `duplicate:true`，跨 UTC 日可再领；全程 `totalLedgerValueV4` 守恒等于初始铸造额；金库 key 文件重启复用同一 `funderPubkey`。
  - 开局方法级全流程：`R=3, botCount=1`（`N=4`）3 真人 + 1 观战共 4 在线 peer：
    - `createSessionRequest` 返回 `pending` 会话与完整 `plan.feePlan`（房主 `feeCreate + stakePerPlayer` 其余 `stakePerPlayer`），所有玩家余额未动；重复请求同房间抛 `ROOM_CHAIN_SESSION_ACTIVE`。
    - 各矿工 `ownerPeerId` 调 `submitMinerKey`（错 `peerId` 提交抛 403）；各真人本地用 `signFeeRecord` 真实签 `feePlan` 对应项后 `submitFee`（错 `pid` 抛 403，篡改签名 `LedgerError` 且不写 WAL）；最后一条收齐自动激活（`status === 'active'`、真人余额精确扣减、金库减少 `rewardBudget`）。
    - 从 `getSessionJson` 返回的 `genesis` JSON 重组 `genesisFields` 算 `encodeGenesisPreimage` 与 `partyStateRoot` 断言等于 `genesisPreimageHex` 与 `genesisHashHex`/`initialStateRootHex`。
    - 模拟重启（同 `walPath`/`treasuryKeyFile` 新建 `LedgerService` 与 `ChainBank`）：金库 `initialMint` 不重复加钱，`activeSessionForRoom` 恢复原 `active` 会话，`getSessionJson` 的 `genesisHashHex`/`genesisPreimageHex` 与重启前逐字节相等。
  - 入参规范化：`seatPlayerIds` 漏掉房内某在线真人被拒 `SEAT_PLAYER_MISMATCH`；`settings` 非白名单键剥离；`botCount` 使 `N` 超 8 抛错。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-bank-core.test.mjs`
  Expected: FAIL（`chain-bank.js` 不存在或配置校验报错）。
- [ ] **Step 3: 实现配置合并与 `ChainBank` 第一部分**
  按已核实的 `src/server/config.js` 导出结构实现 `DEFAULT_CHAIN_BANK_CONFIG`/`applyEnv`/`validateConfig` 改动，实现 `ChainBank` 本任务方法（模块内导出 `bankError` 供 HTTP 层或测试读取 `.status`/`.code`）。
- [ ] **Step 4: 运行确认通过 + 旧配置测试**
  Run: `node --test tests/chain-bank-core.test.mjs` 加上 `Glob tests/*config*.test.mjs` 与 `tests/auth.test.mjs`
  Expected: PASS（旧 config/auth 测试未改全绿）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short config/ src/server/ tests/ data/`
  Expected: 无仓库 `data/` 新增文件。

### Task 15: `ChainBank` 全链重放结算、天梯幂等、`verifiedPrefixes` 前缀缓存与续链管理

**Files:**
- Modify: `src/server/chain-bank.js`
- Test: `tests/chain-bank-settle-continue.test.mjs`

**Interfaces:**
- Consumes: Task 14 `ChainBank`；Task 4 的 `applyVerifiedBlockToState`（`../chain/client.js`）与 `createPartyEngine`（每次用被验证链自身 `sessionId` 构造）；`ledger.settleSession`/`ledger.continueSession`/`ledger.cancelSession`/`ledger.expireSessions`；`ladder.recordMatch({ matchId, roomId, players, winnerId })`（`src/server/ladder.js:226`）、`LADDER_RULES`（`../shared/ladder.js`）。
- Produces（`ChainBank` 追加方法与内部辅助）：
  - 内部重放上下文构造 `_makeReplayContext(s, playerCount)`：用 `initialState = deserializePartyState?`——通过 `engine.deserializeState(hexToBytes(s.meta ? s.meta.initialStateHex : s.initialStateHex))` 得到初始 `PartyState`；`const engine = createPartyEngine({ sessionId: hexToBytes(sessionIdHex) })`；`genesisHashBytes = s.genesisHash || hexToBytes(...)`；返回 `{ engine, verifyFn: 用缓存 verify(pureVerifyBytes)（本模块建模块级 cachedVerify 复用）, stateObj: { sessionId: hexToBytes(sessionIdHex), playerCount: R, k: (s.meta?.params || s.params).k, minerIds: 委员会矿工 id 数组, minerPubKeys: { id: pubkeyBytes }, confirmedState: initPs, confirmedEpoch: -1, confirmedTipHash: s.genesisHash ? Uint8Array 副本 : blake3(encodeGenesisPreimage(组装genesisFields)), confirmedStateRoot: hexToBytes(s.meta ? s.meta.initialStateRootHex : initialStateRootHex), blocks: [], consecutiveMismatches: 0, anomaly: false, auditTriggered: false, needsSync: false, mismatchThreshold: 5, divergences: [] } }`（`confirmedTipHash` 初值必须为创世哈希 `blake3(encodeGenesisPreimage(genesisFields))`：`active` 会话的 `s.genesisHash` 在 `session_activate` 已存为 `Uint8Array`（`ledger.js:213`），直接 `s.genesisHash.slice()` 即可！与 `ChainClient` 构造器 `this.genesisHash = blake3(genesis.preimage)` 完全一致（因为 `s.genesisHash` 就是激活时 `blake3(genesisPreimage)`），`applyVerifiedBlockToState` 里 `prevStateRoot` 检查用 `confirmedStateRoot` 不直接用 `confirmedTipHash` 做初值链接，所以直接传 `s.genesisHash.slice()` 精确一致）。
  - `submitBlocks({ sessionIdHex, blocks })` → `{ ok, accepted, contiguousHeight, nextEpoch }`：维护 `this.verifiedPrefixes`（`Map` 值 `{ records: [], ctx: _makeReplayContext 的结果（惰性首次创建）, lastBlockAtMs: 0 }`）；校验 `blocks` 数组长度 `1..64`、每项含非空字符串 `headerHex`/`payloadsHex` 数组/`commitsHex` 数组（hex 格式合法）；跳过 `epoch < prefix.records.length` 的已知块（用 `decodeBlockHeader(hexToBytes(b.headerHex)).epoch` 判 epoch）；从第一个 `epoch === prefix.records.length` 的块开始连续验证追加：每块用 `applyVerifiedBlockToState(prefix.ctx.stateObj, recForFn, verifyFn, engine)`（`recForFn = { epoch: h.epoch, view: 0, headerBytes, payloads: b.payloadsHex.map(hexToBytes), commits: b.commitsHex.map(hexToBytes) }`）验证——注意 `stateObj.blocks` 会被 push 块对象，若直接拿 `stateObj.blocks` 当 `prefix.records` 会混淆 hex 字符串与 bytes：做法：`stateObj.blocks` 保持函数内部 push 的内存 block 列表（长度同步等于 `prefix` 高度），另在 `prefix.records`（hex 形式数组）里每成功一块 push 原始 `b`（`{ headerHex, payloadsHex, commitsHex }`），若某块返回 `!res.ok` 则从 `stateObj` 恢复快照（**简单稳妥**：每次验证一块前克隆 `stateObj` 必要字段快照（或直接由于 `applyVerifiedBlockToState` 只在全部检查通过的最后才修改 `confirmedState`/`confirmedEpoch`/`blocks` 等字段——检查 Task 4 实现保证失败路径不改 `confirmedState`/`confirmedEpoch`/`blocks`，只改 `consecutiveMismatches`/`divergences`：在测试失败块被拒后断言 `prefix.records.length` 与 `confirmedEpoch` 不变），失败即 `break` 停止本批后续块）。成功追加 `>0` 块时 `prefix.lastBlockAtMs = this.now()`；上限 `maxEpochs + 8` 块（默认 2408 块），超出不再追加。返回 `{ ok, accepted: 本次净追加块数, contiguousHeight: prefix.records.length - 1, nextEpoch: prefix.records.length }`。
  - `getVerifiedBlocks(sessionIdHex, fromEpoch)` → `{ ok, nextEpoch, blocks }`（`fromEpoch` 整数 `0..1000000` 否则抛 400，从 `prefix.records` 中 `epoch >= fromEpoch`（数组下标即 epoch）slice `fromEpoch, fromEpoch + 100` 返回；无 `prefix` 返回空数组）。
  - `settleSessionWithReplay({ sessionIdHex, endBlockHex, rewards, blocks })` → `{ ok, duplicate, settlement, session, ladderRecorded, ladderSkipped, winnerSeat }`（同步无 `await`）：
    - 先取 `s`（`ledger.sessions.get(sid)` 内部对象或 `ledger.getSession` 视图——需要内部 BigInt 字段所以用 `ledger.sessions.get(sid)` 读取原始字段并注意不要直接外泄）：若 `s.status === 'settled'`：直接 `const r = ledger.settleSession(sid, { endBlock: hexToBytes(endBlockHex), rewards: Array.isArray(rewards) ? rewards : [], headers: [] })`? **注意**已 `settled` 重复调用时 `ledger.settleSession` 幂等分支（`ledger.js:609` `if (this.settlements.has(idemKey))`）在 `idemKey` 匹配时直接返回不检查 `headers`（headers 只在首次非幂等走到 `:661` 才用）！因此重复调用传 `headers: []` 即可走幂等分支返回 `{ ok:true, duplicate:true }`（若不同 tip 会走到 `s.status === 'settled'` 抛 `ALREADY_SETTLED`，映射 409）；返回 `{ ok:true, duplicate:true, settlement: r.settlement, session: ledger.getSession(sid), ladderRecorded:false }` 不重复发派奖（可发一次轻量 `settled` 房间广播让刚刷新的客户端也收到 UI 更新）。
    - 首次结算（`s.status === 'active'`）：
      1. `decodedEnd = decodeEndBlock(hexToBytes(endBlockHex))`（错误抛 400）；校验 `Array.isArray(blocks)` 且 `blocks.length === decodedEnd.lastEpoch + 1`（否则 400 `CHAIN_DISCONTINUITY`）。用 `_makeReplayContext(s, R)` 构造全新 `ctx`（与 `verifiedPrefixes` 独立），用 `ctx.engine` 与 `applyVerifiedBlockToState(ctx.stateObj, ...)` 逐块全量重放验证：任何一块 `!res.ok` 抛 400 `REPLAY_VERIFICATION_FAILED`（附 `res.error`）；收集每次返回的 `lastRes = res`（最后一块的 `{ finished, resultCode, winnerSeat, ... }`）。
      2. 末态一致性：`ctx.stateObj.confirmedTipHash` hex 等于 `decodedEnd.lastBlockHash` hex（`applyVerifiedBlockToState` 把 `confirmedTipHash` 更新为最后块 `headerHash` 故直接比对）；`s.genesisHash` 与 `decodedEnd` 链头匹配已由 `prevStateRoot` 从 `initialStateRoot` 连续链接保证；按各块 `header.proposerId` 统计出块次数构造 `expectedRewards`（`{ minerId, epochs, amount: String(epochs * BigInt(s.params.rewardPerEpoch)) }` 按 `minerId` 升序）与规范化后的请求 `rewards`（转 `{ minerId:Number, epochs:Number(r.epochs || 0), amount:String(r.amount) }` 按 `minerId` 升序）逐项比对一致（否则抛 400 `REWARDS_MISMATCH`）；`decodedEnd.result === 0` 时要求 `lastRes.finished === true` 且 `ctx.engine.winnerSeatOf(ctx.stateObj.confirmedState, 0) === decodedEnd.winnerSeat`（否则抛 400 `WINNER_SEAT_REPLAY_MISMATCH`）；`decodedEnd.result === 2` 要求 `lastRes.finished === true`（`result === 1` 不强制 finished）。
      3. 调 `ledger.settleSession(sessionIdHex, { endBlock: hexToBytes(endBlockHex), rewards, headers: blocks.map(b => b.headerHex) })`。
      4. 若返回 `res.duplicate === false`：按 Spec §10.7 条件计算天梯（`ladderCfg.enabled !== false` 且 `this.ladder` 存在、`decodedEnd.result === 0`、`s.seatPubkeys[winnerSeat]` 非 null、`bindingOwners.get(s.seatPubkeys[winnerSeat])` 得到合法 `playerId`、所有 `seatPubkeys` 非空座位的绑定 `playerId` 去重后 `humans` 长度 `>= LADDER_RULES.minPlayers`、`now() - s.rootActivatedAtMs >= Number(ladderCfg?.minMatchMs || 0)`）：`humans` 每项 `{ playerId, name }`（`name` 从 `s.meta.roster` 中对应真人座位 `name` 取），调 `this.ladder.recordMatch({ matchId: s.rootMatchId, roomId: s.meta?.roomId || '', players: humans, winnerId })`（try/catch 捕获错误存 `ladderError` 不抛出使账本回滚；若因 `dailyPointCap` 为 0 分仍记录算 `ladderRecorded: true` 除非抛错或跳过条件），不满足条件时设 `ladderSkipped` 原因字符串（如 `'BOT_OR_DRAW'`/`'MIN_HUMANS'`/`'MIN_MATCH_DURATION'`/`'LADDER_DISABLED'`）。
      5. 清理 `activeRoomSession`（仅当 `activeRoomSession.get(s.meta?.roomId) === sid` 时删除）；广播 `onRoomEvent(s.meta.roomId, 'chain-bank', { subtype:'settled', sessionIdHex, status:'settled', result: decodedEnd.result, winnerSeat: decodedEnd.winnerSeat, poolPayouts: res.settlement.poolPayouts || [], ladderRecorded })`；返回 `{ ok:true, duplicate: !!res.duplicate, settlement: res.settlement, session: ledger.getSession(sid), ladderRecorded, ladderSkipped, winnerSeat: decodedEnd.winnerSeat }`。
  - `continuePrepare({ sessionIdHex, onlinePeerIds, requesterPeerId, hostPeerId })` → `{ ok, minerSlots, continuationGen }`：要求 `requesterPeerId === hostPeerId`（否则 403 `NOT_HOST`）、`s.kind === 'party' && s.status === 'active'`；`gen = (this.roomContinuationGen.get(roomId) || 0) + 1` 存入 `roomContinuationGen`；`minerSlots = this.computeMinerSlots(onlinePeerIds, hostPeerId, gen)`；`this.continuePlans.set(sessionIdHex, { minerSlots, continuationGen: gen, pubkeys: {}, createdAtMs: this.now() })`；广播 `{ subtype:'continue-prepare', sessionIdHex, status:'active' }` 并返回结果。
  - `getSessionJson` 顶层已有 `continuePlanSummary`：从 `this.continuePlans.get(sid)` 计算 `{ continuationGen, minerSlots, submittedMinerIds, missingMinerIds }`（不存在为 `null`），保证 Task 14 实现预留该方法挂钩时字段齐全（在本任务把 Task 14 `getSessionJson` 的 `continuePlanSummary` 补齐真实值并测试）。
  - `continueSession({ sessionIdHex, requesterPeerId, hostPeerId })`（或签名 `{ sessionIdHex, requesterPeerId, hostPeerId }`，`onlinePeers` 不需要因 `continuePlan` 已存 `minerSlots`）：核 `requesterPeerId === hostPeerId`；`s` 为 `active` `party`；`plan = continuePlans.get(sid)` 存在且 `Object.keys(plan.pubkeys).length === 4`（否则 409 `CONTINUE_PLAN_NOT_READY`）；取 `prefix = verifiedPrefixes.get(sid)`（`records` 默认 `[]`、`lastBlockAtMs` 默认 0），算 `lastProgMs = Math.max(s.activatedAtMs || 0, prefix?.lastBlockAtMs || 0, this.chainBankStartedAtMs)` 要求 `now() - lastProgMs >= cfg.continueMinIdleMs`（否则 409 `CHAIN_NOT_IDLE_LONG_ENOUGH`）且 `now() - (lastContinueAtByRoom.get(roomId) || 0) >= 30000`（否则 409 `CONTINUE_COOLDOWN`）。
    - **commit 前重放**：用 `_makeReplayContext(s, R)` 从 `s.meta.initialStateHex` 完整重放 `prefix.records` 到 `curPs`（全部块重放验证通过），断言 `curPs.core.phase !== 'finished'`（否则 409 `ALREADY_FINISHED_SETTLE_INSTEAD`）。
    - 组装 `prevCredits`：统计 `prefix.records` 各块 header 解码 `proposerId` 次数 `epochs_i`，对 `epochs_i > 0` 的矿工 `m`（`s.miners` 中找对应 `id` 的 `pubkey`）构造 `{ minerId: m.id, pubkey: m.pubkey, epochs: epochs_i, amount: String(BigInt(epochs_i) * BigInt(s.params.rewardPerEpoch)) }`（按 `minerId` 升序）。
    - 新会话 `newSid = bytesToHex(randomBytes(16))`、`newSeedHex = bytesToHex(randomBytes(32))`、`newParams = { ...s.params }`、`newMiners`（按 `id` 0..3 从 `plan.minerSlots` 与 `plan.pubkeys` 映射 `[{ id: slot.id, pubkey: plan.pubkeys[String(slot.id)] }]`）、`newInitialStateHex = bytesToHex(serializePartyState(curPs))`、`newInitialStateRootHex = bytesToHex(partyStateRoot(curPs))`、新 `meta`（`{ ...s.meta, minerSlots: plan.minerSlots, continuationGen: plan.continuationGen, genesisSeedHex: newSeedHex, initialStateHex: newInitialStateHex, initialStateRootHex: newInitialStateRootHex, escrowRef: 'chain-bank:' + newSid, params: newParams }`）、组装 `newGenesisFields`（`players` 从 `s.feeRecordBytesList` 还原 109B `feeRecord`）算 `newGenesisHashHex = bytesToHex(blake3(encodeGenesisPreimage(newGenesisFields)))`；调 `ledger.continueSession(sid, { newSessionId: newSid, newMiners, newParams, newGenesisHash: newGenesisHashHex, newInitialStateRoot: newInitialStateRootHex, newInitialStateHex, prevCredits, newRewardBudget: BigInt(newParams.rewardPerEpoch) * BigInt(newParams 对应 maxEpochs 2400 或 PARTY_DEFAULTS.maxEpochs), newMeta: meta, nowMs: this.now() })`（`newRewardBudget = BigInt(newParams.rewardPerEpoch) * BigInt(PARTY_DEFAULTS.maxEpochs)` 与 `curPs.maxEpochs` 一致——用 `BigInt(curPs.maxEpochs)` 更直接：`BigInt(newParams.rewardPerEpoch) * BigInt(curPs.maxEpochs)` 精确匹配新链 `maxEpochs` 预算上界！）。
    - 提交后清理 `continuePlans.delete(sid)`、`verifiedPrefixes.delete(sid)`、`activeRoomSession.set(roomId, newSid)`、`lastContinueAtByRoom.set(roomId, now())`、缓存新会话 `genesisPreimageHex`/`genesisHashHex`，广播 `{ subtype:'continued', oldSessionIdHex: sid, sessionIdHex: newSid, status:'active' }` 并返回 `getSessionJson(newSid)`。
  - `cancelSession({ sessionIdHex, requesterPeerId, hostPeerId, reason })`：`s.status === 'pending'` 时核 `requesterPeerId === hostPeerId` 后调 `ledger.cancelSession` 并清 `activeRoomSession`、广播 `cancelled`；`s.status === 'active'` 抛 409 `ACTIVE_CANCEL_DISABLED`；已 `cancelled` 幂等返回 `ledger.cancelSession` 结果。
  - `start()`/`stop()` 与 `_sweep()`：`start()` 幂等 `this.timer = setInterval(() => this._sweep(), 30000); this.timer.unref?.();`；`_sweep()` 先记录调用前哪些 sessionId 处于 `pending`/`active`，调 `ledger.expireSessions({ nowMs: this.now(), pendingTtlMs: cfg.pendingTtlMs, activeTtlMs: cfg.activeTtlMs })`，对 `res.expired` 各项若 `activeRoomSession` 匹配该 sid 则删除并广播 `{ subtype:'expired', sessionIdHex, status:'cancelled' }`；清理终态超过 10 分钟的 `verifiedPrefixes` 与超过 120s 未完成的 `continuePlans`；`stop()` `if (this.timer) { clearInterval(this.timer); this.timer = null; }`。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-bank-settle-continue.test.mjs` 写（工具函数用 4 个真实 `MinerNode`（`engine` 传 `createPartyEngine({ sessionId: genesisSessionId })`、`params` 用 `getSessionJson` 返回的创世 `params`）在同步内存网络 + 假时钟下驱动到指定 epoch 或终局，产出真实已确认块 `headerHex`/`payloadsHex`/`commitsHex` 与 ≥3 签名 99B `EndBlock`；另一工具函数直接用 `PartyEngine` 从初始状态生成合法连续自签区块（用 4 矿工中任一合法 proposer 私钥签 header、`payloads` 自造输入重算 `newStateRoot` 使每个 header 的 `newStateRoot` 与 `PartyEngine.execute` 完全一致，proposerId 轮换模拟出块分布）——**用 `PartyEngine` 确定性生成合法连续块**比驱动整个 BFT 网络更快、块数与终局完全可控、且同样能被 `applyVerifiedBlockToState` 与 `ledger.settleSession` 验证通过！做法：对每个 epoch 选 `proposerId`（如按 `(epoch % 4)` 或自定义不等分布 `proposerSeq`）生成 `commitRoot`/`revealRoot`（`computeCommitRoot`/`computeRevealRoot`）与 `headerPreimage` 字段（`version`、`sessionId`、`epoch`、`prevStateRoot`、`commitRoot`、`revealRoot`、`newStateRoot`、`proposerId`）用对应矿工 Ed25519 私钥签名组装 214B `headerBytes`（用 `protocol.js` `signBlockHeader` 或 `encodeBlockHeader`），`exec = engine.execute(ps, { epoch, k, playerPayloads })` 更新 `ps` 至 `finished`（跑真实 `PartyEngine` 棋盘到终局可传 `trophiesToWin: 1` 缩短局数）并在 `finished` 后构造 `aggregateRewards` 与 `EndBlock` 由 ≥3 矿工 `signBytes(encodeEndBlockPreimage)` 签名 `encodeEndBlock`——全程真实密码学与真实状态根！）：
  - **全链重放结算与派奖**：`R=2, N=4`（`trophiesToWin: 1`）跑真实 `PartyEngine` 生成终局 `blocks` 与 3 矿工签名 EndBlock：
    - 先测试三类伪造提交全部被拒且不写账本：① 修改某块 `payloadsHex` 为其他合法编码输入（重放 `newStateRoot` 不符）；② `rewards` 金额篡改 +1（`REWARDS_MISMATCH` 或 `rewardsRoot` 不符）；③ 用同样 3 个矿工私钥给另一个 `winnerSeat`（如把真实胜者座位 0 改成座位 1 的合法 99B `result:0` EndBlock）签名提交 → 被 `WINNER_SEAT_REPLAY_MISMATCH`（或 `REPLAY` 校验）拒绝，账本未派奖、`status` 仍 `active`。这条证明“≥3 矿工串谋伪造 `winnerSeat` 也过不了 ChainBank 重放”！
    - 提交正确 `blocks`/`rewards`/`endBlockHex` 成功：赢家真人或退款 `poolPayouts` 精确入账、矿工获 `rewards` 对应奖励、余预算退金库、`feesCollectedTotal` 增加 `feeCreate`；天梯在 `minMatchMs = 0` 且真人胜时记录 1 次（`matchId === s.rootMatchId`），重复不同成员提交返回 `duplicate:true` 且 `ladder.totalMatches` 不变、`poolPayouts` 不重复发；模拟清理 `verifiedPrefixes` 后重复提交仍幂等 200。另测 `minMatchMs = 60000` 而局时短则 `ladderSkipped === 'MIN_MATCH_DURATION'` 但派奖仍成功；bot 座位夺冠时 `ladderSkipped` 且奖池退真人。全程 `totalLedgerValueV4` 守恒。
  - **`sync-blocks` 与矿工全离线续链**：激活后生成前若干 epoch 合法块 `submitBlocks` 让服务端前缀追平 `H`；混入伪造 `newStateRoot` 块断言不进前缀；推进假时钟超过 `continueMinIdleMs`；非房主调 `continuePrepare`/`continueSession` 抛 403；新房主 `continuePrepare`（模拟部分矿工 `pubkey` 未齐时调 `continueSession` 抛 `CONTINUE_PLAN_NOT_READY`）→ 收齐新矿工 key 后 `continueSession` 成功：新会话 `active`、`playerPool` 原额、真人零二次扣款、`curPs.logicFrame > 0`、旧会话 `continued` 不可再 `settleSession`；新 `getSessionJson` 的 `genesis` JSON 重组 `genesisPreimage` 与 `genesisHashHex` 精确相等；`continue-prepare` 后续链新会话 `blocks` 由新 4 矿工重放继续结算成功一次且 `rootMatchId` 不变天梯只记 1 次、`totalLedgerValueV4` 全程守恒。
  - **过期 sweep 与防手动取消**：`active` 调 `cancelSession` 抛 `ACTIVE_CANCEL_DISABLED`；`pending` 超 `pendingTtlMs` 后 `bank._sweep()` 自动取消并广播 `expired`（玩家未扣款）；`active` 超 `activeTtlMs` 自动全额退各方。`start()`/`stop()` 定时器正确创建与清除。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-bank-settle-continue.test.mjs`
  Expected: FAIL（方法不存在）。
- [ ] **Step 3: 实现 `ChainBank` 第二部分方法**
  按 Interfaces 与 Spec §10.5/§10.7 实现；`verify` 用模块级 `makeCachedVerify(pureVerifyBytes)` 共享加速重放验签；天梯 `name` 从 `s.meta.roster` 取；补 `getSessionJson` 的 `continuePlanSummary` 真实输出。注意 `LedgerService.getAccount`/`sessions` 访问内部字段时保持只读不改原对象。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test tests/chain-bank-settle-continue.test.mjs tests/chain-bank-core.test.mjs`
  Expected: PASS。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/server/chain-bank.js tests/chain-bank-settle-continue.test.mjs data/`
  Expected: 仅预期文件，`data/` 干净。

### Task 16: `http-app.js` 挂载 `/api/chain/bank/*` 路由与 M3 出口

**Files:**
- Modify: `src/server/http-app.js`（`readJsonBody` `:168-190` 增 `maxBytes` 参数、惰性 `ChainBank` 单例与 `close()` 清理、路由分发挂载 `/api/chain/bank/`）
- Test: `tests/chain-bank-http.test.mjs`

**Interfaces:**
- Consumes: `ChainBank`（Task 14–15 方法）；`http-app.js` 闭包内已核实的 `authenticateForApi`、`authenticate`、`checkRate`、`peerKey`、`rooms`、`identities`（`IdentityStore` 实例变量名）、`ladder`、`readJsonBody`、`sendJson`、`RoomError`、`close`（`:814-826`）、返回对象（`:828` `return { server, rooms, limiter, config, ladder, identities, close, log };`）。
- Produces:
  - `readJsonBody(req, { allowPlain = false, maxBytes = config.limits.maxBodyBytes } = {})`：内部 `:179` `size > config.limits.maxBodyBytes` 改为 `size > maxBytes`（默认参数保持 `config.limits.maxBodyBytes`，既有调用零行为变化）。
  - `http-app.js` 顶部 import `ChainBank` 与 `DEFAULT_CHAIN_BANK_CONFIG`（或依赖 `config` 已合并）；`createApp` 闭包内声明 `let chainBankSingleton = null;`，函数 `getChainBank()`：`config.chainBank?.enabled === false` 时抛 `RoomError(503, 'CHAIN_BANK_DISABLED', ...)`；为空时 `new ChainBank({ config, now, identity: identities, ladder, onRoomEvent: (roomId, type, payload) => { const room = rooms.getRoom(roomId); if (room) rooms.addMessage(room, null, null, type, payload); } })` 并 `bank.start()`；`close()` 在 `return Promise.all` 前执行 `if (chainBankSingleton) { chainBankSingleton.stop(); chainBankSingleton = null; }`；`createApp` 返回对象加 getter `get chainBank() { return chainBankSingleton; }`。
  - 统一错误映射：路由块外层 `try/catch` 捕获后：若是 `RoomError` 直接 `throw err` 交现有错误处理；若 `err.status` 存在则 `throw new RoomError(err.status, err.code || 'BANK_ERROR', err.message)`；若是 `LedgerError`（`err.code` 存在）映射状态码（如 `ALREADY_SETTLED`/`KEY_ALREADY_BOUND`/`SESSION_EXISTS`/`FEE_ALREADY_SUBMITTED`/`MINER_KEY_LOCKED` → 409，`BAD_FEE_SIG` → 401，其余默认 400）抛 `new RoomError(status, err.code, err.message)` 走 `http-app` 既有 JSON 错误格式（先确认 `http-app` 对 `RoomError` 的错误 JSON 字段名与 HTTP 状态写出方式，沿用即可，测试按现有 `RoomError` 响应 JSON 断言 `error`/`code` 字段——先看一处现有错误处理代码确定字段名再写测试断言）。限流：`checkRate(req, res, 'chainBank', key)` 返回 false 时已发送 429 直接 `return`（沿用 `http-app` 现有 `if (!checkRate(...)) return;` 模式）。
  - 带 `:id` 会话操作路由的统一房间一致性前置校验（防跨房间 IDOR）：所有 `authenticateForApi` 后处理 `/session/:id/...` 的路由先取 `const info = bank.getSessionJson(id)` 并断言 `info.roomId === room.id`（不等抛 403 `SESSION_ROOM_MISMATCH`），再调对应 `bank` 方法（`bank.getSessionJson` 已包含 `roomId`）。
  - 路由挂载清单（前缀 `/api/chain/bank`，方法与参数与 Spec §10.6 一致，全部放在静态文件与 404 兜底**之前**）：
    1. `POST /register-key`：先读 body（普通 64KB 上限足够），`bank.identity`/`identities.authenticate(body.playerId, body.playerSecret)` 校验（失败 401，抛 `RoomError(401, 'UNAUTHORIZED', ...)`）；若请求有 Bearer token 或 `body.token` 则 `authenticate(req, { body })` 并校验 `peer.playerId === body.playerId`（不等 401）；`checkRate(req, res, 'chainBank', 'bind:' + String(body.playerId || ''))`（限流在验 secret 后避免被未鉴权洪泛耗尽他人绑钥桶：未带 token 走 `'ip'` 桶 `checkRate(req, res, 'ip')` 也加一道）；调 `bank.bindKey(...)` 返回结果。
    2. `GET /account?playerId=`（公开 `bank.accountView`）与 `GET /my-account`（`authenticateForApi` 后 `bank.accountView(peer.playerId)`）。
    3. `POST /faucet`：`authenticateForApi` + `checkRate(..., 'chainBank', peerKey(peer))` → `bank.claimDailyFaucet(peer.playerId)`。
    4. `POST /session/request`：`authenticateForApi` + 限流 + `room.hostPeerId === peer.peerId` 校验 → `bank.createSessionRequest({ roomId: room.id, onlinePeers: [...room.peers.values()].map(p => ({ peerId: p.peerId, playerId: p.playerId, role: p.role || 'player', name: p.name })), hostPlayerId: peer.playerId, hostPeerId: peer.peerId, seatPlayerIds: body.seatPlayerIds, botCount: Number(body.botCount), settings: body.settings || {}, profile: body.profile || 'online' })`。
    5. `GET /session/:id`（公开 `bank.getSessionJson`，`:id` 匹配 32hex 正则，其他不匹配落到 404）。
    6. `POST /session/:id/miner-key`：`authenticateForApi` + 房间一致 → `bank.submitMinerKey({ sessionIdHex: id, peerId: peer.peerId, minerId: Number(body.minerId), pubkeyHex: body.pubkeyHex, phase: body.phase === 'continue' ? 'continue' : 'initial' })`。
    7. `POST /session/:id/submit-fee`：`authenticateForApi` + 房间一致 → `bank.submitFee({ sessionIdHex: id, playerId: peer.playerId, pid: Number(body.pid), feeRecordHex: body.feeRecordHex })`。
    8. `POST /session/:id/activate`：`authenticateForApi` + 房间成员 → `bank.activateSessionIfReady(id)`（手动幂等激活兜底）。
    9. `POST /session/:id/cancel`：`authenticateForApi` + 房间一致 → `bank.cancelSession({ sessionIdHex: id, requesterPeerId: peer.peerId, hostPeerId: room.hostPeerId, reason: typeof body.reason === 'string' ? body.reason : 'cancelled' })`。
    10. `POST /session/:id/settle`：`authenticateForApi` + 房间一致 + `checkRate(..., 'chainBank', peerKey(peer))` → `readJsonBody` 传 `{ maxBytes: (config.chainBank && config.chainBank.maxSettleBodyBytes) || 8388608 }` → `bank.settleSessionWithReplay({ sessionIdHex: id, endBlockHex: body.endBlock, rewards: body.rewards, blocks: body.blocks })`。（确认 `http-app` 中 `body` 是在各路由分支内 `await readJsonBody(req)` 读取的：`:296,319...` 各 handler 内分别调用 `readJsonBody(req)` 已证实，所以本分支单独传 `maxBytes` 不会与上游重复读取冲突。）
    11. `POST /session/:id/sync-blocks`：`authenticateForApi` + 房间一致 → body 上限 `{ maxBytes: (config.chainBank && config.chainBank.maxSyncBodyBytes) || 2097152 }` → `bank.submitBlocks({ sessionIdHex: id, blocks: body.blocks })`。
    12. `POST /session/:id/continue`：`authenticateForApi` + 房间一致 → `bank.continueSession({ sessionIdHex: id, requesterPeerId: peer.peerId, hostPeerId: room.hostPeerId })`。
    13. `POST /session/:id/continue-prepare`：`authenticateForApi` + 房间一致 → `bank.continuePrepare({ sessionIdHex: id, onlinePeerIds: [...room.peers.keys()], requesterPeerId: peer.peerId, hostPeerId: room.hostPeerId })`（`room.peers` 是 Map 键为 `peerId`——`rooms.js` `room.peers.get(...)`/`room.peers.values()` 已证实是 `Map`）。
    14. `GET /active-session?roomId=`（公开只读 `bank.activeSessionForRoom(roomId)`）。
    15. `GET /session/:id/blocks?fromEpoch=`（公开只读 `bank.getVerifiedBlocks(id, fromEpoch)`）。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-bank-http.test.mjs` 用 `http-app.js` `createApp`/`listen`（`http-app.js:75,835` 导出签名已核实：`createApp(config, { logger, now, secret })` 返回 `{ server, close, ... }`，`listen(app, { port, host })`）启动真实 HTTP 服务（先读一个现有使用 `createApp` 的测试文件如 `tests/auth.test.mjs` 看启动和建房/入房 HTTP 请求格式后照搬其 `fetch` 辅助）：
  - 环境隔离：临时目录放 `chainBank.walFile`/`treasuryKeyFile` 与 `identity.file`、`ladder.file`；`config` 深拷贝 `config/default.json` 改上述路径、`ladder.minMatchMs = 0`；`t.after` `await app.close()` 后删临时目录。
  - 走完整 HTTP 流程：建房 + 多客户端加入（拿各自 Bearer token 与 `playerId`）→ 各真人 `register-key`（正确 secret 200、错 secret 401、重复注册不增发）→ `my-account` 查余额 → 房主 `session/request`（非房主调 403）→ 矿工 `miner-key`（非 `ownerPeerId` token 提交 403/400）→ 真人 `submit-fee`（代他人 `pid` 提交被拒；收齐自动 `active`）→ `GET /session/:id` 含 `genesis`/`genesisHashHex`。
  - **body 大小上限测试**：构造 `settle` 合法请求使其 JSON body **超过 100KB（> 65,536 默认上限）但 < `maxSettleBodyBytes`**（用 `PartyEngine` 生成足够多的连续合法块（约 180+ epoch）让 `blocks` JSON 超过 70KB，用真实矿工私钥签 `EndBlock` 提交）：返回 **200** 结算成功，**绝不返回 413**；同时向 `POST /register-key` 提交 100KB 的 `playerSecret` 字符串验证普通路由仍返回 **413**（全局上限未放宽）。
  - 跨房间 IDOR：用户在 B 房间拿 token 去调 A 房间的 `/session/:id/submit-fee` 或 `/settle` 返回 403（且不产生任何 WAL/余额变动）。
  - 幂等派奖：两个客户端并发 `Promise.all` 提交同一合法 `settle` 均 HTTP 200 且一个 `duplicate:false` 一个 `duplicate:true`、各账户只入账一次。
  - 限流：单独起一个 `rateLimit.chainBank = { capacity: 2, refillPerSec: 0.01 }` 的 app，同一 `peer` 连续请求 `faucet` 触发 429 且响应带 `retry-after` 头（429 不抛未处理异常）。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-bank-http.test.mjs`
  Expected: FAIL（路由 404 不存在）。
- [ ] **Step 3: 实现 `http-app.js` 路由与单例/关闭钩子**
  按 Interfaces 实现；先读 `http-app.js` 主请求 handler 的路由匹配与错误捕获结构（`:285-340` 与文件末尾错误处理段）确保新分支风格、URL query 解析（现有如何拿 `searchParams` 照搬）和错误 JSON 格式完全一致。
- [ ] **Step 4: 运行新 HTTP 测试与旧服务端测试回归**
  Run: `node --test tests/chain-bank-http.test.mjs tests/chain-bank-core.test.mjs` 加上现有 `tests/auth.test.mjs` 与 `Glob tests/*ladder*.test.mjs` 及 `Glob tests/*rate*.test.mjs`
  Expected: 全部 PASS。
- [ ] **Step 5: M3 出口全量门禁与 `docs:check` 同步（不 commit）**
  - `npm test` 生成新鲜 `.test-summary.json`，按 Global Constraints 同步白名单数（仍 `35`）与全部测试计数。
  - Run: `npm test && npm run test:chain && npm run lint && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm run docs:check`
  Expected: 全退出码 0；`ls data` 与运行前一致（无 `chain-bank*` 文件）；`git status --short` 无意外文件与 commit。

---


## Milestone M4：Chain Web Worker、多矿工路由、会话门面与默认链原生集成

> M4 出口（Task 23 末尾）必须达到：路由/矿工宿主/玩家驱动/`PartyWorkerHost`/`ChainPartySession` 单测全绿（含 0 矿工纯玩家输入进链与私钥不出站断言），`BROWSER_CHAIN_FILES` 共 **39** 项且 `npm run build:site` 成功，真实无头 Chrome 多页 `npm run e2e:chain-party` 通过，迁移后的 `npm run e2e:browser` 与 CI 内全部其他 E2E 通过，`npm test`/`lint`/typecheck/`docs:check` 全绿（白名单 39）。

### Task 17: 端点路由与多矿工网络隔离 `src/chain/party-router.js`

**Files:**
- Create: `src/chain/party-router.js`
- Modify: `src/shared/browser-chain-files.js`（追加 `'party-router.js'`）
- Test: `tests/chain-party-router.test.mjs`

**Interfaces:**
- Consumes: 零 Node 依赖纯 JS（如需 `bytes` 工具从 `./bytes.js` import）。
- Produces:
  - `makeEndpointKey({ ownerPeerId, minerId, isFallback, hostPeerId, continuationGen = 0 })` → string：
    - `isFallback` true：`'m:' + (hostPeerId || ownerPeerId) + ':local:' + minerId`；false：`'m:' + ownerPeerId + ':s' + minerId`；当 `continuationGen > 0` 时末尾追加 `':r' + continuationGen`（服务端 `ChainBank.computeMinerSlots` 直接 import 本函数复用）。
  - `isChainEnvelope(data)` → `boolean`（`!!data && typeof data === 'object' && data.__pc === 1`）。
  - `class VirtualMinerMesh`：
    - `constructor(router, localEndpointKey)`；属性 `peerId`（= `localEndpointKey` 字符串）、`hostPeerId = null`、`router`、`localEndpointKey`、`listeners`（内部 `Set`）。
    - `subscribe(listener)` → `() => void`（幂等取消函数）。
    - `sendTo(targetEndpointKey, env, opts)` → `Promise<boolean>`（委托 `this.router.sendFrom(this.localEndpointKey, targetEndpointKey, env, opts)`）。
    - `deliverInbound(fromEndpointKey, env, via = 'p2p')`（遍历 listeners 快照调用 `listener('message', { data: env, from: fromEndpointKey, via })`）。
    - `emitLink(linkPeerId, open)`（调用 `listener('link', { peerId: linkPeerId, open })`）。
  - `class MinerBusRouter`：
    - `constructor({ onRemoteSend = null } = {})`；实例字段 `sessionIdHex = null`、`endpointOwners = {}`、`meshes = new Map()`、`onRemoteSend`。
    - `register(mesh)`（同 `localEndpointKey` 重复注册抛 `Error`）、`unregister(endpointKey)`、`get(endpointKey)`、`has(endpointKey)`、`localEndpointKeys()`（返回字符串数组）。
    - `setEndpointOwners(mapObj)`（`this.endpointOwners = { ...mapObj }`）。
    - `sendFrom(fromEndpointKey, toEndpointKey, env, opts)` → `Promise<boolean>`：
      - 若 `toEndpointKey === fromEndpointKey` 返回 `Promise.resolve(false)`（自环保护）；若 `this.meshes.has(toEndpointKey)`：`queueMicrotask(() => this.meshes.get(toEndpointKey).deliverInbound(fromEndpointKey, env, 'local-ipc'))` 异步非重入投递并返回 `Promise.resolve(true)`。
      - 否则查 `const owner = this.endpointOwners[toEndpointKey]`，有 `owner` 且 `typeof this.onRemoteSend === 'function'` 时：构造 `{ __pc: 1, k: 'cfrag', sid: this.sessionIdHex, fromEp: fromEndpointKey, toEp: toEndpointKey, env }` 调用 `this.onRemoteSend(owner, envelope)` 并返回 `Promise.resolve(true)`；查不到目标返回 `Promise.resolve(false)`。
    - `deliverRemoteEnvelope(envelope)` → `boolean`：校验 `isChainEnvelope(envelope) && envelope.k === 'cfrag'` 且 `this.meshes.has(envelope.toEp)`，满足时调 `target.deliverInbound(envelope.fromEp, envelope.env, 'p2p')` 与 `target.emitLink(envelope.fromEp, true)` 并返回 `true`；否则返回 `false`（绝不转发、绝不投给其他本地矿工）。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-party-router.test.mjs` 写：
  - `makeEndpointKey` 各形态与 `continuationGen` 后缀精确字符串相等断言；`isChainEnvelope` 边界测试。
  - 真实 `MeshChainTransport` 多实例隔离：创建 4 个 `VirtualMinerMesh` 分别挂 4 个 `MeshChainTransport`（`mesh` 传各 `VirtualMinerMesh`，`localId` 传 `minerId` 0..3，`peerIds` 传 `{0:ep0,1:ep1,2:ep2,3:ep3}`，`transport` 默认 `autoAttach: true` 自动 `subscribe` 各 mesh，`onMessage` 收集 `(bytes, fromId)`；`useHostBroadcast: false`）：从 `transport0` 发送超过 `chunkBytes` 的长消息（构造 5KB 字节迫使分片）给矿工 2，同时矿工 2 回发另一条多片消息给矿工 0，并让一个同 `ownerPeerId` 的不同 `endpointKey` 本地矿工 `epLocal2` 也收消息——把所有分片经 `router`/`deliverInbound` **交错顺序**投递，断言接收 `onMessage` 收到完整无误的字节流且 `fromId`（若直接走 transport `receive` 不反查 minerId 则用 minerId 映射查 `peerId` 对应逻辑 id）对应正确发送矿工、`transport` 的 `_stats.droppedMessages`/`invalidFragments` 不异常增长。另外直接测 `MinerBusRouter` 作为 `VirtualMinerMesh` 底层（`sendTo` 走 `router.sendFrom`）时同 `ownerPeerId` 不同 `endpointKey` 互发不被当作 `selfPeerId` 过滤（`MeshChainTransport` 的 `selfPeerId` 因 `peerIds[localId]` 各自不同而互不碰撞）。
  - **非重入与 FIFO 断言**：用计数器 `let depth = 0` 在 listener 中记录 `depth`：外层 `depth++; router.sendFrom(...); depth--;` 时 listener 在 microtask 执行故读到 `depth === 0`；连续发 3 条消息按 1,2,3 顺序到达。
  - `deliverRemoteEnvelope` 防环：`toEp` 不在本地 `meshes` 时返回 `false`，`onRemoteSend` 不被调，本地 listener 全未触发；远端目标跨 Worker 发送时 `onRemoteSend` 收到正确 `(ownerPeerId, { __pc:1, k:'cfrag', fromEp, toEp, env })` 参数。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-router.test.mjs`
  Expected: FAIL（`party-router.js` 不存在）。
- [ ] **Step 3: 实现 `party-router.js`**
  按 Interfaces 实现纯 JS 与完整 JSDoc（`env` 类型为普通对象 `Record<string, any>`，避免 TS 严格类型报错）。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test tests/chain-party-router.test.mjs && npm run lint`
  Expected: PASS，lint 通过。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/chain/party-router.js src/shared/browser-chain-files.js tests/chain-party-router.test.mjs`
  Expected: 仅预期文件。

### Task 18: 本页矿工集合 `LocalMinerSet`（`src/chain/party-miner-host.js`）

**Files:**
- Create: `src/chain/party-miner-host.js`
- Modify: `src/shared/browser-chain-files.js`（追加 `'party-miner-host.js'`）
- Test: `tests/chain-party-miner-host.test.mjs`

**Interfaces:**
- Consumes: `MinerRuntime`（`./miner-runtime.js`）、`VirtualMinerMesh`（`./party-router.js`）、`PHASE`（`./consensus-config.js`）、`keyPairFromSeed`/`signBytes`（`./keys-pure.js`）、`bytesToHex`（`./bytes.js`）。
- Produces `export class LocalMinerSet`：
  - `constructor({ router, verify, clock, transportOptions = {} })`；实例字段：`router`、`verify`、`clock`、`transportOptions`、`slots = new Map()`、`seeds = new Map()`（`id -> Uint8Array(32)`）、`pubkeys = new Map()`、`meshes = new Map()`、`runtimes = new Map()`、`genesis = null`、`genesisBytes = null`、`started = false`。
  - `assignMiners(slots, { reset = false } = {})` → `[{ id, pubkeyHex, endpointKey, isFallback }]`（按 `id` 升序返回）：`reset` 时先 `closeAll()`；校验每项 `id` 整数 `0..3`、`endpointKey` 非空字符串；已存在的 `id` 幂等保留；新 `id` 用 `globalThis.crypto.getRandomValues(new Uint8Array(32))` 生成 seed，存 `seeds`/`pubkeys`/`slots`，建 `VirtualMinerMesh` 存入 `meshes` 并 `router.register(mesh)`；返回全部 `slots` 的公钥描述视图（**不含 `seed`**）。
  - `adoptPreparedMiners(entries)` → `[{ id, pubkeyHex, endpointKey, isFallback }]`（续链无缝换链用）：参数 `entries` 为 `[{ slot: { id, isFallback, endpointKey }, seed: Uint8Array(32), pubkeyHex: string }]`；调用前要求当前 `runtimes.size === 0`（调用方先 `closeAll`），为每条直接填入 `slots`/`seeds`/`pubkeys` 并把对应新建 `VirtualMinerMesh` 注册进 `router` 与 `meshes`，**不重新生成随机密钥**（保证装载的私钥正是 `continue` 时已上报给 ChainBank 新创世的公钥对应私钥），返回与 `assignMiners` 同格式的公钥视图（不含 `seed`）。
  - `signGenesisPreimage(preimageBytes)` → `[{ minerId, sigHex }]`（对每个 `seeds` 条目用 `signBytes(seed, preimageBytes)` 签名，按 `minerId` 升序）。
  - `startRuntimes(genesis, genesisBytes, { engineFactory, endpointMap, onBlock = null, onEndBlock = null, transportOptions = {} })` → `void`（幂等：`this.started` 为 true 直接返回；校验 `endpointMap` 含键 `0,1,2,3` 且对每个本页 slot 有 `endpointMap[slot.id] === slot.endpointKey` 否则抛错）：
    - 对每个本页 slot（令 `const seedBytes = this.seeds.get(slot.id)`）创建 `new MinerRuntime({ id: slot.id, genesis, sign: (message) => signBytes(seedBytes, message), verify: this.verify, mesh: this.meshes.get(slot.id), peerIds: endpointMap, localPeerId: slot.endpointKey, clock: this.clock, autoTick: false, replayPeerUpOnStart: true, transportOptions: { useHostBroadcast: false, reliable: true, ackTimeoutMs: 180, ackMaxRetries: 4, relayFallbackOnRetry: false, ...this.transportOptions, ...transportOptions }, nodeOptions: { startBarrier: true, barrierSettleMs: 120, barrierHeartbeatMs: 50, barrierTimeoutMs: 8000, engine: engineFactory(), finalityStorage: null, onBlock: (b) => onBlock && onBlock(b, slot.id), onEndBlock: (b) => onEndBlock && onEndBlock(b, slot.id) } })`，调 `rt.start(this.clock())` 存 `this.runtimes`；保存 `genesis`/`genesisBytes`、置 `started = true`；对每个非本矿工自身的 `endpointMap` `endpointKey` 在对应本页 mesh 调 `emitLink(ep, true)`（若该 `ep` 是本页另一个 mesh 也 emit 一次其自身可达链路）。
  - `handleMessageBytes(bytes, fromId = null)` → 对每个本地 `rt` 调 `rt.node.handleMessage(bytes.slice(), fromId)`（包 try/catch 防单个畸形帧抛错影响其他矿工？`MinerNode.handleMessage` 内部对无效消息已捕获计数，外层调用直接用 try/catch 保护并累计 `this.inboundErrors` 计数即可）。
  - `tick(nowMs)` → 对每个 `rt` 调 `rt.tick(nowMs)`（`MinerRuntime.tick` 内部自动 `transport.prune(t)`）。
  - `bestChainRecords()` → 取 `runtimes` 中 `rt.node.chain.length` 最大的链映射返回 `[{ epoch: b.epoch, view: b.view, headerHex: bytesToHex(b.headerBytes), payloadsHex: b.payloads.map(bytesToHex), commitsHex: b.commits.map(bytesToHex) }]`（无运行时返回 `[]`）。
  - `finalEndBlockHex()` → 首个非空 `rt.node.endBlockFinal` 的 hex 或 `null`；`chainHeight()` → 最大 `node.chain.length`；`allDone()` → `runtimes.size > 0 && 每个 node.phase === PHASE.Done`。
  - `independentCount` getter（`slots` 中 `!isFallback` 数）、`fallbackCount` getter（`isFallback` 数）、`size` getter（`runtimes.size` 或已分配 `slots.size`——未启动时 `assignMiners` 后 `slots.size` 准确，用 `slots.size` 作已分配数）。
  - `closeAll()` → 对每个 `rt` 调 `rt.close()`，从 `router` `unregister` 本集合 mesh，`for (const s of this.seeds.values()) s.fill(0)` 后清空 `seeds`/`runtimes`/`meshes`/`slots`/`pubkeys`，`started = false`。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-party-miner-host.test.mjs` 写：
  - `assignMiners` 返回 JSON 字符串不含内部 `seeds.get(id)` hex（零私钥泄漏）；同 id 重复 `assignMiners` 幂等公钥不变；`reset: true` 后旧 seed 已被 `fill(0)` 且生成的新公钥不同。
  - 真实 BFT 收敛测试：两个 `LocalMinerSet`（集合 A 分配 miner `0`（原生）与 miner `2,3`（补位）共 **3 个同页矿工实例**，集合 B 分配 miner `1` 共 1 个实例），各配一个 `MinerBusRouter`（router A 的 `onRemoteSend` 把外层 `cfrag` 信封经 `queueMicrotask` 转发给 router B 的 `deliverRemoteEnvelope`，router B 同理转 A，并把 `endpointOwners` 按 `ep → 'hostA'/'hostB'` 设置好使远端目标查得到 owner），用确定性 mock N 引擎或 `PartyEngine` 构造 4 矿工创世（玩家 2 个 `pid` 或 mock 无 TX 时也能产空块推进 epoch），`startRuntimes` 启动两边后用假时钟循环 `now += 20` 调两边 `tick(now)` 并把 microtask 排空（测试用 `await new Promise(r => setImmediate(r))` 每若干 tick 清一次队列），推进约 2–3 秒模拟时间后断言**两边 4 个矿工节点 `node.chain.length >= 2`、各节点 tip `stateRoot` hex 一致且本页 3 个实例 `selfPeerId` 各不相同且等于各自 `endpointKey`**（证明同页 3 个 `MeshChainTransport` 多实例分片/ACK/自过滤完全不串！）。
  - `closeAll` 后 `router` 中本集合 mesh 全部注销、`seeds.size === 0`、`runtimes.size === 0`。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-miner-host.test.mjs`
  Expected: FAIL（`party-miner-host.js` 不存在）。
- [ ] **Step 3: 实现 `LocalMinerSet`**
  按 Interfaces 实现（`MinerRuntime` 参数按 `miner-runtime.js:90-98` 逻辑传 `sign: (message) => signBytes(seedBytes, message)` 与 `verify` 而不传 `keyPair`，直接绑定该实例 `seeds` 中的字节闭包；`nodeOptions` 中的 `onBlock`/`onEndBlock` 通过 `MinerRuntime` 的 `extraNodeOptions` 透传给 `MinerNode`）。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test tests/chain-party-miner-host.test.mjs tests/chain-party-router.test.mjs`
  Expected: PASS（含 1 页 3 矿工 + 另 1 页 1 矿工跨集合完整 BFT 收敛）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/chain/party-miner-host.js tests/chain-party-miner-host.test.mjs src/shared/browser-chain-files.js`
  Expected: 仅预期文件。

### Task 19: 玩家 commit/reveal 打包驱动 `PartyPlayerDriver`（`src/chain/party-player-driver.js`）

**Files:**
- Create: `src/chain/party-player-driver.js`
- Modify: `src/shared/browser-chain-files.js`（追加 `'party-player-driver.js'`）
- Test: `tests/chain-party-player-driver.test.mjs`

**Interfaces:**
- Consumes: `protocol.js` 的 `computeCommitHash`、`signTxCommit`、`signTxReveal`；`blake3`；`bytes.js`（`utf8`/`bytesToHex`）；`keys-pure.js`（`signBytes`）；`bytesEqual`（`./bytes.js`）。
- Produces:
  - `computePartyTxPair({ sessionId, epoch, playerId, payloadBytes, seed, nonce16 = null })` → `{ nonce, commit32, commitTxBytes, revealTxBytes }`：`nonce` 用传入 16B 或 `blake3(utf8('pummel.party.nonce.v1:' + bytesToHex(sessionId) + ':' + epoch + ':' + playerId)).slice(0, 16)`；`commit32 = computeCommitHash(sessionId, epoch, playerId, payloadBytes, nonce)`；`sign = (m) => signBytes(seed, m)`；`signTxCommit({ sessionId, epoch, playerId, commit: commit32 }, sign)` 与 `signTxReveal({ sessionId, epoch, playerId, payload: payloadBytes, nonce }, sign)`。
  - `export class PartyPlayerDriver`：
    - `constructor({ pid, seed, chainClient, buildPayload, sendTx, params, retryIntervalMs = 45, maxCommitSends = 4, revealDelayMs = null, maxRevealSends = 3 })`：`buildPayload(epoch, psBase, driver)` 返回 `{ payloadBytes, takenOps }`；`sendTx(txBytes, kind, meta)`（`kind` `'commit'|'reveal'`，`meta` `{ epoch, playerId: pid }`）；公开字段 `pid`、`pendingBoardOps = []`、`maskRing = []`、`finished = false` 与内部计时状态。
    - `get nextEpoch()` → `this.chainClient.nextEpoch`。
    - `enqueueBoardOps(ops)` → push 进 `pendingBoardOps`，超过 16 时从头丢弃最旧项。
    - `pushMaskSample(mask, atMs)` → 整数 `0..31` 时 push `{ atMs, mask }` 到 `maskRing` 并截断最近 32 条。
    - `tick(nowMs)`（严格按 Spec §8.7 与以下精确规则）：
      1. 若 `finished` 返回；若 `chainClient.blocks.length && chainClient.blocks[chainClient.blocks.length - 1].finished` 置 `finished = true` 返回。
      2. `epoch = this.chainClient.nextEpoch`；若 `this._plannedEpoch !== epoch`：调 `buildPayload(epoch, this.chainClient.confirmedState, this)` 得 `{ payloadBytes, takenOps }`；若 `takenOps` 是非空数组且它就是 `this.pendingBoardOps` 的前缀元素（检查 `takenOps.every((x, i) => this.pendingBoardOps[i] === x)` 或宿主保证直接传 `this.pendingBoardOps.slice(0, n)`——统一约定 `buildPayload` 返回的 `takenOps` 总是 `this.pendingBoardOps.slice(0, n)` 新数组，driver 直接 `this.pendingBoardOps.splice(0, takenOps.length)` 移除）→ splice 移除出队；调 `computePartyTxPair` 存 `_pair`/`_lastPayloadBytes`，记录 `_plannedEpoch = epoch`、`_takenOps = takenOps || []`、`_commitFirstAt = nowMs`、`_lastCommitAt = null`、`_commitSends = 0`、`_revealSends = 0`、`_lastRevealAt = null`，随后在本 tick 立即执行第 3 步发送首次 commit。
      3. 同 epoch 内：若 `nowMs - this._commitFirstAt < this.params.wcMs` 且 `_commitSends < maxCommitSends` 且（`_lastCommitAt === null || nowMs - _lastCommitAt >= retryIntervalMs`）→ `sendTx(this._pair.commitTxBytes.slice(), 'commit', { epoch, playerId: this.pid })` 并更新 `_commitSends++`/`_lastCommitAt = nowMs`；reveal 条件：`nowMs - this._commitFirstAt >= (this.revealDelayMs ?? Math.max(30, Math.round(this.params.wcMs * 0.55)))` 且 `_revealSends < maxRevealSends` 且（`_lastRevealAt === null || nowMs - _lastRevealAt >= 60`）→ `sendTx(this._pair.revealTxBytes.slice(), 'reveal', ...)` 更新计数。
    - `notifyConfirmedBlock(block)`：当 `block && block.epoch === this._plannedEpoch` 时：取 `block.payloads && block.payloads[this.pid]`，若 `bytesEqual(payload, this._lastPayloadBytes)`（其中 `payload` 是 `Uint8Array`）则采用成功不回补，否则若 `_takenOps.length` 则 `this.pendingBoardOps = this._takenOps.concat(this.pendingBoardOps).slice(0, 16)` 回补；重置 `_plannedEpoch = null`（使下次 tick 按已前进的 `nextEpoch` 重新规划；若因 gap 导致 `nextEpoch` 尚未超过该 epoch——`chainClient` 只有在连续无 gap 应用时才确认该块，故 `nextEpoch` 必已前进，安全）。对 `block.epoch < this._plannedEpoch` 的旧补块忽略不动当前计划。
    - `reset()`：重置 `_plannedEpoch = null`、`_pair = null`、`_takenOps = []`、计时归零、`finished = false`（保留 `pendingBoardOps`）。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-party-player-driver.test.mjs` 写：
  - `computePartyTxPair`：用 `decodeTxCommit`/`decodeTxReveal` 解码，`playerId = 5`（>1）字段/`payload`/`nonce` 正确，公钥 `verifyBytes` 验 `sig` 有效；同参两次字节逐字节相等。
  - 驱动时序（假 `now` 变量 + `sendTx` 调用数组 + stub `chainClient`）：
    - `t=0` tick 发 1 次 commit、0 次 reveal；`t=10` 不发；`t=50` 发第 2 次 commit；`revealDelayMs` 后首次发 reveal 且其 `payload` 与 commit 对应一致；commit 总数不超 `maxCommitSends`。
    - epoch 未确认期间 `enqueueBoardOps` 加新动作后多次 tick：所有发出 commit 字节与第一次 commit 逐字节相等（不中途换 payload/nonce）。
    - `notifyConfirmedBlock` 模拟 `block.payloads[pid]` 不等于本地 `_lastPayloadBytes`（如空 `Uint8Array(0)`）→ `takenOps` 按原顺序回到 `pendingBoardOps` 头部；模拟等于 `_lastPayloadBytes` → 不回补不重复。
    - `blocks` 末项 `finished: true` 后 tick 不再发送任何 TX。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-player-driver.test.mjs`
  Expected: FAIL（模块不存在）。
- [ ] **Step 3: 实现 `party-player-driver.js`**
  按 Interfaces 实现并写 JSDoc。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test tests/chain-party-player-driver.test.mjs`
  Expected: PASS。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short src/chain/party-player-driver.js tests/chain-party-player-driver.test.mjs src/shared/browser-chain-files.js`
  Expected: 仅预期文件。

### Task 20: `PartyWorkerHost` 总控（`src/chain/party-worker-core.js`）

**Files:**
- Create: `src/chain/party-worker-core.js`
- Modify: `src/shared/browser-chain-files.js`（追加 `'party-worker-core.js'`——此刻 7 个新链模块全部加入，`BROWSER_CHAIN_FILES` 总数达 **`39`**）
- Test: `tests/chain-party-worker-core.test.mjs`

**Interfaces:**
- Consumes: `MinerBusRouter`/`isChainEnvelope`（`./party-router.js`）、`LocalMinerSet`（`./party-miner-host.js`）、`PartyPlayerDriver`（`./party-player-driver.js`）、`ChainClient`（`./client.js`）、`createPartyEngine`/`createInitialPartyState`/`serializePartyState`/`partyStateRoot`/`PARTY_RULES_HASH_BYTES`/`PARTY_RULES_HASH_HEX`/`PARTY_DEFAULTS`（`./party-engine.js`）、`encodePartyBoardPayload`/`encodePartyMgPayload`（`./party-payload.js`）、`protocol.js`（`encodeGenesis`/`decodeGenesis`/`verifyGenesis`/`encodeGenesisPreimage`/`signFeeRecord`/`decodeEndBlock`/`computeRewardsRoot`）、`keys-pure.js`（`keyPairFromSeed`、`signBytes`、`verifyBytes` 默认验签）、`makeCachedVerify`（`./verify-cache.js`）、`bytes.js`（`bytesToHex`/`hexToBytes`/`concatBytes`/`utf8`/`bytesEqual`）、`ITEM_ORDER`（`../shared/items.js`）、`MINIGAMES`（`../shared/minigames/index.js`）、`blake3`（`./blake3.js`）。全程无 `window`/`document`/`node:*`。
- Produces:
  - `export class PartyWorkerHost`：
    - `constructor({ postToMain, clock = () => (globalThis.performance ? globalThis.performance.now() : Date.now()), verifyBase = verifyBytes, autoLoop = true })`：内部 `this.verify = makeCachedVerify(verifyBase)` 共享给本 Worker 全部矿工、`ChainClient` 与创世验签；`autoLoop` 为 true 时创建唯一 `setInterval(() => this.pump(this.clock()), 20)` 并 `this._timer.unref?.()`；`autoLoop: false` 时测试手动调 `pump(nowMs)`（不建 interval）。
    - `handleMainMessage(msg)` 处理的 `msg.t` **完整唯一清单（15 个）**：`'init'`、`'assignMiners'`、`'setGenesisContext'`、`'startWithGenesis'`、`'startLocal'`、`'prepareContinue'`、`'switchChain'`、`'inChainEnvelope'`、`'act'`、`'mgInput'`、`'maskSample'`、`'requestSync'`、`'peerLeft'`、`'settleResult'`、`'destroy'`。新增的两个续链消息精确语义：
      - `'prepareContinue'`：`{ sessionIdHex: 旧 sid, slots: [{ id, isFallback, endpointKey }], endpointOwners, endpointMap }`：在 Worker 内为 `slots` 各 `id` 生成全新随机 32B seed 存入**独立的 `this.preparedContinue`**（`{ slots, seeds: Map<id, seed>, minersPub: 公钥视图数组, endpointOwners, endpointMap }`），**绝不触碰当前运行中的 `localMiners`**（旧链矿工照常运行和响应区块同步直到链正式切换）；随后发 `postToMain({ t: 'continueMinerKeys', miners: minersPub })` 给主线程（主线程拿公钥去 HTTP `miner-key`（`phase:'continue'`）上报，私钥只留在 `preparedContinue`）。若本页在新委员会无矿工席（`slots: []`）则 `minersPub` 为空数组并仍正常发 `'continueMinerKeys'`。
      - `'switchChain'`：`{ sessionIdHex: newSid, genesis: jsonSafeGenesis（新链的）, genesisHashHex, genesisPreimageHex, endpointMap, endpointOwners }`（`endpointMap` 为新链全 4 矿工 `id → endpointKey` 映射，`endpointOwners` 为新链 `endpointKey → ownerPeerId` 映射，均由主线程从 `GET` 的 `minerSlots` 构造传入；无预备新矿工密钥的本页 Worker 用它们设置 `this.endpointMap` 与 `router.setEndpointOwners`）：在收到银行已提交 `session_continue` 的 `continued` 广播后执行——先调 `localMiners.closeAll()` 安全关闭并擦除旧链矿工（旧会话已 `'continued'` 永不可再结算，关闭安全）→ 若 `this.preparedContinue` 存在且其 `slots.length > 0`：调 `localMiners.adoptPreparedMiners(prepared 对应 entries)` 把预生成的新矿工私钥装载进 `localMiners`，并用 `preparedContinue` 的 `endpointOwners`/`endpointMap` 更新 `router`/`this.endpointMap`，随后 `this.preparedContinue = null`；若无 `preparedContinue`（本页不在新委员会矿工席）确保 `localMiners` 为空且 `endpointMap` 用消息附带或新委员会映射设置（`switchChain` 消息由主线程统一附带 `endpointMap` 与 `endpointOwners` 全 4 新矿工映射，主线程从 `GET` 的 `minerSlots` 构造）→ 清空旧链运行字段（`this.chainClient = null`、`this.genesis = null`、`this.genesisBytes = null`、`_genesisSigMap.clear()`、`_announcedStarted = false`、`bankSettled = false`、`remoteEndBlockHex = null`、`localEndBlockHex = null`、删除旧 drivers（`this.players` 保留 `seed`/`latestMask` 把每项 `.driver = null`））→ 然后调用与 `'setGenesisContext'` 共用的内部函数 `_applyGenesisContext({ genesis, genesisHashHex, genesisPreimageHex })`（内部用**新 `sessionId`** 重建 `this.partyEngine`、立即建新 `chainClient` 与新 `PartyPlayerDriver` 并发 `genesisStarted`，同时本页新矿工实例对 `genesisPreimage` 签名并发 `gsig` 收集 ≥3 签名启动新链 `MinerRuntime`）。
      - `'init'`：`{ sessionKind, myPlayerSeeds: { [pid]: hex64 }, myPids, memberPeerIds, myPeerId, params, expectedGenesisHashHex?, bankSessionIdHex? }`：存字段（`this.sessionIdHex = bankSessionIdHex || null`）、按 `myPlayerSeeds` 建玩家槽 `this.players`（`Map<pid, { seed, latestMask: 0, driver: null }>`，`driver` 在 `chainClient` 建立后创建）。`router.sessionIdHex` 同步设置。
      - `'assignMiners'`：`{ slots: [{ id, isFallback, endpointKey }], endpointOwners: { [endpointKey]: ownerPeerId }, endpointMap: { [minerId]: endpointKey }, reset?: boolean }`：调 `localMiners.assignMiners(slots, { reset: !!reset })`，`router.setEndpointOwners(endpointOwners)`，存 `this.endpointMap = endpointMap`，发 `postToMain({ t: 'minerKeys', miners })`。
      - `'setGenesisContext'`（线上激活后）：`{ genesis: jsonSafeGenesis, genesisHashHex, genesisPreimageHex }`：
        1. 在本地组装未签名 `genesisFields`（`sessionId: hexToBytes(genesis.sessionIdHex)`、`rulesHash: hexToBytes(genesis.rulesHashHex)`、`players: genesis.players.map(p => { const b = hexToBytes(p.feeRecordHex); return { pubkey: hexToBytes(p.pubkeyHex), feeRecord: { ...decodeFeeRecord(b), bytes: b } }; })`、`miners: genesis.miners.map(m => ({ id: m.id, pubkey: hexToBytes(m.pubkeyHex) }))`（按 `id` 升序排好）、`initialStateRoot: hexToBytes(genesis.initialStateRootHex)`、`seed: hexToBytes(genesis.seedHex)`、`params: genesis.params`、`escrowRef: genesis.escrowRef`、`initialState: hexToBytes(genesis.initialStateHex)`）。
        2. 重算 `preimage = encodeGenesisPreimage(genesisFields)`，校验 `bytesToHex(preimage) === genesisPreimageHex` 且 `bytesToHex(blake3(preimage)) === genesisHashHex`（不符抛错/发 toast 不启动）；创建 `this.partyEngine = createPartyEngine({ sessionId: genesisFields.sessionId })` 并校验 `partyStateRoot(engine.deserializeState(genesisFields.initialState))` hex 等于 `initialStateRootHex`。
        3. 保存 `this.expectedGenesisHashHex = genesisHashHex`、`this.genesisFields = genesisFields`、`this.sessionIdHex = genesis.sessionIdHex`。**立即构建 `clientGenesis = { ...genesisFields, minerSigs: [], preimage }` 并调用 `_ensureChainClientAndDrivers(clientGenesis)` 初始化本端 `chainClient` 与各玩家 `PartyPlayerDriver`**，发 `{ t:'genesisStarted', sessionIdHex, genesisHashHex }`（纯玩家页与矿工页都立即可打包发 commit/reveal）。
        4. 若本页有矿工实例（`localMiners.slots.size > 0`）且 `!this.localMiners.started`：用 `localMiners.signGenesisPreimage(preimage)` 把本页矿工签名写入 `this._genesisSigMap`（`Map<minerId, sigBytes>`），向委员会各矿工 `ownerPeerId`（由 `this.endpointOwners`/`this.minerOwnerPeerIds` 去重排除 `this.myPeerId`）用 `sendMany` 发 `gsig` 信封 `{ __pc:1, k:'gsig', sid, minerId, sigHex }`，并立即调 `_tryAssembleAndStartMiners()`（若本页自身已有 ≥3 矿工签名可直接启动本页矿工）。在 `pump` 中若已 `setGenesisContext` 但 `!localMiners.started` 且本页有矿工，每 500ms 重发一次本页 `gsig` 直到本页矿工启动。
      - `'startWithGenesis'`：`{ genesisHex }`：解析 `decodeGenesis(hexToBytes(genesisHex))` 走 `_startFromFullGenesis(g, hexToBytes(genesisHex))`（供外部已有完整签名 genesis 时直接启动本页矿工）。
      - `'startLocal'`（本地同屏自建创世并启动，无需 `setGenesisContext`）：`{ seedHex32?, roster, settings, maxEpochs? }`：本页必须已分配 4 个本地矿工 slot（`localMiners.slots.size === 4`）；本地生成 `sessionIdBytes`（`crypto.getRandomValues(new Uint8Array(16))`）、`sessionIdHex = bytesToHex(...)`、`seed = seedHex32 ? hexToBytes(seedHex32) : crypto.getRandomValues(new Uint8Array(32))`；`ps = createInitialPartyState({ seed32: seed, sessionIdHex, roster, rules: { settings, maxEpochs: maxEpochs || PARTY_DEFAULTS.maxEpochs } })`；`params` 用固定本地参数 `{ k:24, wcMs:300, wrMs:300, maxView:3, rewardPerEpoch:0, proposeTimeoutMs:450, voteTimeoutMs:450, heartbeatTimeoutMs:2000, commitReveal:true, turnBased:false, tExecMs:80, marginMs:30 }`；`players` 为 `R` 项（`pid` 0..R-1）：从 `this.players.get(pid)` 的 seed 得 `pubkey`（`keyPairFromSeed(seed).publicKey`），`feeRecord` 用 `signFeeRecord({ sessionId: sessionIdBytes, pubkey: playerPub, playerId: pid, kind: pid === 0 ? 0 : 1, amount: 0, nonce: pid }, (m) => signBytes(playerSeed, m))`（金额 0 合法，109B 真实签名）；组装 `genesisFields`（`rulesHash: PARTY_RULES_HASH_BYTES`、`miners` 按 id 0..3 取本页 `localMiners` 公钥、`initialStateRoot: partyStateRoot(ps)`、`escrowRef: 'local-party:' + sessionIdHex`、`initialState: serializePartyState(ps)`），本页 4 矿工全签名 `minerSigs`（`collect` 后 `.map(({minerId, sigHex}) => ({ minerId, sig: hexToBytes(sigHex) }))`）调 `encodeGenesis` → `decodeGenesis` → `verifyGenesis(cachedVerify, 3)` 通过 → `_startFromFullGenesis(g, gBytes, { skipContextBroadcast: true })`（内部同样初始化 `chainClient`/drivers 并发 `genesisStarted`）。
      - `'inChainEnvelope'`：`{ fromPeerId, data }`：`data` 非 `isChainEnvelope` 忽略；`data.sid` 为字符串且 `this.sessionIdHex` 非空且 `data.sid !== this.sessionIdHex` 时忽略（跨会话隔离）。按 `data.k` 分发：
        - `'cfrag'`：`this.router.deliverRemoteEnvelope(data)`。
        - `'ptx'`：`localMiners.handleMessageBytes(hexToBytes(data.payloadHex), null)`（注入本 Worker 全部本地矿工实例，`MinerNode` 自去重；仅当 `localMiners.slots.size > 0` 时做）。
        - `'gsig'`：若 `!localMiners.started && this.genesisFields`：取 `minerId` 在 `genesisFields.miners` 找公钥，用 `this.verify(pk, preimage, hexToBytes(data.sigHex))` 验签有效则 `this._genesisSigMap.set(minerId, sigBytes)` 后调 `_tryAssembleAndStartMiners()`。
        - `'cblock'`：若 `this.chainClient` 已就绪则 `_applyClientRecord(data.rec)`（否则先忽略并触发 `_requestChainSync()` 让 `csyncRes` 带 `genesisHex` 恢复）。
        - `'csyncReq'`：若 `this.genesisBytes` 存在：从本端已确认区块源（`chainClient.blocks` 映射 hex 记录优先，矿工未建客户端或需要更高时用 `localMiners.bestChainRecords()`——注意纯玩家响应者用 `chainClient.blocks`）筛选 `epoch >= fromEpoch`（`fromEpoch` 安全整数 `>=0`）的记录最多 24 条，组装 `resMsg = { __pc:1, k:'csyncRes', sid: this.sessionIdHex, genesisHex: bytesToHex(this.genesisBytes), records }`；若 `JSON.stringify(resMsg).length > 24000` 则反复把 `records` 砍半直到 ≤ 24000（可为 0 块只回 `genesisHex`）；若 `fromPeerId` 非空且 `!== this.myPeerId` 用 `postToMain({ t:'sendTo', toPeerId: fromPeerId, msg: resMsg })` 回复。
        - `'csyncRes'`：若 `!this.chainClient` 且 `typeof data.genesisHex === 'string'`：解码 `gBytes = hexToBytes(data.genesisHex)` 与 `g = decodeGenesis(gBytes)`，要求 `verifyGenesis(g, this.verify, 3).ok` 且（`this.expectedGenesisHashHex` 存在时 `bytesToHex(blake3(g.preimage)) === this.expectedGenesisHashHex` 或若无期望则接受合法 ≥3 签名的创世并设 `this.expectedGenesisHashHex`）→ `_startFromFullGenesis(g, gBytes)`（内部对未启动的本页矿工启动 `startRuntimes` 并对委员会其他矿工 `requestSync` 追赶）。然后把 `data.records || []` 逐条 `_applyClientRecord`；若处理后 `this.chainClient.needsSync` 且 `data.records` 非空则再调一次 `_requestChainSync()`。
        - `'cend'`：若 `typeof data.endBlockHex === 'string'` 存 `this.remoteEndBlockHex = data.endBlockHex` 并调 `_maybeRequestSettle()`。
      - `'act'`：`{ pid, op, payload = {} }`：查 `this.players.get(pid)` 与 `chainClient`（未就绪忽略）；按 `op` 转候选：`roll` → `{op:1,argA:0,argB:0}`；`useItem` → `argA = ITEM_ORDER.indexOf(payload.itemId)`（`<0` 忽略）+ `argB`（`payload.targetId` 在确认状态 `core.players.findIndex(p => p.id === payload.targetId)`，`<0` 则 `argB = 0`；非 `target:'other'` 道具引擎也会忽略 `argB`）；`shopBuy` → `payload.itemId === null || payload.itemId === undefined ? 255 : ITEM_ORDER.indexOf(payload.itemId)`（`argA < 0` 非 255 忽略）；`selfHost` → `{op:4,argA:0,argB:0}`。调对应 `driver.enqueueBoardOps([opObj])`。
      - `'mgInput'`/`'maskSample'`：更新 `this.players.get(msg.pid)` 的 `latestMask`（`msg.mask` 整数优先，否则 `msg.input` 计算）并 `driver.pushMaskSample(mask, msg.atMs || this.clock())`。
      - `'requestSync'`：调 `_requestChainSync()`；若 `msg.fromPeerId` 存在且本端有区块则构造一批 `csyncRes` 定向发给它。
      - `'peerLeft'`：加入 `this.offlinePeers` 并调 `_requestChainSync()`（不伪造任何签名，离线座位靠引擎 `turnTimeoutFrames` 自动代打推进）。
      - `'settleResult'`：`msg.ok` 为 true 置 `this.bankSettled = true` 并立即发一次 `'update'`；否则设 `this.nextSettleRetryAtMs = this.clock() + this._settleBackoffMs` 并把 `_settleBackoffMs` 在 `[2000, 15000]` 内倍增。
      - `'destroy'`：清 `_timer`、调 `localMiners.closeAll()` 擦除矿工私钥、`for (const s of this.players.values()) s.seed.fill(0)` 擦除玩家私钥、清空 Map/引用。
    - `pump(nowMs)`：`localMiners.tick(nowMs)`；若 `this.chainClient` 已就绪则遍历本页 `driver.tick(nowMs)`；若本地矿工 `finalEndBlockHex()` 非空且与上次广播的 `lastBroadcastEndBlockHex` 不同则更新缓存并向 `memberPeerIds`（排除 `myPeerId`）发 `sendMany` `{ __pc:1, k:'cend', sid, endBlockHex }` 同时本机也记录该 `localEndBlockHex` 触发 `_maybeRequestSettle`；按 `_settleBackoff` 条件重试 `_maybeRequestSettle()`；距上次 update ≥ 50ms 或有脏标记时发一次 `'update'`。
    - 输出给主线程的消息 `t` 类型（固定 9 种）：`'minerKeys'`（`{ miners }`）、`'continueMinerKeys'`（`{ miners }`——续链预备新矿工公钥）、`'sendTo'`（`{ toPeerId, msg }`）、`'sendMany'`（`{ toPeerIds, msg }`）、`'update'`（`{ snapshot }`）、`'events'`（`{ events }`）、`'toast'`（`{ text }`）、`'settleRequest'`（`{ sessionIdHex, payload }`）、`'genesisStarted'`（`{ sessionIdHex, genesisHashHex }`）。同时把 `'setGenesisContext'` 的内核逻辑抽成内部方法 `_applyGenesisContext({ genesis, genesisHashHex, genesisPreimageHex })` 供 `'setGenesisContext'` 与 `'switchChain'` 共用（`switchChain` 在调用 `_applyGenesisContext` 前已设置 `this.sessionIdHex = newSid` 与 `router.sessionIdHex = newSid`）。并在 Task 20 Step 1 测试中追加场景 4：对场景 A/B 跑出的旧链执行一次续链切换测试——主线程模拟发 `prepareContinue` 收 `continueMinerKeys`（断言发出前旧链 `chainClient` 与旧矿工仍在正常推进、未被 `close`）→ 用新公钥组装新链 `genesis` JSON 发 `switchChain` → 断言各 Worker 无报错完成切换：`this.sessionIdHex`（`chainClient.sessionId` hex）变为 `newSid`、有 `preparedContinue` 的矿工页新矿工实例的公钥**严格等于** `prepareContinue` 阶段上报的 `continueMinerKeys` 公钥（证明私钥与预报名公钥一致！），新链能继续确认至少 3 个 epoch 且各页状态根一致、无矿工页（纯玩家）在新链确认根与其余节点相同。
    - **`update.snapshot` 精确字段（定稿命名）**：`{ renderCoreState, mg, mgResult, phaseLabel, epoch, confirmedEpoch, view, minerPhase, isPredicted, confirmedRootHex, finished, resultCode, winnerId, winnerSeat, localMinerCount, localIndependentMinerCount, localFallbackMinerCount, anomaly, needsSync, bankSettled, logicFrame, confirmedNonEmptyPayloadCounts, recentBlocks }`（`recentBlocks` 为 `chainClient.blocks` 末尾最多 32 个确认块映射的普通 JSON 数组，每块形状 `{ headerHex: bytesToHex(b.headerBytes), payloadsHex: b.payloads.map(bytesToHex), commitsHex: b.commits.map(bytesToHex) }`，供主线程直接增量 POST `/sync-blocks`；`confirmedNonEmptyPayloadCounts` 为长度 `R` 整数数组，第 `pid` 项统计 `chainClient.blocks` 中 `b.payloads[pid] && b.payloads[pid].length > 0` 的数量；`localMinerCount` 为本页已分配本地矿工实例数，`localIndependentMinerCount`/`localFallbackMinerCount` 为本页原生/补位数；全局 `independentMiners` 由主线程按委员会 `minerSlots` 算）。
  - 关键内部流程实现规则：
    - `_startFromFullGenesis(g, gBytes, opts)`：设 `this.genesis = g`、`this.genesisBytes = gBytes`、`this.sessionIdHex = bytesToHex(g.sessionId)`、`this.expectedGenesisHashHex = bytesToHex(blake3(g.preimage))`；若 `!this.partyEngine` 创建 `this.partyEngine = createPartyEngine({ sessionId: g.sessionId })`；若 `!this.chainClient` 用 `{ genesis: g, verify: this.verify, minerPubKeys: 由 g.miners 建, engine: this.partyEngine, onAnomaly: (rec) => 发 toast 提示链分歧 }` 创建 `ChainClient`；若 `localMiners.slots.size > 0 && !localMiners.started` 调 `localMiners.startRuntimes(g, gBytes, { engineFactory: () => createPartyEngine({ sessionId: g.sessionId }), endpointMap: this.endpointMap, onBlock: (b) => this._onLocalMinerBlock(b), onEndBlock: (b) => {} })` 并主动对委员会其他 `minerId` 调 `rt.node.requestSync`（可选，`MinerNode` 心跳 sync 自带）；`_ensureChainClientAndDrivers(g)` 确保 drivers 建好后对每个 driver `reset()` 同步到新 `chainClient`；发一次 `genesisStarted`（幂等 `this._announcedStarted` 标记只发一次）与 `'update'`。
    - `_ensureChainClientAndDrivers(genesisObj)`：`chainClient` 未建则创建；随后为 `this.myPids` 中每个 `pid` 若 `players.get(pid).driver` 不存在则创建 `new PartyPlayerDriver({ pid, seed: slot.seed, chainClient: this.chainClient, buildPayload: (epoch, psBase, d) => this._buildPlayerPayload(epoch, psBase, d), sendTx: (bytes, kind, meta) => this._sendPlayerTx(bytes, kind, meta, pid), params: this.params })`。
    - `_onLocalMinerBlock(block)`：本机矿工确认块时把 `{ headerHex, payloadsHex, commitsHex, view }` 调 `_applyClientRecord` 更新本机 `chainClient`（若 `chainClient` 落后有 gap 它自己会发 `csyncReq` 追赶，本机矿工 `chain` 在响应 `csyncReq` 时已覆盖），并向 `memberPeerIds` 去重排除 `myPeerId` 广播 `cblock`（`this._broadcastedBlockKeys` Set 按 `epoch:headerHex前16字符` 去重，容量 4096 FIFO 清理）。注意 `chainClient` 在 `setGenesisContext` 时用的是 `clientGenesis`（无 `minerSigs`），与 `g` 的 `genesisHash`（`blake3(preimage)`）一致，`ChainClient` 内部 `genesisHash` 计算 `blake3(genesis.preimage)` 两者相等无冲突。
    - `_applyClientRecord(rec)`：接受 `{ headerHex, payloadsHex, commitsHex, view? }` 转 `{ epoch: decodeHeaderEpoch或不用, view: rec.view || 0, headerBytes: hexToBytes(rec.headerHex), payloads: rec.payloadsHex.map(hexToBytes), commits: rec.commitsHex.map(hexToBytes) }` 调 `this.chainClient.applyConfirmedBlock(record)`（`ChainClient` 从 `headerBytes` 自己解 epoch，`record.epoch` 不必填——看 `applyVerifiedBlockToState` 用 `header.epoch` 为准）；若 `res.gap` 则 `_requestChainSync()`；若 `res.ok && !res.duplicate`：更新 `lastConfirmAtMs = this.clock()`、`mgResult`（`res.block.mgResults.length` 时取最后一条并记录其小游戏 index（用 `res.block.events` 或当前状态 `minigameIndex` 记录——简化：若 `mgResults` 非空设 `this.mgResult` 并记 `this._mgResultEpoch = res.block.epoch`；当新的确认状态 `core.minigame` 存在且 `core.minigameIndex !== this._mgResultMgIndex` 时清 `mgResult`（把最后一次 `mgResults` 时对应的 `minigameIndex` 在 `execute` 状态里取——`PartyEngine` 的 `mgResults` 项可加 `mgIndex`？不改 `mgResults` 契约：主线程 `ChainPartySession` 收到确认块 `mgResult` 后展示到 `dismissResult` 或玩家进入下一回合按钮操作，与旧行为足够一致——`mgResult` 只在收到新 `mgResults` 时覆盖、被 `dismissResult` 清除、在整场游戏 `finished` 后保留展示，不在中途自动清空，简单可预测！在 spec/plan 明确这条即可））；对每个本页 `driver` 调 `notifyConfirmedBlock(res.block)`；发 `{ t:'events', events: res.block.events || [] }` 与一次立即 `'update'`。
    - `_sendPlayerTx(bytes, kind, meta, pid)`：先 `localMiners.handleMessageBytes(bytes, null)`（本机矿工直接收到）；再取委员会 4 个矿工的 `ownerPeerId` 去重列表排除 `myPeerId`，用 `sendMany` 发 `{ __pc:1, k:'ptx', sid: this.sessionIdHex, payloadHex: bytesToHex(bytes), fromPid: pid }`。
    - `_buildPlayerPayload(epoch, psBase, driver)`：`mgMode = psBase.core.phase === 'playing' && psBase.core.turn.phase === 'minigame'`；`k = this.params.k`；若 `mgMode`：从 `driver.maskRing` 取最近样本序列，对 `f = 0..k-1` 选时间 `epochStartWall - wcMs`（简单用 `this.clock()` 减剩余窗口或直接取样本：取 `t = this.clock() - (k - 1 - f) * (1000/60)` 之前最新样本的 mask，无则 `slot.latestMask || 0`）组 `masks` 编码 `encodePartyMgPayload(masks, k)` 返回 `{ payloadBytes, takenOps: null }`；棋盘模式：`taken = driver.pendingBoardOps.slice(0, 4)`，编码 `encodePartyBoardPayload(taken)` 返回 `{ payloadBytes, takenOps: taken }`（driver 负责 splice）。
    - `_maybeRequestSettle()`：线上非本地模式（`this.sessionKind !== 'local'`）且未 `bankSettled`、拿到可用 `endBlockHex = this.localEndBlockHex || this.remoteEndBlockHex` 时：`decodedEnd = decodeEndBlock(...)`，若 `this.chainClient.confirmedEpoch >= decodedEnd.lastEpoch` 且 `this.chainClient.blocks.length >= decodedEnd.lastEpoch + 1`：组装 `blocks = this.chainClient.blocks.slice(0, decodedEnd.lastEpoch + 1).map(b => ({ headerHex: bytesToHex(b.headerBytes), payloadsHex: b.payloads.map(bytesToHex), commitsHex: b.commits.map(bytesToHex) }))` 与按 `proposerId` 统计 `epochs` 计算的 `rewards`（自验 `computeRewardsRoot` hex 等于 `decodedEnd.rewardsRoot` hex，不等返回不重试风暴——等下一个块确认后再算），记录 `this.settleRequestedAt` 并 `postToMain({ t:'settleRequest', sessionIdHex: this.sessionIdHex, payload: { endBlock: endBlockHex, rewards, blocks } })`（每 3s 超时未收到 `settleResult` 允许重发一次，服务端幂等安全）。本地模式不调 settle。
    - 小游戏 overlay 渲染 `_computeRenderCoreState()`：从 `this.chainClient.confirmedState` 用 `engine.cloneState` 克隆 `ps`；若 `ps.core.turn.phase === 'minigame' && ps.mgSim && 本端 myPids.length`：计算 `steps = Math.max(0, Math.min(24, Math.floor((this.clock() - this.lastConfirmAtMs) / (1000/60))))`，对前 `steps` 次循环调 `engine.applyFrame(ps, { [myPids[0]]: slot.latestMask })` 更新本地预览 `ps.mgSim.state`（远端位置也会随模拟器步进但只作视觉显示，确认块一到即 rebase），`renderCoreState = ps.core`；不在小游戏相位直接用 `ps.core`。

- [ ] **Step 1: 写失败测试（Node 内多 `PartyWorkerHost` 内存网络集成测试）**
  在 `tests/chain-party-worker-core.test.mjs` 写（辅助 `createBus()` 内存消息总线：把实例 A 的 `postToMain` 输出中 `{ t:'sendTo', toPeerId, msg }` 经 `queueMicrotask` 投递给目标 peer 的 `host.handleMainMessage({ t:'inChainEnvelope', fromPeerId: senderPeerId, data: msg })`，把 `{ t:'sendMany', toPeerIds, msg }` 遍历投递；测试手动循环 `now += 20` 并对每个实例 `host.pump(now)`，每隔若干步 `await new Promise(r => setImmediate(r))` 排空 microtask——全程确定性假时钟推进，不真实 sleep！）：
  1. **线上 `R=5` 纯玩家输入进链 + 私钥零外泄**（场景 A）：5 个 peer `w0..w4`，前 4 个各 `assignMiners` 矿工 `0..3`（1 原生 each），第 5 个 `w4` `assignMiners` 传 `slots: []`（0 矿工纯玩家页），`R=5, N=6`（5 真人 + 1 bot）。手工构造合法 4 矿工公钥的 `jsonSafeGenesis`（矿工公钥先从各实例收到 `'minerKeys'` 消息收集得到真实 Worker 生成的公钥，`players` 用各实例 `myPlayerSeeds` 对应公钥与真实 `signFeeRecord` 构造，`initialState` 由 `createInitialPartyState` 生成，`genesisHashHex` 用 `blake3(encodeGenesisPreimage)` 算好）：向全部 5 个实例发 `init` → `assignMiners` → 等 `'minerKeys'` 收齐组装 `jsonSafeGenesis` → 发 `setGenesisContext`。
     - 推进总线与假时钟，断言全部 5 个实例（含 0 矿工 `w4`）收到 `genesisStarted`（`chainClient` 就绪）。
     - 持续在 `currentSeat` 轮到某 `pid` 时给对应宿主 `handleMainMessage({ t:'act', pid, op:'roll', payload:{} })`（模拟 UI 动作入队）与小游戏阶段发 `maskSample`，驱动到至少确认 **12 个 epoch**（`hosts[4].chainClient.confirmedEpoch >= 11`）。断言：
       - **0 矿工 `w4` 输入真实进链**：`hosts[4].chainClient.blocks.some(b => b.payloads[4] && b.payloads[4].length > 0)` 为 `true`（`w4` 没有任何矿工实例，只能通过其 `ptx` 网络消息送达 4 矿工并被 commit/reveal 共识采用才能在已验证确认块里出现非空 `payloads[4]`！）。
       - 各实例（含 `w4`）在追平同一 `confirmedEpoch` 时 `chainClient.getStateRoot()` 完全相同（轮询对齐 epoch 后断言 `confirmedStateRoot` hex 一致）。
       - **私钥零外泄**：收集所有实例 `postToMain` 收到的全部消息对象，递归检查任何键名不含 `seed`/`Seed`/`privateKey`/`PrivateKey`（除公开哈希标识字段外——直接对对象键名做 `/seed|privatekey/i` 测试要求 0 命中，同时收集全部内部矿工/玩家 seed hex 字符串断言不出现在所有出站消息 JSON 拼接字符串里！）。
  2. **房主多补位矿工同 Worker**（场景 B 与本地）：2 个 peer（房主 `h`、玩家 `g`），线上分配 `minerSlots`：`h` 拿 miner 0 原生（若字典序在前）外加 miner 2、3 两个补位（共 3 个本页实例），`g` 拿 miner 1——同样走真实 `init`/`assignMiners`/`minerKeys`/`setGenesisContext`/`gsig` 自启动流程，断言房主 Worker 的 `localMinerCount === 3` 且 4 矿工确认块持续推进根一致；再单独测本地 `startLocal`（1 个 `PartyWorkerHost` 分配 4 个本地 `isFallback:true` 矿工跑满 BFT）：`startLocal` 后至少确认 ≥4 个 epoch 且各 `node` 根一致、`localMinerCount === 4`。
  3. **迟到节点纯靠 `csyncReq`/`csyncRes` 追赶（附 `genesisHex`）与 `sid` 隔离**：已跑 ≥8 个确认块的场景里新起一个纯玩家 `PartyWorkerHost`（**不发 `setGenesisContext` 和 `startWithGenesis`，只 `init` 带 `expectedGenesisHashHex` 和空 `myPids`**）：手动向它 `handleMainMessage({ t:'inChainEnvelope', fromPeerId: 某矿工peer, data: { __pc:1, k:'cblock', sid, rec: 一个高epoch块 } })` 触发 gap → 它发 `csyncReq` → 其他节点回 `csyncRes`（带 `genesisHex`）→ 它自动 `verifyGenesis` + 核对 `genesisHash` + 初始化 `chainClient` 并从 epoch 0 追到最新确认高度且 `confirmedRootHex` 与其他节点一致！另发 `sid` 为其他字符串的 `cfrag`/`ptx`/`cblock` 断言被全部忽略（状态根不变、矿工 `handleMessage` spy 未被调用）。

- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-worker-core.test.mjs`
  Expected: FAIL（`party-worker-core.js` 不存在）。
- [ ] **Step 3: 实现 `PartyWorkerHost`**
  按 Interfaces 实现（注意拆分内部小方法保持文件可读；`ChainClient` 的 `getStateRoot()` 返回 hex，`confirmedStateRoot` 是 `Uint8Array`；`ChainClient` `blocks` 每项含 `headerBytes`/`payloads`/`commits` 已由 Task 4 保证）。纯玩家页未收到 ≥3 `gsig` 但收到 `csyncRes` 或 `setGenesisContext` 后已建 `chainClient` 时不触发本页矿工启动（`localMiners.slots.size === 0` 自然跳过 `startRuntimes`）。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test tests/chain-party-worker-core.test.mjs tests/chain-party-miner-host.test.mjs tests/chain-party-player-driver.test.mjs tests/chain-party-router.test.mjs`
  Expected: PASS（测试用 `{ timeout: 30000 }` 保护）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `node --test tests/chain-party-worker-core.test.mjs` 再跑 1 次确认稳定；`git status --short src/chain/ tests/chain-party-worker-core.test.mjs`
  Expected: 两次稳定 PASS，`BROWSER_CHAIN_FILES` 现 39 项，仅预期文件。

---


### Task 21: Worker 薄入口与 `ChainPartySession` UI 会话门面

**Files:**
- Create: `public/js/chain-party-worker.js`
- Create: `public/js/game/chain-party-session.js`
（说明：`public/js/net/api.js` **不改动**——其公开 `ApiClient.request(method, path, { body, token })`（`api.js:31`）直接复用。）
- Test: `tests/chain-party-session-facade.test.mjs`（Node 用注入的假 `WorkerCtor` 与内存 `storage`/`api` stub 测门面逻辑，不开浏览器）

**Interfaces:**
- Consumes:
  - Worker 入口侧：`PartyWorkerHost`（`../chain/party-worker-core.js`——从 `public/js/chain-party-worker.js` 写 `import { PartyWorkerHost } from '/chain/party-worker-core.js'`（根绝对字面量，`http-app` `/chain/` 路由伺服且 `build-site` `rewritePathsToRelative` 会改写成正确相对路径，符合 `build-site.mjs:68` 官方约定）。
  - `ChainPartySession` 侧 import（全部相对/根绝对按现有 `public/js/game/local-session.js` 风格）：
    - `import { appendReplayFrame, REPLAY_MAX_FRAMES } from '/shared/replay.js';`
    - `import { partyInputMask } from '/chain/party-input.js';`（`party-input.js` 已在浏览器白名单，纯函数无副作用）
    - `import { keyPairFromSeed, signBytes } from '/chain/keys-pure.js';`
    - `import { blake3 } from '/chain/blake3.js';`
    - `import { utf8, bytesToHex, hexToBytes, concatBytes } from '/chain/bytes.js';`
    - `import { signFeeRecord } from '/chain/protocol.js';`
    - `import { makeEndpointKey, isChainEnvelope } from '/chain/party-router.js';`
    - `import { ITEM_ORDER } from '/shared/items.js';`
  - **import specifier 规则（定稿）**：`chain-party-session.js` 顶层 ES `import` 沿用项目现有惯例写根绝对字符串 `'/shared/...'` 与 `'/chain/...'`（与 `local-session.js:4` 一致；dev 下由 `http-app` `/shared/`、`/chain/` 路由伺服，`build-site.mjs:68` 自动改写为子路径可用的相对路径）。在 **Node 单测**里由测试文件顶部用 `node:module` 的 **`registerHooks`**（已在本机 Node v24.23.0 实测确认 `typeof === 'function'`）注册 resolve hook，把 `/shared/` 映射到 `<ROOT>/src/shared/`、`/chain/` 映射到 `<ROOT>/src/chain/` 的绝对 `file:` URL 后，再动态 `await import('../public/js/game/chain-party-session.js')` 即可在 Node 直接加载真实产品文件（Worker 通过 `WorkerCtor` 注入 fake 实例所以不会触发 `new Worker`）。`src/chain/` 内部模块互相 import 一律用 `'./...'`、`'../shared/...'` 相对路径（Node 与浏览器天然一致，无需 hook）。
- Produces:
  - `public/js/chain-party-worker.js` 薄入口：`import { PartyWorkerHost } from '/chain/party-worker-core.js'; const host = new PartyWorkerHost({ postToMain: (msg) => self.postMessage(msg) }); self.onmessage = (ev) => { host.handleMainMessage(ev.data); if (ev.data && ev.data.t === 'destroy') self.close(); }; self.addEventListener('error', (ev) => { try { self.postMessage({ t: 'toast', text: '链 Worker 运行错误: ' + String(ev.message || 'unknown') }); } catch {} });`（注意 `/chain/` 在 `build-site` 对 `js/` 深度 1 自动改写为 `'../chain/party-worker-core.js'` 正确！）。
  - `chain-party-session.js` 导出：
    - `export function shouldUseChainParty({ search, storage } = {})` → boolean（`search` 默认 `globalThis.location?.search || ''`，`storage` 默认安全读取 `globalThis.localStorage`（try/catch 隐私模式异常返回 true）；用 `new URLSearchParams(search)` 解析：`chain === '1'` 返回 false；`chain === '0'` 返回 false；`storage && storage.getItem('pummel_chain_disabled') === '1'` 返回 false；其余 true）。
    - `export function deriveChainSeedFromSecret(playerSecret)` → `Uint8Array(32)`：`blake3(concatBytes(utf8('pummel-chain.identity.v1\n'), utf8(String(playerSecret))))`。
    - `export class ChainPartySession`：
      - 构造选项：`{ mode, mesh = null, myPeerId = null, peers = [], botCount = 0, localCfg = null, settings = {}, getInput = null, api, playerId = null, playerSecret = null, roomId = null, sessionIdHex = null, autoPrepare = true, WorkerCtor = null, storage = undefined }`（`storage` 为 undefined 时取 `globalThis.localStorage`，测试注入内存 storage；`api` 为 `ApiClient` 兼容对象 `{ request(method, path, opts), token }`）。
      - 公开字段（UI 直接读）：`mode`（`'local'|'host'|'guest'`）、`isChainNative = true`、`myPeerId`、`mgResult`（getter 返回 `this._mgResultEffective()`）、`replay = []`、`sourceMode`（= `mode`）、`sessionIdHex`、`phaseLabel`（`'preparing'|'playing'|'settling'|'done'|'error'`）、`chainStatus`（供 HUD 读取的对象 `{ phaseLabel, confirmedEpoch, logicFrame, independentMiners, fallbackMiners, totalMiners: 4, playerPool, bankSettled, anomaly, needsSync }`）。
      - 公开方法（严格覆盖 `party.js`/`main.js`/`ui/replay.js` 全部引用）：`controlledIds()`（返回 `Set`）、`act(op, payload = {})`（返回 boolean）、`sendMgInput(input, now = 0, force = false)`（返回 boolean；简单节流 `force || now - this._lastMgSentAt >= 45`）、`on(event, fn)`（支持 `'update'`/`'toast'`/`'sfx'` 返回取消订阅函数）、`off(event, fn)`、`handleMessage(from, data)`（只识别 `data && data.k === 'chainBindNudge'` 触发本端 `_ensureMyChainKey()` 立即补绑钥，其余消息一律忽略）、`joinFromNotice(sessionIdHex)`（公开入口：主线程在创建被动加入的实例后调用，等价于触发一次 `_joinExistingSession({ sessionIdHex })` 拉 `GET` 加入指定会话）、`resendSync(fromPeerId = null)`（向 Worker 发 `{ t:'requestSync', fromPeerId }`）、`handlePeerLeft(peerId)`（向 Worker 发 `{ t:'peerLeft', peerId }`）、`handleBankNotice(data)`（处理主线程 `chain-bank` 房间通知 `{ subtype, sessionIdHex, ... }`）、`requestChainSync()`（供主线程房主变更时调用，等同 `resendSync`）、`setHostPeerId(id)`（更新 `this.currentHostPeerId` 用于自动续链时判定本端是否为房间当前房主，默认初值为构造时房主 `peerId`）、`debugStats()`（返回 `{ mode, isChainNative: true, sessionIdHex: this.sessionIdHex, phaseLabel: this.phaseLabel, confirmedEpoch, logicFrame, confirmedRootHex, nonEmptyPayloadCounts: snapshot?.confirmedNonEmptyPayloadCounts || [], bankSettled, localMinerCount: snapshot?.localMinerCount || 0, minerSlots: this.minerSlots }` 供 E2E 断言，纯公开只读）、`destroy()`（幂等：停采样/续链计时器、取消 `_meshUnsub`、向 Worker 发 `destroy` 并 `this.worker.terminate()`、清空监听器数组）。
      - 内部关键流程（实现者按此实现，测试覆盖）：
        1. 构造末尾创建 Worker：`this.worker = this._WorkerCtor ? new this._WorkerCtor() : new Worker(new URL('../chain-party-worker.js', import.meta.url), { type: 'module' })`；绑定 `onmessage` 调 `_onWorkerMessage(msg)`；设置 `_meshUnsub`（若 `mesh.subscribe` 存在则订阅 `(type, payload)` 当 `type === 'message' && isChainEnvelope(payload && payload.data)` 时 `this.worker.postMessage({ t:'inChainEnvelope', fromPeerId: payload.from, data: payload.data })`——若 payload 的 `data` 不是链信封就完全不转发给 Worker）。
        2. **密钥与绑钥辅助** `_ensureMyChainKey()`：若 `mode === 'local'` 用 `storage` 的 `pummel_local_chain_root_v1`（没有则生成 32B hex 存进去）+ 本地槽位派生公式（`blake3(concatBytes(utf8('pummel-chain.local-slot.v1\n'), hexToBytes(rootHex), Uint8Array.of(pid)))`）为每个本地槽位 `pid` 得 `seed` 与 `chainPubkeyHex`；线上用 `playerSecret`（非空字符串，否则抛错提示需注册身份）派生 `chainSeed = deriveChainSeedFromSecret(playerSecret)` 与 `keyPair`；`chainSeed` 只在内存/发本页 Worker 用。线上先调 `api.request('POST', '/api/chain/bank/register-key', { body: { playerId, playerSecret, chainPubkey } })` 完成绑钥（失败且 status 401/403 向上抛给主线程触发注册身份流程）。
        3. **本地启动** `_startLocal()`：构造 `roster`（前 R 个本地人类 `id = 'h'+(s+1)`、`name` 取 `localCfg.humans[s]`、后段 bot `'bot:'+s`；`N` 计算规则同 Spec §12.3）；向 Worker 发 `init`（`sessionKind:'local'`、`myPlayerSeeds`（每个 `pid` 的 seed hex）、`myPids`、`memberPeerIds: myPeerId ? [myPeerId] : []`、`myPeerId: myPeerId || 'local'`、`params: localParams`）；构造本页 4 个本地 slot（`id 0..3`、`isFallback: true`、`endpointKey` 用 `makeEndpointKey({ hostPeerId: myPeerId || 'local', minerId: id, isFallback: true })`）与全 4 矿工 `endpointMap`，发 `assignMiners`；发 `{ t:'startLocal', seedHex32: 随机32B hex, roster, settings }`；`phaseLabel = 'playing'`。
        4. **线上房主协调启动** `_startOnlineHostPrepare({ botCount, settings })`：确保本端绑钥 → 构造期望 `seatPlayerIds`（房主 `playerId` 在首项，其余 `roomPeers` 中非 spectator 真人的 `playerId` 按字典序排列）→ `POST /session/request`（body `{ seatPlayerIds, botCount, settings }`）；若遇 409 `PLAYER_KEY_NOT_BOUND`：通过 `mesh.sendBroadcast({ k: 'chainBindNudge' })` 通知全房立即绑钥并每 800ms 重试 `session/request` 至 12s 超时（其他页面 `main.js` 把 `{ k:'chainBindNudge' }` 传给当前 `session.handleMessage` 或直接调本端绑钥函数立即重绑——`handleMessage` 只识别 `chainBindNudge` 这一个控制 `k`，其余非链消息一律忽略）。`session/request` 成功后设 `this.sessionIdHex` 并调 `_joinExistingSession(sessionJson)`。
        5. **线上 guest/观战/迟到恢复加入** `_joinExistingSession(initialJson = null)`（`handleBankNotice` 收到 `prepare`/`activated`/`continued` 且 `sessionIdHex` 匹配时调用，或在主线程创建后传 `sessionIdHex` 调）：`GET /api/chain/bank/session/<id>` 拉 `json`；设 `this.sessionIdHex`/`this.minerSlots`/`this.feePlan`；向 Worker 发 `init`（`sessionKind:'online'`、`myPlayerSeeds`：本端真人座位对应的 `pid` 的 seed（房主 `pid = 0`；其他真人在 `plan.seatPlayerIds` 中找自己的 `playerId` 下标 `idx`，若自己在 `seatPlayerIds` 内则 `myPids = [idx]`、`myPlayerSeeds = { [idx]: seedHex }`，观战者 `myPids = []`、`myPlayerSeeds = {}`）、`memberPeerIds`（房间全部 `peerId` 列表）、`myPeerId`、`params: plan.params`、`bankSessionIdHex: this.sessionIdHex`）；根据 `minerSlots` 选 `ownerPeerId === myPeerId` 的 slot 组成 `{ id, isFallback, endpointKey }` 列表和 `endpointMap`（全部 4 席 `id → endpointKey`）与 `endpointOwners`（`endpointKey → ownerPeerId`）发 `assignMiners`；然后执行一次性 `_reportMinerKeysAndFees(json)`（收到 Worker `'minerKeys'` 消息后把属于本页的矿工公钥逐个 `POST miner-key`（去重已报 `minerId`），并对本端每个 `pid` 用本地 `chainSeed` 对 `feePlan` 中对应项核对 `pubkeyHex === 本端 chainPubkeyHex` 后 `signFeeRecord` 签名 109B hex `POST submit-fee`（只报一次，报前用本地 `playerId` 对应 `pid` 核对））。若 `json.session.status === 'active'`（或收到 `activated`）→ 再拉一次最新 `GET /session/:id` 取 `genesis`/`genesisHashHex`/`genesisPreimageHex` 发给 Worker `setGenesisContext`。
        6. `handleBankNotice(data)`（**续链切换全程不销毁 `ChainPartySession` 实例也不销毁 Worker**，只通过 `prepareContinue`/`switchChain` 切换 Worker 内链实例，UI 连续显示从 `curPs` 承接的画面）：
           - `'prepare'`：若 `sessionIdHex` 与本实例 `this.sessionIdHex` 不同且本实例还没启动链（`phaseLabel === 'preparing'` 且未 `active`）或本实例尚未绑会话（`!this.sessionIdHex`）则调 `_joinExistingSession({ sessionIdHex: data.sessionIdHex })`；已在该会话则忽略。
           - `'activated'`：触发 `_activateJoin()`（拉最新 `GET /session/:id` 校验 `status === 'active'` 与 `genesisHashHex` 后向 Worker 发 `setGenesisContext`）。
           - `'continue-prepare'`：`data.sessionIdHex` 等于当前 `this.sessionIdHex` 时拉 `GET /session/:id` 读 `continuePlanSummary.minerSlots`，选出其中 `ownerPeerId === myPeerId` 的 slot 作为本页预备新矿工列表（可为空数组），连同新 `endpointOwners`（4 个新 `endpointKey → ownerPeerId`）与 `endpointMap`（新 4 矿工 `id → endpointKey`）发给 Worker `{ t:'prepareContinue', sessionIdHex: this.sessionIdHex, slots, endpointOwners, endpointMap }`（Worker 独立暂存新密钥不影响当前旧链运行）。同时若本端是房间当前房主且本次续链由本端触发（或定时器自动续链协调进行中）则继续轮询 `continuePlanSummary.missingMinerIds` 为空后 POST `continue`（新房主自动续链触发逻辑见下与 Task 22）。
           - `'continued'`：若 `data.oldSessionIdHex === this.sessionIdHex` 或本实例正处于续链等待（`this._continuing === true`）或本实例尚未绑定会话：拉 `GET /api/chain/bank/session/<新 sessionIdHex>` 取新 `genesis`/`genesisHashHex`/`genesisPreimageHex`/`minerSlots`/`plan`，更新 `this.sessionIdHex = data.sessionIdHex`、`this.minerSlots`/`this.feePlan`/`this._bankPlayerPool`，向 Worker 发 `{ t:'switchChain', sessionIdHex: data.sessionIdHex, genesis: json.genesis, genesisHashHex: json.genesisHashHex, genesisPreimageHex: json.genesisPreimageHex, endpointMap, endpointOwners }`（注意 Worker `switchChain` 的入参清单也接收 `endpointMap`/`endpointOwners` 字段，Task 20 接口中已注明主线程附带），保持 `this.mode`/`myPeerId`/同一 `app.session` 不变并 emit `'update'`（发给 Worker 的 `switchChain` 消息里显式带上用新 `minerSlots` 算出的 `endpointMap`（`id → endpointKey`）与 `endpointOwners`（`endpointKey → ownerPeerId`））。
           - `'settled'`：更新 `bankSettled` 与 `this.phaseLabel = 'done'`，emit `'update'`（主线程同步刷新积分余额与结算横幅）。
           - `'cancelled'`/`'expired'`：发 `'toast'` 提示（`'链对局已取消或过期，积分已按规则退回'`）并置 `this.phaseLabel = 'error'` emit `'update'`（准备期由主线程 `_handleChainBankNotice` 负责退回大厅）。
        7. Worker 消息处理 `_onWorkerMessage(msg)`：
           - `'minerKeys'`：缓存 `this._localMinerPubkeys = msg.miners`，若已拿到 `sessionIdHex` 且非本地则立即上报矿工公钥到 `/miner-key`（每个只报一次）。
           - `'continueMinerKeys'`：对每个 `msg.miners` 中的 `{ id, pubkeyHex }` 调 `api.request('POST', '/api/chain/bank/session/' + encodeURIComponent(this.sessionIdHex) + '/miner-key', { body: { minerId: id, pubkeyHex, phase: 'continue' } })`（`continue` 阶段接口用旧会话 id 上报预备新矿工公钥，每个只报一次）。
           - `'sendTo'`：`if (this.mesh && msg.toPeerId !== this.myPeerId) this.mesh.sendTo(msg.toPeerId, msg.msg);`
           - `'sendMany'`：遍历 `[...new Set(msg.toPeerIds)]` 排除 `this.myPeerId` 调 `this.mesh.sendTo(pid, msg.msg)`。
           - `'update'`：保存 `this._snapshot = msg.snapshot`；更新 `this.chainStatus`（全局 `independentMiners` = `this.minerSlots.filter(s => !s.isFallback).length`（未拿到 `minerSlots` 时用本地 `localIndependentMinerCount` 估算显示）、`fallbackMiners` = `minerSlots` 中 `isFallback` 数、`playerPool` 取银行会话 `playerPool` 缓存或 `(stakePerPlayer * R)`）、`this.state` getter 返回 `renderCoreState`；`mgResult` 处理：若 `_dismissedKey` 与当前 `snapshot.mgResult` 的 `(id, index, ranking join)` 标记一致则 getter 返回 `null`，否则返回 `snapshot.mgResult`；回放追加：当 `msg.snapshot.confirmedEpoch > this._lastReplayEpoch` 且 `renderCoreState` 存在时用 `appendReplayFrame(this.replay, renderCoreState, 'epoch ' + confirmedEpoch, REPLAY_MAX_FRAMES)` 追加并更新 `_lastReplayEpoch`；触发 `this._emit('update')`。
           - `'events'`：`this._emit('sfx', msg.events || [])`（`main.js` 已把 `'sfx'` 事件传给 `partyUi.playEventSfx(this, events)`——核对 `playEventSfx` 输入是 `GameCore` 事件数组，是的 `local-session.js`/`online-session.js` 都是这么发的！同时把这些 `events` 中 `type === 'minigameStart'`/`'gameOver'` 等类型也触发轻量 UI 反馈？无需，`party.js` 的 `playEventSfx` 与 `state` 轮询渲染已处理）。
           - `'toast'`：`this._emit('toast', msg.text)`。
           - `'genesisStarted'`：`this.phaseLabel = 'playing'` 并 emit `'update'`。
           - `'settleRequest'`：通过 `this.api.request('POST', '/api/chain/bank/session/' + encodeURIComponent(msg.sessionIdHex) + '/settle', { body: msg.payload })` 发送，成功后回 Worker `{ t:'settleResult', sessionIdHex: msg.sessionIdHex, ok: true }` 并置 `this.phaseLabel = 'settling'`（`done` 等银行 `settled` 广播更新），失败回传 `{ ..., ok: false }` 让 Worker 退避重试。本端观战者也可代发（服务端允许任意在房成员提交且服务端独立重放，安全；但限制只由 `myPids.length > 0` 的真人座位页发结算请求减少流量，观战页收到 `settled` 广播即可——规定只 `myPids.length > 0` 的真人页响应 `settleRequest` 自动发 POST，观战页忽略 `settleRequest`）。
        8. 输入采样：构造 `start()`（或 `autoPrepare` 启动流程后）启动 16ms `setInterval`（`unref?.()`）：本地对 `h = 0..R-1` 调 `getInput(h % 4)` → `partyInputMask` → `postMessage({ t:'maskSample', pid: h, mask, atMs: this._now() })`；线上 `myPids.length > 0` 时对 `myPids[0]` 调 `getInput(0)` 采样。
        9. `controlledIds()`（返回 `Set`）、`state` getter（`this._snapshot ? this._snapshot.renderCoreState : null`）、`mg` getter（`this._snapshot ? this._snapshot.mg : null`）精确按 Spec §9.3；`act` 按 Spec §9.3/§12.3（本地找当前 `state.currentSeat` 对应 `pid`（`seat < R` 且非 bot），线上找本端 `myPids[0]`，`'dismissResult'` 本地记 `_dismissedKey` 并 emit `'update'` 不发 Worker，其他发 `{ t:'act', pid, op, payload }`）。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-party-session-facade.test.mjs` 顶部用 `registerHooks({ resolve(specifier, context, next) { if (specifier.startsWith('/shared/')) return { url: pathToFileURL(path.join(ROOT, 'src/shared', specifier.slice(8))).href, shortCircuit: true }; if (specifier.startsWith('/chain/')) return { url: pathToFileURL(path.join(ROOT, 'src/chain', specifier.slice(7))).href, shortCircuit: true }; return next(specifier, context); } })` 映射后动态 `await import('../public/js/game/chain-party-session.js')`。写测试：
  - `shouldUseChainParty`：`''` → true、`'?chain=1'` → false、`'?chain=1&duel=1'` → false、`'?chain=0'` → false、`'?fx=off'` → true；storage `pummel_chain_disabled = '1'` → false。
  - `deriveChainSeedFromSecret` 返回 32B 且同 secret 恒定、不同 secret 不同。
  - **fake Worker 门面契约测试**（`class FakeWorker { constructor() { this.sent = []; this.onmessage = null; this.terminated = false; } postMessage(m) { this.sent.push(m); } emitToMain(m) { this.onmessage({ data: m }); } terminate() { this.terminated = true; } }`）：
    - 本地 `ChainPartySession` 用内存 `storage` + fake `WorkerCtor`：`state` 初始 null，`controlledIds()` 返回 `Set`，注入假 `state` snapshot（含 `core.players` 与 `currentSeat`）后 `controlledIds()` 只含非 bot 本机人类 `id`；`act('roll')` 向 fake Worker 发送 `{ t:'act', pid: 正确座位pid, op:'roll' }`；`act('dismissResult')` 只清 `mgResult` 不发 `act`；收到 Worker `'update'`（带 `renderCoreState`/`mg`/`confirmedEpoch` 等）后触发 `'update'` 监听且 `this.mg`/`this.state`/`this.replay` 更新（`replay` 只在 `confirmedEpoch` 前进时追加且不超过 `REPLAY_MAX_FRAMES`）；`handleBankNotice({ subtype:'activated', sessionIdHex })` 对未绑定期不错误发旧消息；`destroy()` 后 fake `worker.terminated === true` 且再调 `act` 返回 false 不抛错。
    - 桥隔离测试：构造传入 stub `mesh`（含 `subscribe(cb)` 记录 cb 与 `sendTo` spy）：模拟 `cb('message', { from: 'peerB', data: { __pc:1, k:'ptx', sid, payloadHex:'00' } })` 使 fake Worker 收到 `{ t:'inChainEnvelope' }`；模拟 `cb('message', { from:'peerB', data: { k:'state', core:{} } })`（非链游戏消息）**不**发给 Worker；模拟 Worker 发出 `{ t:'sendMany', toPeerIds:['peerA', myPeerId, 'peerA', 'peerB'], msg }` 主线程只对 `'peerB'` 调用 1 次 `mesh.sendTo`（去重且排除本机 `myPeerId`）。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-session-facade.test.mjs`
  Expected: FAIL（`chain-party-session.js` 不存在）。
- [ ] **Step 3: 实现薄 Worker 入口与 `ChainPartySession`**
  按 Interfaces 实现（写全 JSDoc 使 `tsc -p jsconfig.json` 通过——注意 `Worker` 全局类型与 fake 实例兼容，用 `/** @type {any} */` 仅对 `Worker` 实例句柄或具体声明最小 interface typedef 避免滥用 any；`window` 不存在于 Worker 所以门面只在主线程用 `location`/`localStorage` 默认参数要做安全守卫 `(typeof location !== 'undefined' ? location.search : '')` 以免 Node import 时模块顶层报错——所有 `location`/`localStorage` 都只能在函数体默认值或运行时安全访问，模块顶层绝不直接读 `window`/`location`！）。
- [ ] **Step 4: 运行确认通过 + 类型/lint**
  Run: `node --test tests/chain-party-session-facade.test.mjs tests/chain-party-worker-core.test.mjs && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm run lint`
  Expected: PASS 且 typecheck/lint 退出码 0（若 lint 校验 `public/js` 导入路径格式要求 `/chain/` 或相对路径按 lint 规则对齐）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short public/js/chain-party-worker.js public/js/game/chain-party-session.js tests/chain-party-session-facade.test.mjs`
  Expected: 仅 2 个新前端文件与 1 个测试文件（`api.js` 未改动）。

### Task 22: 默认链原生集成（`main.js`/`mesh.js`/`lobby.js`/`home.js`/`party.js`/CSS）与旧路径守卫

**Files:**
- Modify: `public/js/net/mesh.js`（`_dispatch` switch `:412-449` 增加 `case 'chain-bank'`）
- Modify: `public/js/main.js`（`_onMeshEvent`、默认会话分发/`_isResumable`/`_tryResume`/`_resumeHostState`/`_startGuestSession`、checkpoint/手动天梯守卫、`chain-bank` 通知处理与续链替换回调、进房自动预绑钥）
- Modify: `public/js/ui/lobby.js`（`startOnlineParty` `:217-233` 默认链原生）
- Modify: `public/js/ui/home.js`（`launchLocal` `:315-328` 默认链原生）
- Modify: `public/js/ui/party.js`（链原生 HUD 渲染与观战/模式标签微调）
- Modify: `public/styles.css`（链 HUD 样式，沿用现有 CSS 变量）
- Test: `tests/chain-party-default-mode.test.mjs`（测试纯决策辅助/源码契约 + 用 Node 可测纯函数断言守卫规则）及现有全部 `tests/*.test.mjs` 回归

**Interfaces:**
- Consumes: `ChainPartySession`、`shouldUseChainParty`（`./game/chain-party-session.js` 或 `../game/chain-party-session.js` 相对 import）。
- Produces:
  - `mesh.js` `_dispatch` 新增：`case 'chain-bank': this._emit('chain-bank', data || {}); break;`（在 `case 'relay':` 之前；`mesh.js` 文件头注释如有事件列表同步补 `chain-bank`）。因为 `PartyMesh` 构造 `onEvent: (type, payload) => this._onMeshEvent(type, payload)`，`main.js._onMeshEvent('chain-bank', data)` 会自动被调用（无需 `mesh.on`，本类没有 `.on` 只有 `_emit` 调 `onEvent` 与 `listeners`）。
  - `main.js` `_onMeshEvent(type, payload)` 顶部增加：`if (type === 'chain-bank') { this._handleChainBankNotice(payload); return; }`。
  - 新增 `main.js` 方法 `_handleChainBankNotice(data)`：
    - 若 `!data || !data.sessionIdHex` 返回；若 `!shouldUseChainParty()`（含 `?chain=1` 演示页与 `?chain=0`）→ 忽略所有链房间通知（保留旧演示与旧会话）。
    - `prepare`：若本端当前没有相同 `sessionIdHex` 的 `ChainPartySession` 且本端在大厅（`this.screen === 'lobby'`）：动态 `await import('./game/chain-party-session.js')` 创建 `new ChainPartySession({ mode: (this.lobby.hostPeerId === this.lobby.peerId || this._isHost()) ? 'host' : 'guest', mesh: this.mesh, myPeerId: this.lobby.peerId, peers: this.lobby.peers, api: this.api, playerId: this.me.playerId, playerSecret: this.me?.secret || null, roomId: this.lobby.roomId, sessionIdHex: data.sessionIdHex, autoPrepare: false })`，设 `this.lobby.chainNativeSessionId = data.sessionIdHex`，调 `_attachSession(s)`、`showParty(s)`，再调 `s.joinFromNotice(data.sessionIdHex)`（公开方法已声明于 Task 21）触发拉 `GET` 被动加入流程。若本端已经有 `isChainNative` 会话则直接调 `this.session.handleBankNotice(data)` 不新建。
    - `activated` / `continued`：若本端当前 session 不是该 `sessionIdHex` 的 `ChainPartySession` 且当前在大厅 → 同 `prepare` 创建加入；若在会话中则调 `session.handleBankNotice(data)`。
    - `settled`：转发给当前会话 `handleBankNotice(data)`，并重新拉取身份/积分余额刷新 UI（若 `this.api` 有查询账户/身份方法则更新 `this.me` 积分显示；积分显示在 party HUD 由 `chainStatus` 展示，天梯榜刷新沿用 `main.js` 现有拉榜逻辑调用一次——Grep `main.js` 刷新天梯榜方法名（如 `_loadLadder`/`fetchLadder`）后调用，找不到则只更新 UI 奖池状态不发明方法）。
    - `cancelled`/`expired`：转发给当前会话；若本端会话正处于 `preparing` 则结束会话返回大厅并 toast `'链对局准备已取消或超时'`。
    - `continue-prepare`：若本页 Worker 是本局链会话且本页被分配为新矿工或协调员，主线程在 `ChainPartySession` 内部处理（`handleBankNotice` 收到 `continue-prepare` 后由 `ChainPartySession` 拉 `GET` 拿 `continuePlanSummary` 的 `minerSlots` 对本页 `ownerPeerId === myPeerId` 的新 slot 调 Worker `assignMiners` 生成新密钥并用新公钥 `POST miner-key`（`phase:'continue'`）上报——房主客户端（当前新房主 `room.hostPeerId === myPeerId`）在收到链停滞续链触发时负责自动跑 `continuePrepare`→等公钥齐→`continueSession`（见下条））。
  - 链停滞自动续链触发与切换（**同一 `ChainPartySession` 实例与 Worker 内无缝完成，无需销毁重建 `app.session`**）：
    - 区块常新同步：`ChainPartySession` 内部在收到 Worker `'update'` 且确认 `confirmedEpoch` 推进时，每推进 ≥10 个确认 epoch 或距上次上传 ≥5s，从 `snapshot.recentBlocks`（Task 20 已定义输出）中挑出尚未上传过的新块段（主线程记录 `this._lastSyncedEpoch`，挑 `epoch > this._lastSyncedEpoch` 的块，最多取 32 块）自动 `POST /api/chain/bank/session/:id/sync-blocks`（body `{ blocks }`）并把 `_lastSyncedEpoch` 更新为实际上传最大 epoch（上传失败下次 tick 重试不推进 `_lastSyncedEpoch`），保持服务端 `verifiedPrefixes` 接近最新。
    - 自动续链触发：放在 `ChainPartySession` 内（它自己的 2s `_statusTimer` 定时器里检查，不依赖 `main.js` 轮询）：线上 `phaseLabel === 'playing'` 且 `Date.now() - lastConfirmedAtMs > 18000`（18s 无新确认块）且 `this.currentHostPeerId === this.myPeerId`（由 Task 21 的 `setHostPeerId` 实时更新，主线程 `'peers'` 事件调 `session.setHostPeerId?.(payload.hostPeerId)`）且距上次自动续链尝试 ≥60s：置 `this._continuing = true` 并先立即把未上传块上传 `/sync-blocks`，然后由新房主 `POST /api/chain/bank/session/:id/continue-prepare`（服务端广播 `continue-prepare` 使各新矿工 peer 在各自 `handleBankNotice` 中自动发 Worker `prepareContinue` 并上报新矿工公钥）→ 新房主每 1s 轮询 `GET /session/:id` 检查 `continuePlanSummary.missingMinerIds.length === 0` 后调 `POST /continue` → 银行成功后服务端广播 `continued`（发起方自己也把 `POST /continue` 响应里的新会话 JSON 直接按 `handleBankNotice` 的 `'continued'` 分支逻辑处理并设 `_continuing = false`，避免纯等广播单点延迟）；其他端收到 `continued` 广播在各自 `handleBankNotice` 中执行 `switchChain`，全程同一 `app.session` 实例继续玩。若 30s 未凑齐公钥完成续链则 `_continuing = false` 并 toast 提示（60s 后可再试，或 2h TTL 全额退款兜底）。
  - `main.js` 守卫点（精确位置）：
    - `_queueCheckpoint`（`:402`）与 `_flushCheckpoint`（`:415`）：条件里加 `|| s.isChainNative` 直接 return；`session.on('update')`（`:258-266`）里调用 `_queueCheckpoint`/`_maybeReportLadder` 前判断 `!session.isChainNative`（保留旧非链逻辑原样）；`_maybeReportLadder`（`:545`）首行加 `if (s && s.isChainNative) return;`。
    - `_onMeshEvent` `'peers'` 分支（`:731-744`）：`if (this.session && this.session.isChainNative)` 时只调用兼容的 `this.session.handlePeerLeft`（可选）并在 `screen === 'party'` 的 `hostChanged` 分支**直接 `return`**（绝不进入旧 `_onHostChangedInParty` 把 guest 转成房主权威会话或踢回大厅；链会话的矿工变化由 BFT 心跳/超时和续链逻辑处理）。
    - `_tryResume`（`:525` `_onJoined` 后 `resumed` 分支在 `_onJoined` 内 `:698-705`）：`if (resumed && this._isChainPartyEnabledForRoom())` 时先尝试 `GET /api/chain/bank/active-session?roomId=<roomId>` 若返回 `session && session.status === 'active'` 则创建 `ChainPartySession` 并 `joinFromNotice(session.sessionIdHex)` 恢复加入（跳过 `if (wasInParty) this._resumeHostState()` 旧 checkpoint 恢复和向房主 `sendTo` 旧 `{k:'hello'}` 快照请求；加入失败再回退旧逻辑）。
    - `_startGuestSession`（`:874`）首行守卫：若 `this.lobby && this.lobby.chainNativeSessionId` 或（`shouldUseChainParty()` 且本端 `screen !== 'party'` 且本房存在非 legacy 链标记）→ 不启动旧 `OnlineGuestSession`（在 `prepare` 前尚未有 `chainNativeSessionId` 时若收到旧 `k:'state'` 消息也不会误创建旧 guest：把 `_startGuestSession` 的调用点检查条件加 `&& !shouldUseChainParty()` 或只允许在 `?chain=0`/`?chain=1` 演示页启动旧 guest——直接让 `_startGuestSession` 只在 `!shouldUseChainParty()` 时允许启动旧会话！**这是最简洁可靠的总闸**：`shouldUseChainParty()` 为 true 的普通页面上**永不启动旧 `OnlineGuestSession`**，所有链派对入场都通过 `ChainPartySession`（由房主 `startOnlineParty` 或 `chain-bank` 房间通知/`active-session` 恢复触发）。那旧房主权威 `welcome`/`state` 广播来触发 `_startGuestSession` 的地方在普通页面上不会启动旧 guest，guest 只等 `chain-bank` `prepare` 通知加入链会话——完美闭环且无竞争！）。
    - 进房自动预绑钥：在 `_onJoined` 成功进入房间后（`main.js:691` 附近）若 `shouldUseChainParty()` 且 `this.me?.secret && this.me?.playerId` 且非 spectator：异步 `import('./game/chain-party-session.js')` 调 `deriveChainSeedFromSecret` 算公钥并 `this.api.request('POST', '/api/chain/bank/register-key', { body: { playerId: this.me.playerId, playerSecret: this.me.secret, chainPubkey } }).catch(() => {})`（静默失败不影响进房；纯静态无后端 API 时 catch 吞掉即可——本地同屏本来就不调后端）。
  - `ui/lobby.js` `startOnlineParty(app)`（`:217-233`）：保留原 `ordered`/`botCount`/`settings` 组装；若 `shouldUseChainParty()`（动态 `import('../game/chain-party-session.js')` 懒加载，本函数改 `async` 并内部 try/catch 失败 `app.toast` 报错，调用点无需改）→ 创建 `new ChainPartySession({ mode:'host', mesh: app.mesh, myPeerId: l.peerId, peers: players, botCount: l.botCount, settings: { ...l.settings }, getInput: (idx) => app.input.inputFor(idx), api: app.api, playerId: app.me?.playerId || null, playerSecret: app.me?.secret || null, roomId: l.roomId, autoPrepare: true })`，`app._attachSession(session); app.showParty(session); app._patchResume({ inParty: true });`（`l.chainNativeSessionId` 由主线程 `_handleChainBankNotice` 收到服务端 `prepare` 广播时统一写为 `data.sessionIdHex`，覆盖所有 peer 一致）；`else` 走原 `new OnlineHostSession(...)` 原代码不变（保留原 `new OnlineHostSession({ ... })` 行原样使静态匹配旧代码的测试通过）。
  - `ui/home.js` `launchLocal(app)`（`:315-328`）：若 `shouldUseChainParty()` → `new ChainPartySession({ mode:'local', localCfg: { ...app.localCfg }, getInput: (idx) => app.input.inputFor(idx), api: app.api })` 替代 `new LocalSession`，后续 `_attachSession`/`showParty`/toast 键位提示保持原样（本地链 `mode === 'local'` 所以 `party.js` 本地键位 toast 与逻辑兼容）；`else` 走原 `new LocalSession` 不变。在 `main.js` 里 import `shouldUseChainParty`（静态 import 或 `lobby.js`/`home.js` 直接 `import { ChainPartySession, shouldUseChainParty } from '../game/chain-party-session.js';` 静态 import——`chain-party-session.js` 顶层 import 全部为纯 JS 链模块（无 `window` 顶层副作用）可在首页正常加载，包体增量小（纯 JS blake3/ed25519 已被页面其他模块按需用——静态 import 会让所有首页也加载这些链模块文件，可接受（总共几十 KB），或采用动态 `import()` 在开局时懒加载避免首页加载额外链代码（**推荐动态 `import('../game/chain-party-session.js')`**：`startOnlineParty` 和 `launchLocal` 若原来是同步函数，改为 `async function startOnlineParty(app)` / `async function launchLocal(app)`——检查调用点是否 `await` 调用：`home.js`/`main.js` 绑定按钮 `onclick = () => launchLocal(app)` 对 async 函数无需 await 也正常工作（返回 Promise 浮动由函数内部 try/catch 处理异常 toast），查现有 `startOnlineParty` 是否已被 `async`（`lobby.js` 行号 217 附近——让 `lobby.js` 与 `home.js` 改为 async 动态 import 并在内部 try/catch 调 `app.toast` 报错回滚 `_leaveLocal`/清 session，最安全且不增加首页初始脚本负担）。`main.js` 中 `chain-party-session.js` 的使用也统一动态 `await import('./game/chain-party-session.js')`（`_handleChainBankNotice` 改为 async 或内部 `import()` Promise 链，`shouldUseChainParty` 的同步判断用内联同步小函数 `isChainPartyUrlEnabled()`（不 import 链模块，仅检查 `location.search` 和 `localStorage`）放在 `main.js` 顶部 6 行纯函数，与 `chain-party-session.js` 导出的 `shouldUseChainParty` 逻辑完全一致！这样普通非链分支与 `?chain=0` 不加载任何链引擎代码，保留性能与冷启动速度！）。选定**动态 `import()` 懒加载 + `main.js` 内联同步 URL 开关判断函数**为规范。
  - `ui/party.js` HUD 与模式标签：
    - `party.js:422` 模式标签 `s.mode === 'local' ? '本地同屏' : ...` 对 `ChainPartySession` 本地 `mode === 'local'` 显示 `'本地同屏'`，前面或后缀加链徽标组件即可。
    - 在 `renderParty`（`party.js` 渲染函数内，参考 `:118` 附近获取 `s` 处）若 `s && s.isChainNative`：在棋盘/面板顶部容器（选一个稳定存在的 DOM 元素位置，如 `els.partyRoot` 或标题栏容器，读 `party.js:30-60` 找具体容器元素后插入一个幂等更新的 `<div id="chain-native-hud">`）渲染一行简短文本（用 `textContent` 赋值避免 HTML 注入！lint 有 DOM sink 检查（`ci.yml` `Lint (syntax, imports, DOM sinks)`）——**严禁 `innerHTML` 拼接动态值**，用 `document.createElement` + `textContent` 构建节点）：
      `链原生 · epoch {chainStatus.confirmedEpoch} · 独立矿工 {chainStatus.independentMiners}/4{chainStatus.fallbackMiners > 0 ? '（补位 ' + chainStatus.fallbackMiners + '）' : ''} · 奖池 {chainStatus.playerPool} 积分`（本地模式文案 `本地链 BFT · epoch N · 4 本地矿工（同机）`），并在 `chainStatus.phaseLabel === 'preparing'` 时显示 `链对局准备中（等待签名与激活）…` 横幅覆盖或提示；`bankSettled` 为 true 时显示 `积分奖池已结算`。所有 DOM 更新用幂等缓存的节点或每次 render 清空重建节点数组（`party.js` 现有风格就是每次 render 用 `h()` helper 构建节点，`party.js` 里已有 `h('div', ...)` 辅助函数（`:503` 用到 `h`），直接复用 `h` 构造节点最符合文件风格且无 DOM sink 风险！）。

- [ ] **Step 1: 写失败测试**
  在 `tests/chain-party-default-mode.test.mjs` 写纯函数/集成级 Node 测试（不启浏览器）：
  - 若 `shouldUseChainParty` 已在 Task 21 测过，本测试聚焦**服务端 + 房间消息泵 `chain-bank` 链路**：启动 `http-app`（临时 config，`rateLimit` 默认），用两个真实房间客户端通过 HTTP 创建/加入房间，直接调用 `rooms.addMessage(room, null, null, 'chain-bank', { subtype: 'prepare', sessionIdHex: 'ab'.repeat(16), status: 'pending' })`，通过 `GET` 房间 poll 接口（照搬现有测试轮询接口路径）拉到消息 `m.type === 'chain-bank'` 且 `m.data.subtype === 'prepare'`、`m.data` JSON 大小 `< 1024`（验证轻量约束）。
  - `mesh.js` 分发静态/单元测试：读 `src/server` 无关——直接 import `public/js/net/mesh.js` 的 `PartyMesh`（检查 `mesh.js` 在 Node 是否可 import：若它顶层引用 `window`/`RTCPeerConnection` 导致 import 失败则用源码包含断言 + 类原型方法调用：创建不执行构造器的对象 `Object.create(PartyMesh.prototype)` 注入 `_emit` spy 后调 `_dispatch({ type:'chain-bank', data:{ subtype:'settled' }, from:null })` 断言 `_emit` 以 `'chain-bank'` 被调用，而不依赖网络/RTCPeerConnection——若 `mesh.js` 顶层有 `window` 访问，用源码断言 `case 'chain-bank'` 存在或测试里定义 `globalThis.window` 最小 stub 再动态 import）。`_dispatch({ type: 'unknown-other' })` 不触发 `_emit`。
  - 主线程守卫源码契约测试（防回归）：读 `public/js/main.js` 文本断言包含 `s.isChainNative`（或 `.isChainNative`）守卫且 `_handleChainBankNotice` 函数存在；`lobby.js`/`home.js` 包含 `chain-party-session.js` 动态 import。
- [ ] **Step 2: 运行确认失败**
  Run: `node --test tests/chain-party-default-mode.test.mjs`
  Expected: FAIL（`case 'chain-bank'` 与 `_handleChainBankNotice` 尚不存在）。
- [ ] **Step 3: 实现 `mesh.js`/`main.js`/`lobby.js`/`home.js`/`party.js`/CSS 集成**
  先读 `main.js:140-280`（`_attachSession`/`showParty`/`_teardownSession`/`_onHostChangedInParty`）与 `main.js:660-695`（`_onJoined` 完整上下文）以及 `lobby.js` 房间 id 字段，按 Interfaces 精确接线：
  - `_attachSession`（`:250-280`）里 `session.on('update', ...)` 回调对链会话跳过 `_queueCheckpoint`/`_maybeReportLadder`；保留 `'toast'` 和 `'sfx'` 事件监听；`session.state` 为 null 时不提前 `_queueCheckpoint`。
  - `continued`/`settled` 主线程处理简化：续链不替换 `app.session`（同一实例 `handleBankNotice` 内部完成 `switchChain` 后 `session.sessionIdHex` 与 `session.minerSlots` 已更新，主线程只需同步 `this.lobby.chainNativeSessionId = session.sessionIdHex` 并触发一次 `renderParty`/积分查询刷新 UI）；`settled` 时主线程可调用 `this.api.request('GET', '/api/chain/bank/my-account')` 或既有积分查询更新显示，不改动旧 `_ladderReport` 字段逻辑。同时把 `this.session.setHostPeerId?.(payload.hostPeerId)` 加到 `_onMeshEvent` 的 `'peers'` 分支里（非链会话无此方法用可选链调用零影响），使 `ChainPartySession` 的 `currentHostPeerId` 随房间房主迁移实时更新。
  - 链原生会话活跃期间 `main.js` 收到非链 `{ k:'state' }` 等旧同步消息（`:858` 附近）传给 `session.handleMessage` 时，`ChainPartySession.handleMessage` 已忽略（只响应 `chainBindNudge`），不会污染链状态。
  - `party.js` 用现有 `h()` 与 DOM 结构加 HUD，确保 lint DOM sinks 检查通过。
- [ ] **Step 4: 运行相关测试与类型/lint**
  Run: `node --test tests/chain-party-default-mode.test.mjs tests/chain-party-session-facade.test.mjs && npm run lint && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm test`
  Expected: PASS 全绿（`npm test` 若有任何测试因 `main.js` 静态行为改变失败，找出根因修正——不要为过测试删断言；纯静态源码正则测试若匹配旧 `new OnlineHostSession` 行结构，保留 else 分支原代码行不变即可通过）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `git status --short public/ tests/chain-party-default-mode.test.mjs`
  Expected: 仅本任务列出的预期文件。

### Task 23: 真实浏览器 E2E（`e2e:chain-party`）、旧 E2E 隔离与 CI 接入、M4 出口

**Files:**
- Create: `scripts/e2e-chain-party.mjs`
- Modify: `package.json`（`scripts` 增加 `"e2e:chain-party": "node scripts/e2e-chain-party.mjs"`）
- Modify: `scripts/e2e-browser.mjs`（开头加默认链原生冒烟段；原 legacy 段落页面 URL 加 `?chain=0`）
- Modify: `scripts/e2e-multi.mjs`（专测旧房主 relay/观战路径，URL 显式加 `chain=0` 并文件头注明）
- Modify: `.github/workflows/ci.yml`（主 job 在 `e2e:browser` 后加 `Chain-native party E2E` 步骤 `run: npm run e2e:chain-party`）
- Modify: `.github/workflows/chain-e2e.yml`（**保留现有全部步骤与 `check-docs` 必需行原样**，新增 `e2e:chain-party` 步骤）
- Modify: `README.md`、`docs/lockstep-chain.md`、`docs/evm-l2-settlement.md`（白名单 39 与测试计数同步；README 记录 `?chain=0` 开关与新 E2E 命令）
- Test: 本任务即 E2E 脚本 + 全量测试矩阵

**Interfaces:**
- Consumes: `launchChromeCdp`（`scripts/lib/cdp-chrome.mjs`）、`createApp`/`listen`（`src/server/http-app.js`）、`DEFAULT_CHAIN_BANK_CONFIG`（`src/server/config.js`）；`window.__p2pApp`（`main.js:890` 已暴露 `window.__p2pApp = app`）与 `session.debugStats()`（Task 21 已定义公开只读接口）。
- Produces:
  - `npm run e2e:chain-party`：无外部 npm 依赖、自动找本机 Chrome、自动起临时 HTTP app（`os.tmpdir()` 配置 WAL/密钥/ladder/identity，`ladder.minMatchMs = 0`，端口动态 `0` 监听），跑完关闭全部 Chrome 进程与 server、清理临时目录；全部断言通过退出码 0，失败打印详细上下文并退出码 1。
  - `npm run e2e:browser`：同时验收默认链原生冒烟（`/`，无 `chain` 参数）与 `?chain=0` legacy 完整段落。
  - `npm run e2e:multi`：在显式 `?chain=0` 下验收旧房主 relay/观战路径（专测 legacy relay，注释写明；链原生多页+观战由 `e2e:chain-party` 验收）。

- [ ] **Step 1: 先写 `scripts/e2e-chain-party.mjs` 骨架与场景断言（测试即交付物，首轮跑出失败驱动 E2E 调通）**
  编写 `e2e-chain-party.mjs`（结构参考 `scripts/e2e-browser.mjs` 的 CDP 页面对象 `eval`/`goto`/点击封装——先读 `scripts/e2e-browser.mjs:1-100` 复用其 CDP helper 或自建简洁封装）：
  - **场景 1：3 页面默认链原生全流程（2 真人座位玩家 + 1 观战者）**：
    - 起临时 server；开 3 个 Chrome 页面全部打开 `BASE + '/'`（**无 `?chain=1`**）；3 个不同玩家身份建房/加入（观战者以 spectator 角色加入——参考 `e2e-multi.mjs:259` 观战加入方式或 `role: 'spectator'` 参数）。
    - 等 3 页都自动完成链公钥预绑定（`GET /api/chain/bank/account?playerId=...` 确认 `bound === true`，最多等 15s）。
    - 房主页面通过 UI 设置 `app.lobby.settings.trophiesToWin = 1`（使 1 场小游戏即出冠军，缩短 E2E 到分钟级内）并触发与真实用户点击开局相同的入口（点击大厅开局按钮选择器——读 `ui/lobby.js` 开局按钮 id/class 后用 CDP DOM click，或直接调用页面按钮 `.click()`）。
    - 等待全部 3 页 `window.__p2pApp.session && window.__p2pApp.session.isChainNative === true`（超时 45s）并等到 `debugStats().phaseLabel === 'playing'` 或链已开始确认 epoch（`confirmedEpoch >= 0`）。
    - 断言银行会话 `status === 'active'`（`fetch(BASE + '/api/chain/bank/session/' + sid)`）；从 `session.minerSlots` 取每个 `ownerPeerId` 对应的 `minerSlots` 数量，断言每页 `debugStats().localMinerCount` 等于本页 `ownerPeerId === 本页 peerId` 的 slot 数，且全 3 页 `minerSlots.length === 4`、`isFallback` 席位数符合 Q2 规则（3 在线 peer → 前 3 字典序各 1 原生、`isFallback` 数 = 1）。
    - 自动玩家驱动：在房主与另一真人页面分别周期执行真实操作（每隔 600ms 若 `session.controlledIds().size > 0` 且当前回合是自己的座位则 `session.act('roll')` 并在手牌有道具时偶发 `session.act('useItem', ...)`，小游戏进行中周期 `session.sendMgInput({ left/right/action 交替 }, performance.now(), true)`——直接通过 `session` 公开 UI 接口驱动等价于 UI 按钮点击，另断言页面上至少存在棋盘/小游戏 canvas 已绘制像素非全空）。
    - 验证非房主真人的 payload 确实进入确认链：等任意一侧进入小游戏并跑完后（或跑到确认 ≥8 个 epoch 且至少经历一次小游戏），检查 3 页 `debugStats().nonEmptyPayloadCounts` 对应非房主 `pid` 的计数 **> 0**，且 3 页在追平同一 `confirmedEpoch` 时 `confirmedRootHex` 完全相同（允许在不同采样瞬间差 1 个 epoch：写一个轮询直到三页同一时刻 `confirmedEpoch` 相等或 `confirmedRootHex` 相同的重试等待函数）。
    - 继续驱动到整场结束：等待 `GET /session/:id` 返回 `session.status === 'settled'`（超时 120s；若游戏因人类零动作拖延由 bot 托管和 `turnTimeoutFrames` 保证自动推进直至冠军/平局）。断言**无需房主调用旧 `reportLadder`**：三页均收到 `settled`（`debugStats().bankSettled === true` 或 `chainStatus.bankSettled`），查询三真人 `my-account`/`account` 余额满足守恒公式（真人冠军得 `playerPool` 或 bot 胜/平局全退本金，矿工账户按出块奖励入账、金库净变化符合预算守恒——服务端总账可通过对比开局与结算后各真人账户 `balance` 增量与 `poolPayouts` 一致验证）；若冠军是真人且满足天梯条件检查天梯记录 `matchId === rootMatchId` 只出现 1 次。另向 `/settle` 手动重发一次结算包断言返回 `duplicate: true` 且各账户余额不变。
  - **场景 2：对局中途刷新非房主真人页恢复**（可在场景 1 后半段结算前插入，或另起一场短局）：跑到确认 ≥3 epoch 后对该非房主页执行 `Page.reload`（CDP）→ 等页面 `window.__p2pApp` boot 完成且自动恢复到 `session.isChainNative === true` 且 `session.sessionIdHex` 等于原链会话 id（超时 45s）→ 继续驱动确认其 `confirmedEpoch` 追上最新块高度并再次有非空 `pid` payload 进入后续块（或恢复后 `controlledIds` 正确恢复非空）。
  - **场景 3：后台标签页运行不丢链**：把其中 1 个矿工页用 CDP `Page.setWebLifecycleState({ state: 'frozen' })`? 不要 freeze JS 执行（freeze 会冻结 Worker，模拟的是强杀而不是后台节流——真实后台节流测试参考 `scripts/e2e-chain-ticker.mjs` 的做法！先读 `scripts/e2e-chain-ticker.mjs:150-220` 看它如何模拟生产环境后台标签节流（通常用 `Emulation.setFocusEmulationEnabled` + 新开前台 tab 使原页 `document.hidden === true`），照搬它的后台化方法让某矿工页进入真实 `document.visibilityState === 'hidden'` 保持 **20s**（20s 墙钟是 E2E 真实时间不可假时钟跳），期间断言链 `confirmedEpoch` 仍持续推进（quorum ≥3 矿工仍在，即使该后台 peer 的矿工偶尔变慢/暂停，其余 ≥3 矿工继续出块；且若该页是玩家也由其 `turnTimeoutFrames` 或恢复后重连保证不卡死）。结束后恢复原 tab 状态。
  - **场景 4：URL 开关对照与本地默认链**：
    - 新页面开 `BASE + '/?chain=0'` 调本地开局（`launchLocal` 对应 UI 入口或直接 `import` 模块调用与按钮 click）：断言 `app.session.isChainNative !== true`（是旧 `LocalSession`）。
    - 新页面开 `BASE + '/'` 默认本地同屏开局：断言 `app.session.isChainNative === true` 且 `app.session.mode === 'local'`，等链确认 ≥3 epoch 且 `chainStatus.localMinerCount === 4` 或 HUD 文本含“4”/“本地”；本地 2 名人类时两人键盘输入各自 `pid` 生效（至少 `confirmedNonEmptyPayloadCounts` 前两项均 ≥1）。
    - 新页面开 `BASE + '/?chain=1'`：断言 `shouldUseChainParty()` 为 false（或页面 `chainMode === true` 且不自动创建 `ChainPartySession`），旧 `?chain=1` 演示标记正常。
  - 各场景串行执行并打阶段进度日志；最后 `finally` 关闭全部 Chrome target/browser 进程与 HTTP server、删临时目录。
- [ ] **Step 2: 运行 E2E 并迭代修复真实运行问题直到通过**
  Run: `npm run e2e:chain-party`
  Expected: 退出码 0，打印各场景断言通过摘要。若失败，按失败点排查真实模块加载/Worker 路径/WebRTC 传输/窗口参数问题并修复实现（**严禁放宽断言到无意义、严禁把默认改回非链绕过**）。将 E2E 本地跑通总时长记录到输出（控制在 CI 5 分钟内，若 120s 游戏超时偏紧可保持 `trophiesToWin = 1` 且驱动间隔加密到 250ms 让小游戏快速出胜负）。
- [ ] **Step 3: 迁移 `e2e-browser.mjs` 与 `e2e-multi.mjs` 并接入 CI**
  - `scripts/e2e-browser.mjs`：`:222` `host.goto(BASE + '/')` 保持 `/`（默认链原生），在原有第一轮棋盘断言前插入一段“默认链原生冒烟”：开局后等 `isChainNative` 会话就绪与 ≥2 个确认 epoch（若原段落紧接着要测旧房主权威状态机字段如 `guestInputs`，则让**原段落从导航起就用 `?chain=0`**：把原段落入口 URL 改为 `BASE + '/?chain=0'`（含其 reload/重开 URL 同步带 `chain=0`），在函数最前面另写一段独立页面或用同一 host 先开 `/` 完成默认链冒烟后 `goto(BASE + '/?chain=0')` 再跑原 legacy 测试流程——后者最干净：原流程代码几乎不动，只在最前面加一个独立 `runDefaultChainSmoke` 小节并在原流程开始前显式 `goto(BASE + '/?chain=0')`（guest 初始 URL 也带 `?chain=0`））。注意文件内所有硬编码导航/邀请链接若继承 `?chain=0` 则确保 guest 链接保留 query（`main.js` 邀请链接逻辑若默认不带 `?chain=0`，检查并在脚本里手动给 guest URL 拼 `?chain=0`）。跑 `npm run e2e:browser` 至全绿。
  - `scripts/e2e-multi.mjs`：所有页面导航 URL 显式带 `chain=0`（`/` → `/?chain=0`，`/?relay=1` → `/?relay=1&chain=0`，`/?fresh=` → `/?fresh=...&chain=0`），文件头注释注明本脚本在显式 `?chain=0` 下回归旧房主 relay/观战路径（链原生多页+观战由 `e2e:chain-party` 覆盖）。跑 `npm run e2e:multi` 至全绿。
  - `ci.yml` 与 `chain-e2e.yml` 加 `npm run e2e:chain-party` 步骤（保留 `check-docs` 全部必需字符串行原样）。
- [ ] **Step 4: 子路径静态 `deploy-site` 本地链 Worker 冒烟（GitHub Pages 兼容实证）**
  - 运行 `npm run build:site`（产出 `deploy-site/`）；断言 `deploy-site/chain/` 含全部 7 个新模块文件、`deploy-site/shared/bot-policy.js` 存在、`deploy-site/js/chain-party-worker.js` 与 `deploy-site/js/game/chain-party-session.js` 存在。
  - 写一个临时脚本（或并入 `scripts/e2e-chain-party.mjs` 末尾作为场景 5，长期保留进 CI 每次 E2E 自动验证静态子路径——**并入 `e2e-chain-party.mjs` 场景 5 长期保留**，这样 CI 无需额外脚本名）：
    - 起一个极简静态 server 把 `deploy-site` 挂载在**子路径前缀 `/pummel-sub/`** 下（请求 URL 必须以 `/pummel-sub/` 开头，去掉前缀后读 `deploy-site/<rest>` 返回正确 Content-Type），同时提供一个空 API 基址或让 `config.js` 的 API base 指向不存在的端口（本地同屏模式不调 `/api/chain/*` 所以完全不依赖后端 API！注意 `main.js` boot 会调 `api.getConfig()` 失败自动 catch 离线容忍（`main.js:475` 已有 catch），`ensureIdentity` 失败也 catch（`:477`）——所以纯静态本地同屏在离线无后端下可以直接玩！）。
    - 用无头 Chrome 打开 `http://127.0.0.1:<port>/pummel-sub/`（子路径），点击本地同屏开始按钮（或页面上下文调用真实按钮 `.click()`），断言进入 `app.session.isChainNative === true && mode === 'local'`，并且 **真实浏览器 Web Worker** 加载模块无 404/import 错误，在 45s 内确认至少 3 个 epoch（`debugStats().confirmedEpoch >= 2` 且 `localMinerCount === 4`）。若 Worker 内动态 import 或路径失败，Chrome console/pageerror 日志会打印出来，修复路径后重跑直到子路径冒烟通过。
- [ ] **Step 5: CI 其他 E2E 与 M4 全量出口门禁（不 commit）**
  - 逐一实跑 CI 会跑的其余非 EVM E2E（Foundry/anvil 的留 M5 统一跑，CI `ci.yml` 中其余都跑）：
    `npm run signaling:test && npm run stun:self-test && npm run e2e:browser && npm run e2e:chain-party && npm run e2e:multi && npm run e2e:motion && npm run e2e:chain-ticker && npm run e2e:chain && npm run e2e:chain:cross-input`
    （各 E2E 脚本内部自起 server/anvil/Chrome 的按其默认方式跑；若某脚本需要特定环境变量参考其文件头注释。若 `e2e:chain`/`e2e:chain:cross-input` 因 `?chain=1` 豁免规则完全未受影响则直接通过；若 `e2e:chain-ticker` 默认用了某个受影响路径按其脚本目标显式补 `chain=0` 或修正隔离。）
  - 跑 `npm test` 生成新鲜 `.test-summary.json`，按 Global Constraints 精确模板同步白名单数 **`39`**（含 `白名单共 39 个模块` 两处、`39 个文件`、`仅按共享 allowlist（39 个文件）`）与全部测试计数到 README/lockstep/evm 文档；确认无 `stalePatterns` 命中。
  - Run: `npm test && npm run test:chain && npm run lint && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm run docs:check`
  Expected: 全部退出码 0，`docs:check` OK；`git status --short` 只含预期源码/测试/文档/工作流文件，无 commit。

---


## Milestone M5：EVM `VERSION=4` 多座位合约、JS/relayer/indexer 同步与本地 anvil E2E

> M5 出口（Task 27 末尾）必须达到：Foundry `forge test` 全绿（2 个 invariant 函数名保留，总数按实际 test 函数数同步四处字符串），`contracts/PummelSettlement.artifact.json` 重建且 runtime `< 24576`，三条 anvil E2E（`e2e:chain:evm:local`、`e2e:evm:presigned`、`e2e:evm:admin-dispute`）全绿，全部 `chain-evm-*` 离线单测与全量 `npm test` 全绿，`docs:check`（含全部 sha 与 Foundry 计数）/`lint`/typecheck 全绿（白名单仍 39）。**M5 中间任务（24–26）可先重建 artifact 供测试使用，文档 sha/计数集中在 Task 27 末尾一次性同步到位。**
>
> Foundry 环境统一前缀（Git Bash）：`export PATH="$HOME/.foundry/bin:$PATH"`；运行 `forge test` 用 `forge test --match-path "test/foundry/*" -vv`（与 `ci.yml:89` 完全一致）。

### Task 24: Solidity `PummelSettlement.sol` `VERSION=4` 与 Foundry 测试/invariant 重构

**Files:**
- Modify: `contracts/PummelSettlement.sol`
- Modify: `test/foundry/PummelSettlement.t.sol`（含 `PummelSettlementTest` `:34`、`SettlementInvariantHandler` `:1720`、`PummelSettlementInvariantTest` `:1945` 三个合约都在同一文件）
- Generated（本任务末尾生成供 Task 25–27 用，文档 sha 在 Task 27 统一改）: `contracts/PummelSettlement.artifact.json`（由 `npm run contract:artifact` 生成）

**Interfaces:**
- Consumes: 现有 `Settlement` struct（10 字段不变）、`DOMAIN`、两步 owner/`onlyOwner`/`onlyArbiter`/`_recover`/`_verifySigners`/`_signerIndex`/`withdraw`/`mintPoints`（`onlyOwner`）框架。
- Produces（精确合约接口，JS 与测试全部按此对齐）：
  - `uint256 public constant VERSION = 4;`（`:107` 由 3 改 4）；`enum State { None, Opened, Active, Pending, Settled, Frozen, Disputed, Cancelled }`（下标 0..7 不变）。
  - 自定义 error：新增 `error BadSeatWallets();`、`error BadPrizePool();`；删除 `error PrizeWithoutWinner()` 声明及全部 `revert PrizeWithoutWinner()`；其余 error 名沿用原声明不动（保留 `BadWinner()`、`BadFeeTotal()`、`Overdraw()`、`RewardsExceedBudget()`、`BadPlayer()`、`BadState(uint8)` 等）。
  - `Session` struct 26 字段顺序（严格按 Spec §11.2 表）：`host, seatWallets(address[8]), joinedMask, nonzeroMask, rewardBudget, stakePerPlayer, playerPool, feeCreate, feeJoin, rulesHash, genesisHash, deadline, challengeWindowSnap, settleGraceSnap, valEpoch, state, pendingAt, pendingDigest, pendingValidSigs, challenger, bond, challengeBondSnap, evidenceHash, disputeTimeoutSnap, disputedAt, frozenAt`。
  - 事件：
    - `SessionOpened` 改为：`event SessionOpened(bytes16 indexed sid, address indexed host, address[8] seatWallets, uint128 rewardBudget, uint128 stakePerPlayer, uint128 playerPool, uint128 feeCreate, uint128 feeJoin, uint32 deadline, uint16 valEpoch, bytes32 rulesHash, bytes32 genesisHash);`（canonical 签名 `SessionOpened(bytes16,address,address[8],uint128,uint128,uint128,uint128,uint128,uint32,uint16,bytes32,bytes32)`；非 indexed data 区共 **17 words**：`words[0..7]`=`seatWallets[0..7]`、`words[8]`=`rewardBudget`、`words[9]`=`stakePerPlayer`、`words[10]`=`playerPool`、`words[11]`=`feeCreate`、`words[12]`=`feeJoin`、`words[13]`=`deadline`、`words[14]`=`valEpoch`、`words[15]`=`rulesHash`、`words[16]`=`genesisHash`）。
    - `SessionJoined` 改为：`event SessionJoined(bytes16 indexed sid, address indexed player, uint8 seatIndex, uint128 stakePerPlayer, uint128 feeJoin);`（canonical `SessionJoined(bytes16,address,uint8,uint128,uint128)`；data 3 words：`words[0]`=`seatIndex`、`words[1]`=`stakePerPlayer`、`words[2]`=`feeJoin`）。
    - 其余事件声明（`SessionSettled`/`SessionFrozen`/`FrozenResolved`/`SessionCancelled` 等）逐字不变（`FrozenResolved` 调用处把 `sess.playerPool` 作为第 4 参 `prize` 传入）。
  - 函数签名：
    - `open(bytes16 sid, address[8] calldata seatWallets, uint128 rewardBudget, uint128 stakePerPlayer, uint128 feeCreate, uint128 feeJoin, uint32 deadline, bytes32 rulesHash, bytes32 genesisHash) external`（selector 字符串 `open(bytes16,address[8],uint128,uint128,uint128,uint128,uint32,bytes32,bytes32)`，4 个 `uint128`）。
    - `join(bytes16 sid) external`、`settle(bytes16 sid, Settlement calldata s, bytes[] calldata sigs) external`、`challenge`、`expire`、`withdraw`、`resolveDispute`、`expireFrozen`、`expireDisputed` 签名不变。
    - `resolveFrozen(bytes16 sid, uint128[4] calldata rewards, uint8 winner) external onlyArbiter`（去掉 `prize` 参数，改为 3 参数）。
    - `escrowOf(bytes16 sid)` 与 `getSession(bytes16 sid)` 公开视图保留。
  - 内部函数与公式（严格按 Spec §11.3–11.4 定稿公式）：
    - `_popcount(uint256 x)` 内部 pure 固定 8 次循环数低 8 位。
    - `_escrowOf(sess)` = `uint256(sess.rewardBudget) + uint256(sess.playerPool) + uint256(sess.feeCreate) + (_popcount(sess.joinedMask) - 1) * uint256(sess.feeJoin)`（**`popcount - 1`**，因为 host 不缴 `feeJoin`）。
    - `open` 预检：`sid != 0`、状态 `None`、`deadline` 未来、`validators[valEpoch][0] != 0`；`seatWallets` 非零地址两两不同、`humanCount ∈ 1..8`、含 `msg.sender`（找得 `hostSeat`），`uint256(stakePerPlayer) * 8 < (1 << 128)`（**允许 `stakePerPlayer == 0`** 兼容零玩家池彩排；违反以上钱包/溢出规则 revert `BadSeatWallets()`，余额不足 revert `InsufficientPoints()`）。`points[msg.sender] -= rewardBudget + stakePerPlayer + feeCreate`；写全部字段和快照，`playerPool = stakePerPlayer`、`joinedMask = uint256(1) << hostSeat`、`nonzeroMask = ...`；`state = ((joinedMask & nonzeroMask) == nonzeroMask) ? State.Active : State.Opened`（无 `feeJoin == 0` 特判）；发新 `SessionOpened`。
    - `join`：`Opened` 状态，找 `seatWallets[i] == msg.sender`（无则 `BadPlayer`），bit 未置位（已置位 `BadPlayer`），`points >= stakePerPlayer + feeJoin`（`InsufficientPoints`）；扣 `points`、`playerPool += stakePerPlayer`、`joinedMask |= 1 << i`、满足全 join 条件置 `Active`，发 `SessionJoined(sid, msg.sender, uint8(i), sess.stakePerPlayer, sess.feeJoin)`。
    - `_refundEscrow(sid, sess)` 与 `expire(sid)`、`withdraw()`：严格按 Spec §11.3 后补定稿段（已加入真人座位 `seatWallets[i]` 各按 host `stakePerPlayer+feeCreate` 或非 host `stakePerPlayer+feeJoin` 退款并发 `SessionCancelled`；`rewardBudget > 0` 退 `credit[sess.host]` 并发 `SessionCancelled`；调用方先置 `State.Cancelled`）。`playerPool == popcount* stakePerPlayer` 不变量保证全额退完 `_escrowOf`。
    - `_checkSettlement`：`result <= 2`；`result==0` 要 `winner <= 7` 否则非 0 result 要 `winner == 255`（否则 `BadWinner`）；`s.prize == sess.playerPool`（否则 `BadPrizePool`）；`s.totalFee == feeCreate + (popcount-1)*feeJoin`（否则 `BadFeeTotal`）；`sum(rw) <= rewardBudget`（`RewardsExceedBudget`）且 `sum + s.prize + s.totalFee <= _escrowOf`（`Overdraw`）。
    - `_payoutPlayerPool(sess, winner)`：真人有缴座位（`winner <= 7 && seatWallets[winner] != 0 && joinedMask` 对应位 1）得全额 `sess.playerPool`；否则所有已缴非零座位各退 `sess.stakePerPlayer`（合计恒为 `sess.playerPool`）。
    - `_payout(sess, rw, winner)`（3 参精简签名）：校验 `sum(rw) <= rewardBudget` → 给 `validators[sess.valEpoch][i]` 发 `rw[i]` → `credit[treasury] += feeCreate + (popcount-1)*feeJoin` → `_payoutPlayerPool(sess, winner)` → `credit[sess.host] += rewardBudget - sum(rw)`（>0 时）。
    - `_execute` 先 `sess.state = State.Settled` 再 `_payout(sess, s.rewards, s.winner)` 再 `_emitSettled`。
    - `settle` 保持 v3 `:431-473` 控制流（`Active` 分支 `_checkSettlement` 在 `_verifySigners` 前；`result==1` 进 `Frozen` 同时设 `pendingDigest`/`frozenAt`/`pendingValidSigs = valid` 发 `SessionFrozen` 返回；`challengeWindowSnap==0` 直接 `_execute` 否则 `Pending`；`Pending` 分支只验 `digest == pendingDigest` 与成熟时间后 `_execute`）。
    - `resolveFrozen(sid, rewards, winner)`：`onlyArbiter` + `Frozen` 状态；`if (winner > 7 && winner != 255) revert BadWinner();`；`sum(rw) <= rewardBudget`（`RewardsExceedBudget`）；先置 `State.Settled` 再直接调 `_payout(sess, rewards, winner)`，发 `FrozenResolved(sid, sess.pendingDigest, rewards, sess.playerPool, winner)`。
    - `expireFrozen`：`Frozen` 且超时 `frozenAt + disputeTimeoutSnap` → `Cancelled` + `_refundEscrow` + `DisputeTimedOut(sid, false, 0)`；`resolveDispute` uphold true 先清零 `bond` 置 `Cancelled`、发事件、`_refundEscrow`、退 `heldBond` 给 `challenger`，uphold false 验 digest 清 `bond` 把 bond 给 `sess.host`、发事件、`_execute`；`expireDisputed` 超时验 digest、退 `heldBond` 给 `challenger` 后 `_execute` 再发 `DisputeTimedOut(sid, true, heldBond)`；`challenge` 原逻辑不变。

- [ ] **Step 1: 先重写 Foundry 测试为 v4 期望（RED 测试先行）**
  在 `test/foundry/PummelSettlement.t.sol` 更新 `PummelSettlementTest`、`SettlementInvariantHandler`、`PummelSettlementInvariantTest`：
  - 新增/更新测试辅助 `_openMulti`/`_openSeats` 构造 `address[8]` 数组并调新 9 参 `open`；所有原 `open(sid, rulesHash, genesisHash, player1, ...)` 调用改新签名（旧 2 人局映射 `seatWallets = [host, player1, address(0)..]`，`stakePerPlayer` 用测试参数保证 `playerPool` 等于原断言奖池或显式断言新 `playerPool`）。删除全部 `PrizeWithoutWinner` selector/测试引用，改 `BadPrizePool`/`BadSeatWallets`。
  - 新增专项测试函数（独立命名便于 `--match-test` 跑）：
    - `test_OpenMultiSeatAndPartialJoinRules()`：`humanCount` 为 1（`open` 直接 `Active`）、2、3、8；部分 `join` 时 `settle` revert `BadState`；重复 `join`、非座位钱包 `join`、重复地址 `seatWallets`、全零或不含 `msg.sender` 的 `seatWallets` 全部按期望 revert（`BadPlayer`/`BadSeatWallets`）；`feeJoin == 0` 但有未 join 真人时仍保持 `Opened` 不提前 `Active`。
    - `test_TreasuryFeeExcludesHostJoinFeeAndEscrowConservation()`：对 `humanCount = 2, 3, 8` 各验证 `escrowOf(sid)` 精确等于 `rewardBudget + humanCount*stakePerPlayer + feeCreate + (humanCount-1)*feeJoin`；正常真人胜结算后 `treasury` `credit` 增量**严格等于** `feeCreate + (humanCount-1)*feeJoin`（验证 host 不多付一份 `feeJoin`），冠军钱包 `credit` 增量 = `playerPool`，`host` 拿回未用矿工预算，各地址 `credit` 增量总和 == `_escrowOf`。
    - `test_SettleWinnersAcrossSeatsAndBotRefund()`：对每个座位 `0..7` 轮换（`humanCount=8` 覆盖所有 8 座位胜）与 bot 座位胜（`seatWallets[winner] == 0`，构造含 bot 空位的 `seatWallets` 如 `[w0, w1, address(0), address(0), ...]` `winner=2` 或 `3`）：真人座位胜则该钱包得全部 `playerPool`，bot 座位胜则每个真人各退 `stakePerPlayer`；`result=2` + `winner=255` 全退真人；非法组合（`result=0,winner=255`、`result=0,winner=8`、`result=2,winner=0`、`result=1,winner=0`）revert `BadWinner`；`s.prize != playerPool` 在 `result=0/2/1` 三种下都 revert `BadPrizePool`（含 `result=1` 进 `Frozen` 前先触发校验）；`s.totalFee` 错 1 revert `BadFeeTotal`。
    - `test_VersionFourDigestDomainIsolation()`：构造 `VERSION` 域用 `3`（手工 `keccak256(abi.encode(app.DOMAIN(), uint256(3), block.chainid, address(app), s))`）签出的签名调 v4 `settle` 期望 `QuorumNotMet()`/`InvalidSignature` 不被接受（或 `settlementDigest` 断言与手算 `VERSION=4` digest 相等、与 `VERSION=3` digest 不同）。
    - `test_FrozenResolveAndTimeoutAndPartialJoinExpireConservation()`：覆盖 `result=1` 进 `Frozen` 后 `resolveFrozen`（arbiter 选真人座位 `winner` 得池、选 bot 座位或 `255` 退真人，验证 `FrozenResolved` 与 `treasury` fee 守恒）；arbiter 传 `winner = 8`（非 0..7 非 255）revert `BadWinner`；非 arbiter 调 revert；arbiter 超时后任何人 `expireFrozen` 把全部已缴真人原路退回、`treasury` 不得手续费；部分 `join` 的 `Opened` 超 `deadline + settleGraceSnap` 后 `expire` 只退已缴者与 host（`playerPool` 按已缴人数计）且各回收金额与实扣一致；`challenge`/`resolveDispute(uphold=true/false)`/`expireDisputed` 原有断言更新为 N 座位奖池路径并保持 bond 规则原断言（`expireDisputed` 退 challenger bond + 执行原 pending `_execute`，`resolveDispute(false)` bond 罚给 `sess.host`）。
  - 更新 `SettlementInvariantHandler`：内部 `open`/`join` 调用改多座位参数（handler 维护座位钱包数组与当前 `seatCount` 范围），`settle`/`resolveFrozen` 生成合法 `winner`（`result==0` 取 `0..7` 内随机，`result!=0` 取 `255`；`resolveFrozen` 用 `winner ∈ {0..7,255}`），托管追踪与取消/过期调用签名同步；更新 `PummelSettlementInvariantTest`（保留两个函数名 `invariant_PointsBackCreditsAndEscrow` 与 `invariant_NoOrphanValue` **名称不变**，因此 `foundryInvariant` 恒为 **2**）：
    - `invariant_PointsBackCreditsAndEscrow`：`app.totalMinted()` 等于所有已追踪 actor（含 `treasury`、validators、challengers、host、各座位钱包）的 `points + credit` 之和加上所有**未终结会话**（`state ∈ {Opened, Active, Pending, Frozen, Disputed}`，即不等于 `None/Settled/Cancelled`）的 `app.escrowOf(sid)` 之和加上当前仍处于 `Disputed` 的会话 `bond` 之和（把 `_escrowOf` 用公开 `app.escrowOf` 读取保证与合约内部一致，handler 的 actors 列表包含所有进过资金的钱包）；或沿用原 handler 的精确累加结构只把 `lockedEscrow` 公式替换为按上述状态过滤的 `app.escrowOf(sid)` 累加。
- [ ] **Step 2: 运行 Foundry 确认失败（RED）**
  Run: `export PATH="$HOME/.foundry/bin:$PATH" && forge test --match-path "test/foundry/*" -vv`（或先 `forge test --match-test "test_TreasuryFeeExcludesHostJoinFeeAndEscrowConservation|test_SettleWinnersAcrossSeatsAndBotRefund" -vv` 快速看编译/行为失败——因合约 `open` 签名尚未改，首先编译失败或 selector 不匹配，即 RED）
  Expected: FAIL（编译器报参数数量/类型不匹配或断言失败）。
- [ ] **Step 3: 实现 Solidity `PummelSettlement.sol` v4 改动**
  严格按 Interfaces 与 Spec §11 修改合约（约改动 `Session` struct、事件 2 处、error 3 处、`open`/`_checkOpen`/`_emitOpened`/`join`、`settle` 仅内部调 `_checkSettlement`/`_execute` 微调、`resolveFrozen`、`expire` 内部 `_refundEscrow`、`_checkSettlement`/`_payout`/`_escrowOf`/`_digest` 注释、`VERSION = 4`、新增 `_popcount`/`_payoutPlayerPool`）。所有涉及 `sess.player1`/`sess.prize`（指 Session 存储上的旧字段）的引用 grep 确认在合约内清零（`s.prize` 是 `Settlement` 的字段保留存在，不要误删 `Settlement.prize`！用 Grep `sess\.player1\|sess\.prize\|sess\.joined\b` 应为 0 命中）。
- [ ] **Step 4: 运行全部 Foundry 测试与 invariant 至 GREEN**
  Run: `export PATH="$HOME/.foundry/bin:$PATH" && forge test --match-path "test/foundry/*" -vv` 与 `forge test --match-contract "Invariant" --fuzz-runs 512`
  Expected: 全部 PASS（0 failed），2 个 invariant 均通过。
- [ ] **Step 5: 生成 v4 artifact 并检查大小（不 commit，不同步文档 sha 留 Task 27）**
  Run: `export PATH="$HOME/.foundry/bin:$PATH" && npm run contract:artifact && node -e "const a=JSON.parse(require('fs').readFileSync('contracts/PummelSettlement.artifact.json','utf8')); console.log('sha:',a.sourceSha256,'abiLen:',(a.abi||[]).length);"` 并打印 runtime/initcode 字节数（看 artifact JSON 内字段名如 `runtimeBytes`/`deployedBytecode` 长度计算），确认 runtime `< 24576` 字节且 ABI 含新 `open`/`Session`/`VERSION`。
  Expected: 命令退出码 0，runtime `< 24576`。`git status --short` 显示合约、测试与 artifact 修改，无 commit。

### Task 25: JS 离线 EVM 编码/摘要/descriptor/浏览器签名面板与 `decodeSessionReturn`（`evm-tx.js`/`evm-settlement.js`/`evm-descriptor.js`/`evm-browser-settlement.js`）

**Files:**
- Modify: `src/chain/evm-settlement.js`（`:8` 注释、`:29` `SETTLEMENT_VERSION`、`buildEvmSettlement` `:323-434`）
- Modify: `src/chain/evm-tx.js`（`FUNCTION_SIGNATURES` `:93-130`、`encodeOpenCalldata` `:137`、`encodeResolveFrozenCalldata` `:249`、新增导出 `decodeSessionReturn`）
- Modify: `src/chain/evm-descriptor.js`（`descriptorToJson`/`descriptorFromJson` 可选 v4 字段透传）
- Modify: `src/chain/evm-browser-settlement.js`（`buildBrowserSettlementBundle` `:69-92` 透传参数）
- Test: `tests/chain-evm-v4-encoding.test.mjs`（新增）及更新现有 `tests/chain-evm-settlement.test.mjs`、`tests/chain-evm-tx.test.mjs`（若存在——用 `Glob tests/*evm*.test.mjs` 列出实际文件名）

**Interfaces:**
- Consumes: `keccak256`/`keccak256Hex`/`addressToBytes`/`decodeEndBlock` 等现有内部工具（`evm-tx.js` 内已有 `functionSelector`/`rightPad32`/`fixedBytes`/`addressWord`/`word`/`toUint`/`concatBytes` 私有辅助——直接复用，导出 `decodeSessionReturn` 时用文件内现有读取 32B word 的辅助函数或手写 `bytes.slice(i*32,(i+1)*32)`）。
- Produces:
  - `evm-settlement.js`：`export const SETTLEMENT_VERSION = 4;`（`:29`），新增 `export const EVM_STAKE_PER_PLAYER = 25n;`；`SETTLEMENT_WORD_COUNT = 17`、`SETTLEMENT_TUPLE_WORDS = 13`、`SETTLEMENT_TUPLE_TYPE` 与 `encodeSettlement` 结构编码**完全不变**（`Settlement` struct 字段未变，仅 `winner` 数值范围规则变）。
  - `buildEvmSettlement({ descriptor, settlement, node = null, stateRoot = null, prize = 0n, feeCreate = EVM_FEE_CREATE, feeJoin = EVM_FEE_JOIN, rewardBudget = null, rewardScale = 1n, playerPool = undefined, expectedTotalFee = undefined, expectedChainTotalFee = undefined } = {})`（保留原参数名与新增可选参数）：
    - `winner`（输出 `Settlement.winner`）：
      - 若 `decoded.outcomeCommit === true`（99B EndBlock）：`result === 0` 时取 `w = decoded.winnerSeat`（必须 `0..7`），`result !== 0` 时 `w = 255`；若 `settlement.winner !== undefined && settlement.winner !== null && Number(settlement.winner) !== w` 则抛 `Error('settlement winner mismatch with EndBlock winnerSeat')`（调用方多传也必须是同一值）。
      - 若 `decoded.outcomeCommit !== true`（95B legacy Duel EndBlock）：`result === 0` 时要求 `settlement.winner` 为 `0` 或 `1`（若传 `2` 兼容映射为 `'draw'`? 不——v4 明确 `0|1`，传 `2` 抛错并在文档/测试中更新为 `0|1`）；`result !== 0` 时 `w = 255`（替代旧 `winnerOut = 2`）。若调用方显式传 `settlement.winner === 255` 且 `result !== 0` 合法。
    - `prize`（输出 `Settlement.prize`，即链上 `s.prize` 玩家池）：
      - 优先取 `playerPool !== undefined ? toBigIntUint(playerPool, 128, 'playerPool') * scale : undefined`；未提供 `playerPool` 时若 `descriptor.playerPool !== undefined && descriptor.playerPool !== null` 用 `toBigIntUint(descriptor.playerPool, 128, ...) * scale`；再未提供时回退旧逻辑 `toBigIntUint(prize, 128, 'prize') * scale`（默认 `prize = 0n` → `0n`，兼容旧 duel `prize=0` 行为！）。不再保留旧 `if (prizeOut > 0n && winnerOut >= 2) throw` 检查（v4 无此约束，玩家池恒等由合约 `s.prize == sess.playerPool` 校验）。
    - `totalFee`（输出 `Settlement.totalFee`）：
      - `expectedTotalFee !== undefined` 时用 `toBigIntUint(expectedTotalFee, 128, ...)`；其次 `descriptor.totalFee !== undefined && descriptor.totalFee !== null` 时用 `toBigIntUint(descriptor.totalFee, 128, ...)`；两者都未给时回退旧默认 `toBigInt(feeCreate, ...) + toBigInt(feeJoin, ...)`（**注意**：未乘 `scale` 的旧逻辑在 `:394` 是不乘 scale 比较 `decoded.totalFee` 而 `encodeSettlement` 编码 `totalFee` 直接用字段值——读 `:370-398` 保持旧默认分支数值行为完全不变（duel 旧测试全过）；只有显式传了 `expectedTotalFee` 或 `descriptor.totalFee` 时直接用该精确 BigInt 值作为 `totalFeeOut`（按 `toBigIntUint(...,128)` 校验范围））。
      - 对 `decoded.totalFee` 的核对：当提供 `expectedChainTotalFee` 时校验 `decoded.totalFee === toBigInt(expectedChainTotalFee)`（不等抛 `EndBlock totalFee mismatch`）；未提供 `expectedChainTotalFee` 时保持旧默认分支 `decoded.totalFee` 与默认 `expectedFee` 的核对只在**未提供 `expectedTotalFee` 且 descriptor 未提供 `totalFee`** 时执行（显式提供 `expectedTotalFee` 的新 party 模式跳过把链 EndBlock `totalFee` 当 EVM fee 的旧断言，只按需核对 `expectedChainTotalFee`）。
    - `result` 校验 `0/1/2` 与 `rewards` 逻辑保持原样（`rewards` 按 `sortedIds` 槽位与 `budget` 上限检查原样保留）。
  - `evm-tx.js`：
    - `FUNCTION_SIGNATURES.open = 'open(bytes16,address[8],uint128,uint128,uint128,uint128,uint32,bytes32,bytes32)'`（4 个 `uint128`）；`FUNCTION_SIGNATURES.resolveFrozen = 'resolveFrozen(bytes16,uint128[4],uint8)'`；`SELECTORS` 由现有 `:132` 自动重算。
    - `encodeOpenCalldata({ sid, seatWallets, rewardBudget, stakePerPlayer, feeCreate, feeJoin, deadline, rulesHash, genesisHash })`（参数顺序与 Solidity `open` 一致）：`seatWallets` 必须为长度 8 数组（否则 `RangeError`）；编码顺序：`selector(4B)` + `rightPad32(fixedBytes(sid,16))`（1 word）+ 8 个 `addressWord(seatWallets[i])`（8 words）+ `word(toUint(rewardBudget,...,128))` + `word(toUint(stakePerPlayer,...,128))` + `word(toUint(feeCreate,...,128))` + `word(toUint(feeJoin,...,128))`（4 words）+ `word(toUint(deadline,...,32))`（1 word）+ `fixedBytes(rulesHash,32)`（1 word，若 `rulesHash` 传 hex 字符串先转 bytes——沿用原 `fixedBytes` 支持的类型，若原 `fixedBytes` 只接 Uint8Array 则在入口用 `asBytes` 转换支持 hex 字符串与 Uint8Array 双类型）+ `fixedBytes(genesisHash,32)`（1 word）→ 共 `4 + 16*32 = 516` 字节，纯静态无 offset。
    - `encodeResolveFrozenCalldata({ sid, rewards, winner = 255 })`（去掉 `prize` 参数）：校验 `rewards.length === 4` 与 `winner` 整数 `0..255`，编码 `selector` + `rightPad32(fixedBytes(sid,16))` + 4 个 `uint128` word + `word(toUint(winner, 'winner', 8))` → `4 + 6*32 = 196` 字节。
    - `export function decodeSessionReturn(raw)`（`raw` 为 `0x` hex 字符串或 `Uint8Array`）：解码 `getSession` 返回的静态 `Session` tuple（`33` words = `1056` 字节；允许 ABI 外层若为单 tuple 静态内联编码长度恰为 1056 字节——若遇到外层包 32B offset 指针使总长 1088 字节且前 32B 解出 offset=32 的编码也兼容：先读前 32B 若为 32 且总长 1088 则切片 `slice(32)` 得 1056 字节主体，否则要求直接 1056 字节，两者都不符抛 `RangeError`）。按以下精确 word 下标（0..32）解析：
      - `host`：word 0；`seatWallets`：words `1..8`（8 个地址）；`joinedMask`：word 9；`nonzeroMask`：word 10；`rewardBudget`：word 11；`stakePerPlayer`：word 12；`playerPool`：word 13；`feeCreate`：word 14；`feeJoin`：word 15；`rulesHash`：word 16；`genesisHash`：word 17；`deadline`：word 18；`challengeWindowSnap`：word 19；`settleGraceSnap`：word 20；`valEpoch`：word 21；`state`：word 22；`pendingAt`：word 23；`pendingDigest`：word 24；`pendingValidSigs`：word 25；`challenger`：word 26；`bond`：word 27；`challengeBondSnap`：word 28；`evidenceHash`：word 29；`disputeTimeoutSnap`：word 30；`disputedAt`：word 31；`frozenAt`：word 32。
      - 返回对象字段类型约定（写死给所有调用方）：地址字段（`host`/`challenger`/`seatWallets` 元素）返回 `0x` 小写 40hex 字符串；bytes32/bytes16 字段（`rulesHash`/`genesisHash`/`pendingDigest`/`evidenceHash`）返回 `0x` 小写 hex 字符串；`uint256`/`uint128`/金额字段（`joinedMask`、`nonzeroMask`、`rewardBudget`、`stakePerPlayer`、`playerPool`、`feeCreate`、`feeJoin`、`bond`、`challengeBondSnap` 注意 `challengeBondSnap` 是 `uint256`）返回 `BigInt`；以下小整数返回 `Number`：`deadline`、`challengeWindowSnap`、`settleGraceSnap`、`valEpoch`、`state`、`pendingAt`、`pendingValidSigs`、`disputeTimeoutSnap`、`disputedAt`、`frozenAt`（`challengeBondSnap` 在合约 struct 里是 `uint256`（`:94`）所以返回 BigInt——上表已把 `challengeBondSnap` 标为 BigInt，统一检查清单：Number 返回字段为 `['deadline','challengeWindowSnap','settleGraceSnap','valEpoch','state','pendingAt','pendingValidSigs','disputeTimeoutSnap','disputedAt','frozenAt']` 10 个，其余数值字段全 BigInt，严格照此清单）。
  - `evm-descriptor.js`：`descriptorToJson` 返回值在现有字段基础上增加可选字段（仅当源 `descriptor` 上存在非 null 值时输出）：`version` 改为 `2`？**注意兼容性**：`check-docs` 没查 descriptor JSON `version` 字段，现有 `evm-descriptor` 单测可能断言 `version === 1`——保持 `version: 1` 不变避免破坏版本 schema 断言，只**追加可选透传字段** `seatWallets`（若有数组则输出 8 个小写地址字符串）、`stakePerPlayer`（有则 `String(...)`）、`playerPool`（有则 `String(...)`）、`totalFee`（有则 `String(...)`）、`feeCreate`/`feeJoin`（有则 `String(...)`）、`rewardBudget`（有则 `String(...)`），`descriptorFromJson` 反向把存在字段转回（金额转 BigInt，`seatWallets` 保持数组），无这些字段的旧 JSON 行为完全不变（旧测试零修改通过！）。`evm-browser-settlement.js` 的 `buildBrowserSettlementBundle` 无需改签名（它调 `buildEvmSettlement` 不传 `prize`，而 `buildEvmSettlement` 现在会自动读 `descriptor.playerPool`/`descriptor.totalFee`——把 `evm-browser-settlement.js` 的 JSDoc 或类型注释同步即可，源码可零改或仅在需要时透传显式参数）。

- [ ] **Step 1: 写失败测试（RED）**
  新建 `tests/chain-evm-v4-encoding.test.mjs`：
  - `SETTLEMENT_VERSION === 4`；`FUNCTION_SIGNATURES.open` 字符串精确等于 `'open(bytes16,address[8],uint128,uint128,uint128,uint128,uint32,bytes32,bytes32)'`（4 个 `uint128`）且 `SELECTORS.open` 等于 `functionSelectorHex` 重算值；`SELECTORS.resolveFrozen === functionSelectorHex('resolveFrozen(bytes16,uint128[4],uint8)')`。
  - `encodeOpenCalldata` 长度严格 `516` 字节：前 4B selector、第 2 参数区 words[1..8]（字节 36..36+256 偏移 4+32=36 起）8 个地址右对齐 32B word 与输入地址逐一相等、后续各 word 金额/地址/deadline/`bytes32` 与输入精确对应；`seatWallets.length !== 8` 抛 `RangeError`（可用 `cast calldata` 交叉验证 selector 与 calldata 解码一致——可选增强：若 `~/.foundry/bin/cast` 存在跑 `cast calldata 'open(bytes16,address[8],...)' ...` 比对完整 hex 相等！加上这个可选交叉断言非常硬：本机 Foundry 已装，`cast` 必在 `~/.foundry/bin/cast`，测试里若 `existsSync` cast 则执行比对 hex 相等）。
  - `encodeResolveFrozenCalldata` 长度 `196` 字节且默认 `winner = 255`，同样可用 `cast calldata` 比对。
  - `decodeSessionReturn`：手工构造 33 个 word 的模拟 `eth_call` 返回（填充已知值到上述精确 word 下标）断言每个返回字段的名称、类型（BigInt vs Number 清单）与值完全正确；构造前加 1 word offset（1088B）形式也正确解析；坏长度抛 `RangeError`。
  - `buildEvmSettlement` v4：构造 `outcomeCommit: true` 的 99B EndBlock（`result=0, winnerSeat=6`）时输出 `winner === 6` 自动取自 EndBlock（不需外部 `settlement.winner`；外部传 `winner: 2` 冲突抛错）；`result=2, winnerSeat=255` 时输出 `winner === 255`；`expectedTotalFee` 与 `playerPool` 参数精确生效输出 BigInt 值；95B legacy EndBlock `result=0` 传 `settlement.winner = 1` 输出 `winner = 1`、`result=2` 输出 `winner = 255`（不再输出 2）。
  - `descriptorToJson`/`descriptorFromJson`：带 v4 可选字段往返保留 `seatWallets`/`playerPool`/`totalFee`；旧版 JSON（无这些字段）往返结果与升级前结构一致。
  - 更新 `Glob tests/*evm*.test.mjs` 中引用 `encodeOpenCalldata`/`encodeResolveFrozenCalldata`/`SETTLEMENT_VERSION`/`winner === 2`（旧 draw 2）的离线单测到新接口（先运行确认失败 RED）。
- [ ] **Step 2: 运行新测试与受影响旧 EVM 离线测试确认失败**
  Run: `node --test tests/chain-evm-v4-encoding.test.mjs` 及 `Glob tests/*evm*.test.mjs` 中涉及编码/settlement/descriptor 的文件
  Expected: FAIL（旧签名/长度不符）。
- [ ] **Step 3: 实现上述 4 个 `src/chain` 文件改动**
  按 Interfaces 精确实现（`evm-tx.js` 中 `toUint`/`addressWord`/`fixedBytes` 用法照 `:137-160` 现有写法；`decodeSessionReturn` 读地址 word 取后 20 字节拼 `'0x' + hex40`，读 `bytes32` word 拼 `'0x' + hex64`）。
- [ ] **Step 4: 运行确认通过**
  Run: `node --test` 加上全部 `Glob tests/*evm*.test.mjs` 列表
  Expected: PASS（`evm-relayer`/`indexer` 相关的旧测此时若还引用旧 `buildOpenParams`/`getSession` 字段会在 Task 26 同步——为保证 Task 25 本任务测试命令全绿，本任务 Step 4 先跑 `tests/chain-evm-v4-encoding.test.mjs` 与 `settlement`/`tx`/`descriptor`/`browser` 相关的测试文件（Task 26 覆盖 relayer/indexer/queue/gate 后 M5 统一全跑）；明确列出本步只跑已改模块对应的测试文件，避免把尚未到 Task 26 的文件提前跑失败）。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `npm run lint`（`evm-*` 在浏览器白名单内的文件改动必须符合 lint import 规则）
  Expected: 退出码 0。

### Task 26: `buildOpenParams`/`openValue`/relayer/CLI/queue/daemon/indexer/bridge 与对应离线单测同步

**Files:**
- Modify: `src/chain/evm-relayer.js`（`buildOpenParams` `:216-270`、`openValue` `:273-277`、`settleFromPayload` `:530-566`、`resolveFrozenSession` `:586-588`；`openSession` `:512` 直传 `params` 自动兼容新 `open` 参数无需改）
- Modify: `scripts/evm-relayer.mjs`（usage 文本 `:387`、CLI `open` `:584-600`、`settle` `:577` `settlementArgs`、`governance-calldata` `resolve-frozen` `:515-522`、`resolve-frozen` 执行 `:695-703`）
- Modify: `src/chain/evm-settlement-queue.js`（检查并同步 `settleFromPayload`/`settleSession` 参数与 `getSession` 预检）
- Modify: `scripts/evm-relayer-daemon.mjs`（队列 job 字段同步，保留主网拒 `validatorKeys` 与 `validator-key` 门禁原样）
- Modify: `src/chain/evm-indexer.js`（`TOPIC`/`SessionOpened` `:115`、`SessionJoined` `:128`、session 跟踪字段 `player1`（`:303,365,381,544`）、`winner` 范围（`:92` 等）、`:584` 托管守恒公式）
- Modify: `src/chain/evm-points-bridge.js`（若引用旧 `open`/`getSession`/`winner` 字段同步）
- Test: 更新 `tests/chain-evm-relayer.test.mjs`、`tests/chain-evm-indexer.test.mjs`、`tests/chain-evm-settlement-queue.test.mjs` 等所有 `Glob tests/*evm*.test.mjs` 中相关文件

**Interfaces:**
- Consumes: Task 25 的 `encodeOpenCalldata`/`encodeResolveFrozenCalldata`/`decodeSessionReturn`/`buildEvmSettlement`/`SETTLEMENT_VERSION=4`。
- Produces:
  - `evm-relayer.js` `buildOpenParams` v4 新参数签名：
    `buildOpenParams({ descriptor, seatWallets = null, hostAddress = null, player1 = null, deadline = null, ttlSecs = 0, nowSec = null, rewardBudget = null, stakePerPlayer = 0n, feeCreate = EVM_FEE_CREATE, feeJoin = EVM_FEE_JOIN, rewardScale = 1n, rewardEpochs = EVM_REWARD_EPOCHS })`（用 `stakePerPlayer` 替代旧 `prize` 参数，默认 `0n`）：
    - `seatWallets` 提供时必须长度 8 否则抛 `RangeError`；未提供时要求 `player1` 与 `hostAddress` 都非空 → 构造 `[hostAddress, player1, ZERO_ADDRESS×6]`（`hostAddress` 在 `evm-stage` 传 `host.address`；CLI 传 relayer 地址或 `--host-address`）；规范化全部 8 个元素为小写 `0x` 40hex 地址并检查非零地址两两不同（重复非零地址抛 `RangeError`）。
    - 返回对象字段：`{ sid, rulesHash, genesisHash, seatWallets: 规范化8地址数组, rewardBudget: budget, stakePerPlayer: toBigInt(stakePerPlayer, 'stakePerPlayer') * scale, feeCreate: toBigInt(feeCreate), feeJoin: toBigInt(feeJoin), deadline: deadlineOut, rewardScale: scale }`——**返回字段顺序/键名严格对应 `encodeOpenCalldata` 解构字段**（`sid, seatWallets, rewardBudget, stakePerPlayer, feeCreate, feeJoin, deadline, rulesHash, genesisHash` 全部存在，`encodeOpenCalldata` 忽略多余 `rewardScale` 键没问题）。
    - `openValue(params)` 改为 `toBigInt(params.rewardBudget) + toBigInt(params.stakePerPlayer ?? 0n) + toBigInt(params.feeCreate)`（JSDoc 注释同步改为“host 在 open() 需预付的 points = rewardBudget + 自身 stakePerPlayer + feeCreate”——不再含 `prize`）。
    - `settleFromPayload({ descriptor, payload, stateRoot = null, prize = 0n, feeCreate = EVM_FEE_CREATE, feeJoin = EVM_FEE_JOIN, rewardBudget = null, rewardScale = 1n, validatorKeys = null, sigs = null, playerPool = undefined, expectedTotalFee = undefined, expectedChainTotalFee = undefined, ...txOpts })`：把新三个参数透传给 `buildEvmSettlement`（`prize` 保留传参兼容：若 `playerPool === undefined` 且 `prize !== 0n` 可让 `buildEvmSettlement` 原有 `prize` 回退分支处理——直接把 `{ descriptor, settlement: payload, stateRoot, prize, feeCreate, feeJoin, rewardBudget, rewardScale, playerPool, expectedTotalFee, expectedChainTotalFee }` 传入，`buildEvmSettlement` 内部处理 `undefined` 回退）。签名/广播流程不变。
    - `resolveFrozenSession({ sid, rewards, winner = 255 } = {}, opts = {})`：去掉 `prize` 参数，调 `encodeResolveFrozenCalldata({ sid, rewards, winner })`。
    - 若 `EvmRelayer` 或文件内其他方法有 `getSession`/`eth_call` 解码：grep `src/chain/evm-relayer.js` 内 `getSession`（前面 Grep 只有 `evm-tx.js:306` `encodeGetSessionCalldata` 无 relayer 内部解码方法），无需新增方法；E2E 与测试自己 `eth_call` 后用 `decodeSessionReturn` 解码。
  - `scripts/evm-relayer.mjs`：
    - CLI `open`（`:584-600`）：`--player1` 改为可选兼容参数，新增 `--seat-wallets`（逗号分隔地址字符串，长度 `1..8` 个非空地址或完整 8 个（含 `0x000...000`）——解析成数组长度 `<8` 时补零地址到 8 个；若长度 8 原样使用）与 `--host-address`（可选，默认取 `makeRelayer(values).address` 作为 host 地址传给 `buildOpenParams`）、`--stake-per-player`（默认 `'0'`，转 BigInt）替代旧 `--prize`（若用户仍传 `--prize` 明确报错提示改用 `--stake-per-player` 或保持映射？明确改为支持 `--stake-per-player`，usage 文本同步写新用法）；构造 `seatWallets` 数组（有 `--seat-wallets` 用之，否则用 `[hostAddr, values.player1]` 补零到 8 个）传给 `buildOpenParams({ descriptor, seatWallets, rewardBudget: ..., stakePerPlayer: BigInt(values['stake-per-player'] ?? 0), deadline, ttlSecs, feeCreate, feeJoin, rewardScale })` 并调 `relayer.openSession` 输出 `{ params: openParams, pointsRequired: openValue(openParams), tx }`。
    - `governance-calldata` 与 `resolve-frozen` CLI 动作（`:515-522` 与 `:695-702`）：去掉 `prize` 传参、默认 `winner` 改为 `255`（`--winner` 允许 `0..7` 或 `255` 校验），usage 说明文本（`:358,:387`）同步写 `winner` 取值 `0..7 seat | 255 none`；`governance-calldata` 的 `open`（若支持 `open` 动作）同步新编码。检查 CLI 里 `safe-calldata` 对 `open`/`resolve-frozen` 的分支（`tests/chain-evm-relayer.test.mjs:792` 测 `safe-calldata resolve-frozen` 解析输出 JSON `action` 与 `data`/`calldata`——同步测试断言新 calldata 长度与解码字段）。
  - `evm-settlement-queue.js` 与 `scripts/evm-relayer-daemon.mjs`：读文件中调用 `settleFromPayload`/`buildEvmSettlement`/`resolveFrozenSession` 的行把 `prize` 传参改为 `playerPool`/`expectedTotalFee`（或透传 job 上的同名字段），其余重试、nonce、daemon 主网 `validatorKeys` 双层门禁与 `expire-frozen`/`expire-disputed` job 类型完全保留不动。
  - `evm-indexer.js`：
    - `SessionOpened` 新 topic0 = `keccak256(utf8('SessionOpened(bytes16,address,address[8],uint128,uint128,uint128,uint128,uint128,uint32,uint16,bytes32,bytes32)'))` 十六进制（用文件内已有 keccak/utf8 方式计算，不要手抄 hash）；解码 `:115` 附近：`sid = topicSid(topics[1])`、`host = topicAddress(topics[2])`（`player` indexed 位置改为 host），data words 共 17 个：`seatWallets = words.slice(0, 8).map(wordToAddressHex)`、`rewardBudget = big(words[8])`、`stakePerPlayer = big(words[9])`、`playerPool = big(words[10])`、`feeCreate = big(words[11])`、`feeJoin = big(words[12])`、`deadline = Number(big(words[13]))`、`valEpoch = Number(big(words[14]))`、`rulesHash`/`genesisHash`（按原文件 bytes32 格式返回带 `0x` hex）。session 内部跟踪对象把 `player1` 改为 `seatWallets`（长度 8 数组）与 `nonzeroMask`/`playerPool`/`stakePerPlayer`（保留 `host`/`playerPool` 等，查 `:303,365,381,544` 用到 `player1` 的地方全部改为基于 `seatWallets` 非零地址集合跟踪“已知相关钱包”——守恒检查 actor 集合加入所有非零 `seatWallets` 地址）。`SessionJoined` topic0 改新 canonical `SessionJoined(bytes16,address,uint8,uint128,uint128)`，`:128` 解码 `sid = topicSid(topics[1])`、`player = topicAddress(topics[2])`、data `seatIndex = Number(big(words[0]))`、`stakePerPlayer = big(words[1])`、`feeJoin = big(words[2])`（内部逻辑 `s.joined` 或 `joinedMask` 用 `joinedMask |= 1n << BigInt(seatIndex)` 更新并累加 `playerPool`——与链上状态同步）。
    - `winner` 解码值域（`:92`、`:146`、`:189` 等 `winner` 字段）：解码本身是 `Number(big(...))` 天然支持 0..255 无需改解码器，但若有 `winner <= 2` 或 `winner === 2` 的语义假设改为 `winner <= 7 || winner === 255`（`result !== 0` 时 `winner === 255`）。
    - `:584` 附近 `value conservation mismatch` 守恒计算：先读 `:540-605` 理解现有公式（`points + credit + lockedEscrow`），把锁定托管 `lockedEscrow` 项改为新托管公式：`sess` 未终结时锁定的金额 = `BigInt(rewardBudget) + BigInt(playerPool) + BigInt(feeCreate) + (joinedCount - 1) * BigInt(feeJoin)`（`joinedCount` 用 `popcount` 或跟踪 `seatWallets` 非零位计数与 `joinedMask` 一致——直接用 `session.playerPool`（indexer 维护的已缴 stake 池）+ `rewardBudget` + `feeCreate` + `joinedNonHostCount * feeJoin`，或直接由 indexer 维护 `joinedCount` 减 1 计算 `feeJoin` 份数），并保证 `known` actor 钱包集合包含全部非零 `seatWallets`、`treasury` 与 `validators`（若原公式已含 treasury/validators 沿用原集合）。同步更新 `tests/chain-evm-indexer.test.mjs` 的期望。

- [ ] **Step 1: 先更新离线单测为 v4 期望（RED）**
  更新 `tests/chain-evm-relayer.test.mjs`（`buildOpenParams`/`openValue` 断言新字段与 `openValue = budget + stakePerPlayer + feeCreate`；`settleFromPayload` 新参数；`resolveFrozenSession` calldata 196B 与 `winner=255` 默认；`safe-calldata` 输出解码）、`tests/chain-evm-indexer.test.mjs`（新 `SessionOpened`/`SessionJoined` topic 与 data 布局、多座位 winner、`player1` 不再出现相关断言改为多座位钱包、守恒测试含非零 `seatWallets`）与 `Glob tests/*evm*.test.mjs` 其余失败相关测试；另在 `chain-evm-relayer.test.mjs` 加一个用 `cast calldata`（若可用）交叉比对 `buildOpenParams` → `openSession` calldata 的测试（或放在 Task 25 已加，Task 26 直接复用）。
- [ ] **Step 2: 运行相关离线测试确认失败**
  Run: `node --test tests/chain-evm-relayer.test.mjs tests/chain-evm-indexer.test.mjs`（及 `Glob tests/*evm*.test.mjs` 其余离线文件，排除必须 anvil 的 E2E——单测都是离线 mock fetch，可直接跑）
  Expected: FAIL（旧实现字段/编码不符新断言）。
- [ ] **Step 3: 实现上述文件改动**
  按 Interfaces 实现（先读 `evm-indexer.js:80-135,290-410,540-615` 和 `evm-settlement-queue.js`/`evm-relayer-daemon.mjs` 相关段确保改动贴合现有代码结构；绝不削弱 daemon 主网 `validatorKeys` 门禁与 preflight/attestation 校验——跑 `chain-evm-mainnet-gate.test.mjs` 等门禁单测确认原样通过）。
- [ ] **Step 4: 运行全部 `tests/*evm*` 离线单测**
  Run: `node --test tests/chain-evm-*.test.mjs`（这些文件名都是 `chain-evm-*` 离线测试；确认 `Glob tests/chain-evm-*.test.mjs` 里没有自起 anvil 的文件——若某个测试自起 anvil 也可直接跑，本机 Foundry 在 `~/.foundry/bin` 加到 PATH 后均可跑：命令改为 `export PATH="$HOME/.foundry/bin:$PATH" && node --test tests/chain-evm-*.test.mjs`）
  Expected: 全部 PASS。
- [ ] **Step 5: 检查点（不 commit）**
  Run: `npm run lint && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json`
  Expected: 退出码 0。

### Task 27: 三条 anvil E2E 升级多座位实跑与 M5 artifact/sha/Foundry 计数/文档收口

**Files:**
- Modify: `scripts/lib/e2e-evm-stage.mjs`（`TOPIC` `:39-42`、`evmPreGame` `:115-200`、`settle` 段 `:293` 附近与 payout 断言——先读全文件约 330 行一次性理清所有旧 `open`/`winner`/`prize`/`SessionOpened`/`SessionJoined` 假设）
- Modify: `scripts/e2e-evm-presigned.mjs`（`:125` 手解 `getSession` words 改 `decodeSessionReturn` 及所有 `open`/`winner`/`prize` 相关断言）
- Modify: `scripts/e2e-evm-admin-dispute.mjs`（`:283` 改 `decodeSessionReturn`、`:441` `settleFromPayload`、`:573-576` 与 `:579` `resolveFrozen` CLI 参数和 `open`/`settle` 相关断言）
- Modify（如需要）: `scripts/e2e-chain-duel.mjs`、`scripts/e2e-chain-evm-local.mjs`（若其中有 `open`/`prize`/事件 topic 硬编码一并同步；`e2e-chain-evm-local.mjs` 主逻辑是 anvil 部署+启动参数和调 `e2e-chain-duel.mjs --evm`，检查它的部署/owner 设置无需改业务签名）
- Generated: `contracts/PummelSettlement.artifact.json`（最终确认一次 `npm run contract:artifact`）
- Modify（文档 sha/字节数/Foundry 计数同步）: `README.md`、`docs/evm-l2-settlement.md`、`docs/audit-readiness-package.md`、`docs/lockstep-chain.md`、`deployments/README.md`、`deployments/mainnet-attestation.example.json`、`.github/workflows/ci.yml`

**Interfaces:**
- Consumes: Task 24–26 全部合约、JS、relayer、CLI、indexer 接口；`decodeSessionReturn`（`evm-tx.js`）；`scripts/lib/local-evm.mjs` 的 `startLocalEvm`。
- Produces:
  - 三条 anvil E2E 在 v4 合约上真实部署、多座位 `open`/`join`/`settle`/争议/冻结/预收签名全流程通过且守恒：
    - `e2e:chain:evm:local`（4 浏览器 `?chain=1&duel=1` Duel + 浏览器签名面板 + 链上 `open/join/settle`）：`?chain=1` 页面保持 `RoomChainSession`/`DuelMatchBridge`（不受 M4 派对默认链影响），EVM 参数映射为 v4：`seatWallets = [host.address, player1.address, 0x0000000000000000000000000000000000000000 × 6]`，`humanCount = 2`，`stakePerPlayer` 用测试原值（旧默认 `0n` 时 `playerPool = 0` 与原 `prize = 0` 一致；若某测试显式设了非 0 `prize` 则设 `stakePerPlayer = 旧prize/2` 并令期望 `playerPool = 2*stakePerPlayer`），`winner` 语义：Duel `outcomeCommit=false` 的 95B EndBlock 通过 `settlement.winner` 显式传 `0`（host 座位胜）或 `1`（player1 座位胜）或 `result != 0` 时 `255`，链上 `credit` 派给 `seatWallets[winner]`（座位 0 = host 钱包、座位 1 = player1 钱包）——金额与收款人地址与旧版一致！`TOPIC.SessionOpened`/`TOPIC.SessionJoined` 换成新 canonical 字符串计算哈希（`evm-stage.mjs:40-41`），事件 data 解析按新 17 words / 3 words 布局；`getSession` 读取统一改用 `decodeSessionReturn`。
    - `e2e:evm:presigned`：预收独立验证者签名（`--validator-key-env`）流程升级到多座位——在保留原 2 人预收签名断言基础上**新增一段多座位断言**（例如 3 个真人钱包 `seatWallets = [wA, wB, wC, 0...]` `humanCount = 3` 的 `open` + 2 次 `join` → 全员 join 后 `Active` → 用验证者预收签名 `settle` 令 `winner = 2`（第 3 座位胜）→ 验证第 3 座位钱包 `credit` 增加 `playerPool = 3*stakePerPlayer`；再另测一次 bot 座位 `winner` 或平局 `winner = 255` 退真人池路径或 `reconcile` 对账一致）——使 `e2e:evm:presigned` 真正覆盖 EVM 多座位任意座位 winner 与预收签名 reconcile（满足 Spec §11.6 要求）。
    - `e2e:evm:admin-dispute`：admin/dispute 场景全部迁移 v4（`getSession` 统一 `decodeSessionReturn`），`resolve-frozen` 相关负例（`:573-576`）：非 arbiter 拒绝、`rewards` 超 `rewardBudget` 拒绝（`RewardsExceedBudget`）、非法 `winner`（如 `--winner 8` 非 0..7 非 255）期望 revert `BadWinner`（替换原 `prize:1n,winner:2`/`PrizeWithoutWinner` 用例）、对已 `Settled` 会话调用 revert `BadState`；保留两步 `transferOwnership`/`acceptOwnership`、争议超时 `expireDisputed` 退 challenger bond + 原 pending 执行、冻结 `resolveFrozen` 分配与 `expireFrozen` 退款断言（退款金额按 v4 各缴费人原路退还公式断言）。CLI `resolve-frozen` 命令参数去掉 `--prize`、加 `--winner 0` 或 `255` 合法值。
  - 文档同步（全部满足 `check-docs.mjs`）：
    - `contracts/PummelSettlement.artifact.json` 为最终源码最新构建；`deployments/mainnet-attestation.example.json` 的 `artifactSourceSha256` 更新为新 `sourceSha256`；`docs/audit-readiness-package.md` 含新 `sourceSha256`。
    - `docs/evm-l2-settlement.md`：当前 v4 `sourceSha256` 值出现位置与旧 sha `f706a5595ab92a170b5a3de1507e05d053071c0d8ec94f1632cf51e8a99d0b43` 引用处理——旧 sha 每次出现都必须在它前面 60 字符内带 `旧版 v3` 或 `历史`（同时确认该句匹配正则 `/sourceSha256[^0-9a-f\n]{1,20}([0-9a-f]{64})/`：如果句子里先写了 64hex sha 再写 `sourceSha256` 字样不会匹配，必须让 `sourceSha256` 字样在 sha 前 1..20 个非 hex 字符内！写法规范：写 `旧版 v3 合约的 sourceSha256（此前版本字节码）为 <64hex>`——检查 `<64hex>` 前 60 字符内确实有 `旧版`/`此前版本`，且 `sourceSha256` 与 `<64hex>` 之间隔的字符（如 `` ` `` 或 ` = `）都在 1..20 个非 hex 字符内，注意不要在中间插带 hex 字母的英文单词如 `sha`/`bytes` 因为正则 `[^0-9a-f\n]` 禁止 `a-f` 字母出现在 `sourceSha256` 和 64hex 之间！例如写 ``旧版（此前版本）sourceSha256：`f706...` `` —— `sourceSha256` 后紧跟 ``：` ``（非 hex 字符）然后直接 64hex，中间距离 2–3 字符，完全合规！而且句子前部含 `旧版` 距 match.index 也在前 60 字符内。**这是非常容易踩坑的正则细节，计划里给出这个精确安全写法模板**。）确保全文至少 3 处合法 `sourceSha256` 引用满足检查。同步 v4 `Session`/`open`/`winner`/`prize` 说明、17-word digest 不变与 `VERSION=4` 隔离说明、`stakePerPlayer`/`playerPool`/`feeJoin`（`humanCount-1` 份）托管守恒公式、runtime 字节数与 ABI 项数、旧 `base-sepolia` 部署记录明确标注“旧版 v3 字节码部署记录，非当前 v4 字节码彩排证据”。
    - Foundry 计数：按 `scripts/check-docs.mjs` 第 2b 节实际解析出的 `foundryUnit`、`foundryInvariant`（应为 2）、`foundryTotal` 更新 README、`evm-l2-settlement.md`、`deployments/README.md` 与 `.github/workflows/ci.yml:88` 的 `- name: Foundry test (...)` 标签。
    - `ci.yml` 中三条 EVM E2E 步骤的标签文字（如 `(anvil, 180 assertions)`、`4-browser duel ... (anvil, 106 assertions)`）若断言数变化或业务升级为多座位描述，同步标签文本为实际描述与新断言数（`check-docs` 不强校验这三个标签，但保持名实一致）。

- [ ] **Step 1: 更新三条 E2E 脚本（测试先行，先在未适配完处看到失败）**
  按 Interfaces 改 `scripts/lib/e2e-evm-stage.mjs`、`scripts/e2e-evm-presigned.mjs`（含新增多座位任意座位 winner 预收签名段）、`scripts/e2e-evm-admin-dispute.mjs`，并检查 `scripts/e2e-chain-duel.mjs`/`scripts/e2e-chain-evm-local.mjs` 内是否有旧 `getSession` word 手解或旧事件 topic（用 Grep `SessionOpened|SessionJoined|getSession|winner` 搜这三个脚本把命中处一并改）。
- [ ] **Step 2: 运行三条 anvil E2E 确认通过**
  Run: `export PATH="$HOME/.foundry/bin:$PATH" && npm run e2e:evm:admin-dispute && npm run e2e:chain:evm:local && npm run e2e:evm:presigned`
  Expected: 三条均退出码 0 打印全部断言通过；若失败根据链上 revert reason / 断言差值修到通过（不改合约守恒红线，不删断言；断言总数若减少需有对应等价新断言覆盖）。
- [ ] **Step 3: 运行 Duel 跨链 EVM 与全部离线测试**
  Run: `export PATH="$HOME/.foundry/bin:$PATH" && node scripts/e2e-chain-duel.mjs --evm`（`e2e:chain:evm` 同一脚本——若该模式需要特定 EVM RPC 环境变量按脚本文件头注释提供本地 anvil 或由脚本自起，确保不引入 CI 外的新依赖）及 `npm test`。
  Expected: PASS（若 `--evm` 独立运行默认自起本地 EVM 则直接通过；若它只被 `e2e:chain:evm:local` 包装调用则 `e2e:chain:evm:local` 通过即覆盖，`package.json` 的 `e2e:chain:evm` 不要求 CI 运行，保持脚本可运行一致即可）。
- [ ] **Step 4: 最终 artifact 重建与文档 sha/Foundry/测试计数同步**
  - `export PATH="$HOME/.foundry/bin:$PATH" && npm run contract:artifact && forge test --match-path "test/foundry/*" -vv`（记录 forge 输出 `test`/`invariant` 统计与 `check-docs` 解析数一致）。
  - 先跑 `npm test` 刷新 `.test-summary.json`（保证链测试文件数/总数/链测试数是最终值），再按 Global Constraints 与 Task 27 Interfaces 的精确规则同步全部 sha、字节数、Foundry 四处标签与白名单（仍 39）与测试计数。
- [ ] **Step 5: M5 出口全量门禁（不 commit）**
  Run: `npm test && npm run test:chain && npm run lint && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm run docs:check`
  Expected: 全部退出码 0，`docs:check` 打印 OK（0 失败项）；`git status --short` 无意外生成文件、无 commit。

---

## Milestone M6：定位文档收口、全量 CI 门禁总回归与新鲜评审

> M6 出口（Task 29 末尾）必须达到：Spec §14 M6 的 9 项出口全部实测通过，文档定位改回链原生统一派对并保留全部红线/针串，`git status` 干净地只呈现预期源码/测试/文档/CI 改动与未提交的 spec/plan，Phase A 成果完整保留，无 `git commit`。

### Task 28: `positioning.md` 与全项目文档对齐链原生统一派对定位

**Files:**
- Modify: `docs/positioning.md`
- Modify: `README.md`、`docs/lockstep-chain.md`、`docs/evm-l2-settlement.md`、`docs/architecture.md`、`docs/protocol.md`、`docs/game-design.md`、`docs/deployment.md`、`deployments/README.md`（按各文档实际涉及处更新，不改无关事实）
- Check: `.github/workflows/pages.yml`（只读确认其执行 `npm run build:site` 构建静态站，无需改代码则不改）

**Interfaces:**
- Consumes: 已实现最终代码、测试计数与 digest 常量、artifact `sourceSha256`。
- Produces:
  - `docs/positioning.md` 改回链原生统一派对定位（`PartyEngine` 4 矿工 3-of-4 直接执行棋盘与 9 小游戏、取代房主规则权威、ChainBank 自动积分派奖与天梯），同时**逐字保留** `Phase 1 网络指标`、`能做什么`、`不能做什么`、`红线` 四个子串（小节标题直接用这四个词最稳）。
  - 在“能做什么 / 不能做什么 / 红线 / Phase 1 网络指标”中如实写明 Spec §7.3 与 §16 的边界：
    - 链吞吐形态：每 epoch 24 逻辑帧（0.4s 逻辑时间）commit-reveal BFT 批量确认 + 客户端 60fps 本地小游戏预测 overlay，不是每 16ms 一个链区块；
    - 矿工拓扑与故障域：4 矿工席位与玩家座位解耦，在线 peer 按 `peerId` 字典序最多各任 1 席，不足 4 席由房主同页面 Chain Worker 内补位矿工补齐，UI 显示独立矿工数与补位数；房主控制本机 ≥3 个签名不能伪造状态根/`winnerSeat` 骗过 `ChainBank` 全链重放派奖（链上确认根和 `winnerSeat` 必须等于服务端 `PartyEngine` 重放值），但在“房主本机 ≥3 矿工”场景下房主对输入审查/拒绝出块（迫使停滞走续链或 TTL 退款）的残余能力如实说明；
    - 积分红线：内部不可转让积分、`未审计即不接真资产`、合约无 ETH/ERC-20/`payable`、链下账本与链上合约互斥后端不双派、玩家本金永不分配给小费/矿工仲裁池；`base-sepolia` 现有部署记录为旧版 v3 字节码历史记录而非 v4 彩排证明（v4 只做了本地 anvil E2E 与 Foundry 测试，未做公网部署）；
    - 身份密钥可恢复性：已注册玩家链私钥由本地 `playerSecret` 域分离派生可恢复，服务端只存绑定关系与账本 WAL；本地同屏 4 矿工在同一浏览器内。
  - `README.md`：定位简介、架构图/模块表补 `PartyEngine`/`ChainBank`/`chain-party-worker` 与 EVM v4、快速上手写明普通页面默认链原生派对、`?chain=0` 回退旧会话、`?chain=1` 仍为旧 Duel/链演示页，列出新增 npm 命令（`chain:party-determinism`、`chain:party-determinism:browser`、`e2e:chain-party`——确认全部在 `package.json.scripts` 存在且 README 中写法精确匹配脚本名）、`docs/` 顶层所有 `.md` 文件名全部在 README 出现（`check-docs` 强制，逐一 `readdirSync('docs')` 核对）。
  - `docs/lockstep-chain.md`、`docs/architecture.md`、`docs/protocol.md`：补 N 玩家 `playerCount`（1..8）泛化、99B `EndBlock`（`outcomeCommit`/`winnerSeat` 与模 65 长度分流）、`PartyState` 11 字段与 canonical JSON 精确 IEEE-754 状态根、`PartyEngine` 负载与超时托管规则、Chain Worker 与 `endpointKey`/`MinerBusRouter` 路由、ChainBank 生命周期/WAL 事件/续链 `session_continue` 守恒公式、3-of-4 BFT 边界与重放验证；保留 `冻结结算时不向矿工入账` 与 Duel 两个固定 digest 与 Party 1000 局固定 digest（`EXPECTED_PARTY_DIGEST` 值）并存说明。
  - `docs/game-design.md`：说明派对规则由链原生 `PartyEngine` 执行、bot/超时托管与积分奖池规则（真人冠军得 `playerPool`、bot 胜/平局退真人）。
  - `docs/deployment.md`：说明 `data/chain-bank.wal.jsonl` 与 `data/chain-bank-treasury.json` 持久化（Docker 卷 `/app/data` 已挂载持久卷直接受益）、`chainBank` 配置/env 与 `rateLimit.chainBank`、`chainBank` 与 `ladder`/`identity` 文件备份注意事项（WAL 含绑定与奖池，备份须与 treasury key 文件一起备份以防金库私钥丢失导致无法识别金库账户——`ChainBank` 重启时 `treasuryKeyFile` 必须与 WAL `bankFunderPubkey` 匹配否则拒绝启动，所以运维备份文档强调**同时备份 `data/chain-bank.wal.jsonl` 和 `data/chain-bank-treasury.json`**）。

- [ ] **Step 1: 更新各文档文本**
  逐文件编辑（用 `Edit` 局部改，不整篇覆盖抹掉 Phase A 新增的治理/安全段落），确保 `check-docs` 的全部精确格式串仍保留且数字与当前 `.test-summary.json`/artifact/Foundry/白名单（39）完全一致。
- [ ] **Step 2: 运行 `docs:check` 与文档引用检查**
  Run: `npm test`（刷新 `.test-summary.json`）后 `npm run docs:check`
  Expected: `[docs:check] OK`（0 失败项，退出码 0）。若报计数不一致只按报错项同步精确数字，不改检查脚本放宽规则。
- [ ] **Step 3: 检查点（不 commit）**
  Run: `git status --short docs/ README.md deployments/`
  Expected: 仅预期文档修改，无 commit。

### Task 29: 全量 CI 门禁矩阵实跑总回归、新鲜上下文代码评审与清理收口

**Files:**
- Modify（仅当评审或回归发现真实缺陷时修复对应源码/测试并重新同步 `docs:check` 计数）: 相关源码/测试/文档
- Cleanup: 测试/构建产生的未跟踪临时文件（保留用户原有文件与 Phase A 已有未跟踪文件如 `.screenshots` 等不动；`.test-summary.json` 已被 gitignore 可保留或删除均可——保留它能让后续 `docs:check` 快速复用，它不显示在 `git status`）

**Interfaces:**
- Consumes: M1–M5 全部交付物与测试脚本。
- Produces: 一份可验证的全绿门禁记录（在最终汇报里列出实际命令与结果数据），以及修复完评审发现问题的干净工作区。

- [ ] **Step 1: 完整执行 CI 静态与单测门禁（串行一次跑完）**
  Run（一条 Bash 串行命令，单步失败立即停）:
  `export PATH="$HOME/.foundry/bin:$PATH" && npm run lint && npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json && npm test && npm run docs:check && node scripts/chain-determinism.mjs --games=1000 --k=4 --salt=ci --consensus-games=1 --expect=06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d --expect-consensus=5f73d7a14d2d5b51ac317f4254c0df04fbca39dfab3e38cfbd0e4bb6b0591c33 && node scripts/chain-browser-determinism.mjs --games=1000 --k=4 --salt=ci --expect=06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d && node scripts/party-determinism.mjs && node scripts/party-browser-determinism.mjs && npm run build:site`
  Expected: 全部退出码 0；`npm test` 0 failed 0 skipped；两个 Duel digest 与 Party `EXPECTED_PARTY_DIGEST` 全部命中。

- [ ] **Step 2: 完整执行 Foundry 与 anvil E2E 门禁**
  Run: `export PATH="$HOME/.foundry/bin:$PATH" && forge test --match-path "test/foundry/*" -vv && npm run e2e:evm:admin-dispute && npm run e2e:chain:evm:local && npm run e2e:evm:presigned`
  Expected: 全部 PASS（0 failed），三条 E2E 全部断言通过。

- [ ] **Step 3: 完整执行浏览器与信令 E2E 门禁**
  逐一串行执行（每个脚本自带生命周期清理；单条超时给足，用 Bash `timeout` 参数 300s 分批运行避免单批超时）：
  - Batch A: `npm run signaling:test && npm run stun:self-test && npm run e2e:browser && npm run e2e:multi`
  - Batch B: `npm run e2e:chain-party`（内含子路径静态 Worker 冒烟场景）
  - Batch C: `npm run e2e:chain && npm run e2e:chain:cross-input && npm run e2e:chain-ticker`
  - Batch D: `npm run e2e:motion`
  - 若 CI 还配置了 `e2e:postgres`（Docker `postgres:16-alpine` 已缓存可用）也运行一次 `npm run e2e:postgres` 确认 Phase A/账本改动未破坏 Postgres raft/ledger 路径（若本机 Docker 守护进程未启动则如实记录“Docker daemon 未运行未执行 `e2e:postgres`”，先运行 `docker info` 检查）。
  Expected: 所有实际运行的批次退出码 0，全部断言通过。任何红测必须定位根因修复实现或按本计划已批准的显式 `?chain=0` 迁移规则调整，绝不跳过或注释掉测试。

- [ ] **Step 4: 派一次新鲜上下文评审子代理做整体代码评审并处理反馈**
  按 `executing-plans` 技能允许的“最后一次新鲜评审子代理”机制，调用 `Agent`（`subagent_type: "coder"`，只评审+给出问题清单，或按返回建议由本 agent 修复）对当前分支自 `main`（`5374378`）以来的未提交全部改动做一次整体评审。给评审子代理的 prompt 明确包含：
  - 工作区路径 `E:\workspace\project\p2p`、Spec 路径与 Plan 路径；
  - 严禁 `git commit`/`reset`/`stash`/`checkout`、严禁新增 npm 依赖、严禁运行全量 `npm test` 覆盖 `.test-summary.json` 后不更新文档计数（若评审子代理运行测试后改了代码需提醒主 agent 复跑同步）；
  - 重点审查清单：
    1. `MinerNode`/`ChainClient`/`consensus-gossip`/`consensus-sync`/`consensus-finality` 是否还有写死 `2` 玩家导致 N≠2 崩溃或违规漏记的角落（重点 Grep `[0, 1]`、`pid < 2`、`playerId > 1`、`length !== 2`）；
    2. `PartyEngine` 的 `pid`/`seat`/`seatMap` 隔离、`SELF_HOST` 只能动本人座位、`execute` 是否完全无副作用克隆入参、`rngS` 精确保存、`mgResults`/`winnerSeat` 与 99B EndBlock `winnerSeat` 一致性、非精确数学或 `Math.random`/`Date.now` 泄漏；
    3. `LedgerService`/`ChainBank` 所有先校验后 `_commit`、`_applyEvent` 是否含业务判断或可能抛错、`session_continue` 单事件原子性与引用共享、双结算/分叉/重放绕过（尤其 `settle` 全链重放 `winnerSeat` 校验、跨房间 IDOR `roomId` 校验、`register-key` 双因子鉴权、`active` 防手动取消、TTL 退款守恒）、金库私钥文件与 WAL 绑定一致性；
    4. Worker 多矿工路由（`VirtualMinerMesh`/`endpointKey`/`selfPeerId`）与私钥不出 Worker 边界（检查 `gsig`/`minerKeys`/`init`/错误堆栈是否会带出私钥）、主线程桥接防环与 `destroy` 清理（interval/订阅泄漏）；
    5. EVM v4 `feeJoin` 份数（`popcount-1`）、`_refundEscrow`/`_payoutPlayerPool`/`resolveFrozen`/`expireFrozen` 守恒与 arbiter 权限边界、`VERSION=4` digest 域隔离、合约 26 字段 `Session` 与 JS `decodeSessionReturn` 33 word 下标逐一对应一致（逐字段核对 word 偏移！）；
    6. `positioning.md`/文档与 UI 徽标是否如实反映故障域与积分红线（`check-docs` 强制串齐全）。
  Expected: 拿到结构化问题清单（按严重度 P0/P1/P2 列出文件:行与理由）。对确认的 P0/P1（及低风险高价值 P2）问题逐一用 TDD 修复（先写复现测试 RED 再修 GREEN），修复后重跑受影响的全部测试与 Step 1–3 中覆盖该改动的门禁（若改动影响测试总数/sha/Foundry 数/白名单数则重新同步文档并复跑 `docs:check`）。

- [ ] **Step 5: 清理临时残留与最终工作区核对（不 commit）**
  - 用 `git status --short` 和 `git ls-files --others --exclude-standard` 列出全部未跟踪文件：删除本次测试/调试产生的临时 WAL、临时 treasury key、临时 JSON、临时截图/日志、`node_modules`（若意外存在——本计划严禁产生，若发现立即查明并删除）；保留用户原有的未跟踪文件（如任务开始前就存在的 `.screenshots/`、`.mavis/` 等——用任务开始时的基线区分，不动不属于自己的文件）以及有意新增的源码/测试/脚本/工作流/`docs/superpowers/specs/...`/`docs/superpowers/plans/...` 文件。
  - 确认 `data/` 目录内容与任务开始前相比没有多出 `chain-bank*` 文件（Phase A 的 `data/identities.json` 若原本存在保持原样或内容未被测试污染——用 `git diff data/identities.json` 检查无意外测试数据写入，若有测试写入则恢复原跟踪内容 `git show HEAD:data/identities.json`? **注意禁止用 `git checkout --` 恢复**——如需恢复某个被测试意外修改的跟踪文件用 `Read`/`Write` 写回原内容，但我们的测试全部用临时目录本就不该污染 `data/identities.json`；若发现它已在本任务前被 Phase A 改过，先比对内容区分归属，保留 Phase A 成果）。
  - 确认 `git log --oneline -3` 最新 commit 仍是 `5374378`（本任务全程零 commit）。
  - 最终再快速跑一次 `npm test && npm run docs:check` 确认收尾后依然全绿。
  Expected: 工作区只含预期改动与 Phase A 既有改动，无临时垃圾，无 `node_modules`/lockfile，HEAD 未变。
