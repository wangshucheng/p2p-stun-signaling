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
| 房主离开 | 群龙无首 / 状态分叉 | 服务端选举新主（最早加入者）并广播 `host-changed`；对局中换主不迁移权威状态，客户端回大厅由新房主重开（防止伪造状态） |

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

## 3. 已知取舍

- 令牌无服务端吊销列表：踢人通过移除 peer 使旧令牌立即失效（`PEER_GONE`），离开同理。
- 房间密码哈希使用固定盐（房间级）：因密码只保护房间信令、且加入受速率限制，风险可接受；如需更强可在 `rooms.js` 中为每个房间生成随机盐。
- `config.js` 是公开静态文件：不要在其中放置任何密钥（只放 `apiBase`/`siteName`）。