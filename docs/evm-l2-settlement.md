# EVM L2 最小结算契约设计（PummelSettlement v3）

> **红线（先读）**：未审计即不接真资产。本合约目前只托管**内部不可转让积分**（不持有 ETH、无 ERC-20、积分无经济价值且不可转让/提现为资产），且未第三方审计、未在真实测试网完成交易验证——不得充值、不得对外托管真资产、不得用演示密钥签名。「Base Sepolia 预检就绪」只表示只读预检脚本可跑通；只有在独立安全评审 + 外部审计完成、且 `deployments/base-sepolia.json` 落真实地址与 txHash 之后，才允许把措辞升级为「已部署」。红线全文见 [项目定位声明](positioning.md) §5。

> 状态：设计稿 v3 · **积分托管版**（2026-12-19 由原生 ETH 托管改造为链上内部积分托管；digest/VERSION/selector 全部不变）；合约、Foundry 测试（55 项 = 53 个 test 函数含 fuzz + 2 个状态机守恒 invariant 函数，CI 门禁实跑）、JS 编码、零依赖 relayer/CLI、`--evm` E2E、浏览器端 dev-only 签名面板、Base Sepolia 部署预检、本地 anvil 全链路 E2E（浏览器结算 + 管理/争议/仲裁/幂等部署）均已落地验证，见 §13；**仍未审计、未发真实交易**（真实部署需有资金的私钥，彩排手册见 §13.6 与 `deployments/README.md`）。
> 范围：只做「结算层」——把链下 4 矿工锁步链（Ed25519 / Blake3）产出的 EndBlock 变成 L2 上可验签、可**积分托管**、可派款的结算证书。
> 不做：Pummel 棋盘/小游戏状态机上链、ZK 证明、验证者质押罚没、ETH/ERC-20 真资产托管（见 §15 路线）。

**一句话**：一局 = `open`（从 host 可用积分扣 `rewardBudget + prize + feeCreate` 托管）+ `settle`（3-of-4 验签 → 一次积分派款到 `credit[]`）；`join` 和 `challenge` 按需（从各自 `points[]` 扣 `feeJoin` / `challengeBond`）；`withdraw()` 把 `credit[]` 转回 `points[]`（无任何外部转账）。四个业务入口，链上只认 4 个验证者的 secp256k1 地址对 `Settlement` 摘要的 ≥3 个 ECDSA 签名。积分只能由 owner 的演示水龙头 `mintPoints` 产生（`totalMinted` 守恒锚点）。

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
| `LedgerService.settleSession`（`decodeSettlementPayload`） | `settle` | EndBlock → `Settlement` 证书；补 `stateRoot / headerRoot / prize`；签名从 Ed25519 改为 secp256k1 |
| `LedgerService.cancelSession` / `expireSessions` | `expire` | 超时全额退 host |
| `arbitration_open / _propose / _finalize` | `challenge` / `resolveDispute` / `resolveFrozen` | P1 先用 arbiter 多签占位 |
| `LedgerService.markPlayerViolation` | 不上链 | 仅作链下审计/仲裁材料 |
| Ledger 账户余额 | 合约内部积分账本 `points[addr]` / `credit[addr]` + `withdraw()` | 仅内部积分记账：`open/join/challenge` 从 `points[]` 扣款，派款/退款记入 `credit[]`，`withdraw()` 把 `credit[]` 转回 `points[]`（无外部转账）；无真钱、无 ERC-20；积分不可转让、无经济价值，只能由 owner 演示水龙头 `mintPoints` 增发 |

> 注意：现有账本金额就是「积分」（`ROOM_FEE_CREATE = 10n`、`ROOM_FEE_JOIN = 5n`、`rewardBudget = rewardPerEpoch × 120`）。积分版合约直接沿用同一积分单位：`rewardScale` 默认 `1n`（1 积分 = 1 链上积分），不再有 `1e12 → wei` 的默认换算；`rewardScale` 参数仅作可选倍率保留（`buildEvmSettlement / buildOpenParams`），进入合约后只认绝对 uint128 数值。
>
> 现有安全声明（`room-ledger.js` 头部）：dev 密钥公开可推导，**只能演示，不得托管真钱**——沿用（本合约也不托管真钱，只托管无经济价值的演示积分）。链上用的是另一套独立 secp256k1 验证者地址（§6）。

---

## 2. 角色与资金

| 角色 | 链上身份 | 资金 |
| --- | --- | --- |
| 房主 / player0 | `open` 的 `msg.sender` | 从 `points[host]` 扣 `rewardBudget + prize + feeCreate`（不足 revert `InsufficientPoints`） |
| 玩家1 | `open` 登记 `player1` | `join` 时从 `points[player1]` 扣 `feeJoin`；`winner == 1` 时收 `prize` |
| 验证者 i（0..3） | `validators[valEpoch][i]`（secp256k1 地址） | 收 `rewards[i]`（积分） |
| treasury | 全局配置地址 | 收 `totalFee`（须等于 `feeCreate + feeJoin`，积分） |
| 挑战者 | 任意地址 | `challenge` 时从 `points[challenger]` 扣 `challengeBond` 积分 |
| owner | 全局配置地址 | 治理 setter + **演示水龙头** `mintPoints(to, amount)`：`points[to] += amount`，`totalMinted += amount`，emit `PointsMinted`（唯一增发入口；0 地址/0 金额 revert） |
| arbiter | 全局配置地址（多签） | 裁决 `resolveDispute` / `resolveFrozen` |

守恒不变量（每条派款路径与任意时刻都成立）：

```
escrow   = rewardBudget + prize + feeCreate + (joined ? feeJoin : 0)   // 仅未终态会话仍在托管
Σ rewards[i] + prize + totalFee ≤ escrow
所有派款先记 credit[]：validators[i] += rewards[i]；players[winner] += prize；
                       treasury += totalFee；host += escrow − Σrewards − prize − totalFee
totalMinted == Σ_所有地址(points + credit) + Σ_未终态会话(escrow) + Σ_Disputed(bond)
address(contract).balance == 0        // 合约不持有 ETH，且没有任何 payable 函数 / receive / fallback
```

所有派款先记 `credit[addr] += amount`，再由收款方调用 `withdraw()` 领取。与拉取式派款的区别：积分模式下 `withdraw()` **不发生任何外部调用/转账**，只是 `credit[msg.sender] = 0; points[msg.sender] += amount; emit Withdrawn(msg.sender, amount)`——不存在收款合约 revert 卡死或重入问题；`credit` 保留作「待领取」缓冲，`points` 是可继续用于 `open/join/challenge` 的可用余额。积分不可转让（无 transfer 函数）。

---

## 3. 状态机

```
None ─open→ Opened ─join→ Active ─settle(挑战期=0, result∈{0,2})→ Settled
                            │
                            ├ settle(挑战期=0, result=1)→ Frozen ─resolveFrozen→ Settled
                            ├ settle(挑战期>0, result∈{0,2})→ Pending ─(窗口满，再调同一 settle)→ Settled
                            │                          └ settle(挑战期>0, result=1)→ Frozen
                            │                          └ challenge → Disputed ─resolveDispute→ Settled / Cancelled
                            ├ 超时 expire → Cancelled（全额退 host）
                            └（feeJoin == 0 时 open 直接 Active）
```

| 转移 | 触发 | 守卫 | 结果 / 事件 |
| --- | --- | --- | --- |
| None → Opened | `open` | `points[msg.sender] ≥ rewardBudget + prize + feeCreate`（扣款；不足 `InsufficientPoints`）；`sid` 未占用；`player1 != host/0`；`deadline > now` | 记 `valEpoch` 快照；`SessionOpened` |
| None → Active | `open`（`feeJoin == 0`） | 同上 | 同上 |
| Opened → Active | `join` | `msg.sender == player1`；`points[msg.sender] ≥ feeJoin`（扣 `feeJoin`） | `SessionJoined` |
| Active → Pending | `settle`（`challengeWindow > 0`、`result != 1`） | 见 §7.3 | 记 `pendingDigest / pendingAt`；`SettlementProposed` |
| Active → Settled | `settle`（`challengeWindow == 0`） | 见 §7.3 | 积分派款入 `credit[]`；`SessionSettled` |
| Active → Frozen | `settle`（`result == 1`） | 见 §7.3 | 不派款；`SessionFrozen` |
| Pending → Settled | 再次 `settle`（同 digest） | `now ≥ pendingAt + challengeWindow` | 积分派款入 `credit[]`；`SessionSettled` |
| Pending → Disputed | `challenge` | 窗口内；`points[msg.sender] ≥ challengeBond`（扣 bond） | `SessionChallenged` |
| Disputed → Settled | `resolveDispute(sid, false, s)` | arbiter；`digest(s) == pendingDigest` | 执行派款；bond 归 host；`SessionSettled` |
| Disputed → Cancelled | `resolveDispute(sid, true, s)` | arbiter | 退 host 全额 escrow + 退挑战者 bond；`SessionCancelled` |
| Frozen → Settled | `resolveFrozen(sid, rewards, prize, winner)` | arbiter；守恒 | 派款；`FrozenResolved` |
| Active → Cancelled | `expire` | `now > deadline + settleGrace` | 全额退 host；`SessionCancelled` |

---

## 4. 链上数据结构

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract PummelSettlement {
    enum State { None, Opened, Active, Pending, Settled, Frozen, Disputed, Cancelled }

    /// 仅 calldata，不写 storage（Pending 只存其 digest 与有效签名数）
    struct Settlement {
        bytes16    sessionId;     // 与 descriptor.sessionIdHex 一致（16B）
        uint32     lastEpoch;     // EndBlock.last_epoch
        bytes32    lastBlockHash; // EndBlock.last_block_hash
        bytes32    stateRoot;     // 最后一个 BlockHeader.new_state_root（= node.tipStateRoot）
        bytes32    headerRoot;    // 区块头 Merkle 根（证据指针，合约不重算）
        uint128[4] rewards;       // 按验证者索引 0..3，单位：积分（points）
        uint128    prize;         // winner == 2 时必须为 0
        uint64     totalFee;      // 必须 == feeCreate + feeJoin
        uint8      winner;        // 0 | 1 | 2(无/平/冻结)
        uint8      result;        // 0 normal | 1 audit-freeze | 2 draw
    }

    struct Session {
        address   host;           // = player0，open 的 msg.sender
        address   player1;
        uint128   rewardBudget;
        uint128   prize;
        uint128   feeCreate;
        uint128   feeJoin;
        bytes32   rulesHash;
        bytes32   genesisHash;
        uint32    deadline;       // unix 秒
        uint16    valEpoch;       // open 时的验证者集合代号（快照）
        uint8     state;
        bool      joined;         // feeJoin==0 时 open 即 true
        uint32    pendingAt;
        bytes32   pendingDigest;
        uint8     pendingValidSigs; // Pending 时缓存的通过验签数（finalize 时写入 SessionSettled.validSigs）
        address   challenger;     // Disputed 时写入
        uint256   bond;           // Disputed 时写入（积分）
        bytes32   evidenceHash;   // Disputed 时写入
    }

    // 链上积分存储（ETH 托管版没有这些槽）
    mapping(address => uint256) public credit;   // 待领取积分：settle/expire/resolveDispute 记入，withdraw() 领走
    mapping(address => uint256) public points;   // 可用积分余额：open/join/challenge 从这里扣，withdraw() 记回这里
    uint256 public totalMinted;                  // 累计 mintPoints 总量（守恒不变量锚点）
}
```

说明：

- `escrow` 不落存储，由 `escrowOf(s)` 视图函数按 §2 公式现算，省一个 slot。
- 首次写入约 7–8 个 slot（≈ 150–180k gas）。
- 合约**不持有 ETH**：`open / join / settle / challenge / expire / withdraw / mintPoints / 治理 / 仲裁` 全部 non-payable，无 `receive()`/`fallback()`，直接向合约转 ETH 会 revert；部署者账户只需 ETH 付 gas。也没有 ERC-20 接口。
- `mintPoints(address to, uint256 amount)` 仅 owner 可调：`to == 0 → ZeroAddress`，`amount == 0 → BadAmount`；`points[to] += amount; totalMinted += amount; emit PointsMinted(to, amount)`。没有销毁函数，总供给只增不减，由 `totalMinted` 记账。
- `Settlement` 的结构体在 calldata 里是静态 tuple（13 个字），没有动态偏移；`settle` 的 `sigs` 是 `bytes[]` 动态数组。
- `validators` 表：`mapping(uint16 => address[4]) public validators; uint16 public valEpoch = 1;`（0 保留为非法）。
- 顺序约定：`validators[valEpoch][i]` ↔ `descriptor.miners` 按 `id` 升序排列的第 i 个矿工；注册验证者时按同一顺序写。`rewards[i]` 就付给该地址。
- 实现细节：`sessions` 映射为 `private`，读状态用 `getSession(sid)`（18 字段 struct 的自动 getter 在 legacy codegen 下会触发 stack too deep）；`valEpoch` 初值 0（未注册验证者），首次 `setValidators` 后为 1。

---

## 5. 结算摘要（digest）规范

### 5.1 公式

```
digest = keccak256(abi.encode(
    keccak256("PummelSettlement"),   // DOMAIN（bytes32）
    uint256(3),                      // VERSION
    block.chainid,                   // uint256
    address(this),                   // 20B 左补 0 → 32B
    s                                // Settlement 静态 tuple → 13 字
))
```

共 **17 个 32 字节字 = 544 字节**。Solidity 侧一行即可，链下零依赖 JS 必须逐字节对齐。

### 5.2 逐字表

| # | 字 | 编码 |
| --- | --- | --- |
| 0 | `DOMAIN = keccak256(utf8("PummelSettlement"))` | 32B 常量 |
| 1 | `VERSION = 3` | uint256 大端，左补 0 |
| 2 | `chainId` | uint256 大端 |
| 3 | 合约地址 | 20B 大端，左补 12 个 0 |
| 4 | `sessionId` | **bytes16：16B 原样 + 右侧 16 个 0**（ABI bytesN 右补规则） |
| 5 | `lastEpoch` | uint32 大端，左补 0 |
| 6 | `lastBlockHash` | 32B |
| 7 | `stateRoot` | 32B |
| 8 | `headerRoot` | 32B |
| 9–12 | `rewards[0..3]` | uint128 大端，各 1 字 |
| 13 | `prize` | uint128 |
| 14 | `totalFee` | uint64 |
| 15 | `winner` | uint8 |
| 16 | `result` | uint8 |

### 5.3 链下编码（零依赖 JS 草案）

```js
// src/chain/evm-settlement.js（新增）
const W  = (n) => bigEndian32(n);        // uint → 32B 大端左补 0
const B  = (u8) => rightPad32(u8);       // bytesN → 右补 0 到 32B

const words = [
  DOMAIN_HASH,                            // keccak256("PummelSettlement") 的 32B
  W(3n), W(BigInt(chainId)), W(BigInt(contract)),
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
// 全部 non-payable（积分托管，不发送任何 ETH）
function open(
    bytes16 sid, bytes32 rulesHash, bytes32 genesisHash, address player1,
    uint32 deadline, uint128 rewardBudget, uint128 prize,
    uint128 feeCreate, uint128 feeJoin
) external;

function join(bytes16 sid) external;

function settle(bytes16 sid, Settlement calldata s, bytes[] calldata sigs) external;

function challenge(bytes16 sid, bytes32 evidenceHash) external;
```

ABI 串（cast / viem 用）：

```
open(bytes16,bytes32,bytes32,address,uint32,uint128,uint128,uint128,uint128)
join(bytes16)
settle(bytes16,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint64,uint8,uint8),bytes[])
challenge(bytes16,bytes32)
```

> 积分改造只改了上述函数的 mutability（`payable → non-payable`）与函数体扣款方式：**函数 selector、参数编码、`Settlement` tuple、digest 公式、`VERSION = 3` 全部不变**（EVM selector 基于签名串，不含 mutability）。

### 7.2 `open` / `join`

`open`：

- `host = msg.sender`；`require(player1 != address(0) && player1 != host)`。
- `require(points[host] >= uint256(rewardBudget) + prize + feeCreate)`，否则 `InsufficientPoints`；随后 `points[host] -= ...`，这部分积分进入本会话 escrow。
- `require(deadline > block.timestamp)`；`require(sessions[sid].state == State.None)`。
- `sessions[sid] = Session{host, player1, ..., valEpoch: valEpoch, state: feeJoin == 0 ? Active : Opened, joined: feeJoin == 0}`。
- `emit SessionOpened(sid, host, player1, rulesHash, genesisHash, rewardBudget, prize, feeCreate, feeJoin, deadline, valEpoch)`。

`join`：

- `require(s.state == Opened && msg.sender == s.player1)`（否则 `BadState` / `BadPlayer`）。
- `require(points[player1] >= s.feeJoin)`，否则 `InsufficientPoints`；随后 `points[player1] -= s.feeJoin`。
- `s.state = Active; s.joined = true; emit SessionJoined(sid, msg.sender, s.feeJoin)`。

### 7.3 `settle`

任何人可调（relayer 或持证据的玩家）。按顺序检查（与 `contracts/PummelSettlement.sol` 的 `settle` 一致）：

1. `s.state == Active || s.state == Pending`，否则 `BadState(state)`。
2. `s.sessionId == sid`，否则 `PayloadSessionMismatch`；`digest = settlementDigest(s)`。
3. **Active 分支**：
   - `require(block.timestamp <= uint256(sess.deadline) + settleGrace)`，否则 `Expired`。
   - 载荷检查（`_checkSettlement`）：`result > 2` → `BadResult`；`winner > 2` → `BadWinner`；`prize > 0 && winner >= 2` → `PrizeWithoutWinner`；`totalFee != feeCreate + feeJoin` → `BadFeeTotal`；`Σrewards + prize + totalFee > escrow` → `Overdraw`。
   - 签名验证（§6.2，`_verifySigners`）：`1 ≤ sigs.length ≤ 4`，每条 65B、low-s、`v ∈ {27,28}`、`ecrecover != 0`、在 `validators[sess.valEpoch]` 内、去重，`validSigs ≥ 3` 否则 `QuorumNotMet`。
   - `result == 1` → 直接 `Frozen`（不派款，存 `pendingDigest` 备查 `resolveFrozen`），`emit SessionFrozen`。
   - `challengeWindow == 0` → `_execute(...)`：状态 `Settled`，按 §9 派款，`emit SessionSettled`。
   - `challengeWindow > 0` → `state = Pending; pendingAt = now; pendingDigest = digest; pendingValidSigs = validSigs`；`emit SettlementProposed`。
4. **Pending 分支**（不再验签）：`digest == sess.pendingDigest` 否则 `PendingDigestMismatch`；`block.timestamp >= uint256(sess.pendingAt) + challengeWindow` 否则 `PendingNotMature`；`_execute(...)` 用缓存的 `pendingValidSigs` 派款（`sigs` 可传空数组）。

`_execute` 的余额检查在 Active 分支的 `_checkSettlement` 已做（`resolveFrozen` 走 `_payout` 时再检查一次）；用 CEI：先改状态、记 `credit[]`（纯存储记账，无外部调用，`withdraw()` 也只是 `credit → points` 记账）。

### 7.4 `challenge`

按顺序检查：`state == Pending`（否则 `BadState`）；`block.timestamp < uint256(sess.pendingAt) + challengeWindow`（否则 `ChallengeClosed`）；`evidenceHash != 0`（否则 `BadEvidenceHash`）；`points[msg.sender] >= challengeBond`（否则 `InsufficientPoints`），并从 `points[msg.sender]` 扣除 `challengeBond`。

- `s.state = Disputed; s.challenger = msg.sender; s.bond = challengeBond; s.evidenceHash = evidenceHash`。
- `emit SessionChallenged(sid, msg.sender, evidenceHash, challengeBond)`。
- 分歧由 `resolveDispute` 处理（§10）。同一会话只能被挑战一次（进入 Disputed 即离开 Pending）。

---

## 8. 辅助 / 治理入口（不属于四个业务入口）

| 函数 | 权限 | 行为 |
| --- | --- | --- |
| `mintPoints(address to, uint256 amount)` | owner | **演示水龙头**（唯一增发入口）：`to == 0 → ZeroAddress`；`amount == 0 → BadAmount`；`points[to] += amount; totalMinted += amount; emit PointsMinted(to, amount)`。无上限，但积分不可转让/不可提现为任何资产，仅用于演示与测试 |
| `expire(bytes16 sid)` | 任何人 | `state ∈ {Opened, Active}`（未加入的 `Opened` 会话也可超时退款）且 `block.timestamp > deadline + settleGrace` → `Cancelled`，全额 `escrow` 记入 `credit[host]`（积分）；`emit SessionCancelled` |
| `withdraw()` | 任何人（自己） | `credit[msg.sender]` 清零后加到 `points[msg.sender]`（credit → points，**无外部转账/无 ETH/无代币**）；无 credit revert `NoCredit`；`emit Withdrawn(msg.sender, amount)` |
| `setValidators(address[4])` | owner | `valEpoch++`；写新表；禁 0 地址/重复地址；`emit ValidatorsChanged` |
| `setTreasury(address)` | owner | 禁 0 地址；`emit TreasuryChanged` |
| `setArbiter(address)` | owner | 禁 0 地址；`emit ArbiterChanged` |
| `setChallengeConfig(uint32 window, uint256 bond)` | owner | 改挑战期/保证金（bond 单位为积分）；`emit ChallengeConfigChanged` |
| `setSettleGrace(uint32 grace)` | owner | 改结算宽限期；`emit SettleGraceChanged` |
| `resolveDispute(bytes16 sid, bool uphold, Settlement calldata s)` | arbiter | 见 §10 |
| `resolveFrozen(bytes16 sid, uint128[4] calldata rewards, uint128 prize, uint8 winner)` | arbiter | `state == Frozen`；守恒校验；按 §9 派款（不付 `totalFee`？见下）；`emit FrozenResolved` |

- `resolveFrozen` 的派款：`validators[i] ← rewards[i]`、`players[winner] ← prize`（`prize>0` 要求 `winner<2`）、`treasury ← totalFee`（若该会话 `totalFee` 仍应支付；若不支付则 `treasury ← 0`）、`host ← escrow − Σ − prize − totalFee`。为保持与 §2 不变量一致，约定 `resolveFrozen` 仍收 `totalFee` 给 treasury，也可由 arbiter 传 `rewards` 全 0 达成"全额退 host"。
- owner / arbiter 生产环境必须为多签；v1 不做时间锁，列为已知中心化点。

---

## 9. 派款规则与算例

`_execute` / `resolveFrozen` 写入 credit：

```
validators[valEpoch][i] += rewards[i]                     // i = 0..3，0 跳过
players[winner]         += prize                          // 仅 winner < 2 且 prize > 0
treasury                += totalFee
host                    += escrow − Σ rewards − prize − totalFee
```

算例（单位：积分，`rewardScale = 1` 时与链下账本积分 1:1）：

- `open`：rewardBudget=30000、prize=20000、feeCreate=10、feeJoin=5 → 存 50010；`join` 存 5 → escrow=50015。
- `settle`：rewards=[10000,10000,5000,0]（Σ=25000）、prize=20000 给 winner=1、totalFee=15 → treasury；host 退 50015−25000−20000−15 = 5000。
- `result == 2`（draw）：通常由签名内容把 `prize` 置 0（合约不强制，只校验守恒）→ 余款全部退 host。
- `result == 1`（audit-freeze）：进 Frozen，不派款，等 arbiter `resolveFrozen`。

---

## 10. 挑战期与争议处理（P1 占位）

- 部署参数 `challengeWindow`：PoC 设 0（一阶段，`settle` 当场派款，即"一局一次结算"）；真钱场景建议 ≥ 1 小时。
- 两阶段流程：
  1. `settle` 首次调用 → `Pending`，只存 `pendingDigest / pendingAt / pendingValidSigs`，不派款；事件 `SettlementProposed` 公开完整 `Settlement` 内容与验证者签名。
  2. 窗口内任何人可 `challenge(sid, evidenceHash)` 并从自己的 `points[]` 押 `challengeBond` 积分 → `Disputed`。
  3. 窗口未挑战：任何人再次 `settle(sid, s, sigs)`（`digest == pendingDigest` 即可，`sigs` 可传空数组，不再重复验签）→ 派款。
- `resolveDispute(sid, uphold, s)`（arbiter）：
  - `uphold == true`（挑战成立）：要求 `s === pendingDigest` 对应的结算作废 → `Cancelled`；`escrow` 全额记 `credit[host]`，`bond` 退挑战者；`emit DisputeResolved(sid, true)`。v1 对作恶验证者**不罚没**（P2 再做 slash）。
  - `uphold == false`（挑战驳回）：`require(digest(s) == pendingDigest)` → 执行派款；`bond` 归 host；`emit DisputeResolved(sid, false)` + `SessionSettled`。
- 挑战证据（replay JSON、headers、`diffShards` 定位）不上链，只把 `evidenceHash` 与裁决结果上链。
- **已知局限**：v1 争议裁决依赖 arbiter 多签，是"信任中心"，不是 trustless。P2 可把裁决换成：提交 `replay` 证据 → 用现有 `replay.js` 的确定性重放 + `diffShards` 分片二分定位 → 链上（或 zk）判定；P3 再上 zkVM validity proof（§15）。
- 为什么 `Settlement` 不存 storage：`Pending` 只存 32B digest；`resolveDispute`/二次 `settle` 时由调用者重新带 `s`，用 digest 相等做绑定（keccak 抗碰撞）。

---

## 11. 事件与错误码

### 事件

```solidity
event SessionOpened(bytes16 indexed sid, address indexed host, address indexed player1,
    bytes32 rulesHash, bytes32 genesisHash, uint128 rewardBudget, uint128 prize,
    uint128 feeCreate, uint128 feeJoin, uint32 deadline, uint16 valEpoch);
event SessionJoined(bytes16 indexed sid, address indexed player1, uint128 feeJoin);
event SettlementProposed(bytes16 indexed sid, bytes32 digest, uint32 pendingAt);
event SessionSettled(bytes16 indexed sid, bytes32 digest, uint8 result, uint8 winner,
    uint32 lastEpoch, bytes32 lastBlockHash, bytes32 stateRoot, bytes32 headerRoot,
    uint128 prize, uint128[4] rewards, uint64 totalFee, uint8 validSigs);
event SessionFrozen(bytes16 indexed sid, bytes32 digest);
event SessionChallenged(bytes16 indexed sid, address indexed challenger, bytes32 evidenceHash, uint256 bond);
event DisputeResolved(bytes16 indexed sid, bool upheld);
event FrozenResolved(bytes16 indexed sid, uint128[4] rewards, uint128 prize, uint8 winner);
event SessionCancelled(bytes16 indexed sid, address indexed to, uint128 refund);
event Withdrawn(address indexed to, uint256 amount);
event PointsMinted(address indexed to, uint256 amount);
event ValidatorsChanged(uint16 indexed valEpoch, address[4] validators);
event TreasuryChanged(address treasury);
event ArbiterChanged(address arbiter);
event ChallengeConfigChanged(uint32 window, uint256 bond);
event SettleGraceChanged(uint32 grace);
```

索引器只靠事件即可还原全部结算历史（`stateRoot / headerRoot / lastBlockHash / rewards` 均只在事件里，不落存储）。

### 自定义错误

```solidity
error NotOwner();
error NotArbiter();
error BadState(uint8 state);
error ZeroAddress();
error BadAmount();              // mintPoints 金额为 0
error InsufficientPoints();     // open / join / challenge 时 points[] 余额不足
error BadDeadline();
error BadSessionId();           // open 时 sid == 0
error BadPlayer();              // open 时 player1 为 0 或等于 host；join 时非 player1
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
error BadWinner();              // winner > 2
error PrizeWithoutWinner();
error BadFeeTotal();
error Overdraw();               // Σrewards + prize + totalFee > escrow
error PendingNotMature();
error ChallengeClosed();
error BadEvidenceHash();        // challenge 时 evidenceHash == 0
error NotExpired();
error Expired();                // settle 时 block.timestamp > deadline + settleGrace
error NoCredit();
```

> 积分改造删除了 `BadValue` / `BadBond` / `TransferFailed`（不再比较 `msg.value`，也不再做外部转账），新增 `BadAmount` / `InsufficientPoints`。

---

## 12. Gas 与成本估算

按 EVM 常量粗估（±30%）；部署与争议/仲裁路径已有本地 anvil 实测，见下方「实测」与 §13.5：

| 操作 | 主要开销 | 估算 gas |
| --- | --- | --- |
| 部署 | 代码（initcode 12,147 B，200 gas/B ≈ 2.43M）+ 3 个构造存储槽 | 实测 2,703,259（§13.5） |
| `open`（新会话） | 7–8 个冷 SSTORE + 1 个 `points` 扣减 + calldata + event | ~150–200k |
| `join` | 1–2 个 SSTORE + `points` 扣减 + event | ~30–50k |
| `settle`（`challengeWindow == 0`，一次派款） | 3–4×ecrecover（3k/次）+ 状态写 + 5–6 个 `credit` 冷写 + event | 实测 225,701（4 签，§13.4） |
| `settle` 两阶段：提议 → 期满 finalize（空 sigs） | 提议只写 pending 字段；finalize 不验签直接派款 | 实测 115,883 + 198,936（§13.5） |
| `challenge` | `points` 扣减 + 3–4 个 SSTORE + event | ~45–60k |
| `resolveDispute(uphold=true)` / `(false)` | 取消退款 2 个 credit 写 / 执行派款 | 实测 72,855 / 99,323（§13.5） |
| `settle(result=1)` → Frozen / `resolveFrozen` | 只冻结 / arbiter 派款 | 实测 91,343 / 102,361（§13.5） |
| `expire` | 1 个 SSTORE + `credit` 写 + event | 实测 43,398（§13.5） |
| `withdraw` | `credit` 清零 + `points` 写入（无外部 call） | 实测 28,296（§13.5） |
| 治理 `setValidators` / `setChallengeConfig` | 4+1 个 SSTORE / 2 个 SSTORE | 实测 126,905 / 52,478（§13.5） |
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

已落地：`src/chain/evm-settlement.js`（额外导出 `keccak256Hex`、`settlementDigestPreimage`、`settlementDigestHex`、`addressToBytes`、`SETTLE_SIGNATURE`、`SETTLEMENT_TUPLE_TYPE`；`buildEvmSettlement` 会校验 `totalFee == feeCreate + feeJoin`、`Σrewards ≤ rewardBudget`，draw / audit-freeze 强制 `winner = 2, prize = 0`；另接受 `rewardScale`（默认 `1n`）：奖励金额、`prize` 与默认 `rewardBudget` 同乘该系数——积分模式下默认 1:1，仅作可选倍率（不再有 `1e12 → wei` 的默认），显式 `rewardBudget` 不缩放）。测试：`tests/chain-evm-settlement.test.mjs`（14 例，含 golden digest 与 136B rate 边界 keccak 向量；golden 已与 viem `keccak256(abi.encode(...))` 及 ganache 上合约 `settlementDigest()` 视图逐字节对齐）。

字段来源：

| Settlement 字段 | 来源 |
| --- | --- |
| `sessionId` | `descriptor.sessionIdHex`（16B） |
| `lastEpoch` / `lastBlockHash` | `settlement.lastEpoch`；`decodeEndBlock(endBlockHex).lastBlockHash` |
| `stateRoot` | `node.tipStateRoot`（最后一个 BlockHeader 的 `newStateRoot`） |
| `headerRoot` | `computeHeaderRoot(settlement.headersHex)` |
| `rewards[4]` | `settlement.rewards`（按 `minerId` ↔ `descriptor.miners` id 升序槽位映射，缺省 0；单位由调用方换算） |
| `prize` | 会话配置（v1 PoC 固定 0） |
| `totalFee` | `decodeEndBlock(...).totalFee`（= `feeCreate + feeJoin`，与 `room-ledger.js` 的 `ROOM_FEE_CREATE/ROOM_FEE_JOIN` 对齐） |
| `winner` / `result` | `settlement.winner ?? 2`；`decodeEndBlock(...).result` |

### 13.2 其他改动（状态）

- `contracts/PummelSettlement.sol` + `test/foundry/PummelSettlement.t.sol`（自包含、不依赖 forge-std）；`foundry.toml` 指定 solc 0.8.24 / optimizer 200 / cancun。Foundry 用例共 55 项（53 个 test 函数含 fuzz + 2 个状态机 invariant 函数；`forge test --match-path "test/foundry/*" -vv` 由 CI `evm-contract-and-e2e` job 每次 push 实跑）；`forge build`：runtime 11,819 B / initcode 12,147 B，与 `contracts/PummelSettlement.artifact.json` 一致。**积分托管版**（2026-12-19）：合约改为内部积分账本（无 ETH、无 ERC-20、无 payable 入口），Foundry 测试同步重写（`vm.deal` → owner `mintPoints`；`MsgValue` 用例改为 `InsufficientPoints`；`withdraw` 断言 credit→points 且 ETH 余额不变；invariant 断言 `totalMinted == Σ(points+credit) + escrow/bond` 且 `address(contract).balance == 0`），仍为 53 test + 2 invariant = 55 项全过。
- **已完成**：`src/chain/evm-settlement.js`（§13.1）、`src/chain/secp256k1.js`、`src/chain/evm-tx.js`、`src/chain/evm-relayer.js`、`scripts/evm-relayer.mjs`（§13.3）。
- **已完成**：`descriptor.miners[i].settleAddress`（`room-chain.js`）——每个矿工席一把 dev-only 确定性 secp256k1 结算钥（域标签 `pummel-chain.room.v1:<roomId>:settle:<id>:<peerId>`，与 Ed25519 矿工/玩家钥分离；`roomChainSettleKey(roomId, minerId, peerId)` 导出原始派生，`settleAddressForMiner(id)` / `settleKeyForMiner(id)` 返回地址 / `{ privateKey(32B), privateKeyHex, address }`）。`descriptorToJson()` 直接带出 4 个 `settleAddress`（私钥永不进 JSON），`set-validators --descriptor d.json` 可一键注册。**dev-only：同房间任何人都能重算私钥，生产验证者地址/私钥由外部配置。**
- **已完成**：`src/shared/browser-chain-files.js` 白名单共 32 个模块：`secp256k1.js` / `evm-settlement.js` / `evm-tx.js` / `evm-descriptor.js` / `evm-browser-settlement.js`，以及拆分模块 `consensus-config.js` / `consensus-sync.js` / `consensus-gossip.js` / `consensus-finality.js` / `duel-payload.js` / `room-chain-config.js` / `room-chain-messaging.js`（全部无 `node:` 导入；`/chain/` 路由与 `build-site` 同步带出）。**`evm-relayer.js` 已移出白名单**（含 JSON-RPC 客户端，不下发浏览器）；descriptor 序列化/归一化抽到纯数据模块 `evm-descriptor.js`，`evm-relayer.js` 在 Node 侧 re-export 保持兼容。生产签名应在独立 relayer 或外部钱包。
- **已完成**：浏览器端结算签名面板（§13.4，**dev-only + 显式门禁**）——`src/chain/evm-browser-settlement.js`（纯 JS：`buildBrowserSettlementBundle / signBrowserSettlement / settlementExportJson`，从 `evm-descriptor.js` 导入）、`public/js/ui/chain.js` 的 `chainSettlementEl(app)` + `ensureChainSettlementEl(app)`（挂在 `<body>` 固定右下角，`#evm-settlement`，默认 chainId 84532 / rewardScale `1`（积分 1:1））；**仅当页面 `?evmSign=1`（或 `window.__P2P_EVM_SIGN__=true`）时才创建/显示**，标题标明「⛓ EVM 结算签名（dev-only）」并提示签名钥由公开房间信息推导、切勿用于真实资金；`renderChainStatus` 在 lobby/party 两种屏幕下驱动挂载，默认关闭时完全不暴露面板。
- **已完成**：`scripts/e2e-chain-duel.mjs --evm`（§13.4，EVM 阶段抽到 `scripts/lib/e2e-evm-stage.mjs`），`npm run e2e:chain:evm`；本地零依赖 anvil 版 `npm run e2e:chain:evm:local`（`scripts/e2e-chain-evm-local.mjs` + `scripts/lib/local-evm.mjs`）；管理/争议 176 断言 `npm run e2e:evm:admin-dispute`（`scripts/e2e-evm-admin-dispute.mjs`，含 S0b `mint-points`/`points` CLI 与 S6 部署幂等续跑+积分守恒）；CI `evm-contract-and-e2e` job 自动跑 Foundry + 两个本地 E2E。
- **已完成**：部署 + 争议/仲裁路径（§13.5）——`contracts/PummelSettlement.artifact.json`（solc 0.8.24 产物）、`scripts/evm-deploy.mjs`（`npm run evm:deploy`）、`evm-tx.js` / `evm-relayer.js` / `scripts/evm-relayer.mjs` 增 `resolveDispute / resolveFrozen / setTreasury / setArbiter / owner,arbiter,treasury,challengeWindow,challengeBond,settleGrace` 视图、`info` 命令与合约创建交易（`to = null`、`computeCreateAddress`、`encodeSettlementDeployData`、`extractArtifactBytecode`、`deploySettlement`）。
- `src/chain/duel-match.js` 的 `buildSettlementPayload` 现有字段已够用，无需改动（`stateRoot` 由 `node.tipStateRoot` 传入 `buildEvmSettlement`）。
- `room-ledger.js` / `ledger.js` 保留为链下账本与镜像；合约为其 1:1 积分托管镜像（`activateRoomLedgerSession` ↔ `open`+`join`，`settleRoomLedgerSession` ↔ `settle`），同单位、不涉及真钱。
- 目标链建议 Base（OP Stack）/ Arbitrum One，PoC 用 Base Sepolia 或 Arbitrum Sepolia；域分离已用 `chainId + address(this)`，换链不改代码。

### 13.3 已落地：JS 侧 relayer（零依赖）

| 文件 | 作用 |
| --- | --- |
| `src/chain/secp256k1.js` | 纯 JS sha256 / HMAC-SHA256（RFC 4231/180-4 对齐）、secp256k1 曲线运算（Jacobian 坐标标量乘，单次 modInv）、RFC 6979 确定性 ECDSA（low-s、65B `r‖s‖v`，v∈{27,28}）、地址推导（压缩/非压缩公钥）、`recoverAddress` / `verifyDigest` / `isCanonicalSignature` |
| `src/chain/evm-tx.js` | 函数 selector、四业务入口 + 管理/仲裁/只读视图 + 积分扩展（`mintPoints(address,uint256)` / `points(address)` / `totalMinted()`）的 calldata 编码（`settle` 的静态 tuple 内联在 head，`bytes[] sigs` 走动态尾；`resolveDispute` 同样内联 tuple；含 `setTreasury / setArbiter` 与 `owner / treasury / arbiter / challengeWindow / challengeBond / settleGrace` 视图；与 viem `encodeFunctionData` 逐字节一致）、RLP、EIP-1559 交易签名 `signEip1559Tx`（`to = null/undefined` → 合约创建交易）、`encodeSettlementDeployData`（bytecode ++ owner/arbiter/treasury）、`computeCreateAddress`（CREATE 地址） |
| `src/chain/evm-relayer.js` | `JsonRpcClient`（基于 fetch，带超时 / 错误映射）；`EvmRelayer`：`openSession / joinSession / settleSession / settleFromPayload / challengeSession / expireSession / resolveDisputeSession / resolveFrozenSession / withdraw / setValidators / setTreasury / setArbiter / setChallengeConfig / setSettleGrace / mintPoints`（全部发送 `value: 0n`，积分模式下没有任何命令携带 ETH）与只读 `getEscrow / getCredit / getPoints / getTotalMinted / getValEpoch / getValidator / getOwner / getTreasury / getArbiter / getChallengeWindow / getChallengeBond / getSettleGrace`；`withKey()` 换发送方；**不传 `contract` 的实例**可 `deploySettlement({ artifact, owner, arbiter, treasury }, txOpts)`（创建交易，返回 `contract` / `predictedContract`）；`extractArtifactBytecode()` 兼容本仓库 artifact、Foundry（`bytecode.object`）与 solc standard-json（`evm.bytecode.object`）；`descriptorToJson / descriptorFromJson` 纯数据往返；`buildOpenParams / openValue`（`openValue` 语义 = open 所需**积分** `rewardBudget + prize + feeCreate`，默认 `rewardScale = 1n`）；`signSettlement`（按验证者钥对 digest 签名，拒绝重复钥） |
| `scripts/evm-relayer.mjs` | CLI：`address / digest / sign / mint-points / points / open / join / settle / challenge / expire / resolve-dispute / resolve-frozen / withdraw / set-validators / set-treasury / set-arbiter / set-challenge-config / set-settle-grace / info`；每条命令输出一个 JSON；`--dry-run` 只估气 + 本地签名不广播；`mint-points --to 0x.. --amount N`（owner 演示水龙头）；`points [--to 0x..]` 读 `points/credit/totalMinted`；`join` 不再接收 `--fee-join`，`challenge` 不再接收 `--bond`（bond 按链上 `challengeBond()` 从调用者积分扣）；`set-validators --descriptor d.json` 直接注册 `miners[].settleAddress`；`--network base-sepolia` 预设 RPC `https://sepolia.base.org` + chainId 84532（可替代 `--rpc/--chain-id`） |
| `scripts/evm-deploy.mjs` + `contracts/PummelSettlement.artifact.json` | `npm run evm:deploy`：从 artifact 构造创建交易部署合约（`--owner` 必填，`--arbiter/--treasury` 默认同 owner），部署后可顺带执行 `--validators a,b,c,d \| --descriptor d.json`、`--challenge-window N --challenge-bond points`、`--settle-grace N`（要求 `--key == owner`）；输出 `{ contract, predictedContract, deployer, chainId, owner, arbiter, treasury, validators, txs{deploy,setValidators,setChallengeConfig,setSettleGrace} }`。**部署 gas 仍需真实 ETH**（仅用于支付 L2 gas，与合约内积分托管无关）。**新增只读预检**：`--network base-sepolia` / `--preflight --from 0x..`（§13.5），输出余额/预测地址/gas/L1 数据费/就绪状态，不签名不广播。`--record deployments/base-sepolia.json` 写入幂等部署记录（`--force-redeploy` 强制新部署），重跑自动校验 runtime bytecode 并只补治理差异；`deployments/README.md` 定义字段与 Base Sepolia 彩排清单；`npm run evm:preflight:base-sepolia` 为只读占位预检；详见 §13.6。artifact 为 solc `0.8.24+commit.e11b9ed9` 产物（无 Emscripten 后缀）：`bytecode` 12,147 B / `deployedBytecode` 11,819 B / `abi` 80 项 / `sourceSha256 = 48b91f2488e514a6beae818a3a43b9647d2d6c06f0a1d174871528a7b5133f8c`，与本地 anvil 部署后的 `eth_getCode` 逐字节一致 |
| `src/chain/evm-browser-settlement.js` | 浏览器端结算助手（纯 JS）：`buildBrowserSettlementBundle` 把 `descriptorToJson + settlementPayload + stateRoot` 组成 `{ chainId, contract, descriptorJson, settlement, digest, stateRoot }`；`signBrowserSettlement` 用本地矿工 dev-only 结算钥签 digest；`settlementExportJson` 导出 bigint-safe JSON（供 relayer 收签）；`tests/chain-evm-browser-settlement.test.mjs` 5 例覆盖与 Node 侧 `buildEvmSettlement / settlementDigest / signDigestHex+verifyDigest` 一致性、JSON 往返、白名单与 UI 静态布线 |
| `tests/chain-secp256k1.test.mjs` | 9 例：sha256 / hmac 与 node:crypto 对照、5 个已知地址、签名 golden、canonical（low-s / v）校验、recover 与 high-s 孪生对照、畸形签名拒绝 |
| `tests/chain-evm-tx.test.mjs` | 15 例：selectors（含新增 `mintPoints / points / totalMinted`）、open/join/settle/challenge/expire/withdraw/管理入口/仲裁入口/视图 calldata 逐字、RLP 向量、EIP-1559 golden raw tx（与 viem 逐字节一致）、字段敏感性、`resolveDispute`（uphold true/false）、`resolveFrozen`、`setTreasury/setArbiter`、新视图 selector、CREATE 地址 golden（viem `getContractAddress`）、`encodeSettlementDeployData`、`to = null` 创建交易 golden（viem `signTransaction` 逐字节一致） |
| `tests/chain-evm-relayer.test.mjs` | 18 例：JsonRpcClient 正常/错误路径、真实 `buildRoomChainSession` 描述符 JSON 往返（含 4 个 `settleAddress`、私钥不入 JSON）、`room-chain` 结算钥对 `settleAddress` 槽位签名恢复、`buildOpenParams`、`signSettlement` golden、mock RPC 下 open/join/settle/challenge/expire/withdraw/admin（积分模式下全部断言 `value == 0n`）与 `mintPoints / getPoints / getTotalMinted`、dryRun、revert/timeout、费率回退、view 解码、`settleFromPayload`（本地签名路径 + 链下收签路径 + 缺签/超发拒绝）、仲裁/治理新入口 calldata、治理视图、`extractArtifactBytecode`（repo artifact：initcode 12,147 B / abi 80 项 / 无 payable 函数与 receive/fallback / Foundry / solc）、`deploySettlement`（无 `to` 创建交易、dryRun、`predictedContract`） |
| `src/chain/room-chain.js`（增量） | `miners[i].settleAddress`、`settleAddressForMiner(id)`、`settleKeyForMiner(id)`、导出 `roomChainSettleKey()`；派生结果按 `(roomId, minerId, peerId)` 缓存；`RoomChainSession.stats().miners[]` 同步带出 `settleAddress` |
| `src/shared/browser-chain-files.js`（增量） | 白名单共 32 个模块：`secp256k1.js` / `evm-settlement.js` / `evm-tx.js` / `evm-descriptor.js` / `evm-browser-settlement.js`（**不含 `evm-relayer.js`**）及 consensus/duel/room-chain 拆分模块 |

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
node scripts/evm-relayer.mjs open   --rpc URL --contract 0x.. --key 0x<host> --descriptor descriptor.json --player1 0x.. --ttl 3600
node scripts/evm-relayer.mjs join   --rpc URL --contract 0x.. --key 0x<player1> --sid <32hex>
node scripts/evm-relayer.mjs settle --rpc URL --contract 0x.. --key 0x<relayer> --descriptor descriptor.json \
  --settlement payload.json --state-root 0x.. \
  --validator-key 0x<k0> --validator-key 0x<k1> --validator-key 0x<k2>
```

- `descriptor.json` = `descriptorToJson(buildRoomChainSession(...))` 的纯数据子集（`sessionIdHex / rulesHash / genesisHashHex / rewardPerEpoch / escrowRef / players / miners`）；`payload.json` = `buildSettlementPayload()` 的输出。
- **积分前置**：`open` 要求 `points[host] ≥ rewardBudget + prize + feeCreate`，`join` 要求 `points[player1] ≥ feeJoin`，`challenge` 要求 `points[challenger] ≥ challengeBond`；新部署的合约所有地址 `points == 0`，需先用 owner `mint-points` 发积分（各命令不携带任何 ETH value）。
- `--reward-scale` 在 `open` 与 `settle` 保持一致（奖励单位 × scale = 链上积分；默认 `1`，即 1 积分 = 1 链上积分；不再使用 `1e12 → wei` 默认）；`feeCreate / feeJoin` 默认 10 / 5（与 `ROOM_FEE_CREATE / ROOM_FEE_JOIN` 同单位/同积分）；`--state-root` 取 `node.tipStateRoot`（hex）。
- `settle` 可只给 `--sigs a,b,c`（链下收齐的签名）或只给 `--validator-key`（relayer 本地签），两者可叠加。

历史验证记录（v3 ETH 托管版，2026-12-19 积分改造前；digest / 签名 / calldata 编码层未变，金额语义以积分版为准；本机无 forge，临时目录 `%TEMP%\pummel-evm-verify` 装 viem / ganache 做对照，未进入仓库依赖）：

- viem 对照：全部函数 calldata 与 `encodeFunctionData` 一致（含 `resolveDispute / resolveFrozen / setTreasury / setArbiter` 与 6 个新视图）；`signDigest` / `signSettlement` 与 viem `account.sign({ hash })` 逐字节一致；`signEip1559Tx` raw tx 与 viem `signTransaction` 逐字节一致（含 `to = null` 创建交易）；`encodeSettlementDeployData` 与 viem `encodeDeployData` 一致；`computeCreateAddress` 与 viem `getContractAddress` 5 个 nonce golden 一致（RFC 6979 确定性同值）。
- ganache HTTP（chainId 31337）端到端（旧 ETH 托管版）：真实四节点 headless 对局 → `descriptorToJson` 往返 → `setValidators` → `open{value}` → `join{value}` → `settleFromPayload` → 断言 4 个验证者槽位 credit、treasury=15、host 退款、player1=0、credit 守恒；二次 settle 被拒、2 签 quorum 被拒、跨合约地址签名被拒；host `withdraw()` 后余额 = credit − gas；同一流程再用 CLI 复跑通过。51 项断言全过。
- 仓库：`npm test` 399 例全过（48 个测试文件、30 个链测试文件 249 例）；`node scripts/lint.mjs` 通过；`npm run docs:check` 通过。
- 浏览器包：`build-site` 产物带出 32 个浏览器安全模块（原 20 + consensus/duel/room-chain 拆分 7（`consensus-config`/`consensus-sync`/`consensus-gossip`/`consensus-finality`/`duel-payload`/`room-chain-config`/`room-chain-messaging`）+ secp256k1 / evm-settlement / evm-tx / evm-descriptor / evm-browser-settlement，**不含 `evm-relayer.js`**），构建后的 `room-chain.js` 在 Node ESM 下可独立加载并派生 `settleAddress`。
- Foundry：`forge test --match-path "test/foundry/*"` 55 项（53 个 test 函数含 fuzz + 2 个状态机守恒 invariant 函数）；`forge build --sizes` 与 artifact 字节数一致。`forge`/`anvil` 为本地工具（CI 通过 `foundry-toolchain` 安装），未进仓库 npm 依赖。

### 13.4 已落地：`scripts/e2e-chain-duel.mjs --evm`（`npm run e2e:chain:evm`）

在原有「4 个真实 headless 浏览器自动对局 → 页面 payload → Node ledger」流程上叠加 EVM 结算阶段：

| 阶段 | 动作 |
| --- | --- |
| 赛前（步骤 3 之后、对局进行中） | Node 重建房间 descriptor 并校验 `sessionId/genesisHash`；`--evm-owner-key` 给出时 `setValidators(miners[].settleAddress)` 并断言 `valEpoch+1`、`ValidatorsChanged` 事件，同时用 owner **演示水龙头** `mintPoints(host, openValue+1000000)` / `mintPoints(player1, feeJoin+1000000)`（无 owner key 时要求账户已有积分）；读 `validators[valEpoch]`、`treasury()`、`challengeWindow()`（必须为 0，否则直接报错）；断言 host/player1 可用积分充足；host `open(sid, rulesHash, genesisHash, player1, deadline, rewardBudget=rewardPerEpoch×120×scale, prize=0, feeCreate=10, feeJoin=5)`（`value = 0`，积分从 `points[host]` 扣），断言 `SessionOpened`、`escrowOf = budget + feeCreate`、host `points` 扣减 == open 成本；player1 `join(sid)`（`value = 0`，从 `points[player1]` 扣 `feeJoin`），断言 `SessionJoined`、`escrowOf += feeJoin`、player1 `points` 扣减 == `feeJoin` |
| 赛后（步骤 6 ledger 之后） | 取玩家页 `settlementPayload()` + `node.stateRoot`（64 hex）→ `buildEvmSettlement`（默认 `rewardScale = 1`，即 1 积分 = 1 链上积分）→ 匹配链上验证者的签名钥（默认 = `descriptor.settleKeyForMiner(0..3)`，`--evm-validator-keys` 可覆盖）≥3 把 → `settleFromPayload`；断言 digest 与本地 `settlementDigest(chainId, contract)` 一致、4 份 canonical 65B 签名、receipt `status=1`、`SessionSettled` 事件；逐槽位断言 `credit[validators[ve][i]]` 增量 == `rewards[i]`、treasury 增量 == `totalFee`、host 增量 == `escrow − Σrewards − prize − fee`、player1 增量 == `prize`，且四者之和 == escrow；重复 `settle` 同一 sid 在 `eth_estimateGas` 被拒；host `withdraw()` 发出 `Withdrawn`、`credit[host] == 0`、host `points` 增量 == 原 credit（credit → points，合约不转出任何 ETH） |
| 浏览器签名面板（`settle`/`withdraw` 之后） | `checkBrowserSigningPanel`：找一个有 `#evm-settlement`、非 hidden 且 `localMinerId` 合法的页面，填入 chainId/合约地址 → 点 `#evm-generate`，断言面板生成的 digest == Node relayer 的 `evmResult.digest`；点 `#evm-sign`，断言 65B canonical 签名可用 Node `verifyDigest` 对 `settleAddressForMiner(id)` 验签；解析 `#evm-out` JSON，断言 digest / contract / 已收集签名齐全 |

配置（命令行或环境变量二选一）：`--evm`（`E2E_CHAIN_EVM=1`）、`--evm-rpc`（`E2E_EVM_RPC`）、`--evm-contract`（`E2E_EVM_CONTRACT`）、`--evm-host-key`（`E2E_EVM_HOST_KEY`）、`--evm-player1-key`（`E2E_EVM_PLAYER1_KEY`）；可选 `--evm-owner-key`、`--evm-relayer-key`（默认同 host）、`--evm-validator-keys k0,k1,...`、`--evm-reward-scale`（默认 `1`，积分 1:1）、`--evm-ttl-secs`（默认 3600）、`--evm-timeout-ms`（默认 90000）。`--evm` 模式自动给页面 URL 追加 `&evmSign=1` 以显示 dev-only 签名面板；缺参数或私钥格式错在启动浏览器前即失败。本地零依赖版 `npm run e2e:chain:evm:local` 自动起 anvil、给 4 个确定性测试 key 充值 ETH（仅用于付 gas）并传 `--evm-owner-key`（stage 会在赛前用 owner 水龙头 mint 积分），无需手工配置 RPC/私钥。

验证记录：

- **积分版（2026-12-19，本地 anvil）**：`node scripts/e2e-chain-evm-local.mjs` 通过（106 项断言）：部署默认 artifact → 4 浏览器真实对局 → owner `mintPoints` → host `open`（`SessionOpened`，escrow=12010 points，host `points` 扣减 12010）→ player1 `join`（escrow=12015 points，player1 扣减 feeJoin 5）→ `settle`（4/4 验证者签名，gasUsed ≈ 225.7k）→ 逐槽位 `credit` 与守恒断言 → 重复 settle 被拒 → host `withdraw()`（`Withdrawn`、credit 归零、`points` +credit）→ 浏览器 dev-only 签名面板 digest 与 Node relayer 一致、65B 签名可验签；4 页面无 JS 错误。
- 历史记录（ETH 托管版，积分改造前）：`%TEMP%\pummel-evm-verify\run_e2e_evm.mjs`（ganache HTTP chainId 31337 + viem 部署 `PummelSettlement`，4 个 Chrome 实例）曾以 ETH 托管跑通 101 项断言（rewards 300/200/200/200 × `1e12`、`open` budget `1.2e16` wei、`withdraw()` 余额 = credit − gas）；金额语义已被积分版取代，仅作 E2E 框架历史参考。截图/失败诊断时页面处于 `lobby` 屏幕，因此签名面板挂在 `document.body`（`ensureChainSettlementEl`），由 lobby/party 共用的 `renderChainStatus` 驱动，并受 `?evmSign=1` 显式门禁控制。

### 13.5 已落地：部署 + 争议/仲裁路径（`scripts/evm-deploy.mjs` / `resolveDispute` / `resolveFrozen`）

`contracts/PummelSettlement.artifact.json`（积分托管版，2026-12-19 重建）：solc `0.8.24+commit.e11b9ed9`（legacy，optimizer 200，cancun；无 `.Emscripten.clang` 后缀）产物，含 `abi`（80 项）、`bytecode`（12,147 B）、`deployedBytecode`（11,819 B）、`compiler/settings/sourceSha256`（`48b91f2488e514a6beae818a3a43b9647d2d6c06f0a1d174871528a7b5133f8c`）。`bytecode` 与 §13.2/§13.4 已验证的运行时字节码同一份；本地 anvil 部署后 `eth_getCode` 与 `deployedBytecode` 逐字节一致。合约没有 payable 函数、没有 `receive/fallback`、没有 ERC-20 接口：只维护内部积分账本 `points[] / credit[] / totalMinted`。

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
- **部署预检**（只读、不签名不广播）：`node scripts/evm-deploy.mjs --network base-sepolia --preflight --from 0x.. --owner 0x..`（也接受 `--key`）；依次做 schema/参数校验、`eth_chainId` 比对、`eth_getTransactionCount(pending)`、构造创建 calldata（12,243 B = initcode 12,147 B + 96 B 构造参数）、`computeCreateAddress` 预测合约地址、`eth_getBalance`、`eth_getBlockByNumber`（baseFee/gasLimit）、`eth_maxPriorityFeePerGas`、maxFee=`baseFee*2+tip`、`eth_estimateGas`、gasLimit=`estimate*1.25+5000`、OP-Stack `GasPriceOracle(0x4200…000F).getL1Fee(calldata)`、余额是否覆盖 `gasLimit*maxFee + l1Fee`、`governanceKeyOwner`（带治理参数时）；输出单个 JSON `{ mode:'preflight', ready, issues[], network, rpc, chainId, from, balanceWei, nonce, predictedContract, owner/arbiter/treasury, dataBytes, gasEstimate, gasLimit, blockGasLimit, baseFeePerGas, maxPriorityFeePerGas, maxFeePerGas, l2FeeWei, l1FeeWei, totalFeeWei, checks[] }`；`ready=false` 时进程退出码 2。`--preflight` 与 `--dry-run` 互斥。
- **Base Sepolia 公共 RPC 实测预检（积分托管版，2026-12-19，只读未签名未广播）**：`npm run evm:preflight:base-sepolia`（`--from 0x…dEaD --owner 0x1111…1111`）返回 `ready:true`、exit 0：`dataBytes = 12,243 B`（initcode 12,147 B + 96 B 构造参数）、`artifactCompiler = solc 0.8.24+commit.e11b9ed9`、`chainId = 84532`、`nonce = 0`、`predictedContract = 0x9b137463d4e7986d7f535f9b79e28b4ef1938e9b`、`eth_estimateGas = 2,725,881`、`gasLimit = 3,412,351`（+25% 再 +5,000 缓冲；block gasLimit 120,000,000）、`baseFeePerGas = 5,000,000 wei`、`maxPriorityFeePerGas = 1,000,000 wei`、`maxFeePerGas = 11,000,000 wei`、`l2Fee = 37,535,861,000,000 wei`、`l1Fee = 11,664 wei`、`totalFee = 37,535,861,011,664 wei`（约 0.0000375 ETH，仅部署交易 gas 费用，与合约内积分托管无关）。该观察地址（`0x…dEaD`）余额 4,395.47 ETH 充足；仅 `--from` 只读模式不校验治理权限（`governance: null`），真实部署仍需 `--key == owner` 的有资金私钥，实际链上费用以回执为准。历史记录（ETH 托管版，旧字节码）：estimateGas 2,679,006、gasLimit 3,353,757、非 owner 地址 `0x6370…370c` 预检 `ready:false`。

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
# 审计冻结派款（arbiter）：result=1 会话；默认 prize=0, winner=2
node scripts/evm-relayer.mjs resolve-frozen --rpc URL --contract 0x.. --key 0x<arbiter> --sid <32hex> \
  --rewards 80,60,40,20 [--prize points] [--winner 0|1|2]
```

- `resolve-dispute` / `resolve-frozen` 的 `--prize`、`--reward-budget` 均为**积分**单位（默认 `rewardScale = 1`）。

- `resolve-dispute` 的 tuple 必须复现 `pendingDigest`：descriptor / payload / `--state-root` / `--reward-budget` / `--reward-scale` / `--prize` / `--fee-create` / `--fee-join` 要与当初 `settle` 完全一致（合约在 `uphold=false` 分支校验 `digest(s) == pendingDigest`；`uphold=true` 分支不读取该 tuple，仅退款）。
- JS 侧对应 `EvmRelayer.resolveDisputeSession({ sid, uphold, settlement })` / `resolveFrozenSession({ sid, rewards, prize, winner })` / `setTreasury / setArbiter` / `deploySettlement({ artifact, owner, arbiter, treasury }, txOpts)` 与 `getOwner / getTreasury / getArbiter / getChallengeWindow / getChallengeBond / getSettleGrace`。

**挑战期（`challengeWindow > 0`）与仲裁状态流**（`State`: None0 / Opened1 / Active2 / Pending3 / Settled4 / Frozen5 / Disputed6 / Cancelled7）：

| 路径 | 合约动作 | 事件 |
| --- | --- | --- |
| 提议 | `settle(sid, s, sigs)` 验签 + 守恒通过 → `Pending`（缓存 `pendingValidSigs`） | `SettlementProposed(sid, digest, pendingAt)` |
| 期满 finalize | 任何人再调 `settle(sid, s, [])`（digest 必须等于 `pendingDigest`）→ 派款 | `SessionSettled` |
| 窗口内挑战 | 任何人 `challenge(sid, evidenceHash)`（从调用者 `points[]` 扣 `challengeBond` 积分）→ `Disputed` | `SessionChallenged` |
| 挑战成立 | arbiter `resolveDispute(sid, true, s)` → `Cancelled`：escrow 全额记 `credit[host]`，bond 记 `credit[challenger]` | `DisputeResolved(true)` + `SessionCancelled` |
| 挑战驳回 | arbiter `resolveDispute(sid, false, s)` → 派款 + bond 归 host（记入 `credit[host]`） | `DisputeResolved(false)` + `SessionSettled` |
| 审计冻结 | `settle` 的 `result == 1`（不受窗口影响）→ `Frozen`，不派款 | `SessionFrozen` |
| 冻结裁决 | arbiter `resolveFrozen(sid, rewards, prize, winner)` → 派款 | `FrozenResolved` |
| 超时退款 | 任意人 `expire(sid)`（Opened/Active 且 `block.timestamp > deadline + settleGrace`）→ `Cancelled`，escrow 记 `credit[host]` | `SessionCancelled` |

验证记录（积分版，本地 anvil，`node scripts/e2e-evm-admin-dispute.mjs`，真实 CLI 子进程 + `EvmRelayer` 模块混跑，`evm_increaseTime` 推进区块时间）：

- **S0 部署/治理 CLI**：`evm-deploy.mjs` 默认 artifact（cwd 在仓库外）部署 + `--validators` / `--challenge-window 10 --challenge-bond 1000000000000000`（points）/ `--settle-grace 2` 三笔治理 tx 全部成功；`contract == predictedContract`，链上 runtime code == `artifact.deployedBytecode`；`info` 断言 owner/arbiter/treasury/参数/valEpoch=1/4 个验证者；`set-arbiter`、`set-treasury` CLI 生效（`ArbiterChanged` / `TreasuryChanged` 事件）；非 owner 调 `set-arbiter` 在估气阶段 revert。
- **S0b 积分水龙头**：owner 用 CLI `mint-points` 给 host mint 1,000,000 积分（事件 `PointsMinted`，`points[host] == 1,000,000`）；owner 再用 `EvmRelayer.mintPoints` 给 player1（1,000,000）与 challenger（`4×BOND + 1,000,000`）发积分并断言各自 `points[]` 与 `totalMinted == 三者之和`；CLI `points --to host` 输出 `address/points/credit/totalMinted` 逐项匹配；非 owner 调 `mint-points` 退出非零（估气 revert `NotOwner`）。
- **S1 两阶段**：`settle` → Pending（`pendingDigest`、`pendingValidSigs=3`、credits 不动）→ 立即 `settle(空 sigs)` 被拒 → `evm_increaseTime` 满窗 → 空 sigs finalize 成功 → 逐槽位核对 rewards/treasury/host/player1 守恒（积分，escrow 315）；已 Settled 再 settle 被拒。
- **S2 挑战驳回（CLI `resolve-dispute --uphold false`）**：真实 EndBlock payload → `buildEvmSettlement` → Pending → `challenge`（从 challenger `points` 扣 `BOND`，Disputed，`challenger` / `bond` / `evidenceHash` 落库）→ 非 arbiter、篡改 tuple 的 `resolveDispute` 均估气 revert → CLI 用同一 descriptor/payload 复现 digest 并执行 → `DisputeResolved` + `SessionSettled`：validators `60×4`、treasury `15`、host `60 + bond`（bond 归 host）、challenger `+0`，总增量 `315 + bond`。
- **S3 挑战成立 + 提现（credit → points）**：Pending → `challenge` → arbiter `resolveDispute(uphold=true)` → Cancelled：host credit `+315`、challenger credit `+bond`、validators/treasury `+0`；host 与 challenger 调 `withdraw()` 后 `credit` 归零、`points` 增量分别 == 原 credit（315+ 与 `bond`），**ETH 余额不增加**（仅因 gas 下降），合约 ETH 余额恒为 0；二次 `withdraw` revert `NoCredit`。
- **S4 审计冻结（CLI `resolve-frozen`）**：`settle(result=1, winner=2)` → Frozen（不派款、无 `SessionSettled`）；非 arbiter / 超发（Overdraw）/ `prize>0 && winner=2`（PrizeWithoutWinner）/ 非 Frozen 状态均估气 revert；CLI 裁决 `[80,60,40,20]` → `FrozenResolved`：validators 得 `[80,60,40,20]`、treasury `15`、host 退款 `100`，守恒 315。
- **S5 超时退款**：`open`（`feeJoin=5` 未 join → Opened，escrow 310，从 host `points` 扣）→ 立即 `expire` 被拒（NotExpired）→ 推进 `deadline + settleGrace` 后任何人 `expire` → `SessionCancelled`，host credit `+310`；再次 `expire` 被拒。
- **S6 幂等部署续跑 + 积分守恒**：重跑 `evm-deploy.mjs --record` 零交易重发、记录角色偏差被拒；最终断言 `totalMinted == Σ_tracked(points + credit)`（所有会话已结算/取消）且 `address(contract).balance == 0`。
- **176 项断言全过**。gas 实测（ETH 计价，gwei 价下可忽略，供成本核算）：

| 交易 | gasUsed |
| --- | --- |
| 部署（12,147 B initcode + 构造参数） | 2,703,259 |
| `setValidators` / `setChallengeConfig` | 126,905 / 52,478 |
| `settle` 提议（Pending） | 115,883 |
| 期满 finalize（空 sigs，含派款） | 198,936 |
| `resolveDispute(false)` / `resolveDispute(true)` | 99,323 / 72,855 |
| `settle(result=1)` → Frozen / `resolveFrozen` | 91,343 / 102,361 |
| `expire` / `withdraw`（credit → points，无外部调用） | 43,398 / 28,296 |

- 仓库回归：`npm test` 399 例全过；`node scripts/lint.mjs` OK；Foundry `test/foundry/PummelSettlement.t.sol` 55 项（53 个 test 函数 + 2 个状态机 invariant 函数，§17）；`npm run e2e:evm:admin-dispute` 在本地 anvil 上覆盖部署 CLI、mint-points/points CLI、治理、Pending/challenge/`resolveDispute`(true/false)/`resolveFrozen`/`expire`/`withdraw` 与 S6 幂等部署续跑（176 断言，零交易重发、记录偏差拒绝、积分守恒）。

---

### 13.6 运维化、安全加固与重构（2026-12-19）

- **本地零依赖 EVM E2E 与 CI**：`scripts/lib/local-evm.mjs` 自动定位/拉起随机端口 `anvil`（`ANVIL_PATH`、PATH、`%TEMP%\foundry-bin`、`%LOCALAPPDATA%\foundry\bin`、`~/.foundry/bin`）；`npm run e2e:chain:evm:local` 部署默认 artifact 并跑 4 浏览器 `--evm`；`npm run e2e:evm:admin-dispute` 含 S6 部署幂等/记录校验。CI 增加 `evm-contract-and-e2e` job（Node 22 + Foundry v1.11.0 + `forge test` + 两个本地 E2E），`npm run docs:check` 校验文档口径。
- **浏览器暴露面**：`evm-descriptor.js` 纯数据模块替代 `evm-relayer.js` 进入 `browser-chain-files.js`（共 32 个）；签名面板需 `?evmSign=1`。拆分 `consensus.js`（同步 mixin → `consensus-sync.js`，常量/纯函数 → `consensus-config.js`，玩家交易 gossip → `consensus-gossip.js`，EndBlock 结算/finality/心跳 → `consensus-finality.js`）、`room-chain.js`（常量/密钥 → `room-chain-config.js`，消息处理 mixin → `room-chain-messaging.js`）、`duel-match.js`（结算载荷编解码与跨端输入摘要 → `duel-payload.js`，原导出在 `duel-match.js` re-export）、Node-only `ledger.js`（基础类型/视图 → `ledger-common.js`，FrozenAudit 仲裁 mixin → `ledger-arbitration.js`）、`raft.js`（Raft 类型/日志快照校验/`MemoryRaftStorage` → `raft-storage.js`，原导出在 `raft.js` re-export）、`scripts/e2e-chain-duel.mjs`（EVM 阶段 → `scripts/lib/e2e-evm-stage.mjs`），旧导出/行为保持不变。
- **合约测试（积分托管版）**：Foundry 55 项（53 个 test 函数含 fuzz + 2 个状态机 invariant 函数）。所有测试改为 owner `mintPoints` 发积分（不再 `vm.deal` / `{value:...}`）：`testOpenRevertsOnInsufficientPoints`（带 ETH 的低层调用 revert，因 non-payable）、`testJoinRevertsOnInsufficientPoints`、`testChallengeRevertsOnInsufficientPoints`、`testWithdrawFailureKeepsCredit`（`RejectingReceiver` 作为 player1：`withdraw()` 成功、credit→0、`points` 增加、合约与收款方 ETH 余额均为 0）、`testHappyPathSettleAndWithdraw` / `testExpireRefundsHostActive` 断言 `points[]` 增量、`testGovernanceSetters` 追加 `mintPoints` 权限/零地址/零金额。`SettlementInvariantHandler` 构造时给 HOST/PLAYER1/CHALLENGER 各 mint 1000e18 积分，随机执行 open/join/expire/settle(立即/延迟 finalize)/challenge/resolveDispute/resolveFrozen/withdraw，逐序列断言 `totalMinted == Σ_actors(points + credit) + Σ(未终态 escrow + Disputed bond)`（`invariant_PointsBackCreditsAndEscrow`）且 `address(contract).balance == 0`（`invariant_NoOrphanValue`），运行期 0 revert。
- **备份加密与密钥轮换**：`src/chain/backup-crypto.js`（Node-only，`node:crypto` AES-256-GCM + scrypt N=32768/r=8/p=1、每文件随机 16B salt 与 12B IV、header 作为 AAD；解密上限校验 KDF 参数防 DoS）；`chain-ledger-backup.mjs` 新增 `--encrypt`、`encrypt`、`decrypt`、`rekey`（旧/新口令经 `--old/--new-passphrase-file|env` 或 `P2P_BACKUP_PASSPHRASE(_OLD/_NEW)`，不接受 argv 明文口令）；`verify`/`restore` 透明解密，旧明文 v1 备份保持兼容；WAL 与 Raft 快照清单均可包裹。
- **部署记录约定**：`deployments/README.md` + `deployments/base-sepolia.example.json`；真实记录路径 `deployments/<network>.json`，由 `evm-deploy.mjs --record` 原子写入，含 chainId/地址/角色/治理参数/txHash，永不含私钥。重跑校验 chainId、角色一致、链上 bytecode 与 artifact 一致后跳过部署，治理项逐项对账只补差异。
- **Base Sepolia 彩排状态**：公共 RPC 只读预检通过（见 §13.5、`npm run evm:preflight:base-sepolia`）；本地 anvil 全链路（incl. 争议/仲裁/幂等记录）通过；**真实测试网部署仍受“无有资金私钥”阻塞，未广播任何真实交易**。

---

## 14. 安全清单

| 风险 | 处置 |
| --- | --- |
| 跨链 / 跨合约重放 | digest 含 `chainId` + `address(this)`；`sid` 全局唯一 |
| 重复结算 | `Pending/Settled/Frozen/Disputed` 状态守卫；`settle` 第二次仅允许 `Pending → Settled` |
| 签名延展 | 强制 low-s，v ∈ {27,28}；`ecrecover==0` 拒绝 |
| 重复签名者凑数 | `seen` 位图按验证者索引去重 |
| 验签 gas 灌水 | `sigs.length ≤ 4` |
| 验证者中途换人 | 会话 `open` 时快照 `valEpoch` |
| 超付 / 负值 | uint 类型 + `Σ ≤ escrow` 守恒检查（uint256 中间计算防溢出） |
| 积分不足 / 非法参数 | `open / join / challenge` 先检查 `points[msg.sender]` 再扣减（不足 `InsufficientPoints`）；`mintPoints` 禁 0 地址（`ZeroAddress`）与 0 金额（`BadAmount`） |
| 积分真实性 / 无限增发 | 积分不是真资产：无 payable / receive / fallback，合约不持有 ETH，无 ERC-20 接口，无 transfer/approve/销毁函数，不可转让、不可兑现；唯一增发入口 `mintPoints` 仅 owner 可调且计入 `totalMinted`，由 invariant `totalMinted == Σ(points+credit) + locked` 覆盖；owner 是信任中心（v1 单地址，生产应多签/时间锁） |
| 派款卡死 / 重入 | 积分模式无外部调用：`_execute/resolveFrozen/expire/resolveDispute` 只写 `credit[]`，`withdraw()` 只做 `credit → points` 记账（CEI：先清零 credit 再记账），不存在收款合约 revert 卡死或重入面 |
| 超时资金卡死 | `expire`（Opened/Active，超 `deadline + settleGrace`）；`Frozen/Disputed` 由 arbiter 兜底 |
| 抢先 `open` 占 sid | `sid` 来自链下 descriptor 随机/确定性派生；PoC 靠 relayer 同一次交易顺序；生产可让 `open` 校验 `sid == keccak(host, salt)` 或合约自增 |
| MEV | `settle` 结果由签名内容完全决定，抢跑只会替别人付 gas，无利润空间；`open/join` 积分金额由参数固定 |
| 时间戳依赖 | `deadline / challengeWindow / settleGrace` 用 `block.timestamp`；L2 sequencer 漂移秒级，宽限期足够 |
| 管理员权力 | owner 可换验证者（只影响新会话）、改 treasury/参数；arbiter 可裁决争议；生产用多签，v1 无时间锁（已知中心化点） |
| 合约不可升级 | v1 不设代理，逻辑不可改；升级走新合约 + 新 `chainId` 会话 |
| 未审计 | 主网前必须审计；本文件与代码均为草案 |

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

已落地：`test/foundry/PummelSettlement.t.sol`（55 用例 = 53 单元/fuzz + 2 状态机 invariant，不依赖 forge-std，内置最小 `Vm` cheatcode 接口与断言；`foundry.toml` 指定 `solc 0.8.24`、`src=contracts`、`test=test/foundry`、`code_size_limit=100000` 以容纳单个大测试合约）。运行：`forge test --match-path "test/foundry/*" -vvv`。**`forge v1.11.0` 实跑记录**：积分托管版 55 项全过（53 个 test 函数含 fuzz + 2 个 invariant 套件；`SettlementInvariantHandler` 随机动作序列全部运行期 0 revert，`invariant_PointsBackCreditsAndEscrow` 与 `invariant_NoOrphanValue` 通过）；`forge build` 产物 runtime 11,819 B / initcode 12,147 B，与 `contracts/PummelSettlement.artifact.json` 一致。CI `evm-contract-and-e2e` 的 `forge test` 门禁实跑。

| 类别 | 用例 |
| --- | --- |
| `open` | 积分不足 revert `InsufficientPoints`（低层带 ETH 调用因 non-payable revert）；sid 为 0 revert；sid 复用 revert；player1 为 0/host revert；deadline 过期 revert；无验证者 revert；`feeJoin==0` 直接 Active；`getSession` 字段核对 |
| `join` | 非 player1 revert；积分不足 revert `InsufficientPoints`；非 Opened 状态 revert；成功后 escrow 修正 |
| `settle` 正常 | 3 签通过；4 签通过；`challengeWindow==0` 立即派款；`result==2` 且 prize=0；`withdraw` 后 credit 清零且 points 增加（合约 ETH 余额保持 0）；credit 分配（validators / treasury / winner / host 退款）逐一核对（`points[]` 增量） |
| `settle` 异常 | 2 签 → QuorumNotMet；重复签 → DuplicateSigner；非验证者签 → InvalidSignature；高位 s → SignatureMalleable；空/超长/畸形签名 → BadSignatureLength；错 sid → PayloadSessionMismatch；totalFee 不符 → BadFeeTotal；Σ+prize+fee > escrow → Overdraw；`prize>0 && winner>=2` → PrizeWithoutWinner；`result>2` → BadResult；`winner>2` → BadWinner；二次 settle → BadState；超 `deadline+settleGrace` → Expired |
| 两阶段 | 提议后立即 finalize → PendingNotMature；窗口期满 + 空 sigs finalize 成功；已提议载荷被改 → PendingDigestMismatch；窗口内 challenge 成功；窗口后 challenge → ChallengeClosed；挑战者积分不足 → `InsufficientPoints`；evidenceHash 为 0 → BadEvidenceHash；非 Pending 状态 challenge → BadState；重复 challenge → BadState |
| `resolveDispute` | arbiter 权限；非 Disputed 状态 revert；uphold=true → Cancelled + host 全额 + 退 bond（credit）；uphold=false → 派款 + bond 归 host；digest 不符 → PendingDigestMismatch |
| `expire` | 未到期 revert；`deadline+grace` 后成功且全额退 host（Active 与 Opened 两种）；已 Settled 后 revert `BadState` |
| `resolveFrozen` | result=1 → Frozen 不派款；非 arbiter revert；守恒校验（Overdraw / PrizeWithoutWinner / BadWinner）；arbiter 分配守恒且 treasury 收 fee；非 Frozen 状态 revert |
| 验证者 / 治理 | `setValidators` 权限；轮换后老会话仍认旧快照、新会话只认新表；0 地址/重复地址拒绝；治理 setter（treasury/arbiter/challengeConfig/settleGrace）权限与零地址检查；`mintPoints` 仅 owner、0 地址 → ZeroAddress、0 金额 → BadAmount、`totalMinted` 累加 |
| digest | 随 `chainId`、`address(this)` 变化（17 字编码域分离；积分改造未改 digest） |
| `withdraw` | credit 清零；`RejectingReceiver` 作为 player1 仍能 `withdraw()`（无外部转账）：credit→points、接收合约与 `PummelSettlement` 的 ETH 余额均为 0 |
| 模糊测试 | 随机 `r0 / r1 ≤ pool` 组合下：不变式 `Σcredit == escrow` 恒成立、host 余款 = pool − r0 − r1；随机超付额 → Overdraw 且状态不变 |
| 状态机 invariant（2） | `SettlementInvariantHandler` 随机序列下 `invariant_PointsBackCreditsAndEscrow`：`totalMinted == Σ_actors(points + credit) + Σ(未终态 escrow + Disputed bond)`；`invariant_NoOrphanValue`：`address(contract).balance == 0`；runs=256 / calls=128000 / reverts=0 |
| E2E（本地，已完成） | `npm run e2e:chain:evm:local`（自动起 anvil + 部署默认 artifact + 4 个真实 Chrome 对局 `--evm`，含 owner mintPoints / open/join 积分扣减 / settle 积分 credit / withdraw credit→points，106 断言，§13.4）；`npm run e2e:evm:admin-dispute`（本地 anvil 上部署 CLI + 治理 + mint-points/points CLI + Pending/challenge/`resolveDispute`(true/false)/`resolveFrozen`/`expire`/`withdraw` + S6 幂等部署续跑与积分守恒，176 断言，§13.5/§13.6）；CI `evm-contract-and-e2e` 自动运行。 |
| E2E（真实测试网，待做） | Base Sepolia：`evm-deploy.mjs --network base-sepolia --preflight` 已对公共 RPC 实跑预检通过（§13.5，只读；`npm run evm:preflight:base-sepolia` 可快速冒烟）；真实部署/结算需用户提供有资金私钥后按 `deployments/README.md` 彩排手册执行。 |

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