# 安全设计与上线检查清单

## 1. 威胁模型（单实例信令服务）

| 资产 | 威胁 | 控制措施 |
| --- | --- | --- |
| 房间信令与对局消息 | 未授权窃听/伪造/注入 | 加入房间才签发 HMAC 令牌；所有 poll/signal/ice/leave 需 Bearer；令牌绑定 `peerId + room + playerId`，与在线 peer 实时比对；`to === from` 拒绝；消息字段长度/类型校验；聊天与 name 过滤控制字符和 `<>` |
| 房间访问 | 密码房被暴力尝试 | 每房随机 16 字节盐 + SHA-256 存储，仅比对哈希且用 `timingSafeEqual` 常量时间比较；公开房间列表不返回密码哈希/盐、令牌、封禁表；join 桶限流（每 IP 1 次/秒、突发 60） |
| 服务可用性 | 刷房间、刷信令、大包、慢连接 | 未鉴权路由与非法令牌按 IP 限流（`ip` 桶），已鉴权的 poll/signal/ice/checkpoint/leave/kick/patch 按 `peer:<peerId>` 独立计桶（同 NAT 多成员互不拖累）；分路由桶（roomCreate/join/poll/signal/ice/checkpoint）；`maxBodyBytes` 64KB；信令 `data` 按类型限 UTF-8 字节（`maxSignalBytes` 16KB / `relay` `maxRelayBytes` 32KB）；房主检查点 ≤ `maxCheckpointBytes` 48KB（仅房主可读写、仅内存、离开即清）；`maxRooms` 500；`maxHistory` 500 且 `maxHistoryBytes` 2MB 字节预算；`maxSpectatorsPerRoom` 4；`maxWaitMs` 8000；peer 45s 无轮询被清理；房间 15 分钟空闲回收；STUN per-IP 限流；全员中继时广播合并为单条请求（请求数与人数解耦，扇出在服务端内存完成） |
| 令牌泄露 | 重放、长期有效 | 默认 TTL 12h；`P2P_SECRET` 外置可轮换（轮换后旧令牌全部失效）；`timingSafeEqual` 防时序侧信道 |
| Web 前端 | XSS / 点击劫持 / 混合内容 | 全部 DOM 由 `ui/dom.js` 的 `h()`（`textContent`/`createElement`）构建，`npm run lint` 静态禁止浏览器代码出现 `innerHTML`/`outerHTML`/`document.write`/`eval`/`new Function`；CSP `default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'`；`X-Frame-Options: DENY`；`X-Content-Type-Options: nosniff`；`Referrer-Policy: no-referrer`；`Permissions-Policy` 关闭摄像头/麦克风/定位 |
| 跨站调用 | 恶意站点盗用 API | CORS 默认**不允许**任何跨域（无 `Access-Control-Allow-Origin`），仅 `config/default.json` 的 `cors.allowedOrigins` 白名单（默认只含本项目静态站来源 `https://wangshucheng.github.io` 与 `https://7yhxzikn4xk53.space.mcode.cn`，可用 `P2P_CORS_ORIGINS` 整体替换）精确匹配，命中时回显该来源并允许 `Access-Control-Allow-Credentials: true`（供签名身份 cookie 跨域携带）、`Vary: Origin`；非白名单前缀 `OPTIONS` 返回 403 |
| 静态资源 | 路径穿越、目录列举 | 仅允许 `/`、`/index.html`、`/styles.css`、`/config.js`、`/js/*`、`/shared/*`；解析后 `path.resolve` 校验必须落在 `publicDir` 或 `sharedDir` 内；拒绝 `..` 与 `\0`；目录不列举；`/favicon.ico` 204 |
| TURN 滥用 | 公开 TURN 被白嫖中继流量 | 仅 `/api/ice`（需鉴权）下发**临时凭证**：coturn `use-auth-secret`，`username=<expiry>:<playerId>`、`credential=base64(HMAC-SHA1(secret, username))`，有效期 `ttlSec`；或静态凭证（不推荐，仅内网/测试） |
| 踢人滥用 | 被踢者换房间继续骚扰 | 踢出后按**目标成员**的封禁键集合封禁 `limits.banMs`（默认 10 分钟）：`pid:<playerId>` + `cid:<签名 cookie 身份>`（首次建/加房下发的 `HttpOnly` `p2p_cid`，同源 `SameSite=Lax`、跨域白名单 `SameSite=None; Secure`，HMAC 防伪，30 天）；默认 `limits.banByIp='auto'`——被踢者 IP 未被其他当前在房成员共享时额外写入 `ip:<目标 IP>`，因此独自来自某 IP 的骚扰者清 cookie + 换 `playerId` 后重进仍 `403 BANNED`，而同 NAT 房间内踢人不会误伤仍在房的成员；`banByIp=true` 始终叠加 IP，`false` 只按 `pid`/`cid`。绝不使用踢人者自己的 IP；仅房主可踢，不可踢自己 |
| 房主离开/刷新 | 群龙无首 / 状态分叉 / 伪造恢复快照 | 房主离开/超时：服务端优先从有座位的玩家、其次观战者中选举新主并广播 `host-changed`，同时清除旧房主的检查点；新房主用自己持有的最新快照经 `buildHostMigrationState` 校验并把旧房主座位转为机器人（`(托管)`），以 `restoreState` 重建 `OnlineHostSession` 后广播 `sync` 继续对局、并把迁移状态上传为新检查点；其余访客等待新 `sync`（3 秒无接管才回大厅）。房主刷新：45s 宽限内凭原 HMAC 令牌 `/api/session` 恢复 host 身份，先取回**服务器检查点**（仅本段房主会话可写入，见下行），同时向在线访客广播 `hostResume{nonce}` 收集 `resumeState` 作为补充；超过 45s 未返回则按离开处理并走迁移流程。恢复失败不会推进状态 |
| 会话恢复 | 令牌被其他页面/脚本读取或离线后长期有效 | 恢复令牌仅存 `sessionStorage`（仅当前标签页、关闭即清），不写 `localStorage`；`GET /api/session` 每次重新做 HMAC 校验 + peer 在线比对 + `playerId` 绑定并刷新 `lastSeen`；显式离开/被踢前端立即清除令牌且服务端移除 peer 使旧令牌 `PEER_GONE`；访客与房主刷新期间 `pagehide` 不发 `beaconLeave`，但服务器 `peerStaleMs`（默认 45s）兜底清理关闭标签的成员 |
| 房主刷新恢复快照 | 访客伪造/篡改 `resumeState` 注入非法状态 | **权威锚点**：房主客户端每次状态变化（800ms 节流，`pagehide` keepalive 冲刷）`PUT /api/rooms/:id/checkpoint`，服务端校验 Bearer 后仅允许 `room.hostPeerId === peer.peerId` 写入（其他成员 `403 NOT_HOST`）、字节 ≤ 48KB、只存内存、房主离开即清；`GET` 同样仅限房主。`chooseRestoreState` 默认采用检查点——单个访客哪怕伪造极大 `lastEventId` 也无法覆盖。只有**至少 2 名不同访客**提交的规范化 JSON 完全一致（`pickRestoreSnapshot` 的 `count >= 2`）且 `lastEventId` 严格大于检查点时才采用访客共识；`resumeState` 只接受当前房间成员且匹配本轮 `nonce` 的应答，每个 `from` 只计一票。所有候选仍经 `isValidRestoreState` **结构 + 语义**校验：phase 枚举、`settings.board` 与 `buildBoard(boardId)` 逐格一致、2–8 名唯一 id 玩家、座位连续、`pos`/`coins`/`trophies`/`laps`/`skipTurns`/`bonusMove` 限量整数、`items` 合法且不超手牌上限、`turn.phase` 合法且对局中不得为 `idle/resolving`、`minigame` 与 `turn.phase==='minigame'` 互为充要且 id 在 `MINIGAME_IDS`、`traps` 键在棋盘范围内且 owner 合法、`pendingMinigame.by`/`winnerId` 为座位玩家。残余边界：检查点缺失且恰好只有 1 名访客应答时回退到单应答信任（休闲 P2P 互信范围，不适用于强防作弊竞技） |

明确不在范围内：信令服务器不解析 WebRTC 媒体（本项目不使用音视频轨道，仅 DataChannel）；对局数据在 DataChannel 直连路径下端到端不经服务器，服务器无法审计其内容；中继回退路径下业务消息会进入服务器内存态房间历史（不落盘、重启清空）。

## 2. 生产部署检查清单

- [ ] 设置高强度 `P2P_SECRET`（≥ 32 随机字节，`openssl rand -hex 32`），不要使用仓库默认值或空串。
- [ ] 通过 HTTPS 反向代理（nginx/Caddy）对外，信令长轮询的 `proxy_read_timeout` ≥ 30s 且关闭响应缓冲；WebRTC 的 DataChannel 本身已由 DTLS 加密。
- [ ] 配置 `P2P_TRUST_PROXY=1` 并确保代理**追加**写入 `X-Forwarded-For`（如 nginx `$proxy_add_x_forwarded_for`），否则限流按代理 IP 聚合或被伪造头绕过。服务端只信任 `X-Forwarded-For` 从右数第 `P2P_TRUST_PROXY_HOPS`（默认 1）项，即代理自己写入的那一项；多级代理/CDN 链路按实际跳数调大，不要设为 0 以下或超过真实代理层数。
- [ ] 前端与 API 不同源时：设置 `P2P_CORS_ORIGINS=https://game.example.com`、`P2P_CSP_CONNECT_SRC=https://api.example.com wss://api.example.com`，并用 `npm run build:site -- --api https://api.example.com` 产物部署静态站（仍须 HTTPS）。命中白名单的跨域请求会获得 `Access-Control-Allow-Origin: <origin>` + `Access-Control-Allow-Credentials: true`，`p2p_cid` 以 `SameSite=None; Secure` 下发，前端 `fetch` 使用 `credentials:'include'`；若浏览器开启第三方 cookie 拦截，cookie 会被丢弃，封禁退化为仅 `playerId`（及 `banByIp` 的 IP 键）。
- [ ] 部署 coturn 并配置 `P2P_TURN_URLS`、`P2P_TURN_SECRET`（与 coturn `static-auth-secret` 一致）、`P2P_TURN_TTL_SEC`（建议 3600）；防火墙放行 3478/udp+tcp 与 `min-port..max-port` 中继端口段。
- [ ] 验证：`curl -s https://api.example.com/api/health` 返回 200 且含 `rooms/peers/players/spectators/activePolls/historyMessages/historyBytes/checkpoints/rateLimited/uptimeSec`；登录后访问 `/api/ice` 返回 `hasTurn: true` 且 `username` 形如 `过期时间戳:playerId`。
- [ ] 按容量评估 `limits.maxRooms`、`rateLimit.*`、`limits.maxSignalBytes/maxRelayBytes/maxHistoryBytes/maxCheckpointBytes`；已鉴权的 poll/signal/ice/checkpoint 按每个 peer 独立计桶，同一 NAT 出口的多个成员不再共享配额（只有未鉴权路由与非法令牌按 IP 计桶）。默认 `poll` 桶（容量 600、16 次/秒补充）为纯中继 10Hz `mgsync` 单条广播 + 每访客约 10 次 poll/s 留了余量，下调前先算峰值。
- [ ] 封禁策略：默认 `P2P_BAN_BY_IP=auto`——仅当被踢者 IP 未被其他当前在房成员共享时才记录 IP 封禁（独立 IP 骚扰者换 `playerId`/清 cookie 后仍会被 `BANNED`，同 NAT 组内踢人不误伤）；`P2P_BAN_BY_IP=1` 始终叠加 IP（同出口其他玩家 10 分钟内无法加入）；`P2P_BAN_BY_IP=0` 仅按 `playerId` + cookie（可被清 cookie 绕过）。
- [ ] 独立 STUN：`P2P_STUN_FAMILY=4`（或双实例 4/6），确认云安全组放行 UDP 3478；`npm run stun:self-test` 在本机验证。
- [ ] 关闭不必要日志级别（`P2P_LOG_LEVEL=info`），需要采集时用 `P2P_LOG_JSON=1` 输出 JSON 行日志。
- [ ] 进程守护（systemd / Docker restart: unless-stopped）+ 健康检查 `/api/health`。
- [ ] 房间为内存态：接受重启后房间清空（客户端提示重新加入）；不要对同一房间跨实例负载均衡，除非启用源 IP 粘性。
- [ ] 移动端触控与音效均为纯前端能力：无新增网络面；`#btn-sound` 只读写本站 `localStorage`（键 `pummel-p2p.muted`），上线前确认 CSP 仍不含 `unsafe-inline`（当前所有脚本均为同源 ES 模块，音效由 WebAudio API 运行时合成，无外部音频域名）。
- [ ] 观战与回放：观战是服务端一等角色（`role: "spectator"`，独立观战位上限 `limits.maxSpectatorsPerRoom`，不占玩家座位；观战端前端只读，不发 `intent`/`mgInput`；房主选举仅在无座位玩家时才轮到观战者）。回放数据只在客户端内存与本地 JSON 导出（`pummel-p2p.replay` v1，Blob 下载），没有服务端存储/分享/上传接口；首页「导入回放」只在浏览器内解析导出格式（≤2MB、≤600 帧、`format`/`version` 精确匹配、逐帧通过与房主恢复相同的 `isValidRestoreState` 结构 + 语义校验，渲染复用只读会话桩，不接受任意 HTML/脚本内容），非法文件仅提示失败且不改变页面。`?relay=1` 只是客户端让 `PartyMesh` 跳过 DataChannel、继续调用既有鉴权 + 限流的 `/api/signal` `relay` 通道（全员中继时合并为单条广播），不增加服务端新路由；发布前可用 `npm run e2e:multi` 验证 3 浏览器 + 纯中继路径。

## 3. 已知取舍

- 令牌无服务端吊销列表：踢人通过移除 peer 使旧令牌立即失效（`PEER_GONE`），离开同理。
- 房间密码使用每房随机 16 字节盐（`crypto.randomBytes`）+ SHA-256 + `timingSafeEqual`；内存态房间重启后盐与哈希一并丢失（房间本就清空）。
- `config.js` 是公开静态文件：不要在其中放置任何密钥（只放 `apiBase`/`siteName`）。
- 访客与房主恢复令牌存于 `sessionStorage`，可被同源 XSS 读取（与内存令牌同等暴露面）；当前通过全量 DOM 安全构建（`h()` + `npm run lint` 禁危险 sink）+ 严格 CSP 控制该风险。生产环境必须全站 HTTPS，防止令牌在刷新后的 `/api/session` 请求中被中间人截获。
- 房主刷新恢复默认以服务器检查点为权威锚点（上一段房主会话自己上传，仅房主可读写，房主离开即清），单个访客伪造快照无法覆盖；访客快照只有在 ≥2 名不同成员提交相同内容且 `lastEventId` 严格更新时才可替代，且全部经 `isValidRestoreState` 校验。残余边界：检查点缺失（如刚崩溃且未冲刷）且恰好只有 1 名访客应答时，回退到单应答信任模型（休闲 P2P 互信范围，不适用于强防作弊竞技）。检查点仅存内存，房间空闲回收/服务重启后自然消失。
- 踢人封禁默认 `limits.banByIp='auto'`：目标 IP 未被其他在房成员共享时写入 IP 封禁——独立 IP 的骚扰者清 cookie + 换 `playerId` 仍会被挡；同 NAT 组内踢人不误伤在场成员，但若同一 NAT 的其他新玩家在该 10 分钟窗口内加入仍可能被拒。设为 `true` 始终按 IP（同 NAT 必误伤），设为 `false` 只按 `pid`/`cid`（清 cookie 换 `playerId` 即绕过）；跨域且被浏览器第三方 cookie 策略拦截时 `p2p_cid` 不可用，退化为仅 `playerId`（及 IP 键）。
- 纯中继（DataChannel 全部不可用）时，8 人房 10Hz `mgsync` 由房主 1 条广播 relay + 每访客约 10 次/s 的 poll 组成；已鉴权路由按 peer 独立计桶，同 NAT 多成员不会互相挤占（默认 `poll` 600/16 每秒、`signal` 900/20 每秒可支撑），但未鉴权路由与非法令牌仍按 IP 限流。若部署方调低桶容量/补充速率或房间人数/频率调高，需同步评估，客户端遇 429 会按 `Retry-After` 退避重试。
- 回放导出/导入仅包含棋盘状态帧（`state` 深拷贝 + 事件文案），不含小游戏过程画面；导入仅接受本应用导出的 `pummel-p2p.replay` v1 JSON（≤2MB、≤600 帧、逐帧语义校验），不支持其他格式，也不上传/云端分享。