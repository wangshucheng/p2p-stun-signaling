# 揍击派对 P2P（Pummel Party like）

欢乐派对桌游 + 迷你小游戏，抢道具互相坑队友，主打“友尽”。
支持 **本地同屏（1–4 人 + 机器人补位）** 与 **线上联机（最多 8 人）**。

- 零运行时依赖：Node.js ≥ 20 原生 ESM，无 npm 依赖（`npm install` 都不需要）。
- 线上为 **星型 WebRTC P2P 拓扑**（房主为权威节点），信令走 HTTP 长轮询；当 DataChannel 未建立或直连失败时自动降级为信令中继。
- 后端达到线上项目水平：**HMAC 鉴权令牌、每路由令牌桶限流、coturn 临时 TURN 凭证、外置配置、安全响应头、CORS 白名单、请求体/路径防护、优雅退出**。
- 完整自动化测试：`node:test` 269 项单测/集成测（原有 102 项含 6 项 PartyMesh ICE 重探测 + 锁步对战链 167 项）+ 信令端到端冒烟脚本 + 双浏览器真实联机 E2E（`scripts/e2e-browser.mjs`，覆盖刷新重连、房主离开接管、移动端触控、音效与本地回放/导出/导入）+ 3 浏览器多人/观战/纯中继 E2E（`scripts/e2e-multi.mjs`，可选，均需本机 Chrome/Edge）+ 4 浏览器无头完整链上对局 E2E（`scripts/e2e-chain-duel.mjs`，`npm run e2e:chain`：真实 `server.js` + 4 个独立无头浏览器跑通 `?chain=1&duel=1` 自动对局、EndBlock 验签与 Node 账本激活/结算/幂等；`npm run e2e:chain:cross-input` 追加 `&crossInput=1` 在真实页面启动 4 人 Pummel 对局并让四页完成两轮真实回合动作与真实小游戏输入，经 `__chainInput` 跨 peer 联合规划后进入链上执行并校验两玩家联合输入摘要一致）；`npm run lint` 零依赖语法/导入/危险 DOM sink 检查，`npm run typecheck` 用 JSDoc + `jsconfig.json` 做 checkJs 类型检查（需本机有 `tsc`）。
- 锁步对战链参考实现（v2.0）：`src/chain/` 提供 2 玩家 + 4 裁判矿工的许可式无中心锁步对战链——Blake3/Ed25519（Node 原生 + 浏览器同步纯 JS `keys-pure.js`）/定长协议、确定性 Q32.32 决斗内核与分片状态根、手牌哈希承诺、commit-reveal、矿工 PoA+BFT FSM（含 Genesis 启动 quorum barrier、窗口相位错位缓冲、Done 后控制面、finality 反熵同步、Done 后 finality 主动推送与持久化有界重试队列、SYNC 分页/单飞流控与有界重试）、`MeshChainTransport` 将链二进制消息经现有 `PartyMesh` DataChannel/relay JSON 十六进制分片收发（重组、资源限额、坏片丢弃、断线清缓冲与 `peer-down/peer-up` 事件，可选 envelope 级 ACK/有界重传/重复抑制）、浏览器安全的 `MinerRuntime`（装配 `MinerNode`+`MeshChainTransport`，默认纯 JS Ed25519 签名/验签，`peer-up` 自动补同步/finality 重试，支持启动前 `peer-up` 排队补发与可选 `autoTick` 内置 ticker，并由房间生命周期胶水 `RoomChainSession` 在页面 `?chain=1` 时接入真实 `PartyMesh`/房间 UI，`?chain=1&duel=1` 时通过 `player-envelope.js`/`duel-match.js` 自动提交玩家 TX、确认区块并生成 EndBlock 结算载荷，Node-only `room-ledger.js` 负责账本激活/结算，见下）、窗口内矿工环 commit/reveal gossip 补齐与有界重传（最多 3 次）、违规观测聚合与账本审计上报、创世/EndBlock、单实例事件溯源账本（JSONL WAL + HTTP 托管结算/取消/过期退款/FrozenAudit 人工仲裁 + 自包含备份校验恢复 CLI；`P2P_LEDGER_MODE=wal` 可选）、默认 Raft 账本部署与签名快照备份 CLI（`raft.js`/`raft-ledger.js`/`raft-http.js`/`raft-file.js`/`raft-backup.js`/`postgres.js`/`raft-postgres.js`/`ledger-http-client.js`，主服务默认 `P2P_LEDGER_MODE=raft`，含 HTTP RPC、follower→leader 代理、客户端 421/307 自动重定向、周期快照与 `raft-backup`/`verify`/`restore`，见 docs）、混合提名矿工选择与质押罚没、客户端同步/回滚/预测、回放/分叉 CLI、`deploy-site/chain/` 20 文件浏览器安全静态产物与跨平台 1000 局确定性门禁（Node 跨 OS 矩阵 + 无头 Chrome Web 运行时，另有无头 4 浏览器完整页面自动对局 E2E `scripts/e2e-chain-duel.mjs`，详见 [docs/lockstep-chain.md](docs/lockstep-chain.md)）。
- 对局体验：12 种道具、9 个小游戏、5 张棋盘；对局中访客/房主刷新自动恢复身份与对局（房主优先用服务器锚定的权威检查点，≥2 访客共识且更新时才覆盖，并做语义校验）；房主离开/超时后权威状态迁移到新房主（旧房主座位转机器人托管，对局不中断）；中途加入观战且观战位不占玩家名额（满员也可观战）；回放（播放/单步/退出/导出 JSON/首页导入 JSON 离线查看）；`?relay=1` 强制纯中继调试（广播合并为单条 relay）；移动端虚拟方向键 + 响应式布局；WebAudio 实时合成音效（静音开关持久化，零音频资源）；GitHub Actions CI（含 lint 与全部 E2E）。

---

## 快速开始

```bash
# 1. 启动信令 + 静态站点（默认 http://localhost:8000）
P2P_SECRET=please-change-me-to-a-long-random-string npm start
# Windows PowerShell: $env:P2P_SECRET="..."; npm start

# 2. 打开浏览器
#    http://localhost:8000  → 创建房间 / 加入房间 / 本地同屏
```

```bash
npm test                 # 269 个自动化测试（node --test "tests/*.test.mjs"，含 167 项锁步链测试）
npm run test:chain       # 仅锁步链测试（node --test "tests/chain-*.test.mjs"）
# 浏览器链演示（可选）：房间 URL 追加 ?chain=1，需 ≥4 个在线浏览器客户端（仅 dev 演示：创世+心跳）
# 自动对局演示：再追加 &duel=1（或设置 window.__P2P_DUEL_MODE__=true），前 2 名矿工 peer 自动玩确定性对局并输出结算载荷
# 页面真实输入跨 peer 演示：再追加 &crossInput=1（或设置 window.__P2P_CROSS_INPUT__=true，需同时开启 chain+duel，默认关闭）
npm run chain:demo       # 锁步链端到端演示（会话→选矿工→创世→BFT→EndBlock→账本→回放）
npm run chain:determinism  # 1000 局确定性门禁（跨平台同一 state_root digest）
npm run chain:determinism:browser  # 无头 Chrome Web 运行时 1000 局确定性门禁（与 Node 同 digest）
npm run chain:replay -- verify examples/chain-demo-replay.json  # 离线回放验证 / fork 分叉复现
npm run chain:backup -- verify backup.json  # 账本备份 backup / verify / restore（自动识别 WAL 与 Raft 快照清单）
npm run chain:backup -- raft-backup http://127.0.0.1:8790 raft-backup.json --token=change-me  # leader 触发快照并下载签名备份（自动重定向）
npm run chain:backup -- verify raft-backup.json --seed=<64hex>
npm run chain:backup -- restore raft-backup.json recovered.wal.jsonl --force --seed=<64hex>
npm run chain:ledger     # 启动单实例账本 HTTP 服务（JSONL WAL + 托管结算）
npm run lint             # 零依赖 lint：语法检查 + 相对/共享导入解析 + 禁止 innerHTML/eval 等 sink
npm run typecheck        # 可选：tsc -p jsconfig.json（JSDoc + checkJs，需全局或 npx typescript）
npm run signaling:test   # 信令端到端冒烟（默认在进程内起临时服务器，15 项检查）
npm run e2e:browser      # 可选：双无头 Chrome 真实联机 E2E（需 Node ≥ 22 与本机 Chrome/Edge）
npm run e2e:multi        # 可选：3 浏览器观战 + 纯中继 E2E（需 Node ≥ 22 与本机 Chrome/Edge）
npm run e2e:chain        # 可选：4 浏览器无头完整链上自动对局 E2E（真实 server + ?chain=1&duel=1 → EndBlock → Node 账本结算；需 Node ≥ 22 与本机 Chrome/Edge，可设 CHROME_PATH / E2E_CHAIN_TIMEOUT_MS）
npm run e2e:chain:cross-input  # 可选：同上再追加 &crossInput=1，启动真实 4 人页面对局，四页完成两轮真实回合与小游戏输入，经跨 peer 协议联合规划消费并校验跨端摘要一致
npm run stun:self-test   # 独立 STUN 服务自测（IPv4/IPv6 由 --family 指定）
npm run stun             # 启动独立 STUN 服务（UDP 3478，带 per-IP 限流）
npm run build:site -- --api https://api.example.com   # 生成可独立托管的静态站点 deploy-site/
```

> 没有设置 `P2P_SECRET` 时服务会启动并打印警告，同时生成**临时随机密钥**（重启后所有令牌失效）。生产环境务必显式设置。

---

## 功能总览

| 模块 | 说明 |
| --- | --- |
| 派对棋盘 | 5 张棋盘（欢乐小镇 36 格 / 火山岛 44 格 / 糖果乐园 40 格 / 太空站 48 格 / 海盗湾 42 格），8 类格子：起点、金币、宝箱金币、道具箱、商店、小游戏、命运事件、传送门 |
| 回合制规则 | 掷骰前进 → 结算落点 → 使用道具/商店 → 每轮结束小游戏；小游戏第一名 +1🏆，先拿够奖杯（默认 3）获胜 |
| 12 种道具 | 火箭骰子、香蕉皮、顺手牵羊、道具大盗、移形换位、传送卷轴、铁皮护盾、连击骰子、恶作剧炸弹、倒霉诅咒、急冻怀表、磁力手套（手牌上限 3） |
| 9 种小游戏 | 极速冲刺、陨石躲避、金币大乱斗、相扑推挤、传递炸弹、猜拳大乱斗、方块对决、打地鼠大乱斗、拔河大乱斗（每局 15–90 秒，含机器人 AI） |
| 本地同屏 | 1–4 名人类共用键盘（4 套键位方案），机器人补足至 2–8 人 |
| 线上联机 | 房间码 / 邀请链接 / 公开房间列表、房间密码（每房随机盐 + 常量时间比较）、房主踢人（10 分钟封禁：`playerId` + 签名身份 cookie，`banByIp` 默认 `auto`＝目标 IP 未被其他在房成员共享时自动叠加 IP，也可设 `1` 强制或 `0` 关闭）、房主迁移（离开/超时后新房主接续对局）、聊天、中途加入观战、掉线/离开自动托管为机器人、房主一键重开；`?relay=1` 可强制全量走信令中继（验证无 TURN/对称 NAT 降级路径）；`PartyMesh` 默认每 30s 重探测直连路径（`iceReprobeMs` 可配，`0`/`false`/`?relay=1` 禁用）：guest 处于 relay 回退时重发直连 offer，已用 TURN 中继候选的 open 链路经 `getStats()` 识别后原地 `restartIce` 重协商，不重建 DataChannel、不触发 `link false`/`peer-down` |
| 观战与回放 | 对局中后加入的访客自动进入观战模式（标题显示「观战」、仅看棋盘/小游戏与实时同步、无操作控件也不占用玩家座位）；房间满员时也可用 `spectator:true`（首页「👁 观战加入」）占观战位，上限 `limits.maxSpectatorsPerRoom`（默认 4），观战位与玩家座位分离、也不参与房主选举；有座位时下一局自动转为正式玩家。本地/房主/访客会话都会把每个权威状态帧记录为回放（按 `lastEventId + phase` 去重，最多 600 帧），顶栏「🎬 回放」与胜利面板「观看回放」可自动播放/暂停/单步/退出，回放条「⬇ 导出」可下载 `pummel-p2p.replay` JSON（含全部帧、棋局 id、模式、房间码）；首页「📂 导入回放」可读取导出的 JSON（≤2MB、≤600 帧，逐帧经 `isValidRestoreState` 语义校验，格式/版本不符或帧非法会提示失败）并进入本地回放查看器（播放/单步/再次导出），全程纯客户端、不产生协议流量 |
| 对局中刷新重连（访客 & 房主） | 令牌存 `sessionStorage`（仅当前标签页）。**访客刷新**：`GET /api/session` 恢复同一 `peerId`，重连 DataChannel 并 `hello → resendSync` 补发完整快照。**房主刷新**：同样恢复 host 身份，权威状态有两条来源——① 房主会话每次状态变化（800ms 节流 + `pagehide` keepalive 冲刷）上传到服务器的**权威检查点**（`PUT/GET /api/rooms/:id/checkpoint`，仅房主可读写、≤ `maxCheckpointBytes` 48KB、仅内存、房主离开/超时即清除）；② 广播 `hostResume` 收集访客 `resumeState`，`pickRestoreSnapshot` 按共识优先/其次 `lastEventId` 选出一份。`chooseRestoreState` 默认采用检查点（**单个访客再大的 `lastEventId` 也无法覆盖检查点**，且零访客时也能从检查点恢复），只有 ≥2 名不同访客提交的相同快照且 `lastEventId` 严格更新时才覆盖；全部快照经 `isValidRestoreState` 结构 + 语义校验（phase/turn 阶段枚举、棋盘与确定性生成器逐格一致、pos/coins/trophies/items/traps/minigame 引用与范围、minigame 与 turn.phase 一致性）后 `restoreState` 重建 `OnlineHostSession`，棋盘/回合/道具/金币完整接续；若刷新时正在小游戏，同一小游戏 id/index 从 0 秒重新开始；同时向访客广播 `reset` 触发立即重协商 DataChannel。显式离开/被踢会清除令牌 |
| 房主离开接管 | 房主显式离开或超时被清理时，服务端选举新房主（优先有座位的玩家，其次观战者）；**新房主**用自己持有的最新 `sync` 快照做语义校验后重建 `OnlineHostSession`（旧房主座位自动转为机器人托管并改名 `(托管)`），对局从原状态继续、无需回大厅；其他访客保持派对视图等待新房主 `sync`（收到即继续，3 秒内无人接管才回大厅并提示）；新房主即使是观战者（无座位）也可接管主持，对局由其余玩家与机器人继续 |
| 移动端触控 | `pointer: coarse` 或宽度 ≤ 760px 时显示虚拟方向键（W/A/S/D）与确认键（空格），Pointer Events + pointer capture，支持滑出取消与多点按压；首页/大厅/派对视图/商店单列响应式布局，无横向溢出 |
| 音效与反馈 | WebAudio 实时合成（无音频文件）：掷骰、金币、道具、陷阱/受击、护盾、传送、事件卡、小游戏开始/倒计时滴答/结算、胜利、UI 点击；首次交互解锁 AudioContext；右上角静音开关状态持久化到 `localStorage`（`pummel-p2p.muted`） |
| 信令服务 | 房间生命周期、长轮询游标重放、定向/广播信令（房主广播消息在纯中继路径合并为**单条**无 `to` 的 relay，由服务端扇出，信令请求数与房间人数解耦）、离线清理器、公开房间列表（不泄露令牌/密码/哈希） |
| 安全 | Bearer 令牌（HMAC-SHA256，`timingSafeEqual` 校验）、令牌桶限流（429 + `Retry-After`；已鉴权的 poll/signal/ice/checkpoint 等按 `peerId` 独立计桶，同 NAT 多成员互不拖累，非法令牌与未鉴权路由按 IP 计桶）、`signal` 与 `relay` 分类型字节上限（`maxSignalBytes` 16KB / `maxRelayBytes` 32KB）、房间历史总字节预算（`maxHistoryBytes` 2MB，超出淘汰最旧）、检查点字节上限（`maxCheckpointBytes` 48KB，仅房主可读写）、房间密码每房随机盐 + 常量时间比较、`X-Forwarded-For` 取可信跳（`trustedProxyHops`，默认从右数第 1 个，忽略客户端伪造前缀）、签名 HttpOnly 身份 cookie（`p2p_cid`，同源 `SameSite=Lax`，跨域白名单来源下自动 `SameSite=None; Secure` 且 CORS 允许 credentials）、请求体上限 413、Content-Type 校验 415、CORS 白名单、CSP 等安全头、静态目录穿越防护 |
| ICE / TURN | `/api/ice` 需鉴权；支持 STUN 列表 + coturn `use-auth-secret` 临时凭证（HMAC-SHA1，按用户与 TTL 签发）或静态凭证 |
| 独立 STUN | UDP RFC 5389 Binding 服务，IPv4/IPv6 双栈可配置（修复了 IPv6 绑定 `0.0.0.0` 的问题），带 per-IP 令牌桶与统计 |
| 锁步对战链（v2.0 参考实现） | `src/chain/`：纯 JS Blake3/ChaCha20、Node Ed25519 + 浏览器同步纯 JS Ed25519（`keys-pure.js`，RFC 8032 与 Node 逐字节一致）、定长协议（BlockHeader 214B / Vote 120B / TX_COMMIT 119B / TX_REVEAL 105+N / EndBlock 96+n×65）；Q32.32 确定性内核与 6 分片状态根；初始手牌仅哈希槽位 + Merkle proof 开牌；4 矿工 PoA+BFT FSM（3-of-4 法定数、view 轮换、FrozenAudit、SYNC 分页（默认 16 块/页、maxBlocks 钳制、末页 EndBlock、旧整包兼容）、单飞续页流控与有界重试（`requestSync`，默认 3 次/100ms、最多 256 页、`syncFailures` 统计与会话状态）、心跳、observeOnly 存证模式、Genesis 启动 quorum barrier（`MinerNode.startBarrier` 默认关闭，`RoomChainSession` 默认开启：短周期签名心跳交换，全员到齐或超时按 quorum 停 120ms 后统一进入 epoch 0 CommitWindow，防止多页面启动时钟相差整窗）、epoch 相位错位缓冲（Genesis 缓存早期 commit、CommitWindow 缓存早期 reveal、RevealWindow 缓存早期 header/vote，进入对应相位/epoch 时重放，轮换 view 清空早期 header/vote）、回合制快速路径、Done 后迟到消息计数与控制面、SYNC_RESP 分页携带最终 EndBlock 的 finality 补齐、Done 后 finality outbox（进入 Done 向其余矿工定向单播最终 EndBlock，以签名 Done 心跳/同结果 ≥3 签 EndBlock 确认，`finalityRetryMs` 默认 120ms/最多 4 次有界重试，同步 `finalityStorage` 快照持久化与重建恢复，`retryFinality` 重连重启，`finalityState()/stats()` 计数，`finalityPush=false` 可关闭））；`MeshChainTransport` 链消息 PartyMesh 适配层（2048B 十六进制分片/乱序重复重组、host 广播/guest 定向扇出、恶意分片与资源上限、断线清缓冲与 `PartyMesh.subscribe()` 多监听；可选 reliable 模式：`a:1` 分片 + `{v:1,t:'ack',id}` 控制信封、`ackTimeoutMs=200`/`ackMaxRetries=3` 有界重传、delivered 缓存 256/TTL 30s 重复抑制、`reliableMaxPending=64`、peer-down/detach 取消与统计）；零依赖 KCP1 风格消息式 ARQ（`kcp.js`：`KcpSession` 滑动窗口/逐段 ACK/RTT-RTO 自适应/自动重传/重复抑制/分片重组/有序交付，`KcpMesh` 兼容 `sendTo`/`subscribe`/`tick` 最小 PartyMesh 表面并可经 `MeshChainTransport` 接入 `MinerRuntime`，需注入不可靠数据报收发与 tick，非 TLS/QUIC）；默认 Raft 账本部署（`raft.js`：随机选举超时/term与vote先持久化再响应/日志prev校验与冲突截断/majority commit/新 leader noop/已提交日志重启重放/read-index 多数派心跳确认与 waitApplied，`readTimeoutMs` 到期 READ_TIMEOUT，支持 `takeSnapshot`/`applySnapshot` 快照与日志压缩及 `InstallSnapshot` 追赶滞后副本（含 readIds 回显），无动态成员/pre-vote/leadership transfer；`raft-ledger.js`：`RaftLedgerReplica` 将 15 个 `LedgerService` 写方法编码为确定性命令复制并在各副本按日志序应用，leader 注入 `nowMs`、缺省 `sessionId` 时确定性派生，默认本地读、非 leader 写抛 `NOT_LEADER`，可选 `forwardToLeader({leaderId,method,args})` 钩子转发写，`linearizableRead/linearizableGet*` 经 read-index+apply 屏障，`snapshot()` 导出事件快照压缩 Raft 日志，`applySnapshot` 用 `LedgerService.fromEvents` 恢复并校验 ledger 公钥/seq；`raft-http.js`：peer 列表解析与 `RaftHttpTransport` 经 `POST /raft/message` 投递 Raft RPC（可选共享 cluster token，核心靠心跳/重传恢复丢失）；`raft-file.js`：`FileRaftStorage` 原子 JSON 文件持久化，是默认单节点本地存储；`postgres.js`：零依赖最小 PostgreSQL v3 wire 客户端 + `PostgresPool`，支持 trust/cleartext/md5/SCRAM-SHA-256、可选 TLS SSLRequest（`tlsOptions` 可传 ca/cert/key/servername）、Simple Query 文本结果与结构化 `PostgresError` 字段、超时断连重连、连接类错误有界重试（`query(sql,{retries,retryDelayMs})`，不重试 SQL 语法/约束错误）、`transaction(fn,{isolationLevel,readOnly})` BEGIN/COMMIT/ROLLBACK（回调异常或事务内 SQL 错误自动回滚，事务独占连接并与外部查询串行）及连接池（`PostgresPool` 上限/空闲回收/获取超时/优雅 `end()`（等待活跃与进行中连接关闭））；`raft-postgres.js`：`PostgresRaftStorage` 用 `<namespace>_schema_migrations`/`_meta`/`_log`/`_snapshot` 做异步持久化，`init()` 幂等执行并记录 schema migration（v1 初始表，已有旧表自动接管），`load()` 在 REPEATABLE READ READ ONLY 事务中一致性读取，`saveSnapshot()` 在单事务中写快照行并删除 `log_index <= lastIncludedIndex` 的旧日志（失败回滚），连接类查询错误按 `queryRetries/retryDelayMs` 重试，严格校验与 SQL 转义；`ledger-http-client.js`：`LedgerHttpClient` 对 421 leader hint 与 307/308 自动有界重定向并防环；`raft-backup.js`：签名快照备份清单（BLAKE3 canonical 摘要 + 账本 Ed25519 签名 + 快照事件/已提交尾日志重放校验 + 恢复 WAL）；`ledger-http.js` 异步兼容 `RaftLedgerReplica`，默认代理 follower 请求到 leader（`X-Raft-Proxy-Hop`/`X-Raft-Proxied-By`、循环/跳数保护），421 带 `leaderId/leaderUrl` 与 `X-Raft-Leader/X-Raft-Leader-Url`，新增 `/raft/message`、admin `/raft/snapshot`、`/raft/backup`；`scripts/chain-ledger-server.mjs` 默认 `P2P_LEDGER_MODE=raft`（无 PG 配置用 file 存储/单节点立即可用，3 副本配 `P2P_RAFT_PEERS` 经 HTTP RPC 互联，配 `P2P_RAFT_PG_HOST` 或 `P2P_RAFT_STORAGE=postgres` 用 Postgres；默认 60s 周期快照；`P2P_LEDGER_MODE=wal` 保留旧单实例 WAL）；`scripts/chain-ledger-backup.mjs` 新增 `raft-backup`（从任意节点自动重定向到 leader 触发快照并下载签名清单），`verify`/`restore` 自动识别 Raft/WAL 格式；未进入浏览器 allowlist）；浏览器安全 `MinerRuntime`（`miner-runtime.js`：装配 `MinerNode`+`MeshChainTransport`，默认纯 JS 签名/验签，`peer-up` 自动 `requestSync`/`retryFinality`，启动前 `peer-up` 去重排队并在 `start()` 后补发、`peer-up-replay` 事件，可选 `autoTick=true` 内置 `setInterval` ticker（默认 50ms、Node `unref`），`stats()` 汇总计数）；`RoomChainSession`/`buildRoomChainSession`（`room-chain.js`）把浏览器矿工接入页面主流程：`?chain=1`/`window.__P2P_CHAIN_MODE__` 时随真实房间懒加载创建，<4 在线 peer 等待、前 4 个 `peerId`（字典序）为矿工、其余观察者，前 2 名矿工 peer 兼任玩家 0/1（`playerPeers/playerForPeer/keyPairForPlayer`），按公开 `roomId`+前 4 矿工确定性派生 dev 创世与密钥（4 签名创世 + 2 笔手续费记录，纯 JS 验签，**私钥可由房间信息推导，仅参考/演示，不可用于真实资金/免信任场景**），peer 名单变化重建（不迁移链状态），离房 `close()` 停 runtime/ticker，大厅/对局头部显示状态徽标（`?chain=1` 默认仅创世+心跳；`?chain=1&duel=1`/`__P2P_DUEL_MODE__` 开启 `autoMatch` 自动对局，默认 `ROOM_DUEL_PARAMS`；tick 驱动时按 epoch/phase/链高/结束状态变化节流通知 UI 刷新）；`player-envelope.js` 定义独立应用层 `__chainTx` JSON 信封；`duel-match.js` 的 `DuelPlayer`/`DuelMatchBridge`（配合浏览器安全的 `planner.js`/`party-input.js`）用 `planEpochPayloads` 默认启发式生成并签名 TX_COMMIT/TX_REVEAL；在线会话的本地派对回合动作（`roll/useItem/shopBuy`）与渲染 `mgInput` 经 `OnlineHostSession/OnlineGuestSession` 的 `onInput` 钩子写入 `RoomChainSession` 的 `PartyInputFeed`，由 `planEpochPayloadsWithPartyInputs` 安全 planner 消费（默认仅消费本机保证合法的帧：开局行动方连续回合窗口、非开局方第 1 帧；其余帧 PASS，空队列回退默认启发式）；可选 `matchOptions.crossPeerInput=true` 时启用独立签名应用层信封 `__chainInput`（`bundle → plan → ack → go`）与 `planEpochPayloadsWithSharedInputs` 联合规划器，双方把各自冻结的输入切片发给对手玩家 peer 并共同规划，超时/丢包按安全矩阵回退（玩家 0 未收 ack 走 safe、玩家 1 收 plan 却未收 go 提交空 payload），冻结未消费记录优先从队列结转（溢出保留不丢）；`DuelMatchBridge` 维护输入窗口统计与 `transcript()`（联合 epoch 滚动 BLAKE3 摘要 + 逐 epoch planId/前后状态根/payloadDigest/消费来源分类与防御性拷贝），stats/UI 暴露 `crossPeerTranscript` 与 `inputWindows`；页面 E2E 已覆盖两轮真实回合 + 真实小游戏输入与跨端摘要一致；但链上执行仍是确定性 duel 内核映射而非完整 Pummel 棋盘/小游戏物理状态机锁步，transcript 仅本地诊断不签名不进共识，握手无独立传输层 ACK/可靠流且允许安全降级（无自动重连/QUIC）；每阶段首次立即发送、`retryMs=90`、最多 `maxPhaseSends=4` 次；矿工接受/重复/早缓冲玩家 TX 后回未签名应用层 `__chainTxAck` 提示，发送端在本地矿工接受且至少 `txAckMinPeers=1` 个远端矿工 ACK 后停止该阶段重试，未确认重试只发给尚未 ACK 的矿工 peer，ACK 丢失仍回退有界重试（ACK 仅作投递提示，不替代节点验签与矿工 gossip），校验区块/EndBlock 并输出 `buildSettlementPayload` 结算载荷；`room-ledger.js`（Node-only，不进浏览器 allowlist）以 descriptor 的 `sessionIdHex` 调 `requestSession/activateSession` 并 `settleSession`；窗口内 commit/reveal 沿矿工环定向 gossip 补齐并有界重传（最多 3 次）；违规观测聚合（5 连触发一次审计）并幂等上报账本（`audit_required` 标记，不扣币）；账本 `LedgerService` 事件溯源 WAL（支持外部 `sessionId`、托管/扣费/奖励/幂等/审计冻结/玩家违规标记/取消与过期退款/FrozenAudit 人工仲裁与 timelock 分配/质押罚没）+ 零依赖 HTTP + 自包含 WAL 备份/校验/恢复（BLAKE3 摘要 + 重放校验）；混合提名矿工选择（质押门槛、一实体一席、冲突回避、加权抽样、双签证据）；`ChainClient` 逐块校验/回滚/预测/连续 5 次异常审计；便携回放 JSON 验证与分叉分片定位；`build-site` 将 20 个浏览器安全链模块（含 `planner.js/party-input.js/cross-peer-input.js/room-chain.js/player-envelope.js/duel-match.js`，排除 Node-only `keys.js/simulation.js/ledger*.js/room-ledger.js/replay.js/raft*.js/postgres.js`）复制到 `deploy-site/chain/` 并重写 `/chain/` 相对导入，服务端 `/chain/*` 同样只按共享 allowlist 提供；`chain-demo`/`chain-determinism`/`chain-determinism:browser`/`chain-replay`/`chain-ledger-server`/`chain-backup` 脚本 |
| 交付物 | `/shared/*.js` 同构共享内核（浏览器与 Node 共用）、`config/default.json` 外置配置、`scripts/build-site.mjs` 静态化打包、docs/ 与 deploy/ 示例 |

---

## 目录结构

```
.
├── server.js                  # 信令 + 静态站点入口（ESM）
├── config/
│   └── default.json           # 全量默认配置（可被 local.json / P2P_CONFIG / 环境变量覆盖）
├── src/
│   ├── server/
│   │   ├── config.js          # 配置加载、层级合并、校验、P2P_* 环境变量映射
│   │   ├── auth.js            # HMAC 令牌签发/校验（v1.<payload>.<sig>）
│   │   ├── rate-limit.js      # 令牌桶限流器
│   │   ├── turn.js            # 临时/静态 TURN 凭证与 iceServers 组装
│   │   ├── rooms.js           # 房间/成员/历史/长轮询/踢人封禁(pid+cid+auto IP)/房主检查点/房主选举/清理器
│   │   ├── http-app.js        # 路由、鉴权中间件、CORS/CSP/安全头、静态服务
│   │   └── logger.js          # 结构化日志（text/json、级别）
│   ├── stun/
│   │   └── stun-server.js     # 独立 STUN 服务（CLI + 可编程 API，自测）
│   ├── chain/                 # 锁步对战链 v2.0 参考实现（Node ESM，零依赖；含浏览器安全子集）
│   │   ├── bytes.js / blake3.js / keys.js / keys-pure.js / fixed.js / rng.js / state.js  # canonical 编解码/BLAKE3/Node Ed25519/纯 JS 同步 Ed25519/Q32.32/ChaCha20/Merkle 与分片根
│   │   ├── protocol.js / params.js / core.js / planner.js / determinism.js / consensus.js / finality-outbox.js / simulation.js  # 定长协议、参数公式、确定性内核、纯 JS 规划器与 1000 局 harness、矿工 FSM 与 finality outbox、模拟网络
│   │   ├── cross-peer-input.js / party-input.js / transport.js / kcp.js / miner-runtime.js / player-envelope.js / duel-match.js / room-chain.js  # MeshChainTransport：链消息经 PartyMesh 分片收发/重组/限额/可选 reliable ACK 有界重传；kcp.js：KCP1 风格消息式 ARQ（窗口/ACK/RTO 自适应/自动重传/分片重组/有序交付）与 PartyMesh 兼容 KcpMesh，可经 MeshChainTransport 接入运行时；MinerRuntime：浏览器安全矿工装配（纯 JS 签名/验签 + peer-up 自动同步/finality 重试 + 可选 autoTick/onTick/启动前 peer-up 补发）；player-envelope：__chainTx 玩家交易信封与 __chainTxAck 应用层 ACK 提示；duel-match：DuelPlayer/DuelMatchBridge 自动对局、跨端输入窗口/联合摘要与结算载荷；room-chain：确定性 dev 创世、玩家席位映射与 RoomChainSession 页面/PartyMesh 生命周期胶水；cross-peer-input：__chainInput 签名握手与联合规划；party-input：真实 Pummel 输入归一化、安全 planner 候选映射与有界 FIFO
│   │   ├── audit.js / miner-select.js / ledger.js / room-ledger.js / ledger-backup.js / ledger-http.js / ledger-http-client.js   # 违规聚合审计、矿工选择/质押罚没、事件溯源账本、Node-only 房间会话账本激活/结算适配、WAL 备份校验恢复、零依赖 HTTP（含 Raft 代理与 /raft 路由）、客户端自动重定向
│   │   ├── raft.js / raft-ledger.js / raft-http.js / raft-file.js / raft-backup.js / raft-postgres.js / postgres.js  # Node-only Raft 核心、确定性账本复制、HTTP RPC、原子文件存储、签名快照备份、PostgreSQL 存储与最小 wire v3 客户端
│   │   ├── client.js / replay.js                          # 玩家端同步回滚预测、回放与分叉定位
│   └── shared/                # 浏览器与 Node 共用游戏内核（经 /shared/ 静态暴露）
│       ├── constants.js       # 常量、格子/事件元数据
│       ├── rng.js             # 可复现随机数（mulberry32）
│       ├── board.js           # 5 张确定性棋盘生成
│       ├── items.js           # 12 种道具定义
│       ├── game-core.js       # 权威规则引擎（回合/事件/道具/小游戏结算/胜负）
│       ├── restore.js         # 恢复快照语义校验、共识选取、检查点/共识决断、房主迁移状态构造（纯函数，可单测）
│       ├── replay.js          # 回放帧去重/上限、导出载荷构造、导入解析与校验（纯函数）
│       ├── mg-input.js        # 访客小游戏输入节流策略（边沿必发）
│       └── minigames/         # 9 个小游戏模拟器 + 公共工具 + 注册表
├── public/                    # 前端（无构建步骤，原生 ES 模块）
│   ├── index.html
│   ├── styles.css
│   ├── config.js              # 运行时配置（apiBase，可被部署覆盖，不写死）
│   └── js/
│       ├── main.js            # App 控制器：身份、API/Mesh、刷新恢复、房主离开接管、会话装配、`?chain=1` 房间链会话生命周期与页面委托
│       ├── globals.d.ts       # JSDoc/checkJs 用的 Window 全局声明（仅类型，不参与运行）
│       ├── net/{api,mesh}.js  # REST 客户端、PartyMesh（长轮询 + WebRTC 星型网 + 中继回退 + 广播合并 + subscribe 多监听 + 30s ICE 重探测）
│       ├── ui/
│       │   ├── dom.js         # h() DOM 构造器（全程无 innerHTML）
│       │   ├── chain.js       # 大厅/对局头部的链演示状态徽标（仅 ?chain=1 显示）
│       │   ├── home.js        # 首页：昵称 / 创建 / 加入 / 观战加入 / 公开房间列表 / 本地同屏 / 导入回放
│       │   ├── lobby.js       # 大厅：成员与观战徽章、设置、聊天、开始游戏、离开
│       │   ├── party.js       # 派对视图：棋盘/小游戏 Canvas、玩家面板、行动面板、覆盖层、触控与音效
│       │   └── replay.js      # 回放：打开/播放/单步/退出/导出 JSON、导入文件与离线回放查看器
│       └── game/
│           ├── input.js       # 4 套本地键位 + 输入归一化
│           ├── local-session.js   # 本地同屏会话（核心 + 小游戏循环 + 机器人）
│           ├── online-session.js  # 线上房主/玩家会话（sync/mgsync/intent/mgInput，mgsync 10Hz）
│           ├── board-view.js      # Canvas 棋盘渲染（环形路径布局、棋子、陷阱）
│           ├── minigame-view.js   # 9 个小游戏的 Canvas 渲染器
│           ├── sfx.js             # WebAudio 合成音效（无资源文件，静音持久化）
│           └── events-text.js     # 事件 → 提示文案
├── jsconfig.json              # 可选 `npm run typecheck`（JSDoc + checkJs，零运行时依赖）
├── .github/workflows/ci.yml   # CI：npm test + lint + Node/Chrome 链确定性门禁 + signaling:test + stun:self-test + build:site + e2e + 跨 OS 链确定性矩阵
├── scripts/
│   ├── build-site.mjs         # 打包静态站点到 deploy-site/（注入 apiBase，复制浏览器安全 chain/** 到 chain/）
│   ├── lint.mjs               # 零依赖 lint：语法 + 导入解析 + 禁止 innerHTML/eval 等
│   ├── signal-test.mjs        # 信令端到端冒烟 CLI
│   ├── e2e-browser.mjs        # 双浏览器无头联机 E2E（CDP 驱动，可选）
│   ├── e2e-multi.mjs          # 3 浏览器多人同房 + 观战 + 纯中继路径 E2E（CDP 驱动，可选）
│   ├── e2e-chain-duel.mjs     # 4 浏览器无头完整链上自动对局 E2E（真实 server + EndBlock 验签 + Node 账本结算幂等）
│   ├── chain-demo.mjs         # 锁步链端到端演示（写便携回放）
│   ├── chain-determinism.mjs  # 1000 局确定性门禁（--expect 校验 core/consensus digest）
│   ├── chain-browser-determinism.mjs  # 无头 Chrome/Edge + CDP 的 Web 运行时 1000 局确定性门禁
│   ├── chain-replay.mjs       # 回放 verify / fork 分叉对比 CLI
│   ├── chain-ledger-server.mjs # 账本 HTTP 服务入口（默认 Raft + file/Postgres 存储、HTTP RPC、代理、周期快照；wal 可退回单实例 WAL）
│   └── chain-ledger-backup.mjs # 账本备份 CLI：WAL backup/verify/restore + Raft 快照 raft-backup/verify/restore（自动识别格式）
├── examples/chain-demo-replay.json  # chain-demo 生成的回放样例（verify 通过）
├── tests/                     # node:test 测试套件（36 个测试文件 + 辅助模块，269 项，其中链测试 167 项）
├── docs/
│   ├── architecture.md        # 架构说明
│   ├── protocol.md            # HTTP API + 信令 + P2P 协议
│   ├── security.md            # 安全设计与部署检查清单
│   ├── deployment.md          # 部署（systemd / nginx / Docker / coturn / 静态托管）
│   ├── game-design.md         # 玩法规则、棋盘、道具、小游戏、键位
│   └── lockstep-chain.md      # 锁步对战链 v2.0 实现映射、命令、HTTP 接口与能力边界
├── deploy/
│   ├── coturn/turnserver.conf.example
│   ├── nginx.conf.example
│   └── pummel-p2p.service.example
├── Dockerfile / docker-compose.yml
└── package.json
```

---

## 配置速查

配置优先级：`config/default.json` ← `config/local.json`（不存在则跳过）← `P2P_CONFIG` 指向的 JSON 文件 ← `P2P_*` 环境变量。

常用环境变量（完整列表见 `docs/deployment.md`）：

| 变量 | 说明 |
| --- | --- |
| `P2P_HOST` / `P2P_PORT` | 监听地址与端口（默认 `0.0.0.0:8000`） |
| `P2P_SECRET` | 令牌签名密钥（≥ 8 字符，生产必填，建议 32+ 随机字节） |
| `P2P_RATE_LIMIT` | `0`/`false` 关闭限流（测试用），默认开启 |
| `P2P_TURN_URLS` / `P2P_TURN_SECRET` / `P2P_TURN_TTL_SEC` | coturn `turn:host:3478?transport=udp,` 等（逗号分隔）、共享密钥、凭证有效期 |
| `P2P_TURN_USERNAME` / `P2P_TURN_CREDENTIAL` | 改用静态 TURN 凭证（未设置 secret 时生效） |
| `P2P_STUN_URLS` | STUN 列表（逗号分隔） |
| `P2P_CORS_ORIGINS` | 允许跨域的前端来源（逗号分隔，如 `https://game.example.com`） |
| `P2P_CSP_CONNECT_SRC` | 追加到 CSP `connect-src` 的来源 |
| `P2P_TRUST_PROXY=1` | 位于反向代理后时按 `X-Forwarded-For` 识别客户端 IP（只取从右数第 `trustedProxyHops` 项，默认 1，忽略客户端自带前缀） |
| `P2P_TRUST_PROXY_HOPS` | 可信代理跳数（1–10，默认 1；nginx `$proxy_add_x_forwarded_for` 追加场景保持 1） |
| `P2P_MAX_PEERS` / `P2P_MAX_ROOMS` / `P2P_MAX_BODY_BYTES` | 房间人数上限（≤ 8）、房间数上限、请求体上限 |
| `P2P_MAX_SIGNAL_BYTES` / `P2P_MAX_RELAY_BYTES` | 非 relay 信令（offer/answer/candidate/reset/bye）与 relay 消息的 `data` 字节上限（默认 16384 / 32768，按 UTF-8 字节计） |
| `P2P_MAX_HISTORY_BYTES` | 房间消息历史总字节预算（默认 2097152 = 2MB，超出按最旧消息淘汰，条数上限 `limits.maxHistory` 仍生效） |
| `P2P_MAX_SPECTATORS` | 每房观战位上限（默认 4；观战位不占玩家座位） |
| `P2P_MAX_CHECKPOINT_BYTES` | 房主恢复检查点的 JSON 字节上限（默认 49152 = 48KB，且不得超过 `maxBodyBytes`） |
| `P2P_BAN_BY_IP` | 踢人封禁的 IP 叠加策略：默认 `auto`（仅当被踢者 IP 未被其他当前在房成员共享时才封禁该 IP，单独来自某 IP 的骚扰者换 `playerId`/清 cookie 后也会被 `BANNED`；同 NAT 组内踢人不会误伤）；`1`/`true` 始终叠加 IP（同 NAT 会误伤）；`0`/`false` 只按 `playerId` + cookie |
| `P2P_STUN_PORT` / `P2P_STUN_HOST` / `P2P_STUN_FAMILY` | STUN 服务参数（family 4/6） |

---

## 测试

```bash
npm test
```

覆盖：配置合并与环境变量（config）、令牌签发/篡改/过期（auth）、令牌桶（rate-limit）、STUN 编解码与 IPv4/IPv6 绑定及限流（stun）、棋盘确定性（board）、信令全生命周期与安全（signaling：8 人上限、游标重放、`/api/session` 会话恢复与令牌校验、踢人封禁、房主迁移、密码房、临时 TURN、CORS、413/415、路径穿越、429）、规则引擎（game-core：移动/金币/事件/12 种道具含急冻怀表与磁力手套的护盾交互/小游戏结算/胜负）、9 个小游戏模拟器（minigames，含打地鼠与拔河交替点击优势的专项断言）、**恢复快照校验与共识选取**（restore：真实状态通过 / 28 类语义篡改拒绝 / 2 诚实 vs 1 伪造大 `lastEventId` 取共识 / 迁移转托管 / 8 人 sync 体积 < 32KB）、**回放与输入策略**（session-utils）、**广播计划与 ICE 重探测**（mesh：全 DC / 全 relay 合并单条广播 / 混合定向；`candidatePairIsRelay` 选中/nominated 候选判定、PartyMesh 30s 重探测定时与 `stop()` 停表、relay 回退重发直连 offer、TURN 中继 open 链路原地 `restartIce` 保持 DataChannel、host 原地回答与普通新 offer 重建、`getStats`/restart 失败计数与 fresh offer 回退、参数校验及 host/`forceRelay`/0 禁用）、**加固回归**（hardening：8 人纯中继 10Hz 广播 60 虚拟秒零 429 且每条广播送达 7 人、`Retry-After`、`signal`/`relay` 分类型字节上限与 UTF-8 计量、历史字节预算淘汰、身份 cookie 封禁、每房随机盐、`trustedProxyHops` 防伪造、观战位不占座与房主选举、`banByIp` 作用域）、**恢复/回放/限流闭环**（recovery：检查点仅房主可读写 + 超限 413 + 房主离开即清除、`chooseRestoreState` 检查点压过单访客伪造且仅 ≥2 访客共识且更新时才覆盖、回放导入格式/版本/帧数/逐帧语义校验与大小上限、`banByIp=auto` 唯一 IP 被禁而同 NAT 共享 IP 不误伤、跨域 CORS credentials + `SameSite=None; Secure` cookie、同 NAT 多成员纯中继 10Hz 流量零 429）。

锁步对战链专项（`npm run test:chain`，167 项，23 个测试文件）：BLAKE3/Ed25519/ChaCha20 官方向量、Q32.32 定点/三角与分片状态根/手牌 Merkle 承诺（crypto）、初始哈希手牌与出牌证明/畸形输入降级/完整决斗确定性（core）、4 矿工 FSM 确认与轮换/2:2 僵局/恶意 proposer 伪造根与坏签名/1 矿工离线后 SYNC 补齐/observeOnly/未揭示与伪造 proof 违规连续 5 次审计/Genesis 启动 barrier（4 矿工心跳齐到后统一释放、单矿工隔离超时后无 quorum 立即释放）/早期玩家 commit+reveal 与早期 header+vote 相位错位缓冲重放/投票黑洞 FrozenAudit 保奖励/回合制快速路径/心跳与自适应窗口 K 固定/SYNC 篡改拒绝/矿工环 gossip 补齐 3/4 玩家直连丢包/有界重传补齐矿工间链路首次丢包/Done 后迟到消息只计数不改状态且部分 EndBlock 单播回发最终块/断线矿工经 Done 矿工 SYNC_RESP 补齐区块与最终 EndBlock 且不匹配 tip 的最终块被拒（consensus）、链消息经 PartyMesh 适配层（2048B 分片/乱序重复重组/空消息、host 广播与 guest 定向扇出、未知/自身/超大目标与发送失败队列恢复、畸形/冲突/超限分片拒绝、在途上限与 TTL、link/reset/peer-left 清理与事件、真实 `PartyMesh.subscribe` 事件分发与 genesis 二进制 relay 重组往返、reliable 模式参数/`a:1`/ACK 匹配与未知畸形 ACK/丢 ACK 重传/重复抑制重发 ACK/有界超时/peer-down 与 detach 取消/单次 send 覆盖/上限拒绝）（transport）、SYNC 分页/流控/重试（分页元数据与非法参数/超大 payload 校验、node 选项校验与默认值、Done 矿工按 `syncPageSize` 钳制大 `maxBlocks` 并单飞续页到 Done 与 stats/syncState 计数、丢请求与丢响应后重试并完成剩余分页、重试耗尽 `retry_exhausted` 与后续重启、坏分页元数据/未进度页/超页/坏块头关闭且不污染链、旧版整包响应兼容）（sync）、Done finality outbox（outbox 选项校验/逐 peer 定向推送与有界重试/耗尽/ack 与发送存储异常、同步 storage 快照重启恢复与外来损坏快照忽略、Done 矿工自动主动推送与签名 Done 心跳/重复最终块确认收敛、miner 级 key 持久化恢复幂等、分区丢包耗尽与 `retryFinality` 重连恢复、离线矿工 SYNC 追平后双向确认、`finalityPush=false` 旧控制面兼容）（finality）、纯 JS Ed25519（RFC 8032 向量 1/2/3、篡改/畸形/非 canonical S 拒绝、5 seed×13 消息长度（0..1024 含 SHA-512 多块边界）与 Node 公钥/签名逐字节一致并互验、注入随机源与 Node 互操作）（pure-crypto）、浏览器安全 `MinerRuntime`（参数校验（含 autoTick/tickIntervalMs/replayPeerUpOnStart）、纯 JS 默认签名验签与注入 sign、启动前 peer-up 去重排队与 start 后补发/peer-down 移除/replayPeerUpOnStart=false 关闭、可选 autoTick 真实定时器推进与 close 停止/坏 clock 计 timerErrors、transportOptions 透传 reliable、clock 错误/onEvent 异常隔离/close；4 runtime 纯 JS Ed25519 + JSON 链信封网络完成完整 k=2 对局并验证全节点 Done/finality delivered=3/pushes=3/快照与传输统计/信封大小；3 在线 + 1 离线矿工，在线方跑完 Done 后离线方启动并逐个开链路，验证 Done 节点 peer-up 自动 finality-retry、离线节点自动 sync-requested/sync-busy 分页追平至 Done 且双向 finality 全部 delivered=3；运行时相对 import 闭包无 Node 导入 + `build-site` 复制 20 个浏览器安全模块到临时站点并动态导入签名验签、创世构造与自动对局玩家 commit 生成与验签）（runtime）、房间链会话（确定性创世跨客户端字节一致/peer 乱序去重/手续费与创世验签/<4 等待/前 4 变化重建并关闭旧 runtime/观察者/<4 回等待/close 幂等/autoStart=false 与手动 tick/autoTick 定时器停表/构建与回调异常隔离/玩家席位映射与等待态无玩家；4 个 fake PartyMesh 节点用真实 MinerRuntime + reliable 传输收发并验签心跳、lastSeen 更新、可靠 ACK acksSent/acksReceived/reliableAcked>0 无超时；服务端 `/chain/*` 仅按 20 文件 allowlist 提供并拒绝 keys/ledger/room-ledger/路径穿越；页面 main.js/大厅/对局 UI 懒加载、`?chain=1&duel=1` 与 `__P2P_DUEL_MODE__` 接线静态断言）（room-session）、对局交易桥接与账本结算（`__chainTx` 玩家信封严格校验且独立于 `__chainMsg`；`DuelPlayer` 计划/确定性 nonce/签名 TX_COMMIT/TX_REVEAL/commit hash/纯 JS 验签、错误区块与坏 EndBlock 隔离；`MinerRuntime onTick` 调用与异常计数；直接模式 bridge 只发 reveal/限频/每阶段上限/座位错误；`RoomChainSession autoMatch` planner 异常隔离、非法 matchOptions、观察者无 match；4 个 `RoomChainSession` 用 LocalMeshNet 自动对局到 EndBlock：所有矿工 Done、stateRoot 一致、无 faults/violations/divergences/非法丢弃、玩家 TX 被接收注入、bridge 区块/commit/reveal 计数一致且无 mismatches/errors、EndBlock 验签 ≥3、玩家结算载荷语义一致且各自验签有效；`activateRoomLedgerSession`/`settleRoomLedgerSession` 结算 totalReward=500、escrow 剩余 11500、重放幂等 duplicate=true（含另一玩家节点签名子集可能不同的 sp1 载荷）、重复/非法 sessionId、篡改金额/区块头拒绝；畸形结算载荷拒绝）（duel-match）、账本原子扣费托管结算/幂等（等价 95B preimage 的 3/4 签等有效签名子集变体接受为 duplicate、残缺签名 `BAD_END_BLOCK_SIGS`、不同 preimage 有效签名 `ALREADY_SETTLED`、WAL `endBlockPreimage` 重载与旧 WAL 回退）/错根错费坏签断链拒绝/冻结审计/托管上限/账户质押罚没/WAL 重载/取消与过期退款及 HTTP cancel 与 maintenance 路由/HTTP 路由与鉴权/玩家违规标记/违规聚合与账本幂等上报/备份验证恢复与篡改拒绝/FrozenAudit 人工仲裁状态机（open/propose/timelock/cancel/重开/finalize、分配校验与参与者限制、幂等终态、WAL 重载与备份校验、HTTP 仲裁路由）（ledger）、混合提名与全部约束/冲突回避/加权抽样频率/攻击概率表/双签证据+罚没（selection）、客户端逐块跳块回滚预测连续 5 次异常/离线 view1 proposer 校验（client）、回放构建验证/全字段篡改拒绝/fork 分片定位/CLI 退出码（replay）、KCP 传输（段编码/参数校验、丢包重传/乱序/重复交付、重复 DATA 仅重发 ACK、超时放弃、KcpMesh+MeshChainTransport 分片消息经有损数据报往返与畸形负载计数）（kcp）、Raft + Postgres 参考（`raft.js` 3 副本选举/日志复制/持久化重启重放/孤立旧 leader 不能提交与多数派新 leader 切换及修复后冲突截断覆盖/单节点与参数校验/持久化先于响应与存储失败中止选举/编码器与 nowMs 注入/read-index 需近期多数派心跳确认并在无 quorum 时 READ_TIMEOUT、单节点立即 readIndex、waitApplied 关闭拒绝；`RaftLedgerReplica` 3 副本确定性账本写、仅 leader 可写、失败 apply 占日志槽位但不改状态、关闭与重启回放、follower forwardToLeader 转发与转发失败、切主后转新 leader、linearizableGetAccount 读己提交；`postgres.js` wire 客户端 cleartext/md5/SCRAM-SHA-256 认证、错误密码、SSL 拒绝、Simple Query 行/错误、超时断连重连与输入转义；`PostgresRaftStorage` 建表/load/saveMeta/upsert/truncate/重开/隔离/损坏日志检测与 SQL 转义；3 副本 RaftLedgerReplica 经 PostgresRaftStorage SQL 日志提交账本操作、失败 apply 槽位与重启恢复；HTTP 适配 `createLedgerHttpServer` 配合异步 replica 的 follower 转发写入、无转发 421+X-Raft-Leader、linearizableReads GET 与 /health；Raft 快照与日志压缩（`takeSnapshot` 锁内工厂捕获/压缩后重启 applySnapshot+尾日志重放/非法数据与无 `saveSnapshot` 存储拒绝）、3 节点 InstallSnapshot 追平滞后 follower 并经 install_snapshot_resp 回显 readIds 完成 read-index 多数派、重启后从存储恢复快照继续 InstallSnapshot、`RaftLedgerReplica.snapshot()` 恢复事件/滞后副本经快照追平/错误 ledgerSeed 拒绝）（raft）、Raft 默认部署与快照备份（`FileRaftStorage` 原子持久化/重启/损坏拒绝、peer 解析与 HTTP RPC 参数校验、签名快照清单生成/摘要+Ed25519 验签/尾日志重放/篡改拒绝/错误 seed/恢复 WAL、`LedgerHttpClient` 421/307 有界自动重定向与防环、`createLedgerHttpServer` follower→leader 代理/`X-Raft-Proxied-By`/421 leaderUrl/`/raft/snapshot`/`/raft/backup`/`/raft/message` 校验、默认 CLI 单节点 Raft 文件存储启动+周期自动快照+重启恢复、真实 3 进程 HTTP Raft 集群选举/复制/自动重定向写/快照/`raft-backup`→`verify`→`restore` CLI 全链路）（raft-deploy）、Postgres 生产化（`PostgresClient` 事务提交/回滚/隔离级别/嵌套拒绝/事务结束拒绝/与外部查询串行、连接断开与 57P01 重试且 SQL 语法错误不重试、结构化错误字段、`isRetryablePostgresError`；`PostgresPool` 并发上限/空闲复用/空闲回收/获取超时等待者拒绝/`end()` 等待活跃查询后关闭/关闭后拒绝；`PostgresRaftStorage` schema migration 幂等与重复 init 不重放、load 使用 REPEATABLE READ READ ONLY 事务、快照写入+日志清理事务提交及删除失败回滚保持旧快照与日志、查询重试与不可重试错误只执行一次；默认 CLI 经 `PostgresPool` 连接假 PG wire 服务启动并报告 `storage=postgres`/`pgPoolMax`/`pgSchemaVersion`/leader，拒绝未启用 SSL 却配置 TLS 文件或缺失 PG host）（postgres-prod）、真实 Pummel 输入适配（`party-input.js`：`normalizePartyInput`/`partyInputMask`/`choosePartyInputCandidate` 与有界 `PartyInputFeed` FIFO；`planEpochPayloadsWithPartyInputs` 安全独立帧规划：起始玩家连续回合帧 + 非起始玩家基于 epoch 起始手牌/`deckCursor` 的第 1 帧可消费真实 `roll/useItem/shopBuy/mgInput`，其余 PASS，空队列回退默认启发式；`RoomChainSession.recordPartyInput/partyInputStats` 与 `OnlineHostSession/OnlineGuestSession.onInput` 接线静态断言；4 节点 `RoomChainSession` 真实输入队列自动对局仍达一致 EndBlock 且零违约/零 mismatch；默认 `planEpochPayloads` 1000 局 digest 不变）（party-input）、跨 peer 真实输入协议（`cross-peer-input.js`：独立签名 `__chainInput` v1 信封与结构校验/大小上限/会话/玩家/planId 绑定，`bundle → plan → ack → go` 四步握手、去重/冲突/迟到消息计数、`retryMs`/`maxSendsPerStage` 有界重传、`joint/empty/safe` 安全回退状态机；`planEpochPayloadsWithSharedInputs` 联合规划器消耗双方冻结输入且空输入与默认 planner 逐字节一致；`DuelMatchBridge` 可选 `crossPeerInput` 接线/未消费记录顺延/冻结输入回退；`RoomChainSession` 仅向对手玩家 peer 转发 `__chainInput` 并暴露 `inputEnvelopes` 统计与 `summary()` 跨端输入统计；4 节点真实输入（`maxInputsPerEpoch=12` 强制多冻结窗口）跨 peer 自动对局仍零违约/一致 EndBlock，双方冻结/消费跨多个 epoch、turn/render 记录均被双方消费、leftover 顺延且 `feed.consumed = 已消费 + crossInputLeftover`，两玩家 `crossInputTranscript().digest/entries/inputWindows` 消费统计一致；页面 opt-in 静态断言（main.js 仅由 `?crossInput=1`/`__P2P_CROSS_INPUT__` 在 duel 模式启用、状态 UI 暴露 `跨端输入 联合`/`联合摘要`/`输入窗口 冻结` 与 `inputEnvelopes`、`ROOM_DUEL_PARAMS` Wc/Wr=2400/1200、默认 `inputCommitReserveMs=500`、`e2e:chain:cross-input` 脚本与对齐 CommitWindow 驱动断言））（cross-peer-input）、跨端输入摘要与输入窗口（`chain-cross-transcript.test.mjs`：`digestJointPayloadPair` 双 payload 长度前缀摘要/玩家顺序绑定/畸形拒绝，`updateJointTranscriptDigest` 零/非法前值回退与链式绑定，`DuelMatchBridge` 无联合 epoch 时中性 transcript 与防御性拷贝、窗口溢出保留不丢且满窗口不从 feed 拉取、`_recoverCrossEpoch` 后 salvage 不重复回收）（cross-transcript）、玩家 TX ACK 与定向重试（`player-envelope.js`：`parsePlayerTxHeader` 严格解析 TX commit/reveal 头、`encodePlayerTxAck`/`decodePlayerTxAckEnvelope` 校验 v1 `__chainTxAck` 字段且拒绝畸形/跨会话/越界；`RoomChainSession` 首轮广播 4 矿工、本地注入仅一次，矿工对接受/重复/早缓冲 TX 回 ACK，发送端验证来源矿工 peer 映射、会话/玩家/类型/txHash 一致后记录 per-miner ACK，达到 `txAckMinPeers`（默认 1，支持 1..3）与本地接受后确认并抑制后续发送，重试跳过已确认 peer；伪造/跨会话/未知/重复 ACK 分别计数且不改状态，`playerTx` stats 暴露 `acksSent/acksReceived/acksInvalid/acksIgnored/ackDuplicates/confirmed/suppressed/localAccepted`；`DuelMatchBridge` 通过 `txDelivered` 在确认后停止阶段重试并计 `txConfirmed`，回调异常隔离回退有界重试；4 节点虚拟对局验证 ACK 确认、零重试、零非法；E2E 断言玩家页 ACK/确认计数与零非法 ACK，UI title 暴露 `玩家TX 发/ACK收/确认/重试`）（player-tx-ack）、`runChainDemo` 端到端/demo 产物/确定性 CLI 重复同 digest/账本 HTTP CLI/备份 CLI（integration）。

零依赖静态检查与可选类型检查：

```bash
npm run lint       # 134 个 JS/MJS 文件语法检查 + 642 条导入解析 + 浏览器代码禁用 innerHTML/eval 等
npm run typecheck  # tsc -p jsconfig.json（JSDoc + checkJs；本机需已有 tsc 或以 npx 运行 typescript）
```

可选的真实浏览器联机冒烟（不依赖任何 npm 包，使用本机 Chrome/Edge 的 CDP 协议）：

```bash
npm run e2e:browser            # 双浏览器：联机全流程 + 刷新恢复 + 触控 + 音效 + 回放；可用 CHROME_PATH=/path/to/chrome 指定
npm run e2e:multi              # 3 浏览器：观战中途加入 + 三人同房 + guest2 纯中继（?relay=1）全双工
npm run e2e:chain              # 4 浏览器：真实页面 ?chain=1&duel=1 自动对局到 EndBlock + Node 账本激活/结算/幂等
npm run e2e:chain:cross-input  # 4 浏览器：?chain=1&duel=1&crossInput=1，两轮真实回合 + 小游戏输入 → __chainInput 联合规划 → 链上执行 + 跨端摘要校验
```

它会在随机端口启动真实 `server.js`，拉起两个独立的无头浏览器实例（模拟两台机器），跑通：创建房间 → 邀请链接 `#room=` 自动预填 → 访客加入 → 双方大厅同步 → WebRTC DataChannel（或自动中继回退）→ 大厅聊天 → 房主开局 → 房主掷骰同步 → 访客点击掷骰经 `intent` 由房主权威结算 → 掷骰音效计数 → **访客对局中刷新**（`/api/session` 校验原令牌、`peerId` 不变、房主未转托管、状态一致、`hello → resendSync` 补发、DataChannel 重建）→ 小游戏覆盖层 / `mgsync` 推进 / 访客键盘输入到达房主并正确释放 / Canvas 实际绘制 → **390×844 移动端模拟**（虚拟方向键可见、无横向溢出、CDP 触摸 `touchStart/touchEnd` 经 pointer → virtual key → `mgInput` 驱动房主侧输入）→ **音效静音开关**（`localStorage` 持久化 + `aria-pressed`）→ **房主对局中刷新**（`/api/session` 保持 host 身份，优先从服务器检查点恢复权威状态（与访客快照共识交叉比对），棋盘/回合/玩家数据一致、无托管、`reset → 重新 offer` 重建 DataChannel、恢复后小游戏 `mgsync` 继续推进）→ 访客中途离开、房主端自动托管为机器人（托管）→ 房主中途离开、访客被提升为新房主并**留在派对视图接续对局**（旧房主座位自动转托管、回合/轮次/lastEventId 保留、提示「你已成为新房主」）→ 旧房主重新加入运行中的房间、自动进入派对视图以「观战」身份观看 → 新房主再离开、观战中的旧房主被提升为新房主并留在派对 → 踢人流程（被踢者回首页且同身份重进被 BANNED 拒绝）→ 本地同屏（2 人类 + 2 机器人）操作与回合推进 → 本地回放（记录帧、打开回放条、单步到下一帧并绘制棋盘、退出恢复实时视图）→ **回放导入**（把导出的 JSON 经首页导入路径送回：`File.text` → `parseReplayImport` → 离线回放查看器，标题含「回放」、帧数一致、单步并绘制棋盘、退出回首页；非法 JSON 被拒并提示且留在首页）→ 全程无 JS 异常。

`npm run e2e:multi` 会拉起 3 个独立无头浏览器实例，覆盖两部分场景：**观战**（2 人开局后第 3 人通过 `?relay=1#room=` 中途加入 → 进入观战视图、标题显示「观战」、无操作控件、房主玩家数仍为 2、房主掷骰后观战端经中继收到最新快照）与 **三人同房 + 纯中继**（3 人赛前全部加入，3 名真人开局；guest2 强制 `forceRelay` 无任何 WebRTC 链路；通过真实 UI 轮转 host → guest1 → guest2 回合；guest2 掷骰 `intent` 经信令 relay 到达房主并生效，三方状态收敛；轮末小游戏 `mgInput`/`mgsync` 同样走 relay；小游戏结束后三方收敛到第 2 轮；全程无 JS 异常）。

`npm run e2e:chain` 会启动真实 `server.js`（随机空闲端口、`127.0.0.1`）与 4 个独立无头 Chrome/Edge（各自 profile 与 CDP 端口；支持 `CHROME_PATH`/`BROWSER_PATH` 覆盖浏览器，`E2E_CHAIN_TIMEOUT_MS` 调整默认 180s 超时；无浏览器或 Node < 22 无全局 WebSocket 时打印 `SKIP` 并以 0 退出）：主机打开 `/?chain=1&duel=1` 创建房间，3 个访客用 `/?chain=1&duel=1#room=<CODE>` 加入 → 断言 4 页均 `active`/`autoMatch`、4 个唯一矿工席位、同一 `sessionId`/`genesisHash`、2 个玩家席位 → 等待真实页面自动对局完成（不再依赖 fake mesh）→ 逐页断言 `Done`、链高与 `stateRoot` 一致、`errors/callbackErrors=0`、矿工零 `faults/violations/divergences/invalid` 丢弃、玩家桥接 `mismatches/errors/revealsSkipped=0`、区块/commit/reveal 计数一致、矿工互回 `__chainTxAck` 且玩家页 `acksReceived/confirmed>0`、全页零非法 ACK、EndBlock ≥3 有效签名、UI 徽标显示完成状态与链高、矿工页无玩家 bridge、全程无未捕获 JS 异常/`console.error` → 从玩家页取 `settlementPayload()`，在 Node 重建同一 `buildRoomChainSession({params:ROOM_DUEL_PARAMS})` descriptor 校验 `sessionId`/区块头/末 epoch/结果/奖励，用 `decodeEndBlock`+`verifyEndBlock`+`pureVerifyBytes` 验签并断言两玩家 EndBlock 共享同一 95B 签名前像 → 在临时目录用 `LedgerService` + `activateRoomLedgerSession`/`settleRoomLedgerSession` 完成首次结算与第二玩家载荷幂等重放（`duplicate:true`、保留原 `endBlockHash`），校验 `totalReward` 与 `escrowRemaining`。失败时输出每页链状态、节点 faults/divergences/violations/lastSeen、mesh/transport 统计与 `/api/health` 便于定位。默认 `ROOM_DUEL_PARAMS` 已放大为 Wc=2400ms、Wr=1200ms 以吸收 100ms 页面 tick、真实对局 UI 首次实例化主线程停顿与 PartyMesh 中继抖动。

`npm run e2e:chain:cross-input`（等价 `node scripts/e2e-chain-duel.mjs --cross-input` 或 `E2E_CHAIN_CROSS_INPUT=1`）在同一 4 浏览器 E2E 上使用 `/?chain=1&duel=1&crossInput=1`：先断言四页 `crossInputMode=true`（普通模式断言 false）、链先暖到 2 块且四节点对齐在同一 CommitWindow 的早段（剩余 ≥1800ms），再由 host 临时设置 `lobby.settings.minigameEveryRounds=2` 并点击真实「开始游戏」按钮启动 4 人 `OnlineHostSession/GuestSession`（仅在构造期临时固定 `Date.now/Math.random=0.001` 生成固定 seed，使前两轮每页各有 2 次完整回合动作且无跳过/商店/小游戏格，第 2 轮结束进入真实 `tug-war` 小游戏）；驱动循环让四页各自在本地回合 `roll`/`shop` 阶段调用真实会话 `act('roll')` / `act('shopBuy',{itemId:null})` 直到每页 `bySource.turn>=2` 且进入小游戏，再通过各页 `app.input.pressVirtual('Space'/'KeyD')` + 释放驱动真实小游戏输入（host 经 `_loop`/`getInput()`、guest 经派对渲染循环的 `sendMgInput()` → `onInput` → `partyInputFeed`），等待每页 `recorded>=3 && turn>=2 && render>=1 && mgInput>=1`。在默认 E2E 的共识/EndBlock/账本断言之外，cross 模式断言：四页 page feed 均记录两回合动作与真实小游戏输入；玩家页 `crossPeerInputEnabled=true`、`crossPeerModes.joint>=2`、`crossPeerInput` 双向 bundle/plan/ack/go 多轮多阶段无 invalid/rejected、`inputEnvelopes` 多轮收发且 invalid/sendFailures=0；玩家 `partyInputConsumed>=2` 且 turn>=2、render>=1、mgInput>=1，`player.inputUsage.consumed===partyInputConsumed`，`feed.consumed===partyInputConsumed+crossInputLeftover`；`match.inputWindows` 显示 `frozenEpochs>=2`、`plannedEpochs>=2`、`jointWithInput>=2`、`jointWithTurn>=1`、`jointWithRender>=1` 且累计 leftover 结转；两玩家页 `chain.crossInputTranscript()` 的 `digest` 相同且逐 epoch `entries`（planId/payloadDigest/stateRootBefore/stateRootAfter/consumed/bySource/byOp）完全一致，联合消费覆盖至少 2 个 active epoch，双方各消费 2 条真实回合记录与 ≥1 条真实小游戏输入，窗口 `leftoverMax/leftoverCarried>=1` 且 `jointConsumed===transcript 消费合计`；UI 文本/title 暴露 `跨端输入 联合`、`联合摘要 <digest前8位>`、`输入窗口 冻结`；非玩家矿工页不处理 `__chainInput`。跨端协议仍允许按安全矩阵降级为 safe/empty（E2E 在健康路径断言全部 joint epoch 摘要一致）；链上执行仍是确定性 duel 内核映射，并非完整 Pummel 棋盘/小游戏物理规则上链。

---

## 文档索引

- [架构说明](docs/architecture.md)
- [协议（HTTP API / 信令 / P2P 消息 / 小游戏快照）](docs/protocol.md)
- [安全设计与检查清单](docs/security.md)
- [部署指南（Node / nginx / Docker / coturn / 静态托管）](docs/deployment.md)
- [游戏设计（规则 / 棋盘 / 道具 / 小游戏 / 键位）](docs/game-design.md)
- [锁步对战链 v2.0（确定性内核 / BFT 矿工 / 账本托管 / 回放分叉 / 实现映射与边界）](docs/lockstep-chain.md)

## 已知边界

- 房间状态为单实例内存态：重启即清空；横向扩容需要粘性会话或外置状态存储（当前定位单实例）。
- 房主**刷新**页面时优先从服务器托管的**权威检查点**恢复（房主会话每次状态变化 800ms 节流上传 + `pagehide` keepalive 冲刷，房主离开/超时即清除），其次是访客快照共识（仅当 ≥2 名不同访客提交相同快照且 `lastEventId` 严格更新时才覆盖检查点）；因此单个访客无法用伪造快照覆盖检查点，零访客（仅房主 + 机器人）时也能恢复。检查点仅在内存中且可能落后于最新的访客状态（最多约 800ms 的节流窗口，若页面崩溃未冲刷）；若检查点与访客快照都不可用则回大厅。若对局中刷新时正在小游戏，该小游戏从 0 秒重新开始（棋盘与回合状态完整保留）。房主**离开或超时**时新房主用自己持有的最新快照接续对局，旧房主座位转为机器人托管。仅当检查点缺失且恰好只有 1 名访客应答时，才回到旧的单应答信任边界（P2P 互信模型，非强防作弊竞技）。
- 刷新恢复令牌只存在 `sessionStorage`（同标签页刷新有效，关闭标签即清）；若访客或房主直接关闭标签而不点「离开」，服务器会在 `peerStaleMs`（默认 45s）无轮询后清理该成员：期间房主端视为在线，访客超时后转为机器人托管；房主超时后同样触发 `host-changed`，由新房主按上述迁移流程接续对局（不会直接把所有人踢回大厅）。
- 无 TURN 且双方处于对称 NAT 时，WebRTC 直连会失败并自动退化为信令中继：功能可用，但小游戏输入延迟升高（建议生产配置 coturn）。在 URL 后追加 `?relay=1` 可强制该客户端跳过 DataChannel、全程用信令 relay（用于调试与 `npm run e2e:multi` 自动化验证）。纯中继下房主广播（`sync`/`mgsync`/聊天）合并为单条无 `to` 的 `/api/signal` 请求，`mgsync` 为 10Hz；每个访客因此每秒产生约 10 次长轮询。已鉴权的 poll/signal/ice/checkpoint 等按**每个 peer** 独立计桶（默认 `poll` 600 容量 / 16 次每秒补充、`signal` 900 / 20），同一 NAT 出口下的多个成员不会互相消耗配额；只有未鉴权路由（房间列表、建/加房、健康检查）与非法令牌仍按 IP 计桶。
- 踢人封禁默认按 `playerId` + 服务端签名的 HttpOnly 身份 cookie（`p2p_cid`，30 天）封禁，封禁 10 分钟（`limits.banMs`）。`limits.banByIp` 默认 `auto`：被踢者 IP 若未被其他当前在房成员共享，则同时记录 `ip:` 封禁键——单独来自某 IP 的骚扰者清 cookie + 换 `playerId` 重进仍会 `BANNED`；同 NAT 组内踢人时不会误伤仍在房的其他成员，但若之后同一 NAT 的新玩家在 10 分钟内加入仍可能被挡住。设为 `1`/`true` 始终按 IP（同 NAT 必误伤），设为 `0`/`false` 则只按 `playerId` + cookie（清 cookie 换 `playerId` 即绕过）。跨域部署时只有 `P2P_CORS_ORIGINS` 白名单来源 + HTTPS 下浏览器才保存并携带 `SameSite=None; Secure` 的 `p2p_cid`；被浏览器第三方 cookie 策略拦截时退化为仅 `playerId`（及 auto/强制 IP）。
- 观战位上限 `limits.maxSpectatorsPerRoom`（默认 4）与玩家座位分离；房间满员时普通加入返回 `ROOM_FULL`，以 `spectator:true` 加入则占观战位并返回 `role: "spectator"`。观战身份玩家不参与房主选举（有座位玩家优先），但在只剩观战者时也可被选为新房主。
- 回放保存在各客户端会话内存中（最多 600 帧，随离开/新开局清空），可在回放条「⬇ 导出」下载为 `pummel-p2p.replay` JSON 文件（含全部帧与房间/模式元信息，不含小游戏过程画面）；首页「📂 导入回放」可在本地回放查看器打开导出的 JSON（≤2MB、≤600 帧，逐帧必须通过与房主恢复相同的 `isValidRestoreState` 语义校验，不支持其它格式/版本，也不解析任意自定义回放）；导入/查看完全在本机进行，无云端分享或上传。
- 线上聊天与对局消息在直连时端到端经 DataChannel，不落盘；中继回退时会经过信令服务器的房间历史（内存，条数上限 `limits.maxHistory` 且总字节受 `limits.maxHistoryBytes` 约束，超出淘汰最旧消息）。
- 锁步对战链（`src/chain/`）是 v2.0 文档的零依赖参考实现，不是生产级完整栈：传输默认使用进程内 `SimNetwork`；已提供符合现有 PartyMesh 事件/发送模型的链消息适配层 `MeshChainTransport`（JSON 十六进制分片/重组、资源限额、链路断开清缓冲与 `peer-down/peer-up` 事件，单测覆盖真实 `PartyMesh.subscribe` 与 genesis 二进制 relay 重组；可选 envelope 级 reliable 模式：`a:1` 分片 + `{v:1,t:'ack',id}` ACK 信封、`ackTimeoutMs=200`/`ackMaxRetries=3` 有界重传、delivered 缓存 256/TTL 30s 重复抑制并重发 ACK、`reliableMaxPending=64` 上限拒绝、peer-down/detach 取消，默认关闭且需 `prune(now)`/runtime `tick()` 驱动；ACK 未签名，仅应用层传输提示，不替代链消息验签/业务重试，也不是 QUIC 传输层可靠性）、浏览器同步纯 JS Ed25519（`keys-pure.js`，无 `node:*` 依赖，RFC 8032 + Node 逐字节交叉测试，BigInt 非恒定时间，仅参考/游戏客户端用途）与浏览器安全 `MinerRuntime`（装配 `MinerNode`+`MeshChainTransport`，默认纯 JS 签名/验签，`peer-up` 自动 `requestSync`/`retryFinality`；启动前 `peer-up` 默认去重排队并在 `start()` 后补发（`replayPeerUpOnStart=false` 可关闭，`peer-down` 移除），可选 `autoTick=true` 启用内置 `setInterval` ticker（默认 50ms、Node `unref`）；`stats()` 汇总；`MinerRuntime` 自身无 UI/自动重连（页面 `?chain=1` 由 `RoomChainSession` + `ui/chain.js` 提供状态徽标）；`build-site` 仅复制 20 个浏览器安全链模块到 `deploy-site/chain/`；页面主流程已通过 `src/chain/room-chain.js` 的 `RoomChainSession` 在 `?chain=1` 时随真实房间创建/重建/销毁 `MinerRuntime` 并显示大厅/对局状态徽标（4+ 在线取排序前 4 名 peer 为矿工，前 2 名矿工 peer 兼任玩家 0/1；创世与私钥由公开 `roomId`+peer 列表确定性派生，仅参考/演示用途，不可用于真实资金或免信任场景；peer 名单变化会重建创世且不迁移链状态；已提供无头 4 浏览器完整对局 E2E `scripts/e2e-chain-duel.mjs`（`npm run e2e:chain`，真实 `server.js` + 真实 `?chain=1&duel=1` 页面流程自动对局到 EndBlock，并在 Node 侧验证 descriptor、EndBlock 验签、账本激活/结算/幂等；需 Node ≥ 22 与本机 Chrome/Edge，缺失时打印 `SKIP` 退出 0）；`RoomChainSession` 默认开启 `MinerNode` 的 Genesis quorum barrier（`MinerNode` 自身默认 `startBarrier=false` 保持旧测试/确定性时钟行为）及 epoch 相位错位缓冲（仅缓存相邻相位早到的 commit/reveal/header/vote 并在进入对应相位后重放，不替代传输可靠重传/确认，不改变链上消息验签与多数派规则）。`?chain=1` 默认仍只跑创世/心跳；`?chain=1&duel=1`（或 `window.__P2P_DUEL_MODE__`）启用 `autoMatch` 自动对局：浏览器安全 `DuelMatchBridge` 用公开 `dealSeed` 的确定性 `planEpochPayloads` 生成并签名玩家 TX（`__chainTx` 独立应用层信封，每阶段最多 4 次/90ms 间隔；矿工接受/重复/早缓冲后回未签名应用层 `__chainTxAck`，发送端本地矿工接受 + 至少 1 个远端矿工 ACK 后停止该阶段重试，未确认重试只发给未 ACK 的矿工 peer，ACK 丢失仍按原上限重试），经矿工环 gossip 补齐并确认区块，在 `Done` 后生成 `buildSettlementPayload` 结算载荷（含 ≥3 签 EndBlock；Node-only `room-ledger.js` 可据此激活并结算账本）；页面在线会话的真实 Pummel 回合/渲染输入默认经 `onInput → RoomChainSession.recordPartyInput → PartyInputFeed → planEpochPayloadsWithPartyInputs` 只影响本机安全 planner：K 帧载荷在不知道对手输入时先行签名，因此只消费“保证合法”的本机帧（开局玩家本回合内的连续 draw/play/pass 帧；非开局玩家仅第 1 帧基于 epoch 起始手牌/`deckCursor` 的 PLAY/DRAW/PASS；其余帧固定 PASS）；页面仅在显式 `?chain=1&duel=1&crossInput=1` 或 `window.__P2P_CROSS_INPUT__=true`（需同时开启 `chain` 与 `duel`，默认关闭）时由 `main.js` 把 `runtimeOptions.matchOptions.crossPeerInput=true` 传给 `RoomChainSession`；启用 `cross-peer-input.js` 跨 peer 输入交换：双方每个 epoch 把本地冻结输入切片（≤64 条/包，信封 ≤16KB）作为玩家密钥签名的独立 `__chainInput` 应用层信封只发给对手玩家 peer，经 `bundle(双方) → plan(玩家0) → ack(玩家1) → go(玩家0)` 握手后用 `planEpochPayloadsWithSharedInputs` 消耗双方输入共同规划；`DuelMatchBridge` 在 `Genesis` 预取 epoch 0、在上一 epoch 的 `RevealWindow/Propose/AwaitHeader/VoteCollect` 预取下一 epoch 握手（`_prefetchedEpochs`/`_plannedCrossEpochs`，结束时把未消费预取记录回收到 `crossInputLeftover`），`RoomChainSession._onInputEnvelope` 收到合法信封后立即 `tick(now)` 推进握手，截止超时按安全矩阵回退（玩家0 未收 ack → 本机 safe 独立帧；玩家1 收 plan 未收 go → 空 payload；未收 plan → safe）；`inputCommitReserveMs=500` 给回退 commit 留出广播时间，迟到消息验证后忽略，未消费冻结记录顺延到下一 epoch；重传由 `tick(now)` 按 `inputRetryMs=60`/最多 `inputMaxSends=4` 驱动、无独立传输层可靠保证；`summary()` 与 `#chain-status` title 暴露 `跨端输入 联合/空/安全` 与 `输入信封 发/收/错` 统计；`ROOM_DUEL_PARAMS` 默认 Wc=2400ms/Wr=1200ms。该选项默认关闭；默认 `?chain=1&duel=1` 自动演示/`npm run e2e:chain` 仍使用空队列确定性回退；`npm run e2e:chain:cross-input` 在 opt-in 页面启动真实 4 人 Pummel 会话，四页各自完成两轮真实回合动作与真实小游戏输入（虚拟键经 host `_loop/getInput` 与 guest 渲染循环 `sendMgInput` 进入各自 `partyInputFeed`，`minigameEveryRounds=2` 使第 2 轮后进入 `tug-war`），并验证 `__chainInput` 跨端握手多阶段多 epoch、输入窗口冻结/消费/结转、两玩家 `crossInputTranscript()` 的联合摘要 digest 与逐 epoch entries 完全一致（含 planId/payloadDigest/前后 stateRoot/消费计数/来源与操作分类）后进入链上执行与结算；当前边界是“真实页面多回合 + 小游戏输入 → 跨 peer 联合规划 → 确定性 duel 链上执行”的应用层闭环，而不是完整 Pummel 棋盘/小游戏物理状态机锁步：链上仍由 `planEpochPayloadsWithSharedInputs` 把真实 turn/mgInput 记录映射为合法候选动作并在 duel 内核上执行，`crossInputTranscript` 仅是本地诊断/验证摘要（不签名、不进入区块共识），Pummel 页面同步仍由房主权威；每个 epoch 仍冻结一个输入窗口并预取，迟到输入最多顺延约 1–2 个 epoch（剩余可继续结转，无跨 epoch 无限保序承诺）；跨端握手/信封仍无独立传输层 ACK 或可靠流，允许按安全矩阵降级为 joint/empty/safe，且浏览器不执行账本托管。且同一 tip 不同矿工的 EndBlock 合并签名数可能为 3 或 4 导致 `endBlockHex` 字节不同（语义字段与奖励/区块头一致且各自验签有效），账本按幂等键判定时会对不同字节的变体验签并比较 95B 签名前像：仅有效签名子集不同（如 3/4 签或另一组 3 签）则按 `duplicate:true` 幂等接受且不重复入账，无效签名变体拒绝为 `BAD_END_BLOCK_SIGS`，不同前像仍为 `ALREADY_SETTLED`；既有 `PartyMesh` 已实现默认 30s ICE 路径重探测（`iceReprobeMs` 默认 30000，`0`/`false`/`?relay=1` 禁用：relay 回退每周期重发直连 offer，TURN 中继候选经 `getStats()` 检测后原地 `restartIce` 重协商且保留 DataChannel，host/停止/直连仅跳过，`getStats`/restart 失败可回退 fresh offer；链层自身不调度 ICE）；KCP 分支 `src/chain/kcp.js` 提供零依赖 KCP1 风格消息式 ARQ（滑动窗口/逐段 ACK/RTT-RTO 自适应/自动重传/重复抑制/分片重组/有序交付，`KcpMesh` 兼容 `MeshChainTransport` 的 `sendTo`/`subscribe`/`tick` 表面并可注入任意不可靠数据报收发）及 5 项丢包/乱序/重复/超时测试，但不含 TLS/QUIC 1 握手/拥塞控制，也未默认接入页面 PartyMesh 传输；**QUIC/TLS1.3 仍未实现，也无自动重连**（KCP1 风格 ARQ 与传输层/应用层 ACK、有界重传分支已提供，但均非 QUIC 传输层）（阶段 1 真实网络指标待联调；适配层本身不分页，链层 `SYNC` 已实现协议分页与有界重试：`requestSync` 单飞续页默认 16 块/页、`maxBlocks` 上限 256、默认 `syncRetryMs=100ms`/`syncMaxRetries=3`/`syncMaxPages=256`，重试耗尽计 `syncFailures` 后需调用方重启；Done 节点已实现应用层 finality outbox（默认 `finalityPush=true`，进入 Done 向其余矿工定向单播最终 EndBlock，每 peer 默认 `finalityRetryMs=120ms`/最多 `finalityMaxAttempts=4` 次有界重试，以签名 Done 心跳或同结果 ≥3 签 EndBlock 确认，可选同步 `finalityStorage` 快照持久化与重建恢复、`retryFinality` 重连重启，`finalityState()/stats()` 计数，`finalityPush=false` 可关闭），但需调用方持续 `tick(now)`（`autoTick` 可选）驱动；直接使用适配层时链路恢复后不会自动发 `SYNC_REQ`，未启用 reliable 时也不会自动重传已发消息（`MinerRuntime` 默认在 `peer-up` 自动调用 `requestSync`/`retryFinality`，启动前 `peer-up` 默认排队至 `start()` 后补发，但仍无自动重连/QUIC 传输层 ACK）；窗口内 commit/reveal 补齐使用应用层矿工环定向 gossip（每个有效 tx 初始向环上下一矿工转发 1 份，并在窗口内按计划最多重传 3 次，无 ACK、靠接收端去重；属链层业务 gossip，独立于 `MeshChainTransport` 可选 reliable envelope ACK）；账本主服务 `chain-ledger-server.mjs` 默认已切到 Raft 模式（`P2P_LEDGER_MODE=raft`）：默认单节点使用原子 JSON 文件存储 `FileRaftStorage` 启动并立即成为 leader，周期快照默认 60s（`P2P_RAFT_SNAPSHOT_INTERVAL_MS=0` 关闭）；3 副本通过 `P2P_RAFT_PEERS`（`id=http://host:port,...`）经 `RaftHttpTransport` 的 `POST /raft/message` 交换 RPC（可选共享 `P2P_RAFT_CLUSTER_TOKEN`），也可用 `P2P_RAFT_PG_HOST` 或 `P2P_RAFT_STORAGE=postgres` 经 `PostgresPool` + `PostgresRaftStorage` 持久化（schema 自动迁移记录、连接池、重复读 load、快照事务压缩、连接类错误重试）；`P2P_LEDGER_MODE=wal` 仍保留单实例 + JSONL WAL + 自包含 WAL 备份/校验/恢复工具（日备份可配 cron）+ 取消/过期退款运营接口 + FrozenAudit 人工仲裁状态机（timelock 期满需显式 finalize，无独立仲裁员签名/玩家链上申诉/自动裁决；过期扫描需外部 cron 调用）。Raft 实现：`raft.js` 静态 3 副本选举/日志复制/term+vote+log 先持久化再响应/冲突截断/多数派提交/重启重放/read-index/`takeSnapshot` 快照与日志压缩/`InstallSnapshot` 滞后副本追赶；`raft-ledger.js` 以 Raft 日志复制 `LedgerService` 15 个写方法并注入确定性 `nowMs`/缺省 `sessionId`，默认本地读，可选 `forwardToLeader` 回调，`linearizableRead/linearizableGet*` 经 read-index+apply，`snapshot()` 导出账本事件快照并压缩日志，`applySnapshot` 通过 `LedgerService.fromEvents` 恢复并校验 ledger 公钥/seq；`ledger-http.js` 异步兼容 `RaftLedgerReplica`（线性一致 GET、follower→leader 同路径 HTTP 代理、`X-Raft-Proxy-Hop` 有界/防环、`X-Raft-Proxied-By`、421 + `leaderId/leaderUrl`/`X-Raft-Leader`/`X-Raft-Leader-Url`、`/raft/message` RPC、admin `/raft/snapshot` 与 `/raft/backup`）；`ledger-http-client.js` 客户端按 421 leader hint/307/308 自动有界重定向并防环；`raft-backup.js` 与 `chain-ledger-backup.mjs` 支持 `raft-backup`（从任意节点自动重定向到 leader 触发快照并下载带 BLAKE3 摘要与账本 Ed25519 签名的完整快照+尾日志清单）、`verify`（自动识别 Raft/WAL，校验摘要/签名/事件与尾日志重放/统计，`--seed` 校验账本身份）、`restore`（还原快照+已提交尾日志为 JSONL WAL，默认拒绝覆盖需 `--force`）。**仍未实现/边界**：页面仍不托管账本；无动态成员/联合共识、pre-vote/leadership transfer；无增量/压缩账本快照格式，备份清单保存完整 events 且无自动加密/轮转/远端对象存储；Postgres 已提供连接池、事务封装（含回滚）、schema 迁移记录、连接类错误重试与 `tlsOptions`（ca/cert/key/servername）配置，但无 extended query/prepared/COPY/LISTEN-NOTIFY/类型 OID 映射/多主机路由，也无真实 PostgreSQL 实例 E2E（专项测试使用假 wire server 与内存 SQL client，TLS 仅配置与拒绝路径测试、未做真实证书握手）；Raft RPC/HTTP 代理仍无生产级 TLS/双向认证/重试封装（cluster token 为明文共享头）；文件存储无跨进程锁/fsync 调优；各副本仍需自行保证同一 `ledgerSeed` 与相同的确定性状态机输入（详见 docs）；1000 局确定性门禁已在 CI 覆盖 Windows/macOS/Linux 桌面 Node 与无头 Chrome Web 运行时（与 Node 同 digest），**未接 Android 原生/WebView 自动化**；v1 手牌隐私采用哈希承诺 + Merkle 开牌，不含 ZK，“查看对手手牌”类玩法不支持；违规标记不自动扣币/判负，实名/KYC、保证金托管未实现；FrozenAudit/Done 后迟到链消息已不再全量忽略：Done 矿工仍响应 `SYNC_REQ`（按页返回缺失区块+末页最终 EndBlock）、对迟到部分 EndBlock 单播回发最终块、接受心跳更新 `lastSeen`，迟到 tx/投票/区块头/同步响应仅计 `dropped.late`，冲突终局块记 `conflicting_endblock_after_done`；`SYNC_RESP` 已支持分页/单飞续页/有界重试与旧版整包兼容但无压缩；Done 节点已实现 finality outbox（进入 Done 主动向其余矿工定向单播最终 EndBlock，每 peer 默认 120ms/最多 4 次有界重试，以签名 Done 心跳或同结果 ≥3 签 EndBlock 确认，同步 storage 快照持久化与重建恢复，`retryFinality` 重连重启），但仍属应用层队列：需调用方持续 `tick(now)`（`MinerRuntime` 可选 `autoTick`）驱动，直接使用 `MinerNode` 时链路恢复不自动重连/不自动发 `SYNC_REQ`（`MinerRuntime` 默认在 `peer-up` 自动触发，启动前 `peer-up` 会排队至 `start()` 后补发），持久化只保存 outbox 快照且适配器需同步 `getItem/setItem`，不依赖传输层 ACK（`MeshChainTransport` 可选 reliable ACK 仅作 envelope 级优化）；落后矿工仍须先 `requestSync`/`SYNC_REQ` 补齐区块（`MinerRuntime` 会在 `peer-up` 自动发起）；账本拒绝后的重试仍需调用方处理。旧派对游戏的房主恢复 `1 名访客应答` 边界仍仅存在于原 WebRTC 星型模式；锁步链模式没有房主权威，2 玩家输入经 3-of-4 矿工确认与 EndBlock 账本结算。详见 [docs/lockstep-chain.md](docs/lockstep-chain.md)。