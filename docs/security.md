# 安全设计与上线检查清单

## 1. 威胁模型（单实例信令服务）

| 资产 | 威胁 | 控制措施 |
| --- | --- | --- |
| 房间信令与对局消息 | 未授权窃听/伪造/注入 | 加入房间才签发 HMAC 令牌；所有 poll/signal/ice/leave 需 Bearer；令牌绑定 `peerId + room + playerId`，与在线 peer 实时比对；`to === from` 拒绝；消息字段长度/类型校验；聊天与 name 过滤控制字符和 `<>` |
| 房间访问 | 密码房被暴力尝试 | 密码加盐 SHA-256 存储，仅比对哈希；公开房间列表不返回密码哈希、令牌、封禁表；join 桶限流（每 IP 1 次/秒、突发 60） |
| 服务可用性 | 刷房间、刷信令、大包、慢连接 | 全局 IP 桶 + 分路由桶（roomCreate/join/poll/signal/ice）；`maxBodyBytes` 64KB；`maxRooms` 500；`maxHistory` 500；`maxWaitMs` 8000；peer 45s 无轮询被清理；房间 15 分钟空闲回收；STUN per-IP 限流 |
| 令牌泄露 | 重放、长期有效 | 默认 TTL 12h；`P2P_SECRET` 外置可轮换（轮换后旧令牌全部失效）；`timingSafeEqual` 防时序侧信道 |
| Web 前端 | XSS / 点击劫持 / 混合内容 | 全部 DOM 由 `textContent`/`createElement` 构建（无 `innerHTML` 拼接用户输入）；CSP `default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'`；`X-Frame-Options: DENY`；`X-Content-Type-Options: nosniff`；`Referrer-Policy: no-referrer`；`Permissions-Policy` 关闭摄像头/麦克风/定位 |
| 跨站调用 | 恶意站点盗用 API | CORS 默认**不允许**任何跨域（无 `Access-Control-Allow-Origin`）；白名单 `cors.allowedOrigins` 精确匹配；非白名单前缀 `OPTIONS` 返回 403 |
| 静态资源 | 路径穿越、目录列举 | 仅允许 `/`、`/index.html`、`/styles.css`、`/config.js`、`/js/*`、`/shared/*`；解析后 `path.resolve` 校验必须落在 `publicDir` 或 `sharedDir` 内；拒绝 `..` 与 `\0`；目录不列举；`/favicon.ico` 204 |
| TURN 滥用 | 公开 TURN 被白嫖中继流量 | 仅 `/api/ice`（需鉴权）下发**临时凭证**：coturn `use-auth-secret`，`username=<expiry>:<playerId>`、`credential=base64(HMAC-SHA1(secret, username))`，有效期 `ttlSec`；或静态凭证（不推荐，仅内网/测试） |
| 踢人滥用 | 被踢者换房间继续骚扰 | 踢出后按 `playerId` 封禁 `limits.banMs`（默认 10 分钟），重新加入返回 `403 BANNED`；仅房主可踢，不可踢自己 |
| 房主离开/刷新 | 群龙无首 / 状态分叉 / 伪造恢复快照 | 房主主动离开：服务端选举新主（最早加入者）并广播 `host-changed`，对局不迁移权威状态、客户端回大厅由新房主重开。房主刷新：45s 宽限内凭原 HMAC 令牌 `/api/session` 恢复 host 身份，向在线访客广播 `hostResume{nonce}` 收集 `resumeState`，按 `lastEventId` 取最新且通过 `isValidRestoreState`（players 唯一且含房主、board/turn/minigame 引用、数值有限）的快照重建权威会话；只接受本房间成员（`lobby.peers`）的应答；超过 45s 未返回则按离开处理。恢复失败不会推进状态 |
| 会话恢复 | 令牌被其他页面/脚本读取或离线后长期有效 | 恢复令牌仅存 `sessionStorage`（仅当前标签页、关闭即清），不写 `localStorage`；`GET /api/session` 每次重新做 HMAC 校验 + peer 在线比对 + `playerId` 绑定并刷新 `lastSeen`；显式离开/被踢前端立即清除令牌且服务端移除 peer 使旧令牌 `PEER_GONE`；访客与房主刷新期间 `pagehide` 不发 `beaconLeave`，但服务器 `peerStaleMs`（默认 45s）兜底清理关闭标签的成员 |
| 房主刷新恢复快照 | 访客伪造/篡改 `resumeState` 注入非法状态 | `resumeState` 只接受当前房间 peer 的应答且必须匹配本轮 `nonce`；`isValidRestoreState` 校验 phase、2–8 名唯一 id 玩家且包含房主、board/tiles、turn、minigame id 在注册表内且 index 为整数、数值有限；不合法快照直接丢弃；无法完全防住“恶意客户端提交自洽但作弊的状态”——这与 P2P 休闲对战“玩家互信”模型一致（房主权威只防普通访客作弊，不防恢复源本身作弊） |

明确不在范围内：信令服务器不解析 WebRTC 媒体（本项目不使用音视频轨道，仅 DataChannel）；对局数据在 DataChannel 直连路径下端到端不经服务器，服务器无法审计其内容；中继回退路径下业务消息会进入服务器内存态房间历史（不落盘、重启清空）。

## 2. 生产部署检查清单

- [ ] 设置高强度 `P2P_SECRET`（≥ 32 随机字节，`openssl rand -hex 32`），不要使用仓库默认值或空串。
- [ ] 通过 HTTPS 反向代理（nginx/Caddy）对外，信令长轮询的 `proxy_read_timeout` ≥ 30s 且关闭响应缓冲；WebRTC 的 DataChannel 本身已由 DTLS 加密。
- [ ] 配置 `P2P_TRUST_PROXY=1` 并确保代理覆盖写入 `X-Forwarded-For`，否则限流按代理 IP 聚合或被伪造头绕过。
- [ ] 前端与 API 不同源时：设置 `P2P_CORS_ORIGINS=https://game.example.com`、`P2P_CSP_CONNECT_SRC=https://api.example.com wss://api.example.com`，并用 `npm run build:site -- --api https://api.example.com` 产物部署静态站。
- [ ] 部署 coturn 并配置 `P2P_TURN_URLS`、`P2P_TURN_SECRET`（与 coturn `static-auth-secret` 一致）、`P2P_TURN_TTL_SEC`（建议 3600）；防火墙放行 3478/udp+tcp 与 `min-port..max-port` 中继端口段。
- [ ] 验证：`curl https://api.example.com/api/health` 返回 200；登录后访问 `/api/ice` 返回 `hasTurn: true` 且 `username` 形如 `过期时间戳:playerId`。
- [ ] 按容量评估 `limits.maxRooms`、`rateLimit.*`；多人同 NAT 场景（同一 IP 多个玩家）可适当调高 `poll/signal` 桶或把 `ip` 桶容量按户数放大。
- [ ] 独立 STUN：`P2P_STUN_FAMILY=4`（或双实例 4/6），确认云安全组放行 UDP 3478；`npm run stun:self-test` 在本机验证。
- [ ] 关闭不必要日志级别（`P2P_LOG_LEVEL=info`），需要采集时用 `P2P_LOG_JSON=1` 输出 JSON 行日志。
- [ ] 进程守护（systemd / Docker restart: unless-stopped）+ 健康检查 `/api/health`。
- [ ] 房间为内存态：接受重启后房间清空（客户端提示重新加入）；不要对同一房间跨实例负载均衡，除非启用源 IP 粘性。
- [ ] 移动端触控与音效均为纯前端能力：无新增网络面；`#btn-sound` 只读写本站 `localStorage`（键 `pummel-p2p.muted`），上线前确认 CSP 仍不含 `unsafe-inline`（当前所有脚本均为同源 ES 模块，音效由 WebAudio API 运行时合成，无外部音频域名）。
- [ ] 观战与回放：观战端是只读角色（不发 `intent`/`mgInput`，不占座位），不改变房主权威逻辑；回放数据仅保存在客户端内存中，无导出/分享接口，不新增服务端存储或攻击面。`?relay=1` 只是客户端让 `PartyMesh` 跳过 DataChannel、继续调用既有鉴权 + 限流的 `/api/signal` `relay` 通道，不增加服务端新路由；发布前可用 `npm run e2e:multi` 验证 3 浏览器 + 纯中继路径。

## 3. 已知取舍

- 令牌无服务端吊销列表：踢人通过移除 peer 使旧令牌立即失效（`PEER_GONE`），离开同理。
- 房间密码哈希使用固定盐（房间级）：因密码只保护房间信令、且加入受速率限制，风险可接受；如需更强可在 `rooms.js` 中为每个房间生成随机盐。
- `config.js` 是公开静态文件：不要在其中放置任何密钥（只放 `apiBase`/`siteName`）。
- 访客与房主恢复令牌存于 `sessionStorage`，可被同源 XSS 读取（与内存令牌同等暴露面）；当前通过全量 DOM 安全构建 + 严格 CSP 控制该风险。生产环境必须全站 HTTPS，防止令牌在刷新后的 `/api/session` 请求中被中间人截获。
- 房主刷新恢复依赖访客持有的快照，房主会信任 `lastEventId` 最高且结构合法的应答；这是为“休闲派对游戏不丢局”做的可用性取舍，不适用于需要强防作弊的竞技场景。