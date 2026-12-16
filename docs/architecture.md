# 架构说明

## 1. 总览

```
┌──────────────────────────── 浏览器 A（房主 Host）────────────────────────────┐
│ public/js/main.js  (App 控制器：首页 / 大厅 / 派对视图 / rAF 渲染循环)        │
│   ├─ js/net/api.js        REST 客户端（Bearer 令牌、超时、错误归一化）          │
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
| `turn.js` | ICE/TURN | `makeEphemeralTurnCredential`：`username = <expiry>:<userId>`，`credential = base64(HMAC-SHA1(secret, username))`（coturn `use-auth-secret` 标准）；静态用户名/密码作为回退；`buildIceServers` 组装 `RTCIceServer[]` |
| `rooms.js` | 房间与信令状态 | `RoomManager`：房间 6 位大写码；`peers: Map<peerId, peer>`；`history`（上限 `maxHistory`）+ 单调 `seq`；长轮询 waiter 每 peer 至多一个，新 poll 到来先 `_wake` 旧响应避免悬挂；`leave`/`kick`/超时清理都会广播 `peer-left`，房主离开触发 `host-changed`；`kick` 记入 `banned` 10 分钟；sweeper 定期清理超时成员与空闲房间 |
| `http-app.js` | HTTP 层 | `createApp(config, {logger, now, secret})` 返回 `{server, rooms, limiter, config, close, log}`；路由表、`authenticate`（Bearer 头或 body.token，校验令牌 ↔ 在线 peer ↔ playerId 一致）、`checkRate`（429 + `Retry-After`）、`readJsonBody`（Content-Type 校验 415、体积上限 413 不销毁连接、JSON 对象校验 400）、静态文件 ETag/304 与路径穿越防护、全局安全头与 CSP、CORS 白名单（OPTIONS 非白名单 403） |
| `server.js` | 入口 | `startServer(config)`；SIGINT/SIGTERM 优雅退出；启动日志输出 STUN/TURN 配置状态 |
| `stun/stun-server.js` | 独立 STUN | RFC 5389 Binding Request/Response，XOR-MAPPED-ADDRESS 编解码；IPv4/IPv6（`family=6` 默认绑定 `::`）；per-IP 令牌桶；统计 `requests/replied/ignored/rateLimited/sendErrors`；导出 `createStunServer/runSelfTest/...` 供测试与 CLI 使用 |

### 房间与长轮询

- 加入房间返回 `token`、`peerId`（服务端生成 `p` + 8 hex）、`seq`（当前游标快照）。
- 客户端携带 `since=<已见 seq>` 长轮询；服务器过滤 `seq > since && from !== me && (to 为空 || to === me)`；`wait` 被钳制到 `limits.maxWaitMs`（默认 8000ms）。
- 无 `since` 参数时游标取当前 `room.seq`（"只看新消息"）；客户端重复加入/重连时用显式 `since=0` 可重放历史（被 `maxHistory` 截断时响应带 `truncated: true`）。
- 任何 `addMessage` 都会唤醒房间内所有等待中的 waiter，实现即时推送（poll 返回后客户端立即发起下一次长轮询）。

## 3. 客户端网络层（PartyMesh）

- **拓扑**：房主为中心。访客在 `_applyTopology` 中发现自己不是房主且尚无到房主的链路时，创建 `RTCPeerConnection` + 有序可靠 DataChannel `party`，发出 offer；房主收到 offer 后创建连接、回 answer，并通过 `ondatachannel` 接管 DataChannel。
- **信令通道**：`/api/signal` 的 `offer/answer/candidate` 定向发送；`relay` 用于 DataChannel 未就绪时承载业务消息（定向或广播）。
- **发送策略**：`sendTo(peerId, data, { forceRelay })` 默认优先 DataChannel（`readyState === 'open'`），否则退回 `api.signal({type:'relay', to, data})`；`forceRelay: true` 强制走信令中继（用于刷新后补齐 `sync`，避免 DataChannel 刚打开时的首包竞态）；`sendBroadcast` 由房主逐成员扇出，访客发往房主。
- **强制纯中继模式**：`new PartyMesh({..., forceRelay:true})`（由 `?relay=1` 或 `window.__P2P_FORCE_RELAY__` 触发）跳过所有 offer/answer 建连与 DataChannel 发送，`sendTo` 一律走信令 relay；`stats()` 暴露 `{forceRelay, links, open, relayTx, relayRx}` 统计，用于调试无 TURN/对称 NAT 降级路径与 E2E 断言。
- **启动即建连**：`start()` 在长轮询启动后立即调用 `_applyTopology`，访客第一时间向房主发 offer（不必等待下一次 `peers` 事件），刷新重连的 DataChannel 建立时间从数秒降到数百毫秒级。房主端启动时若已有其他成员，会广播 `{type:'reset'}` 通知访客丢弃旧连接；访客收到房主的 `reset` 后立刻 `_dropLink` 并重新 `_offerToHost()`（旧标签页刷新后原 RTCPeerConnection 已不存在，靠这一握手完成重协商）。
- **ICE**：首个连接建立前请求 `/api/ice`（带令牌），拿到 STUN + 可能存在的临时 TURN 凭证；失败时仍可用空配置 + relay 兜底。
- **生命周期**：`peers`/`host-changed`/`kicked`/`fatal` 事件驱动大厅与对局状态；`stop()` 中断长轮询并关闭所有连接；`pagehide` 时用 `sendBeacon(text/plain)` 通知 `/api/leave`（可恢复的访客刷新除外，由服务端 45s 超时兜底清理关闭的标签）。

## 4. 会话模型

所有会话（本地 / 线上房主 / 线上访客）向上层 UI 暴露统一接口：`mode`、`state`、`mg`（当前小游戏 `{id, index, meta, snapshot}` 或 `null`）、`mgResult`、`replay`（本地回放帧 `[{state, label}]`，最多 600 帧）、`controlledIds()`、`act(op, payload)`、`on('update'|'toast'|'sfx')`。`sfx` 事件携带本批 `GameCore` 事件数组，由 `main.js` 映射为 WebAudio 合成音效（如 `roll → dice`、`coins → coin/buy`、`minigameStart → start`、`minigameEnd → result`、`gameOver → win`），不依赖音频文件。

### 本地同屏 `LocalSession`
- 构造时按 `humans`（`h1..h4`）与 `bots`（`b1..`）建 `GameCore` 并立即 `startGame()`。
- 玩家操作 `act('roll'|'useItem'|'shopBuy')` 直接作用于当前玩家；机器人回合由 1s 定时器触发随机策略（55% 概率先使用道具、商店 75% 概率购入可负担道具）。
- 小游戏：`_startMinigame()` 用核心 RNG 派生种子创建模拟器；rAF 循环按真实 `dt`（上限 0.1s，定步长 1/60）推进；本地人类按 `humanIndex → 键位方案 0..3` 注入输入；结束后 `core.finishMinigame(ranking)` 生成 `mgResult` 覆盖层。

### 线上房主 `OnlineHostSession`
- 以房间当前 `peers`（含自己）+ `botCount` 个机器人建 `GameCore` 并开局。
- 每次核心状态变化 `_afterMutation()`：抽取事件 → toast + 加入待广播事件 → 必要时启动小游戏 → 调度机器人 → `_broadcastSync()`（`{k:'sync', state, events, mg}`，由 `_makeSync(events)` 生成）。
- 小游戏期间 rAF 循环 20Hz 广播 `{k:'mgsync', mg:{id, index, snapshot}}`（仅快照，不含完整 state）；输入来自房主键盘方案 0 + 各访客 `mgInput`（按 `mgIndex` 过滤）。访客发送 `mgInput` 时按住状态按 45ms 节流，但按键按下/松开等边沿（`changed`）强制发送，避免释放帧落在节流窗口内被吞导致“粘键”。
- 处理访客 `intent`（`roll/useItem/shopBuy`）时校验轮次归属（由 `GameCore` 抛 `NOT_YOUR_TURN` 等），失败回 `{k:'error'}`。
- 成员离开：`handlePeerLeft(peerId)` 把对应对局玩家转为机器人托管并继续游戏；新成员加入：`resendSync()` 补发完整快照（中途加入者作为观战者）。`resendSync(peerId)` 带目标时以 `forceRelay: true` 经信令 relay 定向发送，供刷新恢复与 `hello` 使用；DataChannel 新开时房主主动全量 `resendSync()`。
- 构造器支持 `restoreState`（房主刷新恢复）：跳过 `addPlayer/startGame`，把传入快照深拷贝为 `core.state`（保留棋盘、玩家、金币、道具、陷阱、回合与 `lastEventId`），随后走 `_afterMutation()` 广播 `sync`；若快照处于小游戏回合，则以同一 `minigame.id/index` 用新种子创建模拟器从 `t=0` 重启。`OnlineHostSession.canRestore(state, hostId)` 用 `isValidRestoreState` 做结构校验（phase/players 唯一且含房主/board/turn/minigame 引用有效/数值有限）。

### 对局中访客刷新重连（会话恢复）
1. 加入成功时访客把 `{token, roomCode}` 写入 `sessionStorage['pummel-p2p.session']`；显式离开/被踢时清除。房主不写。
2. 刷新时 `pagehide` 检测到可恢复访客（非房主、持有与当前 API 令牌一致的存储令牌）则**不**发 `beaconLeave`；其他情况照常离开。
3. 启动时先 `_tryResume()`：读 `sessionStorage` → 设置临时令牌 → `GET /api/session` 校验并刷新 `lastSeen`；失败则清令牌回到首页；成功则走 `_onJoined(data, {resumed: true})` 进入原座位（同一 `peerId`）。
4. `mesh.start()` 立即发起 offer 重建 DataChannel，同时访客向房主发 `{k:'hello'}`（DC 未开自动走 relay）；房主校验发送者是本房间成员且存在会话后调用 `resendSync(from)` 定向回发当前 `sync`。
5. 访客 App 收到 `sync` 后重建 `OnlineGuestSession` 并应用快照，UI 回到派对视图；若当前处于对局/小游戏，随后的 `mgsync` 继续推进。
6. 房主端无需变更状态：peer 身份未变、未被清理则不会触发 `handlePeerLeft`，因此不会转托管。

### 对局中房主刷新（权威状态接续）
1. 房主也会把 `{token, roomCode}` 写入 `sessionStorage`；开始/重开对局时追加 `inParty: true`。刷新时 `pagehide` 对可恢复的房主同样跳过 `beaconLeave`，服务端在 `peerStaleMs`（45s）内保留 host 身份与房间。
2. 刷新后 `_tryResume()` 调 `GET /api/session`，返回 `hostPeerId === peerId` 且 `saved.inParty` 为真 → `_onJoined(..., {resumed:true, wasInParty:true})`：重建 mesh（立即广播 `reset` 让访客重新 offer）并进入 `_resumeHostState()`。
3. `_resumeHostState()` 广播 `{k:'hostResume', nonce}`；仍停留在派对视图的访客用 `{k:'resumeState', nonce, state}` 强制经 relay 回传各自最新的 `OnlineGuestSession.state`。
4. 房主在 900ms 收集窗口内按 `lastEventId`（次级 `minigameIndex`）选最靠前且通过 `OnlineHostSession.canRestore(state, hostPeerId)` 结构校验的快照；超时无有效快照（如访客已全部离开/仅机器人）则留在/回到大厅并提示。
5. 用 `restoreState` 新建 `OnlineHostSession` 并 `showParty()`：核心状态原样接续；`_afterMutation()` 立即广播 `sync` 给所有访客，`turn.phase === 'minigame'` 时同一小游戏从 `t=0` 重启（id/index 不变），访客端由 `sync.mg` 自动切换并继续接收 `mgsync`。
6. 房主在收集窗口期间若用户手动点了“开始游戏”，`_resumeHostState` 的定时器检测到 `session` 已存在会直接放弃恢复，不会覆盖新开局；`leaveRoom`/`showHome`/新的 `_onJoined` 会清空 `_resumeReq` 防串房。

### 线上访客 `OnlineGuestSession`
- 仅接收快照并渲染；`act()` 将操作转为 `intent` 发给房主；小游戏期间由渲染循环以约 20Hz 发送 `mgInput`（空白输入不重复发送，减少中继开销）。
- 通过 `events` 中的 `minigameEnd`/`gameOver` 推导结算面板与胜利面板。

### 观战（中途加入）与本地回放
- **观战判定**：访客会话在 `state.players` 中找不到自己的 `peerId` 即视为观战者（对局中途加入、未占座位）。`main.js` 据此在标题显示「线上 · 观战 👁」、在行动面板显示「观战中…房主开始下一局后自动加入」并提前返回（不渲染掷骰/道具/商店按钮）；棋盘与小游戏覆盖层照常实时渲染，`mgInput` 不发送（找不到自己的玩家对象）。房主新成员加入或收到 `hello` 时 `resendSync` 补发快照，观战端自行进入派对视图。房主开局（含新一局）时成员即玩家，观战者自动转为正式玩家。
- **回放记录**：三类会话维护 `replay[]`；`_recordReplay(label)` 以 `state.lastEventId + phase` 去重（同帧仅补全空 label），深拷贝当前 `state` 并附带本批事件汇总文案（`formatEvent`），超过 600 帧时丢弃最旧帧。`LocalSession._afterMutation` / `OnlineHostSession._afterMutation` 在每次权威状态变化后记录；`OnlineGuestSession.handleMessage('sync')` 在应用快照后记录。回放只含棋盘状态帧，不含小游戏过程画面。
- **回放 UI**：`showParty` 在 `.stage` 内新增 `#replay-bar`（⏮ / ▶⏸ / ⏭ / 帧信息 / 退出回放）与顶栏 `#btn-replay`「🎬 回放」，胜利覆盖层在 `session.replay.length > 1` 时追加「观看回放」按钮。`_openReplay()` 复制帧数组、置 `this.replay = {frames, idx, playing, lastTs}` 并隐藏结算/胜利覆盖层；`_startPartyLoop` 检测到回放态时优先推进回放（自动播放约 650ms/帧）并只绘制回放帧的棋盘，屏蔽小游戏覆盖层与实时输入；`_renderAction` 提示正在回放，`_renderOverlays` 隐藏所有覆盖层；退出回放清空状态并重绘行动面板与覆盖层。回放完全本地，无协议交互。

## 5. 渲染层

- `board-view.js`：`computeBoardLayout(n)` 在 `cols×rows` 网格中选取"周长 ≥ n、浪费最小且格子最接近正方形"的矩形，将 n 个格子均匀分布在矩形环上；`drawBoard` 绘制背景、环形路径、格子（图标 + 编号）、香蕉皮陷阱、玩家棋子（当前玩家脉冲光环、同名格棋子环形错位、机器人 🤖、冠军 👑）。
- `minigame-view.js`：9 个小游戏各有一个 Canvas 渲染器，输入统一为 `{id, index, meta, snapshot}` 与 `state`（用于解析名字/座位颜色）；打地鼠按人数分栏绘制各自 3×3 地洞/准星/得分，拔河绘制巨怪、绳子位移、拔河进度条与玩家 `taps` 榜。
- `main.js` 的派对循环按 rAF 持续绘制：回放态优先画回放帧；否则有 `mg` 时显示小游戏覆盖层并画模拟器快照，否则画棋盘；状态变化（`update` 事件）时重绘 HUD（玩家卡、行动面板、商店、目标选择、结算/胜利覆盖层）。
- 移动端与音效：`#touch-controls` 内为 4 向虚拟方向键（映射 `KeyW/KeyA/KeyS/KeyD`）+ 确认键（`Space`），按钮通过 Pointer Events（`pointerdown` + `setPointerCapture`，`pointerup/pointercancel/lostpointercapture` 释放）调用 `Input.pressVirtual/releaseVirtual`，与键盘共用同一 `Input` 状态；`@media (pointer: coarse), (max-width: 760px)` 显示触控层，`@media (max-width: 760px)` 做首页单列、玩家面板横向滚动等响应式调整（`index.html` 带 `viewport`）。`public/js/game/sfx.js` 懒创建 `AudioContext`（首次 `pointerdown/keydown` 解锁），每次播放用振荡器 + 增益包络合成短音，`localStorage['pummel-p2p.muted']` 持久化静音；小游戏最后 5 秒由派对循环逐秒播放 `tick` 倒计时（`_mgTickKey/_lastTickSec` 去重）。

## 6. 并发与健壮性要点

- 长轮询"旧 waiter 悬挂"修复：同一 peer 新 poll 到达时先完成旧响应，再挂新 waiter；`res.close` 清理 waiter。
- 机器人定时器、rAF 句柄、长轮询 `AbortController`、DataChannel/RTCPeerConnection 均在 `destroy()/stop()/close()` 中释放。
- `http-app.close()` 调用 `server.closeAllConnections()` 避免长轮询 keep-alive 阻塞测试/退出。
- 房主离开对局不迁移权威状态：访客收到 `host-changed` 后回到大厅（新主机为房主），避免伪造/分叉状态；但房主**刷新**会在 45s 宽限内凭原令牌与访客快照恢复同一权威会话（见上节），超过 45s 未返回则仍按离开处理。
- 访客刷新恢复只覆盖“页面刷新/短时间重连”：`peerId` 与令牌由服务端保留，但超过 `peerStaleMs`（45s）仍无 `/api/session` 或轮询到达的成员会被清理并触发托管。
- 房主刷新恢复的信任边界：状态快照来自访客（任何在线访客都可应答，房主只做结构与数值校验），在“玩家互信”的休闲 P2P 模型下可接受；无法防止恶意改造客户端伪造快照。房主恢复失败时停留在房间大厅，不会卡死。