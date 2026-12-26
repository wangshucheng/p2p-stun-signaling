/**
 * EVM calldata + EIP-1559 transaction encoding for PummelSettlement — zero-dependency.
 *
 * Hand-rolled ABI encoding for the contract's entry points (all words are static;
 * `settle` carries the 13-word Settlement tuple + a dynamic `bytes[]` sig array) and
 * RLP + EIP-1559 typed-transaction signing (type 0x02) on top of secp256k1.js.
 */
import { bytesToHex, hexToBytes, concatBytes, utf8 } from './bytes.js';
import { keccak256, encodeSettlement, addressToBytes, SETTLEMENT_TUPLE_TYPE } from './evm-settlement.js';
import { signDigest, splitSignature } from './secp256k1.js';

// ---------------------------------------------------------------------------
// ABI word helpers
// ---------------------------------------------------------------------------

function toUint(value, name, bits = 256) {
  let n;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer`);
    n = BigInt(value);
  } else if (typeof value === 'string' && /^(0x[0-9a-fA-F]+|\d+)$/.test(value)) n = BigInt(value);
  else throw new TypeError(`${name} must be bigint, integer or numeric string`);
  if (n < 0n) throw new RangeError(`${name} must be non-negative`);
  if (bits < 256 && n >= (1n << BigInt(bits))) throw new RangeError(`${name} out of range for uint${bits}`);
  if (bits === 256 && n >= (1n << 256n)) throw new RangeError(`${name} out of range for uint256`);
  return n;
}

function word(n) {
  const out = new Uint8Array(32);
  let v = n;
  for (let i = 31; i >= 0; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function fixedBytes(value, length, name) {
  let b;
  if (value instanceof Uint8Array) b = value;
  else if (typeof value === 'string') b = hexToBytes(value);
  else throw new TypeError(`${name} must be Uint8Array or hex string`);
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

function addressWord(address) {
  return leftPad32(addressToBytes(address));
}

/** 4-byte function selector: keccak256(signature)[0..4]. */
export function functionSelector(signature) {
  return keccak256(utf8(signature)).slice(0, 4);
}

export function functionSelectorHex(signature) {
  return '0x' + bytesToHex(functionSelector(signature));
}

function encodeBytesArray(items) {
  const list = items.map((it, i) => fixedBytes(it, it instanceof Uint8Array ? it.length : hexToBytes(it).length, `sigs[${i}]`));
  const n = list.length;
  const headWords = [];
  const tails = [];
  let offset = n * 32;
  for (const item of list) {
    headWords.push(word(BigInt(offset)));
    const padded = Math.ceil(item.length / 32) * 32;
    tails.push(concatBytes(word(BigInt(item.length)), item, new Uint8Array(padded - item.length)));
    offset += 32 + padded;
  }
  return concatBytes(word(BigInt(n)), ...headWords, ...tails);
}

// ---------------------------------------------------------------------------
// Function calldata
// ---------------------------------------------------------------------------

export const FUNCTION_SIGNATURES = Object.freeze({
  open: 'open(bytes16,address[8],uint128,uint128,uint128,uint128,uint32,bytes32,bytes32)',
  join: 'join(bytes16)',
  settle: `settle(bytes16,${SETTLEMENT_TUPLE_TYPE},bytes[])`,
  challenge: 'challenge(bytes16,bytes32)',
  expire: 'expire(bytes16)',
  withdraw: 'withdraw()',
  resolveDispute: `resolveDispute(bytes16,bool,${SETTLEMENT_TUPLE_TYPE})`,
  resolveFrozen: 'resolveFrozen(bytes16,uint128[4],uint8)',
  setValidators: 'setValidators(address[4])',
  setTreasury: 'setTreasury(address)',
  setArbiter: 'setArbiter(address)',
  setChallengeConfig: 'setChallengeConfig(uint32,uint256)',
  setSettleGrace: 'setSettleGrace(uint32)',
  setDisputeTimeout: 'setDisputeTimeout(uint32)',
  transferOwnership: 'transferOwnership(address)',
  acceptOwnership: 'acceptOwnership()',
  expireFrozen: 'expireFrozen(bytes16)',
  expireDisputed: `expireDisputed(bytes16,${SETTLEMENT_TUPLE_TYPE})`,
  mintPoints: 'mintPoints(address,uint256)',
  // read-only views
  escrowOf: 'escrowOf(bytes16)',
  getSession: 'getSession(bytes16)',
  credit: 'credit(address)',
  points: 'points(address)',
  totalMinted: 'totalMinted()',
  valEpoch: 'valEpoch()',
  validators: 'validators(uint16,uint256)',
  owner: 'owner()',
  treasury: 'treasury()',
  arbiter: 'arbiter()',
  challengeWindow: 'challengeWindow()',
  challengeBond: 'challengeBond()',
  settleGrace: 'settleGrace()',
  pendingOwner: 'pendingOwner()',
  disputeTimeout: 'disputeTimeout()',
  MIN_DISPUTE_TIMEOUT: 'MIN_DISPUTE_TIMEOUT()',
});

export const SELECTORS = Object.freeze(Object.fromEntries(
  Object.entries(FUNCTION_SIGNATURES).map(([name, sig]) => [name, functionSelectorHex(sig)]),
));

/** open(bytes16 sid, address[8] seatWallets, uint128 rewardBudget, uint128 stakePerPlayer,
 *  uint128 feeCreate, uint128 feeJoin, uint32 deadline, bytes32 rulesHash, bytes32 genesisHash)
 *  Fully static ABI: 1 + 8 + 4 + 1 + 1 + 1 = 16 words, 4 + 512 = 516 bytes. */
export function encodeOpenCalldata({
  sid,
  seatWallets,
  rewardBudget,
  stakePerPlayer,
  feeCreate,
  feeJoin,
  deadline,
  rulesHash,
  genesisHash,
}) {
  if (!Array.isArray(seatWallets) || seatWallets.length !== 8) {
    throw new RangeError('seatWallets must be an array of 8 addresses');
  }
  return concatBytes(
    functionSelector(FUNCTION_SIGNATURES.open),
    rightPad32(fixedBytes(sid, 16, 'sid')),
    ...seatWallets.map((w, i) => addressWord(w)),
    word(toUint(rewardBudget, 'rewardBudget', 128)),
    word(toUint(stakePerPlayer, 'stakePerPlayer', 128)),
    word(toUint(feeCreate, 'feeCreate', 128)),
    word(toUint(feeJoin, 'feeJoin', 128)),
    word(toUint(deadline, 'deadline', 32)),
    fixedBytes(rulesHash, 32, 'rulesHash'),
    fixedBytes(genesisHash, 32, 'genesisHash'),
  );
}

/** join(bytes16 sid) — non-payable; the contract debits feeJoin points from the caller's balance. */
export function encodeJoinCalldata({ sid }) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.join), rightPad32(fixedBytes(sid, 16, 'sid')));
}

/**
 * settle(bytes16 sid, Settlement s, bytes[] sigs)
 * Settlement is a fully static tuple, so it is encoded INLINE in the head (no offset word):
 *   head: sid word | 13 tuple words | offset(sigs) = 64 + 13*32 (after the full head)
 *   tail: bytes[] sigs
 * (viem encodeFunctionData produces the same layout; verified against the contract.)
 */
export function encodeSettleCalldata({ sid, settlement, sigs }) {
  if (!Array.isArray(sigs)) throw new TypeError('sigs must be an array of 65-byte signatures');
  for (let i = 0; i < sigs.length; i += 1) fixedBytes(sigs[i], 65, `sigs[${i}]`);
  const tuple = encodeSettlement(settlement);
  const sigsOffset = 64n + BigInt(tuple.length);
  return concatBytes(
    functionSelector(FUNCTION_SIGNATURES.settle),
    rightPad32(fixedBytes(sid, 16, 'sid')),
    tuple,
    word(sigsOffset),
    encodeBytesArray(sigs),
  );
}

/** challenge(bytes16 sid, bytes32 evidenceHash) — non-payable; the contract debits challengeBond points. */
export function encodeChallengeCalldata({ sid, evidenceHash }) {
  return concatBytes(
    functionSelector(FUNCTION_SIGNATURES.challenge),
    rightPad32(fixedBytes(sid, 16, 'sid')),
    fixedBytes(evidenceHash, 32, 'evidenceHash'),
  );
}

export function encodeExpireCalldata({ sid }) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.expire), rightPad32(fixedBytes(sid, 16, 'sid')));
}

export function encodeWithdrawCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.withdraw);
}

export function encodeExpireFrozenCalldata({ sid }) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.expireFrozen), rightPad32(fixedBytes(sid, 16, 'sid')));
}

/** expireDisputed(bytes16 sid, Settlement s) — inline static tuple (4 + 32 + 13*32 = 452 bytes). */
export function encodeExpireDisputedCalldata({ sid, settlement }) {
  return concatBytes(
    functionSelector(FUNCTION_SIGNATURES.expireDisputed),
    rightPad32(fixedBytes(sid, 16, 'sid')),
    encodeSettlement(settlement),
  );
}

export function encodeTransferOwnershipCalldata(address) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.transferOwnership), addressWord(address));
}

export function encodeAcceptOwnershipCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.acceptOwnership);
}

export function encodeSetDisputeTimeoutCalldata(timeout) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.setDisputeTimeout), word(toUint(timeout, 'timeout', 32)));
}

/**
 * resolveDispute(bytes16 sid, bool uphold, Settlement s) — arbiter only.
 * The Settlement tuple is static → encoded inline (no offset word): 4 + 32 + 32 + 416 = 484 bytes.
 * The tuple must hash to the pendingDigest bound when the settlement was proposed.
 */
export function encodeResolveDisputeCalldata({ sid, uphold, settlement }) {
  if (typeof uphold !== 'boolean') throw new TypeError('uphold must be a boolean');
  return concatBytes(
    functionSelector(FUNCTION_SIGNATURES.resolveDispute),
    rightPad32(fixedBytes(sid, 16, 'sid')),
    word(uphold ? 1n : 0n),
    encodeSettlement(settlement),
  );
}

/**
 * resolveFrozen(bytes16 sid, uint128[4] rewards, uint8 winner) — arbiter only,
 * distributes an AUDIT_FREEZE (result == 1) session. The prize pool is always the stored
 * sess.playerPool; winner is a seat 0..7 or 255 (refund every joined seat). 4 + 6*32 = 196 bytes.
 */
export function encodeResolveFrozenCalldata({ sid, rewards, winner = 255 }) {
  if (!Array.isArray(rewards) || rewards.length !== 4) {
    throw new RangeError('rewards must be an array of 4 uint128 values');
  }
  const winnerN = toUint(winner, 'winner', 8);
  return concatBytes(
    functionSelector(FUNCTION_SIGNATURES.resolveFrozen),
    rightPad32(fixedBytes(sid, 16, 'sid')),
    ...rewards.map((r, i) => word(toUint(r, `rewards[${i}]`, 128))),
    word(winnerN),
  );
}

export function encodeSetTreasuryCalldata(address) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.setTreasury), addressWord(address));
}

export function encodeSetArbiterCalldata(address) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.setArbiter), addressWord(address));
}

export function encodeSetValidatorsCalldata(validators) {
  if (!Array.isArray(validators) || validators.length !== 4) {
    throw new RangeError('validators must be an array of 4 addresses');
  }
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.setValidators), ...validators.map(addressWord));
}

export function encodeSetChallengeConfigCalldata(window, bond) {
  return concatBytes(
    functionSelector(FUNCTION_SIGNATURES.setChallengeConfig),
    word(toUint(window, 'window', 32)),
    word(toUint(bond, 'bond', 256)),
  );
}

export function encodeSetSettleGraceCalldata(grace) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.setSettleGrace), word(toUint(grace, 'grace', 32)));
}

/** mintPoints(address to, uint256 amount) — owner-only demo point faucet. */
export function encodeMintPointsCalldata(address, amount) {
  return concatBytes(
    functionSelector(FUNCTION_SIGNATURES.mintPoints),
    addressWord(address),
    word(toUint(amount, 'amount', 256)),
  );
}

// ---------------------------------------------------------------------------
// Read-only view calldata
// ---------------------------------------------------------------------------

export function encodeEscrowOfCalldata({ sid }) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.escrowOf), rightPad32(fixedBytes(sid, 16, 'sid')));
}

export function encodeGetSessionCalldata({ sid }) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.getSession), rightPad32(fixedBytes(sid, 16, 'sid')));
}

/** Parse a 32-byte big-endian word at word index `i`. */
function readWordBigInt(bytes, i) {
  let n = 0n;
  const base = i * 32;
  for (let j = 0; j < 32; j += 1) n = (n << 8n) | BigInt(bytes[base + j]);
  return n;
}

/**
 * Decode the static Session tuple returned by getSession(bytes16).
 * Supports the raw 33-word (1056-byte) static tuple and the outer-offset form
 * (1088 bytes with the leading word equal to 32). Addresses/bytes fields are lowercase
 * 0x-hex strings; BigInt fields are amounts/masks/bond; Number fields are the 10 small ints.
 */
export function decodeSessionReturn(raw) {
  let bytes;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (typeof raw === 'string') bytes = hexToBytes(raw);
  else throw new TypeError('raw must be a 0x hex string or Uint8Array');

  if (bytes.length === 1088) {
    const outer = readWordBigInt(bytes, 0);
    if (outer !== 32n) throw new RangeError('getSession return length 1088 requires leading offset 32');
    bytes = bytes.slice(32);
  }
  if (bytes.length !== 33 * 32) {
    throw new RangeError(`getSession return must be 33 ABI words (1056 bytes), got ${bytes.length} bytes`);
  }
  const wordBytes = (i) => bytes.slice(i * 32, (i + 1) * 32);
  const wordHex = (i) => '0x' + bytesToHex(wordBytes(i));
  const addressAt = (i) => '0x' + bytesToHex(wordBytes(i).slice(12));
  const uintAt = (i) => readWordBigInt(bytes, i);
  const numAt = (i) => Number(uintAt(i));

  return {
    host: addressAt(0),
    seatWallets: [1, 2, 3, 4, 5, 6, 7, 8].map(addressAt),
    joinedMask: uintAt(9),
    nonzeroMask: uintAt(10),
    rewardBudget: uintAt(11),
    stakePerPlayer: uintAt(12),
    playerPool: uintAt(13),
    feeCreate: uintAt(14),
    feeJoin: uintAt(15),
    rulesHash: wordHex(16),
    genesisHash: wordHex(17),
    deadline: numAt(18),
    challengeWindowSnap: numAt(19),
    settleGraceSnap: numAt(20),
    valEpoch: numAt(21),
    state: numAt(22),
    pendingAt: numAt(23),
    pendingDigest: wordHex(24),
    pendingValidSigs: numAt(25),
    challenger: addressAt(26),
    bond: uintAt(27),
    challengeBondSnap: uintAt(28),
    evidenceHash: wordHex(29),
    disputeTimeoutSnap: numAt(30),
    disputedAt: numAt(31),
    frozenAt: numAt(32),
  };
}

export function encodeCreditCalldata(address) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.credit), addressWord(address));
}

export function encodePointsCalldata(address) {
  return concatBytes(functionSelector(FUNCTION_SIGNATURES.points), addressWord(address));
}

export function encodeTotalMintedCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.totalMinted);
}

export function encodeValEpochCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.valEpoch);
}

export function encodeValidatorsCalldata(epoch, index = 0) {
  return concatBytes(
    functionSelector(FUNCTION_SIGNATURES.validators),
    word(toUint(epoch, 'epoch', 16)),
    word(toUint(index, 'index', 256)),
  );
}

export function encodeTreasuryCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.treasury);
}

export function encodeOwnerCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.owner);
}

export function encodeArbiterCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.arbiter);
}

export function encodeChallengeWindowCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.challengeWindow);
}

export function encodeChallengeBondCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.challengeBond);
}

export function encodeSettleGraceCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.settleGrace);
}

export function encodePendingOwnerCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.pendingOwner);
}

export function encodeDisputeTimeoutCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.disputeTimeout);
}

export function encodeMinDisputeTimeoutCalldata() {
  return functionSelector(FUNCTION_SIGNATURES.MIN_DISPUTE_TIMEOUT);
}

// ---------------------------------------------------------------------------
// Contract creation data
// ---------------------------------------------------------------------------

/**
 * PummelSettlement(owner, arbiter, treasury) creation data: bytecode ++ abi.encode(address,address,address).
 * `bytecode` may be a 0x-hex string or bytes (see extractArtifactBytecode for artifact JSON).
 */
export function encodeSettlementDeployData({ bytecode, owner, arbiter, treasury }) {
  let code;
  if (typeof bytecode === 'string') code = hexToBytes(bytecode);
  else if (bytecode instanceof Uint8Array) code = bytecode;
  else throw new TypeError('bytecode must be hex string or Uint8Array');
  if (code.length === 0) throw new RangeError('bytecode must not be empty');
  return concatBytes(code, addressWord(owner), addressWord(arbiter), addressWord(treasury));
}

// ---------------------------------------------------------------------------
// RLP + EIP-1559
// ---------------------------------------------------------------------------

function intBytes(value, name = 'int') {
  let n = toUint(value, name, 256);
  if (n === 0n) return new Uint8Array(0);
  const out = [];
  while (n > 0n) {
    out.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  return Uint8Array.from(out);
}

function rlpPrefix(base, length) {
  if (length < 56) return Uint8Array.of(base + length);
  const lenBytes = intBytes(BigInt(length), 'length');
  return concatBytes(Uint8Array.of(base + 55 + lenBytes.length), lenBytes);
}

/** Recursive RLP encode: Uint8Array (byte string) or Array (list of items). */
export function rlpEncode(item) {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0] < 0x80) return item;
    return concatBytes(rlpPrefix(0x80, item.length), item);
  }
  if (Array.isArray(item)) {
    const payload = concatBytes(...item.map((x) => rlpEncode(x)));
    return concatBytes(rlpPrefix(0xc0, payload.length), payload);
  }
  throw new TypeError('rlpEncode expects a Uint8Array or an array');
}

/** CREATE address: last 20 bytes of keccak256(rlp([sender, nonce])). */
export function computeCreateAddress(sender, nonce = 0) {
  const hash = keccak256(rlpEncode([addressToBytes(sender), intBytes(nonce, 'nonce')]));
  return '0x' + bytesToHex(hash.slice(12));
}

/**
 * Sign an EIP-1559 (type 2) transaction.
 * Pass `to: null` (or omit it) for a contract-creation tx (RLP `to` = empty byte string).
 * @param {object} tx
 * @param {string|number|bigint} tx.chainId
 * @param {string|number|bigint} tx.nonce
 * @param {string|number|bigint} tx.maxFeePerGas
 * @param {string|number|bigint} tx.maxPriorityFeePerGas
 * @param {string|number|bigint} tx.gasLimit
 * @param {string|Uint8Array|null} [tx.to]   20-byte address; null/undefined → contract creation
 * @param {string|number|bigint} [tx.value]
 * @param {string|Uint8Array} [tx.data]
 * @param {Array<{address:string|Uint8Array, storageKeys?:Array<string|Uint8Array>}>} [tx.accessList]
 * @param {string|Uint8Array|bigint} tx.privateKey
 * @returns {{ raw: string, hash: string, sighash: string, r: bigint, s: bigint, yParity: number }}
 */
export function signEip1559Tx({
  chainId,
  nonce,
  maxFeePerGas,
  maxPriorityFeePerGas,
  gasLimit,
  to,
  value = 0n,
  data = new Uint8Array(0),
  accessList = [],
  privateKey,
}) {
  if (!privateKey) throw new TypeError('privateKey is required');
  const toBytes = to === null || to === undefined ? new Uint8Array(0) : addressToBytes(to);
  const dataBytes = typeof data === 'string' ? hexToBytes(data) : data;
  if (!(dataBytes instanceof Uint8Array)) throw new TypeError('data must be hex or Uint8Array');
  if (!Array.isArray(accessList)) throw new TypeError('accessList must be an array');

  const accessRlp = accessList.map((entry) => [
    addressToBytes(entry.address),
    (entry.storageKeys || []).map((k) => fixedBytes(k, 32, 'storageKey')),
  ]);

  const baseFields = [
    intBytes(chainId, 'chainId'),
    intBytes(nonce, 'nonce'),
    intBytes(maxPriorityFeePerGas, 'maxPriorityFeePerGas'),
    intBytes(maxFeePerGas, 'maxFeePerGas'),
    intBytes(gasLimit, 'gasLimit'),
    toBytes,
    intBytes(value, 'value'),
    dataBytes,
    accessRlp,
  ];
  const sighash = keccak256(concatBytes(Uint8Array.of(0x02), rlpEncode(baseFields)));
  const sig = signDigest(privateKey, sighash);
  const { r, s, v } = splitSignature(sig);
  const yParity = v - 27;
  const raw = concatBytes(
    Uint8Array.of(0x02),
    rlpEncode([...baseFields, intBytes(BigInt(yParity)), intBytes(r), intBytes(s)]),
  );
  const hash = keccak256(raw);
  return {
    raw: '0x' + bytesToHex(raw),
    hash: '0x' + bytesToHex(hash),
    sighash: '0x' + bytesToHex(sighash),
    r,
    s,
    yParity,
  };
}