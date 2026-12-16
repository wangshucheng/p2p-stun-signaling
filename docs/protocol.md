# 协议文档

所有 JSON 接口响应形如 `{ok: true, ...}` 或 `{ok: false, error: {code, message}}`。错误码同时体现在 HTTP 状态码上。

## 1. 认证

- 除 `GET /api/health`、`GET /api/config`、`GET /api/rooms`、`GET /api/rooms/:id`、`POST /api/rooms`、`POST /api/rooms/:id/join` 外，其余接口（含 `GET /api/session`、`GET /api/ice`、`GET /api/poll`、`POST /api/signal`、`PATCH /api/rooms/:id`、`POST /api/rooms/:id/kick`、`POST /api/leave`）需要 `Authorization: Bearer <token>`。
- `POST /api/leave` 额外接受 `Content-Type: text/plain` 的 JSON 体并把 `token` 放在 body 中（便于 `navigator.sendBeacon`）。
- 令牌格式：`v1.<base64url(payload)>.<base64url(hmacSha256(secret, "v1." + payloadB64))>`。
  - payload：`{sub: peerId, room: roomId, playerId, name, iat, exp}`（秒）。
  - 有效期 `server.tokenTtlSec`（默认 43200s）。
  - 鉴权时校验签名、过期、房间与 peer 仍在线、`peer.playerId === payload.playerId`；失败：`401 UNAUTHORIZED` 或 `404 PEER_GONE`。

## 2. REST 接口

| 方法与路径 | 限流桶 | 请求体 | 成功响应 |
| --- | --- | --- | --- |
| `GET /api/health` | ip | — | `200 {ok, app:"pummel-p2p", version, uptimeSec, rooms}` |
| `GET /api/config` | ip | — | `200 {ok, app, version, maxPeers, minPeers, nameMaxLen, roomNameMaxLen, maxWaitMs, maxBodyBytes}` |
| `GET /api/rooms` | ip | — | `200 {ok, rooms: RoomSummary[], maxPeers}`（仅公开房间，按 `updatedAt` 降序，最多 `maxRoomsListed`） |
| `POST /api/rooms` | roomCreate | `{name, playerId, roomName?, password?, public?, maxPeers?}` | `201 {ok, room, peerId, token, peers, hostPeerId, seq, expiresIn}` |
| `POST /api/rooms/:id/join` | join | `{name, playerId, password?}` | `200 {ok, room, peerId, token, peers, hostPeerId, seq, expiresIn}` |
| `GET /api/rooms/:id` | ip | — | `200 {ok, room, peers, hostPeerId}` |
| `PATCH /api/rooms/:id` | ip | Bearer + `{name?, isPublic?, phase?}` | `200 {ok, room}`（仅房主，`403 NOT_HOST`） |
| `POST /api/rooms/:id/kick` | ip | Bearer + `{peerId}` | `200 {ok}`（仅房主；目标封禁 `limits.banMs`） |
| `GET /api/poll?since=&wait=` | poll | Bearer | `200 {ok, messages, peers, hostPeerId, seq, truncated}` |
| `POST /api/signal` | signal | Bearer + `{type, to?, data?}` | `200 {ok, seq, broadcast}` |
| `POST /api/leave` | ip | Bearer 或 body `{token}`（text/plain 允许） | `200 {ok}` |
| `GET /api/ice` | ice | Bearer | `200 {ok, iceServers, stunUrls, turnUrls, hasTurn, ttlSec}` |
| `GET /api/session` | ip | Bearer | `200 {ok, room, peerId, peers, hostPeerId, seq, expiresIn}`（校验令牌并恢复会话；见下） |

**校验规则**

- `playerId`：`/^[A-Za-z0-9_-]{6,48}$/`，非法 `400 INVALID_PLAYER_ID`。
- `roomId`：服务端规范化为大写，`/^[A-Z0-9_-]{4,32}$/`；不存在 `404 ROOM_NOT_FOUND`。
- 房间密码：错误 `403 BAD_PASSWORD`；被封禁 `403 BANNED`；满员 `409 ROOM_FULL`。
- `name` 清洗控制字符与 `<>`，按 `limits.nameMaxLen` 截断。
- 请求体超过 `limits.maxBodyBytes` → `413 BODY_TOO_LARGE`；`Content-Type` 非 `application/json` → `415 UNSUPPORTED_MEDIA_TYPE`；非 JSON 对象 → `400 BAD_REQUEST`。
- 超限流 → `429 RATE_LIMITED` + 响应头 `Retry-After`（秒，向上取整）。

**RoomSummary**：`{id, name, phase, peers, maxPeers, full, hasPassword, createdAt, updatedAt}`（不含令牌、密码哈希、封禁表）。

**Peer（公开视图）**：`{peerId, name, playerId, isHost, joinedAt}`。

**会话恢复端点（GET /api/session）**

用于对局中访客刷新页面后凭原令牌恢复身份（令牌由客户端保存在 `sessionStorage`）。鉴权成功时刷新该 peer 的 `lastSeen` 并返回当前房间元信息（结构与建/加房响应一致，`expiresIn` 为令牌剩余有效秒数，不返回令牌本身）；`seq` 是当前房间游标，恢复后的客户端从新游标开始轮询，不会重放历史消息。失败语义：

- 缺少/伪造/过期令牌 → `401 UNAUTHORIZED`；
- 令牌对应的 peer 已不在房间（已主动离开、被踢或超时清理）或房间已回收 → `404 PEER_GONE` / `404 ROOM_NOT_FOUND`，客户端应清除本地令牌并回首页。

`GET /api/ice` 以上表为准（`GET /api/health`、`/api/config`、`/api/rooms` 列表/详情、建/加房与 `/api/session` 等鉴权规则见第 1 节）。

### 长轮询语义（/api/poll）

**长轮询语义（/api/poll）**

- `since` 缺省：游标 = 当前 `room.seq`（只收新消息）；`since >= 0` 显式给出：返回 `seq > since` 的消息。
- 过滤规则：不回显自己发出的消息（`from !== me`）；`to` 为空（广播）或等于自己才可见。
- `wait`：0 立即返回；否则挂起直到有新消息、超时（钳制到 `maxWaitMs`）或同 peer 发起新 poll。
- `truncated`：`cursor > 0 && 历史最旧 seq > cursor + 1` 时为 true，表示中间消息已被历史容量淘汰，客户端应做全量对齐。

### 信令类型（/api/signal 的 type）

`offer` / `answer` / `candidate` / `reset` / `relay` / `bye`。`to` 为空表示广播；`to === from` → `400 INVALID_TARGET`；目标不在房间 → `409 PEER_NOT_FOUND`。`data` 序列化后不得超过 `maxBodyBytes`（`413 DATA_TOO_LARGE`）。

> `reset` 在房主标签页刷新/重启 mesh 时以广播发送（`{reason:'host-restarted'}`）。访客收到后丢弃旧 RTCPeerConnection 并立即向房主重新发起 offer，避免旧连接半开导致 `sync`/`mgsync` 停滞。`bye` 仍仅表示离开，不触发重连。

## 3. 系统消息（poll 的 messages[] 项）

结构：`{seq, from, to, type, data, ts}`；`from === null` 为系统发送。

| type | data | 说明 |
| --- | --- | --- |
| `peer-joined` | `{peerId, name, playerId, isHost}` | 新成员加入 |
| `peer-left` | `{peerId, name, playerId, reason}` | `reason`: `left` / `kicked` / `timeout` |
| `host-changed` | `{hostPeerId, oldHostPeerId}` | 房主离开后的继任选举结果（最早加入者优先，`joinedAt` 相同按 `peerId` 字典序） |
| `kicked` | `{peerId}` | 定向给被踢者；被踢者应退出 |

## 4. 应用层（PartyMesh 传输的业务消息）

消息既可通过 DataChannel 发送，也可作为 `relay` 信令的 `data` 传输，JSON 结构一致，用 `k` 区分：

| k | 方向 | 字段 | 说明 |
| --- | --- | --- | --- |
| `sync` | 房主→全员 | `{state, events[], mg}` | 完整权威状态快照 + 本批次事件（`eid` 递增）+ 当前小游戏 `{id, index, snapshot}` 或 `null` |
| `mgsync` | 房主→全员 | `{mg: {id, index, snapshot}}` | 小游戏期间的 20Hz 轻量快照 |
| `intent` | 访客→房主 | `{op: 'roll'\|'useItem'\|'shopBuy', itemId?, targetId?}` | 操作请求；房主按 `GameCore` 规则校验 |
| `mgInput` | 访客→房主 | `{mgIndex, input: {left, right, up, down, action}}` | 小游戏输入（按住时约 20Hz 节流；按下/松开等边沿变化立即发送且不受节流限制；索引不匹配则丢弃） |
| `hello` | 访客→房主 | `{}` | 访客刷新/重连后请求补发权威快照（`{k:'hello'}`）；房主收到后以 `relay` 强制定向回发当前 `sync` |
| `hostResume` | 房主→全员 | `{nonce}` | 房主刷新恢复后广播，向访客索取各自持有的最新权威状态快照；`nonce` 用于匹配本轮请求 |
| `resumeState` | 访客→房主 | `{nonce, state}` | 访客对 `hostResume` 的应答：回传当前 `OnlineGuestSession.state`（强制走 `relay` 防旧 DataChannel 吞噬）；房主按 `lastEventId`（次级 `minigameIndex`）选取最靠前的一份做结构校验后恢复 |
| `chat` | 访客→房主 | `{text}` | 访客提交聊天；房主补全 `from/name` 后广播 |
| `chat` | 房主→全员 | `{from, name, text}` | 聊天广播（同时回显给发送者的本地列表） |
| `error` | 房主→访客 | `{message}` | 操作被拒绝（非法回合、金币不足等） |

`sync` 既用于状态变化后的全量广播，也用于定向补齐：访客刷新后通过 `GET /api/session` 恢复同一 `peerId` 并重建 DataChannel，向房主发 `hello`（DataChannel 尚未就绪时自动走 relay），房主调用 `resendSync(peerId)` 以 `{forceRelay: true}` 经信令 `relay` 定向回发当前快照，避免首包丢失。客户端收到 `sync` 时重建 `OnlineGuestSession` 状态；房主端在每个 DataChannel 新打开时也会主动 `resendSync()`。访客在加入房间后也会立即发一次 `hello`（大厅阶段房主尚无会话时忽略），因此**对局中途加入的观战者**、或错过 `peers` 变更的纯中继访客也能在第一时间拿到最新 `sync`。观战端只读不写：其 `state.players` 不包含自己的 `peerId`，UI 显示观战态且不发 `intent`/`mgInput`。

协议本身没有为回放新增消息：回放帧完全由各客户端在本地 `sync` / 状态变化时记录，回放控制条只在本地渲染，不产生任何网络流量。

强制中继调试开关：客户端 URL 带 `?relay=1`（或 `window.__P2P_FORCE_RELAY__ = true`）时，`PartyMesh` 不创建、不发起 WebRTC 连接，所有 `sendTo` 一律调用 `POST /api/signal {type:'relay', to, data}`；业务消息格式与 DataChannel 路径完全一致，`mesh.stats()` 返回 `{forceRelay, links, open, relayTx, relayRx}` 供 E2E 断言。

房主刷新恢复流程：房主同样用原令牌调用 `GET /api/session`（返回的 `hostPeerId === peerId`，服务端在 `peerStaleMs` 内保留其 host 身份）→ mesh 启动并广播 `reset` 让访客重建连接 → 广播 `hostResume{nonce}` → 在线访客各自以 `resumeState{nonce, state}` 应答 → 房主在 900ms 收集窗口内选 `lastEventId` 最大且通过 `isValidRestoreState` 校验的快照，重建 `OnlineHostSession`（`restoreState`）并广播新 `sync`。若快照中 `turn.phase === 'minigame'`，同一 `minigame.id/index` 的小游戏模拟器以新种子从 `t=0` 重新开始（棋盘、金币、道具、奖杯、回合归属均保留）。

`state` 即 `GameCore.state` 的 JSON 深拷贝，包含：`phase`、`settings`、`board`、`players[]`、`currentSeat`、`round`、`turn{phase, itemUsed, extraRoll, extraRollUsed}`、`traps`、`pendingMinigame`、`minigame`、`minigameIndex`、`winnerId`、`lastEventId`。

## 5. 事件（events[]）

`GameCore` 事件含 `type` 与自增 `eid`：

`gameStart`、`turnStart`、`turnSkipped`、`turnEnd`、`roll{playerId, dice, bonus, steps, cursed?, source?}`、`move{playerId, from, to, steps, source}`、`coins{playerId, delta, reason, coins}`、`itemGain{playerId, itemId, reason}`、`shopOpen`、`shopClose`、`itemBought`、`minigameTile`、`eventCard{card}`、`itemUsed{itemId, targetId?}`、`trapPlaced{tile}`、`trap{playerId, ownerId, skip}`、`shieldBlocked{playerId, effect}`（`effect` 可取 `freeze` / `magnet` 等被护盾挡下的负面效果）、`itemStolen`、`swap{a, b}`、`cursed{playerId}`、`frozen{playerId}`（急冻怀表命中，下回合跳过）、`skip`、`extraRoll`、`minigameStart{id, afterRoundEnd}`、`minigameEnd{id, ranking, rewards}`、`gameOver{winnerId}`、`inventoryFull`；磁力手套的金币转移会为双方各发一条 `coins{reason:'magnet'}` 事件。

## 6. 小游戏模拟器接口与快照

所有模拟器实现统一接口（`src/shared/minigames/*.js`）：

```js
meta = { id, name, icon, desc, controls, durationMs }
createSim({ players: [{id, isBot}], seed }) -> {
  id, durationMs, world: {w: 800, h: 450},
  step(dt, inputs),          // inputs: { [playerId]: {left, right, up, down, action} }
  finished(), ranking(),     // ranking: playerId[]（最优在前，含所有玩家）
  snapshot(),
}
```

| id | 时长 | 快照字段（`snapshot()`） | 输入要点 |
| --- | --- | --- | --- |
| `mash-race` | 15s | `players[{id, x(0-100), lane, done}]` | 左右交替（left/right 的上升沿），同侧连按收益低 |
| `meteor-dodge` | 30s | `players[{id, x, y(392), lives, out}]`、`meteors[{x,y,r}]` | left/right 移动，3 条命 |
| `coin-grab` | 20s | `players[{id, x, y, score}]`、`coins[{x,y,v}]` | 四方向移动；大金币 `v=3` |
| `sumo-push` | 24s | `cx, cy, r`（擂台半径 232→118）、`players[{id, x, y, alive}]` | 四方向移动 + 碰撞推挤，出圈淘汰 |
| `bomb-pass` | 45s | `holderId, fuse, bomb{x,y}?, players[{id, x, y, alive, hasBomb}]` | 四方向移动；接触即传递炸弹，引线归零爆炸淘汰持有者 |
| `rps-arena` | ≤60s | `round, rounds(5), phase('pick'\|'reveal'), timeLeft, players[{id, cursor, locked, move\|null, score}]` | pick 阶段 left/right 切换手势、action 锁定；每赢一名对手 +1 分 |
| `speed-tetris` | 90s | `players[{id, alive, lines, score, board(200 字符，10×20 行优先), piece{t, cells:[x,y,...]}, reason}]` | left/right 移动、up 旋转、down 软降、action 硬降；消行给随机对手塞 ≤2 行垃圾；顶出/垃圾挤出淘汰 |
| `whack-mole` | 20s | `players[{id, cx, cy, score, hole(-1 或 0..8), golden}]` | 方向键移动准星（格子边沿）、action 敲击当前地洞；普通地鼠 1 分、金地鼠 2 分，超时自动缩回 |
| `tug-war` | 15s | `t, rope(-1..1), bossPull, players[{id, taps}]` | 全员对巨怪拔河；left/right 交替按才计入 `taps`，同侧连按无效；`|rope|>=1` 或 15s 结束，按 `taps` 排名 |

`step(dt)` 的 `dt` 由宿主按固定步长 ≤ 1/60s 调用；机器人逻辑内置于模拟器（`isBot` 玩家忽略外部输入）。浏览器端渲染器位于 `public/js/game/minigame-view.js`。

## 7. ICE 响应示例（已配置 coturn）

```json
{
  "ok": true,
  "iceServers": [
    { "urls": ["stun:stun.qq.com:3478", "stun:stun.miwifi.com:3478", "stun:stun.l.google.com:19302"] },
    { "urls": ["turn:turn.example.com:3478?transport=udp", "turn:turn.example.com:3478?transport=tcp"],
      "username": "1799999999:u-abc123def456", "credential": "base64hmacsha1..." }
  ],
  "stunUrls": ["..."],
  "turnUrls": ["turn:turn.example.com:3478?transport=udp"],
  "hasTurn": true,
  "ttlSec": 3600
}
```