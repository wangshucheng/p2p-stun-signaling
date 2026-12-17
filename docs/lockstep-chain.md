# P2P 锁步对战链 · 技术说明 v2.0 实现文档

本文档描述《P2P 锁步对战链 · 技术说明 v2.0（完整版）》在本仓库中的**可运行参考实现**：2 玩家 + 4 裁判矿工的许可式无中心锁步对战链。实现为零运行时依赖的纯 ESM（Node ≥ 20），不修改既有派对游戏的浏览器运行路径；链模块位于 `src/chain/`（其中 `keys-pure.js`、`miner-runtime.js`、`room-chain.js`、`player-envelope.js`、`duel-match.js` 为无 Node 依赖的浏览器安全运行时），工具脚本位于 `scripts/chain-*`，测试位于 `tests/chain-*`。

> 与 v2.0 文档目标栈的边界：文档把 Rust cdylib、QUIC(quinn)/KCP、Pion/coturn、3 副本 Raft + Postgres、ZK 作为生产选型；本仓库保持零 npm 依赖，因此以纯 JS 确定性内核、Node 原生 Ed25519 与纯 JS 同步 Ed25519（`keys-pure.js`）、纯 JS Blake3/ChaCha20、进程内网络模拟器（`SimNetwork`）、单实例事件溯源账本（JSONL WAL + 零依赖 HTTP 服务 + 自包含 WAL 备份/校验/恢复 CLI）作为参考实现，并额外提供矿工环 commit/reveal gossip 补齐、跨矿工违规聚合审计上报、FrozenAudit 后账本人工仲裁状态机、Done 后 finality 主动推送与持久化有界重试队列、`MinerRuntime` 浏览器矿工装配（`MinerNode` + `MeshChainTransport` + `peer-up` 自动补同步/finality 重试）、无头 4 浏览器完整页面自动对局 E2E、KCP1 风格消息式 ARQ（`kcp.js`）、Node-only 3 副本 Raft 账本复制 + PostgreSQL/文件持久化实现（`raft.js`/`raft-ledger.js`/`postgres.js`/`raft-postgres.js`，含快照/日志压缩与 `InstallSnapshot`，已通过 `raft-http.js`、`raft-file.js`、`ledger-http.js` 代理/客户端重定向、`raft-backup.js` 与 `chain-ledger-server.mjs`/`chain-ledger-backup.mjs` 接入默认 Raft 部署与备份 CLI，见 §14.4）与 `deploy-site/chain/` 浏览器安全静态产物，以及无头 Chrome Web 运行时 1000 局确定性门禁。

---

## 1. 设计目标与不变量

| # | 不变量 | 落地点 |
| --- | --- | --- |
| I1 | 输入唯一权威：玩家只发送签名输入，状态由输入推导 | `core.js` 仅消费 `playerPayloads[2]`；`simulation.js` 构造并签名 `TX_COMMIT/TX_REVEAL`；`consensus.js` 不信任玩家给出的状态 |
| I2 | 字节级确定性：同一输入集合在任意平台产出同一 `state_root` | 纯 BigInt Q32.32 定点、ChaCha20、canonical JSON、稳定排序；`scripts/chain-determinism.mjs` 1000 局门禁 |
| I3 | 单向感知：看到对方本帧输入前必须已承诺 | `CommitWindow` → `RevealWindow` 两阶段；`MinerNode` 仅在揭示窗口接受 `TX_REVEAL` 并校验 `Blake3` 承诺；回合制可配置省略 |
| I4 | 单高度单区块：每个 epoch 仅确认一个区块 | `MinerNode` 每 epoch 仅在 `approve >= QUORUM` 时 `_confirmPendingBlock()` 一次；失败只 `view+1` 重试，不产生分叉链 |
| I5 | 先确认后入账：无合法 EndBlock 奖励不生效 | 奖励仅存在矿工内存 `rewards[]`；`LedgerService.settleSession` 校验 EndBlock 签名、fee、escrow、奖励根、区块头链连续性后才入账 |
| I6 | 矿工不可见未公开手牌 | 初始状态只保存 `hands[pid]` 哈希槽位与 `deckLeaves` 哈希；`DRAW/PLAY` 必须提交 `(card_id, nonce, Merkle proof)` 由矿工校验，公开前不知道牌面 |

## 2. 术语

`frame`（逻辑帧，`DuelCore` 状态推进最小单位）、`epoch`（共识高度，打包 K 个连续 frame，`epoch == chain 高度`）、`view`（同 epoch 提案重试序号 0..`maxView`）、`commit`（`TX_COMMIT` 中的 32B 输入承诺）、`reveal`（`TX_REVEAL` 揭示输入与 nonce）、`EndBlock`（对局结算元区块，不执行游戏逻辑，仅触发账本结算）。

## 3. 系统架构

### 3.1 角色与权力切分

| 角色 | 权限 | 实现 |
| --- | --- | --- |
| 玩家 P0/P1 | 只有签名输入权，无出块/投票权；校验主链 | `simulation.js` 的 `players`（`makeCommit/makeReveal`）、`client.js` 的 `ChainClient` |
| 矿工 R0–R3（N=4, f=1, QUORUM=3） | 轮流出块 + 全员验证投票；每 epoch 一个 proposer | `consensus.js` 的 `MinerNode`（FSM）、`simulation.js` 的 `miners` |
| 信令/STUN/TURN | 只做端点交换与打洞兜底，不存状态、不参与裁决 | 既有 `src/server/` / `src/stun/` / 浏览器 WebRTC 通路；链侧参考实现使用 `SimNetwork`（见 §12） |
| 账本服务（银行） | 唯一记账写者；签发 16B `session_id`、托管押金/奖励池、验 EndBlock ≥3 签名后入账；不跑游戏逻辑、不参与出块/裁决 | `ledger.js`（`LedgerService`，事件溯源 WAL）+ `ledger-http.js`（零依赖 HTTP 前端） |

权力切分性质：账本没有矿工签名造不出有效 EndBlock，无法伪造奖励；矿工没有账本签发的 session/托管预算无法凭空造币。可接受失败模式：账本可拒付/审查，但无法篡改数额。

### 3.2 模块映射

| v2.0 分层 | 本仓库文件 | 说明 |
| --- | --- | --- |
| `core-deterministic/` | `src/chain/{fixed,rng,state,core,planner,determinism}.js` | 决斗内核：定点、ChaCha20、手牌哈希承诺/分片状态根、K 帧执行；纯 JS 规划器与 1000 局确定性 harness（Node 与浏览器同源） |
| `consensus/` | `src/chain/consensus.js`、`src/chain/finality-outbox.js`、`src/chain/simulation.js` | 矿工 FSM、投票/轮换/冻结审计、EndBlock、心跳/SYNC 分页与有界重试、Done 后 finality 主动推送/有界重试/持久化 outbox 与 Done 心跳确认、创世组装、玩家 tx 构造、窗口内矿工环 gossip 补齐、模拟网络 |
| `net/` | `src/chain/{bytes,blake3,keys,keys-pure,protocol,transport,miner-runtime,player-envelope,duel-match,room-chain}.js` + `simulation.js` 的 `SimNetwork` + `public/js/net/mesh.js` | canonical 编解码、哈希、Ed25519（Node `keys.js` + 浏览器同步纯 JS `keys-pure.js`）、定长消息、进程内可靠性模拟网络；`MeshChainTransport` 把链二进制消息封装为 JSON 十六进制分片走现有 `PartyMesh`（DataChannel/relay）并负责重组、资源限额、重连清理及可选的 envelope 级 ACK/有界重传/重复抑制；`MinerRuntime` 装配 `MinerNode` + `MeshChainTransport`，默认注入纯 JS 签名/验签，在 `peer-up` 自动触发 `requestSync`/`retryFinality`，支持启动前 `peer-up` 排队补发、可选内置 ticker 与 `onTick` 回调；`PartyMesh.subscribe()` 支持额外监听且隔离监听异常，并内置可配置的 30s ICE 路径重探测（relay 回退重发直连 offer、TURN 中继候选原地 `restartIce` 不丢 DataChannel）；`player-envelope.js` 定义独立于 `__chainMsg` 的应用层 `__chainTx` JSON 信封（v1，hex，最大 65640B）；`duel-match.js` 提供 `DuelPlayer`（按 `nextEpoch` 生成 payload/commit/reveal、校验区块并用纯 JS 验签 EndBlock 合并结果；可注入 `partyInputFeed`，默认启发式仍为 `planEpochPayloads`，有 feed 时走安全独立帧规划 `planEpochPayloadsWithPartyInputs`）、`DuelMatchBridge`（在 CommitWindow/RevealWindow 按阶段发送并有限重试、同步节点链、结束时生成结算载荷，`stats()` 暴露 `partyInputFrames/FallbackFrames/Consumed/BySource/ByOp`）与 `buildSettlementPayload/decodeSettlementPayload`；`party-input.js` 归一化页面真实回合 `roll/useItem/shopBuy` 与渲染 `mgInput` 为有界 `PartyInputFeed` FIFO；`RoomChainSession`（`room-chain.js`）按房间 peer 列表生成确定性 dev 创世并把 `MinerRuntime`/`DuelMatchBridge` 绑定到真实 `PartyMesh` 生命周期（页面 `?chain=1` 懒加载，`?chain=1&duel=1` 自动对局） |
| `ledger/` | `src/chain/{ledger,room-ledger,ledger-http,ledger-backup,miner-select,audit}.js` | 账户/质押/罚没/托管/结算/WAL/HTTP、Node-only 的 `room-ledger.js` 房间会话账本激活/结算适配（`activateRoomLedgerSession`/`settleRoomLedgerSession`，按房间 descriptor 的 sessionId/手续费/矿工/创世绑定并把结算载荷交给 `LedgerService`）、WAL 自包含备份校验恢复、混合提名矿工选择、跨矿工违规聚合与账本上报 |
| `ledger-ha/`（Node-only，默认部署） | `src/chain/{raft,raft-ledger,raft-postgres,postgres,raft-http,raft-file,raft-backup,ledger-http-client,ledger-http}.js` | 静态 3 副本 `RaftNode` 选举/日志复制/持久化先于响应/冲突截断/多数派提交/read-index 线性一致读屏障/快照与日志压缩（`takeSnapshot` + `InstallSnapshot`）；`RaftLedgerReplica` 把 `LedgerService` 写方法编码为确定性日志命令复制并 apply，可选 `forwardToLeader` 钩子转发 follower 写，`linearizableRead/linearizableGet*` 经 read-index+apply 读，`snapshot()` 导出账本事件快照并用 `LedgerService.fromEvents` 恢复；`PostgresClient` 零依赖最小 PostgreSQL v3 wire 客户端（trust/cleartext/md5/SCRAM-SHA-256/可选 TLS/Simple Query）；`PostgresRaftStorage` 三张表持久化 meta/log/snapshot；`FileRaftStorage` 原子 JSON 文件持久化（本地默认）；`RaftHttpTransport` 跨节点 HTTP `POST /raft/message` RPC（可选共享 token）；`createLedgerHttpServer` 异步兼容 `RaftLedgerReplica`，支持 `linearizableReads`、follower→leader HTTP 代理（有界 hop/循环保护）、双方 421/leader URL 提示与 `/raft/snapshot`、`/raft/backup` 管理路由；`LedgerHttpClient` 客户端 421/307/308 自动重定向（有界/防环）；`raft-backup.js` 带 Ed25519 签名的 Raft 快照备份清单导出/校验/尾日志重放/恢复 WAL；`chain-ledger-server.mjs` 默认 `raft` 模式并支持周期快照，`chain-ledger-backup.mjs` 支持 `raft-backup/verify/restore`。详见 §14.4 |
| `client/` | `src/chain/client.js`（以及 `duel-match.js` 中可嵌入页面的 `DuelPlayer`/`DuelMatchBridge`） | 玩家端主链校验、重放、回滚、预测渲染、连续 5 次不一致审计；自动对局玩家在浏览器安全模块内完成签名输入与 Block/EndBlock 校验 |
| `tools/replay/` | `src/chain/replay.js`、`scripts/chain-replay.mjs` | 便携回放 JSON、离线验证、分叉复现与分片定位 |
| 辅助脚本 | `scripts/chain-{demo,determinism,ledger-server,ledger-backup}.mjs`、`scripts/chain-browser-determinism.mjs`、`scripts/e2e-chain-duel.mjs`、`scripts/build-site.mjs` | 端到端演示、Node 确定性门禁、无头 Chrome Web 运行时门禁、4 浏览器无头完整页面自动对局 E2E（真实 server + Node 账本结算/幂等）、账本 HTTP 服务（默认 Raft，环境变量 `P2P_LEDGER_MODE=wal` 可退回单实例 WAL）、WAL 与 Raft 快照备份/校验/恢复（`raft-backup`/`verify`/`restore` 自动识别格式）；静态构建把浏览器安全链模块（19 个文件，显式 allowlist，含 `room-chain.js/player-envelope.js/duel-match.js`，排除 `keys.js/simulation.js/ledger*.js/room-ledger.js/replay.js/raft*.js/postgres.js` 等 Node 模块）复制到 `deploy-site/chain/`，并把 `/chain/` 导入改写为相对路径；信令服务同样只按共享 allowlist 提供 `/chain/` |

## 4. 密码学与编码规范

| 项 | 规范 | 实现 |
| --- | --- | --- |
| 签名 | Ed25519，64 B | Node `node:crypto`（`keys.js`，RFC 8032 向量测试通过）；浏览器同步纯 JS 实现（`keys-pure.js`：纯 JS SHA-512 + BigInt 扩展 Edwards 坐标，同形 API `keyPairFromSeed/signBytes/verifyBytes/makeSigner/generateKeyPair`，RFC 8032 向量与 Node 逐字节交叉签名/验签测试通过，含多块消息）。BigInt 运算非恒定时间，仅用于确定性参考/游戏客户端，不用于侧信道加固的密钥托管 |
| 哈希 | Blake3，32 B | 纯 JS 多 chunk 树 BLAKE3（`blake3.js`，官方向量通过） |
| `session_id` | 16 B，由账本签发 | `LedgerService.requestSession` 用 `crypto.randomBytes(16)` |
| 字节序 | 小端 | `ByteWriter/ByteReader`（`bytes.js`） |
| 变长字段 | 前置 u16/u32 长度 | `w.str`（u16 长度）、payload（u16/bincode 规则见消息布局） |
| 编码 | canonical，禁止依赖 map/set 迭代顺序 | 手写定长编码；`canonicalJson` 对键排序；多实体按 `entity_id/playerId/minerId` 排序 |
| 签名覆盖 | 消息类型 + `session_id` + `epoch` + 全部载荷，不含签名字段 | 每种消息的 preimage 长度固定并单测锁定（BlockHeader 前 150 B、Vote 前 56 B、TX_COMMIT 前 55 B、TX_REVEAL 前 41+N B、Heartbeat 前 57 B、EndBlock 前 95 B） |

所有 hex 参数接受 `Uint8Array` 或小写/大写 hex 字符串；协议比较一律 `bytesEqual`（常量时间无关，但避免引用相等陷阱）。

## 5. 协议消息与字节布局

消息类型码（`protocol.js` `MSG`）：`0x01 GENESIS`（含矿工签名 `SIG`）、`0x02 TX_COMMIT`、`0x03 TX_REVEAL`、`0x04 BLOCK_HEADER`、`0x05 VOTE`、`0x06 SYNC_REQ/SYNC_RESP`、`0x07 END_BLOCK`、`0x08 HEARTBEAT`。

| 消息 | 长度 | 布局要点 | 签名 preimage |
| --- | --- | --- | --- |
| `BlockHeader` | 214 B | `version(1)=1 + session_id(16) + epoch(4) + prev_state_root(32) + commit_root(32) + reveal_root(32) + new_state_root(32) + proposer_id(1) + sig(64)`；**无 type 字节** | `bytes[0..150)`；`header_hash = Blake3(214B)` |
| `Vote` | 120 B | `version1 + type1(0x05) + session16 + epoch4 + header_hash32 + voter_id1 + vote_type1 + sig64` | `bytes[0..56)` |
| `TX_COMMIT` | 119 B | `version1 + type1(0x02) + session16 + epoch4 + player_id1 + commit32 + sig64`；`commit = Blake3(session‖epoch‖player‖payload‖nonce)` | `bytes[0..55)` |
| `TX_REVEAL` | 105+N B | `version1 + type1(0x03) + session16 + epoch4 + player_id1 + payload_len2 + payload N + nonce16 + sig64` | `bytes[0..41+N)` |
| `EndBlock` | 96+n×65 B | `version1 + type1(0x07) + session16 + last_epoch4 + last_block_hash32 + rewards_root32 + total_fee8 + result1 + miner_sig_count1 + n×(miner_id1 + sig64)` | 前 95 B（不含 sig_count 与签名字段，支持部分签名合并） |
| `Heartbeat` | 121 B | `version1 + type1(0x08) + session16 + epoch4 + view1 + phase1 + minerId1 + tipHash32 + sig64` | 前 57 B（`version..tipHash`） |
| `SYNC_REQ/RESP` | 变长 | `version1 + type1(0x06) + subtype1(REQ=0/RESP=1) + session16 + epoch4 + payload_len u32 + payload`；payload 为 UTF-8 JSON：REQ `{fromEpoch, maxBlocks?}`、RESP canonicalJson `{blocks:[{epoch,view,header(hex),payloads(hex[]),commits(hex[])}], endBlock?(hex), more?, nextEpoch?}`。`maxBlocks` 1..256（`MAX_SYNC_PAGE_BLOCKS`），响应方按自身 `syncPageSize`（默认 16）再钳制；`more=true` 表示非末页且 `nextEpoch = epoch + blocks.length`、禁止携带 `endBlock`；`more=false`/旧格式为末页，`endBlock` 仅在末页附带（Done 节点返回 `endBlockFinal`，结算阶段返回当前部分合并块）；`MAX_SYNC_PAYLOAD_BYTES=256KB`，decode 超限直接拒绝 | 无独立签名；每个块在接收方逐块验签/验根/重放（header、payload、commits 与原块校验一致）；分页元数据在应用区块前校验（`more/nextEpoch/endBlock/blocks 上限/页起始 epoch`），失败计 `dropped.invalid` 与 `syncFailures`；`endBlock` 走 `_onEndBlock` 验签/字段/确认 tip 校验；旧版无 `more/nextEpoch` 的整包响应仍兼容 |

`vote_type`: 0=`APPROVE`，1=`REJECT`。`EndBlock.result`: 0=正常，1=审计冻结，2=平局。`FeeRecord` 未单列为消息类型，但作为创世块内嵌 109 B 结构：`pubkey32 + kind1(0=CREATE,1=JOIN) + amount u64 + nonce u32 + sig64`，签名域为 `"pummel-chain.session-fee.v1" ‖ session16 ‖ player_id1 ‖ kind1 ‖ amount u64 ‖ nonce u32`。

`sniffMessage(bytes)` 按长度/版本/type 识别；`BlockHeader` 通过“长度 214 且首字节 version=1”识别，避免用 `buf[1]` 误判（`session_id` 首字节可为任意值，包括 `0x04`）。

Done finality 推送不新增消息类型：复用定向 `END_BLOCK` 单播缓存最终块（≥3 签），并以已签名 `HEARTBEAT{phase: Done, tipHash}` 或来源矿工的同结果 ≥3 签 `END_BLOCK` 作为交付确认；旧节点可忽略多余心跳/最终块重复，不改变现有消息布局与确定性。`MinerRuntime` 与 `keys-pure.js` 同样不新增消息类型：`peer-up` 自动动作只是调用既有 `requestSync`（发送 `SYNC_REQ`）与 `retryFinality`（重发 `END_BLOCK` 并等待 Done 心跳确认）。`MeshChainTransport` 的可选可靠模式仅在 `__chainMsg` JSON 信封上增加 `a:1` 标志与 `{v:1, t:'ack', id}` ACK 控制信封；玩家交易在应用层另用独立的 `__chainTx` 信封 `{__chainTx:{v:1,d:<hex>}}`（`player-envelope.js`，`d` 为小写偶数长度 hex，解码结果 105..65640B，畸形返回 `null`；与 `__chainMsg` 分片信封互不替代、无独立 ACK）。不改变链协议的定长二进制布局、签名域或 1000 局确定性；旧节点会忽略未知的 `a` 字段且不会请求/发送 ACK。

## 6. 创世块与开局

创世块字段（`protocol.js` `encodeGenesis/decodeGenesis`）：`version`、`session_id`（账本签发）、`rules_hash`、`players[2]`（公钥 + 各自 109 B `SessionFeeRecord` 及签名）、`miners[4]`（id + 公钥 + 出块顺序由 id 0..3 固定）、`initial_state_root`、`seed`（ChaCha20 密钥种子）、`params`（K、Wc、Wr、MAX_VIEW、rewardPerEpoch、propose/vote/heartbeat 超时、commitReveal/turnBased 等）、`escrow_ref`、`initial_state`（canonical JSON 字节，仅含哈希槽位与公开状态）、`miner_sigs`（≥3 矿工对创世 preimage 的 Ed25519 签名）。

开局流程：
1. 房主（P0）在账本 `requestSession({hostPubkey, rulesHash, rewardBudget, feeCreate, feeJoin, escrowRef, sessionId?})` 申请 `session_id`（未传 `sessionId` 时账本用 `crypto.randomBytes(16)` 生成；传入时为 16B 或 32 hex，非法抛 `BAD_SESSION_ID`，已存在抛 `SESSION_EXISTS`）；账本只生成 pending 记录并校验 host 余额 ≥ `rewardBudget + feeCreate`，**不扣款**。房间链适配由 `room-ledger.js` 的 `activateRoomLedgerSession` 用 descriptor 的确定性 `sessionIdHex` 调 `requestSession` 再 `activateSession`，使浏览器 dev 创世与账本会话 id 一致。
2. 双方基于 `session_id` 构造并签名 `SessionFeeRecord`（`createSimulation` 自动生成），P0 kind=0/amount=`feeCreate`，P1 kind=1/amount=`feeJoin`。
3. 账本 `activateSession(sessionId, {players, miners, params, genesisHash, initialStateRoot})` 验签、kind/amount/余额，原子扣 host `rewardBudget+feeCreate`、扣 P1 `feeJoin`，锁定 escrow（`escrowRemaining=rewardBudget`）、记 `feesCollected=feeCreate+feeJoin`，session → active。
4. 矿工（≥3）验签创世并签名 → 创世生效（epoch=0, view=0）。`K`、`Wc/Wr` 初始值、`MAX_VIEW`、奖励额在创世固定，局中不可更改（仅运行时窗口可按 EWMA 自适应，见 §17）。
5. 对局期间 4 个 `MinerNode` 由 `simulation.createSimulation` 组装；`genesisHash = Blake3(genesis.preimage)` 作为链的创世 tip 哈希，供账本空头链审计结算与 EndBlock 连续性校验使用。

## 7. 对局时序

每个 epoch E 的循环：

```
A 承诺窗口 Wc：P0/P1 广播 TX_COMMIT(E) 给全部矿工 + 对手
   commit = Blake3(session ‖ E ‖ player ‖ payloads[K] ‖ nonce)
   矿工收到并接受有效 commit 后沿确定性矿工环 (0→1→2→3→0) 转发给下一矿工补齐
   （去重后每矿工每 tx 仅转发一次；测试覆盖 3/4 直连丢包由环内补齐）
B 揭示窗口 Wr：P0/P1 广播 TX_REVEAL(E)，矿工校验承诺一致
   有效 reveal 同样沿矿工环转发补齐；超时未揭示 → 空输入入块并记违规一次（每玩家每 epoch 只记一次）
C 出块：proposer = (E + view) mod 4
   执行 K 帧（DuelCore）→ new_state_root；构造 commit_root/reveal_root 并签名 BlockHeader 广播
D 验证投票：其余 3 矿工独立执行同一批 Tx，比对 new_state_root
   一致 APPROVE，不一致 REJECT
E 判定：APPROVE ≥ 3 → 确认，奖励记内存 RewardRecord，E+=1，view=0
   APPROVE < 3 或 2:2 僵局/超时 → view+=1，回 C（E 不变）；view > MAX_VIEW(2) → FrozenAudit
触发胜负 → 矿工生成并合并 EndBlock 签名，≥3 签名 → 账本入账 → 归档
```

延迟与 K 公式：\(T_{epoch} = W_c + W_r + 2 \cdot RTT_{P95} + T_{exec} + M\)，\(K = \lceil f_{logic} \cdot T_{epoch} \rceil\)；窗口 \(W = \mathrm{clamp}(1.5 \times \mathrm{EWMA}(\max\ one\_way), 20, 150)\ \mathrm{ms}\)。`params.js` 提供 `adaptiveWindowMs`、`estimateEpochMs`、`computeK`、四场景 `SCENARIO_PRESETS`、`recommendParams`、`validateChainParams` 与 `EpochTuner`。

| 场景 | RTT P95 | Wc/Wr | T_epoch | 目标帧率 | K | 实际帧率 |
| --- | --- | --- | --- | --- | --- | --- |
| 全直连近距 | 60ms | 40 | ≈230ms | 20Hz | 5 | 21.7Hz |
| 跨城直连 | 90ms | 55 | ≈320ms | 15Hz | 5 | 15.6Hz |
| 含 TURN | 200ms | 110 | ≈655ms | 10Hz | 7 | 10.7Hz |
| 跨洲 | 150ms | 85 | ≈500ms | 15Hz | 8 | 16.0Hz |

硬规则：① 局中 `K` 不可改，RTT 恶化只能降级（暂停重协商或降低逻辑帧率）；② 不做承诺流水线预取（E+1 承诺若在 E 投票阶段发出会破坏回合制 I3）。回合制特例：`turnBased=true` 且 `commitReveal=false` 时省略 commit-reveal（`MinerNode` 在 CommitWindow 直接接收 `TX_REVEAL` 并忽略/丢弃 `TX_COMMIT`，省去约 `Wc+Wr+RTT`），`recommendParams` 给出对应更短 `epochMs` 与更小 K；`validateChainParams` 强制 turnBased 必须 `commitReveal=false`。

## 8. 共识状态机（矿工视角）

`consensus.js` 的 `PHASE` 枚举与文档一致：`Init, Genesis, CommitWindow, RevealWindow, Propose, AwaitHeader, VoteCollect, FrozenAudit, EndSettlement, Done`（内部带数值编号）。`MinerNode` 状态含 `phase, epoch, view, commits[2], reveals[2], pendingHeader, votes[4], chain`，另有 `rewards`（内存 RewardRecord）、`violations[]`、`playerStreaks/lastViolationEpoch`、`divergences[]`、`dropped` 统计（`{duplicates, invalid, stale, late}`）、`finalityResends`、`coreState`、`tipStateRoot`、`lastSeen`。

| 事件 | 动作 |
| --- | --- |
| `start(now)` | 初始化 `commitReveal` / `view=0` 与窗口内状态；`startBarrier=false`（默认，保持旧测试/确定性时钟）直接进入 `CommitWindow(epoch=0)`；`startBarrier=true` 进入 `Genesis` 并立即广播签名心跳，初始化 `genesisSeen={self}`、`genesisDeadline=now+barrierTimeoutMs`、`genesisReleaseAt=null` |
| Genesis barrier | `MinerNode` 新选项 `startBarrier`（默认 `false`）、`barrierSettleMs=120`、`barrierHeartbeatMs=50`、`barrierTimeoutMs=1500`（带类型/范围校验；`RoomChainSession` 默认开启，可由 `runtimeOptions.nodeOptions` 覆盖）。Genesis 阶段 `tick()` 每 `barrierHeartbeatMs` 广播签名 `HEARTBEAT`，收到有效心跳（不要求对方 phase=Genesis）把 `minerId` 加入 `genesisSeen`；全员到齐或到达 `genesisDeadline` 时设置 `genesisReleaseAt=now+settle`（全员到齐或 `genesisSeen>=quorum` 时 `settle=barrierSettleMs`，孤立节点超时无 quorum 时 `settle=0`），到期 `_beginEpoch()` 统一进入 CommitWindow 并重放 Genesis 期间缓存的早期 commit。防止多个浏览器页面动态加载/信令轮询差异造成的首窗时钟漂移 |
| 相位错位缓冲 | `_resetEpochState()` 维护有界缓冲：Genesis 阶段有效 `TX_COMMIT` 完整校验签名/epoch/player 后缓存 `earlyCommits`，进入 CommitWindow 立即重放；Genesis 或 CommitWindow 阶段有效 `TX_REVEAL` 验签后缓存 `earlyReveals`，`_closeCommitWindow()` 设置 RevealWindow/commitRoot 后重放（缺失方仍补空）；RevealWindow 收到版本/session/epoch/proposer/签名均正确的 `BLOCK_HEADER` 缓存 `earlyHeaderBytes`，非 proposer 进入 `AwaitHeader` 后立即消费，`_rotateView` 清空；RevealWindow/AwaitHeader 收到有效 `VOTE` 按 voter 缓存 `earlyVotes`，收到 header 进入 `VoteCollect` 并完成本机投票后重放（headerHash 不匹配按 `stale` 计而非 `invalid`），`_rotateView` 清空。仅容忍相邻相位/启动窗口的早到消息，不替代 `MeshChainTransport` 可靠重传，也不改变验签、epoch/view 校验与多数派确认规则 |
| CommitWindow 超时 | 缺失方补空承诺（`EMPTY_NONCE` + 空 payload 承诺），进入 `RevealWindow`；turn-based 模式直接由直收 reveal 计算 `commitRoot/revealRoot` 进提案 |
| RevealWindow 超时 | 缺失揭示补空输入，校验已揭示承诺；不一致记违规并丢弃为无效输入；得到有效 Tx 集合进入 `Propose/AwaitHeader` |
| 到 Propose 且本机为 proposer | 用 `defaultEngine.execute`（即 `executeDuelEpoch`）执行 K 帧，构造并签名 BlockHeader，广播，自投 APPROVE，进入 `VoteCollect` |
| 到 AwaitHeader（非 proposer） | 等待头部；超时 `view+1` |
| 收到 Header 且非 proposer | 校验 version/session/epoch/proposer/签名/prev_root/commit_root/reveal_root，独立执行同一批 Tx 比对 `new_state_root`：一致 APPROVE，不一致 REJECT 并写 `divergences`（签名/根/prev 问题归类 `cheat`，执行/状态根差异归类 `determinism_bug` 或 `network`，由 `classifyDivergence` 区分） |
| VoteCollect 内 APPROVE ≥ 3 | `_confirmPendingBlock()`：入链、更新 `tipStateRoot/coreState`、记录 proposer 的 `RewardRecord`、`epoch+1, view=0`；若执行 `finished` 则进入 `EndSettlement` 并启动 EndBlock 签名收集 |
| VoteCollect 出现 2:2（4 票且 approve<3）或超时 | 立即/超时 `_rotateView(reason)`：`view+1` 重试同 epoch；`view > maxView` → `FrozenAudit`，构造 `EndBlock(result=1)` 并使用本机签名广播，合并 ≥3 签名后 `Done` |
| `_onEndBlock` | 结算阶段合并部分签名；非结算阶段只接受已有 ≥3 签名且 `last_epoch/last_block_hash` 匹配本地已确认 tip 的 EndBlock（不匹配按 `stale` 丢弃，禁止无链跳 Done）；≥3 后 `Done`，写入 `endBlockFinal/endBlockFinalDecoded`。`Done` 后收到同字段但有效签名不足 3 的部分 EndBlock 时向来源矿工单播重发缓存 `endBlockFinal`（`finalityResends` 计数）；同字段达标块计 `duplicates`，若 `finalityPush` 开启且来源为已知矿工，则将其视为对端已持有最终结果的确认（`finalityAcksReceived`）并定向回发签名 `HEARTBEAT(Done, tipHash)`（`finalityAcksSent`）；字段冲突的合法签名块写 `conflicting_endblock_after_done` 分歧并计 `invalid` |
| `_onSyncReq/_onSyncResp` | 响应方从 `fromEpoch` 起按页切片（默认 `syncPageSize=16`，请求 `maxBlocks` 只能进一步缩小，不能放大；单页最多 256 块），`more=true` 时返回 `nextEpoch` 且仅在末页附带 `endBlock`；`MinerNode.requestSync(peerId, { maxBlocks, fromEpoch })` 启动单飞分页同步，收页后按 `nextEpoch` 自动续拉下一页，`makeSyncReq()` 兼容手动一次请求并默认带 `maxBlocks`。接收方在应用区块前校验分页元数据、块数与 `more/nextEpoch/endBlock` 组合，再逐块验签/验根/执行；遇到结束块启动结算并消费末页 `endBlock`，使断线矿工经 Done/在线矿工的分页 `SYNC_RESP` 追平至 `Done`。同步等待期间 `tick` 只处理重试/自动续页（暂停窗口超时与心跳动作），失败或完成后 `_afterSyncSettled` 从链尖继续；`syncRetryMs`（默认 100ms）与 `syncMaxRetries`（默认 3）限制每页重试，`syncMaxPages`（默认 256）限制最多页数；耗尽或坏响应计 `syncFailures` 并可在后续 `requestSync` 重新开始；`stats()/syncState()` 暴露 `syncRequests/syncResponses/syncRetries/syncFailures/syncActive/syncAwaiting/syncPages`；旧版整包响应仍被接受；篡改块/不匹配 tip 的最终块被拒绝不污染状态 |
| Done 后 finality 主动推送 | 进入 `Done` 时 `_startFinalityOutbox()` 为其余 3 矿工创建 `FinalityOutbox`（`finalityPush` 默认 `true`；`finalityRetryMs` 默认 120ms、`finalityMaxAttempts` 默认 4），立即逐 peer 定向单播最终 `EndBlock`。每 peer 按 `retryMs` 有界重试，耗尽置 `exhausted`；收到该 peer 已验签且 `phase=Done/tipHash` 匹配的 `HEARTBEAT`，或收到该 peer 同结果 ≥3 签 `EndBlock` 即标记送达。`finalityStorage`（同步 `getItem/setItem` 适配器；默认 miner 级 key `pummel.finality.v1:<sessionHex>:miner-<id>`）持久化 JSON 快照，节点重建进入 `Done` 时恢复各 peer 的 attempts/delivered/exhausted/nextAttemptAt；`retryFinality(peerId?)` 供链路恢复后重置未送达 peer 并立即尝试一轮；`finalityState()`/`stats()` 暴露 delivered/pending/exhausted/attempts/retries/pushes/acks；`tick(now)` 在 `finished` 后只推进 outbox，不执行窗口逻辑 |
| Done 后控制面 | `handleMessage` 在 `finished` 后不再全量早退：仍响应 `SYNC_REQ`（按页返回链+末页 `endBlockFinal`）、处理 `END_BLOCK`（单播回发/重复确认/冲突分歧）与 `HEARTBEAT`（更新 `lastSeen` 并处理 Done finality 确认）；迟到的 `BLOCK_HEADER`/`TX_COMMIT`/`TX_REVEAL`/`VOTE`/`SYNC_RESP` 只累计 `dropped.late`，不改变链、状态根、奖励或阶段；节点进入 `Done` 时关闭未完成的同步会话 |
| `MinerRuntime`（浏览器装配） | `miner-runtime.js` 构造 `{id, genesis, keyPair|sign, verify=pureVerifyBytes, mesh, peerIds, localPeerId, clock=()=>Date.now(), nodeOptions, transportOptions, onEvent, syncOnPeerUp=true, retryFinalityOnPeerUp=true, autoTick=false, tickIntervalMs=50, replayPeerUpOnStart=true}`：创建 `MinerNode` 与 `MeshChainTransport`，将节点 `send` 接到 `transport.send`（始终安全 resolve 为 boolean，并累计 `sendCalls/sendFailures`），将 `onMessage` 交回 `node.handleMessage`；`peerIds`/`localPeerId` 映射语义同适配层。`start(now?)`（重复调用返回 `false`）：启动节点、按 `replayPeerUpOnStart` 回放启动前排队的 `peer-up`（Set 去重，`peer-down` 删除，回放时调用 `requestSync` 并发出 `peer-up-replay` 事件）、若 `autoTick` 则启动 `setInterval` 定时器（Node 下调用 `unref()`）；`tick(now?)`（校验有限非负时间，先 `transport.prune(now)` 处理可靠重传/超时与重传清理，再 `node.tick(now)`）、`send/receive/flush/peerIdFor/close`；`close()` 清理定时器与排队项、解绑 mesh、后续 `send` 返回 `false` 计数、`tick` 忽略、`start` 抛错。传输 `peer-up` 时：未启动节点记 `runtimeAction='not-started'`，默认排入待回放队列（仅当 `syncOnPeerUp && replayPeerUpOnStart`）；已完成节点若 `retryFinalityOnPeerUp` 则对来源 peer 调 `retryFinality(peerId, node.now)` 并计 `finalityRetries`；未完成且 `syncOnPeerUp` 时若当前 `sync.active && sync.awaiting` 则跳过并计 `resyncSkipped`，否则调用 `requestSync(peerId)` 并计 `resyncRequests`。转发给 `onEvent(type, payload)` 的 `peer-up` 负载附带 `runtimeAction`（`finality-retry/finality-idle/sync-requested/sync-busy/sync-skipped/not-started/...`）与 `finalityRetried`，回调异常隔离并计 `eventErrors`。定时器回调调用 `tick()`，异常被隔离并计 `timerErrors`；`stats()` 返回 `{id,started,closed,autoTick,tickIntervalMs,timerActive,timerTicks,timerErrors,sendCalls,sendFailures,peerUps,peerDowns,pendingPeerUps,peerUpReplays,resyncRequests,resyncSkipped,finalityRetries,eventErrors,node:{...node.stats(),started,finished},finality,sync,transport}`。仍不自建 WebRTC 链路或页面 UI；`autoTick` 默认关闭以保持确定性测试的虚拟时钟控制，传输可靠模式通过 `transportOptions.reliable` 透传且由 `tick()` 内的 `transport.prune()` 驱动 |
| 玩家 Tx 接收 | CommitWindow 仅接受 session/epoch 匹配且签名有效的新 `TX_COMMIT`；RevealWindow 仅接受匹配承诺的新 `TX_REVEAL`；turn-based 模式在 CommitWindow 直接接收 `TX_REVEAL`。重复/过期/非法 tx 只计数丢弃；早到的合法 commit/reveal 分别进入上述 `earlyCommits/earlyReveals` 缓冲并在对应窗口开启后重放，计入窗口闭合时重放而非丢失。首个被接受的 tx 调用 `_relayPlayerTx` 沿矿工环转发给下一矿工（`gossipRelayed` 统计），并在同一窗口内按有界计划重传（`gossipRetransmits` 统计，最多 3 次、窗口关闭即清空），补齐玩家直连与矿工间链路的偶发丢包 |
| 心跳 `0x08` | 周期性广播（间隔 `max(20, heartbeatTimeoutMs / 3)`）；`isPeerOffline(minerId, now)` 基于 `lastSeen` 与 `heartbeatTimeoutMs` 判定；Done 后仅定向回复 finality 确认心跳，不再周期广播 |
| `observeOnly` | 阶段 2 只存证模式：节点照常参与窗口/接收块并本地执行，但不投票、不确认 |

违规计量：每玩家每 epoch 每类只记一次；`invalid_input` / `malformed_payload` / `missing_reveal` / `invalid_reveal` 进入 `violations` 和 `playerStreaks`；同一玩家连续 5 个 epoch 违规时（`playerStreaks === 5`）记录一次 `faults.player_audit_triggered`。构造 `MinerNode` 可传 `onViolation(rec)` / `onPlayerAudit(fault)` 回调（回调异常被隔离，不影响共识）。`audit.js` 的 `collectPlayerViolations/collectPlayerAudits` 聚合全部矿工观测，`reportViolationsToLedger(ledger, sessionId, nodes)` 幂等写入账本违规标记并在 5 连时追加 `audit_required` 标记（只标记、不扣代币）；`chain-demo` 在结算前自动上报（正常对局为 0 条）。

## 9. 区块与状态根

分片 Merkle：`state_root = Blake3(0x01 ‖ r_units ‖ r_entities ‖ r_hand ‖ r_map ‖ r_turn ‖ r_rng)`（`state.js` / `core.js` `duelShardRoots`）。六个分片覆盖：`units`（hp/shield/power 定点字符串）、`entities`（手牌数/deckRemaining）、`hand`（手牌哈希槽位 3×2）、`map`（deckRoot/drawCursor/deckLeaves）、`turn`（turn/finished/winner/resultCode）、`rng`（seedHash/rngCounter/frameCount）。`diffShards` / `compareStateShards` 可在分叉时定位具体子系统，用于区分确定性 bug 与作弊/不同输入。

手牌哈希承诺（v1，按 §9.2）：
- 开局：16 张牌叶哈希 `cardLeafHash(card_id, nonce)` 构成 Merkle 树，`deck_root` 与 `deckLeaves` 写入初始状态；双方初始手牌以 3 个哈希槽位保存，不存明文牌面（I6）。
- 状态根 `hand` 分片只包含 `hands[pid][0..2]` 的哈希槽位；`entities` 分片包含手牌数与牌堆剩余。
- 抽牌/打牌：输入 payload 携带 `(slot/index, card_id, nonce, merkle_path)`；`applyDuelFrame` 校验该牌存在于 `deckLeaves`、Merkle 路径正确、未重复使用、顺序/手牌上限合法；矿工可完整执行状态机并复算 `state_root`，但牌公开前不知道牌面。
- 方案取舍（文档 §9 表）：全量 ZK（0.3–3s/证明，与 200ms epoch 冲突）不采用；全量加密承诺（矿工无法执行）不采用；v1 采用手牌哈希承诺 + commit-reveal 隐藏对手输入。残余风险：需要“查看对手手牌”机制的玩法需真 ZK，v1 不设计此类机制。

## 10. 确定性执行规范

| 约束 | 实现 |
| --- | --- |
| 数值 | `fixed.js`：Q32.32，`Q_BITS=32n`、i64 范围断言、溢出显式抛 `RangeError`；`mulQ/divQ` 截断向零；sin 用范围归约 + 10 阶 Taylor 整数系数，`cosQ` 由 `sinQ` 推导并特判 `cos(0)=Q_ONE`（误差 <500/2^32） |
| 浮点 | 逻辑内核 `core.js/fixed.js/rng.js/state.js/protocol.js/consensus.js` 禁用 `f32/f64`；`params.js` 的毫秒/带宽估算属于配置/统计层，不进入状态 |
| 随机 | `rng.js`：ChaCha20（RFC 8439 向量验证）+ `ChaChaRng`；`chainNonce(epoch, frame, actor_id)` 提供 `(epoch, frame, actor_id)` 绑定；牌堆发牌与手牌 nonce 由创世 `seed/dealSeed` 派生 |
| 时间 | `DuelCore` 只认 `frameCount/turn.frame`，不读系统时钟；矿工超时由 `now` 参数注入（可模拟、确定） |
| 容器 | 只用数组/固定槽位；`canonicalJson` 对象键排序；奖励按 `minerId` 排序聚合 |
| 并发 | 逻辑单线程；矿工节点轮流在单线程事件循环中执行 |
| IO | `core.js` 不访问外部世界；输入全部来自 `playerPayloads` |
| 编译 | JS 无 libm 差异；CI 跨 OS 同 digest 门禁（见 §18） |

`encodePlayerPayload(frames, k)` 把 K 个 frame 的玩家动作帧编为 canonical 字节；`executeDuelEpoch(baseState, {k, playerPayloads, epoch})` 克隆状态并逐帧执行，返回 `state/stateRoot/finished/resultCode/winner/results/inputErrors`；畸形 payload 不抛异常，按空输入处理并记录 `inputErrors[pid]`（矿工转为 `malformed_payload` 违规），保证恶意输入不会卡死共识。

确定性 harness 拆分为纯模块：`planner.js`（`planEpochPayloads`，仅依赖 `core/state/rng/fixed/bytes/blake3`，无 `node:crypto`）与 `determinism.js`（`runCoreGame/runDeterminism`），Node CLI 与浏览器页面导入同一份源码，输出同一个 SHA/BLAKE3 digest；这样浏览器/WebView 运行时无需重新实现内核。

## 11. 玩家侧同步与回滚

`ChainClient({genesis, verify, minerPubKeys?, engine, mismatchThreshold=5, onAnomaly})`：

- `applyConfirmedBlock({epoch, view?, headerBytes|headerHex, payloads, commits?})`：校验 version/session/epoch 顺序；`proposer == minerIds[(epoch+view)%4]` 且 Ed25519 签名有效；`prev_state_root` 等于本地已确认根；若带 `commits` 则校验 `commit_root`；校验 `reveal_root`；用与矿工相同的 `defaultEngine.execute` 从 `confirmedState` 重放 K 帧并比对 `new_state_root`。
- 一致 → 更新 `confirmedState/confirmedEpoch/confirmedTipHash/confirmedStateRoot`，清零连续不一致，丢弃本地预测并重定基；返回 `{ok:true, block, finished, winner, resultCode}`。
- 不一致 → 保持已确认状态不动，回滚/丢弃预测，`consecutiveMismatches++`，记录 `divergences`；连续 5 次一致阈值达到时置 `anomaly=true, auditTriggered=true` 并回调 `onAnomaly(rec)`（之后即使再收到好块，`anomaly/auditTriggered` 仍保留供审计）。
- 旧 epoch 重复投递返回 `{ok:true, duplicate:true}`；`epoch > confirmedEpoch+1` 置 `needsSync=true` 并返回 `{ok:false, gap:true}`。
- `syncFromBlocks(records)`：按序应用，遇 gap/不一致立即停止并保留已验证前缀（返回 `{ok:false, applied, error, mismatch, gap, anomaly}`）。
- `predict(frameInputs, {epoch, frame})` 仅修改本地预测状态（`predictedDirty=true`），不改变已确认根；`getRenderState()` 返回 `{state, isPredicted, confirmedRoot, predictedRoot}`；`rollbackToLastConfirmed()` 清除预测恢复已确认状态。
- `exportCheckpoint()` 导出 `{sessionId, epoch, tipHash, stateRoot, consecutiveMismatches, anomaly}`。

## 12. 网络层

文档目标为 QUIC 双向流 + ICE/STUN/TURN + tracker/DHT。本仓库零依赖的参考实现：

| 项 | 实现 / 边界 |
| --- | --- |
| 传输 | `SimNetwork`（`simulation.js`）：支持 `latencyMs/latencyFn/dropFn/partitionFn/offline`、广播/定向投递、`deliverDue(now)`、按虚拟时钟推进；网络模拟下消息可靠有序（可注入丢包/分区/离线用于容错测试） |
| 打洞/STUN/TURN | 既有派对游戏的 `src/server/` 信令 + coturn 临时凭证 + `src/stun/` STUN 服务已实现浏览器 WebRTC 直连/中继；`PartyMesh` 已内置默认 30s 的 ICE 路径重探测（见下）；`MeshChainTransport`（`src/chain/transport.js`）已能把链二进制消息通过现有 `PartyMesh` 的 DataChannel/relay JSON 通道分片收发（见下），并新增浏览器安全的 `MinerRuntime`（`src/chain/miner-runtime.js`）与房间生命周期胶水 `RoomChainSession`（`src/chain/room-chain.js`），装配 `MinerNode` + `MeshChainTransport` + 纯 JS Ed25519；页面主流程在 `?chain=1` 时随真实房间的 `PartyMesh` 创建/peer 变化/离房自动实例化与销毁 `MinerRuntime`，并显示大厅/对局状态徽标；`?chain=1&duel=1`（或 `window.__P2P_DUEL_MODE__=true`）启用自动对局：前 2 名矿工 peer 兼任玩家 0/1，`DuelMatchBridge` 自动生成并签名 TX_COMMIT/TX_REVEAL，矿工确认区块后在 `Done` 生成结算载荷；`scripts/e2e-chain-duel.mjs`（`npm run e2e:chain`）以真实 `server.js` + 4 个独立无头浏览器跑通 `?chain=1&duel=1` 完整自动对局到 EndBlock 验签与 Node 账本激活/结算/幂等；浏览器在线会话本地真实 Pummel 回合/渲染输入可经 `onInput → RoomChainSession.recordPartyInput → PartyInputFeed → planEpochPayloadsWithPartyInputs` 消费；KCP1 风格 ARQ 分支已由 `kcp.js` 提供，仍无 QUIC/TLS1.3 实现 |
| PartyMesh 链消息适配层 | `MeshChainTransport`：任意链二进制消息包为 `__chainMsg` JSON 信封，按默认 2048 原始字节切十六进制分片（每片 JSON ≈4.2KB，低于默认 `maxSignalBytes=16KB` / `maxRelayBytes=32KB`），通过 `mesh.sendTo(peerId, envelope)` 按 peer 串行发送，记录 DC/relay 次数；发送异常计数且不阻断后续队列；广播时房主用 `PartyMesh.sendBroadcast`（每片一次），guest 因 `sendBroadcast` 仅达房主而改为向所有映射 peer 定向扇出；接收端校验版本/编号/分片数/总长/hex，在默认 `maxMessageBytes=256KB`、`maxFragments=128`、`maxInFlight=64`、`fragmentTtlMs=30s` 内重组（空消息 = 1 个空片）；坏片/冲突片/超限/过期/驱逐计数丢弃，非链 JSON 直接忽略；`peerIds` 由调用方维护逻辑矿工 id ↔ mesh peerId；`link false`/`reset`/`bye`/`peer-left` 清空该 peer 未完成缓冲并触发 `peer-down`，`link true` 触发 `peer-up`（供上层重发 `SYNC_REQ`/调用 `requestSync`）。**可选可靠模式**：构造 `reliable=true` 或单次 `send(bytes,{to,reliable:true})` 时，分片携带 `a:1`，接收端完整交付后向来源发送 `{__chainMsg:{v:1,t:'ack',id}}` 控制信封并把 `peerId+msgId` 写入有界 `delivered` 缓存（默认 `maxDeliveredIds=256`、`deliveredIdTtlMs=30s`），缓存命中的重传不再调用 `onMessage` 且重发 ACK；发送端把 `peerId+msgId` 记入 pending（默认 `reliableMaxPending=64`），在 `prune(now)` 中按 `ackTimeoutMs`（默认 200ms）重传最多 `ackMaxRetries`（默认 3，即初始 + 最多 3 次）后计 `reliableTimedOut`，收到匹配来源的 ACK 后清除并计 `reliableAcked`，`peer-down`/`detach` 取消并计 `reliableCancelled`；超限发送拒绝并计 `reliableRejected`；stats 另暴露 `reliableRequests/retransmitMessages/retransmitFragments/duplicateDelivered/acksSent/acksReceived/unknownAcks/pendingReliable/deliveredCache`。**边界**：分页/流控仍由链层 `SYNC` 负责；可靠模式是应用层 envelope ACK/重传（未签名的传输提示，不替代链层消息验签与业务重试，也不是 QUIC 传输层 ACK），默认关闭，需要 `prune(now)`（`MinerRuntime.tick` 会自动调用）驱动；真实 WebRTC 分片吞吐仍受每 peer `signal` 20 次/秒限流约束（256KB=128 片按限流约 6.4s），大消息应通过 `syncPageSize` 控制页大小；未启用可靠模式时重连后普通链消息仍不会自动重传；直接使用 `MeshChainTransport` 的调用方仍需在 `peer-up` 显式调用 `requestSync`/`retryFinality`，使用 `MinerRuntime` 时默认自动处理（可关闭 `syncOnPeerUp/retryFinalityOnPeerUp`） |
| KCP 风格 ARQ 数据报传输（`kcp.js`，零依赖，非 TLS/QUIC 1） | KCP1 风格消息式可靠传输层：28B 定长段头（magic/type/conv/seq/ack/msgId/fragIndex/fragCount/len），`KcpSession` 滑动发送窗口（默认 32）、逐段 ACK、RTT/RTO 自适应（初始 120ms，钳制 40ms..5s）、超时自动重传（默认最多 12 次，超限 `onGiveUp`）、乱序/重复段抑制（seen 上限 8192、乱序重组上限 64）、按 msgId 有序交付与分片重组（默认 MTU 1200、256 分片、最多 256KB）；输入严格校验 magic/conv/长度/分片编号，畸形计数丢弃；`KcpMesh` 适配 `sendTo(peerId,json)`/`subscribe`/`tick(now)`/`receive(from,bytes)` 最小 PartyMesh 表面，可套 `MeshChainTransport` 接入 `MinerRuntime`；需调用方注入不可靠数据报收发（Node `dgram` 或测试 router）并持续 `tick`；**未实现 TLS1.3/QUIC 握手、拥塞控制、0-RTT 或 NAT 穿透**，页面 WebRTC 链路仍使用 PartyMesh/`MeshChainTransport` |
| 浏览器矿工运行时与静态产物 | 新增 `MinerRuntime`（`miner-runtime.js`）把单节点 `MinerNode` 接到 `MeshChainTransport`：默认用 `keys-pure.js`（纯 JS 同步 SHA-512/Ed25519，无 `node:*` 依赖）从 `keyPair.seed` 派生签名并默认纯 JS 验签，也支持注入任意同步 `sign/verify` 回调；`clock` 注入、`start/tick` 驱动（默认手动，`autoTick=true` 可启用内置 `setInterval` ticker，`tickIntervalMs` 默认 50ms，Node 下 `unref()` 不阻止进程退出）、`nodeOptions` 透传 finality/storage/sync/engine 等选项、`transportOptions` 透传分片限额与 `reliable/ackTimeoutMs/ackMaxRetries` 等可靠模式配置；`peer-up` 自动对未完成节点发一次 `SYNC_REQ`（已有等待中的同步则跳过）或对 Done 节点 `retryFinality(peerId)`；启动前收到的 `peer-up` 默认按 peer 去重排队（`peer-down` 移除），`start()` 后逐个回放并发出 `peer-up-replay` 事件（`replayPeerUpOnStart=false` 可关闭）；`stats()` 合并 runtime/node/finality/sync/transport 计数并增加 `autoTick/tickIntervalMs/timerActive/timerTicks/timerErrors/pendingPeerUps/peerUpReplays`。`scripts/build-site.mjs` 用显式 allowlist 只把 19 个浏览器安全链模块（`bytes/blake3/fixed/rng/state/core/protocol/params/finality-outbox/consensus/transport/keys-pure/miner-runtime/player-envelope/duel-match/room-chain/client/planner/party-input`）复制到 `deploy-site/chain/`，不包含 `keys.js/simulation.js/ledger*.js/room-ledger.js/replay.js`。**边界**：页面主流程（`?chain=1`）已通过 `RoomChainSession` 在真实房间创建/重建/销毁 `MinerRuntime` 并显示状态徽标；`?chain=1&duel=1` 的自动对局在浏览器内用公开 `dealSeed` 的确定性 planner 产生输入；在线页面会话的真实本地派对回合动作（`roll/useItem/shopBuy`）与渲染 `mgInput` 经 `OnlineHostSession/OnlineGuestSession.onInput` 写入 `RoomChainSession.partyInputFeed`，由安全 planner 消费本机保证合法的帧（起始玩家连续回合窗口、非起始玩家第 1 帧；其余 PASS；空队列回退确定性启发式），记录仅在本机不进入区块也不跨 peer 同步，经 `__chainTx` 应用层信封发给矿工 peer、由矿工环 gossip 补齐，并在各节点 `Done` 后给出含 ≥3 签 `EndBlock` 的结算载荷；账本激活与结算仅由 Node-only 的 `room-ledger.js`/`LedgerService` 执行，浏览器不托管、不记账；自动化测试用 4 个 fake mesh 验证真实心跳/ACK、自动对局、区块与结算；另有 `scripts/e2e-chain-duel.mjs`（`npm run e2e:chain`）用真实 `server.js` + 4 个独立无头浏览器跑通 `?chain=1&duel=1` 页面自动对局、EndBlock 验签、descriptor 重建与 Node 账本激活/结算/幂等（缺失浏览器或 Node <22 无全局 WebSocket 时 SKIP）；`autoTick` 类默认仍为关闭（页面显式开启），且只负责调用 `tick()`，不自动重连/建链/调度 ICE（ICE 重探测由 `PartyMesh` 负责）；纯 JS BigInt Ed25519 仅参考/游戏客户端用途，不保证恒定时间；KCP1 风格 ARQ 分支已提供（`kcp.js`，不接管页面 PartyMesh 链路），仍无 QUIC/TLS1.3 握手/拥塞控制 |
| 页面房间链会话 | `src/chain/room-chain.js`：`buildRoomChainSession({roomId, peerIds})` 用公开 `roomId` + 按字典序排序的前 4 个 `peerId` 确定性派生 `sessionId`（16B）、seed/dealSeed、2 个玩家键（手续费 CREATE 10 / JOIN 5）、4 个矿工键与完整创世（`initialStateRoot`、4 矿工签名、纯 JS 验签 quorum 3），跨客户端字节一致；descriptor 暴露 `playerPeers=minerPeers.slice(0,2)`、`playerForPeer(peerId)`（0/1/-1）与 `keyPairForPlayer(id)`。`RoomChainSession` 绑定真实 `PartyMesh`：<4 在线 peer 为 `waiting`、前 4 名运行时 `active`（`MinerRuntime(autoStart, autoTick, tickIntervalMs=100, reliable=true)`，`nodeOptions` 默认 `{startBarrier:true}` 以在多页面真实时钟下统一 epoch 0 启动，可被调用方覆盖；`onTick` 同时驱动用户回调、`DuelMatchBridge.tick(now)` 与节流 UI 通知）、其余为 `observer`（无玩家座位）；前 2 名矿工 peer 兼任玩家 0/1。`_handleRuntimeTick()` 仅在 `epoch:phase:chainLen:finished:match.finished:match.errors:match.lastError` 变化（或玩家 bridge 首次完成）时 `_notify()`，避免真实页面徽标长期停留在旧阶段/旧链高。peer 变化仅在前 4 矿工名单变化时关闭旧 runtime 并重建（不迁移链状态），`close()` 停 runtime/timer 并退订 mesh 监听；错误与回调异常隔离在 `state='error'`/`errors/callbackErrors`，`stats()/summary()` 供 UI 读取。`autoMatch=false` 默认仅创世/心跳；`autoMatch=true` 且未显式传 `params` 时使用 `ROOM_DUEL_PARAMS`（k=4、Wc/Wr=400ms、propose/vote=600ms、heartbeat=3000ms、commitReveal=true）；仅玩家座位创建/持有 `DuelMatchBridge`。`RoomChainSession` 内置 `PartyInputFeed` 并提供 `recordPartyInput(input)`（关闭后返回 null）与 `partyInputStats()`；roster 变化重建 runtime 时清空旧输入队列；桥接透传 `matchOptions.partyInputFeed || session.partyInputFeed`，页面 `OnlineHostSession/OnlineGuestSession` 的 `onInput` 记录本地通过校验/已发送的回合动作和本地玩家 `mgInput` 位掩码变化（异常隔离，不影响玩法）。**安全边界**：私钥可由房间信息推导，仅参考/演示用途，绝不可用于真实资金或无需信任的对局；页面仅 `?chain=1`/`window.__P2P_CHAIN_MODE__` 启用、`?chain=1&duel=1`/`window.__P2P_DUEL_MODE__` 开启自动对局，默认关闭；服务端 `/chain/*` 静态路由仅按共享 allowlist（19 个文件）提供浏览器安全模块，Node-only 的 `keys.js/ledger*.js/room-ledger.js/simulation.js` 返回 404；`build-site` 将 `/chain/` 导入重写为相对路径 |
| 玩家信封与对局桥接 | `player-envelope.js`：`encodePlayerTxEnvelope(bytes)` 生成 `{__chainTx:{v:1,d:hex}}`（空/超 65640B 抛错），`hasPlayerTxEnvelope/decodePlayerTxEnvelope` 严格校验 v、小写偶数 hex、非空与长度上限，畸形返回 `null`。`duel-match.js`：`buildLeafOpenings(dealSeed)` 从创世 `deckLeaves` 生成 leaf→Merkle opening 映射；`DuelPlayer({genesis,playerId,keyPair,dealSeed/leafOpenings,planner,nonceFor,mismatchThreshold,onAnomaly})` 内部用 `ChainClient`，`planEpoch(epoch)` 仅接受 `epoch===nextEpoch` 并按 `planEpochPayloads` 指派自己的 payload，默认 nonce 为 `blake3("pummel-duel:nonce:v1:<sessionHex>:<epoch>:<playerId>").slice(0,16)`，`makeCommit/makeReveal` 输出签名 `TX_COMMIT/TX_REVEAL`，`applyBlock` 校验区块，`applyEndBlock` 用纯 JS 验签 ≥3 矿工签名；`DuelMatchBridge({descriptor,localPeerId,playerId,node,sendTx,verify,planner,nonceFor,retryMs=90,maxPhaseSends=4,maxEpochs=80,mismatchThreshold=5,onAnomaly})` 每个 `tick(now)` 同步链上区块到本地 `DuelPlayer`、在 `CommitWindow` 发送 commit（`commitReveal=true`；直接模式 `commitReveal=false` 发 reveal）、在 `RevealWindow` 发送 reveal，每阶段首次立即发送并按 `retryMs` 最多发送 `maxPhaseSends` 次且不越过 `phaseDeadline`（无独立 ACK，依赖窗口内有限重试和矿工 gossip），检测到 `node.endBlockFinal` 后生成一次结算载荷并置 `finished`。`RoomChainSession` 对带 `__chainTx` 的 mesh message 校验来源 `from∈peerIds` 并 `node.handleMessage(bytes,null)`（仅矿工 runtime 注入，观察者不处理），本机发送先本地注入本机矿工 runtime、再对 descriptor 的 4 个矿工 peer 中其余 peer 调 `mesh.sendTo`；`playerTx` 统计 `broadcasts/networkSends/sendFailures/received/invalid/injected`。`buildSettlementPayload({sessionIdHex,endBlockBytes,rewards,headers,winner,resultCode})` 输出 JSON 安全 `{version:1,sessionIdHex,endBlockHex,rewards:[{minerId,epochs,amount:<十进制字符串>}],headersHex,lastEpoch,result,winner,resultCode}`，`decodeSettlementPayload` 还原 BigInt 奖励与 `Uint8Array` 后可直接传 `ledger.settleSession`。`room-ledger.js`（Node-only）：`activateRoomLedgerSession(ledger,descriptor,{rewardBudget,hostBalance,player1Balance,minerBalance,rulesHash,escrowRef,nowMs})` 自动补建缺失的 player0/player1/4 矿工账户，默认 `rewardBudget=rewardPerEpoch*120n`（默认 12000）、host 余额 `budget+10`、player1 余额 5、miner 余额 0，使用 descriptor 的 `sessionIdHex` 调 `requestSession` 并 `activateSession` 绑定手续费记录、矿工、参数、创世哈希与初始状态根；`settleRoomLedgerSession(ledger,descriptor,payload)` 校验 `sessionIdHex` 一致后调 `settleSession`。**边界**：自动对局是固定确定性 planner 的演示交易流，不消费真实派对游戏回合输入；`__chainTx` 无签名/加密外层（内层载荷自带链协议签名）、无独立 ACK、发送端异常隔离计数；同一 tip 下不同矿工完成时合并的 EndBlock 签名数可能为 3 或 4，因此不同节点的 `endBlockHex` 字节可能不同（均验签有效且区块头/奖励/结果一致）；账本按幂等键 `(sessionId,lastEpoch,lastBlockHash)` 判定：同一 tip 的 EndBlock 若仅签名子集不同（如 3-of-4 vs 4-of-4 或另一组 3 签）且 95B 签名前像一致并由 ≥3 会话矿工有效签名，则验签后按 `duplicate:true` 幂等接受且不重复入账；无效签名变体抛 `BAD_END_BLOCK_SIGS`，不同前像仍按 `ALREADY_SETTLED` 拒绝 |
| 重探测 | `public/js/net/mesh.js` 的 `PartyMesh` 默认 `iceReprobeMs=30000`（`0`/`false` 禁用，`forceRelay`/`?relay=1` 不启动定时器；非数字抛 TypeError，负数或非有限数抛 RangeError），`start()` 启动 `setInterval`（Node 下 `unref()`）、`stop()` 清理；仅 guest 执行：对 host 无 open DataChannel（relay 回退）时每个周期重发一次直连 `offer`（`_offerInFlight` 防重入）；有 open DataChannel 时用 `pc.getStats()` + `candidatePairIsRelay()` 检查选中的/nominated `candidate-pair`，若任一端为 `relay` 候选则调用 `restartIce()` + `createOffer({iceRestart:true})` 并发带 `iceRestart:true` 的 `offer`，host `_onOffer` 在现有 `RTCPeerConnection` 上 `setRemoteDescription → createAnswer` 并回带 `iceRestart:true` 的 `answer`，**不重建 link、不关闭 DataChannel、不触发 `link false`/`peer-down`**；`getStats` 或 restart 失败计 `iceReprobeErrors`，restart 失败时回退到一次完整 `_offerToHost()`；host/无 host/direct 路径/忙碌时仅计 `iceReprobeSkips`；`stats()` 暴露 `iceReprobeMs/iceReprobeTicks/iceReprobeOffers/iceReprobeRestarts/iceReprobeSkips/iceReprobeErrors/relayCandidateLinks`。链层本身仍不调度 ICE；KCP1 风格 ARQ 分支（`kcp.js`）独立提供且不接管页面 PartyMesh/默认链层传输，QUIC/TLS1.3 未实现 |
| 信令 | 现有轻量 HTTP 信令（长轮询游标）只交换端点，不存链状态，掉线不影响链裁决逻辑 |
| 时钟 | 链不依赖 NTP；窗口由 RTT/EWMA 估计（生产可用消息往返时间喂给 `EpochTuner/adaptWindow`） |
| 完整性 | 所有消息验签（Ed25519）；session/epoch 不匹配、重复票、非矿工投票、过期票直接丢弃并计数 `dropped`；`SYNC_RESP` 先校验分页元数据（`more/nextEpoch/endBlock` 组合、页起始 epoch、单页 ≤256 块、总 payload ≤256KB），再逐块验签/验根/执行；元数据或坏块直接失败并保留已验证前缀 |
| 窗口内 Tx 补齐 | 应用层矿工环 gossip：矿工接受有效 `TX_COMMIT`/`TX_REVEAL` 后向环上下一矿工定向转发（`send(bytes,{to})`），并在当前窗口内按 `max(1, min(20, floor(windowMs/4)))` 间隔最多重传 3 次（无 ACK，靠接收端 dedupe 去重；进入下一阶段或 epoch 时 `gossipPending` 清空）。单个矿工收到玩家直连广播即可启动整环传播；也容忍矿工间转发链路偶发丢包（测试覆盖 0→1 链路首次 commit/reveal 双丢）。若重传后仍所有尝试均丢，缺失仍按空输入与违规处理；这是链层业务 gossip，与 `MeshChainTransport` 可选 reliable 模式的 envelope 级 ACK/重传相互独立 |
| Done finality 推送队列 | `FinalityOutbox`（`finality-outbox.js`）对每个 peer 维护 `attempts/nextAttemptAt/delivered/exhausted`，进入 Done 立即定向单播最终 `EndBlock`，之后每 `finalityRetryMs` 重试至 `finalityMaxAttempts`；确认可来自对端定向签名 `HEARTBEAT(phase=Done, tipHash)` 或对端同结果 ≥3 签 `EndBlock`；同步 `finalityStorage` 保存 JSON 快照，重建进入 Done 时恢复；`retryFinality(peerId?)` 可在 `peer-up` 后重启未送达 peer（`MinerRuntime` 默认自动调用）；`finalityState()/stats()` 暴露队列状态。不新增消息类型、不依赖自动重连、`SYNC_RESP` 无压缩；应用层队列不依赖传输层 ACK（`MeshChainTransport` 可选 reliable ACK 仅作 envelope 级优化）；落后矿工仍需 `requestSync` 拉取缺失区块 |

## 13. 矿工选择与质押

`miner-select.js` 实现混合提名制：P0、P1 各提名 1 名，系统从剩余合格池随机抽 2 名；`seed = Blake3(P0_nonce ‖ P1_nonce ‖ system_entropy)`，任一方单独无法控制结果；4 席位顺序再用同一 `ChaChaRng` 洗牌定 `id 0..3`。

| 机制 | 被攻破概率（文档 §13） | 实现 |
| --- | --- | --- |
| 纯随机（有放回） | ≈4r³（r=5%→0.05%，10%→0.4%，20%→3.2%） | `attackProbability('pure_random', r)` |
| 混合制（本实现） | r²（5%→0.25%，10%→1%，20%→4%） | `attackProbability('hybrid', r)` |
| 纯玩家提名 | 最高 100% | `attackProbability('player_nominated', r)` |

必配约束全部在 `eligiblePool` / `selectMiners` 强制：`stake >= minStake`（Sybil 防线）；一实体一席（同 pubkey、非空 paymentAccount、非空 ASN 任一重复即 `duplicate_entity` 剔除）；玩家本人公钥与其支付账户不得为矿工（`player_is_miner` / `player_account_is_miner`）；同一矿工对同一玩家连续被提名 ≥ `maxConsecutive`（默认 3）局则冲突剔除（`consecutiveNominations/recordHistory` 维护历史）；双方不得提名同一实体/矿工；候选不足 4 或抽签候选不足 2 返回 `{ok:false,error}`。系统随机抽取按信誉/质押加权：`weight = max(1, stake × (100 + clamp(reputation,0,100)))`，用 128-bit ChaCha20 随机数无放回抽 2 名。

质押与罚没：`LedgerService.addStake/slash` 记录质押与罚没；`verifyEquivocationEvidence(headerA, headerB, verifyFn, pubkey)` 校验同一 `(session, epoch, proposer)` 下两份不同 preimage、不同签名的有效 BlockHeader，作为双签/分叉作恶证据，可据此调用 `ledger.slash(pubkey, amount, 'equivocation')`。

## 14. 经济系统与账本

### 14.1 资金流

```
玩家账户 --手续费(FEE_CREATE/FEE_JOIN)--> 托管奖励池（并锁定 rewardBudget）
每确认 epoch：proposer 的 RewardRecord 仅记在矿工内存（{minerId, epoch, amount}）
触发结束：EndBlock(≥3 矿工签名, rewards_root, total_fee, result)
  -> LedgerService.settleSession 校验后入账 -> 矿工账户余额增加、信誉+1、托管扣减
```

### 14.2 规则落实

| 规则 | 实现 |
| --- | --- |
| 开局托管 | `requestSession` 验 host 余额（`rewardBudget+feeCreate`）生成 pending session；`activateSession` 校验两位玩家 FeeRecord 与矿工列表后原子扣款并锁 escrow |
| 奖励 | 每确认 epoch 给 proposer 记一笔内存 `RewardRecord`；`aggregateRewards` 按 minerId 聚合 `{minerId, epochs, amount:BigInt}` 生成 `rewards_root` |
| 提案失败 | 该 epoch 不确认、不记奖励；view 轮换重试 |
| EndBlock | 汇总全部 RewardRecord + 手续费，≥3 矿工签名才生效；`LedgerService.settleSession` 检查：session 状态、session_id、EndBlock 验签（≥3 个不同会话矿工）、result∈{0,1,2}、`totalFee == session.totalFee`、每项奖励矿工属于会话且不重复、奖励总额 ≤ `escrowRemaining`、`computeRewardsRoot(rewards) == rewardsRoot`、区块头链连续性（长度/逐块验签/prev_state_root 衔接/last header hash == last_block_hash） |
| 幂等 | 幂等键 `${sessionId}:${lastEpoch}:${lastBlockHash}`；重复提交返回 `{duplicate:true, settlement}` 不重复入账；同一 key 字节不同时先验签并比较已结算的 95B 签名前像：有效 ≥3 矿工签名且前像一致（例如 3-of-4 vs 4-of-4 或不同 3 签子集）按 `duplicate:true` 接受且保留原 `endBlockHash`，无效签名变体抛 `BAD_END_BLOCK_SIGS`，前像不同或已结算后不同 tip → `ALREADY_SETTLED`；WAL `settle` 事件持久化 `endBlockPreimage`（旧 WAL 无该字段时回退到字段比较）；重复请求带不同奖励列表 → `REWARDS_ROOT_MISMATCH` |
| 审计冻结 | `result=1`（FrozenAudit）的 EndBlock 仍结算：已确认 epoch 的奖励照发；若尚无确认块则允许空 headers 且 `lastEpoch==0 && lastBlockHash==genesisHash`（零奖励）；账本只收手续费/释放托管，不没收矿工已得奖励 |
| 玩家作弊 | `markPlayerViolation(sessionId, {playerId, kind, epoch, evidence})` 在账本标记违规（WAL 持久化、幂等、不扣代币）；`audit.js` 自动聚合 4 矿工违规观测并上报，连续 5 个 epoch 追加 `audit_required` 标记；本局判负由调用方/结算元数据 `result` 体现；`markPlayerViolation` 禁止 pending/cancelled 状态且校验 playerId∈{0,1} |
| 取消/过期退款 | `cancelSession(sessionId,{reason,nowMs})`：pending 取消只改状态（无资金移动）；active 取消原子退还 host `escrowRemaining+feeCreate` 与 player1 `feeJoin`，置 `escrowRemaining=0`、`feesCollected=0`，记录 `refundedTotal/refunds/cancelReason/cancelledAtMs`；已取消重复调用幂等返回 `duplicate:true`，已结算拒绝 `ALREADY_SETTLED`。`expireSessions({nowMs,pendingTtlMs,activeTtlMs})` 按 WAL 持久化的 `createdAtMs/activatedAtMs` 批量取消超时 pending（`expired_pending`）与 active（`expired_active`）会话；默认 pending TTL 10 分钟、active TTL 2 小时；旧 WAL 无时间戳的会话跳过 |
| FrozenAudit 人工仲裁 | 仅 `status=settled && result=1` 的会话可开案（`openArbitration`）；状态机 `open → proposed → finalized`，`open/proposed` 可 `cancelArbitration` 后重新 `open`（attempt+1）。提案必须把 `escrowRemaining` 精确分配给会话参与者（host/player1/4 矿工，每人最多一笔、金额>0、最多 16 项，按 pubkey 排序规范化），并写明 `resolution`；提案进入 timelock（默认 1 小时，`nowMs - proposedAtMs >= timelockMs` 才能 finalize），timelock 内可撤销。finalize 原子入账并把 `escrowRemaining` 归零，不改已入账手续费 `feesCollected`、已发矿工奖励或 `result`；重复 open/propose（同内容）/finalize/cancel 幂等，finalize 后终态拒绝重开/取消。仲裁视图写入 `session.arbitration` 并持久化 WAL |
| 手续费 | 手续费记账为 `feesCollected/totalFee`，不发放给矿工（奖励只来自 escrow 预算）；会话取消时 `feesCollected` 清零且不计入全局 `feesCollectedTotal` |

### 14.3 账本服务接口

`LedgerService({walPath, ledgerSeed})` 事件溯源：WAL 事件 `account_create / deposit / stake_add / slash / session_request / session_activate / session_bind_genesis / player_violation / session_cancel / arbitration_open / arbitration_propose / arbitration_finalize / arbitration_cancel / settle`，启动时逐行回放重建状态；WAL 文件为 JSONL。`settle` 事件持久化 `endBlockHash` 与 `endBlockPreimage`（95B 签名前像 hex），供同 tip 不同签名子集变体的幂等校验；旧 WAL 无 `endBlockPreimage` 时回退为字段比较。`session_request`/`session_activate` 事件记录 `createdAtMs`/`activatedAtMs` 供过期扫描使用（由调用方传入 `nowMs`，默认 `Date.now()`，回放时沿用 WAL 中的值）；仲裁事件记录提案分配、timelock、finalize 入账明细与时间戳，回放与备份重放不重算时间。

主要方法：`createAccount(pubkey,{balance,staked,reputation})`、`getAccount`、`deposit`、`addStake`、`slash(pubkey,amount,reason)`、`requestSession`（支持可选 `sessionId`：32 hex 或 16B，非法 `BAD_SESSION_ID`，已存在 `SESSION_EXISTS`；未传则随机 16B）、`activateSession`、`bindGenesis`、`markPlayerViolation`、`cancelSession(sessionId,{reason?,nowMs?})`、`expireSessions({nowMs?,pendingTtlMs?,activeTtlMs?})`、`openArbitration(sessionId,{reason?,nowMs?})`、`proposeArbitration(sessionId,{allocations,resolution,timelockMs?,nowMs?})`、`finalizeArbitration(sessionId,{nowMs?})`、`cancelArbitration(sessionId,{reason?,nowMs?})`、`getArbitration(sessionId)`、`settleSession(sessionId,{endBlock,rewards,headers})`（`rewards` 为 `aggregateRewards` 聚合后的数组）、`getSession`、`getSettlement(idempotencyKey)`、`stats`（含 `cancelledSessions`、`arbitrationCases`、`arbitrationFinalized`）。Node-only 房间适配 `src/chain/room-ledger.js` 提供 `activateRoomLedgerSession(ledger, descriptor, options?)`（默认奖励预算 `rewardPerEpoch*120n`、host 余额 `rewardBudget+10`、player1 余额 5、miner 余额 0；按 descriptor 的玩家/矿工公钥自动补建账户并以 descriptor 的 `sessionIdHex` 申请、激活会话）与 `settleRoomLedgerSession(ledger, descriptor, settlementPayload)`（校验 sessionId 后解码并调用 `settleSession`）。`sessionView` 含 `arbitration`（无案为 `null`）。`LedgerError.code` 含 `NO_ACCOUNT / ACCOUNT_EXISTS / INSUFFICIENT_BALANCE / INSUFFICIENT_STAKE / NO_SESSION / BAD_STATUS / BAD_FIELD / BAD_PLAYERS / BAD_FEE_RECORD / BAD_FEE_SIG / BAD_HOST / BAD_MINERS / BAD_END_BLOCK_SIGS / BAD_RESULT / FEES_MISMATCH / BAD_REWARDS / INSUFFICIENT_ESCROW / REWARDS_ROOT_MISMATCH / CHAIN_DISCONTINUITY / BAD_HEADER / BAD_HEADER_SIG / GENESIS_NOT_BOUND / SESSION_MISMATCH / ALREADY_SETTLED / BAD_SESSION_ID / SESSION_EXISTS / BAD_VIOLATION / NO_ARBITRATION / NOT_AUDIT_FROZEN / BAD_ALLOCATION / ARBITRATION_PROPOSED / TIMELOCK_ACTIVE / ALREADY_FINALIZED`。

HTTP 前端 `createLedgerHttpServer({ledger, adminToken, linearizableReads=false, peerUrls=null, proxyToLeader=true, selfId=null, proxyTimeoutMs=5000, proxyMaxRedirects=2, clusterToken='', maxRaftBodyBytes=16MiB})` 路由：`GET /health`；`POST /accounts`（admin）；`GET /accounts/:64hex`；`POST /sessions`（admin）；`GET /sessions/:32hex`；`GET /sessions/:32hex/arbitration`；`POST /sessions/:id/activate|bind-genesis|violations|cancel|settle`（admin，请求头 `x-ledger-admin-token` 非空时必须匹配）；`POST /sessions/:id/arbitration/open|propose|finalize|cancel`（admin）；`POST /maintenance/expire-sessions`（admin，触发过期扫描）；`POST /raft/message`（Raft 节点间 RPC；配置 `clusterToken` 时要求 `X-Raft-Cluster-Token`）；`POST /raft/snapshot`（admin，仅 Raft leader 触发日志压缩快照，follower 可经代理/421 重定向）；`POST /raft/backup`（admin，仅 leader 触发快照并返回带 Ed25519 签名的便携备份清单）。错误映射 400/402/403/404/409/413（`BAD_ALLOCATION`→400，`NO_ARBITRATION`→404，`NOT_AUDIT_FROZEN/ARBITRATION_PROPOSED/TIMELOCK_ACTIVE/ALREADY_FINALIZED`→409，`BODY_TOO_LARGE`→413）；`NOT_LEADER` 映射 421 并在 JSON `error.leaderId/leaderUrl` 与 `X-Raft-Leader/X-Raft-Leader-Url` 响应头给出 leader；`peerUrls` 含 leader URL 且 `proxyToLeader:true` 时 follower 在本地处理抛 `NOT_LEADER` 后自动转发到 leader（`X-Raft-Proxy-Hop` 上限 `proxyMaxRedirects`、已访问 URL 防环、响应含 `X-Raft-Proxied-By`/`X-Raft-Proxy-Hop`，仅透传 admin token/content-type 等必要头）。入口 `scripts/chain-ledger-server.mjs` 默认 `P2P_LEDGER_MODE=raft`：`P2P_RAFT_ID`、`P2P_RAFT_PEERS`（`id=http://host:port` 列表）、`P2P_LEDGER_ADVERTISE_URL`、`P2P_RAFT_STORAGE`（默认有 `P2P_RAFT_PG_HOST` 时 `postgres`，否则 `file` 原子 JSON 状态文件，目录 `P2P_RAFT_DATA_DIR` 默认 `data/raft`）、`P2P_RAFT_PG_HOST/PORT/USER/PASSWORD/DATABASE/SSL/REJECT_UNAUTHORIZED`、`P2P_RAFT_NAMESPACE`、`P2P_RAFT_CLUSTER_TOKEN`、`P2P_RAFT_ELECTION_TIMEOUT_MS`（默认 300）、`P2P_RAFT_HEARTBEAT_INTERVAL_MS`（默认 100）、`P2P_RAFT_TICK_MS`（默认 25）、`P2P_RAFT_READ_TIMEOUT_MS`（默认 2000）、`P2P_RAFT_SNAPSHOT_INTERVAL_MS`（默认 60000，0 关闭周期快照）、`P2P_RAFT_PROXY_TO_LEADER`（默认 true）、`P2P_RAFT_PROXY_MAX_REDIRECTS`（默认 2）、`P2P_RAFT_RPC_TIMEOUT_MS`（默认 2000）、`P2P_RAFT_MAX_BODY_BYTES`（默认 16MiB）、`P2P_LEDGER_LINEARIZABLE_READS`（默认 true）。`P2P_LEDGER_HOST`（默认 127.0.0.1）、`P2P_LEDGER_PORT`（默认 8790）、`P2P_LEDGER_ADMIN_TOKEN`、`P2P_LEDGER_SEED`（32 字节 hex）两种模式共用；`P2P_LEDGER_MODE=wal` 使用 `P2P_LEDGER_WAL`（默认 `data/ledger.wal.jsonl`）保留单实例 WAL 模式。

部署与备份：默认 `chain-ledger-server.mjs` 已切到 Raft 模式（单节点默认文件存储即可直接启动；多节点配置 `P2P_RAFT_PEERS` 经 HTTP RPC 互联；配置 `P2P_RAFT_PG_HOST` 或 `P2P_RAFT_STORAGE=postgres` 使用 Postgres 存储），并默认每 60s 在副本上触发一次 `snapshot()` 压缩日志（`P2P_RAFT_SNAPSHOT_INTERVAL_MS=0` 关闭）。`P2P_LEDGER_MODE=wal` 仍保留单实例 + JSONL WAL 模式（重启回放、幂等结算）及 `src/chain/ledger-backup.js` WAL 备份工具：`backup <wal> <out.json>` 生成自包含清单 `{format:"pummel-chain.ledger-backup", version:1, createdAt, digestAlgo:"blake3", walDigest, walBytes, eventCount, seq, stats, walText}`；`verify <backup.json>` 重新计算 BLAKE3、校验 JSONL seq 连续，并通过临时 `LedgerService` 完整重放验证 eventCount/seq/walBytes 与 stats 全部一致；`restore <backup.json> <wal> [--force]` 拒绝覆盖已有 WAL（除非 `--force`）。Raft 快照备份 CLI：`raft-backup <http://node> <out.json> [--token=<admin>] [--peers=id=url,...]`（或 `backup --raft=<url> <out.json>`）通过 `LedgerHttpClient` 自动跟随 421/307/308 重定向到 leader，`POST /raft/backup` 触发快照并下载签名清单 `{format:"pummel-chain.raft-snapshot-backup", version:1, replicaId, snapshot, log, meta, digestAlgo:"blake3", digest, signature, ledgerPubkey, lastIncludedIndex, lastIncludedTerm, seq, eventCount, stats...}`；`verify <backup.json>` 自动识别 Raft/WAL 格式，对 Raft 清单校验 BLAKE3 摘要、用 `ledgerPubkey` 验证 Ed25519 签名、校验快照 seq/账本事件重放与尾日志命令重放（`RAFT_BACKUP_DIGEST_MISMATCH/RAFT_BACKUP_SIGNATURE_INVALID/RAFT_BACKUP_INVALID/SEED_MISMATCH`）；`restore <backup.json> <wal.jsonl> [--force] [--seed=<64hex>]` 将快照事件+已提交尾日志重放后的完整事件集写成 JSONL WAL（`--seed` 用于校验/恢复账本身份）。`cancelSession`/`expireSessions` 仍为运营接口，过期扫描本身需外部 cron/定时任务调用；FrozenAudit 仲裁同样由运营通过 API 驱动，timelock 期满后也需显式调用 `finalizeArbitration`（不会自动打款）。

### 14.4 Raft + Postgres（Node-only，默认账本部署已接入）

`src/chain/` 提供零依赖、Node-only 的 3 副本 Raft 账本状态机复制与 PostgreSQL/文件持久化实现：`RaftNode` 核心与 `RaftLedgerReplica` 不进入浏览器 allowlist（页面仍不托管账本），但默认 `scripts/chain-ledger-server.mjs` 已切到 `P2P_LEDGER_MODE=raft`（`file` 或 `postgres` 存储、HTTP Raft RPC、follower→leader 代理、周期快照），`scripts/chain-ledger-backup.mjs` 已提供 Raft 快照签名备份/校验/恢复 WAL 子命令；`P2P_LEDGER_MODE=wal` 保留旧单实例 WAL 部署。

| 模块 | 能力 | 边界 |
| --- | --- | --- |
| `raft.js` | `RaftNode({id,peers,storage,send,apply,applySnapshot,clock,random,electionTimeoutMs=150,electionJitterMs,heartbeatIntervalMs=50,maxAppendEntries=128,readTimeoutMs=1000})`：静态 3 副本 follower/candidate/leader；带抖动的随机选举超时；`RequestVote`/`AppendEntries`/`InstallSnapshot` RPC；term/votedFor/日志先持久化（`saveMeta/appendEntries/truncateFrom/saveSnapshot` 完成）再响应投票、追加或快照；prev log 校验与冲突日志截断；仅对当前 term 条目按多数派推进 `commitIndex`；leader 上任追加 noop；follower 按提交索引 apply；落后 follower 回退 `nextIndex`，所需日志已被快照压缩时发送 `InstallSnapshot`（携带快照数据与 `leaderCommit`，也回显 `readIds` 用于 read-index 多数派确认），follower 持久化快照、清空被取代日志并经 `applySnapshot(data)` 恢复状态机；重复/陈旧响应钳制忽略；stepdown 时以 `LEADER_CHANGED` 拒绝 pending proposals/read 轮次/apply 等待者；`readIndex(now)` 要求 leader 在当前 term 经 `AppendEntries.readIds` 获多数派（含 leader）心跳确认后返回轮次开始时的 `commitIndex`，单节点立即返回，`tick` 到期以 `READ_TIMEOUT` 拒绝（`pendingReads/appliedWaiters` 统计），`waitApplied(index)` 等待本地 apply 到指定索引；`takeSnapshot(dataOrFactory)` 在 Raft 锁内按 `lastApplied` 捕获状态机快照（工厂收到 `{index,term,snapshotIndex}`），持久化后压缩内存/存储日志并返回 `snapshotCreated`，重启时先 `applySnapshot` 再重放尾日志；`MemoryRaftStorage` 参考存储（含 `saveSnapshot` 与快照后索引基准校验）；`seededRandom/defaultRaftPeerIds/defaultLedgerSeed` 辅助确定性测试 | 静态成员（`peers` 含自身且须唯一；无动态成员/联合共识）；无 pre-vote/leadership transfer；核心快照仅提供 JS API（无增量快照/快照压缩格式；默认部署的周期调度与签名备份/恢复 CLI 分别由 `chain-ledger-server.mjs` 与 `raft-backup.js` 提供）；`send(to,msg)` 由调用方提供（核心不含网络投递/重试/消息认证；默认部署通过 `raft-http.js` 的 HTTP RPC 注入）；需持续 `tick(now)` 驱动（read-index 依赖 `tick` 重发/超时）；仅零依赖参考实现，未做生产级磁盘性能与故障注入加固 |
| `raft-ledger.js` | `RaftLedgerReplica({id,peers,storage,send,forwardToLeader,ledgerSeed,clock,random,electionTimeoutMs,heartbeatIntervalMs,maxAppendEntries,readTimeoutMs})`：内部 `LedgerService({walPath:null,ledgerSeed})` + `RaftNode`；15 个写方法（`createAccount/deposit/addStake/slash`、`requestSession/activateSession/markPlayerViolation/bindGenesis/cancelSession`、`openArbitration/proposeArbitration/finalizeArbitration/cancelArbitration`、`expireSessions/settleSession`）只允许 leader 调用，命令编码为 `{op:'ledger',method,args}` 复制到全部副本后按日志序 apply；leader 为带时间参数的方法注入同一 `nowMs`，未传 `sessionId` 时派生确定性 16B id（`blake3("pummel-raft-ledger:session:v1:<leaderId>:<seq>:<counter>:<now>")` 前 16B）避免副本随机数分歧；`encodeValue/decodeValue` 保留 BigInt/Uint8Array/undefined、对对象键排序并拒绝函数/非有限数/循环；`getAccount/getSession/getSettlement/getArbitration` 为本地读，`linearizableRead(method,args,now)`/`linearizableGet*` 经 `raft.readIndex`+`waitApplied` 读，`readIndex/waitApplied` 透传；follower 写若配置 `forwardToLeader({leaderId,method,args})` 则把经 codec 克隆的参数转发给当前 leader（无 leader 或未配置/转发报错分别抛 `NOT_LEADER`/原错误并统计 `forwardedWrites/forwardFailures`），否则 `NOT_LEADER`；`snapshot()` 导出 `{format:'pummel-raft-ledger-snapshot',version:1,ledgerPubkey,seq,events}` 快照并压缩日志（统计含 `snapshotIndex/snapshotTerm/lastLogIndex`），`applySnapshot` 用 `LedgerService.fromEvents` 重建 WAL-less 账本并校验 `ledgerPubkey` 与 `seq`，随后重放尾日志；`LedgerService` 新增 `exportEvents()`/`fromEvents()`；业务校验失败的 apply 仍占用日志槽但不改状态，各副本抛出同一 `LedgerError.code` | 默认读为本地读（可能读到落后状态；线性一致读仅 leader 可执行，follower 抛 `NOT_LEADER`）；`forwardToLeader` 仅调用方提供的转发钩子（跨节点 HTTP 代理/重定向由 `ledger-http.js`/`ledger-http-client.js` 提供，默认部署已接线）；所有副本必须使用相同 `ledgerSeed`（或都省略使用默认 seed），快照身份不匹配或 seq 不一致会在 `init`/安装快照时以 `BAD_SNAPSHOT` 拒绝；快照事件全量保存账本 `events`，历史很长时快照体积线性增长（无增量/压缩事件格式）；调用方必须保证各副本对同一日志命令应用同样的 `LedgerService` 代码与参数；仍不接页面托管，需要调用方提供 `send`、持续 `tick` 与重启时 `init` 重放（默认服务器已封装） |
| HTTP 适配 + 代理/重定向 | `createLedgerHttpServer({ledger,adminToken,linearizableReads,peerUrls,proxyToLeader=true,selfId,proxyTimeoutMs=5000,proxyMaxRedirects=2,clusterToken,maxRaftBodyBytes=16MiB})` 所有写路由 `await ledger.*`，可直接传入 `RaftLedgerReplica`；`linearizableReads:true` 时 GET 账户/会话/仲裁走 `ledger.linearizableRead`；`NOT_LEADER` 映射 421 并带 `error.leaderId/leaderUrl`、`X-Raft-Leader/X-Raft-Leader-Url`；follower 本地处理抛 `NOT_LEADER` 且 `peerUrls[leaderId]` 存在、`leaderId!==selfId`、`X-Raft-Proxy-Hop < proxyMaxRedirects` 时，将原 method/path/query/body 代理到 leader 并按 421 提示继续有界跳转（防环，响应加 `X-Raft-Proxied-By`/`X-Raft-Proxy-Hop`，网络失败映射 502 `LEADER_PROXY_FAILED`）；`POST /raft/message` 处理 Raft RPC（可选 `X-Raft-Cluster-Token`）；admin 路由 `POST /raft/snapshot` 与 `/raft/backup` leader-only 触发压缩/导出；`/health` 返回 replica `stats()`。`LedgerHttpClient({baseUrl,peerUrls,adminToken,maxRedirects=3})` 客户端对 421 leader hint（响应头/JSON/peerUrls 映射）与 307/308 `Location` 自动重定向（保留 method/body/admin token，有界跳数+已访问 URL 防环，返回 `redirects/leaderId/url`）。`scripts/chain-ledger-server.mjs` 默认以 `raft` 模式运行并使用上述能力 | 代理仅针对 HTTP 层业务请求且只透传必要头（content-type/admin token/代理 hop），不代理 `/raft/message`；无跨节点 TLS/双向认证（可选共享 cluster token 为明文头）、无连接池/自动重试（网络失败直接 502）；仅支持 HTTP(S) 明文/单向 TLS；不提供集群管理/成员变更 UI；`POST /raft/backup` 返回完整快照清单，超大账本受 `maxRaftBodyBytes`/客户端响应上限约束；无增量快照 |
| `raft-http.js` / `raft-file.js` | `parseRaftPeerList(spec,{selfId,selfUrl})` 解析 `id=http://host:port,...`（裸 self id 可配 `P2P_LEDGER_ADVERTISE_URL`，拒绝重复/缺失 URL/不含 self）；`RaftHttpTransport({selfId,peerUrls,token,timeoutMs=2000})` 的 `send(to,message)` POST `${peerUrl}/raft/message` JSON `{from,message}`，可选 `X-Raft-Cluster-Token`，返回 Promise 并计 `sent/failures/lastError`（Raft 核心靠重复心跳/重传恢复丢失消息）；`FileRaftStorage(filePath)` 继承 `MemoryRaftStorage`，每次 `saveMeta/appendEntries/truncateFrom/saveSnapshot` 后把 `{currentTerm,votedFor,commitIndex,log,snapshot}` 以临时文件+rename 原子写入单 JSON，启动校验 JSON 对象否则 `BAD_STORAGE` | 传输是明文 HTTP(S) 单次投递，无连接池/内置重试/TLS 终止/消息签名（共享 token 仅简单对端认证）；每进程须独占状态文件（无跨进程文件锁）；文件存储无 fsync 调优/备份轮转，适合默认本地部署与参考，不作为高吞吐数据库；Node-only 不进浏览器 allowlist |
| `raft-backup.js` | 便携 Raft 快照备份（Node-only）：`createRaftSnapshotBackup({replica,createdAt,takeSnapshot=true})` 触发 `replica.snapshot()`（或 `takeSnapshot:false` 导出已有快照+尾日志），读取 durable storage 构造 `{format:"pummel-chain.raft-snapshot-backup",version:1,replicaId,snapshot,log,meta}`，计算 canonical JSON 的 BLAKE3 `digest`，用副本账本 Ed25519 私钥对 digest 签名写 `signature`，并带 `ledgerPubkey/lastIncludedIndex/lastIncludedTerm/seq/eventCount/logEntries/committedLogEntries/stats` 摘要字段；`verifyRaftSnapshotBackup(path,{ledgerSeed})` 校验结构/连续日志/摘要/签名（`ledgerPubkey` 验签），用 `LedgerService.fromEvents` 重放快照事件并按日志序重放已提交尾命令（业务 `LedgerError` 沿用 Raft apply 语义忽略，未知命令/非 LedgerError 拒绝），核对 seq/eventCount/stats，可选 `--seed` 校验账本身份；`restoreRaftSnapshotBackup({backupPath,walPath,overwrite,ledgerSeed})` 将重放后的完整事件集写成 JSONL WAL（默认拒绝覆盖 `WAL_EXISTS`） | 清单包含完整账本事件快照（体积随历史线性增长，无增量/压缩）；只备份已提交状态，未提交日志尾保留在清单 `log` 中但恢复 WAL 时忽略；签名依赖账本 Ed25519 密钥（`LedgerService.ledgerKey`），验签可离线用清单公钥完成但需信任清单携带的公钥与部署账本身份一致；不直接写回 Raft/Postgres 存储，恢复目标为 WAL；不提供自动轮转/加密/远端对象存储 |
| `postgres.js` | 零依赖最小 PostgreSQL wire v3 客户端（`node:net`/`node:tls`/`node:crypto`）：Startup、trust/cleartext/MD5/SCRAM-SHA-256 认证、可选 SSLRequest（`ssl` 默认 false）、Simple Query 文本协议、RowDescription/DataRow/CommandComplete/ErrorResponse 解析、串行查询队列、查询超时设置 fatal 并销毁 socket 以便下次查询自动重连、`sqlQuote/sqlIdent` 安全转义 | 仅 Simple Query（无 extended query/prepared/COPY/事务封装/异步通知）；无连接池、无查询取消、无类型 OID 映射（结果全为文本）；SCRAM 仅 SHA-256 且无 channel binding；无多主机重试/备份路由 |
| `raft-postgres.js` | `PostgresRaftStorage({replicaId,client,namespace='pummel_raft',...clientOptions})` 实现与 `MemoryRaftStorage` 相同的异步 `load/saveMeta/appendEntries/truncateFrom/saveSnapshot` 接口：表 `<namespace>_meta(replica_id,current_term,voted_for,commit_index)`、`<namespace>_log(replica_id,log_index,term,command JSONB)` 与 `<namespace>_snapshot(replica_id,last_included_index,last_included_term,data JSONB)`；`init()` 建三表；多行 upsert 追加/覆盖日志；按索引截断；`saveSnapshot()` 先 upsert 快照行再删除 `log_index <= last_included_index` 的旧日志（单条语句顺序保证崩溃安全，`load()` 过滤归档日志并从 `lastIncludedIndex+1` 校验连续）；`load()` 返回 `snapshot` 并校验日志从快照后连续、解析 JSON command/data；字符串经 `sqlQuote`、标识符经 `sqlIdent` 校验转义；可注入只要求 `query(sql)` 的 client 或自建 `PostgresClient` | 每副本独立 `replica_id`；`replicaId`/`namespace` 受限正则校验；快照写入与日志清理不是单事务（依赖快照行先写+`load` 过滤保证一致，不提供迁移/事务回滚）；无迁移工具/事务批封装/自动重试/连接池；JSONB command/data 不做二进制编码；依赖外部 PostgreSQL 实例，仓库不随附；Node-only 不在浏览器 allowlist |

默认部署与接线（`scripts/chain-ledger-server.mjs` 已内置）：

1. 单节点快速启动（默认 `P2P_LEDGER_MODE=raft` + `file` 存储）：`P2P_RAFT_ID=raft-0 P2P_RAFT_DATA_DIR=data/raft P2P_LEDGER_ADMIN_TOKEN=change-me npm run chain:ledger`。启动后立即完成单节点选举，监听 `POST /raft/snapshot` 与周期快照（默认 60s，`P2P_RAFT_SNAPSHOT_INTERVAL_MS=0` 关闭），重启从 JSON 快照+尾日志恢复。旧单实例用 `P2P_LEDGER_MODE=wal P2P_LEDGER_WAL=data/ledger.wal.jsonl`。
2. 3 副本多进程：三个节点使用同一 `P2P_LEDGER_SEED`（32 字节 hex，或都省略）、同一 `P2P_RAFT_CLUSTER_TOKEN` 与 `P2P_RAFT_PEERS=raft-0=http://127.0.0.1:8790,raft-1=http://127.0.0.1:8791,raft-2=http://127.0.0.1:8792`，各自 `P2P_RAFT_ID`/`P2P_LEDGER_PORT`/`P2P_RAFT_DATA_DIR`（或 `P2P_RAFT_STORAGE=postgres` + `P2P_RAFT_PG_*`，三副本各自 `replica_id` 用 `P2P_RAFT_ID`，表前缀 `P2P_RAFT_NAMESPACE` 默认 `pummel_raft`）。服务器周期 tick 驱动选举/心跳/复制；`RaftHttpTransport` 经 `POST /raft/message` 投递 RPC（丢失由心跳/冲突重传恢复），可选 `X-Raft-Cluster-Token` 认证。
3. 请求路由：任意节点都可接收读写。follower 本地处理抛 `NOT_LEADER` 时，若 `P2P_RAFT_PROXY_TO_LEADER` 为 true（默认）且 peer 有 URL，则 HTTP 层把原请求代理到 leader（`X-Raft-Proxy-Hop` 上限 `P2P_RAFT_PROXY_MAX_REDIRECTS` 默认 2，防环；失败 502）；关闭代理时返回 421 + `X-Raft-Leader`/`X-Raft-Leader-Url` 与 JSON `leaderId/leaderUrl`，客户端 `LedgerHttpClient` 自动按 hint 或 307/308 重定向到 leader（默认最多 3 跳）。线性一致 GET 在 Raft 模式下默认开启（`P2P_LEDGER_LINEARIZABLE_READS=0` 可关闭）。
4. 备份与恢复：`npm run chain:backup -- raft-backup http://follower:8790 backup.json --token=change-me`（CLI 自动重定向到 leader，leader 触发快照并导出带摘要+Ed25519 签名的清单；`--at=<iso>` 可固定 `createdAt`，`--peers=id=url,...` 可提供 leader 映射）；`npm run chain:backup -- verify backup.json [--seed=<64hex>]` 自动识别 Raft/WAL 并重放校验；`npm run chain:backup -- restore backup.json recovered.wal.jsonl [--force] [--seed=<64hex>]` 将快照+已提交尾日志还原为 WAL（旧 WAL 命令 `backup/verify/restore` 保持兼容）。
5. 仍未实现：动态成员/联合共识、pre-vote/leadership transfer、Postgres 连接池/事务封装/扩展查询/类型 OID/迁移工具/真实 PostgreSQL 实例端到端测试、Raft RPC/HTTP 代理/Postgres 生产级 TLS 与重试封装（cluster token 为明文共享头）、增量/压缩事件快照、自动快照文件轮转/加密/远端备份；页面仍不托管账本。

专项测试 `tests/chain-raft.test.mjs`（17 项）覆盖：3 副本选举/复制/持久化重启重放/追平；少数派 leader 不能提交、多数派 term 2 选新 leader、修复后冲突日志截断覆盖与三节点一致；单节点立即提交与参数校验；编码器与 `nowMs` 注入；`RaftLedgerReplica` 3 副本确定性账本写/读/非 leader 拒绝/失败 apply 占槽；持久化先于投票响应与存储失败中止选举；Postgres wire 客户端 cleartext/MD5/SCRAM-SHA-256、错误密码、SSL 拒绝、Simple Query 行/错误、查询超时断连重连；`PostgresRaftStorage` SQL 持久化/重开/副本隔离/损坏日志检测/快照表压缩与重开；3 副本 `RaftLedgerReplica` 经 `PostgresRaftStorage` 提交并重启恢复；`RaftNode` read-index 需当前 term 多数派心跳确认、单节点立即、无 quorum 时 `READ_TIMEOUT`、关闭拒绝 read/apply 等待、`waitApplied` 参数校验；follower `forwardToLeader` 转发/失败/切主后转新 leader；`createLedgerHttpServer` 配合异步 replica 的转发写、421 leader 提示、`linearizableReads` GET 与 `/health`；Raft 快照与日志压缩（未初始化/非法 JSON 快照/无 `saveSnapshot` 存储拒绝、锁内工厂按 index/term 捕获、压缩后日志清空、重启先 `applySnapshot` 再仅重放尾日志、重复调用 `snapshotCreated=false`、损坏快照基准连续性校验）；3 节点 `InstallSnapshot` 追平被隔离后落后的 follower（安装响应回显 `readIds` 使仅剩该 follower 投票时 read-index 仍达多数派），恢复后继续追加新日志保持三副本一致，重启后的 leader 仍从存储恢复快照数据并能再次向陈旧 follower 下发 `InstallSnapshot`；`RaftLedgerReplica.snapshot()` 导出事件/公钥/seq 并压缩日志、滞后账本副本经 `InstallSnapshot` 追平且事件/余额一致、重启以快照+尾日志恢复、错误 `ledgerSeed` 以 `BAD_SNAPSHOT` 拒绝。`tests/chain-raft-deploy.test.mjs`（7 项）覆盖：`FileRaftStorage` 原子持久化/重启/损坏拒绝；`parseRaftPeerList` 校验与 `RaftHttpTransport` 缺失 peer 拒绝；Raft 快照备份签名/摘要/尾日志重放/篡改（哈希或重算摘要但无签名）拒绝/错误 seed 拒绝/恢复 WAL 与覆盖保护；`LedgerHttpClient` 421 leader hint/peerUrls 映射/307/重定向上限与防环；`createLedgerHttpServer` follower 写代理到 leader（admin 鉴权、`X-Raft-Proxied-By/Hop`、421 leaderUrl、`/raft/snapshot` 非 Raft 400、`/raft/message` 鉴权与校验）；默认 CLI 单节点 Raft 文件存储启动/周期自动快照/重启恢复；真实 3 进程 Raft 集群经 HTTP RPC 选举复制、421 自动重定向写账户、`/raft/snapshot`、从 follower 执行 `chain-ledger-backup.mjs raft-backup`（自动重定向）→ `verify` → `restore` WAL 全链路及 RPC token 校验。

## 15. 异常与容错矩阵

| 故障 | 检测 | 处置（实现/测试） |
| --- | --- | --- |
| 1 矿工掉线 | 心跳超时 / 投票缺席 | 剩余 3 人继续（f=0）；离线者为 proposer 时 view 轮换；离线者恢复后 `requestSync` 单飞分页拉取 `SYNC_RESP`（默认 16 块/页、末页附最终 EndBlock）逐块补齐追平至 `Done`（测试覆盖分页/续页/丢包重试/重试耗尽） |
| 2 矿工掉线 | 票数不足 3 | view 轮换超 `maxView` → `FrozenAudit`，生成 `result=1` 的 EndBlock，已确认 epoch 奖励保留（测试覆盖） |
| proposer 掉线/作恶 | 提案超时 / 其余矿工 REJECT | `view+1` 换 proposer；坏签名/错根/伪造状态根投 REJECT 并写 `divergences`（`cheat`/`determinism_bug`）与 `faults`（测试覆盖） |
| 2:2 僵局 | 票数统计 4 票且 approve<3 | 立即 `view+1` 重试，禁止强行多数确认（测试覆盖） |
| 玩家未揭示 | RevealWindow 超时 | 按空输入入块，记违规；不阻塞确认（测试覆盖） |
| 玩家承诺不一致/伪造手牌 proof | reveal 校验 / core `invalid` | 丢弃该输入为空，记 `invalid_reveal`/`invalid_input`，不确认非法状态（测试覆盖） |
| 同一 tip 的 EndBlock 签名子集不同 | 账本幂等检查遇到同 key 不同字节 | 先按会话矿工验签 ≥3：若 95B 签名前像与已结算记录一致（如 3-of-4 vs 4-of-4 或另一组 3 签）则返回 `duplicate:true`、保留原 `endBlockHash` 且不重复入账；无效签名变体抛 `BAD_END_BLOCK_SIGS`；不同前像（如篡改 result/rewards_root）抛 `ALREADY_SETTLED`；WAL 重载保留 `endBlockPreimage`，旧 WAL 回退字段比较（测试覆盖） |
| 玩家连续作恶 | `playerStreaks === 5` | 写一次 `faults: player_audit_triggered` 并触发 `onPlayerAudit`；`audit.js` 聚合后写入账本违规及 `audit_required` 标记（测试覆盖矿工侧 5 次审计 + 账本侧幂等上报且不扣币） |
| 矿工间 Tx 不一致 | `reveal_root` 不符 / 缺少揭示 / 直接或矿工转发丢包 | 矿工收到有效 `TX_COMMIT`/`TX_REVEAL` 后沿确定性矿工环转发给下一矿工补齐，并在窗口内最多重传 3 次（测试覆盖 3/4 玩家直连丢包与 0→1 矿工链路首次 commit/reveal 双丢）；若所有尝试仍丢失，缺失按空输入与违规处理 |
| 会话取消/超时未结算 | 管理员调用 cancel / `expireSessions` 扫描 | pending 只改状态；active 原子退还 host 托管余额+创建费与 player1 加入费；WAL `session_cancel` 重放一致；已结算拒绝取消（测试覆盖账本与 HTTP） |
| 页面自动对局交易丢失/异常/重复 | 阶段窗口有限重试 + 矿工环 gossip；bridge 捕获异常并计数 | `DuelMatchBridge` 每阶段首次立即发送、间隔 `retryMs=90ms`、最多 `maxPhaseSends=4` 次且不越过阶段 deadline；矿工接受有效 tx 后环内转发并窗口内最多重传 3 次；无独立 ACK，若所有尝试均失败则缺失按空输入/违规处理，`DuelMatchBridge` 继续检测到 `maxEpochs`/连续不一致/节点错误则标记未完成；`RoomChainSession` 对畸形 `__chainTx`、非当前 peer 来源直接丢弃并计 `invalid`，planner/回调异常隔离到 `errors/callbackErrors`，不崩溃页面；4 个 fake mesh 自动对局验证无丢包到 EndBlock 与账本结算，并覆盖 planner 异常与非法 matchOptions（测试覆盖） |
| FrozenAudit 后剩余托管处置 | 管理员开仲裁案并提交分配提案 | 仅 `result=1` 已结算会话可开案；提案金额总和必须等于剩余 escrow 且收款人限于会话参与者；timelock 内可撤销/重开，期满显式 finalize 原子入账并将 escrow 归零；账本、WAL 重载、备份校验与 HTTP 路由测试覆盖 |
| 网络分区 | 心跳失效 / 消息丢失 | 链停滞不确认；恢复后 SYNC 分页补齐；`requestSync` 在 `syncRetryMs` 后重发当前页，最多 `syncMaxRetries` 次，耗尽计 `syncFailures` 并可由调用方重启；`SimNetwork` 支持 `partitionFn/offline/dropFn`（测试覆盖丢票/离线/SYNC 篡改/丢请求与响应重试） |
| 链消息大于中继单包 / 分片乱序重复 | `MeshChainTransport` 分片编号/长度/hex 校验 | 默认 2048B 原始字节分片（JSON ≈4.2KB）低于现有 relay 32KB/signal 16KB 上限；乱序按索引重组、重复去重、坏片/冲突/超限/过期计数并丢弃（测试覆盖） |
| 链消息偶发丢包 / ACK 丢失 / 重复投递 | `MeshChainTransport` 可选 reliable 模式 + `MinerRuntime.tick()` 驱动 `prune()` | 启用 `reliable`（构造或单次 `send` 覆盖）后，分片带 `a:1`，接收端完整交付后回 `{v:1,t:'ack',id}` 并缓存 `from+msgId`（默认 256 条、TTL 30s）抑制重复 `onMessage` 且重发 ACK；发送端在 `prune(now)` 中按 `ackTimeoutMs`（默认 200ms）最多重传 `ackMaxRetries`（默认 3）次，耗尽计 `reliableTimedOut`，收 ACK 清除并计 `reliableAcked`，`peer-down/detach` 取消计 `reliableCancelled`，超过 `reliableMaxPending`（默认 64）拒绝计 `reliableRejected`；未知/畸形 ACK 分别计 `unknownAcks`/`invalidFragments`；默认关闭，需调用方持续 `tick/prune`（测试覆盖 ACK 清除、丢 ACK 重传、重复抑制、有界超时、peer-down 取消与上限拒绝） |
| WebRTC/relay 链路断开或重置 | `PartyMesh` `link open=false` / `reset` / `bye` / `peer-left` | 清空该 peer 未完整重组缓冲、取消其 reliable 待确认项并触发 `peer-down`；链路重开触发 `peer-up`；未启用 reliable 时普通链消息不会自动重传或自动发 `SYNC_REQ`：直接使用 `MeshChainTransport` 需上层在 `peer-up` 后调用 `requestSync` 重启分页同步、对 Done 节点调用 `retryFinality(peerId)` 重启 finality 推送；使用 `MinerRuntime` 时默认在 `peer-up` 自动执行这两类动作（`syncOnPeerUp`/`retryFinalityOnPeerUp` 可关闭），且启动前收到的 `peer-up` 默认排队去重、`start()` 后补发（`replayPeerUpOnStart=false` 可关闭）；`PartyMesh.subscribe()` 允许适配器与原 `onEvent` 并行订阅（测试覆盖） |
| 矿工错过终局 / Done 后迟到消息 | 仅有最终 EndBlock 或恢复后补拉 | 未执行到最终 tip 的节点收到凭空最终 EndBlock 按 `stale` 拒绝（不跳过链）；落后矿工通过 `requestSync`/`makeSyncReq` 从 Done 矿工分页拉取缺失区块（默认每页 16 块，末页附 `endBlockFinal`），逐页验证续拉并进入 `Done`；`MinerRuntime` 在未完成节点的 `peer-up` 自动发起 `requestSync`（已有等待中的同步则跳过）；Done 节点主动向所有 peer 定向推送最终 EndBlock 并等待签名 Done 心跳或同结果 ≥3 签 EndBlock 确认；Done 节点对迟到部分 EndBlock 单播回发最终块，迟到投票/输入/区块头/同步响应只计 `dropped.late`，冲突终局块记 `conflicting_endblock_after_done`（测试覆盖） |
| Done finality 推送丢包/peer 离线/节点重启 | outbox `pending/exhausted`、存储快照、重连 `retryFinality` | 每 peer 在 `finalityRetryMs`（默认 120ms）后重试，最多 `finalityMaxAttempts`（默认 4）次，耗尽置 `exhausted` 并停止自动发送；`finalityStorage` 落盘快照，节点重建进入 Done 时恢复 attempts/delivered/exhausted/nextAttemptAt（已送达 peer 不重推）；链路恢复（如 `peer-up`）调用 `retryFinality(peerId?)` 重置未送达 peer 并立即尝试一轮（`MinerRuntime` 默认在 Done 节点的 `peer-up` 自动调用）；对端收到重复最终块回签名 Done 心跳，双向确认后收敛（测试覆盖耗尽重连、离线同步后双向确认、存储损坏/异常隔离） |
| 账本不可用/拒付 | HTTP 错误/超时 | 可审查但无法篡改数额；矿工内存奖励保留直到合法 EndBlock 提交；客户端可离线上报证据 |

## 16. 攻击面与防护

| 攻击 | 防护（文档 §16） | 实现情况 |
| --- | --- | --- |
| 后手偷看输入 | commit-reveal（I3） | `TX_COMMIT` 先于 `TX_REVEAL` 窗口；`MinerNode` 揭示窗口校验承诺 |
| 重放旧输入 | session_id + epoch + nonce 绑定签名 | 签名 preimage 全绑定；矿工每玩家每 epoch 仅接受一条 commit/reveal，重复/过期丢弃计数 |
| 伪造玩家输入 | Ed25519 验签 | 协议全消息验签；`TX_REVEAL` 校验承诺一致性 |
| 矿工伪造 state_root | 其余 3 票否决，提案失败并轮换 | 非 proposer 独立重放执行，REJECT；`view` 轮换；测试覆盖伪造状态根与坏签名 |
| 3 矿工串谋 | 混合提名 + 质押 + 一实体一席，压 r<5% | `miner-select.js` 强制约束 + 加权抽签 + 攻击概率模型；实际池规模与保证金由运营配置 |
| 矿工窥牌 | 手牌哈希承诺（I6） | 初始状态仅哈希槽位；Merkle proof 开牌；测试覆盖初始状态无明文与伪造 proof 拒绝 |
| 女巫攻击 | 实名 + 保证金 + 实体去重 | `minStake`、pubkey/account/ASN 去重、玩家排除；实名/KYC 属运营/账本接入层（未在本仓库做真实身份核验） |
| 垃圾消息 DoS | 每玩家每 epoch 仅一条；消息大小上限 | 矿工去重计数；`ledger-http` 请求体上限 1MB；真实网络 QUIC/限流待接入 |
| 作弊误判 | 滑动窗口：单次告警、连续 5 次审计 | `playerStreaks` 连续 5 epoch 触发 `player_audit_triggered`；客户端连续 5 次不一致触发 `anomaly/auditTriggered` |
| 重复结算/双花奖励 | 账本幂等键 + 状态机 | WAL 持久化 + 同 key 不同 EndBlock 拒绝；测试覆盖 |

残余信任假设：4 矿工中 2 恶意可致僵局（liveness 损失），3 恶意可伪造状态根（因 QUORUM=3）；混合制 + 质押 + 实体去重把 3 恶意概率压到 r² 量级，但不为 0。回合制依赖输入时序，v1 无 ZK 隐藏手牌查看类机制。

## 17. 性能预算与参数调优

| 指标 | 数值 |
| --- | --- |
| BlockHeader / Vote / TX_COMMIT / TX_REVEAL（空 payload）/ EndBlock（3 签） | 214 B / 120 B / 119 B / 105 B / 291 B |
| 单节点每 epoch 上行估算（`estimateEpochBandwidth({k:5,payloadBytes:8})`） | 1318 B（含 commit+reveal×2、header、4 votes、均摊 heartbeat、10% 帧开销） |
| 5 epochs/s 带宽估算 | ≈52.72 kbps（落在文档 50–60 kbps 预算内） |
| 窗口内 Tx 补齐开销 | 矿工环 gossip 每个被接受的玩家 tx 初始向下一矿工转发 1 份，窗口内最多再重传 3 次（最坏每 tx 4 份定向发送：每矿工每 epoch 最多 2 commit + 2 reveal，即单节点每 epoch 最坏 16 份小消息；正常无丢包时仍会按计划重传并被接收端去重，属有界冗余，不采用全量广播避免 3× 扇出放大） |
| PartyMesh 封装开销（默认） | 2048B 原始片 → 4096 hex 字符 + JSON 信封 ≈4.2KB，低于默认 `maxSignalBytes=16KB` 与 `maxRelayBytes=32KB`；默认单消息上限 256KB=128 片；链层 `SYNC_RESP` 默认按 16 块/页分页（`syncPageSize` 1..256 可配，单页 payload ≤256KB），由 `requestSync` 单飞续页并提供有界重试；每页经信令 relay 仍受每 peer `signal` 20 次/秒令牌桶限制（例如 128 片约 6.4s），默认小页显著降低单帧等待；适配层不分页且不改变链消息内容与确定性 |
| PartyMesh ICE 重探测开销（默认） | 每 guest 每 `iceReprobeMs`（默认 30s）触发 1 次轻量检查：relay 回退时最多 1 次直连 `offer/answer` 信令交换；TURN 中继链路仅调用 `getStats()` 并原地 `iceRestart` 重协商（不重建 DataChannel、不触发链路断开/重同步）；host 与 `forceRelay`/`?relay=1` 不动作，`stop()` 清理定时器；定时器句柄在 Node 下 `unref()` |
| Done finality outbox 开销 | 每个 Done 节点初始向 3 个 peer 各发 1 条最终 `EndBlock` 定向单播（3 签 291 B；4 签 356 B），无确认时最多重试 `finalityMaxAttempts` 次（默认 4，即每 peer 最多 4 条、每节点最坏 12 条 ≈3.5–4.3 KB）；确认心跳 121 B；每条发送/确认写一次 JSON 快照（含最终块 hex 与 peer 状态，默认 <1 KB，取决于签名数）；不新增消息类型，不影响逐局确定性 |
| MeshChainTransport reliable 开销（可选，默认关闭） | 每个可靠分片 JSON 仅多 `,"a":1`（4 字符）；ACK 控制信封约 50 B（未签名传输提示）；每 peer 待确认项上限默认 64、去重缓存默认 256 条/TTL 30s、重传最多 `ackMaxRetries`（默认 3）次；仅在显式启用 `reliable` 时产生，默认关闭不影响旧路径、带宽估算与逐局确定性 |
| 房间链演示模式开销（`?chain=1` / `?chain=1&duel=1`） | 仅在客户端显式开启且房间在线 ≥4 人时启动；每次首次/前 4 矿工名单变化在本机生成创世（纯 JS Ed25519 6 签 + 4 验签）实测约 160ms（本机），随后 `autoTick` 100ms 驱动 `MinerRuntime`；默认创世 `heartbeatTimeoutMs=1200` → 每 400ms 每活跃矿工 1 次心跳签名 + 3 次验签（CPU 主要开销），4 节点间心跳/ACK 信封为小包；`?chain=1` 不提交玩家交易/无区块/无账本结算；`?chain=1&duel=1` 的 2 个玩家座位节点在每个 epoch 由 `DuelMatchBridge` 发送 TX_COMMIT + TX_REVEAL（每阶段最多 4 次、间隔 90ms，`__chainTx` 信封约 2×原始 hex + 30B；空 payload 时 commit 119B+信封 ≈ 270B，reveal ≥105B+信封），4 矿工按 `ROOM_DUEL_PARAMS`（k=4、Wc/Wr=400ms）出块（测试房间典型 5 块）并在 Done 生成含 `rewards`/`headersHex` 的 JSON 结算载荷（单份约数 KB，取决于区块数与奖励明细）；账本激活/结算由 Node `room-ledger.js` 显式调用，浏览器不做托管/记账；未开启 `?chain=1` 时动态加载前零开销 |
| 浏览器运行时 / 静态链产物 | `MinerRuntime` 默认无内置定时器/线程，仅在 `start/tick` 与 `peer-up` 驱动状态机；可选 `autoTick=true` 启用 `setInterval` ticker（`tickIntervalMs` 默认 50ms，Node 下 `unref()`），回调异常计 `timerErrors` 不扩散；`onTick` 回调异常计 `tickCallbackErrors` 并隔离；`deploy-site/chain/` 仅复制 19 个浏览器安全链模块（不含 Node crypto/账本/模拟器/`room-ledger.js`），无 `node:*` 运行时依赖；`keys-pure.js` 用 BigInt 实现 Ed25519/SHA-512，参考测试中 4 节点、`k=2` 的纯 JS 签名/验签完整对局约 4.5s（本机），自动对局测试 4 节点 `k=4` 约 5.6s（本机），明显慢于 Node 原生 OpenSSL，生产或高吞吐场景应注入 `sign/verify` 回调（如 WebCrypto/原生扩展）而不改变协议与确定性 |
| 瓶颈 | RTT 次数，非带宽 |
| TURN 占比阈值 | `EpochTuner.stats().turnShare > 0.3` → `shouldDegrade=true` |

调优流程（`EpochTuner`）：每 epoch 埋点 `wcActualMs / wrActualMs / tVoteQuorumMs / tEpochMs / oneWayMs / transport`；统计 `ewmaOneWayMs / p99OneWayMs / turnShare / recommendedWindowMs`；`recommendNext()` 按 `W=clamp(1.5×EWMA,20,150)` 与公式反算下一局创世参数；局中只调用 `adaptWindow` 调窗口不调 K。`chain-determinism.mjs` 实测 1000 局（k=4，salt=ci）耗时约 5s（本机 Windows），产生 8202 epochs / 32808 frames，digest 见 §18；同参数无头 Chrome（Web 运行时）实测约 4.9s，digest 相同。

## 18. 测试与验收

自动化测试（`tests/chain-*.test.mjs`，`npm test`/`npm run test:chain` 均会执行）：

| 文件 | 覆盖 |
| --- | --- |
| `chain-crypto.test.mjs` | Blake3/Ed25519/ChaCha20 官方向量；canonical bytes；Q32.32 定点与三角；Merkle/卡片承诺/分片根；定长消息布局与签名域；EndBlock 部分签名合并；FeeRecord+genesis 往返；sync/heartbeat；params 场景公式/窗口 clamp/回合制/调优器 |
| `chain-core.test.mjs` | 初始状态仅哈希且确定（I6）；分片根定位；出牌/抽牌/过牌/伪装 proof 拒绝/非当前玩家输入忽略；K 帧脚本；畸形 payload 转空输入与违规；完整确定性决斗与重复根一致；卡牌效果定点确定性 |
| `chain-consensus.test.mjs` | 单/多 epoch 确认、proposer 轮换、客户端校验；完整决斗到 EndBlock；1 矿工离线 view 1 + SYNC 补齐；2:2 僵局轮换；恶意 proposer 伪造根/坏签名被 REJECT；observeOnly 只存证不投票；missing/invalid reveal 违规；伪造手牌 proof 丢弃+连续 5 次审计标记；vote blackout → FrozenAudit(result=1) 已确认奖励保留；回合制快速路径；心跳/离线检测/自适应窗口 K 固定；SYNC 篡改逐块拒绝；矿工环 gossip 补齐（P0/P1 各 3/4 玩家直连 commit+reveal 丢包由环内传播补齐并确认原输入）；有界重传补齐矿工间链路首次 commit/reveal 丢包（`gossipRetransmits` 计数）；Done 后控制面与迟到消息（`dropped.late`、心跳更新、部分 EndBlock 触发单播回发最终块、同字段重复计数、冲突字段记 `conflicting_endblock_after_done` 且状态不变）；断线矿工通过 Done 矿工的 `SYNC_RESP`（blocks+`endBlockFinal`）追平至 Done（链长在默认 16 块/页内为单页；多页分页与重试由 `chain-sync.test.mjs` 覆盖），且不匹配本地 tip 的最终 EndBlock 被 `stale` 拒绝；Genesis 启动 barrier（4 矿工心跳齐到后在 `barrierSettleMs` 后统一进入 epoch 0 CommitWindow 并完成首 epoch；单矿工分区超时无 quorum 立即释放且不拖住在线 3 人）；相位错位缓冲（玩家 commit+reveal 在 CommitWindow/Genesis 早到均缓存并在 RevealWindow 重放且无违规；proposer header+vote 在其余矿工仍处 RevealWindow 时早到均缓存并在 VoteCollect 重放，全员确认 epoch 0 且零 faults/violations/divergences/invalid） |
| `chain-transport.test.mjs` | `MeshChainTransport` 大消息分片与乱序/重复重组、空消息、非链消息忽略；host 广播/guest 定向扇出路由、DC/relay 计数、未知/自身/超大目标与非法输入、发送失败后队列恢复；畸形/恶意分片（版本/编号/长度/hex/空片/越界/元数据冲突/总量不符）拒绝、在途上限驱逐、TTL 过期；link close/reset/peer-left/bye 清理与 `peer-down/peer-up` 事件；真实 `PartyMesh.subscribe()` 事件分发与 reset 清理、detach/attach、真实 genesis 二进制经 relay 事件重组往返；可靠模式（`a:1` 分片、ACK 信封匹配/未知/畸形、ACK 丢失后的 `prune` 重传、接收端 `duplicateDelivered` 重复抑制并重发 ACK、有界重试耗尽超时、可靠广播按目标独立跟踪与 `peer-down`/detach 取消、单次 `send` reliable 覆盖、`reliableMaxPending` 上限拒绝、选项/参数校验） |
| `chain-sync.test.mjs` | SYNC 分页协议元数据编码/解码与非法 `epoch/maxBlocks/more/nextEpoch/endBlock/页大小/超大 payload` 拒绝；`syncPageSize/syncMaxRetries/syncRetryMs/syncMaxPages` 选项校验与默认值、`syncState()/stats()` 计数；Done 矿工按 `syncPageSize=4` 钳制大 `maxBlocks` 并单飞续页拉完 11 块 + 末页 EndBlock 至 Done（页大小/续页请求数/响应数/`syncRetries/syncFailures`）；丢请求与丢响应后的有界重试并完成剩余分页；重试耗尽记 `retry_exhausted`、暂停/失败状态与后续 `requestSync` 重启恢复；恶意分页（`nextEpoch` 不匹配、非末页携带 `endBlock`、超过 256 块、坏块头）在应用前/失败时关闭且不污染链/EndBlock，旧版无分页字段整包响应仍可补齐 |
| `chain-finality.test.mjs` | `FinalityOutbox` 选项校验、逐 peer 定向推送、按 `retryMs` 有界重试、耗尽后停止、`ack/retryPeer` 与发送/存储异常计数；同步 storage 快照重启恢复（per-peer attempts/delivered/exhausted/nextAttemptAt 与聚合 attempts/retries）、外来/损坏快照忽略、存储读写异常不阻断发送；Done 矿工自动创建 outbox 主动推送最终 EndBlock 并经签名 Done 心跳/重复最终块互认收敛、`finalityState()/stats()` 计数与 miner 级持久化 key 恢复幂等；分区丢包下重试耗尽/`retryFinality(peerId?)` 重连恢复；离线矿工经 SYNC 追平后 reciprocal push + heartbeat ack 收敛全部 outbox；`finalityPush=false` 保留旧控制面与部分 EndBlock 单播回发 |
| `chain-pure-crypto.test.mjs` | `keys-pure.js` 纯 JS Ed25519：RFC 8032 向量 1/2/3、伪造签名/消息/公钥/非 canonical S/坏 hex/null/类型错误拒绝；5 个 seed × 13 个长度（0..1024，含 SHA-512 多块边界 111/112/127/128/129/255/300）与 Node `keys.js` 公钥/签名逐字节一致并互验；`makeSigner`/`generateKeyPair` 注入随机源与 Node 互操作 |
| `chain-runtime.test.mjs` | `MinerRuntime` 参数校验（含 `autoTick/tickIntervalMs/replayPeerUpOnStart` 类型与范围）、纯 JS 签名/验签默认注入与 `sign` 覆盖、`peer-up` 早于 `start()` 去重排队并在 `start()` 后补发 `requestSync` 及 `peer-up-replay` 事件、`replayPeerUpOnStart=false` 不补发、`peer-down` 移除排队项、`clock()` 非法值、`onEvent` 异常隔离与 `eventErrors`、可选 `autoTick` 真实定时器推进 `node.now`/`timerTicks` 与 `close()` 停止、坏 clock 计 `timerErrors` 而不崩溃、`transportOptions` 透传 reliable 选项、`close()` 后 `send/tick/start` 行为；4 个 runtime 仅用纯 JS Ed25519 + JSON 链信封网络 + 内存存储完成完整对局（k=2），全节点 `Done`、每 peer finality `delivered=3/pending=0/exhausted=0/pushes=3`、快照/传输统计正常且信封 <8192B；3 在线 + 1 离线矿工由在线方跑完 `Done`，离线方启动并逐个开启链路后在线 Done 矿工 `peer-up` 自动 `finality-retry`，离线方自动 `sync-requested`（等待中再 `peer-up` 记 `sync-busy`）、分页 SYNC 追平至 `Done` 并双向 finality 全部 `delivered=3`，各节点 `tipHash` 与解码后 EndBlock 字段一致；`miner-runtime/keys-pure/room-chain/client/duel-match/player-envelope` 相对 import 闭包无 `node:`/require/动态 import，运行 `build-site` 到临时目录验证 19 个浏览器安全链文件复制、排除 `keys.js/simulation.js/ledger.js/room-ledger.js`，并在 ESM 环境中动态导入复制后的 `keys-pure/miner-runtime/room-chain/duel-match/player-envelope` 完成签名验签、创世构造及自动对局玩家 commit 生成与验签 |
| `chain-room-session.test.mjs` | 房间创世确定性（peer 乱序/重复、跨客户端 genesis/session 一致、4 签创世与 2 笔手续费验签、<4 等待、不同 room 变化、5 peer 取前 4、参数/输入校验）；玩家席位映射（`playerPeers` 前 2 矿工 peer、`playerForPeer/keyPairForPlayer`、等待状态无玩家）；`RoomChainSession` 等待→active→前 4 变化重建（旧 runtime 关闭）→观察者→<4 回到等待→`close()` 幂等、`autoStart=false`/手动 `tick`/可选 `autoTick` 定时器停表、构建/运行时错误与回调异常隔离；4 个 fake `PartyMesh` 节点通过真实 `MinerRuntime`/`MeshChainTransport(reliable=true)` 收发并验签心跳、`lastSeen` 更新、可靠 ACK `acksSent/acksReceived/reliableAcked>0` 且无超时；信令服务 `/chain/room-chain.js` 200 且 `keys.js/ledger.js/room-ledger.js`/路径穿越 404；页面 `main.js`/大厅/对局 UI 懒加载接线、`?chain=1&duel=1`/`__P2P_DUEL_MODE__` 解析与共享 allowlist（19 文件）静态断言 |
| `chain-duel-match.test.mjs` | 玩家信封严格校验（v/小写偶数 hex/空/超长/畸形/null 输入拒绝，独立于 `__chainMsg`）与 allowlist；`DuelPlayer` 计划/确定性 nonce 与签名 `TX_COMMIT/TX_REVEAL`/commit hash 一致性/纯 JS 验签、错误区块与坏 EndBlock 隔离、参数校验；`MinerRuntime onTick` 调用顺序、类型校验、回调异常计 `tickCallbackErrors` 且隔离；直接模式（`commitReveal=false`）`DuelMatchBridge` 只发 reveal、`retryMs` 限频、`maxPhaseSends=4` 上限与重试计数、座位错误抛错；`RoomChainSession autoMatch` planner 异常隔离、非法 `matchOptions` 进入 `errors`、观察者无 `match/localPlayerId`；4 个 `RoomChainSession` 通过 LocalMeshNet 以 `?chain=1&duel=1` 等价参数完成自动对局：所有矿工进入 `Done`、stateRoot 一致、无 faults/violations/divergences/非法丢弃，所有节点收到并注入玩家 TX，验证者 bridge `blocksApplied/commitEpochs/revealEpochs` 与链高一致、无 mismatches/errors、EndBlock 验签 ≥3；玩家节点结算载荷语义字段一致且均验签通过；`LedgerService` 通过 `activateRoomLedgerSession` 激活（escrow=12000）、`settleRoomLedgerSession` 结算 `totalReward='500'`、escrow 剩余 11500、重放幂等 `duplicate=true`（含另一玩家节点签名子集可能不同的 sp1 载荷仍返回 duplicate 并保留原 `endBlockHash`），重复/非法 sessionId、篡改奖励金额或区块头均被拒绝；`chain-duel-match.test.mjs` 另覆盖 4 节点 `RoomChainSession` 预置真实 `PartyInputFeed` 队列自动对局：所有玩家帧消费真实输入（零 fallback、render/turn 来源均命中）、矿工零 violations/faults/divergences、链高/状态根一致且结算载荷相同，closed session 拒绝输入；`chain-party-input.test.mjs` 覆盖真实派对输入适配（见下） | `
| `tests/mesh.test.mjs`（原游戏套件，仅 `npm test` 执行） | `planBroadcast` 广播策略；`candidatePairIsRelay()` 选中/nominated 候选的 relay 判定与普通对象输入；`PartyMesh` ICE 30s 重探测：guest relay 回退时定时重发直连 offer 与 `stop()` 停表、TURN 中继 open 链路原地 `restartIce`/`createOffer({iceRestart:true})` + host 在现有 PC 上回答且保留 DataChannel/不重建 link、随后直连候选仅跳过、host 正常新 offer 路径仍重建 link、`getStats`/restart 失败计数并回退 fresh offer、参数校验（`false`/0 禁用、负数/Infinity/非数字抛错）、host 跳过与 `forceRelay`/0 无定时器及无周期性重发 |
| `chain-ledger.test.mjs` | 开局扣费/托管、结算奖励与手续费、信誉+1、幂等重放不重复支付（精确字节、3/4 签等有效签名子集变体）、残缺/冲突变体拒绝（`BAD_END_BLOCK_SIGS`/`ALREADY_SETTLED`）、等价变体跨 WAL 重载与旧 WAL 字段回退、错奖励根/错手续费/坏签名/断链/坏 header 拒绝且状态不变；`requestSession` 外部 `sessionId` 校验（非法 `BAD_SESSION_ID`、重复 `SESSION_EXISTS`）；审计冻结 result=1 零奖励结算及非零 lastEpoch 无 header 拒绝；托管不足拒绝；账户/质押/罚没；玩家违规标记不扣币且幂等；WAL 重载一致与追加事件；HTTP 全路由/鉴权/权限/404/违规上报/重复结算幂等；取消/过期退款（pending/active 原子退款、幂等、已结算拒绝、WAL 重载、`expireSessions` 双 TTL、HTTP cancel 与 maintenance 路由）；FrozenAudit 仲裁（资格校验、open/propose/timelock/cancel/重开 attempt+1/finalize、分配校验与参与者限制、幂等与终态、WAL 重载/备份校验、HTTP admin 路由与错误码）；审计聚合/回调/5 连阈值/账本幂等上报；WAL 备份清单/摘要校验/完整重放/恢复/篡改拒绝 |
| `chain-selection.test.mjs` | 混合提名 2+2、seed 公式确定性、单方改 nonce 改 seed、按公钥 hex 提名；质押门槛、一实体一席（公钥/支付账户/ASN）、玩家与其账户排除、重复提名拒绝、候选不足；连续提名冲突边界（≤3 允许，第 4 次拒绝/剔除，自定义 maxConsecutive）；信誉+质押加权抽样频率；攻击概率表；双签证据校验与账本罚没联动 |
| `chain-client.test.mjs` | 顺序逐块校验与节点 tip 一致、重复跳块、gap 触发 needsSync 后 syncFromBlocks 补齐；payload/commit/签名篡改拒绝并停止同步保留前缀；proposer/prev_root/state_root 错误处理；预测本地渲染/回滚/确认时丢弃预测；连续 5 次不一致触发 anomaly/onAnomaly 且之后好块仍可应用；1 矿工离线 view=1 `(epoch+view)%4` 校验 |
| `chain-replay.test.mjs` | replay 构建/JSON 往返/verify 全链路；创世、块 payload/签名/伪造重签 state_root、EndBlock 签名/rewards_root/total_fee 篡改拒绝；fork 定位首分叉 epoch 并给出差异分片（非占位）；同链/长度分叉/创世分叉/无效链；parse 各种非法/超大/超多块；CLI verify/fork 退出码 0/1/2 与 JSON |
| `chain-kcp.test.mjs` | 段编码/解码与参数校验（DATA/ACK、bad magic/conv/截断/非法分片、maxMessageBytes 解析）；`KcpSession` 丢包/乱序/重复 router 下自动重传、双向 ACK、RTO 自适应与全部消息原样有序交付；重复 DATA 重发 ACK 不重复交付、超 `maxRetries` 后 `onGiveUp` 且不再发送；`KcpMesh` + `MeshChainTransport` 经有损/重复/乱序数据报链路分片往返 4300B 消息且 ACK/重传/重复段/链路事件计数正确、未知目标拒绝、畸形 JSON 计数、close 后拒绝发送 |
| `chain-raft.test.mjs` | `raft.js` 3 副本选举/日志复制/持久化重启重放/追平与关闭拒写；少数派 leader 无法提交、多数派 term 2 选新 leader、heal 后冲突日志截断覆盖、旧 pending 以 `LEADER_CHANGED` 拒绝、三节点日志/应用一致；单节点集群立即提交与参数校验；`encodeValue/decodeValue` 与 `nowMs` 注入；`RaftLedgerReplica` 3 副本账户/存款/质押/罚没/`requestSession` 确定性 sessionId/过期退款/失败校验确定性/重启重放/非 leader 拒绝；`GatedStorage` 验证 `saveMeta` 完成前不发投票响应/存储失败中止选举且不投票不 RPC；假 PostgreSQL wire server 验证 cleartext/MD5/SCRAM-SHA-256 登录、错误密码、SSL 拒绝、Simple Query 结果与错误后连接可用、查询超时断连重连；`sqlQuote/sqlIdent` 与客户端参数校验；`PostgresRaftStorage`（内存 SQL client）建表/load/saveMeta/append/覆盖/truncate/重开/副本隔离/参数校验/损坏日志检测/单引号转义/快照表写入与日志压缩过滤；3 副本 `RaftLedgerReplica` + `PostgresRaftStorage` SQL 后端提交（noop+账户+存款、失败 apply 占日志槽）与下一操作一致；read-index 在新 round 多数派确认后返回 `commitIndex`、单节点立即返回、分区无 quorum 超时 `READ_TIMEOUT`、恢复后可写/可线性一致读、close 拒绝 pending read、`waitApplied` 关闭拒绝与参数拒绝、`readTimeoutMs` 校验；`forwardToLeader` 无 leader 不转发、follower 写转发成功且统计/副本一致、转发失败不提交且计 `forwardFailures`、切主后转发新 leader；`createLedgerHttpServer` 异步写转发（`POST /accounts` 201）、鉴权 403、`linearizableReads:true` 的 leader GET 触发 read-index、无转发 follower 写/线性一致 GET 返回 421 + `X-Raft-Leader` + `error.leaderId`、follower 本地 GET 200、`/health` 返回 Raft 角色/leader/pendingReads；Raft 快照与日志压缩（`takeSnapshot` 工厂锁内按 index/term 捕获、压缩后重启 `applySnapshot`+尾日志重放、非法/不可序列化快照与无 `saveSnapshot` 存储拒绝、损坏快照索引连续性检测）；3 节点 `InstallSnapshot`（滞后 follower 经 read-index 的 `install_snapshot` 携带 readIds 追赶并通过回显确认多数派、恢复后接受尾日志、重启 leader 从存储快照再次下发 `InstallSnapshot`）；`RaftLedgerReplica.snapshot()` 恢复账本事件/滞后副本经快照追平/错误 `ledgerSeed` 以 `BAD_SNAPSHOT` 拒绝 |
| `chain-raft-deploy.test.mjs` | `FileRaftStorage` meta/log/snapshot 原子持久化、重开、截断与损坏 JSON 拒绝；`parseRaftPeerList` 单节点/多节点/裸 self id/重复/缺失 URL/不含 self 校验与 `RaftHttpTransport` 缺失 peer/坏消息拒绝；Raft 快照备份清单签名/摘要/尾日志重放/统计核对/恢复 WAL/覆盖保护、篡改摘要拒绝、重算摘要但不重签被 Ed25519 签名拒绝、错误 seed `SEED_MISMATCH`、损坏日志连续性拒绝；`LedgerHttpClient` 421 `X-Raft-Leader-Url`/`leaderId`+`peerUrls` 映射/307 Location 自动重定向（保留 method/body/admin token）、`maxRedirects` 上限与已访问 URL 防环；`createLedgerHttpServer` follower→leader 写代理（`X-Raft-Proxied-By/Hop`、admin token 本地拒绝、`proxyToLeader:false` 时 421 + `X-Raft-Leader-Url`/`error.leaderUrl`、`/raft/snapshot` 非 Raft 400、`/raft/backup` admin 403、`/raft/message` 非 Raft 404）；默认 `chain-ledger-server.mjs` 无 `P2P_LEDGER_MODE` 以 Raft + file 存储启动、周期自动快照、重启从快照/尾日志恢复；真实 3 进程集群经 HTTP RPC 选举复制、从 follower 用客户端 421 自动重定向写账户、`/raft/snapshot`、从 follower 运行 `chain-ledger-backup.mjs raft-backup` 自动重定向生成签名清单、`verify` 与 `restore` WAL 余额核对、Raft RPC cluster token 403/坏请求 400 |
| `chain-party-input.test.mjs` | `PartyInputFeed` 输入归一化/按钮位掩码（left/right/up/down/action → 0..31）/非法输入拒绝/有界 FIFO 溢出丢最旧/统计与 peek/take/clear；`choosePartyInputCandidate` 各 op 映射（roll 默认、shopBuy 优先 draw、useItem 按 BLAKE3 选 play、mgInput 按 mask+mgIndex+frame 选）；`planEpochPayloadsWithPartyInputs` 空输入回退记录、真实输入 usage 计数与确定性、双方独立真实输入组合后无非法帧、4 矿工接受真实输入产生的 epoch 且状态根一致；页面 main.js/lobby.js/online-session.js `onInput` 接线与浏览器 allowlist 静态断言 |
| `chain-integration.test.mjs` | `runChainDemo` 端到端全断言（8 席位池混合选 4、创世、6+ epoch 决斗、EndBlock 签名数、账本结算/托余额/手续费/幂等、审计上报 0 条、客户端零差异、replayCheck、托管不足拒绝）；demo CLI 与 `examples/chain-demo-replay.json` 校验；determinism CLI 重复运行同 digest（core+consensus）且换 salt 不同；`chain-ledger-server` CLI 启动/health/鉴权/账户 WAL 落盘/优雅停止；`chain-ledger-backup` CLI backup/verify/restore/--force/篡改检测/退出码 |

无头浏览器完整对局 E2E（`scripts/e2e-chain-duel.mjs`，`npm run e2e:chain`，不占用 `node:test` 计数）：启动真实 `server.js`（随机空闲端口、`127.0.0.1`、随机 `P2P_SECRET`、`P2P_LOG_LEVEL=warn`）与 4 个独立无头 Chrome/Edge（独立 profile/CDP 端口；`CHROME_PATH`/`BROWSER_PATH` 可覆盖；Node <22 无全局 WebSocket 或无浏览器时打印 `SKIP` 并退出 0）。主机打开 `/?chain=1&duel=1` 建房，3 个访客通过 `/?chain=1&duel=1#room=<CODE>` 加入；断言 4 页 `active`/`autoMatch`、4 个唯一矿工席位、同一 `sessionId`/`genesisHash`、2 个玩家席位；等待真实页面自动对局完成（默认超时 180s，`E2E_CHAIN_TIMEOUT_MS` 可调）。逐页断言 `Done`、链高/`stateRoot` 一致、`errors/callbackErrors=0`、矿工零 `faults/violations/divergences/invalid`、玩家桥接 `mismatches/errors/revealsSkipped=0` 且 `blocksApplied=commitEpochs=revealEpochs=chainLen`、玩家广播签名 commit/reveal 信封并经 EndBlock ≥3 签验签、UI 徽标显示完成文案与 `链高 <n>`（矿工页 `Done`，玩家页 `对局结束`）、矿工页无玩家 bridge、4 页无未捕获 JS 异常/`console.error`。从两个玩家页提取 `settlementPayload()`，在 Node 重建同一 `buildRoomChainSession({roomId,peerIds,params:ROOM_DUEL_PARAMS})` 校验 `sessionId`/区块头数量/末 epoch/结果/胜者/奖励一致，用 `decodeEndBlock`+`verifyEndBlock`+`pureVerifyBytes` 验签并断言两玩家 EndBlock 共享同一 95B 签名前像；在临时目录创建 `LedgerService`，`activateRoomLedgerSession` 激活后首次 `settleRoomLedgerSession`，再用第二玩家载荷重放并验证 `duplicate:true`、原 `endBlockHash` 保留、`totalReward` 与 `escrowRemaining`（budget `rewardPerEpoch*120` 减去奖励）一致。失败时输出每页 `readChain`、节点 faults/divergences/lastSeen、mesh/transport 统计与 `/api/health`。

验收阶段对照：

| 阶段 | 文档内容 | 当前状态 |
| --- | --- | --- |
| 0 | 确定性回放：三端 1000 局 `state_root` 零差异 | CI 的 `lockstep-chain-determinism` 矩阵（ubuntu/windows/macos）跑 Node `--games=1000 --k=4 --salt=ci --consensus-games=1 --expect=<core> --expect-consensus=<cons>`；主 job 追加无头 Chrome 步骤 `scripts/chain-browser-determinism.mjs` 在浏览器 Web 运行时跑同 1000 局并断言相同 core digest。本机实测 Node 与 Chrome 均得 core digest `06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d`，consensus digest `5f73d7a14d2d5b51ac317f4254c0df04fbca39dfab3e38cfbd0e4bb6b0591c33`。Android 原生/WebView 自动化门禁尚未接入（WebView 可直接加载同一纯 JS harness，但本仓库无 Android 宿主） |
| 1 | 双人直连：打洞成功率 >85%，RTT P95 <80ms | 既有派对游戏有浏览器 WebRTC/信令/STUN；`MeshChainTransport` 已把链二进制消息接入 `PartyMesh` DataChannel/relay，无头 4 浏览器 E2E `scripts/e2e-chain-duel.mjs` 已在真实 `server.js` + 真实页面走通自动对局到 EndBlock 与 Node 账本结算；KCP1 风格 ARQ 分支已提供（`kcp.js`，非 TLS/QUIC 1），QUIC/TLS1.3 仍未实现，真实跨网络打洞成功率/RTT P95 指标待多网络环境联调 |
| 2 | 4 矿工只存证不投票两周，分歧日志可分三类 | `observeOnly` 模式与 `classifyDivergence`（network/determinism_bug/cheat）已实现并模拟测试；两周线上观察需真实部署 |
| 3 | 开启实时 BFT：2:2 僵局率 <5%，轮换稳定打破 | FSM + 投票 + view 轮换 + FrozenAudit 已实现并测试（2:2/黑屏/离线/恶意 proposer）；真实网络僵局率需阶段 1 部署后实测 |
| 4 | EndBlock 结算：账本路径可用，奖励与手续费可复算 | 已实现并用 `chain-ledger.test.mjs`、`chain-integration.test.mjs`、HTTP 测试验证 |

## 19. 适配边界

| 类型 | 结论（文档 §19） | 说明 |
| --- | --- | --- |
| 卡牌、战棋、象棋、桌游、慢格斗 | ✅ 适合 | 本仓库 `DuelCore` 为回合制卡牌决斗参考实现；回合制可用 `turnBased=true` 省略 commit-reveal |
| 10–20Hz RTS | ⚠️ 需 K≥4 批量出块 | `core.js` 的 K 帧批量执行与 `computeK` 支持；输入预测按客户端回滚处理 |
| MOBA、FPS、赛车、60Hz 动作 | ❌ 架构层面不可行 | 200ms 级 epoch 与 commit-reveal 延迟无法满足 60Hz 精确反馈 |

## 20. 合规与风险

- 本方案采用**纯积分制**：账本内积分不可提现、不可双向兑换法币、不可交易；不发行链上代币。若需链上资产需海外主体与不同法域架构。
- 生产运营需接入实名认证与防沉迷（当前仓库不含 KYC/实名接口）。
- 矿工保证金/罚没涉及资金托管与处置，需法务评估；当前 `LedgerService` 的 stake/slash 是记账模型参考实现，不构成合规意见。
- 文档与代码中“手续费/奖励”均为演示用整数积分参数（默认 rewardBudget=5000、feeCreate=10、feeJoin=5、rewardPerEpoch=100、minStake 默认 0 而 demo 池取 50），不代表真实货币定价。

## 21. 里程碑对照

| 里程碑 | 内容 | 产出 / 状态 |
| --- | --- | --- |
| M0 | 确定性内核 + 回放工具 | `core/fixed/rng/state/protocol/core/planner/determinism.js`、`replay.js`、`chain-replay.mjs`、`chain-determinism.mjs`、`chain-browser-determinism.mjs`；单机测试、跨 OS Node 矩阵与无头 Chrome Web 运行时 1000 局 digest 门禁完成；Android 原生运行时待接 |
| M1 | QUIC + ICE 双人直连 | 协议与模拟网络、既有 P2P WebRTC/STUN/TURN 基础设施、`MeshChainTransport`（链消息经 `PartyMesh` DataChannel/relay JSON 分片收发、重组、重连清理，以及可选 envelope 级 ACK/有界重传/重复抑制）、KCP1 风格 ARQ 数据报传输（`kcp.js` `KcpSession`/`KcpMesh`：ACK/自动重传/分片有序交付，可套 `MeshChainTransport` 接入运行时；非 TLS/QUIC 1）、`keys-pure.js` 纯 JS 同步 Ed25519、`MinerRuntime`（`MinerNode`+传输装配、纯 JS 默认签名/验签、`peer-up` 自动 `requestSync`/`retryFinality`、启动前 `peer-up` 排队补发、可选 `autoTick` 定时驱动）、`SYNC` 分页/单飞流控与有界重试、Done 后 finality 主动推送/持久化 outbox，以及 `build-site` 的 `deploy-site/chain/` 19 文件浏览器安全产物、`player-envelope.js`/`duel-match.js` 玩家交易信封与自动对局桥接（浏览器安全 `DuelPlayer`/`DuelMatchBridge`、`__chainTx` 注入与账本结算载荷）和 Node-only `room-ledger.js` 账本适配均已实现并有专项测试；既有 `PartyMesh` 已内建可配置 30s ICE 路径重探测（relay 回退重发直连 offer、TURN 中继候选原地 ICE restart 不丢 DataChannel）；页面主流程已通过 `?chain=1` 的 `RoomChainSession` 在真实房间实例化/重建/销毁 `MinerRuntime` 并在大厅/对局显示状态，`?chain=1&duel=1` 启用确定性自动对局（前 2 名矿工 peer 兼任玩家，自动 TX→区块→EndBlock→结算载荷；页面在线会话本地真实 Pummel 动作/渲染输入已可经 `onInput → PartyInputFeed → planEpochPayloadsWithPartyInputs` 安全 planner 消费，仅覆盖保证合法的本地帧且空队列回退确定性启发式，账本结算需 Node 侧显式执行），`MinerNode` 另提供可选 Genesis quorum barrier 与相位错位缓冲（`RoomChainSession` 默认开启 barrier 并以节流 tick 通知刷新页面徽标），真实页面的完整自动对局已由 4 浏览器无头 E2E `scripts/e2e-chain-duel.mjs` 验证到 EndBlock 与 Node 账本结算/幂等，**QUIC/TLS1.3 仍未实现**（KCP1 风格 ARQ 分支已提供，能力边界） |
| M2 | 矿工 FSM + 只存证模式 | `consensus.js` `observeOnly`、`classifyDivergence`、分歧日志；模拟测试完成；两周观察待真实部署 |
| M3 | 开启 BFT 投票 + 矿工选择 | `consensus.js` 完整 FSM、`miner-select.js` 混合提名/质押/罚没证据；测试完成 |
| M4 | 账本服务 + EndBlock 结算 | `ledger.js` + WAL + `ledger-http.js` + `ledger-backup.js` + `chain-ledger-server.mjs` + `chain-ledger-backup.mjs` + 全量账本/备份测试；单实例 WAL 模式保留（`P2P_LEDGER_MODE=wal`，支持自包含备份校验恢复、取消/过期退款运营接口与 FrozenAudit 人工仲裁）；默认部署已切到 Raft（`raft.js`/`raft-ledger.js`/`raft-http.js`/`raft-file.js`/`raft-backup.js`/`ledger-http-client.js`/`postgres.js`/`raft-postgres.js` + `chain-raft.test.mjs`/`chain-raft-deploy.test.mjs`：选举/日志复制/持久化/冲突截断/多数派提交/read-index/快照与日志压缩/`InstallSnapshot`/HTTP RPC/文件或 Postgres 存储/follower→leader HTTP 代理/客户端自动重定向/周期快照/签名快照备份校验与恢复 WAL），仍不含动态成员/pre-vote/leadership transfer/Postgres 连接池与事务/真实 PG E2E/生产级 TLS 与重试（见 §14.4） |

## 22. 未决项决策与能力边界

| 文档 §22 未决项 | 本实现决策 |
| --- | --- |
| 手牌哈希承诺与状态根具体改动 | 已实现：初始状态存 `deckLeaves` Merkle 叶哈希与 `hands[2][3]` 哈希槽位；`hand` 分片取前 3 槽位，抽/打/弃通过 `(card_id, nonce, merkle_path)` 开牌验证；`entities` 分片携带 `handSize/deckRemaining`；详见 §9 与 `core.js/state.js` |
| 质押金额与罚没规则数值 | 未硬编码经济参数：`selectMiners` 接受 `minStake`（demo 池使用 50 积分、质押 100 积分）；`maxConsecutive=3`；`LedgerService.slash(pubkey, amount, reason)` 支持任意金额（测试示例双签罚没 50）；生产数值需运营/法务设定后以创世参数与账本策略注入 |
| 矿工池规模与信誉加权抽样算法 | `selectMiners` 从合格池（demo 8 实体）混合提名 2 + 系统无放回加权抽 2，权重 `max(1, stake × (100 + clamp(reputation,0,100)))`，同一池按 `pubkey/paymentAccount/asn` 去重；池规模上限未硬限制（由候选数组大小决定） |
| 高奖金赛事 ZK proof-of-validity | v1 不实现（文档 §9 已判定全量 ZK 与 200ms epoch 冲突）；作为 v2 研究项保留；v1 不设计“查看对手手牌”机制 |

能力边界（明确未实现，不是隐藏缺陷）：

1. **真实网络层**：`SimNetwork` 是进程内模拟器；已新增 `MeshChainTransport`（`src/chain/transport.js`）把链二进制消息封装为 JSON 十六进制分片走现有 `PartyMesh` 的 DataChannel/relay（支持重组、资源上限、坏片丢弃与链路断开清缓冲/`peer-down`/`peer-up`），并新增浏览器安全的 `keys-pure.js`（无 `node:*` 的同步 Ed25519）与 `MinerRuntime`（`miner-runtime.js`，装配 `MinerNode` + `MeshChainTransport`，默认纯 JS 签名/验签，`peer-up` 自动对未完成节点 `requestSync`、对 Done 节点 `retryFinality`，支持可选 `autoTick` 内置 ticker 与启动前 `peer-up` 排队补发）；`MeshChainTransport` 另提供可选 envelope 级 ACK/有界重传（`reliable` 默认关闭，需 `prune(now)`/runtime `tick()` 驱动）。但尚未实现 QUIC(quinn)/TLS1.3；KCP 分支已由 `kcp.js` 提供（见 §12：KCP1 风格 ARQ、ACK/自动重传、KcpMesh 适配，默认不接管页面 PartyMesh 链路）；页面主流程已通过 `src/chain/room-chain.js` 的 `RoomChainSession` 在 `?chain=1` 的真实房间中创建/重建/销毁 `MinerRuntime` 并显示大厅/对局徽标（4+ 在线取排序前 4 名 peer 为矿工、前 2 矿工兼任玩家，确定性 dev 创世；私钥可由公开 roomId+peer 列表推导，仅演示，不可用于生产资金/免信任场景；peer 名单变化会重建创世不迁移已有链状态）；`?chain=1&duel=1` 时浏览器安全 `DuelMatchBridge` 生成并签名玩家 TX（`__chainTx` 应用层信封，每阶段最多 4 次/90ms 间隔、无独立 ACK），经矿工环 gossip 补齐后确认区块并在 `Done` 产生经纯 JS 验签 ≥3 的结算载荷（`buildSettlementPayload/decodeSettlementPayload` 可直接交 Node `room-ledger.js`/`LedgerService.settleSession`）；页面在线会话的真实本地派对回合/渲染输入已可经 `onInput → RoomChainSession.recordPartyInput → PartyInputFeed → planEpochPayloadsWithPartyInputs` 影响本机签名 payload，但由于 K 帧载荷在不知道对手输入时先行签名，只消费保证合法的本地帧（起始玩家连续回合窗口、非起始玩家第 1 帧；其余 PASS；空队列回退确定性启发式），输入不进入区块也不跨 peer 同步；真实页面的完整自动对局已由 `scripts/e2e-chain-duel.mjs`（`npm run e2e:chain`，4 个无头浏览器 + 真实 `server.js`，覆盖页面自动对局到 EndBlock 验签与 Node 账本激活/结算/幂等；需 Node ≥22 与本机 Chrome/Edge，缺失时 SKIP）验证，自动演示/无头 E2E 本身不注入人工输入仍用空队列确定性回退；页面启动用 `RoomChainSession` 默认开启的 Genesis quorum barrier 与相邻相位早到消息缓冲适配真实浏览器定时器抖动（`MinerNode` 默认 `startBarrier=false` 保持旧时钟测试不变）；同一 tip 不同矿工的 EndBlock 合并签名数可能 3 或 4 导致 `endBlockHex` 字节不同（各节点载荷语义字段一致且签名有效），账本按幂等键复核签名有效性与 95B 签名前像，等价签名子集变体按 `duplicate:true` 幂等接受并保留原 `endBlockHash`，无效签名变体 `BAD_END_BLOCK_SIGS`、不同前像仍 `ALREADY_SETTLED`；既有 `PartyMesh` 已实现默认 30s 的 ICE 路径重探测（§12：relay 回退重发直连 offer、TURN 中继候选原地 ICE restart 不丢 DataChannel、`iceReprobeMs` 可配/`?relay=1` 禁用），链层自身不调度 ICE。`MinerRuntime` 默认 `autoTick=false`（页面房间会话显式开启 `autoTick/tickIntervalMs=100/reliable=true`；不自动重连/建链），调用方需先 `start(now)` 并持续 `tick(now)` 或显式开启 `autoTick`；启动前 `peer-up` 默认去重排队并在 `start()` 后补发（`replayPeerUpOnStart=false` 可关闭，`peer-down` 会移除）；`SYNC` 已有等待中的同步时跳过并计 `resyncSkipped`；`stats()` 暴露 `sendFailures/resyncRequests/resyncSkipped/finalityRetries/eventErrors/timerTicks/timerErrors/pendingPeerUps/peerUpReplays` 等计数。链层 `SYNC` 已实现协议级分页（默认 `syncPageSize=16` 块/页、单页最多 256 块）、单飞续页流控与有界重试（`requestSync`，默认 `syncRetryMs=100ms`、`syncMaxRetries=3`、`syncMaxPages=256`，失败计 `syncFailures` 且需调用方显式重启）；适配层本身不分页；直接使用 `MeshChainTransport` 时链路恢复后不会自动发 `SYNC_REQ`，未启用 reliable 模式时也不会自动重传已发消息，需上层在 `peer-up` 显式调用 `requestSync`/`retryFinality`（使用 `MinerRuntime` 时默认自动处理，可通过 `syncOnPeerUp=false`/`retryFinalityOnPeerUp=false` 关闭）。reliable 模式是应用层 envelope ACK（未签名，不替代链消息签名/业务重试，非 QUIC 传输层可靠性），默认关闭且需持续 `prune/tick` 驱动，`peer-down`/`detach` 仅取消该 peer 待确认项、不保证重连后恢复旧请求。窗口内 miner-to-miner tx 补齐是应用层矿工环定向转发 + 有界重传（每 tx 初始 1 次 + 窗口内最多 3 次重传，无 ACK；靠接收端 dedupe 去重），不是传输层可靠重传：若连续 4 次全部丢失或窗口过短，缺失仍按空输入与违规处理。生产接入：可用 `new MinerRuntime({ id, genesis, keyPair, mesh, peerIds, localPeerId, onEvent, autoTick: true, transportOptions: { reliable: true } })` 并在生命周期中 `start()`/`tick()`（`autoTick` 时自动定时）/`close()`，或直接用 `new MeshChainTransport({ mesh, localId, peerIds, onMessage, reliable: true })` 接 `PartyMesh` 并自行转发 `MinerNode.send`/`handleMessage`（需自行定期 `prune(now)`）（逻辑矿工 id ↔ mesh peerId 映射由调用方维护，运行中不动态更新），或替换为 QUIC 流实现相同接口。信令层只交换端点不影响状态机。
2. **账本高可用**：默认 `chain-ledger-server.mjs` 已切到 `/raft` 模式——单节点默认使用 `FileRaftStorage` 原子 JSON 文件存储即可启动并立即成为 leader，多节点通过 `RaftHttpTransport` 经 `POST /raft/message` 交换 RPC（可选共享 cluster token），`P2P_RAFT_PG_HOST`/`P2P_RAFT_STORAGE=postgres` 使用 Postgres 存储；`P2P_LEDGER_MODE=wal` 保留单实例 + JSONL WAL + 自包含备份/校验/恢复工具（日备份可配 cron）+ 取消/过期退款运营接口（`cancelSession`/`expireSessions`/HTTP cancel 与 maintenance 路由，过期扫描需外部定时任务调用）+ FrozenAudit 后人工仲裁状态机（`openArbitration`/`proposeArbitration`/`finalizeArbitration`/`cancelArbitration` 与 HTTP 路由，timelock 期满需显式 finalize）。Raft 实现（§14.4）：`raft.js` 静态 3 副本选举/日志复制/term+vote+log 先持久化再响应/冲突截断/多数派提交/noop/重启重放/read-index（当前 term 多数派心跳确认、`readTimeoutMs` 超时、`waitApplied` apply 屏障）/快照与日志压缩（`takeSnapshot` 锁内捕获状态机快照并截断日志、重启先 `applySnapshot` 再重放尾日志、落后副本经 `InstallSnapshot` 追赶且响应回显 `readIds`）；`raft-ledger.js` `RaftLedgerReplica` 将 `LedgerService` 15 个写方法编码为确定性命令复制并按日志序 apply（leader 注入 `nowMs`、缺省 `sessionId` 确定性派生；默认本地读；`linearizableRead/linearizableGet*` 经 read-index+apply；follower 写可选 `forwardToLeader` 钩子转发，未配置抛 `NOT_LEADER`；失败 apply 占槽不改状态；`snapshot()` 导出含 `ledgerPubkey/seq/events` 的快照并压缩日志，`applySnapshot` 以 `LedgerService.fromEvents` 重建并校验身份与 seq，错误 seed 报 `BAD_SNAPSHOT`）；`postgres.js` 零依赖最小 PostgreSQL v3 wire 客户端（trust/cleartext/md5/SCRAM-SHA-256、可选 SSLRequest、Simple Query、超时断连重连）；`raft-postgres.js` `PostgresRaftStorage` 三表持久化 meta/log/snapshot，`saveSnapshot` 先写快照行再删除不大于快照索引的日志行并严格校验转义；`raft-http.js` HTTP RPC 传输与 peer 配置解析；`raft-file.js` 原子文件存储；`ledger-http.js` 异步兼容 `RaftLedgerReplica`，支持 `linearizableReads`、follower→leader 同路径请求代理（`X-Raft-Proxy-Hop` 有界/防环、`X-Raft-Proxied-By`）、421 + `leaderId/leaderUrl` 与 `X-Raft-Leader/X-Raft-Leader-Url`、`/raft/message` RPC、admin `POST /raft/snapshot` 与 `POST /raft/backup`；`ledger-http-client.js` 客户端按 421 leader hint/307/308 自动有界重定向；`raft-backup.js` 生成/校验带 BLAKE3 摘要与账本 Ed25519 签名的快照备份清单并重放快照事件+尾日志恢复 WAL，`raft-backup` CLI 从任意节点自动重定向到 leader 触发快照备份，`verify`/`restore` 自动识别 Raft/WAL 格式；默认服务器按 `P2P_RAFT_SNAPSHOT_INTERVAL_MS`（默认 60000，0 关闭）周期触发 `snapshot()`。**未实现/边界**：页面仍不托管账本；无动态成员/联合共识、pre-vote/leadership transfer；无增量/压缩账本快照格式，快照备份为完整事件集且无自动加密/轮转/远端对象存储；`forwardToLeader` 钩子之外仅 HTTP 层代理/重定向，无生产级跨节点 TLS/双向认证/重试（共享 cluster token 为明文头）；Postgres 无连接池/事务封装/扩展查询/类型 OID 映射/迁移工具，也未做真实 PostgreSQL 实例端到端测试（专项测试使用假 wire server 与内存 SQL client）；文件存储无跨进程锁/fsync 调优；各副本仍需自行保证同一 `ledgerSeed` 与一致的状态机代码。
3. **阶段 0 运行时**：CI 已配置 Windows/macOS/Linux 桌面 Node 同 digest 断言，并在主 job 用无头 Chrome 验证 Web 运行时 1000 局同 digest（`chain-browser-determinism.mjs`）；同时提供浏览器安全 `keys-pure.js`/`miner-runtime.js`/`player-envelope.js`/`duel-match.js` 及 `build-site` 的 `deploy-site/chain/` 19 文件静态产物（测试验证复制目录无 Node 导入并可动态导入运行）；Android 原生/WebView 宿主与自动化门禁未接入（纯 JS harness 可直接复用；`MinerRuntime.autoTick` 与 `MeshChainTransport` reliable 模式仅用标准 `setInterval`/`globalThis`，无 Node 运行时依赖）。
4. **真实矿工池/实名/保证金**：`miner-select.js` 提供算法约束与证据校验，未接入真实身份 KYC、支付账户冻结或链上托管；保证金为账本积分记录。
5. **状态机边界**：`Done` 后不再是完全忽略：已实现控制面（响应 `SYNC_REQ` 按页返回链+末页最终/部分 EndBlock、迟到部分 EndBlock 单播回发最终块、心跳更新 `lastSeen`、迟到 tx/投票/区块头/同步响应计 `dropped.late` 且不改状态、冲突 EndBlock 记 `conflicting_endblock_after_done`），`SYNC_REQ/RESP` 已支持分页（默认 16 块/页、`more/nextEpoch`、仅末页带 `endBlock`）、单飞续页流控与有界重试（`requestSync`，失败计 `syncFailures`，可重启），并新增 Done 后 finality outbox：进入 Done 主动向其余矿工定向单播最终 EndBlock；每个 peer 按 `finalityRetryMs`（默认 120ms）重试至 `finalityMaxAttempts`（默认 4）次；以已验签签名 `HEARTBEAT(phase=Done, tipHash)` 或同结果 ≥3 签 EndBlock 作为确认；可选同步 `finalityStorage`（`getItem/setItem`）持久化 JSON 快照并在重建进入 Done 时恢复 per-peer 进度；`retryFinality(peerId?)` 供重连后重启未送达 peer；`finalityPush=false` 可关闭。边界：outbox 是应用层队列，不新增/改变协议消息格式，不依赖传输层 ACK 或自动重连（`MeshChainTransport` 可选 reliable ACK 仅作 envelope 级优化），需调用方持续 `tick(now)` 驱动重试；直接使用 `MinerNode` 时链路恢复需显式调用 `retryFinality`/`requestSync`，`MinerRuntime` 已默认在 `peer-up` 自动触发这两类动作，并支持可选 `autoTick` 内置 ticker（默认关闭）与启动前 `peer-up` 排队补发（`replayPeerUpOnStart=false` 可关闭），但仍不自动重连/建链；持久化仅保存 outbox 快照而非完整节点状态，默认 miner 级 key 为 `pummel.finality.v1:<sessionHex>:miner-<id>`（共享 storage 时自定义 key 需自行按矿工隔离）；落后矿工仍须先 `requestSync`/`SYNC_REQ` 补齐缺失区块，凭空最终 EndBlock 仍按 `stale` 拒绝；`SYNC_RESP` 无压缩；FrozenAudit 后的剩余托管处置已提供账本人工仲裁运营状态机（`open → proposed → finalized`，`open/proposed → cancelled → 重新 open`；默认 1 小时 timelock；提案须把 `escrowRemaining` 精确分配给 host/player1/4 矿工；仅由 admin HTTP/API 触发），但**未实现**独立仲裁员身份/裁决签名、玩家链上申诉或去中心化争议法庭、自动化裁决策略；仲裁只分配已结算 FrozenAudit 会话的剩余 escrow，不更改 `result`、已入账手续费或已发矿工奖励，timelock 期满也不会自动打款，需运营显式 finalize。账本拒绝后的重试仍需调用方处理。`settleSession` 的 `rewards` 入参要求是 `aggregateRewards` 聚合后的数组（与链上 EndBlock `rewards_root` 一致），直接传单 epoch `RewardRecord` 会按 `BAD_REWARDS` 拒绝，调用方应按 `aggregateRewards(node.rewards)` 传入。玩家违规标记为账本审计/判负依据，代币不自动划转；是否判负仍由结算调用方/运营依据违规与 `audit_required` 记录在结算时体现。纯 JS Ed25519（`keys-pure.js`）为非恒定时间 BigInt 实现，仅用于参考/游戏客户端，不能作为侧信道加固的密钥托管；生产高吞吐应注入原生/WebCrypto 签名验签回调。

---

## 运行命令

```bash
# 全量测试（包含原 102 项（含 6 项 PartyMesh ICE 重探测）+ 链测试 148 项 = 250 项）
npm test
npm run test:chain                 # 仅链测试：node --test "tests/chain-*.test.mjs"（148 项 / 19 个测试文件）

# 静态站点（含 19 个浏览器安全链模块复制到 deploy-site/chain/）
node scripts/build-site.mjs

# 浏览器链演示模式（房间 URL 追加 ?chain=1，需 ≥4 个在线浏览器客户端；仅 dev 演示，创世+心跳）
# 自动对局演示：再追加 &duel=1（或设置 window.__P2P_DUEL_MODE__=true），前 2 名矿工 peer 自动玩确定性对局并输出结算载荷
# http://localhost:8000/?chain=1&duel=1#room=ABCDEF

# 无头 4 浏览器完整页面自动对局 E2E（真实 server.js + ?chain=1&duel=1 → EndBlock 验签 + Node 账本激活/结算/幂等）
# 需 Node ≥ 22 与本机 Chrome/Edge；CHROME_PATH/BROWSER_PATH 可覆盖浏览器，E2E_CHAIN_TIMEOUT_MS 调整超时（默认 180000）
npm run e2e:chain

# 端到端演示（写入 examples/chain-demo-replay.json）
npm run chain:demo
node scripts/chain-demo.mjs --out /tmp/replay.json --quiet

# 确定性门禁（默认 1000 局；--consensus-games=1 附带共识小样本；--expect 失败非 0）
npm run chain:determinism
node scripts/chain-determinism.mjs --games=1000 --k=4 --salt=ci --consensus-games=1 \
  --expect=06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d \
  --expect-consensus=5f73d7a14d2d5b51ac317f4254c0df04fbca39dfab3e38cfbd0e4bb6b0591c33

# Web 运行时确定性门禁（本机无头 Chrome/Edge + CDP，与 Node 同 digest；--chrome 可指定可执行文件）
npm run chain:determinism:browser
node scripts/chain-browser-determinism.mjs --games=1000 --k=4 --salt=ci \
  --expect=06c8e46b3ff8667dd820396153e876e47c75172abcde7c02fa07f330c981087d

# 离线回放验证 / 分叉复现（fork 发现分叉以退出码 2 表示）
npm run chain:replay -- verify examples/chain-demo-replay.json
node scripts/chain-replay.mjs fork a.json b.json

# 账本 WAL 备份 / 校验 / 恢复（错误退出码 1，用法错误 2；restore 默认拒绝覆盖，--force 才覆盖）
npm run chain:backup -- backup data/ledger.wal.jsonl backup.json
npm run chain:backup -- verify backup.json
npm run chain:backup -- restore backup.json data/ledger.wal.jsonl --force

# Raft 快照签名备份 / 校验 / 恢复 WAL（可从任意节点发起，客户端自动重定向到 leader；verify/restore 自动识别格式）
npm run chain:backup -- raft-backup http://127.0.0.1:8790 raft-backup.json --token=change-me
npm run chain:backup -- verify raft-backup.json --seed=<64hex>
npm run chain:backup -- restore raft-backup.json recovered.wal.jsonl --force --seed=<64hex>

# 默认启动账本 HTTP 服务（默认 P2P_LEDGER_MODE=raft + file 存储单节点 + 周期快照 60s）
P2P_RAFT_ID=raft-0 P2P_RAFT_DATA_DIR=data/raft P2P_LEDGER_ADMIN_TOKEN=change-me \
  npm run chain:ledger
# 3 副本 HTTP Raft（各自设置 P2P_RAFT_ID / P2P_LEDGER_PORT / P2P_RAFT_PEERS；共享 P2P_LEDGER_SEED 与 P2P_RAFT_CLUSTER_TOKEN）
# P2P_RAFT_PEERS=raft-0=http://127.0.0.1:8790,raft-1=http://127.0.0.1:8791,raft-2=http://127.0.0.1:8792
# 旧单实例 WAL 部署
P2P_LEDGER_MODE=wal P2P_LEDGER_PORT=8790 P2P_LEDGER_WAL=data/ledger.wal.jsonl P2P_LEDGER_ADMIN_TOKEN=change-me \
  npm run chain:ledger
```

## 账本 HTTP 速查

| 方法与路径 | 权限 | 作用 |
| --- | --- | --- |
| `GET /health` | 公开 | 服务与账本统计（accounts/sessions/settlements/events/fees） |
| `POST /accounts` | admin | 创建账户 `{pubkey, balance?, staked?, reputation?}` |
| `GET /accounts/:pubkey64hex` | 公开 | 查询余额/质押/信誉 |
| `POST /sessions` | admin | 申请会话 `{hostPubkey, rulesHash, rewardBudget, feeCreate?, feeJoin?, escrowRef?}` |
| `GET /sessions/:session32hex` | 公开 | 会话视图（状态/托管/玩家/矿工/违规列表/结算信息） |
| `POST /sessions/:id/activate` | admin | 绑定 2 位玩家 FeeRecord 与 4 矿工，扣费并锁定 escrow |
| `POST /sessions/:id/bind-genesis` | admin | 绑定创世哈希与初始状态根（activate 时也可直接传） |
| `POST /sessions/:id/violations` | admin | 记录玩家违规（不扣币、幂等）`{playerId, kind, epoch?, evidence?}` |
| `POST /sessions/:id/cancel` | admin | 取消 pending/active 会话并原子退款 `{reason?, nowMs?}`；幂等；已结算返回 409 |
| `GET /sessions/:id/arbitration` | 公开读 | 读取 FrozenAudit 仲裁案；无案返回 404 `NO_ARBITRATION` |
| `POST /sessions/:id/arbitration/open` | admin | 开案/重开（仅 settled 且 result=1）`{reason?, nowMs?}`；open 幂等，proposed/finalized 分别返回 409 |
| `POST /sessions/:id/arbitration/propose` | admin | 提交分配提案 `{allocations:[{pubkey,amount}], resolution, timelockMs?, nowMs?}`；总和须等于剩余 escrow |
| `POST /sessions/:id/arbitration/finalize` | admin | timelock 期满后原子分配剩余 escrow `{nowMs?}`；重复调用幂等 |
| `POST /sessions/:id/arbitration/cancel` | admin | 取消 open/proposed 仲裁案 `{reason?, nowMs?}`；无资金移动，可重新 open |
| `POST /maintenance/expire-sessions` | admin | 扫描超时会话并退款 `{nowMs?, pendingTtlMs?, activeTtlMs?}`（默认 10 分钟/2 小时） |
| `POST /sessions/:id/settle` | admin | 提交 `{endBlock(hex), rewards, headers(hex[])}` 结算；重复提交幂等 |
| `POST /raft/message` | 集群内 | Raft 节点间 RPC `{from, message}`；配置 `P2P_RAFT_CLUSTER_TOKEN` 时须带 `X-Raft-Cluster-Token` |
| `POST /raft/snapshot` | admin | 仅 Raft leader 触发 `snapshot()` 压缩日志，返回快照统计；follower 代理/421 重定向 |
| `POST /raft/backup` | admin | 仅 Raft leader 触发快照并返回带摘要+Ed25519 签名的 Raft 快照备份清单（CLI `raft-backup` 消费） |

Raft 模式下 follower 返回 `421 NOT_LEADER`（`error.leaderId/leaderUrl`、`X-Raft-Leader/X-Raft-Leader-Url`）；默认 `P2P_RAFT_PROXY_TO_LEADER=1` 时 follower 直接把原请求代理到 leader（`X-Raft-Proxied-By`、`X-Raft-Proxy-Hop`，最多 `P2P_RAFT_PROXY_MAX_REDIRECTS` 跳）。`LedgerHttpClient` 客户端按相同 hint 自动重定向。

## 关键文件索引

- `src/chain/bytes.js`、`blake3.js`、`keys.js`、`keys-pure.js`、`fixed.js`、`rng.js`、`state.js`
- `src/chain/protocol.js`、`params.js`、`core.js`、`planner.js`、`determinism.js`、`consensus.js`、`finality-outbox.js`、`simulation.js`、`transport.js`、`miner-runtime.js`、`player-envelope.js`、`duel-match.js`、`room-chain.js`、`room-ledger.js`（Node-only）
- `src/chain/audit.js`、`miner-select.js`、`ledger.js`、`ledger-backup.js`、`ledger-http.js`
- `src/chain/raft.js`、`raft-ledger.js`、`raft-http.js`、`raft-file.js`、`raft-backup.js`、`raft-postgres.js`、`postgres.js`、`ledger-http-client.js`（Node-only Raft 账本复制、HTTP RPC、文件/Postgres 存储、签名快照备份、客户端自动重定向；`ledger-http.js` 含 follower→leader 代理）
- `src/chain/client.js`、`replay.js`
- `scripts/chain-demo.mjs`、`chain-determinism.mjs`、`chain-browser-determinism.mjs`、`chain-replay.mjs`、`chain-ledger-server.mjs`、`chain-ledger-backup.mjs`、`build-site.mjs`
- `examples/chain-demo-replay.json`
- `tests/chain-crypto.test.mjs`、`chain-core.test.mjs`、`chain-consensus.test.mjs`、`chain-transport.test.mjs`、`chain-kcp.test.mjs`、`chain-raft.test.mjs`、`chain-raft-deploy.test.mjs`、`chain-party-input.test.mjs`、`chain-sync.test.mjs`、`chain-finality.test.mjs`、`chain-pure-crypto.test.mjs`、`chain-runtime.test.mjs`、`chain-room-session.test.mjs`、`chain-duel-match.test.mjs`、`chain-ledger.test.mjs`、`chain-selection.test.mjs`、`chain-client.test.mjs`、`chain-replay.test.mjs`、`chain-integration.test.mjs`、`chain-helpers.mjs`（辅助模块，非测试文件）
- CI：`.github/workflows/ci.yml`（单元/集成测试 + 主 job 无头 Chrome Web 确定性门禁 + `lockstep-chain-determinism` 跨 OS 矩阵）