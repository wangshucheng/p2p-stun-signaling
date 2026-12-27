# NAT 穿透与连接路径流程设计（候选采集 / 探测超时 / 中继回退）

> **状态：已实现 P0 + P1 + P2（聚合端点、TURN TCP/TLS 部署示例与真实 TURN 双端自动化 E2E，2026-12-27）。** 落地文件：`public/js/net/mesh.js`（`PartyMesh`、`candidatePairPath`、`summarizeIceStats`、`inferNatBehavior` / `inferNatBehaviorByFamily`）、`src/server/config.js`、`config/default.json`、`src/server/http-app.js`（`/api/ice` 返回 `pathPolicy`，`POST /api/metrics/path`）、`src/server/path-metrics.js`、`public/js/main.js`（`?icepolicy=relay` 与可选指标上报）、`public/js/net/api.js`、`deploy/coturn/turnserver-tls.conf.example`、`scripts/e2e-turn.mjs`（`npm run e2e:turn`，真实 Chrome + 真实 coturn + 真实信令的 TURN 中继双端 E2E）、`tests/mesh.test.mjs` / `tests/config.test.mjs` / `tests/signaling.test.mjs` / `tests/path-metrics.test.mjs`。实现与设计稿的差异见 §10.1。

## 0. 一句话

在现有「WebRTC DataChannel + 信令 relay 兜底」之上，把**候选采集、单次探测的生命周期与超时、按层回退/升级的决策**定义成一台可测的状态机：直连优先、TURN 次之、信令 relay 永远兜底；每次尝试有明确 deadline、互不抢占；回退与恢复都可观测、可配置、可回滚。

## 1. 现状与要解决的问题

### 1.1 已有能力（复用，不改语义）

| 能力 | 位置 | 现状要点 |
| --- | --- | --- |
| ICE 配置下发 | `src/server/turn.js` / `http-app.handleIce` / `PartyMesh._rtcConfig()` | `GET /api/ice` 按 peer 返回 `iceServers`（STUN 列表 + 短期 TURN 凭证 `username=<expiry>:<playerId>`，`ttlSec` 默认 3600）、`stunUrls`、`turnUrls`、`hasTurn`、`ttlSec`；`_icePromise` 每 `PartyMesh` 实例只取一次并缓存 |
| 信令 | `/api/signal`，`SIGNAL_TYPES = offer\|answer\|candidate\|reset\|relay\|bye` | `relay` 是应用层兜底通道：`sendTo` 在 DataChannel 非 open 时无条件走它；`planBroadcast` 全员中继时合并为一条广播 |
| 拓扑 | 星型，guest 发起 offer → host answer | DataChannel `party` 可靠有序；guest 是唯一发起方，host 只应答 |
| 路径识别 | `candidatePairIsRelay(pc.getStats())` | 只看选中/nominated 候选对任一端是否 `candidateType==='relay'` |
| 重探测 | `iceReprobeMs` 默认 30000 | 无 open DC 时重发直连 offer；TURN 中继 open 链路原地 `restartIce` + `iceRestart` 重协商，保留 DataChannel |
| 自动重连 | `reconnect`，250ms..5s 指数退避 ±20% 抖动 | `pc failed/closed` 与 `dc.onclose` 触发 `_dropLink` + 重新 offer；`peer-left`/停止/`forceRelay` 禁用 |
| 强制纯中继 | `?relay=1` / `forceRelay` | 跳过所有 WebRTC 建连，全部走信令 relay（调试与 E2E 用） |
| 自托管 STUN | `src/stun/stun-server.js` | UDP RFC 5389 binding，`--port/--host/--family 4\|6/--max-rate`；默认 `config/default.json` 配 3 个公共 STUN |
| 限流 | `config/default.json` `rateLimit` | `signal` 每 peer 900 容量 / 20 每秒补充；`ice` 120 / 1；`poll` 600 / 16；`limits.maxSignalBytes=16384`、`maxRelayBytes=32768` |

### 1.2 现状缺口（本设计要补的五件事）

1. **没有“一次尝试”的生命周期，慢路径会被自己掐死。** `_offerToHost()` 第一步就 `_dropLink(hostId)`；`_maybeReprobeIce()` 在无 open DC 时每 30s 无条件 `_offerToHost()`；`_onReconnectTick()` 的 watchdog 每轮（退避上限 5s）也 `_offerToHost()` 并继续武装下一轮。浏览器 ICE 自身的失败判定在 10–30s 量级，而 watchdog 最多 5s 就拆掉重建一次——**任何需要超过 5s 才能连上的慢路径（跨运营商、TURN allocation 慢、弱网）会永远卡在“尝试中”**。重探测的 30s tick 也可能恰好拆掉一个尚未结束的尝试。
2. **没有 NAT 行为指纹。** 不区分 EIM / ADM（对称）；直连失败后只能机械地重跑同一套全量候选；有 TURN 时也不知道该尽快切 `iceTransportPolicy: 'relay'` 拿中继候选。
3. **候选信息不可见。** `stats()` 只有 `relayCandidateLinks`，没有候选类型/地址族/协议的汇总，没有选中候选对的地址族（IPv4/IPv6）与字节数；IPv6 是否可用完全无法观测。
4. **TURN 凭证不刷新。** `_rtcConfig()` 的 `_icePromise` 整个实例生命周期只成功取一次；`turn.ttlSec` 默认 3600s，房间开超过一小时后的断线重连会拿过期凭证做 TURN allocation，静默失败。
5. **候选信令遇到 429 直接丢。** `pc.onicecandidate` 里 `api.signal({type:'candidate',...}).catch(()=>{})` 丢弃 429 的候选；尝试变密后，候选突发会与 relay 业务争同一个 `signal` 桶（20/s 补充）。

## 2. 术语：三条“路”与一次“尝试”

| 路径 | 定义 | 何时使用 |
| --- | --- | --- |
| **直连 direct** | 选中候选对两端都不是 relay（host / srflx / prflx；IPv4 或 IPv6） | 最优，首选 |
| **TURN 中继 turn** | 选中候选对任一端 `candidateType==='relay'`（coturn UDP / TCP / TLS） | 直连失败且 `hasTurn=true` |
| **信令中继 signal-relay** | `POST /api/signal {type:'relay'}` 经应用服务器转发 | 永远兜底；DataChannel 未 open 时现状已自动走它 |

两个容易混的点：

- **TURN 中继仍是 WebRTC DataChannel**（浏览器到 coturn 的一条 relay 候选对），只是数据经过中继服务器，不是应用层转发。**UDP 被完全封禁的网络**只要服务端配了 `turn:...?transport=tcp` / `turns:`，仍可能建立 TURN 中继，不必直接掉到信令 relay。
- `?relay=1` 的 `forceRelay` 是**调试模式**（跳过所有 WebRTC），不属于回退阶梯。

**尝试（attempt）**：guest 从发出 offer 到「DataChannel open」或「deadline 到期 / pc failed / dc closed」的一段生命周期；任一时刻每 peer 最多一个。所有超时、重拨、重探测只在尝试边界上动作。

## 3. 路径状态机

`stats().pathState` 暴露（由 DataChannel 状态 + 选中候选对 + 尝试阶段派生）：

| 状态 | 条件 | 业务走哪条 | 在跑的计时器 |
| --- | --- | --- | --- |
| `idle` | 无 host / 自己是 host / `forceRelay` | 无（`forceRelay` 时信令 relay） | 无 |
| `direct-probing` | 有 PC，DC 未 open，尝试 mode=`all`，未到 deadline | 信令 relay | `directProbeMs` |
| `turn-probing` | 有 PC，DC 未 open，尝试 mode=`relay`（`iceTransportPolicy:'relay'`） | 信令 relay | `turnProbeMs` |
| `direct` | DC open，选中候选对非 relay | DataChannel | 无 |
| `turn` | DC open，选中候选对含 relay | DataChannel | 下一次 reprobe 周期；restart 时 `restartProbeMs` |
| `signal-only` | 无 TURN 可试，或连续失败进入慢重试 | 信令 relay | 指数退避重试（30s→300s 封顶） |

迁移规则：

- `direct-probing` → DC open 且非 relay → `direct`；→ DC open 但选中对含 relay → `turn`；→ deadline 到期 / `pc.connectionState` 为 `failed` 或 `closed` / `dc.onclose` → 计一次失败、`_dropLink`、按 §4.3 决定下一尝试。
- `turn-probing` → DC open → `turn`（再等 reprobe 升级直连）；→ deadline / failed → 计 TURN 探测失败，`turnUnavailable=true`，下一尝试降回 mode=`all` 并进入慢重试。
- `direct` → `pc failed/closed` 或 `dc.onclose` → 计失败，立刻回信令 relay，按退避重试。
- `turn` → reprobe 周期到：原地 `restartIce`（不拆 link / 不关 DataChannel）；`restartProbeMs` 内选中对变为非 relay → `direct`；到期仍未变化 → 留 `turn`，等下一周期；DC 断开 → 同 `direct` 的失败路径。
- 任意状态 → host 变更 / `reset` / `peers` 变化 / `online` / 页面重新可见（`visibilitychange`）→ 清空失败计数与退避，允许立即发起一次 `direct-probing`。
- `forceRelay` 固定为 `idle` 的纯信令中继，不建 PC、不跑任何新计时器。

## 4. 流程细则

### 4.1 候选采集

1. **ICE 配置**：建链前取 `/api/ice`（`_icePromise` 缓存）；构造 `RTCPeerConnection({iceServers})`，默认 `iceTransportPolicy: 'all'`；仅升级尝试使用 `iceTransportPolicy: 'relay'`（§4.3）。
2. **Trickle 不阻塞（保持现状）**：`setLocalDescription` 后立即发 offer；候选随 `onicecandidate` 逐条发 `/api/signal {type:'candidate'}`。**新增**：candidate 发送遇 429 按 `Retry-After` 重试一次（复用 `_relaySend` 的写法），仍失败则计数并继续，不丢整条尝试。
3. **采集预算 `gatherBudgetMs=3000`**：从 `setLocalDescription` 起算。到期只做一次 `getStats()` 候选汇总 + NAT 指纹判定；**不阻塞 offer、不丢弃后续到达的候选**（后续候选照常 trickle 并被本次尝试接受）。
4. **候选汇总**（新增纯函数 `summarizeIceStats(stats)`）：从 `local-candidate` / `remote-candidate` 报告提取 `candidateType`、`protocol`（udp/tcp）、地址族（IPv4/IPv6；只有 `2000::/3` 才算 global IPv6，`fe80::/10`、ULA `fc00::/7`、`::1` 不算）、端口，按类型计数。**选中对路径**（新增 `candidatePairPath(stats)`）：在现有 `candidatePairIsRelay` 基础上返回 `{localType, remoteType, family, protocol, isRelay, relaySide}`；`candidatePairIsRelay` 保持导出不变（测试与调用方兼容）。
5. **NAT 行为指纹**（新增纯函数 `inferNatBehavior(stats)`，best-effort，仅影响尝试顺序）：
   - 把 `srflx` 候选按 base（`relatedAddress:relatedPort`；host 被 mDNS 混淆时用 `relatedAddress`）与地址族分组，统计**不同映射端口的个数**。
   - 同一 base / 同一族出现 ≥2 个不同 srflx 端口 → `adm`（对称特征：对不同 STUN 目标分到了不同公网端口）。
   - 只有一个映射，且配置了 ≥2 个 host/IP 互异的 STUN URL → `eim`；IPv4 与 IPv6 分开判，不互相推断。
   - 其它（STUN 被封、只配 1 个 STUN、浏览器合并去重）→ `unknown`。
   - **误判只影响顺序**，不作为正确性依据：最多多花一次 `directProbeMs` 的超时。理论上多 STUN 同 IP、STUN 不可达会误判，说明见 §9。
6. **IPv6**：不改 ICE 自身的候选对优先级，只观测——记录两侧是否出现 global IPv6 候选（`hasIpv6`）与选中对的地址族。只有**双方都能拿到可达的 global IPv6 候选**时直连才有意义；想让 STUN 覆盖 IPv6，需要 AAAA 可达的 STUN（自托管 `stun-server.js --family 6` 或双栈主机）。
7. **TURN 凭证新鲜度**：记录 `/api/ice` 获取时间与 `ttlSec`；剩余有效期 < `credentialRefreshMarginMs`（默认 600s）或 all-mode 尝试“带 TURN 配置却没拿到任何 relay 候选”时，在该失败周期内重新请求一次 `/api/ice` 替换缓存（`_icePromise` 为带时间戳的可刷新缓存；不改 `/api/ice` 协议，现有 `ttlSec` 足够；relay-only 尝试不再触发刷新，避免刷新与失败互相抵消）。

### 4.2 一次尝试的时间线（guest 视角）

```
t0  _offerToHost(mode): 新建 PC/DC → setLocalDescription → 发 offer
    ├─ 启动 deadline: mode=all → directProbeMs(6000) ; mode=relay → turnProbeMs(5000)
    ├─ t0+gatherBudgetMs(3000): 候选汇总 + NAT 指纹（非阻塞）
t1  收到 answer → setRemoteDescription → flush pending candidates
t2  onicecandidate 持续 trickle（429 重试一次）
t3  DC open → 清 deadline → candidatePairPath() → direct / turn → stats + path 事件
t4  或 deadline / pc failed|closed / dc.onclose → _failAttempt(reason) → _dropLink → §4.3
```

- **deadline 默认值**：`directProbeMs=6000`、`turnProbeMs=5000`、`gatherBudgetMs=3000`、`restartProbeMs=8000`。依据：EIM 直连通常亚秒级；6s 覆盖 STUN 慢、移动网络与 TURN allocation；远短于浏览器自带的 10–30s 失败判定；又必须显著长于重拨退避，才能让慢路径“活着连上”。
- **不抢占规则（核心修复）**：
  - `_offerToHost()` 仍是唯一发起入口，`_offerInFlight` 单飞保持不变；
  - 尝试进行中（未到 deadline、未 `failed`、未 `dc.onclose`）**任何 timer 都不得 `_dropLink` 或重建 link**；
  - `_onReconnectTick()` 不再“每轮无条件 `_offerToHost()` + 继续武装下一轮”；只在 `_failAttempt` 之后按退避调度下一次；
  - `_maybeReprobeIce()` 对无 open DC 的情况：若当前尝试仍在 deadline 内则跳过（计 skip），到期且失败后才允许 `_offerToHost()`；
  - `pc.connectionState === 'disconnected'` 不算失败（浏览器可能自愈），只记统计；`failed` / `closed` 立即失败并清 deadline。
- **host 侧**：保持 `_onOffer` 应答与 `ondatachannel` 接管不变；来自同一 peer 的新 offer 仍替换旧 link（仅 guest 发起尝试，guest 单飞保证不并发）；host 不需要 deadline（不主动发 offer）。

### 4.3 重试、升级与退避

维护 `consecutiveFailures`：尝试失败 +1；DC open 稳定 ≥ `minStableOpenMs`（默认 2000ms）或直连成功才清零（DC open 不足 2s 就断也算失败）。

| 条件 | 下一次尝试 |
| --- | --- |
| `consecutiveFailures < relayOnlyAfterFailures(2)`，或 `hasTurn=false` | mode=`all`（`direct-probing`） |
| `consecutiveFailures ≥ 2` 且 `hasTurn=true` 且指纹 `adm` | **直接**升 mode=`relay`（`turn-probing`），不再等全量候选 |
| `consecutiveFailures ≥ 2` 且 `hasTurn=true` 且指纹 `eim`/`unknown` | 升 mode=`relay` 试一次；若也超时 → 记 TURN 不可用，下一次回 mode=`all` |
| `hasTurn=false` 且 `consecutiveFailures ≥ 3` | 进慢重试 `signal-only` |
| `turnUnavailable=true`（TURN 探测超时 / 无 relay 候选） | 不再发 mode=`relay`，直到 `online`、`/api/ice` 刷新成功或网络变化 |

节奏：

- **快速阶段**：`_failAttempt` 后沿用 `reconnectMinMs..reconnectMaxMs`（250ms..5s，±20% 抖动）排下一次；单次尝试最长 6s，实际重试密度受「尝试时长 + 退避」双重限制，不会出现 offer 风暴。
- **慢速阶段**：连续 3 次失败后，退避改为从 `iceReprobeMs`（默认 30000）起 ×2，`reprobeMaxMs`（默认 300000）封顶；期间不再跑“等 DC 打开”的长连接 watchdog，只按退避发一次 `direct-probing` 尝试。
- **重置**：DC open 稳定 ≥ `minStableOpenMs`、`online`、host 变更 / `reset`、页面重新可见 → `consecutiveFailures=0`、退避归位；`/api/ice` 刷新成功会清 `turnUnavailable`（让 TURN 再试一次），但不直接清 `consecutiveFailures`，避免死循环。
- **TURN 链路（`turn` 状态）的直连升级**：沿用现有原地 `restartIce` + `iceRestart` 重协商；同一时刻只允许一次（保留 `_renegotiating`），从发起到 `restartProbeMs=8000` 到期前不再触发；期间 DataChannel 不断、状态仍为 `turn`；`online`/网络变化可提前触发一次。到期未出现直连候选对就留在 `turn` 等下一周期（现有“restart 失败回退 fresh offer”仅在 restart 抛错时保留）。
- **与现有 `iceReprobeMs` 的关系**：语义仍是「无直连时的重探测基准间隔」，默认 30000 不变；慢重试的 30s→60s→120s→240s→300s 由 `_scheduleReconnect` 的慢档承载（`stats().reprobeDelayMs` 暴露当前慢退避值），reprobe 定时器本身保持固定 `iceReprobeMs` 且在尝试在途/重试待发时只 skip。`iceReprobeBackoff:false` 关闭慢档（重试退回 `reconnectMinMs..reconnectMaxMs` 快退避），作为回滚开关。
- **`?icepolicy=relay` 调试入口**：`PartyMesh` 额外接受 `forceIcePolicy: 'relay'`（`main.js` 读取 URL `?icepolicy=relay` 或 `window.__P2P_FORCE_ICE_POLICY__`），`hasTurn=true` 时强制每次尝试都用 `iceTransportPolicy:'relay'`，配合 compose `turn` profile 做 TURN 端到端验证；`?relay=1` / `forceRelay` 语义不变。

### 4.4 中继回退与切换规则

1. **优先级永远**：直连 DC > TURN DC > 信令 relay。DC 只要 open（包括走 TURN）就优先 DC，`sendTo` 现有行为不变。
2. **进入回退的触发（任一）**：DC `readyState !== 'open'`（本来就走信令 relay）；`sendTo` 抛错；`pc failed/closed`；`dc.onclose`；尝试 deadline 到期（此刻退回纯信令 relay 并计数）。
3. **回退期间的发信约束**：沿用现有合并广播 `planBroadcast` 与 10Hz `mgsync`（纯中继 8 人 10Hz 零 429 已被 hardening/E2E 覆盖）。新增的探测信令在慢重试下 ≥30s 才一轮；candidate 补 429 一次重试后，单次尝试的信令量（offer + answer + 若干 candidate ≤ 数十条）不会突破 `signal` 桶 20/s 的长期补充速率。
4. **从回退恢复**：DC open 立即切回 DC；触发点包含现有 `_applyTopology` 首探、host `reset` 后立即 offer，以及新增 `online`/重新可见的“重置计数 + 立即探一次”。切换不做消息重放/重排——业务靠全量 `sync` 与幂等消息收敛（现状如此）。
5. **TURN 成本与可见性**：`stats()` 增加 `turnRelayLinks` 与选中候选对的 `bytesSent/bytesReceived`（`getStats()` 的 `candidate-pair` 字段，进入 `turn` 时抽样一次），供估算 coturn 带宽；不做硬性限流。
6. **抖动抑制**：DC open 后 < `minStableOpenMs` 就断，计一次失败并沿用退避；同一 reprobe 周期内原地 restart 只做一次；`direct ↔ turn` 之间的单向升级只由 reprobe 决定，不做“一有直连候选就立刻换链路”。

### 4.5 保活：为什么不需要应用层 keepalive

- DataChannel 打开期间，WebRTC ICE 自带 consent freshness（周期 STUN binding，秒级），持续刷新 NAT 映射；应用层不需要额外心跳。
- 信令 relay 通道靠 `/api/poll` 的 20s 长轮询保活 HTTP 会话。
- UDP 映射空闲超时（家宽常见 30–300s、CGNAT 更短）只对“既没有业务流量也没有 ICE consent”的路径有意义——那正是没有 DC 的情况，此时本就走信令 relay；重探测由 §4.3 的退避负责，不依赖映射存活。

## 5. 配置面

### 5.1 服务端 `config/default.json` 新增 `ice.pathPolicy`（`/api/ice` 原样下发）

```json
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
```

- `src/server/config.js` 按 `toInt` 校验（建议范围：`directProbeMs`/`turnProbeMs`/`restartProbeMs` 2000–15000；`gatherBudgetMs` 500–10000；`reprobeBaseMs` 1000–600000 且 `reprobeMaxMs ≥ reprobeBaseMs` 且 ≤ 3600000；`relayOnlyAfterFailures` 1–10；`minStableOpenMs` 0–10000；`credentialRefreshMarginMs` 0–86400000）。
- 环境变量：`P2P_ICE_PATH_POLICY`（JSON 对象，只覆盖给出的键，校验失败会拒绝启动）；不配则用默认值。
- `GET /api/ice` 响应追加 `pathPolicy` 字段：`{ ok, iceServers, stunUrls, turnUrls, hasTurn, ttlSec, pathPolicy }`；旧客户端忽略新字段，新客户端取不到 `pathPolicy` 时用客户端内置默认。
- 优先级：`new PartyMesh({...})` 显式选项 > `/api/ice.pathPolicy` > 客户端内置默认。

### 5.2 客户端 `PartyMesh` 新选项（全部可选，默认值即上表）

`gatherBudgetMs`、`directProbeMs`、`turnProbeMs`、`restartProbeMs`、`reprobeMaxMs`、`relayOnlyAfterFailures`、`minStableOpenMs`、`credentialRefreshMarginMs`、`iceReprobeBackoff`（bool，默认 `true`）。现有 `iceReprobeMs`（基准间隔）、`reconnect*`、`forceRelay` 名字与默认语义保持。

## 6. 代码落点（已实现）

| 文件 | 改动 |
| --- | --- |
| `src/server/turn.js` / `http-app.js`（`handleIce`） | `buildIceServers` 不变；`/api/ice` 响应加 `pathPolicy`（来自配置） |
| `src/server/config.js` / `config/default.json` | `ice.pathPolicy` 默认值、校验与可选 `P2P_ICE_*` 覆盖 |
| `public/js/net/mesh.js` | ① 导出纯函数 `summarizeIceStats` / `candidatePairPath` / `inferNatBehavior`（`candidatePairIsRelay` 不变）；② 尝试生命周期：`link.attempt = {mode, startedAt, deadlineAt, deadlineTimer}`，新增 `_armAttemptDeadline` / `_failAttempt`，`_dropLink` 清 timer；③ `_offerToHost({reconnect, mode})` 按 mode 传 `iceTransportPolicy`；④ `_maybeReprobeIce` 与 `_onReconnectTick` 遵守“不抢占”：仅在无在途尝试或尝试已结束时动作；⑤ `onicecandidate` 429 重试一次；⑥ `_rtcConfig` 可刷新（记录 `fetchedAt` + `ttlSec`）；⑦ `stats()` 新字段与 `path` 事件；`_renegotiating`/`_iceReprobeInFlight` 保留 |
| `tests/mesh.test.mjs` | `FakePC` 扩展：捕获构造参数（含 `iceTransportPolicy`）、返回候选报告型 `getStats()`、可模拟“永不开”/延迟失败；更新依赖旧语义的断言（如 `iceReprobeMs: 8` 下无 open DC 立即重发 offer——改为 `directProbeMs` 设小或模拟失败后验证）；保留 `candidatePairIsRelay`/`planBroadcast` 既有用例 |
| `scripts/e2e-multi.mjs` / `scripts/e2e-turn.mjs` | `e2e-multi` 保持 `?relay=1` 回归不变；`e2e-turn` 新增真实 coturn + 2 个真实 Chrome 的 TURN 中继 E2E（`?icepolicy=relay`，覆盖 UDP/TCP TURN 传输，见 §8.2） |
| `docs/architecture.md` / `protocol.md` / `deployment.md` / `README.md` | `/api/ice` 新字段与 `pathPolicy` 配置、`POST /api/metrics/path` 路由与 `P2P_PATH_METRICS`、TURN TCP/TLS 部署示例（`deploy/coturn/turnserver-tls.conf.example`）、指向本文（已同步为已实现口径） |

## 7. 可观测性（`mesh.stats()` 与 `path` 事件）

- `pathState`：`idle | direct-probing | turn-probing | direct | turn | signal-only`
- 计数：`attempts`、`attemptTimeouts`、`attemptFailures`、`attemptCancels`、`relayOnlyAttempts`、`turnUnavailable`、`restarts`、`restartTimeouts`、`turnCredentialRefreshCount`
- 指纹：`natMapping`（`eim | adm | unknown`）、`natMappingByFamily: {ipv4, ipv6}`
- 候选汇总：`candidates: {host, srflx, prflx, relay, ipv4, ipv6}`（最近一次 `gatherBudgetMs` 到期时的快照）
- 选中路径：`lastPair: {localType, remoteType, family, protocol, isRelay, relaySide}`、`turnRelayLinks`、`turnBytesSent/turnBytesReceived`（抽样）
- 状态：`hasTurn`、`hasIpv6`、`turnCredentialAgeSec`、`reprobeDelayMs`（当前退避值）、`consecutiveFailures`
- 事件：`path` → `{state, from, to, reason, attemptMode, natMapping, at}`，供 UI 调试与 E2E 断言。
- 生产聚合（P2，已实现）：`POST /api/metrics/path`（默认关闭；`metrics.path.enabled=true` / `P2P_PATH_METRICS=1` 开启，关闭时 `503 PATH_METRICS_DISABLED`；需 Bearer 鉴权，按 peer 消耗 `ip` 与 `pathMetrics` 桶（默认 120 容量 / 1 次每秒），`/api/config` 暴露 `pathMetricsEnabled`；请求体支持 `{event:{...}}` 或 `{events:[1..32]}`，字段 `state/from/to/reason/attemptMode/natMapping/at`，非法返回 `400 BAD_METRIC`，成功返回 `{ok, accepted, totals}`）。只保留固定枚举的聚合计数（`byState` / `byNatMapping` / `byAttemptMode` / `byTransition` / `byReason`；reason 截断 64 字符且最多 64 个键，超出归 `other`），不存 peer/room/IP 或逐事件时间戳。客户端仅在 `/api/config.pathMetricsEnabled` 为真时上报 `path` 事件摘要（1 秒节流，失败静默）。

## 8. 测试与验收

### 8.1 单元（`tests/mesh.test.mjs`，纯逻辑 + FakePC）

1. `inferNatBehavior`：同 base 单一 srflx + ≥2 个互异 STUN → `eim`；同 base ≥2 个不同 srflx 端口 → `adm`；单 STUN/缺 srflx → `unknown`；IPv4/IPv6 分组独立；mDNS base 不串组。
2. `candidatePairPath`：host/srflx/prflx → 直连；任一端 relay → relay（含 v4/v6、udp/tcp）；`candidatePairIsRelay` 行为不变。
3. **不抢占**：尝试未到 deadline 时推进 reprobe tick / reconnect tick 均不触发 `_dropLink` 或新 offer；deadline 到期后恰好一次 `_failAttempt` + 按退避重试。
4. **升级**：连续 2 次超时且 `hasTurn=true` → 下一次 `RTCPeerConnection` 构造参数含 `iceTransportPolicy: 'relay'`；`hasTurn=false` → 不升级；第 3 次连续失败后 `reprobeDelayMs` 依次 30s→60s→120s→240s→300s 封顶（用注入时钟/小数值验证，不真等）。
5. **TURN 失败**：relay-only 尝试超时 → `turnUnavailable=true`，下一次回 `all`；之后再失败走慢重试，不再发 relay-only。
6. **原地 restart**：`turn` 状态 reprobe 发 `restartIce` + `createOffer({iceRestart:true})`、DC 保持；`restartProbeMs` 内不重复发起；选中对变直连后 `pathState='direct'` 且不再重启。
7. **凭证刷新**：超过 `ttlSec - credentialRefreshMarginMs` 后重新调 `/api/ice`；带 TURN 但未拿到 relay 候选时刷新一次；旧调用方无 `pathPolicy` 时回落默认。
8. **429 候选**：候选信令首次 429、`Retry-After` 后重试成功；仍失败计数但不中断后续候选。
9. **退避重置**：DC open 稳定 ≥ `minStableOpenMs`、`online` 事件、host `reset` 后 `consecutiveFailures=0`、`reprobeDelayMs` 归位。
10. **兼容**：`iceReprobeMs: false` / `forceRelay: true` 不建 PC、不跑新计时器；`stats()` 旧字段（`forceRelay/links/open/relayTx/relayRx/iceReprobe*/reconnect*/relayCandidateLinks`）不删。

### 8.2 场景矩阵（E2E / 手工）

自动化覆盖：`npm run e2e:turn`（`scripts/e2e-turn.mjs`）用真实 `server.js` + 2 个真实 Chrome 页面 + 真实 coturn（默认自动起临时 `coturn/coturn:4.6-alpine` 容器，或 `--turn-urls=` / `P2P_TURN_E2E_URL` 指向外部 TURN）验证 TURN 中继路径：host 正常建房，guest 以 `?icepolicy=relay` 加入并最终 `pathState='turn'`、DataChannel open、选中候选对在 `pc.getStats()` 中为 succeeded 且含 `relay`、聊天消息经 DataChannel 送达且不消耗信令 relay、中继候选对字节数增长。`--transport=udp|tcp|both` 选择 TURN 客户端传输（UDP 被禁时用 TCP 验证）；无 Chrome 或 Docker 且未配置外部 TURN 时打印 `SKIP` 退出 0。其余真实双网络（家宽/热点、IPv6 双栈、慢 ICE）仍按本表手工验证。

| 场景 | 预期 |
| --- | --- |
| 家宽 EIM × EIM | 第 1 次尝试内 `direct`，握手亚秒级；无重试 |
| 锥型 × 对称，有 TURN | 第 1 次失败 → 第 2–3 次升 `relay` 进 `turn`（DC open）；后续 reprobe 若网络变化可原地升回 `direct` |
| 对称 × 对称，有 TURN | 同上，稳定在 `turn`；`turnRelayLinks=1` |
| 对称 × 对称，无 TURN | `signal-only`；消息全经信令 relay 可玩；探测按 30s 起退避，不出现 offer 风暴 |
| UDP 被禁，有 TURN/tcp | 走 `turn`（TCP/TLS 中继候选），不是信令 relay |
| UDP 被禁，无 TURN | `signal-only` 功能正常（现有 `?relay=1` E2E 覆盖信令 relay 路径） |
| 双端 global IPv6 | `lastPair.family='ipv6'`、`pathState='direct'`；单侧 IPv6 → 走 IPv4 正常直连/回退 |
| 慢 ICE 强占验证 | FakePC 模拟慢握手时尝试不被 timer 掐死；deadline 后按退避再来 |

验收口径（与 `docs/positioning.md` 的 Phase 1 网络指标口径对齐，不新增承诺）：家宽直连成功率、建连 P95、TURN 回退占比、`signal-only` 长驻占比、探测信令速率，全部由 §7 的 `stats()/path` 事件统计。本地验证跑 `npm test`、`npm run e2e:multi`（`?relay=1` 回归）、`npm run e2e:turn`（真实 TURN UDP/TCP 中继）；P1/P2 另在真实双网络（家宽/手机热点或两组宽带）手工采集 `stats()` 对照上表。

## 9. 风险、边界与不做的事

- **浏览器 ICE 内部控制**：候选对选择、ICE 自带的失败/超时、socket 复用都由浏览器决定；本文的 deadline/指纹都是外层观测与调度，不能强制候选对，也不能保证 `eim` 一定直连。
- **NAT 指纹是启发式**：公共 STUN 不可达、多 STUN 同 IP、浏览器候选去重/合并都会误判；只用于尝试顺序，最坏结果是多一次 `directProbeMs` 超时。
- **不做端口预测/固定端口猜测**：浏览器不能发原始 UDP，也控制不了 NAT 端口分配；对称 NAT 的直连不抱期望，有 TURN 用 TURN，没有就信令 relay。
- **不改拓扑与协议**：星型 host hub、`SIGNAL_TYPES`、`/api/signal` 协议、`planBroadcast` 合并广播均不变；candidate 429 重试只在客户端。
- **不改 `forceRelay` / `?relay=1`**，不改链层 `MeshChainTransport` 的 reliable/forceRelay 重试逻辑——它继续是“半死 DataChannel”之上的业务级兜底，与本文 ICE 层调度正交。
- **TURN 带宽与部署是运维责任**：coturn 的端口段、`no-multicast-peers` 等仍在 `docs/deployment.md` 与 `deploy/coturn/turnserver.conf.example`；本文只改善触发时机与可见性，不控制成本。

## 10. 分阶段实施与回滚

| 阶段 | 范围 | 风险与回滚 |
| --- | --- | --- |
| **P0 修复级** | attempt deadline + 不抢占（修 watchdog/reprobe 拆链）+ candidate 429 重试 + `stats()/path` 字段 | 已完成（`tests/mesh.test.mjs` 24 项通过）。低风险；回滚=恢复旧 tick 逻辑与去掉 deadline |
| **P1 策略级** | NAT 指纹 + `iceTransportPolicy:'relay'` 升级 + 慢退避 + TURN 凭证刷新 + `/api/ice.pathPolicy` | 已完成。数值均可经 `pathPolicy` / 构造选项回滚；`/api/ice` 只加字段 |
| **P2 观测/部署级** | IPv6 指标、TURN TCP/TLS 部署示例与 `?icepolicy=relay` E2E、可选聚合指标端点 | 已完成：IPv6 指标（`hasIpv6` / `lastPair.family` / `candidates.ipv6`）、`?icepolicy=relay` 调试入口、`POST /api/metrics/path` 聚合端点（默认关闭）、TURN TCP/TLS 完整示例 `deploy/coturn/turnserver-tls.conf.example`、真实 TURN 双端自动化 E2E `npm run e2e:turn`（UDP/TCP 两种 TURN 传输）；真实双网络场景仍按 §8.2 手工对照 |

### 10.1 实现备注（与设计稿的差异）

1. **reprobe 定时器固定间隔**：reprobe 仍按 `iceReprobeMs` 周期 tick，慢退避由重连定时器（`_scheduleReconnect` 的 `consecutiveFailures >= 3` 慢档）承载；tick 在尝试在途、重试待发或 `_offerInFlight` 时只计 `iceReprobeSkips`。
2. **`iceReprobeBackoff:false` 的含义**：关闭慢档（重试回到 `reconnectMinMs..reconnectMaxMs` 快退避），不改 reprobe 定时器间隔。
3. **凭证刷新与失败计数**：`/api/ice` 刷新成功只清 `turnUnavailable`，不清 `consecutiveFailures`；只有 all-mode 尝试在 `gatherBudgetMs` 汇总里发现 `hasTurn=true` 且 `relay` 候选为 0 时才安排一次强制刷新，relay-only 尝试不触发。`_rtcConfig` 失败不写死缓存，下次尝试会重新请求。
4. **额外导出与字段**：额外导出 `DEFAULT_PATH_POLICY`、`inferNatBehaviorByFamily`、`summarizeIceStats`（含 `total`、`globalIpv6`）；`stats()` 带 `pathPolicy` 便于排障；`candidatePairPath` 附带选中对的 `bytesSent/bytesReceived`（存在时）。`PartyMesh` 新增 `forceIcePolicy` 选项（默认 `null`）。
5. **`candidatePairPath` 的 relaySide**：`local` 表示本端是 relay 候选（guest 侧常见，即本端到 TURN 的候选对），`remote` 表示对端是 relay；与选中对的 `bytesSent/bytesReceived` 一起用于抽样估算 TURN 流量。
6. **环境变量**：只提供 `P2P_ICE_PATH_POLICY`（JSON 对象），未提供逐项 `P2P_ICE_*`。
7. **指标端点与部署示例**：`POST /api/metrics/path` 由 `src/server/path-metrics.js` 做白名单校验与有界聚合（`events` 最多 32 条/请求、全量校验失败整批拒绝并计 `rejected`、peer 集合上限 5000）；开启时也接受首页加载的 `/api/config.pathMetricsEnabled` 下发，前端 `App._reportPathMetric` 只上报 `path` 事件（不是 `stats()` 采样，不含字节数/候选明细）。TURN TCP/TLS 示例新增 `deploy/coturn/turnserver-tls.conf.example`（`listening-port=3478` + `tls-listening-port=5349`、`cert`/`pkey`、TLS≥1.2 套件、`P2P_TURN_URLS` 与放行端口注释），`turnserver.conf.example` 同步补充指引。
8. **真实 TURN E2E**：`scripts/e2e-turn.mjs`（`npm run e2e:turn`）默认自启临时 `coturn/coturn:4.6-alpine` 容器（Docker 端口映射到 `127.0.0.1`，随机空闲 TURN 端口 + 16 个连续 UDP relay 端口，`--external-ip=127.0.0.1`），或经 `--turn-urls=`/`--turn-secret=`（或 `P2P_TURN_E2E_URL`/`P2P_TURN_E2E_SECRET`）复用已有 TURN。脚本直接加载项目内 `window.__p2pApp`/`PartyMesh` 与真实 `server.js`，不依赖 `?relay=1` 信令中继；先确认 `/api/ice` 的 `hasTurn=true`、临时凭证与 `pathPolicy`，再以 `?chain=0&icepolicy=relay` 强制 guest 走 TURN，并断言 `stats().pathState='turn'`/`lastPair.isRelay`、`pc.getStats()` 的 `selectedCandidatePairId`/nomination 对的 `candidateType` 含 `relay` 且 `state='succeeded'`（等待状态稳定，避免瞬时 `in-progress` 竞态）、host 侧 remote 候选为 relay、聊天经 DataChannel 且 `relayTx/relayRx` 不变、relay 候选对字节数增长。`--transport=udp|tcp|both` 只影响自动容器暴露的 TURN URL（外部 TURN 模式直接使用给定 URL）；`--keep` 保留容器排障；无 Chrome 或 Docker 且未配置外部 TURN 时打印 `SKIP` 退出 0。