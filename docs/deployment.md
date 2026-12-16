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
| `P2P_CORS_ORIGINS` | 空 | 跨域前端来源，逗号分隔 |
| `P2P_CSP_CONNECT_SRC` | 空 | 追加 CSP connect-src，逗号分隔 |
| `P2P_STUN_URLS` | 内置 3 个公共 STUN | 逗号分隔 |
| `P2P_TURN_URLS` | 空 | 逗号分隔，如 `turn:turn.example.com:3478?transport=udp` |
| `P2P_TURN_SECRET` | 空 | coturn `static-auth-secret`，设置后签发**临时凭证** |
| `P2P_TURN_USERNAME` / `P2P_TURN_CREDENTIAL` | 空 | 未设置 `P2P_TURN_SECRET` 时的静态凭证 |
| `P2P_TURN_TTL_SEC` | `3600` | 临时凭证 TTL（60–86400） |
| `P2P_RATE_LIMIT` | `true` | `0`/`false` 关闭（仅测试） |
| `P2P_MAX_PEERS` | `8` | 房间人数上限（2–8） |
| `P2P_MAX_ROOMS` | `500` | 房间总数上限 |
| `P2P_MAX_BODY_BYTES` | `65536` | 请求体上限（256–1048576） |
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
- `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` 并设置 `P2P_TRUST_PROXY=1`
- 若信令与前端不同源，给信令域名配好 CORS 白名单并让前端 `config.js` 的 `apiBase` 指向信令域名。

## 4. coturn（TURN 中继）

1. 安装：`sudo apt-get install -y coturn`，`/etc/default/coturn` 中 `TURNSTILE_ENABLED=1`（或直接跑 `turnserver -c`）。
2. 参考 `deploy/coturn/turnserver.conf.example` 配置：`listening-port=3478`、`min-port/max-port`、`use-auth-secret`、`static-auth-secret`（与 `P2P_TURN_SECRET` 完全一致）、`realm`。
3. 云服务器安全组/防火墙放行 `3478/udp`、`3478/tcp` 以及中继端口段（例如 `49160-49200` udp）。
4. 信令服务器设置 `P2P_TURN_URLS="turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp"`、`P2P_TURN_SECRET=...`。
5. 验证：`GET /api/ice` 返回 `hasTurn:true`，`iceServers` 中出现带 `username: "<到期时间戳>:<playerId>"` 的 turn 项；可用 https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/ 填入该临时凭证测试 relay 候选。

> 没有 TURN 时，房主与访客若处于对称 NAT 会无法建立 DataChannel，应用会自动回退到信令中继（功能可用但延迟更高）。

## 5. 静态前端与 API 分离部署

```bash
node scripts/build-site.mjs --api https://api.example.com
# 生成 deploy-site/：index.html, styles.css, config.js(含 apiBase), js/**, shared/**
# 将 deploy-site/ 上传到任意静态托管（对象存储/CDN/Pages）
```

信令服务器侧设置 `P2P_CORS_ORIGINS=https://game.example.com`（可多个逗号分隔）。`config.js` 也可以不重新打包而直接在静态站覆盖（它只是赋 `window.__P2P_CONFIG__`）。

## 6. Docker / docker-compose

```bash
docker build -t pummel-p2p .
docker run -d -p 8000:8000 -e P2P_SECRET=$(openssl rand -hex 32) pummel-p2p
# 或一并起 coturn（先在 .env 里设置 P2P_SECRET / TURN_SECRET / TURN_URLS）：
docker compose up -d
```

`docker-compose.yml` 包含 `app`（信令+静态，健康检查 `/api/health`）与 `coturn`（network_mode: host 简化中继端口），TURN 共享密钥通过环境变量注入。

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
| 客户端 429 | 同一出口 IP 人数多/刷新频繁；调大 `rateLimit.poll/signal/ip` |
| 客户端 `PEER_GONE` | 45s 无轮询/无 `/api/session` 被清理（休眠/断网/直接关闭标签）或房间被踢；对局中访客/房主刷新页面会自动恢复，崩溃/断网超时则重新加入 |
| 房主刷新后回到大厅并提示“未找到可恢复的对局快照” | 刷新期间没有在线访客（例如仅房主 + 机器人，或访客已全部离开/断开），无处获取权威快照；属于预期降级 |
| 无法建立直连但能玩 | 检查 `GET /api/ice` 的 `hasTurn`；配置 coturn 并核对共享密钥与防火墙端口 |
| 静态资源 404 | 仅 `public/` 下 `/js/*`、`/styles.css`、`/config.js`、`/shared/*` 可访问，其它路径需放到 `public/js/` 或调整 `server.publicDir` 结构 |
| 反向代理后所有人共享一个限流桶 | 设置 `P2P_TRUST_PROXY=1` 且确认代理写入 `X-Forwarded-For` |
| 前端页面空白 | 打开控制台看 CSP/模块加载错误；`/shared/*` 与 `/js/*` 必须可访问；跨域部署必须配置 `apiBase` 与 CORS |

## 9. 发布前验证清单

```bash
npm test                      # 66 项自动化测试
npm run signaling:test        # 15 项信令端到端检查
npm run stun:self-test        # STUN 自测
node scripts/build-site.mjs   # 静态打包冒烟
npm run e2e:browser           # 可选：双无头浏览器真实联机 E2E（需 Node ≥ 22 与本机 Chrome/Edge）
npm run e2e:multi             # 可选：3 浏览器观战 + 三人同房 + 纯中继（?relay=1）E2E
curl -s $BASE/api/health
```

以上步骤已固化为 GitHub Actions 工作流（`.github/workflows/ci.yml`）：push 到 `main` / PR 时在 `ubuntu-latest` + Node 22 上依次执行 `npm test`、`npm run signaling:test`、`npm run stun:self-test`、`node scripts/build-site.mjs`、`npm run e2e:browser`、`npm run e2e:multi`（使用 runner 自带 Chrome 的无头 CDP）。

排障提示：若怀疑是网络/中继路径问题，可在客户端 URL 后加 `?relay=1` 强制该端跳过 DataChannel 全程走信令 relay，对比是否恢复即可区分 NAT/ICE 问题与业务逻辑问题；`window.__p2pApp.mesh.stats()` 可查看 `links/open/relayTx/relayRx`。