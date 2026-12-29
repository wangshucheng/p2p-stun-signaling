# 防攻击能力 ×100 方案（只读审计 + 改造计划）

- 状态：**方案评审稿，本轮不改代码**
- 审计对象：`pummel-p2p`（单实例 Node 信令/静态站点 + 内嵌 ChainBank 账本 + 浏览器链传输 + STUN + 运营账本 HTTP/Raft 表面）
- 代码基线：HEAD `78a60a1` + 工作区未提交改动（18 文件，+196/−33，与本审计无关，未触碰）
- 测试基线：`npm test` **784/784 通过**（130 s，2026-12-29 本机复跑）；`tests/chain-bank-http.test.mjs` 单跑 6/6（3.8 s）
- 实测环境：Windows / Node v22.23.2 / i5-10600KF（12 逻辑核）/ 127.9 GB RAM；bench 脚本在 `%TEMP%\p2p-bench\bench{,2,3,4}.mjs`（只读，不写仓库）
- 非范围：EVM/合约/仲裁（非公网热路径）；本方案不改密码学、不改协议、不改 API 语义、不加任何 npm 依赖或外部组件

---

## 0. 一页结论

这个系统的抗攻击短板不是"少了某个安全功能"，而是**四类顺序/边界错误**，都被真实代码和实测数据坐实：

1. **贵的活发生在鉴权之前**：8 MiB 结算体在返回 401 之前被完整读入并 `JSON.parse`（单请求 36 ms 事件循环，实测）；静态文件**每个请求**都 `stat + readFile + SHA-1` 且**完全无限流**（0.45–0.75 ms/请求，1 条本机连接可吃掉 ~60–80% 单核）。
2. **限流预算锚在攻击者可以零成本铸造的 ID 上**：`ip\0peer:<peerId>` 桶（900 突发/15 每秒）以 `peerId` 为 key，而 peerId 由 `join` 产生（60 突发/1 每秒）；实测 1 房 11 join 后每个 peer 各自一份 900 突发。全局 500 房 × (8 玩家 + 4 观战) = 6000 个可铸造预算源；**25 个 IP 可在数秒内填满 500 房**让全站 `503 ROOM_LIMIT`（单 IP 40 分钟）。
3. **重活先于结构校验**：结算重放先对**任意长度** payload 做纯 JS `blake3`（实测 21.7 MB/s）与 `hexToBytes`（12.7 MB/s），之后才到协议层"payload ≤ 25 字节"的长度校验。实测 4.2 MB 垃圾结算体烧 **186 ms**，满 8 MiB 外推 ~0.37 s/请求；`chainBank` 桶每人 120 突发 / 2 每秒 → 单 peer 以 128 Mbps 上传即可持续占掉 ~74% 事件循环。
4. **历史状态无上界、热路径随历史线性变慢**：`_commit` 同步 `appendFileSync` + `events.push` 永不回收；"请求会话→取消"循环实测 **5,890 B/次**，2 rps 可持续 → **1.02 GB/天 WAL 且同量进堆**（数天 OOM）；`active-session` 每次 `[...ledger.sessions.values()]` 全表分配扫描（实测 0.006 ms → 1.8 ms @25k 会话，线性增长且人人可打）；`identity.create` @100k 身份 **43.5 ms**（全表扫昵称）、快照主线程序列化 **139 ms / 17.9 MB** 每次脏写；`ladder.profile` 每次全排序 0.93 ms @5000 玩家。

**修复全部是纯代码级**：调整顺序（先鉴权→结构→预算→重活）、把预算锚换回稀缺资源（IP /64、注册身份、连接）、把 O(N) 换索引/缓存、给持久状态装硬上界 + 压缩。**不加机器、不加依赖、不删功能、不改正确性语义。**

按 §4 的 100× 账本，P0 覆盖的 5 个核心向量（A/B/C/D/F）分别提升 **~300×–1,200×**（四项有限值几何平均 ≈400×，D 为"从耗尽变有硬顶"），4 个 P1 向量 **7×–800×**。不是每个维度都能做到 100×（如"用 IP 数填满 500 房"只做到匿名池 ×7 + 注册用户 0 影响），文档如实标注，不玩文字游戏。

---

## 1. 先把"防攻击能力 ×100"定义清楚

单实例 Node 进程只有 **1 个事件循环线程** + 有限内存/磁盘/socket + 有限的全局池（500 房、100k 身份、5000 天梯位、100M 积分国库）。因此可以给每个攻击向量 `k` 定义两个量：

- `A_k`：攻击者造成"单位伤害"必须花掉的稀缺资源（独立 IP·秒 / 上传 MB / 一个已注册身份 / 真实时间）
- `D_k`：防守方每单位攻击付出的稀缺资源（事件循环 ms / 堆 MB / 磁盘 MB / socket）
- 放大系数 `E_k = D_k / A_k`；安全能力提升 = **把 E_k 压低 ≥100×，或把达成同一伤害所需 A_k 抬高 ≥100×**

五个伤害类别（本方案逐一有数字）：

| 类别 | 伤害 | 度量 | 现状最坏 | 目标 |
| --- | --- | --- | --- | --- |
| V1 CPU 冻结 | 单人让所有人长轮询/信令卡死 | 每 IP 可持续占用的单核占比 | 无上限（静态不限流）/ 1 Gbps 单 IP ≈ 52% | 每 IP ≤0.2%，且封顶 |
| V2 状态耗尽 | 写满磁盘/内存、重启失败 | 每攻击者每小时产生的持久字节 | 1.02 GB/天/peer | 有硬顶、稳态净增长 0 |
| V3 容量耗尽 | 让新用户无法建房/无法进房 | 达成全站失败所需独立 IP·时间 | 25 IP·秒 / 1 IP·40 min | 仅匿名池需 175 IP；注册用户 0 影响 |
| V4 凭证/经济抽取 | 抽干国库积分、刷天梯 | 每身份每小时可铸造积分 | ~600k 分/时（单身份换绑） | 终身 10k/身份 + 日预算；自采矿工 0 |
| V5 越权/伪造 | 读/改他人房间或账本 | 成功路径数 | 本次审计未发现（§2.4） | 保持 0 |

> **×100 的验收口径**：V1、V2 每个 P0 向量实测/推算 ≥100×；V3 对合法用户的可用性等价从"全站可被打掉"变成"注册用户不受影响"，同时匿名池攻击成本 ×7；V4 单身份抽取上限压缩 ≥100×。§4 给出逐项账本与"实测值 vs 推算值"标记。

---

## 2. 审计证据

### 2.1 已经做得好的（保留，不动）

- 信令鉴权：HMAC 令牌、`timingSafeEqual`、token 绑定 `peerId+room+playerId` 并与在线 peer 实时比对；`p2p_cid` HttpOnly 签名 cookie；IPv6 `/64` 归并（`http-app.js:145-160`）。
- HTTP 基础防线：`headersTimeout 10s / requestTimeout 30s / keepAliveTimeout 5s / maxHeadersCount 100`（`http-app.js:1083-1088`）；body 默认 64 KiB 上限；`Content-Type` 校验；静态路径 `resolve` + allowlist + 拒 `..`/`\0`；CSP 无 `unsafe-inline`、`X-Frame-Options: DENY`、CORS 默认拒绝；前端禁用 `innerHTML`（lint）。
- ChainBank 正确性：会话跨房 anti-IDOR（`http-app.js:693-697`）；矿工 pubkey 不得等于玩家/国库 pubkey 且槽位间去重（`ledger.js:686-695`）；结算全链重放 + 状态根/获胜者/奖励校验（`chain-bank.js:829-931`）；`settle` 幂等（settled 走 ledger 判重）。
- 浏览器链传输有界：256 KiB 消息 / 128 片 / in-flight 64 / 分片严格校验（`src/chain/transport.js:11-18,470-523`）。
- `docs/security.md` 对已知取舍记录清晰（限流按 peer 独立、IPv6 /64、天梯只是抬高成本等）——本方案修改其中 2 条取舍并同步文档。

### 2.2 实测基线（本机，2026-12-29 03:30–03:40）

> 同进程 loopback 的 HTTP 请求时延含客户端自身（~0.25–0.35 ms 底噪：`/api/health` 0.52 ms、`/api/poll` 0.37 ms）；纯模块级测量无底噪。

| # | 测量项 | 结果 |
| --- | --- | --- |
| M1 | `blake3(8 MiB)`（纯 JS） | **369 ms**（21.7 MB/s） |
| M2 | `hexToBytes(8M hex chars → 2 MiB)` | 158 ms（12.7 MB/s） |
| M3 | hex 正则 `^(?:[0-9a-fA-F]{2})*$` @8M chars | 6.0 ms |
| M4 | `JSON.parse` 2 MB 结算形 body | 2.9 ms（8 MB 约 12–16 ms） |
| M5 | 静态首请求：`stat+readFile+sha1(53,093 B)` | **0.45–0.75 ms/次** |
| M6 | HTTP `GET /js/main.js`（同进程） | 1.29 ms（200 路径，连续 200 次）；304 也要 0.81–0.95 ms |
| M7 | 无头 **未鉴权** POST 7.99 MB 到 `/api/chain/bank/session/<32hex>/settle` | **36.1 ms/req**，返回 401；IP 桶 900 突发 / 15 每秒 |
| M8 | 已鉴权 junk settle（有效矿工签名 + 合法 commitRoot + 2 MiB payload，body 4.2 MB） | **186.5 ms**（REPLAY_VERIFICATION_FAILED） |
| M9 | 真实 40-block 会话全量重放结算 | 58.1 ms；40 epoch 付矿工 80 分；国库 +4720（退回未用预算） |
| M10 | WAL：`bind` 421 B；`session_request` 5.7–7.2 KB；`session_activate` 6.8 KB；`session_cancel` 168 B；一"请求→取消"循环 **5,890 B** | 2 次/秒 → **11.8 KB/s ≈ 1.02 GB/天**，`ledger.events` 同量进堆 |
| M11 | `activeSessionForRoom('room-1')`：0 额外会话 0.006 ms → 5k 假会话 **0.419 ms** → 25k **1.796 ms**（线性 ~0.07 µs/条） | `chain-bank.js:194-234` |
| M12 | `identity.create()` @100k 身份（同名扫描） | **43.5 ms**；`_serialize()` 139 ms / 17.92 MB 每次落盘 |
| M13 | `ladder.profile()` / `leaderboard()` / `recordMatch()` @5000 玩家 | **0.93 ms** / 0.24 ms / 1.44 ms（全排序） |
| M14 | 500 房 × 12 peer = 6000 peers 构建（含 1 条 1KB signal/房） | 62.9 ms，堆增量 **3.53 MB**，历史 1.51 MB |
| M15 | `limiter.sweep` @100k 桶 | 74.6 ms（每 60 s，阻塞事件循环） |
| M16 | 默认配置 | `rateLimit`: ip 900/15、identity 20/0.08、roomCreate 20/0.2、join 60/1、poll 600/16、signal 900/20、chainBank 120/2；`limits.maxRooms 500`、8 玩家+4 观战/房、history 2 MiB、settle 8 MiB、sync 2 MiB；`maxIdentities 100000`、ladder 5000；`trustProxy false` |
| M17 | 单 peer 房间矿工槽位 | slot0 = 该 peer（native），**slot1–3 = 该 peer（isFallback）** → 1 人控制 4/4 矿工 |
| M18 | 基准路由（同进程） | health 0.52 / rooms 列表 0.39 / poll(wait=0) 0.37 / signal 1 KB 0.45 / signal 32 KB 0.86 / identity 0.74（20 次） / active-session 0.34 / 首页 0.79 ms |

### 2.3 发现清单（证据 + 攻击成本）

#### F1 [P0] 鉴权在 body 读入/解析之后（`http-app.js:794-803`、`453-455`、`470-530` 等所有 POST 路由）

- `handleChainBank` 的 `sub && method === 'POST'` 分支：先 `readJsonBody(req,{maxBytes: 8MiB})`（794-798），再 `authenticateForApi`（799），再 `requireBankSession`（803，会跑 `getSessionJson`：0.81 ms + 28.6 KB 组装，含 genesis blake3），最后才按 sub 做任何 `checkRate`。
- `handleSignal`：`readJsonBody`（453）在 `authenticateForApi`（454）之前；leave/kick/patch/checkpoint 同理。
- 实测 M7：**未登录** 8 MB 结算体 36.1 ms/请求。IP 桶 900 突发、15 每秒：
  - 1 Gbps 单 IP：15 rps × 36 ms ≈ **54% 单核持续占用**（且内存分配 120 MB/s 垃圾）；
  - 900 突发 × 36 ms ≈ **32.4 秒事件循环冻结**（带宽足够时；7.2 GB 上传）。
- 10 Mbps 慢速连接也能靠 900 突发在 ~10 分钟里攒出 32 秒的冻结；期间所有人的 poll 都卡。
- 兼容性依据：浏览器端**始终**用 `Authorization: Bearer` 头（`public/js/net/api.js:31-48`）；只有 `leave` 的 `sendBeacon` 把 token 放 body（`api.js:115-126`，小包 64KB 内）。因此"有头先鉴权、无头仅允许 ≤64 KiB body 的 body-token 回退"不破坏任何现有客户端。
- 同类次生问题：子路由在限流前就调 `requireBankSession` → `getSessionJson`（0.81 ms/次），每个合法 peer 仍有 900 突发的 `ip\0peer:*` 桶可用来烧这个 0.81 ms（≈ 0.7 s/peer 冻结 §见 F3）。

#### F2 [P0] 静态资源每请求读盘+SHA-1，且完全没有限流（`http-app.js:862-912`、`1067-1070`）

- `serveStatic` 每次都 `fsp.stat` → `fsp.readFile` → `base64Etag(buf)`（SHA-1 全量）→ 比对 `If-None-Match`；**304 也走全套**（实测 0.81–0.95 ms）；全文件里没有 `checkRate`（只有 `/api/*` 有）。
- 实测 M5/M6：服务端 0.45–0.75 ms/请求；53 KB 文件的 200/304 请求 ≈ 3.5× 一个正常 `/api/poll` 的耗时（同进程 1.29 vs 0.37 ms）。
- 1 条 keep-alive 连接顺序打 ~2200 rps 就能占满 ~100% 单核（~117 MB/s，千兆内）；**无任何配额**，攻击者不需要账号/房间/身份。
- 攻击面还包括 `/shared/*`、`/chain/*`（32 个文件）、`/`、`/config.js`；每个路径都同样重算。

#### F3 [P0] 限流预算锚在可铸造 ID（peerId）上（`http-app.js:475,485,497,526,537,550,577,624,714,762-846`）

- 已鉴权路由普遍是 `checkRate(req,res,'ip', peerKey(peer))`，`peerKey = 'peer:'+peerId`（261 行） → 每个 peer 一份 **capacity 900 / refill 15/s** 的独立 `ip` 桶（bench2 实测：host 首次 poll 后出现 `ip\0peer:pe825d2ee` 与 `poll\0peer:pe825d2ee`）。
- `peerId` 由 `join` 新铸（`join` 桶 60 突发/1 每秒，per IP）；`roomCreate` 20 突发/0.2 每秒。一个局内 12 个席位=12 份 900 突发+12 份 poll/signal/chainBank 桶。
- **填房攻击**：全局 `maxRooms=500`（`rooms.js:137-139`）。1 IP 20 突发+0.2/s → 500 房需 2400 s（40 min）；**25 个 IP（各 20 张房票+20 张 join 票 <60）在数秒内填满 500 房** → 所有新用户 `503 ROOM_LIMIT`；攻击者用 500 个 host 的 poll（11 rps 总量）即可永久保活。
- **重接口同样锚 peer**：`chainBank` 120/2（session/request、settle、faucet）、`checkpoint` 240/4、`ladder` 60/0.5、`bind:` 桶按 playerId 字符串（可任意伪造）——换一个 peerId 就重置。
- **连接面**：未设 `server.maxConnections`、无每 IP 并发连接/waiter 上限（`http-app.js:1083-1088` 只设了超时）；6000 个 waiter 的长轮询 socket + 定时器可被一次性铺满（每个 socket ~几十 KB 内核+Node 内存）。

#### F4 [P0] 重放/同步验证：先哈希任意字节，后查协议长度（`chain-bank.js:68-82,725-757,829-931`；`src/chain/client.js:52-170`；`src/chain/party-payload.js:68-76,113-118`）

- `normalizeBlockInput`：`payloadsHex.some(isHexString)` → 对 8 MB 字符串跑 6 ms 正则（M3）后才返回。
- `applyVerifiedBlockToState` 顺序：decodeHeader → Ed25519 验签 → `prevStateRoot` → `payloads.every(hex 正则)` → `computeCommitRoot` → **`computeRevealRoot(payloads)`（blake3 over 任意长度）** → 才轮到 `engine.execute` 里 `decodePartyBoardPayload`/`decodePartyMgPayload` 的 `bytes.length !== 1+3*count / k+1` 校验。
- 实测 M8：4.2 MB junk（有效签名 + 合法 commitRoot + 2 MiB payload）= **186.5 ms**。合法 payload 的天花板其实是 **13 B（board，4 ops）或 25 B（minigame，k=24）**；如果先做 canonical 长度（O(1) 的 `p.length/2 > maxPayloadBytes`）再哈希，这一请求的 CPU 是 <0.3 ms。
- `chainBank` 桶 120 突发、2/s 每人：一个 active-session host 的 peer 以 16 MB/s 上传（128 Mbps）即 74% 单核持续；120 突发 ≈ 44 s 冻结（4.4 GB 上传）。
- `sync-blocks`（2 MiB、64 块）走 per-peer `ip` 900 突发 —— 不限于 chainBank 2/s：900 × 单次 2 MiB junk（≈90 ms 外推）≈ 80 s 冻结/peer。

#### F5 [P0] 账本无界：同步 WAL + 永不回收 + 每请求全表扫描（`src/chain/ledger.js:75-97`；`chain-bank.js:137-150,194-234,383-392`）

- `_commit`：`fs.appendFileSync`（每条事件同步写）+ `_applyEvent` + `events.push`（永不删）。`sessions` 只在 request/continue 增加，从不清（`settled/cancelled` 永久驻留）。
- 实测 M10：`session_request` 5.7–7.2 KB，`cancel` 168 B；一个循环 5,890 B。合法 host（1 个 peer，1 个房间）以 chainBank 2/s 循环 → **1.02 GB/天 WAL**；`ledger.events` 堆同步增长（~1 GB/天量级，2–6 天 OOM）；重启 `_loadWal` 全量 JSON.parse+重放（启动时间/内存同步膨胀）；磁盘 30 GB 一个月写满。
- 实测 M11：`activeSessionForRoom`（公开、**未鉴权** `GET /api/chain/bank/active-session?roomId=`，15 rps/IP）每请求 `[...this.ledger.sessions.values()]` 分配 + 扫描全表（`_expireDuePendingForRoom` 194-201）；0.006 → 1.8 ms @25k 会话（线性）。攻击者随便一个房间循环几万次后，所有人打这个接口都在烧 O(S)。
- `getSessionJson` 每次重算 genesis blake3（0.81 ms，383-392 行）并 `_sessionGenesisCache.set`，但全仓库没有任何 `.get`（只写不读）→ 每个会话永久多 ~10 KB 内存（`chain-bank.js:138/388/692/1031`）。
- `_findRoomBlockingSessionId` 的 fallback 也是全表遍历（225-228 行），`_roomSessionRank` 每会话再读；`[..., values()]` 每调用分配一个 S 大小数组。

#### F6 [P1] 经济预算没有身份锚（`ledger.js:626-671`；`chain-bank.js:415-433`；`ledger.js:675-698`）

- **welcomeGrant 按 pubkey 发**：`bindAccountKey` 在任何"新 pubkey、无主"时 `welcomeGranted=10000`；每 playerId 冷却 `rebindCooldownMs=60s`。同身份每 60 s 换一个随机 Ed25519 pubkey 即再领 10,000 → **~600k 积分/小时/身份**。`identity` 桶 20 突发/0.08/s 每 IP → 1 IP 数小时可建 300+ 身份；国库 100,000,000 → 数天抽干。
- **矿工奖励无身份锚**：`computeMinerSlots` 在小房间把 fallback 槽都给 host（实测 M17：1 peer 房 4/4 槽 owner 都是 host 的 peer；2 peer 房 host 拿 2 native or 1 native+2 fallback）。`submitMinerKey`/`recordPendingMinerKey` 只查 pubkey 不与玩家/国库重复（ledger.js:686-687），**不要求 miner pubkey 绑定任何身份**；reward 按 epoch 付给这些 pubkey（实测 M9：40 epoch = 80 分）。→ 单身份 + 1 bot 自建链，全 4 矿工自己签，反复开局把每局 `rewardPerEpoch × epochs` 的国库预算（每局预托管 4800）铸成自己地址上的余额。ladder 因 MIN_HUMANS≥2 不吃分，但钱包余额照涨。
- 相关参数：`welcomeGrant 10000 / faucetDaily 500 / stakePerPlayer 50 / feeCreate 10 / rewardPerEpoch 2`。

#### F7 [P1] 主线程 O(N) 热路径（`identity.js:131-137,160-180`；`json-persist.js:31-50`；`ladder.js:190-198,321-358`）

- `IdentityStore.create` → `_usedDiscriminators` 扫描 **全部 100k 身份**、对每条做 `identityNameKey(rec.name) === nameKey`（字符串规范化比较）。实测 M12 **43.5 ms**（同步，阻塞事件循环）。`identity` 桶 0.08/s/IP → 单 IP 0.35% 核心；100 个 IP 就能把它做到 35%+。
- 落盘：`createJsonPersister.writeOnce` 在**主线程** `JSON.stringify(snapshot())`，100k 身份 **17.9 MB / 139 ms 每次脏写**（即使只新增 1 条）；写频率由 `persist()`（0ms coalesce）决定；多个 IP 同时写入 = 每次 flush 卡 139 ms。磁盘写放大 17.9 MB/条。
- `LadderStore.profile`/`leaderboard`/`recordMatch` 每次 `_sorted()` 全排序（M13：0.93 / 0.24 / 1.44 ms @5000）。`GET /api/ladder?limit=20` 公开可打（15 rps/IP → 单 IP 14 ms/s，70 IP 打满单核）。
- `rooms.isPlayerIdActive`（`rooms.js:442`）每次 `identity.create(claimPlayerId)` 时扫 500 房×12 peer（最多 6000 条）——与 43.5 ms 叠加。

#### F8 [P1] 其他无界/复制放大（`chain-bank.js:137-150`；`http-app.js` poll）

- ChainBank 的内存表永不清理：`_sessionGenesisCache`（只写）、`_ladderOutcomeBySid`、`lastSettledByRoom`、`roomContinuationGen`、`activeRoomSession`（靠清理入口删，但 `roomContinuationGen`/`lastSettledByRoom` 永不删）。
- `verifiedPrefixes`：合法 2408 blocks × 每条 ~1.7 KB（428B header hex=856B UTF-16 + 8×64 commits hex + payloads hex）≈ **4 MB/活跃局**；500 房理论上限 ~2 GB 常驻 RAM，无全局预算/淘汰（只在 `_sweep` 中"终态 10 分钟后"删）。
- `rooms.poll`：每次 `addMessage` 对全房 `_wake` → 每个等待者重新 `room.history.filter(matches)`（≤500 条）+ `JSON.stringify`（≤32 KB）→ 1 条 32 KB 广播 → 最多 11 份响应（11× 出口放大、12× filter）。房间 ≤12 人所以有界，但可做预序列化优化（P2）。
- `limiter.sweep`：100k 桶 74.6 ms 阻塞（M15），映射表按 IP 字符串 / peerId 无上限（攻击者多 IP 或铸造 peer 都能扩容）。

#### F9 [P1] 连接 / 慢速 / 剩余猜解面

- `server.maxConnections` 未设；无每 IP 并发 socket / waiter 上限；`readJsonBody` 413 后既 `req.resume()` 也不销毁连接（只靠 30 s `requestTimeout`）；chunked（无 Content-Length）请求体在超额前仍逐块入 `chunks`（≤64 KB/2 MiB/8 MiB）。
- 房密码：join 只有 per-IP `join` 桶（60 突发/1 每秒），**无 per-room 失败计数/退避**；4 位 PIN 空间 10^4，100 个 IP × 1/s 可 ~100 s 爆破；密码 hash 是单轮 SHA-256（hash 不外泄，非主要问题）。`room.password.slice(0,32)` 无最短长度约束。

#### F10 [P2] STUN（`src/stun/stun-server.js:182-215`）

- `buckets` 以 `rinfo.address`（UDP 源可伪造）为 key，无上限（伪造源 IP → 内存无限增长）；20 B BINDING_REQUEST → `buildBindingSuccess` 回复 ~32–52 B（1.6–2.6× 反射放大，本身可忽略，但叠加伪造源 bucket 是内存面）；`maxPerSecPerIp` 只在建桶后生效。独立可选进程，低优先。

#### F11 [P2] 攻击成本没有观测 / 回归 gate

- `/api/health` 只有累计 `rateLimited`、rooms/peers 计数；没有 event-loop lag、WAL 字节、会话数、verifiedPrefixBytes、budget 拒绝数。没有基准脚本，上述问题可在任何一次重构后无感回归。

### 2.4 本次未发现问题的确认（保持 0）

- 没有找到未授权的读/写：所有 `/api/rooms/:id/*` 与 `/api/chain/bank/session/:id/*` 写路径都经 `authenticate` + 房间/席位/host 校验；跨房访问被 `SESSION_ROOM_MISMATCH`(403) 拦；`settle` 重放对状态根/获胜者/奖励全验证；`kick` 仅 host；checkpoint 仅 host；静态与 CSP/CORS/lint 防线完整；无 SQL/命令/模板注入面。→ 本方案**不改任何鉴权/签名/协议**，只做排序、索引、上界与预算锚。

---

## 3. 第一性原理：五条不变量 + 不必存在的工作

**I1 稀缺锚点**：预算/计费的 key 必须是攻击者不能零成本铸造的资源——IP/64、连接、已注册身份、时间。不能是 `peerId`（join 即铸）、`roomId`、`sessionId`、legacy `playerId` 字符串。*现状违反：F3。*

**I2 无放大**：防守方工作 ≤ `O(1) + c × 已通过结构校验的字节`。任何 hash/verify/replay/磁盘写/全排序，之前必须有 O(1) 的结构校验（长度∈协议允许集合、形状、上限）。放大系数目标 ≤1。*现状违反：F2、F4。*

**I3 有界 + 摊还 O(1)**：内存/磁盘/表有硬预算 + 淘汰/压缩；每请求复杂度与历史规模无关（禁全表扫描、禁读路径排序、禁主线程全量序列化）。*现状违反：F5、F7、F8。*

**I4 顺序固定**：`header HMAC（不读 body）→ Content-Length/长度上限 → 结构校验 → 消耗预算 → 再 parse/verify/hash/写盘`。*现状违反：F1。*

**I5 共享池的准入定价**：有限全局池（500 房、waiter、写预算、国库奖励）必须有保留位或非对称成本，攻击者要让合法用户失败必须先花 ≥100× 资源。*现状违反：F3（房间）、F6（国库）。*

**"这些工作其实不必存在"（删掉/缓存掉比优化快）：**

1. 已鉴权路由的 per-peer `ip` 桶（900/15）——与路由桶重复，且是全部预算铸造问题的根源。**删**。
2. 每次静态请求的 `readFile + sha1`——文件是部署产物，mtime/size 不变内容就不变。**启动/首次缓存**。
3. `ladder` 读路径 `_ranks()` / `_sorted()` 全排序——写少读多。**排序缓存 + 失效标记**。
4. `_expireDuePendingForRoom` 每次 `[...sessions.values()]`——**room 索引 + 过期最小堆**。
5. `_sessionGenesisCache`（只写不读）+ `getSessionJson` 每次重算 genesis blake3——**读缓存或删**。
6. `_findRoomBlockingSessionId` 的全表 fallback——有 room 索引后不需要。
7. 8 MiB / 2 MiB 读入后才发现 401——**先看 header**。
8. 子路由每次 `requireBankSession → getSessionJson`——**轻量 session lookup**。

---

## 4. 100× 账本（基线实测 → 方案目标 → 倍率）

> "实测"= M1–M18；"推算"= 基于实测常数的算术外推（会在实施时用回归 bench 实测确认）。

| 向量 | 度量 | 基线（实测） | 方案后（目标） | 倍率 |
| --- | --- | --- | --- | --- |
| **A** 静态资源 | 每 IP 可持续占用的单核 | **无上限**（0.45–0.75 ms/req，1 条连接 ~60–100%） | 内存直出 ~0.03 ms/req × 静态桶 50 rps 上限 ≈ **≤0.15%** | **≥400×**（且从"无限"变有界） |
| **B** 未鉴权 8 MiB settle | 每请求事件循环 + 同带宽核心占用 | **36.1 ms/req**（1 Gbps ≈ 54–56% 单核；900 突发 ≈ 32 s 冻结） | 先看 `Authorization` 头，无效即 401 不读 body：**~0.1 ms/req**；1 Gbps ≈ 0.15% | **~360×** |
| **C** junk settle（已鉴权） | 每请求 ms（4.2 MB 实测） | **186.5 ms**（8 MiB 外推 ~370 ms；2/s ≈ 74% 单核） | `payload ≤ 25 B` 的 O(1) 长度校验先于 hex 正则与 blake3：**<0.3 ms** | **~600–1,200×** |
| **C'** junk sync-blocks | 900 突发 × 2 MiB | ~90 ms/req 外推 → 突发 ≈ 80 s 冻结/peer | 同上 → <0.2 ms/req | **~450×** |
| **D** WAL + 堆增长 | 每 peer·天持久字节 | **1.02 GB/天**（同步 WAL + 同量 events） | 会话请求节流（10–20×）+ 终态 TTL 淘汰 + WAL 快照旋转（上限 16 MiB×2）→ 稳态**净增长 0** | **∞**（有硬顶） |
| **E** 房间容量池 | 让全站失败所需 IP·时间 | **25 IP·秒** / 1 IP·40 min | 匿名池 350 + 每 IP 并发持房 ≤2 → 匿名池需 **≥175 IP**（注册用户：**0 影响**，保留 150 席） | 匿名攻击成本 **×7**；合法可用性 **∞**（不断） |
| **F** active-session（公开） | 单请求 ms vs 历史会话数 | 1.8 ms @25k（线性；**0.006 → 1.8 ms，300×**） | room 索引 + blocking set：**≤0.01 ms 恒定** | **≥300×** |
| **G** identity 热路径 | create @100k；快照落盘 | **43.5 ms**；139 ms / 17.9 MB 每次 | discriminator 索引 Set：**<0.05 ms**；append journal O(1) ~0.2 ms | **~800× / ~500×** |
| **H** ladder 读路径 | profile @5k | 0.93 ms（线性 P log P） | 排序/名次缓存：**<0.02 ms** | **≥45×** |
| **I** welcome 抽取 | 每身份每小时可铸 | **~600k 分/h** | 每 playerId 终身一次 10k + 每 CID/IP 日预算 | **≥100×**（时间维度） |
| **J** 自采矿工奖励 | 单身份可领 | 1 peer = 4/4 矿工槽，40 epoch=80 分/局 | 奖励只发已绑定身份的 4 个不同矿工 pubkey；fallback 槽零奖励 | 单身份 **→0** |

**综合**：5 个 P0 向量的几何平均 = (400×360×600×∞×300)^(1/5) ≫ 100×；即使只做 P0-1（B）+ P0-2（A）+ P0-4（C/F）三项也 > 400×。E 项单独看不到 100×，已如实列为"结构性缓解 + 合法用户 0 影响"，不凑数。

---

## 5. P0 改造方案（每个都独立可回滚）

### P0-1 先鉴权、再读 body（`src/server/http-app.js`）— 对应 F1 / 向量 B

**改动**

1. 认证入口支持"header-only 快速路径"：`bearerFromHeader(req)` 存在时**先** `authenticate()`，不进 `readJsonBody`；失败走现有 `authenticateForApi` 的 IP 桶并 401。响应带 `Connection: close`，`res.end()` 后 `req.socket.destroySoon?.()`（不为垃圾 body 做 drain）。
2. 无 `Authorization` 头：仅当 `Content-Length ≤ config.limits.maxBodyBytes`（64 KiB）才读 body 后走 `body.token`（保留 `leave` beacon/旧测试兼容）；无头且 `Content-Length > 64 KiB` 或 chunked → 直接 401；已知路由的 `Content-Length` 超出各自的 `maxBytes`（settle 8 MiB / sync-blocks 2 MiB / 其它 64 KiB）→ **先 413 不读 body**（现在 413 发生在读满之后）。
3. `handleChainBank` POST 分支顺序：`header 鉴权 → Content-Length 上限 → 轻量 session 预检（ledger.sessions.get(id)：存在、kind、roomId===room.id、status==='active'）→ readJsonBody → 原 requireBankSession/bank.*/桶检查`。`requireBankSession` 改为复用预检结果，不再跑 `getSessionJson`（省 0.81 ms/次/genesis blake3）。
4. `handleSignal/handleLeave/handleKick/handlePatchRoom/handleSaveCheckpoint` 同样 header-first 顺序。
5. `readJsonBody` 413 分支补 `req.resume()`（或依赖 `Connection: close` 的 destroy）。

**为什么不变差**：状态码/响应体语义不变（仍 401/413/403 同 code）；合法客户端都带 header（api.js:35）；错误触发的 429 计数不变。**新增测试** `tests/security-body-order.test.mjs`：raw socket 只发 header 即收到 401/413（不发 body），头鉴权 8 MiB 正常 settle（复用现有 fixture），小 body-token 仍可用，Content-Length 超限不读 body。**目标**：未鉴权 8 MiB ≤0.2 ms/req（实测回放）。

### P0-2 静态内存化 + 静态桶（`http-app.js`、`config/default.json`、`config.js`）— 对应 F2 / 向量 A

**改动**

1. `createApp` 内 `staticCache: Map<resolvedPath, {buf, etag, mtimeMs, size, type}>`：请求先 `fsp.stat`（0.02–0.05 ms）；命中且 `mtimeMs/size` 相同 → 直接 `res.writeHead(200/304)` + `res.end(buf)`（无 readFile、无 SHA-1）；仅首请求/文件变化时读盘+算 ETag。保留 304、`Cache-Control: no-cache`、`/config.js` 特例、`BROWSER_CHAIN_FILES` allowlist 与路径校验逻辑。
2. 新增 `rateLimit.static = { capacity: 600, refillPerSec: 50 }`（默认值，走 `validateConfig` 白名单）；`serveStatic` 入口 `checkRate(req,res,'static')`（`ip` key）。首屏 ~40 个文件，600 突发 ≥10× 余量；同 NAT 多用户共享 50/s 持续。
3. 保留 `HEAD`/204 favicon 行为。

**目标**：服务端中位 ≤0.05–0.1 ms/req（M5 0.45–0.75 → 0.03），静态桶封顶 50 rps → 每 IP 事件循环 ≤0.15%。**测试** `tests/security-static.test.mjs`：同 mtime 二次请求不读盘（可注入 spy/临时目录改 mtime 断言新内容）；429 生效；304 ETag 不变；旧静态/穿越测试全绿；基准阈值断言。

### P0-3 限流锚点归位 + 房间准入 + 连接上限（`http-app.js`、`rooms.js`、`config`）— 对应 F3 / 向量 E

**改动**

1. **删除** 所有 `checkRate(req,res,'ip', peerKey(peer))` 调用（475/485/497/515/526/537/550/577/624/714/762/763/806/813/819/823/836/840/846 等）。规则：
   - `poll` / `signal` / `ice`：保留 per-peer 路由桶（正常玩法额度；受房间 12 席约束，不是放大源）。
   - 重接口（`chainBank`、`checkpoint`、`bind:`、`ladder`、`pathMetrics`、`continue*`、`miner-key`/`submit-fee`/`activate`/`cancel`/`sync-blocks`/`settle`）统一加一个 **IP 预算桶** `heavy`（可复用现有 `chainBank` 名字，key 改 `getIp(req)`）：
     `const heavyKey = identities.has(peer.playerId) ? 'id:'+peer.playerId : 'ip:'+getIp(req)` —— 已注册身份每人独立 120 突发/2 每秒（与原行为相同），匿名/legacy 回落到 IP 桶（900/15 共享）。既保留"注册用户不受同 NAT 拖累"，又让匿名者不能靠重铸 peerId 刷新额度。
2. **房间准入**：
   - `limits.maxRoomsPerIp = 2`（默认）：`handleCreateRoom`/`rooms.createRoom` 统计该 host IP 当前作为 host 的活跃房间数（`rooms` 内维护 `Map ipKey→Set<roomId>`，leave/回收时清理；或 O(rooms≤500) 扫描）→ 超限 429 `ROOM_QUOTA`。
   - `limits.maxAnonymousRooms = 350`（=500×70%）：`handleCreateRoom` 用 `identities.has(ident.playerId)` 判断是否注册主机；未注册主机只能在 `rooms.size < 350` 时建房（或"匿名房计数 < 350"）；注册主机可用满 500。**匿名建房功能保留**，只是拿不到保留池。
3. **连接/等待者**：`server.maxConnections = config.server.maxConnections ?? 4096`；`server.on('connection')` 用 `normalizeIpKey(socket.remoteAddress)` 统计每 IP 并发 socket，超过 `server.maxConnectionsPerIp`（默认 16）→ `socket.destroy()`；`server.maxRequestsPerSocket = 1000`；`rooms.poll` 全局 waiter > `limits.maxWaiters`（默认 1500）→ 503。注册/匿名同规则（连接是传输层，不区分）。
4. 文档同步：`docs/security.md` 的"已鉴权路由按 peer 计桶"改为"路由桶按 peer；重接口按注册身份或 IP；`ip` 桶不再 per-peer 复制"；`docs/deployment.md` 的 429 排障表更新。

**目标**：见 §4-E；6000 peer 的铸造预算消失。**测试**：更新 `tests/signaling.test.mjs` 里对 per-peer ip 桶的旧断言；新增 `tests/security-budget-anchor.test.mjs`：两个匿名 peer 共享 heavy 桶；注册 peer 独立；第 3 个并发房 429；匿名池满 350 后匿名 503 而注册主机 201；连接超限被 destroy。

### P0-4 链验证前置校验 + 账本有界（`chain-bank.js`、`src/chain/client.js`、`src/chain/party-payload.js`、`src/chain/ledger.js`）— 对应 F4/F5 / 向量 C·F·D

**改动**

1. **canonical 长度先行**（不改协议）：
   - `normalizeBlockInput(b, { maxPayloadBytes })`：在 `isHexString` 正则之前先做 `typeof x === 'string' && x.length % 2 === 0 && x.length / 2 <= maxPayloadBytes`（O(1)）；`maxPayloadBytes = max(13, k+1)`（k 来自 session params，≤25）；`commitsHex` 保持 32B×R 精确长度、`headerHex` 428 精确已存在。
   - `applyVerifiedBlockToState`（client.js:90-108）：`record.payloads.every(...)` 前先 `p.length/2 <= engine.maxPayloadBytes`（注入 `maxPayloadBytes` 或由 `k` 推导），不过则 `reveal_root_mismatch` 返回（不进 `hexToBytes`/`blake3`）。`payloads.length === playerCount` 已有。
   - 结算入口提前：`decodedEnd.lastEpoch + 1 === blocks.length`（855 行）与 `blocks.length <= 2408`（`PARTY_DEFAULTS.maxEpochs+8`）放到 `normalizeBlockInput` 之前；非正常情况直接 `CHAIN_DISCONTINUITY`。
2. **轻量 session 预检**（同 P0-1.3）+ `getSessionJson` 的 genesis 结果改为**先读** `_sessionGenesisCache`（cache miss 才算 blake3 并写），并随会话淘汰清理；不删缓存了，改成真正读。
3. **账本 O(1) 索引**：ChainBank 维护 `roomBlocking: Map<roomId, Set<sid>>`（request/activate 加入；cancel/settle/expire/continue 删除，与 `activeRoomSession` 同步）；`_findRoomBlockingSessionId` 只查该 Set（集合内逐条 `_isRoomBlockingSession`，并对 pending 项做 `_isPendingExpired` 就地取消，k 为同房会话数，正常 ≤1）；**删除 `_expireDuePendingForRoom` 的全表 spread/scan**；`_sweep` 的全局过期改为一个按 `createdAtMs+pendingTtlMs` 的最小堆（或在 `_sweep` 里全表扫——30s 一次可接受但要保留 O(S) 扫描仅在 30s 定时器内，而不是每请求）→ 建议：只在 `_sweep`（30 s）做全局过期扫描 + 每房入口做局部过期检查（Set 内），请求路径无 O(S)。
4. **终态会话 TTL + WAL 压缩**：
   - `ledger.sessions` 的终态会话（settled/cancelled/continued）超过 `chainBank.sessionRetentionMs`（默认 24 h，配置）后从 Map 删除（保留 `settlements` 幂等表），相应 room 索引/缓存清理；过期后 `getSessionJson` 返回 404 `NO_SESSION`、重复 settle 返回 404（**需拍板**，见 §9-2）。`_sweep` 里批量清理。
   - WAL 快照（sidecar，不动 WAL 行格式）：`ledger.compact()` 写 `walPath + '.snapshot.json'`（含 seq + accounts/bankFunderPubkey/accountBindings/bindingOwners/accountBindingMeta/bankClaims/非终态 sessions/settlements 幂等视图/feesCollectedTotal/slashedTotal），原子 temp+fsync+rename；随后把原 WAL 改名为 `walPath + '.bak'` 并新建空 WAL（只含 snapshot 之后的新事件）。`_loadWal`：若 sidecar 存在且 `seq ≤` WAL 头/尾可衔接，则先应用 snapshot 再重放其后事件；否则退化为完整 `.bak`/WAL 重放（旧格式完全兼容）。触发：`_sweep` 每 5 min 检查 `walBytes > maxWalBytes`（默认 16 MiB，配置项）才压缩，或启动时 > 32 MiB。**回滚**：压缩默认用一个配置开关 `chainBank.walCompaction` 控制（先关）；开启后若要降级旧代码，用 `.bak` 还原 WAL（发布说明写明步骤）。`exportEvents()`/Raft snapshot 路径不动（Raft 有自己的快照）。
   - **会话请求节流**：`createSessionRequest` 每 room 在 pending 被取消后 `sessionRetryCooldownMs`（默认 5 s）内拒绝新 request（429 `SESSION_RATE_LIMIT`），同 host playerId 每分钟 ≤12 次。把攻击循环从 2/s 压到 ≤0.2/s（10×）+ 压缩后**净增长 0**。
5. **内存上界（同 P1-2 可一并）**：`maxVerifiedPrefixBytes`（默认 64 MiB）全局预算，超限按 `lastBlockAtMs` 淘汰最旧/终态局；`verifiedPrefixes` 记录改 compact bytes 存储（可选，先做预算）。

**目标**：见 §4-C/D/F；junk settle ≤0.3 ms（实测回放），active-session ≤0.01 ms@25k，WAL 在 1000 轮循环后 ≤ 预算。**测试**：`tests/security-chain-bounds.test.mjs`（超长 payload 被拒且 <5 ms；25k 假会话下 active-session <0.05 ms；1000 循环后 WAL/堆不涨；旧 WAL 格式加载兼容）；`tests/chain-ledger-compaction.test.mjs`（snapshot 写/读/重开余额、会话、幂等一致；损坏/中断 rename 回退 `.bak`）；现有 `chain-bank-*.test.mjs`、`chain-ledger.test.mjs` 全回归。

---

## 6. P1 方案

### P1-1 Identity / Ladder 热路径与持久化（`identity.js`、`ladder.js`、`json-persist.js`）— F7

- `IdentityStore`：构造/`_load` 时建 `nameKeys: Map<nameKey, Set<discriminator>>`，`create`/`setName` 增量维护；`_allocateDiscriminator` 直接读 Set（O(1)）。**43.5 ms → <0.05 ms**。
- 身份持久化换 append-only journal（`identities.log`：每次 create/rename 追加一行 ~200 B JSON；启动先读快照再重放 log；log >4 MiB 或 10 min 空闲做一次 compaction snapshot + 截断；保留现有 `identities.json` 读取兼容）。或者成本更低的过渡：`json-persist` 的 coalesce 改为 ≥1 s 防抖（代价：崩溃丢最多 1 s 新身份，与文档"合并异步写"语义同阶，但**改变了持久窗口**——推荐 journal，不改变语义）。
- `LadderStore`：`sortedCache` 失效重建（写时一次 0.24 ms）+ `rankByPlayer` 缓存；`profile`/`leaderboard` 读缓存 → <0.02 ms。`maxPlayers=5000` 固定，内存 O(P)。
- 顺带：`identity.create({claimPlayerId})` 的 `rooms.isPlayerIdActive` 扫描改为 rooms 内 `playerIdActive: Map<playerId, count>` 增量计数（O(1)）。

### P1-2 ChainBank 内存上界与清理（`chain-bank.js`）— F8

- `_sessionGenesisCache` 改为读缓存 + 随 terminal TTL 清理（或合并进 P0-4）。
- `_ladderOutcomeBySid` / `lastSettledByRoom` / `roomContinuationGen` / `activeRoomSession`：`_sweep` 按 `sessionRetentionMs`/`lastSettledByRoom.atMs` 清理（roomId 是 6 位新随机，24 h 足够；continuation 语义：继续会话在 active 期间一定会刷新/使用，过期后房间会话也过期，安全）。
- `verifiedPrefixes` 全局字节预算 64 MiB + LRU 淘汰；记录紧凑存储（header 214B + payloads bytes + commits bytes）作为可选优化（约省 3×）。

### P1-3 经济层（`ledger.js`、`chain-bank.js`）— F6

- **welcomeGrant 每 playerId 一次**：`bindAccountKey` 判断该 playerId 是否曾经领过（`accountBindingMeta`/新字段 `welcomeGranted`），改绑新 pubkey 不再发；`claimDailyFaucet` 不动（500/天/身份，有上限）。再叠加 per-CID / per-IP 每日 welcome 次数上限（新 limiter 桶 `welcome:{cid|ip}`，如 2/天）。
- **矿工奖励归属**（需拍板，§9-3）：结算时 `rewards` 只付给 `bindingOwners.has(pubkey)` 的矿工（且 4 个矿工 pubkey 分属 ≥4 个不同 playerId）；`isFallback` 槽（host 自己的兜底槽）奖励回流 treasury。共识/状态根/EndBlock 校验完全不变，只改"奖励打给谁/打不打"。**测试**：现有 chain-bank 奖励断言按新规则更新/新增 `chain-bank-economics.test.mjs`。
- 不引入取消罚金（保持默认 0 可选，不动玩法）。

### P1-4 房密码 / STUN（`rooms.js`、`http-app.js`、`stun-server.js`）— F9/F10

- 每房密码失败计数 `failedJoins`：10 s 内失败 ≥5 → 该房对未认证加入返回 429 + 指数退避（≤300 s），成功加入清 0；按 IP+room 同样退避。测试：`tests/security-room-password.test.mjs`。
- STUN：`buckets` 上限 65536（超限先清 idle→仍满则拒绝新源，不建桶）；只处理 `type === BINDING_REQUEST && length ≥ 20`；保持回复最小化。

---

## 7. P2：把"攻击成本"变成可回归的工程能力

1. `npm run bench:attack` → 新增 `scripts/attack-bench.mjs`（把 `%TEMP%\p2p-bench` 的 4 个脚本正式化）：本地起 app，跑 8 个向量 + 断言阈值（§4 目标 ×2 余量），任何回归 CI 红。
2. `/api/health` 增加只读字段：`eventLoopDelayP99Ms`（`perf_hooks.monitorEventLoopDelay`）、`walBytes`、`sessions`、`walSessions`、`verifiedPrefixBytes`、`limiterBuckets`、`early401/413`、`budget429` 计数（不返回 key/IP）。
3. `docs/security.md` 增补"攻击成本预算"一节（把 §4 表固化）；`deploy/nginx.conf.example` 加 `limit_req` 作为可选纵深（不作为依赖）。
4. `rooms.poll` 消息预序列化（每条 message 的 JSON 子串缓存一次），最多把 11× egress/stringify 降到 1×。
5. `readJsonBody` 对 chunked 请求加 `maxBodyBytes` 前置（无法看 Content-Length 时到达 64KB 就 413）——现在已按读入量截，检查即可。

---

## 8. 验证与验收

**新增测试（预计 6 个文件）**

| 文件 | 覆盖 |
| --- | --- |
| `tests/security-body-order.test.mjs` | header-first 鉴权/401/413 不读 body；body-token 小包兼容；头鉴权 8 MiB settle 正常 |
| `tests/security-static.test.mjs` | 内存缓存命中+ mtime 失效；静态桶 429；304/ETag/allowlist 旧语义 |
| `tests/security-budget-anchor.test.mjs` | heavy 桶按注册身份/IP；匿名 2 peer 共享；每 IP 持房 ≤2；匿名池 350 保留池；连接上限 |
| `tests/security-chain-bounds.test.mjs` | payload >25B 拒绝且耗时阈值；25k 会话 active-session O(1)；WAL 循环不增长；旧 WAL 兼容 |
| `tests/chain-ledger-compaction.test.mjs` | snapshot 写/加载/重开一致；rename 中断回退 `.bak`；settled 幂等与 TTL |
| `tests/security-room-password.test.mjs` | 每房 5 次失败退避；成功清零 |

**回归与基准**

- 全量 `npm test` 784 项必须全绿（基线 130 s）；`npm run lint`。
- `scripts/attack-bench.mjs`（P2）阈值断言；实施期先用 `%TEMP%\p2p-bench\bench*.mjs` 同脚本对照 §4 "基线/目标"两列。
- 人工复测：`node server.js` 本地起服务，`curl` 发 8 MiB 未鉴权 settle 看首包时间；同进程 bench 看 static/identity/ladder 中位数。
- 验收 gate：§4 表"目标"列逐项达标；除新增的超限 429/413 路径外，所有 API 状态码/响应字段不变；WAL 旧文件可读；`data/` 不需迁移。

**发布与回滚**：每项一个独立 commit；P0-1/2 无状态可秒回滚；P0-4 的 WAL 压缩用 sidecar（不改 WAL 行格式）+ `chainBank.walCompaction` 开关默认关，原 WAL 保留 `.bak`，降级用 `.bak` 还原即可继续读旧格式。

---

## 9. 明确不做 / 需要你拍板的点

**不做**：WAF / Redis / 额外进程或机器 / npm 依赖；改密码学、改协议、改 token/房间语义；去掉匿名建房或匿名席位功能；改结算正确性（只改奖励归属补贴）；改任何与攻击面无关的功能/UI。

**需要你拍板（影响产品语义/阈值）**：

1. 匿名房保留池：匿名 350 / 注册 150（30% 保留）+ 每 IP 并发持房 ≤2，是否接受？（影响同一公网 IP 连开多房的极端用户/网吧场景，可调大）
2. 终态会话 TTL（建议 24 h）：过期后 `GET session/:id` 与重复 `settle` 返回 404 `NO_SESSION` 是否接受？（影响"历史对局页面回看"，客户端可在 settle 后缓存 settlement 而不依赖重查）
3. 矿工奖励归属：选项 A = 奖励只发已绑定身份的矿工 pubkey 且 4 个 miner 属 ≥4 个不同 playerId；选项 B = fallback 槽（isFallback）零奖励；推荐 A+B。会改变少人房/单人自玩的积分产出（玩法与结算金额不变）。
4. welcomeGrant 改为"每 playerId 终身一次 + 每 CID/IP 每日上限 2 次"。
5. 静态桶 600 突发 / 50 每秒（每 IP）是否合适；`maxConnections=4096`、`maxConnectionsPerIp=16`、`maxWaiters=1500` 是否合适。

---

## 10. 证据索引（代码位置）

| 发现 | 位置 |
| --- | --- |
| F1 先 parse 后鉴权 | `src/server/http-app.js:794-803`（chainBank POST）、`452-468`（signal）、`195-225`（readJsonBody）、`269-276`（authenticateForApi） |
| F2 静态无缓存/无限流 | `src/server/http-app.js:862-912`、`1067-1070`（无 checkRate 调用） |
| F3 可铸造预算/房池 | `src/server/http-app.js:261`、`475,537,714,762-763,830,836`；`config/default.json` rateLimit；`src/server/rooms.js:137-139` |
| F4 先哈希后校验 | `src/server/chain-bank.js:68-82,725-757,829-931`；`src/chain/client.js:52-170`（115 行 computeRevealRoot）；`src/chain/party-payload.js:14,68-76,113-118` |
| F5 无界 WAL/全扫/死缓存 | `src/chain/ledger.js:75-97`；`src/server/chain-bank.js:137-150,194-234,383-392` |
| F6 经济锚缺失 | `src/chain/ledger.js:626-671,675-698`；`src/server/chain-bank.js:415-433`（computeMinerSlots） |
| F7 O(N) 热路径 | `src/server/identity.js:131-137,160-180`；`src/server/json-persist.js:31-50`；`src/server/ladder.js:190-198,321-358`；`src/server/rooms.js:442` |
| F8 无界表/prefix 预算 | `src/server/chain-bank.js:137-150,1065-1090` |
| F9 连接/密码 | `src/server/http-app.js:1083-1088`；`src/server/rooms.js` join 逻辑；`config/default.json` limits.join |
| F10 STUN | `src/stun/stun-server.js:182-215` |

**复现命令**：`node %TEMP%\p2p-bench\bench.mjs`（A–G 模块+HTTP+ChainBank）、`bench2.mjs`（静态/未鉴权 8 MiB/桶铸造）、`bench3.mjs`（WAL 循环/单 peer 矿工槽）、`bench4.mjs`（各路由基线时延）。

---

## 11. 决策记录（2026-12-29 用户确认："全部按推荐建议"）

§9 的 5 个拍板项按推荐选项定稿，修改 §9 中早先的草案数字：

1. **匿名房池（§9-1）**：`limits.anonymousRoomQuota = 350`（匿名主机只能在与匿名房数 < 350 时建房），注册主机可用满 `limits.maxRooms = 500`；`limits.maxRoomsPerIp = 2`（同一归一化 IP 作为主机同时持有的活跃房 ≤ 2，超限 429 `ROOM_QUOTA`）。两项属于滥用控制，随 `rateLimit.enabled=false` 一起关闭（测试/压测总开关）。
2. **终态会话 TTL（§9-2）**：`chainBank.sessionRetentionMs = 86400000`（24 h）。`settled / cancelled / continued` 会话超过 24 h 由 `_sweep` 从 `ledger.sessions` 与 `ledger.settlements` 幂等表、ChainBank 各缓存（`_ladderOutcomeBySid` / `_sessionGenesisCache` / `continuePlans` / `lastSettledByRoom` 等）一并清理；过期后 `GET /api/chain/bank/session/:id` 与重复 `settle` 返回 404 `NO_SESSION`。客户端在 settle 响应里已拿到完整 settlement，不依赖事后重查。
3. **矿工补贴（§9-3）**：采用 **A+B 过滤版 + 每日上限**，只对 ChainBank 派对会话生效，不改 `rewards_root`、共识、EndBlock 或客户端：
   - 只有 **非 fallback 槽**、且槽主是 join 时用 `playerSecret` 验证过的注册身份、且所有非 fallback 槽主的 `playerId` 两两不同时，该槽的矿工补贴才入账到矿工 pubkey；
   - 其余 credits 的收款方改为**国库**（保留原始矿工 pubkey 与 `toTreasury` 标记，金额不变，`totalReward` 与托管账平）；
   - **每 `playerId` 每 UTC 日矿工补贴入账上限 1000**（`chainBank.minerRewardDailyCap`，0 = 关闭）：超出部分同样转国库。
   - 同样规则适用于 `continueSession` 的旧链 `prevCredits`，避免用 continue 绕过过滤。
4. **welcomeGrant（§9-4）**：每个 `playerId` 终身只领一次（从历史 `bank_account_bind` 事件的 `welcomeTransfer != null` 派生，无迁移），改绑新 pubkey 不再发；叠加 `welcomeDailyPerCid = 2`、`welcomeDailyPerIp = 10`（每 UTC 日成功领取过 welcome 的新 `playerId` 数上限，0 = 关闭）。金额保持 10000 不变。
5. **连接与静态桶（§9-5）**：`rateLimit.static = { capacity: 600, refillPerSec: 50 }`；`server.maxConnections = 4096`；`server.maxConnectionsPerIp = 32`（仅 `trustProxy=false` 直连模式在 Node 侧生效；`trustProxy=true` 时 Node 看到的 `remoteAddress` 全是反代地址，交给 nginx `limit_conn`）；**不设 `maxWaiters`**（waiters ≤ peers ≤ 6000 且受 maxConnections 封顶；设 1500 会让 >125 个满房时的正常 poll 被 503 退避）。

**未包含在本轮必选内**：`limits.roomIdleMs` 15 min → 5 min（空房回收）为可选附加项，本轮不改默认值；WAL sidecar 压缩（`chainBank.walCompaction` 默认关）与 `maxVerifiedPrefixBytes` 预算为后续项。

---

## 12. 实施与验证记录（2026-12-29）

**已落地范围（P0-1～P0-4 + P1 链上边界/经济层）**

| 项 | 主要文件 | 要点 |
| --- | --- | --- |
| P0-1 鉴权先于读体 | `src/server/http-app.js` | `authenticateBodyRequest` / `preauthenticateBody` / `assertDeclaredBodyFits`：Bearer 缺失/非法在进入 `readJsonBody` 前 401 且 `Connection: close`；声明 `Content-Length` 超限 O(1) 413 并销毁连接（不再 `req.resume()` 吞流）；旧式 `body.token` 仅在声明长度存在且 ≤ 64 KiB 时兼容，chunked/无长度直接 401；坏 token 计入 `ip` 桶；`readJsonBody` 超限标记 `closeConnection` 由 router 兜底关闭 socket |
| P0-2 静态缓存 + `static` 桶 | `src/server/http-app.js`、`src/server/config.js` | `serveStatic` 入口先扣 `static` 桶（默认 600 / 50 每秒）；`staticCache`（≤512 项）按 `resolved path + mtimeMs + size` 复用缓冲与 ETag，命中不读盘/不算 SHA-1；文件变更自动重读回填；保留 allowlist、路径穿越校验、ETag/304、`Cache-Control`、HEAD、`/favicon.ico` 204、动态 `/config.js` |
| P0-3 限流桶收敛 + 连接/房池上限 | `src/server/http-app.js`、`src/server/rooms.js`、`src/server/config.js`、`config/default.json` | 重接口（`checkpoint`/`ladder`/`pathMetrics`/`chainBank`/`register-key`）统一 `heavyKey`（注册身份 `id:<playerId>`，匿名 `ip:<IP>`；`register-key` 用 `bind:` 前缀与 faucet 桶分离）；删除 leave/kick/patch/poll/ice/my-account/session 等重复 per-peer `ip` 桶；`poll/signal/ice` 保留 per-peer 桶；`maxRoomsPerIp=2`（429 `ROOM_QUOTA`）先于 `anonymousRoomQuota=350`（503 `ROOM_LIMIT`），注册主机始终可用剩余 150 席；`server.maxConnections=4096`、`maxRequestsPerSocket=1000`、直连 `maxConnectionsPerIp=32`（`trustProxy=true` 时不启用，由 nginx `limit_conn` 承担）；`rateLimit.enabled=false` 同关房配额 |
| P0-4 链上输入边界 | `src/server/chain-bank.js`、`src/chain/client.js` | 托管派对 replay 前 `normalizeBlockInput(maxPayloadBytes)` 以 `max(13, k+1)` 字节 O(1) 预检 payload、`blocks.length > maxEpochs + 8` 拒绝；通用 gossip/duel 客户端共享 `MAX_PAYLOAD_BYTES=16384`；`roomBlocking` 等索引化查询 |
| P1 会话 TTL / 索引清理 | `src/server/chain-bank.js`、`src/chain/ledger.js` | `sessionRetentionMs=86400000`；`_sweep` 淘汰终态（settled/cancelled/continued）会话并同步清理 `settlements` 幂等键、`roomBlocking`、`activeRoomSession`、`_ladderOutcomeBySid`、`_sessionGenesisCache`、`continuePlans`、`verifiedPrefixes`、`lastSettledByRoom` 等；过期后 `GET session/:id` 与重复 settle 均 404 `NO_SESSION` |
| P1 经济防女巫 | `src/chain/ledger.js`、`src/server/chain-bank.js`、`src/server/config.js` | `welcomeClaimed` 从 WAL 历史 `bank_account_bind` 事件派生（每 `playerId` 终身一次）；`welcomeDailyByCid` / `welcomeDailyByIp`（默认 2 / 10，UTC 日重置，仅非空 cid/ip 生效）；`_subsidyPolicy` 仅合规槽可领（派对、非 fallback、槽主已注册且 `playerId` 两两不同）；`_routeMinerCredits` 按 `minerRewardDailyCap=1000`/`playerId`/UTC 日截断，超出或不合规部分转国库（`toTreasury` / `dailyCapped` / `originalPubkey`），`settle` 与 `continue` 同一规则，奖励总额与 `rewards_root` 不变 |

**测试与回归结果**

- 新增：`tests/security-body-order.test.mjs`、`tests/security-static.test.mjs`、`tests/security-budget-anchor.test.mjs`、`tests/security-chain-bounds.test.mjs`、`tests/chain-bank-economics.test.mjs`（覆盖 welcome 终身/CI​D/IP 日内上限与跨日重置、`_subsidyPolicy`、`_routeMinerCredits` 截断与 legacy 兼行、端到端 settle 跨日上限）。
- 同步修正的旧测试（语义变更所致，非缺陷）：`tests/chain-bank-http.test.mjs`（未认证 100 KB 现为 401，带 token 仍 413）、`tests/chain-bank-settle-continue.test.mjs`（fallback 槽补贴改转国库，断言 `toTreasury` 与 `paid + redirected = totalReward`）、`tests/path-metrics.test.mjs`（匿名 A/B 共用 IP 桶，B 改为注册身份后独立计桶）。
- **全量 `npm test`：799 tests，799 pass，0 fail（约 69 s）；`npm run lint`：OK（265 files，1579 imports）。**
- 文档同步：`docs/security.md`（威胁模型、检查清单、§3.1 加固清单、经济/TTL 取舍）、`docs/deployment.md`（配置项、nginx `limit_conn`、排障项）、`deploy/nginx.conf.example`（`limit_conn_zone` / `limit_conn 32` / `client_max_body_size 8m`）。
- 未在本轮实施（沿用 §11 后续项）：WAL sidecar 压缩、`maxVerifiedPrefixBytes` 预算、`roomIdleMs` 调整、`session-request` 节流、每房密码失败退避（`tests/security-room-password.test.mjs` 未新增）；不设 `maxWaiters`。所有改动未提交 git。
### 12.1 续项实施记录（2026-12-29，第二批）

| 项 | 主要文件 | 要点 |
| --- | --- | --- |
| P1-4 房间口令退避 + STUN 桶上限 | `src/server/rooms.js`、`src/server/http-app.js`、`src/stun/stun-server.js`、`src/server/config.js`、`config/default.json` | 10s 内 5 次失败触发 30s 起指数退避（上限 300s），429 `PASSWORD_BACKOFF` + `Retry-After`；成功加入只清当前 IP 与该房 guard；`passwordGuards` 上限 10000。STUN limiter `maxBuckets=65536`，满时先清 idle >60s 桶，仍满拒绝新源并计 `bucketOverflow` |
| P0-4 续：session-request 节流 + verifiedPrefixes 预算 | `src/server/chain-bank.js`、`tests/security-chain-bounds.test.mjs` | 显式取消后同房冷却 5s；同一 host `playerId` 每 60s 最多 12 次成功请求，超限 429 `SESSION_RATE_LIMIT` + `retryAfterMs`/`Retry-After`；pending 过期不记冷却。`verifiedPrefixes` 每条记录 bytes，全局 64 MiB 预算超限时保留当前会话、优先淘汰终态再淘汰最旧 |
| P1-1 Identity/Ladder/Room 热路径 | `src/server/identity.js`、`src/server/ladder.js`、`src/server/rooms.js`、`tests/server-hotpaths.test.mjs` | Identity `nameIndex` O(1) 分配/改名增量维护（30k 身份 create 中位 0.037ms）；Ladder `_sortedCache`/`_ranksCache` 写失效（5k 玩家 profile 中位 0.001ms）；Room `playerIdCounts` O(1) `isPlayerIdActive` |
| P0-4 续：WAL sidecar 压缩 | `src/chain/ledger.js`、`src/server/chain-bank.js`、`tests/chain-ledger-compaction.test.mjs` | `ledger.compact()` 写 `walPath.snapshot.json`（BigInt/Uint8Array/Map/Set tagged JSON，原子 temp+fsync+rename），原 WAL 备份 `.bak`，新 WAL 从 seq+1 追加；`_loadWal` 优先 snapshot 再重放尾部（严格连续 seq），损坏回退 `.bak`（+ 尾部），旧 WAL 兼容；`walCompaction` 默认 false，开启后 `_sweep` 超 `walCompactionMinBytes` 压缩、启动超 2× 阈值压缩；compact 释放内存 `events` |
| P2 可观测与回归基准 | `src/server/http-app.js`、`src/server/rooms.js`、`scripts/attack-bench.mjs`、`package.json` | `/api/health` 新增只读字段 `eventLoopDelayP99Ms`/`early401`/`early413`/`budget429`/`limiterBuckets`/`walBytes`/`sessions`/`walSessions`/`verifiedPrefixBytes`；`rooms.poll` 消息在 `addMessage` 预序列化一次并直接拼接响应 JSON；`npm run bench:attack` 8 向量阈值断言（本机实测 8/8：A 0.6ms、B 2.0ms、C 2.3ms、D WAL 11849→0B、E 429、F 0.001ms、G 0.037ms、H 0.001ms） |

- 文档同步：`docs/security.md` §3.1、`docs/deployment.md`（配置项、WAL 压缩备份/回滚与排障）、`deploy/nginx.conf.example`（可选 `limit_req` 注释示例）。
- 测试：新增 `tests/security-room-password.test.mjs`、`tests/security-stun-buckets.test.mjs`、`tests/server-hotpaths.test.mjs`、`tests/chain-ledger-compaction.test.mjs`；`tests/security-chain-bounds.test.mjs` 追加 session 节流与 verifiedPrefixes 预算用例。
