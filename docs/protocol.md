# 协议文档

所有 JSON 接口响应形如 `{ok: true, ...}` 或 `{ok: false, error: {code, message}}`。错误码同时体现在 HTTP 状态码上。

## 1. 认证

- 除 `GET /api/health`、`GET /api/config`、`GET /api/rooms`、`GET /api/rooms/:id`、`POST /api/rooms`、`POST /api/rooms/:id/join`、`GET /api/ladder`、`GET /api/ladder/player/:playerId`、`POST /api/identity`、`POST /api/identity/login`、`PATCH /api/identity` 外，其余接口（含 `GET /api/session`、`GET /api/ice`、`GET /api/poll`、`POST /api/signal`、`PATCH /api/rooms/:id`、`POST /api/rooms/:id/kick`、`POST /api/leave`、`GET/PUT /api/rooms/:id/checkpoint`、`POST /api/rooms/:id/ladder/report`）需要 `Authorization: Bearer <token>`。
- `POST /api/leave` 额外接受 `Content-Type: text/plain` 的 JSON 体并把 `token` 放在 body 中（便于 `navigator.sendBeacon`）。
- 令牌格式：`v1.<base64url(payload)>.<base64url(hmacSha256(secret, "v1." + payloadB64))>`。
  - payload：`{sub: peerId, room: roomId, playerId, name, iat, exp}`（秒）。
  - 有效期 `server.tokenTtlSec`（默认 43200s）。
  - 鉴权时校验签名、过期、房间与 peer 仍在线、`peer.playerId === payload.playerId`；失败：`401 UNAUTHORIZED` 或 `404 PEER_GONE`。

## 2. REST 接口

| 方法与路径 | 限流桶 | 请求体 | 成功响应 |
| --- | --- | --- | --- |
| `GET /api/health` | ip（按 IP） | — | `200 {ok, app:"pummel-p2p", version, uptimeSec, rooms, peers, players, spectators, activePolls, historyMessages, historyBytes, checkpoints, ladderPlayers, ladderMatches, rateLimited}`（聚合计数，无身份信息；`activePolls` 为挂起中的长轮询数，`checkpoints` 为已保存检查点的房间数，`ladderPlayers`/`ladderMatches` 为天梯在册玩家数与已结算天梯对局数，`rateLimited` 为启动以来 429 次数） |
| `GET /api/config` | ip（按 IP） | — | `200 {ok, app, version, maxPeers, minPeers, nameMaxLen, roomNameMaxLen, maxWaitMs, maxBodyBytes, ladderEnabled, identityNameMax, pathMetricsEnabled}`（`identityNameMax` 为身份昵称最大字符数 19；`pathMetricsEnabled` 表示服务端是否开启 `metrics.path.enabled` 路径遥测聚合） |
| `GET /api/rooms` | ip（按 IP） | — | `200 {ok, rooms: RoomSummary[], maxPeers}`（仅公开房间，按 `updatedAt` 降序，最多 `maxRoomsListed`） |
| `POST /api/rooms` | ip + roomCreate（按 IP） | `{name, playerId, playerSecret?, roomName?, password?, public?, maxPeers?}` | `201 {ok, room, peerId, role, token, peers, hostPeerId, seq, expiresIn}`；已注册 `playerId` 必须携带正确 `playerSecret`（否则 `401 IDENTITY_MISMATCH`），此时入座 `name` 由服务端取身份 `displayName`；响应同时 `Set-Cookie: p2p_cid=<签名身份>; HttpOnly; SameSite=Lax`（跨域白名单来源的请求为 `SameSite=None; Secure`）`; Path=/; Max-Age=30天`（HTTPS 时加 `Secure`） |
| `POST /api/rooms/:id/join` | ip + join（按 IP） | `{name, playerId, playerSecret?, password?, spectator?}` | `200 {ok, room, peerId, role, token, peers, hostPeerId, seq, expiresIn}`；已注册 `playerId` 必须携带正确 `playerSecret`（否则 `401 IDENTITY_MISMATCH`），入座 `name` 取身份 `displayName`；`spectator:true` 以观战身份加入（不占玩家座位，上限 `limits.maxSpectatorsPerRoom`） |
| `GET /api/rooms/:id` | ip（按 IP） | — | `200 {ok, room, peers, hostPeerId}` |
| `PATCH /api/rooms/:id` | ip（按 peer） | Bearer + `{name?, isPublic?, phase?}` | `200 {ok, room}`（仅房主，`403 NOT_HOST`） |
| `POST /api/rooms/:id/kick` | ip（按 peer） | Bearer + `{peerId}` | `200 {ok}`（仅房主；按目标成员加入时记录的 `playerId` + 签名身份 cookie `cid` 封禁 `limits.banMs`，并按 `limits.banByIp` 决定是否叠加目标 IP：`auto`（默认）＝目标 IP 未被其他当前在房成员共享时叠加，`true` 始终叠加，`false` 不叠加；绝不使用踢人者自己的 IP） |
| `GET /api/rooms/:id/checkpoint` | ip（按 peer） | Bearer | `200 {ok, checkpoint:{state, savedAt, lastEventId}}`；仅房主，无检查点 `404 NO_CHECKPOINT`，非房主 `403 NOT_HOST`（房主刷新恢复用） |
| `PUT /api/rooms/:id/checkpoint` | ip + checkpoint（按 peer） | Bearer + `{state}` | `200 {ok, bytes, savedAt, lastEventId}`；仅房主；`state` JSON 超过 `limits.maxCheckpointBytes`（默认 49152）→ `413 CHECKPOINT_TOO_LARGE`；非对象 `400 BAD_STATE`；房主离开/超时后检查点自动清除 |
| `GET /api/poll?since=&wait=` | ip + poll（按 peer） | Bearer | `200 {ok, messages, peers, hostPeerId, seq, truncated}` |
| `POST /api/signal` | ip + signal（按 peer） | Bearer + `{type, to?, data?}` | `200 {ok, seq, broadcast}` |
| `POST /api/leave` | ip（按 peer） | Bearer 或 body `{token}`（text/plain 允许） | `200 {ok}` |
| `GET /api/ice` | ip + ice（按 peer） | Bearer | `200 {ok, iceServers, stunUrls, turnUrls, hasTurn, ttlSec, pathPolicy}`（`pathPolicy` 为候选采集/探测超时/中继升级/慢重试阈值，旧客户端可忽略；见 [nat-traversal-flow.md](nat-traversal-flow.md)） |
| `POST /api/metrics/path` | ip + pathMetrics（按 peer；关闭时按 IP 仅过 ip 桶） | Bearer + `{event:{state, from?, to?, reason?, attemptMode?, natMapping?, at?}}` 或 `{events:[1..32]}` | 默认关闭（`metrics.path.enabled=false`）→ `503 PATH_METRICS_DISABLED`；未鉴权 `401`；限流 `429 RATE_LIMITED` + `Retry-After`；非法事件/空数组/超过 32 条 → `400 BAD_METRIC`（整批拒绝）；`200 {ok, accepted, totals}`（`totals` 为服务端聚合快照 `{enabled, peers, received, accepted, rejected, byState, byNatMapping, byAttemptMode, byTransition, byReason, lastAt, lastSeenAt}`：其中 `byState/byNatMapping/byAttemptMode/byTransition` 为固定枚举计数，`byReason` 接受客户端 `reason` 字符串（去空白截断至 64 字符），键数上限 64、超出归入 `'other'` 计数；`peers` 仅为去重上报者计数数值，快照不返回任何 peerId/roomId/IP 列表，`lastAt` 为事件携带的最大时间戳、`lastSeenAt` 为服务端最近接收墙钟时间戳） |
| `GET /api/session` | ip（按 peer） | Bearer | `200 {ok, room, peerId, role, peers, hostPeerId, seq, expiresIn}`（校验令牌并恢复会话；见下） |
| `GET /api/ladder?limit=` | ip（按 IP） | — | `200 {ok, players: LadderRow[], total, totalMatches, rules}`（公开；`limit` 缺省 `ladder.defaultLimit`，上限 `ladder.leaderboardLimit`；`players` 按 `points` 降序 → `wins` 降序 → `playerId` 升序，含 `rank`(1 起)/`playerId`/`name`/`points`/`wins`/`games`/`streak`/`bestStreak`/`tier`；`rules` 为 `{minPlayers, maxPlayers, winBase, winPerOpponent, lossPenalty, dailyPointCap, tiers[], text}`，`dailyPointCap` 取服务端 `ladder.dailyPointCap`） |
| `GET /api/ladder/player/:playerId` | ip（按 IP） | — | `200 {ok, player}`（公开；`player: {playerId, name, ranked, points, wins, games, streak, bestStreak, rank, tier}`，未知玩家返回零值卡片 `ranked:false, rank:null, tier:青铜`；`playerId` 非法格式 404） |
| `POST /api/rooms/:id/ladder/report` | ip + ladder（按 peer） | Bearer + `{matchId, players: playerId[], winnerId}` | `200 {ok, duplicate, matchId, roomId, winnerId, winPoints, at, results[]}`（仅当前房主，`403 NOT_HOST`；`400 INVALID_MATCH_ID`/`409 MATCH_TOO_SOON`/`409 MATCH_CONFLICT`；见下「天梯」） |
| `POST /api/identity` | ip + identity（按 IP） | `{name?, claimPlayerId?}` | `201 {ok, identity:{playerId, name, discriminator, displayName}, playerSecret, identityCode}`（`playerSecret` 与 `identityCode` 仅此响应返回一次；见下「玩家身份」） |
| `POST /api/identity/login` | ip + identity（按 IP） | `{code}` 或 `{playerId, playerSecret}` | `200 {ok, identity}`；身份码/密钥无效 `401 IDENTITY_INVALID` |
| `PATCH /api/identity` | ip + identity（按 IP） | `{playerId, playerSecret, name?}` | `200 {ok, identity}`；密钥不匹配 `401 IDENTITY_MISMATCH`；清洗后空名 `400 INVALID_NAME`；缺 `name` 时仅校验并返回当前身份 |

**校验规则**

- `playerId`：`/^[A-Za-z0-9_-]{6,48}$/`，非法 `400 INVALID_PLAYER_ID`。身份签发使用服务端生成的 `u-` + 18 位 hex；已注册的 `playerId` 在建/加房时必须携带匹配的 `playerSecret`，缺失或错误 `401 IDENTITY_MISMATCH`。
- 身份昵称：NFC 规范化后去除 `#`、`＃`、`<`、`>`、控制字符与不可见格式字符（零宽/双向控制 U+200B–200F、U+202A–202E、U+2060–2064、U+2066–2069、U+FEFF）并 trim，最长 19 字符（`/api/config.identityNameMax`）；`POST /api/identity` 清洗后为空回退为 `玩家`，`PATCH /api/identity` 清洗后为空返回 `400 INVALID_NAME`。
- `roomId`：服务端规范化为大写，`/^[A-Z0-9_-]{4,32}$/`；不存在 `404 ROOM_NOT_FOUND`。
- 房间密码：每房随机 16 字节盐做 SHA-256，常量时间比较；错误 `403 BAD_PASSWORD`；被封禁 `403 BANNED`；玩家座位满 `409 ROOM_FULL`；观战位满 `409 SPECTATORS_FULL`。
- `name` 清洗控制字符、`<>`、`#`/`＃` 与不可见格式字符后按 `limits.nameMaxLen` 截断（去掉 `#` 使未注册旧式玩家无法伪造服务端签发的 `昵称#四位数字` 形态）。
- 请求体超过 `limits.maxBodyBytes` → `413 BODY_TOO_LARGE`；`Content-Type` 非 `application/json` → `415 UNSUPPORTED_MEDIA_TYPE`；非 JSON 对象 → `400 BAD_REQUEST`。
- `POST /api/signal` 的 `data` 按 **UTF-8 字节**检查类型上限：`relay` 为 `limits.maxRelayBytes`（默认 32768），其余类型为 `limits.maxSignalBytes`（默认 16384）；超限 `413 DATA_TOO_LARGE`。
- 超限流 → `429 RATE_LIMITED` + 响应头 `Retry-After`（秒，向上取整）。限流键：未鉴权路由（`/api/health`、`/api/config`、房间列表/详情、建/加房、`/api/ladder` 与 `/api/ladder/player/:id`、三个 `/api/identity*` 接口）与非法/缺失令牌的请求按**客户端 IP** 计桶（`/api/identity*` 额外消耗独立的 `identity` 桶：默认容量 20、0.08 次/秒补充，防止单 IP 刷爆身份容量或把全量写盘拖成 DoS）；通过鉴权的 poll/signal/ice/metrics path/checkpoint/ladder report/leave/kick/patch/session 请求按 **`peer:<peerId>`** 独立计桶（同一 NAT 出口的多个成员互不影响；有效流量不再消耗共享 IP 桶；`POST /api/metrics/path` 开启时另耗每 peer 独立的 `pathMetrics` 桶：默认容量 120、1 次/秒补充）。**IP 归一化**：限流键与封禁 `ip:` 键均经 `normalizeIpKey`——IPv4-mapped IPv6（`::ffff:a.b.c.d`）折回 IPv4，IPv6 聚合到其 `/64` 前缀（同一前缀内轮换地址不会得到新桶），并去掉 `%zone` 与方括号。

**RoomSummary**：`{id, name, phase, peers, spectators, totalPeers, maxPeers, maxSpectators, full, spectatorFull, hasPassword, createdAt, updatedAt}`（`peers` 为已占玩家座位数，`spectators` 为观战人数，均不含令牌、密码/盐/哈希、封禁表、peer IP、检查点）。

**Peer（公开视图）**：`{peerId, name, playerId, role, isHost, joinedAt}`（`role: "player" | "spectator"`；经身份认证入座的成员 `name` 为服务端签发的 `昵称#四位数字`；未注册且无密钥的旧式 `playerId` 兼容入座时 `name` 取请求体清洗后的昵称、不带标签；`cid` 与 `ip` 仅服务端内部保存，不对外返回）。

**身份 cookie（p2p_cid）**：首次建/加房时服务端生成 16 位 hex 随机 id 并用令牌密钥签名（`<id>.<hmac>`），以 `HttpOnly; Path=/` 下发，30 天有效；同源请求为 `SameSite=Lax`（HTTPS 时加 `Secure`），请求带 `Origin` 且与 API 不同源（跨域部署）时为 `SameSite=None; Secure`（需 HTTPS 与 CORS 白名单来源，响应带 `Access-Control-Allow-Origin: <origin>` + `Access-Control-Allow-Credentials: true`，客户端 `fetch` 使用 `credentials:'include'`）。后续请求若携带且签名有效则复用，否则重新签发。它是踢人封禁的附加键（提高“清 localStorage 换 playerId”的骚扰成本），不参与鉴权。若浏览器第三方 cookie 策略拦截跨站 cookie，则该场景退化为仅按 `playerId`（及 `banByIp` 的 IP 键）封禁。

**房主检查点（/api/rooms/:id/checkpoint）**：房主客户端在每次权威状态变化后（客户端 800ms 节流，`pagehide` 时以 `keepalive` 立即冲刷）上传最新 `state`；仅当前房主可 `PUT`/`GET`，内容保存在房间内存（不落盘），房主离开/超时触发 `host-changed` 时清空。用途：房主刷新恢复时作为权威锚点（`chooseRestoreState` 默认采用检查点，只有 ≥2 名不同访客提交相同快照且 `lastEventId` 严格更大时才用访客共识覆盖），也允许零访客（仅房主 + 机器人）时恢复。`PUT` 只校验对象与字节上限，不校验游戏语义——完整性由房主令牌保证，客户端恢复前仍会经 `isValidRestoreState` 再校验一次。

**天梯（/api/ladder 与 /api/rooms/:id/ladder/report）**

- 规则（`src/shared/ladder.js`，服务端计分与浏览器展示共用）：线上联机对局至少 2 名真人玩家开局才计入天梯；冠军获得 `winBase + winPerOpponent × (真人玩家数 − 1)` 积分（默认 `20 + 10 × (n − 1)`：2 人 30、3 人 40、4 人 50、8 人 90，上限 8 人封顶）；其余玩家 `delta: 0`（不扣分），但所有人 `games + 1`、败者 `streak` 清零、胜者 `wins + 1` / `streak + 1` / `points += winPoints` 并更新 `bestStreak`。**每日上限**：`ladder.dailyPointCap`（默认 500，`0` 关闭）按 UTC 日限制单名玩家可获得的积分——达到上限后继续获胜仍记 `wins`/`games`/`streak`，但本局 `winPoints`/`delta` 为 0，次日（UTC）重置并按当次 `min(应得, 剩余额度)` 发放。段位由总积分派生：青铜 0 / 白银 100 / 黄金 300 / 钻石 600 / 王者 1000（`tier: {id, name, icon, min, next, toNext}`）。
- 上报（`POST /api/rooms/:id/ladder/report`）：仅当前房主令牌（`403 NOT_HOST`；令牌房间与 URL 不一致 `403 FORBIDDEN`）；`matchId` 需匹配 `/^[A-Za-z0-9_.:-]{8,64}$/` 且必须以 `<roomId>-` 开头（房主客户端用 `<roomId>-<state.gameId>`，`gameId` 由 `GameCore.startGame()` 生成并随快照保存，房主刷新/房主迁移后不变；跨房或预占的 id → `400 INVALID_MATCH_ID`）；`players` 为 2–`maxPlayers` 个不重复的 `playerId`，每个都必须是该房间当前**在座非观战**成员的 `playerId`（否则 `400 PLAYER_NOT_IN_ROOM`；格式/数量/重复错误 `400 BAD_PLAYERS`）；`winnerId` 必须 ∈ `players`（否则 `400 BAD_WINNER`）；玩家显示名取房间内该成员当前昵称（已认证身份为服务端签发的 `昵称#四位数字`，改名后经 `LadderStore.rename` 同步）。**上报节拍**：新 `matchId` 的结算受 `ladder.minMatchMs`（默认 60000ms，`0` 关闭）约束——该房首次结算要求房间已创建 ≥ 该时长，此后同房两次新结算间隔 ≥ 该时长，否则 `409 MATCH_TOO_SOON`（message 含建议重试秒数）；同一 `matchId` 的幂等重报/冲突判定不受节拍限制。
- 幂等与冲突：同 `matchId` 且冠军与玩家集合一致的重报返回 `200 {duplicate: true, ...}` 与首次结算相同的结果快照，不重复加分、不增加 `totalMatches`；同 `matchId` 但改判冠军/换人 → `409 MATCH_CONFLICT`。
- 存储：`LadderStore` 内存 Map + 可选单文件 JSON（`ladder.file`，默认 `data/ladder.json`；`''` 仅内存）。每次成功结算经 `json-persist.js` 标脏并合并异步写入（同一事件循环轮次内多次变更合并为一次全量快照，临时文件 + `rename` 原子替换，不阻塞请求事件循环；`close()`/`flush()` 会等待落盘）；文件损坏/版本不符时告警并从空开始；`maxPlayers` 超额时淘汰排名最低的非参战玩家，`maxMatches` 只保留最近 N 条幂等记录；重启后玩家积分、每日额度计数（`dayKey`/`dayPoints`）与幂等记录一并恢复。
- 禁用：`ladder.enabled=false`（或 `P2P_LADDER=0`）时三个接口均返回 `503 LADDER_DISABLED`，`/api/config.ladderEnabled=false`，客户端据此隐藏榜单并跳过上报。
- 信任边界：对局结果由房主权威客户端给出（P2P 互信模型），服务器只做上述成员/格式/幂等/节拍/每日上限校验，不能重演对局，因此该天梯用于休闲排名，不构成强防作弊竞技；`minMatchMs` 与 `dailyPointCap` 用于抬高单号脚本刷分成本（无法阻止多号协作刷榜）。

**玩家身份与防冒用（/api/identity*）**

- 目标：昵称允许重复（参考炉石传说用 `#四位数字` 区分，数字由服务端分配、用户不可自填）；身份由服务端签发并绑定密钥，只复制公开 `playerId` 不能冒用他人身份/天梯积分；支持用身份码跨设备登录。
- 签发（`POST /api/identity`）：`IdentityStore.create` 生成 `playerId = u-<18 hex>`、32 字节随机 `playerSecret`（base64url）与对当前昵称唯一的 4 位 `discriminator`（`1000`–`9999`，按昵称规范化后去重分配；同昵称超过 9999 个返回 `503 IDENTITY_TAG_EXHAUSTED`，身份总量超过 `identity.maxIdentities` 返回 `503 IDENTITY_LIMIT`）。响应中的 `playerSecret` 与身份码 `identityCode` 只在创建时返回一次。
- 身份码：`p2p1.<playerId>.<playerSecret>`（`src/shared/identity.js` 的 `buildIdentityCode`/`parseIdentityCode`；解析允许首尾空白，版本或格式不符返回 `null`）。`POST /api/identity/login` 接受 `{code}` 或 `{playerId, playerSecret}`，验证成功返回 `{ok, identity}`，否则 `401 IDENTITY_INVALID`；客户端据此在另一台设备恢复同一 `playerId`、昵称与 `#数字`，无需重新注册。
- 显示名：`identity.displayName = 昵称#四位数字`（如 `小明#4821`）；`formatDisplayName` 仅接受字符串形态的 4 位区分码。房间 `peer.name`、棋盘/聊天/大厅、天梯 `name` 与 `LadderStore.rename` 统一使用该显示名。
- 改名（`PATCH /api/identity`）：必须同时提交 `playerId` 与正确 `playerSecret`（否则 `401 IDENTITY_MISMATCH`）；清洗后为空 `400 INVALID_NAME`；规范化昵称未变则保留原 `#数字`，换成新昵称则按新昵称重新分配唯一 `#数字`；改名同步更新天梯中的显示名。
- 房间入座校验（`resolvePeerIdentity`）：`POST /api/rooms` 与 `POST /api/rooms/:id/join` 可选携带 `playerSecret`。带 `playerSecret` 时必须在 `IdentityStore` 中认证成功，否则 `401 IDENTITY_MISMATCH`，入座 `name` 强制取服务端 `displayName`（忽略请求体自报昵称）；未带 `playerSecret` 但 `playerId` 已注册 → `401 IDENTITY_MISMATCH`；`playerId` 未注册且无密钥 → 兼容旧客户端/测试，按 `body.name` 清洗入座且不带 `#数字`（此路径无法获得任何已注册身份及其天梯记录）。
- 旧本地 `playerId` 认领：`POST /api/identity` 可带 `claimPlayerId`（格式合法的旧 `playerId`）；仅当该 id 未被注册、`LadderStore` 中无天梯记录、且当前未坐在任何活跃房间（`rooms.isPlayerIdActive`，防止别人从公开房间视图看到 id 后抢注把在线玩家锁出）时才沿用该 id，否则忽略认领并签发全新 `playerId`（已被注册的 id 不能被他人/换设备再次认领，需用身份码登录）。
- 持久化：`IdentityStore` 落盘 `identity.file`（默认 `data/identities.json`，`P2P_IDENTITY_FILE` 可配，`''` 仅内存）；文件仅保存 `playerId`、昵称、`discriminator` 与 `secretHash = sha256(playerSecret)`（hex），不保存明文密钥；经 `json-persist.js` 合并异步写入（同一轮次多次签发/改名合并为一次快照，临时文件 + `rename` 原子替换，不阻塞事件循环；`close()`/`flush()` 等待落盘，强杀进程最多丢最后一个未落盘窗口），损坏/版本不符告警后从空开始。
- 信任边界：`playerSecret` 是 256 位随机凭证，身份码即 bearer 凭证——泄露身份码（或明文 HTTP 传输被嗅探）即可登录该身份，当前无找回/挂失/多设备互踢机制；服务端只验证密钥哈希，不绑定设备指纹/IP；三个 `/api/identity*` 接口均按客户端 IP 限流（`ip` + 独立的 `identity` 桶，默认 20 次突发、0.08 次/秒补充，防单 IP 刷爆 `identity.maxIdentities` 或放大写盘开销）。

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

`offer` / `answer` / `candidate` / `reset` / `relay` / `bye`。`to` 为空表示广播；`to === from` → `400 INVALID_TARGET`；目标不在房间 → `409 PEER_NOT_FOUND`。`data` 按 UTF-8 字节检查类型上限：`relay` ≤ `limits.maxRelayBytes`（默认 32768），其余 ≤ `limits.maxSignalBytes`（默认 16384），超限 `413 DATA_TOO_LARGE`。广播 `relay` 由服务端一次扇出给房间内除发送者外的所有成员（含观战者），`PartyMesh.sendBroadcast` 在全员需中继时只发一条无 `to` 的广播 relay。

> `reset` 在房主标签页刷新/重启 mesh 时以广播发送（`{reason:'host-restarted'}`）。访客收到后丢弃旧 RTCPeerConnection 并立即向房主重新发起 offer，避免旧连接半开导致 `sync`/`mgsync` 停滞。`bye` 仍仅表示离开，不触发重连。

## 3. 系统消息（poll 的 messages[] 项）

结构：`{seq, from, to, type, data, ts}`；`from === null` 为系统发送。

| type | data | 说明 |
| --- | --- | --- |
| `peer-joined` | `{peerId, name, playerId, role, isHost}` | 新成员加入（`role: player \| spectator`） |
| `peer-left` | `{peerId, name, playerId, reason}` | `reason`: `left` / `kicked` / `timeout` |
| `host-changed` | `{hostPeerId, oldHostPeerId}` | 房主离开/超时后的继任选举结果：优先有座位的玩家，其次观战者；同级按 `joinedAt` 最早、再按 `peerId` 字典序。客户端收到后由新房主用最新快照迁移权威状态（见 §协议/架构），其余访客等待新 `sync`，3 秒无接管才回大厅 |
| `kicked` | `{peerId}` | 定向给被踢者；被踢者应退出 |

## 4. 应用层（PartyMesh 传输的业务消息）

消息既可通过 DataChannel 发送，也可作为 `relay` 信令的 `data` 传输，JSON 结构一致，用 `k` 区分：

| k | 方向 | 字段 | 说明 |
| --- | --- | --- | --- |
| `sync` | 房主→全员 | `{state, events[], mg}` | 完整权威状态快照 + 本批次事件（`eid` 递增）+ 当前小游戏 `{id, index, snapshot}` 或 `null` |
| `mgsync` | 房主→全员 | `{mg: {id, index, snapshot}}` | 小游戏期间的 10Hz 轻量快照（`MG_SYNC_INTERVAL_MS = 100`；纯中继时合并为单条广播 relay） |
| `intent` | 访客→房主 | `{op: 'roll'\|'useItem'\|'shopBuy', itemId?, targetId?}` | 操作请求；房主按 `GameCore` 规则校验 |
| `mgInput` | 访客→房主 | `{mgIndex, input: {left, right, up, down, action}}` | 小游戏输入（按住时由 `shouldSendMgInput` 按 45ms 节流；按下/松开等边沿变化立即发送且不受节流限制；索引不匹配则丢弃） |
| `hello` | 访客→房主 | `{}` | 访客刷新/重连后请求补发权威快照（`{k:'hello'}`）；房主收到后以 `relay` 强制定向回发当前 `sync` |
| `hostResume` | 房主→全员 | `{nonce}` | 房主刷新恢复后广播，向访客索取各自持有的最新权威状态快照；`nonce` 用于匹配本轮请求 |
| `resumeState` | 访客→房主 | `{nonce, state}` | 访客对 `hostResume` 的应答：回传当前 `OnlineGuestSession.state`（强制走 `relay` 防旧 DataChannel 吞噬）；房主去重（每个 `from` 仅保留最新一条，最多 16 条）后交 `pickRestoreSnapshot`：`isValidRestoreState` 结构+语义过滤 → 同一规范化 JSON 快照被最多不同访客提交者胜出 → 平票取 `lastEventId` 最大；最终由 `chooseRestoreState` 与服务器检查点比较（检查点优先，≥2 访客共识且 `lastEventId` 严格更大才覆盖） |
| `chat` | 访客→房主 | `{text}` | 访客提交聊天；房主补全 `from/name` 后广播 |
| `chat` | 房主→全员 | `{from, name, text}` | 聊天广播（同时回显给发送者的本地列表） |
| `ladderResult` | 房主→全员 | `{matchId, winnerId, winPoints, results[]}` | 天梯结算结果广播：房主在 `POST /api/rooms/:id/ladder/report` 成功后发出，访客据此在胜利面板展示本局积分变化与新总分（与 HTTP 响应 `results` 同构，含 `tier`）；丢失不影响积分入账，首页天梯榜可随时查询最新结果 |
| `error` | 房主→访客 | `{message}` | 操作被拒绝（非法回合、金币不足等） |

`sync` 既用于状态变化后的全量广播，也用于定向补齐：访客刷新后通过 `GET /api/session` 恢复同一 `peerId` 并重建 DataChannel，向房主发 `hello`（DataChannel 尚未就绪时自动走 relay），房主调用 `resendSync(peerId)` 以 `{forceRelay: true}` 经信令 `relay` 定向回发当前快照，避免首包丢失。客户端收到 `sync` 时重建 `OnlineGuestSession` 状态；房主端在每个 DataChannel 新打开时也会主动 `resendSync()`。访客在加入房间后也会立即发一次 `hello`（大厅阶段房主尚无会话时忽略），因此**对局中途加入的观战者**、或错过 `peers` 变更的纯中继访客也能在第一时间拿到最新 `sync`。观战端只读不写：其 `state.players` 不包含自己的 `peerId`，UI 显示观战态且不发 `intent`/`mgInput`。

协议本身没有为回放新增消息：回放帧完全由各客户端在本地 `sync` / 状态变化时记录，回放控制条只在本地渲染，不产生任何网络流量。

强制中继调试开关：客户端 URL 带 `?relay=1`（或 `window.__P2P_FORCE_RELAY__ = true`）时，`PartyMesh` 不创建、不发起 WebRTC 连接，所有 `sendTo` 一律调用 `POST /api/signal {type:'relay', to, data}`；广播（全员需中继）为无 `to` 的单条广播 relay，部分成员需中继时仅向缺失者定向发送；业务消息格式与 DataChannel 路径完全一致，`mesh.stats()` 返回 `{forceRelay, links, open, relayTx, relayRx}` 供 E2E 断言。

房主刷新恢复流程：房主同样用原令牌调用 `GET /api/session`（返回的 `hostPeerId === peerId`，服务端在 `peerStaleMs` 内保留其 host 身份）→ mesh 启动并广播 `reset` 让访客重建连接，同时 `GET /api/rooms/:id/checkpoint` 取回上一段房主会话上传的权威检查点（若存在）→ 广播 `hostResume{nonce}` → 在线访客各自以 `resumeState{nonce, state}` 应答 → 900ms 后 `pickRestoreSnapshot` 得出共识候选，`chooseRestoreState({checkpoint, consensus})` 决断：检查点有效则默认采用，仅当 `consensus.count >= 2` 且 `lastEventId` 严格更大时用共识覆盖；无有效检查点时回退到共识。随后重建 `OnlineHostSession`（`restoreState`）、广播新 `sync` 并把恢复后的状态重新写入检查点。若快照中 `turn.phase === 'minigame'`，同一 `minigame.id/index` 的小游戏模拟器以新种子从 `t=0` 重新开始（棋盘、金币、道具、奖杯、回合归属均保留）。零访客（仅房主 + 机器人）时只要有检查点即可恢复，不再必然回大厅。

房主离开迁移流程（无需新增协议消息）：服务端广播 `peer-left` + `host-changed` → 新 `hostPeerId` 对应的客户端用自己 `OnlineGuestSession.state` 调 `buildHostMigrationState(state, {departedHostId})`（`isValidRestoreState` 语义校验 + 旧房主座位 `isBot=true` / 名字加 `(托管)`）→ 以 `restoreState` 新建 `OnlineHostSession` 并立即广播 `sync` → 其余访客收到 `sync` 即继续对局（提示「新房主已接管」），3 秒内未收到则回大厅。新 `sync` 的 `state.players` 中旧房主的 `peerId` 保留为托管座位，重新加入的旧房主使用新 `peerId`，因此自然成为观战者。

`state` 即 `GameCore.state` 的 JSON 深拷贝，包含：`phase`、`gameId`（每局随机生成，天梯上报幂等键；旧检查点可缺省）、`settings`、`board`、`players[]`、`currentSeat`、`round`、`turn{phase, itemUsed, extraRoll, extraRollUsed}`、`traps`、`pendingMinigame`、`minigame`、`minigameIndex`、`winnerId`、`lastEventId`。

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
  "ttlSec": 3600,
  "pathPolicy": {
    "gatherBudgetMs": 3000,
    "directProbeMs": 6000,
    "turnProbeMs": 5000,
    "restartProbeMs": 8000,
    "reprobeBaseMs": 30000,
    "reprobeMaxMs": 300000,
    "relayOnlyAfterFailures": 2,
    "minStableOpenMs": 2000,
    "credentialRefreshMarginMs": 600000
  }
}
```
---

## 8. 链原生派对协议（N 玩家、99B `EndBlock`、Party 负载与 ChainBank HTTP）

> 2026-12-25 链原生统一派对 M1–M4 增补；默认页面（无 `?chain` 参数）走本节协议，`?chain=0` 仍使用第 1–7 节旧房主权威协议，`?chain=1` 仍使用旧 Duel 证书（95B 前像）。

### 8.1 玩家数量泛化与 `EndBlock` 长度分流

- 共识/客户端/传输的玩家数量由 `playerCount`（1..8）参数化；矿工恒为 4 席、法定人数 3-of-4。`MinerNode`/`ChainClient`/`consensus-gossip`/`consensus-sync`/`consensus-finality` 不再写死 2 玩家：`roster` 座位 0..`playerCount-1` 的签名与违规记录按玩家数动态处理；`RoomChainSession` 旧 Duel 路径仍默认 2 玩家。
- `EndBlock` 固定 96B 前缀 + `miner_sig_count(1)` + `n × 65B`（`n` 个矿工签名）；签名前像有两种长度：
  - 旧版 Duel：95B，`version1|type1(0x07)|sessionId16|last_epoch4|last_block_hash32|rewards_root32|total_fee8|result1`；编码总长 `96+n×65`，`length % 65 = 31`。
  - 链原生 Party：99B，在 95B 之后追加 `winnerSeat(1)`（0..7 正常胜负 / 255 非正常）+ `reserved(3)`（必须为 0），并约定 `result == 0` 时 `winnerSeat <= 7`，`result ∈ {1,2}` 时 `winnerSeat == 255`；编码总长 `100+n×65`，`length % 65 = 35`。接收方按长度模 65（31 / 35）区分两种版本，不额外引入版本字段；越界或非零 reserved 一律拒绝。
- `EndBlock.rewardsRoot` 绑定 4 矿工逐 epoch 聚合奖励；`EndBlock` 的 ≥3 签名与 `totalFee` 在 `ChainBank.settle` 中与托管账本核对。

### 8.2 `PartyState` 与 `PartyEngine` 负载

- `PartyState` 为纯 JSON 11 字段：`v`（1）、`seatMap`（座位→玩家索引，bot 座位 `-1`）、`logicFrame`、`turnFrames`、`rngS`（精确整数状态，不截断）、`mgQueue`、`mgSim`（小游戏纯状态或 `null`）、`maxEpochs`、`botDelayFrames`（默认 12）、`turnTimeoutFrames`（默认 360）、`core`（`GameCore.state` 的纯 JSON 快照）。状态根 = canonical JSON（精确 IEEE-754 数字规范化、`-0 → 0`、拒绝非有限数）字节的 BLAKE3。
- 输入负载（`src/chain/party-payload.js`）：棋盘操作最多 4 个 op（`PASS=0/ROLL=1/USE_ITEM=2/SHOP_BUY=3/SELF_HOST=4`），`SELF_HOST` 只能操作本人座位；小游戏负载为每帧 5-bit 输入掩码（`LEFT=1/RIGHT=2/UP=4/DOWN=8/ACTION=16`）打包数组；解码失败或规则层 `GameError` 按“跳过候选/空输入”处理，只对字节畸形记 `inputErrors`，不误罚玩家。
- 每逻辑帧 `dt=1/60s`；`PartyEngine` 每 epoch 执行 `k=24` 帧（0.4s 逻辑时间），在 `f=0` 前决策、`f=k-1` 后汇总 `events/mgResults/winnerSeat`；`maxEpochs` 到期或无合法输入时按 `turnTimeoutFrames` 进入 bot/托管；终局 `winnerSeat`：正常胜负为胜者座位 `0..7`，平局 `255`，与 99B `EndBlock.winnerSeat` 一致。
- 浏览器 Chain Worker 消息（`public/js/game/chain-party-session.js` ↔ `public/js/chain-party-worker.js`）：仅传递会话/genesis/矿工槽位、玩家公钥与签名请求/响应（`signFee` / `feeSignResult`：`feeRecord` 由主线程把 `feePlan` 参数与 `feeCreate`/`stakePerPlayer`/`expectedFeeNonces`/`initialStateHex`/`initialStateRootHex` 发给 Worker，Worker 核对 `kind`/`amount`/`nonce`/本座位公钥并重算 `partyStateRoot` 等于 `initialStateRootHex` 后才在 Worker 内签名，仅回传 `feeRecordHex`，拒签回 `error` 不签名）、矿工槽位 seed（`minerSeeds` 仅随 `assignMiners`/`prepareContinue` 由主线程发往本页 Worker：主线程把矿工 seed 按 `endpointKey` 保存在本标签页 `sessionStorage` 以在刷新后恢复原矿工公钥；Worker 启动矿工前强校验本地矿工公钥与 `genesis.miners` 一致，不符则只读同步、不启动矿工、不发 `gsig`）、`cblock`/`csyncReq`/`csyncRes`/`cfrag`、已确认区块与状态根、UI 统计；玩家链私钥 seed 仅从主线程发往本页 Worker（临时派生缓冲用后清零，门面不缓存 seed/私钥对象），Worker 不回传私钥或密钥材料。

### 8.3 ChainBank HTTP 路由（`/api/chain/bank/*`）

| 路由 | 方法与鉴权 | 语义 |
| --- | --- | --- |
| `/account`、`/my-account`、`/active-session` | GET（`/account?playerId=` 与 `/active-session?roomId=` 为按 IP 限流的公开只读；`/my-account` 需 Bearer） | 查询账户绑定与余额（`bound`/`chainPubkey`/`balance`，不含累计与水龙头状态）、当前房间 pending/active 链会话摘要 |
| `/register-key` | POST（双因子：`playerId + playerSecret` 身份认证 + 必须携带有效房间 Bearer token 且 `peer.playerId === playerId`） | 首次绑定 `playerId ↔ chainPubkey` 并发放欢迎金；换钥受托管锁与 `rebindCooldownMs` 冷却期约束 |
| `/faucet` | POST（Bearer） | 领取每日水龙头（`chainBank.faucetDaily`，每玩家每 UTC 日一次，重复领取返回 `duplicate:true, amount:"0"`；需先绑钥） |
| `/session/request` | POST（Bearer，仅房主） | 创建 pending 链会话：校验 profile 白名单（`online` / `online-far`）、房主+全部在线非观战真人的座位表（至少 1 真人、总座位 2..8、bot 在后）与全员已绑钥，生成 seeds/roster/初始 `PartyState`；返回会话参数、矿工槽位与逐座位 `feePlan`（此时尚未扣款，激活时一次性扣款） |
| `/session/:sid` | GET（按 IP 限流的公开只读） | 查询会话（state、events、`minerSlots`、genesis 字段、超时）；`roomId` 用于跨房访问校验 |
| `/session/:sid/blocks` | GET（按 IP 限流公开只读，`?fromEpoch=`） | 查询已验证区块与状态根，供客户端同步/追平 |
| `/session/:sid/miner-key`、`submit-fee`、`activate` | POST（Bearer，且会话须属于调用者所在房间） | 提交各矿工公钥槽位（会话创建者/槽位归属 peer）、各座位 `feeRecordHex`（只能提交自己座位 `pid`）并尝试激活；4 个矿工公钥与全部真人手续费记录齐备时一次性扣款并转 active，余额不足返回 `ready:false, reason:"INSUFFICIENT_BALANCE"` |
| `/session/:sid/settle` | POST（Bearer，会话须属于调用者房间，body 上限 `maxSettleBodyBytes`） | 提交 `endBlock`（99B `EndBlock` hex）+ `rewards`（`minerId/epochs/amount` 列表）+ `blocks`（`header/payloads/commits` 逐 epoch 列表）；服务端验签 ≥3、逐块重放 `PartyEngine` 校验状态根/`lastBlockHash`/终局/`winnerSeat`、核对 `rewardsRoot` 与托管守恒后原子派奖与天梯记录（幂等，重复返回 `duplicate:true`） |
| `/session/:sid/sync-blocks` | POST（Bearer，会话须属于调用者房间，body 上限 `maxSyncBodyBytes`） | 分块上传/同步区块历史（`blocks[]`），供 `settle` 重放校验与续链前缀校验 |
| `/session/:sid/continue-prepare`、`continue` | POST（Bearer，会话须属于调用者房间） | quorum 不足时验证连续前缀并以单条复合 WAL 事件结转玩家本金与矿工预算到新链会话（`continuationGen+1`、新 `endpointKey` 后缀 `:r<gen>`、同 `rootMatchId` 家族） |
| `/session/:sid/cancel` | POST（Bearer，会话须属于调用者房间） | 手动取消仅允许 `pending` 会话（此时尚未扣款；`active` 会话返回 `409 ACTIVE_CANCEL_DISABLED`，不可手动取消）；`active` 过期由 TTL 清扫按 `expireSessions` 退还全部真人质押、房主 `feeCreate` 与未消耗奖励预算 |

- `settings` 白名单规则：`boardId ∈ BOARD_IDS`、`trophiesToWin` 整数 `1..10`、`minigameEveryRounds` 整数 `0..5`；**已传入的白名单键值非法返回 `400 BAD_SETTINGS`（绝不静默丢成默认值）**，未传的键使用引擎默认，未知键忽略。`KEY_REBIND_BLOCKED` 返回 `409`（非 400）。
- 会话查询与结算广播细节：`GET /session/:id` 除 `session`/`plan` 外，在已结算会话上附带 `settlement`（含 `credits` 矿工奖励、`poolPayouts`、`platformFee`、`endBlockHash`），`session.settledAtMs` 记录结算时间（WAL 持久化）；`settled` 房间轻广播携带 `{ subtype, sessionIdHex, status, result, winnerSeat, poolPayouts, ladderRecorded, ladderSkipped }`（冻结 `result=1` 时矿工奖励实际入账为 0、预算留 `escrowRemaining` 待仲裁）。
- 浏览器结算与准备 UX：准备阶段门面每 2s 轮询 `GET /session/:id` 更新 `chainStatus` 的 `feeSignedCount/feeRequiredCount`（`x/R` 签名）与 `minerKeyCount`（`y/4` 矿工就绪）；真人提交 fee 前用 `GET /account` 预检自身余额，不足时自动 `POST /faucet` 领一次日补给，仍不足则提示原因并通过 `abort` 事件安全返回大厅（房主同时 best-effort 取消服务端 pending 会话避免锁房）；提交 fee 返回 `reason`（如 `INSUFFICIENT_BALANCE`）时写入 `chainStatus.prepareReason` 并 toast。`act` 线上要求目标座位属于 `controlledIds()` 且非 bot；观战页（`myPids` 为空）也可提交 Worker 发来的 `/settle`（服务端幂等）。`party.js` 渲染故障域 tooltip（HUD `title`）、准备/停滞/续链横幅、`anomaly` 红色横幅与 ChainBank 结算明细卡片（每位真人得回/赢得积分、矿工奖励、平台费、天梯计分或 `ladderSkipped` 原因、`my-account` 积分余额变化）。服务端 `_sweep` 对已 `settled`（按 `settledAtMs`）/`cancelled`/`continued` 超过 10 分钟的会话清理内存 `verifiedPrefixes`。
- 写接口（POST）需 `Authorization: Bearer <token>` 且会话路径必须在调用者所在房间（`SESSION_ROOM_MISMATCH` 防越权）；`/account`、`/active-session`、`/session/:sid`、`/session/:sid/blocks` 为按 IP 限流公开只读；`rateLimit.chainBank`（默认 120 突发 / 2 次每秒）限制绑钥、水龙头、`session/request`、`settle`，其余写路由按 IP/peer 限流；`settle`/`sync-blocks` 分别受 `maxSettleBodyBytes`/`maxSyncBodyBytes` 上限约束（超限 `413 BODY_TOO_LARGE`）。
- 账本 WAL 事件（`LedgerService`）覆盖：账户开户/欢迎金、水龙头、绑钥/换钥、Party 会话请求/激活/区块/结算/取消/继续（`session_continue` 单事件原子结转）、冻结与人工仲裁；重启时由 WAL 重放恢复 `ChainBank` 的 `room → pending/active session` 索引（含未过期 `pending` 会话，并扫描 `ledger.sessions` 兜底防同房双 `pending` 会话重复扣款），`treasuryKeyFile` 必须与 WAL 的 `bankFunderPubkey` 一致否则拒绝启动。
