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
│   ├─ 路由：/api/health /config /rooms /poll /signal /leave /ice              │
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
- **发送策略**：`sendTo(peerId, data)` 优先 DataChannel（`readyState === 'open'`），否则退回 `api.signal({type:'relay', to, data})`；`sendBroadcast` 由房主逐成员扇出，访客发往房主。
- **ICE**：首个连接建立前请求 `/api/ice`（带令牌），拿到 STUN + 可能存在的临时 TURN 凭证；失败时仍可用空配置 + relay 兜底。
- **生命周期**：`peers`/`host-changed`/`kicked`/`fatal` 事件驱动大厅与对局状态；`stop()` 中断长轮询并关闭所有连接；`pagehide` 时用 `sendBeacon(text/plain)` 通知 `/api/leave`。

## 4. 会话模型

所有会话（本地 / 线上房主 / 线上访客）向上层 UI 暴露统一接口：`mode`、`state`、`mg`（当前小游戏 `{id, index, meta, snapshot}` 或 `null`）、`mgResult`、`controlledIds()`、`act(op, payload)`、`on('update'|'toast')`。

### 本地同屏 `LocalSession`
- 构造时按 `humans`（`h1..h4`）与 `bots`（`b1..`）建 `GameCore` 并立即 `startGame()`。
- 玩家操作 `act('roll'|'useItem'|'shopBuy')` 直接作用于当前玩家；机器人回合由 1s 定时器触发随机策略（55% 概率先使用道具、商店 75% 概率购入可负担道具）。
- 小游戏：`_startMinigame()` 用核心 RNG 派生种子创建模拟器；rAF 循环按真实 `dt`（上限 0.1s，定步长 1/60）推进；本地人类按 `humanIndex → 键位方案 0..3` 注入输入；结束后 `core.finishMinigame(ranking)` 生成 `mgResult` 覆盖层。

### 线上房主 `OnlineHostSession`
- 以房间当前 `peers`（含自己）+ `botCount` 个机器人建 `GameCore` 并开局。
- 每次核心状态变化 `_afterMutation()`：抽取事件 → toast + 加入待广播事件 → 必要时启动小游戏 → 调度机器人 → `_broadcastSync()`（`{k:'sync', state, events, mg}`）。
- 小游戏期间 rAF 循环 20Hz 广播 `{k:'mgsync', mg:{id, index, snapshot}}`（仅快照，不含完整 state）；输入来自房主键盘方案 0 + 各访客 `mgInput`（按 `mgIndex` 过滤）。
- 处理访客 `intent`（`roll/useItem/shopBuy`）时校验轮次归属（由 `GameCore` 抛 `NOT_YOUR_TURN` 等），失败回 `{k:'error'}`。
- 成员离开：`handlePeerLeft(peerId)` 把对应对局玩家转为机器人托管并继续游戏；新成员加入：`resendSync()` 补发完整快照（中途加入者作为观战者）。

### 线上访客 `OnlineGuestSession`
- 仅接收快照并渲染；`act()` 将操作转为 `intent` 发给房主；小游戏期间由渲染循环以约 20Hz 发送 `mgInput`（空白输入不重复发送，减少中继开销）。
- 通过 `events` 中的 `minigameEnd`/`gameOver` 推导结算面板与胜利面板。

## 5. 渲染层

- `board-view.js`：`computeBoardLayout(n)` 在 `cols×rows` 网格中选取"周长 ≥ n、浪费最小且格子最接近正方形"的矩形，将 n 个格子均匀分布在矩形环上；`drawBoard` 绘制背景、环形路径、格子（图标 + 编号）、香蕉皮陷阱、玩家棋子（当前玩家脉冲光环、同名格棋子环形错位、机器人 🤖、冠军 👑）。
- `minigame-view.js`：7 个小游戏各有一个 Canvas 渲染器，输入统一为 `{id, index, meta, snapshot}` 与 `state`（用于解析名字/座位颜色）。
- `main.js` 的派对循环按 rAF 持续绘制：有 `mg` 时显示小游戏覆盖层并画模拟器快照，否则画棋盘；状态变化（`update` 事件）时重绘 HUD（玩家卡、行动面板、商店、目标选择、结算/胜利覆盖层）。

## 6. 并发与健壮性要点

- 长轮询"旧 waiter 悬挂"修复：同一 peer 新 poll 到达时先完成旧响应，再挂新 waiter；`res.close` 清理 waiter。
- 机器人定时器、rAF 句柄、长轮询 `AbortController`、DataChannel/RTCPeerConnection 均在 `destroy()/stop()/close()` 中释放。
- `http-app.close()` 调用 `server.closeAllConnections()` 避免长轮询 keep-alive 阻塞测试/退出。
- 房主离开对局不迁移权威状态：访客收到 `host-changed` 后回到大厅（新主机为房主），避免伪造/分叉状态。