# 链原生 Pummel 派对游戏总体设计（Chain-Native Party）

- 日期：2026-12-25
- 状态：书面设计已完成，等待用户审阅批准后进入实施计划（`writing-plans`）
- 分支背景：`feat/priority-hardening` 上已有 Phase A 加固成果（全部未提交），本设计在其上构建，**不执行 `git reset` / `git stash` / `git checkout --` 丢弃任何既有改动**。
- 版本控制约定：按运行环境规则，spec 与后续实施计划文件**只写入工作区，不自动 `git commit`**，除非用户明确要求提交。

---

> **实施对齐勘误（2026-12-27，独立评审后收口）**：
> 1. **`register-key` 强制双因子**：必须同时满足 `IdentityStore.authenticate(playerId, playerSecret)` 与有效房间 Bearer token 且 `peer.playerId === playerId`（§10.6 原文“可附 token”以本勘误与 `docs/protocol.md` 为准），与 `architecture.md`、`game-design.md` 和 §16.4 双因子模型一致。
> 2. **刷新矿工身份恢复、quorum 活性暂停与跨 view 规范输入收敛**：Web Worker 无法访问 `sessionStorage`，因此矿工 seed 由主线程按 `endpointKey` 持久化在本标签页 `sessionStorage` 并经 `assignMiners`/`prepareContinue` 的 `minerSeeds` **单向从主线程发往本页 Worker**（Worker 出站与网络/HTTP 消息绝不携带 seed）；`LocalMinerSet` 启动 runtime 前强校验本地矿工公钥等于 `genesis.miners` 对应公钥，不符则只读同步、不启动矿工、不发 `gsig`；刷新时主线程从本页 `sessionStorage` 取回 seed 经 `assignMiners` 透传给 Worker 恢复本页矿工 runtime（房主拥有 2 矿工槽刷新期间其余页面只有 2 矿工 < quorum 3）。Party `LocalMinerSet` 运行时 `nodeOptions` 固定为 `startBarrier: false`（避免追赶节点卡在 Genesis 屏障错过 commit 窗口；覆盖 §8.2 原文 `startBarrier: true`，Duel `RoomChainSession` 仍用 `startBarrier: true` 不受影响）、`maxFutureCommitBufferEpochs: 64`（默认 `1`）、`canonicalCommitConvergence: true`（默认 `false`）、`followProposerHeaderImmediately: true`（默认 `false`）与 `pauseViewTimeoutWithoutQuorum: true`（默认 `false`）——Duel 全部保持默认值，行为与 1000 局确定性 digest 逐字节不变：
>    - `pauseViewTimeoutWithoutQuorum`：判活只统计 `start()` 后**实际收到并验签通过的心跳**（`_hbSeenSinceStart`，窗口 `max(800, min(heartbeatTimeoutMs, 1500))` ms，不吃 `start()` 对 `lastSeen` 的乐观预填），周期心跳间隔上限收紧到 `min(120, max(20, floor(heartbeatTimeoutMs/3)))` ms。当本节点已启动、未终局且处于 `CommitWindow/RevealWindow/AwaitHeader/Propose/VoteCollect` 而在线矿工数 `< QUORUM(3)` 时，**暂停 epoch 流水线**（不顺延烧掉 view，也不提前关闭 commit/reveal 窗形成缺输入的空提案）：每 tick 顺延 `phaseDeadline`、每 120ms 发心跳、每 200ms 向其余矿工重发已知当前 epoch `commits`/`earlyReveals` 及 `VoteCollect` 时的 `pendingHeaderBytes` 与 `_lastVoteRaw`（已收齐 3 票的区块仍可随时经 `_checkVoteOutcome` 确认；`_rotateView` 在 `< QUORUM` 时同样短路不轮转）。当心跳重新达到 `≥ QUORUM` 时解除暂停并把当前阶段 `phaseDeadline` 重置为完整窗口（`wcMs`/`wrMs`/`voteTimeoutMs`/`proposeTimeoutMs`）并立即广播心跳，让各节点在同一完整窗口内收齐输入再提案；矿工间 `SYNC` 同步与 `_quorumSyncEpoch` 追赶在暂停判断之前执行，不受暂停阻塞。
>    - `canonicalCommitConvergence`：矿工对当前 epoch 所有验签通过的 commit/reveal（不限当前所处 phase）维护每 epoch 候选池 `_canonPool`（每座位存按 commit 哈希键控的有界候选 Map，commits 与 reveals 各 ≤16 键——配对选取规则以勘误 12 的定稿结构为准），同时窗口内 canonical 收敛仍取字典序最小 commit 哈希并经 `_canonBroadcastTx` 去重广播全委员会（`_canonBroadcastKeys` 每 epoch 重置清空，见勘误 10 R4 ②）。在 `_startProposal`、`_rotateView` 进入新 view 及 `_processHeader` 收头时通过 `_rebuildCanonicalEpochInputsFromPool` 从 `_canonPool` 统一重算 `commits`/`effectiveCommits`/`commitRoot` 与按键匹配的 `reveals`/`effectivePayloads`/`revealRoot`（未匹配多余 reveal 记入 `_unverifiedReveals` 交由 canonical 确认对账），避免 `followProposerHeaderImmediately` 提前关窗后晚到的 commit/reveal 被丢弃、各节点拿窗口关闭瞬间的不同快照反复 `rejected` 直至 `max_view_exceeded` 冻结。
>    - `PartyPlayerDriver`（`src/chain/party-player-driver.js`）默认参数为 `retryIntervalMs=60`、`revealIntervalMs=90`、`retryWindowMs=null`（即 `Infinity`，不限时）、`maxCommitSends=null`、`maxRevealSends=null`（默认不限次数），`revealDelayMs` 默认 `max(30, round(wcMs*0.55))`：只要本地 `chainClient.nextEpoch` 仍停在该 epoch 且未观察到 finished 终局块，就持续按间隔向矿工重发同一冻结 commit/reveal 字节（矿工侧由 `_nextCommits`/`_nextReveals` 与 `_canonPool` 吸收跨窗/跨期到达项），直到 `nextEpoch` 前进（重新为新 epoch 规划）或终局或显式传入的 `retryWindowMs`/`maxCommitSends`/`maxRevealSends` 正数上限命中才停止；确认块未包含本座位冻结 payload 时，`notifyConfirmedBlock` 仅在确认后仍处于同一棋盘回合上下文（`round/currentSeat/turn.phase` 未变且未进入 `minigame`/`finished`）时把属于该上下文的 `takenOps` 退回队首（已跨回合/已进小游戏的过期操作与队列中旧上下文残留一并丢弃，不跨小游戏滞留；§8.7 第 3 点与勘误 10 已同步）。
> 3. **`feeRecord` 在 Worker 内签名并做签前独立核对**：门面不再在主线程调 `signBytes` 签 `feeRecord`，也不常驻缓存 `_myChainSeed`/`_localChainSeeds`；主线程发送 `signFee` 给 Worker，Worker 核对 `pid` 归属、本座位公钥、`kind`（`0/1`）、`amount`（`feeCreate+stake`/`stake`）、`nonce`（对 `expectedFeeNonces`）与本地重算 `partyStateRoot(initialStateHex) === initialStateRootHex` 后才签名，经 `feeSignResult` 只回传 `feeRecordHex`（拒签回 `error` 并 toast）；`destroy()` 清空私钥相关引用并零化临时派生 seed 缓冲。
> 4. **区块 `commits` 与同步拉取严格化**：`applyVerifiedBlockToState` 强制 `commits` 为 `playerCount` 个 32B（64 hex）且 `payloads` 数量为 `playerCount`；`csyncRes` 满批（24 块）自动续拉 `csyncReq`（连续上限 32 轮后由 2s `pump` 心跳兜底）并处理 `cend` 落后补块。
> 5. **EVM v4 链下/CLI/索引校验补齐（P2-A）与兼容取舍**：`EvmRelayer.settleSession` 在估气/签名/广播前先 `eth_call getSession(sid)` 校验会话 `state ∈ {Active(2), Pending(3)}`（与合约 `settle` 入口允许状态一致）、`settlement.prize == sess.playerPool`、`settlement.totalFee == sess.feeCreate + (popcount(joinedMask)-1)*sess.feeJoin`，不符直接抛错不发交易（`EvmRelayer.getSession` 只读方法与 `settleFromPayload` 透传预检同步提供）；`evm-indexer.js` 对 `decodeSettlementWords`（含 `SessionProposed`/`SessionFrozen`）、`SessionSettled`、`FrozenResolved` 的 `winner` 统一校验 `0..7` 或 `255`（有 `result` 字段时同时强制 `result==0 ⇒ winner ≤ 7`、`result!=0 ⇒ winner == 255`）；`buildEvmSettlement` 对 `playerPool`/`expectedPlayerPool`/`descriptor.playerPool`/`humanCount*stakePerPlayer` 多池源做相等交叉校验（不一致抛错），有池源时显式 `prize` 也必须等于池，无池源时保留计划 1231 要求的 legacy Duel `prize` 回退（默认 0）；`evm-descriptor.js` 对带 `seatWallets` 的 descriptor 输出 `version: 4` 及 `humanCount`/`nonzeroMask` 并导出 `validateEvmDescriptor`（别名 `validate`）校验全部 §11.5 不变量与 `< 2^128` uint128 金额上限，同时保留无 `seatWallets` 的 legacy Duel descriptor `version: 1` 原形状（兼容 plan 1241 与既有 Duel `RoomChainSession` JSON），`descriptorFromJson` 亦兼容读取 `version:1` 但含一致 v4 字段的历史 JSON；CLI `--seat-wallets` 支持逗号分隔 1..8 地址、JSON 数组字符串与 JSON 文件数组（补零到 8），`--host-address/--player1` 两参回退按 plan 1287 显式契约保留为兼容参数（已在文档标注推荐 `--seat-wallets`）；`e2e:chain:evm:local` 在保留浏览器 4 页 `--evm` 阶段（`stake=0` 以与页面 `?evmSign=1` 签名面板 digest 对齐）基础上新增非零 `stakePerPlayer=50` 的多座位 M1–M4（3 真人部分 join/正常 seat-2 胜、bot 空座位胜退真人、draw `winner=255` 与 `BadWinner` 拒绝、audit freeze + `resolveFrozen` 守恒）49 断言，全脚本共 **162 断言**。
> 6. **账本/校验/结算 UX 对齐（P1）**：`settings` 已知白名单键传非法值返回 `400 BAD_SETTINGS`（未传键默认、未知键忽略，§10.6 第 4 点已同步）；`KEY_REBIND_BLOCKED` HTTP 状态码统一 409；`rewardPerEpoch` 配置/env 上限 1000（0..1000）；`activateSession` 在 commit 前强校验 `partyStateRoot(deserialize(initialStateHex)) === initialStateRoot`；`settleSession` 支持 99B `EndBlock` 解码对象重编码不丢 `outcomeCommit/winnerSeat`、持久化 `settledAtMs` 与 `settlement.platformFee`，`settled` 广播补 `ladderSkipped`，`GET /session/:id` 附 `settlement`，`_sweep` 按 `settledAtMs` 等清理 settled `verifiedPrefixes`；`MinerNode` 构造拒绝负 `feeRecord.amount`；门面补欠费 `/faucet` 预检与仍不足 `abort` 回大厅（房主取消服务端 pending）、观战提交 `/settle`、线上 `act` 非 bot 受控座位校验及 §12.2 全部横幅/tooltip/结算明细卡。

> 7. **活性时序限定 Party、快照节流与共享纯函数/门禁去重（P2-C）**：
>    - `MinerNode.syncNow` 仍保留供 Party 活性使用，但共享 `MinerRuntime` 新增构造参数 `syncClockOnMessage`（默认 **`false`**，boolean 校验）：默认 `onMessage` 只做 `node.handleMessage`、不再每次收包推进 `node.now`（恢复 Duel/`RoomChainSession` 原有按 tick 推进时钟语义，Spec (b)-1 收口）；Party `LocalMinerSet` 显式传 `syncClockOnMessage: true` 保留收包对时活性。`LocalMinerSet` 本地注入 TX 时的 `syncNow` 本来就只在 Party 路径执行。
>    - 快照诊断字段 `minerDebug` 正式纳入 §9.2 约定字段表并节流（dirty 或 ≥500ms 附带，门面缓存上一次数组，见 §9.2 `update` 行勘误），避免 50ms 周期重复 structuredClone 诊断数组；`debugStats()` 同步暴露缓存的 `minerDebug`。
>    - 跨 Worker/服务端共享纯函数 `assembleGenesisFields` 与 `computeProposerRewards` 统一放入 browser-safe 白名单模块 `src/chain/protocol.js`（`chain-bank.js` re-export `assembleGenesisFields` 保持既有 import 路径兼容，测试 helper 亦复用）；URL/storage 门禁纯函数抽到无链依赖的 `public/js/game/chain-party-gate.js` `chainPartyDefaultEnabled`，`shouldUseChainParty` 委托它，`home.js`/`lobby.js` 改为静态引用共享纯函数、删除各自私有副本（既消除逻辑重复，又保留 legacy `?chain=0`/`?chain=1` 不加载链模块预门禁与异步加载后 `mod.shouldUseChainParty()` 复检）；删除死代码 `bytesEq`；`_uploadSyncBlocks` 移除未使用的 `force` 形参并同步两处调用点；删除 `_startFromFullGenesis` 中紧接 `_ensureChainClientAndDrivers` 前永不生效的重复 `new ChainClient` 块；`buildFeePlan` 在 `createSessionRequest` 中复用；`main.js` 抽取 `_importChainPartyModule`/`_mountChainPartyFacade` 供刷新恢复与房间通知两条建会话路径共用，`_processChainBankNotice` 改为单次 `session.handleBankNotice(data)` 委托加前后钩子（各 subtype 可观察行为不变）；HUD tooltip 现通过 `formatChainHudTitleTooltip` 展示 `chainAccount.balance` 当前积分余额（配合结算明细卡，Spec (a)-3 的 `chainAccount` 读取展示闭环）。`evm-descriptor.js` 的 `V4_AMOUNT_FIELDS`/`normalizeSeatWalletsList` 去重已在 P2-A 完成。
>
> 8. **类型检查去 suppression 与 Worker 相对导入（P2-D，收口 Spec (c)-16）**：
>    - `public/` 下 **11 处 `@ts-ignore` 全部清零**（含评审指出的 8 处新增及 `main.js`/`ui/chain.js` 其余 3 处），`@ts-nocheck` 为 0，`browser-chain-contract.test.mjs` 静态门禁永久拦截回潮。实现方式不拉取 `src/chain/*.js` 实现文件进前端 `checkJs`（避免 400+ 处历史 mixin/类型实现内部报错被强行改动），而是新增根目录 `types/chain/*.d.ts` 精确公共类型声明（`PartyWorkerHost`/`keyPairFromSeed`/`decodeBlockHeader`/`partyInputMask`/`makeEndpointKey`/`RoomChainSession`/`buildBrowserSettlementBundle` 等，声明内无 `any`），配合 `jsconfig.json` `paths: { "/chain/*.js": ["./types/chain/*.d.ts"] }`（`/chain/...` 根绝对导入与动态 `import('/chain/...')` 均由 `paths` 解析到 `.d.ts`）与 `rootDirs: ["public", "types"]`（Worker 相对导入映射到 `types/chain/party-worker-core.ts` 声明重导出），`tsc` 退出码 0，核心导出函数/构造器具备具体参数与返回类型约束（部分跨模块大配置包/会话对象采用结构化接口加 `unknown` 索引边界以隔离 `src/chain` 内部实现，非对 `src/chain` 全实现的 checkJs 校验，见勘误 10）。
>    - Worker 入口 `public/js/chain-party-worker.js` 静态导入改为本 Spec §8.1 指定的相对路径 `'../chain/party-worker-core.js'`（Worker URL 为 `<base>/js/chain-party-worker.js` 时浏览器原生解析到 `<base>/chain/party-worker-core.js`，dev 与任意静态子路径都直接命中，甚至不依赖 `build-site` 的 `/chain/` 改写）；`chain-party-session.js` 位于 `public/js/game/`，原保留的 `/chain/...` 根绝对导入兼容例外已在后续 **C5-A** 收口：其 6 个链模块导入全部改为相对路径 `'../../chain/...'`（浏览器 URL `<base>/js/game/` + `../../chain/` 在 dev 解析为 `/chain/...`、在 `/pummel-sub/` 等任意静态子路径解析为 `<base>/chain/...`，与 `build-site` 改写结果逐字一致且源码本身不再依赖构建改写；`tsc` 经 `rootDirs: ["public", "types"]` 直接解析到 `types/chain/*.d.ts`；Node 门面测试经 `registerHooks` 将磁盘相对路径 `public/chain/*` 映射到 `src/chain/*`）。至此浏览器门面与 Worker 的链模块导入全部为相对字符串（§8.1 原意完全落地）。
>    - `lint.mjs` 与 `browser-chain-contract.test.mjs` 同步支持 `public/`→`src/` 浏览器 URL 虚拟根相对导入解析，并新增 `lint` 层浏览器链导入强制 `BROWSER_CHAIN_FILES` 白名单（杜绝以 `../chain/keys.js` 等相对路径绕过白名单引入 Node 模块）。`bot-policy.js` 的 `@param {any} coreState` 改为精确结构类型（`items?: string[]` 道具字符串 ID 等，修正了 `any` 下掩盖的 `items` 元素类型）、`party-engine.js` 8 处 `@param {any}` 与 `@typedef {any} PartyState` 改为真实 11 字段 `PartyState` typedef 与 `unknown`/具体联合类型（含 `canonicalNumbers` 不再用 `Record<string, any>`）。其余内部消息处理器参数 bag 上的 `@param {any}` 属消息分发内部注解，未在本批扩大纯类型标注改动面，如实说明。
>
> 9. **`e2e:browser` 默认线上主流程迁移为链原生自动结算验收，legacy 专测显式 `?chain=0`（P2-E，收口 §13.2 与 §16 M4）**：
>    - `scripts/e2e-browser.mjs` 在保留独立 `runDefaultChainSmoke`（默认 `/` 本地链原生冒烟）之后，新增 `runChainNativeDefaultOnlineParty` 作为线上主流程：全程使用不带 `chain` query 的裸 `/`（房主建房）与裸 `/#room=<code>`（访客邀请入房），断言 `shouldUseChainParty()` 为 true、`chainMode` 为 false；两端进入同一 `ChainPartySession`（`mode` 分别 `host`/`guest`、同一 `sessionIdHex`），服务端账本 `status === 'active'`，并按 `assembleGenesisFields` + `encodeGenesisPreimage` + `blake3` 独立重算核对 `genesisHashHex`；对局中途访客在裸 URL 刷新自动恢复同一链会话（无手动点击、无 query 开关）；驱动器驱动两真人掷骰/用道具/关店与小游戏按键，断言观测到 `session.mg` 非空、`#mg-canvas` 有非零像素绘制、pid0 与 pid1 非空 payload 均确认进块；终局后无需手动上报自动完成 `ChainBank` 结算（两端 `bankSettled === true`、服务端 `status === 'settled'`、`result === 0` NORMAL、`poolPayouts` 之和等于激活时 `playerPool` 与 `playerPoolInitial`、两真人激活后余额增量精确等于各自 `poolPayout` 且公钥已在 `feePlan` 付过费用、两端渲染 `#chain-settlement-card` 含 `ChainBank` 与 `天梯`、`settlementInfo` 带 `ladderRecorded` 或明确 `ladderSkipped`、零 JS/console 错误）；随后两页 `leaveRoom()` 干净回首页（清理 `sessionStorage` 恢复令牌与房间状态）。
>    - 为在 CI 与本地预算内跑完“完整开局→棋盘回合→完整小游戏→NORMAL 夺冠→自动派奖”全链，主流程使用 §10.6 白名单内设置 `trophiesToWin = 1`、`minigameEveryRounds = 1`（`trophiesToWin` 合法范围 `1..10`、`minigameEveryRounds` 合法范围 `0..5`，服务端真实接受并在 `plan.settings` 断言一致），首个小游戏胜者即达 1 座奖杯目标直接完赛。测试静音辅助只拦截页面 `sfx._blip`/`sfx.unlock`，不改写 `sfx.muted` 或 `localStorage` 的 `pummel-p2p.muted`，避免污染同 profile 后续音效开关持久化断言。
>    - legacy 房主权威专测段抽取为 `runLegacyHostAuthoritativeFlow` 并在所有导航 URL 显式携带 `?chain=0`（含 `?chain=0#room=` 邀请链接），保留房主迁移/`hostResume`/`resendSync`/`guestInputs` 键盘与移动触控 D-pad/踢人封禁/观战与旧回放导入导出等 Spec §13.2 明确豁免的 legacy 机制验收（链原生 BFT 以协议取代房主快照权威，与 `scripts/e2e-multi.mjs` 全部显式 `?chain=0` 的处理一致）。
>    - `chromeArgs` 增加 `--disable-background-timer-throttling`、`--disable-backgrounding-occluded-windows`、`--disable-renderer-backgrounding`（与 `scripts/e2e-chain-duel.mjs` 一致）：`party.js` 的 `sendMgInput` 在 `requestAnimationFrame` 中发送小游戏输入，两个同尺寸重叠 Chrome 窗口会被 OS 遮挡检测判为 occluded 而暂停 rAF，导致键盘/触控 `mgInput` 偶发漏发。真实隐藏标签定时器节流下的链活性仍由不禁用节流的专项 `e2e:chain-ticker` 与 `e2e:chain-party`（含 30s 后台标签实测）独立覆盖。静态契约由 `tests/chain-party-default-mode.test.mjs` 锁定，实跑连续两次全绿通过。
>
> 10. **二轮两轴独立代码评审后的确认问题收口（2026-12-27，TDD 分逻辑提交，Duel 默认行为不变）**：
>    - **高危 R1（`4149f47`/`c43c370`/`9e961e1`）**：① `raft-ledger.js` `RAFT_LEDGER_WRITE_METHODS.settleSession` 改为 `1`，leader 将统一 `nowMs` 注入 `args[1]`，消除各副本本地 `Date.now()` 导致的 `settledAtMs`/事件流分叉（补 3 类本地时钟副本一致性测试）。② `_mountChainPartyFacade` 补传 `getInput: (scheme) => this.input.inputFor(scheme)`（修掉恢复/访客线上路径 `getInput` 缺省为 `null` 的断裂）；线上 `maskSample` 收敛为门面 `_sampleInputs` 单一来源（`party.js` 对 `s.isChainNative` 不再走 legacy `sendMgInput`，`_sampleInputs` 遍历 `_myPids` 按 scheme 下标取输入且 `inp == null` 时跳过不发 `mask: 0` 洪泛）；Worker `_handleMaskInput` 将 `atMs` 钳制到 `[now - 250, now]`，消除跨 realm 时钟原点偏移污染 `maskRing`。③ `ChainBank` 对超过 `pendingTtlMs` 但尚未被 30s `_sweep` 清扫的 `pending` 会话先做**原子取消（落 WAL `cancelled`）**再放行/查询：构造启动、`activeSessionForRoom`/`_findRoomBlockingSessionId`、`submitMinerKey`/`submitFee`/`activateSessionIfReady` 统一检查（超龄抛 409 `SESSION_EXPIRED`），并在激活前校验该会话确为本房间当前阻断会话，彻底封死同房两个 `active` 与双倍质押扣款；同步更新原先允许旧 `pending` 未取消即建新会话的测试断言。
>    - **同步/签费/种子 R2（`d7eb627`）**：① `cend` 记录按会话隔离的目标高度 `_cendTarget` 并定向向发送者续拉，`pump` 2s 心跳纳入 `behindKnown`（含 `_cendTarget`），短批追平响应方高度后仍持续补块直到 `confirmedEpoch >= lastEpoch`（即使本地末块 `finished` 仍落后目标也拉）；`csyncRes` 有进展时清零 `_pullRounds`、连续无进展满批 32 轮后由 2s 心跳重起（保留既有“32 轮无进展不无限热循环”测试契约）。② `_handleChainSyncRes` 单批最多处理 `SYNC_MAX_RECORDS`(24) 条，批内 `gap` 合并为最多一次且优先定向发回响应方的 `csyncReq`（带 `SYNC_MAX_PULL_ROUNDS` 预算），消除单条恶意批次放大成数十次全员 `csyncReq` 的反射放大。③ 纯玩家页有 `chainClient` 即可用本地已验签区块应答 `csyncReq`（未知签名 `genesisBytes` 时省略 `genesisHex`，接收方已有 `chainClient` 正常消费），并从 `csyncRes` 学习缓存验签通过的签名 `genesisBytes`；两段创世校验去重为 `_decodeVerifiedGenesisHex`。④ `signFee` 对 `expectedFeeNonces` 缺失/非数组/长度不足改为 **fail-closed 拒签**，`entry.kind`/`entry.nonce` 要求严格数值类型，`feeCreate`/`stake` 非负，并在本机已有 `genesisFields` 时交叉核对 `initialStateRoot`（信任边界如实说明：`context` 仍由主线程随消息传给 Worker，Worker 验证的是 `entry`/`context` 一致性、本地重算状态根与已缓存创世根，Worker 本身不发独立 HTTP 拉取）。⑤ 种子零化补齐：`_handleInit` 替换或同值覆盖时清零旧/临时 seed，`prepareContinue` 覆盖前与 `_handleDestroy` 清零 `preparedContinue.seeds`；`minerSeeds` 校验提取共享纯函数 `validateMinerSeedsMap`，`prepareContinue` 非法 hex 统一 fail-closed（toast 报错且不覆盖旧有效计划），与 `assignMiners` 一致不再静默换随机 seed。⑥ 浏览器门面 `destroy()` 发送 `destroy` 后用 `unrefTimer` 延迟 50ms 执行兜底 `terminate()`，让 Worker 先跑完 `_handleDestroy` 清零与 `self.close()`。⑦ 主线程矿工 seed 按 `<sid>:<myPeerId>` 隔离存储，另用显式续链预注册映射（`pummel_continue_miner_seeds_v1:<myPeerId>`，上限 64 项）恢复续链 `endpointKey` 种子；新一代 `gen=0` 初始槽位不再跨 `sessionId` 复用旧矿工 seed，临时随机缓冲用后 `fill(0)`。
>    - **天梯一致/轮询兜底/门禁/HUD R3（`53c30b6`）**：① 提取共享 `_ladderEligibility`（规则与 `_maybeRecordLadder` 完全同源），新增 `_ladderOutcomeForSettled`：进程内缓存 + `LadderStore.hasMatch(rootMatchId)`（跨重启持久化）+ 以 `s.settledAtMs` 锚定结算时刻资格计算（`MIN_MATCH_DURATION` 等原因跨重启不漂移），使首次结算、重复 `settle` 返回与重播广播、`GET /session/:id` 顶层的 `ladderRecorded`/`ladderSkipped` 三处一致；`LadderStore` 不写第二笔 match，账本/WAL 状态结构未改。② 门面抽取 `_applyBankSettled` 单路径处理 `settled` 房间广播、扩展后的 2s `GET /session/:id` 轮询兜底（`preparing` 也兜底 `active` 触发幂等 `_activateJoin` 与 `cancelled`，`preparing`/`playing`/`settling` 且未 `bankSettled` 时兜底 `status === 'settled'`，`bankSettled` 后自动停止轮询）以及 `POST /settle` 成功响应体；`_loadSettlementInfo` 按 `notice → json → stl → prev` 三态正确回退天梯字段（不再把 `false` 用 `||` 吞掉或刷新后丢 `stl`）。③ `chainPartyDefaultEnabled` 先独立 `try/catch` 解析 URL 并对 `?chain=0/1` 返回 `false`，再读 `localStorage`（getter 抛错也绝不绕过显式 opt-out）；`main.js` 的 `isChainPartyUrlEnabled` 改为直接委托共享纯函数 `chainPartyDefaultEnabled`（删除第 4 份私有副本）。④ `chainAccount` 在 `_onJoined`、`_mountChainPartyFacade`、`activated`/`settled` 通知及链原生对局 `_renderPartyChrome` 中每 5s 节流刷新（`_refreshChainAccount` 内记录时间戳防自递归循环），HUD tooltip 由 `renderChainStatusExtras` 单处写入（删除 `renderChainNativeHud` 的重复覆盖写）。
>    - **低危边界/Fowler/测试卫生/文档红线 R4**：① 门面 `act` 与 Worker `_handleAct` 在小游戏相位拒绝新 `roll`/`useItem`/`shopBuy` 入队（`selfHost` 仍允许），消除小游戏期间新棋盘操作滞留；原 Low 残余（进入小游戏那一 epoch 回补的旧 `takenOps` 跨小游戏滞留）已在后续 B1-A 提交中按回合上下文过滤彻底关闭（见勘误 2 与 §8.7 回合上下文限定，不再遗留跨小游戏回补）。另 legacy `?chain=0` 键盘小游戏 E2E 改为按住自动重复 `keyDown` + `waitFor` 等房主观测（模拟真实按住语义，避免窗口 blur 清键或单帧 >350ms 停顿误伤单次按键，`890f92a`）。② `_canonBroadcastKeys` 在 `_resetEpochState` 清空，避免 8192 容量只增不减导致数百至两千 epoch 后矿工间 canonical 转发兜底永久停发（Duel 默认不开启 canonical 广播，不受影响）。③ `computeProposerRewards` 收窄为单一 `Map<number, number>` 入参（`protocol.js` 重新保持零 `any` 注解，数组计数适配移到测试 helper `rewardsFromProposerSeq`）。④ `descriptorFromJson` 对 `version: 4` 强制要求 `seatWallets[8]` 与 5 个核心金额字段（`requireFields: true`），`version: 1` 兼容路径保持 `requireFields: false`；`candidate` 传原始字段消除二次 BigInt 解析。⑤ CLI `--seat-wallets` CSV 含空段直接报错退出非 0（不再 `.filter(Boolean)` 导致座位位移）；`getArg` 新增可选 `{ requireValue: true }`（默认行为不变），4 个确定性脚本的 `--expect`/`--expect-consensus` 启用之，裸 `--expect` 立即报错退出非 0。⑥ `e2e-evm-multiseat` 删除恒真 `ok(true)` 改为 3 个真人钱包积分各精确 +2,000,000 实测；`matchesFullDelta` 对全部 `watch` 账户（含 0 奖励验证者与预期外账户）逐一核对并加总和守恒核对，保持多座位段精确 49 断言不变；`e2e-chain-evm-local.mjs` 程序化断言 `multiSeatResult.count === 49`（否则抛错）并删死赋值。⑦ 文档红线与诚实口径：`lockstep-chain.md` 删除 `register-key` “Bearer 可选”并纳入 `check-docs.mjs` 强制检查（`protocol.md` 同步禁 `可选附`）；`positioning.md`/`architecture.md`/`lockstep-chain.md` 修正 `AUDIT_FREEZE`“不派奖”误述（玩家池立即退真人，矿工奖励余款锁定待仲裁）与 `continue-prepare`/`continue` 职责错配；`README`/`positioning`/`architecture`/`lockstep` 将“互斥后端”收窄为“Party 当前固定账本后端、EVM 为独立链路不同时派发”，并显式披露 Spec (a)-1 未实现。`docs/security.md` 新增 §4 密钥/种子/双因子威胁模型小节，`evm-descriptor.js` 头注释恢复 browser-safe 描述，README 后台矿工时长统一 30s 并补全 `e2e:browser` 主流程说明。
>    - **二轮复审后明确保留/未实现的边界（诚实清单，经 P-整洁增强更新）**：Spec (a)-1 的 Party `settlementBackend === 'evm'` opt-in 全路径与 `pummel-chain.evm-wallet.v1` 浏览器 secp256k1 派生**仍未实现**（上文文档已如实披露，需先决设计 `join` gas/影子账本后单独立项）；`types/chain/*.d.ts` 已在 C1-基础 中清零全部 `[key: string]` 索引签名（见勘误 11），内部消息处理器参数 bag 上仍有少量 `@param {any}`（同勘误 8）；共享 `ChainClient`（`client.js`）对签名不符计 mismatch 的基线语义为 Duel 共用而保持不变，但 Party Worker 入口已在 B2-A 前置过滤坏签名候选块，Party 页不再因普通 peer 假签名触发本地 `anomaly`；外部 `d1cb599` NAT/TURN 的 F1 客观小项已在后续 `9cf18cd` 按“只修客观项、不改统计口径”原则收口（见勘误 11）。
>
> 11. **P-整洁增强收口包（用户选定方案，2026-12-27，TDD 独立提交，Duel 默认行为与 1000 局摘要不变）**：
>    - **B1-A 回补回合上下文限定（`e20294d`）**：关闭原 C3 回补跨小游戏 Low 残余（勘误 2、勘误 10 ① 与 §8.7 已同步）。`PartyPlayerDriver` 用 WeakMap 给入队 op 记录 `(round, currentSeat, turn.phase)` 上下文（不改 op 字段、不破坏 `isPrefix` 引用相等判断）；`tick` 规划前清理过期上下文队列项，`notifyConfirmedBlock` 仅在确认后仍 `core.phase === 'playing'` 且非 `minigame` 且上下文未变时回补同上下文 `takenOps`；`confirmedState` 无 `core` 元数据的单测替身保持旧回补语义。3 个新 RED→GREEN 单测覆盖进小游戏不回补、同回合回补/跨相位丢弃、未消费残留按座位/相位清理。
>    - **B2-A Party 坏签名入口预过滤与文案（`66fabe6`）**：`_applyClientRecord` 仅对 `epoch === chainClient.nextEpoch` 的候选块在调 `ChainClient.applyConfirmedBlock` 前用缓存 `this.verify` 验签（重复块/gap 块不增加验签次数），坏签名直接丢弃并累计内部 `_droppedBadSigCount`，不污染 `consecutiveMismatches`/`anomaly`/`auditTriggered`/`divergences`（Party 侧 `divergences` 另限长 64）；有效签名但 `prevStateRoot` 等不符的真实分歧仍走原 `ChainClient` 逻辑并触发 `anomaly`（测试分别实证 5 个假签名块零计数且后续真块正常应用、真实签名错根块仍正常报警）。共享 `client.js` 未改，`chain-client.test.mjs` 原样全绿。横幅改为“有效签名区块与本地重算状态不一致，已标记本地异常（以服务端 ChainBank 独立重放结算为准）”。
>    - **B3-A 测试/E2E 存储路径隔离（`3c12e3e`）**：新增零依赖 `scripts/lib/isolated-server-storage.mjs`。7 个 spawn `server.js` 的脚本（含外部 `e2e-turn.mjs`）与 `hardening` 子进程 spawn 统一用 `isolatedServerEnv`（`P2P_CONFIG` 临时 JSON 覆盖含 `treasuryKeyFile` 在内的 4 路径——该键无专用 env——再加 `P2P_IDENTITY_FILE`/`P2P_LADDER_FILE`/`P2P_CHAIN_BANK_WAL` env 覆盖防既有 env 抢占），隔离目录挂进脚本既有 `profiles`/`resources.dirs` 清理列表并带进程退出兜底清理；7 个测试 `createApp` `boot` 在作者默认 `overrides` 之前合并 `freshIsolatedStorageConfig`，保留显式 `file: ''` 内存模式优先。`config.test.mjs` 静态契约锁定全部上述调用点 + `loadConfig` 行为断言。实测 `npm test`、`e2e:browser`、`e2e:turn` 前后 `data/` 文件清单与 `identities.json` sha256 完全不变。
>    - **C5-A 门面链导入统一相对化（`a2e4d65`）**：`chain-party-session.js` 的 6 个链模块导入从 `/chain/` 根绝对改为 `'../../chain/...'`（勘误 8 与 §8.1 的例外说明已同步删除）。经 `new URL` 与 `tsc --traceResolution` 实测：dev URL 解析为 `/chain/...`、子路径 URL 解析为 `<base>/chain/...`（与 `build-site` 深度 2 改写结果逐字一致、源码零改写依赖），`tsc` 经 `rootDirs` 直接命中 `types/chain/*.d.ts`（无需 `.ts` 桥接）；Node facade 测试 `registerHooks` 将磁盘 `public/chain/*` 虚拟根映射到 `src/chain/*`；契约测试新增 URL 解析与 `.d.ts` 存在断言；`e2e:chain-party`（含 `/pummel-sub/` 子路径）实测 PASS。
>    - **C1-基础 公开 `.d.ts` 收紧与编译期负例锁（`db5c1b8`）**：`room-chain.d.ts`/`party-worker-core.d.ts` 清零所有索引签名（全 `types/` 已无 `[key: string]`），补齐原声明漏掉的 `summary(): string` 等真实方法与精确 `ChainStatsView`/`RoomChainSessionOptions` 字段，`recordPartyInput`/`reconcile`/`settlementPayload` 返回类型按实现收窄；`handleMainMessage(msg: { t: string } & Record<string, unknown>)`。新增常驻 `types/chain/contract.test-d.ts`（4 个 `@ts-expect-error` 编译期负例，由 `jsconfig.json` `include` 的 `types/**/*.ts` 纳入 CI `tsc`，一旦索引签名回潮即报 TS2578 Unused 失败）+ 静态契约测试。
>    - **C2 统一会话 options 工厂与小去重（`8cb9149`、`ddb5373`）**：新增零运行时链导入的 `public/js/game/chain-party-options.js` `buildChainPartySessionOptions`（`getInput` 缺失/非函数立即抛 TypeError；浅拷贝 `localCfg`/`settings`），`lobby.js`/`home.js`/`main.js` 三处 `new mod.ChainPartySession` 全部改走工厂；静态测试禁止手写 options bag 回潮并锁定工厂源码不含对 `chain-party-session` 的任何引用（`?chain=0/1` 预门禁页面不加载链运行时）。小去重：共享 `minerPubkeyMapFromList` 供 `LocalMinerSet.startRuntimes` 与 Worker `_localMinerKeysMatchGenesis` 使用；`evm-descriptor.js` 共享 `writeV4Fields` 供 `descriptorToJson`（`stringAmounts+includeMask`）与 `descriptorFromJson`（保持不含 `nonzeroMask`/`version` 的兼容输出形状）使用；`_loadSettlementInfo` 用 `firstNonEmptyArray`/`firstNonNullish` 扁平化数组/可空标量回退（`firstNonNullish` 保留 `false` 与 `'0'`，三态天梯字段维持显式分支，特征测试锁定优先级前后一致）；`nodeOptions` 加注释提醒 `followProposerHeaderImmediately` 须与 `canonicalCommitConvergence` 配套。
>    - **F1 客观小项与测试基建偶发根治（`9cf18cd`）**：`validateConfig` 对缺失 `rateLimit.pathMetrics` 自动补默认 `{ capacity: 120, refillPerSec: 1 }`（即使 `metrics.path.enabled=false`）；`PathMetrics` 构造器初始化 `_lastAtSeen = null`；修正 `path-metrics.js`/`http-app.js` 不准确注释，`docs/protocol.md` 补 `/api/config` 的 `pathMetricsEnabled` 并写清 `/api/metrics/path` `totals` 快照字段与 `byReason` 截断 64 字/64 键后归 `'other'` 的真实规则（不改 `byReason`/`_peers` 统计代码口径，`e2e:turn` 保持手动）。同时根治门禁中实测暴露的两个套件级偶发根因：① Windows 动态端口段（本机实测 `1081–15057`）包含 WHATWG 禁端口（`6000`/`6665–6669`/`10080` 等），`listen(0)` 分到后服务端可监听但 `fetch` 报 `bad port`（Chrome 报 `ERR_UNSAFE_PORT`）——新增纯模块 `src/server/port-policy.js`（完整 `FORBIDDEN_FETCH_PORTS` 与 `isForbiddenFetchPort`），`http-app.js` `listen()` 对临时端口（`Number(p)===0`）分到禁端口时 `close` 后重听（上限 20 次；显式非 0 端口原样不干预，fake server 精确模拟首返 `6665` 次返 `18888` 单测 + 真 socket 单测验证），10 个脚本/`local-evm` 的 `freePort()` 同步跳过禁端口；② P2-B 续链 HTTP 测试原用 `trophiesToWin: 1` 加随机 `genesisSeedHex` 偶发 4 块完赛（后文切片需前 12 块未完赛）——将 `mockDeterministicRandom` 提升为 `tests/chain-bank-helpers.mjs` 共享导出（`settle-continue` 删本地副本复用同一实现），续链测试在 `session/request` 前固定随机标签 `'http-continue-fixture-12plus'` 并使用白名单内 `trophiesToWin: 2`，连续 5 次单测重复全过、全量 `npm test` 一次全绿且 `data/` 哈希不变。
>
> 12. **canonical 候选池独立最小槽位致 `reveal_root` 永久分裂的根因修复（终验 E2E 暴露，Party opt-in 专属，Duel 不受影响）**：
>    - **现场证据**：在最终门禁 `npm run e2e:chain-party` 的“30s 隐藏标签后刷新房主 2 矿工槽”场景（Scenario 3 → Scenario 2a）实测抓到一次真实共识冻结：三页 `ChainClient` 在 `confirmedEpoch = 77`、同一 `confirmedRootHex` 完全一致（已确认链无分叉、`anomaly=false`），但 4 个矿工在 epoch 78 因 `lastRejectReason: "reveal_root"` 在 view 0..3 连续 `rejected`，触发 `max_view_exceeded:rejected` 进入 `FrozenAudit` 并产出 `result=1 (AUDIT_FREEZE)` `EndBlock`；`ChainBank` 独立重放验签通过并按规则自动冻结结算、把 `playerPool` 50+50 全额退回两真人（**资金托管与审计冻结安全网按设计生效，玩家本金零损失**；但暴露 Party 收敛活性缺陷导致本可继续的对局提前审计冻结）。
>    - **根因（纯单测先复现 RED 证实）**：原 `_canonPool` 对每座位只存**单个** commit 槽（按 `tx.commit` 最小替换）和**单个** reveal 槽（按 reveal 的 `actualCommit` 最小替换），两个最小值**相互独立**。当同一座位出现多对候选（驱动器重规划/乱序到达/经 canonical gossip 收到 reveal 而其 `TX_COMMIT` 包尚未到达等）时，若池中 `reveal` 槽选中了 `actualCommit` 哈希更小（记 `C2 < C1`）的另一份 reveal `R2`，后续再收到与 commit 槽 `C1` 匹配的 `R1` 时，因 `C1 > C2` 替换条件不成立**永远无法替换掉 R2**；rebuild 又因 `R2` 不匹配 `C1` 而回退 `EMPTY_PAYLOAD` 并置 `_localMissingReveal=true`——于是“见过 R2 的矿工”永久算 `commitRoot(C1)+revealRoot(EMPTY)`，而“只见过 `(C1, R1)` 的矿工”算真实 `P1` 的 `revealRoot`，**`commitRoot` 相同、`revealRoot` 永久分裂且重传无法自愈**，直至烧完 `maxView` 冻结。
>    - **修复（仅在 `canonicalCommitConvergence && params.commitReveal` 时生效；Duel 默认 `canonicalCommitConvergence=false` 分派原非 canonical 路径，逐字节不变）**：
>      - `_canonPool` 每座位改为两个 `Map`：`commits[pid]` 以 commit 的 64 位 hex 为键存原始 commit TX，`reveals[pid]` 以 `actualCommit`（reveal 的 `payload+nonce` 哈希）的 64 位 hex 为键存原始 reveal TX；每个 Map 每座位最多 **16 个键**（有界内存，重复键幂等去重、不改选已有项）。`_resetEpochState` 每 epoch 重建全新空 Map。
>      - `_rebuildCanonicalEpochInputsFromPool` 对每个座位：① 候选 commit 哈希集合取 `commits` 键与 `reveals` 键的**并集**（`TX_REVEAL` 本身唯一确定 32B commit 哈希，reveal 先到/缺 commit 包时两端仍能从同一集合选出同一 commit），按小写 64-hex 字符串升序取最小（定长 hex 字典序与 32B 无符号字节字典序完全等价）得 `effectiveCommits` 并算 `commitRoot`；② 用 `rMap.get(bytesToHex(expectedCommit))` **按已选 commit 哈希键精确取出匹配 reveal**（并做 `computeCommitHash` 回算与 `bytesEqual` 复核），命中即填真实 `payload/nonce` 并清 `_localMissingReveal`，只有该 commit 的匹配 reveal 尚未入池时才用缺失占位；多余非匹配 reveal 的哈希仍记录到 `_unverifiedReveals` 供确认后 `_reconcileUnverifiedReveals` 对账。属性保证：函数输出只取决于候选集合（到达顺序无关）；凡池中存在匹配 reveal 绝不落入伪 EMPTY 错配状态；两个持有相同候选集的矿工必然算出逐字节相同的 `commitRoot`、`revealRoot` 与 `effectiveCommits`。
>    - **验证**：2 个新单测先 RED 后 GREEN（`canon pool pair-consistency` 验证相同 `{C1,R1,R2}`（`C2<C1`）集合在 A/B 不同到达顺序下收敛同一 `commitRoot`/`revealRoot` 且 `_localMissingReveal=false` 且 `H(payload,nonce)==effectiveCommit`；`canon pool reveal-derived commit candidates` 验证只收 `R1` 节点与收 `(C1,R1)` 节点 `commitRoot`/`revealRoot` 双一致）；既有矿工宿主测试 **12/12**、Node 共识/Party 相关测试 **98/98** 全过；`lint`/`tsc` rc=0；真实无头浏览器 `npm run e2e:chain-party` **连续 3 轮全场景 PASS**（132.5s / 116.7s / 106.8s，含 Scenario 2a 房主 2 矿工刷新恢复收敛）。

---

## 1. 目标、已批准决策与红线

### 1.1 目标

把锁步对战链从“演示用 Duel 桥接 + 房主权威派对同步并存”的形态，重构为**派对游戏本身的唯一规则与状态权威**：

- 真实 `GameCore` 棋盘/道具/商店/回合规则与全部 9 个小游戏由 BFT 链直接执行，4 矿工按 3-of-4 法定人数对逐帧状态根达成共识。
- 取代房主权威状态同步；房主只在对局开始前充当会话协调员，开局后没有任何单个 peer 能决定棋盘或小游戏结果。
- 线上房间（含 1 真人对机器人）与本地同屏**默认直接走链原生会话**；客户端保留流畅的 60fps 乐观预测与输入采样，链确认后确定性回滚重放对齐。
- 服务端内嵌自动银行 `ChainBank` 取代房主手动上报结算：链终局后自动验证矿工 EndBlock 证书、分派内部积分奖池并幂等写天梯。
- EVM 结算合约同步升级到 `VERSION=4` 支持 N 座位与任意座位胜者，默认只走链下内部账本，EVM 广播保持显式 opt-in 与主网门禁。

### 1.2 用户已拍板的四项核心决策与实现路线

1. **核心形态（Q1）**：`PartyEngine`（真实 `GameCore` + 9 小游戏模拟器纯状态化）作为派对默认链引擎，取代 `DuelCore` 在派对中的地位。4 矿工 `N_miner=4, QUORUM=3` 直接执行棋盘、道具、小游戏逐帧状态并产出状态根；支持 `2..8` 棋盘座位（含确定性机器人）。客户端乐观预测保持 60fps 手感。旧 `DuelCore`/`defaultEngine` 保留为底层 BFT 回归基线。
2. **矿工拓扑（Q2）**：在线 peer 优先、本地 Worker 补位，服务端不跑共识投票/出块节点。
   - 矿工席位固定 4 个（`id` 恒为 `0,1,2,3`），与玩家棋盘座位彻底解耦。
   - 在线人类 peer（含观战者，按 `peerId` 字典序）最多各承担 1 个矿工席；不足 4 席由房主端页面 Chain Worker 内的本地补位矿工实例补满。
   - 本地同屏在同一页面的 Chain Worker 内跑满 4 个本地矿工完整 BFT。
   - 服务端只提供信令、`ChainBank`（内嵌 `LedgerService` WAL、确定性只读重放验状态根）与 EVM 运维；**服务端不做 BFT 投票、不维护共识账本节点状态机**。
3. **输入模型（Q3）**：全程统一 commit-reveal 防偷看 + 自适应窗口 + 客户端乐观预测。
   - `commitReveal: true, turnBased: false`，所有 epoch 先 `TX_COMMIT` 后 `TX_REVEAL`，复用同一条 `MinerNode` FSM。
   - 默认 `K = 24` 逻辑帧/epoch（`DT = 1/60` 秒，每 epoch 代表 0.4s 逻辑时间），一局内 `K` 固定不变。
   - 复用 `src/chain/params.js` 的 `adaptiveWindowMs` / `EpochTuner` 机制并参数化窗口钳制范围（默认参数保持旧行为）。
4. **积分闭环（Q4）**：服务端内嵌自动银行 + N 真人入局奖池 + 真人冠军得池（机器人赢或平局退真人）。
   - 矿工出块预算池与玩家奖池**严格分账**。
   - 真人冠军（按开局出资真人座位判定，见 §10.2）得全部 `playerPool`；机器人座位赢、平局 `DRAW`、`maxEpochs` 超时或审计冻结 `AUDIT_FREEZE` 时，`playerPool` 全额退回各出资真人座位，玩家本金永不罚没给矿工或仲裁分配。
   - 平台手续费 `feeCreate` 由房主座位额外支付；矿工出块奖励 `rewardBudget` 由银行金库账户（`funderPubkey`）出资，正常/平局结算把余款退金库，`AUDIT_FREEZE` 时矿工预算余款留 `openArbitration` 一次性仲裁。
5. **实现路线 = 方案 1**：泛化现有 `MinerNode` 引擎接口与 N 玩家输入槽位 + 插件式 `PartyEngine` + 页面级 Chain Web Worker（矿工、玩家签名、链验证与预测均在 Worker 内）+ 服务端内嵌 `ChainBank`。不重写 BFT 核心，不把矿工跑在主线程。
6. **默认开启与回退开关**：
   - 线上开局（`ui/lobby.js` 开局、`main.js` 恢复路径按会话类型区分）与本地同屏（`ui/home.js` `launchLocal`）默认使用新的 `ChainPartySession`。
   - URL 参数 `?chain=0`（或 `localStorage` 显式设置调试开关 `pummel_chain_disabled='1'`）显式关闭链，回退到旧 `OnlineHostSession`/`OnlineGuestSession`/`LocalSession` 用于调试与旧测试对照。
   - `npm run e2e:browser` 迁移为默认链原生会话的核心体验验收。
   - 旧 `RoomChainSession`（`src/chain/room-chain.js`）、`DuelMatchBridge`、`party-input.js`、`planner.js` 保持导出与行为不变，既有单测与 `e2e:chain` / `e2e:chain:cross-input` / `e2e:chain:evm` 系列继续作为 Duel 链基线回归。

### 1.3 工程与资金红线

- **零 npm 运行时/开发依赖**：不新增 `package.json` 的 `dependencies` / `devDependencies`，不生成 `node_modules` 或 lockfile。所有代码用 Node 内置模块、Web 标准 API 和仓库自写纯 JS（`blake3.js`、`keys-pure.js`、`secp256k1.js` 等）。
- **未审计即不接真资产**：`contracts/PummelSettlement.sol` 与链下 `LedgerService` 只托管/记录**内部不可转让积分**，不接 ETH、不接 ERC-20、不加 `payable`，积分无经济价值、不可提现。`README.md`、`docs/evm-l2-settlement.md`、`deployments/README.md` 必须继续包含 `未审计即不接真资产`；`docs/positioning.md` 必须继续包含 `Phase 1 网络指标`、`能做什么`、`不能做什么`、`红线` 四个子串，且 README 链接 `docs/positioning.md`、`docs/evm-l2-settlement.md` 链接 `positioning.md`。
- **旧 Duel 确定性摘要门禁不变**：`npm run chain:determinism` 的 core 摘要 `06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d` 与 consensus 摘要 `5f73d7a14d2d5b51ac317f4254c0df04fbca39dfab3e38cfbd0e4bb6b0591c33` 必须原样通过。`PartyEngine` 另建独立的 1000 局确定性摘要门禁（Node 跨平台 + 无头 Chrome 同 digest）。
- **Node-only 与浏览器模块边界**：`src/chain/ledger.js`（依赖 `node:fs`/`node:path`/`node:crypto`）、`evm-relayer.js`、`evm-indexer.js` 等**绝不**进入 `BROWSER_CHAIN_FILES`（`src/shared/browser-chain-files.js`），也绝不进入 Worker 或前端 import 图。`npm run lint` 的 import 白名单规则必须通过。
- **链安全底线**：矿工 Ed25519 私钥由矿工实例本地 `crypto.getRandomValues(32)` 随机生成，只在对应页面/Worker 内存中存在，**绝不**像旧 `room-chain` 那样从公开 `roomId` 派生，也绝不上传给服务端或其他 peer。所有公开链状态推进必须由 ≥3 个不同矿工私钥签名，玩家状态修改必须出自其绑定 `pid` 的已验签 payload。

---

## 2. 术语、索引模型与 `PartyState` 规范

### 2.1 两套索引彻底分离

| 符号 | 含义 | 取值范围与约束 |
| --- | --- | --- |
| `seat` | 棋盘/小游戏座位号 | `0 .. N-1` |
| `N` | 棋盘总座位数（真人座位 + 机器人座位） | 整数 `2 <= N <= 8`（`GameCore.startGame` 要求至少 2 名玩家） |
| `pid` | 链签名玩家槽位下标（`chainPlayerIndex`），即 `genesis.players[pid]` 与 `playerPayloads[pid]` 的下标 | `0 .. R-1` |
| `R` | 链协议签名玩家数（`genesis.players.length`），等于真人座位数 | 整数 `1 <= R <= 8`，且 `R <= N`（支持 1 真人 + 多个 bot） |
| `minerId` | 矿工席位号（`genesis.miners` 中 `id`） | 固定为 `0,1,2,3` 四个不同值 |
| `endpointKey` | 一个矿工实例在房间链路由中的全局唯一字符串端点地址 | 见 §8.2 规范，同一会话 4 个矿工互不相同 |
| `accountPubkey` | 真人身份对应的 32B Ed25519 链账户公钥（hex 64 字符），同时是 `LedgerService` 账户键 | 与 `playerId` 1:1 绑定并 WAL 持久化 |

### 2.2 名册、座位、`seatMap` 与创世玩家顺序（唯一规范）

为避免“座位号直接当 `playerPayloads` 下标”或“`players[0]` 不一定是房主”的歧义，规定如下**强制规范**：

1. **名册构造顺序**：
   - 线上开局：座位 `0` 固定为房主（host）真人；座位 `1 .. R-1` 为其余真人座位（按 `playerId` 字符串字典序升序排列）；座位 `R .. N-1` 为机器人座位（`isBot: true`）。开局时即确定 `N` 与 `R`，对局进行中 `N` 与 `R` 不变（中途有人离开由超时托管或 `SELF_HOST` 把该座位 `core.players[seat].isBot` 置 `true`，不改变 `N`、`R`、`seatMap` 或账本 `seatPubkeys`）。
   - 本地同屏：座位 `0 .. R-1` 为本地人类座位（`R` 为本地人类槽位数，`1 <= R <= 4`；若本地配置只有 1 人，可配 `N >= 2` 补 bot），座位 `R .. N-1` 为 bot 座位。
2. **`seatMap`（放在 `PartyState` 内，不放 `params`）**：
   - `seatMap` 长度恒为 `N`，是 canonical 数组：
     `seatMap[seat] = seat`（当 `0 <= seat < R`），`seatMap[seat] = -1`（当 `R <= seat < N`）。
   - 不变量：`seatMap.length === N`；前 `R` 项严格等于 `0,1,...,R-1`；其余项全为 `-1`；`seatMap[0] === 0`。
   - 因此 `pid` 与真人座位号 `seat` 数值相等（`seatOfPid(seatMap, pid) = seatMap.indexOf(pid)` 对合法 `pid` 返回 `pid`），`genesis.players[pid]` 就是座位 `pid` 真人的 `{ pubkey, feeRecord }`，`genesis.players[0]` 恒为房主真人。`seatMap` 仍显式存入 `PartyState` 并由引擎读取校验，作为状态承诺的一部分与未来扩展点。
   - 为什么不放 `params`：`protocol.js:428-443` 的 `encodeParams` 是固定 22 字节定长二进制编码，放动态数组会破坏线协议与旧根。
3. **`GameCore` 玩家 `id` 与 `seat`**：
   - 线上真人座位 `s`（`s < R`）：`core.players[s].id = peerId`（该真人当前线上 `peerId` 字符串），`core.players[s].seat = s`，`isBot = false`。这样 `ui/party.js:421/514` 的 `st.players.some(p => p.id === s.myPeerId)` 观战判断无需改动。
   - 机器人座位 `s`（`s >= R`，线上与本地统一）：`core.players[s].id = 'bot:' + s`（含 `:` 字符，绝不与服务端随机 `peerId` 或本地 `'h<n>'` 人类 id 冲突），`isBot = true`。
   - 本地同屏人类座位 `s`（`s < R`）：`core.players[s].id = 'h' + (s + 1)`（即 `'h1'..'h4'`，与 `local-session.js:29` 本地人类 id 完全一致），`isBot = false`。
   - UI `act('useItem', { itemId, targetId })` 里的 `targetId` 是 `GameCore` 玩家 `id` 字符串；`ChainPartySession` 在编码 payload 前通过 `ps.core.players.findIndex(p => p.id === targetId)` 转成目标座位号 `argB`。
4. **`genesis.players` 长度与公钥**：
   - `genesis.players.length === R`，第 `pid` 项 `pubkey` 为该槽位真人链 Ed25519 公钥（32B bytes），`feeRecord` 为 109B `SessionFeeRecord`（`bytes` 字段，见 `protocol.js` `signFeeRecord` 返回结构）。
   - 线上所有 `R` 个 `pubkey` 两两不同（每个真人一个独立链身份公钥）。本地同屏若同一台设备有多个本地槽位，第 `h` 个槽位链公钥由本设备本地随机保存的 32B 本地根秘密 `localChainRootSecret`（首次生成后存 `localStorage` `pummel_local_chain_root_v1`）经 `blake3(utf8('pummel-chain.local-slot.v1') || localChainRootSecret || u8(h))` 派生，保证 `R` 个公钥两两不同。本地同屏不入银行托管、不涉及任何积分转移（见 §10.6）。

### 2.3 `PartyState` 精确字段表（11 个字段，纯 JSON 可序列化）

`PartyState` 是 `PartyEngine` 在 canonical 状态上的唯一完整表示，**所有字段均为普通 JSON 类型（对象键字符串、数组、string/number/boolean/null），不含 `Uint8Array`、`Map`、`Set`、类实例或函数**：

| 字段 | 类型 | 含义与初值 |
| --- | --- | --- |
| `v` | number | 格式版本，恒为 `1` |
| `seatMap` | number[] | 长度 `N` 的 canonical 映射（见 §2.2） |
| `logicFrame` | number | 自创世起累计执行并确认的逻辑帧数（`0` 起；每执行 1 帧 `+1`） |
| `turnFrames` | number | 当前棋盘回合上下文持续帧数（用于 bot 延迟与真人超时托管；重置规则见 §5.3） |
| `rngS` | number | `GameCore` 内部 `core.rng.s` 的**精确数值快照**（安全整数，保存与恢复都不用 `>>>0` 截断，见 §2.4） |
| `mgQueue` | string[] | `GameCore.mgQueue` 的剩余小游戏 id 队列深拷贝（`GameCore` 把 `mgQueue` 放在实例属性而非 `state` 上，必须显式入 `PartyState`） |
| `mgSim` | object \| null | 非 null 时为 `{ id: string, state: object }`，即当前进行中小游戏的纯状态；不在小游戏时为 `null` |
| `maxEpochs` | number | 链会话允许的最大 epoch 数上限（默认 `2400`；由服务端配置白名单校验并绑定在 `initialStateRoot`） |
| `botDelayFrames` | number | bot 棋盘行动延迟帧数（默认 `12`，即 0.2s 逻辑时间） |
| `turnTimeoutFrames` | number | 真人座位自动托管阈值帧数（默认 `360`，即 6s 逻辑时间；触发后用 bot 策略代行动但保留 `isBot=false` 以便真人回来后随时手动接管） |
| `core` | object | `GameCore.state` 的完整纯 JSON 深拷贝（含 `phase`、`gameId`、`settings`、`board`、`players`、`currentSeat`、`round`、`turn`、`traps`、`pendingMinigame`、`minigame`、`minigameIndex`、`winnerId`、`lastEventId`） |

相位路径统一约定（消除 `state.phase` 指代歧义）：
- 棋盘大相位：`ps.core.phase`，取值为 `PHASE`（`src/shared/constants.js:8`）：`'lobby'`、`'playing'`、`'finished'`。
- 回合小相位：`ps.core.turn.phase`，取值为 `TURN_PHASE`（`constants.js:9`）：`'idle'`、`'roll'`、`'resolving'`、`'shop'`、`'minigame'`。
- 是否处于小游戏中：唯一判定式为 `ps.core.phase === 'playing' && ps.core.turn.phase === 'minigame'`，并伴随 `ps.mgSim` 的非空/惰性创建维护（见 §5.2）。

### 2.4 确定性数值、随机数与 canonical 编码规则

1. **状态根计算**：
   - 序列化：`serializePartyState(ps) = utf8(canonicalJson(canonicalizeNumbers(ps)))`，其中 `canonicalJson` 复用 `src/chain/state.js` 的确定性键排序 JSON 序列化（`computeRewardsRoot` 已使用它）。
   - `canonicalizeNumbers` 深度遍历 JSON 树：对所有 number 类型值做 `-0` 归一（`Object.is(v, -0) ? 0 : v`），若发现 `!Number.isFinite(v)` 直接抛错拒绝（非有限数不得进入共识状态）。
   - 状态根：`partyStateRoot(ps) = blake3(serializePartyState(ps))`（32 字节 `Uint8Array`）。
2. **为什么用精确 IEEE-754 双精度而不是浮点量化**：
   - 若只把状态根里的浮点四舍五入到 4 位小数而执行仍用原浮点，两个状态根相同但内部浮点不同的状态会被误判为同一状态，属于共识正确性缺陷。
   - ECMAScript 严格规定 `+`、`-`、`*`、`/`、`Math.sqrt`、`Math.round`、`Math.floor`、`Math.ceil`、`Math.abs`、`Math.min`、`Math.max`、`Math.imul` 为精确双精度/正确舍入操作，跨 Node 与 Chrome（V8）逐位一致；`Number` 的 JSON 最短往返十进制表示也是确定性的。
   - ECMAScript **不保证**跨引擎逐位一致的是超越函数与实现相关近似：`Math.sin`、`Math.cos`、`Math.tan`、`Math.asin`、`Math.acos`、`Math.atan`、`Math.atan2`、`Math.exp`、`Math.log`、`Math.pow`（非常规整数幂）、`Math.hypot`，以及非链控随机 `Math.random`、时钟 `Date.now` / `performance.now`（链引擎内部禁止读取时钟）。
   - 因此链执行路径（`party-engine.js`、`party-payload.js`、`party-payload` 调用的小游戏纯函数、`bot-policy.js`、`GameCore` 链执行路径）**只允许使用上述精确运算集合**。新增单元测试静态扫描 `src/shared/minigames/*.js`、`src/shared/bot-policy.js`、`src/chain/party-engine.js`、`src/chain/party-payload.js` 源码，断言不含 `Math.hypot|Math.sin|Math.cos|Math.tan|Math.atan|Math.asin|Math.acos|Math.exp|Math.log|Math.pow|Math.random|Date.now|performance.now`（注释中出现的词也会被扫描，故源码注释里也避免写这些标识符）。`Math.SQRT1_2` 是规范精确常量，允许。
   - 最终用 M2 的 1000 局 Node 与无头 Chrome 同 digest 门禁实证逐位一致。
3. **`RNG.s` 不截断规则**：
   - `src/shared/rng.js:9` 写的是 `let t = (this.s += 0x6d2b79f5)`，`this.s` 每次累加 `0x6d2b79f5`（约 `1.83e9`）而不做 `>>>0`，在 `this.s < 2^53`（约 490 万次 `next()` 内）始终是精确整数，后续 `^`、`>>>` 只做 ToInt32 转换。
   - 保存时 `partyState.rngS = core.rng.s`（原样数值）；恢复时 `core.rng.s = partyState.rngS`（原样赋值，**禁止 `>>>0`**）。单局 `rngS` 远低于 `Number.MAX_SAFE_INTEGER`，JSON 往返精确无损。
   - 9 个小游戏内部 bot 的 `RNG` 实例同理：纯状态里保存 `state.rngS`（精确数值），`stepState` 开头赋给临时 `rng.s = state.rngS`，`stepState` 末尾写回 `state.rngS = rng.s`。
4. **链内派生种子（全部无状态、域分离 Blake3）**：
   - 棋盘初始种子：调用方（服务端 `ChainBank` 或本地创世构造器）生成 `genesisSeed32`（32B，`blake3` 摘要）放入 `genesis.seed`；`GameCore` 的 `seed` 参数取 `u32le(genesisSeed32, 0)`，若为 `0` 则置 `1`，保证非零且确定。
   - `gameId`：链路径固定为 `'g' + sessionIdHex`（`sessionIdHex` 为 32 个小写 hex 字符，总长 33 字符——注意 `gameId` 仅作幂等/展示标识，天梯幂等键使用 `matchId = 'chain-' + sessionIdHex` 长 38 字符，满足 `MATCH_ID_RE = /^[A-Za-z0-9_.:-]{8,64}$/`）。
   - 小游戏种子（惰性初始化 `mgSim` 时）：`mgSeed = u32le(blake3(concatBytes(utf8('pummel.party.mgseed.v1'), sessionId16, u32leBytes(ps.core.minigame.index))), 0)`（为 0 则替换为 1）。
   - 棋盘 bot 决策种子（每次 bot 决策帧独立派生，无跨帧隐藏状态）：`botSeed = u32le(blake3(concatBytes(utf8('pummel.bot.v1'), sessionId16, u32leBytes(ps.logicFrame), u8Bytes(curSeat))), 0)`（为 0 则替换为 1），传入 `new RNG(botSeed)` 供 `bot-policy` 使用。
5. **创世二进制与 `rulesHash`**：
   - Party 链 `rulesHash = blake3(utf8('pummel-chain.rules.party.v1'))`（导出常量 `PARTY_RULES_HASH`，32B `Uint8Array`，hex 常量同步记录在文档）。Duel `rulesHash` 维持原值不变。
   - `PartyEngine` 的 `serializeState(ps)` 返回 `serializePartyState(ps)`（UTF-8 canonical JSON bytes），`initialState = serializePartyState(initialPartyState)`，`initialStateRoot = partyStateRoot(initialPartyState)`，直接放进 `encodeGenesisPreimage` 的 `initialState`/`initialStateRoot` 字段（`protocol.js:485,489-490` 原生支持 `initialState` 字节与 `initialStateRoot`）。
   - `partyEngine` 对象上设置 `outcomeCommit: true`；`defaultEngine`（Duel）不设该属性（视为 false）。

---

## 3. 确定性内核改造：`GameCore` 注入、9 小游戏纯状态化与 bot 策略

### 3.1 `GameCore` 小兼容改动（不影响非链调用）

文件：`src/shared/game-core.js`。

1. `startGame(options = {})`（第 107 行）：新增可选参数对象，第 110 行改为：
   `this.state.gameId = (options && typeof options.gameId === 'string' && options.gameId.length > 0) ? options.gameId : makeGameId();`
   不传参数时仍走 `makeGameId()`，非链调用字节级行为不变。
2. 构造器第 36 行的默认 `seed`：链路径调用 `new GameCore({ settings, seed: nonzeroUint32 })` 时显式传非零整数，绝不触发 `Date.now()`/`Math.random()` 分支。
3. 不在 `GameCore` 内加入链专用逻辑（`PartyEngine` 在外部做实例状态注入与取回）。`GameCore` 的同步方法（`rollDice(playerId)`、`useItem(playerId, itemId, targetId)`、`shopBuy(playerId, itemId)`、`finishMinigame(ranking)`）保持原实现与 `GameError` 错误语义不变：
   - `useItem` 内部 `_requireTurn(playerId, TURN_PHASE.ROLL)` 要求 `turn.phase === 'roll'` 且 `!turn.itemUsed`；`def.target === 'other'` 时要求 `targetId` 存在且不等于本人 `id`（`game-core.js:200-203`）；成功后置 `itemUsed = true`。
   - `shopBuy(playerId, itemId)` 要求 `turn.phase === 'shop'`；`itemId === null` 关店并推进回合，否则按价格扣金币入包（背包上限 `ITEM_HAND_LIMIT = 3`），购买成功后仍停留在 `shop` 直到关店（`game-core.js:450-467`）。
   - `rollDice` 同步完成掷骰、移动与落点结算，并推进到下一个稳定状态（`roll` / `shop` / `minigame` 或终态 `finished`）。
   - `finishMinigame(ranking)` 校验 `ranking` 是全部玩家 `id` 的排列（长度等于 `players.length`、无重复且成员匹配），发奖杯与金币、清 `state.minigame = null`，若有人奖杯达到 `settings.trophiesToWin` 则置 `state.winnerId` 与 `state.phase = PHASE.FINISHED`（`turn.phase` 重置为 `IDLE`），否则推进下一回合或下一轮（`game-core.js:469-505`）。

### 3.2 `GameCore` 状态注入与取回（`PartyEngine` 内部标准步骤）

每次执行（epoch 或预测单帧）创建一个新的临时 `GameCore` 实例，杜绝跨调用残留：

```js
const core = new GameCore({ settings: clone(ps.core.settings), seed: 1 });
core.state = cloneJson(ps.core);
core.rng.s = ps.rngS;            // 精确赋值，不 >>>0
core.mgQueue = cloneJson(ps.mgQueue);
core.events = [];
// ... 调用 core.rollDice / core.useItem / core.shopBuy / core.finishMinigame（捕获 GameError） ...
// 取回：
ps.core = core.state;
ps.rngS = core.rng.s;
ps.mgQueue = cloneJson(core.mgQueue);
events.push(...core.drainEvents()); // drainEvents 同时清空 core.events
```

注意：`GameCore` 构造器不会调 `buildBoard`（棋盘在 `startGame` 里构建），且初始 `state` 立即被 `cloneJson(ps.core)` 替换，因此构造开销极小且完全无副作用。`cloneJson` 在链路径统一用 `structuredClone`（Node 20+、浏览器与 Web Worker 全局均原生支持，对纯 JSON 数据保留精确数字与 `-0`，随后 canonical 编码时把 `-0` 归 `0`）。

### 3.3 9 个小游戏纯状态化重构（`src/shared/minigames/`）

涉及文件（9 个模拟器 + 公共模块 + 桶文件）：
`mash-race.js`、`meteor-dodge.js`、`coin-grab.js`、`sumo-push.js`、`bomb-pass.js`、`rps-arena.js`、`speed-tetris.js`、`whack-mole.js`、`tug-war.js`，以及 `common.js`、`index.js`。

每个模拟器文件新增并导出以下 5 个纯函数（`meta` 继续原样导出）：

| 导出函数 | 签名与语义 |
| --- | --- |
| `createState` | `createState({ players, seed })` → 普通 JSON 可序列化 `state` 对象。`players` 元素形状为 `{ id: string, isBot: boolean }`（顺序即 `core.players` 顺序）。`state` 必须包含：原 `createSim` 闭包里的全部可变变量（如 `t = 0`、`finished = false`、`finishOrder = 0`、`list` 玩家数组及其 `x`/`prev`/`lastSide`/`botNextAt`/`cursor`/`locked`/`plan` 等全部子字段）、内部 bot RNG 的 `rngS`（初始化为 `new RNG((seed ^ originalXorConst) >>> 0).s` 的精确初值） |
| `stepState` | `stepState(state, dt, inputs = {})` → 原地修改 `state`（允许原地改以避免每帧分配，返回 `state` 也可，调用方统一按原地修改使用）。逻辑逐行等价于原 `sim.step(dt, inputs)`，仅把闭包变量读写替换为 `state.<field>`，把内部 `rng.next()`/`rng.int()`/`rng.pick()` 替换为使用 `state.rngS` 的 `RNG` 调用并在函数末尾把 `rng.s` 写回 `state.rngS`；`if (state.finished) return state;` 提前返回。`inputs` 形状保持现有约定：普通对象，`inputs[player.id]` 为 `{ left, right, up, down, action }` 布尔字段对象（经 `common.js` `normalizeInput` 归一），缺失键视为全 false |
| `isFinished` | `isFinished(state)` → boolean，等价于原 `finished()` |
| `getRanking` | `getRanking(state)` → string[]（全部玩家 `id` 从优到劣的排列），等价于原 `ranking()`，排序稳定性与比较器逐行保持一致（比较浮点字段时同值 tie-break 顺序与原数组 `.sort` 稳定顺序一致——先 `.slice()` 再 `.sort` 或直接沿用原表达式） |
| `getSnapshot` | `getSnapshot(state)` → 普通对象，等价于原 `snapshot()` 返回结构 |

**`createSim({ players, seed })` 改为薄包装**（对外 API、`meta`、`index.js` 的 `MINIGAMES` 与 `createMinigame` 完全不变）：

```js
export function createSim({ players, seed }) {
  const state = createState({ players, seed });
  return {
    id: meta.id,
    durationMs: meta.durationMs,
    world: WORLD,
    step(dt, inputs = {}) { stepState(state, dt, inputs); },
    finished() { return isFinished(state); },
    ranking() { return getRanking(state); },
    snapshot() { return getSnapshot(state); },
  };
}
```

这样 `tests/minigames.test.mjs` 与任何按旧 `sim.step/finished/ranking/snapshot` 接口直测的代码**无需修改即可通过**，同时链路径直接使用纯函数与 `state`。

**确定性清理点（已对全 `src/shared` 正则扫描确认，全部仅以下 3 处非精确数学调用，链路径与 `createSim` 共用同一实现后 `createSim` 也一并使用新公式，从而保持 `createSim` 与纯函数路径逐帧一致）**：
- `src/shared/minigames/common.js:4`：`dist` 改为 `(ax, ay, bx, by) => { const dx = ax - bx, dy = ay - by; return Math.sqrt(dx * dx + dy * dy); }`。
- `src/shared/minigames/bomb-pass.js:66`：`const d = Math.hypot(dx, dy) || 1;` 改为 `const d = Math.sqrt(dx * dx + dy * dy) || 1;`。
- `src/shared/minigames/sumo-push.js:16-22`：初始环形站位是唯一使用三角函数处（`angle` 与 `Math.cos`/`Math.sin` 只在初始化出现，后续 `step` 不用角度）。改为按整数方向槽查表：模块顶层定义 8 个整数罗盘方向数组 `SPAWN_DIRS = [[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1],[0,-1],[1,-1]]`，启动时计算一次单位方向表 `SPAWN_UNITS = SPAWN_DIRS.map(([dx, dy]) => { const len = Math.sqrt(dx * dx + dy * dy); return [dx / len, dy / len]; })`（只含 `+ * / Math.sqrt`，全为 ECMAScript 精确运算）；第 `i` 个玩家（共 `n = players.length`，`2 <= n <= 8`）取槽位 `slot = Math.floor((i * 8) / n)`（对 `0 <= i < n <= 8` 严格递增且互不相同），`ux = SPAWN_UNITS[slot][0], uy = SPAWN_UNITS[slot][1]`，`x: CX + ux * R0 * 0.62, y: CY + uy * R0 * 0.62`（彻底去掉 `Math.PI`/`angle`/`Math.cos`/`Math.sin`；`createSim` 直接委托 `createState`，因此非链旧模拟器测试只比较自洽性不会破坏，且注意 `tests/minigames.test.mjs` 若断言固定初始坐标需同步核对——该测试测的是规则接口而非旧三角坐标，若有个别精确初始坐标断言则同步为新确定性公式计算值）。
- `speed-tetris.js` 棋盘已是 `new Array(TT_COLS).fill('.')` 普通二维字符串数组（`:38,136,162`），纯状态直接保留该二维数组；`p.plan` 等 bot 计划对象也必须是纯 JSON 数据（若含函数引用需改为纯数据描述），M2 测试用 `JSON.parse(JSON.stringify(state))` 深拷贝往返断言 `canonicalJson` 不变来抓出任何非 JSON 残留。

### 3.4 `src/shared/bot-policy.js`（新建，浏览器安全纯函数）

提取 `public/js/game/online-session.js:286-319` 的棋盘 bot 启发式为纯函数，去掉 `Math.random` 与副作用：

- 导出 `chooseBoardBotOps(coreState, rng)`：返回 `PartyBoardOp[]`（普通 JS 对象数组 `{ op, argA, argB }`，与 §4 棋盘 payload 的解码后 op 形状完全一致）：
  - 调用前置：只读 `coreState`（纯数据）与传入的 `RNG` 实例 `rng`（由调用方用 §2.4 域分离种子构造）；若 `coreState.phase !== 'playing'` 或 `currentPlayer` 为 `null` 返回 `[]`。
  - `coreState.turn.phase === 'shop'`：以 0.75 概率（`rng.next() < 0.75`）若背包未满且有余钱可买道具，追加 `{ op: OP.SHOP_BUY, argA: itemIndex, argB: 0 }`（`itemIndex` 为 `ITEM_ORDER` 下标，`rng.int` 选择可负担道具下标）；末尾追加 `{ op: OP.SHOP_BUY, argA: 255, argB: 0 }`（关店兜底）。
  - `coreState.turn.phase === 'roll'`：若 `!turn.itemUsed` 且 `items.length > 0` 且 `rng.next() < 0.55`，随机挑一件手牌（`rng.int` 下标），在 `ITEM_ORDER` 中查 `argA`，`ITEMS[itemId].target === 'other'` 时从其他非自己座位中随机选一个目标座位 `argB` 并追加 `{ op: OP.USE_ITEM, argA, argB }`（其他 target 类型 `argB = 0`）；随后追加 `{ op: OP.ROLL, argA: 0, argB: 0 }`。
  - 其他相位返回 `[]`。
- 该模块放在 `src/shared/` 不 import 任何 `node:*` 或 `src/chain/*`（避免 shared→chain 反向依赖）；它返回的 `{ op, argA, argB }` 是普通对象，字段名由双方约定常量值（`1/2/3/4` 数字字面量或共享纯常量模块——为保持 `src/shared` 干净，`bot-policy.js` 直接定义并导出 `BOT_OP = { SHOP_BUY: 3, USE_ITEM: 2, ROLL: 1 }` 数值常量，`party-payload.js` 的 `PARTY_OP` 值与其相等并用测试断言一致）。

### 3.5 `party-payload.js` 位置说明

`src/chain/party-payload.js` 属于链负载编码层（放 `src/chain/` 并加入 `BROWSER_CHAIN_FILES`），import `../shared/items.js` 的 `ITEM_ORDER` 与 `./bytes.js` 的 `ByteWriter`/`ByteReader`（或手写 `Uint8Array` 视图——负载只有 ≤25 字节，直接用 `Uint8Array` 索引读写最直观且无依赖风险）。

---

## 4. 链负载编码规范（`src/chain/party-payload.js`）

### 4.1 关键语义：0 长度槽位 vs 非空畸形

`protocol.js:284` 定义 `EMPTY_PAYLOAD = new Uint8Array(0)`，且 `MinerNode` 对未收到 reveal 的槽位用 `EMPTY_PAYLOAD` 填充（`consensus.js:619,638`），并用 `effectivePayloads[pid].length === 0` 跳过 `malformed_payload` 判定（`consensus.js:676,805`）。同时 `consensus.js:417` 用 `payload.length > 0` 判断玩家是否真的揭示。因此：

- **玩家真实打包提交的 payload 永远非 0 长度**：棋盘“什么都不做/PASS”编码为 1 字节 `0x00`；小游戏 `k` 帧全 0 按键编码为 `k+1` 字节（首字节 `k` 后跟 `k` 个 `0x00`）。
- **引擎收到 `payload.length === 0` 的槽位**：视为“该 `pid` 本 epoch 缺失揭示”，解码结果为合法的空输入（棋盘无候选、小游戏每帧 `mask = 0`），且 `inputErrors[pid] = null`（不记 `malformed_payload`，由共识层既有 `missing_reveal` 逻辑处理）。
- **引擎收到非 0 长度但不符合格式的 payload**：整份判为畸形，`inputErrors[pid]` 设为 `'malformed_board_payload'` 或 `'malformed_mg_payload'`，该 `pid` 执行输入按空输入处理（不抛异常、不中断 epoch 执行，保证全网对畸形输入的确定性处理一致）。

### 4.2 模式判定（每个 epoch 判定一次）

在 `PartyEngine.execute(basePs, { epoch, k, playerPayloads })` 帧循环**开始前**：

```js
const mgMode = basePs.core.phase === 'playing' && basePs.core.turn.phase === 'minigame';
```

本 epoch 全部 `R = playerPayloads.length` 份 payload 都按 `mgMode` 用同一种解码器一次性解码完成，得到 `decoded[pid]`（数组）与 `inputErrors`（长度 `R` 的数组）。**严禁在 epoch 中途因 `roll` 进入小游戏而把后半段帧切换到另一种解码格式**——中途进入小游戏时，本 epoch 后续帧的小游戏输入按空 mask（`0`）处理（人类下一 epoch 再提交小游戏帧输入），中途从 `mgSim` 结束回到棋盘时后续棋盘帧按空候选处理（bot 与超时托管仍按 §5 规则在后续帧正常工作）。

### 4.3 棋盘 payload 字节格式

格式：`u8 count` + `count` 组 `{ u8 op, u8 argA, u8 argB }`（共 `1 + 3*count` 字节）。

常量（导出）：
- `PARTY_OP = { PASS: 0, ROLL: 1, USE_ITEM: 2, SHOP_BUY: 3, SELF_HOST: 4 }`
- `PARTY_MAX_OPS = 4`
- `SHOP_CLOSE_ARG = 255`

字段约束（任何一条不满足即整份返回 `null` 畸形）：
1. `count` 为整数 `0..4`；字节总长严格等于 `1 + 3*count`（无多余尾部字节）。
2. `op` 必须在 `0..4`。
3. 非规范化零字段拒绝（保证同一语义的编码字节唯一，防止 commit 替换歧义）：
   - `op === PASS (0)`、`ROLL (1)`、`SELF_HOST (4)`：要求 `argA === 0 && argB === 0`。
   - `op === USE_ITEM (2)`：要求 `argA` 为整数 `0 .. ITEM_ORDER.length - 1`（`ITEM_ORDER` 长度 12，`argA` 即道具索引）；`argB` 为目标座位号 `0..255`（目标座位是否 `< N` 在 `execute` 候选尝试时判断，不在解码时拒整份——避免单个无效目标废掉后续合法候选）。
   - `op === SHOP_BUY (3)`：`argA` 为 `0 .. ITEM_ORDER.length - 1`（购买对应道具）或 `255`（关店 `shopBuy(null)`）；`argB` 必须为 `0`。

导出函数：
- `encodePartyBoardPayload(ops)`：接受解码后 op 对象数组（`{ op, argA = 0, argB = 0 }`），校验同上并返回 `Uint8Array`；非法输入抛 `RangeError`（调用方在客户端先过滤）。
- `decodePartyBoardPayload(bytes)`：返回 `{ ok: true, ops: [...], empty: boolean }`（`bytes.length === 0` 时 `{ ok: true, empty: true, ops: [] }`），畸形返回 `null`。

### 4.4 小游戏 payload 字节格式

格式：`u8 k` + `k` 个 `u8 mask`（共 `k + 1` 字节）。

- 按键位常量 `MG_MASK = { LEFT: 1, RIGHT: 2, UP: 4, DOWN: 8, ACTION: 16 }`，合法 `mask` 为整数 `0..31`（`u8` 编码但 `> 31` 判畸形，杜绝高位脏数据）。
- `decodePartyMgPayload(bytes, k)`：
  - `bytes.length === 0` → `{ ok: true, empty: true, masks: new Array(k).fill(0) }`。
  - `bytes[0] !== k`（`k` 取 `params.k`，`1..64`）或 `bytes.length !== k + 1` 或任一 `mask > 31` → 返回 `null`。
  - 合法 → `{ ok: true, empty: false, masks: [...] }`。
- `encodePartyMgPayload(masks, k)`：`masks` 长度必须为 `k` 且每项为整数 `0..31`，返回 `Uint8Array(k+1)`，否则抛 `RangeError`。
- `partyMaskToInput(mask)` → `{ left: !!(mask&1), right: !!(mask&2), up: !!(mask&4), down: !!(mask&8), action: !!(mask&16) }`（纯函数，与 `party-input.js` 的 `partyInputMask` 互逆；`partyInputMask` 可直接复用做对象→mask 方向）。

### 4.5 玩家 TX 线格式与大小上限

- 复用 `protocol.js` 既有 `encodeTxCommit` / `decodeTxCommit`（定长 `TX_COMMIT_SIZE = 119` 字节）与 `encodeTxReveal` / `decodeTxReveal`（`105 + N` 字节，`N <= 0xffff`）。`player_id` 为 `u8`，直接写 `pid`（`0..R-1`，最大 7）。
- 矿工层上限：`consensus-gossip.js` 的 `MAX_PAYLOAD_BYTES = 16384`，本设计 payload ≤ `65` 字节（`k ≤ 64` 时小游戏最长 `65` 字节，棋盘最长 `13` 字节），远低于上限。
- `protocol.js` 的 `computeCommitHash(sessionId, epoch, playerId, payload, nonce)`（16B nonce）与 `computeCommitRoot` / `computeRevealRoot` 泛化见 §6.3。

---

## 5. `PartyEngine` 规范（`src/chain/party-engine.js`）

### 5.1 导出与常量

`src/chain/party-engine.js` 加入 `BROWSER_CHAIN_FILES`，仅 import 浏览器安全模块：
`./bytes.js`（`utf8`、`concatBytes`）、`./blake3.js`（`blake3`）、`./state.js`（`canonicalJson`）、`./protocol.js`（`END_RESULT`）、`../shared/game-core.js`（`GameCore`、`GameError`）、`../shared/rng.js`（`RNG`）、`../shared/items.js`（`ITEM_ORDER`、`ITEMS`）、`../shared/constants.js`（`PHASE`、`TURN_PHASE`）、`../shared/minigames/index.js`（`createMinigame` 与纯函数映射 `MINIGAME_PURE`——在 `src/shared/minigames/index.js` 额外导出 `PURE_SIMS = { [id]: { createState, stepState, isFinished, getRanking, getSnapshot } }` 映射表，保持 `MINIGAMES`/`createMinigame` 原样）、`../shared/bot-policy.js`（`chooseBoardBotOps`）、`./party-payload.js`。

常量：
- `PARTY_RULES_HASH_BYTES`：`blake3(utf8('pummel-chain.rules.party.v1'))`（`Uint8Array(32)`），`PARTY_RULES_HASH_HEX` 为其 hex 字符串。
- `DT = 1 / 60`（固定逻辑步长秒数，所有帧步进都用同一个 `DT` 常量，不随墙钟变化）。
- `PARTY_DEFAULTS = Object.freeze({ maxEpochs: 2400, botDelayFrames: 12, turnTimeoutFrames: 360, stakePerPlayer: 50, feeCreate: 10, rewardPerEpoch: 2, k: 24 })`。
- `DRAW_WINNER_SEAT = 255`。

**`sessionId` 绑定与引擎实例隔离铁律**：`createPartyEngine({ sessionId })` 返回的引擎闭包绑定了该条链的 `sessionId`（用于派生小游戏种子与 bot 种子，见 §2.4）。**同一局续链产生新链（新 `sessionId`）时，新链矿工、新链 `ChainClient`、服务端 `ChainBank` 对新链区块与 `settle` 的重放都必须使用 `createPartyEngine({ sessionId: 该链自己的 genesis.sessionId })` 创建的引擎实例**——服务端 `ChainBank` 按会话隔离实例（每次验证批次局部新建引擎对象，因为除 `sessionId` 外引擎无内部可变状态，新建零负担；**绝不把绑定了旧 `sessionId` 的引擎实例拿去执行或重放新链**，否则种子不同导致 `stateRoot` 不匹配）。

工厂与函数：
- `createInitialPartyState({ seed32, sessionIdHex, roster, rules = {} })` → `PartyState`：设 `N = roster.length`，`R = roster.filter(r => !r.isBot).length`，校验整数 `2 <= N <= 8`、`1 <= R <= N`、前 `R` 项全部 `!roster[i].isBot` 且后 `N - R` 项全部 `roster[i].isBot`（人类座位在前、bot 在后），并校验各 `roster[i].id` 为互不相同的非空字符串。内部构造 `GameCore`：先 `new GameCore({ settings: rules.settings || {}, seed: nonzeroU32(seed32) })`（`nonzeroU32` 取 `u32le` 且若为 0 置 1），依次按 `roster` 顺序 `addPlayer({ id: r.id, name: String(r.name || '玩家').slice(0, 24), isBot: !!r.isBot })`，再 `core.startGame({ gameId: 'g' + sessionIdHex })`；`addPlayer` 内部 `seat` 字段自动等于数组下标。`seatMap` 为 `[0, 1, ..., R - 1].concat(new Array(N - R).fill(-1))`。`maxEpochs` 取 `rules.maxEpochs`（默认 `PARTY_DEFAULTS.maxEpochs`，允许测试脚本传较小正整数以加速边界测试；服务端 `ChainBank` 强制校验为 `PARTY_DEFAULTS.maxEpochs`）、`botDelayFrames` 取 `rules.botDelayFrames ?? 12`、`turnTimeoutFrames` 取 `rules.turnTimeoutFrames ?? 360`，连同 `core.state`、`core.rng.s`、`core.mgQueue` 组装 11 字段 `PartyState`。`roster` 元素形状：`{ seat, id, name, isBot, playerId?, chainPubkeyHex? }`（`id` 即 §2.2 规定的 `GameCore` 玩家 `id`：线上真人用 `peerId`，bot 用 `'bot:'+seat`，本地真人用 `'h'+(seat+1)`）。
- `validatePartyState(ps)`：同步校验 11 字段类型与范围（`v === 1`、`seatMap` canonical 与 `core.players.length` 一致、`logicFrame`/`turnFrames` 为非负安全整数、`rngS` 为安全整数、`mgQueue` 为字符串数组、`maxEpochs`/`botDelayFrames`/`turnTimeoutFrames` 为正整数、`core.players` 长度 `2..8` 且 `core.board` 非空等），非法抛 `Error`。`deserializePartyState(bytes)` 解析 UTF-8 JSON 后调 `validatePartyState` 再返回。
- `partyStateRoot(ps)`：§2.4 定义的 32B `blake3` 摘要。
- `createPartyEngine({ sessionId, defaults = {} } = {})`：返回绑定 `sessionId`（16B `Uint8Array`；未传时允许仅在纯编解码/序列化方法上用，调用 `execute` 时若缺 `sessionId` 抛错）的引擎对象，带 `outcomeCommit: true` 与 §5.2 全部方法。另导出默认纯函数 `winnerSeatOfParty(ps, resultCode)`。

### 5.2 引擎对象方法（`PartyEngine` 接口）

`PartyEngine` 实例提供以下方法（`MinerNode`、`ChainClient`、Worker 玩家端、服务端 `ChainBank` 共用同一接口）：

| 方法 | 返回与说明 |
| --- | --- |
| `outcomeCommit` | 属性，恒为 `true` |
| `rulesHash` | 属性，恒为 `PARTY_RULES_HASH_BYTES`（32B `Uint8Array`），供 `MinerNode` 构造器创世 `rulesHash` 绑定校验（`MinerNode` 仅当 `engine.rulesHash instanceof Uint8Array` 时启用该项检查，`defaultEngine` 无此属性不受影响） |
| `execute(basePs, { epoch, k, playerPayloads })` | 执行一个 `k` 帧 epoch（若中途 `finished` 提前停止）。返回 `{ state, stateRoot, finished, resultCode, winner, winnerSeat, results: [], inputErrors, executedFrames, events, mgResults }`。`state` 为新 `PartyState`（绝不修改入参 `basePs`）；`stateRoot` 为 `state` 的 32B 根；`resultCode` 为 `0`（正常分出胜负）、`2`（`maxEpochs` 平局）；`winner` 为 `ps.core.winnerId`（字符串或 `null`）；`winnerSeat` 为座位号 `0..N-1` 或 `255`；`inputErrors` 长度恒等于 `ps.seatMap` 中真人席位数 `R`（= `genesis.players.length`）；`results` 恒为 `[]`（见 §5.4 违规口径）；`events` 为本 epoch `GameCore` 事件数组（由本地执行/重放产出，不跨线传输）；`mgResults` 为本 epoch 内每次 `finishMinigame` 结算的结果数组，每项精确形状为 `{ id, title, icon, ranking, rewards, finished, winnerId }`（`title`/`icon` 取 `MINIGAMES[id]` 的 `name`/`icon`，`ranking`/`rewards`/`finished`/`winnerId` 取 `core.finishMinigame(ranking)` 返回值——与 `local-session.js:169-177` 的 `mgResult` 结构逐字段一致） |
| `stateRoot(ps)` | `partyStateRoot(ps)` |
| `cloneState(ps)` | `structuredClone(ps)` |
| `serializeState(ps)` | `serializePartyState(ps)`（UTF-8 canonical JSON `Uint8Array`） |
| `deserializeState(bytes)` | `deserializePartyState(bytes)`（校验形状后返回对象） |
| `applyFrame(ps, frameInputs, { epoch = 0, frame = 0 } = {})` | 供客户端乐观预测的单帧步进（`frameInputs` 为本帧各 `pid` 已解码输入映射 `{ [pid]: decodedInput }`，或字节映射时由包装层先解码）；内部复用与 `execute` 完全相同的单帧步进函数 `stepPartyFrame`（见 §5.3），返回 `{ applied: true, state: nextPs }` |
| `winnerSeatOf(ps, resultCode)` | 当 `resultCode === 0 && ps.core.phase === 'finished' && ps.core.winnerId !== null` 时返回 `ps.core.players.findIndex(p => p.id === ps.core.winnerId)`（`findIndex` 为负则返回 `255`），其余一律返回 `255` |

`defaultEngine`（`consensus-config.js:31`）保持只有 `execute`（不加 `outcomeCommit`），`MinerNode` 与 `ChainClient` 对所有可选方法做回退（§6.2），确保仓库现有自定义测试引擎与 Duel 行为完全不变。

### 5.3 `execute` 与单帧步进（`stepPartyFrame`）精确语义

`execute` 主流程：

1. 校验 `k` 为正整数；`ps = cloneState(basePs)`（`cloneJson`/`structuredClone` 深拷贝入参）；`R = ps.seatMap` 中非 `-1` 项个数（由 `validatePartyState` 与创世绑定保证恒等于 `genesis.players.length`）。对 `pid = 0..R-1` 循环时读取 `const raw = (Array.isArray(playerPayloads) || ArrayBuffer.isView(playerPayloads)) ? playerPayloads[pid] : null`，若 `raw` 是 `Uint8Array` 则用之，否则视为 `new Uint8Array(0)`（空槽输入）；`inputErrors` 初始化为 `new Array(R).fill(null)`。
2. 按 §4.2 在循环前判定 `mgMode` 并对 `pid = 0..R-1` 一次性解码全部槽位：
   - 棋盘模式：`decodedOps[pid] = decoded ? decoded.ops : []`；`inputErrors[pid]` 在畸形非空（`decodePartyBoardPayload` 返回 `null`）时设为 `'malformed_board_payload'`，否则 `null`。
   - 小游戏模式：`decodedMasks[pid] = decoded ? decoded.masks : new Array(k).fill(0)`；`inputErrors[pid]` 在 `decodePartyMgPayload` 返回 `null` 时设为 `'malformed_mg_payload'`，否则 `null`。
3. `executedFrames = 0`、`events = []`、`mgResults = []`，进入 `for (let f = 0; f < k; f += 1)` 帧循环（`mgResults` 由 `stepPartyFrame` 在 `finishMinigame` 返回处按 §5.2 结构组装并 push）：
   - **每帧开头**：若 `ps.core.phase !== 'playing'`（已经 `finished`）→ `break`。
   - 调用 `stepPartyFrame(ps, { f, k, mgMode, decodedOps, decodedMasks, sessionId: this.sessionId })`（该函数原地修改传入的 `ps` 并返回本帧 `events` 切片或直接操作注入的 `core` 收集事件）。
   - `f += 1` 处（每帧末尾，无论本帧是否 break 前执行完毕）统一：先算 `executedFrames += 1; ps.logicFrame += 1;`，再更新 `turnFrames`（规则见下）；若本帧后 `ps.core.phase === 'finished'` → `break`。
4. **终局与平局判定**：
   - 若 `ps.core.phase === PHASE.FINISHED` 且 `ps.core.winnerId !== null`：`finished = true, resultCode = END_RESULT.NORMAL (0)`，`winnerSeat = engine.winnerSeatOf(ps, 0)`，`winner = ps.core.winnerId`。
   - 否则若 `epoch + 1 >= ps.maxEpochs`（本 epoch 是允许的最大编号 `maxEpochs - 1` 仍未分胜负）：把 `ps.core.phase = PHASE.FINISHED`、`ps.core.turn.phase = TURN_PHASE.IDLE`、`ps.core.winnerId = null`、`ps.mgSim = null`（本局逻辑时间耗尽，判平局），`finished = true, resultCode = END_RESULT.DRAW (2)`，`winnerSeat = 255`，`winner = null`。
   - 否则 `finished = false, resultCode = END_RESULT.NORMAL (0)`（`MinerNode` 只在 `exec.finished` 为 true 时进入 `EndSettlement` 并用此 `resultCode` 发起 EndBlock，见 `consensus.js:1055-1058`，因此非终局 epoch 的 `resultCode` 不会触发结算）。

`stepPartyFrame` 内部顺序（严格固定，所有矿工执行相同顺序）：

- **第 1 步：惰性小游戏初始化**。
  - 当前是否小游戏以 `ps.core.phase === 'playing' && ps.core.turn.phase === 'minigame'` 判定（用**当前帧实时状态**，不是 epoch 起始快照——这样 epoch 中途 `roll` 触发的 `minigameStart` 会在下一帧正确进入小游戏步进，只是输入仍按 §4.2 的 `mgMode` 解码结果取：若本 epoch 起始是棋盘模式，则中途新开始的小游戏 `masks` 无解码数据，人类 mask 全按 `0`，bot 正常行动！）。
  - 若处于小游戏且 `ps.mgSim === null`：由 `ps.core.minigame.id` 查 `PURE_SIMS`（找不到该 id 抛错——属于确定性的非法状态，触发正常 `execution_error` 分支），构造 `simPlayers = ps.core.players.map(p => ({ id: p.id, isBot: p.isBot }))`（此处 `isBot` 快照已包含本 epoch 第 0 帧之前的 `SELF_HOST` 与历史托管状态；若第 0 帧棋盘后段才触发小游戏则下一帧快照反映最新 `isBot`），`seed = mgSeed(sessionId, ps.core.minigame.index)`，`ps.mgSim = { id: ps.core.minigame.id, state: pure.createState({ players: simPlayers, seed }) }`。

- **第 2 步：分支步进（棋盘 vs 小游戏）**。
  - **分支 A：当前 `ps.core.turn.phase === 'minigame'`（且 `ps.core.phase === 'playing'`）**：
    - 若 `ps.mgSim` 非空，构造本帧 `inputs` 普通对象：遍历 `pid = 0..R-1`，`seat = ps.seatMap.indexOf(pid)`（`seat` 即 `pid`，用 `indexOf` 显式校验映射），若 `seat >= 0 && seat < N && !ps.core.players[seat].isBot`：计算本帧 `mask`——仅当 `mgMode` 为 `true`（epoch 起始是小游戏模式）时取 `decodedMasks[pid][f]`（`f < k` 必有定义），否则取 `0`；设 `inputs[ps.core.players[seat].id] = partyMaskToInput(mask)`。bot 座位**不写入** `inputs` 对应键（模拟器内部 `if (p.isBot)` 分支只看 `p.isBot` 与自身 `rng` 行动）。
    - 调 `pure.stepState(ps.mgSim.state, DT, inputs)`。
    - 若 `pure.isFinished(ps.mgSim.state)`：取 `ranking = pure.getRanking(ps.mgSim.state)`，`const finishedMgId = ps.core.minigame.id;`（必须在 `finishMinigame` 清空前保存 id），用 §3.2 注入取回法调 `core.finishMinigame(ranking)` 拿到返回值 `ret`，更新 `ps.core`、`ps.rngS`、`ps.mgQueue`（并把 `core.drainEvents()` 加入本帧返回事件），并向 `mgResults` push `{ id: finishedMgId, title: meta ? meta.name : finishedMgId, icon: meta ? meta.icon : '🎮', ranking, rewards: ret ? ret.rewards : [], finished: !!(ret && ret.finished), winnerId: ret ? ret.winnerId : null }`（`meta` 从 `MINIGAMES[finishedMgId]` 读取），随后 `ps.mgSim = null`。
  - **分支 B：棋盘相位（`ps.core.phase === 'playing' && ps.core.turn.phase !== 'minigame'`）**，顺序固定为 a → b → c：
    - **a) `SELF_HOST` 处理（每帧第 0 步、仅 `f === 0` 执行一次）**：遍历 `pid = 0..R-1` 升序，若本 epoch 为棋盘模式且 `decodedOps[pid]` 含任一 `op === SELF_HOST (4)`：取本人座位 `seat = ps.seatMap[pid]`（合法注入映射下即该 `pid` 绑定座位），令 `ps.core.players[seat].isBot = true`（幂等）。**只改 `core.players[seat].isBot`，不改 `seatMap`、不改账本 `seatPubkeys`、只动本 `pid` 自己的座位**——协议上其他玩家的 payload 在 `playerPayloads[otherPid]`，本 `pid` 的 payload 永远接触不到其他座位。
    - **b) 棋盘人类意图（仅 `f === 0` 执行一次）**：取当前行动座位 `curSeat = ps.core.currentSeat`。若 `0 <= curSeat < N` 且 `curPlayer = ps.core.players[curSeat]` 满足 `!curPlayer.isBot` 且 `ps.seatMap[curSeat] !== -1`：设 `ownerPid = ps.seatMap[curSeat]`，取 `ops = mgMode ? [] : decodedOps[ownerPid]`，调候选执行器 `runCandidates(curPlayer.id, curSeat, ops)`。
    - **c) bot 与超时托管推进（每帧都执行，`f >= 0`）**：重新读取最新 `curSeat = ps.core.currentSeat` 与 `curPlayer`（因 b 可能已行动改变相位/座位）：
      - 若 `curPlayer && curPlayer.isBot`（含原生 bot 与 `SELF_HOST`/超时托管后的座位）：当 `ps.turnFrames >= ps.botDelayFrames` 时，用 `botRng = new RNG(botSeed(sessionId, ps.logicFrame, curSeat))` 调 `chooseBoardBotOps(ps.core, botRng)` 得到 bot 候选 ops，调 `runCandidates(curPlayer.id, curSeat, botOps)`；若 bot 候选执行完 `turn.phase` 仍为 `'shop'`（例如极端边界），追加一次兜底 `core.shopBuy(curPlayer.id, null)`（捕 `GameError`）。bot 候选全用同一个 `botRng` 顺序消费随机数，跨矿工完全一致。
      - 否则若 `curPlayer`（真人控制中，`isBot === false`）且 `ps.turnFrames >= ps.turnTimeoutFrames`：执行**超时自动代打**——用与 bot 分支相同的 `botRng = new RNG(botSeed(sessionId, ps.logicFrame, curSeat))` 调 `chooseBoardBotOps(ps.core, botRng)` 得到候选 ops 并调 `runCandidates(curPlayer.id, curSeat, botOps)`，若执行后 `turn.phase` 仍为 `'shop'` 则追加兜底 `core.shopBuy(curPlayer.id, null)`（捕 `GameError`）。超时托管**不修改** `core.players[curSeat].isBot`（该座位仍是真人出资/真人座位，真人回来后下一回合或回合未易手且 `turnFrames` 重置即可正常手动操作，同时离线/挂机座位最多在 `turnTimeoutFrames`（默认 6s 逻辑）后被自动推进回合，绝不会卡死整局链）。

**`runCandidates(playerId, fixedStartSeat, ops)` 候选执行器精确规则**：

- 最多遍历 `ops` 前 4 项，逐项放在 `try { ... } catch (err) { ... }` 中执行：`catch` 里仅当 `err instanceof GameError`（`GameError` 从 `../shared/game-core.js` 同一 ES 模块实例 import，同一 Worker/Node realm 内类引用唯一）时 `continue` 尝试下一候选，其余任何异常原样 `throw`（不吞非规则异常，交由共识 `execution_error` 捕获路径处理）。
- 每次尝试下一个候选**之前**，重新检查：若 `ps.core.phase !== 'playing'` 或 `ps.core.currentSeat !== fixedStartSeat` → **立即 `break`**（回合已推进或已易手，绝不把后续意图误用到下一座位/下一轮！）。
- 单个候选执行（成功后继续遍历后续候选，以便支持 `[USE_ITEM, ROLL]` 连招——`useItem` 成功后仍在 `'roll'` 相位则下一候选 `ROLL` 能继续掷骰；若一个候选抛 `GameError` 则跳过它继续下一个）：
  - `op === PASS (0)`：本候选视为显式空操作，执行成功并**停止**遍历（`return`），不再执行后面的自动候选——玩家显式 PASS 即本回合放弃操作（注意棋盘 `PASS` 不会推进回合，只是本 epoch 不动作，后续帧由超时机制兜底防永久挂机）。`PASS` 不产生 `GameCore` 调用。
  - `op === ROLL (1)`：调 `core.rollDice(playerId)`，成功返回后继续循环（下一候选前相位/座位检查通常会终止循环，若触发 `extraRoll` 仍在同座位 `'roll'` 相位则允许玩家后续候选如再买/再 roll 或超时推进——行为由 `GameCore` 规则决定）。
  - `op === USE_ITEM (2)`：`itemId = ITEM_ORDER[argA]`（解码已保证存在）；查 `ITEMS[itemId].target === 'other'`：若要求他人目标且 `(argB < 0 || argB >= N)` 则跳过该候选（`continue`）；若 `targetId = ps.core.players[argB].id === playerId`（目标是本人）也跳过（`continue`，避免无意义异常）；调 `core.useItem(playerId, itemId, targetId)`（`target === 'other'` 时 `targetId` 为上述字符串，否则 `undefined`）。
  - `op === SHOP_BUY (3)`：`argA === 255` 时调 `core.shopBuy(playerId, null)`，否则调 `core.shopBuy(playerId, ITEM_ORDER[argA])`。
  - `op === SELF_HOST (4)`：已在第 2a 步处理，此处 `continue`。

**`turnFrames` 更新规则（帧末执行一次）**：

- 在帧首（第 2 步之前）记录四元组 `beforeKey = [core.currentSeat, core.round, core.turn.phase, core.minigameIndex]`（以及 `core.players` 的 `isBot` 是否因 SELF_HOST 改变由回合四元组覆盖不到的情况：`SELF_HOST` 把当前座位转为 bot 时若四元组未变，`turnFrames` 保留原值会导致 bot 立刻在下一帧行动——这正符合“托管后 bot 接管”的直觉，允许；若希望重新计延迟则在第 2a 步执行了 `SELF_HOST` 时直接把 `ps.turnFrames = 0`，本规范采用后者：**第 2a 步只要有任何座位因本帧 `SELF_HOST` 从 `false` 变为 `true`，就把 `turnFrames` 置 0**）。
- 帧末比较 `afterKey = [core.currentSeat, core.round, core.turn.phase, core.minigameIndex]`：若与帧首四元组任一不同，则 `ps.turnFrames = 0`；否则 `ps.turnFrames += 1`。

**`PartyEngine.execute` 返回前状态整理**：确保 `ps.mgSim` 与 `ps.core.turn.phase` 一致——若 `ps.core.turn.phase !== 'minigame'` 强制 `ps.mgSim = null`（防御性，正常流程 `finishMinigame` 已清空）；非 `finished` 状态下 `ps.mgSim` 在非小游戏相位恒为 `null`。

### 5.4 链上违规上报口径（避免误罚正常策略尝试）

- `PartyEngine.execute` 的 `results` 恒为 `[]`，因此 `_collectExecutionViolations` 不会基于 `r.applied === 'invalid'` 记 `invalid_input`（原逻辑见 `consensus.js:459-465`）。
- 理由：棋盘候选 `ops` 是按顺序尝试的意图列表，游戏规则拒绝（如金币不足、道具已用过、背包已满、非自己回合）是正常游戏过程，不应被记为作弊违规。
- 只通过 `inputErrors[pid]` 报告**非 0 长度且字节格式畸形**的 payload（`malformed_payload` 违规），缺失 reveal 由共识层既有 `missing_reveal` 流程处理。连续违规 streak/审计沿用 `MinerNode` 现有 `_noteViolation` 机制（`playerId` 为 `pid`，范围泛化见 §6.1）。

### 5.5 客户端乐观预测用法

- 链上权威确认状态由 `ChainClient`（泛化后见 §9.1）维护：`confirmedState` 只按已验签区块头与 `playerPayloads` 通过 `engine.execute` 推进并比对 `stateRoot`。
- 预测显示状态由 `ChainPartySession` 在 Worker 侧维护（基于 `ChainClient` 的 `confirmedState`/`blocks` 做乐观 overlay）：把尚未确认的本地意图与小游戏输入按帧序列在克隆状态上通过 `engine.applyFrame` 顺序回放生成渲染快照 `renderState`，`ui/party.js` 的 `app.session.state` 直接暴露 `renderState.core`（结构就是 `GameCore.state`，棋盘绘制、玩家列表、道具栏、小游戏视图完全复用现有渲染器）。
- 每当新区块确认，`ChainClient` 重算确认状态，`ChainPartySession` 丢弃已被确认的本地输入、用剩余未确认输入重新在最新 `confirmedState` 上重放 overlay（确定性 rebase），并同时触发 `'update'` 事件刷新 UI；权威确认事件优先驱动 SFX（`sfx` 事件只从**确认区块**本地重放产出的 `events` 发出，乐观预测不发胜负/扣钱类不可逆 SFX，只发轻量按键音，防止确认回滚造成错误音效）。

---

## 6. BFT 共识层 N 玩家泛化与 99B `EndBlock` 规范

泛化原则：`MinerNode` 的 `playerCount` 为 `genesis.players.length`（整数 `1..8`）；当 `playerCount === 2` 且 `engine === defaultEngine`（或任何未开启 `outcomeCommit` 的引擎）时，所有消息字节、Merkle 根、状态根、FSM 相位切换、投票/提议/同步/EndBlock 编码与旧版**逐字节一致**（用现有全部 `tests/chain-*.test.mjs` 与两个固定 Duel digest 门禁直接证明）。

### 6.1 共识文件写死 `2` 玩家点完整改造清单

已在源码逐行核实的全部位置如下；实现 M1 时除下列点外再跑一次静态扫描（`pid < 2`、`[0, 1]`、`[null, null]`、`[false, false]`、`[0, 0]`、`[false, false]`、`playerId > 1`、`r.player === 0 || r.player === 1`）确保零遗漏。

**`src/chain/consensus.js`**：
- 第 131 行：`if (this.playerPubKeys.length !== 2)` 改为：整数 `playerCount` 检查——`if (!Number.isInteger(this.playerPubKeys.length) || this.playerPubKeys.length < 1 || this.playerPubKeys.length > 8) throw new Error('genesis must declare 1..8 players');` 并设 `this.playerCount = this.playerPubKeys.length`。同时检查 `this.playerPubKeys` 两两不同（`new Set(hex)` 大小等于 `playerCount`，不同真人公钥不可重复）。
- 第 136–138 行（创世初始状态反序列化与根校验）与第 666–667、799 行（执行前 `cloneDuelState(this.coreState)`）：
  - 在 `MinerNode` 增加私有辅助方法：
    - `_cloneCoreState(s)`：`this.engine.cloneState ? this.engine.cloneState(s) : cloneDuelState(s)`
    - `_deserializeCoreState(bytes)`：`this.engine.deserializeState ? this.engine.deserializeState(bytes) : deserializeCoreState(bytes)`
    - `_stateRootOf(s)`：`this.engine.stateRoot ? this.engine.stateRoot(s) : duelStateRoot(s)`
  - 第 136 行改为 `this.coreState = this._deserializeCoreState(genesis.initialState)`，第 137 行改为 `const initRoot = this._stateRootOf(this.coreState)`；第 666、799 行与 `consensus-sync.js:292` 的 `cloneDuelState(...)` 全部改为 `this._cloneCoreState(...)`。
  - 注意第 136 行 `this.engine` 已在第 87 行赋值，顺序安全。
- 第 148 行 `this.playerStreaks = [0, 0]` → `new Array(this.playerCount).fill(0)`；第 149 行 `this.lastViolationEpoch = [-Infinity, -Infinity]` → `new Array(this.playerCount).fill(-Infinity)`（全文仅此一处初始化 `lastViolationEpoch`，无其他重置点）。
- 第 388–393 行 `_noteViolation(playerId, kind, ...)`：第 389 行 `if (playerId !== 0 && playerId !== 1) return;` 改为 `if (!Number.isInteger(playerId) || playerId < 0 || playerId >= this.playerCount) return;`（否则 `pid >= 2` 玩家的违规会被静默丢弃，`playerStreaks` 也永远不增长）。
- 第 191–220 行 `_resetEpochState()` 内所有定长 2 数组改为长度 `this.playerCount`：
  - `this.commits`、`this.directReveals`、`this.reveals`、`this._unverifiedReveals`、`this.effectiveCommits`、`this.effectivePayloads`、`this.earlyCommits`、`this.earlyReveals` → `new Array(this.playerCount).fill(null)`；
  - `this.revealProcessed`、`this._localMissingReveal` → `new Array(this.playerCount).fill(false)`；
  - `this.effectiveNonces` → `new Array(this.playerCount).fill(null).map(() => EMPTY_NONCE.slice())`（每项独立 16B 数组或共享只读 `EMPTY_NONCE`——原代码共享 `EMPTY_NONCE` 常量引用，直接 `Array(this.playerCount).fill(EMPTY_NONCE)` 保持与原行为一致）；
  - `this._nextCommits` / `this._nextReveals` 是 `Map`（`consensus.js:180-181` 附近初始化），缓冲值数组在写入处分配，见 `consensus-gossip.js` 条目。
- 第 230–235 行 `_localInputsIncomplete()`：
  - 非 `commitReveal` 分支：改为 `for (let pid = 0; pid < this.playerCount; pid += 1) if (!this.directReveals[pid]) return true; return false;`（当 `playerCount===2` 与 `!this.directReveals[0] || !this.directReveals[1]` 完全等价）。
  - `commitReveal` 分支同理遍历 `0..playerCount-1` 检查 `!this.commits[pid] || !this.revealProcessed[pid]`。
- 第 411–419 行 `_reconcileLocalMissingReveals`：`this._localMissingReveal = new Array(this.playerCount).fill(false)`，循环 `for (let pid = 0; pid < this.playerCount; pid += 1)`。
- 第 432、455、532、609、619–621、630、638 行附近所有 `pid < 2` 与 `[0, 1].map(...)` 循环/映射全部改为 `this.playerCount`（含 `effectiveCommits` 缺 commit 时的 `computeCommitHash(this.sessionId, this.epoch, pid, EMPTY_PAYLOAD, EMPTY_NONCE)` 与 `emptyCommit(pid)` 路径——`computeCommitHash` 的 `playerId` 参数按 `u8` 编码，`0..7` 完全兼容）。
- 第 443–448 行 `_localRevealSkips()`：改为 `return Array.from({ length: this.playerCount }, (_, pid) => Boolean(this._localMissingReveal[pid] || this._unverifiedReveals[pid]));`。
- 第 450–466 行 `_collectExecutionViolations`：
  - `inputErrors` 循环改 `pid < this.playerCount`；
  - `exec.results` 循环内 `(r.player === 0 || r.player === 1)` 改为 `(Number.isInteger(r.player) && r.player >= 0 && r.player < this.playerCount)`。
- 第 676、805 行 `skipMalformedPlayers`：改为 `this.effectivePayloads.map((p) => !p || p.length === 0)`（长度 `this.playerCount`）。
- 第 130 行 `this.playerPubKeys` 校验后同时确认 `genesis.players` 中每个 `feeRecord` 存在且 `feeRecord.amount` 为非负整数/bigint（原代码第 133 行直接 `BigInt(p.feeRecord.amount)`，保留该求和逻辑：`this.totalFee = sum(BigInt(feeRecord.amount))` 不变）。并加引擎 `rulesHash` 绑定校验：若 `this.engine.rulesHash instanceof Uint8Array`（`PartyEngine` 实例属性 `rulesHash` 即 §5.2 表中的 32B `PARTY_RULES_HASH_BYTES`），则要求 `bytesEqual(genesis.rulesHash, this.engine.rulesHash)`，不等直接 `throw new Error('genesis rulesHash mismatch with engine')`（防拿错引擎节点误加入另一条链）。

**`src/chain/consensus-gossip.js`**：
- 第 40 行 `_onCommit`：`if (tx.playerId > 1)` 改为 `if (tx.playerId < 0 || tx.playerId >= this.playerCount)`（`decodeTxCommit` 读出的 `playerId` 为 u8 非负整数，条件即 `tx.playerId >= this.playerCount`）。
- 第 44 行 `_nextCommits` 缓冲：`[null, null]` 改为 `new Array(this.playerCount).fill(null)`。
- 第 52 行 `earlyCommits`：`_resetEpochState` 已按 `playerCount` 分配。
- 第 121 行 `_onReveal`：`if (tx.playerId > 1 || tx.payload.length > MAX_PAYLOAD_BYTES)` 改为 `if (tx.playerId >= this.playerCount || tx.payload.length > MAX_PAYLOAD_BYTES)`。
- 第 125 行 `_nextReveals` 缓冲：`[null, null]` 改为 `new Array(this.playerCount).fill(null)`。
- 矿工间环形 gossip 转发 `_relayPlayerTx`（`:77-90`）基于 `minerIds` 与 `nextId` 转发原始 `TX_COMMIT`/`TX_REVEAL` 字节，与玩家数无关，**原样保留**。因此玩家 TX 只要送达到任意 1 个矿工，矿工之间就会在窗口内沿确定性环互传并用 3 次有界重传修复丢包；客户端同时直发全部 4 个矿工所在端点进一步提高首轮到达率（见 §8.6）。

**`src/chain/consensus-sync.js`**：
- 第 11、292 行 `cloneDuelState(this.coreState)` → `this._cloneCoreState(this.coreState)`。
- 第 274 行：`rec.payloads.length !== 2 || !Array.isArray(rec.commits) || rec.commits.length !== 2` 改为 `rec.payloads.length !== this.playerCount || !Array.isArray(rec.commits) || rec.commits.length !== this.playerCount`（同时检查 `Array.isArray(rec.payloads)` 保留）。
- 第 309–316 行 `skipPlayers` 与 `skipMalformedPlayers`：`[false, false]`、`for (pid < 2)`、`[payloads[0].length === 0, payloads[1].length === 0]` 全部改为长度 `this.playerCount` 的数组与 `pid < this.playerCount` 循环、`payloads.map(p => p.length === 0)`。
- 第 325–329 行 `exec.finished` 分支：`this.coreState = exec.state`（第 322 行）已在 `_startEndBlock`（第 329 行）之前执行，`this.finalResult` 已含 `resultCode` 与 `winner`——99B `winnerSeat` 从 `this.coreState` 经引擎 `winnerSeatOf` 提取（§6.4），SYNC 与实时路径完全一致。

### 6.2 `MinerRuntime` 与测试兼容

- `MinerRuntime`（`src/chain/miner-runtime.js`）已通过 `nodeOptions` 的 `extraNodeOptions` 把 `engine` 透传给 `new MinerNode`（`:128-145`），无需改动构造函数签名；只需确认传入的 `nodeOptions.engine` 不被 `...extraNodeOptions` 丢弃（不在剔除字段列表里，自然透传）。`MinerRuntime` 的 `verify` 参数（`:55` 默认 `pureVerifyBytes`）由调用方传入带缓存的 `makeCachedVerify(pureVerifyBytes)`（§6.5），同时供矿工 `verify` 与节点内所有验签使用。
- 测试中存在大量自定义 `engine: { execute }` 或仅传默认引擎的用例：所有新引擎方法（`cloneState`/`deserializeState`/`stateRoot`/`applyFrame`/`winnerSeatOf`）在 `MinerNode`/`ChainClient` 中均通过可选链回退到原 `core.js` Duel 函数，`outcomeCommit` 仅在 `engine.outcomeCommit === true` 时启用。因此旧测试零修改通过。

### 6.3 Merkle 根与 `protocol.js` 泛化

`src/chain/protocol.js`：
- 第 289 行 `computeCommitRoot(sessionId, epoch, commitsByPlayer, playerCount = null)`：
  - 新增第 4 个可选参数；当 `playerCount == null` 时默认取 `Array.isArray(commitsByPlayer) && commitsByPlayer.length ? commitsByPlayer.length : 2`（旧调用方传长度 2 数组结果完全不变；未传数组时回退 2）。
  - 校验 `playerCount` 为整数 `1..8`；生成 `nodes` 长度为 `playerCount`：`nodes[pid] = commitsByPlayer[pid] || computeCommitHash(sessionId, epoch, pid, EMPTY_PAYLOAD, EMPTY_NONCE)`；调用 `merkleRootFromNodes(nodes)`（`src/chain/state.js:31`：`R=0` 返回 32 零字节、`R=1` 原样返回唯一叶、奇数节点提升、相邻成对哈希——`R=1` 与奇数 `R` 均天然有确定定义）。
- 第 295 行 `computeRevealRoot(effectivePayloads, playerCount = null)`：
  - 同理默认 `playerCount = Array.isArray(effectivePayloads) && effectivePayloads.length ? effectivePayloads.length : 2`，校验 `1..8`；`nodes` 长度 `playerCount`：`blake3((effectivePayloads && effectivePayloads[pid]) || EMPTY_PAYLOAD)`，调 `merkleRootFromNodes(nodes)`。
- `ChainClient`（§9.1）与 `MinerNode`（已用 `this.effectivePayloads` 等长度 `R` 数组）调用这两函数时传完整长度 `R` 的数组即可自动得到 `R` 叶根；为防止调用方误传稀疏数组长度错误，`MinerNode`/`ChainClient` 显式把 `playerCount` 作为参数传入（`computeCommitRoot(sid, epoch, commits, this.playerCount)`、`computeRevealRoot(payloads, this.playerCount)`）。
- `SessionFeeRecord`（`protocol.js:390-426`）109B 二进制格式、preimage 结构（`str('pummel-chain.session-fee.v1') + sessionId(16) + playerId(u8) + kind(u8) + amount(u64) + nonce(u32)`）、`signFeeRecord`/`decodeFeeRecord`/`verifyFeeRecord` **完全不改**。`verifyFeeRecord(record, sessionId, playerId, verifyFn)` 的 `playerId` 传 `pid`（`0..R-1`）。注意 `ledger.js:427` 用 `buildFeePreimage` 拼 preimage 验证——见 §10.4 泛化时统一改用 `encodeFeeRecordPreimage`（确认 `ledger.js` 顶部 import 别名一致性，以同一 canonical preimage 编码函数验签）。

### 6.4 `EndBlock` `outcomeCommit`（99B 签名前像）完整规范

**设计目标**：在保持 `defaultEngine`（Duel）EndBlock 逐字节不变的前提下，让 `PartyEngine` 矿工签名的 `EndBlock` 在密码学签名覆盖范围内携带 `winnerSeat`（胜真人/机器人座位号），账本与 EVM 只信该签名内字段。

1. **格式常量与编码（`src/chain/protocol.js`）**：
   - 原常量：`END_BLOCK_BASE_SIZE = 96`（95B preimage + 1B `minerSigCount`），`END_BLOCK_SIG_SIZE = 65`（1B `minerId` + 64B `sig`）。新增导出 `END_BLOCK_PARTY_PREIMAGE_SIZE = 99`、`END_BLOCK_PARTY_BASE_SIZE = 100`、`WINNER_SEAT_NONE = 255`。
   - `encodeEndBlockPreimage(f)`：
     - 先按原顺序写 `version(u8) | MSG.END_BLOCK(0x07)(u8) | sessionId(16) | lastEpoch(u32) | lastBlockHash(32) | rewardsRoot(32) | totalFee(u64) | result(u8)`（共 95 字节）。
     - 当 `f.outcomeCommit === true` 时继续写：`winnerSeat(u8)` + `reserved(3 字节，全 0x00)`，总长 **99 字节**。若 `f.winnerSeat` 非整数 `0..255` 抛 `RangeError`。
     - `f.outcomeCommit !== true` 时直接返回 95 字节（与旧版逐字节相同）。
   - `encodeEndBlock(f)`：`const pre = encodeEndBlockPreimage(f);` 直接 `w.bytes(pre).u8(sigs.length)` 写签名后，长度断言改为 `out.length !== pre.length + 1 + sigs.length * END_BLOCK_SIG_SIZE`（原硬编码 `END_BLOCK_BASE_SIZE` 改为动态 `pre.length + 1`）。`sigs.length` 范围 `0..255` 校验不变。
   - `decodeEndBlock(bytes)` 长度自动无歧义识别（关键数学依据：`96 mod 65 = 31`，`100 mod 65 = 35`，二者模 65 不同余，合法编码长度集合永不碰撞）：
     - 先要求 `bytes.length >= 96` 且 `bytes[1] === MSG.END_BLOCK`；读第 95 字节（index 95）作为 `minerSigCount`（对 99B 格式 index 95 是 `winnerSeat`、index 99 才是 `minerSigCount`，因此**先按总长模 65 判定格式，再按格式对应偏移读 `minerSigCount`**，顺序不能反！）：
       - 若 `bytes.length % 65 === 31`（即 `bytes.length = 96 + count*65`）：按 legacy 格式解析（`base = 96`，preimage `slice(0, 95)`，`minerSigCount = r.u8()` 紧跟在 95B 后）；返回字段含 `outcomeCommit: false, winnerSeat: 255`。
       - 否则若 `bytes.length % 65 === 35`（即 `bytes.length = 100 + count*65`）：按 party 格式解析（`base = 100`，`winnerSeat = bytes[95]`，校验 `bytes[96] === 0 && bytes[97] === 0 && bytes[98] === 0`（reserved 非零直接 `RangeError` 拒收，防非规范编码产生同语义不同哈希的 EndBlock），读 `index 99` 的 `minerSigCount`；preimage 为 `bytes.slice(0, 99)`）；返回字段含 `outcomeCommit: true, winnerSeat`。
       - 其余任何长度直接抛 `RangeError('EndBlock length mismatch')`。
     - 两种分支随后都验证 `bytes.length === base + minerSigCount * END_BLOCK_SIG_SIZE`、`r.expectEnd('EndBlock')`，并解析 `minerSigs`。
     - **解码层域一致性校验**：当 `outcomeCommit === true` 时：
       - `result === 0`：要求 `winnerSeat` 整数 `0..7`，否则抛 `RangeError('invalid winnerSeat for NORMAL EndBlock')`；
       - `result === 1` 或 `result === 2`：要求 `winnerSeat === 255`，否则抛 `RangeError('winnerSeat must be 255 for non-normal EndBlock')`；
       - `result > 2`：抛 `RangeError`（此拒绝**仅加在 `outcomeCommit === true` 的 party 分支**；legacy `outcomeCommit: false` 分支保持原解码行为完全不变，`result > 2` 仍由 `settleSession` 等上层校验拒绝，零旧回归风险）。
2. **矿工构造与合并（`src/chain/consensus-finality.js` 与相关 finality 逻辑）**：
   - **格式准入守卫（防两种 EndBlock 格式混在一个会话里互签）**：在 `_onEndBlock` 解码成功后的入口处加 `if ((block.outcomeCommit === true) !== (this.engine.outcomeCommit === true)) { this.dropped.invalid += 1; return; }`——`PartyEngine` 节点绝不合并或转发 95B `outcomeCommit:false` 的 EndBlock，`defaultEngine`（Duel）节点绝不合并或转发 99B `outcomeCommit:true` 的 EndBlock（结合创世 `rulesHash` 绑定与银行 `OUTCOME_COMMIT_REQUIRED` 校验，保证 Party 链最终只产出 99B 证书、Duel 链只产出 95B 证书）。
   - `_startEndBlock(result)`（`:23-42`）：
     - `const outcomeCommit = this.engine.outcomeCommit === true;`
     - `const fields = { version, sessionId, lastEpoch, lastBlockHash, rewardsRoot, totalFee: this.totalFee, result: result & 0xff };`
     - 仅当 `outcomeCommit` 时追加：`fields.outcomeCommit = true; const ws = (result === 0 && this.engine.winnerSeatOf) ? this.engine.winnerSeatOf(this.coreState, result) : 255; if (result === 0 && (ws < 0 || ws > 7)) throw new Error('missing winner seat at finality'); fields.winnerSeat = ws & 0xff;`——`result === 0` 但无法得出合法座位 `0..7` 时直接抛错拒绝签名（绝不静默把 `result` 改成 DRAW 伪造平局证书；正常 `finished=true` 且 `resultCode===0` 必有非空 `winnerId` 对应座位，`resultCode===2` 走 `result=2` 分支自然得 `ws=255`）。非 `outcomeCommit` 时 `fields` 完全不设置 `outcomeCommit`/`winnerSeat` 属性（连 `undefined` 值键也不写入，保证 `Object.keys(fields)` 与旧版一致）。
     - `this.endBlockBase = fields` 同样带这两个字段（仅 party 模式）。
   - **统一纯函数 `sameEndBlockFields(a, b)`（在 `src/chain/protocol.js` 新增导出，纯数据比较，无外部依赖）**：
     ```js
     export function sameEndBlockFields(a, b) {
       if (!a || !b) return false;
       if (a.lastEpoch !== b.lastEpoch || a.totalFee !== b.totalFee || a.result !== b.result) return false;
       if (!bytesEqual(a.lastBlockHash, b.lastBlockHash) || !bytesEqual(a.rewardsRoot, b.rewardsRoot)) return false;
       const ocA = a.outcomeCommit === true, ocB = b.outcomeCommit === true;
       if (ocA !== ocB) return false;
       return !ocA || a.winnerSeat === b.winnerSeat;
     }
     ```
     所有 EndBlock 字段比较点统一改用它，杜绝不同 `winnerSeat` 的签名被合并进同一 partial EndBlock。已核实需要替换的具体位置：
     - `consensus-finality.js:60-64` `sameFields`：改为 `const sameFields = sameEndBlockFields(block, final);`。
     - `consensus-finality.js:120-123`（`endBlockBase` 为空时由收到的 `block` 构造 base）：构造对象末尾加展开 `...(block.outcomeCommit === true ? { outcomeCommit: true, winnerSeat: block.winnerSeat } : {})`。
     - `consensus-finality.js:127-128`（`endBlockBase` 非空时的不匹配判断）：整个条件改为 `if (!sameEndBlockFields(block, base)) { ...记 cheat 'endblock_fields_mismatch' 并拒绝... }`。
     - `consensus-finality.js:142` `encodeEndBlockPreimage(this.endBlockBase)`：由于 `endBlockBase` 已含 `outcomeCommit/winnerSeat`，自动生成 99B preimage，与 `:52` 已验证签名的 `block.preimage` 逐字节一致（编码在规范化字段上是双射）。
     - `consensus-sync.js`：`grep` 已确认 `endBlock` 相关位置为 `:150-153`（本地编码 `encodeEndBlock({ ...this.endBlockBase, minerSigs })` 自动携带字段）、`:192`（SYNC 响应末页 `endBlock` hex 输出）、`:244`（收到末页 `data.endBlock` hex 后解码交给本节点处理——走的是 `_onEndBlock` 统一入口，自动受上面 `sameEndBlockFields` 保护）、`:342-346`（SYNC 追平后本地 `endBlockBase` 与新区块链 tip 的 `lastEpoch`/`lastBlockHash` 一致性检查——保留该 tip 检查即可，SYNC 末页携带的 EndBlock 本身仍经 `_onEndBlock` 的完整字段与签名验证，无需另写一套比较）。`consensus-finality.js:151-164` 的非结算态分支只在 `block.lastEpoch`/`lastBlockHash` 等于本地 tip 且 `verifyEndBlock` 整块验签通过时调 `_enterDone(bytes, block)`，它不做多源签名合并（不会把 A 证书的字段配 B 证书的签名），因此该分支无需额外改字段比较（`_enterDone` 内部若有与已有 `endBlockFinal` 的一致性判断，也一并改用 `sameEndBlockFields`——M1 在 `_enterDone` 定义处检查并统一使用该函数）。
3. **验证与结算重编码（`src/chain/ledger.js`）**：
   - `verifyEndBlock`（`protocol.js:363`）只验 `block.preimage` 上的 ≥3 个矿工签名与唯一 `minerId`——`block.preimage` 来自 `decodeEndBlock` 的 95B 或 99B 切片，天然覆盖 `winnerSeat` 与 `reserved`，无需改签名验证逻辑本身。
   - `ledger.js:600-604` 当传入对象形式 `endBlock` 时调用 `encodeEndBlock` 重编码：在参数对象里补上 `outcomeCommit: decoded.outcomeCommit === true, winnerSeat: decoded.winnerSeat`（legacy 时 `outcomeCommit` 为 false 走 95B 原路径），保证 `encodeEndBlock(decodeEndBlock(bytes))` 对 99B 与 95B 都逐字节往返相等。
   - `sameSettlementPreimage(decoded, existing)`（`ledger.js` 内部辅助，`:618` 调用）：核实其实现并确保比较 `decoded.preimage` 的字节 hex（或 `bytesEqual`）而非只比较部分字段——99B preimage 完整覆盖 `winnerSeat`，只要比较 `preimage` 字节即可杜绝“同 tip 不同 winnerSeat”被当成合法变体接受（若其实现已比较 `endBlockPreimage`/`preimage` 则补测试锁定）。
   - 上述改动全部加入单元测试：95B legacy 往返字节相等；99B 往返字节相等；`length mod 65` 两类无碰撞；`reserved` 非零拒收；`result/winnerSeat` 域组合非法拒收；不同 `winnerSeat` 签名合并被拒；篡改 `winnerSeat` 后原签名验证失败。

### 6.5 共享验签缓存 `src/chain/verify-cache.js`（新增，浏览器安全）

实测依据（本机 Node v24.23.0，`keys-pure.js` 纯 JS BigInt Ed25519）：`keyPairFromSeed` 正常，`signBytes` 平均 **3.87 ms/次**，`verifyBytes` 平均 **5.55 ms/次**。

- 导出 `makeCachedVerify(baseVerify, { maxEntries = 16384 } = {})`：返回 `(pubkeyBytes, msgBytes, sigBytes) => boolean`。
  - 缓存键：`blake3(concatBytes(pubkey32, msgBytes, sig64))` 的 hex（或 32B `Uint8Array` 转 hex 字符串作 Map key）；值布尔 `true`/`false`（负结果也缓存，防同一无效签名洪泛重复消耗 CPU）。
  - 淘汰策略：超出 `maxEntries` 时按 `Map` 插入序删除最早的一半键（批量 FIFO 清理，O(1) 摊销，避免每次全表扫描）。
  - **纯函数记忆化安全性**：Ed25519 `verifyBytes(pk, msg, sig)` 是无状态纯函数，缓存命中返回与重算完全相同的布尔值，淘汰与否不影响结果，因此**不引入任何共识不确定性**；跨链会话可共享同一实例（哈希键含消息全文，跨会话无碰撞），Worker 内默认由全部 4 个本地矿工与 `ChainClient` 共享一个缓存实例。
- 收益估算（每 epoch 一个矿工视角）：
  - 单矿工需验证的不同签名约：4 个 commit + 4 个 reveal + 1 个 proposer header + 3~4 个 vote ≈ 12–13 个（首次进入缓存未命中时 `~13 × 5.55 ≈ 72ms`），自身签名约 3 次（commit/reveal/vote，proposer 多 1 次 header `~4×3.87 ≈ 15ms`）→ 单矿工在线模式每 epoch CPU 约 **85–95ms**。
  - **本地同屏 4 矿工同在一个 Worker 且共享同一 `verifyCache`**：第 1 个矿工验证过的 commit/reveal/header/vote 签名对其余 3 个矿工 100% 命中缓存（每矿工只有自身新增投票/提议在不同步瞬间略有差异，总独立签名数仍约 13–16 个而非 `4×13=52` 个）→ 全部 4 矿工每 epoch 总验签 CPU 约 `16 × 5.55 ≈ 89ms` + 4 矿工签名 CPU 约 `4 × 3.5 × 3.87 ≈ 54ms` ≈ **143ms CPU**（外加 4 次 `PartyEngine.execute` 纯计算，预计 `< 20ms`）→ 总计约 **160–180ms CPU/epoch**，可轻松放进本地 300ms 窗口预算内（见 §7）。
- 注意：矿工的 `verify` 在 `MinerNode` 构造参数与 `MinerRuntime` 的 `verify` 参数两处传入（`MinerRuntime` 用其自身 `verify` 验 header 等，`MinerNode` 用构造参数 `verify`——`MinerRuntime` 会把传入的 `verify` 透传给 `MinerNode`，见 `miner-runtime.js:142`，所以只需在 `MinerRuntime` options 传 `verify: cachedVerify` 一处即可）。

---

## 7. 链参数、22 字节 `params` 编码不变与自适应窗口

### 7.1 创世 `params` 编码不变

`protocol.js:428-459` `encodeParams`/`decodeParams` 是固定 **22 字节**布局（`k` u16、`wcMs` u16、`wrMs` u16、`maxView` u8、`rewardPerEpoch` u64、`proposeTimeoutMs` u16、`voteTimeoutMs` u16、`heartbeatTimeoutMs` u16、`commitReveal` u8、`turnBased` u8、`tExecMs` u16、`marginMs` u16）。

- **不修改 `encodeParams`/`decodeParams` 的任何字段或字节序**。`wcMs/wrMs` 上限 5000（`validateChainParams` `params.js:90-92`），`proposeTimeoutMs/voteTimeoutMs/heartbeatTimeoutMs` 上限 65535，`k` 范围 `1..64`——本设计所有参数都在现有 `validateChainParams` 允许范围内。
- `PartyState` 内部的 `maxEpochs`、`botDelayFrames`、`turnTimeoutFrames` 已绑定在 `initialStateRoot` 与 `initialState` 中（`encodeGenesisPreimage` 包含 `initialStateRoot` 与 `initialState`），再叠加 `rulesHash = PARTY_RULES_HASH`，因此即使不加进 22B `params`，任何修改这些规则值的创世其哈希与矿工签名都会改变，篡改不可能通过验证。
- `rewardPerEpoch`：由服务端配置 `chainBank.rewardPerEpoch`（默认 `2`）决定并写入创世 `params.rewardPerEpoch`（u64）；银行强制校验 `rewardBudget = rewardPerEpoch * maxEpochs`（见 §10），因此正常结算任意 `lastEpoch <= maxEpochs - 1` 都有 `totalReward = rewardPerEpoch * (lastEpoch + 1) <= rewardBudget`，账本 `INSUFFICIENT_ESCROW` 永不误触发。

### 7.2 `adaptiveWindowMs`/`EpochTuner`/`MinerNode.adaptWindows` 参数化与窗口一致性铁律

已核实源码事实：`MinerNode.tick`（`consensus.js:558-602`）**不会自动调用** `adaptWindows`；`this.wcMs/wrMs` 仅在构造器（`:121-122` 取自 `genesis.params`）与显式调用 `adaptWindows(ewmaOneWayMs)`（`consensus.js:376-381`，内部写死 `Math.max(20, Math.min(150, Math.round(ewmaOneWayMs * 1.5)))`）时改变。若各节点在运行中各自调用 `adaptWindows` 按本地观测 RTT 改 `this.wcMs/wrMs`，不同矿工会在不同墙钟时刻关闭窗口，破坏 BFT 安全。

因此规范如下：
1. **参数化（默认参数保持旧行为逐字节不变）**：
   - `src/chain/params.js:26`：`adaptiveWindowMs(ewmaOneWayMs, { minMs = WINDOW_MIN_MS, maxMs = WINDOW_MAX_MS, factor = 1.5 } = {})`：非正/非有限输入返回 `minMs`；否则 `w = Math.round(ewmaOneWayMs * factor)`，返回 `Math.max(minMs, Math.min(maxMs, w))`。
   - `src/chain/params.js` `EpochTuner`（`:144` 起）：构造函数新增可选 `windowBounds = { minMs: WINDOW_MIN_MS, maxMs: WINDOW_MAX_MS, factor: 1.5 }` 存为实例字段，在 `:176`、`:199` 两处调用 `adaptiveWindowMs` 时传入该 bounds；`recommendParams` 保持原签名与默认行为不变。
   - `src/chain/consensus.js:376-381` `MinerNode.adaptWindows(ewmaOneWayMs, bounds = undefined)`：内部 `const w = adaptiveWindowMs(ewmaOneWayMs, bounds || {});`（从 `./params.js` import `adaptiveWindowMs`，默认 bounds 即 `20..150`、`factor 1.5`，不传参时与原公式结果完全一致），更新 `this.wcMs = w; this.wrMs = w;` 并原样返回 `{ wcMs: w, wrMs: w }`。在其 JSDoc 明确标注：**多人 BFT 会话禁止各节点独立调用，仅供实验/诊断工具使用**。
2. **Party 会话窗口固定铁律**：Party 链（线上与本地）在 `PartyWorkerHost` 中**绝不调用** `MinerNode.adaptWindows` 与 `EpochTuner` 改窗口——局中 `node.wcMs` 与 `node.wrMs` 始终等于创世 `params.wcMs/wrMs`（所有矿工完全一致）。单元测试断言 Party 会话跑若干 epoch 后每个矿工 `node.wcMs === genesis.params.wcMs && node.wrMs === genesis.params.wrMs`。
3. **自适应体现为“开局选档”而非“局中改窗”**：`ChainBank` 会话创建请求接受 `profile` 字段（`'online' | 'online-far' | 'local'`，默认 `'online'`，本地同屏固定 `'local'`），只允许这三个白名单预设档，客户端不能任意传毫秒数。客户端可根据进房时 RTT 统计（房间现有 ping/RTT 指标）在开局请求里建议 `'online-far'`，房主确认后写入创世 `params`。

### 7.3 链会话参数白名单 profile 表

服务端（`ChainBank`）与本地会话共享以下两套固定白名单参数（`maxView: 3, commitReveal: true, turnBased: false, k: 24, tExecMs: 80, marginMs: 30`）：

| Profile | 使用场景 | `wcMs` | `wrMs` | `proposeTimeoutMs` | `voteTimeoutMs` | `heartbeatTimeoutMs` | `rewardPerEpoch` | 预期墙钟 epoch 周期（含 CPU 开销） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `online`（默认线上档） | 线上房间（4 个独立 peer 矿工或 peer+房主补位） | `180` | `180` | `300` | `300` | `1500` | `2`（服务端配置） | 约 `0.4s` 逻辑 / 约 `0.5–0.9s` 墙钟（含 85–95ms 密码学 CPU 与直连/TURN RTT） |
| `online-far`（高延迟线上档，开局选档） | 跨洲或 TURN 中继 RTT 较高房间 | `350` | `350` | `600` | `600` | `2500` | `2`（服务端配置） | 约 `0.8–1.6s` 墙钟 |
| `local`（本地同屏档） | 单页面 Worker 内 4 个本地补位矿工（共享验签缓存） | `300` | `300` | `450` | `450` | `2000` | `0`（本地不入托管，奖励为 0 纯跑共识） | 约 `0.5–0.9s` 墙钟每 24 逻辑帧 |

说明（写入 UI 提示与文档，不夸大）：链确认节奏是 epoch 级（每 epoch 包含 24 个逻辑帧 = 0.4s 逻辑时间），**链原生对局不是“每 16ms 一个链区块”**，而是“链每约 0.4–1.5s 确认一批 24 帧逻辑状态，客户端在两个确认之间用本地模拟与输入采样维持 60fps 画面与即时反馈”。这是 Q3 已批准模型（commit-reveal 窗口 + K 帧 epoch + 乐观预测）的必然物理特性，UI 上用状态徽标展示 `已确认 epoch / 本地预测帧` 与 `链延迟` 指标，保持体验透明。

---

## 8. Chain Web Worker、多矿工端点路由与消息桥接

### 8.1 页面级 Chain Worker 结构

- 每个页面**最多一个** Chain Web Worker：`new Worker(new URL('../chain-party-worker.js', import.meta.url), { type: 'module' })`。
  - 注意 `new URL('../chain-party-worker.js', import.meta.url)` 的路径基准是调用该语句的模块 URL：放在 `public/js/game/chain-party-session.js` 中调用时，`import.meta.url` 是 `<base>/js/game/chain-party-session.js`，所以正确相对路径是 `new URL('../chain-party-worker.js', import.meta.url)` → 解析为 `<base>/js/chain-party-worker.js`（无论 dev 根路径部署还是 GitHub Pages `/<repo>/` 子路径都正确）。
  - 不要在 Worker 内部写死 `/js/...` 根绝对路径；Worker 内部静态 `import` 用**相对路径**：`import { ... } from '../chain/party-worker-core.js'`（Worker 文件 URL 为 `<base>/js/chain-party-worker.js`，`../chain/...` 解析到 `<base>/chain/...`）。
  - `src/chain/*` 模块内部引用 `src/shared/*` 用相对路径 `../shared/xxx.js`（从 `<base>/chain/...` 解析到 `<base>/shared/...`）。`http-app.js:613` 已把 `/shared/` 映射到 `src/shared/`，`build-site.mjs` 会把 `src/shared` 全量复制到 `deploy-site/shared/` 并把 `BROWSER_CHAIN_FILES` 复制到 `deploy-site/chain/`。`build-site.mjs` 的 `rewritePathsToRelative` 只改写以 `'/shared/'` 或 `'/chain/'` 开头的字符串字面量（`build-site.mjs:68`），链 Worker、主线程门面 `chain-party-session.js`（`'../../chain/...'`）与 `src/chain/*` 内部模块的链模块引用均使用**相对 import 字符串**（`'../shared/...'`、`'./xxx.js'`、`'../chain/...'`、`'../../chain/...'`），在 dev（`js/game/` 相对 `../../chain/` 解析到 `/chain/` 路由）与任意子路径静态站下都天然正确、不依赖 `build-site` 对 `/chain/` 字面量的改写（门面剩余 `/shared/` 导入仍由改写器或 dev 路由处理，两者均已验证）。
  - `public/js/chain-party-worker.js` 与 `public/js/game/chain-party-session.js` 位于 `public/js/` 下，由 `http-app.js` `/js/` 静态路由和 `build-site` `js/**` 自动带出；CSP `script-src 'self'` 允许同源 module worker（Phase A 的 `public/js/chain-ticker-worker.js` 已验证该 CSP 可用，参考其创建方式）。
- Worker 脚本内不能使用 `window`/`document`；链纯模块（`blake3`、`bytes`、`state`、`protocol`、`keys-pure`、`consensus*`、`transport`、`miner-runtime`、`party-*`、`shared/game-core`、`shared/minigames`）均无 `window`/`node:*` 依赖。若 `transport.js` 或其他白名单模块顶层引用 `window`/`document`/`localStorage`，M1 实施时用真实无头 Chrome 创建 module Worker import 全图实测一次（`npm run e2e:chain-party-worker` 覆盖 Worker 内模块加载）；`transport.js:210` 的 `Math.random` 仅用于分片重组 `_tag`（传输分片标签，不进入共识状态或签名内容），在 Worker 全局 `Math.random` 可用。
- Worker 内随机源：矿工密钥生成使用 Worker 全局 `crypto.getRandomValues(new Uint8Array(32))`（Web Worker 标准支持）。玩家链私钥 seed 由主线程从 `localStorage` 读取/派生后经 `postMessage` 发给 Worker（**只发本页面自己的链私钥 seed 给本页面自己的 Worker，绝不上网络**）；Worker 内用 `keys-pure.js` 的 `keyPairFromSeed(seed)` 与 `signBytes(seed, msg)`/`makeSigner` 签名。

### 8.2 矿工端点地址 `endpointKey` 与唯一性

会话 4 个矿工的 `minerId` 固定为 `0, 1, 2, 3`。每个矿工的委员会描述项（记录在 ChainBank 会话激活响应与创世协调消息中）：

```js
{
  id: 0 | 1 | 2 | 3,
  pubkey: Uint8Array(32) 或 hex64,   // 矿工 Ed25519 公钥（与矿工奖励账本账户关联时也在 ledger 建对应账户）
  ownerPeerId: string,               // 承载该矿工的浏览器页面所属 peerId（本地补位矿工的 ownerPeerId = 房主 peerId）
  endpointKey: string,               // 该矿工实例唯一端点键
  isFallback: boolean,               // true = 房主本地补位矿工；false = peer 原生矿工
}
```

`endpointKey` 命名规则（全局在会话内唯一）：
- peer 原生矿工（该 peer 承载且仅承载 1 个 peer 原生矿工席）：`'m:' + ownerPeerId + ':s' + id`。
- 房主本地补位矿工（同一房主页面可能有多个补位实例）：`'m:' + hostPeerId + ':local:' + id`（其中 `id` 为分配的矿工席号 `0..3`）。
两类格式含 `:s` 与 `:local:` 不同中缀，永不撞名；`isFallback = true` 当且仅当 `endpointKey` 含 `':local:'`。续链（`continuationGen >= 1`）时在新链会话内所有 `endpointKey` 末尾统一追加 `':r' + continuationGen`（`continuationGen` 为该房间/会话家族第几次续链，首次开局为 `0` 不加后缀；新 `endpointKey` 仍全链唯一且把分片地址与前一条链彻底隔离，防止旧链在途分片进入新链 transport）。

### 8.3 每个矿工独立的 `MinerRuntime` + `MeshChainTransport` + `VirtualMinerMesh`

**核心要求**：同一 Worker 内的多个矿工实例绝不能共享同一个 `MeshChainTransport` 分片重组缓存或 `selfPeerId`（否则会互相吞消息、错配 `fromId`）。因此每个矿工实例拥有独立的：

1. `MinerRuntime`（`autoTick: false`，由 `PartyWorkerHost` 内**单一 Worker `setInterval` 循环（每 20ms）**统一调用 `rt.tick(nowMs)` 驱动）：
   - `autoTick: false` 与循环驱动：传 `autoTick: false` 让 `MinerRuntime` 不自建 `tickerFactory`/`setInterval`（`miner-runtime.js:317` 在 `!this.autoTick` 时直接不启动内部定时器），由 `PartyWorkerHost` 的唯一 20ms interval 依次执行：对本页每个本地矿工 `rt.tick(clockNow())` → 对各本地玩家驱动器 `driver.tick(clockNow())` → 调用 `transport.prune`（`MinerRuntime.tick` 内部 `:367` 已自动调用 `this.transport.prune(t)`，因此 `reliable` ACK 重传与 `_inbound` 过期清理由 `rt.tick` 自动完成，无需外层重复调用）。销毁时调用 `rt.close()`（`miner-runtime.js:393`，幂等：停内部 timer、清 pending peer ups、`transport.detach()`）并清掉 `PartyWorkerHost` 的唯一 interval。
   - Worker 定时器说明：该 interval 运行在独立的 Web Worker 线程中，不受页面隐藏时主线程 1Hz 对齐节流影响；且对局期间页面持有活跃 WebRTC `PartyMesh` 连接。`clock` 传 `() => (globalThis.performance ? globalThis.performance.now() : Date.now())`（单调毫秒时钟，`MinerRuntime` 要求有限数；`MinerRuntime` 内部 `tick(now)` 调 `this.node.tick(t)` 会把 `node.now` 单调推进）。
   - `id`：`miner.id`（数字 `0..3`），`genesis`：完整解码后创世对象（`genesis.preimage` 必须等于 `encodeGenesisPreimage(g)` 的精确字节：`decodeGenesis` 返回的 `genesis.preimage` 切片即为该字节；`MinerNode` 第 132 行 `genesisHash = blake3(genesis.preimage)` 依赖此字段，组装手工 genesis 对象时必须显式附带 `preimage: encodeGenesisPreimage(g)`）。
   - `keyPair` / `sign` / `verify`：本矿工自己的 Ed25519 `keyPair`（`keyPairFromSeed(seedBytes32)` 生成 `{ seed, publicKey, publicKeyHex, privateKey }`），传 `keyPair: { seed: seedBytes }`（`keyPairSeed` 在 `miner-runtime.js:40` 支持含 32B `seed` 的属性对象），`verify: cachedVerify`（`MinerRuntime` 会把 `verify` 透传给 `MinerNode`，见 `miner-runtime.js:142`）。
   - `nodeOptions`：固定传 `{ engine: partyEngineInstance, observeOnly: false, startBarrier: true, barrierSettleMs: 120, barrierHeartbeatMs: 50, barrierTimeoutMs: 8000, onBlock: ..., onEndBlock: ... }`（与已验证可跑的 `room-chain.js:609` `startBarrier: true, barrierTimeoutMs: 8000` 一致，并使用 `consensus.js:56-57` 的 `barrierSettleMs=120`/`barrierHeartbeatMs=50` 默认值；4 矿工通过 `Genesis` 阶段心跳 barrier 对齐起跑线，最长 8s 超时兜底释放 epoch 0）。**2026-12-27 勘误覆盖**：Party 生产 `LocalMinerSet` 实际传 `startBarrier: false` 并开启 `maxFutureCommitBufferEpochs: 64, canonicalCommitConvergence: true, followProposerHeaderImmediately: true, pauseViewTimeoutWithoutQuorum: true`（理由与语义详见顶部勘误第 2 条，Duel `RoomChainSession` 与 `MinerNode` 默认参数均不变）。`finalityStorage` 保持 `null`（纯内存 `FinalityOutbox`，不在 localStorage 写任何状态，彻底规避同页面多矿工 storage key 冲突与刷新后旧链 finality 污染新链——注意同一浏览器刷新后会创建新 `ChainPartySession` 新 Worker，内存 finality 自然清空）。
   - 顶层 `peerIds`：**传对象映射 `{ 0: ep0, 1: ep1, 2: ep2, 3: ep3 }`**（键为矿工 `id` 数字字符串，`normalizePeerMap`（`transport.js:85-104`）会把 `/^\d+$/` 键转成 `Number`，值为各矿工 `endpointKey` 字符串）。这样：
     - `MeshChainTransport` 的 `localId = id`（`0..3`），`selfPeerId = byLogical.get(localId)` = **本矿工自己的 `endpointKey`**（`transport.js:204`）；
     - `node.send(bytes, { to: targetMinerId })` 与广播 `send(bytes)` 都会把逻辑矿工 id 映射到目标 `endpointKey`，并调用底层 `mesh.sendTo(targetEndpointKey, env, sendOpts)`，且**跳过 `pid === this.selfPeerId` 的目标**（`transport.js:295,301`）——同机其他补位矿工的 `endpointKey` 不同，因此同机矿工之间也能正常互发，不会像旧单页面单矿工映射那样被当成自己过滤掉！
     - 传输选项 `transportOptions` 传：`{ useHostBroadcast: false, reliable: true, ackTimeoutMs: 180, ackMaxRetries: 4, relayFallbackOnRetry: false, maxMessageBytes: 262144 }`（`useHostBroadcast: false` 禁用 `sendBroadcast` 优化路径，强制走按 `endpointKey` 定向 `mesh.sendTo`，避免跨页广播被错路由；`relayFallbackOnRetry: false` 因为底层 `VirtualMinerMesh` 自带跨页回退，不需要 transport 层猜测 hostPeerId）。
   - `localPeerId`：传本矿工自己的 `endpointKey`（顶层参数，仅作后备，不会覆盖 `byLogical.get(localId)`）。

2. `VirtualMinerMesh`（`src/chain/party-router.js` 中实现的轻量适配对象，传给 `MinerRuntime` 的 `mesh` 参数）：
   - `peerId`：本矿工的 `endpointKey`；不设置 `hostPeerId`（或 `hostPeerId = null`），配合 `useHostBroadcast: false` 双保险。
   - `sendTo(targetEndpointKey, env, opts)` → 调用 `router.sendFrom(localEndpointKey, targetEndpointKey, env)`，返回 `Promise<boolean>`（与 `transport.js:403` `await this.mesh.sendTo(...)` 兼容）。`env` 是 `MeshChainTransport` 生成的分片/ACK 信封**普通对象**（字段为字符串/数字/布尔，含 hex 数据，JSON/structuredClone 安全）。
   - `subscribe(listener)` → 注册 `listener(type, payload)`，返回取消订阅函数。`VirtualMinerMesh` 收到路由投递的事件时调用 `listener('message', { data: env, from: fromEndpointKey, via: viaLabel })`——严格对应 `MeshChainTransport._onMeshEvent`（`transport.js:698-703`）读取的 `payload.data`、`payload.from`、`payload.via`；随后 transport 用 `_logicalByPeer.get(fromEndpointKey)` 反查出 `minerId`（数字 `0..3`）并回调 `node.handleMessage(bytes, minerId)`。
   - 链路状态事件：当本矿工实例启动（开始 `MinerRuntime` 前）以及收到新对端链消息时，向自己的 `listener` 发射 `('link', { open: true, peerId: remoteEndpointKey })`（或在启动时对本委员会其余 3 个 `endpointKey` 各发射一次 `{ open: true, peerId: ep }`），触发 `_markPeerUp`（`transport.js:704-707`）把对端标记为 up；只有明确收到对端 peer 离开/会话结束通知时才发 `{ open: false, peerId: ep }`。这样 transport 的 `_downPeers` 不会把合法目标静默丢弃。

### 8.4 `MinerBusRouter`（Worker 内统一端点路由器）

`MinerBusRouter` 在 Worker 内单例，持有 `Map<endpointKey, VirtualMinerMesh>`（本 Worker 内所有矿工——包括 1 个 peer 原生矿工 + 若干个房主本地补位矿工——的虚拟网卡都在这里注册）：

- `sendFrom(fromEndpointKey, toEndpointKey, env)`：
  1. 若 `toEndpointKey` 在本 Worker 的 `localMeshes` Map 中（**同 Worker 内部矿工互发**，如房主 Worker 内补位矿工 1 ↔ 补位矿工 2）：
     - 用 `queueMicrotask(() => deliver(toEndpointKey, { data: env, from: fromEndpointKey, via: 'local-ipc' }))` **异步 FIFO 投递**（绝不同步重入发送方 `send` 调用栈，避免 `MinerNode.handleMessage` 递归嵌套导致相位状态错乱；微任务队列天然保证发送顺序）。
     - 同时把这条消息记入“发送日志/已知对端存活”以触发链路 `open`（投递前即可）。
     - 返回 `Promise.resolve(true)`（异步投递的 promise 在 microtask 执行后 resolve）。
  2. 否则（目标矿工在其他 peer 页面）：
     - 根据 `toEndpointKey` 查委员会 `endpointKey -> ownerPeerId` 映射表，得到 `targetOwnerPeerId`；若查不到返回 `false`。
     - 包装外层路由信封对象：
       `{ __pc: 1, k: 'cfrag', sid: sessionIdHex, fromEp: fromEndpointKey, toEp: toEndpointKey, env }`
     - 通过 Worker 的出站回调 `postToMain({ t: 'sendTo', toPeerId: targetOwnerPeerId, msg: envelope })` 交给主线程，主线程调 `PartyMesh.sendTo(targetOwnerPeerId, envelope)`（`PartyMesh.sendTo` 内部自带 DataChannel 直连与 host relay 回退，见 `public/js/net/mesh.js:637`）。
     - 返回 `true`（表示已提交给底层 mesh；底层 Promise resolve 状态异步处理失败计数，不让 transport 因 relay 延迟误判同步异常）。

### 8.5 主线程桥接与防循环/防串话规则

主线程模块（可放在 `public/js/game/chain-party-session.js` 内的桥接类或 `public/js/net/chain-bridge.js`）负责：

1. **监听 `PartyMesh`**：通过 `PartyMesh.subscribe(listener)`（`public/js/net/mesh.js:157`）订阅 mesh 事件，`listener` 按 `(type, payload)` 两参数回调（已由 `transport.js:257` `this.mesh.subscribe((type, payload) => ...)` 与 `room-chain.js:447` `mesh.subscribe((type, payload) => this._onMeshEnvelope(type, payload))` 两处现网用法共同证实），过滤 `type === 'message'` 且 `payload.data && payload.data.__pc === 1` 的消息。
   - 收到 `{ __pc: 1, k: 'cfrag', toEp, fromEp, env }`：
     - 安全/防环规则：只有当 **`toEp` 属于本 Worker 管辖的某个矿工 `endpointKey`**（主线程在创建会话/更新委员会时从 Worker 同步获知本页所有本地矿工 `endpointKey` 集合 `localEndpointKeys`）时才转发进 Worker：`worker.postMessage({ t: 'inFrag', toEp, fromEp, env, fromPeerId: from })`。**绝不把收到的 cfrag 再向其他 peer 转发**——跨页转发只由 `PartyMesh.sendTo` 的底层 relay 完成，应用层不二次转发，彻底消除消息风暴与环路。
     - 若 `toEp` 不属于本页任何本地矿工，直接忽略丢弃（`droppedForeign += 1`），不交给任何本地 `MeshChainTransport`（避免非同收件人的分片污染本机 `_inbound` 重组表）。
   - Worker 收到 `inFrag` 后：按 `toEp` 找到对应的 `VirtualMinerMesh` 实例，只调用**这一个**矿工的 `listener('message', { data: env, from: fromEp, via: 'p2p' })`（只投递给指定 `toEp` 目标矿工，不广播给 Worker 内其他矿工——因为 `MeshChainTransport` 的分片重组键 `_inbound` 以 `(peerId, msgId)` 或 `_tag` 隔离，只给目标 `toEp` 投递最干净且零冗余）。
2. **Worker → 主线程出站**：Worker 发 `postToMain({ t: 'sendTo', toPeerId, msg })`，主线程执行 `this.mesh.sendTo(toPeerId, msg)`（若发送失败且 `msg` 关键，记录计数；`MeshChainTransport` 层 `reliable: true` 的 ACK 重传会兜底补发未确认分片——重传发生在发送方矿工的 `MeshChainTransport` 内部，由矿工周期 `tick`/`prune` 驱动，确认 `MinerRuntime` 定时调用 `transport.prune(now)`（核实 `miner-runtime.js` 是否定期调 `prune`——若没有，`MinerBusRouter`/Worker ticker 每 50ms 调 `runtime.transport.prune(clockNow)`，保证 `reliable` 重传与 `_inbound` 过期清理工作！这一点写为强制要求：Worker 内每 50ms tick 遍历本页矿工实例调用 `if (typeof rt.transport.prune === 'function') rt.transport.prune(nowMs)`）。
3. **`main.js` 既有 `handleMessage` 通路**：`main.js:858/863` 也会把游戏消息传给 `this.session.handleMessage(from, data)`。由于链消息已通过主线程 `PartyMesh.subscribe` 在桥接层直接处理并带 `__pc: 1` 标记，`ChainPartySession.handleMessage(from, data)` 对 `data && data.__pc === 1` 的消息**直接忽略（幂等返回）**，避免一份消息被处理两次。`main.js` 非链消息类型（`host-changed`、`resumeState`、`peer-left` 等房间消息）照常工作，链会话只关心其中必要的会话生命周期事件。

### 8.6 玩家 TX（`TX_COMMIT` / `TX_REVEAL`）投递与链消息区分

- 玩家 `pid` 的 commit/reveal 是 `protocol.js` 编码的签名二进制 `Uint8Array`（119B 或 `105+payload.length` B），它们也是 `MinerNode.handleMessage` 能直接处理的消息类型（`consensus.js:1110` 与 reveal 分支按 `buf[1]` 即 `MSG` 类型路由到 `_onCommit`/`_onReveal`）。
- **传输方式定稿（所有页面统一使用轻量玩家外层信封，不经过矿工 `MeshChainTransport` 分片）**：理由：玩家 `TX_COMMIT`（119B）与 `TX_REVEAL`（约 105–130B）单帧极小，不跨矿工分片传输可避免给纯玩家页（0 矿工实例）也套一层 `MeshChainTransport`，同时绕过本机 `MeshChainTransport` 对 `selfPeerId` 目标的自动过滤（`transport.js:295,301`）使本机玩家能直接送达本 Worker 内所有本地矿工实例；矿工层 `_onCommit(bytes)`/`_onReveal(bytes)` 只读 TX 自身字节不依赖 `fromId`（`consensus-gossip.js:23,107`），直接注入 `node.handleMessage(txBytes, null)` 与网络收到完全等价。信封规范如下：
    - 外层信封：`{ __pc: 1, k: 'ptx', sid: sessionIdHex, payloadHex: bytesToHex(txBytes), fromPid: pid, txId: hex16 }`（`txId` 为发送方随机或序号标识仅用于诊断去重，`MinerNode` 自身已按 `(playerId, epoch, phase)` 去重重复 commit/reveal——见 `consensus-gossip.js:59,147` 重复槽位拒收与 `dropped.duplicates`）。
    - 发送端 `ChainPartySession`/Worker 玩家打包器在需要广播 commit（或 reveal）时：
      1. 对本 Worker 内的**每一个本地矿工实例**：直接调其 `node.handleMessage(txBytes.slice(), null)`（或 `runtime` 的入站消息入口——直接调 `node.handleMessage` 最干净，`MinerRuntime` 的 transport `onMessage` 就是调 `node.handleMessage(bytes, fromId)`；本地直接注入绕过本机 transport 的 `selfPeerId` 过滤限制，保证本机矿工 100% 收到本机玩家的 commit/reveal）。注意：`node.handleMessage` 只处理当前窗口匹配的 TX（窗口外的 next-epoch TX 会进 `_nextCommits`/`earlyCommits` 缓冲，`FrozenAudit`/`Done` 阶段拒收），安全。
      2. 对委员会 4 个矿工各自所属的**不同 `ownerPeerId`** 去重后，通过主线程 `PartyMesh.sendTo(ownerPeerId, ptxEnvelope)` 各发送一次（对 `ownerPeerId === myPeerId` 的远端循环跳过——本机矿工已在步骤 1 本地注入，无需给自己发网络消息）。
    - 接收端主线程桥接收到 `{ __pc: 1, k: 'ptx', sid, payloadHex, ... }`：校验 `sid` 等于当前会话 `sessionIdHex` 且本页正在运行该会话后，把 `payloadHex` 转 `Uint8Array` 通过 `worker.postMessage({ t: 'inPtx', payloadHex })` 发给 Worker；Worker 收到 `inPtx` 后**投递给本 Worker 内的所有本地矿工实例**（每个调 `node.handleMessage(bytes.slice(), null)`，`MinerNode` 自带重复 TX 去重）。这样无论一户页面承载 0、1 还是 4 个矿工（房主多个补位矿工场景），每个本地矿工都能收到所有玩家广播到该 `ownerPeerId` 的 TX，不会漏投！
    - 矿工间 `_relayPlayerTx` 环形重传继续工作，作为丢包二次保障。

### 8.7 区块广播、缺口补齐与纯玩家窗口时钟（全部基于已验签数据，无需冒充矿工）

已核实的关键事实：
1. `MinerNode` 构造要求 `id` 必须在 `genesis.miners` 的 4 个 `id` 中（`consensus.js:127`），非委员会成员页面不能用任意 `id` 建 `MinerNode`；`observeOnly` 只是不投赞成票（`:841`、`:857`），仍需用委员会 `id`。
2. 而 `_onCommit`/`_onReveal` 原生支持 `epoch+1` 缓冲与提前缓冲（`consensus-gossip.js:35-48,115-129,141-144`），并在 `_beginEpoch`（`consensus.js:518-535`）把 `_nextCommits.get(this.epoch)` 在 `CommitWindow` 重放为正式 commit、把 `_nextReveals.get(this.epoch)` 放入 `earlyReveals` 并在 `_closeCommitWindow`（`:613-615`）重放进 `RevealWindow` 正式处理。
3. `ChainClient`（`src/chain/client.js`）是专为非矿工玩家设计的纯验证客户端：对每个区块头验 proposer 签名与 proposer 轮换规则（`:83-87`）、`prevStateRoot` 连续性（`:93`）、`commitRoot`/`revealRoot`（`:105-121`）以及本地用引擎重算 `newStateRoot`（`:123-140`），不匹配则拒绝并保持原状态，累计连续不一致达到阈值触发审计回调。因此**客户端可以从任何 peer 接收区块数据，安全性只依赖矿工签名与本地重算，不依赖发送者身份**。

基于以上三点，采用如下区块分发与玩家打包驱动模型：

- **`cblock` 确认区块广播**：
  - 每个本地矿工实例的 `MinerRuntime` `nodeOptions.onBlock`（在 `consensus.js:1052` 与 `consensus-sync.js:324` 都会被调用）触发时，页面桥接层取出 `{ epoch, view, headerBytes, payloads, commits }`，生成规范化区块记录：
    `{ epoch, view, headerHex: bytesToHex(headerBytes), payloadsHex: payloads.map(bytesToHex), commitsHex: commits.map(bytesToHex) }`。
  - 用 `Set` 做本页已广播 `(epoch, headerHex.slice(0,16))` 去重（容量上限 4096，FIFO 清理，防 4 个矿工重复广播同一区块），向会话全部已知成员 peer（含全部真人座位玩家与观战者 `sessionMemberPeerIds`，不含本机 `myPeerId`）通过 `PartyMesh.sendTo(peerId, { __pc: 1, k: 'cblock', sid, rec })` 各发一份。
  - 由于一个块需 ≥3 个矿工确认，正常情况下每个玩家会收到来自 ≥3 个不同矿工宿主页的同一 `cblock`（去重后处理一次），天然多源冗余、无需任何转发泛洪。
- **`csyncReq` / `csyncRes` 缺口补齐（应用层区块拉取）**：
  - 当 `ChainClient.applyConfirmedBlock` 返回 `{ ok: false, gap: true }`（`client.js:78-80` 自动置 `needsSync = true`）、或会话刚恢复/重连、或定时心跳（每 2s）发现 `chainHeight` 未跟上时，本页向 4 个矿工的 `ownerPeerId` 去重列表发送 `{ __pc: 1, k: 'csyncReq', sid, fromEpoch: client.nextEpoch }`。
  - 任何收到 `csyncReq` 的 peer：从自己本地 `ChainClient.blocks` 或本地矿工 `node.chain`（映射出相同 `rec` 字段）中挑出 `epoch >= fromEpoch` 的连续区块按 `epoch` 升序排列，**截取前 `24` 个**作为响应批次，并附上本节点持有的完整 `genesisHex`（`encodeGenesis` 字节 hex），响应 `{ __pc: 1, k: 'csyncRes', sid, genesisHex, records: [最多 24 个 rec] }` 定向 `sendTo` 回 `from` peer。
    - 批次大小硬上限依据：信令服务端 relay 回退受 `config.limits.maxRelayBytes = 32768` 字节（`config/default.json:18`）限制，`PartyMesh.sendTo` 走服务端 relay 时超限会被拒。24 个区块（每块 214B header hex 约 428 字符 + `R<=8` 的 payloads/commits hex 约 200–600 字符 ≈ 700–1100 字符）加 `genesisHex`（约几百字节）最坏约 **20–24KB**，稳定低于 32KB 上限；发送前仍检查 `JSON.stringify(envelope).length <= 24000`，若超出则自动减半本批块数重发（最少降到 1 块，`genesisHex` 保留）。`cblock` 单块消息约 1KB 远低于上限。
  - 请求方把 `records` 逐条交给 `ChainClient.applyConfirmedBlock`（所有签名校验与状态根重放本地完成），若仍有缺口且收到满批则继续发下一轮 `csyncReq`（最多连续拉 `maxPullRounds = 32` 轮后重新从最新已确认块尝试，防死循环）。这保证了刷新重进、临时断连、房主切换后任何玩家都能在数秒内追上已确认链高度。
- **玩家 `pid` 打包驱动器（`PartyPlayerDriver`，位于 `src/chain/party-player-driver.js`）**：
  - 每个本页控制的 `pid` 维护状态：`{ plannedEpoch, payloadBytes, nonce, commitTxBytes, revealTxBytes, commitFirstAt, revealSentAt, sends, revealSent }`。
  - 定时驱动（Worker 内每 20ms tick 一次，与矿工 tick 同循环执行）：
    1. `epoch = chainClient.nextEpoch`（`confirmedEpoch + 1`，即本地已验证链的下一个待确认 epoch；`chainClient.confirmedEpoch === -1` 时 `epoch = 0`）。若本页矿工 `node.phase` 已是 `PHASE.Done` 或 `chainClient` 已确认 `finished` 区块（`exec.finished` 为 true 后 `client` 最后一块标记 finished）→ 停止发新 TX。
    2. 若 `state.plannedEpoch !== epoch`（链确认已推进到新 epoch，或首次开始）：
       - 从当前已确认状态 `psBase = chainClient.confirmedState`（权威 `PartyState`）与本地输入缓冲为 epoch `epoch` 生成 payload（生成规则见下）；
       - 生成 16B nonce：`nonce = blake3(utf8('pummel.party.nonce.v1:' + sessionIdHex + ':' + epoch + ':' + pid)).slice(0, 16)`（确定性 nonce，同一 epoch 内重复打包字节一致，重发不制造多个不同 commit——**这点极其关键**：同一 `(pid, epoch)` 绝不在一个窗口内换 payload 或换 nonce 重发 commit，否则矿工 `commits[pid]` 已有槽位会拒第二次（`duplicates`）导致后续 reveal 对不上首个 commit！因此一旦 `state.plannedEpoch === epoch` 且已构造，整个 epoch 内固定复用 `payloadBytes`/`nonce`/`commitTxBytes`/`revealTxBytes` 直到 `nextEpoch` 前进！中途用户新按键只影响**下一个** epoch 的打包，绝不中途改已提交的 commit！）；
       - 直接用 `protocol.js` 已核实的导出函数构造与签名：先算 `const commit32 = computeCommitHash(sessionIdBytes16, epoch, pid, payloadBytes, nonce16)`（`protocol.js:275` `export function computeCommitHash(sessionId, epoch, playerId, payload, nonce16)`），再调 `signTxCommit({ sessionId: sessionIdBytes16, epoch, playerId: pid, commit: commit32 }, signFn)`（`protocol.js:207`，返回 119B `Uint8Array`）与 `signTxReveal({ sessionId: sessionIdBytes16, epoch, playerId: pid, payload: payloadBytes, nonce: nonce16 }, signFn)`（`protocol.js:250`，返回 `105 + payloadBytes.length` B `Uint8Array`），其中 `signFn = (msg) => signBytes(playerSeed32, msg)`。`revealTxBytes` 此时算好存内存但**暂不发**，实现 commit-reveal 防偷看语义。
       - 初始化发送计时状态，立即发送一次 commit。
    3. 在 `epoch` 未变期间：
       - **commit 重传（2026-12-27 勘误：未确认期间持续重传冻结字节）**：当 `now - commitFirstAt < retryWindowMs`（默认 `null` → `Infinity` 不截断；显式传正数 `retryWindowMs` 时才限时）、且 `now - lastCommitAt >= retryIntervalMs`（默认 `60ms`）、且未达 `maxCommitSends`（默认 `null` 不限次数；显式传正数时按传入值封顶）→ 重发字节完全相同的 `commitTxBytes`。
       - **reveal 发送（同步勘误）**：当 `now - commitFirstAt >= revealDelayMs`（默认 `Math.max(30, Math.round(params.wcMs * 0.55))`）且 `now - commitFirstAt < retryWindowMs` 且未达 `maxRevealSends`（默认 `null` 不限次数，显式传正数时封顶）且距上次 reveal ≥ `revealIntervalMs`（默认 `90ms`）→ 发送字节相同的 `revealTxBytes`。重传在 `chainClient.nextEpoch` 前进（本地确认进入下一 epoch 并重新规划新 epoch 的 `_pair`）或观察到 finished 终局块（`this.finished = true`）后立即停止对旧 epoch 的发送；仅在显式配置正数 `retryWindowMs`/`maxCommitSends`/`maxRevealSends` 时按对应预算/次数提前截断。默认不限时重传保证刷新/断流/矿工恢复窗口错开期间矿工始终能收齐玩家当前 epoch 的冻结 commit 与 reveal，不会中途静默放弃导致 `emptyCommit` 分裂。
    4. 本地矿工追赶：若本页持有本地矿工且 `localMiner.epoch > epoch`（本地矿工已经跑到比 `client.nextEpoch` 更后面的 epoch），commit 与 reveal 可同时对 `localMiner.epoch`（仅限比 `client.nextEpoch` 大 1 以内的 epoch——`MinerNode` 只接受 `this.epoch` 与 `this.epoch + 1`）补发对应计划；常规情况下按 `client.nextEpoch` 即可被 `_nextCommits`/`_nextReveals`/`earlyReveals` 完整吸收。

### 8.8 玩家每 epoch 输入载荷的生成（从本地输入缓冲 → `party-payload`）

Worker 为每个本页控制 `pid` 维护输入缓冲：
- **棋盘意图队列** `pendingBoardOps`（数组，FIFO，上限 8）：
  - 本页 UI 调 `session.act(op, payload)` 或本地键位采样产生动作时，由主线程 `postMessage` 发给 Worker 入队：`roll` → `{ op: ROLL, argA:0, argB:0 }`；`useItem` → `{ op: USE_ITEM, argA: itemIndex, argB: targetSeat }`（`argA` 查 `ITEM_ORDER.indexOf(itemId)`，找不到则忽略不入队；`targetSeat` 由主线程根据当前渲染状态 `players.findIndex(p => p.id === targetId)` 得出，找不到目标则 `argB = 0`）；`shopBuy` → `{ op: SHOP_BUY, argA: itemId === null ? 255 : itemIndex, argB: 0 }`。
  - 打包 epoch `epoch` 的棋盘 payload 时采用**乐观出队 + 未揭示回补**策略：若本地 `pendingBoardOps` 非空，取出最多 `PARTY_MAX_OPS = 4` 个候选编码并在生成 commit 时立即把这批候选从队列移除（记录 `inFlightBatch = { epoch, ops, payloadBytes }`），避免下一 epoch 盲目重复提交已生效动作。每次 `chainClient` 应用新区块确认后检查：若确认块 `epoch` 等于 `inFlightBatch.epoch`，比较该块实际执行用的 `payloads[pid]`（即 `block.payloads[pid]`，矿工有效揭示值）与本地 `inFlightBatch.payloadBytes` 是否逐字节相等——若**不相等**（说明本 `pid` 因缺失揭示/未达成 commit 而未被采用，链上按空输入执行），则把 `inFlightBatch.ops` **按原顺序放回 `pendingBoardOps` 头部**在下一 epoch 重试；若**逐字节相等**（payload 已被共识采用）则清空 `inFlightBatch` 不重试（即便其中个别候选因金币不足等规则原因被 `GameError` 跳过也不重试，与 §5.4 只罚畸形不罚规则尝试一致）。队列最多保留 `max(8, 16)` 项防止极端离线时无界增长（满时新动作入队前丢弃最旧候选并计数提示）。**回合上下文限定（P-整洁增强 B1-A 同步）**：入队操作通过 WeakMap 记录其所属 `(round, currentSeat, turn.phase)` 上下文（不修改 op 对象字段、不破坏引用相等前缀判断）；每次 `tick` 规划前清理上下文已过期的未消费项，`notifyConfirmedBlock` 未命中时仅当确认后 `core.phase === 'playing'` 且 `turn.phase !== 'minigame'` 且上下文未变才回补该上下文的操作（上下文缺失的单测替身保持旧回补行为）。
  - 若打包时队列非空：编码为棋盘 payload（按 §4.2 规则，即使当前 `confirmedState` 是 `minigame` 也按当前状态模式编码——打包模式判定用 `psBase`（即 `chainClient.confirmedState`）的相位，与引擎 `execute` 的 `basePs` 相位完全一致：`mgMode = psBase.core.phase === 'playing' && psBase.core.turn.phase === 'minigame'`！打包端与执行端用**同一个判定式作用于同一个 `basePs`**，保证编码格式与引擎解码格式永远一致！）。
- **小游戏帧 mask 采样**（输入环 `maskRing`）：
  - 主线程在 `requestAnimationFrame`（或 16ms 定时器）对本端控制玩家采样 `getInput(scheme)` → `partyInputMask(input)`，当 `mask` 发生变化或距上次采样 ≥ `16ms` 时发 `{ t: 'maskSample', pid, mask, atMs: performance.now() }` 给 Worker；此外 `s.sendMgInput(input, now, force)`（`party.js:350` 每渲染帧调用）也直接调 Worker 写入最新 mask 与采样时间（在线只影响本端 `pid`，本地同屏按各 `scheme` 分别采样各自的 `pid`）。
  - Worker 内对每个 `pid` 保存最近 `200ms` 的 `(atMs, mask)` 时间戳序列（最多 32 条，纯本地内存，不进共识）。打包 epoch `epoch` 的小游戏 payload 时：取本 epoch 起始墙钟估计 `epochWallStartMs`（用该 `pid` 上次 commit 时间或当前 `clockNow()`），对 `f = 0..k-1` 选 `<= epochWallStartMs + f * (DT*1000)` 的最新样本 `mask`（无样本则用当前最新 `mask` 或 `0`），编码 `encodePartyMgPayload(masks, k)`。未确认重试时沿用同一机制按当前样本重打（不阻塞）。

---

## 9. `ChainClient` 泛化、`PartyWorkerHost` 与 `ChainPartySession` UI 集成

### 9.1 `ChainClient` 泛化（`src/chain/client.js`）

保持导出类名 `ChainClient` 与构造参数兼容，改动点：

- 构造器新增可选参数 `engine = defaultEngine`（已有 `:23`）、`playerCount` 默认取 `genesis.players.length`（校验整数 `1..8`），设 `this.playerCount = genesis.players.length`。
- 状态反序列化/克隆/根计算改用引擎方法（带回退）：
  - 第 39–40 行：`this.initialState = this._deserializeState(genesis.initialState)`、`this.confirmedState = this._cloneState(this.initialState)`；
  - 内部辅助：`_cloneState(s)`（`this.engine.cloneState ? this.engine.cloneState(s) : cloneDuelState(s)`）、`_deserializeState(b)`（`this.engine.deserializeState ? ... : deserializeCoreState(b)`）、`_stateRoot(s)`（`this.engine.stateRoot ? ... : duelStateRoot(s)`）。
- 第 99–109 行：`payloads` 与 `commits` 数组由 `[0, 1].map` 改为 `Array.from({ length: this.playerCount }, (_, pid) => ...)`；第 110 行 `commits.length === 32` 判断改为 `commits.length === this.playerCount && commits.every(c => c.length === 32)`，并调 `computeCommitRoot(this.sessionId, header.epoch, commits, this.playerCount)`；第 118 行 `computeRevealRoot(payloads)` 改为 `computeRevealRoot(payloads, this.playerCount)`。
- 第 125 行：`this.engine.execute(this._cloneState(this.confirmedState), { epoch: header.epoch, k: this.k, playerPayloads: payloads })`；第 134、147 行 `cloneDuelState` 改 `this._cloneState`。
- 第 150–156 行确认块记录与返回值：在 `block` 对象与 `return { ok:true, block, finished, winner, resultCode }` 中保留并补充 `finished: !!exec.finished`、`events: Array.isArray(exec.events) ? exec.events : []`、`mgResults: Array.isArray(exec.mgResults) ? exec.mgResults : []`、`winnerSeat: typeof exec.winnerSeat === 'number' ? exec.winnerSeat : 255`、`commits`（原 `block` 未存 `commits` 数组——本设计在 `block` 中显式补上 `commits: commits.map(c => c.slice())` 供广播 `cblock` 的 `commitsHex` 与账本重放使用）。`this.blocks` 数组中的每项存 `{ epoch, view, headerBytes, header, hash, payloads, commits, stateRoot, finished, winner, winnerSeat, resultCode, events, mgResults }`（只在内存使用，不进 canonical 状态根）。
- `predict`（`:183-189`）与 `getRenderState`（`:197-205`）：`cloneDuelState` → `this._cloneState`、`duelStateRoot` → `this._stateRoot`；`applyDuelFrame` 在 `this.engine.applyFrame` 存在时调用引擎方法（注意引擎 `applyFrame` 期望的 `frameInputs` 形状与旧 duel `predict(frameInputs)` 不同——`ChainPartySession` 不直接依赖 `ChainClient.predict` 做棋盘预测，而是使用 §5.5 的 overlay 重放；保留 `predict` 方法仅为接口兼容）。

### 9.2 `src/chain/party-worker-core.js`（`PartyWorkerHost`，加入 `BROWSER_CHAIN_FILES`）

把 Worker 内全部核心逻辑放在 `src/chain/party-worker-core.js` 的纯 JS 类 `PartyWorkerHost` 中（不直接访问 DOM、`window`、`WorkerGlobalScope` 全局对象，全部通过构造参数注入，使其可在 **Node 单测/集成测试**中实例化 4 个宿主互连跑完整链，也能在真实 Web Worker 里跑）：

构造参数：
```js
{
  postToMain,            // (msgObj) => void：Worker 发往主线程的消息回调
  clock = () => performance.now(), // 单调毫秒时钟（测试可注入假时钟）
  setIntervalFn, clearIntervalFn, // 默认可注入 Worker 全局 setInterval/clearInterval
  verify = pureVerifyBytes,       // 内部自动包一层 makeCachedVerify 共享缓存
}
```

职责与内部状态：
1. **会话模式**：`mode` 为 `'online' | 'local'`（线上托管会话 vs 本地同屏无托管会话）。
2. **矿工实例集合** `miners: Map<minerId, { runtime, seed, keyPair, endpointKey, isFallback }>`：
   - 本页可能运行 0、1 或多个矿工实例（线上：0 个矿工的纯玩家/观战页、或 1 个本 peer 原生矿工 + 房主若干补位矿工；本地同屏：固定 4 个矿工实例且全部 `isFallback: true`，`independentMiners = 0`、`localMiners = 4`，UI 如实显示“本地同屏 4 矿工（同一浏览器内）”）。`independentMiners` 定义为 `miners` 中 `!isFallback` 的实例数，`fallbackMiners` 为 `isFallback` 的实例数。
   - 每个矿工实例有自己的 `MinerRuntime`、随机生成的 32B `seed`（**在 Worker 内生成并保管，绝不出 Worker**——除 `genesis` 中公钥与签名外，私钥 seed 永不写入任何出站消息！）。创世启动阶段（线上由 `startWithGenesis` 消息携带已集齐 ≥3 矿工签名的完整 `genesisBytes` 触发；本地同屏由 Worker 自建创世流程在本 Worker 内对全部 4 个本地矿工签名组装，≥4 满足 ≥3 门槛，本地 `rulesHash` 同样为 `PARTY_RULES_HASH`、矿工奖励 `rewardPerEpoch = 0`、无银行托管）：线上模式下本页每个本地矿工实例在 Worker 内用私钥对 `encodeGenesisPreimage(genesisFields)` 签名（64B sig），经外层信封 `{ __pc: 1, k: 'gsig', sid, minerId: m.id, sigHex }` 定向发给委员会全部矿工 `ownerPeerId` 并本地注入聚合器。收集签名后先验每个 `sig`（`verify(genesis.miners 中对应 pubkey, genesisPreimage, sig)`）并筛选 `minerId` 互不相同的前 4 个以内有效签名，组装完整对象 `const genesisBytes = encodeGenesis({ ...genesisFields, minerSigs }); const genesis = decodeGenesis(genesisBytes);`（`decodeGenesis` 返回标准字段与精确 `.preimage` 切片），再调 `verifyGenesis(genesis, cachedVerify, 3)` 且核对 `blake3(genesis.preimage)` hex 等于银行激活返回的 `genesisHashHex`（本地模式核对本地计算的 `blake3(preimage)`），全部通过才用该 `genesis` 对象构造并启动本页矿工 `MinerRuntime`（同一 `genesis`/`genesisBytes` 也保存在 Worker 内存供响应 `csyncRes.genesisHex` 与 `ChainClient` 初始化复用）。任一验证失败：丢弃并报错提示，绝不启动。
3. **玩家槽位驱动器** `players: Map<pid, { seed, publicKey, sign, driverState, pendingBoardOps, maskRing }>`：
   - 本页控制的所有 `pid`（线上真人页 0 或 1 个，本地同屏 `0..R-1` 个）各自持有私钥 seed（主线程从本地派生后通过初始化消息一次性发给本页 Worker）。`sign` 用 `keys-pure.js` `signBytes(seed, msg)`。玩家签名只签 `protocol.js` 的 commit/reveal 前像与银行 `SessionFeeRecord` 前像。
   - `ChainClient` 实例（一个共享验证器即可验证所有 `pid` 看到的同一条主链：`chainClient = new ChainClient({ genesis, verify: cachedVerify, minerPubKeys, engine: partyEngine, onAnomaly })`）。
4. **乐观渲染状态计算** `computeRenderState()`：
   - 从 `chainClient.confirmedState` 克隆出 `ps`，然后按帧序列应用本地未确认输入（简化而忠实的 overlay：对本页最新尚未确认的小游戏输入用最新 `maskRing` 对当前 `ps` 步进 `min(N, k)` 帧或按自上次确认块以来经过的墙钟折算 `elapsedFrames = clamp(floor((nowMs - lastConfirmAtMs) / (1000/60)), 0, k*2)` 帧，用本端最新 `mask` 对本端座位步进小游戏，棋盘相位只对本地 `SELF_HOST`/乐观落点提示做展示——**关键原则**：棋盘不乐观预执行改变回合/金币/位置的 `rollDice`（避免落点宝箱/陷阱随机构成的回滚跳动与错误音效！棋盘 `state` 只在确认块到达时更新，客户端用本地 CSS/动画过渡骰子点数表现，落点事件在确认后播放）；**小游戏相位**用本地最新 mask 在克隆的 `mgSim` 状态上步进若干帧得到流畅的本地角色即时位移/按键响应，远端玩家位置按当前已确认 `mgSim` 插值渲染）。
   - 这样设计既保证 60fps 手感（小游戏自机角色 60fps 跟随按键），又把回滚不一致限制在纯表现层（位置微调），永远不会出现“预测赢了一局结果链上输了还发了庆祝动画和派奖”的严重体验事故。写为明确设计决策，并在 UI 上用“链确认中 / 已确认”细微状态点提示。

5. **自动结算触发（线上 `mode === 'online'`）**：
   - Worker 在 `chainClient` 确认到 `finished` 区块（`block.finished === true`，`exec` 在本地重放得出与 header 一致的 `stateRoot`，且本机拿到对应 `EndBlock`）后，收集结算包：
     - `endBlockHex`：优先取本机本地矿工 `node.endBlockFinal`（字节转 hex）；若本页不是矿工（纯玩家页没有 `endBlockFinal`），从收到的 EndBlock 广播/转发信封中获得——矿工 `MinerNode` 的 `_startEndBlock` 与 EndBlock 合并会通过 `this.send(partial/final)` 经矿工 `MeshChainTransport` 发给其他 3 个矿工（走 `cfrag`），而纯玩家页的 `ChainClient` 只看区块头不会自动收到 EndBlock！
       - **解决方案（定稿）**：矿工宿主页在本地矿工产生或更新最终 EndBlock 时（`node.onEndBlock` 回调及 `Done` 状态轮询发现 `node.endBlockFinal` 非空）向全部会话真人 `ownerPeerId` 广播**轻量**信封 `{ __pc: 1, k: 'cend', sid, endBlockHex }`（只含 32B/64B 级小负载：99B+1+4×65 = 360B 的 EndBlock 编码约 720 hex 字符 ≈ 800B JSON，远低于 32KB `maxRelayBytes`；**绝不**把全链 `headersHex` 塞进 `PartyMesh` 信封，避免走 relay 时超 `maxRelayBytes` 被拒）。
       - 各接收端（含纯玩家页）收到 `cend` 后，用本地 `ChainClient` 已验签的连续确认块 `chainClient.blocks.slice(0, decodedEndBlock.lastEpoch + 1)` 在本地组装结算材料（缺块先用 `csyncReq`/`csyncRes` 补齐）：`blocks`（每块 `{ headerHex, payloadsHex, commitsHex }`）与 `rewards`（按各确认块 `header.proposerId` 累计 `epochs`，`amount = String(epochs * BigInt(params.rewardPerEpoch))`，按 `minerId` 升序排列，并在提交前用 `computeRewardsRoot` 自验等于 `decodedEndBlock.rewardsRoot`，不等说明本地奖励累计有误则不发送继续核对）。随后通过 HTTPS `POST /api/chain/bank/session/:id/settle` 提交（走 HTTP body 上限而非 P2P relay 上限）。
       - 这样结算 POST 只在真正要提交时通过 **HTTPS fetch** 发给 ChainBank（`maxSettleBodyBytes` 8MiB 足够装几千个 headers），完全不经过 32KB 限制的 P2P relay 通道！同时每个真人页（以及观战页）收到 `cend` 或本地确认 finished 块后，各自独立检查本地 `ChainClient` 已完整连续持有 `0..lastEpoch`（不齐就发 `csyncReq` 拉齐），然后调 `POST /api/chain/bank/session/:id/settle`——服务端 `LedgerService.settleSession` 幂等（`duplicate: true` 直接返回已结算结果不重复派款），任何一人先到即完成，多页并发安全。

6. **Worker 与主线程消息协议（`postMessage` 信封 `t` 字段）**：
   - 主线程 → Worker：
     - `init`：`{ t:'init', sessionKind: 'online' | 'local', myPlayerSeeds: { [pid]: hex32 }, myPids: number[], memberPeerIds: string[], myPeerId: string, params: paramsObject, rules?: object }`。Worker 收到后只初始化玩家签名器（按 `myPlayerSeeds` 为每个本页 `pid` 建 `sign`）与空容器，**此时还不创建矿工实例**（因为委员会 `minerSlots` 可能尚未分配下来）。
     - `assignMiners`：`{ t:'assignMiners', slots: [{ id: 0|1|2|3, isFallback: boolean, endpointKey: string }] }`（本页需要在本 Worker 内运行的矿工席列表——线上为 0 或 1 个本 peer 原生矿工席 + 房主若干补位席；本地同屏为全部 4 席 `isFallback: true`）。Worker 对 `slots` 中尚未建实例的每个 `id` 在 Worker 内用 `crypto.getRandomValues` 生成随机 32B 矿工私钥 seed（**私钥只在 Worker 内存，绝不出 Worker**），创建对应 `VirtualMinerMesh` 并注册进 `MinerBusRouter`，然后回复主线程 `{ t:'minerKeys', miners: slots 对应的 [{ id, pubkeyHex, endpointKey, isFallback }] }`（只回公钥与路由元信息）。重复 `assignMiners` 对已有 `id` 幂等保留原密钥实例（续链切换新委员会时若 `id` 复用但公钥需全新，则先发 `resetMiners` 关闭旧矿工实例并清空后重新 `assignMiners` 生成全新密钥）。
     - `startWithGenesis`：`{ t:'startWithGenesis', genesisHex }`（银行激活且创世矿工签名集齐后的完整 `encodeGenesis` 字节 hex；Worker `decodeGenesis` 并校验 `verifyGenesis` 与初始根、哈希匹配后启动矿工与玩家驱动器）。本地同屏模式则由 Worker 直接自建创世并 `collectGenesisSigs` 收集本 Worker 内全部 4 个本地矿工签名（≥4 ≥ 3，自签自验自足）后启动，无需外部协调（主线程只传 `roster`/`seed`/`settings`）。
     - `inFrag`：`{ t:'inFrag', toEp, fromEp, env }`（主线程收到的 `cfrag` 按 `toEp` 转交）。
     - `inPtx`：`{ t:'inPtx', payloadHex }`（主线程收到的 `ptx`）。
     - `inBlock`：`{ t:'inBlock', rec }`（主线程收到的 `cblock`）与 `inSyncRes`：`{ t:'inSyncRes', records }`（`csyncRes`）。
     - `act`：`{ t:'act', op, payload }`（棋盘动作或 `dismissResult`）。
     - `mgInput`：`{ t:'mgInput', input, mask, nowMs }`（`sendMgInput` 调用）。
     - `maskSample`：`{ t:'maskSample', pid, mask, atMs }`（rAF/定时采样）。
     - `signFee`（P1 勘误已述）：`{ t:'signFee', requestId, sessionIdHex, pid, entry, context }` —— Worker 内核对 `kind`/`amount`/`nonce`/`pubkey`/`partyStateRoot` 后签名 `feeRecord`，结果经 Worker→主线程 `feeSignResult` 回传（主线程不签 feeRecord、不缓存链私钥）。
     - `requestSync`：`{ t:'requestSync', fromPeerId? }`（`main.js` 的 `resendSync` 调用映射：触发 `csyncReq` 与向指定 peer 回复本地已有区块）。
     - `peerLeft`：`{ t:'peerLeft', peerId }`（主线程 `handlePeerLeft` 调用：记录离线 peer，触发本地 `SELF_HOST` 提交以接管该座位；若该 peer 是房主补位矿工 owner 或原房主，由 `ChainPartySession` 顶层决定是否触发续链协调）。
     - `continueFrom`（续链用）：`{ t:'continueFrom', newGenesisHex, fromEpochStateHex }`（用新创世状态重启本页链实例，见 §10.8 续链流程）。
     - `destroy`：`{ t:'destroy' }`：停止 `PartyWorkerHost` 的唯一 `setInterval`，对每个本地矿工 `MinerRuntime` 调用 `rt.close()`，清空 Worker 内矿工/玩家私钥 seed 引用与全部映射；薄入口收到后调用 `self.close()` 关闭 Worker。
   - Worker → 主线程：
     - `minerKeys`：`{ t:'minerKeys', miners:[{ id, pubkeyHex, endpointKey, isFallback }] }`
     - `outboundTo`：`{ t:'sendTo', toPeerId, msg }`（`cfrag`/`ptx`/`gsig`/`cblock`/`csyncReq`/`csyncRes`/`cend`/`csyncChain` 等已包装好的 `__pc:1` 外层对象；主线程直接 `mesh.sendTo(toPeerId, msg)`）。
     - `broadcast`：`{ t:'broadcast', toPeerIds, msg }`（Worker 指定收件人列表，主线程逐个 `mesh.sendTo`，避免依赖 `sendBroadcast` 把链消息发给未初始化链的路人）。
     - `feeSignResult`（Worker 内签费回包）：成功 `{ t:'feeSignResult', requestId, pid, ok:true, feeRecordHex }`；拒签 `{ t:'feeSignResult', requestId, pid, ok:false, error }`（只回 `feeRecord` 字节 hex，绝不回私钥/seed）。
     - `update`：`{ t:'update', snapshot }`：`snapshot` 实际字段为 `{ renderCoreState, mg, mgResult, phaseLabel, epoch, confirmedEpoch, view, minerPhase, frozenReason, minerDebug?, isPredicted, confirmedRootHex, finished, resultCode, winnerId, winnerSeat, localMinerCount, localMinerStarted, localMinerRuntimeCount, localIndependentMinerCount, localFallbackMinerCount, anomaly, needsSync, bankSettled, logicFrame, confirmedNonEmptyPayloadCounts, recentBlocks }`（字段名以本定稿勘误为准，Worker 端 `localIndependentMinerCount`/`localFallbackMinerCount` 对应在线独立矿工数/补位数）。其中诊断数组 `minerDebug`（每元素 `{ id, phase, view, epoch, chainLen, lastRejectReason, frozenReason, finished }`）**仅在 dirty 快照或距上次附带 ≥500ms 的周期快照中附带**，普通 50ms 心跳快照省略该键以避免 20 次/秒重复克隆诊断数组；主线程 `ChainPartySession._handleWorkerUpdate` 在快照未携带 `minerDebug` 时沿用上一次缓存值供 `debugStats()` 读取。其余标量（含 `frozenReason`）每次快照均附带：
       - `renderCoreState`：用于渲染的 `GameCore.state` 纯 JSON 深拷贝（确认状态 + §9.2 小游戏本地 overlay；不含类实例，直接传给 `drawBoard` 等现有渲染器）。
       - `mg`：与 `local-session.js:56-59` 完全同构的对象——不在小游戏时为 `null`；在小游戏时为 `{ id: mgId, index: ps.core.minigame.index, meta: MINIGAMES[mgId] || null, snapshot: pure.getSnapshot(ps.mgSim.state) }`（`mgId = ps.mgSim ? ps.mgSim.id : (ps.core.minigame && ps.core.minigame.id)`；若 overlay 正在步进小游戏则用 overlay 后 `mgSim.state` 的 `getSnapshot`）。`party.js:315-325` 读 `mg.id`/`mg.index`/`mg.meta`/`mg.snapshot.t` 与 `minigame-view.js:450-457` 读 `mg.snapshot`/`mg.id` 完全匹配。
       - `mgResult`：与 `local-session.js:169-177` 同构的最新确认小游戏结算对象 `{ id, title, icon, ranking, rewards, finished, winnerId }` 或 `null`（由最近一个含非空 `mgResults` 的确认块更新，或在 `mgResult` 对应的 `core` 已进入新小游戏时清空；`dismissResult` 在主线程置 `null`）。
     - `events`：`{ t:'events', events, kind: 'confirmed' | 'toast' }`：确认块产生的游戏事件（驱动 SFX 和浮字）或提示文本。
     - `settle`：`{ t:'settle', sessionIdHex, endBlockHex, rewards, headersHex }`：Worker 已准备好结算材料请求主线程调 HTTP `POST /settle`（放在主线程调 HTTP 便于复用 `Api` 类与 token 管理，Worker 不直接持有房间 bearer token！安全边界干净）。
     - `chainDone`：`{ t:'chainDone', resultCode, winnerSeat, winnerId, sessionIdHex }`：链终局通知（主线程据此显示结算横幅、等待银行派奖结果 `chain-bank` 房间消息更新天梯/积分 UI）。

### 9.3 `ChainPartySession`（`public/js/game/chain-party-session.js`）接口契约

`ChainPartySession` 是主线程侧实现现有 UI 会话契约的门面类，完全替代链模式下 `OnlineHostSession`/`OnlineGuestSession`/`LocalSession` 的位置。它管理一个共享或独占的 `Worker`（每页面每活跃会话 1 个 Chain Worker；同一页面同时只有一个活跃对局，会话销毁时终止 Worker 或复位复用——采用**每个 `ChainPartySession` 实例持有 1 个专属 Chain Worker**，`destroy()` 时 `worker.terminate()`，简单无跨局状态污染；`?chain=0` 旧会话不会创建 Chain Worker，因此同时最多 1 个 Chain Worker）。

构造选项：
- 线上：`{ mode: 'host' | 'guest', mesh, myPeerId, peers, botCount, settings, getInput, api, roomId, chainSessionContext?, onAutoSettle? }`（`mode: 'host'` 表示本端是房主协调员，与链权威无关；`mode: 'guest'` 表示非房主或观战者；`myPeerId` 保留给 `party.js` 观战判断）。
- 本地：`{ mode: 'local', localCfg, getInput, api }`。`localCfg` 字段与 `local-session.js:24` 完全一致：`{ humans = ['玩家1'], bots = 0, settings = {} }`（`humans` 是本地人类**显示名**字符串数组，`bots` 是机器人个数参数名，不是 `botCount`），`getInput(idx)` 接收整数输入方案下标 `0..3`（`input.js:46` `inputFor(idx)`，`local-session.js:127` 用 `hi % 4` 作为传给 `getInput` 的 `scheme` 值）。

必须实现的属性与方法（按 `main.js`、`ui/party.js`、`ui/replay.js` 实际引用逐一核对，全部覆盖）：

| 成员 | 契约行为 |
| --- | --- |
| `mode` | `'local'`（本地同屏）、`'host'`（线上房主）、`'guest'`（线上非房主/观战）——与 `party.js:272,273,342,421,422,503,508,514,675-678` 分支完全兼容 |
| `isChainNative` | 恒为 `true`（`main.js` 用此标志跳过旧房主 checkpoint 上传与 `_maybeReportLadder` 手动天梯上报，见 §9.4） |
| `myPeerId` | 本端 `peerId`（本地可为 `null` 或 `'local'`） |
| `state` | getter：返回最近一次 Worker `update` 的 `renderCoreState`（`GameCore.state` 形状；启动未完成时可为 `null`，`party.js:47` 已对 `st` 为 null 做保护） |
| `mg` | getter：直接返回最近一次 Worker `update` snapshot 里的 `mg`（`null` 或 `{ id, index, meta, snapshot }`，与 `local-session.js:56-59` 完全一致，`party.js:294-325` 与 `minigame-view.js:450-457` 直接消费） |
| `mgResult` | getter/字段：返回最近一次 Worker `update` snapshot 里的 `mgResult`（`null` 或 `{ id, title, icon, ranking, rewards, finished, winnerId }`）；`act('dismissResult')` 在主线程立即把本地 `_dismissedMgResultKey` 记录并置 `this._mgResultOverride = null`，后续 `update` 若携带同一个未变化的小游戏结果不重复弹出（直到新的小游戏 `id`+`index` 结算到来再显示） |
| `replay` | 数组，按确认块追加本地重放帧摘要（复用 `appendReplayFrame`（`src/shared/` 或 `public/js/game/` 内现有函数，import 其现有模块）——每确认一个块提取本 epoch 关键帧或状态快照追加并遵守 `REPLAY_MAX_FRAMES` 上限，使终局回放按钮 `s.replay.length > 1`（`party.js:685`）可用） |
| `sourceMode` | 回放模式下使用的来源模式标记（非回放会话为对应 `mode`） |
| `controlledIds()` | **必须返回 `Set`（`party.js:450` 与 `:531` 调用 `controlled.has(...)`，`online-session.js:86`、`local-session.js:61` 均返回 `Set`）**：线上若存在座位 `s` 满足 `core.players[s].id === myPeerId` 且 `!core.players[s].isBot` 则返回 `new Set([myPeerId])`，否则 `new Set()`（观战为空集）；本地同屏返回所有本页本地人类座位 `seat < R` 且 `!core.players[seat].isBot` 的 `new Set(ids)` |
| `act(op, payload = {})` | 支持 `'roll'`、`'useItem'`、`'shopBuy'`、`'dismissResult'`（另支持本地可选 `'selfHost'`）：`'dismissResult'` 仅本地更新 `_mgResultOverride` 并触发 `'update'`（不发链 TX）；其余通过校验（`controlledIds().size > 0` 且未终局）后发给 Worker 写入**对应 `pid`** 的 `pendingBoardOps`（线上固定为本端真人座位 `myPid`；本地按当前行动座位 `seat = state.currentSeat` 确定 `ownerPid = seatMap[seat]`，只写该槽位队列，多本地人类绝不串槽），并立即触发一次本地按钮节流反馈，返回 `true` |
| `sendMgInput(input, now = 0, force = false)` | 供 `party.js:350` 每帧调用：复用 `shouldSendMgInput` 节流判断（从 `online-session.js` 已 import 的同名纯函数或内联同样节流逻辑），把 `{ input, mask, nowMs }` 发给 Worker 并记录本地 mask 采样，返回 `true`（本地输入已被接收） |
| `on(event, fn)` / `off(event, fn)` | 轻量事件发射器，支持 `'update'`、`'toast'`、`'sfx'`（严格对应 `main.js:255-264` 订阅的三个事件名） |
| `handleMessage(from, data)` | 对 `data && data.__pc === 1` 直接忽略（链外层消息已由主线程 `PartyMesh.subscribe` 桥统一处理）；其他消息忽略 |
| `resendSync(fromPeerId)` | 通知 Worker 发 `csyncReq` 拉缺口；若传 `fromPeerId` 且本页有区块则向该 peer 定向发一份区块同步包（兼容 `main.js:714,814` 调用） |
| `handlePeerLeft(peerId)` | 把 `{ t:'peerLeft', peerId }` 发给 Worker：Worker 将其加入离线 peer 集合并触发一次 `csyncReq`（确认链本身有无缺口）。离席玩家的链上输入接管**不依赖任何他人代签 `SELF_HOST`**（`TX_REVEAL` 只接受本人链私钥签名，其他 peer 无法替离线者伪造 `SELF_HOST` payload），而是由 `PartyEngine` 内建的确定性超时自动代打机制（§5.3c，`turnTimeoutFrames` 默认 360 帧 = 6s 逻辑）在无人类成功动作时自动用 `bot-policy` 推进该座位回合、小游戏按 `mask=0` 跑完固定时长——因此离线绝不卡死链。若离线的是矿工 `ownerPeerId` 导致在线矿工可能跌破 3 个（quorum 风险），主线程触发 `csyncReq` 拉取链上最新确认进度；若链进入 `FrozenAudit` 或持续 `continueMinIdleMs` 无新确认块，则按 §10.8 由新房主协调续链迁移 |
| `destroy()` | 幂等：终止 Worker、取消 `PartyMesh.subscribe` 订阅、清除本地计时器、移除房间 `chain-bank` 消息回调钩子 |

### 9.4 `main.js`、`ui/lobby.js`、`ui/home.js` 默认切换与旧权威路径隔离

- `public/js/ui/lobby.js` 房主开局入口（`startOnlineParty`，`:217-233`）：默认 `new ChainPartySession({ mode: 'host', ... })`；当 `isChainDisabledByUrlOrStorage()`（URL 含 `?chain=0` 或 `localStorage.pummel_chain_disabled === '1'`）时走旧 `new OnlineHostSession(...)`。房主开局前若任一真人 `account` 余额低于 `stakePerPlayer + feeCreate`（房主）或 `stakePerPlayer`（其他真人），客户端先调 `POST /api/chain/bank/faucet` 领取日补给，仍不足则提示补充积分并中止开局（金库本身承担 `rewardBudget` 矿工预算，玩家不需要承担矿工预算，因此金库初始 1 亿与 `welcomeGrant` 10000 正常足够大量对局）。`ChainPartySession` 内部经历 `'preparing'`（注册/绑链钥、`session/request`、收集 fee 签名与矿工公钥、账本 `activate`、矿工创世签名与开局）→ `'playing'` → `'settling'` → `'done'` 阶段；`state` 在创世启动后立即可用。准备阶段失败（如某玩家超时未签 fee、余额不足、激活失败）：清理本地会话资源并提示原因、返回大厅，**绝不开启账本未激活的链对局**；线上关闭链调试统一使用 `?chain=0`。
- `public/js/ui/home.js` `launchLocal`（`:315-328`）：默认 `new ChainPartySession({ mode: 'local', localCfg: app.localCfg, getInput: ... })`；`?chain=0` 时保留旧 `new LocalSession(...)`。本地同屏在 Worker 内自建创世（4 本地矿工签名、自验证、无银行托管、`rewardPerEpoch = 0`、`feeCreate = 0`、`stakePerPlayer = 0`、109B feeRecord 仍按 `signFeeRecord` 用各本地槽位派生私钥正常签名生成——金额为 0 合法：`toAmount(0)` 允许非负整数），开局即可进入棋盘。
- `public/js/ui/lobby.js` 与 `public/js/main.js` 的 `_startGuestSession`（`main.js:871-881`）与房间长轮询消息分发：
  - 链会话唯一的房间级通知通道是服务端 `rooms.addMessage(room, null, null, 'chain-bank', payload)`（经现有房间长轮询 `poll` 下发给全房，payload 为轻量对象 `{ subtype, sessionIdHex, status, ... }`，`subtype ∈ 'prepare' | 'activated' | 'settled' | 'cancelled' | 'expired' | 'continued' | 'continue-prepare'`）。`main.js` 处理长轮询消息时识别 `msg.type === 'chain-bank'` 并调用 `this._handleChainBankNotice(msg.data)`，不走普通游戏消息分发。
  - `_handleChainBankNotice` 在非 `?chain=0` 客户端的行为：`subtype === 'prepare'` 时若本端当前不是该 `sessionIdHex` 的 `ChainPartySession`（即还在大厅未进对局，或是另一局旧链会话），立即以 `mode`（`room.hostPeerId === myPeerId` 为 `'host'` 否则 `'guest'`）创建 `ChainPartySession` 进入 `'preparing'` 并拉取 `GET /session/:id` 参与签名/矿工公钥上报；`subtype === 'activated'` / `'continued'` 时若本端还没有对应新 `sessionIdHex` 的链会话也立即创建加入；`subtype === 'settled' | 'cancelled' | 'expired'` 转发给当前 `session.handleBankNotice(data)` 更新结算/退出状态。同时在房主本地 `ChainBank` 会话记录里存有 `roomId` 与当前活跃 `sessionIdHex`，并提供显式查询路由 `GET /api/chain/bank/active-session?roomId=<roomId>`（与 `/session/:id` 不同前缀层级，永不冲突；返回该房间当前最新非终态或最近活跃的链会话摘要，无活跃会话返回 `{ ok: true, session: null }`），供客户端 `_tryResume` 刷新恢复与迟入房发现正在进行的链会话。
  - 链会话存在期间，`main.js` 对旧房主权威同步消息（`OnlineGuestSession` 的 `state`/`welcome` 快照、`resumeState` 等）不喂给 `ChainPartySession`（`ChainPartySession.handleMessage` 本身忽略一切非链数据，`main.js` 在 `this.session && this.session.isChainNative` 时不调用旧 `_startGuestSession` 也不把 `data.k === 'state'` 类快照转发进链会话；需要本端加入链会话的触发只来自 `chain-bank` 通知或 `active-session` 查询，不与旧房主同步并行）。`?chain=0` 时 `_handleChainBankNotice` 全部忽略，旧 `_startGuestSession` 照常运行。
- `main.js` 旧房主 checkpoint 与手动天梯跳过：
  - `_queueCheckpoint`（`:399-409`）与 `_flushCheckpoint`（`:411-429`）开头条件加 `|| (s && s.isChainNative)` 直接返回；`session.on('update')` 回调里 `:265-266` 调用 `_queueCheckpoint`/`_maybeReportLadder` 处也加 `!session.isChainNative` 守卫（双保险）；`_maybeReportLadder`（`:542` 起）开头加 `if (s && s.isChainNative) return;`。链会话的天梯**只由服务端 `ChainBank` 在账本 `settle` 成功后写入**（§10.7），前端不再 POST 旧天梯接口，杜绝双写与房主篡改。
- `main.js` `pagehide`（`:450-464`）与刷新恢复：链会话刷新时 `_isResumable()` 与 `api.beaconLeave()` 保持现有房间座位保留语义；刷新重进 `_tryResume` 恢复房间 token 后，若 `?chain=0` 未开启则调 `GET /api/chain/bank/active-session?roomId=<roomId>`：若返回的会话 `status === 'active'`（或 `pending` 且未过期），自动创建 `ChainPartySession` 重新加入：通过 `GET /api/chain/bank/session/:id` 拿 `genesis` 参数与 `initialState` 本地重建校验，通过 P2P `csyncReq`/`csyncRes` 向在线 peers 拉取从 epoch 0 开始的区块（并可顺带从服务端 `POST /sync-blocks` 前缀缓存取已验证块——给服务端也补一个只读 `GET /api/chain/bank/session/:id/blocks?fromEpoch=<n>` 返回服务端已验证连续前缀中 `epoch >= fromEpoch` 的前 100 块（HTTPS 传输无 32KB 限制），双通道拉块更快且不依赖某个特定矿工在线），`ChainClient` 从 `initialState` 逐块重放验证追平（完全 trustless），随后恢复本端 `pid` 的 commit/reveal 与输入。若此时链已到 `FrozenAudit` 且 quorum 不足，进入 §10.8 续链流程由当前新房主协调迁移。注意该只读 `/blocks` 路由的 `fromEpoch` 校验整数 `0..1000000`，每批最多 100 块，响应 `{ ok, nextEpoch, blocks: [...] }`，普通房间成员可读（区块本来就是全网公开数据）。

---

## 10. 链身份密钥、服务端 `ChainBank` 与账本 WAL 规范

### 10.1 真人链身份派生与服务端绑钥（防冒领）

1. **浏览器端链身份 seed 派生**：
   - `playerSecret` 格式已核实为 `IDENTITY_SECRET_RE = /^[A-Za-z0-9_-]{32,64}$/`（`src/shared/identity.js:16`，base64url 风格字符串，**不是 hex**），因此派生时对 UTF-8 字符串字节做哈希（不做 `hexToBytes`）：
     `chainSeed = blake3(concatBytes(utf8('pummel-chain.identity.v1\n'), utf8(playerSecret)))`（精确 32B 输出，作为 Ed25519 seed），`keyPair = keyPairFromSeed(chainSeed)`，`chainPubkeyHex = keyPair.publicKeyHex`（统一 64 位小写 hex；`keyPairFromSeed` 返回对象含 `seed`/`publicKey`/`publicKeyHex`/`privateKey`，直接用 `bytesToHex(keyPair.publicKey)` 亦可）。
     同一 `playerSecret` 永远派生同一 `chainSeed` 与 `chainPubkeyHex`（刷新、重启或用户在新标签页用同一身份码恢复身份后链账户不变），且链私钥与登录 secret 经域分离单向隔离。**`chainSeed` 永不上传任何服务端接口**（`register-key` 传的是用户登录用的原始 `playerSecret` 供服务端 `IdentityStore.authenticate` 校验，不传派生出的链私钥）。
   - 本地同屏各槽位链密钥（不用于银行托管，但需要不同 `pubkey` 组成合法创世）：本机首次在 `localStorage` `pummel_local_chain_root_v1` 存一个自行生成的 64 位小写 hex 字符串 `localRootHex`（`bytesToHex(crypto.getRandomValues(new Uint8Array(32)))`），令 `rootBytes = hexToBytes(localRootHex)`，第 `h` 个本地槽位链 seed 为 `blake3(concatBytes(utf8('pummel-chain.local-slot.v1\n'), rootBytes, Uint8Array.of(h)))`（32B，各槽位公钥两两不同）。
   - 线上链开局要求每个真人座位玩家在服务端有注册身份（`IdentityStore.authenticate(playerId, playerSecret)` 返回非空）：客户端启动时 `main.js:477` `ensureIdentity()` 已对普通用户做身份注册/恢复并保存 `playerSecret`；若某真人 peer 尚未注册身份，房主发起 `session/request` 会收到 `409 PLAYER_NOT_REGISTERED`（`ChainBank` 提前用 `identity` 存储检查或由各真人 `register-key` 时拒绝并在 `GET /session` 给出未就绪名单），前端在开局前自动引导未注册真人完成既有注册流程（`ensureIdentity`）并自动重试，不静默跳过。纯离线无服务端 API 环境只能玩本地同屏链（`mode: 'local'`，不访问任何银行接口），在线链必须有可用服务端 API。
2. **服务端绑定 `playerId ↔ chainPubkey`**：
   - 接口：`POST /api/chain/bank/register-key`，请求 JSON `{ playerId, playerSecret, chainPubkey }`（`chainPubkey` 为 64 hex 字符）。
   - 鉴权双校验：
     a) `IdentityStore.authenticate(playerId, playerSecret)` 返回非空记录（证明调用者确实掌握该 `playerId` 的身份 secret）；
     b) 若请求携带有效 Bearer 房间 token（`authenticate(req, {body})` 尝试解析成功），校验其 `peer.playerId === playerId`（不强制必须已在房间内，便于进房后或大厅内提前绑钥；携带 token 时必须一致）。
   - 校验通过后调用账本层 `bindAccountKey({ playerId, chainPubkey })`：
     - `chainPubkey` 必须是合法 32B 公钥 hex（`normPubkey` 规则）。
     - 若该 `playerId` 已绑定同一 `chainPubkey` → 幂等返回 `{ ok: true, duplicate: true, chainPubkey }`（不重复发新人赠金）。
     - 若该 `playerId` 已绑定**不同** `chainPubkey`（换钥）：仅当该 `playerId` 关联的所有银行账户**当前没有处于 `status === 'active'`（含 `pending` 已请求未过期）的会话**（遍历 `ledger.sessions` 检查 `s.players` 或 `s.funderPubkey` 或 `seatPubkeys` 不含该旧 `pubkey` 参与活跃托管），且距上次绑钥时间超过 `chainBank.rebindCooldownMs`（默认 `60_000` ms，重放持久化 `boundAtMs`）才允许换绑；换绑写新 WAL `bank_account_bind` 事件并同步更新双向索引，旧公钥账户余额保留在旧公钥账户上（**不自动搬移旧余额到新公钥**，防止劫持者换绑掏空余额——换绑只影响后续新会话使用的新公钥与今后 faucet 领取！）。
     - 若 `chainPubkey` 已被**另一个** `playerId` 绑定 → 抛 `LedgerError('KEY_ALREADY_BOUND', ...)`（409），禁止两个账号共用一个链公钥领双份奖。
     - 若该 `playerId` 首次绑定：同一 WAL 批次原子性完成绑定与开户（见 §10.2 `bindAccountKey` WAL 事件设计），并从金库发放**一次性新人启动积分** `welcomeGrant`（配置 `chainBank.welcomeGrant` 默认 `10000`，从金库 `funderPubkey` 转账到该 `chainPubkey` 账户，金库余额不足则跳过赠送但保留绑定并在响应中 `welcomeGranted: 0`——不增发、总账严格守恒；若账户在绑定时已存在（例如重新绑定到旧已有账户公钥）不重复发新人赠金）。
   - 持久化与内存索引（全部由 `LedgerService` WAL 事件流驱动，重启 `_loadWal` 重放即完整恢复）：
     - `LedgerService` 构造器新增初始化：`this.bankFunderPubkey = null`（由 `bank_meta_init` WAL 事件在 `_applyEvent` 中赋值持久化，重启后标识金库账户公钥）、`this.accountBindings = new Map()`（`playerId -> chainPubkeyHex`）、`this.bindingOwners = new Map()`（`chainPubkeyHex -> playerId`）、`this.accountBindingMeta = new Map()`（`playerId -> { chainPubkey, boundAtMs }`）、`this.bankClaims = new Map()`（`claimKey -> { playerId, amount, atMs }`，用于日补给/新人赠金的防重复领取幂等键）。同时 `_applyEvent` 新增 `case 'bank_meta_init'`：`this.bankFunderPubkey = ev.funderPubkey; if (!this.accounts.has(ev.funderPubkey)) this.accounts.set(ev.funderPubkey, { pubkey: ev.funderPubkey, balance: BigInt(ev.initialMint), staked: 0n, reputation: 0 });`（纯幂等重放安全：已有账户绝不重复加 `initialMint`），与 `case 'bank_transfer'`（`from` 减 `amount`、`to` 加 `amount`、有 `ev.claimKey` 时 `this.bankClaims.set(ev.claimKey, ...)`）一起注册进 switch。
     - `_applyEvent` 新增分支（**纯状态应用，绝不验签/查库/算金额/抛业务错**）：
       - `case 'bank_account_bind'`（**单条复合 WAL 事件**，一次原子完成绑定、开户与新人赠金，杜绝多条 `_commit` 之间的崩溃中间态）：事件字段由公共方法预先算好：`playerId`、`chainPubkey`、`previousPubkey`（首次绑定为 `null`，换绑时为旧公钥）、`boundAtMs`、`createAccountBalance`（需要新建账户时为初始余额字符串，账户已存在则为 `null`）、`welcomeTransfer`（需要发新人赠金时为 `{ fromPubkey, toPubkey, amount: String }`，否则为 `null`）。`_applyEvent` 纯状态应用按固定顺序执行：① 若 `previousPubkey` 非空且 `bindingOwners.get(previousPubkey) === ev.playerId` 则 `bindingOwners.delete(previousPubkey)`；② 写 `accountBindings.set(ev.playerId, ev.chainPubkey)`、`bindingOwners.set(ev.chainPubkey, ev.playerId)`、`accountBindingMeta.set(ev.playerId, { chainPubkey: ev.chainPubkey, boundAtMs: ev.boundAtMs })`；③ 若 `ev.createAccountBalance !== null` 则 `accounts.set(ev.chainPubkey, { pubkey: ev.chainPubkey, balance: BigInt(ev.createAccountBalance), staked: 0n, reputation: 0 })`（开户初始余额由公共方法预计算为新人赠金前的 `0` 或指定初值；账户在 commit 前已确认不存在，重放时按 WAL 顺序也只创建一次）；④ 若 `ev.welcomeTransfer` 非空则对 `from` 账户 `balance -= BigInt(amount)`、对 `to` 账户 `balance += BigInt(amount)`。所有金额与账户存在性/余额充足均已在公共方法 `_commit` 前验证，`_applyEvent` 不做业务判断、不抛业务错。该“复合单事件承载多账户原子变动”原则同样用于 `session_continue`（§10.5），保证断电重放要么完整应用整条要么完全未发生。
     - 所有 `bank_*` 新事件都遵守同一铁律：**公共方法在调用 `this._commit(ev)` 之前完成全部校验、余额检查与金额计算，把最终数值算好放进 `ev`；`_applyEvent` 只做 Map/字段赋值与 BigInt 加减并更新守恒累计字段，绝不抛 `LedgerError` 业务异常**（仅对结构损坏的 WAL 抛 `WAL_CORRUPT`）。
   - 顺带加固 `LedgerService._commit`（`ledger.js:82-89`）的落盘顺序：原实现先 `_applyEvent` 再 `fs.appendFileSync`（若磁盘写失败内存已改）。改为：当 `this.walPath` 非空时**先 `fs.appendFileSync(this.walPath, JSON.stringify(event) + '\n')` 成功落盘后再 `_applyEvent(event)`**，最后更新 `this.seq += 1`、`this.events.push(event)`。在“`_applyEvent` 对合法已提交事件绝不抛错”前提下，这个顺序保证“内存状态绝不领先于磁盘 WAL”，重启重放与崩溃前内存状态严格一致。用现有全部账本单测与 WAL 重放测试验证无回归。

### 10.2 金库账户（`funderPubkey`）与总账守恒定义

- 金库账户是 `LedgerService` 中一个普通的 32B `chainPubkey` 账户（由 `ChainBank` 服务端持有其控制 seed，但金库扣款只允许服务端内部 `ChainBank` 方法触发，HTTP 绝不暴露任意转账或金库提款接口！）。
- 金库 seed 来源：配置/文件 `chainBank.treasuryKeyFile`（默认 `data/chain-bank-treasury.json`）。首次初始化时生成随机 32B seed 写入该 JSON 文件（`{ version: 1, seedHex }`，权限 `0o600`），`funderSeed = hexToBytes(seedHex)`，`funderPubkey = keyPairFromSeed(funderSeed).publicKey` hex。重启读取同一文件得同一 `funderPubkey`；若文件损坏或缺失但 WAL 中已有会话记录且记录的金库公钥与新生成公钥不同，启动时从 WAL 的 `bank_meta_init` 事件（首次初始化写入 `{ type:'bank_meta_init', funderPubkey, initialMint }`）恢复/校验 `funderPubkey`——更简单可靠：**`funderPubkey` 直接由持久化 seed 文件派生，并在首次初始化写一条 `bank_meta_init` WAL 事件记录 `{ funderPubkey, initialMint }`**；`_applyEvent` 处理 `bank_meta_init` 时初始化 `this.bankFunderPubkey = ev.funderPubkey` 并一次性创建金库账户 `{ balance: BigInt(ev.initialMint), staked: 0n, reputation: 0 }`（若 `this.accounts.has(ev.funderPubkey)` 为真则不重复创建/加钱——防重启重放重复铸造！）。
  - 初始铸造 `initialMint = config.chainBank.initialTreasuryBalance`（默认 `100_000_000`）内部积分。**全系统唯一的积分源头就是这个一次性初始铸造**（与测试用 `LedgerService` 裸 `account_create` 分开：`ChainBank` 初始化路径只调 `bank_meta_init`，不向 HTTP 暴露 `createAccount`/`deposit`）。矿工奖励账户也由 `ChainBank` 内部创建（余额 `0` 起步，靠出块奖励累积积分）。
  - 日补给（faucet）接口 `POST /api/chain/bank/faucet`：已绑钥玩家每天（UTC 日期 `dayKey`）可领一次 `faucetDaily`（默认 `500`）内部积分，从金库 `funderPubkey` 转出，WAL 事件 `bank_transfer` 带 `claimKey: 'daily:' + playerId + ':' + dayKey` 与 `reason: 'faucet'`；公共方法 commit 前检查 `this.bankClaims.has(claimKey)`（已领则幂等返回 `{ ok:true, duplicate:true }` 不加钱）与金库余额充足；`_applyEvent` 对 `bank_transfer` 执行 `from.balance -= amt; to.balance += amt; if (ev.claimKey) this.bankClaims.set(ev.claimKey, { playerId: ev.playerId || null, amount: String(ev.amount), atMs: ev.atMs })`。
  - 日补给速率限制：接口加 `rateLimit.chainBank` 桶限制（且同一 `playerId` 由 `claimKey` 强幂等，无刷积分漏洞）。

**总账守恒不变量（用于单测、WAL 重放测试与 `/session/:id`/统计自检）**：

定义 `totalLedgerValueV4(ledger)`（精确公式）：
```
sum = BigInt(ledger.feesCollectedTotal || 0n) + BigInt(ledger.slashedTotal || 0n)
    + Σ_{a in accounts} (BigInt(a.balance) + BigInt(a.staked))
for s of sessions:
  if s.status === 'active':
    sum += BigInt(s.escrowRemaining) + BigInt(s.playerPool || 0n) + BigInt(s.feesCollected)
  else if s.status === 'settled' && Number(s.result) === 1: // AUDIT_FREEZE 矿工预算尚未分配完
    sum += BigInt(s.escrowRemaining)   // 仲裁分配后 ledger-arbitration.js:70 把 escrowRemaining 减至 0n
```
- 非 `active` 会话不加 `s.feesCollected`：因为 `s.feesCollected` 所代表的平台手续费只有在 `settle` 时已全额加进 `feesCollectedTotal`（或 `cancel` 时已退款清零 `feesCollected = 0n`），`continued` 会话 `feesCollected` 已随结转清零并搬到新 `active` 会话。
- 冻结仲裁过程状态：`LedgerService` 在 `result === 1` 结算时把 `s.status` 置为 `'settled'`（`ledger.js:279`）并保留 `escrowRemaining`；仲裁案例存于 `s.arbitration` 子对象而不改 `s.status` 枚举，分配 `finalizeArbitration` 时 `ledger-arbitration.js:70` 执行 `s.escrowRemaining -= distributed` 清零托管余额——因此上述公式在冻结→仲裁提议→仲裁完成的全程都精确覆盖剩余托管额。
- 对于旧 duel 会话：`s.playerPool` 为 `0n`，`s.feesCollected` 在 `active` 时等于旧 `feeCreate + feeJoin`，上式与 `tests/chain-ledger.test.mjs:1148-1156` 现有 `totalLedgerValue` **完全等价**（现有守恒测试原样通过）。
- 对于 party 会话（§10.4 规则）：
  - `active` 时，`s.playerPool` 表示玩家奖池未分配负债，`s.feesCollected = s.feeCreate` 表示已扣但尚未转入 `feesCollectedTotal` 的平台手续费负债，`s.escrowRemaining` 为矿工预算未分配余额。
  - 正常/平局/冻结 `settle` 时：`playerPool` 全额派完（`poolPayouts` 总和恒等于 `s.playerPool`），随后 `s.playerPool = 0n`；平台手续费 `feeCreate` 从 `s.feesCollected` 移入 `this.feesCollectedTotal`（`this.feesCollectedTotal += BigInt(s.feeCreate)`，`s.feesCollected` 保留记录值但在非 `active` 状态下不再计入会话托管项——与现有 `totalLedgerValue` 对 `status !== 'active'` 不计 `feesCollected` 的口径一致！）。矿工预算：非冻结时付 `totalReward` 给矿工账户、余款 `escrowRemaining - totalReward` 退 `funderPubkey`、`escrowRemaining = 0n`；冻结（`result===1`）时不付矿工奖励、余款全额留 `escrowRemaining` 等仲裁（沿用 Phase A 冻结不双付修复与 `settle` 中 `s.status` 对冻结会话的处理——**注意核对 `ledger.js:279` 现有代码在 `result===1` 时也把 `s.status = 'settled'` 并保留 `escrowRemaining`**！所以状态枚举仍是 `'settled'` 而 `result === 1`，`totalLedgerValue` 对 `status==='settled' && result===1` 加 `escrowRemaining` 正好覆盖冻结托管；仲裁 finalize 后 `escrowRemaining` 清零，`ledger-arbitration.js` 已有对应处理，确认其清零 `escrowRemaining` 即可）。
  - 校验结论：任何 `active`/`settled`/`cancelled`/`continued` 状态跃迁与 `bank_transfer`/`bank_account_bind` 后，上述 `sum` **严格等于初始 `initialMint`**（无增发、无销毁；`slash` 若有也只把 `staked` 搬到 `slashedTotal` 不改变总和）。每个 `ChainBank` 集成测试在每一步操作与 WAL 重载后断言 `sum === BigInt(config.initialTreasuryBalance)`。

### 10.3 Party 会话参数、名册与 `SessionFeeRecord` 精确规则

**服务端强制费用参数**（客户端不可自定义，只可由服务端配置/env 设定，并在会话请求响应中下发给客户端核对）：
- `stakePerPlayer`（默认 `50`，env `P2P_CHAIN_STAKE_PER_PLAYER`，范围整数 `1..100000`）。
- `feeCreate`（默认 `10`，env `P2P_CHAIN_FEE_CREATE`，范围整数 `0..100000`）——房主额外承担的平台创建手续费。
- `feeJoin` 在 party 模式账本字段中设为 `0n`（因为其他真人的 `feeRecord` `kind=1` 金额是 `stakePerPlayer` 不是 `feeJoin`；为免歧义在 `session` 对象上新增 `stakePerPlayer` 字段记录真人质押额，`feeJoin` 保持 `0n` 仅供非 party 旧逻辑兼容）。
- `rewardPerEpoch`（默认 `2`，env `P2P_CHAIN_REWARD_PER_EPOCH`，范围整数 `0..1000`）。
- `maxEpochs`（固定 `PARTY_DEFAULTS.maxEpochs = 2400`；服务端校验 `initialState` 解码出的 `maxEpochs` 等于此常量——后续如需按局调整也只能改服务端配置并在白名单内校验）。
- `rewardBudget = rewardPerEpoch * maxEpochs`（BigInt 计算；默认 `2 * 2400 = 4800`），由金库 `funderPubkey` 承担（不从房主真人账户扣矿工预算！）。

**`PartyState` 与 `seatMap` 服务端复核（`session/request` 与 `session/activate` 共同强制）**：
- 请求中的 `roster` 顺序必须与 §2.2 完全一致：座位 `0` 为房主真人（`playerId === 房主 peer.playerId`），座位 `1..R-1` 为其余 `R-1` 名真人（按 `playerId` 字典序升序），座位 `R..N-1` 为 `N - R` 个 bot；`2 <= N <= 8`，`1 <= R <= N`。
- 每个真人座位 `s`（`s < R`）提供其 `chainPubkey`，必须满足 `this.bindingOwners.get(chainPubkey) === seatPlayerId[s]` 且 `this.accountBindings.get(seatPlayerId[s]) === chainPubkey`（即**已通过 `register-key` 绑定的该真人本人账户公钥**！防止房主在 `seats` 里把别的真人的座位公钥填成房主自己的公钥以吞掉别人本金或冒领奖池！）。这是防止房主伪造名册分账的关键防线。
- `initialState`（canonical UTF-8 bytes hex 或字节）用 `partyEngine.deserializeState` 解码后必须满足：
  - `partyStateRoot(ps)` 等于请求声称的 `initialStateRoot`（32B）；
  - `ps.maxEpochs === 2400`、`ps.botDelayFrames === 12`、`ps.turnTimeoutFrames === 360`、`ps.core.gameId === 'g' + sessionIdHex`（或预分配 sessionId 后生成 initialState 的规则——**调整顺序**：先调 `ledger.requestSession` 生成/预留 `sessionId`（status `pending` 不扣款），拿到 `sessionIdHex` 后由**服务端**用请求的 `roster`/`settings`/`seed` 自己调用 `createInitialPartyState` 构造唯一权威的 `initialState`！这样客户端**根本不需要上传 `initialState` 字节**，服务端自己算 `initialState`、`initialStateRoot`、`initialState` 字节与 `params`，客户端只提交 `{ roomId, botCount 或 seats 名册, profile, seed? }`——彻底消灭“客户端构造恶意 `initialState` 注入篡改规则”的整个攻击面！）。
  - 决策（更安全简洁，写死进规范）：**`initialState`、`initialStateRoot`、`seed`（genesisSeed32 由服务端 `crypto.randomBytes(32)` 生成）、`rulesHash`、`params`、`players`（含 `pubkey`）全部由服务端 `ChainBank` 在 `session/request` 阶段计算并持久化到会话记录**；客户端只提供业务输入：`{ roomId, botCount, settings? }` 以及后续各真人 `pid` 对自己 `SessionFeeRecord` 的签名。服务端固定 `settings` 白名单（`boardId ∈ BOARD_IDS`、`trophiesToWin` 整数 `1..10`、`minigameEveryRounds` 整数 `0..5`，默认用 `DEFAULT_SETTINGS`；拒绝客户端传任意对象塞进状态）。`seed` 服务端随机生成不需要客户端给。客户端收到 `session/request` 响应（含 `sessionIdHex`、每个 `pid` 的 `feeRecord` 待签参数 `kind/amount/nonce`、`initialStateRoot`、`params`、`rulesHash`、`funderPubkey`、`stakePerPlayer`、`playerPool`）后可自行在本地用 `PartyEngine` 重算 `initialStateRoot` 验证服务端没有篡改，再签名 feeRecord！这既方便验证又根除伪造初始状态风险。

**`SessionFeeRecord` 生成参数与签名规则（109B 不变）**：
- 服务端在 `session/request` 时为每个真人槽位 `pid`（`0..R-1`）生成确定或随机 `nonce`（`u32` 整数 `0..0xffffffff`，用 `crypto.randomInt(0, 0x100000000)`），存入 pending 会话记录的 `feeNonces` 数组（放 `LedgerService` session 对象的 `expectedFeeNonces` 字段并由 `session_request` 扩展字段或新增 `session_fee_plan` 持久化——为简洁，`session_request` 事件新增 party 字段 `expectedFeeNonces: number[]` 长度 `R`，`_applyEvent` 存入 `s.expectedFeeNonces`）。
- 费用数值 `kind` 常量明确使用数字字面量：`kind = 0`（CREATE，`protocol.js:395` 注释 `0 CREATE, 1 JOIN`）与 `kind = 1`（JOIN）；`amount` 传给 `signFeeRecord` 用 BigInt（如 `BigInt(amountNumber)`）或整数 Number 均可（`ByteWriter.u64` 两者兼容，建议统一 `BigInt`）。
- 各真人客户端本地构造并用各自 `chainSeed` 调用 `protocol.js` `signFeeRecord({ sessionId: hexToBytes(sessionIdHex), pubkey: chainPubkeyBytes32, playerId: pid, kind, amount, nonce }, signFn)`（`signFn = (m) => signBytes(chainSeed32, m)`）。已核实：`encodeFeeRecordPreimage(r)`（`protocol.js:390-399`）读取 `r.sessionId`(16B)、`r.playerId`(u8)、`r.kind`(u8)、`r.amount`(u64)、`r.nonce`(u32)；`signFeeRecord` 用 `r.pubkey`(32B)、`r.kind`、`r.amount`、`r.nonce` 组装 109B body 并返回 `{ ...r, sig, bytes: body }`。客户端提交 `feeRecordHex = bytesToHex(rec.bytes)` 给服务端；服务端还原为 `const raw = hexToBytes(feeRecordHex); const rec = { ...decodeFeeRecord(raw), bytes: raw };`——`decodeFeeRecord`（`protocol.js:411-421`）已返回 `{ pubkey: Uint8Array(32), kind, amount, nonce, sig: Uint8Array(64) }`，**必须手动补上 `bytes: raw` 属性**（`ledger.js:420` 强制检查 `rec.bytes.length === 109`，`decodeGenesis` 在 `:524` 也是同样 `{ ...rec, bytes: recordBytes }` 组装的）。此对象同时兼容 `ledger.js` 字段读取与 `verifyFeeRecord(rec, s.sessionId, pid, (pub, pre, sig) => verifyBytes(pub, pre, sig))`（`verifyFeeRecord` 内部读 `record.pubkey`/`record.sig` 做验签，全部字段齐备）。
  - 座位 `0`（房主，`pid = 0`）：`kind = 0`（`FEE_CREATE` 值——`protocol.js` 常量名以导出为准，`kind` 数值 `0` 即 create），`amount = feeCreate + stakePerPlayer`。
  - 其余真人座位 `s = pid`（`1 <= pid <= R-1`）：`kind = 1`（join），`amount = stakePerPlayer`。
- `activateSession` 对 party 会话逐条校验（`pid = i`）：
  - `players` 数组长度严格为 `R`（`1..R <= 8`），`players[i].playerId === i`；公钥 `pk = normPubkey(p.pubkey)` 与 `session` 请求时锁定的 `plannedPubkeys[i]` **完全一致**（不能换别的公钥顶替）。
  - `R` 个 `pk` 两两不同；`pk !== funderPubkey`（玩家账户不能用金库账户）；`normMiners` 的 4 个矿工 pubkey 各自不与**任意** `normalizedPlayers[i].pubkey` 或 `funderPubkey` 重复（`ledger.js:446` 原来只查 `players[0]`/`players[1]`，party 分支改为遍历全部 `normalizedPlayers` 与 `funderPubkey`；`normMiners` 仍要求矿工账户已存在于 `accounts` 中——`ChainBank` 在激活前为 4 个矿工 pubkey 各调内部 `ensureAccountZero` 创建 `balance: 0n` 账户，用普通 `account_create` 事件记 `balance: '0'` 入账，不增加总供给）。
  - `rec.bytes` 长度 109，`rec.kind === expectedKind`（`pid===0 ? 0 : 1`）、`BigInt(rec.amount) === expectedAmount`（`pid===0 ? feeCreate+stakePerPlayer : stakePerPlayer`）、`rec.nonce === s.expectedFeeNonces[pid]`、`rec.pubkey`（若解码带有）与 `pk` 一致。
  - 签名验证：`verifyFeeRecord(rec, s.sessionId, pid, (pub, pre, sig) => verifyBytes(pub, pre, sig))` 为 `true`（其中 `rec.pubkey` 为 `pk` 对应 32B bytes；`rec.sig` 64B；底层就是 `encodeFeeRecordPreimage({ sessionId, playerId: pid, kind, amount, nonce })` 的 Ed25519 验签，与 `ledger.js:427-428` 等价但直接复用 `protocol.js` `verifyFeeRecord` 更标准）。
  - 全部真人账户存在且**余额充足**：`pk=players[pid].pubkey` 对应账户 `balance >= BigInt(rec.amount)`；金库账户 `funder` 的 `balance >= s.rewardBudget`（`rewardBudget` 由金库承担）。以上所有检查全部在 `this._commit` 之前完成。

### 10.4 `LedgerService` Party 扩展字段与状态跃迁公式表

**Session 对象新增字段**（`session_request` `_applyEvent` 初始化默认值使旧 duel WAL 行重放时字段也存在且语义正确）：
- `kind`：`'duel'`（默认，旧 WAL 无此字段时置 `'duel'`）或 `'party'`。
- `funderPubkey`：矿工预算出资与退款账户公钥 hex；duel 默认等于 `hostPubkey`（这样 duel 原有“未花完矿工预算退 `hostPubkey`”逻辑用统一代码 `refundMinerBudgetTo = s.funderPubkey` 就与旧行为 100% 一致！优雅统一，无需在 settle 里写两套分支判断退款地址！）。
- `stakePerPlayer`：BigInt（party 用，duel 为 `0n`）。
- `playerPool`：BigInt（party 锁定玩家奖池，duel 恒为 `0n`）。
- `playerPoolInitial`：BigInt（初始奖池总额，展示与审计用，duel 为 `0n`）。
- `seatPubkeys`：`string[]` 长度 `N`（`seatPubkeys[seat]` 为出资真人账户公钥 hex，bot 座位为 `null`；party 规范下前 `R` 项为 `players[0..R-1].pubkey`、后 `N-R` 项为 `null`）；duel 为 `[]`。
- `seatIsBot`：`boolean[]` 长度 `N`（初始名册是否 bot 座位——派奖规则里的“真人出资座位”以此数组/`seatPubkeys[seat] !== null` 判定，终生不变，不随对局中途 `SELF_HOST`/超时把 `core.players[seat].isBot` 临时翻转而改变）；duel 为 `[]`。
- `seatCount`：整数 `N`（duel 为 `2`）。
- `outcomeCommit`：`boolean`（party 为 `true`，duel 为 `false`）。
- `expectedFeeNonces`：`number[]`（party 长度 `R`，duel 为 `[]`）。
- `plannedPubkeys`：`string[]`（`session_request` 时锁定的 `R` 个真人公钥；duel 为 `[]`，duel 保持原逻辑由 `activateSession` 参数传入校验）。
- `feeCreate`、`feeJoin` 保留；party `feeJoin = 0n`。
- `totalFee`：EndBlock `total_fee` 期望值（与 `MinerNode.totalFee = sum(feeRecord.amount)` 严格相等）：
  - duel：`s.totalFee = s.feeCreate + s.feeJoin`（激活时按现有公式，保持不变）；
  - party：`s.totalFee = s.feeCreate + s.playerPool`（= `feeCreate + R*stakePerPlayer`，恰等于 `players` 全部 `feeRecord.amount` 之和）。
- `feesCollected`：平台手续费在 `active` 期间挂账的负债金额（非 `active` 后为记账展示）：
  - duel：沿用现有（`active` 时为 `totalFee`，`settle` 时设为 `totalFee` 并把 `totalFee` 加进 `feesCollectedTotal`）；
  - party：`active` 时为 `s.feeCreate`（只含平台手续费，不含玩家本金 `playerPool`）；`settle` 与 `cancel` 时统一按 WAL 事件字段执行（`_applyEvent` 读 `ev.platformFee`）：`settle` 时公共方法写 `platformFee = String(s.feeCreate)`，`_applyEvent` 设 `s.feesCollected = BigInt(ev.platformFee)` 并 `this.feesCollectedTotal += BigInt(ev.platformFee)`；`cancel` 时退 `feeCreate` 给房主并把 `s.feesCollected = 0n`（平台手续费只在最终 `settle` 成功时才收入 `feesCollectedTotal`，取消/过期不收费）。对旧 duel WAL：`ev.platformFee` 缺省时回退 `ev.totalFee`（与旧 `:283-284` 行为完全一致）。
- `parentSessionId`：`string | null`（续链来源旧会话 hex，普通会话为 `null`）。
- `continuedToSessionId`：`string | null`（旧会话被迁移到新会话后记录新 `sessionIdHex`，初始 `null`）。
- `rootActivatedAtMs`：`number | null`（对局首次激活的服务端时间戳；普通激活 = `activatedAtMs`；`session_continue` 继承旧会话的 `rootActivatedAtMs`，用于天梯 `minMatchMs` 真实对局时长判定，防止靠续链重置计时）。
- `winnerSeat`：`number | null`（结算时从 EndBlock 解码出的胜者座位号，未结算或 duel 无该字段为 `null`）。
- `poolPayouts`：数组 `[{ pubkey, amount: string }]`（结算/取消时写入，默认 `[]`）。

**`requestSession` 扩展（公共方法先校验后 commit）**：
- 新增可选参数：`kind = 'duel'`、`funderPubkey = null`（缺省用 `hostPubkey` 保持 duel 兼容；party 传金库 `funderPubkey`）、`stakePerPlayer = 0n`、`seatCount = null`、`seatIsBot = null`、`expectedFeeNonces = null`、`plannedPubkeys = null`、`meta = null`（JSON 可序列化元信息对象，party 时由 `ChainBank` 传入，包含 `{ roomId, profile, settings, botCount, seatPlayerIds, roster, genesisSeedHex, initialStateHex, initialStateRootHex, rulesHashHex, escrowRef, rewardPerEpoch, stakePerPlayer, feeCreate, minerSlots }` 并**原样作为 `ev.meta` 写入 `session_request` 事件**随 WAL 持久化——`minerSlots` 在 `request` 时即为固定的 4 席分配表（含 `id`/`ownerPeerId`/`endpointKey`/`isFallback`），服务端重启后所有静态元信息与席位分配全部从 `s.meta` 恢复，零内存丢失）。
- party 分支在 commit 前校验：调用者为已存在的 `hostPubkey` 账户与已存在的 `funderPubkey` 账户；`kind === 'party'`；`N = seatCount` 整数 `2..8`；`R = plannedPubkeys.length` 整数 `1..8` 且 `R <= N` 且 `plannedPubkeys[0]` 小写 hex 等于 `hostPubkey`（房主座位 0）且 `R` 个 `plannedPubkeys` 两两不同；`stakePerPlayer` 正整数金额；`expectedFeeNonces.length === R` 且每项整数 `0..0xffffffff`；`seatIsBot` 长度 `N` 布尔数组且前 `R` 个为 `false`、其余为 `true`（与 canonical 名册一致）；`rulesHash` 32B；`rewardBudget` 非负 BigInt 金额且金库 `balance >= rewardBudget`（预留预检，激活前再最终检查）；`meta` 存在且 `meta.minerSlots.length === 4` 且 `id` 为 `0,1,2,3`；`feeJoin` 传 `0n`。公共方法 commit 时事件对象写入 `kind: 'party'`、`funderPubkey`、`stakePerPlayer: amountStr(stakePerPlayer)`、`seatCount`、`seatIsBot`、`seatPubkeys: plannedPubkeys.concat(new Array(N - R).fill(null))`、`outcomeCommit: true`、`expectedFeeNonces`、`plannedPubkeys`（全部转小写 hex）与 `meta`。
- `_applyEvent('session_request')` 在原有字段上补充初始化（**对旧 WAL 无 `ev.kind` 的旧会话记录，`ev.kind || 'duel'` 自动得到 `'duel'`**，`playerPool` 为 `0n` 使旧账本 `totalLedgerValueV4` 公式照常成立）：`s.kind = ev.kind || 'duel'`、`s.funderPubkey = ev.funderPubkey || ev.hostPubkey`、`s.stakePerPlayer = BigInt(ev.stakePerPlayer || 0)`、`s.playerPool = 0n`、`s.playerPoolInitial = 0n`、`s.seatPubkeys = ev.seatPubkeys || []`、`s.seatIsBot = ev.seatIsBot || []`、`s.seatCount = ev.seatCount || 2`、`s.outcomeCommit = !!ev.outcomeCommit`、`s.expectedFeeNonces = ev.expectedFeeNonces || []`、`s.plannedPubkeys = ev.plannedPubkeys || []`、`s.parentSessionId = ev.parentSessionId || null`、`s.continuedToSessionId = null`、`s.rootActivatedAtMs = null`、`s.winnerSeat = null`、`s.poolPayouts = []`、`s.meta = ev.meta || null`、`s.pendingMinerKeys = {}`、`s.pendingFeeRecords = {}`、`s.feeRecordBytesList = []`、`s.initialStateHex = null`——全部从 `ev` 字段直接读取做默认值回填，无任何条件外部查询。另新增 3 个 `_applyEvent` case（纯赋值，重放幂等）：`session_miner_key` → `s.pendingMinerKeys[String(ev.minerId)] = ev.pubkeyHex`；`session_fee_submit` → `s.pendingFeeRecords[String(ev.pid)] = ev.feeRecordHex`；以及后文 `bank_meta_init`/`bank_account_bind`/`bank_transfer`/`session_continue` 的 case（一个都不能漏，否则 `ledger.js:304` default 分支会对新 WAL 抛 `WAL_CORRUPT`）。

**`activateSession` 扩展**：
- 公共方法 `activateSession(sessionId, { players, miners, params, genesisHash = null, initialStateRoot = null, nowMs = null, initialStateHex = null } = {})`：
  - `kind === 'party'` 时按 §10.3 规则校验 `players.length === R`、每槽 `playerId === i`、公钥等于 `plannedPubkeys[i]`、金额/kind/nonce/签名正确、公钥两两不同、与矿工/金库公钥不重叠、矿工 4 个 `id` 在 `0..255` 不同（ChainBank 固定用 `0,1,2,3`）、矿工账户存在、真人账户余额均 `>= 各自 feeRecord.amount`、金库余额 `>= s.rewardBudget`、`params.commitReveal === true && params.turnBased === false`。
  - 若传入 `genesisHash` 与 `initialStateRoot`：检查非空 32B（若提供 `initialStateHex` 则还要 `partyEngine` 可反序列化且 `stateRoot` 等于 `initialStateRoot`——ChainBank 调用时一定传齐）。
  - 计算（commit 前）：
    - `playerPool = stakePerPlayer * BigInt(R)`，`totalFee = s.feeCreate + playerPool`；
    - `seatPubkeys`：长度 `N` 的数组，前 `R` 项依次为 `normalizedPlayers[0..R-1].pubkey`（因 canonical 座位与 `pid` 一致，`seatMap` 前 `R` 项为 `0..R-1`），后 `N - R` 项全为 `null`；
    - 本次扣款明细 `debits`（也写进 `ev.debits` 供审计与 `_applyEvent` 纯执行，双保险）：
      - 对 `pid = 0..R-1`：`{ pubkey: normalizedPlayers[pid].pubkey, amount: String(feeRecordAmount_i) }`；
      - 金库：`{ pubkey: s.funderPubkey, amount: String(s.rewardBudget) }`。
  - `_applyEvent('session_activate')` **保持旧 duel 分支原逻辑不动**，加 `if (s.kind === 'party')` 分支：
    - 扣款（纯赋值）：遍历 `ev.debits`（公共方法在 commit 前计算并校验好的扣款明细数组 `[{ pubkey, amount: string }]`），对每项取 `const acct = this.accounts.get(d.pubkey); acct.balance -= BigInt(d.amount);`。
    - 设置 `s.status = 'active'`、`s.players = ev.players`、`s.miners = ev.miners`、`s.params = ev.params`、`s.totalFee = BigInt(ev.totalFee)`（`ev.totalFee` 为公共方法写入的十进制字符串，`party` 时等于 `String(s.feeCreate + s.playerPool)`，与 `MinerNode.totalFee` 精确相等）、`s.playerPool = BigInt(ev.playerPool)`（字符串转 BigInt）、`s.playerPoolInitial = s.playerPool`、`s.feesCollected = BigInt(ev.feesCollectedAmount)`（party 为 `s.feeCreate` 字符串，duel 走原分支不动）、`s.seatPubkeys = ev.seatPubkeys`、`s.feeRecordBytesList = ev.feeRecordBytesList || []`、`s.genesisHash`/`s.initialStateRoot`/`s.activatedAtSeq`/`s.activatedAtMs` 同原逻辑，`s.rootActivatedAtMs = s.activatedAtMs`、`s.initialStateHex = ev.initialStateHex || (s.meta && s.meta.initialStateHex) || null`（存 canonical initialState hex 供续链重放起点使用）。另外若 `s.meta.initialStateRootHex` 存在，公共方法在 commit 前校验传入 `initialStateRoot` hex 与 `s.meta.initialStateRootHex` 完全一致（不一致抛 `INITIAL_STATE_ROOT_MISMATCH`，保证开局计算的初始状态与激活绑定的是同一份）。
  - 原子性保证：因为**一条 `session_activate` WAL 事件**在 `_applyEvent` 单次同步执行内完成全部扣款和字段更新，且所有账户存在性与余额充足已在 `_commit` 前验证，不可能出现扣了一半失败的中间态。

**`settleSession` 扩展（`ledger.js:592`）**：
- 参数不变：`settleSession(sessionId, { endBlock, rewards, headers = [] })`（ChainBank HTTP 只接受 `endBlock` hex 字节路径，`raw = Uint8Array` → `decodeEndBlock(raw)` 唯一入口，无对象伪造空间）。
- 现有检查保留：session 存在、幂等键 `idemKey = sid:lastEpoch:lastBlockHash`（重复且 `endBlockHash` 相同返回 `duplicate:true`；同 tip 不同签名子集但 `sameSettlementPreimage` 相同也幂等返回并校验 `rewardsRoot`）、非 `settled` 且 `s.status === 'active'`（`'continued'`/`'cancelled'` 在此被 `BAD_STATUS` 拒绝）、`verifyEndBlock(decoded, pubById, verifyBytes, 3)` 通过（≥3 个不同委员会矿工签名且都在 `block.preimage` 上有效）、`decoded.result ∈ {0,1,2}`、`BigInt(decoded.totalFee) === s.totalFee`、`rewards` 矿工归属/去重/`totalReward <= s.escrowRemaining`/`computeRewardsRoot` 等于 `decoded.rewardsRoot`、完整 `headers` 链从 `initialStateRoot` 连续到 `lastBlockHash` 且每块 proposer 签名有效。
- Party 专属额外校验（在 `_commit` 前）：
  - `s.outcomeCommit === true`：要求 `decoded.outcomeCommit === true`（否则抛 `OUTCOME_COMMIT_REQUIRED`，拒绝用旧 95B EndBlock 结算 party 会话，防丢掉座位签名信息）；`decoded.winnerSeat` 域已由 `decodeEndBlock` 校验（`result===0` 时 `0..7`，`result===1/2` 时 `255`）；额外要求当 `decoded.result === 0` 时 `decoded.winnerSeat < s.seatCount`（`< N`，不能超出本局实际座位数 `N` 落在 `0..7` 的未用空槽位——若 `N=4` 而 `winnerSeat=6` 判 `BAD_WINNER_SEAT` 拒绝！）。
  - `result === 0` 但 `decoded.winnerSeat` 越界已在上一句拦截；`result === 2`（draw）要求 `decoded.winnerSeat === 255`（解码层已保证）。
- `poolPayouts` 计算（commit 前算好，写进 `ev.poolPayouts`）：
  - 真人出资座位判定：`s.seatPubkeys` 数组中 `seatPubkeys[i] !== null` 的位置（party 下即 `0..R-1`；用 `s.seatPubkeys` 驱动而非硬编码 `0..R-1` 更通用且向后兼容）。
  - 计算规则（唯一公式）：
    - `result === 0 && s.seatPubkeys[winnerSeat]` 非空（胜者是**真人出资座位**）：`poolPayouts = [{ pubkey: s.seatPubkeys[winnerSeat], amount: String(s.playerPool) }]`。
    - 其余所有情况（`result === 0` 但胜者是 bot 座位 `seatPubkeys[winnerSeat] === null`；或 `result === 2` 平局/`maxEpochs` 超时；或 `result === 1` 审计冻结）：对 `s.seatPubkeys` 中每个非空项 `pk` 各产生一条 `{ pubkey: pk, amount: String(s.stakePerPlayer) }`（每个出资真人原路退回 `stakePerPlayer`）。
    - 不变量：两种情况下 `poolPayouts` 金额总和**恒等于 `s.playerPool`**（`R * stakePerPlayer`）——用测试与代码内断言双重保证（commit 前若不等抛内部错误不提交）。
  - 注意 `result === 1`（`AUDIT_FREEZE`）时玩家池也按上式立即退回真人——玩家本金不进 `Frozen` 冻结池、不参与后续矿工奖励仲裁！
- `settle` WAL 事件与 `_applyEvent`（`ledger.js:251-302`）改造：
  - 事件新增字段：`poolPayouts`（数组，duel 为 `[]`）、`playerPoolPayoutTotal`（`String(playerPool)`，duel 为 `'0'`）、`winnerSeat`（party 为 `decoded.winnerSeat`，duel 为 `null`）、`platformFee`（party `String(s.feeCreate)`，duel `amountStr(totalFee)`）、`minerBudgetRefundTo`（party `s.funderPubkey`，duel `s.hostPubkey`）。
  - `_applyEvent('settle')`：
    - 矿工奖励与信誉：保持现有 `if (!isFreeze)` 给 `ev.credits` 加 `balance` 与 `reputation += 1`（**Phase A 修复保留**：冻结时不给矿工入账余额/信誉，`credits` 仅作证书证据记录）。
    - 矿工预算余款：`refund` 计算改为：非冻结时 `refund = s.escrowRemaining - BigInt(ev.totalReward)`，退回账户改为 `const refundAcct = this.accounts.get(ev.minerBudgetRefundTo || s.hostPubkey)`（party 即金库 `funderPubkey`，duel `ev.minerBudgetRefundTo` 缺省回退 `s.hostPubkey` 保持旧 WAL 重放一致！），`s.hostRefund = refund` 字段名保留兼容视图（或另加 `s.budgetRefund`，`s.hostRefund` 继续写同一数值兼容现有 `stats`/测试断言）。冻结时 `refund = 0n`、`escrowRemaining` 不动（与现有 `:269-278` 完全一致）。
    - 玩家奖池：在 `ev.poolPayouts` 上循环 `this.accounts.get(r.pubkey).balance += BigInt(r.amount)`（账户已在激活时验证存在）；随后 `s.playerPool = 0n`，`s.poolPayouts = ev.poolPayouts || []`（字符串金额规范化），`s.winnerSeat = ev.winnerSeat ?? null`。
    - `s.status = 'settled'`、`s.result = ev.result`、`s.settledEpoch`、`s.settledKey`、`s.feesCollected = BigInt(ev.platformFee !== undefined ? ev.platformFee : ev.totalFee)`、`this.feesCollectedTotal += BigInt(s.feesCollected)`（duel 旧 WAL 无 `ev.platformFee` 字段时回退 `ev.totalFee`，重放字节级兼容旧 WAL！）。
    - `this.settlements.set(ev.idempotencyKey, {...})` 在现有视图对象上追加 `winnerSeat: s.winnerSeat`、`poolPayouts: s.poolPayouts`（duel 旧 WAL 默认 `null`/`[]`）。
- 审计/冻结矿工预算仲裁与 `expireFrozen` 续接：party `result===1` 会话的矿工预算 `escrowRemaining` 进入现有 `LedgerArbitrationMixin` 流程（`openArbitration` → `proposeArbitration` → `finalizeArbitration`），但 `ledger-arbitration.js:142-144` 构造 `participants` 时：**当 `s.kind === 'party'` 时 `participants` 只加入 `s.miners` 的 `pubkey` 与 `s.funderPubkey`**（不加入 `s.players` 与 `s.hostPubkey` 作为玩家身份——若房主同时是矿工其 `miner.pubkey` 已在 miners 集合中），从而保证玩家本金与平台费在结构上就不可能被仲裁方案分走；仲裁分配金额总和仍必须等于 `s.escrowRemaining`（`ledger-arbitration.js:160` 原校验不变），`finalizeArbitration` 清零 `escrowRemaining` 后总账守恒依然闭合。

**`cancelSession` 与 `expireSessions` 扩展**：
- `cancelSession`（`ledger.js:517`）公共方法在 commit 前计算 `refunds`：
  - `s.status === 'pending'`：`refunds = []`（未扣款），与原逻辑一致。
  - `s.status === 'active'` 且 `kind === 'party'`：
    - 给每个真人出资座位 `s.seatPubkeys` 非空项 `pk` 退 `{ pubkey: pk, amount: String(s.stakePerPlayer) }`（合计 `playerPool`；按 `pid` 对应公钥合并或逐条均可，注意同一人不会有两个公钥因为公钥两两不同，逐条即可）；
    - 给房主座位公钥 `s.players[0].pubkey` 退 `s.feeCreate`（平台手续费未收取，原路退回）；
    - 给金库 `s.funderPubkey` 退 `s.escrowRemaining`（未仲裁、未结算，矿工预算原额退金库）；
    - 校验 `sum(refunds) === s.playerPool + s.feeCreate + s.escrowRemaining`（总托管责任全额清零）。
  - `_applyEvent('session_cancel')` 现有逻辑已按 `ev.refunds` 列表逐笔加 `balance` 并把 `s.escrowRemaining = 0n`、`s.feesCollected = 0n`、`s.status = 'cancelled'`——只需额外加两行 `s.playerPool = 0n; s.poolPayouts = refundList.map((r) => ({ pubkey: r.pubkey, amount: String(r.amount) }));`（对旧 duel WAL `playerPool` 已为 `0n` 无副作用）。`refundedTotal` 在公共方法写为 `refunds.reduce((a, r) => a + BigInt(r.amount), 0n).toString()` 字符串。
- `cancelSession` 权限与兜底规则（HTTP 层与 `LedgerService` 配合）：
  - `party` 会话处于 `pending`（未扣款）时：仅房主可通过 `POST /session/:id/cancel` 取消（`rooms` 房主校验），或由 `expireSessions` 按 `pendingTtlMs`（`ChainBank` 固定传 `config.chainBank.pendingTtlMs` 默认 `120_000` ms = 2 分钟）自动过期取消。
  - `party` 会话进入 `active`（已扣款托管）后：**不提供任何单个调用者可触发的主动取消接口**（`/cancel` 对 `active` 一律返回 409 `ACTIVE_CANCEL_DISABLED`）。`active` 会话的资金释放只有三条路径：① 正常 `settle`（链终局 EndBlock 派奖/退本金并收 `feeCreate`）；② 续链 `session_continue`（托管责任结转到新会话继续打完，不释放为收益）；③ `expireSessions` 按 `activeTtlMs`（`config.chainBank.activeTtlMs` 默认 `7_200_000` ms = 2 小时）自动过期 `cancelSession` 全额退还（退 `playerPool` 给各真人、退 `feeCreate` 给房主、退 `escrowRemaining` 给金库）。
  - 后台清扫定时器：`ChainBank.start()` 启动 `setInterval` 每 30s 执行一次 `ledger.expireSessions({ nowMs: now(), pendingTtlMs: config.chainBank.pendingTtlMs, activeTtlMs: config.chainBank.activeTtlMs })` 并对本次新过期（`status` 从 `pending/active` 变为 `cancelled` 且 `cancelReason` 为 `expired_pending`/`expired_active` 的会话）通过 `onRoomEvent` 广播 `chain-bank` `{ subtype:'expired', sessionIdHex, status:'cancelled' }` 通知客户端退出准备/对局；定时器调用 `timer.unref?.()` 避免阻止测试进程退出，`stop()` 清除 interval。`DEFAULT_PENDING_TTL_MS`/`DEFAULT_ACTIVE_TTL_MS` 的旧默认值不改动（只由 `ChainBank` 显式传自己的 TTL 参数调用 `expireSessions`，不影响独立 ledger-server 原有 TTL 行为）。

### 10.5 `session_continue`（续链/迁移）原子事件与总账守恒公式

当链因矿工离线跌破 quorum（如 ≥2 矿工随房主离开）进入 `FrozenAudit` 且无法在原委员会恢复时，由**房间当前新房主**（`room.hostPeerId === peer.peerId`）发起续链（详见 §10.8 完整端到端流程与触发条件）：

1. **服务端独立重放验证旧链到高度 `H`（在 `ChainBank.continueSession` 内、commit 之前同步完成）**：
   - 输入与块来源：`oldSessionIdHex` 处于 `status === 'active'`（且 `kind === 'party'`）；待重放的旧链区块序列固定取服务端 `verifiedPrefixes.get(oldSessionIdHex).blocks`（每项 `{ headerHex, payloadsHex, commitsHex }`，下标即 epoch `0..H`），不使用续链请求方自带区块列表。
   - 服务端从 `s.initialStateHex` 解码出 `startPs = engine.deserializeState(hexToBytes(s.initialStateHex))`，`expectedPrevRoot = s.initialStateRoot`，`expectedPrevHash = s.genesisHash`：
     - **proposer 与签名验证精确规则（`BlockHeader` 线格式已核实：`protocol.js:115-128` 头部字段为 `version, sessionId, epoch, prevStateRoot, commitRoot, revealRoot, newStateRoot, proposerId, sig`，总长 `BLOCK_HEADER_SIZE = 214` 字节，签名前像为 `headerBytes.slice(0, 150)` 即 `headerPreimageFromBytes`，header 内**不含 `view` 字段**）**：每个高度 `e = 0..H` 校验 `version === PROTOCOL_VERSION`、`sessionId` 等于旧会话、`header.epoch === e`、`bytesEqual(header.prevStateRoot, expectedPrevRoot)`、`this.minerIds.includes(h.proposerId)`（`proposerId` 属于 4 人委员会）且 `verify(pubById[h.proposerId], headerBytes.slice(0, 150), h.sig)` 为 true（与 `ledger.js:680-683` 的验证完全一致；view 轮换后合法新 proposer 也能通过）。
     - **同步修正 `ChainClient` 原 `:83-91` 的硬编码 proposer 轮换拒绝**：原代码用未在 header 内签名的外部 `record.view || 0` 计算 `proposer = minerIds[(epoch+view)%minerIds.length]` 并拒绝 `header.proposerId !== proposer`——这既会在合法 view 轮换（`view > 0`）时误拒诚实块，又允许伪造者自选 `view` 绕过。改为与账本一致的规则：要求 `this.minerIds.includes(header.proposerId)` 且 proposer 签名在 `headerBytes.slice(0,150)` 上验证有效；`view` 仅作为展示元信息保留在 block 记录里不参与准入拒绝。
     - **共享同一份验证代码（强制）**：把 `ChainClient.applyConfirmedBlock` 的核心验证与状态推进逻辑抽成 `src/chain/client.js` 中导出的纯函数（`client.js` 已在浏览器白名单内，纯 JS 无 `node:*` 依赖，Node 的 `ChainBank` 可直接 import），签名为 `applyVerifiedBlockToState(stateObj, record, verifyFn, engine)`：校验 header 基本域/proposer 签名/`prevStateRoot`/`commitRoot`/`revealRoot`、调用 `engine.execute(engine.cloneState(stateObj.confirmedState), { epoch: header.epoch, k: stateObj.k, playerPayloads })` 重算并比对 `newStateRoot`，通过后更新传入的 `confirmedState/confirmedEpoch/confirmedTipHash/confirmedStateRoot/blocks` 并返回 `{ ok, block, finished, winner, winnerSeat, resultCode, events, mgResults }`。`ChainClient` 实例方法直接委托该纯函数；服务端 `ChainBank` 在 `/sync-blocks`、`/settle` 全链重放与续链前缀验证中**调用同一个纯函数**（传入 `{ genesis: 服务端重建的 genesis 或 {sessionId, params, miners, initialState, initialStateRoot}, confirmedState: startPs, confirmedEpoch: -1, confirmedTipHash: genesisHash, confirmedStateRoot: initialStateRoot, k: params.k, minerIds, minerPubKeys, mismatchThreshold, divergences: [] }` 视图对象），保证客户端与服务端验证规则**永远零漂移**。
     - 校验 `commitRoot`/`revealRoot` 与 `commits`/`payloads` 匹配，用 `engine.execute` 重放 `{ epoch: e, k: params.k, playerPayloads }` 得 `exec`，要求 `bytesEqual(exec.stateRoot, header.newStateRoot)`；更新 `curPs = exec.state`、`expectedPrevRoot = header.newStateRoot`，累计 `proposerCounts[h.proposerId]`。
     - 若重放至 `H` 后 `curPs.core.phase === 'finished'` 或任一中间块 `exec.finished` 为 `true`，拒绝续链并提示走正常 `settle`（已分胜负的链不允许借续链重开）。续链新创世 `initialState` **直接采用服务端自己重放得到的 `curPs`**（序列化 bytes 与 `initialStateRoot` 全由服务端计算，请求方不提供 `newInitialState`）：`curPs` 的 `logicFrame`/`turnFrames`/`rngS`/`mgQueue`/`mgSim`/`seatMap`/`core` 全部原样承接（`logicFrame` 继续累加，bot/mg 种子由新会话 `sessionId` + 种子派生函数唯一确定不重复）；新链 `MinerNode` 的 `epoch` 从 `0` 重新计数，而 `PartyState.maxEpochs` 保持 `PARTY_DEFAULTS.maxEpochs`（服务端强制 2400），故平局条件 `epoch + 1 >= ps.maxEpochs` 给新链完整的新会话 epoch 预算，与新链新矿工预算 `rewardBudget_new = rewardPerEpoch_new * maxEpochs` 精确匹配（保证任意新高度结算矿工奖励永不超 `escrowRemaining`）。
     - **续链输入数据唯一来源（定稿，无备选）**：ChainBank 在服务端内存维护 `verifiedPrefixes` Map（`sessionIdHex -> { blocks: 已验证连续块数组（下标 i 对应 epoch i）, lastBlockReceivedAtMs: number }`），由任意会话成员通过 `POST /session/:id/sync-blocks`（每批最多 64 块）持续贡献区块建立：服务端只把**能紧接当前已验证前缀 `nextEpoch = blocks.length`** 逐块通过共享验证器（proposer 签名/轮换、`prevStateRoot`、`commitRoot`/`revealRoot`、`PartyEngine.execute` 重算 `newStateRoot`）验证的块追加进前缀（允许提交从任意起始 epoch 开始的批次，服务端跳过 `epoch < blocks.length` 的已知块、只取从 `epoch === blocks.length` 起连续验证通过的段追加；无法与当前前缀衔接的块忽略并记录拒绝计数，绝不在中间留空洞）。成功追加至少 1 个新块时更新 `lastBlockReceivedAtMs = now()`（内存字段）。
     - `continue` 时的重放输入**只取服务端 `verifiedPrefixes` 里已验证的连续前缀 `blocks[0..H]`**（`H = blocks.length - 1`，`H` 可为 `-1` 表示尚未收到任何确认块，此时 `curPs = startPs`），**完全不采用** `continue` 请求 body 里自带的区块或状态（body 为 `{}`）。这同时防止房主少报高度截断进度和伪造状态。
     - 防滥用与防分叉三重约束：① 发起者 Bearer token 必须是当前 `room.hostPeerId`；② 链停滞时长 `now() - Math.max(s.activatedAtMs, prefixLastBlockAtMs || 0, chainBankStartedAtMs)` ≥ `config.chainBank.continueMinIdleMs`（默认 15s；`prefixLastBlockAtMs` 定义同 §10.6 路由 12（本次运行内最近一次 `sync-blocks` 成功追加新区块时间，无则为 0），`chainBankStartedAtMs` 为 `ChainBank` 实例启动时间，保证服务端重启后也必须重新观察满 15s 无新块才能续链，防重启瞬间误判）且距本房间上次成功 `session_continue` ≥ 30s（内存 Map `lastContinueAtByRoom` 冷却）；③ 重放得到的 `curPs.core.phase !== 'finished'`（已分胜负的链必须走正常结算，不允许借续链重开）。`session_continue` 原子提交后旧会话 `status` 立即变为 `'continued'`，第二次基于同一旧会话的续链/结算/取消全部被状态机 `s.status !== 'active'` 拒绝——**任何旧链只能产生唯一一个继承奖池的新会话，无法分叉双花**。
2. **`session_continue` 金额与 WAL 单事件原子公式**（commit 前在 `LedgerService.continueSession` 公共方法算好全部字段）：
   - 输入计算结果：`H`（服务端已验证最大连续 epoch，若无任何块则 `H = -1`）、`prevCredits`（对旧链 epoch `0..H` 每块按 `header.proposerId` 统计出块数 `epochs_i`，奖励 `amount_i = epochs_i * BigInt(params_old.rewardPerEpoch)`，构造 `[{ minerId, pubkey: minerAccountPubkey, epochs, amount: String(amount_i) }]` 仅含 `epochs_i > 0` 的项）、`totalRewardPrev = sum(prevCredits.amount)`。
   - 不变量：`totalRewardPrev <= s.escrowRemaining` 恒成立（因 `H + 1 <= maxEpochs` 且每块奖励恰 `rewardPerEpoch_old`，旧 `escrowRemaining` 自激活后未被结算过等于 `rewardBudget_old = rewardPerEpoch_old * maxEpochs`）。commit 前显式断言，不满足抛错不提交。
   - `oldMinerBudgetRefund = s.escrowRemaining - totalRewardPrev`（退回旧 `funderPubkey` = 金库）。
   - `P = s.playerPool`（玩家奖池全额原额结转）、`F = s.feesCollected`（= `s.feeCreate`，平台手续费挂账原额结转）。
   - 新会话 `newSessionIdHex`：16B 新随机 hex（`crypto.randomBytes(16)`，不与现有会话冲突）。
   - 新会话矿工预算：由金库 `funderPubkey` 为新会话全额出资标准矿工预算 `newRewardBudget = BigInt(newParams.rewardPerEpoch) * BigInt(maxEpochs)`，新 `escrowRemaining = newRewardBudget`；金库本次净变动 = `-newRewardBudget + oldMinerBudgetRefund`（旧余款回金库、新预算从金库出）。
   - 新会话 `players`：沿用旧 `s.players`（`R` 项 `{ playerId, pubkey, feeNonce, feeAmount }` 不变，`pubkey` 与真人座位映射不变，`feeAmount` 为原 feeRecord 金额字符串——新链 `genesis.players` 使用的 109B `feeRecord.bytes` 也用**旧会话原 `feeRecord.bytes`**（新 `PartyState`/`genesis.players` 的 `amount` 与 `s.totalFee = feeCreate + P` 一致：`MinerNode` 只读 `feeRecord.amount` 求和且不验 feeRecord 签名（`consensus.js:133` 已核实）；`feeRecord` 里的旧 sessionId 字节在新创世 `encodeGenesisPreimage` 中仅作为 109B `bytes` 原样嵌入（`protocol.js:478` 只写 `rec.bytes` 固定 109B，不解析也不重算 fee preimage！`encodeGenesisPreimage` 第 478 行 `w.fixed(rec.bytes, SESSION_FEE_RECORD_SIZE)` —— 完全兼容把旧 109B `feeRecord.bytes` 原样放进新创世！），并在账本层通过 `session_continue` 内部激活记录其归属，不重复验签扣款——因为本金与手续费已经在上一条链激活时扣过了！这一点完全自洽，把 `rec.bytes` 持久化在 `s.feeRecordBytesList`（`session_activate` 时存入 `ev.feeRecordBytesList`（每条 109B hex 字符串）与 `s` 上，续链时新会话继承 `s.feeRecordBytesList`），保证新创世能构造出字节完全合法的 109B `feeRecord.bytes`！）。
   - 新会话其余字段：`status = 'active'`、`kind = 'party'`、`funderPubkey` 同旧（金库）、`stakePerPlayer` 同旧、`playerPool = P`、`playerPoolInitial = P`、`seatPubkeys` 同旧、`seatIsBot` 同旧、`seatCount` 同旧、`outcomeCommit = true`、`feeCreate` 同旧、`feeJoin = 0n`、`totalFee = F + P`（与 `MinerNode.totalFee` 相等）、`feesCollected = F`、`miners` 为新 4 矿工（新房主重新组织委员会，`id` 为 `0..3`、新矿工 Ed25519 公钥、矿工账户自动 `account_create balance 0` 预建——在 `session_continue` 单事件内带 `newMinerAccounts: [pubkey...]` 由 `_applyEvent` 对尚不存在的矿工账户创建 `balance: 0n` 记录，已存在则不动，纯重放一致！）、`params` 为新白名单 `params`、`genesisHash`/`initialStateRoot` 为新值（服务端先算出新 `genesisPreimage` 的哈希 `blake3(genesisPreimage)` 与 `partyStateRoot(curPs)` 传入）、`initialStateHex` = 新 `curPs` 序列化 hex、`parentSessionId = oldSessionIdHex`、`rootActivatedAtMs = s.rootActivatedAtMs || s.activatedAtMs`、`createdAtMs`/`activatedAtMs` = 当前服务端时间、`refunds`/`arbitration` 等初始态按 active 会话初始化。
   - 单条 WAL 事件 `type: 'session_continue'` 包含以上全部预计算结果（`oldSessionIdHex`、`newSessionIdHex`、`prevCredits`、`oldMinerBudgetRefund`、`newRewardBudget`、`playerPool`、`feesCollectedAmount`、`totalFee`、`newSession` 完整快照字段），`_applyEvent` 纯应用：
     1. 给 `prevCredits` 各矿工账户加余额：`const a = this.accounts.get(c.pubkey); a.balance += BigInt(c.amount);`（只加 `balance`，**不修改 `reputation`**——`reputation` 只在最终 `settleSession` 按现有公式累加，规则单一不重复）；
     2. 金库账户：`balance += BigInt(ev.oldMinerBudgetRefund) - BigInt(ev.newRewardBudget)`；
     3. 旧会话对象更新：`s_old.status = 'continued'`、`s_old.escrowRemaining = 0n`、`s_old.playerPool = 0n`、`s_old.feesCollected = 0n`、`s_old.continuedToSessionId = ev.newSessionIdHex`、`s_old.continuedAtMs = ev.continuedAtMs`、`s_old.prevMinerCredits = ev.prevCredits`（同时 `this.sessions.set(ev.newSessionIdHex, newSessionObj)` 建立新会话——注意旧对象和新对象是两个独立对象引用，绝不能共享引用后一起改！先深拷贝构造 `newSessionObj` 纯对象再修改 `s_old`，或先改 `s_old` 字段再用事件内独立字段构建新对象，写代码时先构建新对象再改旧对象字段，避免引用串改）；
     4. `this.settlements` **不写**旧会话结算记录（旧会话状态为 `'continued'`，不可再 `settle`/`cancel`，其最终奖池只在新链终结时结算一次）。
   - **守恒验算**（前面已核算，在此定稿写入）：
     - 账户层变化合计 = 矿工 `+totalRewardPrev` + 金库 `(-newRewardBudget + oldMinerBudgetRefund)`（其中 `oldMinerBudgetRefund = escrowRemaining_old - totalRewardPrev`）= `escrowRemaining_old - newRewardBudget`。
     - 会话托管/负债层变化合计 = 旧会话移除 `(escrowRemaining_old + P + F)` + 新会话新增 `(newRewardBudget + P + F)` = `-escrowRemaining_old + newRewardBudget`。
     - 两层相加 = **`0`**。`feesCollectedTotal` 与 `slashedTotal` 均未变（平台费尚未收取，仍在 `feesCollected` 挂账并原额结转 `F`）。总账守恒精确到 1 积分！
     - 旧会话最终矿工奖励凭证在 `settleSession` 结算新会话时**只结算新会话自己的 `rewards`/`rewardsRoot`/`headers`**（新链从 epoch 0 开始，EndBlock `lastEpoch` 是新链高度，`settleSession` 用新会话 `initialStateRoot`/`genesisHash`/`miners` 验新链 headers 连续性与签名——完全使用现有 `settleSession` 代码路径，零特殊 hack！新会话 `totalFee = F + P` 与新链 `MinerNode.totalFee`（用旧 `feeRecord.bytes` 的 `amount` 求和）也严格相等！）。

### 10.6 服务端模块划分、配置与 HTTP 路由总表

**文件与类划分**：
- `src/server/chain-bank.js`（Node-only，服务端专用，**绝不进浏览器白名单**）：
  - `export class ChainBank`：封装 `LedgerService`（构造参数 `{ config, ledger, walPath, now, ladder, identity, onRoomEvent, log }`——支持依赖注入 `ledger` 或 `walPath` 便于测试用内存/临时文件隔离；`onRoomEvent(roomId, type, payload)` 回调由 `http-app.js` 注入 `rooms.addMessage(rooms.getRoom(roomId), null, null, type, payload)` 广播）。
  - `ChainBank` 负责：惰性初始化金库（检查 `ledger.bankFunderPubkey` 是否已由 WAL `bank_meta_init` 建立，没有则创建/读取 treasury key 文件并 `_commit` `bank_meta_init` 初始铸造一次）、密钥绑定幂等与限流记录、组合 `requestSession` + `activateSession`（含 `PartyEngine` 构造权威 `initialState` 与计算 `genesisPreimage`/`genesisHash` 绑定）、组织矿工委员会分配（见下）、提供续链连续前缀缓存与重放、自动结算包装（调 `ledger.settleSession` 并随后幂等触发 `ladder`）、`stats`/`getSession` 视图输出（`sessionView` 见下需补 party 字段）、后台过期定时器 `start()`/`stop()`。
  - 会话视图输出：`src/chain/ledger-common.js` 的 `sessionView(s)` 补充输出字段（`kind`、`funderPubkey`、`stakePerPlayer`（字符串）、`playerPool`（字符串）、`playerPoolInitial`（字符串）、`seatPubkeys`、`seatIsBot`、`seatCount`、`outcomeCommit`、`parentSessionId`、`continuedToSessionId`、`winnerSeat`、`poolPayouts`、`rootActivatedAtMs`、`rootMatchId`、`minerSlots`（取 `s.meta ? s.meta.minerSlots : null`））。`ledger-backup.js` 备份的是 WAL 原文 `walText` 并通过 `new LedgerService` 重放校验六个汇总统计字段（`accounts`/`sessions`/`settlements`/`feesCollectedTotal`/`slashedTotal`/`ledgerPubkey`），只要 `_applyEvent` 支持全部新 WAL 事件，备份/加密/恢复**代码零改动**自动覆盖新状态，新增备份恢复测试覆盖即可。
  - 矿工委员会分配算法（Q2 在线 peer 优先 + 房主本地补位）：
    - 候选 peer 集合：按 Q2 决策取**包含观战者在内的所有在线 `room.peers` 的 `peerId`**（在线状态由 `room.peers` 当前在线成员集合决定），去重后按 `peerId` 字符串字典序升序排列。
    - 分配规则严格按 Q2 拍板方案执行：取当前在线 `room.peers` 的全部 `peerId`（含观战者）按字符串字典序升序排序，前 `min(4, 在线peer数)` 个 peer 各分配 1 个 peer 原生矿工席（按顺序依次对应 `minerId` `0,1,2,3`，`isFallback: false`，`endpointKey` 按 §8.2 `'m:' + ownerPeerId + ':s' + id`）；剩余 `4 - 已分配数` 个矿工席（`minerId` 从 `已分配数` 到 `3`）分配为 `ownerPeerId = room.hostPeerId`（房主页面）的本地补位矿工（`isFallback: true`，`endpointKey` 按 §8.2 `'m:' + hostPeerId + ':local:' + id`）。房主本人若在字典序前 4 名内则也占 1 个原生矿工席（另可额外承担若干补位席，两者在同一 Worker 内是不同 `MinerRuntime` 实例、不同 `endpointKey` 与不同矿工密钥）；房主若不在前 4 名且前 4 席已被其他 4 个 peer 占满，则房主承担 0 个矿工席（只做玩家/验证页），正常工作。
      - 注意：若房主本人不在前 4 字典序（极端情况房主 `peerId` 字典序排第 5），房主仍需跑补位矿工或协调；若前 4 名中**不包含房主**且房主也要跑补位时，房主最多承担 `4 - 前4席数` 个本地补位矿工（即前 4 席被 4 个其他 peer 占满时房主承担 0 个矿工，房主页面只做玩家+验证客户端，正常工作！）。若在线 peer 总数 `< 4`（例如 2 名玩家在线），则这 2 个 peer 各承担 1 个原生矿工席（minerId 0 和 1），剩余 minerId 2、3 两个席作为房主本地补位矿工（`isFallback: true`）跑在房主 Worker 内（与房主自己的原生矿工席在同一 Worker 的不同 `MinerRuntime` 实例中，各用独立 `endpointKey` 和独立 `MeshChainTransport`，互不串片）。`independentMinerCount`（独立故障域矿工数）= 非补位的 peer 原生矿工数（本地同屏为 `0`、4 本地矿工全部算同机补位，`independentMinerCount` 按定义在线路径只计 `!isFallback` 席位数；UI 展示 `独立矿工 X/4` 并在有补位时显示提示“Y 个矿工与房主同机运行”）。
    - 矿工公钥上报时序（避免公钥未就绪无法组创世）：
      1. 房主页面 Chain Worker 先启动，随机生成本页所有**本地补位矿工**的 Ed25519 密钥对（补位席位的 `minerId` 与 `endpointKey` 可由上述算法预计算确定——因为补位席位取决于在线 peer 排序，房主请求时即确定房主需补哪几个 `minerId`）；房主也把自己**peer 原生矿工席**（若房主在前 4 席中，其 `minerId` 也已确定）的密钥对在本地 Worker 生成。
      2. 房主 `POST /session/request` 上报：自己担任的矿工席 `{ minerId, pubkeyHex }` + 房主本地补位矿工 `{ minerId, pubkeyHex }`（服务端根据相同确定性分配算法校验房主上报的 `minerId` 集合与应分配集合一致；其余 peer 的矿工席在响应里标为 `'awaiting'`）。
      3. 服务端确定委员会席位分配表 `minerSlots`（含每个 `minerId` 的 `ownerPeerId`、`endpointKey`、`isFallback`），存入 `pending` 会话并随 `session/request` 响应返回 `{ minerSlots, awaitingMinerIds }`，并通过 `onRoomEvent(roomId, 'chain-bank', { subtype: 'prepare', sessionIdHex, minerSlots, roster, profile, params, stakePerPlayer, feeCreate, feeRecordsPlan, expiresAtMs })` 广播给全房！
      4. 每个被选为矿工的在线 peer（收到房间广播 `chain-bank/prepare` 且自己 `myPeerId === slot.ownerPeerId` 且 `isFallback === false`）在本页 Chain Worker 生成该 `minerId` 的 Ed25519 密钥对（若本页因某种原因同时还需承担别的席则逐个生成），然后调 `POST /api/chain/bank/session/:id/miner-key`（Bearer token 校验 `peer.peerId === slot.ownerPeerId` 防冒报他人矿工公钥！）提交 `{ minerId, pubkeyHex }`。
      5. 同时每个真人座位 `s` 对应的真人（ Bearer token 校验 `peer.playerId` 等于该座位绑定 `playerId` 且 `slot` 对应的 `chainPubkey` 已绑定该 `playerId`）在本地用 `signFeeRecord` 签好自己的 109B `feeRecord`（`pubkey` 用自身绑定 `chainPubkey`，`playerId` 字段在 fee preimage 里填 `pid = s`），调 `POST /session/:id/submit-fee` 提交 `{ pid, feeRecordHex }`。
      6. 当 4 个矿工公钥全部到齐且 `R` 条 `feeRecord` 全部到齐（`ChainBank` 在每次 `miner-key`/`submit-fee` 后检查就绪状态，也可由房主或任一在线真人调 `POST /session/:id/activate` 触发激活；或由 `ChainBank` 在收齐瞬间**自动执行 `activateSession`**——自动激活最快且无协调瓶颈！采用**收齐即自动激活**，外加 `activate` 接口手动触发幂等兜底）：
         - 服务端按 §10.3 组装 `genesis` 字段（`sessionId` 16B `s.sessionId`、`rulesHash = PARTY_RULES_HASH`、`players` = `R` 个 `{ pubkey: hexToBytes(chainPubkey), feeRecord: { ...decodeFeeRecord(feeBytes), bytes: feeBytes } }`（其中 `feeBytes = hexToBytes(s.pendingFeeRecords[pid])`，`chainPubkey` 即 `s.plannedPubkeys[pid]`，与 `pendingFeeRecords` 里的 `pubkey` 字段一致）、`miners` = 按 `s.meta.minerSlots` 的 `id` 升序（`0,1,2,3`）取 `pubkey: hexToBytes(s.pendingMinerKeys[m.id])`、`initialStateRoot: hexToBytes(s.meta.initialStateRootHex)`、`seed: hexToBytes(s.meta.genesisSeedHex)`（32B，已在 `session_request` 时由服务端随机生成并持久化在 `s.meta.genesisSeedHex`，`createInitialPartyState` 的 `seed32` 用的也是这同一个 32B 种子从而算出 `rngS`）、`params`（`s.meta` 对应白名单参数，`rewardPerEpoch` 数字值）、`escrowRef: s.meta.escrowRef`（值 `'chain-bank:' + sessionIdHex`）、`initialState: hexToBytes(s.meta.initialStateHex)`（`PartyState` canonical UTF-8 字节））。`session_request` 阶段服务端即生成随机 `genesisSeedHex` 并用它构造 `initialState` 与 `initialStateRoot` 一起写入 `meta` 落盘，因此激活前后初始状态字节完全不变。
         - 计算 `genesisPreimage = encodeGenesisPreimage(genesisFields)`，`genesisHashHex = bytesToHex(blake3(genesisPreimage))`；调 `ledger.activateSession(sessionIdHex, { players: [...], miners: [...], params, genesisHash: genesisHashHex, initialStateRoot: rootHex, nowMs })`（`activateSession` 内已做全部 feeRecord 验签、金额/kind/nonce 校验、余额预检与原子扣款入账，`initialStateHex` 传 `bytesToHex(initialStateBytes)` 一并持久化）。
         - 激活成功后通过 `onRoomEvent(roomId, 'chain-bank', { subtype: 'activated', sessionIdHex, genesisFieldsSafe, genesisHashHex, genesisPreimageHex, committee, status: 'active' })` 广播完整公共创世信息（注意：`genesisFields` 中的 `pubkey`/`feeRecord.bytes`/`seed`/`initialState` 在广播里用 hex 字符串编码方便 `postMessage`/JSON 传输，各端收到后用统一纯函数 `assembleGenesisFields(jsonGenesis)` 还原成 `Uint8Array` 字段并**本地重算 `encodeGenesisPreimage` 逐字节比对 `genesisPreimageHex` 与 `genesisHashHex`**——防止广播或中转篡改任何字节！）。
      7. 各端（矿工页与非矿工页）收到 `activated` 后本地重组并核对 `genesisHash`；各矿工（本页有矿工实例的页面）Worker 用本矿工私钥对 `genesisPreimage` 签名并发 `gsig` 外层信封给其他矿工宿主页与协调广播（通过 `PartyMesh.sendTo` 发给委员会全部 `ownerPeerId` + 房主）；任何节点收齐 ≥3 个合法 `gsig`（`verify` 每个 `minerId` 的签名、`verifyGenesis` 检查）即组装 `genesis.minerSigs` 调 `encodeGenesis` 并**直接本地启动**（无需等所有人，≥3 矿工签名即满足 BFT 创世门槛；同时 `gsig` 也会发给房主与所有矿工页，3-of-4 矿工各自都能在 ~1 秒内凑齐 ≥3 签名起跑，`startBarrier: true, barrierTimeoutMs: 8000` 负责 4 矿工创世心跳对齐起跑线！矿工起跑后通过 `cblock` 把确认块发给所有会话成员，没凑齐签名的迟到页通过 `csyncReq` + 收到的 `gsig`（桥接把 `gsig` 也转发给请求同步的玩家页或直接对 `sessionMemberPeerIds` 广播有效 `gsig`）拿到 ≥3 创世签名组装 `genesis` 后验证 `genesisHash === s.genesisHash` 再加入对局——注意后启动的矿工用 `requestSync`（矿工间 SYNC 已有机制）追赶 `node.chain` 并重放执行到最新块再参与投票，这是 `MinerNode` 已内建的同步恢复能力）。
   - 若 `prepare` 发出后 `pendingTtlMs`（默认 120s）内未收齐矿工公钥或 `feeRecord` 签名 → `session` 停留在 `pending` 被 `expireSessions` 过期（无资金移动）；`ChainBank` 在过期时广播 `chain-bank` `{ subtype: 'expired', sessionIdHex }` 让所有页面退出 `'preparing'` 回大厅并提示原因（`ChainBank` 维护 `pendingTimers` 或复用 30s 过期 sweep 时检测 `session.status` 从 `pending` 变为 `cancelled` 且 `cancelReason` 以 `expired` 开头则广播通知）。

**配置扩展（`config/default.json` 与 `src/server/config.js`）**：
- 新增 `config.chainBank` 默认对象：
  ```json
  "chainBank": {
    "enabled": true,
    "walFile": "data/chain-bank.wal.jsonl",
    "treasuryKeyFile": "data/chain-bank-treasury.json",
    "initialTreasuryBalance": 100000000,
    "welcomeGrant": 10000,
    "faucetDaily": 500,
    "stakePerPlayer": 50,
    "feeCreate": 10,
    "rewardPerEpoch": 2,
    "rebindCooldownMs": 60000,
    "pendingTtlMs": 120000,
    "activeTtlMs": 7200000,
    "maxSettleBodyBytes": 8388608,
    "maxSyncBodyBytes": 2097152,
    "continueMinIdleMs": 15000
  }
  ```
- `rateLimit` 新增桶：`"chainBank": { "capacity": 120, "refillPerSec": 2 }`，并把 `'chainBank'` 加入 `src/server/config.js:132` 的校验键列表（`for (const name of [..., 'chainBank'])`）以及 `src/server/config.js` 对 `chainBank` 各字段的类型/范围校验（仿照 `ladder` 段校验写法；整数金额字段 `min` 合适值，`enabled` 布尔，`walFile`/`treasuryKeyFile` 字符串）。
- 环境变量覆盖（`config.js` `applyEnv` 风格沿用现有 `has/num/str/bool` 辅助）：`P2P_CHAIN_BANK`（开关）、`P2P_CHAIN_BANK_WAL`、`P2P_CHAIN_STAKE_PER_PLAYER`、`P2P_CHAIN_FEE_CREATE`、`P2P_CHAIN_REWARD_PER_EPOCH`、`P2P_CHAIN_FAUCET_DAILY`、`P2P_CHAIN_WELCOME_GRANT`。
- **保护既有测试与仓库整洁**：
  - `ChainBank` 在 `http-app.js` 中**惰性创建**（只在第一次请求 `/api/chain/bank/...` 且 `config.chainBank.enabled` 为 true 时实例化并打开 WAL 文件）；`server.js` 正式运行时首次处理请求或启动预热均可。这样现有测试里凡是不调用 `/api/chain/bank/*` 的用例**绝不会打开或创建任何 `chain-bank*` 文件**。`.gitignore` 第 13 行已经忽略整个 `data/` 目录（第 2 行已忽略 `deploy-site/`，第 1 行已忽略 `node_modules/`），因此 `data/chain-bank.wal.jsonl` 与 `data/chain-bank-treasury.json` 天然已被 git 忽略，**`.gitignore` 无需修改**（M3 范围文件去掉 `.gitignore`）。所有新增 ChainBank 测试的 WAL/treasury/ladder/identity 文件路径必须指向 `os.tmpdir()` 下临时目录并在测试结束清理，绝不写仓库 `data/`。
  - `config.js` 校验只在配置存在/启用时校验对应字段，保持旧测试自定义精简 `config` 对象若缺 `chainBank` 段时通过 `applyConfigDefaults`（若 `http-app.js` 不跑完整 `validateConfig` 则给缺省默认值；若跑 `validateConfig` 则 `config/default.json` 已补齐，`validateConfig` 只在 `chainBank` 段缺失时自动补默认值再校验——选择**缺失时用 `DEFAULT_CHAIN_BANK_CONFIG` 深合并补齐再校验**，这样所有测试手工构造的精简 config 都不会因缺 `chainBank` 段而失败！`rateLimit.chainBank` 同理缺失时补默认桶——这比要求每个测试改 config 更稳，同时 `config/default.json` 仍显式写出标准值）。

**HTTP 路由表（全部挂在 `src/server/http-app.js` 的 `/api/chain/bank/` 前缀下，直接复用闭包内 `authenticateForApi`、`authenticate`、`checkRate(req, res, 'chainBank', peerKey(peer))`、`sendJson`、`RoomError`）**：

1. `POST /api/chain/bank/register-key`
   - 鉴权（2026-12-27 勘误强制双因子）：`playerId`+`playerSecret` 经 `identity.authenticate(playerId, playerSecret)` 校验（`identity` 为 `http-app.js` 已有 `IdentityStore` 实例），且必须携带有效房间 Bearer token 经 `authenticate` 校验 `peer.playerId === body.playerId`（缺一返回 401）。
   - 限流：`checkRate(req, res, 'chainBank', 'bind:' + body.playerId)`。
   - body：`{ playerId, playerSecret, chainPubkey }`。响应：`{ ok, duplicate, chainPubkey, welcomeGranted, account }`（`account` 含 `balance` 字符串）。错误：401 无效 secret/身份、409 公钥已被他人绑定或在途托管禁止换绑、400 格式错误。
2. `GET /api/chain/bank/account?playerId=...`
   - 公开只读返回该 `playerId` 绑定账户的公开积分余额与绑定状态（不含任何 secret）：`{ ok, bound, chainPubkey, balance, playerId }`；同时提供 `GET /api/chain/bank/my-account` 用 Bearer token `authenticateForApi` 返回当前 `peer.playerId` 的绑定账户详情，前端 UI 积分面板用 `/my-account`。
3. `POST /api/chain/bank/faucet`
   - 鉴权：`authenticateForApi`（Bearer token 对应 `peer.playerId`），必须已绑链公钥（未绑则返回 400 提示先 `register-key`）。
   - 逻辑：调 `chainBank.claimDailyFaucet(peer.playerId)`（内部算 UTC `dayKey` 构造 `claimKey` 幂等，从金库 `bank_transfer` 转出 `faucetDaily`）。响应 `{ ok, duplicate, amount, balance }`。限流 `chainBank` 桶。
4. `POST /api/chain/bank/session/request`
   - 鉴权：`authenticateForApi` → `{ room, peer }`；要求 `room.hostPeerId === peer.peerId`（只有当前房主可发起会话请求，否则 403 `NOT_HOST`）；房间当前无其他 `active` 或 `pending` 链会话（`ChainBank` 维护 `roomId -> activeSessionIdHex` 索引防同一房间并发开两局链导致重复扣本金；前一会话已 `settled`/`cancelled`/`continued`（且续链完成）时才允许开新会话，`continued` 指已结转到新会话的旧记录本身不再允许开新局之外的歧义——按 `roomId` 索引只跟踪**当前有效根会话家族的最新活跃会话**，`settle`/`cancel` 后清除活跃占用允许下一局）。
   - body：`{ seatPlayerIds, botCount, settings, profile? }`。真人座位由房主显式传有序 `seatPlayerIds`（`playerId` 数组，长度 `R`）：服务端校验 `R` 为整数 `1..8`、`seatPlayerIds[0] === peer.playerId`（房主固定座位 0）、数组元素无重复且每个都是 `room.peers` 中当前在线且 `role !== 'spectator'` 的成员 `playerId`（未入席但在线的非 spectator 房间成员仍属于 `room.peers` 可担任矿工或观战，但真人在线座位由 `seatPlayerIds` 决定——限制规则：除房主外的入席真人必须等于房间全部在线非 spectator 成员中除房主外的成员按 `playerId` 字典序升序排列，即不支持房主随意把房内某个真人踢出链局而自己拉 bot 充数：`seatPlayerIds.slice(1)` 必须严格等于 `allOtherHumanPlayerIds.sort()`，不满足直接 400 `SEAT_PLAYER_MISMATCH` 并附期望列表，客户端默认按期望列表传参）。`botCount` 校验整数 `0..7` 且 `N = R + botCount` 满足 `2 <= N <= 8`。`settings` 只接受白名单字段 `boardId`（`BOARD_IDS` 之一）、`trophiesToWin`（整数 `1..10`）、`minigameEveryRounds`（整数 `0..5`），其余未知键忽略不写入创世；已传入的白名单键若值非法（如 `boardId` 不在白名单、`trophiesToWin` 非整数或越界）直接 `400 BAD_SETTINGS`（2026-12-27 勘误收紧，不静默丢默认值），未传的键使用引擎默认。`profile` 可选 `'online' | 'online-far'`，缺省 `'online'`（服务端白名单映射参数，拒绝任意毫秒数）。若客户端传了 `stakePerPlayer` 字段且数值不等于服务端 `config.chainBank.stakePerPlayer` 则 400 拒绝。
   - 服务端为每个真人座位查 `accountBindings.get(playerId)` 得到绑定 `chainPubkey`；任一真人未绑链公钥则返回 409 `PLAYER_KEY_NOT_BOUND` 并在 `details.missingPlayerIds` 列出未绑者（前端在开局前引导全房自动 `register-key` 并重试）。
   - 字段生成与单次落盘顺序（严格按此顺序消除 `gameId` 循环依赖）：
     1. `ChainBank` 先在服务端预生成 `sessionIdBytes = crypto.randomBytes(16)` 与 `sessionIdHex = bytesToHex(sessionIdBytes)`，确认 `ledger.sessions.has(sessionIdHex)` 为 false；
     2. 用该 `sessionIdHex` 生成 `genesisSeed = crypto.randomBytes(32)`（`genesisSeedHex`）并调 `createInitialPartyState({ seed32: genesisSeed, sessionIdHex, roster, rules: { settings: 白名单 settings, maxEpochs: PARTY_DEFAULTS.maxEpochs, botDelayFrames: 12, turnTimeoutFrames: 360 } })` 构造 `initialState`（此时 `core.gameId` 已等于 `'g' + sessionIdHex`），算 `initialStateRoot` 与 `initialState` canonical bytes hex，生成 `expectedFeeNonces` 与 `minerSlots`；
     3. 单次调用 `ledger.requestSession({ hostPubkey: 房主绑定 chainPubkey, rulesHash: PARTY_RULES_HASH_HEX, rewardBudget: BigInt(rewardBudget), feeCreate: BigInt(feeCreate), feeJoin: 0n, escrowRef: 'chain-bank:' + sessionIdHex, sessionId: sessionIdHex, kind: 'party', funderPubkey, stakePerPlayer, seatCount: N, seatIsBot, expectedFeeNonces, plannedPubkeys, meta: { roomId, profile, settings: 白名单settings, botCount, seatPlayerIds, roster, genesisSeedHex, initialStateHex, initialStateRootHex, rulesHashHex: PARTY_RULES_HASH_HEX, escrowRef, params: 完整params对象, rewardPerEpoch, stakePerPlayer, feeCreate, minerSlots } })`——利用 `requestSession` 原生支持的 `sessionId` 参数（`ledger.js:365,378-387` 支持外部预分配 16B id）把上述全部字段连同 `meta` 放进**唯一一条 `session_request` WAL 事件**一次落盘（`requestSession` 已有的 `hostPubkey` 余额预检改为按 party 规则只预检 `hostPubkey` 余额 ≥ `stakePerPlayer + feeCreate` 与金库余额 ≥ `rewardBudget`）。
   - 响应与广播：返回给房主 `{ ok, sessionIdHex, session: sessionViewWithParty(s), minerSlots, feePlan: [{ pid, pubkeyHex, kind, amount: String(amount), nonce, sessionIdHex }] }`；同时 `ChainBank` 调 `onRoomEvent(roomId, 'chain-bank', { subtype: 'prepare', sessionIdHex, status: 'pending' })` 广播轻量通知（< 200B）给全房。
   - **消息大小定稿规则**：所有 `chain-bank` 房间广播（经 `rooms.addMessage` 走服务端房间消息队列，非 P2P DataChannel，但也要控制消息队列开销）一律只携带轻量字段 `{ subtype, sessionIdHex, status, result?, winnerSeat?, poolPayouts?, ladderRecorded? }`（< 1KB），绝不携带 `initialState`、创世大字节、区块列表或全链 `headers`；客户端收到轻量通知后自行 `GET /session/:id` 拉取公开详情。
5. `GET /api/chain/bank/session/:id`（公开只读）：
   - 全部返回内容从持久化的 `s` 字段与 `s.meta`（以及激活时的 `s` 创世绑定字段）派生，保证服务端重启后响应完全一致：
     `{ ok, session: sessionViewWithParty(s), minerSlots: s.meta ? s.meta.minerSlots : (s.miners || []), plan: { roster, seatPlayerIds, profile, settings, botCount, params, genesisSeedHex, initialStateRootHex, initialStateHex, rulesHashHex, escrowRef, feePlan, feeSubmittedPids, minerKeySubmittedIds, pendingFeePids, pendingMinerIds } }`（`feePlan` 在 `pending` 时含完整待签参数供客户端核对签名，`active` 后也返回供审计；`feeRecord` 已提交的 109B `feeRecordHex` 也在 `plan.feeRecords` 中公开返回，因为创世 `players` 本就包含它）；当 `s.status === 'active'` 时额外返回顶层 `genesis`（JSON-safe 创世字段：`sessionIdHex`、`rulesHashHex`、`players: [{ pubkeyHex, feeRecordHex }]`、`miners: [{ id, pubkeyHex }]`、`initialStateRootHex`、`seedHex: s.meta.genesisSeedHex`、`params`、`escrowRef`、`initialStateHex`）以及 `genesisPreimageHex` 与 `genesisHashHex`（客户端本地用 `hexToBytes` 组装后重算 `encodeGenesisPreimage` 与 `partyStateRoot` 逐项核对）。
   - `sessionView` 增加 `rootMatchId` 与 `meta`（只读公开对象，含 `minerSlots`/`roomId`/`roster`/`profile` 等公开元信息——`sessionView` 直接输出 `rootMatchId: s.rootMatchId || null` 与 `minerSlots: s.meta ? s.meta.minerSlots : null` 便于前端读取）字段，`roomId` 从 `s.meta.roomId` 读取；服务端内存维护 `activeRoomSession` Map（`roomId -> 当前活跃根家族最新 sessionIdHex`），启动时遍历重放完的 `ledger.sessions` 中 `kind === 'party'` 且 `status === 'active'` 的会话重建（`continued` 旧会话 `status` 非 `active` 自然跳过，正好只留下最新活跃续链会话）。
6. `POST /api/chain/bank/session/:id/miner-key`
   - 鉴权 `authenticateForApi`：统一规则——提交者 `peer.peerId` 必须等于目标 slot 的 `ownerPeerId`：普通 `pending` 阶段从 `s.meta.minerSlots` 找 `id === Number(body.minerId)` 的 slot（原生矿工的 `ownerPeerId` 是矿工 peer 本人，补位矿工的 `ownerPeerId` 是房主 `peerId`，天然一条规则覆盖两者）。请求 body 为 `{ minerId, pubkeyHex, phase?: 'initial' | 'continue' }`（`phase` 默认 `'initial'`；`phase === 'continue'` 时校验目标 slot 在 `continuePlan.minerSlots` 中同样按 `ownerPeerId` 鉴权）。
   - 幂等：同一 `minerId` 重复提交相同 `pubkeyHex` 返回 `{ ok:true, duplicate:true }`；若已激活（`s.status !== 'pending'`）则幂等忽略或返回当前状态；不同公钥重复提交在 `pending` 且未激活时拒绝（`MINER_KEY_LOCKED` 409）防中途换公钥搅局。`ChainBank` 把已收矿工公钥持久化：收到公钥不直接改状态，用轻量 WAL 事件 `session_miner_key` `{ sessionIdHex, minerId, pubkeyHex }` 记录（`_applyEvent` 把 `s.pendingMinerKeys = s.pendingMinerKeys || {}` 中 `s.pendingMinerKeys[minerId] = ev.pubkeyHex` 赋值——纯赋值幂等），重启后未激活的 pending 会话依然能收齐剩余项继续激活！同样 `submit-fee` 用轻量 WAL 事件 `session_fee_submit` `{ sessionIdHex, pid, feeRecordHex }`（`_applyEvent` 写 `s.pendingFeeRecords[pid] = ev.feeRecordHex` 纯赋值），收齐时 `activateSession` 一条 WAL 原子扣款激活。这样即使房主在收集签名中途重启，已收集的 feeRecord 与矿工公钥都在 WAL 里不丢失！（`_applyEvent` 对未知事件类型会抛 `WAL_CORRUPT`（`ledger.js:304`），所以新增 `bank_meta_init`、`bank_account_bind`、`bank_transfer`、`session_miner_key`、`session_fee_submit`、`session_continue` 全部必须在 `ledger.js` 的 `_applyEvent` switch 中注册对应 `case`——这是硬性清单，一个都不能漏！）
7. `POST /api/chain/bank/session/:id/submit-fee`
   - 鉴权 `authenticateForApi`：要求 `s.status === 'pending'`（已 `active` 则幂等返回 `{ ok: true, duplicate: true }` 不重复记账）；body 为 `{ pid, feeRecordHex }`；校验 `pid` 为整数 `0..R-1` 且该 `pid` 对应真人 `playerId`（`s.meta.seatPlayerIds[pid]`）等于 `peer.playerId`（本人只能提交本人 `pid` 的 feeRecord，不能代他人提交）。
   - 落 WAL **之前**先做完整预验（用与 `activateSession` party 分支同一校验辅助函数）：`feeRecordHex` 解码为 `{ ...decodeFeeRecord(raw), bytes: raw }`，核对 `pubkey` hex 等于 `s.plannedPubkeys[pid]`、`kind`（`pid===0 ? 0 : 1`）、`amount`（`pid===0 ? feeCreate+stakePerPlayer : stakePerPlayer`）、`nonce === s.expectedFeeNonces[pid]`，以及 `verifyFeeRecord` Ed25519 签名有效；预验失败直接返回 400/401 错误，**绝不写 `session_fee_submit` WAL**。预验通过才 `_commit` `session_fee_submit`（同 `pid` 重复提交相同 `feeRecordHex` 幂等；不同 `feeRecordHex` 在 `pending` 下拒绝 `FEE_ALREADY_SUBMITTED` 409，防替换重放）。
   - 每次成功落 `session_miner_key` 或 `session_fee_submit` 后，`ChainBank` 检查 `s.pendingMinerKeys` 已有全部 4 个矿工席公钥且 `s.pendingFeeRecords` 已有全部 `R` 个 `pid` → 若齐则立即尝试自动 `activateSession`（commit 前再验全部真人账户余额与金库余额充足后原子扣款激活，成功即广播 `{ subtype:'activated', sessionIdHex, status:'active' }`；若因余额不足抛 `INSUFFICIENT_BALANCE` 则保持 `pending` 未扣款状态，向请求方返回明确 `ready:false, reason:'INSUFFICIENT_BALANCE'` 提示玩家补给，或留待 `pendingTtlMs` 过期自动取消，不产生任何资金移动）。
8. `POST /api/chain/bank/session/:id/activate`
   - 鉴权 `authenticateForApi`（房间成员即可调用）：幂等——若已 `active` 直接返回 `{ ok:true, duplicate:true, ... }`；若 `pending` 且条件齐则执行激活并广播 `subtype:'activated'`；未齐返回 `{ ok:true, ready:false, missingMinerIds, missingFeePids }`（200，非错误）。
9. `POST /api/chain/bank/session/:id/cancel`
   - 鉴权 `authenticateForApi`：`s.status === 'pending'` 时仅房主可取消（`room.hostPeerId === peer.peerId`）；`active` 时拒绝手动取消（返回 409 `ACTIVE_CANCEL_DISABLED`，提示对局已开始，奖池将由链结算或 TTL 过期自动全额退还）。调用 `ledger.cancelSession`（内部幂等与退款公式见 §10.4）并广播 `{ subtype:'cancelled', sessionIdHex }`。
10. `POST /api/chain/bank/session/:id/settle`（自动结算核心接口）
    - 鉴权 `authenticateForApi`：`peer` 必须是该房间成员；`readJsonBody` 传入该路由专用上限 `config.chainBank.maxSettleBodyBytes`（默认 8 MiB）——需给 `http-app.js:168` 的 `readJsonBody(req, { allowPlain = false, maxBytes = config.limits.maxBodyBytes } = {})` 增加可选 `maxBytes` 参数并用它替换 `:179` 的 `config.limits.maxBodyBytes`（向后兼容，不传时与原来完全相同）。
    - body（唯一格式）：`{ endBlock: hexString, rewards: [{ minerId, epochs, amount: string }], blocks: [{ headerHex: string, payloadsHex: string[], commitsHex: string[] }] }`（不接收单独的 `headers` 数组参数，统一由 `blocks.map(b => b.headerHex)` 派生，杜绝 headers 与 payloads 不对齐）。
    - 服务端验证与派奖两步顺序（在 `ChainBank` 中串行同步执行，中间无 `await` 让出，保证 Node 单线程内对账本的原子独占）：
      1. **先做 `PartyEngine` 全链确定性重放验证** `verifyFullChainReplay(s, blocks, decodedEndBlock, rewards, verifyFn)`：从 `s.initialStateHex`（或 `s.meta.initialStateHex`）解码 `startPs` 起逐块（`e = 0..blocks.length - 1`）用与 `ChainClient` 共享的纯区块验证函数校验 header 版本/会话/epoch/`prevStateRoot`/proposer 签名/`commitRoot`/`revealRoot`，并用 `PartyEngine.execute` 重算 `exec.stateRoot` 必须等于 `header.newStateRoot`；累计各块 `proposerId` 出块次数重算矿工奖励列表（每矿工 `amount = epochs * BigInt(params.rewardPerEpoch)`），要求与请求传入的 `rewards` 排序规范化后逐项金额一致；重放末态的块头哈希（`headerHash` 最后一块 `headerBytes`）必须等于 `decodedEndBlock.lastBlockHash` 且 `decodedEndBlock.lastEpoch === blocks.length - 1`；当 `decodedEndBlock.result` 为 `0`（正常）或 `2`（平局）时还要求重放末态 `exec.finished === true`（`result === 0` 时还要求末态 `winnerSeatOf` 等于 `decodedEndBlock.winnerSeat`！——双保险校验 `winnerSeat` 不仅是真座位而且确实等于本机重放出的胜者座位！`result === 1` 审计冻结允许末态 `finished === false`）。任何一步不符抛 `LedgerError`（4xx 错误码如 `REPLAY_STATE_ROOT_MISMATCH`/`WINNER_SEAT_REPLAY_MISMATCH`），不写任何账本事件。
      2. **重放全过后再调 `ledger.settleSession(sessionIdHex, { endBlock: hexToBytes(body.endBlock), rewards: body.rewards, headers: body.blocks.map(b => b.headerHex) })`**：由 `LedgerService` 继续做 ≥3 矿工签名验证、`totalFee` 匹配、`rewardsRoot` 匹配、`totalReward <= escrowRemaining`、全头链连续与幂等检查，并执行 §10.4 的 `poolPayouts` 派奖/退款与矿工预算记账（`LedgerService.settleSession` 公共签名不变，只内部扩展 party 分支逻辑）。
    - 上述“先全链执行重放验证 `winnerSeat`、再账本验签派奖”的组合，把 `winnerSeat` 的可信度提升到了与状态根同级：即使 ≥3 个矿工串谋在 EndBlock 里签了某个 `winnerSeat`，只要它与服务端重放真实链状态得到的胜者座位不一致，`ChainBank` 直接拒绝派奖！
    - 幂等与响应：无论首次结算成功还是 `duplicate:true` 返回，都返回 `{ ok, duplicate, settlement, session: sessionViewWithParty }` 并广播 `chain-bank` `{ subtype: 'settled', sessionIdHex, result, winnerSeat, poolPayouts, settlement }`（若首次广播已发，重复请求也广播一次轻量 `settled` 状态无害，前端按 `sessionIdHex` 幂等刷新 UI）。`LadderStore` 写入由 `LadderStore` 自身 `matchId` 幂等保护（`ladder.js:240-244`）保证只记一次分，且只在首次非重复结算后触发。
11. `POST /api/chain/bank/session/:id/sync-blocks`
    - 鉴权 `authenticateForApi`（房间成员）；body 上限 `maxSyncBodyBytes`（默认 2MB）。body：`{ blocks: [{ headerHex, payloadsHex, commitsHex }] }`。
    - 服务端把块追加到该会话的 `verifiedPrefixes.get(sessionIdHex).blocks` 连续已验证前缀：从 `prefix.length`（下一个期望 epoch）起逐块用与 `ChainClient` 共享的验证器（proposer 签名/轮换、`prevStateRoot`、`commitRoot`/`revealRoot`、`PartyEngine` 重算 `newStateRoot`）验证，跳过 `epoch < prefix.length` 的旧块，只追加从 `epoch === prefix.length` 起连续验证通过的块（批次内若有断档/坏块则停在断档处并返回 `accepted` 数量，绝不跳号缓存）；缓存上限为 `maxEpochs + 8` 块。每次成功追加新区块更新 `prefixLastBlockAtMs = now()`。会话进入 `settled`/`cancelled`/`continued` 超过 10 分钟后从内存 `verifiedPrefixes` 清除缓存（仅释放内存，不影响账本已持久化状态；续链已完成也不需要旧前缀）。响应 `{ ok, accepted, contiguousHeight: prefix.length - 1, nextEpoch: prefix.length }`。
    - 客户端定期（每推进约 10 个确认 epoch 或每 5s）增量 `POST /sync-blocks` 上传新确认块，使服务端始终持有接近最新的已验证区块前缀——这样即使后续所有矿工同时离线，服务端也能凭自己验证过的前缀完成 `session/continue` 重放，不依赖任何离线矿工重新上线。
12. `POST /api/chain/bank/session/:id/continue`（执行续链原子结转）
    - 鉴权 `authenticateForApi`：必须是当前 `room.hostPeerId === peer.peerId`（新房主）。
    - 触发前条件：旧会话 `s.kind === 'party'`、`s.status === 'active'`；由 `verifiedPrefixes` 前缀元信息取停滞起算时间 `lastProgMs = Math.max(s.activatedAtMs, prefixLastBlockAtMs || 0, chainBankStartedAtMs)`（`prefixLastBlockAtMs` 为本次服务端运行期内最近一次 `sync-blocks` 成功追加新区块的时间，未追加过则为 0），要求 `now() - lastProgMs >= config.chainBank.continueMinIdleMs`（默认 15s）；且距本房间上次成功续链 ≥ 30s（内存 `lastContinueAtByRoom` 冷却）；从已验证前缀重放的 `curPs.core.phase !== 'finished'`（已分胜负则拒绝续链并提示走正常结算）。
    - 请求 body：`{}`（区块从服务端已验证前缀取、新矿工公钥从 `continuePlan` 取）。服务端要求旧会话当前存在已收齐 4 个新矿工公钥的 `continuePlan`（缺失或未满 4 个则 409 `CONTINUE_PLAN_NOT_READY` 提示先调 `continue-prepare` 并等公钥到齐）。
    - 执行：按 §10.5 组装新 `genesis` 字段与新会话参数（`players` 用旧 `s.feeRecordBytesList` 的 109B hex 还原 `{ ...decodeFeeRecord(bytes), bytes }`（`decodeFeeRecord` 已解出 32B `pubkey`，顺序即旧 `players` 顺序 `0..R-1`）、`miners` 用 `continuePlan` 公钥按 `0..3` 排列、`initialState` 为服务端重放出的 `curPs` bytes、`initialStateRoot = partyStateRoot(curPs)`、`seed` 为新随机 32B（`genesis.seed` 只进创世哈希，引擎用 `curPs.rngS`）、`escrowRef = 'chain-bank:' + newSessionIdHex`），计算 `genesisPreimage` 与 `genesisHashHex`，调 `LedgerService.continueSession` 一次 `_commit` `session_continue` 完成旧链矿工已出块奖励发放、旧余矿工预算退金库、旧会话置 `'continued'` 清零三项负债、新会话 `status:'active'` 承接 `playerPool`/`feesCollected`/`seatPubkeys`/`rootMatchId`/`rootActivatedAtMs` 并由金库出资 `newRewardBudget`。成功后清除旧会话 `continuePlan`、设置 `lastContinueAtByRoom` 冷却、把 `activeRoomSession` 中该 `roomId` 的指针改为 `newSessionIdHex`，广播 `{ subtype:'continued', oldSessionIdHex, sessionIdHex: newSessionIdHex, status:'active' }` 给全房。返回 `{ ok, sessionIdHex: newSessionIdHex, session, genesis: jsonSafeGenesis }`（`genesis` 为 JSON-safe 未签名 genesis 字段、`genesisPreimageHex` 与 `genesisHashHex`；带 ≥3 矿工签名的完整 `genesisBytes` 由新矿工页各自签名聚合产出，见下段）。
    - 客户端收到 `continued` 通知（或轮询发现旧会话 `status === 'continued'` 有 `continuedToSessionId`）后：不退出房间、不重新缴本金；各端用 `GET /session/:id` 拉新会话 `genesis` JSON 本地组装并核对 `genesisHashHex`/`initialStateRoot`；`continue-prepare` 阶段本页 Worker 已为所分配的新矿工 `minerId` 生成好新矿工 Ed25519 密钥（Worker 内调 `assignMiners` 以 `reset` 模式为新委员会建实例并保留在 Worker 内，`reset` 只替换新链实例不动旧展示状态），收到 `continued` 后各新矿工用内存中的新私钥签 `genesisPreimage` 互发 `gsig`（发给委员会各 `ownerPeerId`）——收齐 ≥3 个合法 `gsig` 即组装 `minerSigs`（按 `minerId` 升序）调 `encodeGenesis` 得 `genesisBytes` 并用 `decodeGenesis(genesisBytes)`（自动带精确 `.preimage`）启动本地新链矿工实例（`curPs` 作为初始状态，`R`/`pid`/`seatMap` 完全不变）；未参与新委员会的纯玩家页和未及时凑齐 `gsig` 的页面通过 `csyncReq`/`csyncRes` 从已启动节点获取 `csyncRes.genesisHex`（完整 `encodeGenesis` 字节 hex，几百字节）本地 `decodeGenesis` + `verifyGenesis(≥3)` + 核对 `blake3(genesis.preimage)` hex 等于银行新 `genesisHashHex` 后创建 `ChainClient` 并追平新链区块继续输入。奖池与平台费最终只由新链 EndBlock 结算一次（`rootMatchId` 与 `rootActivatedAtMs` 继承旧会话，旧会话永久 `'continued'` 不可结算）。
13. `POST /api/chain/bank/session/:id/continue-prepare`（续链准备新委员会公钥）
    - 鉴权 `authenticateForApi`：必须是当前 `room.hostPeerId === peer.peerId`。旧会话须 `s.status === 'active'` 且 `kind === 'party'`。body `{}`。
    - 服务端按 §10.6 当前在线 `room.peers` 重算新矿工席位分配 `newMinerSlots`（`id` 0..3、新 `ownerPeerId`、`endpointKey` 加 `:c<序号>` 或保持唯一规则——注意若续链后新委员会仍包含同一 `ownerPeerId` 担任同一 `minerId`，**`endpointKey` 必须与上一轮链不同以避免旧链在途分片误投新链矿工实例**：规定续链后所有新矿工 `endpointKey` 统一加后缀 `':r' + 新会话代数`，其中代数 `continuationGen` 从 1 开始随每次续链递增并记录在 `continuePlan.continuationGen` 与新会话 `s.meta.continuationGen`（持久化），首次开局 `continuationGen = 0` 不加后缀）生成 `continuationGen`，存入 `ChainBank` 内存 `continuePlans`（`sessionIdHex -> { minerSlots, continuationGen, pubkeys: {}, createdAtMs }`；纯内存临时计划不涉资金变动，服务端重启或超过 60s 未完成后新房主重新调本接口即可，无需 WAL）。广播 `{ subtype:'continue-prepare', sessionIdHex }`；各新矿工 `ownerPeerId` 页面在本地 Worker `assignMiners`（带 `resetForNewChain: true` 为新链准备实例槽位或为新链预生成密钥槽位）生成新矿工私钥并调 `miner-key`（`{ phase:'continue', minerId, pubkeyHex }`）上报到 `continuePlan.pubkeys`；`GET /session/:id` 顶层返回 `continuePlanSummary`（`{ continuationGen, submittedMinerIds, missingMinerIds, minerSlots }`，不泄露任何私钥）供新房主轮询。
14. `GET /api/chain/bank/active-session?roomId=<roomId>`（只读查询房间当前活跃链会话）
    - 公开只读；`roomId` 校验非空字符串且不超过 64 字符。返回 `{ ok, session }`：若 `activeRoomSession` 中有该房间会话则返回 `{ ok: true, session: sessionViewWithParty(ledger.sessions.get(id)), continuedFrom: 父会话 id 或 null }`；若房间无活跃会话但最近 10 分钟内有 `settled` 会话则返回最近一次摘要并标 `status`（前端按 `status === 'active'` 决定是否重连进链）；完全无记录返回 `{ ok: true, session: null }`。
15. `GET /api/chain/bank/session/:id/blocks?fromEpoch=<n>`（只读返回服务端已验证连续前缀区块）
    - 公开只读（区块为全网公开数据）；`fromEpoch` 必须为整数 `0..1000000`（非法 400）。从 `verifiedPrefixes.get(sessionIdHex)` 的已验证连续前缀中取 `epoch >= fromEpoch` 的前 **100** 块返回 `{ ok, nextEpoch: prefix.length, blocks: [...] }`（每块 `{ headerHex, payloadsHex, commitsHex }`，HTTPS 传输单批约 100KB 远低于 `maxSettleBodyBytes` 但为防超大响应限制在 100 块约 60–80KB）。供刷新恢复与迟到玩家在 P2P `csyncReq` 之外多一条可靠拉块通道。

### 10.7 自动结算与天梯写入规则（`ChainBank` 内）

- 触发者：任何在房真人客户端（由 `PartyWorkerHost` 在确认 finished 且收齐 EndBlock 后自动通过主线程调 `POST /session/:id/settle`，每客户端只针对当前会话自动尝试最多若干次、失败指数退避重试直到会话 `status === 'settled'`；服务端完全独立重放验证，因此重复/恶意提交无害）。
- `LadderStore` 写入（在 `ChainBank` 的 `settle` 包装中，`ledger.settleSession` 返回后执行；仅当本次返回 `duplicate === false` 时执行一次，`LadderStore` 自身 `matchId` 幂等再兜底一次）：
  - `matchId` 固定为根会话家族的 `s.rootMatchId`（字符串，形如 `'chain-' + 根sessionIdHex`，长度 38 字符，满足 `MATCH_ID_RE = /^[A-Za-z0-9_.:-]{8,64}$/`）：持久化在会话字段 `s.rootMatchId` 上——`session_request` `_applyEvent` 初始化 `s.rootMatchId = ev.rootMatchId || ('chain-' + ev.sessionIdHex)`（公共 `requestSession` 无需外部传，自动等于 `'chain-' + sessionIdHex`），`session_continue` 新会话取旧 `s_old.rootMatchId`（在 `session_continue` 事件 `newSession.rootMatchId` 字段预置后由 `_applyEvent` 直接赋值）；**同时 `session_continue` 事件中的 `newSession.meta` 必须是由公共方法构建的全新 `meta` 对象**（基于旧 `s_old.meta` 展开拷贝并覆盖以下新值：`minerSlots: newMinerSlots`、`continuationGen: continuePlan.continuationGen`、`genesisSeedHex: 新随机 32B 的 hex`、`initialStateHex: bytesToHex(curPs canonical bytes)`、`initialStateRootHex: bytesToHex(partyStateRoot(curPs))`、`escrowRef: 'chain-bank:' + newSessionIdHex`、`params: newParams`，`roomId`/`roster`/`seatPlayerIds`/`settings`/`botCount`/`profile` 等继承不变），`newSession` 顶层 `initialStateHex`、`initialStateRoot`、`genesisHash`（存 `hexToBytes(genesisHashHex)` 后的字节）与 `params` 也必须用与 `meta` 完全相同的这一组新值写入——从而保证续链后 `GET /session/:id` 用 `s.meta` 重组出的 `genesis` 其 `encodeGenesisPreimage` 哈希严格等于账本记录的 `s.genesisHash`（测试对每次续链后的会话断言 `blake3(encodeGenesisPreimage(assembleGenesisFields(GET返回的genesis)))` hex 等于 `s.genesisHash` hex，锁住这一集成不变量）；`sessionView` 同步输出 `rootMatchId`。由于旧会话在 `session_continue` 后 `status === 'continued'`，`settleSession` 第 633 行 `if (s.status !== 'active') throw BAD_STATUS` 永久拒绝旧会话再结算，因此整条会话家族**只有最后活跃链的 EndBlock 能触发一次结算，且天梯 `matchId` 固定为根 `rootMatchId` 绝不重复计分**。
  - 是否计天梯分条件（严格同时满足，否则只发积分奖池不写天梯并在广播里带 `ladderSkipped` 原因）：
    1. `config.ladder.enabled` 且 `ladder` 实例可用；
    2. `s.kind === 'party'` 且结算 `result === END_RESULT.NORMAL (0)`；
    3. 胜者座位 `winnerSeat` 是**真人出资座位**：`s.seatPubkeys[winnerSeat]` 非 null；
    4. 反查胜者与参赛真人的 `playerId`：对每个 `seat` 满足 `s.seatPubkeys[seat]` 非空的座位，用 `this.bindingOwners.get(s.seatPubkeys[seat])` 查绑定的 `playerId`（WAL 持久化双向绑定，重启后也在），要求查到的 `playerId` 非空且符合 `LADDER_PLAYER_ID_RE = /^[A-Za-z0-9_-]{6,48}$/`；收集去重后的真人参赛列表 `humans = [{ playerId, name }]`（`name` 从 `IdentityStore` 记录或 `room.peers` 查找，缺省 `'玩家'`），要求 `humans.length >= LADDER_RULES.minPlayers`（即 `>= 2`；仅 1 真人对 bot 的局不记天梯胜负分，但仍正常结算奖池）。奖池构成严格按 Q4 已批准公式：bot 座位不注资，`playerPool = R × stakePerPlayer` 只由 `R` 名真人的质押构成（`R` = 真人座位数 = `genesis.players.length`，不是总座位数 `N`）。例：`R = 3` 名真人、`N = 5`（另 2 个 bot），`stakePerPlayer = 50` → `playerPool = 150`；真人 A 夺冠则 A 得 150；bot 座位夺冠或平局则 A/B/C 各退 50；`R = 1`（1 真人对多 bot）时 `playerPool = stakePerPlayer`，真人冠军拿回应得质押、bot 赢退回质押（净输赢为 0，不额外增发奖池）；
    5. 防刷最短时长：服务端当前时间 `nowMs` 减 `s.rootActivatedAtMs` 得到 `matchMs`，要求 `matchMs >= (config.ladder.minMatchMs || 0)`（默认 `60000` ms = 60s；若链上完整打完一局时间短于 60s 则不写天梯分但积分奖池照发，记录 `ladderSkipped: 'MIN_MATCH_DURATION'`，与现有 `ladder.minMatchMs` 防刷规则一致）；`dailyPointCap` 由 `LadderStore.recordMatch` 内部按 UTC 日自动执行。
    - 满足全部条件时调 `ladder.recordMatch({ matchId: s.rootMatchId, roomId: s.roomId || '', players: humans, winnerId: winnerHumanPlayerId })`（`winnerHumanPlayerId` 为胜者座位绑定的 `playerId`），捕获 `RoomError` 记录日志不使已完成的账本结算回滚（账本已 `_commit` 落盘，天梯写入失败只影响积分榜并记录错误码 `ladderError` 供排查，绝不回滚或重复派奖）。
- `ChainBank` 结算后清理房间当前活跃会话占用索引（`roomId` 的活跃会话指针清除，允许房间在短暂展示结算后由房主开下一局新链）。客户端收到 `chain-bank` `{ subtype:'settled', ... }` 房间消息（或轮询 `GET /session/:id` 看到 `status==='settled'`）后：更新 UI 显示派奖结果（每个真人得了多少/退回多少积分、平台费、矿工出块奖励与 `winnerSeat` 对应的冠军名字），把 `ChainPartySession` 切到结算展示态（保留棋盘终局画面与回放查看，点击“继续/返回大厅”走现有 `party.js:675-685` 按钮回调）。

### 10.8 端到端生命周期时序（开局 → 对局 → 终局派奖 / 异常续链）

**正常线上开局（全部默认链原生）**：
1. 房主点击开局（`lobby.js`）。所有在线真人（房主 + 其余座位真人）页面在进房或收到开局准备广播时已自动完成 `ensureChainIdentity()`（本地派生 `chainSeed` → 调 `POST /register-key` 绑定 `chainPubkey` → 若未开户首次自动发放 `welcomeGrant`）。
2. 房主调 `POST /session/request`（带 `seatPlayerIds`、`botCount`、`settings`）→ 服务端落 `session_request`（`pending`，不扣钱）、计算 `minerSlots`（前 4 字典序在线 peer 任原生矿工、其余由房主本地补位）与 `feePlan`、`initialState`（用服务端 `genesisSeed`）并返回；同时向房间广播轻量 `chain-bank` `{ subtype:'prepare', sessionIdHex }`。
3. 所有房间 peer 收到 `prepare`（或客户端 1s 轮询 `GET`）→ 各自进入 `ChainPartySession`（房主已是 `'host'`、其余真人/观战者若还在大厅则弹出“链对局准备中”或直接创建 `ChainPartySession({ mode: 'guest' })` 进入准备界面，避免开局后 guest 还在旧大厅等快照）。各被选矿工 `ownerPeerId` 页面在本地 Chain Worker 生成对应 `minerId` 的矿工 Ed25519 密钥对并 `POST miner-key`；各真人座位 `pid` 页面根据 `GET` 返回的 `feePlan` 用自己的 `chainSeed` 调 `signFeeRecord` 本地签名（`amount`/`kind`/`nonce` 与 `feePlan` 逐项核对一致才签，不一致拒绝签名并报错——**客户端独立核对服务端给出的扣款金额，防服务端配置被临时篡改时误签高额扣款**）后 `POST submit-fee`。
4. 4 个矿工公钥 + `R` 条 feeRecord 收齐 → `ChainBank` 自动（或 `activate` 触发）执行原子 `activateSession`：校验全部签名与余额，一次性从各真人账户扣 `feeRecord.amount`（含房主 `feeCreate + stakePerPlayer`）、从金库扣 `rewardBudget` 矿工预算入 `escrowRemaining`，`s.playerPool = R * stakePerPlayer` 锁定，`s.status = 'active'`，记录 `genesisHash`、`initialStateRoot`、`initialStateHex` → 广播 `chain-bank` `{ subtype:'activated', sessionIdHex }`。
5. 所有端 `GET /session/:id` 拿到 `genesis` 公共 JSON → 本地 `assembleGenesisFields` 重组 `genesisFields`，重算 `encodeGenesisPreimage` 并核对 `genesisHashHex`，本地 `PartyEngine` 重算 `partyStateRoot(initialState)` 核对 `initialStateRoot` → 全部一致才继续（任一不一致立即退出并报错“创世与账本绑定不符”，绝不在不一致创世下游戏）。
6. 矿工页各自对本机持有的矿工实例用本地私钥签 `genesisPreimage` 得到 `gsig` 互发；每个矿工页收齐 ≥3 个 `gsig` 组装 `genesis.minerSigs` → `encodeGenesis` 得 `genesisBytes` → 在本地 Chain Worker 启动本页所有矿工 `MinerRuntime`（含房主补位矿工，各走各的 `endpointKey` 与 `VirtualMinerMesh`）并开始本机玩家 `PartyPlayerDriver` 发 commit/reveal。任一已启动节点响应 `csyncReq` 时在 `csyncRes` 附带完整 `genesisHex`，其他尚未凑齐 `gsig` 的玩家页/迟到矿工页从 `csyncRes` 拿到 `genesisHex` 本地 `decodeGenesis` + `verifyGenesis(≥3)` + 核对 `genesisHashHex` 后启动本地节点（矿工）或 `ChainClient`（纯玩家）追上链高度。**账本 `active` 且创世哈希匹配且创世 ≥3 签名验证通过——三者全部满足才允许本地对局逻辑开始响应输入/渲染开局，严格兑现“账本未 activate 成功前不开链”。**
7. 对局进行：4 矿工按 commit-reveal BFT 执行 `PartyEngine`；客户端 `ChainPartySession` 用确认块更新权威 `state` 并跑小游戏 60fps 本地预测 overlay；`party.js` 画面、道具、商店、小游戏渲染、音效、回放录制照常工作；UI 顶部链徽标显示 `链原生 · 已确认 epoch N · 独立矿工 X/4` 与银行奖池金额 `playerPool`、链延迟指标。客户端增量定期 `POST /sync-blocks` 把已确认区块提交给 `ChainBank` 缓存连续已验证前缀（供停滞续链用），玩家页之间用 P2P `cblock`/`csyncReq` 实时分发确认块。矿工账户的 `pubkey`（矿工 Ed25519 公钥 hex）就是矿工在 `LedgerService` 的账户键（激活前自动建 `balance 0` 账户），矿工出块奖励直接入对应矿工公钥账户；矿工奖励查询 UI 可通过 `GET` 会话 `credits` 查看。
8. 终局与自动派奖：
   - 某 epoch 分出胜负（或 `maxEpochs` 平局）→ 4 矿工确认该块进入 `EndSettlement` → 产出 99B `EndBlock`（含 `result` 与 `winnerSeat`）并互传合并到 ≥3 签名（`Done`）。
   - 任一已启动节点收到/形成 ≥3 签名 EndBlock 后向所有会话 peer 发送轻量 `cend` `{ __pc:1, k:'cend', sid, endBlockHex }`（本地矿工 `onEndBlock` 回调与 `Done` 态轮询 `node.endBlockFinal` 触发，按 `endBlockHex` 或 `(lastEpoch, winnerSeat)` 去重）。各真人页收到后确保本地 `ChainClient` 连续持有 `0..lastEpoch`（不够先用 P2P `csyncReq` 或 HTTPS `GET /session/:id/blocks` 拉齐），从 `chainClient.blocks` 组装 `blocks`（每块含 `headerHex`/`payloadsHex`/`commitsHex`）与本地累计并自验过 `rewardsRoot` 的 `rewards`，调 HTTPS `POST /session/:id/settle`。请求体体积上界：最坏跑满 2400 个 epoch（约 2400 块，每块 `headerHex` 428 字符 + payloads/commits hex 约 200–600 字符 + JSON 包装 ≈ 700–1100B）总计约 **1.7–2.6MB**，远低于默认 `maxSettleBodyBytes = 8MiB` 上限。
   - `ChainBank` 服务端用 `PartyEngine` 全量重放 `blocks` 验证所有状态根与终局状态 → 调 `ledger.settleSession` 验 ≥3 矿工签名、`rewardsRoot`、`totalFee`、矿工奖励预算与全头链连续性 → 原子 `_commit('settle')`：付矿工奖励给矿工账户、余矿工预算退金库、`poolPayouts` 按 §10.4 派给真人冠军或退回全部真人、平台费 `feeCreate` 入 `feesCollectedTotal`、`s.playerPool = 0n`、`s.status = 'settled'`。随后幂等写 `LadderStore.recordMatch`（满足 §10.7 条件时）→ 广播 `chain-bank` `{ subtype:'settled', sessionIdHex, result, winnerSeat, poolPayouts, ladderRecorded }`。
   - 全房 UI 收到 `settled` 广播更新积分余额（重新拉 `my-account`）与结算面板，显示天梯加分或跳过原因。幂等保证任意多人同时调用 settle 或刷新重发都只有一份派奖与最多一次天梯记录。

**异常路径：矿工离线跌破 quorum（`FrozenAudit`）与续链恢复**：
1. 若某矿工 peer 离线/页面关闭：其余矿工 `heartbeatTimeoutMs`（1500ms）超时触发矿工间 SYNC 与 view 轮换（`maxView = 3`）；只要还剩 ≥3 个矿工在线且诚实，BFT 正常继续出块（房主补位矿工不随单个 guest 离线而减少，只有 guest 原生矿工离线时，只要房主与其他矿工仍在通常仍有 3~4 个矿工在线）。`MinerNode` 的心跳/view 轮换/quorum sync 机制原样处理 ≤1 个矿工故障。
2. 若离线矿工数 ≥2 导致可用矿工 `< 3`（例如房主带走多个本地补位矿工或两名矿工玩家同时离线）：链进入 `FrozenAudit`（或玩家端 `ChainClient` 停滞收不到新块）。此时链不再产出新确认块，但**玩家本金与矿工预算都安全锁在 `ChainBank` 账本里，不会丢失、不会双付**。
3. 触发续链：房间检测当前链停滞（玩家端超过 `continueMinIdleMs`（默认 15s）没有任何新确认块、或收到矿工 `FrozenAudit` 状态提示），且当前房间存在新房主（`room.hostPeerId`，若原房主离线 `rooms.js:281` 已自动选出新 `hostPeerId` 并广播 `host-changed`）→ 新房主 UI 显示“链共识停滞，正在迁移到新委员会继续（本金与奖池自动结转）”并自动执行（或点击确认按钮触发）：
   - 各仍在房真人客户端先把本地已验证最新区块批量 `POST /session/:id/sync-blocks` 上传到 `ChainBank`（`ChainBank` 持续在验证缓存到最新连续高度 `H`）。
   - 新房主调 `continue-prepare` → 按当前在线 peer 重算新委员会 `newMinerSlots` 与广播 → 新矿工 `ownerPeerId` 在各自 Worker 生成新矿工密钥对并 `POST miner-key`（`phase:'continue'`）→ 新房主轮询确认 4 个新矿工公钥齐 → 调 `POST /session/:id/continue`。
   - 服务端从**自己已验证缓存前缀 `0..H`** 用 `PartyEngine` 重放 `curPs`（从 `s.initialState` 重算每一帧状态根）→ 若 `curPs` 未完成，原子 `_commit('session_continue')`（§10.5 公式：旧链 `0..H` 实际出块矿工按实际 proposer 分得矿工奖励、`oldMinerBudgetRefund` 退金库、旧会话永久 `'continued'` 且 `playerPool`/`feesCollected`/`escrowRemaining` 清零、新会话承接 `playerPool` 与 `seatPubkeys`/`pid`/`feeRecordBytesList`/`rootActivatedAtMs`、金库为新会话出 `newRewardBudget` 进新 `escrowRemaining`）→ 新会话立即 `status:'active'`（本金**零重复扣款**，因此不需要重新收集 `feeRecord` 签名！）→ 广播 `{ subtype:'continued', sessionIdHex: newSessionIdHex }`。
   - 各端从 `GET /session/:id` 拉新会话（`initialState` 即 `curPs`）与新创世参数，新矿工页用本地新矿工私钥（注：续链新委员会矿工公钥是 `continue` 前刚在 Worker 生成的新矿工 key，Worker 需要为这些新矿工实例在收到 `continued` 后启动对应新矿工 `MinerRuntime`——Worker 在 `continue-prepare` 阶段就为预备新矿工 `minerId` 预生成好密钥对并把公钥报给 `ChainBank`，私钥一直留在 Worker 内！所以 `continued` 到达时 Worker 直接用内存中已有的新矿工 `keyPair` 签 `genesisPreimage` 组新矿工 `MinerRuntime` 启动新链，丝滑衔接；房主 Worker 补位矿工同理。首次 `prepare` 与续链 `continue-prepare` 共用同一套“Worker 预生成指定 `minerId` 密钥 → 报公钥 → 收创世 → 本地启动”状态机，代码完全复用！）→ 签创世凑齐 ≥3 签名（或从 `csyncRes` 的 `genesisHex` 获取已签创世）→ 从新 `initialState`（`curPs`）起跑新链。玩家继续操作同一座位完成剩余比赛，最终由新链 EndBlock 结算一次奖池并写一次天梯（`rootMatchId` 不变、`rootActivatedAtMs` 继承，防刷时长仍按整局实际跨度计算）。

---


## 11. EVM 结算合约 `VERSION=4`（多座位、任意座位胜者、玩家池保护）

### 11.1 设计边界与已核实的链上机制

`contracts/PummelSettlement.sol` 与链下 `src/chain/evm-settlement.js` 的实际机制（已读源码核实）：
- 链上结算签名**不是**链 `EndBlock` 的 Ed25519 签名，而是 4 个验证者（矿工）各自的 **secp256k1 结算密钥**对 `Settlement` struct 的 **17-word（544B）EIP 风格 keccak256 digest**（`_digest(s) = keccak256(abi.encode(DOMAIN, VERSION, block.chainid, address(this), s))`，`PummelSettlement.sol:637-640`）签名，合约 `_recover`（低 `s` 值、malleability 检查、`v` 27/28）恢复地址并核对 `validators[valEpoch][0..3]`（`QUORUM = 3`、`MAX_SIGS = 4`）。
- `Settlement` struct 共 10 个字段（`sessionId, lastEpoch, lastBlockHash, stateRoot, headerRoot, rewards[4], prize, totalFee, winner, result`），编码占 13 个 32B 字，加域头 4 字 = 17 字。**v4 保持 `Settlement` struct 字段与顺序完全不变**，只把 `VERSION` 从 `3` 升到 **`4`** 使 digest 域彻底隔离旧 v3 签名。因此 EndBlock 的 95B/99B 链前像改动**不影响链上 `_digest` 结构**，只影响 JS 侧构造 `Settlement` 时从 `decoded` EndBlock 推导 `winner` 与 `prize` 的方式（见 §11.4）。
- 合约托管的是内部 `points`（`mapping(address => uint256) public points` 与 pull 支付 `credit`），无 ETH/ERC-20/`payable`；`treasury`、`owner`/`pendingOwner` 两步转移、`arbiter`、`challengeWindow`/`settleGrace`/`challengeBond`/`disputeTimeout` 快照机制、`MIN_DISPUTE_TIMEOUT = 1 days` 等全部保留。`未审计即不接真资产` 红线与主网门禁（`evm-mainnet-gate.js`、`--mainnet-ack`、daemon 拒 `--validator-key`）原样保留。

### 11.2 `Session` struct v4 布局与 `getSession`

`Session` struct（`PummelSettlement.sol:74-100`）在 v4 改为下面 26 个字段（顺序即字段下标 0..25，`getSession(bytes16 sid)` 返回 `Session memory`，由编译器 ABI `components` 自动展开；`src/chain/evm-indexer.js`、relayer 与合约 JS 编码器统一从更新后的 ABI/`evm-tx.js` 选择器签名读取，不手抄偏移）：

| 下标 | 类型 | 字段名 | 含义 |
| --- | --- | --- | --- |
| 0 | `address` | `host` | `open` 的 `msg.sender`（托管 `rewardBudget` 与自身 stake+fee 的付款人） |
| 1 | `address[8]` | `seatWallets` | 座位 `0..7` 对应钱包地址；非零地址为真人出资座位，`address(0)` 为机器人座位或空位 |
| 2 | `uint256` | `joinedMask` | 位 `s` 为 1 表示座位 `s` 真人钱包已缴 stake 入局（仅低 8 位有效） |
| 3 | `uint256` | `nonzeroMask` | 位 `s` 为 1 表示 `seatWallets[s] != address(0)`（低 8 位） |
| 4 | `uint128` | `rewardBudget` | 矿工奖励预算（由 `host` 在 `open` 时托管） |
| 5 | `uint128` | `stakePerPlayer` | 每位真人每座应缴奖池质押积分 |
| 6 | `uint128` | `playerPool` | 已累计托管的玩家奖池（随每次入局增加 `stakePerPlayer`；进入 `Active` 时等于 `humanCount * stakePerPlayer`） |
| 7 | `uint128` | `feeCreate` | 房主在 `open` 时缴的平台创建手续费 |
| 8 | `uint128` | `feeJoin` | 其他真人每次 `join` 时缴的平台入局手续费（host 自己 `open` 缴 `feeCreate`，不重复缴 `feeJoin`） |
| 9 | `bytes32` | `rulesHash` | 规则哈希 |
| 10 | `bytes32` | `genesisHash` | 创世哈希 |
| 11 | `uint32` | `deadline` | 会话入局截止时间（过期未 `Active` 可被取消退款，沿用 v3 deadline 语义） |
| 12 | `uint32` | `challengeWindowSnap` | `open` 时快照 |
| 13 | `uint32` | `settleGraceSnap` | `open` 时快照 |
| 14 | `uint16` | `valEpoch` | 验证者纪元快照 |
| 15 | `State` | `state` | 状态枚举（已核实 `PummelSettlement.sol:47-56` 原顺序：`None=0, Opened=1, Active=2, Pending=3, Settled=4, Frozen=5, Disputed=6, Cancelled=7`，v4 保持完全不变） |
| 16 | `uint32` | `pendingAt` | 进入 `Pending` 的时间戳 |
| 17 | `bytes32` | `pendingDigest` | 待确认结算 digest |
| 18 | `uint8` | `pendingValidSigs` | 提议时有效签名数 |
| 19 | `address` | `challenger` | 争议发起者 |
| 20 | `uint256` | `bond` | 争议保证金数额 |
| 21 | `uint256` | `challengeBondSnap` | `open` 时快照 |
| 22 | `bytes32` | `evidenceHash` | 争议证据哈希 |
| 23 | `uint32` | `disputeTimeoutSnap` | `open` 时 `disputeTimeout` 快照 |
| 24 | `uint32` | `disputedAt` | 进入 `Disputed` 的 `block.timestamp` |
| 25 | `uint32` | `frozenAt` | 进入 `Frozen` 的 `block.timestamp` |

- `Session` 字段布局变化说明：v3 的 `player1`（原下标 1）、`prize`（原下标 4）与 `bool joined` 被多座位字段取代，重排为上述 26 字段顺序。`Settlement` struct 的 `prize` 字段名保留不变（在结算证书中恒等于 `sess.playerPool`），`Session` 存储字段命名为 `playerPool` 自解释。`getSession` 返回 `Session memory`，ABI 由 `components` 描述；升级后 `VERSION = 4` 隔离所有 digest 与跨版本调用。
- 自定义 error：只**新增 `error BadSeatWallets();` 与 `error BadPrizePool();`** 两个；移除 `error PrizeWithoutWinner()` 声明及其全部引用（grep `PrizeWithoutWinner` 清零并同步删除/更新 Foundry 与 JS 中的 selector/测试引用）。其余全部复用现有已核实的 error：`BadSessionId()`、`SessionExists()`、`BadDeadline()`、`NoValidators()`、`InsufficientPoints()`、`BadPlayer()`、`BadState(uint8)`、`BadResult()`、`BadWinner()`、`BadFeeTotal()`、`Overdraw()`、`RewardsExceedBudget()`、`Expired()`、`PayloadSessionMismatch()`、`PendingDigestMismatch()`、`PendingNotMature()`、`ChallengeClosed()`、`BadEvidenceHash()`、`NotExpired()`、`BadSignatureLength()`、`DuplicateSigner()`、`QuorumNotMet()`、`SignatureMalleable()`、`InvalidSignature()`、`RewardsExceedBudget()`、`NotOwner`/`onlyOwner`/`onlyArbiter` 修饰器原样保留。
- `VERSION` 同步位置（已核实常量名）：`contracts/PummelSettlement.sol:107` `uint256 public constant VERSION = 4;`；`src/chain/evm-settlement.js:29` **`export const SETTLEMENT_VERSION = 4;`**（`:266` digest 编码处引用 `SETTLEMENT_VERSION` 自动生效，`:8` 顶部注释里的 `uint256(3), // word 1 VERSION` 同步改为 `uint256(4)`），`evm-descriptor.js`/`evm-browser-settlement.js` 若硬编码版本号则改为 import 或统一对齐 `4`；文档中的当前版本说明更新为 v4（旧 v3 描述明确标“历史版本”）。

辅助函数：新增 `function _popcount(uint256 x) internal pure returns (uint256 c)`，循环 `for (uint256 i; i < 8; ++i) { if (((x >> i) & 1) == 1) c += 1; }`（只数低 8 位，固定 8 次循环 gas 有界）。

### 11.3 `open`、`join`、`_escrowOf` 与入局规则（精确参数与状态流）

`open` 新签名（9 个参数，`evm-tx.js` 选择器按 canonical 字符串 `open(bytes16,address[8],uint128,uint128,uint128,uint128,uint32,bytes32,bytes32)` 经 keccak256 重新计算）：

```solidity
function open(
    bytes16 sid,
    address[8] calldata seatWallets,
    uint128 rewardBudget,
    uint128 stakePerPlayer,
    uint128 feeCreate,
    uint128 feeJoin,
    uint32 deadline,
    bytes32 rulesHash,
    bytes32 genesisHash
) external
```

`_checkOpen` / `open` 规则：
1. `sid != bytes16(0)`（`BadSessionId`）；`sessions[sid].state == State.None`（`SessionExists`）；`uint256(deadline) > block.timestamp`（`BadDeadline`）；`validators[valEpoch][0] != address(0)`（`NoValidators`）。
2. `seatWallets` 校验：设 `nonzeroMask = 0`、统计非零个数 `humanCount`、记录 `hostSeat`（满足 `seatWallets[i] == msg.sender` 的下标 `i`）：
   - 非零地址互不相同（两层 `i/j < 8` 循环去重，共 28 次比较，gas 极低）；
   - `humanCount` 必须 `>= 1` 且 `<= 8`，且**必须包含 `msg.sender`**（即 `hostSeat` 存在，否则 `BadSeatWallets()` 或 `BadPlayer()`）。允许 `humanCount == 1`（1 真人 + 任意 bot 座位；`seatWallets` 中 bot 座位填 `address(0)`）。
   - 不要求 `seatWallets[0]` 一定是 host（合约按 `msg.sender` 找 `hostSeat` 即可；但 off-chain ChainBank/relayer 生成 `seatWallets` 时统一把 host 放 `seatWallets[0]`，bot 放 `address(0)`，保持与链下 `seat` 序号对齐，便于用 `winner` 直接对应链座位号——**规定：`seatWallets` 数组下标 `0..7` 就是链会话的 `seat` 座位号 `0..N-1`（`N <= 8`）**，`N` 以外的尾槽填 `address(0)`，bot 座位填 `address(0)`，真人座位填该真人链账户对应的 20B EVM 钱包地址（由绑定的 32B Ed25519/或派生 secp256k1 地址映射确定——见 §11.4 钱包地址来源）！这样链 EndBlock 的 `winnerSeat` 可以直接作为 EVM `s.winner`（座位号）使用，零映射误差！）。
3. 扣款与托管：`points[msg.sender] -= uint256(rewardBudget) + uint256(stakePerPlayer) + uint256(feeCreate)`（host 缴 `rewardBudget` + 自己的一份 `stakePerPlayer` + `feeCreate`；若余额不足 Solidity 0.8 下溢自动 revert，同时 `_checkOpen` 显式检查 `points[msg.sender] >= 该总和` 抛 `InsufficientPoints` 给出清晰错误）。
4. 写入 `Session` 各字段与全部快照（`challengeWindowSnap`、`settleGraceSnap`、`challengeBondSnap`、`disputeTimeoutSnap`、`valEpoch`），设 `sess.playerPool = stakePerPlayer`、`sess.joinedMask = uint256(1) << hostSeat`、`sess.nonzeroMask = nonzeroMask`。
5. 状态流转：唯一判定条件为 `(sess.joinedMask & sess.nonzeroMask) == sess.nonzeroMask`（即所有非零真人钱包座位都已 `join`）→ 满足则 `sess.state = State.Active`，否则 `sess.state = State.Opened`（`humanCount == 1` 时只有 host 一个非零座位已在 `open` 置位，因此自动立即 `Active`）。**不保留 v3 的 `feeJoin == 0` 自动加入特判**：因为 v4 每位真人的 `stakePerPlayer` 随自己的 `join` 累加进 `playerPool`（v3 的 `prize` 是 host 一人全额托管的），只要存在未缴 stake 的其他真人座位就必须等其 `join`，即使 `feeJoin == 0`。`_checkOpen` 另加防溢出检查 `uint256(stakePerPlayer) * 8 < (1 << 128)`（否则 `BadSeatWallets()`），保证 8 人累加 `playerPool` 永不溢出 `uint128`。

`join(bytes16 sid)` 规则：
- `sess.state == State.Opened`（否则 `BadState(uint8(sess.state))`）；在 `i = 0..7` 中找到唯一满足 `sess.seatWallets[i] == msg.sender` 的座位 `i`（找不到抛 `BadPlayer()`）；检查 `((sess.joinedMask >> i) & 1) == 0`（已加入过抛 `BadPlayer()`）；`points[msg.sender] >= uint256(sess.stakePerPlayer) + uint256(sess.feeJoin)`（否则 `InsufficientPoints`）。
- 执行扣款 `points[msg.sender] -= uint256(sess.stakePerPlayer) + uint256(sess.feeJoin)`；`sess.playerPool += sess.stakePerPlayer`；`sess.joinedMask |= (uint256(1) << i)`；若 `(sess.joinedMask & sess.nonzeroMask) == sess.nonzeroMask` 则 `sess.state = State.Active`。发 `SessionJoined` 事件。
- 不变量（任何时刻成立）：`sess.playerPool == _popcount(sess.joinedMask) * uint256(sess.stakePerPlayer)`（`open` 时 `playerPool = stakePerPlayer` 且 `popcount=1`，每次 `join` 同步 `+stakePerPlayer` 与置一位），且 `sess.host` 座位对应的 bit 从 `open` 起永远在 `joinedMask` 中为 1 不会被清除，故 `_popcount(sess.joinedMask) >= 1` 恒成立。一旦进入 `Active`，`playerPool` 与 `joinedMask` **终生不再改变**（`join` 仅允许 `Opened` 状态）。

事件 ABI 变化精确清单（供 `evm-indexer.js` 同步 topic0）：
- **签名不变（topic0 不变）**：`SettlementProposed`、`SessionSettled`、`SessionFrozen`、`SessionChallenged`、`DisputeResolved`、`DisputeTimedOut`、`FrozenResolved`、`SessionCancelled`、`Withdrawn`（它们的参数类型列表均未变：`Settlement` struct 字段未变，`FrozenResolved` 仍发 `(sid, digest, rw, sess.playerPool, winner)` 把 `uint128 prize` 位置传 `sess.playerPool`，`SessionCancelled` 仍是 `(bytes16 indexed sid, address indexed to, uint256 refund)`）。其中 `SessionSettled`/`FrozenResolved` 的 `winner` 参数**数值语义**变为 `0..7`（座位）或 `255`（无胜者/平局/冻结），indexer 数值校验范围同步改为 `0..7` 或 `255`。
- **签名改变（topic0 改变，按新 canonical 签名重新计算 keccak256 前 32B topic0）**：仅以下 2 个事件——
  - `event SessionOpened(bytes16 indexed sid, address indexed host, address[8] seatWallets, uint128 rewardBudget, uint128 stakePerPlayer, uint128 playerPool, uint128 feeCreate, uint128 feeJoin, uint32 deadline, uint16 valEpoch, bytes32 rulesHash, bytes32 genesisHash);`（canonical topic 计算字符串：`SessionOpened(bytes16,address,address[8],uint128,uint128,uint128,uint128,uint128,uint32,uint16,bytes32,bytes32)`；`seatWallets`/`uint128` 等非 indexed 字段全部按标准 ABI 在 data 区静态编码，`address[8]` 占连续 8 words）。
  - `event SessionJoined(bytes16 indexed sid, address indexed player, uint8 seatIndex, uint128 stakePerPlayer, uint128 feeJoin);`（canonical topic 计算字符串：`SessionJoined(bytes16,address,uint8,uint128,uint128)`；indexer 从 topic3 解 `player`、data 按 3 words 解 `seatIndex`/`stakePerPlayer`/`feeJoin`）。
  - `evm-indexer.js` 同步更新上述两个事件的 topic 常量与 data 解码器、`getSession` 26 字段解析以及 `winner` 数值范围（`0..7` 或 `255`）与 `escrowOf` 视图调用（合约 `escrowOf(bytes16)`（`:617`）保留不变，内部调用新 `_escrowOf`）。

**取消/过期退款 `_refundEscrow` 与 `expire`/`withdraw`（多路径共用的唯一退款实现）**：

内部函数 `function _refundEscrow(bytes16 sid, Session storage sess) internal`：
1. 循环 `i = 0..7`：若 `sess.seatWallets[i] != address(0)` 且 `((sess.joinedMask >> i) & 1) == 1`（该座位真人钱包已缴质押入局）：
   - 若 `sess.seatWallets[i] == sess.host`（host 本人座位）：`refund = uint256(sess.stakePerPlayer) + uint256(sess.feeCreate)`（host 缴的是 `stakePerPlayer + feeCreate`，无 `feeJoin`）；
   - 否则（非 host 已 `join` 座位）：`refund = uint256(sess.stakePerPlayer) + uint256(sess.feeJoin)`；
   - `credit[sess.seatWallets[i]] += refund; emit SessionCancelled(sid, sess.seatWallets[i], refund);`。
2. 矿工预算退还：`uint256 rb = uint256(sess.rewardBudget); if (rb > 0) { credit[sess.host] += rb; emit SessionCancelled(sid, sess.host, rb); }`。
3. 精确守恒：`credit` 总增量 = `countJoined * stakePerPlayer`（= `sess.playerPool`）+ `feeCreate` + `(countJoined - 1) * feeJoin`（非 host 已 join 人数恰为 `countJoined - 1`）+ `rewardBudget` = **`_escrowOf(sess)`**。即使只部分 `join` 就过期取消（`Opened` 状态 `countJoined < humanCount`），未缴座位未扣款也拿不到退款，已缴各笔全额原路退回原缴费钱包，一分不差。
4. 防二次提取：所有调用 `_refundEscrow` 的外部入口都**先把 `sess.state` 置为 `State.Cancelled` 再调用它**（`playerPool`/`joinedMask` 历史字段保留供查询，但 `state` 已是 `Cancelled` 终态，状态机守卫使 `_refundEscrow` 绝无第二次执行机会；内部全为 `credit` 记账无外部调用，无重入风险）。

外部函数 `expire(bytes16 sid)` 与 `withdraw()`（函数名、权限与事件保持 v3 不变）：
- `expire(sid)`：`sess.state` 须为 `State.Opened` 或 `State.Active`（否则 `BadState`），且 `block.timestamp > uint256(sess.deadline) + uint256(sess.settleGraceSnap)`（否则 `NotExpired`）→ `sess.state = State.Cancelled; _refundEscrow(sid, sess);`（也用于 `Opened` 部分 join 后到期未开局的自动退款）。`_refundEscrow` 同时也被后文 `expireFrozen` 与 `resolveDispute(uphold=true)` 复用。
- `withdraw()`：保持 v3 原实现（`amount = credit[msg.sender]`，`0` 则 `NoCredit`，清 `credit` 加 `points` 并发 `Withdrawn`）——纯内部 `credit → points` 转移，不改变全系统 `Σ points + Σ credit` 总量。

### 11.4 `winner` 语义、`_escrowOf`、`_checkSettlement` 与玩家池派发统一规则

**`winner` 新语义**（`Settlement.winner` `uint8`）：
- `result == 0`（正常胜负）：`winner` 为**链座位号 `0..7`**（对应 `seatWallets[winner]`）。
- `result == 2`（平局 / `maxEpochs` 超时）：`winner` 必须为 `255`。
- `result == 1`（审计冻结）：`winner` 必须为 `255`（进入 `Frozen`，等待 `resolveFrozen`；`resolveFrozen` 内 arbiter 另指定最终派发用的座位/winner，见下）。

`_escrowOf(sess)`（合约 `escrowOf(bytes16)` 公开视图（`:617`）保留原名与签名，内部直接调此函数）：
```
function _escrowOf(Session storage sess) internal view returns (uint256) {
    return uint256(sess.rewardBudget)
         + uint256(sess.playerPool)
         + uint256(sess.feeCreate)
         + (_popcount(sess.joinedMask) - 1) * uint256(sess.feeJoin);
}
```
（**守恒要点**：host 在 `open` 缴的是 `rewardBudget + stakePerPlayer + feeCreate`，**不缴 `feeJoin`**；非 host 每次 `join` 才各缴一次 `stakePerPlayer + feeJoin`。因 `playerPool == popcount(joinedMask)*stakePerPlayer` 且 host 的 bit 恒在 `joinedMask` 中使 `popcount >= 1`，所以非 host 已缴 `feeJoin` 份数精确等于 `_popcount(sess.joinedMask) - 1`（在 `Active` 全 join 时等于 `humanCount - 1`，`humanCount=2` 即退化为旧版 `feeCreate + feeJoin` 格式完全一致）。任何路径写 `credit` 给 `treasury` 的手续费总额也必须用同一个 `feeCreate + (_popcount(joinedMask)-1)*feeJoin` 公式，绝不能用 `popcount*feeJoin`（那会多给 treasury 一份没缴过的 `feeJoin`，凭空增发 `credit`）。）

`settle(bytes16 sid, Settlement calldata s, bytes[] calldata sigs) external`（保持 v3 `PummelSettlement.sol:431-473` 逐行控制流不变）：
1. `sess.state` 须为 `Active` 或 `Pending`（否则 `BadState`），`s.sessionId == sid`（否则 `PayloadSessionMismatch`），`digest = _digest(s)`（17-word `keccak256(abi.encode(DOMAIN, VERSION(=4), block.chainid, address(this), s))`）。
2. `st == State.Active` 分支：先查 `block.timestamp <= uint256(sess.deadline) + uint256(sess.settleGraceSnap)`（否则 `Expired`）→ 调 `_checkSettlement(sess, s)` → 调 `_verifySigners(sess.valEpoch, digest, sigs)` 得 `valid`（验 ≥3 个不同 `validators[valEpoch][0..3]` 地址的低 `s` 签名）→
   - 若 `s.result == 1`：不发任何 payout，设 `sess.state = State.Frozen`、`sess.pendingDigest = digest`、`sess.frozenAt = uint32(block.timestamp)`（另加一行 `sess.pendingValidSigs = valid;` 记录有效签名数供审计），`emit SessionFrozen(sid, digest, s); return;`。
   - 若 `sess.challengeWindowSnap == 0`：调 `_execute(sid, sess, s, digest, valid)` 立即结算。
   - 否则：设 `sess.state = State.Pending`、`sess.pendingAt = uint32(block.timestamp)`、`sess.pendingDigest = digest`、`sess.pendingValidSigs = valid`，`emit SettlementProposed(sid, digest, sess.pendingAt, s)`。
3. `st == State.Pending` 分支（到期执行）：要求 `digest == sess.pendingDigest`（否则 `PendingDigestMismatch`）且 `block.timestamp >= uint256(sess.pendingAt) + uint256(sess.challengeWindowSnap)`（否则 `PendingNotMature`）→ 调 `_execute(sid, sess, s, digest, sess.pendingValidSigs)`。
   - `_checkSettlement` 只需在 `Active` 分支提议时调用（与 v3 相同）：因为 `Pending`/`Frozen` 后续所有执行都校验 `digest == sess.pendingDigest` 而 `digest` 由 17-word 完整 `Settlement` 哈希绑定（`s.prize`/`s.totalFee`/`winner`/`rewards`/`result` 全部在签名摘要内不可篡改），且 `sess.playerPool` 与 `joinedMask` 进入 `Active` 后不可变，所以提议时通过 `_checkSettlement` 即保证执行时全部等式依然成立。

`_checkSettlement(sess, s)`（精确 5 条）：
1. `if (s.result > 2) revert BadResult();`
2. `winner` 域：`if (s.result == 0) { if (s.winner > 7) revert BadWinner(); } else { if (s.winner != 255) revert BadWinner(); }`（`result==1` 与 `result==2` 都要求 `winner == 255`）。
3. **玩家池恒等校验（替代旧 `PrizeWithoutWinner`）**：`if (s.prize != sess.playerPool) revert BadPrizePool();`——所有分支（含进 `Frozen` 的 `result==1` 证书）的 `s.prize` 都必须等于存储的 `sess.playerPool`。
4. `if (uint256(s.totalFee) != uint256(sess.feeCreate) + (_popcount(sess.joinedMask) - 1) * uint256(sess.feeJoin)) revert BadFeeTotal();`（`Active` 下 `popcount == humanCount`，故 `s.totalFee` 恒为 `feeCreate + (humanCount - 1)*feeJoin`。）
5. 矿工奖励与托管上界：`uint256 sum; for (uint256 i; i < 4; ++i) sum += uint256(s.rewards[i]); if (sum > uint256(sess.rewardBudget)) revert RewardsExceedBudget();` 并保留 `if (sum + uint256(s.prize) + uint256(s.totalFee) > _escrowOf(sess)) revert Overdraw();`（由前几条等式可得差值为 `rewardBudget - sum >= 0`，永不误触 `Overdraw`，留作最后防线）。

**`_payoutPlayerPool(Session storage sess, uint8 winner)`（唯一玩家奖池分配函数，恰好分完 `sess.playerPool`）**：
- 若 `winner <= 7` 且 `sess.seatWallets[winner] != address(0)` 且 `((sess.joinedMask >> winner) & 1) == 1`：`credit[sess.seatWallets[winner]] += uint256(sess.playerPool);`（该真人钱包得全额 `playerPool`）。
- 否则（`winner <= 7` 但对应 bot/空座位 `seatWallets[winner] == address(0)`，或 `winner == 255`）：循环 `i = 0..7`，凡 `sess.seatWallets[i] != address(0) && ((sess.joinedMask >> i) & 1) == 1` 则 `credit[sess.seatWallets[i]] += uint256(sess.stakePerPlayer);`。在 `Active`（已全 join）下已 join 座位数恰为 `humanCount`、每个非零座位都循环加一次 `stakePerPlayer`，合计 `humanCount * stakePerPlayer == sess.playerPool`（因 `playerPool` 不变量），100% 分完不剩不少。

**`_payout` 与 `_execute`（结算执行路径）**：
- `_payout` 签名精简为 `function _payout(Session storage sess, uint128[4] memory rw, uint8 winner) internal`（内部全部读 `sess` 字段，消除外部传 fee/prize 不一致可能）：
  1. `uint256 sum; for (i<4) sum += rw[i]; if (sum > uint256(sess.rewardBudget)) revert RewardsExceedBudget();`
  2. 矿工奖励：`for (uint256 i; i < 4; ++i) { if (rw[i] > 0) credit[validators[ve][i]] += uint256(rw[i]); }`（`ve = sess.valEpoch`）。
  3. 平台手续费：`credit[treasury] += uint256(sess.feeCreate) + (_popcount(sess.joinedMask) - 1) * uint256(sess.feeJoin);`。
  4. 玩家池：调 `_payoutPlayerPool(sess, winner)`（全额分配 `sess.playerPool`）。
  5. 未用矿工预算退 `open` 出资人：`uint256 minerRefund = uint256(sess.rewardBudget) - sum; if (minerRefund > 0) credit[sess.host] += minerRefund;`。
  6. 守恒：`credit` 总增量 = `sum + feeTotal + playerPool + (rewardBudget - sum)` = `rewardBudget + playerPool + feeTotal` = `_escrowOf(sess)`（`Active` 全 join 下 `feeTotal` 即 `_escrowOf` 中手续费项）。
- `_execute(sid, sess, s, digest, validSigs)`（保持 v3 调用签名）：先设 `sess.state = State.Settled;` 再调 `_payout(sess, s.rewards, s.winner)`，然后 `_emitSettled(sid, s, digest, validSigs)`（`SessionSettled` 事件类型不变，`winner` 字段发 `s.winner` 即 `0..7` 或 `255`）。先改 `state` 保证幂等守卫。

**`Frozen`、超时与争议各函数精确规则**：
- `resolveFrozen`：v4 签名定为 `function resolveFrozen(bytes16 sid, uint128[4] calldata rw, uint8 winner) external onlyArbiter`（3 个参数，不再由 arbiter 传 `prize`——奖池金额强制取存储的 `sess.playerPool`）：
  - `sess.state` 须为 `Frozen`（`BadState`）；`if (winner > 7 && winner != 255) revert BadWinner();`（`uint8` 比较写法）；`sum(rw) <= uint256(sess.rewardBudget)`（否则 `RewardsExceedBudget`）。
  - 先置 `sess.state = State.Settled;`，然后执行与 `_payout(sess, rw, winner)` **完全相同**的派款分配（矿工 `rw` 给 `validators`、`treasury` 得 `feeTotal = feeCreate + (humanCount-1)*feeJoin`、`_payoutPlayerPool(sess, winner)` 全额分配玩家池、`rewardBudget - sum(rw)` 退 `sess.host`——直接内部调用 `_payout(sess, rw, winner)` 即可 100% 复用同一份代码！）。
  - `emit FrozenResolved(sid, sess.pendingDigest, rw, sess.playerPool, winner);`（事件类型不变，`prize` 位置传 `sess.playerPool`）。
  - **arbiter 权限边界**：arbiter 只能决定矿工奖励在 4 个 `validators` 间的分配（≤ `rewardBudget`）与玩家池流向哪个**座位号 `winner`**（或 `255` 退全体真人），**绝不能在玩家池里指定任意地址收款、绝不能用玩家池补贴矿工或 treasury**。守恒：`credit` 总和 = `_escrowOf(sess)`。
- `expireFrozen(sid)`（permissionless liveness 兜底，`PummelSettlement.sol:526-534` 原结构）：`state` 须 `Frozen` 且 `block.timestamp >= uint256(sess.frozenAt) + uint256(sess.disputeTimeoutSnap)`（否则 `NotExpired`）→ `sess.state = State.Cancelled; _refundEscrow(sid, sess); emit DisputeTimedOut(sid, false, 0);`（arbiter 弃管时玩家本金与矿工预算和手续费全部原路退回原缴费人，没有任何人被没收本金）。
- `challenge(sid, evidenceHash)`：保持 v3 `:475-492` 完全不变（`Pending` 状态、挑战窗口内、`evidenceHash != 0`、`points[msg.sender] -= bond` 扣挑战者积分到 `sess.bond`、置 `Disputed`、记录 `challenger`/`disputedAt`/`evidenceHash`、发 `SessionChallenged`）。注意 `bond` 是从 `challenger` 的 `points` 扣出并存在 `sess.bond` 中的独立托管，**不计入 `_escrowOf`**，在 `resolveDispute`/`expireDisputed` 中单独分配。
- `resolveDispute(sid, uphold, s)`（`onlyArbiter`，`Disputed` 状态，保持 v3 `:566-588` 控制流）：
  - `uphold == true`（支持挑战，取消结算）：先取 `heldBond = sess.bond; sess.bond = 0;` 并设 `sess.state = State.Cancelled`，发 `DisputeResolved(sid, true)`，调 `_refundEscrow(sid, sess)` 全额退回各缴费人托管，再 `if (heldBond > 0) credit[sess.challenger] += heldBond;` 退还挑战者保证金。
  - `uphold == false`（驳回挑战）：要求 `_digest(s) == sess.pendingDigest`（否则 `PendingDigestMismatch`），先取 `forfeited = sess.bond; sess.bond = 0;`（`if (forfeited > 0) credit[sess.host] += forfeited;` 罚没保证金给 `host`），发 `DisputeResolved(sid, false)`，调 `_execute(sid, sess, s, digest, sess.pendingValidSigs)` 执行原 pending 证书（内部置 `Settled` + 新 `_payout`）。托管与 bond 分别守恒无交叉。
- `expireDisputed(sid, s)`（permissionless 争议超时兜底，保持 v3 `:539-551`）：`state` 须 `Disputed` 且 `block.timestamp >= uint256(sess.disputedAt) + uint256(sess.disputeTimeoutSnap)`（否则 `NotExpired`），`_digest(s) == sess.pendingDigest`（否则 `PendingDigestMismatch`）→ 取 `heldBond = sess.bond; sess.bond = 0;` 退 `credit[sess.challenger] += heldBond`（`> 0` 时）→ 调 `_execute(...)`（内部先置 `Settled` 再 `_payout`）→ `emit DisputeTimedOut(sid, true, heldBond);`。

**玩家 EVM 钱包地址来源与防双结算**：
- `seatWallets[s]` 必须是**持有 secp256k1 私钥的真实 EVM 钱包地址**（20B），不能用哈希凑出来的无钥地址。EVM opt-in 会话中，玩家浏览器本地用域分离派生自己的 secp256k1 私钥：`raw = blake3(concatBytes(utf8('pummel-chain.evm-wallet.v1\n'), chainSeed32))`，`scalar = (BigInt('0x' + bytesToHex(raw)) % (SECP256K1_N - 1n)) + 1n`（保证 `1 <= scalar < SECP256K1_N`），`privateKeyHex = '0x' + scalar.toString(16).padStart(64, '0')`，`address = addressFromPrivateKey(privateKeyHex)`（复用 `room-chain-config.js:67-84` 已验证的纯 JS `secp256k1.js` `addressFromPrivateKey` 路径，私钥只在本地页面/Worker 内存，绝不上传服务端）。合约内部 `points` 积分需由 owner 通过 `mintPoints` 或既有 faucet/bridge 流程预先分发到这些 EVM 地址（沿用现有积分分配渠道，`mintPoints` 保持 `onlyOwner` 不变）。
- 后端互斥防双结算：链会话记录增加 `settlementBackend` 字段（默认 `'ledger'`；EVM opt-in 会话在创建时指定 `'evm'` 并持久化在 `session` 字段与 WAL 事件中）。`settlementBackend === 'evm'` 的会话，`ChainBank` **不调用**链下 `LedgerService` 的 `requestSession`/`activateSession`/`settleSession` 派奖（或只在只读影子模式记录不派内部余额），奖池与矿工奖励只由链上 `PummelSettlement` v4 合约托管与派发；默认线上全部走 `'ledger'` 后端，`'evm'` 仅用于 opt-in 彩排与本地 anvil E2E。`ChainPartySession` 自动结算触发器只在 `settlementBackend === 'ledger'` 时自动调 `/api/chain/bank/session/:id/settle`，EVM 会话走既有 EVM relayer/签名面板链路上链，从机制上杜绝同一笔奖池链下链上各发一次。

### 11.5 JS/CLI/relayer/indexer 同步清单（`VERSION=4` 全链路一致）

- `src/chain/evm-settlement.js`：
  - `VERSION` 常量改 `4`；`open` 编码函数改为新 9 参数（`address[8]` 定长地址数组编码为 8 个 32B word 左对齐地址，手写编码器按 head/tail 静态编码——`address[8]` 与 `uint128` 等全部为静态类型，因此 ABI calldata 是定长 `4 + 9` 个头/数组展开：参数 1 `bytes16` 1 word、参数 2 `address[8]` 8 words、参数 3..6 各 1 word（共 4 words）、参数 7 `uint32` 1 word、参数 8 `bytes32` 1 word、参数 9 `bytes32` 1 word = `1 + 8 + 4 + 1 + 1 + 1 = 16` words 静态参数区，无动态偏移！手写静态编码很简单且精确，单元测试用 Foundry/`cast` 交叉验 selector 与 calldata 解码一致）。
  - `evm-tx.js` 所有函数签名 canonical 字符串更新（`open(...)`、`join(bytes16)` 不变、`settle` 的 `Settlement` tuple 签名不变但 `VERSION` 变、`resolveFrozen` 新签名 `resolveFrozen(bytes16,uint128[4],uint8)` 等），选择器统一用 keccak256 前 4 字节动态计算；`getSession` 返回解码按 26 字段 struct ABI 更新（定长/混合数组——`address[8]` 在 struct 内也是静态内联 8 words，整个 `Session` 26 字段全为静态类型！所以 `getSession` 返回 `(Session memory)` 是静态 tuple 展开，`returns (Session memory)` 的 ABI 静态编码共 `?` words：按字段逐个算 word 数（`address[8]` 占 8 words，其余 25 个标量各占 1 word → 共 `25 + 8 = 33` words！），编码器/解码器纯静态 word 解析，无需动态 tuple offset 处理——非常干净！）。
  - `evm-settlement.js` 从 EndBlock 构造 `Settlement`（`:375-434` 所在函数）的 v4 规则：
    - `winner`：`decoded.outcomeCommit === true` 时，`result === 0` 取 `decoded.winnerSeat`（必须 `0..7`），`result !== 0` 取 `255`；若调用方额外传了 `settlement.winner` 且不等于该推导值则抛错拒绝（防外部传错座位）。`decoded.outcomeCommit !== true`（旧 Duel 95B EndBlock）时保留兼容分支：`result === 0` 要求显式传入 `winner ∈ {0, 1}`，否则 `winner = 255`（原来非 0 结果用 `2`，v4 全部统一改用 `255` 表示无胜者/平局/冻结——**注意旧 Duel 桥 EVM 测试若期望 draw 时 `winner === 2` 需同步更新为 `255`**，grep 测试与合约里所有 `winner.*2`、`winner >= 2` 一并改净）。
    - `prize`（对应链上 `s.prize`）：由参数 `playerPool`（或 `expectedPlayerPool`）传入并校验等于 `humanCount * stakePerPlayer`（在 `Active` 时）或直接等于传入的链上 `sess.playerPool` 预期值；不再允许客户端随意传一个任意 `prize`。
    - `totalFee`：赋给 `Settlement.totalFee` 的值固定为 EVM 会话的预期平台手续费 `expectedTotalFee = feeCreate + (humanCount - 1) * feeJoin`（`humanCount` 为非零 `seatWallets` 个数；`Active` 时 `popcount(joinedMask) == humanCount`）。若提供 `expectedChainTotalFee`（链下 party EndBlock 的 `totalFee = feeCreate_chain + R*stakePerPlayer`）则用它单独核对 `decoded.totalFee`；**`Settlement.totalFee` 始终等于 EVM 会话的预期 `totalFee`**，不再强行令 `decoded.totalFee` 等于 EVM 费用（链下账本费与链上合约费两套口径各自记账）。矿工预签/relayer 组包时从 descriptor 或链上 `getSession(sid)` 读取确定的 `sess.playerPool` 与 `feeCreate + (_popcount(joinedMask)-1)*feeJoin` 填入 `s.prize` 与 `s.totalFee`，矿工签的 17-word digest 包含这两个精确值。
  - `src/chain/evm-descriptor.js`：descriptor schema 升级 `version: 4`，字段包含 `seatWallets`（长度 8 的 20B hex 地址数组，bot/空位填 40 个 0 的零地址）、`humanCount`、`stakePerPlayer`、`playerPool`（= `humanCount * stakePerPlayer` 字符串/十进制）、`feeCreate`、`feeJoin`、`totalFee`（= `feeCreate + (humanCount - 1)*feeJoin`）、`rewardBudget`、`rulesHash`、`genesisHash`；`validate` 校验 `seatWallets` 长度 8、非零地址两两不同、`humanCount ∈ 1..8` 与 `nonzeroMask` 计数一致、`playerPool == humanCount*stakePerPlayer`、`totalFee == feeCreate + (humanCount-1)*feeJoin`、金额字段非负且在 uint128 范围。`evm-browser-settlement.js` 的 bundle/digest/签名导出同步支持 v4 `Settlement` 与 `VERSION=4`。
  - `src/chain/evm-relayer.js`（Node-only）与 `scripts/evm-relayer.mjs` CLI：`open` 交易编码与 CLI `open` 子命令改为新 9 参数：`--seat-wallets`（逗号分隔 1..8 个地址或完整 8 个地址，不足 8 个补零地址至 8 个，也可传 JSON 文件数组）+ `--stake-per-player`、`--reward-budget`、`--fee-create`、`--fee-join`、`--deadline`、`--rules-hash`、`--genesis-hash`（移除旧 `player1`/`prize` 位置参数，同步更新所有调用 CLI `open` 的脚本与测试）。`settleSession({ sid, settlement, sigs })` 在提交前 `eth_call getSession(sid)` 校验会话 `state` 允许结算及 `settlement.prize == sess.playerPool` 且 `settlement.totalFee == expectedTotalFee`。
  - `evm-deploy.mjs` 与 `npm run evm:preflight:*`：已核实 `--preflight` 是只读部署预检（chainId、nonce、预测 CREATE 地址、余额充足性、治理参数/key 检查），**不编码任何 `open()` 业务 calldata**，因此 preflight 代码与 `package.json` 的 preflight 命令字符串**无需改动**（README 原有 `npm run evm:preflight:*` 引用保持不变）。部署构造参数（owner/arbiter/treasury/validators 等 `constructor` 参数）未变时 `evm-deploy.mjs` 只需确认 artifact ABI/字节码从 `PummelSettlement.artifact.json` 正常读取新版本即可。
  - `src/chain/evm-settlement-queue.js` 与 `scripts/evm-relayer-daemon.mjs`：队列 job 载荷字段携带 `playerPool` 与 `expectedTotalFee`（或由 `descriptor` 直接计算），其余签名/广播/重试流程不变；保留 Phase A 的 daemon 主网拒 `--validator-key` 与 `validatorKeys` 双层门禁，以及 `expire-frozen`/`expire-disputed` job 类型（对应 `expireFrozen(bytes16)` 签名不变，`expireDisputed(bytes16,(...))` 中 `Settlement` tuple canonical 签名因 `Settlement` struct 字段不变而**保持不变**，只需确认 `evm-tx.js` 中 `Settlement` tuple 类型字符串未改）。
  - `src/chain/evm-indexer.js`：只需更新两个 topic0 变化的事件（`SessionOpened` 与 `SessionJoined`，用 §11.3 给出的新 canonical signature 字符串经 keccak256 计算 topic0 与 data ABI 解码器）；其余事件 topic0 不变，但把 `SessionSettled`/`FrozenResolved`/`SessionFrozen` 解析后的 `winner` 校验从旧 `<= 2` 改为 `winner <= 7 || winner === 255`（`result != 0` 的 `settle` 证书为 `255`），`getSession` 解码同步 26 字段新布局；`value conservation mismatch`（`evm-indexer.js:584` 附近）的托管守恒公式改为 `points + credit + 各未终结会话 _escrowOf + 未退还 bond` 口径（用新 `_escrowOf` 公式与 `nonzeroMask`/`joinedMask` 统计，更新现有 indexer 测试断言）。
  - `src/chain/evm-points-bridge.js`：若其中构造了 `open`/`settle`/`getSession` 的 calldata 或解码 `Session`，同步为新签名/新字段；若只搬运 `points`/`mintPoints` 积分则确认调用未受影响并跑其既有测试验证。

### 11.6 Foundry 测试、artifact 与文档哈希同步

- 更新 `test/foundry/PummelSettlement.t.sol` 与 invariant handler（文件在 `test/foundry/`，按目录内现有文件名清单同步所有引用 `Session`/`open`/`winner`/`prize` 的测试与 handler）：
  - 覆盖：多座位 `humanCount = 1, 2, 3, 8` 的 `open`、部分 `join` 不得 `settle`、重复 `join` 拒绝、非座位钱包 `join` 拒绝、非 `msg.sender` host 地址传错拒绝；`humanCount == 1` 时 `open` 直接 `Active`；`seatWallets` 重复地址或全零或不含 `msg.sender` 拒绝；`stakePerPlayer`/`playerPool`/`feeJoin`/`feeCreate` 托管精确累加。
  - `settle` 各 `winner`（每个座位 `0..7` 轮流胜、bot/空座位 `seatWallets[winner] == address(0)` 胜 → 全体已缴真人各退 `stakePerPlayer`；`result == 2` + `winner == 255` → 全退真人；`result == 2` + `winner != 255` revert `BadWinner`；`result == 0` + `winner == 255` 或 `> 7` revert `BadWinner`；`s.prize != sess.playerPool` 一律 revert `BadPrizePool`（含进 `Frozen` 分支）；`s.totalFee` 不等于 `feeCreate + (humanCount - 1)*feeJoin` revert `BadFeeTotal`；矿工 `sum(rewards) > rewardBudget` revert `RewardsExceedBudget`）。专门断言 `treasury` 收到的 `fee` 恰为 `feeCreate + (humanCount-1)*feeJoin`（**不会多拿 1 份 `feeJoin`**）。
  - `VERSION` 域隔离：用 `VERSION=3` 或错误 `chainid`/错误合约地址计算的 digest 签名在 v4 合约上 `settle` 验签失败（`InvalidSignature` 或 `QuorumNotMet`）。
  - 治理、超时与争议全路径回归：两步 `transferOwnership`/`acceptOwnership`（含零地址取消）、`challenge`/`resolveDispute`（uphold 退玩家池+退 challenger bond；驳回执行原 pending `_execute` + bond 罚给 host）、`disputeTimeout` 快照不受中途 owner 改参影响、`expireDisputed` 超时退 challenger bond 并执行原 pending `_execute`、arbiter `resolveFrozen` 参数边界与 `expireFrozen`/`expire` 超时全额原路退款——**每条路径断言 `_escrowOf` 释放前后的 `credit`/`points` 总账精确守恒，玩家池只流向 `seatWallets` 非零钱包或 treasury 手续费/validator 奖励各自正确账户**。
  - Invariant handler（状态机随机调用 `open`/`join`/`settle`/`challenge`/`resolveDispute`/`expire`/`expireFrozen`/`expireDisputed`/`resolveFrozen`/`withdraw` 等）：更新为多座位模型与 `winner ∈ {0..7, 255}`；**handler 内不调用 owner 的 `mintPoints`**（保持合约积分供应固定，使全局守恒不变量无外部增发项），保留 2 个 invariant 函数（若测试重构导致函数数变化则按实际 `foundryInvariant` 值同步全部文档/CI 字符串）断言：① 全系统 `Σ points + Σ credit` 总积分守恒（无增发无销毁）与每个会话终态后其托管 `_escrowOf` 被完整分配（玩家池只流向真人座位钱包、矿工奖励只来自 `rewardBudget`）；② 任何结算/仲裁路径下玩家奖池都不会被分配给 validator 矿工地址或 `treasury`。
- 运行 `export PATH="$HOME/.foundry/bin:$PATH"` 后执行 `forge test`（含 fuzz 与 invariant）全绿且 `forge build` 编译零错误；`npm run contract:artifact`（`scripts/build-contract-artifact.mjs`）重新生成 `contracts/PummelSettlement.artifact.json`（新 `sourceSha256`、ABI、initcode/runtime 字节数），确认 runtime 字节数 `< 24,576`（EIP-170 合约大小上限），并把新的 ABI 与 runtime 字节数同步到 `docs/evm-l2-settlement.md` 相应位置。
- 同步文档与示例中的哈希与计数（`check-docs.mjs` 强制规则，§13.3 列出全部精确格式）：
  - `deployments/mainnet-attestation.example.json` 的 `artifactSourceSha256` 改为新 `sourceSha256`；`docs/audit-readiness-package.md` 必须包含新 `artifactMeta.sourceSha256`。
  - `docs/evm-l2-settlement.md` 中所有 `sourceSha256` 后 1–20 个非 hex 字符内跟 64hex 的引用：要么等于当前新 sha，要么该值**前面 60 字符内**包含 `旧字节码|此前版本|旧版|历史`（旧 v3 sha `f706a5595ab92a170b5a3de1507e05d053071c0d8ec94f1632cf51e8a99d0b43` 引用时必须标注为“旧版 v3”或历史彩排字节码；当前 v3 文字改为“此前 v3 版本”，并新增 v4 说明）。`evm-l2-settlement.md` 至少保留 3 处合法 `sourceSha256` 引用（`check-docs.mjs:237` 要求 `evmShaRefs.length >= 3`）——注意这条硬性规则！改文档时确保至少 3 处合法 sha 引用且都满足上述规则。
  - Foundry 计数四处精确字符串（README、evm 文档、deployments README、`.github/workflows/ci.yml` 的 `- name: Foundry test (...)`）按 `check-docs.mjs:140-143` 公式更新。
- 本地 anvil E2E 升级（全部使用 `scripts/lib/local-evm.mjs` 自动找 Foundry）：
  - `scripts/e2e-chain-evm-local.mjs`（`npm run e2e:chain:evm:local`）：升级为 v4 多座位 `open/join/settle`（正常真人胜、机器人座位胜退真人、draw `winner=255` 路径以及 `resolveFrozen`/超时路径按 E2E 原有覆盖范围迁移），所有 preflight/mainnet 门禁断言保持。
  - `scripts/e2e-evm-presigned.mjs`（`npm run e2e:evm:presigned`）与 `scripts/e2e-evm-admin-dispute.mjs`（`npm run e2e:evm:admin-dispute`）：升级预收签名 `open/join/settle` 流程支持多座位（含真人座位冠军与任意座位 winner），保留原独立密钥门禁与 admin/dispute 断言并新增多座位守恒断言。
  - 若 CI 工作流（`.github/workflows/*.yml`）引用这些脚本或 Foundry 步骤标签：同步标签文本，确保脚本名不变（`check-docs.mjs` 第 5b/5c 节强校验 `e2e:chain`、`e2e:chain:cross-input`、`e2e:chain:evm:local`、`e2e:evm:admin-dispute` 等脚本名存在且被 README 文档引用）。

---

## 12. 定位文档、UI 链徽标与本地/线上默认集成细节

### 12.1 `docs/positioning.md` 与 README 定位回归链原生统一派对

Phase A 把 `positioning.md` 对齐成了“模块化定位”（当时用户选择的是 Option B）；本轮用户明确要求“对战链100%融入派对游戏…彻底完成全新一代区块链共识派对游戏”，因此将定位改回**真实的链原生统一派对**（这也是 Q1/Q2/Q4 的直接结果）：

- `docs/positioning.md` 改写核心表述为：Pummel 派对的棋盘、道具、商店与 9 个小游戏默认由 4 矿工 3-of-4 BFT 链直接执行（`PartyEngine`），取代房主规则权威；链账户与 ChainBank 为内部积分账本，自动按 EndBlock 派奖与写天梯；本地同屏也在浏览器 Chain Worker 内跑 4 矿工 BFT。
- **保留 `check-docs.mjs:182-190` 强制的全部子串**：`Phase 1 网络指标`、`能做什么`、`不能做什么`、`红线` 四个小节标题/关键词原样保留；`README.md`、`docs/evm-l2-settlement.md`、`deployments/README.md` 继续包含 `未审计即不接真资产`；README 继续链接 `docs/positioning.md`，`evm-l2-settlement.md` 继续链接 `positioning.md`。
- “能做什么 / 不能做什么 / 红线”如实写明边界（见 §16 信任边界），不夸大 BFT 容错或去中心化程度（例如明确写出：在线人数不足 4 时部分矿工跑在房主同一浏览器内，故障域不完全独立；链吞吐为 epoch 级批量确认配客户端乐观预测；链私钥保存在玩家本地浏览器，清除站点数据会丢失未导出链钥——链钥派生自 `playerSecret` 所以已注册玩家只要还有 `playerSecret` 就能随时重新派生恢复同一 `chainPubkey`！这是 §10.1 确定性派生的巨大优势，在文档写明：已注册身份链钥由 `playerSecret` 确定性派生可恢复；服务端只存 `playerId ↔ chainPubkey` 绑定与托管账本，重启经 WAL 恢复）。
- README 树状结构、快速上手与链章节中更新派对默认走链、`?chain=0` 调试开关、`PartyEngine` 与新脚本/新测试计数（§13.3 全部精确字符串）。README 顶层文档列表保持包含 `docs/` 下所有 `.md` 文件名（`check-docs.mjs:160-163` 强制检查每个 `docs/*.md` 文件名都在 README 出现——本 spec 位于 `docs/superpowers/specs/` 子目录不受影响，若后续新增顶层 `docs/xxx.md` 文档必须同步加进 README 列表）。

### 12.2 UI 链状态徽标与故障域诚实展示

在 `public/js/ui/party.js`（或链会话顶部 HUD 容器）增加/更新链状态徽标区（样式放 `public/styles.css` 沿用现有 CSS 变量与设计语言，不引外部字体/库）：
- 常态徽标：`链原生共识` 标签 + `已确认 epoch {confirmedEpoch}` + `本地预测帧` 状态点 + 当前奖池 `奖池 {playerPool} 积分`（来自 `GET /session/:id` 的 `playerPool` 或开局上下文）。
- 矿工拓扑徽标：`矿工 {activeMiners}/4（独立 {independentMiners}）`：
  - 当存在补位矿工（`isFallback` 席位数 > 0）时显示提示图标/tooltip：“在线独立矿工 {independentMiners} 个，房主本机补位 {fallbackCount} 个（补位矿工与原矿工同机故障域，不冒充独立节点）”。
  - 本地同屏显示：“本地同屏 · 4 矿工同机 BFT”。
- 准备/异常阶段横幅：准备中显示各真人 `fee` 签名进度与矿工公钥到位进度（`x/R` 签名、`y/4` 矿工就绪）；链停滞时显示“共识窗口超时，正在自动同步/恢复”或“触发委员会续链（本金与奖池安全结转）”；链异常分歧（`anomaly === true`）显示红色警示横幅（不静默假装正常）。争议/派奖完成显示 `ChainBank` 结算明细卡片（每位真人玩家得回/赢得多少积分、矿工各得多少奖励、手续费多少），`ChainPartySession` 从 `chain-bank` 房间消息与 `GET /session/:id` 获取数据后触发 `'update'` 刷新。

### 12.3 本地同屏输入方案映射（`localCfg` → `PartyState` 与 `getInput`）

`home.js:317-320` 传 `...app.localCfg`（含 `humans`、`bots`、`settings`，见 `local-session.js:24`）与 `getInput: (idx) => app.input.inputFor(idx)`。`ChainPartySession` 本地模式按以下确定规则构造：
- `humans` 是本地人类显示名数组（如 `['玩家1', '玩家2']`）；`R = humans.length`（若 `R < 1` 则补默认 `['玩家1']` 使 `R = 1`），`botCount = Number(localCfg.bots || 0)`，`N = R + botCount`，若 `N < 2` 则自动补 `2 - N` 个 bot 使 `N = 2`；若 `N > 8` 则截断 `botCount`（必要时保留真人截断到 `R <= 8`，实际 `LOCAL_HUMAN_MAX = 4` 保证 `R <= 4`）使 `N <= 8` 并 toast 提示座位上限。
- 每个本地人类槽位 `h`（`0 <= h < R`）对应 `pid = h`、座位 `seat = h`：`GameCore` `id = 'h' + (h + 1)`（与 `LocalSession` 一致），`name = humans[h]`，`chainPubkey` 与 `chainSeed` 用 §2.2 本地槽位派生公钥与对应 32B seed 派生（`keyPairFromSeed(seed).publicKey`）；每个 `pid` 的链私钥 seed 经 `init` 的 `myPlayerSeeds` 传给本页 Worker，本地链 `signFeeRecord` 金额为 `0` 也真实签名，矿工 `TX_COMMIT`/`TX_REVEAL` 全部走正常 Ed25519 验签。bot 座位 `s`（`R <= s < N`）`id = 'bot:' + s`、`name = '机器人' + (s - R + 1)`、`isBot = true`。
- 输入路由（scheme 为整数 `0..3`，与 `local-session.js:127` `hi % 4` 完全一致）：
  - 小游戏帧输入：主线程每 rAF（或 16ms 定时）对每个本地人类槽位 `h` 调 `getInput(h % 4)` 得按键对象 → `partyInputMask` 得 `mask` → 发 `{ t:'maskSample', pid: h, mask, atMs: performance.now() }` 给 Worker。线上真人只采样 `h = 0`（`getInput(0)`，与 `party.js:345` `inputFor(0)` 一致）对应本端 `myPid`。各槽位独立采样互不覆盖。
  - 棋盘动作：本地同屏 `act('roll'|'useItem'|'shopBuy')` 由主线程按当前 `state.currentSeat` 定位本端座位（仅当 `curSeat < R` 且 `!state.players[curSeat].isBot` 时受理，`controlledIds()` 与该条件一致）映射 `ownerPid = curSeat` 发 Worker。`SELF_HOST` 按钮调 `act('selfHost')` 同样映射本端指定/当前真人座位 `pid` 入队 `{ op: SELF_HOST, argA:0, argB:0 }`（`PartyEngine` 只允许作用于 `seatMap[pid]` 对应座位，双重保障）。线上 `act` 固定投给本端真人座位 `myPid`（若本端座位已 `isBot` 被托管则提示不可操作）。

---

## 13. 测试与 CI 门禁矩阵

### 13.1 测试编写规范（TDD 与文件命名）

- 遵循仓库既有 `node:test` + `node:assert/strict` 风格（`tests/*.test.mjs`）。新测试文件命名规则：`chain-party-*.test.mjs`（会被 `check-docs.mjs:51` 的 `/^chain-.*\.test\.mjs$/` 计入链测试文件数 `chainCountFiles` 与 `test:chain` 脚本 `tests/chain-*.test.mjs`）；纯小游戏/`bot-policy`/`GameCore` 测试命名 `party-minigame-state.test.mjs`、`bot-policy.test.mjs`（计入总测试数 `T.total` 与总文件数 `allTestFiles.length`，不计入 `chainCountFiles`）。
- 所有新增测试严格执行 RED → GREEN：先写失败测试运行确认失败原因符合预期，再写最小实现使其通过，随后补边界与负例。
- **绝不新增 `node_modules` 或 npm 依赖**；Node 测试运行 `node --test tests/<file>.test.mjs`。

### 13.2 分层测试矩阵（新增 + 必须保持全绿的存量门禁）

**M1 共识与协议层（Node 单测）**：
- `tests/chain-party-protocol.test.mjs`（新）：
  - N 玩家 `playerCount = 1..8` 的 `computeCommitRoot`/`computeRevealRoot` 叶子数与已知手算 blake3/Merkle 值一致；`playerCount=2` 旧调用（不传第 3/4 可选参）输出与旧版固定向量逐字节相等；`merkleRootFromNodes` 对 `R=1`（单叶原样返回）、`R=3`、`R=5` 奇数叶提升规则向量测试。
  - `EndBlock` 99B 编码/解码/重编码往返逐字节相等；`95+1+n*65` 与 `100+1+n*65` 两类长度模 65 余数分别为 31/35 永不碰撞测试；`reserved` 非零拒收；`result/winnerSeat` 非法组合拒收；篡改 `winnerSeat` 后原 `verifyEndBlock` 验签失败；`winnerSeat` 不同的 partial EndBlock 在 `_onEndBlock`/finality 合并处被拒且记 `conflicting_endblock` 或拒合；`ledger.js` 对象形式 `endBlock` 重编码保留 `outcomeCommit/winnerSeat`。
- `tests/chain-n-player-consensus.test.mjs`（新）：
  - 用 `defaultEngine`（Duel 规则只取前 2 槽或 mock N 玩家引擎）与自定义纯 JS `N` 玩家测试引擎分别在 `R = 1, 2, 3, 5, 8` 下跑多 epoch：4 矿工 3-of-4 达成共识，`node.chain` 各矿工逐块 `newStateRoot` 完全一致，`commitRoot`/`revealRoot` 与客户端 `ChainClient` 重算一致；`playerCount=2` 默认 `MinerNode` 全部既有行为不变。
  - 验证非矿工页不创建 `MinerNode` 也能用 `ChainClient` 验证同步块；`_noteViolation` 对 `pid >= 2` 正常记录（`playerStreaks` 数组越界安全），`playerCount=8` 时第 7 号玩家连续违规可触发 `player_audit_triggered`（覆盖 `consensus.js:389` 改造点）。
  - 99B `winnerSeat` 端到端共识：mock `outcomeCommit` 引擎在不同 `resultCode`（0 正常、2 draw、1 freeze）下产出正确 `winnerSeat`（`0` 或 `255`）且 SYNC 追赶节点（`consensus-sync.js:329` 路径）产出与实时节点完全相同的 `EndBlock` `preimage` 与 `winnerSeat`。
- 存量门禁：`npm run test:chain`、`npm run chain:determinism`（core `06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d`、consensus `5f73d7a14d2d5b51ac317f4254c0df04fbca39dfab3e38cfbd0e4bb6b0591c33` 原样不变）、`npm run chain:determinism:browser`。

**M2 确定性内核（Node 单测 + 跨运行时摘要门禁）**：
- `tests/party-minigame-state.test.mjs`（新）：
  - 9 个小游戏逐一测：① 相同 `{ players, seed }` 与相同每帧 `inputs` 序列下，`createSim` 旧包装接口与直接 `PURE_SIMS` 纯函数路径每一步 `snapshot()` 与 `finished()`/`ranking()` 完全一致（证明薄包装重构零行为偏移）；② 在随机步数（含第 1 帧、半程、临近结束）做 `JSON.parse(JSON.stringify(state))` 序列化深拷贝断点恢复，续跑到结束所得 `ranking()` 与最终 `getSnapshot` 的 canonical JSON 与原不间断执行逐字节一致（**专门抓出漏存内部 `rngS` 或 bot 闭包变量**！）；③ `getRanking` 恒为全部玩家 `id` 的排列；④ 源码静态扫描断言 9 个模拟器与 `common.js` 不含 §2.4 禁用标识符列表。
- `tests/bot-policy.test.mjs`（新）：`chooseBoardBotOps` 在 `roll`/`shop` 相位返回的候选经 `PartyEngine` 候选执行器执行 100% 不抛未捕获异常（`GameError` 被捕获跳过）；同 seed 同 `coreState` 两次调用返回逐字节相同 ops；返回 ops 长度 ≤ 4（或明确限制在 4 以内以符合棋盘 payload `count <= 4` 上限——注意 `bot-policy` 候选给引擎用不经过 payload 编码，`botOps` 长度可放宽，但为统一与序列化简洁限制 `bot-policy` 输出 ≤ 4 个候选并在 spec 写明；shop 分支 `[1 个购买候选, 关店]` 最多 2 个，roll 分支 `[1 个道具候选, ROLL]` 最多 2 个，天然 ≤ 2 ≤ 4！）。
- `tests/chain-party-payload.test.mjs`（新）：棋盘 5 种 op 编码/解码往返；`count=0` 编码为 `[0]`（长度 1 非空）；`count>4`、超长/超短尾字节、`op>4`、非零填充位、`USE_ITEM` `argA>=12`、`SHOP_BUY` `argA` 非法（非 `<12` 且非 `255`）、小游戏 `bytes[0] !== k`、mask `>31`、非 0 畸形字节全部判 `null` 且 `PartyEngine` 记入对应 `inputErrors[pid]`；0 长度 `EMPTY_PAYLOAD` 解码为空输入且 `inputErrors[pid] === null`。
- `tests/chain-party-engine.test.mjs`（新）：
  - `seatMap`/`R=1`（1 真人 + 1 bot，`N=2`）与 `R=8`（8 真人无 bot，`N=8`）等全部组合初始状态合法；`initialState` canonical bytes 反序列化后根一致。
  - `pid` 输入隔离：交换两个真人 `pid` 的 `playerPayloads` 输入，状态变化只落在各自 `seatMap` 绑定座位，A 的 payload 绝无可能操作 B 座位；`SELF_HOST` 只能把本 `pid` 座位转 `isBot`，同 epoch 其他玩家座位不受影响；`SELF_HOST` 座位随后由 bot 策略行动。
  - 中途相位切换模式一致性：epoch 起始为棋盘 `roll` 相位，`f=0` 的 `roll` 触发 `minigameStart` 进入小游戏后，同 epoch 后续 `f=1..k-1` 帧引擎按小游戏步进但人类 mask 按 `0` 处理（与打包端按 `basePs` 模式编码规则一致），下一 epoch 人类小游戏 mask 正常生效；小游戏结束 `finishMinigame` 发奖杯/金币正确并推进下一回合/轮次，`mgQueue` 空时按 `GameCore` 逻辑重新 shuffle（`rng.s` 精确快照恢复无偏差）。
  - 超时托管：某真人连续 `turnTimeoutFrames`（默认 360 帧）无动作后由候选执行器自动 `chooseBoardBotOps` 推进回合不卡死；`turnFrames` 四元组变化重置规则正确；`maxEpochs` 耗尽触发 `resultCode = 2 (DRAW)`、`finished: true`、`winnerSeat = 255`、`winnerId = null`；正常夺冠返回 `resultCode = 0`、`winnerSeat` 与 `winnerId` 对应的 `players` 座位号严格一致（含 `winnerId` 是非 0 座位时 `winnerSeat` 精确匹配，`findIndex` 正确）。
  - `PartyEngine` 纯确定性：同一 `basePs` + 同一 `playerPayloads` 连续执行 50 次产出的 `state` canonical JSON 与 `stateRoot` 完全相同，且入参 `basePs` 未被修改（deep freeze 入参测试！用 `Object.freeze` 递归冻结 `basePs` 调 `execute` 不抛错且原对象不变）。
- `scripts/party-determinism.mjs`（新脚本，注册 `"chain:party-determinism": "node scripts/party-determinism.mjs"`）与 `scripts/party-browser-determinism.mjs`（或复用扩展现有 `scripts/chain-browser-determinism.mjs` 支持 `--party` 参数，保持原默认输出 digest 不变）：
  - 固定 1000 局合成/策略对局（每局不同 seed、不同 `N ∈ 2..8`、`R ∈ 1..min(N,8)` 组合、真人与 bot 混合输入与畸形输入注入、覆盖全部 9 种小游戏与全部道具/事件分支），对最终状态根序列与终局 `(resultCode, winnerSeat)` 计算总体 Blake3 digest `PARTY_DETERMINISM_DIGEST`；脚本打印 digest 与测试数，支持 `--expect <hex>` 断言固定常量（digest 常量写死在脚本与文档中）。Node 下连跑两次 digest 相同；无头 Chrome（用现有 `scripts/lib/cdp-chrome.mjs` 的 `launchChromeCdp` + 本地静态/HTTP 服务加载浏览器模块跑同一 1000 局）产出**完全相同**的 digest！CI 增加该门禁步骤。
  - 确定性脚本固定 profile（1000 局规模与运行预算明确）：1000 局按 `i = 0..999` 参数化：`N = 2 + (i % 7)`（覆盖 `2..8`），`R = 1 + (i % N)`（覆盖 `1..N` 真人 + 剩余 bot 的全部组合），`settings.trophiesToWin = 1 + (i % 3)`（1..3 混合），`rules.maxEpochs` 固定传测试值 **`120`**（线上服务端仍强制 2400，只有测试/确定性脚本显式传 120 以同时高密度覆盖正常分出胜负与 `maxEpochs` 平局两类结局）。总执行 epoch 上界 `1000 × 120 = 120,000` 个 epoch（多数局在远少于 120 epoch 前已分胜负），每个 epoch 24 帧，`PartyEngine` 纯逻辑单帧极轻，Node 与 Chrome 均可在数十秒内跑完。脚本内定义常量 `EXPECTED_PARTY_DIGEST`（首次在 Node 跑出稳定 digest 后硬编码进脚本并在 README/`lockstep` 记录；此后每次运行无 `--expect` 也强制断言实际 digest 等于 `EXPECTED_PARTY_DIGEST`，Node 与无头 Chrome 两端都断言同一常量），命令行 `--expect <hex>` 可显式覆盖期望用于调试比对；脚本 CI 超时预算设为 180s。职责分离保证安全：`createInitialPartyState` 接受 `rules.maxEpochs` 正整数覆盖初值（供确定性测试），而 `ChainBank` 在构造线上 `initialState` 时只传 `PARTY_DEFAULTS.maxEpochs`（2400）并拒绝客户端指定其他值。

**M3 `ChainBank`、账本 WAL 与 HTTP API（Node 集成测试）**：
- `tests/chain-chain-bank.test.mjs`（新，链测试文件前缀 `chain-` 计入链测试数）：
  - 直接 `LedgerService` 层 party 扩展测试：`requestSession` → `activateSession`（`R = 1, 2, 3, 8`）原子扣款正确（房主扣 `feeCreate + stakePerPlayer`、其余各扣 `stakePerPlayer`、金库扣 `rewardBudget`），错误 kind/amount/nonce/伪造签名/非绑定公钥顶替/重复公钥/矿工公钥与玩家公钥相同/`winnerSeat >= N`/`s.outcomeCommit` 与 EndBlock 不符全部拒绝且余额与状态零变化（拒绝前后快照 deep equal）。
  - 派奖公式全矩阵测试：`result=0` 真人座位 `0..R-1` 各胜 → `poolPayouts` 给该真人全额 `playerPool`；`result=0` bot 座位（`winnerSeat ∈ R..N-1`）胜 → 每个真人退 `stakePerPlayer`；`result=2`（`winnerSeat=255`）→ 全退真人；`result=1`（`AUDIT_FREEZE`，`winnerSeat=255`）→ 玩家池立即全退真人、矿工预算不付奖励不退金库而留 `escrowRemaining`、随后 `openArbitration`/`proposeArbitration`/`finalizeArbitration` 分配矿工预算（验证 allocations 含玩家公钥时 `ledger-arbitration` 抛 `BAD_ALLOCATION`！验证矿工预算分配完成后总账守恒且 `escrowRemaining` 清零）。幂等重复提交相同 EndBlock/3-of-4 与 4-of-4 签名子集变体（同 preimage）→ `duplicate: true` 不重复派奖不加信誉不重复加 `feesCollectedTotal`；同 tip 不同 `winnerSeat`（不同 preimage）→ `ALREADY_SETTLED` 拒绝！
  - 总账守恒不变量：上述每一步（含取消 `pending`/`active`、过期 `expireSessions`、拒绝路径、换钥拒绝/成功）后 `totalLedgerValueV4` 恒等于初始 `initialMint`；任意步后关闭并以同 `walPath` 新建 `LedgerService`（或 `LedgerService.fromEvents(ledger.exportEvents())`）重放，账户余额/绑定/会话状态/奖池/`feesCollectedTotal` 与内存实例 100% 一致；`ChainBank` 复合 `bank_account_bind`（含 welcome 转账）与 `session_continue` 单事件原子性测试：模拟 `_commit` 落盘后重放，绝不出现半绑定或半结转。
  - 续链 `session_continue` 测试：构造旧链真实跑若干 epoch（矿工出块分布不均匀以检验按实际 proposer 分配 `prevCredits`），`sync-blocks` 缓存验证前缀，执行续链后：旧会话 `status === 'continued'` 再调 `settleSession` 抛 `BAD_STATUS`、再 `cancelSession` 拒绝；旧链前 `H+1` 块各矿工收到正确 `epochs_i * rewardPerEpoch` 奖励、旧余款回金库、新会话 `playerPool == P` 承接且各真人账户**余额未被二次扣款**、新链跑完后 `settleSession` 正常结算新链且 `totalFee` 与新 `EndBlock.totalFee` 一致、全链路总账守恒；旧高度伪造 `newStateRoot` 或缺连续块的续链重放拒绝；已 `finished` 的旧链拒绝续链。
- `tests/chain-chain-bank-http.test.mjs`（新）：通过 `http-app.js` 真实 HTTP 服务（临时目录配置 `walFile`/`treasuryKeyFile`/`ladder.file`/`identity.file` 指向 `os.tmpdir()` 下随机目录，`after` 钩子清理临时目录并关闭 server 与 `chainBank.stop()` 定时器）端到端测：
  - `register-key`（正确 secret 200、错误 secret 401、公钥被另一 `playerId` 绑定 409、在途活跃托管换绑 409、`duplicate` 幂等不重复发 welcome）；`faucet`（Bearer token 鉴权、同一 UTC 日重复领 `duplicate:true` 不重复加钱、跨日 mock `now` 可再领且总账守恒）。
  - 完整 HTTP 开局：3 真人房间（含房主 1 人 + bot 补足到 `N` 的多场景：`R=1, N=3`；`R=2, N=4`；`R=3, N=3`），建房、各真人 `register-key`、房主 `session/request`、各矿工 `ownerPeerId` 用真实房间 token `miner-key`（冒用他人 `peerId` token 提交矿工 key 被拒 401/403）、各真人 `submit-fee`（代别人 `pid` 提交被拒、签名错误在 `submit-fee` 时即拒且不写 WAL）、收齐自动 `activate`（状态 `active`、扣款金额精确）、未激活前 `settle` 拒绝；`GET /session/:id` 在模拟重启（同一 WAL 路径新建 app/ledger 实例）后完整返回相同 `genesis` 与 `plan`。
  - `settle` HTTP：客户端谎报 `winnerSeat`（提交一个只在 `settlement` JSON 里改字段但 EndBlock 签名不符的包）被拒；用真实 4 矿工私钥签的 99B EndBlock + 完整 `blocks` 重放验证通过后结算成功；`POST /settle` 请求体大于 64KB（构造长链多 headers/blocks 超过 65,536 字节、但小于 `maxSettleBodyBytes`）**返回 200 而不是 413**（验证 `readJsonBody` `maxBytes` 覆盖生效）；默认其他普通路由仍受 `maxBodyBytes` 64KB 限制返回 413（安全不放宽全局）。`settle` 后 `LadderStore` 幂等：`matchId = rootMatchId` 只记一次；1 真人+bot 真人赢不加天梯分但拿 `playerPool`；≥2 真人且真人冠军且 `matchMs >= minMatchMs`（测试配置把 `minMatchMs` 设为 0 或 mock `now` 推进以测通过分支，另测小于 `minMatchMs` 时 `ladderSkipped` 跳过计分但仍派奖）正常 `recordMatch`，机器人赢或平局不写天梯胜场。
  - 续链 HTTP 全流程：模拟多客户端 `sync-blocks` 上报部分块（含一个恶意客户端上报伪造 `newStateRoot` 的块被服务端重放拒绝、不进连续前缀缓存），链停滞时间达 `continueMinIdleMs` 后非房主调 `continue` 被拒（403 `NOT_HOST`），房主 `continue-prepare` + 新矿工 `miner-key` + `continue` 成功生成新 `active` 会话，房间广播回调收到 `continued` 轻量消息。
- 限流桶验证：`rateLimit.chainBank` 触发 429 带 `Retry-After` 头（`checkRate` 既有机制），未鉴权请求计入 `ip` 桶。

**M4 Worker 与多矿工路由（Node 集成 + 真实无头 Chrome Worker E2E）**：
- `tests/chain-party-router.test.mjs`（新）：
  - `MinerBusRouter` 同 Worker 内投递经 `queueMicrotask` 异步 FIFO（断言发送函数返回前接收方尚未被同步重入、`handleMessage` 栈深度恒为 1）；
  - `endpointKey` 冲突防护与 `normalizePeerMap` 4 矿工映射正确：`MeshChainTransport` 经 `VirtualMinerMesh` 分片重组（构造超过 `chunkBytes` 的大链消息迫使分片重组，多消息交错到达时同 Worker 多个矿工各自重组互不串片、ACK 正确路由回发送矿工的 `endpointKey`、`fromId` 反查为正确 `minerId`）；
  - 外层 `cfrag` 信封防环：`toEp` 不属于本页本地矿工的消息主线程桥丢弃且不广播；`ptx` 信封投递到本页全部本地矿工实例且 `MinerNode` 去重不重复计违规。
- `tests/chain-party-worker-core.test.mjs`（新，Node 内直接实例化多个 `PartyWorkerHost` 用内存消息总线互连）：
  - 场景 A（线上 2 真人 + 3 bot，`N=5, R=2`，2 个在线 peer 各 1 原生矿工 + 房主 2 个本地补位矿工共 4 矿工）：跑完整开局 → commit/reveal → 多个 epoch 含棋盘与至少一场小游戏 → 到终局产出 ≥3 矿工签名 99B EndBlock，4 个矿工实例 `coreState` 根全一致，每个 `PartyPlayerDriver` 的 `ChainClient` 验证 `confirmedStateRoot` 与矿工一致，确认 `payloads` 命中本地提交数比例达标（无大面积 `missing_reveal`——允许故意注入丢包重传测试矿工 gossip 与 TX 重传自愈）。
  - 场景 B（4 矿工分布在 4 个独立 `PartyWorkerHost`，`R=4` 真人含非矿工纯玩家页——把矿工席分给不同 peer、其中第 5 名真人（若 `R=5` 场景则 4 矿工在 4 个 peer、第 5 个真人是纯玩家页不持有任何矿工！）跑 `R=5, N=6` 测试：**纯玩家第 5 号 `pid` 所在 `PartyWorkerHost` 0 矿工，仅靠 `cblock`/`csync` 驱动 commit/reveal，矿工依然能收到它的 commit 与 reveal 并把它的小游戏输入执行进状态根**（验证 §8.7 纯玩家驱动模型真正可行，不是纸面设计！））。注入随机消息延迟（模拟 20–80ms 网络延迟）与 1 矿工短时离线恢复（用假时钟/可控消息队列，测试不依赖真实 sleep 拖慢 CI）。
  - 场景 C（本地同屏 4 本地补位矿工同 Worker）：本地 2 人类 `R=2` 跑通到分出胜负，4 矿工状态根一致，`independentMiners` 计数正确，无私钥泄漏（断言所有 `postToMain` 出站消息 JSON 字符串不包含任何矿工私钥 seed hex 或玩家私钥 seed hex——安全回归断言，强制防私钥外泄！）。
- `scripts/e2e-chain-party.mjs`（新，`package.json` 加 `"e2e:chain-party": "node scripts/e2e-chain-party.mjs"`）——真实无头 Chrome 多页面 + 真实 `ChainBank` HTTP 服务端 E2E（复用 `scripts/lib/cdp-chrome.mjs` `launchChromeCdp` 与 `server.js`/`http-app.js` 测试实例）：
  - 至少覆盖：2 个 Chrome 页面进同一房间（也可加第 3 页观战），默认（**URL 不带 `?chain=1`**）由房主开局即进入 `ChainPartySession`；验证 `active` 账本会话已创建、创世 `genesisHash` 匹配、4 矿工按预期拓扑运行（2 个 peer 原生矿工 + 2 个房主 Worker 补位矿工，跨页 `PartyMesh` WebRTC DataChannel 真实传 `cfrag`/`ptx`）；自动掷骰/道具与小游戏按键使链确认多个 epoch（跨至少 1 次棋盘回合推进与至少 1 场小游戏的完整开始→结束，页面 2 的非房主真人也提交小游戏输入并生效进链状态根）；棋盘状态在各端最终确认根一致（无房主权威分叉）；终局后**无需房主手动点上报**，自动触发 `POST /settle` → ChainBank 重放验证并派奖 → 所有页面收到 `chain-bank` `settled` 显示派奖结果、真人账户 `balance` 变化符合公式（守恒）、满足条件时天梯榜单更新且重复结算不重复加分；测刷新其中 1 个非房主页面后能恢复加入仍在进行的链会话并继续输入；`?chain=0` 打开时确认回退旧会话（对照开关有效）。
  - 后台标签节流实测：把其中 1 个矿工页面切到后台（新 tab activate 或 `Page.setWebLifecycleState`）运行 30s，验证其 Chain Worker 内矿工仍正常参与 BFT 不掉出 quorum（Worker 定时器 + `performance.now` 时钟生效）。
  - 接入 CI：在 `.github/workflows/chain-e2e.yml` 增加 `npm run e2e:chain-party` 步骤（保留现有 `npm run e2e:chain` 与 `npm run e2e:chain:cross-input` 行原样不动——`check-docs.mjs:213-214` 强校验这两行字符串存在！）。`package.json` 新增脚本名避免出现在文档时被 `check-docs.mjs:202` 正则误匹配出后缀不存在——注意 `check-docs` 用 `/npm run ([a-zA-Z0-9:_.-]+)/g` 抓文档里的脚本名并 `replace(/[.:-]+$/, '')` 去尾标点，所以文档里写 `npm run e2e:chain-party` 时 `package.json` 必须有精确的 `"e2e:chain-party"` 脚本，同时新增的 `"chain:party-determinism"` 若写进文档也要在 `package.json` 注册一致名称。
  - `npm run e2e:browser`（`scripts/e2e-browser.mjs`）默认主流程迁移为链原生验收（去掉启动 URL 上依赖旧房主权威的路径假设，断言默认进入链会话、棋盘与小游戏可玩、结算自动完成）；旧房主权威非链回归覆盖保留在显式 `?chain=0` 的专项用例或旧会话单测中。检查 `scripts/e2e-browser.mjs` 内是否断言旧测试计数或旧 `chain=1` 字样，一并更新；同时检查 `scripts/e2e-multi.mjs`、`scripts/capture-screens.mjs` 等若被 CI 调用且默认行为受链原生切换影响——**CI 中所有会跑到的浏览器 E2E 脚本**（`ci.yml` 与 `chain-e2e.yml` 逐一检查步骤列表）都必须实际运行通过（若某个非核心旧脚本固定测房主迁移旧机制，可在其启动 URL 显式加 `?chain=0` 并在文件头注释说明该脚本专测 legacy 房主迁移路径，而新的链原生路径由 `e2e:chain-party` 与迁移后的 `e2e:browser` 覆盖——这是对 legacy 专项脚本诚实且合理的处理，不允许偷偷跳过测试）。

**M5 EVM v4 测试**：§11.6 已详列（Foundry unit/fuzz/invariant 全绿、artifact 重建、anvil 三条 E2E `e2e:chain:evm:local`、`e2e:evm:presigned`、`e2e:evm:admin-dispute` 全绿、`evm:preflight:base-sepolia` 与 `evm:preflight:base-mainnet` 本地 preflight 通过（不联网广播，preflight 校验脚本签名编码与门禁逻辑））。

### 13.3 `check-docs.mjs`、`lint`、`typecheck` 与 CI 计数同步硬规则

`npm run docs:check` 是 CI 必过门禁，且对多处文档格式是**精确字符串相等匹配**。每个里程碑结束时若增删了测试文件、测试数、链模块白名单数或 Foundry 函数数，**必须同步更新以下位置**（先运行一次 `npm test` 生成新鲜 `.test-summary.json`（`check-docs.mjs` 会复用新鲜报告避免重跑，若文件缺失/过期它会现场 spawn `node --test`，行为均已支持），再对照 `node scripts/check-docs.mjs` 报错逐项改准）：

1. **浏览器链白名单模块数 `moduleCount`**：从 `src/shared/browser-chain-files.js` 解析数组字符串项个数。新增 5 个浏览器安全链模块（`party-engine.js`、`party-payload.js`、`party-router.js`、`verify-cache.js`、`party-worker-core.js`）后 `moduleCount` 预期从 `32` 变为 **`37`**（以最终数组实际长度为准；`node:*`/`ledger`/`evm-relayer` 绝不加入，保留 `'evm-descriptor.js'`、不含 `'evm-relayer.js'`、`check-docs.mjs:117` 要求的分拆模块全保留）。同步字符串：
   - `docs/evm-l2-settlement.md`：两处 `白名单共 ${moduleCount} 个模块`（`:123` 与 `:125` 两处检查都要求该子串，出现次数 ≥2 即可满足两个 `includes` 检查，同时保持模块表格行一致）；
   - `docs/lockstep-chain.md`：`${moduleCount} 个文件` 与 `仅按共享 allowlist（${moduleCount} 个文件）`（`:126`、`:128`）；
   - README 与文档中其他提到白名单模块总数的地方一并改准（注意旧数字 `32` 本身不在 stalePatterns 禁用列表里，但文档要保持真实一致）。
2. **测试文件数、测试总数与链测试数**（取自 `check-docs.mjs:50-52` 与 `T = { total, chain }`（`.test-summary.json` 的 `total`/`chain` 或现场统计）以及 `chainCountFiles`（文件名匹配 `/^chain-.*\.test\.mjs$/` 的测试文件数）、`allTestFiles.length`（`tests/*.test.mjs` 文件总数））：
   - README：
     - `（${allTestFiles.length} 个测试文件 + 辅助模块，${T.total} 项，其中链测试 ${T.chain} 项 / ${chainCountFiles} 文件）`
     - `npm test                 # ${T.total} 个自动化测试`（注意 `npm test` 后空格对齐到原有列宽——按 `check-docs.mjs:132` 精确字符串 `npm test` + 17 空格 + `# ...`，保持原有空格数不变只改数字，避免对齐变化导致检查失败！）
     - ``锁步对战链专项（`npm run test:chain`，${T.chain} 项，${chainCountFiles} 个测试文件）``
     - `` `node:test` ${T.total} 项单测/集成测（含锁步对战链 ${T.chain} 项 ``
   - `docs/evm-l2-settlement.md`：``npm test` ${T.total} 例全过（${allTestFiles.length} 个测试文件、${chainCountFiles} 个链测试文件 ${T.chain} 例）``
   - `docs/lockstep-chain.md`：`链测试 ${T.chain} 项 = ${T.total} 项` 与 `（${T.chain} 项 / ${chainCountFiles} 个测试文件）`；同时保留 `冻结结算时不向矿工入账` 且**绝不**出现 `已确认 epoch 的奖励照发`（`:241` 强校验）。
3. **Foundry 计数**（`foundryUnit`、`foundryInvariant`、`foundryTotal`，按 `check-docs.mjs` 第 2b 节从 `test/foundry/` 解析出的实际值）：
   - README：`Foundry ${foundryTotal} 项测试（${foundryUnit} 个 test 函数含 fuzz + ${foundryInvariant} 个状态机 invariant 函数）`
   - `docs/evm-l2-settlement.md`：`Foundry 用例共 ${foundryTotal} 项（${foundryUnit} 个 test 函数含 fuzz + ${foundryInvariant} 个状态机 invariant 函数`
   - `deployments/README.md`：`${foundryTotal} 项：${foundryUnit} 个 test 函数含 fuzz + ${foundryInvariant} 个状态机守恒 invariant 函数`
   - `.github/workflows/ci.yml`：`- name: Foundry test (${foundryUnit} test + ${foundryInvariant} invariant = ${foundryTotal} cases)`（若改了步骤显示名，同时确认 CI 真正运行 `forge test` 步骤仍执行，不只改名）。
4. **禁用陈旧声明正则**（`check-docs.mjs:147` 的 `stalePatterns`）：在 `README.md`、`docs/lockstep-chain.md`、`docs/evm-l2-settlement.md` 三个文件中**绝不能出现**匹配以下正则的文本（写新统计数字时小心不要误写其中任何一个，例如不要把某小节写成“20 个文件”或“54 个用例”）：
   `\b328\b`、`\b184 项`、`\b390 例`、`53/53`（正则 `\b53\/53\b`）、`\b185 文件`、`\b873 imports`、`41 个测试文件`、`24 个测试文件`、`136 个 JS`、`656 条导入`、`20 个文件`、`20 文件`、`20 个浏览器`、`25 个模块`、`共 25 个模块`、`浏览器安全链模块（20 `、`\b54/54\b`（`\b54\/54\b`）、`Foundry 54`、`53 cases`、`npm run evm:chain:evm:local`。
5. **合约 artifact 与文档**：
   - `docs/audit-readiness-package.md` 包含当前 `artifact.sourceSha256`。
   - `deployments/mainnet-attestation.example.json` 的 `artifactSourceSha256` 等于当前 `artifact.sourceSha256`（且示例中 version/network/chainId 等字段保持 `check-docs.mjs` 第 6 节期望格式——不动无关字段）。
   - `docs/evm-l2-settlement.md` 中 `sourceSha256` + 1..20 非 hex 字符 + 64hex 的匹配至少 3 处，且每处要么等于当前 sha，要么前 60 字符含 `旧字节码`/`此前版本`/`旧版`/`历史`。
   - `docs/safe-key-management.md` 继续含 `governance-calldata`、`transferOwnership`、`safe-calldata`、`sync-record`；`docs/evm-l2-settlement.md` 与 `README.md` 继续含 `sync-record`、`--mainnet-ack`、`docs/mainnet-readiness.md`、链接 `docs/audit-readiness-package.md` 与 `docs/safe-key-management.md`、`governance-calldata` 与 `§13.8`（evm 文档）；`deployments/README.md` 继续含 `--mainnet-ack`、`未审计即不接真资产`；`evm-l2-settlement.md` 继续含 `deployments/README.md` 与 `§13.6`。`positioning.md` 继续含 `Phase 1 网络指标`、`能做什么`、`不能做什么`、`红线`。
   - `README.md` 列出 `docs/` 顶层所有 `.md` 文件名（新增顶层 `.md` 才需要加，本设计 spec 在子目录无需加）；`README.md` 继续链接 `docs/evm-l2-settlement.md` 与 `deployments/README.md`。
6. **npm 脚本引用与 CI 工作流**：文档（README、`lockstep`、`evm`、`deployment`、deployments README、所有 workflow yml）中 `npm run X` 的 `X` 必须在 `package.json.scripts` 存在。CI 中 Foundry/测试/E2E 步骤必须真实调用对应命令（不只改标签字符串不改命令或反之造成名不副实）。`chain-e2e.yml` 必须继续包含 `npm run e2e:chain`、`run: npm run e2e:chain:cross-input`、`'src/chain/**'` 路径触发、`schedule:` + `cron:`、`pull_request:` 与 `workflow_dispatch:`；新增 `npm run e2e:chain-party` 步骤时保留上述全部行原样。
7. **`npm run lint` 与 `npm run typecheck`**：
   - `lint`（`scripts/lint.mjs`）检查文件命名、import 依赖图与浏览器白名单边界：所有新文件 import 路径真实存在（先写文件再跑 lint）；`src/shared/` 不得 import `src/chain/` 或 `node:*`；浏览器端与 Worker 代码不得 import Node-only 模块（`ledger.js`、`keys.js`、`evm-relayer.js` 等）。
   - `typecheck` 在 CI 中命令为 `npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json`（本地可用同样命令验证 TS 5.9.3 严格行为，`npm run typecheck` 本地若无全局 tsc 也统一用 `npm exec` 形式验证）：`jsconfig.json` 检查 `src/shared/**/*.js` 与 `public/js/**/*.js`（也可能含部分 `src/chain` 白名单文件——以 `jsconfig.json` 实际 `include` 为准，写代码时**所有新增 `.js` 文件统一按 TS 5.9.3 `checkJs` 严格标准编写 JSDoc 类型**：为对象参数与返回值提供精确 `@param`/`@returns`/`@typedef`，不用 `@ts-ignore` 糊错误、不用 `any` 掩盖类型问题；可选属性用 `@type {string|null}` 初始化，DOM 元素访问加 `instanceof HTMLElement`/`HTMLCanvasElement` 收窄或类型断言注释，与 Phase A 已通过的代码风格保持一致）。

---

## 14. 分阶段里程碑与出口标准（实施顺序严格按依赖推进，每个阶段 TDD）

> 计划文件将在 spec 获批后由 `writing-plans` 技能生成；本节锁定阶段边界与每阶段出口门禁，实施计划把每个里程碑拆成带精确文件与测试断言的可执行任务。全程不在未获用户明确要求时执行 `git commit`。

### M1：共识与协议 N 玩家泛化 + 99B `EndBlock` + 引擎状态接口 + 验签缓存

- **范围文件**：`src/chain/protocol.js`、`src/chain/consensus.js`、`src/chain/consensus-gossip.js`、`src/chain/consensus-sync.js`、`src/chain/consensus-finality.js`、`src/chain/client.js`（泛化引擎状态方法部分）、新建 `src/chain/verify-cache.js` 并加入 `src/shared/browser-chain-files.js`；同步更新 `BROWSER_CHAIN_FILES` 当前数对应文档数字（中途里程碑若暂未加齐 5 个模块，白名单数按当前实际值同步一次或集中在每个里程碑末尾统一跑 `docs:check` 同步到位——规定**每个里程碑出口都必须 `npm run docs:check` 通过**，所以每个里程碑加几个白名单文件就同步成当前实际个数）。
- **测试先行**：§13.2 M1 的 `chain-party-protocol.test.mjs`、`chain-n-player-consensus.test.mjs` 及 `verify-cache` 单测（缓存命中返回一致、负结果缓存一致、容量淘汰后重算结果一致、跨 key/msg 不串键）。
- **出口门禁**：
  - `npm run test:chain` 全绿；
  - `npm test` 全量全绿（含旧 `RoomChainSession`、账本、冻结守恒、Phase A 全部测试）；
  - `npm run chain:determinism`（两个旧 Duel digest 原样通过）与 `npm run chain:determinism:browser` 通过；
  - `npm run lint`、TS 5.9.3 `typecheck` 通过；
  - `npm run docs:check` 通过。

### M2：确定性内核（9 小游戏纯状态化 + `bot-policy` + `PartyEngine` + `party-payload`）与 1000 局跨运行时确定性

- **范围文件**：`src/shared/game-core.js`（仅 `startGame(options)` 兼容改动）、`src/shared/minigames/*.js`（9 个模拟器 + `common.js` + `index.js` 增 `PURE_SIMS`）、新建 `src/shared/bot-policy.js`、新建 `src/chain/party-payload.js` 与 `src/chain/party-engine.js`（两者加入 `BROWSER_CHAIN_FILES`）；新建 `scripts/party-determinism.mjs` 与 Chrome 同摘要运行支持（复用/扩展 `scripts/chain-browser-determinism.mjs` 或独立浏览器页 runner）。
- **测试先行**：§13.2 M2 全部新单测先红后绿；先确保旧 `tests/minigames.test.mjs` 原样不改全绿。
- **出口门禁**：
  - 新增 M2 单测全绿、旧 minigames 测试零修改全绿；
  - `node scripts/party-determinism.mjs --expect <已锁定 PARTY_DIGEST>` 连续运行 2 次结果一致，且无头 Chrome 跑同一 1000 局产出**完全相同**的 `<已锁定 PARTY_DIGEST>`（固定值写入脚本与 `docs/lockstep-chain.md` 对应段落）；
  - 旧 `chain:determinism` 两个 digest 不变；`lint`、TS 5.9.3 `typecheck`、`docs:check` 通过。

### M3：`ChainBank`、账本 WAL Party 扩展、HTTP 路由与自动派奖/天梯/续链

- **范围文件**：`src/chain/ledger.js`（Party 扩展字段/WAL 事件/`_applyEvent` 新 case/`requestSession`/`activateSession`/`settleSession`/`cancelSession`/`continueSession` 公共方法与 `_commit` 先落盘再应用顺序）、`src/chain/ledger-common.js`（`sessionView` 补 party 与 `rootMatchId`/`minerSlots` 字段）、`src/chain/ledger-arbitration.js`（party `participants` 只允许矿工与金库公钥）、抽出区块共享验证纯函数供 `ChainClient` 与 `ChainBank` 共用；新建 `src/server/chain-bank.js`；修改 `src/server/http-app.js`（`readJsonBody` 增 `maxBytes` 选项、挂载 §10.6 全部 `/api/chain/bank/*` 路由、`chain-bank` 轻量房间消息广播、每 30s `expireSessions` sweep 且 `unref()`）、`src/server/config.js` 与 `config/default.json`。**不改** `ledger-backup.js`（其 WAL 原文备份+重放自动兼容新事件，只新增备份测试覆盖）、**不改** `ledger-http.js`（ChainBank 在服务端进程内直接调用 `LedgerService` 公共方法，不经 `ledger-http` 网络层；`ledger-http.js` 继续服务旧 duel 账本 HTTP 服务，其现有测试保持不变验证无回归）、**不改** `.gitignore`（第 13 行已忽略整个 `data/`）。`src/server/ladder.js` 不改动（直接调用既有 `ladder.recordMatch({ matchId, roomId, players, winnerId })` 方法）。
- **测试先行**：§13.2 M3 的 `chain-chain-bank.test.mjs` 与 `chain-chain-bank-http.test.mjs`（TDD 覆盖全部派奖矩阵、守恒、WAL 重放、幂等、续链重放与原子结转、防冒领绑钥、防房主伪造名册公钥、body 上限覆盖不放宽全局、防双结算）。
- **出口门禁**：上述新测试与全部存量账本/备份/仲裁/限流/配置测试全绿；`npm test` 全绿；仓库 `data/` 目录未被测试遗留 `chain-bank*` 文件（测试全用临时目录）；`lint`、typecheck、`docs:check` 通过。

### M4：Chain Web Worker、多矿工端点路由、玩家驱动器、`ChainPartySession` 与默认链原生集成

- **范围文件**：新建 `src/chain/party-router.js` 与 `src/chain/party-worker-core.js`（加入 `BROWSER_CHAIN_FILES`）、新建 `public/js/chain-party-worker.js`（极薄入口：实例化 `PartyWorkerHost` 并绑定 `self.postMessage`/`onmessage`）与 `public/js/game/chain-party-session.js`；修改 `src/chain/client.js`（确认块携带 `mgResults`/`events` 等已在 M1 做好）、`src/chain/party-engine.js`（`mgResults` 字段）、`public/js/main.js`（默认会话分发、`isChainNative` 跳过旧 checkpoint/手动天梯、链恢复与 `chain-bank` 房间消息分发）、`public/js/ui/lobby.js`、`public/js/ui/home.js`、`public/js/ui/party.js`（链徽标与奖池展示、必要的链状态兼容）、`public/styles.css`（徽标样式）；`src/shared/browser-chain-files.js` 补全 5 个新链模块（总数 37 以实际为准）；`package.json` 新增 `e2e:chain-party`、`chain:party-determinism`；新建 `scripts/e2e-chain-party.mjs`；迁移 `scripts/e2e-browser.mjs` 默认主流程到链原生（旧专项脚本固定旧房主机制的在 URL 显式 `?chain=0` 并注明）；更新 `.github/workflows/ci.yml` 或 `chain-e2e.yml` 增加 `e2e:chain-party` 门禁（保留旧门禁行原样）。
- **测试先行**：§13.2 M4 的 `chain-party-router.test.mjs`、`chain-party-worker-core.test.mjs`（含纯玩家非矿工页 `R=5` 输入进链、私钥不出站断言、分片多实例隔离）先红后绿。
- **出口门禁**：
  - 新单测全绿、`npm test` 全绿；
  - `npm run e2e:chain-party` 在无头 Chrome 多页 + 真实 WebRTC + 真实 `ChainBank` 下全流程通过（默认无 `?chain=1` 参数开局、跨页矿工互发、2 真人输入生效、自动派奖、刷新恢复、后台标签节流实测、`?chain=0` 对照）；
  - `npm run e2e:browser` 默认链原生主流程通过；CI 中其他会被调用的既有 E2E（`e2e:multi`、`e2e:motion`、`e2e:chain`、`e2e:chain:cross-input`、`e2e:chain-ticker` 等）逐一运行确认不回退（受默认链切换影响的按 §13.2 M4 规则显式迁移到链断言或显式 `?chain=0` 保留 legacy 专测，绝不跳过）；
  - `build:site`（`npm run build:site`）后检查 `deploy-site/chain/` 含新 5 模块、`deploy-site/shared/` 含 `bot-policy.js` 与全部小游戏模块、`deploy-site/js/chain-party-worker.js` 存在，并用无头 Chrome 对静态 `deploy-site`（非 dev server，带子路径前缀伺服）跑一次 Worker 模块加载与本地同屏链开局冒烟测试（验证 GitHub Pages 子路径与无 `/api` 静态托管下本地链可用；线上银行链在纯静态无 API 时给清晰提示并可用 `?chain=0` 或非链本地——**注意**：GitHub Pages 纯静态部署 `config.js` 指向远程 API 时 `register-key`/ChainBank 走 `apiBase` 远程 API 正常；只有完全离线无 API 时才只能玩本地同屏链，`ChainPartySession` 本地模式不依赖任何 `/api/chain/*` 接口天然离线可玩！在 `public/config.js`/API base 逻辑下保持与现有 `api` 类一致的 baseURL 解析）。`lint`、typecheck、`docs:check` 通过。

### M5：EVM 合约 `VERSION=4` 多座位改造、JS/relayer/indexer/CLI 同步与 anvil E2E

- **范围文件**：§11 全部列出的 Solidity、Foundry 测试/invariant、`evm-settlement.js`、`evm-tx.js`、`evm-descriptor.js`、`evm-browser-settlement.js`、`evm-relayer.js`、`evm-indexer.js`、`evm-points-bridge.js`、`evm-settlement-queue.js`、CLI/daemon 脚本、三条 anvil E2E 脚本、artifact 与相关部署/文档示例。
- **出口门禁**：Foundry 全绿；`npm run contract:artifact` 生成 artifact 且 runtime `< 24576`；`check-docs` 全部 artifact sha/Foundry 计数检查通过；`npm test` 中全部 `chain-evm-*` 测试（离线签名/digest/indexer/queue/gate/relayer 测试）更新后全绿；本地 anvil E2E：`npm run e2e:chain:evm:local`、`npm run e2e:evm:presigned`、`npm run e2e:evm:admin-dispute` 全绿；`evm:preflight:base-sepolia` 与 `evm:preflight:base-mainnet` preflight 通过；主网门禁测试（拒 `--mainnet-ack` 缺失广播、daemon 拒 validator-key）保持全绿；`lint`、typecheck、`docs:check` 通过。

### M6：文档定位收口、全量 CI 门禁总回归与新鲜上下文代码评审

- **范围内容**：`docs/positioning.md` 改回链原生统一派对定位并保留全部强制针串；README、`docs/lockstep-chain.md`、`docs/evm-l2-settlement.md`、`docs/architecture.md`、`docs/protocol.md`、`docs/game-design.md`、`docs/deployment.md`、`deployments/README.md` 全面更新为链原生架构、参数 profile、ChainBank 接口/WAL 事件、EVM v4、故障域诚实声明与 `未审计即不接真资产` 红线；检查 README 文档索引覆盖 `docs/*.md` 全部文件；检查 `deploy-site` 若属跟踪构建产物则运行 `npm run build:site` 同步（先看 `git status`/`git ls-files deploy-site` 确认 `deploy-site` 是否被 git 跟踪——若跟踪则重建更新，若被 ignore 则仅验证构建通过不留垃圾）。
- **出口门禁（完整执行，缺一不可）**：
  1. `npm test` 全量通过（记录精确 `total`/`chain`/文件数并核对 `docs:check` 一致）；
  2. `npm run test:chain`、`npm run chain:determinism`、`npm run chain:determinism:browser`、`node scripts/party-determinism.mjs --expect <PARTY_DIGEST>`（Node 与 Chrome 双端同值）；
  3. Foundry `forge test` 全绿；
  4. `npm run lint`、TS 5.9.3 `npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json`；
  5. `npm run docs:check`（0 失败项）；
  6. 全部 CI 配置的 E2E 脚本在无头 Chrome/anvil 下通过（`e2e:browser`、`e2e:chain-party`、`e2e:chain`、`e2e:chain:cross-input`、`e2e:chain-ticker`、`e2e:multi`/`e2e:motion`（若 CI 运行）、三条 EVM anvil E2E）；
  7. `npm run build:site` 构建成功及子路径静态伺服冒烟通过；
  8. 按流程派一次新鲜上下文 `coder` 子代理做整体代码评审（重点：BFT 安全/双花/重放/派奖守恒/私钥边界/Worker 消息路由隔离/恶意 payload 注入），修复确认的问题并复跑相关门禁至全绿；
  9. 清理所有临时测试文件、临时 WAL/密钥文件、截图/日志垃圾（用 `git status --short` 检查只有预期源码/测试/文档/工作流改动；未跟踪文件只剩用户原有文件与有意新增的源码/测试/文档/spec/plan），`git status` 核对 Phase A 既有成果全部保留、无 `git commit`（除非用户明确要求）。

---

## 15. 主要风险与对策

| 风险 | 影响 | 已内置对策 |
| --- | --- | --- |
| 共识文件散落多处写死 `2`（如 `_noteViolation` `:389`、`adaptWindows` `:377` 钳制、gossip 缓冲等）导致 `R≠2` 时静默丢违规或越界 | 高 | §6.1 给出逐文件行号清单 + M1 正则静态扫描测试（断言共识/客户端文件不再残留 `pid < 2`、`playerId > 1`、`[null, null]` 等未泛化模式）+ `R = 1,3,5,8` 共识矩阵单测 |
| 9 小游戏内部 bot RNG 状态漏入 `state` 或存在非 JSON 容器/超越函数 | 高（跨矿工分叉） | §3.3 每个闭包变量显式入 `state` 且 `rngS` 精确存取不 `>>>0`；M2 随机断点 `JSON.parse(JSON.stringify(state))` 往返一致测试 + 禁用数学函数源码静态扫描 + Node 与无头 Chrome 1000 局同 digest 门禁 |
| 纯 JS BigInt Ed25519 慢（签名 ~3.9ms、验签 ~5.5ms）拖慢 epoch 或卡主线程 | 中高（手感） | 所有链验签/签名全部放进 Chain Worker，主线程只做渲染与输入；Worker 内共享 `verifyCache` 使本地 4 矿工重复验签近似零成本；创世固定窗口按含 CPU 预算设 `wcMs/wrMs`；局中不各自漂移窗口保证 BFT 安全 |
| 纯玩家（非矿工页）收不到矿工消息或错过 commit/reveal 窗口 | 高（输入丢失） | 矿工 `onBlock` 多源广播 `cblock` 给全部会话 peer + `csyncReq`/`csyncRes` 缺口拉取（每块本地验签重放零信任）；玩家按已验证 `nextEpoch` 驱动 commit→延迟 reveal 重传，矿工原生 `_nextCommits`/`_nextReveals`/`earlyReveals` 吸收时序偏差；M4 专门单测 `R=5` 0 矿工纯玩家输入进链 + Chrome E2E 非房主输入生效 |
| 同页面多矿工（房主原生 + 多个本地补位）共享 transport 导致分片重组串片或自发自收被过滤 | 高 | 每矿工独立 `MinerRuntime` + `MeshChainTransport` + `VirtualMinerMesh`；`peerIds` 按 `minerId → endpointKey` 映射保证 `selfPeerId` 唯一；外层 `cfrag` 按 `toEp` 精确投递单个目标矿工；内存投递走 `queueMicrotask` 防重入；M4 专项分片交错测试 |
| 客户端伪造初始状态/名册公钥/奖励列表/跳过链重放结算/重复领奖池 | 极高（资金/积分红线） | `initialState`/`params`/`seed` 全由服务端用白名单生成；每个真人公钥强制等于 `accountBindings` 中本人绑定公钥；`SessionFeeRecord` 签名绑定 `sessionId`/`pid`/`nonce`/`kind`/`amount`；settle 服务端独立 `PartyEngine` 全链重放验证 `newStateRoot` 与终局，只信验签 EndBlock 的 `result`/`winnerSeat`；`session_continue` 由服务端已验证连续前缀重放且旧会话一次性置 `'continued'` 永禁再结算；天梯 `rootMatchId` 家族幂等 |
| 复合操作多条 WAL 之间崩溃或扣款中途抛错污染内存态 | 极高（账本一致性） | 所有校验/余额检查/金额计算在 `_commit` 前完成；`_applyEvent` 纯赋值加减绝不抛业务错；复合变动（开户+赠金、续链多账户结转）用**单条复合 WAL 事件**原子应用；`_commit` 改为先 `appendFileSync` 落盘再 `_applyEvent`；每步测试 WAL 重载与 `totalLedgerValueV4` 守恒 |
| 链原生默认开启冲击大量既有测试与旧 E2E（默认行为变化） | 中高（回归） | 旧会话类（`OnlineHostSession`/`LocalSession`/`RoomChainSession`）本体与导出保留；`?chain=0` 显式回退；单元层直测旧类的测试完全不受影响；只有真正调 `main.js`/`lobby.js`/`home.js` 默认 UI 入口的集成/E2E 受影响，统一迁移到链断言或显式 `?chain=0` 并全部实跑通过，绝不删测/跳测 |
| `check-docs` 多处精确字符串计数与 artifact sha 联动导致门禁反复失败 | 中 | §13.3 给出全部精确模板与陷阱（如 3 处 sha 下限、旧 sha 前 60 字符历史标签、`stalePatterns` 禁用串、Foundry `ci.yml` 标签、链测试前缀正则、`npm test` 空格数）；每个里程碑出口固定跑 `docs:check` |
| EVM v4 `winner` 语义由 `0/1/2` 改为 `0..7/255` 导致旧测试/indexer/relayer 残留 `2` 判 draw | 中 | grep `winner.*=== 2\|winner > 2\|winnerOut = 2` 全仓清理；`VERSION=4` digest 域隔离防旧签名混用；Foundry 覆盖全部边界与 `s.prize == sess.playerPool`；indexer 事件与 `getSession` 同步重编 ABI |
| `PartyEngine` 规则失败被误报 `invalid_input` 处罚玩家 | 中（公平性） | 规定 `exec.results = []`、只通过 `inputErrors` 报字节畸形，规则层 `GameError` 跳过候选不记链上违规（§5.4） |

---

## 16. 信任边界与诚实声明（写入文档与 UI 文案的依据）

1. **BFT 假设**：4 矿工 3-of-4 法定人数，协议安全前提是 ≥3 个矿工席位诚实且对同一区块头投票。当 ≥2 个矿工离线（quorum 不足）时链停止确认进入冻结/审计，不会以牺牲一致性换取错误出块；此时由 `ChainBank` 验证缓存前缀后做**托管责任结转续链**（把玩家本金与矿工预算平移到新委员会），本质是“以新的矿工委员会信任假设继续链”，不改变原链已确认历史（只承继服务端与客户端可验证的已签名连续区块前缀）。
2. **补位矿工故障域**：不足 4 个在线独立 peer 时，补位矿工与房主运行在同一台机器的同一个页面 Worker 内。它们有独立密钥、独立 `MinerNode` 状态机与独立签名（满足 3-of-4 消息签名门槛与 Byzantine 容错的形式结构），但**共享同一物理故障域与房主控制域**：若房主恶意控制自己页面内的全部补位矿工（例如 3 个补位 + 房主自己的 1 个原生矿工），房主理论上能凑够本机 ≥3 个签名。缓解与诚实标注：
   - UI 徽标与结算记录如实显示 `independentMiners`（非补位矿工席位数）与补位数，绝不把同机补位冒充为独立分布式节点；
   - 房主本机可控制的原生+补位矿工仍必须按确定性 `PartyEngine` 执行，玩家客户端 `ChainClient` 与 `ChainBank` 在 `settle` 前都会独立重放 `PartyEngine` 校验状态根与终局——所以房主即便控制本机 ≥3 个矿工签名，**也无法伪造出与真实规则执行不一致的 `newStateRoot` 去骗过客户端或其他重放节点、无法篡改 `winnerSeat` 后蒙混过服务端重放派奖**（因为 `ChainBank.settle` 强制重放整个 `blocks` 链并核对 `newStateRoot` 与 EndBlock `lastBlockHash`！这一机制把“矿工串谋伪造状态根套走奖池”的攻击面在结算端彻底封死——BFT 链上伪造的状态根过不了 `ChainBank` 的确定性 `PartyEngine` 重放验证！）。
   - 需要诚实说明的残余边界：`ChainBank` 结算重放封死了“伪造状态根/伪造 winnerSeat 派假奖”；但房主若控制本机 ≥3 个矿工，理论上可在对局中拒绝打包某真人的合法 commit/reveal（审查输入，`missing_reveal` 按空输入执行）或拒绝出块迫使停滞（停滞后走向续链或 TTL 退款，玩家本金 TTL 全额退还不会被没收）。这是当前拓扑（房主可补位）的真实信任边界，写入 `positioning.md` 的“不能做什么”而不夸大宣称完全抗房主审查。
3. **链下积分与法币/真资产无关**：ChainBank 账本与 EVM 合约内的积分都是应用内部演示/天梯积分，不可转让出平台、不可提现、不接 ETH/ERC-20，遵循 `未审计即不接真资产`。`LedgerService` 与 `PummelSettlement.sol` 都未经第三方安全审计，v4 改动后文档中的旧 `base-sepolia` 部署记录明确标注为旧版字节码历史记录，不代表 v4 合约已部署或彩排完成（除非实际重新部署并在文档记录新部署证据——本任务**不执行主网或测试网真实部署**，只跑本地 anvil E2E 与 preflight 门禁）。
4. **密钥托管模型**：玩家链 Ed25519 私钥派生自本机 `playerSecret`，服务端永不接触私钥；服务端 `IdentityStore` 的 `playerSecret` 鉴权 + 房间 Bearer token 共同保护 `playerId ↔ chainPubkey` 首次绑定，防他人冒绑领奖；换钥有活跃托管锁与冷却期且旧余额不自动搬走，进一步压缩盗号换绑套现空间。`playerSecret` 本身仍存于用户浏览器本地存储，设备 XSS/恶意扩展属于浏览器环境信任边界（CSP `script-src 'self'` 与零外部依赖脚本降低供应链 XSS 面）。

---

（本设计完。审阅批准后进入 `writing-plans` 编写任务级 TDD 实施计划。）
