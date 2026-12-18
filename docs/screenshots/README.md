# FX 视觉验收截图（`fx=full`）

由 `npm run screens:fx`（`scripts/capture-screens.mjs`）采集并固化：真实 `server.js` + 两个无头 Chrome 页面，按真实 UI 流程走「首页 → 房主建房 → 访客经邀请链接加入并聊天 → 房主开局（第 1 轮棋盘）→ 房主掷骰 → 390×844 移动端布局」，用于在不启动浏览器的情况下审阅动效层的实际观感（`?fx=full` 为首页/大厅/对局默认档）。

| 文件 | 内容 |
| --- | --- |
| `01-home-fx-full.png` | 首页，默认 `fx=full`：WebGL fbm 光晕背景、主按钮呼吸光、卡片错落入场后的帧 |
| `02-home-fx-off.png` | 同一首页 `?fx=off`：无环境动画、无过渡的对照 |
| `03-lobby-fx-full.png` | 大厅（2 名玩家 + 聊天）：房间码呼吸光、`chat-new` 入场后的帧（含 `renderLobbySettings` 修复：房主设置区不再出现多余的 `null` 文本） |
| `04-party-start-fx-full.png` | 对局第 1 轮棋盘：环形路径、格子、当前玩家棋子脉冲光环、星场背景 |
| `05-party-after-roll-fx-full.png` | 房主掷骰后（本局随机进入「传递炸弹」小游戏）：骰子提示与操作提示条 |
| `06-party-mobile-fx-full.png` | 390×844 移动端对局页（DPR 2）：响应式布局 + 虚拟方向键 / A 键 |

说明：

- 截图采集自 Windows 无头 Chrome（`--headless=new --enable-unsafe-swiftshader` 软件 WebGL）。该机系统 Emoji 字体版本较旧，金币图标 `🪙`（U+1FA99）会被渲染成方框（棋盘金币格与玩家卡金币数），属于采集环境字体差异，不是页面缺陷。
- 链演示页（`?chain=1`）默认仍是 `low` 档（无限环境动画冻结、aura 只画一帧），是为 2.4s 锁步窗口留出主线程的既定取舍，这里的截图不代表改变该策略；链演示页整页视觉验收仍可用 `?chain=1&fx=full` 显式覆盖。
- 链演示页现在提供「临时提档 N 秒后自动回落」交互：左下角 `#fx-boost`「✨ 动效」按钮点击后把 FX 临时提到 `full`，默认 8 秒（`?fxboost=<ms>` 可调 500–60000ms）后自动回落到 `low` 并恢复静帧背景；提档期间帧预算守卫继续采样，平均帧间隔 >34ms 会立即提前回落；显式 `?fx=` 与 reduced-motion 下不显示该按钮。运行时由 `tests/fx-boost.test.mjs` 覆盖，浏览器断言在 `npm run e2e:motion`。
- 重新采集：`npm run screens:fx`（`CHROME_PATH` 指定浏览器；`node scripts/capture-screens.mjs --out=<dir>` 改输出目录）。需要 Node ≥ 22 与本地 Chrome/Edge；脚本不属于 CI 门禁，FX 预算本身由 `npm run e2e:motion` 断言。
- 截图随 UI/CSS 改动可能过期；有观感变化时重跑 `npm run screens:fx` 覆盖本目录即可。