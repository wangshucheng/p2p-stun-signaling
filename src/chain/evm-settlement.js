/**
 * EVM L2 settlement encoding — zero-dependency, browser & Node safe.
 *
 * Byte-for-byte mirror of contracts/PummelSettlement.sol (docs/evm-l2-settlement.md v4):
 *
 *   digest = keccak256(abi.encode(
 *     keccak256("PummelSettlement"),   // word 0   DOMAIN (bytes32)
 *     uint256(4),                      // word 1   VERSION
 *     block.chainid,                   // word 2   chainId
 *     address(this),                   // word 3   contract (20B left-padded to 32B)
 *     s                                // words 4..16  Settlement static tuple (13 words)
 *   ))
 *
 * 17 words = 544 bytes. The lockstep chain itself keeps Ed25519 + Blake3; only the
 * settlement digest / validator signatures use Ethereum keccak-256 + secp256k1.
 *
 * SECURITY NOTE: keccak256 here is the original Keccak-256 (padding 0x01), NOT NIST
 * SHA3-256 (padding 0x06). Node's crypto.createHash('sha3-256') is the wrong one.
 */
import { concatBytes, bytesToHex, hexToBytes, utf8, zeroBytes } from './bytes.js';
import { decodeEndBlock, headerHash } from './protocol.js';
import { merkleRootFromNodes } from './state.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SETTLEMENT_DOMAIN = 'PummelSettlement';
export const SETTLEMENT_VERSION = 4;
export const SETTLEMENT_WORD_COUNT = 17;
export const SETTLEMENT_TUPLE_WORDS = 13;
export const SETTLEMENT_TUPLE_TYPE =
  '(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8)';
export const SETTLE_SIGNATURE = `settle(bytes16,${SETTLEMENT_TUPLE_TYPE},bytes[])`;

/** Room dev-chain escrow conventions (mirror src/chain/room-ledger.js). */
export const EVM_FEE_CREATE = 10n;
export const EVM_FEE_JOIN = 5n;
export const EVM_STAKE_PER_PLAYER = 25n;
export const EVM_REWARD_EPOCHS = 120n;

const ZERO32 = zeroBytes(32);
const MASK64 = 0xffffffffffffffffn;

// ---------------------------------------------------------------------------
// Keccak-256 (Ethereum variant)
// ---------------------------------------------------------------------------

const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

// Rotation offsets indexed by lane position x + 5*y.
const KECCAK_ROT = [
  0, 1, 62, 28, 27,
  36, 44, 6, 55, 20,
  3, 10, 43, 25, 39,
  41, 45, 15, 21, 8,
  18, 2, 61, 56, 14,
];

function rotl64(v, n) {
  if (n === 0) return v;
  const s = BigInt(n);
  return ((v << s) & MASK64) | (v >> (64n - s));
}

function keccakF1600(s) {
  const B = new Array(25);
  const C = new Array(5);
  const D = new Array(5);
  for (let round = 0; round < 24; round += 1) {
    // theta
    for (let x = 0; x < 5; x += 1) {
      C[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
    }
    for (let x = 0; x < 5; x += 1) {
      D[x] = C[(x + 4) % 5] ^ rotl64(C[(x + 1) % 5], 1);
    }
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        s[x + 5 * y] ^= D[x] & MASK64;
      }
    }
    // rho + pi: B[y, (2x + 3y) mod 5] = rotl(A[x, y], ROT[x, y])
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const idx = x + 5 * y;
        const nx = y;
        const ny = (2 * x + 3 * y) % 5;
        B[nx + 5 * ny] = rotl64(s[idx], KECCAK_ROT[idx]);
      }
    }
    // chi
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const a = B[x + 5 * y];
        const notNext = ~B[((x + 1) % 5) + 5 * y] & MASK64;
        const next2 = B[((x + 2) % 5) + 5 * y];
        s[x + 5 * y] = a ^ (notNext & next2);
      }
    }
    // iota
    s[0] ^= KECCAK_RC[round];
  }
}

/**
 * Keccak-256 (Ethereum): rate 1088 bits (136 B), capacity 512 bits, padding 0x01..0x80.
 * @param {Uint8Array} input
 * @returns {Uint8Array} 32-byte digest
 */
export function keccak256(input) {
  const data = input instanceof Uint8Array ? input : null;
  if (!data) throw new TypeError('keccak256 expects a Uint8Array');
  const rate = 136;
  const blocks = Math.floor(data.length / rate) + 1;
  const padded = new Uint8Array(blocks * rate);
  padded.set(data);
  padded[data.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;

  const state = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i += 1) {
      let lane = 0n;
      for (let j = 7; j >= 0; j -= 1) {
        lane = (lane << 8n) | BigInt(padded[off + i * 8 + j]);
      }
      state[i] ^= lane;
    }
    keccakF1600(state);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i += 1) {
    let lane = state[i];
    for (let j = 0; j < 8; j += 1) {
      out[i * 8 + j] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return out;
}

export function keccak256Hex(input) {
  return bytesToHex(keccak256(input));
}

export const SETTLEMENT_DOMAIN_HASH = keccak256(utf8(SETTLEMENT_DOMAIN));

// ---------------------------------------------------------------------------
// ABI word helpers
// ---------------------------------------------------------------------------

function asBytes(value, length, name) {
  let b;
  if (value instanceof Uint8Array) b = value;
  else if (typeof value === 'string') b = hexToBytes(value);
  else throw new TypeError(`${name} must be a Uint8Array or hex string`);
  if (b.length !== length) throw new RangeError(`${name} must be ${length} bytes`);
  return b;
}

function rightPad32(bytes) {
  const out = new Uint8Array(32);
  out.set(bytes, 0);
  return out;
}

function leftPad32(bytes) {
  const out = new Uint8Array(32);
  out.set(bytes, 32 - bytes.length);
  return out;
}

function toBigIntUint(value, bits, name) {
  let n;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer`);
    n = BigInt(value);
  } else if (typeof value === 'string' && /^(0x[0-9a-fA-F]+|\d+)$/.test(value)) {
    n = BigInt(value);
  } else {
    throw new TypeError(`${name} must be a bigint, integer or decimal/hex string`);
  }
  if (n < 0n) throw new RangeError(`${name} must be non-negative`);
  if (bits < 256 && n >= (1n << BigInt(bits))) throw new RangeError(`${name} out of range for uint${bits}`);
  if (n >= (1n << 256n)) throw new RangeError(`${name} out of range for uint256`);
  return n;
}

function uintToWord(n) {
  const out = new Uint8Array(32);
  let v = n;
  for (let i = 31; i >= 0; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/** Normalize an EVM address (hex string or 20-byte Uint8Array) to 20 bytes. */
export function addressToBytes(address) {
  let b;
  if (address instanceof Uint8Array) b = address;
  else if (typeof address === 'string' && /^(0x)?[0-9a-fA-F]{40}$/.test(address)) {
    b = hexToBytes(address.replace(/^0x/, ''));
  } else {
    throw new TypeError('contract address must be 20-byte hex');
  }
  if (b.length !== 20) throw new RangeError('contract address must be 20 bytes');
  return b;
}

// ---------------------------------------------------------------------------
// Settlement tuple & digest encoding
// ---------------------------------------------------------------------------

/**
 * Encode a Settlement tuple as 13 static ABI words (416 bytes):
 *   sessionId (bytes16 right-padded) | lastEpoch | lastBlockHash | stateRoot | headerRoot |
 *   rewards[0..3] | prize | totalFee | winner | result
 * `rewards` must be an array of exactly 4 (uint128-compatible) amounts; bytes fields accept
 * hex strings (with or without 0x) or Uint8Arrays.
 */
export function encodeSettlement(settlement) {
  if (!settlement || typeof settlement !== 'object') throw new TypeError('settlement must be an object');
  const rewards = settlement.rewards;
  if (!Array.isArray(rewards) || rewards.length !== 4) {
    throw new RangeError('settlement.rewards must be an array of 4 uint128 values');
  }
  const sessionId = asBytes(settlement.sessionId, 16, 'sessionId');
  const lastBlockHash = asBytes(settlement.lastBlockHash, 32, 'lastBlockHash');
  const stateRoot = asBytes(settlement.stateRoot, 32, 'stateRoot');
  const headerRoot = asBytes(settlement.headerRoot, 32, 'headerRoot');
  return concatBytes(
    rightPad32(sessionId),
    uintToWord(toBigIntUint(settlement.lastEpoch, 32, 'lastEpoch')),
    lastBlockHash,
    stateRoot,
    headerRoot,
    uintToWord(toBigIntUint(rewards[0], 128, 'rewards[0]')),
    uintToWord(toBigIntUint(rewards[1], 128, 'rewards[1]')),
    uintToWord(toBigIntUint(rewards[2], 128, 'rewards[2]')),
    uintToWord(toBigIntUint(rewards[3], 128, 'rewards[3]')),
    uintToWord(toBigIntUint(settlement.prize, 128, 'prize')),
    uintToWord(toBigIntUint(settlement.totalFee, 128, 'totalFee')),
    uintToWord(toBigIntUint(settlement.winner, 8, 'winner')),
    uintToWord(toBigIntUint(settlement.result, 8, 'result')),
  );
}

/** 17-word (544 B) digest preimage: DOMAIN | VERSION | chainId | contract | settlement. */
export function settlementDigestPreimage({ chainId, contract, settlement } = {}) {
  if (chainId === undefined || chainId === null) throw new TypeError('chainId is required');
  if (contract === undefined || contract === null) throw new TypeError('contract address is required');
  const contractBytes = addressToBytes(contract);
  return concatBytes(
    SETTLEMENT_DOMAIN_HASH,
    uintToWord(BigInt(SETTLEMENT_VERSION)),
    uintToWord(toBigIntUint(chainId, 256, 'chainId')),
    leftPad32(contractBytes),
    encodeSettlement(settlement),
  );
}

/** 32-byte settlement digest (what validators secp256k1-sign). */
export function settlementDigest({ chainId, contract, settlement } = {}) {
  return keccak256(settlementDigestPreimage({ chainId, contract, settlement }));
}

/** Lowercase hex (no 0x prefix), matching other chain-layer hex helpers. */
export function settlementDigestHex({ chainId, contract, settlement } = {}) {
  return bytesToHex(settlementDigest({ chainId, contract, settlement }));
}

// ---------------------------------------------------------------------------
// headerRoot
// ---------------------------------------------------------------------------

/**
 * headerRoot = Blake3 Merkle root over headerHash(header[0..n]) (odd node promoted);
 * empty header list → bytes32(0). Headers may be raw bytes or hex strings.
 */
export function computeHeaderRoot(headers) {
  if (!Array.isArray(headers)) throw new TypeError('headers must be an array');
  if (headers.length === 0) return ZERO32.slice();
  const leaves = headers.map((h) => headerHash(h instanceof Uint8Array ? h : hexToBytes(h)));
  return merkleRootFromNodes(leaves);
}

// ---------------------------------------------------------------------------
// Build a Settlement tuple from the room-chain artifacts
// ---------------------------------------------------------------------------

/**
 * Assemble the EVM Settlement tuple from the existing lockstep-chain artifacts.
 *
 * @param {object} args
 * @param {object} args.descriptor  ready room chain descriptor (sessionIdHex + miners[{id}])
 * @param {object} args.settlement  JSON settlement payload from buildSettlementPayload()
 * @param {object} [args.node]      miner node; node.tipStateRoot supplies stateRoot when `stateRoot` is omitted
 * @param {string|Uint8Array} [args.stateRoot] explicit stateRoot override (32 bytes / 64 hex)
 * @param {bigint|number|string} [args.prize] legacy fallback pool when no pool source is supplied; if a pool
 *   source IS present an explicitly supplied `prize` must equal it (otherwise throws)
 * @param {bigint|number|string} [args.playerPool] player pool (== humanCount * stakePerPlayer); cross-checked
 *   for equality against `expectedPlayerPool`, `descriptor.playerPool` and `humanCount*stakePerPlayer`
 * @param {bigint|number|string} [args.expectedPlayerPool] expected on-chain session playerPool (alias pool source)
 * @param {bigint|number|string} [args.feeCreate=10n] must match the session opened on-chain
 * @param {bigint|number|string} [args.feeJoin=5n]    must match the session opened on-chain
 * @param {bigint|number|string} [args.expectedTotalFee] EVM platform fee (feeCreate + (humanCount-1)*feeJoin)
 * @param {bigint|number|string} [args.expectedChainTotalFee] expected decoded EndBlock totalFee (chain-ledger fee)
 * @param {bigint|number|string|null} [args.rewardBudget=null] defaults to rewardPerEpoch * 120 * rewardScale
 * @param {bigint|number|string} [args.rewardScale=1n] multiplier applied to reward amounts, playerPool and the
 *   default rewardBudget (points-escrow mode: default 1n keeps 1 ledger point == 1 on-chain point)
 *
 * @returns {{
 *   sessionId: string, lastEpoch: number, lastBlockHash: string, stateRoot: string,
 *   headerRoot: string, rewards: bigint[], prize: bigint, totalFee: bigint,
 *   winner: number, result: number,
 * }}
 */
export function buildEvmSettlement({
  descriptor,
  settlement,
  node = null,
  stateRoot = null,
  prize = undefined,
  feeCreate = EVM_FEE_CREATE,
  feeJoin = EVM_FEE_JOIN,
  rewardBudget = null,
  rewardScale = 1n,
  playerPool = undefined,
  expectedPlayerPool = undefined,
  expectedTotalFee = undefined,
  expectedChainTotalFee = undefined,
} = {}) {
  if (!descriptor || typeof descriptor !== 'object') throw new TypeError('descriptor is required');
  if (typeof descriptor.sessionIdHex !== 'string') throw new TypeError('descriptor.sessionIdHex is required');
  if (!Array.isArray(descriptor.miners)) throw new TypeError('descriptor.miners is required');
  if (!settlement || typeof settlement !== 'object') throw new TypeError('settlement payload is required');
  const scale = toBigIntUint(rewardScale, 128, 'rewardScale');
  if (scale < 1n) throw new RangeError('rewardScale must be >= 1');

  const sidBytes = asBytes(descriptor.sessionIdHex, 16, 'descriptor.sessionIdHex');
  if (settlement.sessionIdHex !== descriptor.sessionIdHex) {
    const got = typeof settlement.sessionIdHex === 'string' ? settlement.sessionIdHex.replace(/^0x/, '') : null;
    if (got !== descriptor.sessionIdHex) throw new Error('settlement payload belongs to another session');
  }
  if (typeof settlement.endBlockHex !== 'string') throw new TypeError('settlement.endBlockHex is required');
  const decoded = decodeEndBlock(hexToBytes(settlement.endBlockHex));
  if (bytesToHex(decoded.sessionId) !== bytesToHex(sidBytes)) {
    throw new Error('EndBlock session mismatch');
  }
  if (settlement.lastEpoch !== undefined && settlement.lastEpoch !== null
    && Number(settlement.lastEpoch) !== decoded.lastEpoch) {
    throw new Error('settlement.lastEpoch does not match EndBlock');
  }

  // stateRoot: explicit override > miner node tip > error
  let stateRootBytes;
  if (stateRoot !== null && stateRoot !== undefined) {
    stateRootBytes = asBytes(stateRoot, 32, 'stateRoot');
  } else if (node && node.tipStateRoot !== undefined && node.tipStateRoot !== null) {
    stateRootBytes = asBytes(node.tipStateRoot, 32, 'node.tipStateRoot');
  } else {
    throw new Error('stateRoot is required (pass node.tipStateRoot or stateRoot)');
  }

  const headers = Array.isArray(settlement.headersHex) ? settlement.headersHex : [];
  const headerRootBytes = computeHeaderRoot(headers);

  // rewards[slot]: slot = index in descriptor.miners sorted by miner id ascending
  const sortedIds = descriptor.miners.map((m) => Number(m.id)).sort((a, b) => a - b);
  if (sortedIds.length > 4) throw new RangeError('descriptor.miners has more than 4 miners');
  const rewards = [0n, 0n, 0n, 0n];
  const rawRewards = Array.isArray(settlement.rewards) ? settlement.rewards : [];
  let rewardSum = 0n;
  for (const r of rawRewards) {
    if (!r || typeof r !== 'object') throw new TypeError('reward entry must be an object');
    const slot = sortedIds.indexOf(Number(r.minerId));
    if (slot < 0) throw new Error(`reward references unknown minerId ${r.minerId}`);
    const raw = toBigIntUint(typeof r.amount === 'bigint' ? r.amount : String(r.amount), 128, 'reward amount');
    const amount = raw * scale;
    rewards[slot] += amount;
    if (rewards[slot] >= (1n << 128n)) throw new RangeError('rewards[slot] overflows uint128');
    rewardSum += amount;
  }

  const budget = rewardBudget !== null && rewardBudget !== undefined
    ? toBigIntUint(rewardBudget, 128, 'rewardBudget')
    : BigInt(descriptor.params && descriptor.params.rewardPerEpoch !== undefined
      ? descriptor.params.rewardPerEpoch
      : 0) * EVM_REWARD_EPOCHS * scale;
  if (rewardSum > budget) throw new RangeError('settlement rewards exceed rewardBudget (would overdraw escrow)');

  const hasExpectedTotalFee = expectedTotalFee !== undefined && expectedTotalFee !== null;
  const descriptorTotalFee = descriptor.totalFee !== undefined && descriptor.totalFee !== null
    ? descriptor.totalFee
    : null;
  let totalFeeOut;
  if (hasExpectedTotalFee) {
    totalFeeOut = toBigIntUint(expectedTotalFee, 128, 'expectedTotalFee');
  } else if (descriptorTotalFee !== null) {
    totalFeeOut = toBigIntUint(descriptorTotalFee, 128, 'descriptor.totalFee');
  } else {
    totalFeeOut = decoded.totalFee;
    const expectedFee = toBigIntUint(feeCreate, 128, 'feeCreate') + toBigIntUint(feeJoin, 128, 'feeJoin');
    if (totalFeeOut !== expectedFee) {
      throw new Error(`EndBlock totalFee ${totalFeeOut} != feeCreate + feeJoin (${expectedFee})`);
    }
  }
  if (expectedChainTotalFee !== undefined && expectedChainTotalFee !== null) {
    const expectedChainFee = toBigIntUint(expectedChainTotalFee, 128, 'expectedChainTotalFee');
    if (decoded.totalFee !== expectedChainFee) {
      throw new Error(`EndBlock totalFee mismatch: ${decoded.totalFee} != expectedChainTotalFee (${expectedChainFee})`);
    }
  }

  const result = decoded.result;
  if (result !== 0 && result !== 1 && result !== 2) {
    throw new RangeError(`unsupported EndBlock result ${result}`);
  }

  let winnerOut;
  if (decoded.outcomeCommit === true) {
    const seat = Number(decoded.winnerSeat);
    if (result === 0) {
      if (!Number.isInteger(seat) || seat < 0 || seat > 7) {
        throw new Error('EndBlock winnerSeat must be 0..7 for normal result');
      }
      winnerOut = seat;
    } else {
      if (seat !== 255) throw new Error('EndBlock winnerSeat must be 255 for non-normal result');
      winnerOut = 255;
    }
    if (settlement.winner !== undefined && settlement.winner !== null) {
      const sw = Number(settlement.winner);
      if (!Number.isInteger(sw) || sw !== winnerOut) {
        throw new Error('settlement winner mismatch with EndBlock winnerSeat');
      }
    }
  } else if (result === 0) {
    const w = settlement.winner === null || settlement.winner === undefined ? null : Number(settlement.winner);
    if (w !== 0 && w !== 1) {
      throw new Error('normal settlement requires legacy winner 0 or 1');
    }
    winnerOut = w;
  } else {
    // Legacy 95B Duel EndBlock: v4 uses 255 for draw/audit-freeze (never legacy 2).
    winnerOut = 255;
  }

  let prizeOut;
  const poolSources = [];
  if (playerPool !== undefined && playerPool !== null) poolSources.push(['playerPool', toBigIntUint(playerPool, 128, 'playerPool')]);
  if (expectedPlayerPool !== undefined && expectedPlayerPool !== null) poolSources.push(['expectedPlayerPool', toBigIntUint(expectedPlayerPool, 128, 'expectedPlayerPool')]);
  if (descriptor.playerPool !== undefined && descriptor.playerPool !== null) poolSources.push(['descriptor.playerPool', toBigIntUint(descriptor.playerPool, 128, 'descriptor.playerPool')]);
  if (descriptor.humanCount !== undefined && descriptor.humanCount !== null
    && descriptor.stakePerPlayer !== undefined && descriptor.stakePerPlayer !== null) {
    const hc = Number(descriptor.humanCount);
    if (!Number.isInteger(hc) || hc < 1 || hc > 8) throw new RangeError('descriptor.humanCount must be an integer in 1..8');
    const stake = toBigIntUint(descriptor.stakePerPlayer, 128, 'descriptor.stakePerPlayer');
    poolSources.push(['descriptor.humanCount*stakePerPlayer', BigInt(hc) * stake]);
  }

  if (poolSources.length > 0) {
    const poolRaw = poolSources[0][1];
    for (const [label, val] of poolSources) {
      if (val !== poolRaw) throw new Error(`playerPool mismatch: ${label} (${val}) != expected playerPool (${poolRaw})`);
    }
    if (prize !== undefined && prize !== null) {
      const explicitPrize = toBigIntUint(prize, 128, 'prize');
      if (explicitPrize !== poolRaw) throw new Error(`prize ${explicitPrize} does not match expected playerPool ${poolRaw}`);
    }
    prizeOut = poolRaw * scale;
  } else {
    prizeOut = toBigIntUint(prize === undefined || prize === null ? 0n : prize, 128, 'prize') * scale;
  }
  if (prizeOut >= (1n << 128n)) throw new RangeError('playerPool overflows uint128');

  return {
    sessionId: bytesToHex(sidBytes),
    lastEpoch: decoded.lastEpoch,
    lastBlockHash: bytesToHex(decoded.lastBlockHash),
    stateRoot: bytesToHex(stateRootBytes),
    headerRoot: bytesToHex(headerRootBytes),
    rewards,
    prize: prizeOut,
    totalFee: totalFeeOut,
    winner: winnerOut,
    result,
  };
}