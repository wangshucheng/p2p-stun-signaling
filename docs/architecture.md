# 架构说明

## 1. 总览

```
┌──────────────────────────── 浏览器 A（房主 Host）────────────────────────────┐
│ public/js/main.js  (App 控制器：身份 / API+Mesh / 刷新恢复 / 房主离开接管 / 委托 UI)  │
│   ├─ js/ui/{dom,home,lobby,party,replay}.js  首页 / 大厅 / 派对视图 / 回放（纯 DOM 构造）  │
│   ├─ js/net/api.js        REST 客户端（Bearer 令牌、超时、错误归一化、Retry-After）      │
│   ├─ js/net/mesh.js       PartyMesh：长轮询 + WebRTC 星型网 + relay 回退       │
│   ├─ js/game/online-session.js  OnlineHostSession                             │
│   │      └─ 权威 GameCore（/shared/game-core.js） + 小游戏模拟器（rAF 定步长）  │
│   └─ js/game/board-view.js / minigame-view.js  Canvas 渲染                     │
└───────────────┬──────────────────────────────────────────────▲───────────────┘
                │ HTTP 长轮询 /api/poll、/api/signal（SDP/ICE/relay）│ RTCDataChannel "party"
                ▼                                              │ (不可用时自动改走 relay)
┌──────────────────────────── 信令服务器（Node，零依赖）─────────────────────────┐
│ server.js → http-app.js                                                      │
│   ├─ 鉴权：HMAC-SHA256 令牌（auth.js）                                        │
│   ├─ 限流：令牌桶（rate-limit.js，按 IP + 路由桶）                             │
│   ├─ 路由：/api/health /config /rooms /poll /signal /leave /session /ice     │
│   ├─ 静态：public/* 与 /shared/*（共享内核）                                  │
│   ├─ 房间管理（rooms.js）：8 人上限、历史游标、长轮询唤醒、踢人封禁、房主选举、清理器 │
│   └─ TURN（turn.js）：coturn use-auth-secret 临时凭证                         │
└──────────────────────────────────────────────────────────────────────────────┘
        ▲ 长轮询 /api/poll（offer/answer/candidate/relay）        │ /api/ice
┌───────┴──────────────────── 浏览器 B..H（访客 Guest）────────────────────────┐
│ OnlineGuestSession：发送 intent / mgInput，接收 sync / mgsync 并渲染           │
└──────────────────────────────────────────────────────────────────────────────┘
```

同一份 `src/shared/*` 通过 `/shared/*.js` 暴露给浏览器；Node 测试直接 `import` 同一批文件，规则引擎与小游戏模拟器在服务端测试和浏览器运行之间**完全同构**。

## 2. 服务端模块

| 模块 | 职责 | 关键设计 |
| --- | --- | --- |
| `config.js` | 配置加载与校验 | 分层合并：`config/default.json` ← `config/local.json` ← `P2P_CONFIG` 文件 ← `P2P_*` 环境变量；`validateConfig` 约束范围（端口、人数 ≤ 8、secret 长度告警等）；`resolveProjectPath` 解析 `publicDir`/`sharedDir` |
| `auth.js` | 令牌 | `v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>`；payload `{sub:peerId, room, playerId, name, iat, exp}`；`verifyToken` 用 `crypto.timingSafeEqual` 并校验过期与字段类型 |
| `rate-limit.js` | 限流 | `TokenBucketLimiter`：`Map<bucket, Map<key, {tokens, updatedAt}>>`，`consume` 返回 `{allowed, remaining, retryAfterMs}`；周期性 `sweep` 清理空闲桶，`unref` 定时器不阻塞退出 |
| `ip.js` | 客户端 IP 归一化 | `normalizeIpKey(raw)`：去空白/方括号/`%zone`；IPv4-mapped IPv6（`::ffff:a.b.c.d`，点分或 hex 形式）折回 IPv4；IPv6 聚合到 `/64`（`xxxx:xxxx:xxxx:xxxx::/64`），使同一前缀内换地址无法获得新限流/封禁桶；无法解析的输入按 trim+小写原样返回 |
| `json-persist.js` | 合并异步 JSON 持久化 | `createJsonPersister({file, snapshot, label, logger})`：`persist()` 只标脏并调度一次异步写（临时文件 + `rename` 原子替换），同一事件循环轮次内多次变更合并为 1 次全量序列化写盘；串行单飞、不重叠写；`flush()` 等待全部待写；`writes/pending/lastError` 诊断字段；故障只告警不崩溃（由各 store 的 `flush()` 在 `close()`/退出前兜底） |
| `turn.js` | ICE/TURN | `makeEphemeralTurnCredential`：`username = <expiry>:<userId>`，`credential = base64(HMAC-SHA1(secret, username))`（coturn `use-auth-secret` 标准）；静态用户名/密码作为回退；`buildIceServers` 组装 `RTCIceServer[]` |
| `rooms.js` | 房间与信令状态 | `RoomManager`：房间 6 位大写码；`peers: Map<peerId, peer>`（`role: player|spectator`、`cid`、`ip` 仅服务端保存）；`history`（条数上限 `maxHistory` + 总字节预算 `maxHistoryBytes`，超出先淘汰最旧）+ 单调 `seq`；长轮询 waiter 每 peer 至多一个，新 poll 到来先 `_wake` 旧响应避免悬挂；`leave`/`kick`/超时清理都会广播 `peer-left`，房主离开触发 `host-changed`；`kick` 按目标成员加入时记录的 `playerId` + 签名身份 `cid`（+ 可选 `ip`，`limits.banByIp`）记入 `banned` `banMs`；房主选举优先有座位的玩家、其次观战者；`joinRoom` 支持 `spectator`（观战位独立上限 `maxSpectatorsPerRoom`，不占玩家座位）；房间带 `lastLadderAt`（天梯上报节拍锚点）；`isPlayerIdActive(playerId)` 判断某 id 是否正坐在任意活跃房间（旧号认领防抢注）；`stats()` 提供健康指标；sweeper 定期清理超时成员与空闲房间 |
| `ladder.js` | 天梯积分存储与战报校验 | `LadderStore`：`playerId → {points, wins, games, streak, bestStreak, dayKey, dayPoints}` + 有界 `matchId → 结算快照` 幂等缓存；`recordMatch` 仅冠军加分（`computeWinPoints(真人玩家数)`，败者 0 分不扣分）并维护排名/段位/连胜；`dailyPointCap`（默认 500，0 关闭）按 UTC 日封顶单号得分（超出后胜场/连胜照记、`winPoints` 记 0）；单文件 JSON 经 `json-persist.js` 合并异步原子持久化（`flush()` 等待落盘，损坏告警后从空开始）；`parseLadderReport` 校验 `matchId` 以 `<roomId>-` 开头、上报体与活房在座成员（排除观战/已离开）、`winnerId ∈ players`；`src/shared/ladder.js` 为服务端/浏览器共用的规则、段位与排序 |
| `identity.js` | 服务端玩家身份 | `IdentityStore`：服务端生成 `playerId = u-<18 hex>` 与 256 位随机 `playerSecret`（仅落盘 `sha256(secret)`）；按规范化昵称去重分配 4 位 `#discriminator`（`1000`–`9999`），`displayName = 昵称#数字`；`authenticate` 常量时间校验密钥哈希，`setName` 改名（同名保留标签、换名重新分配）；单文件 JSON 经 `json-persist.js` 合并异步原子持久化（`data/identities.json`，`flush()` 等待落盘），`maxIdentities` 上限与损坏容错；`src/shared/identity.js` 为服务端/浏览器共用昵称清洗（含零宽/双向控制字符与 NFC）、显示名格式与身份码 `p2p1.<playerId>.<secret>` 编解码 |
| `http-app.js` | HTTP 层 | `createApp(config, {logger, now, secret})` 返回 `{server, rooms, ladder, identities, limiter, config, close, log}`；路由表（含身份签发/登录/改名与天梯接口）、`getIp`（`trustProxy` 取右侧第 N 跳后经 `normalizeIpKey` 归一化：IPv4-mapped 折回 IPv4、IPv6 聚合 `/64`，同时用于限流键与封禁 `ip:` 键）、`resolvePeerIdentity`（已注册 `playerId` 必须带正确 `playerSecret`，否则 `401 IDENTITY_MISMATCH`；认证入座以服务端 `displayName` 覆盖自报昵称；未注册且无密钥的旧式 `playerId` 走兼容路径，`validateName` 剥 `#/＃` 与不可见字符，使其无法伪造 `昵称#数字`）、`authenticate`（Bearer 头或 body.token，校验令牌 ↔ 在线 peer ↔ playerId 一致）、`checkRate`（429 + `Retry-After`）、`readJsonBody`（Content-Type 校验 415、体积上限 413 不销毁连接、JSON 对象校验 400）、静态文件 ETag/304 与路径穿越防护、全局安全头与 CSP（`object-src 'none'; form-action 'none'`；TLS 时下发 HSTS）、CORS 白名单（OPTIONS 非白名单 403）、HTTP 超时上限（`headersTimeout` 10s / `requestTimeout` 30s / `keepAliveTimeout` 5s / `maxHeadersCount` 100）、`close()` 停服并 `flush()` 两个 store |
| `server.js` | 入口 | `startServer(config)`；SIGINT/SIGTERM 优雅退出；启动日志输出 STUN/TURN 配置状态 |
| `stun/stun-server.js` | 独立 STUN | RFC 5389 Binding Request/Response，XOR-MAPPED-ADDRESS 编解码；IPv4/IPv6（`family=6` 默认绑定 `::`）；per-IP 令牌桶；统计 `requests/replied/ignored/rateLimited/sendErrors`；导出 `createStunServer/runSelfTest/...` 供测试与 CLI 使用 |

### 房间与长轮询

- 加入房间返回 `token`、`peerId`（服务端生成 `p` + 8 hex）、`seq`（当前游标快照）。
- 客户端携带 `since=<已见 seq>` 长轮询；服务器过滤 `seq > since && from !== me && (to 为空 || to === me)`；`wait` 被钳制到 `limits.maxWaitMs`（默认 8000ms）。
- 无 `since` 参数时游标取当前 `room.seq`（"只看新消息"）；客户端重复加入/重连时用显式 `since=0` 可重放历史（被 `maxHistory` 截断时响应带 `truncated: true`）。
- 任何 `addMessage` 都会唤醒房间内所有等待中的 waiter，实现即时推送（poll 返回后客户端立即发起下一次长轮询）。

### 天梯积分（房主上报 + 幂等结算）

- **谁上报**：对局由房主权威结算。`OnlineHostSession` 的 `state.phase === 'finished'` 且 `state.winnerId` 非空时（`update` 事件或恢复/迁移后的 `_attachSession` 都会触发），当前房主（`app._isHost()`）执行 `_maybeReportLadder()`：把 `state.players` 中非机器人座位（`peerId`）经大厅花名册映射为稳定的 `playerId`，过滤掉已不在座/观战/机器人，若真人 ≥ 2 且冠军是其中一员，则 `POST /api/rooms/:id/ladder/report {matchId, players, winnerId}`。
- **幂等键**：`matchId = <roomId>-<state.gameId>`（`GameCore.startGame()` 生成 `gameId` 并写入状态；旧检查点缺省时退回 `roomId + lastEventId + round + winnerId`）。房主刷新/迁主后用同一 `gameId` 重报，服务器返回 `duplicate: true` 的原结算结果，不重复加分。
- **广播**：上报成功后房主 `mesh.sendBroadcast({k:'ladderResult', ...})`，访客在胜利面板渲染各自的 `delta`/新总分/段位/排名；房主本地直接使用 HTTP 响应。广播丢失不影响入账，首页天梯榜随时可查。
- **服务端校验**（`src/server/ladder.js` + `http-app.js`）：房主令牌 + 令牌房间一致；`matchId` 必须以 `<roomId>-` 开头（跨房/预占 id → `400 INVALID_MATCH_ID`）；被报 `playerId` 全部是本房当前在座非观战成员；`winnerId` ∈ `players`；`matchId` 冲突（同 id 不同结果）→ `409 MATCH_CONFLICT`。**防刷节拍**：新结算受 `ladder.minMatchMs`（默认 60000ms）约束——首局要求房间已存在 ≥ 该时长，之后同房两次新结算间隔 ≥ 该时长，否则 `409 MATCH_TOO_SOON`（幂等重报不受限）；**每日上限**：`ladder.dailyPointCap`（默认 500，0 不限）按 UTC 日封顶单冠军得分，超出后胜场/连胜照记但 `winPoints: 0`。服务器无法重演 P2P 对局，结果为房主声明（互信模型），以上措施抬高单号刷分成本而非强防作弊。
- **存储**：`LadderStore`（`data/ladder.json`，`ladder.file` 可配、空串仅内存；经 `json-persist.js` 合并异步写临时文件再 `rename` 原子替换，`flush()`/`close()` 等待落盘；`maxPlayers` 超额淘汰最低分非参战者，`maxMatches` 截断幂等缓存）。排行榜排序：`points` 降序 → `wins` 降序 → `playerId` 升序。
- **前端**：首页「🏆 天梯排行榜」卡片并行拉取 `GET /api/ladder?limit=20` 与 `GET /api/ladder/player/:playerId`，显示「我的天梯」（段位/排名/积分/胜负场/连胜/距下一段位，标题带 `昵称#四位数字`）与榜单前 20；胜利面板由 `party.js` 的 `ladderResultBlock` 渲染本局积分结算行。

### 玩家身份（防冒用 + 昵称 `#数字` + 换设备）

- **为什么需要**：房间 Bearer 令牌只证明「入座后的 peer」，而天梯按客户端自报的 `playerId` 记账且 `/api/ladder` 公开 `playerId`；若 `playerId` 由浏览器自行生成且无凭证，复制他人 `playerId` 即可让其天梯积分记到自己名下、或冒充他人入座。
- **服务端签发**：`IdentityStore`（`src/server/identity.js`）生成 `u-<18 hex>` 的 `playerId` 与 32 字节随机 `playerSecret`（响应中仅返回一次，落盘只存 SHA-256 哈希）；昵称可重复，服务端按规范化昵称分配唯一的 4 位 `#discriminator`，统一显示为 `昵称#1234`（用户输入中的 `#/＃/<>`/控制字符被清除，数字不可自填）；`PATCH /api/identity` 改名需 `playerId + playerSecret`，同名保留标签、换名重新分配，并调用 `LadderStore.rename` 同步天梯显示名。
- **房间入座鉴权**：`POST /api/rooms` / `POST /api/rooms/:id/join` 接受可选 `playerSecret`；对已注册的 `playerId` 缺失或错误密钥一律 `401 IDENTITY_MISMATCH`（`resolvePeerIdentity`），认证成功时 peer 的 `name` 强制取服务端 `displayName`；未注册且无密钥的旧式 `playerId` 仍可无标签入座以兼容旧客户端与既有测试（该路径拿不到任何已注册身份的积分）。首次创建身份可由前端携带旧的本地 `playerId` 作为 `claimPlayerId` 一次性认领，但仅限「未被注册、无天梯记录且当前未坐在任何活跃房间」的旧号（后一条防止看到公开房间里的 `playerId` 后抢注，把在线玩家锁在门外）。
- **换设备**：身份码 `p2p1.<playerId>.<playerSecret>`（`src/shared/identity.js`）由首页「复制身份码」导出；另一台设备在首页「切换设备」粘贴后调用 `POST /api/identity/login` 校验并覆盖本地 `localStorage['pummel-p2p.identity']`，无需重新注册，原积分与 `#数字` 保留。
- **持久化**：`identity.file`（默认 `data/identities.json`；`P2P_IDENTITY_FILE` 可配；`''` 仅内存），单实例 JSON 经 `json-persist.js` 合并异步原子写入（每轮变更最多一次全量快照写，`close()`/`flush()` 等待落盘，进程被强杀最多丢最后一个未落盘窗口）；`identity.maxIdentities`（默认 100000）限制签发总量；文件损坏/版本不符时告警后从空开始（旧身份码随后失效）。
- **前端生命周期**：`public/js/main.js` 启动时 `ensureIdentity()`（读取本地身份 → 无则调 `POST /api/identity` 创建并把旧本地 `playerId` 作为 `claimPlayerId` 认领）；创建/加入房间携带 `playerSecret`；首页展示身份标签、复制身份码与导入身份 UI；`public/js/ui/home.js` 的昵称输入上限来自 `/api/config.identityNameMax`。
- **信任边界**：身份码即凭证（bearer），拿到即可登录同一身份，无找回/挂失/多设备互踢；明文 HTTP 会暴露身份码，生产应启用 HTTPS；浏览器本地存储被 XSS 读取也能窃取身份，依赖既有 CSP；服务端不绑定设备/IP。这些边界与房主上报制天梯一致，定位为休闲排名的防误冒用/防顺手复制，而非强账号体系。

## 3. 客户端网络层（PartyMesh）

- **拓扑**：房主为中心。访客在 `_applyTopology` 中发现自己不是房主且尚无到房主的链路时，创建 `RTCPeerConnection` + 有序可靠 DataChannel `party`，发出 offer；房主收到 offer 后创建连接、回 answer，并通过 `ondatachannel` 接管 DataChannel。
- **信令通道**：`/api/signal` 的 `offer/answer/candidate` 定向发送；`relay` 用于 DataChannel 未就绪时承载业务消息（定向或广播）。
- **发送策略**：`sendTo(peerId, data, { forceRelay })` 默认优先 DataChannel（`readyState === 'open'`），否则退回 `api.signal({type:'relay', to, data})`；`forceRelay: true` 强制走信令中继（用于刷新后补齐 `sync`，避免 DataChannel 刚打开时的首包竞态）；`sendBroadcast` 由 `planBroadcast()` 决定路径：全员 DataChannel 打开则直发；**全员都需中继时只发一条无 `to` 的广播 relay**（服务端按房间扇出，信令请求数与人数解耦）；仅部分成员需中继则只对这些成员定向 relay（避免广播重复投递给已走 DC 的成员）。访客的 `sendBroadcast` 仍只发给房主。中继发送遇 `429` 按 `Retry-After` 重试一次；`_loop` 轮询遇 `429` 同样按 `Retry-After` 退避（游标保证不丢消息）。
- **强制纯中继模式**：`new PartyMesh({..., forceRelay:true})`（由 `?relay=1` 或 `window.__P2P_FORCE_RELAY__` 触发）跳过所有 offer/answer 建连与 DataChannel 发送，`sendTo` 一律走信令 relay；`stats()` 暴露 `{forceRelay, links, open, relayTx, relayRx}` 统计，用于调试无 TURN/对称 NAT 降级路径与 E2E 断言。
- **启动即建连**：`start()` 在长轮询启动后立即调用 `_applyTopology`，访客第一时间向房主发 offer（不必等待下一次 `peers` 事件），刷新重连的 DataChannel 建立时间从数秒降到数百毫秒级。房主端启动时若已有其他成员，会广播 `{type:'reset'}` 通知访客丢弃旧连接；访客收到房主的 `reset` 后立刻 `_dropLink` 并重新 `_offerToHost()`（旧标签页刷新后原 RTCPeerConnection 已不存在，靠这一握手完成重协商）。
- **ICE**：首个连接建立前请求 `/api/ice`（带令牌），拿到 STUN + 可能存在的临时 TURN 凭证；失败时仍可用空配置 + relay 兜底。候选采集、探测超时与中继回退的流程见 [docs/nat-traversal-flow.md](nat-traversal-flow.md)（已实现 P0/P1：尝试 deadline、不抢占、NAT 指纹、`iceTransportPolicy:'relay'` 升级、慢退避、凭证刷新与 `/api/ice.pathPolicy`）。
- **生命周期**：`peers`/`host-changed`/`kicked`/`fatal` 事件驱动大厅与对局状态；`stop()` 中断长轮询并关闭所有连接；`pagehide` 时用 `sendBeacon(text/plain)` 通知 `/api/leave`（可恢复的访客刷新除外，由服务端 45s 超时兜底清理关闭的标签）。

## 4. 会话模型

所有会话（本地 / 线上房主 / 线上访客）向上层 UI 暴露统一接口：`mode`、`state`、`mg`（当前小游戏 `{id, index, meta, snapshot}` 或 `null`）、`mgResult`、`replay`（本地回放帧 `[{state, label}]`，最多 600 帧）、`controlledIds()`、`act(op, payload)`、`on('update'|'toast'|'sfx')`。`sfx` 事件携带本批 `GameCore` 事件数组，由 `ui/party.js` 的 `playEventSfx` 映射为 WebAudio 合成音效（如 `roll → dice`、`coins → coin/buy`、`minigameStart → start`、`minigameEnd → result`、`gameOver → win`），不依赖音频文件。`_recordReplay` 委托 `shared/replay.js` 的 `appendReplayFrame`。

### 本地同屏 `LocalSession`
- 构造时按 `humans`（`h1..h4`）与 `bots`（`b1..`）建 `GameCore` 并立即 `startGame()`。
- 玩家操作 `act('roll'|'useItem'|'shopBuy')` 直接作用于当前玩家；机器人回合由 1s 定时器触发随机策略（55% 概率先使用道具、商店 75% 概率购入可负担道具）。
- 小游戏：`_startMinigame()` 用核心 RNG 派生种子创建模拟器；rAF 循环按真实 `dt`（上限 0.1s，定步长 1/60）推进；本地人类按 `humanIndex → 键位方案 0..3` 注入输入；结束后 `core.finishMinigame(ranking)` 生成 `mgResult` 覆盖层。

### 线上房主 `OnlineHostSession`
- 以房间当前 `peers`（含自己）+ `botCount` 个机器人建 `GameCore` 并开局。
- 每次核心状态变化 `_afterMutation()`：抽取事件 → toast + 加入待广播事件 → 必要时启动小游戏 → 调度机器人 → `_broadcastSync()`（`{k:'sync', state, events, mg}`，由 `_makeSync(events)` 生成）。
- 小游戏期间 rAF 循环 **10Hz**（`MG_SYNC_INTERVAL_MS = 100`）广播 `{k:'mgsync', mg:{id, index, snapshot}}`（仅快照，不含完整 state）；选择 10Hz 是为了让纯中继路径下「房主 1 条广播/100ms + 每访客约 10 次 poll/s」落在默认限流预算内（`signal` 20/s、`poll` 16/s 补充；已鉴权路由按每个 peer 独立计桶，同 NAT 的多个成员不会共享配额）。输入来自房主键盘方案 0 + 各访客 `mgInput`（按 `mgIndex` 过滤）。访客发送 `mgInput` 时按住状态由 `shouldSendMgInput` 按 45ms 节流，但按键按下/松开等边沿（`changed`）强制发送，避免释放帧落在节流窗口内被吞导致“粘键”。
- 处理访客 `intent`（`roll/useItem/shopBuy`）时校验轮次归属（由 `GameCore` 抛 `NOT_YOUR_TURN` 等），失败回 `{k:'error'}`。
- 成员离开：`handlePeerLeft(peerId)` 把对应对局玩家转为机器人托管并继续游戏；新成员加入：`resendSync()` 补发完整快照（中途加入者作为观战者）。`resendSync(peerId)` 带目标时以 `forceRelay: true` 经信令 relay 定向发送，供刷新恢复与 `hello` 使用；DataChannel 新开时房主主动全量 `resendSync()`。
- 构造器支持 `restoreState`：跳过 `addPlayer/startGame`，把传入快照深拷贝为 `core.state`（保留棋盘、玩家、金币、道具、陷阱、回合与 `lastEventId`），随后走 `_afterMutation()` 广播 `sync`；若快照处于小游戏回合，则以同一 `minigame.id/index` 用新种子创建模拟器从 `t=0` 重启。`OnlineHostSession.canRestore(state, hostId)` 委托 `src/shared/restore.js` 的 `isValidRestoreState` 做**结构 + 语义**校验：phase 枚举；`settings.boardId` 合法且 `settings/board` 与 `buildBoard(boardId)` 的确定性输出**逐格一致**；2–8 名唯一 id、seat 连续、`pos∈[0,tiles)`、coins/trophies/laps/skipTurns/bonusMove 整数且限幅；`items` 全在 `ITEMS` 且 ≤ 手牌上限；`turn.phase` 必须在 `TURN_PHASE` 枚举内且对局中不允许 `idle/resolving`（这两种瞬时态一旦被注入会让房主会话永久无行动）；`turn.phase === 'minigame'` 与 `minigame` 对象互为充要条件、`minigame.id ∈ MINIGAME_IDS`；`traps` 键必须为 `[0,tiles)` 的规范数字串且 ownerId 合法；`pendingMinigame.by`/`winnerId`/`hostId` 必须是座位玩家；`finished` 时 turn 必须回到 idle 且无未清 flags。

### 对局中访客刷新重连（会话恢复）
1. 加入/创建成功时访客与房主都把 `{token, roomCode}` 写入 `sessionStorage['pummel-p2p.session']`（房主同样需要刷新后凭它 `/api/session` 恢复 host 身份）；显式离开/被踢时清除。
2. 刷新时 `pagehide` 检测到可恢复访客（非房主、持有与当前 API 令牌一致的存储令牌）则**不**发 `beaconLeave`；其他情况照常离开。
3. 启动时先 `_tryResume()`：读 `sessionStorage` → 设置临时令牌 → `GET /api/session` 校验并刷新 `lastSeen`；失败则清令牌回到首页；成功则走 `_onJoined(data, {resumed: true})` 进入原座位（同一 `peerId`）。
4. `mesh.start()` 立即发起 offer 重建 DataChannel，同时访客向房主发 `{k:'hello'}`（DC 未开自动走 relay）；房主校验发送者是本房间成员且存在会话后调用 `resendSync(from)` 定向回发当前 `sync`。
5. 访客 App 收到 `sync` 后重建 `OnlineGuestSession` 并应用快照，UI 回到派对视图；若当前处于对局/小游戏，随后的 `mgsync` 继续推进。
6. 房主端无需变更状态：peer 身份未变、未被清理则不会触发 `handlePeerLeft`，因此不会转托管。

### 对局中房主刷新（权威状态接续）
1. 房主也会把 `{token, roomCode}` 写入 `sessionStorage`；开始/重开对局时追加 `inParty: true`。刷新时 `pagehide` 对可恢复的房主同样跳过 `beaconLeave`，并在离开前用 `keepalive` fetch 立即冲刷一次检查点；服务端在 `peerStaleMs`（45s）内保留 host 身份与房间。
2. **服务器检查点（权威锚点）**：房主会话每次权威状态变化（`update` 事件，即每次 `sync` 广播后）调用 `_queueCheckpoint()` → `PUT /api/rooms/:id/checkpoint {state}`，客户端按 800ms 节流（尾沿发送，请求串行不并发；`pagehide` 立即冲刷）。服务端 `RoomManager.saveCheckpoint` 仅允许当前房主写入、限制 JSON ≤ `limits.maxCheckpointBytes`（默认 48KB），只存房间内存并在房主离开/超时（`_afterHostGone`）时清空；读取同样仅限房主（`GET /api/rooms/:id/checkpoint`，无则 `404 NO_CHECKPOINT`）。这样恢复不再依赖“某个访客恰好持有快照”，零访客（仅房主 + 机器人）也能恢复。
3. 刷新后 `_tryResume()` 调 `GET /api/session`，返回 `hostPeerId === peerId` 且 `saved.inParty` 为真 → `_onJoined(..., {resumed:true, wasInParty:true})`：重建 mesh（立即广播 `reset` 让访客重新 offer）并进入 `_resumeHostState()`。
4. `_resumeHostState()` 同时发起两路：`GET /api/rooms/:id/checkpoint` 取回检查点；广播 `{k:'hostResume', nonce}`，仍停留在派对视图的访客用 `{k:'resumeState', nonce, state}` 强制经 relay 回传各自最新的 `OnlineGuestSession.state`，收集 900ms（每个 `from` 只保留最新一条，最多 16 条，且只接受 `lobby.peers` 中的成员）。
5. 900ms 窗口结束时：`pickRestoreSnapshot(responses)` 先用 `isValidRestoreState` 过滤，再按**共识优先**排序——规范化 JSON 完全一致的状态由最多不同访客提交者胜出，票数相同才比 `lastEventId` 最大；同一访客重复应答只计一票。随后 `chooseRestoreState({ checkpoint, consensus })` 做最终决断：
   - 检查点有效时**默认采用检查点**；只有 `consensus.count >= 2`（至少两名不同访客提交同一份快照）且其 `lastEventId` 严格大于检查点时才改用它（补上检查点节流窗口内最多约 800ms 的最新进度）。单个访客再大的 `lastEventId` 也无法覆盖检查点。
   - 检查点无效/不存在时回退到共识结果（旧路径），无任何有效来源才留在/回到大厅并提示。
6. 用 `restoreState` 新建 `OnlineHostSession` 并 `showParty()`：核心状态原样接续；`_afterMutation()` 立即向访客广播 `sync`，`_attachSession` 随即把恢复后的状态重新写入检查点；`turn.phase === 'minigame'` 时同一小游戏从 `t=0` 重启（id/index 不变），访客端由 `sync.mg` 自动切换并继续接收 `mgsync`。Toast 会区分「服务器检查点 / 队友共识 / 通用」来源。
7. 房主在收集窗口期间若用户手动点了“开始游戏”，`_resumeHostState` 的定时器检测到 `session` 已存在会直接放弃恢复，不会覆盖新开局；`leaveRoom`/`showHome`/新的 `_onJoined` 会清空 `_resumeReq` 防串房。

### 线上访客 `OnlineGuestSession`
- 仅接收快照并渲染；`act()` 将操作转为 `intent` 发给房主；小游戏期间由渲染循环发送 `mgInput`（`shouldSendMgInput` 45ms 节流，空白输入不重复发送，减少中继开销）。
- 通过 `events` 中的 `minigameEnd`/`gameOver` 推导结算面板与胜利面板。

### 观战（中途加入 / 满员观战位）与本地回放
- **观战判定**：访客会话在 `state.players` 中找不到自己的 `peerId` 即视为观战者（对局中途加入、未占座位，或以 `spectator:true` 加入满员房）。`ui/party.js` 据此在标题显示「线上 · 观战 👁」、在行动面板显示「观战中…房主开始下一局后自动加入」并提前返回（不渲染掷骰/道具/商店按钮）；棋盘与小游戏覆盖层照常实时渲染，`mgInput` 不发送（找不到自己的玩家对象）。房主新成员加入或收到 `hello` 时 `resendSync` 补发快照，观战端自行进入派对视图。
- **观战位与玩家座位解耦（服务端）**：peer 记录 `role: "player" | "spectator"`。`joinRoom({ spectator: true })` 不检查玩家座位上限，只受 `limits.maxSpectatorsPerRoom`（默认 4）约束，超限返回 `409 SPECTATORS_FULL`；满员房间普通加入仍返回 `409 ROOM_FULL`。`roomSummary` 分别给出 `peers`（已占玩家座位数）、`spectators`、`totalPeers`、`full`、`spectatorFull`；`publicPeers` 暴露 `role`。房主选举优先有座位玩家，仅剩观战者时才选观战者。房主开局时座位顺序为「有座位玩家 + 观战者」，超过 `maxPeers` 的观战者保持观战（有座位者下一局自动转正）。
- **回放记录**：三类会话维护 `replay[]`，统一调用 `appendReplayFrame(replay, state, label, 600)`（`src/shared/replay.js`）：以 `state.lastEventId + phase` 去重（同帧仅补全空 label），深拷贝当前 `state` 并附带本批事件汇总文案（`formatEvent`），超过 600 帧时丢弃最旧帧。`LocalSession._afterMutation` / `OnlineHostSession._afterMutation` 在每次权威状态变化后记录；`OnlineGuestSession.handleMessage('sync')` 在应用快照后记录。回放只含棋盘状态帧，不含小游戏过程画面。
- **回放 UI 与导出**：`ui/party.js` 在 `.stage` 内新增 `#replay-bar`（⏮ / ▶⏸ / ⏭ / 帧信息 / ⬇ 导出 / 退出回放）与顶栏 `#btn-replay`「🎬 回放」，胜利覆盖层在 `session.replay.length > 1` 时追加「观看回放」按钮；相关逻辑在 `ui/replay.js`。`openReplay()` 复制帧数组、置 `app.replay = {frames, idx, playing, lastTs}` 并隐藏结算/胜利覆盖层；派对循环检测到回放态时优先推进回放（自动播放约 650ms/帧）并只绘制回放帧的棋盘，屏蔽小游戏覆盖层与实时输入；退出回放清空状态并重绘行动面板与覆盖层。`exportReplay()` 用 `buildReplayExport()` 生成 `{format:'pummel-p2p.replay', version:1, exportedAt, mode, room, boardId, frameCount, frames}`，Blob 下载为 `pummel-p2p-replay-<room|local>-<时间戳>.json`。回放完全本地，无协议交互。
- **回放导入与离线查看器**：首页「🎬 回放」卡片提供 `#btn-import-replay` + 隐藏 `<input type="file" id="replay-file">`；`importReplayFile` 读取 `File.text()` 后交给 `src/shared/replay.js` 的 `parseReplayImport(text, {maxFrames=600, maxBytes=2MB})`：校验 `format === 'pummel-p2p.replay'`、`version === 1`、帧数 1..600、每帧 `state` 通过 `isValidRestoreState`（与房主恢复相同的结构 + 语义校验，防止伪造棋盘/非法字段），标签裁剪到 90 字；任何失败返回 `{ok:false, error}` 并由首页 toast「导入回放失败：…」且不改变当前屏幕。校验通过后 `showReplayViewer` 撕掉现有会话/mesh，构造只读会话桩（`mode:'replay'`，`state` 为首帧、`replay` 为全部帧、`controlledIds()` 为空、`act()` 空操作），复用 `showParty` + 派对循环绘制回放帧；`renderPartyChrome` 标题显示「回放」，`renderAction` 给出回放提示；回放条可播放/单步/再次导出（`mode` 保留原来源模式），「退出回放」或「← 离开」返回首页（`exitReplay` 检测到 `mode==='replay'` 直接 `showHome()`）。

## 5. 渲染层

- `board-view.js`：`computeBoardLayout(n)` 在 `cols×rows` 网格中选取"周长 ≥ n、浪费最小且格子最接近正方形"的矩形，将 n 个格子均匀分布在矩形环上；`drawBoard` 绘制背景、环形路径、格子（图标 + 编号）、香蕉皮陷阱、玩家棋子（当前玩家脉冲光环、同名格棋子环形错位、机器人 🤖、冠军 👑）。
- `minigame-view.js`：9 个小游戏各有一个 Canvas 渲染器，输入统一为 `{id, index, meta, snapshot}` 与 `state`（用于解析名字/座位颜色）；打地鼠按人数分栏绘制各自 3×3 地洞/准星/得分，拔河绘制巨怪、绳子位移、拔河进度条与玩家 `taps` 榜。
- `ui/party.js` 的派对循环按 rAF 持续绘制：回放态优先画回放帧；否则有 `mg` 时显示小游戏覆盖层并画模拟器快照，否则画棋盘；状态变化（`update` 事件）时重绘 HUD（玩家卡、行动面板、商店、目标选择、结算/胜利覆盖层）。`main.js` 只负责应用编排（身份、API/Mesh、恢复/迁移、委托 UI），页面结构在 `ui/{home,lobby,party,replay}.js`，全部通过 `ui/dom.js` 的 `h()` 构造 DOM（不使用 `innerHTML`，`npm run lint` 强制检查）。
- 动效层（`ui/motion.js`、`ui/aura.js`、`game/fx-math.js`）：`fx-math.js` 是纯函数（缓动、`moveSteps` 环形前进步数、`hopOffset` 抛物线、`diceFaceRotation/dicePips`、`staggerDelay`、`landingPulse`、`parseFxLevel/resolveFxLevel/degradeFxLevel`），无 DOM 依赖，`tests/ui-motion.test.mjs` 直接在 Node 中断言。`motion.js` 负责 DOM 侧编排：`mountScreen` 统一 `replaceChildren` + 入场类名；`staggerIn` 给列表写 `--stagger` 延迟（用 `translate/scale` 独立属性，避免与卡片指针倾斜的 `transform` 打架）；`installRipple` 是 `pointerdown` 委托（不改变任何按钮语义）；`rollDice` 用 6 面 CSS 立方体按 `diceFaceRotation` 停面；`confetti` 是一块全屏 canvas 粒子（`prefers-reduced-motion` 直接不启动）。`aura.js` 用 WebGL2（降级 WebGL1）跑一个 fbm 噪声背景，0.5 倍分辨率、30fps、`visibilitychange` 暂停、上下文丢失即放弃并给 `<html>` 加 `no-webgl` 由 CSS 渐变接管；**没有 three.js**，因为这里只需要一个背景，而非几何/光照管线。
- FX 预算是动效层的准入控制，而不是可选装饰：`fxLevel()` 按 `?fx=off|low|full` → `prefers-reduced-motion` → `?chain=1` → `full` 的优先级解析出 `off/low/full`，写进 `html[data-fx]`；`low` 下 CSS 用一段集中规则把所有无限环境动画（主按钮呼吸光、房间码呼吸、棋盘边框呼吸、玩家卡当前/胜利光斑、结果行金色辉光、奖杯摇摆、boot 环/火花/进度条、渐变漂移）冻结到循环中点姿态，`aura.js` 只画一帧不再排 rAF，`off` 连过渡一起关掉。原因是被实测钉死的：无限 `box-shadow`/`text-shadow`/`background-position` 动画每帧触发整元素重绘，4 个页面并行时主线程饥饿会把锁步链的 2.4s 窗口拖成 `vote_timeout` 并冻结为 `FrozenAudit`（同一机器上干净基线 PASS、加动效层后四矿工全冻结）。`installFxGuard()` 用滚动窗口继续采样：平均帧间隔 >34ms 降一档、>60ms 再降一档；反过来连续窗口 ≤21ms 且当前档位低于本页启动档（`ceiling`）时回升一档，**永不超过启动档**——`?chain=1` 以 `low` 起手，机器再快也不会自己爬回 `full` 去和 2.4s 窗口抢主线程。稳定在 `ceiling` 一个窗口后采样器永久停表（健康页面只付约 1 秒 rAF 成本），标签页挂起造成的长间隔会重置窗口而不是被当成慢帧。21–34ms 之间是死区，避免临界抖动来回翻档。`fx-math.js` 同时提供提档的纯规则：`parseBoostMs`（`?fxboost=<ms>`，默认 8000、钳制 500–60000）与 `canBoostFx`（只允许隐式 `low`，显式 `?fx=` 与 reduced-motion 恒 false）。`motion.js` 的 `boostFx()` 把 `low` 临时提到 `full`（默认 8 秒，重击重计时）到点自动回落并通知 aura 重新起停；提档期间会重新唤醒帧预算守卫采样，一旦窗口均值 >34ms 立刻降档并提前结束提档——`ceiling` 规则不变，链演示页永不自行爬回 `full`；`ui/chain.js` 的 `installFxBoost()` 只在允许时挂左下角 `#fx-boost` 倒计时按钮，显式 `?fx=full|low|off` 或 reduced-motion 不显示。预算本身由 `npm run e2e:motion`（`scripts/e2e-motion.mjs`）在真实浏览器里做可观测断言：默认页 `data-fx=full` 且存在无限动画、`?fx=off` 无限动画计数为 0 且不启动 aura、`?chain=1` 默认 `low` 且无限动画为 0、点击 `#fx-boost` 后临时 `full` 且环境动画恢复、到点自动回落到 `low`、`?chain=1&fx=full` 覆盖生效、显式 `?chain=1&fx=full|low` 隐藏提档按钮，无 WebGL 时允许 `html.no-webgl` 降级分支。运行时行为（自动回落、慢帧窗口提前结束提档且不重复回调、重击重计时、显式/reduced-motion 拒绝）另由 `tests/fx-boost.test.mjs` 在 Node 里用最小 DOM/rAF 替身断言。`fx=full` 的视觉验收截图固化在 [docs/screenshots/](screenshots/README.md)：`npm run screens:fx`（`scripts/capture-screens.mjs`）启动真实 `server.js` 与两个无头 Chrome 页面，按真实 UI 流程（首页 → 房主建房 → 访客经邀请链接加入并聊天 → 开局第 1 轮棋盘 → 掷骰后小游戏 → 390×844 移动端）采集 5 张 `fx=full` PNG，并附一张 `?fx=off` 首页对照；`?chain=1` 默认 `low`（无限环境动画冻结、aura 只画一帧）的既定取舍不因截图改变，链演示页视觉验收用 `?chain=1&fx=full` 显式覆盖。
- 棋盘动画不进入确定性内核：`ui/party.js` 的 `syncBoardFx(app, st, ts)` 每帧对比上一帧座位位置，用 `moveSteps(from, to, tiles)` 得到前进步数并记为 `{from,steps,t0,dur}`（90ms/格、上限 760ms），`board-view.js` 的 `visualSeat` 再按 `easeOutCubic` 插值 + `hopOffset` 抬升，配合落点脉冲环、路径虚线 `lineDashOffset` 流动与陷阱震屏（`opts.shake`）。这些只读权威状态、不回写，因此 `chain:determinism` 摘要与回放帧不受影响；回放态显式清空 fx，保持逐帧静态可复现。
- 事件驱动的视觉反馈集中在 `handleFxEvents`（由 `playEventSfx` 尾部调用）：`roll` → 3D 骰子 + 轮次脉冲，`coins` → 玩家卡浮动 `±N 🪙`，`trap/cursed/frozen/skip` → 棋盘震屏，`itemUsed/itemStolen` → 卡片 pop，`minigameStart` → 棋盘闪光 + 遮罩入场，`gameOver` → 彩带（按 winnerId 只触发一次）。音效与视觉彼此独立，静音不影响动效。
- 移动端与音效：`#touch-controls` 内为 4 向虚拟方向键（映射 `KeyW/KeyA/KeyS/KeyD`）+ 确认键（`Space`），按钮通过 Pointer Events（`pointerdown` + `setPointerCapture`，`pointerup/pointercancel/lostpointercapture` 释放）调用 `Input.pressVirtual/releaseVirtual`，与键盘共用同一 `Input` 状态；`@media (pointer: coarse), (max-width: 760px)` 显示触控层，`@media (max-width: 760px)` 做首页单列、玩家面板横向滚动等响应式调整（`index.html` 带 `viewport`）。`public/js/game/sfx.js` 懒创建 `AudioContext`（首次 `pointerdown/keydown` 解锁），每次播放用振荡器 + 增益包络合成短音，`localStorage['pummel-p2p.muted']` 持久化静音；小游戏最后 5 秒由派对循环逐秒播放 `tick` 倒计时（`_mgTickKey/_lastTickSec` 去重）。

## 6. 并发与健壮性要点

- 长轮询"旧 waiter 悬挂"修复：同一 peer 新 poll 到达时先完成旧响应，再挂新 waiter；`res.close` 清理 waiter。
- 机器人定时器、rAF 句柄、长轮询 `AbortController`、DataChannel/RTCPeerConnection 均在 `destroy()/stop()/close()` 中释放。
- `http-app.close()` 调用 `server.closeAllConnections()` 避免长轮询 keep-alive 阻塞测试/退出。
- 房主**离开或超时**（`host-changed`）会迁移权威状态：新房主客户端从 `_onHostChangedInParty` 取自己 `OnlineGuestSession.state`，经 `buildHostMigrationState(state, {departedHostId})` 校验并把旧房主座位转成机器人托管（`isBot=true`、名加 `(托管)`，新快照不做 `hostId` 在座要求，观战者转任房主也能主持），然后以 `restoreState` 新建 `OnlineHostSession` 并继续留在派对视图；`_attachSession` 会把迁移后的状态写入新检查点。其余访客保持派对视图等待新房主广播 `sync`（收到即继续并提示「新房主已接管」），3 秒内无接管才回大厅提示。房主**刷新**仍在 45s 宽限内凭原令牌恢复：优先服务器检查点，其次 ≥2 访客共识且更新时的快照（见上节）。
- 房主刷新恢复的信任边界：正常路径下检查点由上一段房主会话自己写入、仅房主可读写，单个访客伪造的快照（哪怕 `lastEventId` 极大）无法覆盖它；访客快照只有在 ≥2 名不同成员提交同一份且严格更新时才可能替代检查点，且仍经 `isValidRestoreState` 结构 + 语义校验。残余边界仅剩：检查点因故不可用（例如极短时间窗内连续崩溃且未冲刷）且恰好只有 1 名访客应答时，回退到旧的单应答信任模型；这是休闲 P2P 互信范围内的取舍，不适用于强防作弊竞技。房主恢复失败时停留在房间大厅，不会卡死。
- 访客刷新恢复只覆盖“页面刷新/短时间重连”：`peerId` 与令牌由服务端保留，但超过 `peerStaleMs`（45s）仍无 `/api/session` 或轮询到达的成员会被清理并触发托管。
---

## 7. 链原生统一派对架构（默认运行模式）

> 2026-12-25 起，普通页面（无 URL 参数）不再是上面的“房主权威 `OnlineHostSession` + 被动同步”模型，而是 **链原生统一派对**：4 矿工 3-of-4 共识 + `PartyEngine` 直接执行棋盘与 9 个小游戏，`ChainBank` 在服务端自动派奖/记账。第 1–6 节保留为 `?chain=0` 回退模式的架构说明。

### 7.1 分层

| 层 | 模块 | 职责 |
| --- | --- | --- |
| 浏览器主线程 | `public/js/main.js`、`public/js/game/chain-party-session.js`、`public/js/ui/{home,lobby,party}.js` | 默认分发到 `ChainPartySession`；展示 `已确认 epoch / 本地预测帧 / 链延迟 / 独立矿工数 / 补位数` 徽标；采集本机玩家输入与本地小游戏渲染预测 overlay（60fps），收到已确认区块后以服务端同构 `PartyEngine` 重放状态根对齐 |
| 浏览器 Chain Worker | `public/js/chain-party-worker.js`、`src/chain/party-worker-core.js`、`party-router.js`、`party-engine.js`、`party-payload.js` | 每个页面最多一个 module Worker；Worker 内为本页每个矿工（原生 peer 1 席或房主补位多席）建立独立 `MinerRuntime` + `MeshChainTransport` + `VirtualMinerMesh`，`endpointKey`（`m:<peer>:s<id>` / `m:<host>:local:<id>`，续链加 `:r<gen>`）在 `MinerBusRouter` 内唯一路由分片；玩家链私钥 seed 由主线程临时派生后经 `postMessage` 只发给本页 Worker（临时缓冲用后清零，门面不缓存 seed），所有链签名（含 `feeRecord` 的 `signFee`/`feeSignResult`——Worker 先核对 `kind`/`amount`/`nonce`/公钥与本地重算 `partyStateRoot` 再签）都在 Worker 内完成，**私钥不出 Worker**，广播/错误/统计中不回传密钥材料；线上矿工 seed 由主线程按 `endpointKey` 持久化在本标签页 `sessionStorage` 并经 `minerSeeds` 只发入本页 Worker 以支持刷新恢复，Worker 启动矿工前强校验公钥与 `genesis.miners` 一致（不符则只读，不启动矿工） |
| 共识与执行内核 | `src/chain/consensus*.js`、`protocol.js`、`client.js`、`verify-cache.js`、`src/shared/game-core.js`、`src/shared/minigames/*.js`、`bot-policy.js` | N 玩家（`playerCount` 1..8）共识泛化；`PartyEngine` 以纯 JSON `PartyState`（11 字段：`v, seatMap, logicFrame, turnFrames, rngS, mgQueue, mgSim, maxEpochs, botDelayFrames, turnTimeoutFrames, core`）确定性执行，状态根为 canonical JSON 精确 IEEE-754 字节的 BLAKE3；每 epoch `k=24` 逻辑帧 commit-reveal 产出区块与 99B `EndBlock`（`outcomeCommit/winnerSeat`，与 95B Duel 证书按长度模 65 分流） |
| 服务端 ChainBank | `src/server/chain-bank.js`、`http-app.js`、`config.js` | 房间内链会话协调（`session/request`、绑钥、`miner-key`、`submit-fee`、`activate`、`blocks`/`sync-blocks`、`settle`、`continue-prepare`/`continue`、`cancel`）、profile 白名单参数校验、独立重放校验、WAL 记账与天梯记录；定时 30s TTL sweep 与轻量房间消息广播 |
| 持久化 | `data/chain-bank.wal.jsonl`、`data/chain-bank-treasury.json`、`data/identities.json`、`data/ladder.json` | `LedgerService` 事件溯源 JSONL WAL（追加写、重启重放）；金库 Ed25519 密钥文件与 WAL 的 `bankFunderPubkey` 绑定；`ChainBank` 启动时先回放 WAL 再恢复 `room → pending/active session` 索引（含未过期 `pending`） |

### 7.2 会话生命周期与白名单 profile

- `ChainBank` 生成/校验 `sessionId`、`seed`、初始 `PartyState` 与params；角色至少 1 名真人、2–8 座位（bot 在后）。
- 会话参数与 whitelist profile：`session/request` 仅接受 `online`（`wcMs=180, wrMs=180, proposeTimeoutMs=300, voteTimeoutMs=300, heartbeatTimeoutMs=1500`）与 `online-far`（`wcMs/wrMs=350, propose=600, vote=600, heartbeat=2500`）两档，公共参数 `k=24, maxView=3, commitReveal=true, turnBased=false, tExecMs=80, marginMs=30`，`rewardPerEpoch` 强制取服务端 `chainBank.rewardPerEpoch` 配置。`PARTY_PROFILES.local`（`wcMs/wrMs=300, propose=450, vote=450, heartbeat=2000, rewardPerEpoch=0`）仅用于非托管本地链原派对/确定性工具，`session/request` 传入 `local` 会返回 `400 BAD_PROFILE`，不入托管派奖。
- 托管与结算：`session/request` 要求房主（座位 0）+ 其他在线非观战真人按 `playerId` 排序排座，真人至少 1 人、总座位 2..8（其余为 bot），且所有真人已绑链公钥；激活（4 个矿工公钥与全部真人手续费签名齐备）时一次性扣款：房主付 `stakePerPlayer + feeCreate`，其余真人各付 `stakePerPlayer` 构成 `playerPool = 真人数 × stakePerPlayer`，奖励预算 `rewardBudget = rewardPerEpoch × maxEpochs` 由银行金库（`funderPubkey`）出资；余额不足时激活失败。`settle` 校验 `EndBlock` 的 ≥3 矿工签名与 `totalFee`、逐块重放 `blocks`（`PartyEngine` 状态根与 `lastBlockHash` 一致）、终局结果与 `winnerSeat` 一致，随后原子入账：真人冠军得全部 `playerPool`；bot 夺冠或平局时 `playerPool` 按每名真人原质押退回；`feeCreate` 计入平台费用 `feesCollected`（不返还、不进奖池）；矿工奖励按提案计数 × `rewardPerEpoch` 并校验 `rewardsRoot`，未用完的奖励预算退回金库；`frozen`（`AUDIT_FREEZE(1)`）冻结结算不付矿工奖励，玩家池 `playerPool` 按每名真人原质押全退真人，矿工奖励预算托管余款锁定待仲裁。
- 续链：仅当前房主可触发。`continue-prepare` 校验房主身份与 `active` 会话并生成 `continuationGen+1` 的新矿工槽位（不校验前缀、不返回 `feePlan`；连续前缀重放、停滞冷却与未终局 `ALREADY_FINISHED_SETTLE_INSTEAD` 检查在 `continue` 执行）；`continue` 以单条复合 WAL 事件把旧会话置 `continued`、按实际出块给旧矿工结清 `prevCredits`、未用旧奖励预算退回金库，金库再为新会话出资新 `rewardBudget`，并以当前已确认状态为新初态直接转 `active`，完整结转玩家 `playerPool`/平台费/座位映射（不重复扣款，同一 `rootMatchId` 家族，天梯幂等不双记）。
- 取消与过期：`cancel` 仅可手动取消 `pending` 会话（尚未扣款），`active` 返回 `409 ACTIVE_CANCEL_DISABLED`；`_sweep` 每 30s 按 `pendingTtlMs`/`activeTtlMs` 过期清理，`active` 过期退还全部真人质押、房主 `feeCreate` 与未消耗奖励预算。
- 防冒领：`register-key` 需 `playerSecret`（身份）与房间 Bearer token 双因子；`session/request` 校验绑定公钥与付费记录签名；`settle` 与 `ChainBank` 只信验签 EndBlock，结算全部走服务端重放，不信任客户端自报。

### 7.3 与旧模式 / EVM 后端关系

- `?chain=0`：显式回退第 1–6 节旧房主权威模式（含 `OnlineHostSession`/`OnlineGuestSession`、旧天梯上报、检查点恢复），用于对照与兼容。
- `?chain=1`：旧 `DuelCore` 锁步链演示（`RoomChainSession` + `?chain=1&duel=1` 自动对局/`crossInput=1` 跨端输入/`evmSign=1` 签名面板），共用 `consensus*`/`protocol`/`transport`/`MinerRuntime` 与 `ChainClient`。
- EVM 结算：Party 链原生会话当前只走链下 `ChainBank`（WAL 积分）账本后端；链上 `PummelSettlement` v4（`points/credit/totalMinted`）仅在独立演示/运维路径由 relayer/daemon/CLI 驱动，浏览器默认链原生派对不自动广播 EVM 交易，两条链路相互独立、同一局不会双派。Spec §11.4 的 Party 级 `settlementBackend='evm'` opt-in 切换字段与浏览器 `pummel-chain.evm-wallet.v1` 钱包派生**尚未实现**（边界见 `docs/positioning.md` §3）。
