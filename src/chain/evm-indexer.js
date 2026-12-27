// Event indexer + on-chain reconciliation for PummelSettlement (docs/evm-l2-settlement.md §13.4).
//
// The contract is the source of truth for custody, but operators need a local, queryable
// projection of what it holds and what it paid out: which sessions are open/pending/settled,
// what certificate each one settled with (the full Settlement is emitted in
// SettlementProposed / SessionFrozen / SessionSettled), how much each address has minted and
// withdrawn, and how much escrow is still locked. `EvmEventIndexer` replays the contract's
// logs in chunks (eth_getLogs) into an in-memory projection and can `reconcile()` it against
// the live view functions (getEscrow / getPoints / getCredit / getTotalMinted).
//
// This is a read model only: it never sends transactions and never trusts a log it cannot
// decode against the known ABI (unknown topics are counted and ignored).
//
// CLI: `node scripts/evm-indexer.mjs --rpc URL --contract 0x.. [--from-block N] [--to-block N]
//       [--out index.json] [--reconcile]`

import { bytesToHex, utf8 } from './bytes.js';
import { keccak256Hex } from './evm-settlement.js';
import {
  encodeCreditCalldata,
  encodeEscrowOfCalldata,
  encodePointsCalldata,
  encodeTotalMintedCalldata,
  encodeTreasuryCalldata,
} from './evm-tx.js';

export const SESSION_STATE_NAMES = ['None', 'Opened', 'Active', 'Pending', 'Settled', 'Frozen', 'Disputed', 'Cancelled'];
const LOCKED_STATES = new Set(['Opened', 'Active', 'Pending', 'Frozen', 'Disputed']);

function topicOf(signature) {
  return `0x${keccak256Hex(utf8(signature)).toLowerCase()}`;
}

/** Canonical event signatures (must match contracts/PummelSettlement.sol exactly). */
export const EVM_EVENT_SIGNATURES = {
  SessionOpened: 'SessionOpened(bytes16,address,address[8],uint128,uint128,uint128,uint128,uint128,uint32,uint16,bytes32,bytes32)',
  SessionJoined: 'SessionJoined(bytes16,address,uint8,uint128,uint128)',
  SettlementProposed: 'SettlementProposed(bytes16,bytes32,uint32,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8))',
  SessionSettled: 'SessionSettled(bytes16,bytes32,uint8,uint8,uint32,bytes32,bytes32,bytes32,uint128,uint128[4],uint128,uint8)',
  SessionFrozen: 'SessionFrozen(bytes16,bytes32,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8))',
  SessionChallenged: 'SessionChallenged(bytes16,address,bytes32,uint256)',
  DisputeResolved: 'DisputeResolved(bytes16,bool)',
  FrozenResolved: 'FrozenResolved(bytes16,bytes32,uint128[4],uint128,uint8)',
  SessionCancelled: 'SessionCancelled(bytes16,address,uint256)',
  Withdrawn: 'Withdrawn(address,uint256)',
  PointsMinted: 'PointsMinted(address,uint256)',
  ValidatorsChanged: 'ValidatorsChanged(uint16,address[4])',
  TreasuryChanged: 'TreasuryChanged(address)',
  ArbiterChanged: 'ArbiterChanged(address)',
  ChallengeConfigChanged: 'ChallengeConfigChanged(uint32,uint256)',
  SettleGraceChanged: 'SettleGraceChanged(uint32)',
  DisputeTimeoutChanged: 'DisputeTimeoutChanged(uint32)',
  DisputeTimedOut: 'DisputeTimedOut(bytes16,bool,uint256)',
  OwnershipTransferStarted: 'OwnershipTransferStarted(address,address)',
  OwnershipTransferred: 'OwnershipTransferred(address,address)',
};

export const EVM_EVENT_TOPICS = Object.fromEntries(
  Object.entries(EVM_EVENT_SIGNATURES).map(([name, sig]) => [name, topicOf(sig)]),
);
const TOPIC_TO_NAME = new Map(Object.entries(EVM_EVENT_TOPICS).map(([name, topic]) => [topic.toLowerCase(), name]));

function hexWords(data) {
  const body = String(data || '0x').replace(/^0x/i, '');
  const words = [];
  for (let i = 0; i + 64 <= body.length; i += 64) words.push(body.slice(i, i + 64).toLowerCase());
  return words;
}

function wordsToHex(words, count) {
  if (words.length !== count) throw new Error(`expected ${count} data words, got ${words.length}`);
  return words;
}

const big = (word) => BigInt(`0x${word}`);
const bytes32 = (word) => `0x${word}`;
const topicAddress = (topic) => `0x${String(topic).slice(-40).toLowerCase()}`;
const topicSid = (topic) => `0x${String(topic).slice(2, 34).toLowerCase()}`;

function decodeWinnerWord(word, result = null) {
  const raw = big(word);
  if (raw < 0n || raw > 255n) throw new Error(`winner out of v4 range (expected 0..7 or 255): ${raw}`);
  const winner = Number(raw);
  if (!((winner >= 0 && winner <= 7) || winner === 255)) {
    throw new Error(`winner out of v4 range (expected 0..7 or 255): ${winner}`);
  }
  if (result !== null && result !== undefined) {
    if (Number(result) === 0 && winner > 7) throw new Error(`winner must be seat 0..7 for result=0 (got ${winner})`);
    if (Number(result) !== 0 && winner !== 255) throw new Error(`winner must be 255 for non-normal result=${result} (got ${winner})`);
  }
  return winner;
}

/** Decode the 13 static words of a `Settlement` tuple starting at `words[offset]`. */
export function decodeSettlementWords(words, offset = 0) {
  const w = words.slice(offset, offset + 13);
  const result = Number(big(w[12]));
  return {
    sessionId: `0x${w[0].slice(0, 32)}`,
    lastEpoch: Number(big(w[1])),
    lastBlockHash: bytes32(w[2]),
    stateRoot: bytes32(w[3]),
    headerRoot: bytes32(w[4]),
    rewards: [big(w[5]), big(w[6]), big(w[7]), big(w[8])],
    prize: big(w[9]),
    totalFee: big(w[10]),
    winner: decodeWinnerWord(w[11], result),
    result,
  };
}

function popcountMask(mask) {
  let n = 0;
  let x = mask;
  while (x > 0n) {
    if ((x & 1n) === 1n) n += 1;
    x >>= 1n;
  }
  return n;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const wordAddress = (word) => `0x${word.slice(24)}`;

function decodeLog(log) {
  const topics = (log.topics || []).map((t) => String(t).toLowerCase());
  const name = TOPIC_TO_NAME.get(topics[0]);
  if (!name) return null;
  const words = hexWords(log.data);
  const base = {
    event: name,
    blockNumber: Number(BigInt(log.blockNumber ?? '0x0')),
    logIndex: Number(BigInt(log.logIndex ?? '0x0')),
    txHash: log.transactionHash ? String(log.transactionHash).toLowerCase() : null,
  };
  switch (name) {
    case 'SessionOpened': {
      wordsToHex(words, 17);
      return {
        ...base,
        sid: topicSid(topics[1]),
        host: topicAddress(topics[2]),
        seatWallets: words.slice(0, 8).map(wordAddress),
        rewardBudget: big(words[8]),
        stakePerPlayer: big(words[9]),
        playerPool: big(words[10]),
        feeCreate: big(words[11]),
        feeJoin: big(words[12]),
        deadline: Number(big(words[13])),
        valEpoch: Number(big(words[14])),
        rulesHash: bytes32(words[15]),
        genesisHash: bytes32(words[16]),
      };
    }
    case 'SessionJoined':
      wordsToHex(words, 3);
      return {
        ...base,
        sid: topicSid(topics[1]),
        player: topicAddress(topics[2]),
        seatIndex: Number(big(words[0])),
        stakePerPlayer: big(words[1]),
        feeJoin: big(words[2]),
      };
    case 'SettlementProposed': {
      wordsToHex(words, 15);
      return {
        ...base,
        sid: topicSid(topics[1]),
        digest: bytes32(words[0]),
        pendingAt: Number(big(words[1])),
        settlement: decodeSettlementWords(words, 2),
      };
    }
    case 'SessionSettled': {
      wordsToHex(words, 14);
      const result = Number(big(words[1]));
      return {
        ...base,
        sid: topicSid(topics[1]),
        digest: bytes32(words[0]),
        result,
        winner: decodeWinnerWord(words[2], result),
        lastEpoch: Number(big(words[3])),
        lastBlockHash: bytes32(words[4]),
        stateRoot: bytes32(words[5]),
        headerRoot: bytes32(words[6]),
        prize: big(words[7]),
        rewards: [big(words[8]), big(words[9]), big(words[10]), big(words[11])],
        totalFee: big(words[12]),
        validSigs: Number(big(words[13])),
      };
    }
    case 'SessionFrozen':
      wordsToHex(words, 14);
      return { ...base, sid: topicSid(topics[1]), digest: bytes32(words[0]), settlement: decodeSettlementWords(words, 1) };
    case 'SessionChallenged':
      wordsToHex(words, 2);
      return {
        ...base,
        sid: topicSid(topics[1]),
        challenger: topicAddress(topics[2]),
        evidenceHash: bytes32(words[0]),
        bond: big(words[1]),
      };
    case 'DisputeResolved':
      wordsToHex(words, 1);
      return { ...base, sid: topicSid(topics[1]), upheld: big(words[0]) !== 0n };
    case 'DisputeTimedOut':
      wordsToHex(words, 2);
      return { ...base, sid: topicSid(topics[1]), wasDisputed: big(words[0]) !== 0n, bondReturned: big(words[1]) };
    case 'DisputeTimeoutChanged':
      wordsToHex(words, 1);
      return { ...base, timeout: Number(big(words[0])) };
    case 'OwnershipTransferStarted':
    case 'OwnershipTransferred':
      return { ...base, previousOwner: topicAddress(topics[1]), newOwner: topicAddress(topics[2]) };
    case 'FrozenResolved':
      wordsToHex(words, 7);
      return {
        ...base,
        sid: topicSid(topics[1]),
        digest: bytes32(words[0]),
        rewards: [big(words[1]), big(words[2]), big(words[3]), big(words[4])],
        prize: big(words[5]),
        winner: decodeWinnerWord(words[6]),
      };
    case 'SessionCancelled':
      wordsToHex(words, 1);
      return { ...base, sid: topicSid(topics[1]), to: topicAddress(topics[2]), refund: big(words[0]) };
    case 'Withdrawn':
      wordsToHex(words, 1);
      return { ...base, to: topicAddress(topics[1]), amount: big(words[0]) };
    case 'PointsMinted':
      wordsToHex(words, 1);
      return { ...base, to: topicAddress(topics[1]), amount: big(words[0]) };
    case 'ValidatorsChanged':
      wordsToHex(words, 4);
      return { ...base, valEpoch: Number(BigInt(topics[1])), validators: words.map((word) => `0x${word.slice(24)}`) };
    case 'TreasuryChanged':
      wordsToHex(words, 1);
      return { ...base, treasury: `0x${words[0].slice(24)}` };
    case 'ArbiterChanged':
      wordsToHex(words, 1);
      return { ...base, arbiter: `0x${words[0].slice(24)}` };
    case 'ChallengeConfigChanged':
      wordsToHex(words, 2);
      return { ...base, window: Number(big(words[0])), bond: big(words[1]) };
    case 'SettleGraceChanged':
      wordsToHex(words, 1);
      return { ...base, grace: Number(big(words[0])) };
    default:
      return { ...base };
  }
}

/**
 * Read-only adapter over the contract's view functions so the indexer can reconcile without
 * needing a signing key (eth_call only).
 */
export function createReadonlyViews(client, contract) {
  const address = String(contract).toLowerCase();
  const call = async (data) => {
    const out = await client.call('eth_call', [{ to: address, data: `0x${bytesToHex(data)}` }, 'latest']);
    return BigInt(out === '0x' || out === null || out === undefined ? '0x0' : out);
  };
  return {
    getTotalMinted: () => call(encodeTotalMintedCalldata()),
    getEscrow: (sid) => call(encodeEscrowOfCalldata({ sid })),
    getPoints: (address_) => call(encodePointsCalldata(address_)),
    getCredit: (address_) => call(encodeCreditCalldata(address_)),
    getTreasury: async () => `0x${(await call(encodeTreasuryCalldata())).toString(16).padStart(40, '0')}`,
  };
}

export class EvmEventIndexer {
  /**
   * @param {object} config
   * @param {{call: Function}} config.client JSON-RPC client (or EvmRelayer.client)
   * @param {string} config.contract PummelSettlement address
   * @param {number} [config.fromBlock=0] first block to scan on the first sync
   * @param {number} [config.chunkSize=2000] max block span per eth_getLogs call
   */
  constructor({ client, contract, fromBlock = 0, chunkSize = 2000 } = {}) {
    if (!client || typeof client.call !== 'function') throw new TypeError('client with .call is required');
    if (!contract) throw new TypeError('contract address is required');
    if (!Number.isInteger(chunkSize) || chunkSize < 1) throw new RangeError('chunkSize must be a positive integer');
    this.client = client;
    this.contract = String(contract).toLowerCase();
    this.fromBlock = Math.max(0, Number(fromBlock) || 0);
    this.chunkSize = chunkSize;
    this.lastBlock = this.fromBlock - 1;
    this.sessions = new Map(); // sid → session projection
    this.settlements = []; // ordered SessionSettled records
    this.refunds = [];
    this.withdrawals = [];
    this.minted = new Map(); // address → cumulative BigInt (PointsMinted)
    this.withdrawn = new Map(); // address → cumulative BigInt (Withdrawn)
    this.validatorsSeen = new Set(); // every validator address in ValidatorsChanged
    this.treasurySeen = new Set(); // every treasury address in TreasuryChanged
    this.arbiterSeen = new Set(); // every arbiter address in ArbiterChanged
    this.unknownLogs = 0;
    this.eventsProcessed = 0;
  }

  /** Scan `(lastBlock, toBlock]` in chunks. Returns the number of logs applied. */
  async sync(toBlock) {
    const target = Number(toBlock);
    if (!Number.isFinite(target) || target < 0) throw new TypeError('toBlock must be a non-negative integer');
    let applied = 0;
    while (this.lastBlock < target) {
      const from = this.lastBlock + 1;
      const to = Math.min(from + this.chunkSize - 1, target);
      const logs = await this.client.call('eth_getLogs', [{
        address: this.contract,
        fromBlock: `0x${from.toString(16)}`,
        toBlock: `0x${to.toString(16)}`,
      }]);
      for (const log of logs || []) {
        if (this.applyLog(log)) applied += 1;
      }
      this.lastBlock = to;
    }
    return applied;
  }

  async syncToLatest() {
    const head = Number(BigInt(await this.client.call('eth_blockNumber', [])));
    await this.sync(head);
    return head;
  }

  _session(sid) {
    let s = this.sessions.get(sid);
    if (!s) {
      s = {
        sid,
        state: 'None',
        host: null,
        seatWallets: [],
        nonzeroMask: '0',
        joinedMask: '0',
        joinedCount: 0,
        rulesHash: null,
        genesisHash: null,
        rewardBudget: '0',
        stakePerPlayer: '0',
        playerPool: '0',
        feeCreate: '0',
        feeJoin: '0',
        deadline: 0,
        valEpoch: 0,
        pendingDigest: null,
        pendingAt: 0,
        proposal: null,
        certificate: null,
        challenger: null,
        bond: '0',
        evidenceHash: null,
        disputeUpheld: null,
        disputeTimedOut: false,
        bondReturned: '0',
        frozenResolution: null,
        escrowLocked: false,
        refundedTotal: '0',
        rewardsPaid: null,
        hostRefund: null,
      };
      this.sessions.set(sid, s);
    }
    return s;
  }

  _add(map, address, amount) {
    const key = address.toLowerCase();
    map.set(key, (map.get(key) || 0n) + amount);
  }

  /** Apply one raw log; returns true when it matched a known event and was applied. */
  applyLog(log) {
    const decoded = decodeLog(log);
    if (!decoded) {
      this.unknownLogs += 1;
      return false;
    }
    this.eventsProcessed += 1;
    const { event } = decoded;
    if (event === 'ValidatorsChanged' || event === 'TreasuryChanged' || event === 'ArbiterChanged'
      || event === 'ChallengeConfigChanged' || event === 'SettleGraceChanged'
      || event === 'DisputeTimeoutChanged' || event === 'OwnershipTransferStarted' || event === 'OwnershipTransferred') {
      if (event === 'ValidatorsChanged') {
        for (const v of decoded.validators) this.validatorsSeen.add(v.toLowerCase());
      } else if (event === 'TreasuryChanged') {
        this.treasurySeen.add(decoded.treasury.toLowerCase());
      } else if (event === 'ArbiterChanged') {
        this.arbiterSeen.add(decoded.arbiter.toLowerCase());
      }
      return true;
    }
    if (event === 'SessionOpened') {
      const s = this._session(decoded.sid);
      let nonzeroMask = 0n;
      let joinedMask = 0n;
      decoded.seatWallets.forEach((addr, i) => {
        const bit = 1n << BigInt(i);
        if (addr.toLowerCase() !== ZERO_ADDRESS) nonzeroMask |= bit;
        if (addr.toLowerCase() === decoded.host.toLowerCase()) joinedMask |= bit;
      });
      const allJoined = nonzeroMask !== 0n && (joinedMask & nonzeroMask) === nonzeroMask;
      Object.assign(s, {
        state: allJoined ? 'Active' : 'Opened',
        host: decoded.host,
        seatWallets: decoded.seatWallets,
        nonzeroMask: nonzeroMask.toString(),
        joinedMask: joinedMask.toString(),
        joinedCount: popcountMask(joinedMask),
        rulesHash: decoded.rulesHash,
        genesisHash: decoded.genesisHash,
        rewardBudget: decoded.rewardBudget.toString(),
        stakePerPlayer: decoded.stakePerPlayer.toString(),
        playerPool: decoded.playerPool.toString(),
        feeCreate: decoded.feeCreate.toString(),
        feeJoin: decoded.feeJoin.toString(),
        deadline: decoded.deadline,
        valEpoch: decoded.valEpoch,
        escrowLocked: true,
      });
      return true;
    }
    if (event === 'SessionJoined') {
      const s = this._session(decoded.sid);
      const bit = 1n << BigInt(decoded.seatIndex);
      let joinedMask = BigInt(s.joinedMask);
      if ((joinedMask & bit) === 0n) {
        joinedMask |= bit;
        s.joinedMask = joinedMask.toString();
        s.joinedCount = popcountMask(joinedMask);
        s.playerPool = (BigInt(s.playerPool) + decoded.stakePerPlayer).toString();
      }
      s.feeJoin = decoded.feeJoin.toString();
      const nonzeroMask = BigInt(s.nonzeroMask);
      if (s.seatWallets.length !== 8 || (nonzeroMask !== 0n && (joinedMask & nonzeroMask) === nonzeroMask)) {
        s.state = 'Active';
      }
      return true;
    }
    if (event === 'SettlementProposed') {
      const s = this._session(decoded.sid);
      s.state = 'Pending';
      s.pendingDigest = decoded.digest;
      s.pendingAt = decoded.pendingAt;
      s.proposal = serialSettlement(decoded.settlement);
      return true;
    }
    if (event === 'SessionSettled') {
      const s = this._session(decoded.sid);
      s.state = 'Settled';
      s.escrowLocked = false;
      s.certificate = {
        digest: decoded.digest,
        result: decoded.result,
        winner: decoded.winner,
        lastEpoch: decoded.lastEpoch,
        lastBlockHash: decoded.lastBlockHash,
        stateRoot: decoded.stateRoot,
        headerRoot: decoded.headerRoot,
        prize: decoded.prize.toString(),
        rewards: decoded.rewards.map((r) => r.toString()),
        totalFee: decoded.totalFee.toString(),
        validSigs: decoded.validSigs,
      };
      s.rewardsPaid = s.certificate.rewards;
      this.settlements.push({ sid: decoded.sid, blockNumber: decoded.blockNumber, txHash: decoded.txHash, ...s.certificate });
      return true;
    }
    if (event === 'SessionFrozen') {
      const s = this._session(decoded.sid);
      s.state = 'Frozen';
      s.pendingDigest = decoded.digest;
      s.proposal = serialSettlement(decoded.settlement);
      return true;
    }
    if (event === 'SessionChallenged') {
      const s = this._session(decoded.sid);
      s.state = 'Disputed';
      s.challenger = decoded.challenger;
      s.bond = decoded.bond.toString();
      s.evidenceHash = decoded.evidenceHash;
      return true;
    }
    if (event === 'DisputeResolved') {
      const s = this._session(decoded.sid);
      s.disputeUpheld = decoded.upheld;
      if (decoded.upheld) {
        s.state = 'Cancelled';
        s.escrowLocked = false;
      }
      return true;
    }
    if (event === 'DisputeTimedOut') {
      const s = this._session(decoded.sid);
      s.bond = '0';
      s.disputeTimedOut = true;
      s.bondReturned = decoded.bondReturned.toString();
      return true;
    }
    if (event === 'FrozenResolved') {
      const s = this._session(decoded.sid);
      s.state = 'Settled';
      s.escrowLocked = false;
      s.frozenResolution = {
        digest: decoded.digest,
        rewards: decoded.rewards.map((r) => r.toString()),
        prize: decoded.prize.toString(),
        winner: decoded.winner,
        blockNumber: decoded.blockNumber,
      };
      s.rewardsPaid = s.frozenResolution.rewards;
      return true;
    }
    if (event === 'SessionCancelled') {
      const s = this._session(decoded.sid);
      s.state = 'Cancelled';
      s.escrowLocked = false;
      s.refundedTotal = (BigInt(s.refundedTotal) + decoded.refund).toString();
      const to = decoded.to.toLowerCase();
      if (s.host && to === s.host.toLowerCase()) {
        s.hostRefund = (BigInt(s.hostRefund || '0') + decoded.refund).toString();
      }
      this.refunds.push({
        sid: decoded.sid,
        to: decoded.to,
        refund: decoded.refund.toString(),
        blockNumber: decoded.blockNumber,
        txHash: decoded.txHash,
      });
      return true;
    }
    if (event === 'Withdrawn') {
      this._add(this.withdrawn, decoded.to, decoded.amount);
      this.withdrawals.push({ to: decoded.to, amount: decoded.amount.toString(), blockNumber: decoded.blockNumber, txHash: decoded.txHash });
      return true;
    }
    if (event === 'PointsMinted') {
      this._add(this.minted, decoded.to, decoded.amount);
      return true;
    }
    return true;
  }

  /** JSON-serializable projection. */
  snapshot() {
    return {
      contract: this.contract,
      lastBlock: this.lastBlock,
      sessions: [...this.sessions.values()],
      settlements: this.settlements,
      refunds: this.refunds,
      withdrawals: this.withdrawals,
      minted: Object.fromEntries([...this.minted.entries()].map(([a, v]) => [a, v.toString()])),
      unknownLogs: this.unknownLogs,
    };
  }

  /**
   * Compare the projection with the contract's live view functions (read-only eth_call):
   *  - `Σ PointsMinted` events must equal `getTotalMinted()`.
   *  - `escrowOf(sid)` is computed by the contract from the session parameters (it is not a
   *    remaining balance, so it stays non-zero for terminal sessions too); it must equal the
   *    committed amount derived from the projected open (+ join) parameters.
   *  - Conservation of the whole point supply:
   *      Σ_{known addresses}(getPoints + getCredit)
   *        + Σ_{locked sessions} getEscrow(sid) + Σ_{Disputed} bond
   *      == getTotalMinted().
   *    Known addresses are every address that appears in a decoded event (mint / session
   *    participants / challenger / refund & withdrawal recipients / validators / treasury /
   *    arbiter) plus the live `treasury()` view. An address holding points or credit without
   *    ever appearing in an event (e.g. a pre-rotation treasury of a contract deployed before
   *    any `TreasuryChanged`) cannot be discovered on-chain and surfaces as a conservation
   *    mismatch (fail-closed, never a silent pass).
   *
   * @param {object} [views] adapter with getTotalMinted/getEscrow/getPoints/getCredit/getTreasury
   *   (defaults to createReadonlyViews(this.client, this.contract))
   * @returns {Promise<{ok:boolean, checked:number, issues:string[], totals:object}>}
   */
  async reconcile(views = null) {
    const view = views || createReadonlyViews(this.client, this.contract);
    const issues = [];
    let checked = 0;

    const eventMinted = [...this.minted.values()].reduce((a, b) => a + b, 0n);
    let chainTotalMinted = null;
    if (typeof view.getTotalMinted === 'function') {
      chainTotalMinted = BigInt(await view.getTotalMinted());
      checked += 1;
      if (chainTotalMinted !== eventMinted) issues.push(`totalMinted mismatch: chain=${chainTotalMinted} events=${eventMinted}`);
    }
    const totalMinted = chainTotalMinted !== null ? chainTotalMinted : eventMinted;

    const known = new Set();
    for (const a of this.minted.keys()) known.add(a);
    for (const a of this.withdrawn.keys()) known.add(a);
    for (const s of this.sessions.values()) {
      if (s.host) known.add(s.host.toLowerCase());
      for (const addr of s.seatWallets || []) {
        if (addr && addr.toLowerCase() !== ZERO_ADDRESS) known.add(addr.toLowerCase());
      }
      if (s.challenger) known.add(s.challenger.toLowerCase());
    }
    for (const r of this.refunds) known.add(r.to.toLowerCase());
    for (const a of this.validatorsSeen) known.add(a);
    for (const a of this.treasurySeen) known.add(a);
    for (const a of this.arbiterSeen) known.add(a);
    if (typeof view.getTreasury === 'function') {
      const treasury = await view.getTreasury();
      if (typeof treasury === 'string' && /^0x[0-9a-fA-F]{40}$/.test(treasury)) known.add(treasury.toLowerCase());
    }

    let lockedEscrow = 0n;
    let disputedBonds = 0n;
    for (const s of this.sessions.values()) {
      const joinedCount = BigInt(s.joinedCount ?? (s.joinedMask ? popcountMask(BigInt(s.joinedMask)) : 0));
      const feeJoinCount = joinedCount > 0n ? joinedCount - 1n : 0n;
      const committed = BigInt(s.rewardBudget) + BigInt(s.playerPool) + BigInt(s.feeCreate)
        + feeJoinCount * BigInt(s.feeJoin);
      let escrowValue = committed;
      if (typeof view.getEscrow === 'function') {
        escrowValue = BigInt(await view.getEscrow(s.sid));
        checked += 1;
        if (escrowValue !== committed) {
          issues.push(`session ${s.sid} escrow mismatch: chain=${escrowValue} projected=${committed}`);
        }
      }
      if (LOCKED_STATES.has(s.state)) lockedEscrow += escrowValue;
      if (s.state === 'Disputed' && s.bond) disputedBonds += BigInt(s.bond);
    }

    let spendable = 0n;
    for (const addr of known) {
      const points = typeof view.getPoints === 'function' ? BigInt(await view.getPoints(addr)) : 0n;
      const credit = typeof view.getCredit === 'function' ? BigInt(await view.getCredit(addr)) : 0n;
      checked += 2;
      spendable += points + credit;
    }

    const accounted = spendable + lockedEscrow + disputedBonds;
    if (accounted !== totalMinted) {
      issues.push(
        `value conservation mismatch: points+credit(${spendable}) + lockedEscrow(${lockedEscrow})`
        + ` + disputedBonds(${disputedBonds}) = ${accounted} != totalMinted ${totalMinted}`,
      );
    }

    return {
      ok: issues.length === 0,
      checked,
      issues,
      totals: {
        totalMinted: totalMinted.toString(),
        spendable: spendable.toString(),
        lockedEscrow: lockedEscrow.toString(),
        disputedBonds: disputedBonds.toString(),
      },
    };
  }
}

function serialSettlement(s) {
  return {
    sessionId: s.sessionId,
    lastEpoch: s.lastEpoch,
    lastBlockHash: s.lastBlockHash,
    stateRoot: s.stateRoot,
    headerRoot: s.headerRoot,
    rewards: s.rewards.map((r) => r.toString()),
    prize: s.prize.toString(),
    totalFee: s.totalFee.toString(),
    winner: s.winner,
    result: s.result,
  };
}

export { decodeLog, hexWords };