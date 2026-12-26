# EVM L2 最小结算契约设计（PummelSettlement v4）

> **红线（先读）**：未审计即不接真资产。本合约目前只托管**内部不可转让积分**（不持有 ETH、无 ERC-20、积分无经济价值且不可转让/提现为资产），且未第三方审计——不得充值、不得对外托管真资产、不得用演示密钥签名。Base Sepolia 测试网已完成彩排部署、治理、Safe 2-of-3 治理彩排与对局结算彩排（`deployments/base-sepolia.json`、`deployments/base-sepolia-rehearsal.json`，测试角色、仅无经济价值积分），但独立安全评审、外部审计与独立密钥管理仍未完成，距离主网广播仍被门禁阻塞。红线全文见 [项目定位声明](positioning.md) §5。**主网（含 Base 主网 8453）广播另有代码级硬门禁**：`EvmRelayer` 默认拒绝主网链广播，deploy CLI 还需 `--mainnet-ack + --record + readiness attestation + Base Sepolia 真实部署记录 sha256 绑定`，任何缺失在广播前被拒（§13.8、`docs/mainnet-readiness.md`）。

> 状态：设计稿 **v4 多座位积分托管版（2026-12-25 链原生派对 M5，当前 artifact）**。v4 在 v3 积分托管 + P0/P1 加固 + P2 运维化 + 主网门禁 + 治理/活性加固基础上，把会话从固定 `host/player1` 扩展为 **8 座位 EVM 钱包**（`seatWallets[8]`，0 地址=空/机器人座位），支持 1–8 名真人按座位 `join`，新增 `stakePerPlayer` 质押池 `playerPool`、`feeJoin` 按实际加入人数计费、`winner` 为座位号 `0..7`（`255` 表示无胜者/平局/冻结）；`VERSION = 4` 独立域隔离（摘要仍为 17 字 544 B，`Settlement` tuple 仍为 13 字，布局不变，仅域版本自 3 升 4，v3 签名证书在 v4 合约上不可重放）；`resolveFrozen` 改为 `(bytes16,uint128[4],uint8 winner)`（奖品池固定取 `playerPool`）。当前 artifact 为 `sourceSha256 = 0cf103c3cc929f89186854575746f094cf9a71d4e2918ec148e94447e5765692`、ABI 96 项、initcode 15,710 B、runtime 15,375 B；Foundry 79 项测试（77 个 test 函数含 fuzz + 2 个状态机守恒 invariant 函数，512 runs invariant 通过）；三条本地 anvil E2E（admin-dispute 184 断言、`e2e:chain:evm:local` 162 断言（4 浏览器 + v4 多座位 M1–M4）、`e2e:evm:presigned` 117 断言含多座位 Phase E/F）全过；`npm test` 707 项（79 文件；链测试 56 文件 491 项）。旧版 v3 历史 `sourceSha256`：`f706a5595ab92a170b5a3de1507e05d053071c0d8ec94f1632cf51e8a99d0b43`（此前版本字节码；其 Base Sepolia 彩排部署记录见 `deployments/base-sepolia.json`，仅历史测试网证据）。**仍未审计、未上主网**（真实测试网未等待 3600s 挑战窗口走无争议 finalize 路径，该路径由本地 anvil 覆盖；主网部署需外部审计/独立评审/独立密钥管理与有资金主网私钥；彩排手册见 §13.6、§13.8 与 `deployments/README.md`、`docs/mainnet-readiness.md`）。
> 范围：只做「结算层」——把链下 4 矿工锁步链（Ed25519 / Blake3）产出的 EndBlock 变成 L2 上可验签、可**积分托管**、可派款的结算证书。
> 不做：Pummel 棋盘/小游戏状态机上链、ZK 证明、验证者质押罚没、ETH/ERC-20 真资产托管（见 §15 路线）。

**一句话**：一局 = `open`（host 创建 8 座位会话，从可用积分扣 `rewardBudget + stakePerPlayer + feeCreate` 托管，`playerPool` 初始为 host 质押 `stakePerPlayer`）+ 其余真人座位 `join`（从各自 `points[]` 扣 `stakePerPlayer + feeJoin`，`playerPool` 累加、`joinedMask` 记位；所有非零座位加入后 `Active`）+ `settle`（3-of-4 验签 → 按座位/奖励/费用一次积分派款到 `credit[]`）；`challenge` 按需（从 `points[]` 扣 `challengeBond`）；`withdraw()` 把 `credit[]` 转回 `points[]`（无任何外部转账）。四个业务入口，链上只认 4 个验证者的 secp256k1 地址对 `Settlement` 摘要的 ≥3 个 ECDSA 签名。积分只能由 owner 的演示水龙头 `mintPoints` 产生（`totalMinted` 守恒锚点）。

---

## 1. 定位与边界

### 1.1 上链 / 不上链

| 数据 | 上链？ | 形式 |
| --- | --- | --- |
| 棋盘、道具、小游戏 10Hz 输入、K 帧/200–300ms epoch | 不上 | 链下照常跑（锁步链 §19：60Hz 动作架构不可行） |
| 每 epoch BlockHeader（214B） | 不上 | 只上 `headerRoot`（区块头 hash 的 Blake3 Merkle 根，32B） |
| 开局承诺：sessionId / rulesHash / genesisHash / 玩家 / 验证者快照 / 截止时间 | 上 | `open` 参数 + `Session` 存储 |
| 结算证书：lastEpoch / lastBlockHash / stateRoot / headerRoot / winner / result / rewards / prize / totalFee | 上 | `Settlement` calldata + 摘要 + 3-of-4 签名（仅 digest 落存储） |
| 积分 | 上 | 合约托管内部不可转让积分（`points[]` 可用余额 + `credit[]` 待领取 + `totalMinted` 守恒锚点）；**不持有 ETH、无 ERC-20** |
| 对局输入、replay、违规记录 | 不上 | `challenge` 只带 `evidenceHash`，证据留链下 |

### 1.2 与现有 ledger 的语义映射

| 现有代码 / 方法 | 合约入口 | 差异 |
| --- | --- | --- |
| `LedgerService.requestSession` + `activateSession`（`room-ledger.js: activateRoomLedgerSession`） | `open` (+ `join`) | 链上积分托管 `rewardBudget / prize / feeCreate / feeJoin`（从付款方 `points[]` 扣减）；玩家身份由 Ed25519 pubkey 改为钱包地址 |
| `LedgerService.bindGenesis` | `open` 一次带入 `genesisHash` | 不再单独一步 |
| `LedgerService.settleSession`（`decodeSettlementPayload`） | `settle` | EndBlock → `Settlement` 证书；补 `stateRoot / headerRoot / prize`；签名从 Ed25519 改为 secp256k1。余款 `escrow − Σrewards − prize − totalFee` 在链上退 `credit[host]`，与账本 `settle` 退 host（`hostRefund`、`escrowRemaining = 0`）一致；`audit-freeze`（`result == 1`）不退款、escrow 保留给仲裁（账本同样保留） |
| `LedgerService.cancelSession` / `expireSessions` | `expire` | 超时退款拆分与账本 `cancelSession` 对齐：Active 会话 `feeJoin` 退 player1、其余退 host；Opened（未 join）全退 host；按收款人各 emit 一条 `SessionCancelled`（金额为完整 `uint256`） |
| `arbitration_open / _propose / _finalize` | `challenge` / `resolveDispute` / `resolveFrozen` | arbiter 裁决（v1 占位）；`resolveDispute(uphold=true)` 走与 `expire` 相同的拆分退款 + 退挑战者 bond |
| `LedgerService.markPlayerViolation` | 不上链 | 仅作链下审计/仲裁材料 |
| Ledger 账户余额 | 合约内部积分账本 `points[addr]` / `credit[addr]` + `withdraw()` | 仅内部积分记账：`open/join/challenge` 从 `points[]` 扣款，派款/退款记入 `credit[]`，`withdraw()` 把 `credit[]` 转回 `points[]`（无外部转账）；无真钱、无 ERC-20；积分不可转让、无经济价值，只能由 owner 演示水龙头 `mintPoints` 增发。两套积分由 `scripts/evm-points-bridge.mjs` 按账面余额 1:1 补差对齐（§13.7）：差额为正则 `mintPoints`，为负只报告（合约无 burn） |

> 注意：现有账本金额就是「积分」（`ROOM_FEE_CREATE = 10n`、`ROOM_FEE_JOIN = 5n`、`rewardBudget = rewardPerEpoch × 120`）。积分版合约直接沿用同一积分单位：`rewardScale` 默认 `1n`（1 积分 = 1 链上积分），不再有 `1e12 → wei` 的默认换算；`rewardScale` 参数仅作可选倍率保留（`buildEvmSettlement / buildOpenParams`），进入合约后只认绝对 uint128 数值。
>
> 现有安全声明（`room-ledger.js` 头部）：dev 密钥公开可推导，**只能演示，不得托管真钱**——沿用（本合约也不托管真钱，只托管无经济价值的演示积分）。链上用的是另一套独立 secp256k1 验证者地址（§6）。

---

## 2. 角色与资金

| 角色 | 链上身份 | 资金 |
| --- | --- | --- |
| 房主 / host 座位 | `open` 的 `msg.sender`（必须出现在 `seatWallets[0..7]` 中，占据其座位 `hostSeat`） | `open` 时从 `points[host]` 扣 `rewardBudget + stakePerPlayer + feeCreate`；`playerPool` 初始为 host 的 `stakePerPlayer`、`joinedMask = 1 << hostSeat` |
| 其他真人座位 | `seatWallets[i] != address(0)` 且非 host（最多 7 个） | `join` 时从 `points[seatWallet]` 扣 `stakePerPlayer + feeJoin`；`playerPool += stakePerPlayer`、`joinedMask |= 1 << i`；全部非零座位加入后会话 `Active` |
| 空座位（bot / 轮空） | `seatWallets[i] == address(0)` | 不参与 `join`，不进入 `nonzeroMask`；若被证书指定为胜者（`winner == i`），`_payoutPlayerPool` 按无胜者路径把 `stakePerPlayer` 退给每个已加入座位 |
| 验证者 i（0..3） | `validators[valEpoch][i]`（secp256k1 地址） | 收 `rewards[i]`（积分，Σ ≤ `rewardBudget`） |
| treasury | 全局配置地址 | 收 `feeCreate + (popcount(joinedMask) - 1) * feeJoin`（≤ `totalFee`，积分） |
| 挑战者 | 任意地址 | `challenge` 时从 `points[challenger]` 扣 `challengeBondSnap` 积分 |
| owner | 全局配置地址 | 治理 setter + **演示水龙头** `mintPoints(to, amount)`：`points[to] += amount`，`totalMinted += amount`，emit `PointsMinted`（唯一增发入口；0 地址/0 金额 revert） |
| arbiter | 全局配置地址（多签） | 裁决 `resolveDispute` / `resolveFrozen` |

守恒不变量（每条派款路径与任意时刻都成立）：

```
escrow   = rewardBudget + playerPool + feeCreate + max(popcount(joinedMask) - 1, 0) * feeJoin
           // 仅未终态会话仍在托管；playerPool = popcount(joinedMask) * stakePerPlayer
Σ rewards[i] ≤ rewardBudget                  // 奖励只能出自 host 的 rewardBudget（否则 RewardsExceedBudget）
Σ rewards[i] + playerPool + totalFee ≤ escrow // 否则 Overdraw（totalFee 必须恰好等于 feeCreate + (popcount(joinedMask)-1)*feeJoin）
s.prize 必须 == sess.playerPool             // 否则 BadPrizePool（证书不得少报/多报奖品池）
result == 0 ⇒ winner ∈ 0..7；result ∈ {1,2} ⇒ winner == 255  // 否则 BadWinner
正常胜负且 winner 为已加入的真人座位 i：credit[seatWallets[i]] += playerPool（全部质押池归该座位）
否则（winner==255 / 空座位 / 未加入座位）：按无胜者路径把 stakePerPlayer 逐一退给已加入座位（host 自然收回自己的质押）
所有派款先记 credit[]：validators[i] += rewards[i]；seatWallets[winner] += playerPool（或按座位退 stake）；
                       treasury += feeTotal；host += rewardBudget − Σrewards
取消/超时退款：每个已加入座位退 stakePerPlayer + （host ? feeCreate : feeJoin）到其 credit[]；剩余 rewardBudget 退 host
totalMinted == Σ_所有地址(points + credit) + Σ_未终态会话(escrow) + Σ_Disputed(bond)
address(contract).balance == 0        // 合约不持有 ETH，且没有任何 payable 函数 / receive / fallback
```

所有派款先记 `credit[addr] += amount`，再由收款方调用 `withdraw()` 领取。与拉取式派款的区别：积分模式下 `withdraw()` **不发生任何外部调用/转账**，只是 `credit[msg.sender] = 0; points[msg.sender] += amount; emit Withdrawn(msg.sender, amount)`——不存在收款合约 revert 卡死或重入问题；`credit` 保留作「待领取」缓冲，`points` 是可继续用于 `open/join/challenge` 的可用余额。积分不可转让（无 transfer 函数）。

---

## 3. 状态机

```
None ─open→ Opened（仍有非零座位未 join）─join（最后一个非零座位加入）→ Active
None ─open→ Active（所有非零座位都已加入：例如只有 host 一个真人或其余均为空座位）

Active ─settle(挑战期快照=0, result∈{0,2})→ Settled
       ├ settle(挑战期快照=0, result=1)→ Frozen ─resolveFrozen→ Settled
       ├ settle(挑战期快照>0, result∈{0,2})→ Pending ─(窗口满，再调同一 settle)→ Settled
       │                          ├ settle(挑战期快照>0, result=1)→ Frozen
       │                          └ challenge → Disputed ─resolveDispute→ Settled / Cancelled
       └ 超时 expire → Cancelled（每个已加入座位退 stakePerPlayer + feeCreate/feeJoin，rewardBudget 退 host）
Frozen/Disputed 超过 disputeTimeoutSnap：expireFrozen → Cancelled（同上退款）；expireDisputed → Settled（执行原 pending 证书并退 challenger bond）
```

> 治理参数快照：`open` 时把当时的 `challengeWindow` / `settleGrace` / `challengeBond` / `disputeTimeout` 写入 `Session` 的 `challengeWindowSnap` / `settleGraceSnap` / `challengeBondSnap` / `disputeTimeoutSnap`（及 `disputedAt`/`frozenAt` 时间戳）；之后的 `settle`（Expired 判定、Pending 成熟、ChallengeClosed）、`challenge`（bond 扣减）与 `expire`（过期判定）**只读快照**，owner 事后改参数不影响在途会话（`valEpoch` 同理）。

| 转移 | 触发 | 守卫 | 结果 / 事件 |
| --- | --- | --- | --- |
| None → Opened / Active | `open` | `sid != 0`；`deadline > now`；`sid` 未占用；验证者已注册；`seatWallets` 非零地址互异且包含 `msg.sender`（`hostSeat`）、`stakePerPlayer * 8 < 2^128`；`points[host] ≥ rewardBudget + stakePerPlayer + feeCreate`（不足 `InsufficientPoints`） | 写 8 座位、`joinedMask=1<<hostSeat`、`nonzeroMask`、`playerPool=stakePerPlayer`；快照四参数与 `valEpoch`；若 `joinedMask == nonzeroMask` 直接 `Active` 否则 `Opened`；`SessionOpened`（17 数据字） |
| Opened → Active | `join`（第一个/中间座位） | `msg.sender` 在 `seatWallets` 中且尚未加入（否则 `BadPlayer`）；`points[msg.sender] ≥ stakePerPlayer + feeJoin`（扣款） | `playerPool += stakePerPlayer`、`joinedMask |= 1<<seatIndex`；若仍缺非零座位保持 `Opened`；`SessionJoined(sid, seat, seatIndex, stakePerPlayer, feeJoin)` |
| Opened → Active | `join`（最后一个未加入的非零座位） | 同上 | 同上，且 `joinedMask == nonzeroMask` → `state = Active` |
| Active → Pending | `settle`（`challengeWindowSnap > 0`、`result != 1`） | §7.3 | 记 `pendingDigest / pendingAt / pendingValidSigs`；`SettlementProposed(sid, digest, pendingAt, s)`（含完整证书） |
| Active → Settled | `settle`（`challengeWindowSnap == 0`、`result != 1`） | §7.3 | 积分派款入 `credit[]`；`SessionSettled` |
| Active → Frozen | `settle`（`result == 1`，不受窗口影响） | §7.3（`winner == 255`、`prize == playerPool`） | 不派款；记 `pendingDigest`；`SessionFrozen(sid, digest, s)`（含完整证书） |
| Pending → Settled | 再次 `settle`（同 digest，`sigs` 可空） | `now ≥ pendingAt + challengeWindowSnap` | 积分派款入 `credit[]`；`SessionSettled` |
| Pending → Disputed | `challenge` | `now < pendingAt + challengeWindowSnap`；`points[msg.sender] ≥ challengeBondSnap`（按快照扣 bond） | `SessionChallenged` |
| Disputed → Settled | `resolveDispute(sid, false, s)` | arbiter；`digest(s) == pendingDigest` | 执行派款；bond 归 host；`DisputeResolved(false)` + `SessionSettled` |
| Disputed → Cancelled | `resolveDispute(sid, true, s)` | arbiter | 按已加入座位退 `stakePerPlayer + feeCreate/feeJoin`，余 `rewardBudget` 退 host；退挑战者 bond；`DisputeResolved(true)` + 按收款人各一条 `SessionCancelled` |
| Frozen → Settled | `resolveFrozen(sid, rewards, winner)` | arbiter；`Σrewards ≤ rewardBudget`；`winner ∈ 0..7 ∪ {255}`；奖品池固定 `playerPool` | `_payout`（fee 给 treasury）；`FrozenResolved(sid, digest, rewards, playerPool, winner)`（不发 `SessionSettled`） |
| Opened / Active → Cancelled | `expire` | `now > deadline + settleGraceSnap` | 按已加入座位退款 + 余 `rewardBudget` 退 host；按收款人各一条 `SessionCancelled`（`uint256`） |

---

## 4. 链上数据结构

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract PummelSettlement {
    enum State { None, Opened, Active, Pending, Settled, Frozen, Disputed, Cancelled }

    /// 仅 calldata，不写 storage（Pending 只存其 digest 与有效签名数）；v4 仍为 13 个静态字
    struct Settlement {
        bytes16    sessionId;     // 与 descriptor.sessionIdHex 一致（16B）
        uint32     lastEpoch;     // EndBlock.last_epoch
        bytes32    lastBlockHash; // EndBlock.last_block_hash
        bytes32    stateRoot;     // 最后一个 BlockHeader.new_state_root（= node.tipStateRoot）
        bytes32    headerRoot;    // 区块头 Merkle 根（证据指针，合约不重算）
        uint128[4] rewards;       // 按验证者索引 0..3，单位：积分（points）；Σ ≤ rewardBudget
        uint128    prize;         // v4：必须 == sess.playerPool（0..8 名已加入座位的全部质押池）
        uint128    totalFee;      // 必须 == feeCreate + (popcount(joinedMask)-1)*feeJoin（uint128）
        uint8      winner;        // v4：0..7 座位号 | 255 无胜者/平局/冻结
        uint8      result;        // 0 normal | 1 audit-freeze | 2 draw
    }

    struct Session {
        address   host;           // = host 座位钱包，open 的 msg.sender
        address[8] seatWallets;   // v4：座位 0..7 的 EVM 钱包；0 地址 = bot/空座位
        uint256   joinedMask;     // 低 8 bit：已加入（已付 stake+fee）的座位
        uint256   nonzeroMask;    // 低 8 bit：seatWallets[i] != address(0)
        uint128   rewardBudget;
        uint128   stakePerPlayer; // v4：每个真人座位的质押额
        uint128   playerPool;     // v4：popcount(joinedMask) * stakePerPlayer
        uint128   feeCreate;
        uint128   feeJoin;
        bytes32   rulesHash;
        bytes32   genesisHash;
        uint32    deadline;       // unix 秒
        uint32    challengeWindowSnap; // open 时的 challengeWindow 快照
        uint32    settleGraceSnap;     // open 时的 settleGrace 快照
        uint16    valEpoch;       // open 时的验证者集合代号（快照）
        uint8     state;
        uint32    pendingAt;
        bytes32   pendingDigest;
        uint8     pendingValidSigs;
        address   challenger;
        uint256   bond;
        uint256   challengeBondSnap; // open 时的 challengeBond 快照
        bytes32   evidenceHash;
        uint32    disputeTimeoutSnap; // open 时的 disputeTimeout 快照
        uint32    disputedAt;
        uint32    frozenAt;
    }

    // 链上积分存储（ETH 托管版没有这些槽）
    mapping(address => uint256) public credit;   // 待领取积分：settle/expire/resolveDispute 记入，withdraw() 领走
    mapping(address => uint256) public points;   // 可用积分余额：open/join/challenge 从这里扣，withdraw() 记回这里
    uint256 public totalMinted;                  // 累计 mintPoints 总量（守恒不变量锚点）
}
```

说明：

- `escrow` 不落存储，由 `escrowOf(s)` 视图函数按 §2 公式现算，省一个 slot。
- 首次写入约 10–11 个 slot（含 3 个参数快照，≈ 190–230k gas）。
- 合约**不持有 ETH**：`open / join / settle / challenge / expire / withdraw / mintPoints / 治理 / 仲裁` 全部 non-payable，无 `receive()`/`fallback()`，直接向合约转 ETH 会 revert；部署者账户只需 ETH 付 gas。也没有 ERC-20 接口。
- `mintPoints(address to, uint256 amount)` 仅 owner 可调：`to == 0 → ZeroAddress`，`amount == 0 → BadAmount`；`points[to] += amount; totalMinted += amount; emit PointsMinted(to, amount)`。没有销毁函数，总供给只增不减，由 `totalMinted` 记账。
- `Settlement` 的结构体在 calldata 里是静态 tuple（13 个字），没有动态偏移；`settle` 的 `sigs` 是 `bytes[]` 动态数组。
- v4 `Session` 共 26 个字段，`getSession` 返回 **33 个 ABI 字**（8 个 `seatWallets` 各占 1 字；`host` 1、`joinedMask`/`nonzeroMask` 2、9 个 uint128/bytes32 标量、地址/状态等按 ABI 展开）；`src/chain/evm-tx.js` 的 `decodeSessionReturn(raw)` 同时兼容 1056B 与 1088B（带外层 offset）两种返回编码，返回 `host / seatWallets / joinedMask / nonzeroMask / rewardBudget / stakePerPlayer / playerPool / feeCreate / feeJoin / rulesHash / genesisHash / challenger / pendingDigest / evidenceHash` 与数值字段。
- `validators` 表：`mapping(uint16 => address[4]) public validators; uint16 public valEpoch = 1;`（0 保留为非法）。
- 顺序约定：`validators[valEpoch][i]` ↔ `descriptor.miners` 按 `id` 升序排列的第 i 个矿工；注册验证者时按同一顺序写。`rewards[i]` 就付给该地址。
- 实现细节：`sessions` 映射为 `private`，读状态用 `getSession(sid)`（`public` 自动 getter 在 legacy codegen 下会触发 stack too deep）；`valEpoch` 初值 0（未注册验证者），首次 `setValidators` 后为 1。
- v4 多座位（2026-12-25）：`open` 接收 `address[8] seatWallets`；空座位（0 地址）允许用于 bot/轮空，至少含 host 一个非零地址且非零地址互不重复（`BadSeatWallets`）；`stakePerPlayer * 8` 必须 < 2^128 防 `playerPool` 溢出（`BadSeatWallets`）；`join` 只允许 `seatWallets[i]` 对应钱包且每个座位一次；`feeJoin` 按实际加入人数 `popcount(joinedMask)-1` 份，未加入座位不收 `feeJoin`；`winner` 为 0..7 座位号或 255；`prize` 必须等于 `playerPool`（`BadPrizePool`）。
- P0/P1 既有加固保持：`totalFee` 为 `uint128`；`open` 快照 `challengeWindowSnap / settleGraceSnap / challengeBondSnap / disputeTimeoutSnap / valEpoch`；`SettlementProposed / SessionFrozen` 事件带完整证书；`_payout` 强制 `Σrewards ≤ rewardBudget`（`RewardsExceedBudget`）。

---

## 5. 结算摘要（digest）规范

### 5.1 公式

```
digest = keccak256(abi.encode(
    keccak256("PummelSettlement"),   // DOMAIN（bytes32）
    uint256(4),                      // VERSION（v4；v3 为 3，两版证书域隔离不可重放）
    block.chainid,                   // uint256
    address(this),                   // 20B 左补 0 → 32B
    s                                // Settlement 静态 tuple → 13 字
))
```

共 **17 个 32 字节字 = 544 字节**。Solidity 侧一行即可，链下零依赖 JS 必须逐字节对齐。v4 仅把 word 1 从 3 改为 4（域标签 `PummelSettlement` 不变），`Settlement` tuple 仍 13 字、总字数不变；因此 v4 合约的 `DOMAIN` 摘要与 v3 历史证书不同域，v3 签名不可在 v4 合约上重放。

### 5.2 逐字表

| # | 字 | 编码 |
| --- | --- | --- |
| 0 | `DOMAIN = keccak256(utf8("PummelSettlement"))` | 32B 常量 |
| 1 | `VERSION = 4` | uint256 大端，左补 0 |
| 2 | `chainId` | uint256 大端 |
| 3 | 合约地址 | 20B 大端，左补 12 个 0 |
| 4 | `sessionId` | **bytes16：16B 原样 + 右侧 16 个 0**（ABI bytesN 右补规则） |
| 5 | `lastEpoch` | uint32 大端，左补 0 |
| 6 | `lastBlockHash` | 32B |
| 7 | `stateRoot` | 32B |
| 8 | `headerRoot` | 32B |
| 9–12 | `rewards[0..3]` | uint128 大端，各 1 字 |
| 13 | `prize` | uint128（v4 必须等于会话 `playerPool`；字段布局不变） |
| 14 | `totalFee` | uint128（`feeCreate + (popcount(joinedMask)-1)*feeJoin`；该字本就占满 32B，digest 布局不变） |
| 15 | `winner` | uint8（v4：0..7 座位号 或 255 无胜者/平局/冻结） |
| 16 | `result` | uint8 |

### 5.3 链下编码（零依赖 JS 草案）

```js
// src/chain/evm-settlement.js（新增）
const W  = (n) => bigEndian32(n);        // uint → 32B 大端左补 0
const B  = (u8) => rightPad32(u8);       // bytesN → 右补 0 到 32B

const words = [
  DOMAIN_HASH,                            // keccak256("PummelSettlement") 的 32B
  W(4n), W(BigInt(chainId)), W(BigInt(contract)),
  B(sessionId16), W(BigInt(lastEpoch)),
  lastBlockHash, stateRoot, headerRoot,
  ...rewards.map((r) => W(BigInt(r))),
  W(BigInt(prize)), W(BigInt(totalFee)), W(BigInt(winner)), W(BigInt(result)),
];
const digest = keccak256(concat(words)); // 544B → 32B
```

仓库目前只有 Blake3（`src/shared/blake3.js` 一类），**需要补 ~120 行纯 JS keccak-256**（Node `crypto` 的 `sha3-256` 是 NIST SHA-3，不是以太坊 Keccak-256，不能直接用）。

### 5.4 `headerRoot` 口径

```
headers = 该局 0..lastEpoch 的 BlockHeader 原始字节（214B，decodeBlockHeader 可读）
leaves[i] = headerHash(headers[i])            // 复用 protocol.js 的 headerHash
headerRoot = headers.length === 0 ? bytes32(0) : merkleRootFromNodes(leaves)   // Blake3
```

合约把 `headerRoot` 视为不透明 bytes32，只放进事件（争议时链下可用 headers 复算）。与 `stateRoot` 一样，真实性由 ≥3/4 验证者签名背书（见 §10）。

---

## 6. 签名与验证者集合

### 6.1 双钥模型

| 层 | 算法 | 密钥归属 |
| --- | --- | --- |
| 链下锁步链（BlockHeader / EndBlock） | Ed25519 + Blake3 | 不变（`descriptor.miners[i].pubkey`） |
| EVM 结算层 | secp256k1（`ecrecover`） | 每个验证者另持一把结算私钥，地址登记在 `validators[valEpoch][i]` |

为什么不用 Ed25519 上 EVM：EIP-665 的 Ed25519 预编译自 2018 年停滞，纯 Solidity 验签要几十万 gas；`ecrecover` 是预编译，3000 gas/次。

### 6.2 签名格式

- 65 字节：`r(32) || s(32) || v(1)`，`v ∈ {27, 28}`。
- **强制 low-s**：`s ≤ 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0`（secp256k1n/2），拒绝高位 s（防延展）。
- `ecrecover(digest, v, r, s)` 返回 0 地址 → 拒绝。
- 签名者必须在 `validators[session.valEpoch]` 中；同一索引只计一次；`sigs.length ≤ 4`（硬上限，防 gas 灌水）。
- 通过条件：`validDistinctSigners >= 3`（QUORUM = 3，常量）。

验证伪码：

```solidity
uint256 seen; uint256 valid;
for (uint i; i < sigs.length; ++i) {
    address a = recoverLowS(digest, sigs[i]);      // 0 则 revert
    uint idx = indexIn(validators[sess.valEpoch], a);  // 不在表内则 revert
    if ((seen >> idx) & 1 == 1) revert DuplicateSigner();
    seen |= 1 << idx; valid++;
}
if (valid < 3) revert QuorumNotMet();
```

### 6.3 验证者轮换

- `setValidators(address[4])`：仅 owner；`valEpoch++`；写 `validators[valEpoch]`；事件 `ValidatorsChanged`。
- 会话在 `open` 时记录 `valEpoch`，之后轮换不影响已开会话（快照隔离）。
- 0 地址禁止作为验证者；必须 4 个互异地址。

---

## 7. 四个业务入口

### 7.1 函数签名

```solidity
// 全部 non-payable（积分托管，不发送任何 ETH）；v4 多座位签名
function open(
    bytes16 sid, address[8] calldata seatWallets,
    uint128 rewardBudget, uint128 stakePerPlayer,
    uint128 feeCreate, uint128 feeJoin,
    uint32 deadline, bytes32 rulesHash, bytes32 genesisHash
) external;

function join(bytes16 sid) external;

function settle(bytes16 sid, Settlement calldata s, bytes[] calldata sigs) external;

function challenge(bytes16 sid, bytes32 evidenceHash) external;

function resolveFrozen(
    bytes16 sid, uint128[4] calldata rewards, uint8 winner
) external;
```

ABI 串（cast / viem 用）：

```
open(bytes16,address[8],uint128,uint128,uint128,uint128,uint32,bytes32,bytes32)
join(bytes16)
settle(bytes16,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8),bytes[])
challenge(bytes16,bytes32)
resolveFrozen(bytes16,uint128[4],uint8)
```

> v4 selector 对照（`cast sig`）：`open` = `0xf7ea76e5`（9 参，calldata 516 B）、`resolveFrozen` = `0x42257701`（3 参，calldata 196 B，已删去 `prize`）；`settle` 仍为 `0xfa3896bf`、`resolveDispute` 仍为 `0x18a85483`（`Settlement` tuple 与 `VERSION` 都在摘要里，tuple ABI 未变），`join`/`challenge`/`expire`/`withdraw`/治理/视图 selector 不变。`scripts/evm-relayer.mjs` CLI `open` 已删除 `--prize`（明确报错提示改用 `--stake-per-player`），支持 `--seat-wallets`（逗号 1..8 地址、JSON 数组字符串或 JSON 文件数组，不足 8 个补零地址到 8）或 `--host-address/--player1` 兼容旧两参（实施计划兼容保留）；`resolve-frozen` 的 `--prize` 同样报错移除，`--winner` 仅允许 `0..7` 或 `255`（默认 255）。

### 7.2 `open` / `join`

`open`（v4 多座位）：

- 校验 `sid != 0`、`deadline > block.timestamp`、会话未占用、验证者已注册。
- 遍历 `seatWallets[0..7]`：0 地址跳过（空/机器人座位），非零地址必须互不重复，且必须包含 `msg.sender`（记 `hostSeat`），否则 `BadSeatWallets`；计算 `nonzeroMask`；要求 `uint256(stakePerPlayer) * 8 < 2^128`（否则 `BadSeatWallets`，防 `playerPool` 溢出）。
- 校验 `points[host] >= rewardBudget + stakePerPlayer + feeCreate`，否则 `InsufficientPoints`；随后从 `points[host]` 扣除。
- 写入 `host`、`seatWallets[8]`、`joinedMask = 1 << hostSeat`、`nonzeroMask`、`rewardBudget`、`stakePerPlayer`、`playerPool = stakePerPlayer`、`feeCreate`、`feeJoin`、`rulesHash`、`genesisHash`、`deadline`、治理参数快照与 `valEpoch`。
- 初始状态：若 `(joinedMask & nonzeroMask) == nonzeroMask`（例如全部为 host 单人或其余均为空座位）→ `Active`；否则 `Opened`。
- `emit SessionOpened(sid, host, seatWallets, rewardBudget, stakePerPlayer, playerPool, feeCreate, feeJoin, deadline, valEpoch, rulesHash, genesisHash)`（17 数据字；见 §11）。

`join`：

- `state == Opened` 否则 `BadState`；`msg.sender` 必须在 `seatWallets` 中且其座位未加入，否则 `BadPlayer`。
- 费用 `stakePerPlayer + feeJoin`；`points[msg.sender] >= cost` 否则 `InsufficientPoints`；随后扣除。
- `playerPool += stakePerPlayer`；`joinedMask |= 1 << seatIndex`；若 `(joinedMask & nonzeroMask) == nonzeroMask` 则 `state = Active`，否则保持 `Opened` 等剩余真人座位。
- `emit SessionJoined(sid, msg.sender, seatIndex, stakePerPlayer, feeJoin)`（3 数据字）。

### 7.3 `settle`

任何人可调（relayer 或持证据的玩家）。按顺序检查（与 `contracts/PummelSettlement.sol` 的 `settle` 一致）：

1. `s.state == Active || s.state == Pending`，否则 `BadState(state)`。
2. `s.sessionId == sid`，否则 `PayloadSessionMismatch`；`digest = settlementDigest(s)`。
3. **Active 分支**：
   - `require(block.timestamp <= uint256(sess.deadline) + uint256(sess.settleGraceSnap))`，否则 `Expired`（用 open 时快照，不读当前 `settleGrace`）。
   - 载荷检查（`_checkSettlement`）：`result > 2` → `BadResult`；`result == 0` 要求 `winner <= 7`，`result != 0` 要求 `winner == 255`，否则 `BadWinner`；`prize != sess.playerPool` → `BadPrizePool`；`totalFee != feeCreate + (popcount(joinedMask)-1)*feeJoin` → `BadFeeTotal`；`Σrewards > rewardBudget` → `RewardsExceedBudget`；`Σrewards + prize + totalFee > escrow` → `Overdraw`。
   - 签名验证（§6.2，`_verifySigners`）：`1 ≤ sigs.length ≤ 4`，每条 65B、low-s、`v ∈ {27,28}`、`ecrecover != 0`、在 `validators[sess.valEpoch]` 内、去重，`validSigs ≥ 3` 否则 `QuorumNotMet`。
   - `result == 1` → 直接 `Frozen`（不派款，存 `pendingDigest` 备查 `resolveFrozen`），`emit SessionFrozen(sid, digest, s)`（完整证书上链）。
   - `challengeWindowSnap == 0` → `_execute(...)`：`_payout` 校验 `Σrewards ≤ rewardBudget`（否则 `RewardsExceedBudget`）与 `Σ+prize+fee ≤ escrow`，状态 `Settled`，按 §9 派款（`_payoutPlayerPool`：若 `winner ∈ 0..7` 且该座位为已加入的非零钱包则 `credit[seatWallets[winner]] += playerPool`，否则把 `stakePerPlayer` 逐座退给已加入座位），`emit SessionSettled`。
   - `challengeWindowSnap > 0` → `state = Pending; pendingAt = now; pendingDigest = digest; pendingValidSigs = validSigs`；`emit SettlementProposed(sid, digest, now32, s)`（完整证书 + digest，任何人可离线复算/续跑 finalize）。
4. **Pending 分支**（不再验签）：`digest == sess.pendingDigest` 否则 `PendingDigestMismatch`；`block.timestamp >= uint256(sess.pendingAt) + uint256(sess.challengeWindowSnap)` 否则 `PendingNotMature`；`_execute(...)` 用缓存的 `pendingValidSigs` 派款（`sigs` 可传空数组）。

`_execute` 的余额检查在 Active 分支的 `_checkSettlement` 已做；`_payout` 内部再强制一次 `Σrewards ≤ rewardBudget` 与 `Σ+prize+fee ≤ escrow`（`resolveFrozen`、`resolveDispute(false)` 与 finalize 共用同一 `_payout`）；用 CEI：先改状态、记 `credit[]`（纯存储记账，无外部调用，`withdraw()` 也只是 `credit → points` 记账）。

### 7.4 `challenge`

按顺序检查：`state == Pending`（否则 `BadState`）；`block.timestamp < uint256(sess.pendingAt) + challengeWindowSnap`（否则 `ChallengeClosed`）；`evidenceHash != 0`（否则 `BadEvidenceHash`）；`points[msg.sender] >= challengeBondSnap`（否则 `InsufficientPoints`），并从 `points[msg.sender]` 扣除 `challengeBondSnap`（open 时快照，事后改 `challengeBond` 不影响本会话）。

- `s.state = Disputed; s.challenger = msg.sender; s.bond = challengeBondSnap; s.evidenceHash = evidenceHash`。
- `emit SessionChallenged(sid, msg.sender, evidenceHash, challengeBondSnap)`。
- 分歧由 `resolveDispute` 处理（§10）。同一会话只能被挑战一次（进入 Disputed 即离开 Pending）。

---

## 8. 辅助 / 治理入口（不属于四个业务入口）

| 函数 | 权限 | 行为 |
| --- | --- | --- |
| `mintPoints(address to, uint256 amount)` | owner | **演示水龙头**（唯一增发入口）：`to == 0 → ZeroAddress`；`amount == 0 → BadAmount`；`points[to] += amount; totalMinted += amount; emit PointsMinted(to, amount)`。无上限，但积分不可转让/不可提现为任何资产，仅用于演示与测试 |
| `expire(bytes16 sid)` | 任何人 | `state ∈ {Opened, Active}` 且 `now > deadline + settleGraceSnap` → `Cancelled`；`_refundEscrow`：每个已加入座位退 `stakePerPlayer + (host ? feeCreate : feeJoin)` 到 `credit[]`，剩余 `rewardBudget` 退 `credit[host]`（`rb > 0` 时另发一条）；按收款人各 emit 一条 `SessionCancelled(sid, to, refund)`（`uint256`）。v4 下任何已加入座位（不一定等于 host）都可被 `expire` 退款，未加入的非零座位不退 |
| `withdraw()` | 任何人（自己） | `credit[msg.sender]` 清零后加到 `points[msg.sender]`（credit → points，**无外部转账/无 ETH/无代币**）；无 credit revert `NoCredit`；`emit Withdrawn(msg.sender, amount)` |
| `setValidators(address[4])` | owner | `valEpoch++`；写新表；禁 0 地址/重复地址；`emit ValidatorsChanged` |
| `setTreasury(address)` | owner | 禁 0 地址；`emit TreasuryChanged` |
| `setArbiter(address)` | owner | 禁 0 地址；`emit ArbiterChanged` |
| `setChallengeConfig(uint32 window, uint256 bond)` | owner | 改挑战期/保证金（bond 单位为积分）；`emit ChallengeConfigChanged` |
| `setSettleGrace(uint32 grace)` | owner | 改结算宽限期；`emit SettleGraceChanged` |
| `setDisputeTimeout(uint32 timeout)` | owner | `timeout >= MIN_DISPUTE_TIMEOUT`（1 天，否则 `BadTimeout`）；改全局 `disputeTimeout`（仅影响之后 open 的新会话快照），`emit DisputeTimeoutChanged` |
| `transferOwnership(address next)` | owner | 两步迁移第 1 步：`pendingOwner = next`（`next == 0` 表示取消 pending，不会把 owner 设为 0），`emit OwnershipTransferStarted(owner, next)` |
| `acceptOwnership()` | pendingOwner | `pendingOwner != 0 && msg.sender == pendingOwner`（否则 `NotPendingOwner`）；`owner` 更新、`pendingOwner` 清零，`emit OwnershipTransferred(prev, next)` |
| `expireFrozen(bytes16 sid)` | 任何人 | `state == Frozen` 且 `now >= frozenAt + disputeTimeoutSnap`（否则 `NotExpired`）→ `Cancelled` + `_refundEscrow`（已加入座位按 `stakePerPlayer + feeCreate/feeJoin` 退、余 `rewardBudget` 退 host；不发矿工奖励/手续费），`emit DisputeTimedOut(sid, false, 0)` |
| `expireDisputed(bytes16 sid, Settlement calldata s)` | 任何人 | `state == Disputed` 且 `now >= disputedAt + disputeTimeoutSnap` 且 `digest(s) == pendingDigest`（否则 `PendingDigestMismatch`）；把 `bond` 记入 `credit[challenger]`（退还给挑战者而非没收给 host），再 `_execute` 原 pending 证书（`state = Settled`），`emit DisputeTimedOut(sid, true, bond)` |
| `resolveDispute(bytes16 sid, bool uphold, Settlement calldata s)` | arbiter | 见 §10（`uphold=true` 走 `_refundEscrow` 拆分退款；`false` 走 `_payout` 上限校验） |
| `resolveFrozen(bytes16 sid, uint128[4] calldata rewards, uint8 winner)` | arbiter | `state == Frozen`；`winner <= 7 || winner == 255` 否则 `BadWinner`；`Σrewards ≤ rewardBudget` 否则 `RewardsExceedBudget`；奖品池固定取 `sess.playerPool`（不是入参，arbiter 不能改奖池）；`_payout` 完成守恒派款（fee 给 treasury）；`emit FrozenResolved(sid, digest, rewards, playerPool, winner)` |

- `resolveFrozen` 的派款：`validators[i] ← rewards[i]`、`_payoutPlayerPool` 按 `winner`（0..7 已加入真人座位 → 该座位得 `playerPool`；255 / 空座位 / 未加入座位 → 各已加入座位退 `stakePerPlayer`）、`treasury ← feeCreate + (popcount(joinedMask)-1)*feeJoin`、`host ← rewardBudget − Σrewards`。要"全额退款"由 arbiter 传 `rewards` 全 0、`winner = 255` 达成（fee 仍付 treasury，质押池按座位退回）。
- owner / arbiter 生产环境必须为多签；v1 不做时间锁，列为已知中心化点。

---

## 9. 派款规则与算例

`_execute`（settle / finalize / resolveDispute(false)）与 `resolveFrozen` 共用 `_payout`，写入 credit：

```
feeTotal = feeCreate + (popcount(joinedMask) - 1) * feeJoin
require(Σ rewards[i] ≤ rewardBudget)                      // 否则 RewardsExceedBudget
require(Σ rewards[i] + playerPool + totalFee ≤ escrow)    // 否则 Overdraw；v4 中 prize 必须 == playerPool
validators[valEpoch][i] += rewards[i]                     // i = 0..3，0 跳过
_payoutPlayerPool：
  winner <= 7 且 seatWallets[winner] != 0 且 joinedMask 含 winner
      → credit[seatWallets[winner]] += playerPool        // 已加入真人座位赢走整个质押池
  否则 → 对每个已加入座位 i：credit[seatWallets[i]] += stakePerPlayer  // 无胜者/平局/冻结/空座位：原路退质押
treasury                += feeTotal
host                    += rewardBudget − Σ rewards        // 未用预算退回 host；host 自己的质押已含在 playerPool/stake 退款中
// 守恒：Σ rewards + stake 退款/playerPool + feeTotal + (rewardBudget − Σrewards) == escrow
```

算例（单位：积分，`rewardScale = 1` 时与链下账本积分 1:1）：

- v4 三人真人：`seatWallets=[host,p1,p2,0,0,0,0,0]`、stakePerPlayer=1000、rewardBudget=5000、feeCreate=10、feeJoin=5 → `open` 扣 host 6010（budget 5000 + stake 1000 + feeCreate 10），`playerPool=1000`；p1、p2 依次 `join` 各扣 1005，`playerPool=3000`、`feeTotal = 10 + 2*5 = 20`、escrow = 5000 + 3000 + 10 + 2*5 = 8020。
- `settle`：winner 座位 2、prize=playerPool=3000、rewards=[150,50,0,0]（Σ=200 ≤ 5000）、totalFee=20 → p2 得 3000、treasury 得 20、validators 得 200、host 退 5000−200=4800；合计 8020（与 presigned Phase E 实跑一致）。
- v4 含机器人空座位：`seatWallets=[host,p1,0,0,0,0,0,0]`、stakePerPlayer=500、rewardBudget=2000、feeCreate=10、feeJoin=5；`open` host 扣 2510；`join` 后 `playerPool=1000`、feeTotal=15、escrow=3015；若证书 `winner=2`（空座位）、prize=1000，`_payoutPlayerPool` 判定空座位不可收款 → host 与 p1 各退 500，host 另退未用预算 2000−100=1900；treasury 15、validators 100；合计 host 2400 + p1 500 + 100 + 15 = 3015（与 presigned Phase F 实跑一致）。
- `result == 2`（draw）或 `result == 1`（audit-freeze）：证书 `prize` 仍必须等于 `playerPool`、`winner == 255`；正常结算/裁决中 `_payoutPlayerPool` 走无胜者退款路径；冻结前不派款，等 `resolveFrozen` 的 `winner` 决定归属。

---

## 10. 挑战期与争议处理（arbiter 裁决）

- 部署参数 `challengeWindow`：PoC 设 0（一阶段，`settle` 当场派款，即"一局一次结算"）；真钱场景建议 ≥ 1 小时。每个会话在 `open` 时快照 `challengeWindowSnap / settleGraceSnap / challengeBondSnap`，之后 owner 调 `setChallengeConfig / setSettleGrace` 只影响新会话。
- 两阶段流程：
  1. `settle` 首次调用 → `Pending`，存 `pendingDigest / pendingAt / pendingValidSigs`，不派款；事件 `SettlementProposed(sid, digest, pendingAt, s)` **携带完整 `Settlement`**（`rewards / prize / totalFee / lastBlockHash / stateRoot / headerRoot …`），indexer 可离线重建证书，finalize 方不必依赖提议者重新提供 calldata。
  2. 窗口内（`pendingAt + challengeWindowSnap` 之前）任何人可 `challenge(sid, evidenceHash)` 并从自己的 `points[]` 押 `challengeBondSnap` 积分 → `Disputed`。
  3. 窗口未挑战：任何人再次 `settle(sid, s, sigs)`（`digest == pendingDigest` 即可，`sigs` 可传空数组，不再重复验签）→ 派款。
- `resolveDispute(sid, uphold, s)`（arbiter）：
  - `uphold == true`（挑战成立）：`Cancelled`；`_refundEscrow` 拆分退款——Active 会话 `feeJoin` 记 `credit[player1]`、`escrow − feeJoin` 记 `credit[host]`（Opened 会话全退 host），挑战者 `bond` 记 `credit[challenger]`；`emit DisputeResolved(sid, true)` + 按收款人各一条 `SessionCancelled`。v1 对作恶验证者**不罚没**（后续再做 slash）。
  - `uphold == false`（挑战驳回）：`require(digest(s) == pendingDigest)` → `_execute` 派款（同一套 `_payout` 上限校验）；`bond` 归 host；`emit DisputeResolved(sid, false)` + `SessionSettled`。
- 挑战证据（replay JSON、headers、`diffShards` 定位）不上链，只把 `evidenceHash` 与裁决结果上链。
- **已知局限**：v1 争议裁决依赖 arbiter 多签，是"信任中心"，不是 trustless。后续可把裁决换成：提交 `replay` 证据 → 用现有 `replay.js` 的确定性重放 + `diffShards` 分片二分定位 → 链上（或 zk）判定；再往后上 zkVM validity proof（§15）。
- 为什么 `Settlement` 不存 storage：`Pending` 只存 32B digest；`resolveDispute`/二次 `settle` 时由调用者重新带 `s`，用 digest 相等做绑定（keccak 抗碰撞）。完整证书在 `SettlementProposed` / `SessionFrozen` 事件 data 里（静态 tuple，无动态偏移），`FrozenResolved` 也带 `digest` 以绑定冻结时的证书。

---

## 11. 事件与错误码

### 事件

```solidity
event SessionOpened(bytes16 indexed sid, address indexed host, address[8] seatWallets,
    uint128 rewardBudget, uint128 stakePerPlayer, uint128 playerPool,
    uint128 feeCreate, uint128 feeJoin, uint32 deadline, uint16 valEpoch,
    bytes32 rulesHash, bytes32 genesisHash);   // data = 17 字
event SessionJoined(bytes16 indexed sid, address indexed player, uint8 seatIndex,
    uint128 stakePerPlayer, uint128 feeJoin);   // data = 3 字
event SettlementProposed(bytes16 indexed sid, bytes32 digest, uint32 pendingAt, Settlement s); // data = digest,pendingAt + 13 字证书
event SessionSettled(bytes16 indexed sid, bytes32 digest, uint8 result, uint8 winner,
    uint32 lastEpoch, bytes32 lastBlockHash, bytes32 stateRoot, bytes32 headerRoot,
    uint128 prize, uint128[4] rewards, uint128 totalFee, uint8 validSigs);
event SessionFrozen(bytes16 indexed sid, bytes32 digest, Settlement s);                        // data = digest + 13 字证书
event SessionChallenged(bytes16 indexed sid, address indexed challenger, bytes32 evidenceHash, uint256 bond);
event DisputeResolved(bytes16 indexed sid, bool upheld);
event DisputeTimedOut(bytes16 indexed sid, bool wasDisputed, uint256 bondReturned);
event FrozenResolved(bytes16 indexed sid, bytes32 digest, uint128[4] rewards, uint128 prize, uint8 winner);
event SessionCancelled(bytes16 indexed sid, address indexed to, uint256 refund);               // 每个收款人一条；全额 uint256
event Withdrawn(address indexed to, uint256 amount);
event PointsMinted(address indexed to, uint256 amount);
event ValidatorsChanged(uint16 indexed valEpoch, address[4] validators);
event TreasuryChanged(address treasury);
event ArbiterChanged(address arbiter);
event ChallengeConfigChanged(uint32 window, uint256 bond);
event SettleGraceChanged(uint32 grace);
event DisputeTimeoutChanged(uint32 timeout);
event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
```

证书事件均为静态元组（无动态偏移）：`SettlementProposed` data 15 字（`digest, pendingAt` + 13 字证书）、`SessionFrozen` 14 字（`digest` + 13 字）、`SessionSettled` 14 字、`FrozenResolved` 7 字（`digest, rewards[4], prize, winner`）。v4 的 `SessionOpened` 为 17 字（`seatWallets[8]` + `rewardBudget, stakePerPlayer, playerPool, feeCreate, feeJoin, deadline, valEpoch, rulesHash, genesisHash`），`SessionJoined` 为 3 字（`seatIndex, stakePerPlayer, feeJoin`）；`Settlement` 证书事件仍为 13 字 tuple，布局不变。索引器只靠事件即可还原全部结算历史（`stateRoot / headerRoot / lastBlockHash / rewards` 均只在事件里，不落存储）——`src/chain/evm-indexer.js` 按 v4 签名解码并按 `blockNumber` 分块 `eth_getLogs` 投影（§13.7）：`SessionOpened` 计算 `nonzeroMask` 和 host 座位 `joinedMask`（全加入则 `Active`），`SessionJoined` 累加 `playerPool` 并更新 `joinedMask`/`joinedCount`，`reconcile` 的 escrow 公式为 `rewardBudget + playerPool + feeCreate + max(joinedCount-1,0)*feeJoin`。

### 自定义错误

```solidity
error NotOwner();
error NotPendingOwner();
error NotArbiter();
error BadTimeout();
error BadState(uint8 state);
error ZeroAddress();
error BadAmount();              // mintPoints 金额为 0
error InsufficientPoints();     // open / join / challenge 时 points[] 余额不足
error BadDeadline();
error BadSessionId();           // open 时 sid == 0
error BadPlayer();              // join 时非 seatWallets 成员或该座位已加入
error BadSeatWallets();         // open 时 seatWallets 非法：无 host / 非零地址重复 / 全为空 / stakePerPlayer*8 溢出
error SessionExists();
error UnknownSession();         // 保留（当前实现用 BadState(None)/NoValidators 表达）
error NoValidators();           // open 时 validators[valEpoch][0] == 0
error BadValidators();          // setValidators 地址重复
error PayloadSessionMismatch();
error PendingDigestMismatch();  // Pending finalize / resolveDispute 时 digest != pendingDigest
error BadSignatureLength();     // sigs 为空 / > 4 / 单条 != 65B
error SignatureMalleable();     // 高位 s
error InvalidSignature();       // ecrecover == 0 或不在验证者表
error DuplicateSigner();
error QuorumNotMet();
error BadResult();
error BadWinner();              // result==0 时 winner>7；result!=0 时 winner!=255；resolveFrozen 的 winner>7 且 !=255
error BadPrizePool();           // v4：证书 prize != sess.playerPool
error BadFeeTotal();
error RewardsExceedBudget();    // Σrewards > rewardBudget（_payout：settle/finalize/resolveDispute(false)/resolveFrozen）
error Overdraw();               // Σrewards + prize + totalFee > escrow
error PendingNotMature();
error ChallengeClosed();
error BadEvidenceHash();        // challenge 时 evidenceHash == 0
error NotExpired();
error Expired();                // settle 时 block.timestamp > deadline + settleGrace
error NoCredit();
```

> 积分改造删除了 `BadValue` / `BadBond` / `TransferFailed`（不再比较 `msg.value`，也不再做外部转账），新增 `BadAmount` / `InsufficientPoints`。v4 进一步新增 `BadSeatWallets` / `BadPrizePool` 并删除 `PrizeWithoutWinner`（改由 `BadPrizePool` + `BadWinner` 表达：奖品池恒等于 `playerPool`，非正常结果必须 `winner == 255`）。

---

## 12. Gas 与成本估算

按 EVM 常量粗估（±30%）；部署与争议/仲裁路径已有本地 anvil 实测，见下方「实测」与 §13.5：

| 操作 | 主要开销 | 估算 / 实测 gas |
| --- | --- | --- |
| 部署 | 代码（当前 initcode 15,710 B，200 gas/B ≈ 2.81M）+ 3 个构造存储槽 | 当前本地 anvil estimateGas 3,115,561（§13.5；旧 12,507 B 版本历史值 2,781,699） |
| `open`（新会话） | 10–11 个冷 SSTORE（含 3 个参数快照）+ 1 个 `points` 扣减 + calldata + event | ~190–230k |
| `join` | 1–2 个 SSTORE + `points` 扣减 + event | ~30–50k |
| `settle`（`challengeWindowSnap == 0`，一次派款） | 3–4×ecrecover（3k/次）+ 状态写 + 5–6 个 `credit` 冷写 + event | 实测 224,005（4 签，§13.4） |
| `settle` 两阶段：提议 → 期满 finalize（空 sigs） | 提议只写 pending 字段并 emit 完整证书；finalize 不验签直接派款 | 实测 116,963 + 199,105（§13.5） |
| `challenge` | `points` 扣减 + 3–4 个 SSTORE + event | ~45–65k |
| `resolveDispute(false)` / `(true)` | 执行派款 + bond 归 host / 取消 + 拆分退款（host+player1）+ 退 bond | 实测 99,577 / 99,626（§13.5） |
| `settle(result=1)` → Frozen / `resolveFrozen` | 冻结并 emit 完整证书 / arbiter 派款 | 实测 94,396 / 104,898（§13.5） |
| `expire` | 状态写 + `credit` 写（host，Active 时另加 player1）+ 1–2 条 `SessionCancelled` event | 实测 41,663（§13.5，Opened） |
| `withdraw` | `credit` 清零 + `points` 写入（无外部 call） | 实测 28,296（§13.5） |
| 治理 `setValidators` / `setChallengeConfig` | 4+1 个 SSTORE / 2 个 SSTORE | 实测 126,905 / 52,456（§13.5） |
| `mintPoints` | 2 个 SSTORE（`points`、`totalMinted`）+ event | ~45–55k（未单列进 gas 表） |

按 L2 地板价量级估算：`settle` 的 L2 执行费在 $0.004 量级（0.005 gwei 地板），加上 `Settlement`+4 签名的 calldata（约 700–900B）L1 数据费，单局总成本美分级。以上 gas 以 ETH 计价支付（仅链上 gas 成本，与合约内托管的积分无关）。以实测为准。

---

## 13. 链下改造清单（仓库接缝）

### 13.1 新增 `src/chain/evm-settlement.js`

| 导出 | 作用 |
| --- | --- |
| `SETTLEMENT_DOMAIN_HASH` | `keccak256("PummelSettlement")` 常量 |
| `encodeSettlement()` / `settlementDigest({ chainId, contract, settlement })` | §5 的 17 字编码 + keccak → 32B digest |
| `computeHeaderRoot(headers)` | `merkleRootFromNodes(headers.map(headerHash))`；空 → 32B 零 |
| `buildEvmSettlement({ descriptor, settlement, node })` | 从现有产物组装 `Settlement`（见下表） |
| `keccak256(bytes)` | 纯 JS Keccak-256（~120 行，零依赖） |

已落地：`src/chain/evm-settlement.js`（额外导出 `keccak256Hex`、`settlementDigestPreimage`、`settlementDigestHex`、`addressToBytes`、`SETTLE_SIGNATURE`、`SETTLEMENT_TUPLE_TYPE`；`buildEvmSettlement` 的 v4 规则：`result==0` 时 `winner` 为 `0..7` 座位（99B EndBlock 取 `winnerSeat` 并核对显式 `settlement.winner`；95B legacy 要求显式 `winner ∈ {0,1}`），`result ∈ {1,2}` 强制 `winner = 255`，`prize` 恒为 `playerPool`（`playerPool`/`expectedPlayerPool`/`descriptor.playerPool`/`humanCount*stakePerPlayer` 多来源必须一致，有池源时显式 `prize` 也必须等于池；无池源时保留 legacy `prize` 回退默认 0），`totalFee` 取 `expectedTotalFee` 或 `descriptor.totalFee`（legacy 回退 `decoded.totalFee` 时校验 `== feeCreate + feeJoin`），并校验 `Σrewards ≤ rewardBudget`；另接受 `rewardScale`（默认 `1n`）：奖励金额、`playerPool` 与默认 `rewardBudget` 同乘该系数——积分模式下默认 1:1，仅作可选倍率（不再有 `1e12 → wei` 的默认），显式 `rewardBudget` 不缩放）。测试：`tests/chain-evm-settlement.test.mjs`（含 golden digest、136B rate 边界 keccak 向量与 v4 `playerPool`/`prize` 多来源一致性矩阵；golden 已与 viem `keccak256(abi.encode(...))` 及链上合约 `settlementDigest()` 视图逐字节对齐）。

字段来源：

| Settlement 字段 | 来源 |
| --- | --- |
| `sessionId` | `descriptor.sessionIdHex`（16B） |
| `lastEpoch` / `lastBlockHash` | `settlement.lastEpoch`；`decodeEndBlock(endBlockHex).lastBlockHash` |
| `stateRoot` | `node.tipStateRoot`（最后一个 BlockHeader 的 `newStateRoot`） |
| `headerRoot` | `computeHeaderRoot(settlement.headersHex)` |
| `rewards[4]` | `settlement.rewards`（按 `minerId` ↔ `descriptor.miners` id 升序槽位映射，缺省 0；单位由调用方换算） |
| `prize` | v4 会话 `playerPool`（`playerPool` / `expectedPlayerPool` / `descriptor.playerPool` / `humanCount*stakePerPlayer` 须一致；× `rewardScale`），无池源时回退 legacy `prize`（默认 0，× `rewardScale`） |
| `totalFee` | `expectedTotalFee` 或 `descriptor.totalFee`（v4 期望平台费 `feeCreate + (humanCount-1)*feeJoin`）；两者均缺时回退 `decodeEndBlock(...).totalFee` 并校验 `== feeCreate + feeJoin`（legacy Duel 兼容）；`expectedChainTotalFee` 单独核对链下 EndBlock `totalFee` |
| `winner` / `result` | `result` 取 `decodeEndBlock(...).result`；`winner`：99B `outcomeCommit` 时 `result==0` 取 `winnerSeat ∈ 0..7`、非 0 强制 `255`（显式 `settlement.winner` 若给必须一致）；95B legacy `result==0` 取 `settlement.winner ∈ {0,1}`、非 0 强制 `255` |

### 13.2 其他改动（状态）

- `contracts/PummelSettlement.sol` + `test/foundry/PummelSettlement.t.sol`（自包含、不依赖 forge-std）；`foundry.toml` 指定 solc 0.8.24 / optimizer 200 / cancun。Foundry 用例共 79 项（77 个 test 函数含 fuzz + 2 个状态机 invariant 函数；`forge test --match-path "test/foundry/*" -vv` 由 CI `evm-contract-and-e2e` job 每次 push 实跑）；`forge build`：runtime 15,375 B / initcode 15,710 B，与 `contracts/PummelSettlement.artifact.json` 一致（可用 `npm run contract:artifact` 重建）。**积分托管版**（2026-12-19）：合约改为内部积分账本（无 ETH、无 ERC-20、无 payable 入口），Foundry 测试同步重写（`vm.deal` → owner `mintPoints`；`MsgValue` 用例改为 `InsufficientPoints`；`withdraw` 断言 credit→points 且 ETH 余额不变；invariant 断言 `totalMinted == Σ(points+credit) + escrow/bond` 且 `address(contract).balance == 0`）。**P0/P1 加固后**（同日晚）：新增 9 个回归测试（参数快照 ×3、`SessionCancelled` uint256 全额、uint64 以上费用、`RewardsExceedBudget`、非 normal 带 prize revert、三处证书事件字数），62 test + 2 invariant = 64 项全过。
- **已完成**：`src/chain/evm-settlement.js`（§13.1）、`src/chain/secp256k1.js`、`src/chain/evm-tx.js`、`src/chain/evm-relayer.js`、`scripts/evm-relayer.mjs`（§13.3）。
- **已完成**：`descriptor.miners[i].settleAddress`（`room-chain.js`）——每个矿工席一把 dev-only 确定性 secp256k1 结算钥（域标签 `pummel-chain.room.v1:<roomId>:settle:<id>:<peerId>`，与 Ed25519 矿工/玩家钥分离；`roomChainSettleKey(roomId, minerId, peerId)` 导出原始派生，`settleAddressForMiner(id)` / `settleKeyForMiner(id)` 返回地址 / `{ privateKey(32B), privateKeyHex, address }`）。`descriptorToJson()` 直接带出 4 个 `settleAddress`（私钥永不进 JSON），`set-validators --descriptor d.json` 可一键注册。**dev-only：同房间任何人都能重算私钥，生产验证者地址/私钥由外部配置。**
- **已完成**：`src/shared/browser-chain-files.js` 白名单共 39 个模块：`secp256k1.js` / `evm-settlement.js` / `evm-tx.js` / `evm-descriptor.js` / `evm-browser-settlement.js`，以及拆分模块 `consensus-config.js` / `consensus-sync.js` / `consensus-gossip.js` / `consensus-finality.js` / `duel-payload.js` / `room-chain-config.js` / `room-chain-messaging.js`（全部无 `node:` 导入；`/chain/` 路由与 `build-site` 同步带出）。**`evm-relayer.js` 已移出白名单**（含 JSON-RPC 客户端，不下发浏览器）；descriptor 序列化/归一化抽到纯数据模块 `evm-descriptor.js`，`evm-relayer.js` 在 Node 侧 re-export 保持兼容。生产签名应在独立 relayer 或外部钱包。
- **已完成**：浏览器端结算签名面板（§13.4，**dev-only + 显式门禁**）——`src/chain/evm-browser-settlement.js`（纯 JS：`buildBrowserSettlementBundle / signBrowserSettlement / settlementExportJson`，从 `evm-descriptor.js` 导入）、`public/js/ui/chain.js` 的 `chainSettlementEl(app)` + `ensureChainSettlementEl(app)`（挂在 `<body>` 固定右下角，`#evm-settlement`，默认 chainId 84532 / rewardScale `1`（积分 1:1））；**仅当页面 `?evmSign=1`（或 `window.__P2P_EVM_SIGN__=true`）时才创建/显示**，标题标明「⛓ EVM 结算签名（dev-only）」并提示签名钥由公开房间信息推导、切勿用于真实资金；`renderChainStatus` 在 lobby/party 两种屏幕下驱动挂载，默认关闭时完全不暴露面板。
- **已完成**：`scripts/e2e-chain-duel.mjs --evm`（§13.4，EVM 阶段抽到 `scripts/lib/e2e-evm-stage.mjs`），`npm run e2e:chain:evm`；本地零依赖 anvil 版 `npm run e2e:chain:evm:local`（`scripts/e2e-chain-evm-local.mjs` + `scripts/lib/local-evm.mjs`）；管理/争议 184 断言 `npm run e2e:evm:admin-dispute`（`scripts/e2e-evm-admin-dispute.mjs`，含 S0b `mint-points`/`points` CLI、S1 三参数快照断言、S3 `resolveDispute(true)` 的 host 310 / player1 5 拆分退款、S4 `RewardsExceedBudget` 与 S6 部署幂等续跑+脚本版本/记录角色校验+积分守恒）；另有预收签名隔离 `npm run e2e:evm:presigned`（117 断言）；CI `evm-contract-and-e2e` job 自动跑 Foundry + 三个本地 E2E。
- **已完成**：部署 + 争议/仲裁路径（§13.5）——`contracts/PummelSettlement.artifact.json`（solc 0.8.24 产物）、`scripts/evm-deploy.mjs`（`npm run evm:deploy`）、`evm-tx.js` / `evm-relayer.js` / `scripts/evm-relayer.mjs` 增 `resolveDispute / resolveFrozen / setTreasury / setArbiter / owner,arbiter,treasury,challengeWindow,challengeBond,settleGrace` 视图、`info` 命令与合约创建交易（`to = null`、`computeCreateAddress`、`encodeSettlementDeployData`、`extractArtifactBytecode`、`deploySettlement`）。
- `src/chain/duel-match.js` 的 `buildSettlementPayload` 现有字段已够用，无需改动（`stateRoot` 由 `node.tipStateRoot` 传入 `buildEvmSettlement`）。
- `room-ledger.js` / `ledger.js` 保留为链下账本与镜像；合约为其 1:1 积分托管镜像（`activateRoomLedgerSession` ↔ `open`+`join`，`settleRoomLedgerSession` ↔ `settle`），同单位、不涉及真钱。
- 目标链建议 Base（OP Stack）/ Arbitrum One，PoC 用 Base Sepolia 或 Arbitrum Sepolia；域分离已用 `chainId + address(this)`，换链不改代码。

### 13.3 已落地：JS 侧 relayer（零依赖）

| 文件 | 作用 |
| --- | --- |
| `src/chain/secp256k1.js` | 纯 JS sha256 / HMAC-SHA256（RFC 4231/180-4 对齐）、secp256k1 曲线运算（Jacobian 坐标标量乘，单次 modInv）、RFC 6979 确定性 ECDSA（low-s、65B `r‖s‖v`，v∈{27,28}）、地址推导（压缩/非压缩公钥）、`recoverAddress` / `verifyDigest` / `isCanonicalSignature` |
| `src/chain/evm-tx.js` | 函数 selector、四业务入口 + 管理/仲裁/只读视图 + 积分扩展（`mintPoints(address,uint256)` / `points(address)` / `totalMinted()`）的 calldata 编码（`settle` 的静态 tuple 内联在 head，`bytes[] sigs` 走动态尾；`resolveDispute` 同样内联 tuple；含 `setTreasury / setArbiter` 与 `owner / treasury / arbiter / challengeWindow / challengeBond / settleGrace` 视图；与 viem `encodeFunctionData` 逐字节一致）、RLP、EIP-1559 交易签名 `signEip1559Tx`（`to = null/undefined` → 合约创建交易）、`encodeSettlementDeployData`（bytecode ++ owner/arbiter/treasury）、`computeCreateAddress`（CREATE 地址） |
| `src/chain/evm-relayer.js` | `JsonRpcClient`（基于 fetch，带超时 / 错误映射）；`EvmRelayer`：`openSession / joinSession / settleSession / settleFromPayload / challengeSession / expireSession / expireFrozenSession / expireDisputedSession / resolveDisputeSession / resolveFrozenSession / withdraw / setValidators / setTreasury / setArbiter / setChallengeConfig / setSettleGrace / setDisputeTimeout / transferOwnership / acceptOwnership / mintPoints`（全部发送 `value: 0n`，积分模式下没有任何命令携带 ETH）；`settleSession` 在估气/签名/广播前先 `eth_call getSession(sid)` 预检（`state ∈ {Active(2), Pending(3)}`、`settlement.prize == sess.playerPool`、`settlement.totalFee == sess.feeCreate + (popcount(joinedMask)-1)*sess.feeJoin`，不符 fail-fast 不耗 gas/nonce）；只读 `getSession`（`decodeSessionReturn` 33 字）与 `getEscrow / getCredit / getPoints / getTotalMinted / getValEpoch / getValidator / getOwner / getPendingOwner / getTreasury / getArbiter / getChallengeWindow / getChallengeBond / getSettleGrace / getDisputeTimeout / getMinDisputeTimeout`；`withKey()` 换发送方；**不传 `contract` 的实例**可 `deploySettlement({ artifact, owner, arbiter, treasury }, txOpts)`（创建交易，返回 `contract` / `predictedContract`）；`extractArtifactBytecode()` 兼容本仓库 artifact、Foundry（`bytecode.object`）与 solc standard-json（`evm.bytecode.object`）；`descriptorToJson / descriptorFromJson / validateEvmDescriptor` 纯数据往返与 v4 校验；`buildOpenParams / openValue`（`openValue` 语义 = open 所需**积分** `rewardBudget + stakePerPlayer + feeCreate`，默认 `rewardScale = 1n`）；`signSettlement`（按验证者钥对 digest 签名，拒绝重复钥） |
| `scripts/evm-relayer.mjs` | CLI：`address / digest / sign / mint-points / points / open / join / settle / challenge / expire / expire-frozen / expire-disputed / resolve-dispute / resolve-frozen / withdraw / set-validators / set-treasury / set-arbiter / set-challenge-config / set-settle-grace / set-dispute-timeout / transfer-ownership / accept-ownership / info / governance-calldata / safe-calldata / sync-record`；每条命令输出一个 JSON；`sign` 另支持 `--validator-key-env ENV`（可重复传多个环境变量名，与 `--validator-key` 互斥，私钥不进 argv）；`--dry-run` 只估气 + 本地签名不广播；`mint-points --to 0x.. --amount N`（owner 演示水龙头）；`points [--to 0x..]` 读 `points/credit/totalMinted`；`join` 不再接收 `--fee-join`，`challenge` 不再接收 `--bond`（bond 按链上 `challengeBond()` 从调用者积分扣）；`set-validators --descriptor d.json` 直接注册 `miners[].settleAddress`；`--network base-sepolia`（`https://sepolia.base.org` + 84532）与 `--network base-mainnet`（`https://mainnet.base.org` + 8453）预设；`--key-env VAR` / `--key-file PATH` 替代 `--key`（三者互斥）；`--mainnet-ack` 才允许主网链广播；离线 `governance-calldata`（别名 `safe-calldata`）`<set-validators\|set-challenge-config\|set-settle-grace\|set-dispute-timeout\|transfer-ownership\|accept-ownership\|set-treasury\|set-arbiter\|mint-points\|withdraw\|resolve-dispute\|resolve-frozen>` 用 `evm-tx.js` 编码器输出 `{ action, chainId, contract, value:"0", selector, data, safeBatch? }`，`--batch-only` 仅输出 Safe batch 数组，供 Safe 多签 owner/arbiter/treasury 使用（不需要私钥/RPC，§13.8）；`info` 与 `sync-record` 只调只读视图、无需私钥，`sync-record --record deployments/<network>.json [--dry-run]` 从链上原子刷新角色/参数并保留 `deployer/txHash/deployedAt/mainnetGate` |
| `scripts/evm-deploy.mjs` + `contracts/PummelSettlement.artifact.json` | `npm run evm:deploy`：从 artifact 构造创建交易部署合约（`--owner` 必填，`--arbiter/--treasury` 默认同 owner），部署后可顺带执行 `--validators a,b,c,d \| --descriptor d.json`、`--challenge-window N --challenge-bond points`、`--settle-grace N`（要求 `--key == owner`）；输出 `{ contract, predictedContract, deployer, chainId, owner, arbiter, treasury, validators, txs{deploy,setValidators,setChallengeConfig,setSettleGrace} }`。**部署 gas 仍需真实 ETH**（仅用于支付 L2 gas，与合约内积分托管无关）。**新增只读预检**：`--network base-sepolia` / `--preflight --from 0x..`（§13.5），输出余额/预测地址/gas/L1 数据费/就绪状态，不签名不广播。`--record deployments/base-sepolia.json` 写入幂等部署记录（`--force-redeploy` 强制新部署），重跑自动校验 runtime bytecode 并只补治理差异；`deployments/README.md` 定义字段与 Base Sepolia 彩排清单；`npm run evm:preflight:base-sepolia` 为只读占位预检；`npm run evm:preflight:base-mainnet` 为 Base 主网只读占位预检（§13.8）；详见 §13.6。**P2 前置检查**：带治理参数时在广播前即校验 `--key == --owner`（不再先部署再失败）；`--record` 续跑时校验链上 `owner` 与请求一致（ drifted → fail），`arbiter/treasury` 默认沿用记录值、被治理轮换过则写入 `roleDrift` 报告，显式再声明且与链上不符才 fail。**主网（2026-12-19）**：`--network base-mainnet` 预设（`https://mainnet.base.org`，chainId 8453，浏览器 `https://basescan.org`）；`--key-env/--key-file` 安全密钥输入；非 `--dry-run` 且解析出主网 chainId 时在广播前强制 `checkMainnetGate()`（要求 `--mainnet-ack` + `--record` + `--attestation` 就绪声明 + `--testnet-record` Base Sepolia 真实记录 sha256 一致），记录额外写入 `mainnetGate.{attestationPath,attestationSha256,testnetRecordPath,testnetRecordSha256}`（模板 `deployments/base-mainnet.example.json`、`deployments/mainnet-attestation.example.json`）。artifact 为 solc `0.8.24+commit.e11b9ed9` 产物（无 Emscripten 后缀）：`bytecode` 15,710 B / `deployedBytecode` 15,375 B / `abi` 96 项 / `sourceSha256 = 0cf103c3cc929f89186854575746f094cf9a71d4e2918ec148e94447e5765692`，与本地 anvil 部署后的 `eth_getCode` 逐字节一致；注意 Base Sepolia `0x96ece…` 与 Safe 彩排合约 `0x20e8…` 是治理加固前旧字节码部署，当前 artifact 字节码/sourceSha256 已不同，主网前需重新测试网彩排 |
| `src/chain/evm-browser-settlement.js` | 浏览器端结算助手（纯 JS）：`buildBrowserSettlementBundle` 把 `descriptorToJson + settlementPayload + stateRoot` 组成 `{ chainId, contract, descriptorJson, settlement, digest, stateRoot }`；`signBrowserSettlement` 用本地矿工 dev-only 结算钥签 digest；`settlementExportJson` 导出 bigint-safe JSON（供 relayer 收签）；`tests/chain-evm-browser-settlement.test.mjs` 5 例覆盖与 Node 侧 `buildEvmSettlement / settlementDigest / signDigestHex+verifyDigest` 一致性、JSON 往返、白名单与 UI 静态布线 |
| `tests/chain-secp256k1.test.mjs` | 9 例：sha256 / hmac 与 node:crypto 对照、5 个已知地址、签名 golden、canonical（low-s / v）校验、recover 与 high-s 孪生对照、畸形签名拒绝 |
| `tests/chain-evm-tx.test.mjs` | 17 例：治理加固新 selector（`cast sig` 对照）与两步 owner/超时 calldata、selectors（含 P0 更新后的 `settle 0xfa3896bf` / `resolveDispute 0x18a85483`，签名串由 `SETTLEMENT_TUPLE_TYPE` 拼接防漂移；`mintPoints / points / totalMinted`）、open/join/settle/challenge/expire/withdraw/管理入口/仲裁入口/视图 calldata 逐字、RLP 向量、EIP-1559 golden raw tx（与 viem 逐字节一致）、字段敏感性、`resolveDispute`（uphold true/false）、`resolveFrozen`、`setTreasury/setArbiter`、新视图 selector、CREATE 地址 golden（viem `getContractAddress`）、`encodeSettlementDeployData`、`to = null` 创建交易 golden（viem `signTransaction` 逐字节一致） |
| `tests/chain-evm-relayer.test.mjs` | 29 例（含 `settleSession` getSession 预检状态/池/费与估气前拦截、`--seat-wallets` JSON 数组字符串/JSON 文件数组解析）：JsonRpcClient 正常/错误路径、真实 `buildRoomChainSession` 描述符 JSON 往返（含 4 个 `settleAddress`、私钥不入 JSON）、`room-chain` 结算钥对 `settleAddress` 槽位签名恢复、`buildOpenParams`、`signSettlement` golden、mock RPC 下 open/join/settle/challenge/expire/withdraw/admin（积分模式下全部断言 `value == 0n`）与 `mintPoints / getPoints / getTotalMinted`、dryRun、revert/timeout、费率回退、view 解码、`settleFromPayload`（本地签名路径 + 链下收签路径 + 缺签/超发拒绝）、仲裁/治理新入口 calldata、治理视图、`extractArtifactBytecode`（repo artifact：initcode 15,710 B / abi 96 项 / 无 payable 函数与 receive/fallback / Foundry / solc）、`deploySettlement`（无 `to` 创建交易、dryRun、`predictedContract`）、主网广播拦截（chainId 8453 默认抛错且不估气不广播、`dryRun` 放行、`allowMainnet:true` 放行、`withKey` 继承/覆盖、84532/31337 不受影响）、CLI Safe calldata（`withdraw`/`resolve-frozen`/`resolve-dispute` + `--batch-only`）、CLI `sync-record`（本地 mock HTTP RPC、`--dry-run` 不写盘、原子更新角色/参数并保留部署字段） |
| `src/chain/evm-mainnet-gate.js` + `tests/chain-evm-mainnet-gate.test.mjs` | 主网广播门禁纯模块（§13.8）：`MAINNET_CHAIN_IDS`（10 条公链，含 Base 8453）、`isMainnetChainId`、`sha256Hex/sha256FileHex`、`validateReadinessAttestation`（version/network/chainId/artifactSourceSha256/audit/independentReview/keyManagement/testnetRecordSha256）、`validateTestnetRecord`（chainId 84532、非零 contract/txHash、deployedAt）、`checkMainnetGate`（ack + record + attestation + Base Sepolia 记录文件 sha256 绑定，返回 `{ok, issues}`）。7 例测试：主网链表、sha256 向量与文件哈希、就绪声明通过、各字段/绑定失配拒绝、测试网记录校验、完整门禁通过/逐项缺失拒绝、仓库模板占位永不通过；另含 `EvmRelayer` 主网广播拦截单测 |
| `src/chain/evm-settlement-queue.js` + `scripts/evm-relayer-daemon.mjs` | 持久化结算队列守护（§13.7、§13.10）：spool 目录作业文件（`settle / challenge / expire / expire-frozen / expire-disputed`）→ 优先使用作业自带 `sigs`（非主网且显式给 `validatorKeys` 时才本地补签；主网队列拒绝 `validatorKeys`）→ `EvmRelayer` 提交 → 状态文件原子写（tmp+rename）记录 `pending/submitted/confirmed/failed/retrying` + `txHash/blockNumber/digest/attempts/lastError`；按 `eth_getTransactionReceipt` + `eth_blockNumber` 追踪确认深度（`head ≥ block + confirmations − 1`）；revert 永久失败、网络类错误有界重试；终态作业幂等跳过。CLI `npm run evm:daemon -- --rpc .. --contract .. --key-env RELAYER_GAS_KEY --spool DIR [--once]`（主网加 `--mainnet-ack` 且严禁 `--validator-key`） |
| `src/chain/evm-indexer.js` + `scripts/evm-indexer.mjs` | 事件索引与对账（§13.7）：`EVM_EVENT_TOPICS`（21 个事件 canonical 签名）、`EvmEventIndexer` 分块 `eth_getLogs` 解码全部事件（静态 tuple 证书无动态偏移）为 `sessions / settlements / refunds / withdrawals / minted` 投影；`createReadonlyViews` 提供纯 `eth_call` 视图适配（含 `getTreasury`）；`reconcile()` 对照链上视图做 totalMinted、逐会话 `escrowOf == 承诺额`（参数一致性）与「points+credit+lockedEscrow+disputedBonds == totalMinted」总量守恒校验（`--reconcile` 非一致时退出码 2）；不签名不发交易 |
| `src/chain/evm-points-bridge.js` + `scripts/evm-points-bridge.mjs` | 账本→链上积分桥（§13.7）：`ledgerBalances` 读 `LedgerService.accounts`，`normalizeMapping` 校验 pubkey→EVM 地址映射（多头映射按地址聚合），`computeBridgePlan` 以 `delta = 账本余额 − 链上 PointsMinted` 生成 1:1 `mintPoints` 清单；正差铸造、零差不动作、负差（合约无 burn）与未映射账户只报告不自动处理；`apply` 校验 `--key == owner` 后逐笔铸造，可重复运行（从链上历史重算，不重复铸造） |
| `tests/chain-evm-settlement-queue.test.mjs` | 15 例：本地验签 + 确认深度、预收签名免验证者钥、主网队列拒 `validatorKeys`、缺签永久失败、revert 终态不重试、瞬时错误有界重试、`challenge/expire/expire-frozen/expire-disputed` 分派与 `expire-disputed` 缺证书校验、状态文件跨进程幂等、链上 revert 转 `failed`、构造/状态版本校验、`drain`、daemon CLI 主网/非主网 `--validator-key` 隔离门禁子进程测试 |
| `tests/chain-evm-indexer.test.mjs` | 10 例：topic/静态元组解码、各事件状态投影、未知 topic 计 `unknownLogs`、reconcile 一致与漂移/守恒失败检测、只读视图编码、`DisputeTimedOut`/`DisputeTimeoutChanged`/owner 事件与超时路径 reconcile 守恒 |
| `tests/chain-evm-points-bridge.test.mjs` | 5 例：按地址聚合的多 pubkey 1:1 计划（未映射/零差/负差/仅链上有积分）、对象形式 minted 与大写映射键、应用后重算幂等、映射校验（畸形 pubkey/地址/重复键）、真实 `LedgerService` 账户读取与计划 |
| `src/chain/room-chain.js`（增量） | `miners[i].settleAddress`、`settleAddressForMiner(id)`、`settleKeyForMiner(id)`、导出 `roomChainSettleKey()`；派生结果按 `(roomId, minerId, peerId)` 缓存；`RoomChainSession.stats().miners[]` 同步带出 `settleAddress` |
| `src/shared/browser-chain-files.js`（增量） | 白名单共 39 个模块：`secp256k1.js` / `evm-settlement.js` / `evm-tx.js` / `evm-descriptor.js` / `evm-browser-settlement.js`（**不含 `evm-relayer.js`**）及 consensus/duel/room-chain/party 拆分模块 |

CLI 约定（`npm run evm:relayer -- <command> ...` 等价）：

```bash
# 离线：算 tuple + digest；再加 --validator-key 输出 65B 签名（积分 1:1 时 --reward-scale 可省）
node scripts/evm-relayer.mjs sign --chain-id 84532 --contract 0x<合约> \
  --descriptor descriptor.json --settlement payload.json --state-root 0x<64hex> \
  --validator-key 0x<k0> --validator-key 0x<k1> --validator-key 0x<k2>

# 链上：owner 用 descriptor 的 miners[].settleAddress 注册验证者（也可用 --validators a,b,c,d）
node scripts/evm-relayer.mjs set-validators --rpc URL --contract 0x.. --key 0x<owner> --descriptor descriptor.json

# 链上：owner 演示水龙头给 host / player1 / challenger 发积分（积分唯一来源；open/join/challenge 从 points 扣）
node scripts/evm-relayer.mjs mint-points --rpc URL --contract 0x.. --key 0x<owner> --to 0x<host> --amount 1000000
node scripts/evm-relayer.mjs mint-points --rpc URL --contract 0x.. --key 0x<owner> --to 0x<player1> --amount 1000000
node scripts/evm-relayer.mjs points      --rpc URL --contract 0x.. --key 0x.. --to 0x<host>   # points / credit / totalMinted

# 链上：赛前 host open / player1 join；赛后 relayer settle（relayer 持 3 把验证者钥时直接签）
node scripts/evm-relayer.mjs open   --rpc URL --contract 0x.. --key 0x<host> --descriptor descriptor.json --seat-wallets 0x<host>,0x<player1> --stake-per-player 25 --ttl 3600
node scripts/evm-relayer.mjs join   --rpc URL --contract 0x.. --key 0x<player1> --sid <32hex>
node scripts/evm-relayer.mjs settle --rpc URL --contract 0x.. --key 0x<relayer> --descriptor descriptor.json \
  --settlement payload.json --state-root 0x.. \
  --validator-key 0x<k0> --validator-key 0x<k1> --validator-key 0x<k2>
```

- `descriptor.json` = `descriptorToJson(...)` 的纯数据输出（legacy Duel descriptor 为 `version:1`，字段 `sessionIdHex / rulesHash / genesisHashHex / rewardPerEpoch / escrowRef / players / miners`；带 `seatWallets` 的 v4 descriptor 输出 `version:4` 及 `humanCount`/`nonzeroMask`/金额字符串）；`payload.json` = `buildSettlementPayload()` 的输出。
- `open` 的 `--seat-wallets` 支持逗号分隔 1..8 地址、JSON 数组字符串（如 `'["0x..","0x.."]'`）或含地址数组的 JSON 文件路径（不足 8 个自动补零地址到 8；也兼容 plan 保留的 `--host-address` + `--player1` 两参回退，主路径推荐 `--seat-wallets`）。
- **积分前置**：`open` 要求 `points[host] ≥ rewardBudget + stakePerPlayer + feeCreate`（按开牌 `msg.sender` 座位），`join` 要求座位钱包 `points[seatWallet] ≥ stakePerPlayer + feeJoin`，`challenge` 要求 `points[challenger] ≥ challengeBondSnap`；新部署的合约所有地址 `points == 0`，需先用 owner `mint-points` 发积分（各命令不携带任何 ETH value）。
- `--reward-scale` 在 `open` 与 `settle` 保持一致（奖励单位 × scale = 链上积分；默认 `1`，即 1 积分 = 1 链上积分；不再使用 `1e12 → wei` 默认）；`feeCreate / feeJoin` 默认 10 / 5（与 `ROOM_FEE_CREATE / ROOM_FEE_JOIN` 同单位/同积分）；`--state-root` 取 `node.tipStateRoot`（hex）。
- `settle` 可只给 `--sigs a,b,c`（链下收齐的签名）或只给 `--validator-key`（relayer 本地签），两者可叠加。生产/预收签名推荐离线先用 `evm-relayer.mjs sign --validator-key-env ...` 在各验证者环境签名汇总后，再用 `settle --sigs a,b,c` 提交（`settle` 不支持 `--validator-key-env`，传入会被明确拒绝并提示改用离线 `sign` + `--sigs`）；不要把验证者私钥放进 daemon（见 §13.10 硬门禁）。

历史验证记录（v3 ETH 托管版，2026-12-19 积分改造前；digest / 签名 / calldata 编码层未变，金额语义以积分版为准；本机无 forge，临时目录 `%TEMP%\pummel-evm-verify` 装 viem / ganache 做对照，未进入仓库依赖）：

- viem 对照：全部函数 calldata 与 `encodeFunctionData` 一致（含 `resolveDispute / resolveFrozen / setTreasury / setArbiter` 与 6 个新视图）；`signDigest` / `signSettlement` 与 viem `account.sign({ hash })` 逐字节一致；`signEip1559Tx` raw tx 与 viem `signTransaction` 逐字节一致（含 `to = null` 创建交易）；`encodeSettlementDeployData` 与 viem `encodeDeployData` 一致；`computeCreateAddress` 与 viem `getContractAddress` 5 个 nonce golden 一致（RFC 6979 确定性同值）。
- ganache HTTP（chainId 31337）端到端（旧 ETH 托管版）：真实四节点 headless 对局 → `descriptorToJson` 往返 → `setValidators` → `open{value}` → `join{value}` → `settleFromPayload` → 断言 4 个验证者槽位 credit、treasury=15、host 退款、player1=0、credit 守恒；二次 settle 被拒、2 签 quorum 被拒、跨合约地址签名被拒；host `withdraw()` 后余额 = credit − gas；同一流程再用 CLI 复跑通过。51 项断言全过。
- 仓库：`npm test` 707 例全过（79 个测试文件、56 个链测试文件 491 例）；`node scripts/lint.mjs` 通过；`npm run docs:check` 通过。
- 浏览器包：`build-site` 产物带出 39 个浏览器安全模块（原 20 + consensus/duel/room-chain 拆分 7（`consensus-config`/`consensus-sync`/`consensus-gossip`/`consensus-finality`/`duel-payload`/`room-chain-config`/`room-chain-messaging`）+ secp256k1 / evm-settlement / evm-tx / evm-descriptor / evm-browser-settlement + verify-cache / party-payload / party-engine，**不含 `evm-relayer.js`**），构建后的 `room-chain.js` 在 Node ESM 下可独立加载并派生 `settleAddress`。
- Foundry：`forge test --match-path "test/foundry/*"` 64 项（62 个 test 函数含 fuzz + 2 个状态机守恒 invariant 函数）；`forge build --sizes` 与 artifact 字节数一致。`forge`/`anvil` 为本地工具（CI 通过 `foundry-toolchain` 安装），未进仓库 npm 依赖。

### 13.4 已落地：`scripts/e2e-chain-duel.mjs --evm`（`npm run e2e:chain:evm`）

在原有「4 个真实 headless 浏览器自动对局 → 页面 payload → Node ledger」流程上叠加 EVM 结算阶段：

| 阶段 | 动作 |
| --- | --- |
| 赛前（步骤 3 之后、对局进行中） | Node 重建房间 descriptor 并校验 `sessionId/genesisHash`；`--evm-owner-key` 给出时 `setValidators(miners[].settleAddress)` 并断言 `valEpoch+1`、`ValidatorsChanged` 事件，同时用 owner **演示水龙头** `mintPoints(host, openValue+1000000)` / `mintPoints(player1, feeJoin+1000000)`（无 owner key 时要求账户已有积分）；读 `validators[valEpoch]`、`treasury()`、`challengeWindow()`（必须为 0，否则直接报错）；断言 host/player1 可用积分充足；host `open(sid, rulesHash, genesisHash, player1, deadline, rewardBudget=rewardPerEpoch×120×scale, prize=0, feeCreate=10, feeJoin=5)`（`value = 0`，积分从 `points[host]` 扣），断言 `SessionOpened`、`escrowOf = budget + feeCreate`、host `points` 扣减 == open 成本；player1 `join(sid)`（`value = 0`，从 `points[player1]` 扣 `feeJoin`），断言 `SessionJoined`、`escrowOf += feeJoin`、player1 `points` 扣减 == `feeJoin` |
| 赛后（步骤 6 ledger 之后） | 取玩家页 `settlementPayload()` + `node.stateRoot`（64 hex）→ `buildEvmSettlement`（默认 `rewardScale = 1`，即 1 积分 = 1 链上积分）→ 匹配链上验证者的签名钥（默认 = `descriptor.settleKeyForMiner(0..3)`，`--evm-validator-keys` 可覆盖）≥3 把 → `settleFromPayload`；断言 digest 与本地 `settlementDigest(chainId, contract)` 一致、4 份 canonical 65B 签名、receipt `status=1`、`SessionSettled` 事件；逐槽位断言 `credit[validators[ve][i]]` 增量 == `rewards[i]`、treasury 增量 == `totalFee`、host 增量 == `escrow − Σrewards − prize − fee`、player1 增量 == `prize`，且四者之和 == escrow；重复 `settle` 同一 sid 在 `eth_estimateGas` 被拒；host `withdraw()` 发出 `Withdrawn`、`credit[host] == 0`、host `points` 增量 == 原 credit（credit → points，合约不转出任何 ETH） |
| 浏览器签名面板（`settle`/`withdraw` 之后） | `checkBrowserSigningPanel`：找一个有 `#evm-settlement`、非 hidden 且 `localMinerId` 合法的页面，填入 chainId/合约地址 → 点 `#evm-generate`，断言面板生成的 digest == Node relayer 的 `evmResult.digest`；点 `#evm-sign`，断言 65B canonical 签名可用 Node `verifyDigest` 对 `settleAddressForMiner(id)` 验签；解析 `#evm-out` JSON，断言 digest / contract / 已收集签名齐全 |

配置（命令行或环境变量二选一）：`--evm`（`E2E_CHAIN_EVM=1`）、`--evm-rpc`（`E2E_EVM_RPC`）、`--evm-contract`（`E2E_EVM_CONTRACT`）、`--evm-host-key`（`E2E_EVM_HOST_KEY`）、`--evm-player1-key`（`E2E_EVM_PLAYER1_KEY`）；可选 `--evm-owner-key`、`--evm-relayer-key`（默认同 host）、`--evm-validator-keys k0,k1,...`、`--evm-reward-scale`（默认 `1`，积分 1:1）、`--evm-ttl-secs`（默认 3600）、`--evm-timeout-ms`（默认 90000）。`--evm` 模式自动给页面 URL 追加 `&evmSign=1` 以显示 dev-only 签名面板；缺参数或私钥格式错在启动浏览器前即失败。本地零依赖版 `npm run e2e:chain:evm:local` 自动起 anvil、给 4 个确定性测试 key 充值 ETH（仅用于付 gas）并传 `--evm-owner-key`（stage 会在赛前用 owner 水龙头 mint 积分），无需手工配置 RPC/私钥。

验证记录：

- **积分版（2026-12-27 本机 v4 复跑通过）**：`node scripts/e2e-chain-evm-local.mjs` 共 **162 断言**（浏览器阶段 113 + 多座位 M1–M4 49）：浏览器阶段为 `stakePerPlayer=0` 的两参兼容路径（`playerPool=0`，用于对齐页面签名面板 digest）——部署默认 artifact → 4 浏览器真实对局 → owner `mintPoints` → host `open`（`SessionOpened`，escrow=12010 points，host `points` 扣减 12010）→ player1 `join`（escrow=12015 points，player1 扣减 feeJoin 5）→ `settle`（4/4 验证者签名）→ 逐槽位 `credit` 与守恒断言（host 退款 = `escrow 12015 − Σrewards − prize 0 − fee 15`，本次实跑 Σrewards=1100、退款 10900）→ 重复 settle 被拒 → host `withdraw()`（`Withdrawn`、credit 归零、`points` 等额增加）→ 浏览器 dev-only 签名面板 digest 与 Node relayer 一致、65B 签名可验签；随后多座位阶段用**非零 `stakePerPlayer=50`** 在 3 个独立真人钱包与 4 个独立验证者密钥上执行 M1–M4（`humanCount=3` 部分 join 保持 Opened / 正常座位 2 赢家得全部 `playerPool=150`、bot 空座位 `winner=2` 已加入真人均退 `stakePerPlayer`、draw `result=2, winner=255` 退款且 `winner!=255` 链上 revert、`settle` result=1 进 `Frozen` 零派款后经 arbiter `resolveFrozen` 按选定座位派奖），每条路径均验证逐地址 `credit` 增量与托管总额守恒（49 断言）；4 页面无 JS 错误。
- 历史记录（ETH 托管版，积分改造前）：`%TEMP%\pummel-evm-verify\run_e2e_evm.mjs`（ganache HTTP chainId 31337 + viem 部署 `PummelSettlement`，4 个 Chrome 实例）曾以 ETH 托管跑通 101 项断言（rewards 300/200/200/200 × `1e12`、`open` budget `1.2e16` wei、`withdraw()` 余额 = credit − gas）；金额语义已被积分版取代，仅作 E2E 框架历史参考。截图/失败诊断时页面处于 `lobby` 屏幕，因此签名面板挂在 `document.body`（`ensureChainSettlementEl`），由 lobby/party 共用的 `renderChainStatus` 驱动，并受 `?evmSign=1` 显式门禁控制。

### 13.5 已落地：部署 + 争议/仲裁路径（`scripts/evm-deploy.mjs` / `resolveDispute` / `resolveFrozen`）

`contracts/PummelSettlement.artifact.json`（积分托管版 + P0/P1 + 治理/活性加固，2026-12-25 由 `npm run contract:artifact` 重建）：solc `0.8.24+commit.e11b9ed9`（legacy，optimizer 200，cancun；无 `.Emscripten.clang` 后缀）产物，含 `abi`（96 项）、`bytecode`（15,710 B）、`deployedBytecode`（15,375 B）、`compiler/settings/sourceSha256`（`0cf103c3cc929f89186854575746f094cf9a71d4e2918ec148e94447e5765692`）。`bytecode` 与 §13.2/§13.4 部署的运行时字节码同一份；本地 anvil 部署后 `eth_getCode` 与 `deployedBytecode` 逐字节一致。合约没有 payable 函数、没有 `receive/fallback`、没有 ERC-20 接口：只维护内部积分账本 `points[] / credit[] / totalMinted`。

**部署 CLI**（`npm run evm:deploy -- ...` 等价）：

```bash
node scripts/evm-deploy.mjs --rpc URL --key 0x<deployer> --owner 0x.. \
  --arbiter 0x.. --treasury 0x.. \
  [--artifact contracts/PummelSettlement.artifact.json] \
  [--validators a,b,c,d | --descriptor d.json] \
  [--challenge-window secs --challenge-bond points] [--settle-grace secs] [tx opts]
```

- `--arbiter` / `--treasury` 省略时默认等于 `--owner`；`--artifact` 省略时按脚本位置解析仓库内默认 artifact（与 cwd 无关），也接受 Foundry（`bytecode.object`）与 solc standard-json（`evm.bytecode.object`）格式。
- 部署交易本身仍是一笔普通 EIP-1559 交易：**部署账户需要 ETH 支付 gas**（合约不接收任何 ETH；部署交易的 `value = 0`）。部署后的 `open/join/challenge` 也不再附带 value，改为从各自 `points[]` 扣积分——新部署合约所有地址积分为 0，需 owner 另行 `mint-points` 发演示积分（`--challenge-bond` 单位同为积分）。
- 创建交易走 `EvmRelayer` 无 `contract` 实例：`eth_estimateGas` 不带 `to`，本地签 EIP-1559（RLP `to` 为空），广播后输出 `{ contract, predictedContract, deployer, chainId, owner, arbiter, treasury, validators, challengeWindow, challengeBond, settleGrace, dryRun, txs{deploy,setValidators,setChallengeConfig,setSettleGrace} }`（`txs.deploy` 只含 hash/nonce/blockNumber/gasUsed/status；`contract` 为 `receipt.contractAddress`，`--dry-run/--no-wait` 时为 null，`predictedContract = computeCreateAddress(sender, nonce)`）。
- 带治理参数时：要求 `--key` 即 `--owner`，部署交易上链后依次发 `setValidators` / `setChallengeConfig` / `setSettleGrace`；`--challenge-window` 与 `--challenge-bond` 必须成对给出；治理参数与 `--dry-run` 互斥。
- **网络预设**：`--network base-sepolia`（`https://sepolia.base.org`，chainId 84532，浏览器 `https://sepolia.basescan.org`）可替代 `--rpc` + `--chain-id`；`--chain-id` 显式给出时必须与预设一致。`scripts/evm-relayer.mjs` 同样支持 `--network base-sepolia`。
- **部署预检**（只读、不签名不广播）：`node scripts/evm-deploy.mjs --network base-sepolia --preflight --from 0x.. --owner 0x..`（也接受 `--key`）；依次做 schema/参数校验、`eth_chainId` 比对、`eth_getTransactionCount(pending)`、构造创建 calldata（当前 15,806 B = initcode 15,710 B + 96 B 构造参数，本地 anvil preflight 实测 `dataBytes=14154`、`gasEstimate=3115561`、`gasLimit=3899451`；2026-12-19 版本为 12,603 B）、`computeCreateAddress` 预测合约地址、`eth_getBalance`、`eth_getBlockByNumber`（baseFee/gasLimit）、`eth_maxPriorityFeePerGas`、maxFee=`baseFee*2+tip`、`eth_estimateGas`、gasLimit=`estimate*1.25+5000`、OP-Stack `GasPriceOracle(0x4200…000F).getL1Fee(calldata)`、余额是否覆盖 `gasLimit*maxFee + l1Fee`、`governanceKeyOwner`（带治理参数时）；输出单个 JSON `{ mode:'preflight', ready, issues[], network, rpc, chainId, from, balanceWei, nonce, predictedContract, owner/arbiter/treasury, dataBytes, gasEstimate, gasLimit, blockGasLimit, baseFeePerGas, maxPriorityFeePerGas, maxFeePerGas, l2FeeWei, l1FeeWei, totalFeeWei, checks[] }`；`ready=false` 时进程退出码 2。`--preflight` 与 `--dry-run` 互斥。
- **Base Sepolia 公共 RPC 实测预检（历史记录：积分托管版、P0 加固前字节码，2026-12-19，只读未签名未广播）**：`npm run evm:preflight:base-sepolia`（`--from 0x…dEaD --owner 0x1111…1111`）返回 `ready:true`、exit 0：`dataBytes = 12,243 B`（initcode 12,147 B + 96 B 构造参数）、`artifactCompiler = solc 0.8.24+commit.e11b9ed9`、`chainId = 84532`、`nonce = 0`、`predictedContract = 0x9b137463d4e7986d7f535f9b79e28b4ef1938e9b`、`eth_estimateGas = 2,725,881`、`gasLimit = 3,412,351`（+25% 再 +5,000 缓冲；block gasLimit 120,000,000）、`baseFeePerGas = 5,000,000 wei`、`maxPriorityFeePerGas = 1,000,000 wei`、`maxFeePerGas = 11,000,000 wei`、`l2Fee = 37,535,861,000,000 wei`、`l1Fee = 11,664 wei`、`totalFee = 37,535,861,011,664 wei`（约 0.0000375 ETH，仅部署交易 gas 费用，与合约内积分托管无关）。该观察地址（`0x…dEaD`）余额 4,395.47 ETH 充足；仅 `--from` 只读模式不校验治理权限（`governance: null`），真实部署仍需 `--key == owner` 的有资金私钥，实际链上费用以回执为准。P0 加固后 initcode 增至 12,507 B（+360 B）；最终字节码已于 2026-12-19 在 Base Sepolia 完成真实彩排部署（contract `0x96ece69da4acede3cb17cb10e2d37350d59a2061`，部署 calldata 12,603 B，实际 `gasUsed 0x2a7203`，runtime 12,179 B 与 artifact 逐字节一致；见 `deployments/base-sepolia.json`）。历史记录（ETH 托管版，更旧字节码）：estimateGas 2,679,006、gasLimit 3,353,757、非 owner 地址 `0x6370…370c` 预检 `ready:false`。

**relayer CLI 新增命令**（`scripts/evm-relayer.mjs`）：

```bash
# 读治理/参数快照（不发交易；--key 任意合法私钥，仅用于构造 relayer）
node scripts/evm-relayer.mjs info --rpc URL --contract 0x.. --key 0x..
# 积分水龙头与余额（owner）：mint-points 只增加 points[to] 与 totalMinted，不发/转任何 ETH
node scripts/evm-relayer.mjs mint-points --rpc URL --contract 0x.. --key 0x<owner> --to 0x.. --amount 1000000
node scripts/evm-relayer.mjs points      --rpc URL --contract 0x.. --key 0x.. [--to 0x..]
# 治理（owner）
node scripts/evm-relayer.mjs set-arbiter  --rpc URL --contract 0x.. --key 0x<owner> --arbiter 0x..
node scripts/evm-relayer.mjs set-treasury --rpc URL --contract 0x.. --key 0x<owner> --treasury 0x..
# 争议裁决（arbiter）：uphold=false 执行原结算 + bond(积分) 归 host；uphold=true 取消 + 退 escrow 与 bond
node scripts/evm-relayer.mjs resolve-dispute --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex> \
  --uphold false --descriptor d.json --settlement p.json --state-root 0x.. --reward-budget 300 [--reward-scale N] [--prize points]
# 审计冻结派款（arbiter）：Frozen 会话；v4 已去 --prize，默认 winner=255（退全体已加入座位）
node scripts/evm-relayer.mjs resolve-frozen --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex> \
  --rewards 80,60,40,20 [--winner 0..7|255]
```

- `resolve-dispute` 的 `--prize`、`--reward-budget` 为**积分**单位（默认 `rewardScale = 1`，用于复现 pending 证书 digest）；`resolve-frozen` 在 v4 已删除 `--prize`（传入直接报错提示），仅接收 `--rewards`、`--winner`（`0..7` 或 `255`，默认 `255`）。

- `resolve-dispute` 的 tuple 必须复现 `pendingDigest`：descriptor / payload / `--state-root` / `--reward-budget` / `--reward-scale` / `--prize` / `--fee-create` / `--fee-join` 要与当初 `settle` 完全一致（合约在 `uphold=false` 分支校验 `digest(s) == pendingDigest`；`uphold=true` 分支不读取该 tuple，仅退款）。
- JS 侧对应 `EvmRelayer.resolveDisputeSession({ sid, uphold, settlement })` / `resolveFrozenSession({ sid, rewards, winner = 255 })`（v4 无 `prize` 入参）/ `setTreasury / setArbiter` / `deploySettlement({ artifact, owner, arbiter, treasury }, txOpts)` 与 `getSession / getOwner / getTreasury / getArbiter / getChallengeWindow / getChallengeBond / getSettleGrace`。

**挑战期（`challengeWindow > 0`）与仲裁状态流**（`State`: None0 / Opened1 / Active2 / Pending3 / Settled4 / Frozen5 / Disputed6 / Cancelled7）：

| 路径 | 合约动作 | 事件 |
| --- | --- | --- |
| 提议 | `settle(sid, s, sigs)` 验签 + 守恒通过 → `Pending`（缓存 `pendingValidSigs`） | `SettlementProposed(sid, digest, pendingAt, s)`（完整证书） |
| 期满 finalize | 任何人再调 `settle(sid, s, [])`（digest 必须等于 `pendingDigest`，成熟条件用 `challengeWindowSnap`）→ 派款 | `SessionSettled` |
| 窗口内挑战 | 任何人 `challenge(sid, evidenceHash)`（从调用者 `points[]` 按 `challengeBondSnap` 扣积分）→ `Disputed` | `SessionChallenged` |
| 挑战成立 | arbiter `resolveDispute(sid, true, s)` → `Cancelled`：调 `_refundEscrow` 给每个已加入真人座位退 `stakePerPlayer + 各自手续费`（host 座位退 `feeCreate`、其他座位退 `feeJoin`）并把 `rewardBudget` 退给 `sess.host`，`bond` 记 `credit[challenger]` | `DisputeResolved(true)` + `SessionCancelled`（每个座位退款与预算退款各发一条，`uint256` 金额） |
| 挑战驳回 | arbiter `resolveDispute(sid, false, s)` → 派款（同一 `_payout` 上限校验）+ bond 归 host（记入 `credit[host]`） | `DisputeResolved(false)` + `SessionSettled` |
| 审计冻结 | `settle` 的 `result == 1`（`winner` 须为 `255`，不受窗口影响）→ `Frozen`，不派款，`pendingDigest` 备查 | `SessionFrozen(sid, digest, s)`（完整证书） |
| 冻结裁决 | arbiter `resolveFrozen(sid, rewards, winner)`（v4 去掉 `prize` 入参）→ 派款（`Σrewards ≤ rewardBudget`，池固定取 `sess.playerPool` 按 `_payoutPlayerPool` 分配或退回，`feeTotal = feeCreate + (popcount(joinedMask)-1)*feeJoin`） | `FrozenResolved(sid, digest, rewards, prize, winner)`（事件 `prize` 字段等于 `sess.playerPool`） |
| 超时退款 | 任意人 `expire(sid)`（Opened/Active 且 `block.timestamp > deadline + settleGraceSnap`）→ `Cancelled`：同样调 `_refundEscrow` 给每个已加入座位退 `stakePerPlayer + 各自手续费` 并把 `rewardBudget` 退给 `sess.host`（未加入座位不收款） | `SessionCancelled(sid, to, refund)`（每个退款分项一条） |

验证记录（积分版，本地 anvil，`node scripts/e2e-evm-admin-dispute.mjs`，真实 CLI 子进程 + `EvmRelayer` 模块混跑，`evm_increaseTime` 推进区块时间）：

- **S0 部署/治理 CLI**：`evm-deploy.mjs` 默认 artifact（cwd 在仓库外）部署 + `--validators` / `--challenge-window 10 --challenge-bond 1000000000000000`（points）/ `--settle-grace 2` 三笔治理 tx 全部成功；`contract == predictedContract`，链上 runtime code == `artifact.deployedBytecode`；`info` 断言 owner/arbiter/treasury/参数/valEpoch=1/4 个验证者；`set-arbiter`、`set-treasury` CLI 生效（`ArbiterChanged` / `TreasuryChanged` 事件）；非 owner 调 `set-arbiter` 在估气阶段 revert。
- **S0b 积分水龙头**：owner 用 CLI `mint-points` 给 host mint 1,000,000 积分（事件 `PointsMinted`，`points[host] == 1,000,000`）；owner 再用 `EvmRelayer.mintPoints` 给 player1（1,000,000）与 challenger（`4×BOND + 1,000,000`）发积分并断言各自 `points[]` 与 `totalMinted == 三者之和`；CLI `points --to host` 输出 `address/points/credit/totalMinted` 逐项匹配；非 owner 调 `mint-points` 退出非零（估气 revert `NotOwner`）。
- **S1 两阶段**：`open` 后读 `getSession` 断言三个治理参数快照 `challengeWindowSnap=10`、`settleGraceSnap=2`、`challengeBondSnap=1000000000000000` 与 `valEpoch=1`（另有 `disputeTimeoutSnap` 由 Foundry 专项覆盖）；`settle` → Pending（`pendingDigest`、`pendingValidSigs=3`、credits 不动，`SettlementProposed` 事件含 15 个 data 字 = digest/pendingAt + 完整 13 字证书）→ 立即 `settle(空 sigs)` 被拒 → `evm_increaseTime` 满窗 → 空 sigs finalize 成功 → 逐槽位核对 rewards/treasury/host/player1 守恒（积分，escrow 315）；已 Settled 再 settle 被拒。
- **S2 挑战驳回（CLI `resolve-dispute --uphold false`）**：真实 EndBlock payload → `buildEvmSettlement` → Pending → `challenge`（从 challenger `points` 按快照扣 `BOND`，Disputed，`challenger` / `bond` / `evidenceHash` 落库）→ 非 arbiter、篡改 tuple 的 `resolveDispute` 均估气 revert → CLI 用同一 descriptor/payload 复现 digest 并执行 → `DisputeResolved` + `SessionSettled`：validators `60×4`、treasury `15`、host `60 + bond`（bond 归 host）、challenger `+0`，总增量 `315 + bond`。
- **S3 挑战成立 + 提现（credit → points）**：`openJoin` 参数 `stakePerPlayer=0`、`feeCreate=10`、`feeJoin=5`、`rewardBudget=300`（escrow 315，`playerPool=0`）；Pending → `challenge` → arbiter `resolveDispute(uphold=true)` → Cancelled：v4 `_refundEscrow` 下 host `credit` 累计 `+310`（`rewardBudget 300` 退预算 + host 座位退 `stake 0 + feeCreate 10`）、player1 `credit` `+5`（`stake 0 + feeJoin 5`，与链下账本取消语义对应）、challenger `credit` `+bond`、validators/treasury `+0`；`_refundEscrow` 按分项 emit `SessionCancelled`（本例 host `10`、player1 `5`、host 预算 `300` 共 3 条，`uint256` 金额，脚本断言 `SessionCancelled` 事件存在与总退款守恒 315）；随后 host 与 challenger 调 `withdraw()` 后 `credit` 归零、`points` 增量分别 == 原 `credit`（host 310、challenger `bond`），**ETH 余额只随 gas 下降、不增加**，合约 ETH 余额恒为 0；host 二次 `withdraw` revert `NoCredit`。
- **S4 审计冻结（CLI `resolve-frozen`）**：`settle(result=1, winner=255, prize=0)`（v4 非 0 result 要求 `winner=255`）→ `Frozen`（不派款、无 `SessionSettled`，`SessionFrozen` 事件携带 digest + 完整 13 字证书）；脚本负例在 `estimateGas` 阶段 revert：非 arbiter（`NotArbiter`）、奖励超预算（`rewards=400 > rewardBudget=300` → `RewardsExceedBudget`）、非法座位号 `--winner 8`（`BadWinner`）、非 Frozen 状态（`BadState`），另有 CLI `--winner 8` 非零退出并提示 `0..7 or 255`；CLI 裁决 `--rewards 80,60,40,20`（默认 `winner=255`，v4 输出无 `prize` 字段）→ `FrozenResolved`（含 `digest`）：validators 得 `[80,60,40,20]`、treasury 得 `feeTotal` `15`、host 得未用预算 `300 − 200 = 100`（另加 `stakePerPlayer=0` 的自身质押退款 0）合计 `100`、player1 pool 退款 `0`，总守恒 315，`state` 变为 `Settled(4)`。
- **S5 超时退款**：`open`（`feeJoin=5` 未 join → Opened，`stakePerPlayer=0` 故 `playerPool=0`、escrow `310`，从 host `points` 扣）→ 立即 `expire` 被拒（NotExpired）→ 推进 `deadline + settleGrace` 后任何人 `expire` → `SessionCancelled`，host `credit` `+310`（v4 `_refundEscrow`：host 座位 `stake 0 + feeCreate 10` + `rewardBudget 300`，Opened 无其他已加入座位故无人分 `feeJoin`）；再次 `expire` 被拒。
- **S6 幂等部署续跑 + 积分守恒**：重跑 `evm-deploy.mjs --record` 零交易重发：owner 链上一致；S0 已用 `set-arbiter` / `set-treasury` 轮换过的 arbiter/treasury 与记录不同 → 不再误报成功或误拦截，而是输出 `roleDrift`（`chain` / `record`）与 `onchainRoles`；显式 `--arbiter` 与记录冲突被拒（记录角色偏差）、非 owner 带治理参数在部署前被拒；最终断言 `totalMinted == Σ_tracked(points + credit)`（所有会话已结算/取消）且 `address(contract).balance == 0`。
- **184 断言全过**（脚本自报 `[harness] PASS — 184 assertions across S0..S6`，2026-12-27 本机复跑）。gas 实测（ETH 计价，gwei 价下可忽略，供成本核算）：

| 交易 | gasUsed |
| --- | --- |
| 部署（旧版 12,507 B initcode 历史实测） | 2,781,699 |
| 部署（当前 15,710 B initcode 本地 anvil estimateGas） | 3,115,561 |
| `setValidators` / `setChallengeConfig` | 126,905 / 52,456 |
| `settle` 提议（Pending） | 116,963 |
| 期满 finalize（空 sigs，含派款） | 199,105 |
| `resolveDispute(false)` / `resolveDispute(true)` | 99,577 / 99,626 |
| `settle(result=1)` → Frozen / `resolveFrozen` | 94,396 / 104,898 |
| `expire`（Opened）/ `withdraw`（credit → points，无外部调用） | 41,663 / 28,296 |

- 仓库回归：`npm test` 707 例全过；`node scripts/lint.mjs` OK；Foundry `test/foundry/PummelSettlement.t.sol` 79 项（77 个 test 函数 + 2 个状态机 invariant 函数，§17）；`npm run e2e:evm:admin-dispute` 在本地 anvil 上覆盖部署 CLI、mint-points/points CLI、治理、三参数快照、Pending/challenge/`resolveDispute`(true/false 拆分退款)/`resolveFrozen`/`expire`/`withdraw` 与 S6 幂等部署续跑（184 断言，零交易重发、记录角色偏差拒绝、角色漂移报告、积分守恒）。

---

### 13.6 运维化、安全加固与重构（2026-12-19）

- **本地零依赖 EVM E2E 与 CI**：`scripts/lib/local-evm.mjs` 自动定位/拉起随机端口 `anvil`（`ANVIL_PATH`、PATH、`%TEMP%\foundry-bin`、`%LOCALAPPDATA%\foundry\bin`、`~/.foundry/bin`）；`npm run e2e:chain:evm:local` 部署默认 artifact 并跑 4 浏览器 `--evm`；`npm run e2e:evm:admin-dispute` 含 S6 部署幂等/记录校验。CI 增加 `evm-contract-and-e2e` job（Node 22 + Foundry v1.11.0 + `forge test` + 两个本地 E2E），`npm run docs:check` 校验文档口径。
- **浏览器暴露面**：`evm-descriptor.js` 纯数据模块替代 `evm-relayer.js` 进入 `browser-chain-files.js`（共 32 个）；签名面板需 `?evmSign=1`。拆分 `consensus.js`（同步 mixin → `consensus-sync.js`，常量/纯函数 → `consensus-config.js`，玩家交易 gossip → `consensus-gossip.js`，EndBlock 结算/finality/心跳 → `consensus-finality.js`）、`room-chain.js`（常量/密钥 → `room-chain-config.js`，消息处理 mixin → `room-chain-messaging.js`）、`duel-match.js`（结算载荷编解码与跨端输入摘要 → `duel-payload.js`，原导出在 `duel-match.js` re-export）、Node-only `ledger.js`（基础类型/视图 → `ledger-common.js`，FrozenAudit 仲裁 mixin → `ledger-arbitration.js`）、`raft.js`（Raft 类型/日志快照校验/`MemoryRaftStorage` → `raft-storage.js`，原导出在 `raft.js` re-export）、`scripts/e2e-chain-duel.mjs`（EVM 阶段 → `scripts/lib/e2e-evm-stage.mjs`），旧导出/行为保持不变。
- **合约测试（积分托管版 + P0/P1 加固）**：Foundry 64 项（62 个 test 函数含 fuzz + 2 个状态机 invariant 函数）。所有测试改为 owner `mintPoints` 发积分（不再 `vm.deal` / `{value:...}`）：`testOpenRevertsOnInsufficientPoints`（带 ETH 的低层调用 revert，因 non-payable）、`testJoinRevertsOnInsufficientPoints`、`testChallengeRevertsOnInsufficientPoints`、`testWithdrawFailureKeepsCredit`（`RejectingReceiver` 作为 player1：`withdraw()` 成功、credit→0、`points` 增加、合约与收款方 ETH 余额均为 0）、`testHappyPathSettleAndWithdraw` / `testExpireRefundsHostActive` 断言 `points[]` 增量、`testGovernanceSetters` 追加 `mintPoints` 权限/零地址/零金额。P0/P1 新增 9 个回归：`testChallengeWindowSnapshottedAtOpen`、`testSettleGraceSnapshottedAtOpen`、`testChallengeBondSnapshottedAtOpen`（open 后改治理参数不影响在途会话）、`testCancelEventRefundIsUint256`（escrow `2^128+1` 时 `SessionCancelled.refund` 完整无截断）、`testSettleWithFeesAboveUint64`、`testRewardsAboveRewardBudgetRevertOnSettle`、`testNonNormalResultWithPrizeReverts`、`testProposalEventCarriesCertificate`（15 字）、`testFrozenEventsCarryCertificate`（`SessionFrozen` 14 字 + `FrozenResolved` 7 字）；`testExpireRefundsHostActive` / `testChallengeUpheldCancelsAndRefunds` 断言拆分退款（host `budget+prize+feeCreate`、player1 `FEE_JOIN`）。`SettlementInvariantHandler` 构造时给 HOST/PLAYER1/CHALLENGER 各 mint 1000e18 积分，随机执行 open/join/expire/settle(立即/延迟 finalize)/challenge/resolveDispute/resolveFrozen/withdraw，逐序列断言 `totalMinted == Σ_actors(points + credit) + Σ(未终态 escrow + Disputed bond)`（`invariant_PointsBackCreditsAndEscrow`）且 `address(contract).balance == 0`（`invariant_NoOrphanValue`），运行期 0 revert。
- **备份加密与密钥轮换**：`src/chain/backup-crypto.js`（Node-only，`node:crypto` AES-256-GCM + scrypt N=32768/r=8/p=1、每文件随机 16B salt 与 12B IV、header 作为 AAD；解密上限校验 KDF 参数防 DoS）；`chain-ledger-backup.mjs` 新增 `--encrypt`、`encrypt`、`decrypt`、`rekey`（旧/新口令经 `--old/--new-passphrase-file|env` 或 `P2P_BACKUP_PASSPHRASE(_OLD/_NEW)`，不接受 argv 明文口令）；`verify`/`restore` 透明解密，旧明文 v1 备份保持兼容；WAL 与 Raft 快照清单均可包裹。
- **部署记录约定**：`deployments/README.md` + `deployments/base-sepolia.example.json`；真实记录路径 `deployments/<network>.json`，由 `evm-deploy.mjs --record` 原子写入，含 chainId/地址/角色/治理参数/txHash，永不含私钥。重跑校验 chainId、角色一致、链上 bytecode 与 artifact 一致后跳过部署，治理项逐项对账只补差异。
- **Base Sepolia 彩排状态（2026-12-19 更新）**：真实测试网部署、治理、Safe 2-of-3 治理与对局结算彩排均已完成——`deployments/base-sepolia.json` 记录 canonical contract `0x96ece69da4acede3cb17cb10e2d37350d59a2061`、部署 tx `0x312e5be9e10708b22c3d98211431bbc000973d68b8ec328834bb003abe240c1d`、owner `0x2d6652ee676a450d1a8c459fb385ef6bc5709441`（彩排 EOA，非生产 Safe）、4 个 validator、`challengeWindow=3600`、`challengeBond=1000000000000000`、`settleGrace=600`、`valEpoch=1`；`evm-relayer info` 与 `sync-record --dry-run` 一致，链上 runtime bytecode 12,179 B 与 artifact `deployedBytecode` 逐字节一致。同日额外完成：
  - **Safe 2-of-3 彩排**：测试 Safe `0xb47d9d8080452a2204555b4aa2d928c9981bad4c`（owner/arbiter/treasury 测试 EOA，阈值 2）；部署 Safe-owned 测试合约 `0x20e83b1ef22d91493d7233c71e6d8da1f47198aa`（部署 tx `0x20ba61fbaeee0ef6e4793c6fe6b6384232cbb0d1409dd018d7cd511010d71c3d`）；`governance-calldata` 导出的 `set-validators`（tx `0x41c526b36e6550e7ddc9fb47f4ab0f376791e64066f46e9fccb2aa66e5c01f30`）、`set-challenge-config`（`0x571815c35ca68c094954dbd6b5ea7b24360155a8ad9100216861f06d28205703`）、`set-settle-grace`（`0xd2be83ad4b2880fc6f34931310f7f7dd55c380574ea8867ebec22c76be44e8ab`）经 Safe `execTransaction` 上链（Safe nonce 0/1/2），随后 `info` 与 `sync-record --dry-run`/`sync-record` 核对通过。
  - **对局结算彩排**（canonical 合约，测试角色）：两局会话 A/B 均完成 `mint-points → open → join → 3/4 validator 签名 settle 提案 → challenge`；A 由 arbiter `resolveDispute(uphold=false)` 结算支付（host/treasury/validators credit），B 由 `resolveDispute(uphold=true)` 取消并全退（host/player1/challenger credit）；随后 `withdraw` 把 credit 转回 points。覆盖证据见 `deployments/base-sepolia-rehearsal.json`；最终 `totalMinted == Σ points+credit`、合约 ETH 余额 0。真实测试网未等待 3600s 挑战窗口走无争议 finalize 路径（由本地 anvil 全链路覆盖）；本地 anvil 全链路通过。

---

### 13.7 运维化三件套（P2）：队列守护 / 事件索引对账 / 账本→链上积分桥

针对评审指出的系统级缺口（relayer 单次调用无队列与确认深度、无事件索引/对账、链上积分与链下账本两套余额不互通），新增三个纯 Node、零 npm 依赖模块及 CLI；单元测试 30 例（`chain-evm-settlement-queue` 15 + `chain-evm-indexer` 10 + `chain-evm-points-bridge` 5），均已入 CI 的 `npm test`。

**1) 结算队列 + 守护进程**（`src/chain/evm-settlement-queue.js` / `scripts/evm-relayer-daemon.mjs`，`npm run evm:daemon`）

- 作业文件（`<spool>/<id>.json`）描述意图：`type` 支持 `settle`、`challenge`、`expire`、`expire-frozen`、`expire-disputed` 五种；`sid` 为 16B hex；`settle` 需 `settlement`（推荐带 ≥3 个预收 `sigs`；仅非主网且配置了 `validatorKeys` 时才本地补签），`challenge` 需 `evidenceHash`，`expire-disputed` 需 `settlement`（必须与提案证书一致以通过 `pendingDigest` 校验），`expire`/`expire-frozen` 只需 `sid`。
- 状态文件（`--state`，默认 spool 同级 `relayer-queue-state.json`；tmp + rename 原子写）逐作业记录 `{ status, digest, sid, txHash, blockNumber, attempts, lastError, receipt, updatedAt }`；状态机 `pending → submitted → confirmed | failed`（瞬时 RPC/超时错误进 `retrying`，至多 `--max-attempts` 次）。`submitted` 表示交易已上链（receipt.status = 1）但确认深度不足；`confirmed` 条件为 `eth_blockNumber ≥ receiptBlock + confirmations − 1`（`--confirmations`，默认 2）。链上 revert 或估气 revert（如过期 digest / 窗口关闭）为终态 `failed`，不自动重试——运维查 `lastError` 后用新作业 id 重新入队。
- **验证者私钥隔离门禁（2026-12-25）**：daemon CLI 在解析 chainId 后、读取任何 spool 文件前执行：① 主网 chainId（即使带 `--mainnet-ack`）只要传了 `--validator-key` 立即 `fail`（exit 1）；② 非主网传了 `--validator-key` 但未传 `--allow-validator-keys` 同样 `fail`（exit 1）；③ 开启 `--allow-validator-keys` 时打 stderr `WARNING`（dev-only 集中签名提示），每轮 pass 摘要 JSON 增加 `validatorKeyCount`（预收签名生产为 0）。队列类 `EvmSettlementQueue` 自身也做双重防护：构造时若 `relayer.chainId` 已知且为主网且 `validatorKeys` 非空直接抛错；`_submitSettle` 本地补签前解析 chainId 后若为主网则抛 `permanent: true` 错误使该作业落为终态 `failed` 且不重试。`permanent` 错误与 revert 都是终态 `failed`，运维排除原因后须用**新作业 id** 重新入队。
- 幂等：已 `confirmed/failed` 的作业 id 再扫描直接跳过；进程重启读回状态文件即可续跟确认深度。`--once` 跑一轮退出（用于 cron / CI / 本地演练），否则每 `--interval-ms` 轮询一次并逐轮输出单行 JSON 摘要。
- 测试覆盖队列单测 15 例（stub relayer）与真实子进程 daemon CLI 门禁测试（见 §13.10）。

**2) 事件索引与对账**（`src/chain/evm-indexer.js` / `scripts/evm-indexer.mjs`，`npm run evm:index`）

- `EVM_EVENT_TOPICS` 以 canonical 签名算 topic0（与合约 `emit` 一致：`SessionOpened / SessionJoined / SettlementProposed / SessionSettled / SessionFrozen / SessionChallenged / DisputeResolved / DisputeTimedOut / FrozenResolved / SessionCancelled / Withdrawn / PointsMinted / ValidatorsChanged / TreasuryChanged / ArbiterChanged / ChallengeConfigChanged / SettleGraceChanged / DisputeTimeoutChanged / OwnershipTransferStarted / OwnershipTransferred`（21 个事件签名））；证书事件均为静态元组，按固定字数解码（15 / 14 / 14 / 7 字），`DisputeTimedOut` 非索引 data 为 2 字（`wasDisputed, bondReturned`）。
- `EvmEventIndexer({ client, contract, fromBlock, chunkSize })` 分块 `eth_getLogs` 推进 `lastBlock`，维护投影：`sessions`（状态、各参数、`proposal` 证书、`certificate`、`frozenResolution`、`escrowLocked`、`refundedTotal`、`hostRefund`、`challenger/bond/evidenceHash`）、`settlements`、`refunds`（逐收款人）、`withdrawals`、`minted / withdrawn` 累计（BigInt，snapshot 转字符串）、`unknownLogs` 计数。
- `reconcile(views)` 对照链上视图（`createReadonlyViews` 纯 `eth_call`：`getTotalMinted / getEscrow / getPoints / getCredit / getTreasury`，CLI 不需要私钥）：
  1. `Σ PointsMinted == getTotalMinted`；
  2. 逐会话：`escrowOf(sid)` 是合约按会话参数现算的**承诺额**（不是剩余余额，终态会话同样非零，见 §4 `escrow` 不落存储），必须等于索引投影按 `open/join` 参数算出的 `rewardBudget + prize + feeCreate + (joined ? feeJoin : 0)`；
  3. **积分总量守恒**：`Σ_已知地址(points + credit) + Σ_锁定态(Opened/Active/Pending/Frozen/Disputed) escrowOf(sid) + Σ_Disputed bond == getTotalMinted`。已知地址 = 投影中所有事件出现过的地址（`PointsMinted`、会话 host/player1/challenger、退款与提现收款人、历届验证者/treasury/arbiter）+ 链上 `treasury()` 视图；从未在事件中出现且不是当前 treasury 的地址（例如治理轮换前收过手续费的旧 treasury）链上无法枚举，会表现为守恒不匹配（fail-closed，不会静默通过）。
  返回 `{ ok, checked, issues, totals: { totalMinted, spendable, lockedEscrow, disputedBonds } }`。`--out` 落盘快照，`--reconcile` 不一致时退出码 2。

**3) 账本 → 链上积分桥**（`src/chain/evm-points-bridge.js` / `scripts/evm-points-bridge.mjs`，`npm run evm:points-bridge`）

- 目标：让链下账本（Ed25519 账户余额）与链上 `points` 两套积分 1:1 对齐，不再依赖手工 `mint-points`。
- `plan`：读 `--ledger-wal`（`LedgerService` 重放 WAL 得到各 pubkey 余额）与 `--mapping`（`{ "<64hex pubkey>": "0x<evm address>" }`，一个地址可聚合多个 pubkey）；用 indexer 扫链上全部 `PointsMinted` 历史得 `minted[address]`；`delta = 账本余额 − minted`。输出 `allocations`（`delta > 0`，待 `mintPoints`）、`unchanged`（`delta == 0`）、`surplus`（`delta < 0` 或链上有积分但无账本账户——**合约没有 burn/扣减入口，只报告不自动处理**）、`unmapped`（有余额但无映射的 pubkey）与 `totals`；有 `unmapped` 或 `surplus` 时退出码 2。
- `apply`（需 `--rpc --contract --key`）：先校验 `--key == owner`（否则 `mintPoints` 必 revert），按 `allocations` 逐笔 `mintPoints(address, mint)`（`--dry-run` 只签不广播）；因为计划来自链上 `PointsMinted` 历史，重跑 `apply` 不会重复铸造（中断后重算差额即可续跑）。
- **限制与口径**：只做「账面余额 → 链上可用积分」单向补差；链上已消耗但账本未扣、或链上超前于账本的负差不会被自动纠正（无 burn）；`withdraw()` 只做 credit→points，不体现为桥的差额。
- **CLI 冒烟记录（2026-12-19，本地 anvil 19545，临时脚本 15 项断言全过）**：`evm-deploy.mjs` 带治理参数部署（非 owner 带治理参数在广播前被拒，nonce 0→0）→ `evm-relayer.mjs mint-points` → `open`（budget 1000 + feeCreate 10）→ `evm_increaseTime` 越过 `deadline + settleGraceSnap` → `evm-relayer-daemon.mjs --once` 消费 `expire` 作业并 `confirmed`（状态文件含 txHash/receipt；重跑幂等 attempts=1；不存在会话的作业落为 `failed`，`lastError` 为估气 revert）→ `evm-indexer.mjs --reconcile` 通过（`checked=12`，`points+credit(55000) + lockedEscrow(0) + disputedBonds(0) == totalMinted(55000)`，sessions=1 / refunds=1 / minted 地址 2 / unknownLogs=0）→ `evm-points-bridge.mjs plan` 在空账本下把链上已 mint 地址列为 `surplus` 并退出码 2，`apply` 拒绝非 owner 私钥、owner `--dry-run` 在 0 笔分配时通过。**该冒烟发现并修复了 indexer `reconcile` 的一个真实语义错误**：初版把 `escrowOf(sid)` 当作剩余托管额、要求 Settled/Cancelled 会话 `getEscrow == 0`，但合约 `escrowOf` 是按会话参数现算的承诺额（终态不归零），导致真实链上误报；已改为「参数一致性 + 总量守恒」口径并补单测。

### 13.8 主网广播硬门禁与只读预检（2026-12-19）

目标：在不违反 `positioning.md` §5「未审计即不接真资产」的前提下，把「上主网」推进到**可验证的工程门禁与操作模板**——真实主网广播被代码拒绝，直到外部审计、独立评审、独立密钥管理全部以文件哈希形式落地，并绑定真实的 Base Sepolia 部署记录（`deployments/base-sepolia.json` 已于 2026-12-19 生成）；完整阶段清单、信任模型与操作手册见 [docs/mainnet-readiness.md](mainnet-readiness.md)。

- **门禁模块 `src/chain/evm-mainnet-gate.js`**：`MAINNET_CHAIN_IDS`（1/10/56/137/324/8453/42161/59144/534352/81457，Base 主网 8453 在内）、`isMainnetChainId()`、`sha256Hex/sha256FileHex`、`validateReadinessAttestation()`、`validateTestnetRecord()`、`checkMainnetGate()`。
- **库层拦截 `EvmRelayer`**：新增构造参数 `allowMainnet`（默认 `false`）与 `withKey()` 透传/覆盖；`send()` 在 `!dryRun` 且 `isMainnetChainId(chainId)` 且未 `allowMainnet` 时，在估气/签名/广播之前抛出 `refusing to broadcast a transaction on mainnet chainId <id> ... (see docs/mainnet-readiness.md)`。`dryRun` 仅本地签名不拦截；Base Sepolia 84532 / anvil 31337 不受影响。部署 CLI、relayer CLI、daemon、points-bridge 仅在显式 `--mainnet-ack` 时才对 `EvmRelayer` 传 `allowMainnet: true`；daemon 启动时先解析 chainId，主网链未带 `--mainnet-ack` 直接拒绝（不读 spool）。
- **部署 CLI 硬门禁 `scripts/evm-deploy.mjs`**：新增 `--network base-mainnet` 预设（`https://mainnet.base.org`，chainId 8453，浏览器 `https://basescan.org`）与 `--key-env VAR` / `--key-file PATH` / `--mainnet-ack` / `--attestation FILE` / `--testnet-record FILE`（`--key`/`--key-env`/`--key-file` 三选一）。非 `--dry-run` 且 RPC 解析出的 chainId 为主网时，在治理 key 检查、旧记录读取与任何交易之前跑 `checkMainnetGate()`，要求：
  1. `--mainnet-ack` 显式确认；
  2. `--record <path>` 持久化记录路径；
  3. `--attestation`（默认 `deployments/mainnet-attestation.json`）通过校验：`version:1`、`network`、`chainId`、`artifactSourceSha256` 绑定当前 artifact、`audit.completed:true` + auditor + 64hex reportSha256 + completedAt、`independentReview.completed:true` + reviewer + 64hex reportSha256、`keyManagement.independent:true` + custody、`testnetRecordSha256` 为 64hex；
  4. `--testnet-record`（默认 `deployments/base-sepolia.json`）真实存在且 `chainId:"84532"`、非零 `contract`/`txHash`、`deployedAt` 非空，且其**文件原始字节 sha256** 等于 `attestation.testnetRecordSha256`。
  任一不满足即 `mainnet broadcast refused (chainId 8453)` 退出 1；通过后记录额外原子写入 `mainnetGate.{attestationPath,attestationSha256,testnetRecordPath,testnetRecordSha256}`（模板 `deployments/base-mainnet.example.json`、`deployments/mainnet-attestation.example.json`；`deployments/README.md` 与 `docs/mainnet-readiness.md` 说明字段与流程）。
- **Safe 多签治理 calldata**：合约支持两步 `transferOwnership`/`acceptOwnership`（向零地址转移取消 pending），主网 owner 推荐在部署构造时即指定为 Safe，也可事后由 Safe 两步迁移。`evm-relayer.mjs governance-calldata`（别名 `safe-calldata`）`<set-validators|set-challenge-config|set-settle-grace|set-dispute-timeout|transfer-ownership|accept-ownership|set-treasury|set-arbiter|mint-points|withdraw|resolve-dispute|resolve-frozen>` 离线输出 `{ action, …, chainId, contract, value:"0", selector, data, safeBatch? }`（复用 `evm-tx.js` 编码器，不读私钥不连 RPC），`--batch-only` 只输出 Safe Transaction Builder 数组；6 个 owner 治理 selector 与 3 个 arbiter/treasury selector（`withdraw`/`resolveDispute`/`resolveFrozen`）均已与 `cast sig`/编码器测试对照。另新增只读 `sync-record`（无需私钥，`--dry-run` 可选），供 Safe 执行治理后从链上原子刷新部署记录并保留 `mainnetGate` 等字段。
- **Base 主网只读预检（2026-12-19 实测，未签名未广播）**：`npm run evm:preflight:base-mainnet`（`--from 0x…dEaD --owner 0x1111…1111`）返回 `ready:true`、exit 0：`network: base-mainnet`、`chainId: 8453`、`explorer: https://basescan.org`、`dataBytes: 12,603`（12,507 B initcode + 96 B 构造参数）、`solc 0.8.24+commit.e11b9ed9`、`gasEstimate: 2,804,943`、`gasLimit: 3,511,178`（block gasLimit 40,000,000）、`baseFeePerGas: 5,000,000` / `maxPriorityFeePerGas: 1,000,000` / `maxFeePerGas: 11,000,000` wei、`l2FeeWei: 38,622,958,000,000`、`l1FeeWei: 63,764,985,150`、`totalFeeWei: 38,686,722,985,150`（约 0.0000387 ETH，仅部署 gas，与合约内积分托管无关）；4 项 `checks`（chainId/feeFloor/estimateGas/balance）全 ok。`--preflight` 只读且不触发主网门禁；`ready:true` 仅代表该占位地址当时余额充足（Base 上 `0x…dEaD` 恰有 4.62 ETH），不代表获准广播。
- **本地 8453 门禁演练（2026-12-19，anvil `--chain-id 8453` 端口 19545，临时脚本 28 项断言全过）**：无 `--mainnet-ack` → 拒绝且 deployer nonce 保持 0、不写记录；有 ack 但缺 attestation/测试网记录 → 拒绝并同时列出两项缺失；用模板 `mainnet-attestation.example.json` → 拒绝并列出 audit/independentReview/keyManagement/testnetRecordSha256 失配；完整门禁（临时 attestation + 临时 Base Sepolia 记录）→ 部署 + 治理均成功且记录写入 `mainnetGate` 哈希；幂等重跑 `resumed:true` + 治理 `already-set`；relayer CLI `--key-file` 正常、未 `--mainnet-ack` 广播被拒；daemon 未 ack 启动被拒、带 ack 空 spool `--once` 通过（2026-12-25 起带 ack 但带 `--validator-key` 也在读 spool 前被拒，见 `chain-evm-settlement-queue.test.mjs` 子进程测试）；6 个 governance-calldata selector 与 `cast sig` 一致。**未向真实主网 RPC 广播任何交易。**
- **单元测试**：`tests/chain-evm-mainnet-gate.test.mjs` 7 例 + `tests/chain-evm-relayer.test.mjs` 29 例（含 CLI Safe calldata 导出、`sync-record` 只读同步、`settleSession` 预检与 `--seat-wallets` JSON 解析）；全套 `npm test` 707 例全过（79 个测试文件、56 个链测试文件 491 例）。
- **明确未完成/阻塞（真实主网广播红线）**：外部审计、独立安全评审、独立密钥管理（如生产 Safe 多签）、`deployments/mainnet-attestation.json`、有资金的 Base 主网 deployer 私钥、以及主网是否采用 Safe/角色地址等决策均未落地；因此**当前无法也不得在主网广播**，任何门禁通过的前提文件都必须是真实外部产出，禁止伪造审计/记录。Base Sepolia 测试网彩排部署、治理、Safe 2-of-3 彩排与对局结算彩排证据已生成（`deployments/base-sepolia.json`、`deployments/base-sepolia-rehearsal.json`，测试角色/EOA owner，用于测试网流程验证，不构成主网密钥管理或独立评审）。

---

### 13.9 治理迁移与仲裁超时兜底（2026-12-25 v3 历史加固；已由 v4 继承）

> 本节记录 v3 时期加入的治理/活性机制；这些机制在 v4 多座位合约中**原样保留**（包括 `disputeTimeoutSnap/disputedAt/frozenAt` 快照和 `expireFrozen`/`expireDisputed`）。v3 的 `Session` 字段序号/ABI 偏移已被 v4 的 8 座位布局取代，当前 `getSession` 为 33 字（§4/§13.11）。v4 未改 `Settlement` 结构与 17 字摘要布局，仅将 `VERSION = 4` 并修改 4 个入口的参数/校验语义。

- **新增函数与 selector（`cast sig` 核对）**：

| 函数 | selector | 权限与语义 |
| --- | --- | --- |
| `transferOwnership(address)` | `0xf2fde38b` | `onlyOwner`；写 `pendingOwner` 并发 `OwnershipTransferStarted(owner, next)`（indexed topics[1]/[2] 分别为 prev/next）。向 `address(0)` 转移表示**取消 pending**，绝不会把 owner 设为 0 烧死 |
| `acceptOwnership()` | `0x79ba5097` | 仅 `msg.sender == pendingOwner != 0`（否则 `NotPendingOwner`）；`owner` 更新、`pendingOwner` 清零，发 `OwnershipTransferred(prev, next)` |
| `setDisputeTimeout(uint32)` | `0xfece3968` | `onlyOwner`；下限 `MIN_DISPUTE_TIMEOUT = 1 days`（不足 revert `BadTimeout`），全局默认 `7 days`；发 `DisputeTimeoutChanged` |
| `expireFrozen(bytes16)` | `0xcfd83e6f` | 任何人；仅 `Frozen`，`block.timestamp >= frozenAt + disputeTimeoutSnap`（未满 `NotExpired`）。进入 `Cancelled` 并 `_refundEscrow`（v4：每个已加入座位退 `stakePerPlayer + feeCreate/feeJoin`，余 `rewardBudget` 退 host；矿工奖励与手续费均不派发），发 `DisputeTimedOut(sid, false, 0)` |
| `expireDisputed(bytes16, Settlement)` | `0x41ab69c9` | 任何人；仅 `Disputed`，`block.timestamp >= disputedAt + disputeTimeoutSnap` 且 `digest(s) == pendingDigest`。先把 `bond` 记入 `credit[challenger]`（退还挑战者，**不没收给 host**，避免有人故意等 arbiter 宕机来赚 bond），再 `_execute` 原 pending 证书进入 `Settled`（仍受 `_payout` 预算/托管约束），发 `DisputeTimedOut(sid, true, bond)` |
| 视图 `pendingOwner()` / `disputeTimeout()` / `MIN_DISPUTE_TIMEOUT()` | `0xe30c3978` / `0xc04c22a4` / `0xed827f24` | 只读 |

- **`Session` 布局与快照（v4 当前）**：v4 `Session` 为 26 字段 / `getSession` 33 字；`disputeTimeoutSnap`、`disputedAt`、`frozenAt` 仍为末尾三个字段（word 31..33 展开位置），`decodeSessionReturn` 与所有 E2E 均按 v4 33 字解码。`open` 时快照 `disputeTimeoutSnap`，owner 之后调 `setDisputeTimeout` 不影响在途会话；下限 1 天防止 owner 与挑战者串通把超时缩到秒级绕过挑战审查。`Frozen` 进入时写 `frozenAt`，`Disputed` 进入时写 `disputedAt`，`>= start + timeout` 即可触发（临界秒有边界测试）。
- **CLI 与离线 Safe calldata**：
  - 直接命令（走 `EvmRelayer` / RPC）：`set-dispute-timeout --dispute-timeout secs`（owner）、`transfer-ownership --to 0x..`（owner）、`accept-ownership`（pendingOwner 调用）、`expire-frozen --sid <32hex>`（任何人，可用低余额 relayer gas 钱包触发）、`expire-disputed --sid <32hex> --descriptor d.json --settlement p.json --state-root 0x..`（任何人；证书 calldata 与 `settle` 同源生成保证 `pendingDigest` 一致）。`info` 新增返回 `pendingOwner` 与 `disputeTimeout`。
  - `governance-calldata`（别名 `safe-calldata`）新增离线动作：`transfer-ownership --to 0x..`、`accept-ownership`、`set-dispute-timeout --dispute-timeout secs`。**Safe → Safe 两步迁移流程**：当前 owner Safe 导入并执行 `transfer-ownership` 的 `safeBatch` → 链上 `pendingOwner` 变为新 Safe → 新 Safe 导入并执行 `accept-ownership` 的 `safeBatch` → `owner` 完成交接（新 Safe 可执行 `info` 只读核对）。`expire-frozen`/`expire-disputed` 是 permissionless 函数，任何付得起 gas 的 EOA relayer 直接调即可，不需要 Safe。
- **索引与对账**：`src/chain/evm-indexer.js` 已收录 `DisputeTimeoutChanged`、`DisputeTimedOut`、`OwnershipTransferStarted`、`OwnershipTransferred` 四个 topic（不会计入 `unknownLogs`）。`DisputeTimedOut` 把投影 `bond` 清零并记 `disputeTimedOut/bondReturned`，状态机仍由同交易的 `SessionSettled` / `SessionCancelled` 事件驱动；`reconcile()` 在真实超时派款+退 bond / 冻结退款场景下与链上 `getPoints/getCredit/getEscrow` 守恒一致（另有单元测试覆盖“漏退 challenger bond 必报守恒错误”）。
- **Artifact 与测试网记录版本关系**：
  - 重建命令 `npm run contract:artifact`（`scripts/build-contract-artifact.mjs`，调 `forge build --force` 并从 `contracts/out/.../PummelSettlement.json` 生成精简 artifact；在未改源码上验证与原 artifact 零字节差异）。
  - 当前 artifact（v4）：`sourceSha256 = 0cf103c3cc929f89186854575746f094cf9a71d4e2918ec148e94447e5765692`（= `sha256(contracts/PummelSettlement.sol)`，单测与 `check-docs.mjs` 双重绑定）、ABI 96 项、initcode 15,710 B、runtime 15,375 B（低于 EIP-170 24,576 B 上限）、部署 calldata 15,806 B（initcode + 96B 三地址构造参数）；本地 anvil `e2e:evm:admin-dispute` 部署 gasUsed `3,472,947`（v3 历史 preflight `gasEstimate=3,115,561`）。主网 attestation 模板 `deployments/mainnet-attestation.example.json` 已同步绑定当前 `sourceSha256`。
  - **旧版 v3 字节码部署记录，非当前 v4 字节码彩排证据**：`deployments/base-sepolia.json`（`0x96ece69da4acede3cb17cb10e2d37350d59a2061`）和 Safe 彩排合约 `0x20e83b1ef22d91493d7233c71e6d8da1f47198aa` 都是 2026-12-19 旧字节码（initcode 12,507 B、旧版 v3 合约的 sourceSha256：`f706a5595ab92a170b5a3de1507e05d053071c0d8ec94f1632cf51e8a99d0b43`）的历史部署；更早的 `b5cd…` 为治理加固前旧字节码。其链上部署/治理/争议彩排证据对旧字节码真实有效，但**不能**被当作当前 v4 字节码的测试网彩排证据。任何主网 attestation 前都必须用当前 artifact 重新在 Base Sepolia 部署（新地址）并跑完治理与结算彩排、更新 `deployments/base-sepolia.json`，同时完成外部审计与独立评审。
- **本轮验证记录（2026-12-25 本机实跑，v4）**：Foundry 77 个 test 函数 + 2 个 invariant 函数（79 项）全过，invariant 512 runs 通过；`npm run e2e:evm:admin-dispute` 184 断言 PASS（deploy gasUsed 3,472,947）；`npm run e2e:chain:evm:local` 162 断言（含 v4 多座位 M1–M4） PASS；`npm run e2e:evm:presigned` 117 断言 PASS（含多座位 Phase E 三人真人胜者结算、Phase F 空机器人座位退款路径）。JS 单测覆盖 v4 编码/摘要/descriptor/relayer/CLI/indexer（含 `cast calldata` 516B/196B 交叉验证、`decodeSessionReturn` 33 字、17 字 v4 摘要、多座位 escrow/indexer 守恒）。

### 13.10 预收签名与 daemon 密钥隔离（2026-12-25 落地）

目标：relayer / daemon 上**绝不集中存放验证者私钥**。验证者各自离线签名，relayer/daemon 只持有付 gas 的 EOA 热钥（对合约无任何治理权限、收不到任何派款 credit），把已经 ≥3 验证者签名的证书或超时请求发上链。

**代码强制规则（均已入单测与 CI）**：

1. `scripts/evm-relayer-daemon.mjs` 在解析 `eth_chainId` 后、读取 spool 目录之前检查：
   - 主网 chainId（含 Base 8453 等 `isMainnetChainId` 列表）：**即使传了 `--mainnet-ack` 也拒绝任何 `--validator-key`**（exit 1，stderr 说明用预收 `sigs`）；未带 `--mainnet-ack` 依旧按原门禁拒绝。
   - 非主网 chainId：传 `--validator-key` 必须同时显式传 `--allow-validator-keys`（dev-only），否则 exit 1；开启时 stderr 打 `WARNING`，每轮 pass 摘要输出 `validatorKeyCount`（预收签名模式为 `0`）。
2. `src/chain/evm-settlement-queue.js`（`EvmSettlementQueue`）库层双保险：构造时若已知 `relayer.chainId` 是主网且 `validatorKeys` 非空直接抛错；`_submitSettle` 本地补签分支在 `resolveChainId()` 后若为主网则抛 `{ permanent: true }` 错误，使该作业直接落终态 `failed` 且不重试。
3. `scripts/evm-relayer.mjs sign` 新增 `--validator-key-env ENV`（`multiple: true` 可传多个环境变量名；与 `--validator-key` 互斥，变量名格式与空值均校验）：验证者私钥从环境变量读取，**不出现在 argv / 进程列表 / shell 历史中**。
4. 队列 `type` 新增 `expire-frozen` 与 `expire-disputed`，供 arbiter 离线超时后由 daemon 自动广播超时兜底交易：

```json
{ "id": "settle-<sid>", "type": "settle", "sid": "<32hex>", "settlement": { "...": "..." }, "sigs": ["0x...65B...", "0x...", "0x..."] }
```

- `expire-frozen` 作业：`{ "id": "<new-id>", "type": "expire-frozen", "sid": "<32hex>" }`（只需 `sid`）。
- `expire-disputed` 作业：`{ "id": "<new-id>", "type": "expire-disputed", "sid": "<32hex>", "settlement": { ...提案原证书... } }`（`settlement` 缺字段即校验失败；字段值与提案不同则链上 `PendingDigestMismatch` revert → 终态 `failed`）。
- 超时前抢跑 `expire-disputed`/`expire-frozen` 会链上 revert `NotExpired`，队列记为终态 `failed`；**到达超时点后必须用新作业 `id` 重新入队**（相同 `id` 已处终态会被幂等跳过）。

**预收签名生产 runbook（单验证者视角 + 汇总 + 纯 gas daemon）**：

```bash
# 每个验证者在各自隔离主机执行（VKEY 为该验证者的 secp256k1 私钥环境变量，勿用 argv）：
node scripts/evm-relayer.mjs sign --chain-id 8453 --contract 0x... \
  --descriptor d.json --settlement p.json --state-root 0x... \
  --validator-key-env VKEY > signed-part.json
# 协调方收齐 >=3 个不同验证者的 output.sigs[0]（先核对各 output.digest 相同、output.signers[0] 属于链上 validators[valEpoch]），
# 写入 spool/<id>.json 的 "sigs" 数组（settlement 直接使用同一 descriptor/payload 生成的 tuple）。
# daemon 只注入 gas 热钥（主网同时需 --mainnet-ack）：
node scripts/evm-relayer-daemon.mjs --rpc https://mainnet.base.org --contract 0x... \
  --key-env RELAYER_GAS_KEY --spool ./spool --state ./state/queue.json --mainnet-ack --confirmations 2
```

**本地 anvil 全链路 E2E（`npm run e2e:evm:presigned`，`scripts/e2e-evm-presigned.mjs`，已加入 CI `evm-contract-and-e2e` job）**：
- 环境：真实临时 anvil（chainId 31337），真实 `evm-deploy.mjs` 部署与注册验证者，真实 `evm-relayer.mjs` / `evm-relayer-daemon.mjs` / `sign` / `info` / `sync-record` 子进程，无任何 mock RPC。
- 密钥：**4 把全新随机 secp256k1 验证者私钥**（非 anvil 助记词、非房间推导 dev 钥、互不相同），另有独立随机的 owner A、新 owner B、host、player1、challenger 与**纯 gas relayer** 私钥（各自独立地址）；`arbiter` 地址的私钥生成后直接丢弃（模拟仲裁者永久离线）。签名通过 **3 个独立 OS 子进程**调用官方 `sign --validator-key-env` 完成，每个子进程环境仅含自己那 1 把验证者私钥。
- Phase A（预收签名 daemon 结算）：validators 0/1/2 签名 → spool `settle` job 仅含公开字段 → 只带 gas 钥最小化环境变量的 daemon `--once` 跑至 `confirmed`；断言 spool 与 state 文件**不含任何私钥片段**、链上各验证者/treasury/host `credit` 精确等于派款与退款、relayer 自身 `credit`/`points` 均为 0、`EvmEventIndexer.reconcile` 守恒通过；再跑一次 daemon `--once` 验证幂等跳过（`eth_getTransactionCount` relayer nonce 不变）。
- Phase B（两步 owner 交接 + CLI）：`transfer-ownership` → `info`（`owner`/`pendingOwner`/`disputeTimeout`）→ `accept-ownership` CLI → 旧 owner 链上 `set-dispute-timeout` 被拒（`NotOwner`）→ 新 owner CLI `set-dispute-timeout 86400` → `sync-record` CLI 原子刷新记录 `owner` 为新 owner B。
- Phase C（Disputed 超时活性）：设置 `challengeWindow=60`、bond 100 → open/join/`settle` 提案（validators 1/2/3 另一签名子集）→ `challenge` 进入 `Disputed` → 提前 1h 跑 daemon `expire-disputed` 作业落为 `failed`（合约仍 `Disputed`）→ `evm_increaseTime` 越过 24h 后用**新 job id** 跑 daemon `expire-disputed` → `confirmed`，状态 `Settled`、`bond=0`、**challenger `credit` 增加 100（债券退还而非没收给 host）**、challenger `withdraw` 后可用积分完全恢复，原证书派款逐槽位精确匹配；indexer `unknownLogs=0` 且 `reconcile` 通过。
- Phase D（result=1 Frozen 超时活性）：`result=1` 且证书携带非零奖励的 EndBlock 生成结算（v4：`winner=255`、`prize=playerPool`，本阶段 stake=0 故 prize=0）→ 3 个独立签名子进程收齐签名（validators 0/2/3）提交上链进入 `Frozen`（`frozenAt` 记录正确）→ `evm_increaseTime` 24h+1s → daemon `expire-frozen` 作业 `confirmed` → 会话 `Cancelled`，按 v4 `_refundEscrow` host 收到 `rewardBudget 8000 + 自身 stake 0 + feeCreate 10`（8010，`stake=0` 时数值同 `escrow − feeJoin`）、player1 收到 `stake 0 + feeJoin`（5），**冻结证书里的非零矿工奖励一分未发**；另含 Phase E（3 真人座位 stake=1000/budget=5000，playerPool=3000，`winnerSeat=2`，待期满 finalize 后赢家 p2 得 3000、host 退 4800、validators 200、treasury 20）与 Phase F（`[host,p1,0×6]` 机器人空座位 `winnerSeat=2`，`_payoutPlayerPool` 走无胜者退款：host 得未用预算 1900+质押 500=2400、p1 退 500、validators 100、treasury 15）；最终全链 35 个合约事件 `unknownLogs=0` 且 `reconcile` 总量守恒（117 断言 PASS）。
- 实测结果：2026-12-25 本机连续多轮运行均 `PASS`（75 项断言，耗时约 15s）；每次运行随机密钥与合约地址均不同（非固定 golden），验证的是密钥/签名/守恒关系本身。

### 13.11 v4 多座位链原生派对升级（2026-12-25 M5，当前 artifact）

**合约（`VERSION = 4`）**：

- `Session` 8 座位布局：`host, seatWallets[8], joinedMask, nonzeroMask, rewardBudget, stakePerPlayer, playerPool, feeCreate, feeJoin, rulesHash, genesisHash, deadline, challengeWindowSnap, settleGraceSnap, valEpoch, state, pendingAt, pendingDigest, pendingValidSigs, challenger, bond, challengeBondSnap, evidenceHash, disputeTimeoutSnap, disputedAt, frozenAt`（26 字段，`getSession` 33 ABI 字）。
- `open(bytes16,address[8],uint128,uint128,uint128,uint128,uint32,bytes32,bytes32)`：selector `0xf7ea76e5`，calldata 516 B；`seatWallets` 非零地址互异且含 `msg.sender`（host 座位），空地址为 bot/轮空座位；`stakePerPlayer * 8 < 2^128`；host 托管 `rewardBudget + stakePerPlayer + feeCreate`，`playerPool = stakePerPlayer`、`joinedMask = 1 << hostSeat`、`nonzeroMask` 标出非零座位；`joinedMask == nonzeroMask`（单人/机器人补位）时直接 `Active`，否则 `Opened`。
- `join(bytes16)`：仅 `seatWallets` 中未加入座位可调，扣 `stakePerPlayer + feeJoin`；`playerPool += stakePerPlayer`、`joinedMask |= 1 << seatIndex`；最后一个非零座位加入时进入 `Active`。费用按 `feeCreate + (popcount(joinedMask) - 1) * feeJoin`，escrow 公式 `rewardBudget + playerPool + feeCreate + max(popcount(joinedMask)-1,0)*feeJoin`。
- `settle`：`Settlement` 仍 13 字静态 tuple（`sessionId,lastEpoch,lastBlockHash,stateRoot,headerRoot,rewards[4],prize,totalFee,winner,result`），`VERSION=4` 后摘要仍 17 字 544 B；校验 `result==0 ⇒ winner ∈ 0..7`、`result ∈ {1,2} ⇒ winner == 255`（`BadWinner`），`prize == sess.playerPool`（`BadPrizePool`），`totalFee == feeCreate + (popcount(joinedMask)-1)*feeJoin`（`BadFeeTotal`），`Σrewards ≤ rewardBudget` 与 `Σrewards + prize + totalFee ≤ escrow`。派款 `_payoutPlayerPool`：`winner ∈ 0..7` 且该座位非零且已加入 → `credit[seatWallets[winner]] += playerPool`；否则（255/空座位/未加入）把 `stakePerPlayer` 逐一退给已加入座位；host 另退 `rewardBudget − Σrewards`，treasury 得 `feeTotal`。
- `resolveFrozen(bytes16,uint128[4],uint8)`：selector `0x42257701`，calldata 196 B（去掉 `prize` 入参）；`winner ∈ 0..7 ∪ {255}`；奖品池固定发 `sess.playerPool`，`FrozenResolved` 仍带 `prize` 字段（等于 `playerPool`）。
- `SessionOpened` 17 数据字（`seatWallets[8], rewardBudget, stakePerPlayer, playerPool, feeCreate, feeJoin, deadline, valEpoch, rulesHash, genesisHash`），`SessionJoined` 3 数据字（`seatIndex, stakePerPlayer, feeJoin`）；`SettlementProposed` 15 字、`SessionFrozen` 14 字、`SessionSettled` 14 字、`FrozenResolved` 7 字均保持不变。错误新增 `BadSeatWallets`、`BadPrizePool`，删除 `PrizeWithoutWinner`。
- 治理/活性加固（两步 owner、`disputeTimeoutSnap`、`expireFrozen`/`expireDisputed`）全部沿用，无接口变化。

**JS 同步**：

- `src/chain/evm-settlement.js`：`SETTLEMENT_VERSION = 4`、`EVM_STAKE_PER_PLAYER = 25n`；`buildEvmSettlement` 新增 `playerPool` / `expectedTotalFee` / `expectedChainTotalFee`；99B 协议（`outcomeCommit === true`）的 `winnerSeat` 0..7（result==0）或 255（非正常），95B legacy 证书 result==0 仅允许 winner 0/1、非正常强制 255；`prize`/`playerPool` 与 `totalFee` 校验顺序与 v4 合约一致。
- `src/chain/evm-tx.js`：`FUNCTION_SIGNATURES.open` 新 9 参、`resolveFrozen` 3 参、`SELECTORS.open = 0xf7ea76e5` / `resolveFrozen = 0x42257701`；`encodeOpenCalldata` 516 B、`encodeResolveFrozenCalldata` 196 B；新增 `decodeSessionReturn(raw)`（1056B/1088B 两种 outer-offset，33 words，金额/mask/bond 为 BigInt，状态字段为 number）。
- `src/chain/evm-descriptor.js`：带 `seatWallets` 的 v4 descriptor 序列化输出 `version: 4`（含 `seatWallets` 8 个小写地址、`humanCount`、`nonzeroMask` 及 `stakePerPlayer`/`playerPool`/`totalFee`/`feeCreate`/`feeJoin`/`rewardBudget` 十进制字符串，`playerPool`/`totalFee` 省略时按公式补齐）；无 `seatWallets` 的 legacy Duel descriptor 仍输出 `version: 1` 原形状。导出 `validateEvmDescriptor`（别名 `validate`）统一校验 `seatWallets` 长度 8、非零地址两两不同、`humanCount ∈ 1..8` 且等于非零座位数、`nonzeroMask` 位图一致、`playerPool == humanCount*stakePerPlayer`、`totalFee == feeCreate + (humanCount-1)*feeJoin` 及金额非负且 `< 2^128`（uint128）；`descriptorFromJson` 接受 `version` 1 或 4（拒绝其他版本号），`version:1` 但含 `seatWallets` 的旧 JSON 也按 v4 不变量校验；`evm-browser-settlement.js` 透传 `playerPool` / `expectedTotalFee` / `expectedChainTotalFee`。
- `src/chain/evm-relayer.js` + `scripts/evm-relayer.mjs`：`buildOpenParams({descriptor, seatWallets?, hostAddress?, player1?, deadline, ttlSecs, nowSec, rewardBudget, stakePerPlayer, feeCreate, feeJoin, rewardScale, rewardEpochs})` 返回 `seatWallets/rewardBudget/stakePerPlayer/feeCreate/feeJoin/deadline/rewardScale`，`openValue = rewardBudget + stakePerPlayer + feeCreate`；CLI `open` 删除 `--prize`（报错提示改用 `--stake-per-player`），`--seat-wallets` 支持逗号 1..8 地址、JSON 数组字符串或 JSON 文件数组（补零到 8），另保留计划兼容的 `--host-address`/`--player1` 两参回退及 `--stake-per-player`/`--player-pool`/`--expected-total-fee`/`--expected-chain-total-fee`；`resolve-frozen` 去 `--prize`，`--winner` 仅 0..7 或 255（默认 255）。`settleSession` 广播前经 `getSession(sid)` 预检 `state ∈ {Active, Pending}`、`prize == sess.playerPool`、`totalFee == expectedTotalFee`；`settleFromPayload` 透传 `playerPool` / `expectedPlayerPool` / 费率校验字段并在 `buildEvmSettlement` 层做多池源相等校验。
- `src/chain/evm-indexer.js`：按新 `SessionOpened`（17 字）与 `SessionJoined`（3 字）签名解码；投影新增 `seatWallets / nonzeroMask / joinedMask / joinedCount / stakePerPlayer / playerPool`；`winner` 值域在 `decodeSettlementWords`（`SessionProposed`/`SessionFrozen`）、`SessionSettled` 与 `FrozenResolved` 解码处统一校验为 `0..7` 或 `255`（有 `result` 字段时还强制 `result==0 ⇒ winner ≤ 7`、`result!=0 ⇒ winner == 255`，越界直接抛错拒绝污染投影）；open 时计算 `nonzeroMask` 与 host 座位 `joinedMask`（全加入则 `Active`），join 累加 `playerPool` 并更新 mask，覆盖全部非零座位才 `Active`；`reconcile` 已知地址集包含全部非零 `seatWallets`，escrow 公式为 `rewardBudget + playerPool + feeCreate + max(joinedCount-1,0)*feeJoin`。`evm-settlement-queue.js` / `evm-relayer-daemon.mjs` / `evm-points-bridge.js` 无需接口改动。

**验证与产物**：

- `contracts/PummelSettlement.artifact.json`（v4）：`sourceSha256 = 0cf103c3cc929f89186854575746f094cf9a71d4e2918ec148e94447e5765692`、ABI 96 项、initcode 15,710 B、runtime 15,375 B（当前）、部署 calldata 15,806 B；`tests/chain-evm-v4-encoding.test.mjs` 使用 `cast calldata` 交叉校验 516B/196B、33 字解码、99B/95B 摘要与 descriptor 往返。
- Foundry：`forge test --match-path "test/foundry/*"` 79 项（77 test 函数 + 2 invariant）全过；`forge test --match-contract "Invariant" --fuzz-runs 512` 通过（默认 256 runs 也通过）。
- E2E（本机 anvil 实跑）：`npm run e2e:evm:admin-dispute` 184 断言；`npm run e2e:chain:evm:local` 162 断言（含 v4 多座位 M1–M4）；`npm run e2e:evm:presigned` 117 断言（Phase A–F：原两参路径 stake=0 数值保持不变；Phase E 三真人多座位 `winnerSeat=2`，结算后 `SessionSettled`/credit 分配与 indexer `reconcile` 守恒；Phase F 空机器人座位 `winnerSeat=2` 走质押池原路退款；两阶段挑战窗口均需待期满 finalize）。
- 离线 JS：`npm test` 707 项 / 79 文件全过（链测试 56 文件 491 项）；`npm run test:chain`、`lint`、`tsc`、`docs:check` 为 M5 出口门禁。
- 历史证据：`deployments/base-sepolia.json`（2026-12-19，`0x96ece…`）是旧版 v3 字节码部署记录，非当前 v4 字节码彩排证据；主网 attestation 模板已绑定当前 v4 `sourceSha256`。

---

## 14. 安全清单（v3 历史清单 + v4 补充）

> v4 新增不变量：`seatWallets` 非零唯一且含 host；`winner ≤ 7 ∨ winner == 255`；`prize == playerPool`；`playerPool == popcount(joinedMask) * stakePerPlayer`；`totalFee == feeCreate + (popcount(joinedMask)-1)*feeJoin`；派款总额 `Σrewards + playerPool + feeTotal + (rewardBudget − Σrewards) == escrow` 恒等（无胜者时 `playerPool` 按 `stakePerPlayer` 逐座退回，总额仍等于 `playerPool`）。下方为既有安全清单（v3 时期），`_payoutPlayerPool` 的“胜者座位 vs 无胜者退款”归属以 §2/§9/§13.11 为准。

| 风险 | 处置 |
| --- | --- |
| 跨链 / 跨合约重放 | digest 含 `chainId` + `address(this)`；`sid` 全局唯一 |
| 重复结算 | `Pending/Settled/Frozen/Disputed` 状态守卫；`settle` 第二次仅允许 `Pending → Settled` |
| 签名延展 | 强制 low-s，v ∈ {27,28}；`ecrecover==0` 拒绝 |
| 重复签名者凑数 | `seen` 位图按验证者索引去重 |
| 验签 gas 灌水 | `sigs.length ≤ 4` |
| 验证者 / 参数中途换人 | 会话 `open` 时快照 `valEpoch` 与 `challengeWindowSnap / settleGraceSnap / challengeBondSnap`，在途会话不受后续治理影响 |
| 超付 / 负值 | uint 类型 + `Σrewards ≤ rewardBudget`（`RewardsExceedBudget`）+ `Σrewards + prize + fee ≤ escrow`（`Overdraw`，uint256 中间计算防溢出）；`prize > 0` 仅限 `result == 0 且 winner < 2`（`PrizeWithoutWinner`）；`totalFee` 与费用同宽 uint128，杜绝截断 |
| 积分不足 / 非法参数 | `open / join / challenge` 先检查 `points[msg.sender]` 再扣减（不足 `InsufficientPoints`）；`mintPoints` 禁 0 地址（`ZeroAddress`）与 0 金额（`BadAmount`） |
| 积分真实性 / 无限增发 | 积分不是真资产：无 payable / receive / fallback，合约不持有 ETH，无 ERC-20 接口，无 transfer/approve/销毁函数，不可转让、不可兑现；唯一增发入口 `mintPoints` 仅 owner 可调且计入 `totalMinted`，由 invariant `totalMinted == Σ(points+credit) + locked` 覆盖；owner 是信任中心（v1 单地址，生产应多签/时间锁） |
| 派款卡死 / 重入 | 积分模式无外部调用：`_execute/resolveFrozen/expire/resolveDispute` 只写 `credit[]`，`withdraw()` 只做 `credit → points` 记账（CEI：先清零 credit 再记账），不存在收款合约 revert 卡死或重入面 |
| 超时资金卡死 | `expire`（Opened/Active，超 `deadline + settleGrace`）；`Frozen/Disputed` 由 arbiter 兜底 |
| 抢先 `open` 占 sid | `sid` 来自链下 descriptor 随机/确定性派生；PoC 靠 relayer 同一次交易顺序；生产可让 `open` 校验 `sid == keccak(host, salt)` 或合约自增 |
| MEV | `settle` 结果由签名内容完全决定，抢跑只会替别人付 gas，无利润空间；`open/join` 积分金额由参数固定 |
| 时间戳依赖 | `deadline / challengeWindow / settleGrace` 用 `block.timestamp`；L2 sequencer 漂移秒级，宽限期足够 |
| 管理员权力 | owner 可换验证者（只影响新会话）、改 treasury/参数；arbiter 可裁决争议；生产用多签，v1 无时间锁（已知中心化点） |
| 合约不可升级 | v1 不设代理，逻辑不可改；升级走新合约 + 新 `chainId` 会话 |
| 未审计 | 主网前必须审计；本文件与代码均为草案。主网广播已被代码门禁拒绝（`EvmRelayer` 默认 `allowMainnet=false`；deploy CLI 要求 `--mainnet-ack + --record + readiness attestation + Base Sepolia 真实记录 sha256`，§13.8），门禁通过不等于审计通过，外部审计/独立评审/独立密钥管理仍是人工前置条件 |
| 主网 owner 治理集中 | 合约支持两步 `transferOwnership`/`acceptOwnership`（零地址取消），仍无 `renounceOwnership`/upgrade/pause；owner 可无限 `mintPoints`、轮换 validators/arbiter/treasury/参数。主网推荐构造时即用 Safe 多签作 owner（`governance-calldata` 导出 calldata），EOA→Safe 也可事后两步迁移；详见 `docs/mainnet-readiness.md` §3 |

---

## 15. 版本路线与「不做」

| 版本 | 内容 |
| --- | --- |
| **v3 最小（本文）** | `open / join / settle / challenge` 四入口；secp256k1 3-of-4；单笔 `settle` 积分派款；`expire`；arbiter 裁决 `resolveDispute / resolveFrozen` + 治理 setter + 零依赖部署脚本（§13.5 已落地）。**积分托管版**：内部不可转让积分（`points[] / credit[] / totalMinted` + owner 演示水龙头 `mintPoints`），不持有 ETH/ERC-20、无 payable 入口；digest/VERSION/selector 与 ETH 托管版完全兼容 |
| v3.1 | 挑战期 + `resolveDispute` 的去中心化雏形：replay 证据 + `diffShards` 二分定位；验证者质押 / slot 罚没；**真资产方向**（如 ERC20/USDC 托管）必须先完成独立安全评审 + 外部审计，若接入则单开新合约（`open` 加 `token` 字段 + `transferFrom`，当前积分合约不混用） |
| v4 | zkVM validity proof（SP1 / RISC Zero / zkWasm，需把 DuelCore 移植 Rust/Wasm）；只有高额赛事才值得 |
| 不做 | Pummel 棋盘/小游戏状态机上链（重写 `src/shared/` 规则与小游戏模拟器，延迟与成本不可接受）；`winner` 由合约重算（合约不重放对局，只认签名） |

---

## 16. 合规边界

- 2026-02-06 央行等八部门《关于进一步防范和处置虚拟货币等相关风险的通知》：虚拟货币相关业务活动属于非法金融活动，境内一律严格禁止；代币发行融资、挂钩人民币的稳定币、境内 RWA 代币化均被禁止；境外主体不得向境内主体提供虚拟货币相关服务。
- 因此本合约只能用于**境外主体、境外用户、境外法域**的运营；境内线上运营仍需网络游戏版号、实名与防沉迷，且不得用虚拟货币结算。真钱奖池还需评估博彩/抽奖相关法规、KYC/AML。
- 境内用户版本继续走「积分制 + 链下锁步链」或存证锚定。**当前积分版合约只托管无经济价值的内部演示积分**（不可转让、不可提现/兑换为任何资产、无外部流动性），不涉及法币/虚拟货币结算，也不构成「代币发行」；一旦未来改造为可兑换真资产的托管/结算合约（ETH 或 ERC-20/USDC），即落入上述监管范围，须另行评估法域与牌照并先通过独立安全评审 + 外部审计（红线见 §1 顶部与 [positioning.md](positioning.md) §5）。

参考链接：
- <http://www3.xinhuanet.com/fortune/20260206/b569f51297ce4d6c980c4954922cd7c2/c.html>
- <https://www.csrc.gov.cn/csrc/c100028/c7614318/content.shtml>
- EIP-665（Ed25519 precompile 停滞）：<https://eips-wg.github.io/EIPs/665/>

---

## 17. 测试矩阵（Foundry）

已落地：`test/foundry/PummelSettlement.t.sol`（79 用例 = 77 单元/fuzz + 2 状态机 invariant，不依赖 forge-std，内置最小 `Vm` cheatcode 接口与断言；`foundry.toml` 指定 `solc 0.8.24`、`src=contracts`、`test=test/foundry`、`code_size_limit=100000` 以容纳单个大测试合约）。运行：`forge test --match-path "test/foundry/*" -vvv`。**`forge v1.11.0` 实跑记录（v4）**：79 项全过（77 个 test 函数含 fuzz + 2 个 invariant 函数；forge 输出 `Ran 77 tests for PummelSettlementTest` + invariant 合约 `1 passed` 汇总行，两个 invariant 函数 `invariant_PointsBackCreditsAndEscrow` / `invariant_NoOrphanValue` 均 `[PASS]`；默认 256 runs 全过，另 `forge test --match-contract "Invariant" --fuzz-runs 512` 512 runs 全过、0 revert）；`forge build` 产物 runtime 15,375 B / initcode 15,710 B，与 `contracts/PummelSettlement.artifact.json` 一致。CI `evm-contract-and-e2e` 的 `forge test` 门禁实跑。

> 下表保留 v3 历史矩阵文案（`player1` / `PrizeWithoutWinner` / 两玩家示例）作为测试类别索引；v4 对应的多座位断言已重写为 `seatWallets` / `joinedMask` / `playerPool` / `winner 0..7|255` / `BadSeatWallets` / `BadPrizePool` / `BadWinner`（专项多座位测试与 Foundry 79 项总量（77 个 test 函数 + 2 个 invariant 函数）见 §13.11 与源码）。

| 类别 | 用例 |
| --- | --- |
| `open` | 积分不足 revert `InsufficientPoints`（低层带 ETH 调用因 non-payable revert）；sid 为 0 revert；sid 复用 revert；player1 为 0/host revert；deadline 过期 revert；无验证者 revert；`feeJoin==0` 直接 Active；`getSession` 字段核对 |
| `join` | 非 player1 revert；积分不足 revert `InsufficientPoints`；非 Opened 状态 revert；成功后 escrow 修正 |
| `settle` 正常 | 3 签通过；4 签通过；`challengeWindowSnap==0` 立即派款；`result==2` 且 prize=0；`withdraw` 后 credit 清零且 points 增加（合约 ETH 余额保持 0）；credit 分配（validators / treasury / winner / host 退款）逐一核对（`points[]` 增量）；`totalFee > uint64`（`2^64 + …`，feeCreate/feeJoin 超过 uint64）可正常 propose/settle（P0 宽度回归） |
| `settle` 异常 | 2 签 → QuorumNotMet；重复签 → DuplicateSigner；非验证者签 → InvalidSignature；高位 s → SignatureMalleable；空/超长/畸形签名 → BadSignatureLength；错 sid → PayloadSessionMismatch；totalFee 不符 → BadFeeTotal；Σ+prize+fee > escrow → Overdraw；`Σrewards > rewardBudget`（即使 Σ+prize+fee ≤ escrow）→ `RewardsExceedBudget`；`prize>0 && winner>=2` → PrizeWithoutWinner；`prize>0 && result!=0`（draw / audit-freeze 带 prize）→ PrizeWithoutWinner；`result>2` → BadResult；`winner>2` → BadWinner；二次 settle → BadState；超 `deadline+settleGraceSnap` → Expired |
| 两阶段 | 提议后立即 finalize → PendingNotMature；窗口期满 + 空 sigs finalize 成功；已提议载荷被改 → PendingDigestMismatch；窗口内 challenge 成功；窗口后 challenge → ChallengeClosed；挑战者积分不足 → `InsufficientPoints`；evidenceHash 为 0 → BadEvidenceHash；非 Pending 状态 challenge → BadState；重复 challenge → BadState；`SettlementProposed` 事件 data 为 15 字（digest, pendingAt, 完整 13 字 Settlement 证书） |
| `resolveDispute` | arbiter 权限；非 Disputed 状态 revert；uphold=true → Cancelled + 拆分退款（host `rewardBudget+prize+feeCreate`、player1 `FEE_JOIN`）+ 退 bond（credit）；uphold=false → 派款 + bond 归 host；digest 不符 → PendingDigestMismatch |
| `expire` | 未到期 revert；`deadline+settleGraceSnap` 后成功：Active 会话 host 退 `escrow − feeJoin`、player1 退 `feeJoin`（两条 `SessionCancelled`），Opened 会话全额退 host（单条）；已 Settled 后 revert `BadState`；`SessionCancelled.refund` 为完整 `uint256`（escrow `2^128+1` 用例 `testCancelEventRefundIsUint256`） |
| `resolveFrozen` | result=1 → Frozen 不派款（`SessionFrozen` 14 字证书）；非 arbiter revert；守恒校验（`RewardsExceedBudget` / Overdraw / PrizeWithoutWinner / BadWinner）；arbiter 分配守恒且 treasury 收 `feeCreate+feeJoin`（`FrozenResolved` 7 字含 digest）；非 Frozen 状态 revert |
| 验证者 / 治理 | `setValidators` 权限；轮换后老会话仍认旧快照、新会话只认新表；0 地址/重复地址拒绝；治理 setter（treasury/arbiter/challengeConfig/settleGrace）权限与零地址检查；`mintPoints` 仅 owner、0 地址 → ZeroAddress、0 金额 → BadAmount、`totalMinted` 累加；**参数快照**：open 后改 `challengeWindow` / `settleGrace` / `challengeBond`，在途会话的 `settle`（Pending 成熟 / Expired）、`challenge`（bond 扣减与窗口）仍按 open 时快照执行 |
| digest | 随 `chainId`、`address(this)` 变化（17 字编码域分离；积分改造未改 digest） |
| `withdraw` | credit 清零；`RejectingReceiver` 作为 player1 仍能 `withdraw()`（无外部转账）：credit→points、接收合约与 `PummelSettlement` 的 ETH 余额均为 0 |
| 模糊测试 | 随机 `r0 / r1 ≤ pool` 组合下：不变式 `Σcredit == escrow` 恒成立、host 余款 = pool − r0 − r1；随机超付额 → Overdraw 且状态不变 |
| 状态机 invariant（2） | `SettlementInvariantHandler` 随机序列下 `invariant_PointsBackCreditsAndEscrow`：`totalMinted == Σ_actors(points + credit) + Σ(未终态 escrow + Disputed bond)`；`invariant_NoOrphanValue`：`address(contract).balance == 0`；runs=256 / calls=128000 / reverts=0 |
| E2E（本地，已完成） | `npm run e2e:chain:evm:local`（自动起 anvil + 部署默认 artifact + 4 个真实 Chrome 对局 `--evm`（open/join 积分扣减 / settle 积分 credit / withdraw credit→points / 浏览器签名面板）+ v4 非零质押多座位 M1–M4（正常真人胜 / bot 空座位退款 / draw `winner=255` / 冻结后 `resolveFrozen` 守恒），162 断言，§13.4）；`npm run e2e:evm:admin-dispute`（本地 anvil 上部署 CLI + 治理 + mint-points/points CLI + 三参数快照 + Pending/challenge/`resolveDispute`(true/false 含拆分退款)/`resolveFrozen`/`expire`/`withdraw` + S6 幂等部署续跑、角色漂移报告与积分守恒，184 断言，§13.5/§13.6）；`npm run e2e:evm:presigned`（独立随机验证者 `sign --validator-key-env` 子进程签名 + 纯 gas daemon 预收签名与超时活性 + 两步 owner CLI + 全阶段 reconcile + v4 Phase E/F 多座位与 bot 空座位退款，117 断言，§13.10/§13.11）；CI `evm-contract-and-e2e` 自动运行。 |
| E2E（真实测试网，已完成彩排） | Base Sepolia：2026-12-19 已完成真实部署 + owner 治理（4 validators / challengeWindow=3600 / challengeBond=1000000000000000 / settleGrace=600），`deployments/base-sepolia.json` 已落盘（contract `0x96ece69da4acede3cb17cb10e2d37350d59a2061`，部署 tx `0x312e5be9e10708b22c3d98211431bbc000973d68b8ec328834bb003abe240c1d`，runtime bytecode 与 artifact 逐字节一致，§13.8）；同日完成 Safe 2-of-3 治理彩排（测试 Safe `0xb47d9d80...bad4c` 拥有测试合约 `0x20e83b1e...198aa`）与两局真实测试网对局结算彩排（`mint-points/open/join/settle 提案/challenge/resolveDispute/withdraw`，含驳回与支持路径，积分守恒、合约 ETH 余额 0），证据见 `deployments/base-sepolia-rehearsal.json`；真实测试网未等待 3600s 走无争议 finalize（本地 anvil 已覆盖）。Base 主网：`npm run evm:preflight:base-mainnet` 只读预检已通过（§13.8，`ready:true`，未签名未广播）；真实广播被主网门禁阻塞于外部审计/独立评审/独立密钥管理/有资金主网私钥（`deployments/base-sepolia.json` sha256 `111c2b93d9a16a0d70e86c122ee71065072dcb8b9f1f969824018812a7db4bb4` 待绑定 attestation），本地 8453 门禁演练 28 项断言全过（§13.8）。 |

---

## 18. 附录

### 18.1 生命周期时序

```
owner (演示水龙头) ── mintPoints(host/player1/challenger) ─────────────────────▶│ points[] += amount
host(浏览器/relayer)        player1            validators ×4                 PummelSettlement
      │── open（扣 points[host]）────────────────────────────────────────────────▶│ state=Opened
      │                                           │                              │ 快照 valEpoch
      │                      │── join（扣 points[player1]）──────────────────────▶│ state=Active
      │  ── 链下：4 矿工锁步 duel（Ed25519/Blake3）──▶ 3-of-4 EndBlock ──         │
      │                                           │── secp256k1 sign(digest) ×3  │
      │                      │── settle(s, sigs) ───────────────────────────────▶│ 验签/守恒
      │◀─────────────────────────────────────────────────────────────────────────│ credit[]（积分记账）
      │                                           │── withdraw() ×n ────────────▶│ credit → points（无转账）
```

### 18.2 术语

- **valEpoch**：验证者集合代号（uint16），每次 `setValidators` 自增。
- **headerRoot**：0..lastEpoch 全部 BlockHeader 的 `headerHash` 的 Blake3 Merkle 根。
- **stateRoot**：最后一个 BlockHeader 的 `newStateRoot`（`node.tipStateRoot`）。
- **escrow**：`rewardBudget + prize + feeCreate + (joined ? feeJoin : 0)`，不落存储、现算。
- **points**：可用积分余额（`mapping(address => uint256)`）。`open/join/challenge` 从这里扣款；`withdraw()` 把 `credit` 记回这里；不可转让、不可提现为资产，只能由 owner `mintPoints` 增发。
- **credit**：待领取积分（`mapping(address => uint256)`）。settle/expire/resolveDispute/resolveFrozen 的派款与退款先记入这里，`withdraw()` 转到 `points`。
- **totalMinted**：`mintPoints` 累计增发总量；守恒锚点：`totalMinted == Σ(points + credit) + Σ(未终态 escrow + Disputed bond)`。
- **rewardScale**：链下积分 → 链上积分的可选倍率，默认 `1n`（1:1）；不再是 `1e12 → wei`。
- **pendingDigest**：Pending/Disputed 期间绑定的结算摘要（32B）。
- **pendingValidSigs**：Pending 时缓存的通过验签数（uint8）；窗口期满 finalize 或 `resolveDispute(uphold=false)` 时不再验签，直接写入 `SessionSettled.validSigs`。
