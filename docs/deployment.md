# 部署指南

服务器要求：Node.js ≥ 20（零 npm 依赖，克隆代码即可运行）。生产拓扑推荐：`nginx(HTTPS)` → `node server.js`（信令 + 静态前端），外加 `coturn` 提供 TURN 中继。

## 1. 配置方式

优先级从低到高：

1. `config/default.json`（仓库内默认值，见文件注释/字段自解释）
2. `config/local.json`（本地/服务器私有覆盖，已 `.gitignore`）
3. `P2P_CONFIG=/path/to/prod.json` 指向的整份/部分 JSON
4. `P2P_*` 环境变量

`config/local.json` 示例：

```json
{
  "server": { "secret": "replace-with-openssl-rand-hex-32" },
  "ice": {
    "turn": {
      "urls": ["turn:turn.example.com:3478?transport=udp", "turn:turn.example.com:3478?transport=tcp"],
      "secret": "same-as-coturn-static-auth-secret",
      "ttlSec": 3600
    }
  }
}
```

环境变量一览：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `P2P_HOST` | `0.0.0.0` | 监听地址（本机反代后可设 `127.0.0.1`） |
| `P2P_PORT` | `8000` | 端口 |
| `P2P_SECRET` | 空（生成临时密钥并告警） | 令牌签名密钥，≥ 8 字符；生产必填 |
| `P2P_TOKEN_TTL_SEC` | `43200` | 令牌有效期（60–31536000） |
| `P2P_TRUST_PROXY` | `false` | 在反向代理后设为 `1`/`true` |
| `P2P_TRUST_PROXY_HOPS` | `1` | 信任 `X-Forwarded-For` 从右数第 N 项（1–10）为真实客户端 IP；对应实际代理层数，需与代理“追加写 XFF”的配置匹配 |
| `P2P_CORS_ORIGINS` | `https://wangshucheng.github.io, https://7yhxzikn4xk53.space.mcode.cn`（`config/default.json`） | 跨域前端来源，逗号分隔；设置后与配置里的列表**取并集**（追加、去重、保持顺序），不会移除默认来源；回环开发来源 `http://localhost:*` / `http://127.0.0.1:*` / `http://[::1]:*` 默认由 `server.cors.allowLocalhost` 放行（`false` 可关闭） |
| `P2P_API_BASE` | 空（同源） | 前端要调用的 API 源（绝对 http/https URL），设置后服务端动态生成 `/config.js` 的 `apiBase` 并自动将该源加入 CSP `connect-src`；用于本地前端连接线上后端同玩 |
| `P2P_CSP_CONNECT_SRC` | 空 | 追加 CSP connect-src，逗号分隔 |
| `P2P_STUN_URLS` | 内置 3 个公共 STUN | 逗号分隔 |
| `P2P_TURN_URLS` | 空 | 逗号分隔，如 `turn:turn.example.com:3478?transport=udp` |
| `P2P_TURN_SECRET` | 空 | coturn `static-auth-secret`，设置后签发**临时凭证** |
| `P2P_TURN_USERNAME` / `P2P_TURN_CREDENTIAL` | 空 | 未设置 `P2P_TURN_SECRET` 时的静态凭证 |
| `P2P_TURN_TTL_SEC` | `3600` | 临时凭证 TTL（60–86400） |
| `P2P_ICE_PATH_POLICY` | 见 `config/default.json` | JSON 对象，覆盖 `ice.pathPolicy`（候选/探测超时/中继升级/慢重试阈值），经 `GET /api/ice` 下发 |
| `P2P_PATH_METRICS` | `false` | `1`/`true` 开启聚合 NAT 路径指标 `POST /api/metrics/path`（默认关闭，返回 `503 PATH_METRICS_DISABLED`；需鉴权 + 每 peer 限流 `pathMetrics` 桶，仅存固定枚举计数） |
| `P2P_RATE_LIMIT` | `true` | `0`/`false` 关闭（仅测试）：同时关闭全部令牌桶（含 `static`/重接口主体桶）与房间配额（`maxRoomsPerIp`/`anonymousRoomQuota`） |
| `P2P_MAX_PEERS` | `8` | 房间人数上限（2–8） |
| `P2P_MAX_ROOMS` | `500` | 房间总数上限 |

> 仅配置文件可调（`config/default.json` 默认值，可用 `config/local.json`/`P2P_CONFIG` 覆盖，无独立环境变量）：
> - `limits.maxRoomsPerIp`（默认 `2`，同出口同时持房上限，超出 `429 ROOM_QUOTA`）、`limits.anonymousRoomQuota`（默认 `350`，匿名主机可占房池上限，超出 `503 ROOM_LIMIT`；注册主机始终可用剩余席位）。
> - `rateLimit.static`（默认 `{"capacity":600,"refillPerSec":50}`，静态文件独立桶）、`rateLimit.chainBank` 等重接口按 `heavyKey` 计桶：已注册身份走 `id:<playerId>`，匿名/legacy 走 `ip:<IP>`（IPv6 聚合 `/64`）。
> - `server.maxConnections`（默认 `4096`，`0` 不限）、`server.maxConnectionsPerIp`（默认 `32`，仅 `P2P_TRUST_PROXY` 未启用时在 Node 层生效；反代部署请用 nginx `limit_conn` 承担每 IP 并发连接上限）；单连接最多 `1000` 个请求（`maxRequestsPerSocket`，固定）。
> - `chainBank.sessionRetentionMs`（默认 `86400000`，终态会话 24h 后淘汰）、`chainBank.welcomeDailyPerCid`（默认 `2`，每 CID 每 UTC 日欢迎金上限）、`chainBank.welcomeDailyPerIp`（默认 `10`，每 IP 每 UTC 日上限）、`chainBank.minerRewardDailyCap`（默认 `1000`，每 `playerId` 每 UTC 日矿工补贴上限；不合规槽与超额部分转国库）。
> - `limits.passwordFailWindowMs`（默认 `10000`）、`limits.passwordFailThreshold`（默认 `5`）、`limits.passwordBackoffMs`（默认 `30000`）、`limits.passwordBackoffMaxMs`（默认 `300000`）：有密码房间加入失败退避（`429 PASSWORD_BACKOFF` + `Retry-After`）。
> - `chainBank.sessionRetryCooldownMs`（默认 `5000`，显式取消后同房再次请求的冷却）、`chainBank.sessionRequestPerMinute`（默认 `12`，每 host `playerId` 每 60s 成功 request 上限，`0` 关闭）、`chainBank.maxVerifiedPrefixBytes`（默认 `67108864`，verifiedPrefixes 全局字节预算，`0` 关闭）、`chainBank.walCompaction`（默认 `false`）与 `chainBank.walCompactionMinBytes`（默认 `16777216`）：WAL sidecar 压缩开关与阈值。
| `P2P_MAX_BODY_BYTES` | `65536` | 请求体上限（256–1048576） |
| `P2P_MAX_SIGNAL_BYTES` | `16384` | 非 `relay` 信令 `data` 的 UTF-8 字节上限（512–1048576） |
| `P2P_MAX_RELAY_BYTES` | `32768` | `relay` 信令 `data` 的 UTF-8 字节上限（512–1048576） |
| `P2P_MAX_HISTORY_BYTES` | `2097152` | 单房间消息历史总字节预算（4096–67108864），与 `maxHistory` 条数上限同时生效 |
| `P2P_MAX_CHECKPOINT_BYTES` | `49152` | 房主检查点 `state` JSON 字节上限（1024–262144，且不得大于 `P2P_MAX_BODY_BYTES`）；超限上传返回 `413 CHECKPOINT_TOO_LARGE` |
| `P2P_MAX_SPECTATORS` | `4` | 单房间观战位上限（0–32），不占玩家座位 |
| `P2P_BAN_BY_IP` | `auto` | 踢人封禁叠加目标 IP 的策略：`auto` 仅当目标 IP 未被其他当前在房成员共享时记录（同 NAT 不误伤、独立 IP 难受骚扰者换号绕过）；`1`/`true` 始终叠加（同 NAT 必误伤）；`0`/`false` 关闭（仅 `playerId` + 签名 cookie） |
| `P2P_LADDER_DAILY_POINT_CAP` | `500` | 天梯单名玩家每 UTC 日可获得的积分上限（0–1000000，`0` 关闭）；达到上限后胜场/连胜照记但不再加分；也可在 `config/local.json` 设 `ladder.dailyPointCap` |
| `P2P_LADDER_MIN_MATCH_MS` | `60000` | 天梯上报节拍（0–3600000 ms，`0` 关闭）：首局要求房间已创建 ≥ 该时长、同房两次新结算间隔 ≥ 该时长，否则 `409 MATCH_TOO_SOON`；也可设 `ladder.minMatchMs` |
| `P2P_CHAIN_BANK` | `true` | 链原生派对账本 `ChainBank` 开关；`0`/`false` 时 `/api/chain/bank/*` 返回 `503 CHAIN_BANK_DISABLED` |
| `P2P_CHAIN_BANK_WAL` | `data/chain-bank.wal.jsonl` | ChainBank 事件溯源 WAL 路径（相对项目根或绝对路径） |
| `P2P_CHAIN_STAKE_PER_PLAYER` | `50` | 链原生派对每名真人质押（Party 托管本金） |
| `P2P_CHAIN_FEE_CREATE` | `10` | 每局房主创建费（计入平台费用 `feesCollected`，不返还、不进奖池） |
| `P2P_CHAIN_REWARD_PER_EPOCH` | `2` | 每 epoch 矿工奖励预算（按出块提案计数发放） |
| `P2P_CHAIN_FAUCET_DAILY` | `500` | 每日水龙头额度（每玩家每 UTC 日一次） |
| `P2P_CHAIN_WELCOME_GRANT` | `10000` | 新账户欢迎金 |
| `P2P_LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent` |
| `P2P_LOG_JSON` | `false` | `1` 输出 JSON 行日志 |
| `P2P_STUN_HOST` / `P2P_STUN_PORT` / `P2P_STUN_FAMILY` / `P2P_STUN_RATE` | `0.0.0.0` / `3478` / `4` / `50` | 独立 STUN 服务参数（family 4 或 6） |
| `P2P_CONFIG` | 空 | 额外 JSON 配置文件路径 |

## 2. 直接运行（systemd）

```bash
# /opt/pummel-p2p 下放置代码
sudo useradd -r -s /usr/sbin/nologin pummel
sudo cp deploy/pummel-p2p.service.example /etc/systemd/system/pummel-p2p.service
# 按需修改 Environment= 行（P2P_SECRET 等）
sudo systemctl daemon-reload && sudo systemctl enable --now pummel-p2p
curl -s http://127.0.0.1:8000/api/health
```

## 3. nginx 反向代理（HTTPS + 长轮询）

参考 `deploy/nginx.conf.example`，要点：

- `proxy_read_timeout 60s;`（大于 `limits.maxWaitMs`，默认 8s 即可）
- `proxy_buffering off;`（长轮询响应立即透传）
- `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` 并设置 `P2P_TRUST_PROXY=1`（服务端取 XFF 从右数第 `P2P_TRUST_PROXY_HOPS=1` 项；前面还有 CDN/负载均衡时把 `P2P_TRUST_PROXY_HOPS` 调为实际代理层数，避免取到客户端可伪造的最左项）。同时加 `proxy_set_header X-Forwarded-Proto $scheme;`——服务端据此下发 HSTS（`Strict-Transport-Security`）与 `Secure` cookie。客户端 IP 会经 `normalizeIpKey` 归一化：IPv4-mapped IPv6 折回 IPv4、IPv6 聚合到 `/64`。
- 服务端已限制慢请求：`headersTimeout` 10s、`requestTimeout` 30s、`keepAliveTimeout` 5s、`maxHeadersCount` 100；反向代理侧建议同样设置 `client_header_timeout`/`client_body_timeout`（如 10s/30s）并在上游启用 HTTP/1.1 keep-alive 复用。
- **每 IP 并发连接上限**：`P2P_TRUST_PROXY=1` 时 Node 层 `maxConnectionsPerIp` 自动停用（反代后对端地址都是 127.0.0.1），需在 nginx 配置 `limit_conn_zone $binary_remote_addr zone=p2p_conn:10m;` 与 `limit_conn p2p_conn 32;`（与默认 `server.maxConnectionsPerIp=32` 对齐；示例见 `deploy/nginx.conf.example`），并保持 `client_max_body_size` ≥ 8m（结算体上限）。
- 若信令与前端不同源，给信令域名配好 CORS 白名单并让前端 `config.js` 的 `apiBase` 指向信令域名。

## 4. coturn（TURN 中继）

1. 安装：`sudo apt-get install -y coturn`，`/etc/default/coturn` 中 `TURNSTILE_ENABLED=1`（或直接跑 `turnserver -c`）。
2. 参考 `deploy/coturn/turnserver.conf.example` 配置：`listening-port=3478`、`min-port/max-port`、`use-auth-secret`、`static-auth-secret`（与 `P2P_TURN_SECRET` 完全一致）、`realm`。
3. 云服务器安全组/防火墙放行 `3478/udp`、`3478/tcp` 以及中继端口段（例如 `49160-49200` udp）。
4. 信令服务器设置 `P2P_TURN_URLS="turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp"`、`P2P_TURN_SECRET=...`。若希望覆盖“UDP 被完全封禁”的企业/校园网络，同时提供 `turns:turn.example.com:5349?transport=tcp` 并放行 `5349/tcp`，并参考完整 TCP+TLS 示例 **`deploy/coturn/turnserver-tls.conf.example`**（含 `tls-listening-port`、`cert`/`pkey`、TLS 版本与套件、`P2P_TURN_URLS` 写法与放行端口清单；简单场景也可在 `turnserver.conf.example` 中取消 TLS 段注释）。
5. 验证：`GET /api/ice` 返回 `hasTurn:true` 与 `pathPolicy`，`iceServers` 中出现带 `username: "<到期时间戳>:<playerId>"` 的 turn 项；可用 https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/ 填入该临时凭证测试 relay 候选。自动化验收用 `npm run e2e:turn`（默认 Docker 自启临时 `coturn/coturn:4.6-alpine` 容器，`--transport=udp|tcp|both` 覆盖 UDP/TCP 中继；也可 `--turn-urls=... --turn-secret=...` 或 `P2P_TURN_E2E_URL`/`P2P_TURN_E2E_SECRET` 指向已部署 TURN；无 Chrome/Docker 且无外部 TURN 时 SKIP）；手工联调可在 URL 加 `?icepolicy=relay` 强制 guest 尝试 TURN 中继（路径状态、升级次数与 TURN 字节抽样见 `mesh.stats()`）。
6. 可选调参：`config/default.json` 的 `ice.pathPolicy` 或环境变量 `P2P_ICE_PATH_POLICY`（JSON 对象）可覆写 `gatherBudgetMs/directProbeMs/turnProbeMs/restartProbeMs/reprobeBaseMs/reprobeMaxMs/relayOnlyAfterFailures/minStableOpenMs/credentialRefreshMarginMs`，经 `/api/ice` 下发给客户端；详见 [nat-traversal-flow.md](nat-traversal-flow.md)。

> 没有 TURN 时，房主与访客若处于对称 NAT 会无法建立 DataChannel，应用会自动回退到信令中继（功能可用但延迟更高）。

## 5. 静态前端与 API 分离部署

```bash
node scripts/build-site.mjs --api https://api.example.com
node scripts/check-site-bundle.mjs --require-api   # 发布前自检：apiBase 必须是绝对 URL、不得残留根绝对路径
# 生成 deploy-site/：index.html, styles.css, config.js(含 apiBase), js/**, shared/**
# 将 deploy-site/ 上传到任意静态托管（对象存储/CDN/Pages）
```

信令服务器侧设置 `P2P_CORS_ORIGINS=https://game.example.com`（可多个逗号分隔）即可追加来源；它与 `config/default.json` 的列表取并集，不会覆盖默认来源。`config.js` 也可以不重新打包而直接在静态站覆盖（它只是赋 `window.__P2P_CONFIG__`）。跨域部署必须使用 HTTPS：命中白名单的响应带 `Access-Control-Allow-Origin: <origin>` + `Access-Control-Allow-Credentials: true`，`p2p_cid` 以 `SameSite=None; Secure` 下发并由前端 `fetch` 以 `credentials:'include'` 携带；若浏览器禁用第三方 cookie，`p2p_cid` 会被丢弃，封禁退化为 `playerId`（及 `banByIp` 的 IP 键）。

### 本地运行页面连接线上后端（与线上玩家同房间）

房间是单个信令实例的内存态，本地启动的 Node 服务与线上是两套独立房间。要让**本地页面看到线上房间并与线上玩家同玩**，保持本地静态资源/前端代码由本地服务提供，但把 API 指向线上站点：

```bash
# Git Bash / macOS / Linux
P2P_API_BASE=https://37m9qaoacddhv2uo9b5.traesite.cn npm start
# PowerShell
$env:P2P_API_BASE='https://37m9qaoacddhv2uo9b5.traesite.cn'; npm start
```

也可以写入本地 `config/local.json`（已 gitignore）：

```json
{ "server": { "apiBase": "https://37m9qaoacddhv2uo9b5.traesite.cn" } }
```

打开 `http://localhost:8000`：本地服务动态生成 `/config.js`（`apiBase` 指向线上）并自动把该源加入 CSP `connect-src`；线上服务端默认允许 `http://localhost:*`、`http://127.0.0.1:*`、`http://[::1]:*` 回环来源跨域（`server.cors.allowLocalhost` 默认 `true`，设 `false` 可关闭；其他跨域来源仍需 `P2P_CORS_ORIGINS`）。此时房间列表、建房/加房、身份与天梯、链账本都走线上，本地改前端代码刷新即可生效，本地服务自己的房间/身份接口不被页面使用。线上部署需包含 `allowLocalhost` 与回环来源放行逻辑（当前版本已包含）。

## 6. Docker / docker-compose

```bash
docker build -t pummel-p2p .
docker run -d -p 8000:8000 -e P2P_SECRET=$(openssl rand -hex 32) pummel-p2p
# compose 默认只起 app（数据落在命名卷 p2p-data）；需要本机 coturn 时先在 .env 配 P2P_SECRET / TURN_SECRET / P2P_TURN_URLS：
docker compose up -d
docker compose --profile turn up -d
```

`docker-compose.yml` 默认只启动 `app`（信令+静态，健康检查 `/api/health`），通过命名卷 `p2p-data` 挂载到 `/app/data` 持久化 `identities.json`、`ladder.json`、链原生派对/账本 WAL `chain-bank.wal.jsonl` 以及金库密钥 `chain-bank-treasury.json`（镜像内已预建 `node` 属主的 `/app/data` 目录，匿名卷/命名卷初始化会继承该属主）。`chain-bank.wal.jsonl` 与 `chain-bank-treasury.json` 必须成对备份/迁移，详见 §11。

TURN（`coturn` 服务）放在 `turn` profile 下，默认不启动；`network_mode: host` **仅在 Linux 宿主机生效**（Windows/macOS Docker Desktop 不支持）。启用步骤：
1. 在 `.env` 中设置高强度 `TURN_SECRET`（`coturn` 以 `:?` 强制要求，不再提供弱默认口令，且**必须 ≥ 8 字符**——`turn.js` 只在 secret ≥ 8 字符时才签发临时凭证，建议 `openssl rand -hex 32`；若 `P2P_TURN_URLS` 非空但凭证不满足条件，服务端启动会打 WARN 且不会向客户端下发 TURN）与**客户端公网可达**的 `P2P_TURN_URLS`（例如 `turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp`；**切勿填 `127.0.0.1`**——该地址会下发给玩家浏览器，指向玩家自己的电脑）。若已在别处运行 TURN，只需在 `.env` 配置 `P2P_TURN_URLS` 与 `TURN_SECRET`，无需启动 compose 的 `coturn` 服务。
2. 运行 `docker compose --profile turn up -d`（不带 `--profile turn` 的 `docker compose up -d` 只起 `app`，`P2P_TURN_URLS` 为空时仅用 STUN + 信令中继回退）。
3. 运维可通过 `GET /api/health` 的 `persistenceOk` 与 `persistence.identity` / `persistence.ladder`（`persistent`、`pending`、`writes`、`lastErrorCode`）监控身份与天梯落盘状态：落盘失败时接口返回 `persistenceOk:false` 与错误码（不泄露宿主机绝对路径），但 HTTP 仍为 200（容器健康检查只做存活探测，避免瞬时 IO 抖动引发重启循环）；恢复写盘成功后 `lastErrorCode` 自动清零、`persistenceOk` 回到 `true`。

## 7. 独立 STUN 服务

```bash
npm run stun                                       # 默认 0.0.0.0:3478 IPv4
node src/stun/stun-server.js --family 6 --host ::  # IPv6（默认绑定 ::）
node src/stun/stun-server.js --self-test           # 自测后退出（验证本机 UDP 收发）
node src/stun/stun-server.js --port 3478 --max-rate 100
```

STUN 无鉴权，请保持 per-IP 限流开启，并在安全组放行对应 UDP 端口。

## 8. 运维与排障

| 现象 | 排查 |
| --- | --- |
| 启动报 `EACCES` 绑定端口失败 | Windows 保留端口段或 1024 以下端口无权限，换高端口（如 `P2P_PORT=18765`）或授权 |
| 客户端 401 `UNAUTHORIZED` | 服务端 `P2P_SECRET` 是否改变；令牌 TTL 是否过期；时钟是否偏差 |
| 客户端 429 | `poll/signal/ice` 按每个 `peer:<peerId>` 独立计桶，同 NAT 多成员互不共享配额；`checkpoint/ladder/pathMetrics/chainBank/register-key` 等重接口按注册身份（`id:<playerId>`）或匿名出口 IP（`ip:<IP>`，IPv6 按 `/64` 聚合）计桶，`/api/*` 与 `/`/`/js/*` 等静态资源分桶；未鉴权路由与非法令牌仍按出口 IP 限流。客户端会按 `Retry-After` 自动退避重试；`GET /api/health` 看 `rateLimited` 是否持续增长；按需调大 `rateLimit.*`（默认 `poll` 600/16 每秒、`signal` 900/20 每秒、`checkpoint` 240/4 每秒、`static` 600/50 每秒；`identity` 20 突发 / 0.08 次/秒补充，大 NAT 出口签发身份集中失败时调大） |
| `429 ROOM_QUOTA` / `503 ROOM_LIMIT` | 同出口同时持有房间超过 `limits.maxRoomsPerIp`（默认 2，`429 ROOM_QUOTA`），或匿名主机可占房池（`limits.anonymousRoomQuota` 默认 350）耗尽（`503 ROOM_LIMIT`）。用已注册身份建房不受匿名配额限制；`P2P_RATE_LIMIT=0` 会同时关闭两项配额（仅测试） |
| 绑定链密钥返回 `welcomeGranted:"0"` / 没收到欢迎金 | 防女巫规则：同一 `playerId` 终身只领一次；同一 CID 每 UTC 日最多 2 次、同一 IP 每 UTC 日最多 10 次（`chainBank.welcomeDailyPerCid` / `welcomeDailyPerIp`，`0` 关闭）；次日 UTC 重置每日计数。换绑（rebind）后不会再次领取 |
| 矿工奖励变少 / `settlement.credits` 出现 `toTreasury:true` | P1 补贴规则：仅派对会话中已注册身份、非 fallback、槽主互不相同的槽位可获补贴，每人每 UTC 日补贴上限 `chainBank.minerRewardDailyCap`（默认 1000，`0` 关闭）；不合规/超额部分转国库，`dailyCapped:true` 表示按日上限截断，奖励总额与 `rewards_root` 不变 |
| 隔日重报已结算会话返回 `404 NO_SESSION` | 终态会话默认只保留 `chainBank.sessionRetentionMs`（24h）供查询/幂等重报，之后由后台清扫淘汰（`settlements` 幂等键、房间等索引一并清除）；需保留更久可调大该值（会增加内存与重放表体积） |
| 加入有密码房返回 `429 PASSWORD_BACKOFF` | 该房或当前 IP 在 10s 内输错口令 ≥5 次触发退避（30s 起指数增长，上限 300s）；按 `Retry-After` 等待，成功后只清除当前 IP 与房间的失败计数；阈值由 `limits.passwordFail*` 配置 |
| `session/request` 返回 `429 SESSION_RATE_LIMIT` | 显式取消后同房冷却 `chainBank.sessionRetryCooldownMs`（默认 5s），或同一 host `playerId` 每 60s 超过 `chainBank.sessionRequestPerMinute`（默认 12）次；按 `details.retryAfterMs` 重试 |
| 开启 `walCompaction` 后备份/回滚 | 备份必须同时包含 `.wal.jsonl`、`.wal.jsonl.snapshot.json`（若存在）与 `.wal.jsonl.bak`；回滚旧版本前先把 `.bak` 覆盖回 `walPath` 并移走 `.snapshot.json`。压缩失败会自动记录告警并继续保留原 WAL |
| 身份签发 429 / 家庭多设备「切换设备」失败 | `POST/PATCH /api/identity*` 除 `ip` 桶外还消耗 `rateLimit.identity`（默认容量 20、0.08 次/秒补充，约每 12.5 秒回 1 个）。家庭/网吧共用出口一次性给很多新设备签发时可临时调大 `rateLimit.identity.capacity`，或让新设备改用「复制身份码 → 切换设备导入」复用已有身份 |
| 天梯上报 `409 MATCH_TOO_SOON` | 新结算受 `ladder.minMatchMs`（默认 60s）节拍限制：房间刚建（或同房上一局刚结算）不足 60s。正常打完一局通常远超 60s；测试/内网可设 `P2P_LADDER_MIN_MATCH_MS=0` 关闭。同一 `matchId` 的重报不受影响（返回 `duplicate: true`） |
| 天梯上报 `400 INVALID_MATCH_ID` | `matchId` 必须以 `<房间码>-` 开头（客户端生成 `<roomId>-<state.gameId>`）；跨房/手填 id 会被拒 |
| 天梯涨分变慢 / 赢了一局 `+0` | 触达 `ladder.dailyPointCap`（默认 500/UTC 日）；达到上限后胜场仍累计但不再加分，次日 UTC 重置。可用 `P2P_LADDER_DAILY_POINT_CAP` 调整，`0` 关闭 |
| 响应缺少 `Strict-Transport-Security` | 仅当请求经 TLS 到达才下发：直连 HTTPS 需 `req.socket.encrypted`；反代后需 `P2P_TRUST_PROXY=1` 且代理传入 `X-Forwarded-Proto: https` |
| 客户端 `PEER_GONE` | 45s 无轮询/无 `/api/session` 被清理（休眠/断网/直接关闭标签）或房间被踢；对局中访客/房主刷新页面会自动恢复；房主离开/超时后由新房主（优先有座位玩家，其次观战者）用最新快照接管对局，旧房主座位转成 `(托管)` 机器人，其余访客 3 秒内收到新 `sync` 即继续；只有无人可接管时才回大厅 |
| 房主离开后其他访客停在“等待新房主接管” | 新房主客户端没有有效快照（例如其页面后台休眠）或网络中断；3 秒超时后会回大厅提示，重新加入并重开一局即可 |
| 房主刷新后回到大厅并提示“未找到可恢复的对局快照” | 服务器没有该房间检查点（例如房主会话尚未完成任何一次上传，或房间已触发过 `host-changed` 被清空）且当前无有效访客应答；仅房主 + 机器人时正常情况下应凭检查点恢复，若仍失败请检查 `/api/health` 的 `checkpoints` 与 `PUT /api/rooms/:id/checkpoint` 是否返回 403/413 |
| 房主刷新后进度比刷新前略旧 | 检查点为 800ms 节流上传（`pagehide` 时用 `keepalive` 冲刷）；若 <2 名访客提交更新快照则采用检查点，最多回退约一个节流窗口，属预期取舍 |
| 无法建立直连但能玩 | 检查 `GET /api/ice` 的 `hasTurn`；配置 coturn 并核对共享密钥与防火墙端口 |
| 静态资源 404 | 仅 `public/` 下 `/js/*`、`/styles.css`、`/config.js`、`/shared/*` 可访问，其它路径需放到 `public/js/` 或调整 `server.publicDir` 结构 |
| 反向代理后所有人共享一个限流桶 | 设置 `P2P_TRUST_PROXY=1` 且确认代理写入 `X-Forwarded-For` |
| 页面报“无法获取房间列表：Cannot read properties of null (reading 'rooms')” | 静态站的 `config.js` 里 `apiBase` 为空，前端把 `/api/*` 发到了静态站自身，拿到的是 SPA 回退页（HTML）而非 JSON。重新用 `node scripts/build-site.mjs --api https://<信令域名>` 构建，并用 `node scripts/check-site-bundle.mjs --require-api` 自检后再发布 |
| 前端页面空白 | 打开控制台看 CSP/模块加载错误；`/shared/*` 与 `/js/*` 必须可访问；跨域部署必须配置 `apiBase` 与 CORS |

## 9. 发布前验证清单

```bash
npm run lint                  # 语法 + 导入解析 + 浏览器代码禁危险 DOM sink 静态检查（零依赖）
npm test                      # 784 项自动化测试 / 82 个测试文件（链相关 533 项 / 56 文件：含 4 矿工 3-of-4 链原生派对 PartyEngine 1000 局确定性摘要、N 玩家共识与 99B EndBlock、ChainBank 托管/续链/WAL、Raft 部署与 TLS/mTLS、Postgres 连接层、跨端输入、FrozenAudit 追平、PartyMesh 重连与多节点集群等）
npm run signaling:test        # 15 项信令端到端检查
npm run stun:self-test        # STUN 自测
node scripts/build-site.mjs   # 静态打包冒烟
npm run e2e:browser           # 可选：双无头浏览器真实联机 E2E（需 Node ≥ 22 与本机 Chrome/Edge；默认裸 / 链原生线上派对自动 ChainBank 结算 + 显式 ?chain=0 legacy 专测：房主离开→访客接管、房主刷新恢复、触控、音效、回放导入导出与非法回放拒绝）
npm run e2e:multi             # 可选：3 浏览器观战 + 三人同房 + 纯中继（?relay=1）E2E
npm run e2e:turn              # 可选：真实 coturn + 双无头浏览器 TURN 中继 E2E（默认 Docker 自启临时 coturn 容器，覆盖 UDP/TCP；或 P2P_TURN_E2E_URL 指向外部 TURN；无 Chrome/Docker 且无外部 TURN 时 SKIP）
npm run e2e:motion            # 可选：FX 预算门禁（默认页 full 且有无限动画、?fx=off 归零且不启动 aura、?chain=1 默认 low、?fx=full 覆盖生效）
npm run screens:fx            # 可选：采集 fx=full 视觉验收截图到 docs/screenshots/（真实 server + 双无头页面走建房→加入→聊天→开局→掷骰→移动端；文档见 docs/screenshots/README.md）
npm run e2e:postgres          # 可选：真实 PostgreSQL 16 端到端验证（Docker 自动拉起临时 postgres:16-alpine + 测试证书 TLS，或设置 P2P_PG_E2E_HOST/PORT/USER/PASSWORD/DATABASE 指向外部实例并跳过 Docker TLS 段；无 Docker/外部配置时 SKIP；覆盖 SCRAM/事务/错误/重试/超时/真实 TLSv1.3/连接池/存储并发迁移 advisory lock/快照/3 进程集群/代理/线性一致读/停 follower 后 InstallSnapshot/重启/备份恢复）；CI 中由每日 18:30 UTC `schedule` 自动触发（定时事件仅运行 `postgres-e2e`）或 workflow_dispatch 勾选 run_postgres_e2e 触发可选 postgres-e2e job（Docker 模式）
curl -s $BASE/api/health      # 观察 rooms/peers/players/spectators/activePolls/historyMessages/historyBytes/checkpoints/rateLimited
```

类型检查（CI 门禁已启用）：`npm run typecheck`（`tsc -p jsconfig.json`，`checkJs` 严格度设为 `false`）。CI 使用固定包版本的 `npm exec --yes --package=typescript@5.9.3 -- tsc -p jsconfig.json` 执行，不依赖 runner 预装的全局 `tsc`；本地可直接用全局 `tsc` 或同一 `npm exec` 命令。

以上步骤已固化为 GitHub Actions 工作流（`.github/workflows/ci.yml`）：push 到 `main` / PR 时在 `ubuntu-latest` + Node 22 上依次执行 `npm run lint`、固定版本 TypeScript `typecheck`、`npm test`（同时写 `.test-summary.json`）、`npm run docs:check`（复用该报告秒级完成，不重复跑测试）、`npm run signaling:test`、`npm run stun:self-test`、`node scripts/build-site.mjs`、`npm run e2e:browser`、`npm run e2e:multi`、`npm run e2e:motion`（使用 runner 自带 Chrome 的无头 CDP）。另提供可选 `postgres-e2e` job：每天 `18:30 UTC`（北京时间次日 02:30）由 `schedule` 自动运行，或在手动 `workflow_dispatch` 勾选 `run_postgres_e2e` 时运行；`schedule` 事件下 `test` 与跨 OS 确定性矩阵通过 `if: github.event_name != 'schedule'` 跳过，仅执行该 job。该 job 于 `ubuntu-latest` 运行，先用 `docker pull postgres:16-alpine` 预拉镜像（确保 Docker 可用且脚本不会因缺 Docker 打印 `SKIP` 假绿），再执行 `npm run e2e:postgres`（`P2P_PG_E2E_IMAGE=postgres:16-alpine`、`P2P_PG_E2E_TIMEOUT_MS=90000`）；外部 PostgreSQL 模式仍只在本地/自有环境通过 `P2P_PG_E2E_*` 使用。链浏览器 E2E 独立为 `.github/workflows/chain-e2e.yml`：push 到 `main` 且触及 `src/chain/**`、`src/shared/**`、`public/**`、`scripts/e2e-chain-duel.mjs`、`server.js`、`package.json` 等路径，以及命中同样路径的 PR、每日 `19:00 UTC` 定时与手动 `workflow_dispatch` 时，在 `ubuntu-latest` + Node 22 上依次运行 `npm run e2e:chain` 与 `npm run e2e:chain:cross-input`（4 浏览器无头 CDP 真实链上对局与跨端真实输入）。

排障提示：若怀疑是网络/中继路径问题，可在客户端 URL 后加 `?relay=1` 强制该端跳过 DataChannel 全程走信令 relay，对比是否恢复即可区分 NAT/ICE 问题与业务逻辑问题；`window.__p2pApp.mesh.stats()` 可查看 `links/open/relayTx/relayRx`。

## 10. 账本服务部署（Raft 默认 / WAL 可选）

`npm run chain:ledger` 默认以 Raft 模式运行（`P2P_LEDGER_MODE=raft`）；本地零依赖默认使用 `FileRaftStorage` 原子 JSON 文件（`P2P_RAFT_DATA_DIR`，默认 `data/raft`），单节点启动后立即成为 leader 并默认每 60s 触发一次日志压缩快照（`P2P_RAFT_SNAPSHOT_INTERVAL_MS=0` 关闭）。

单节点：

```bash
P2P_RAFT_ID=raft-0 P2P_RAFT_DATA_DIR=data/raft \
P2P_LEDGER_HOST=127.0.0.1 P2P_LEDGER_PORT=8790 P2P_LEDGER_ADMIN_TOKEN=change-me \
npm run chain:ledger
```

`P2P_LEDGER_PORT=0` 时由内核分配临时端口，启动横幅里的 `port` 是**实际绑定**的端口（不是请求值）；单节点部署与测试都可用这种方式避免"先探测空闲端口、再让进程绑定"的竞态。多副本集群不适用——`P2P_RAFT_PEERS` 要求各节点的 URL 在启动前就互相已知。

多节点集群（`tests/chain-raft-deploy.test.mjs` 的两个 3 节点用例、`tests/chain-tls-mesh.test.mjs` 的 4 peer TLS mesh、`scripts/e2e-postgres.mjs` 的 3 进程 PG 集群）统一走 `tests/port-block.mjs`：每次从 `[20000, 32000)`（低于 Linux/macOS/Windows 的临时端口段，且进程内已分配的端口不会重复发放）探测一整段**连续端口块**；集群内任一子进程若仍报 `EADDRINUSE`，`launchClusterOnPortBlock` 会停掉该次尝试的全部子进程并在新端口块上重新拉起（有界 4 次；非 `EADDRINUSE` 错误立即上抛，不重试）。`chain-ledger-server.mjs` 的监听失败（如端口被占）会以结构化单行 JSON `{"ok":false,"service":"pummel-chain-ledger","mode":"wal|raft","error":"EADDRINUSE","message":"..."}` 输出到 stderr 并以退出码 1 结束，便于测试与守护进程区分端口冲突和配置错误。

测试侧访问刚启动的环回 HTTP 服务统一走 `tests/chain-helpers.mjs` 的 `fetchWithRetry`：只在 undici 抛出 `TypeError: fetch failed` 且 `cause` 链是连接期错误（`ECONNREFUSED`/`ECONNRESET`/`EPIPE`/`ETIMEDOUT`/`UND_ERR_*`）时做有界重试（默认 3 次、20ms 退避；Raft `cluster.run` 的手动 tick 循环里用 `delayMs: 0`），任何 HTTP 响应（含 5xx）原样返回、绝不重试；重试耗尽时错误信息会带上尝试次数与 socket code 并保留原始 `cause`。

3 副本（每个节点分别设置 `P2P_RAFT_ID` 与 `P2P_LEDGER_PORT`；`P2P_RAFT_PEERS` 三节点相同；共享 `P2P_LEDGER_SEED` 与 `P2P_RAFT_CLUSTER_TOKEN`）：

```bash
P2P_RAFT_ID=raft-0 P2P_LEDGER_PORT=8790 \
P2P_RAFT_PEERS=raft-0=http://10.0.0.1:8790,raft-1=http://10.0.0.2:8790,raft-2=http://10.0.0.3:8790 \
P2P_RAFT_CLUSTER_TOKEN=change-cluster-token P2P_LEDGER_SEED=<64hex> \
P2P_LEDGER_ADMIN_TOKEN=change-admin-token npm run chain:ledger
```

- 存储：设置 `P2P_RAFT_PG_HOST`（或 `P2P_RAFT_STORAGE=postgres`）时使用 `PostgresPool` + `PostgresRaftStorage`，另配 `P2P_RAFT_PG_PORT/USER/PASSWORD/DATABASE/SSL/REJECT_UNAUTHORIZED` 与 `P2P_RAFT_NAMESPACE`（默认 `pummel_raft`）。连接池/超时：`P2P_RAFT_PG_POOL_MAX`（默认 4）、`P2P_RAFT_PG_POOL_IDLE_MS`（默认 30000）、`P2P_RAFT_PG_POOL_ACQUIRE_TIMEOUT_MS`（默认 5000）、`P2P_RAFT_PG_CONNECT_TIMEOUT_MS`（默认 5000）、`P2P_RAFT_PG_QUERY_TIMEOUT_MS`（默认 10000）；连接类错误重试：`P2P_RAFT_PG_QUERY_RETRIES`（默认 2）、`P2P_RAFT_PG_RETRY_DELAY_MS`（默认 50，仅 SQLSTATE 08xxx/53xxx/57P01-03 与断连/超时，不重试语法/约束错误；连接失败后重放语句要求幂等，因此内置 Raft 存储语句可安全重试）。TLS：`P2P_RAFT_PG_SSL=1` 时可用 `P2P_RAFT_PG_SSL_CA/CERT/KEY`（文件路径）与 `P2P_RAFT_PG_SSL_SERVERNAME`（SNI），`P2P_RAFT_PG_REJECT_UNAUTHORIZED` 默认 true；未启用 SSL 却设置这些 TLS 变量会启动失败。`init()` 在单事务内先执行 `SELECT pg_advisory_xact_lock(1347439948, namespaceHash)` 串行化并发首次 migration，再于 `<namespace>_schema_migrations` 幂等记录 schema v1（已有旧表自动接管；多节点/多进程同时启动不会因 `CREATE TABLE IF NOT EXISTS` 并发 DDL 触发 `pg_type_typname_nsp_index` 23505；注入无 `transaction()` 的 client 退化为顺序执行），`load()` 在 REPEATABLE READ READ ONLY 事务读取，`saveSnapshot()` 在单事务内写快照行并清理 `log_index <= lastIncludedIndex` 的旧日志（失败回滚）。仓库不随附 PostgreSQL 实例；无 extended query/prepared/COPY/类型 OID 映射；真实 PostgreSQL 16 端到端验证由 `npm run e2e:postgres` 提供（见上），默认 `npm test` 仍使用假 PG wire 服务与内存 SQL client。
- 跨节点请求：`P2P_RAFT_PROXY_TO_LEADER=1`（默认）时 follower 自动把写/线性一致读请求代理到 leader（最多 `P2P_RAFT_PROXY_MAX_REDIRECTS=2` 跳并防环）；关闭后返回 421 + `X-Raft-Leader-Url`，`LedgerHttpClient` 客户端自动重定向。`/raft/snapshot` 与 `/raft/backup` 为 admin-only leader 路由。代理客户端支持 HTTPS/mTLS 出站与有界重试，拒绝从 https 向 http leader 降级；代理失败返回 502 `LEADER_PROXY_FAILED` 且错误体带 `attempts`。
- 跨节点 TLS/mTLS 与重试：设置 `P2P_LEDGER_TLS_CERT`/`P2P_LEDGER_TLS_KEY`（文件路径，任一 TLS 变量存在即必须同时提供）启用 HTTPS（`P2P_LEDGER_TLS_CA` 可选 CA，默认最低版本 `TLSv1.3`，可用 `P2P_LEDGER_TLS_MIN_VERSION`/`MAX_VERSION` 调整，仅允许 TLSv1.2/TLSv1.3；`P2P_LEDGER_TLS_REJECT_UNAUTHORIZED` 默认 true；`P2P_LEDGER_TLS_SERVERNAME` 用于出站 SNI/主机名校验）。mTLS：`P2P_LEDGER_TLS_REQUEST_CERT=1` 要求客户端证书，`P2P_LEDGER_TLS_ALLOWED_CLIENT_FINGERPRINTS`（逗号分隔 SHA-256 十六进制指纹，大小写/冒号不敏感，要求 `REQUEST_CERT=1`）为静态客户端证书 allowlist，未列入/未认证返回 403 `CLIENT_CERT_FORBIDDEN`；TLS 启用时所有 `P2P_RAFT_PEERS` 与 `P2P_LEDGER_ADVERTISE_URL` 必须为 `https://`。出站客户端从服务端 TLS 配置派生（同 CA/证书，出站校验开启），每请求使用独立 TLS socket（`agent:false`，无 keep-alive 复用）。RPC/代理重试：`P2P_RAFT_RPC_RETRIES`（默认 1）、`P2P_RAFT_RPC_RETRY_DELAY_MS`（50）、`P2P_RAFT_RPC_MAX_RETRY_DELAY_MS`（1000）、`P2P_RAFT_PROXY_RETRIES`（1）、`P2P_RAFT_PROXY_RETRY_DELAY_MS`（50）、`P2P_RAFT_PROXY_MAX_RETRY_DELAY_MS`（1000）；`max` 必须不小于 `delay`，退避为指数且封顶。重试规则：connect 阶段网络错误任意方法可重试；request/response 阶段仅 GET/HEAD 可重试；Raft RPC 按幂等语义额外重试 HTTP 5xx；TLS 证书/认证错误、HTTP 4xx、超大响应与非法参数不重试。WAL 模式同样可通过 `P2P_LEDGER_TLS_*` 以 HTTPS/mTLS 运行。banner 报告 `scheme/tls/mtls/tlsMinVersion/clientCertAllowlist/rpcRetries/proxyRetries`。
- 备份：`npm run chain:backup -- raft-backup http://<任意节点>:8790 backup.json --token=<admin>` 自动重定向到 leader，触发快照并下载带 BLAKE3 摘要与账本 Ed25519 签名的清单；`verify backup.json` 重放校验，`restore backup.json recovered.wal.jsonl --force [--seed=<64hex>]` 还原为单实例 WAL。定期备份可配 cron。HTTPS/mTLS 集群可加 `--tls-ca/--tls-cert/--tls-key/--tls-servername/--tls-reject-unauthorized`（或回退读取 `P2P_LEDGER_TLS_CA/CERT/KEY/SERVERNAME/REJECT_UNAUTHORIZED`，即 `P2P_LEDGER_TLS_CA`、`P2P_LEDGER_TLS_CERT`、`P2P_LEDGER_TLS_KEY`、`P2P_LEDGER_TLS_SERVERNAME`、`P2P_LEDGER_TLS_REJECT_UNAUTHORIZED`），cert/key 必须成对，客户端默认有界重试并输出 `attempts`。
- 旧单实例 WAL：显式设置 `P2P_LEDGER_MODE=wal P2P_LEDGER_WAL=data/ledger.wal.jsonl`，使用原 WAL 备份命令 `backup/verify/restore`。
- 真实 PostgreSQL E2E：`npm run e2e:postgres`（`npm test` 不含；push/PR 默认 CI 不运行，由 `.github/workflows/ci.yml` 每日 18:30 UTC `schedule` 自动触发（仅运行 `postgres-e2e`）或手动 Run workflow 勾选 `run_postgres_e2e` 触发可选 `postgres-e2e` job（先预拉镜像强制 Docker 模式再运行，避免无 Docker 时 SKIP 假绿））默认用 Docker 启动临时 `postgres:16-alpine` 并在容器内启用 `tests/fixtures/tls/` 证书（随机容器名/空闲端口/随机密码，结束自动删除；`--keep` 保留、`--image=` 或 `P2P_PG_E2E_IMAGE` 换镜像）；外部实例模式设置 `P2P_PG_E2E_HOST/PORT/USER/PASSWORD/DATABASE`（不启 Docker、跳过 Docker TLS 段）；两者不可用时打印 `SKIP` 退出 0。Docker TLS 模式当前 122 项检查通过，含真实 TLSv1.3 握手/`pg_stat_ssl`/无 CA 与主机名不匹配拒绝、3 进程并发首次 migration、follower 代理与线性一致读、快照/停 follower 后 `InstallSnapshot` 追平、全集群重启与 `raft-backup`/`verify`/`restore`。

- 仍属零依赖参考实现：无动态成员/pre-vote/leadership transfer、无增量快照；Raft RPC/HTTP 代理已提供 HTTPS/TLSv1.3、mTLS 双向证书与客户端证书指纹 allowlist、恒定时间 token 比较、HTTPS 降级拒绝与有界安全重试，但 cluster token 仍为静态共享头（依赖 TLS/mTLS 保护，无密钥/证书轮换、吊销、OCSP 或 HSM），出站 TLS 每请求独立 socket（`agent:false`，无连接池复用/会话缓存），代理 POST 在请求发出后遇到响应超时/断连不自动重试（交由调用方处理 502）；Postgres 连接层已有连接池/事务/迁移/断连重试与可选 `tlsOptions`，真实 PostgreSQL 16 E2E 由可选 `npm run e2e:postgres` 及 CI 可选 `postgres-e2e` job 覆盖（push/PR 默认 CI 不运行；每日 18:30 UTC `schedule` 或手动 `workflow_dispatch` 触发，fixture 证书仅测试用）；生产使用请置于可信网络/反向代理 TLS 后并自备 CA/证书，自行评估。
- 矿工链传输：浏览器页面仍走 `PartyMesh` 的 WebRTC DataChannel + 信令 relay，`PartyMesh` guest→host 默认自动重连（有界指数退避 + 抖动，`reconnect:false`/`?relay=1` 禁用），`MeshChainTransport` reliable 重试默认 `{forceRelay:true}` 回退绕过半死 DataChannel；Node-only `src/chain/tls-mesh.js` 的 `TlsMesh` 提供 TLS 1.3 双向认证可靠流（需自备生产 CA/证书，`tests/fixtures/tls/` 仅测试用），但尚未接入默认页面部署/房间会话，浏览器仍无 QUIC/TLS 1.3；跨端真实输入握手仍走无独立可靠流的应用层信封并允许安全降级。
## 11. 链原生派对与 ChainBank 运维（默认模式）

自 2026-12-25 起，普通页面默认进入链原生统一派对（4 矿工 3-of-4 + `PartyEngine`）；信令/静态服务器同时托管 `/api/chain/bank/*` 账本与结算路由（无独立进程，零新增 npm 依赖）。`ChainBank` 在首次链账本请求时惰性初始化并 `start()` 30 秒周期 TTL 清扫；WAL 回放发生在构造阶段（先回放 `LedgerService`，再重建 `room → active session` 索引）。

### 11.1 配置（`config/default.json` → `chainBank`）

```json
{
  "chainBank": {
    "enabled": true,
    "walFile": "data/chain-bank.wal.jsonl",
    "treasuryKeyFile": "data/chain-bank-treasury.json",
    "initialTreasuryBalance": 100000000,
    "welcomeGrant": 10000,
    "welcomeDailyPerCid": 2,
    "welcomeDailyPerIp": 10,
    "minerRewardDailyCap": 1000,
    "faucetDaily": 500,
    "stakePerPlayer": 50,
    "feeCreate": 10,
    "rewardPerEpoch": 2,
    "rebindCooldownMs": 60000,
    "pendingTtlMs": 120000,
    "activeTtlMs": 7200000,
    "sessionRetentionMs": 86400000,
    "maxVerifiedPrefixBytes": 67108864,
    "sessionRetryCooldownMs": 5000,
    "sessionRequestPerMinute": 12,
    "walCompaction": false,
    "walCompactionMinBytes": 16777216,
    "maxSettleBodyBytes": 8388608,
    "maxSyncBodyBytes": 2097152,
    "continueMinIdleMs": 15000
  },
  "rateLimit": { "chainBank": { "capacity": 120, "refillPerSec": 2 } }
}
```

- 环境变量覆盖见 §1（`P2P_CHAIN_*`）；`walFile`、`treasuryKeyFile` 相对项目根解析（Docker 容器内即 `/app/data/...`，已由 `p2p-data` 命名卷持久化）。`treasuryKeyFile` 不提供环境变量覆盖，修改路径请改 `config/local.json` 或 `P2P_CONFIG`。
- `rateLimit.chainBank` 默认容量 120、2 次/秒补充；`maxSettleBodyBytes` 默认 8 MiB（完整区块历史+EndBlock 结算体）、`maxSyncBodyBytes` 默认 2 MiB（分块同步体）。若前面有 nginx，需将 `client_max_body_size` 调到 ≥ 8m（nginx 默认 1m 会直接返回 413，结算失败）。
- `profile` 由客户端在 `session/request` 请求，服务端仅接受 `online` / `online-far` 两档白名单（其他值返回 `400 BAD_PROFILE`；`local` 仅用于本地非托管链原派对/确定性工具），共识超时参数由服务端白名单固定，不接受任意自定义参数；`rewardPerEpoch` 强制取 `chainBank.rewardPerEpoch` 配置，`stakePerPlayer` 若随请求传入必须与服务端 `chainBank.stakePerPlayer` 一致（否则 `400 STAKE_MISMATCH`）。
- 托管扣款发生在会话 `activate`（4 个矿工公钥与全部真人 `SessionFeeRecord` 齐备）时：房主付 `stakePerPlayer + feeCreate`，其他真人各付 `stakePerPlayer`；奖励预算 `rewardPerEpoch × maxEpochs` 由银行金库出资。`feeCreate` 记为平台费用，不返还；未消耗的奖励预算在正常/平局结算时退回金库；`frozen` 冻结结算不向矿工入账、不派奖，奖励托管保持锁定待仲裁。
- **经济与输入边界（P1）**：`welcomeGrant` 每 `playerId` 终身一次，并受每 UTC 日 CID 上限 `welcomeDailyPerCid`（2）与 IP 上限 `welcomeDailyPerIp`（10）限制（`0` 关闭对应上限；请求未携带 cid/ip 的旧客户端不受每日上限限制）。矿工补贴仅发给已注册、非 fallback 且槽主互不相同的槽位，每人每日（UTC）补贴上限 `minerRewardDailyCap`（默认 1000，`0` 关闭）；不合规与超额部分转入国库，`settlement.credits` 标注 `toTreasury:true`（截断项另有 `dailyCapped:true` 与 `originalPubkey`），不改变奖励总额与 `rewards_root`。区块 payload 在读体/验签前按 `max(13, k+1)` 字节（通用客户端 16 KiB）预检，区块数超过 `maxEpochs+8` 拒绝；终态会话默认保留 24h（`sessionRetentionMs`）后连同幂等键与索引一并清理。

### 11.2 持久化与备份（重要）

- **WAL**：`data/chain-bank.wal.jsonl` 为 `LedgerService` 事件溯源追加式 JSONL，记录账户/欢迎金/水龙头/绑钥换钥/Party 会话请求/激活/区块/结算/取消/续链（`session_continue` 单事件原子结转）/冻结仲裁。**它包含 `playerId ↔ chainPubkey` 绑定、余额/质押与派奖账本**；丢失 WAL 等于丢失全部链上积分、绑定与对局结算历史。开启 `walCompaction` 后完整状态由 `.snapshot.json` + 启动后的 WAL 尾部共同构成。
- **WAL 压缩（可选，默认关闭）**：`chainBank.walCompaction=true` 后，`_sweep` 在 WAL 超过 `walCompactionMinBytes`（默认 16 MiB）或启动时超过 2× 阈值时调用 `ledger.compact()`：写 `chain-bank.wal.jsonl.snapshot.json`（当前状态快照，含 seq/账户/绑定/会话/幂等结算/反女巫索引），把压缩前 WAL 保留为 `chain-bank.wal.jsonl.bak`，新 WAL 从 `seq+1` 继续追加。加载时优先读 snapshot 再重放其后 WAL 事件；snapshot 损坏自动回退 `.bak`。**开启后备份必须同时包含 `chain-bank.wal.jsonl`、`chain-bank.wal.jsonl.snapshot.json`（若存在）与 `chain-bank.wal.jsonl.bak`**；回滚旧版本时先把 `.bak` 还原为 `walPath` 并删除/移走 `.snapshot.json`。
- **金库密钥**：`data/chain-bank-treasury.json` 存放 `ChainBank` 的 Ed25519 金库种子（`seedHex`，首次初始化自动生成，文件权限 `0600`，不得提交仓库或暴露给客户端）。WAL 会记录首次入账时的 `bankFunderPubkey`；**重启时若 `treasuryKeyFile` 缺失（自动生成新密钥）或与 WAL 中 `bankFunderPubkey` 不一致，`ChainBank` 会抛出 `TREASURY_KEY_MISMATCH` 并拒绝为该账本提供服务**（同理金库文件损坏报 `BAD_TREASURY_FILE`）。
- **备份要求**：`data/chain-bank.wal.jsonl` 与 `data/chain-bank-treasury.json` 必须**成对**备份/恢复/迁移，并在同一备份点取样（建议停服或 `docker compose stop app` 后同时拷贝 `/app/data` 下这两个文件；在线热备至少保持文件时间点一致，且恢复后先校验 `bankFunderPubkey` 与密钥公钥匹配）。仅备份 WAL 不备份密钥会让恢复后的账本无法通过启动校验；仅备份密钥不备份 WAL 则丢失账本。WAL 中还有未结算 `pending`/`active` 会话的托管状态，恢复后 TTL 清扫会按原始时间戳自动取消超时会话并退回未消费本金。
- WAL 与 `identities.json`、`ladder.json` 同属服务器私有状态，置于 `/app/data` 卷或 `P2P_CHAIN_BANK_WAL` 指定目录，需限制文件系统权限并纳入与身份/天梯同级的备份策略；当前 `ChainBank` 账本是链下积分/测试资产托管，**不托管真实资产**。
- 若需整体重建链账本（仅限测试环境）：停服后同时删除/移走 `chain-bank.wal.jsonl` 与 `chain-bank-treasury.json`，首次链请求会生成新金库密钥与空账本；生产环境切勿只删其一。

### 11.3 运维排障

| 现象 | 排查 |
| --- | --- |
| `/api/chain/bank/*` 返回 `503 CHAIN_BANK_DISABLED` | `chainBank.enabled=false` 或 `P2P_CHAIN_BANK=0`；改回 `true` 并重启 |
| 链账本请求报 `TREASURY_KEY_MISMATCH` | 恢复/迁移时只带了 `chain-bank.wal.jsonl` 或换错金库文件：找回与该 WAL 对应的 `chain-bank-treasury.json`；不要用新生成密钥去配旧 WAL |
| `BAD_TREASURY_FILE` | `chain-bank-treasury.json` JSON 损坏或 `seedHex` 非 64 hex；从备份恢复 |
| `413` / `BODY_TOO_LARGE` | 结算体超 `maxSettleBodyBytes`（8 MiB）或代理 `client_max_body_size` 过小；检查 nginx 限制及单局区块数量（默认 `maxEpochs=2400`） |
| 结算 `409 BAD_STATUS` / `404 NO_SESSION` | 会话已结算（重报应返回 `duplicate:true`）、已取消、已续链或 TTL 过期；用 `GET /api/chain/bank/session/:sid` 核对状态 |
| 续链失败 `ALREADY_CONTINUED` / `CHAIN_NOT_IDLE_LONG_ENOUGH` / `CONTINUE_COOLDOWN` | 仅当前房主可对 `active` 且未终局的派对会话触发续链：需已提交 4 个新矿工公钥、距最后确认进度 ≥ `continueMinIdleMs`（15s）且距本房间上次续链 ≥ 30s；同一旧会话只能续链一次，旧会话不可再 `settle` |
| 天梯/积分未变化或 `duplicate` | 链原生天梯由服务端重放后的 `settle` 触发并按 `rootMatchId` 家族幂等；重复提交不双派；`frozen` 冻结结算不向矿工入账 |
| 跨域前端调用链接口失败 | 与普通接口一致：信令域名需在 `P2P_CORS_ORIGINS` 白名单、前端 `apiBase` 指向该域名并使用 HTTPS；`Authorization` 头需在反代中透传 |
