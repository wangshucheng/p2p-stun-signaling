# 揍击派对 P2P（Pummel Party like）

欢乐派对桌游 + 迷你小游戏，抢道具互相坑队友，主打“友尽”。
支持 **本地同屏（1–4 人 + 机器人补位）** 与 **线上联机（最多 8 人）**。

- 零运行时依赖：Node.js ≥ 20 原生 ESM，无 npm 依赖（`npm install` 都不需要）。
- 线上为 **星型 WebRTC P2P 拓扑**（房主为权威节点），信令走 HTTP 长轮询；当 DataChannel 未建立或直连失败时自动降级为信令中继。
- 后端达到线上项目水平：**HMAC 鉴权令牌、每路由令牌桶限流、coturn 临时 TURN 凭证、外置配置、安全响应头、CORS 白名单、请求体/路径防护、优雅退出**。
- 完整自动化测试：`node:test` 66 项单测/集成测 + 信令端到端冒烟脚本 + 双浏览器真实联机 E2E（`scripts/e2e-browser.mjs`，覆盖刷新重连、移动端触控、音效与本地回放）+ 3 浏览器多人/观战/纯中继 E2E（`scripts/e2e-multi.mjs`，可选，均需本机 Chrome/Edge）。
- 对局体验：12 种道具、9 个小游戏、5 张棋盘；对局中访客/房主刷新自动恢复身份与对局（房主权威状态从访客快照接续）；中途加入观战；本地对局回放（播放/单步/退出）；`?relay=1` 强制纯中继调试；移动端虚拟方向键 + 响应式布局；WebAudio 实时合成音效（静音开关持久化，零音频资源）；GitHub Actions CI（含全部 E2E）。

---

## 快速开始

```bash
# 1. 启动信令 + 静态站点（默认 http://localhost:8000）
P2P_SECRET=please-change-me-to-a-long-random-string npm start
# Windows PowerShell: $env:P2P_SECRET="..."; npm start

# 2. 打开浏览器
#    http://localhost:8000  → 创建房间 / 加入房间 / 本地同屏
```

```bash
npm test           # 59 个自动化测试（node --test "tests/*.test.mjs"）
npm run signaling:test   # 信令端到端冒烟（默认在进程内起临时服务器，15 项检查）
npm run e2e:browser      # 可选：双无头 Chrome 真实联机 E2E（需 Node ≥ 22 与本机 Chrome/Edge）
npm run stun:self-test   # 独立 STUN 服务自测（IPv4/IPv6 由 --family 指定）
npm run stun       # 启动独立 STUN 服务（UDP 3478，带 per-IP 限流）
npm run build:site -- --api https://api.example.com   # 生成可独立托管的静态站点 deploy-site/
```

> 没有设置 `P2P_SECRET` 时服务会启动并打印警告，同时生成**临时随机密钥**（重启后所有令牌失效）。生产环境务必显式设置。

---

## 功能总览

| 模块 | 说明 |
| --- | --- |
| 派对棋盘 | 5 张棋盘（欢乐小镇 36 格 / 火山岛 44 格 / 糖果乐园 40 格 / 太空站 48 格 / 海盗湾 42 格），8 类格子：起点、金币、宝箱金币、道具箱、商店、小游戏、命运事件、传送门 |
| 回合制规则 | 掷骰前进 → 结算落点 → 使用道具/商店 → 每轮结束小游戏；小游戏第一名 +1🏆，先拿够奖杯（默认 3）获胜 |
| 12 种道具 | 火箭骰子、香蕉皮、顺手牵羊、道具大盗、移形换位、传送卷轴、铁皮护盾、连击骰子、恶作剧炸弹、倒霉诅咒、急冻怀表、磁力手套（手牌上限 3） |
| 9 种小游戏 | 极速冲刺、陨石躲避、金币大乱斗、相扑推挤、传递炸弹、猜拳大乱斗、方块对决、打地鼠大乱斗、拔河大乱斗（每局 15–90 秒，含机器人 AI） |
| 本地同屏 | 1–4 名人类共用键盘（4 套键位方案），机器人补足至 2–8 人 |
| 线上联机 | 房间码 / 邀请链接 / 公开房间列表、房间密码、房主踢人（10 分钟封禁）、房主迁移、聊天、中途加入观战、掉线/离开自动托管为机器人、房主一键重开；`?relay=1` 可强制全量走信令中继（验证无 TURN/对称 NAT 降级路径） |
| 观战与回放 | 对局中后加入的访客自动进入观战模式（标题显示「观战」、仅看棋盘/小游戏与实时同步、无操作控件也不占用玩家座位）；本地/房主/访客会话都会把每个权威状态帧记录为回放（按 `lastEventId + phase` 去重，最多 600 帧），顶栏「🎬 回放」与胜利面板「观看回放」可自动播放/暂停/单步/退出，回放纯客户端渲染、不产生协议流量 |
| 对局中刷新重连（访客 & 房主） | 令牌存 `sessionStorage`（仅当前标签页）。**访客刷新**：`GET /api/session` 恢复同一 `peerId`，重连 DataChannel 并 `hello → resendSync` 补发完整快照。**房主刷新**：同样恢复 host 身份，广播 `hostResume` 收集各访客手里的最新权威快照（取 `lastEventId` 最大者）并 `restoreState` 重建 `OnlineHostSession`，棋盘/回合/道具/金币完整接续；若刷新时正在小游戏，同一小游戏 id/index 从 0 秒重新开始；同时向访客广播 `reset` 触发立即重协商 DataChannel。无在线访客（如仅房主+机器人）时回到大厅。显式离开/被踢会清除令牌 |
| 移动端触控 | `pointer: coarse` 或宽度 ≤ 760px 时显示虚拟方向键（W/A/S/D）与确认键（空格），Pointer Events + pointer capture，支持滑出取消与多点按压；首页/大厅/派对视图/商店单列响应式布局，无横向溢出 |
| 音效与反馈 | WebAudio 实时合成（无音频文件）：掷骰、金币、道具、陷阱/受击、护盾、传送、事件卡、小游戏开始/倒计时滴答/结算、胜利、UI 点击；首次交互解锁 AudioContext；右上角静音开关状态持久化到 `localStorage`（`pummel-p2p.muted`） |
| 信令服务 | 房间生命周期、长轮询游标重放、定向/广播信令、离线清理器、公开房间列表（不泄露令牌/密码哈希） |
| 安全 | Bearer 令牌（HMAC-SHA256，`timingSafeEqual` 校验）、令牌桶限流（429 + `Retry-After`）、请求体上限 413、Content-Type 校验 415、CORS 白名单、CSP 等安全头、静态目录穿越防护 |
| ICE / TURN | `/api/ice` 需鉴权；支持 STUN 列表 + coturn `use-auth-secret` 临时凭证（HMAC-SHA1，按用户与 TTL 签发）或静态凭证 |
| 独立 STUN | UDP RFC 5389 Binding 服务，IPv4/IPv6 双栈可配置（修复了 IPv6 绑定 `0.0.0.0` 的问题），带 per-IP 令牌桶与统计 |
| 交付物 | `/shared/*.js` 同构共享内核（浏览器与 Node 共用）、`config/default.json` 外置配置、`scripts/build-site.mjs` 静态化打包、docs/ 与 deploy/ 示例 |

---

## 目录结构

```
.
├── server.js                  # 信令 + 静态站点入口（ESM）
├── config/
│   └── default.json           # 全量默认配置（可被 local.json / P2P_CONFIG / 环境变量覆盖）
├── src/
│   ├── server/
│   │   ├── config.js          # 配置加载、层级合并、校验、P2P_* 环境变量映射
│   │   ├── auth.js            # HMAC 令牌签发/校验（v1.<payload>.<sig>）
│   │   ├── rate-limit.js      # 令牌桶限流器
│   │   ├── turn.js            # 临时/静态 TURN 凭证与 iceServers 组装
│   │   ├── rooms.js           # 房间/成员/历史/长轮询/踢人封禁/房主选举/清理器
│   │   ├── http-app.js        # 路由、鉴权中间件、CORS/CSP/安全头、静态服务
│   │   └── logger.js          # 结构化日志（text/json、级别）
│   ├── stun/
│   │   └── stun-server.js     # 独立 STUN 服务（CLI + 可编程 API，自测）
│   └── shared/                # 浏览器与 Node 共用游戏内核（经 /shared/ 静态暴露）
│       ├── constants.js       # 常量、格子/事件元数据
│       ├── rng.js             # 可复现随机数（mulberry32）
│       ├── board.js           # 5 张确定性棋盘生成
│       ├── items.js           # 12 种道具定义
│       ├── game-core.js       # 权威规则引擎（回合/事件/道具/小游戏结算/胜负）
│       └── minigames/         # 9 个小游戏模拟器 + 公共工具 + 注册表
├── public/                    # 前端（无构建步骤，原生 ES 模块）
│   ├── index.html
│   ├── styles.css
│   ├── config.js              # 运行时配置（apiBase，可被部署覆盖，不写死）
│   └── js/
│       ├── main.js            # 应用控制器：首页 / 大厅 / 派对视图 / 渲染循环
│       ├── net/{api,mesh}.js  # REST 客户端、PartyMesh（长轮询 + WebRTC 星型网 + 中继回退）
│       └── game/
│           ├── input.js       # 4 套本地键位 + 输入归一化
│           ├── local-session.js   # 本地同屏会话（核心 + 小游戏循环 + 机器人）
│           ├── online-session.js  # 线上房主/玩家会话（sync/mgsync/intent/mgInput）
│           ├── board-view.js      # Canvas 棋盘渲染（环形路径布局、棋子、陷阱）
│           ├── minigame-view.js   # 9 个小游戏的 Canvas 渲染器
│           ├── sfx.js             # WebAudio 合成音效（无资源文件，静音持久化）
│           └── events-text.js     # 事件 → 提示文案
├── .github/workflows/ci.yml   # CI：npm test + signaling:test + stun:self-test + build:site + e2e:browser + e2e:multi
├── scripts/
│   ├── build-site.mjs         # 打包静态站点到 deploy-site/（注入 apiBase）
│   ├── signal-test.mjs        # 信令端到端冒烟 CLI
│   ├── e2e-browser.mjs        # 双浏览器无头联机 E2E（CDP 驱动，可选）
│   └── e2e-multi.mjs          # 3 浏览器多人同房 + 观战 + 纯中继路径 E2E（CDP 驱动，可选）
├── tests/                     # node:test 测试套件（8 个文件，66 项）
├── docs/
│   ├── architecture.md        # 架构说明
│   ├── protocol.md            # HTTP API + 信令 + P2P 协议
│   ├── security.md            # 安全设计与部署检查清单
│   ├── deployment.md          # 部署（systemd / nginx / Docker / coturn / 静态托管）
│   └── game-design.md         # 玩法规则、棋盘、道具、小游戏、键位
├── deploy/
│   ├── coturn/turnserver.conf.example
│   ├── nginx.conf.example
│   └── pummel-p2p.service.example
├── Dockerfile / docker-compose.yml
└── package.json
```

---

## 配置速查

配置优先级：`config/default.json` ← `config/local.json`（不存在则跳过）← `P2P_CONFIG` 指向的 JSON 文件 ← `P2P_*` 环境变量。

常用环境变量（完整列表见 `docs/deployment.md`）：

| 变量 | 说明 |
| --- | --- |
| `P2P_HOST` / `P2P_PORT` | 监听地址与端口（默认 `0.0.0.0:8000`） |
| `P2P_SECRET` | 令牌签名密钥（≥ 8 字符，生产必填，建议 32+ 随机字节） |
| `P2P_RATE_LIMIT` | `0`/`false` 关闭限流（测试用），默认开启 |
| `P2P_TURN_URLS` / `P2P_TURN_SECRET` / `P2P_TURN_TTL_SEC` | coturn `turn:host:3478?transport=udp,` 等（逗号分隔）、共享密钥、凭证有效期 |
| `P2P_TURN_USERNAME` / `P2P_TURN_CREDENTIAL` | 改用静态 TURN 凭证（未设置 secret 时生效） |
| `P2P_STUN_URLS` | STUN 列表（逗号分隔） |
| `P2P_CORS_ORIGINS` | 允许跨域的前端来源（逗号分隔，如 `https://game.example.com`） |
| `P2P_CSP_CONNECT_SRC` | 追加到 CSP `connect-src` 的来源 |
| `P2P_TRUST_PROXY=1` | 位于反向代理后时按 `X-Forwarded-For` 识别客户端 IP |
| `P2P_MAX_PEERS` / `P2P_MAX_ROOMS` / `P2P_MAX_BODY_BYTES` | 房间人数上限（≤ 8）、房间数上限、请求体上限 |
| `P2P_STUN_PORT` / `P2P_STUN_HOST` / `P2P_STUN_FAMILY` | STUN 服务参数（family 4/6） |

---

## 测试

```bash
npm test
```

覆盖：配置合并与环境变量（config）、令牌签发/篡改/过期（auth）、令牌桶（rate-limit）、STUN 编解码与 IPv4/IPv6 绑定及限流（stun）、棋盘确定性（board）、信令全生命周期与安全（signaling：8 人上限、游标重放、`/api/session` 会话恢复与令牌校验、踢人封禁、房主迁移、密码房、临时 TURN、CORS、413/415、路径穿越、429）、规则引擎（game-core：移动/金币/事件/12 种道具含急冻怀表与磁力手套的护盾交互/小游戏结算/胜负）、9 个小游戏模拟器（minigames，含打地鼠与拔河交替点击优势的专项断言）。

可选的真实浏览器联机冒烟（不依赖任何 npm 包，使用本机 Chrome/Edge 的 CDP 协议）：

```bash
npm run e2e:browser            # 双浏览器：联机全流程 + 刷新恢复 + 触控 + 音效 + 回放；可用 CHROME_PATH=/path/to/chrome 指定
npm run e2e:multi              # 3 浏览器：观战中途加入 + 三人同房 + guest2 纯中继（?relay=1）全双工
```

它会在随机端口启动真实 `server.js`，拉起两个独立的无头浏览器实例（模拟两台机器），跑通：创建房间 → 邀请链接 `#room=` 自动预填 → 访客加入 → 双方大厅同步 → WebRTC DataChannel（或自动中继回退）→ 大厅聊天 → 房主开局 → 房主掷骰同步 → 访客点击掷骰经 `intent` 由房主权威结算 → 掷骰音效计数 → **访客对局中刷新**（`/api/session` 校验原令牌、`peerId` 不变、房主未转托管、状态一致、`hello → resendSync` 补发、DataChannel 重建）→ 小游戏覆盖层 / `mgsync` 推进 / 访客键盘输入到达房主并正确释放 / Canvas 实际绘制 → **390×844 移动端模拟**（虚拟方向键可见、无横向溢出、CDP 触摸 `touchStart/touchEnd` 经 pointer → virtual key → `mgInput` 驱动房主侧输入）→ **音效静音开关**（`localStorage` 持久化 + `aria-pressed`）→ **房主对局中刷新**（`/api/session` 保持 host 身份、`hostResume/resumeState` 从访客快照恢复棋盘与回合状态、玩家数据一致、无托管、`reset → 重新 offer` 重建 DataChannel、恢复后小游戏 `mgsync` 继续推进）→ 访客中途离开、房主端自动托管为机器人（托管）→ 房主中途离开、访客被提升为新房主并回到大厅 → 新房主重开、旧房主以访客身份重新加入并同步 → 踢人流程（被踢者回首页且同身份重进被 BANNED 拒绝）→ 本地同屏（2 人类 + 2 机器人）操作与回合推进 → 本地回放（记录帧、打开回放条、单步到下一帧并绘制棋盘、退出恢复实时视图）→ 全程无 JS 异常。

`npm run e2e:multi` 会拉起 3 个独立无头浏览器实例，覆盖两部分场景：**观战**（2 人开局后第 3 人通过 `?relay=1#room=` 中途加入 → 进入观战视图、标题显示「观战」、无操作控件、房主玩家数仍为 2、房主掷骰后观战端经中继收到最新快照）与 **三人同房 + 纯中继**（3 人赛前全部加入，3 名真人开局；guest2 强制 `forceRelay` 无任何 WebRTC 链路；通过真实 UI 轮转 host → guest1 → guest2 回合；guest2 掷骰 `intent` 经信令 relay 到达房主并生效，三方状态收敛；轮末小游戏 `mgInput`/`mgsync` 同样走 relay；小游戏结束后三方收敛到第 2 轮；全程无 JS 异常）。

---

## 文档索引

- [架构说明](docs/architecture.md)
- [协议（HTTP API / 信令 / P2P 消息 / 小游戏快照）](docs/protocol.md)
- [安全设计与检查清单](docs/security.md)
- [部署指南（Node / nginx / Docker / coturn / 静态托管）](docs/deployment.md)
- [游戏设计（规则 / 棋盘 / 道具 / 小游戏 / 键位）](docs/game-design.md)

## 已知边界

- 房间状态为单实例内存态：重启即清空；横向扩容需要粘性会话或外置状态存储（当前定位单实例）。
- 房主离开对局时不会迁移权威状态：其余玩家返回大厅，由新选举出的房主重新开局。房主**刷新**页面则会通过访客快照恢复对局，但需要至少一名仍在线且持有最近 `sync` 的访客；若对局中刷新时正在小游戏，该小游戏从 0 秒重新开始（棋盘与回合状态完整保留）；若没有在线访客（如仅房主 + 机器人）则回到大厅。
- 刷新恢复令牌只存在 `sessionStorage`（同标签页刷新有效，关闭标签即清）；若访客或房主直接关闭标签而不点「离开」，服务器会在 `peerStaleMs`（默认 45s）无轮询后清理该成员：期间房主端视为在线，访客超时后转为机器人托管；房主超时后按原逻辑触发 `host-changed`（其余玩家回大厅）。
- 无 TURN 且双方处于对称 NAT 时，WebRTC 直连会失败并自动退化为信令中继：功能可用，但小游戏输入延迟升高（建议生产配置 coturn）。在 URL 后追加 `?relay=1` 可强制该客户端跳过 DataChannel、全程用信令 relay（用于调试与 `npm run e2e:multi` 自动化验证）。
- 回放保存在各客户端会话内存中（最多 600 帧，随离开/新开局清空），仅用于本局复盘，不含导出/分享；回放帧以棋盘状态为主，不还原小游戏内的实时画面。
- 线上聊天与对局消息在直连时端到端经 DataChannel，不落盘；中继回退时会经过信令服务器的房间历史（内存，上限 `limits.maxHistory` 条）。