/**
 * EVM relayer core for PummelSettlement (points-escrow mode) — zero-dependency
 * (JSON-RPC over fetch + local EIP-1559 signing).
 *
 * Implements the relayer flow of docs/evm-l2-settlement.md §13.2:
 *   funding  : owner mints demo points to participants via mintPoints(to, amount)
 *   pre-game : open(sid, seatWallets[8], rewardBudget, stakePerPlayer, feeCreate, feeJoin,
 *              deadline, rulesHash, genesisHash) debits rewardBudget + stakePerPlayer + feeCreate
 *              points from the host (no ETH is sent)
 *   join     : each other seat wallet calls join(sid) and spends stakePerPlayer + feeJoin points;
 *              the session becomes Active once every non-zero seat has joined
 *   post-game: build Settlement from the room-chain settlement payload → collect ≥3 validator
 *              signatures over settlementDigest → settle(sid, s, sigs)
 *   admin    : mintPoints / setValidators / setTreasury / setArbiter / setChallengeConfig /
 *              setSettleGrace / challenge / expire / withdraw (credit -> spendable points)
 *   arbiter  : resolveDispute (challenge upheld → cancel, or rejected → execute) /
 *              resolveFrozen (AUDIT_FREEZE distribution)
 *   deploy   : an EvmRelayer built WITHOUT `contract` can deploySettlement(artifact, owner, arbiter, treasury)
 *
 * The contract custodies internal points only: it is non-payable, holds no ETH and has no
 * ERC-20 surface. One EvmRelayer instance == one sending key (msg.sender). Use `withKey()` to
 * act as another account (host opens, player1 joins, owner mints points, relayer submits settle).
 * Works in browsers too (fetch + globalThis) as long as a `fetchImpl` / client is provided.
 */
import { bytesToHex, hexToBytes } from './bytes.js';
import {
  addressToBytes,
  buildEvmSettlement,
  settlementDigest,
  EVM_FEE_CREATE,
  EVM_FEE_JOIN,
  EVM_REWARD_EPOCHS,
} from './evm-settlement.js';
import { addressFromPrivateKey, signDigestHex } from './secp256k1.js';
import { isMainnetChainId } from './evm-mainnet-gate.js';
import {
  encodeOpenCalldata,
  encodeJoinCalldata,
  encodeSettleCalldata,
  encodeGetSessionCalldata,
  decodeSessionReturn,
  encodeChallengeCalldata,
  encodeExpireCalldata,
  encodeWithdrawCalldata,
  encodeResolveDisputeCalldata,
  encodeResolveFrozenCalldata,
  encodeSetValidatorsCalldata,
  encodeSetTreasuryCalldata,
  encodeSetArbiterCalldata,
  encodeSetChallengeConfigCalldata,
  encodeSetSettleGraceCalldata,
  encodeSetDisputeTimeoutCalldata,
  encodeTransferOwnershipCalldata,
  encodeAcceptOwnershipCalldata,
  encodeExpireFrozenCalldata,
  encodeExpireDisputedCalldata,
  encodeMintPointsCalldata,
  encodeEscrowOfCalldata,
  encodeCreditCalldata,
  encodePointsCalldata,
  encodeTotalMintedCalldata,
  encodeValEpochCalldata,
  encodeValidatorsCalldata,
  encodeTreasuryCalldata,
  encodeOwnerCalldata,
  encodeArbiterCalldata,
  encodeChallengeWindowCalldata,
  encodeChallengeBondCalldata,
  encodeSettleGraceCalldata,
  encodePendingOwnerCalldata,
  encodeDisputeTimeoutCalldata,
  encodeMinDisputeTimeoutCalldata,
  encodeSettlementDeployData,
  computeCreateAddress,
  signEip1559Tx,
} from './evm-tx.js';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Coerce bigint / safe integer / numeric or 0x-hex string to bigint. */
export function toBigInt(value, name = 'value') {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer`);
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (/^(0x[0-9a-fA-F]+|\d+)$/.test(s)) return BigInt(s);
  }
  throw new TypeError(`${name} must be bigint, integer or numeric string`);
}

/** Normalize an address to lowercase 0x-hex, validating 20 bytes. */
export function normalizeAddress(address) {
  return '0x' + bytesToHex(addressToBytes(address));
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** Normalize bytes to lowercase 0x-hex. */
export function normalizeHex(value) {
  if (typeof value === 'string') return '0x' + bytesToHex(hexToBytes(value));
  if (value instanceof Uint8Array) return '0x' + bytesToHex(value);
  throw new TypeError('expected hex string or Uint8Array');
}

function normalizeSid(sid) {
  let hex;
  if (typeof sid === 'string') hex = sid.replace(/^0x/i, '');
  else if (sid instanceof Uint8Array) hex = bytesToHex(sid);
  else throw new TypeError('sid must be hex string or 16-byte Uint8Array');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new RangeError('sid must be 16 bytes hex');
  return hex.toLowerCase();
}

/**
 * Pull the creation bytecode out of an artifact JSON:
 *   - contracts/PummelSettlement.artifact.json   { bytecode: "0x..." }
 *   - Foundry out/*.json                          { bytecode: { object: "0x..." } }
 *   - solc standard-json                          { evm: { bytecode: { object: "..." } } }
 * @returns {string} lowercase 0x-hex bytecode
 */
export function extractArtifactBytecode(artifact) {
  if (!artifact || typeof artifact !== 'object') throw new TypeError('artifact must be an object');
  let raw = artifact.bytecode;
  if (raw && typeof raw === 'object') raw = raw.object;
  if (raw === undefined || raw === null) raw = artifact.evm && artifact.evm.bytecode ? artifact.evm.bytecode.object : undefined;
  if (typeof raw !== 'string') {
    throw new TypeError('artifact bytecode not found (expected bytecode / evm.bytecode.object)');
  }
  const clean = raw.replace(/^0x/i, '');
  if (clean.length === 0) throw new RangeError('artifact bytecode is empty');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) throw new RangeError('artifact bytecode is not valid hex');
  return '0x' + clean.toLowerCase();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeUintWord(hex) {
  const clean = String(hex || '').replace(/^0x/, '');
  if (!clean) return 0n;
  return BigInt('0x' + clean.slice(0, 64));
}

// ---------------------------------------------------------------------------
// JSON-RPC client
// ---------------------------------------------------------------------------

export class RpcError extends Error {
  constructor(method, error) {
    const message = error && error.message ? error.message : JSON.stringify(error);
    super(`${method} failed: ${message}`);
    this.name = 'RpcError';
    this.method = method;
    this.code = error && error.code;
    this.data = error && error.data;
  }
}

export class JsonRpcClient {
  constructor(url, { fetchImpl = globalThis.fetch, headers = {}, timeoutMs = 20000 } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required');
    this.url = url;
    this.fetchImpl = fetchImpl;
    this.headers = headers;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
  }

  async call(method, params = []) {
    const id = this.nextId;
    this.nextId += 1;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    let res;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.headers },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller ? controller.signal : undefined,
      });
    } catch (err) {
      throw new RpcError(method, { message: `network error: ${err && err.message ? err.message : err}` });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res || !res.ok) throw new RpcError(method, { message: `HTTP ${res ? res.status : '?'}` });
    let body;
    try {
      body = await res.json();
    } catch {
      throw new RpcError(method, { message: 'invalid JSON response' });
    }
    if (body.error) throw new RpcError(method, body.error);
    if (body.id !== undefined && body.id !== id) throw new RpcError(method, { message: 'response id mismatch' });
    return body.result;
  }
}

// ---------------------------------------------------------------------------
// Descriptor JSON (moved to browser-safe evm-descriptor.js; re-exported here)
// ---------------------------------------------------------------------------

export { descriptorToJson, descriptorFromJson, validateEvmDescriptor, validateEvmDescriptor as validateDescriptor } from './evm-descriptor.js';

// ---------------------------------------------------------------------------
// Domain helpers: open params, signing
// ---------------------------------------------------------------------------

/**
 * Build the `open(...)` arguments from a descriptor + host config (v4 multi-seat).
 * rewardBudget defaults to rewardPerEpoch * 120 * rewardScale (points); stakePerPlayer is scaled too.
 * `seatWallets` is an explicit 8-address array, or derived as `[hostAddress, player1, 0..0]` when
 * omitted (both hostAddress and player1 are then required). Non-zero seats must be unique.
 * rewardScale defaults to 1n (1 ledger point == 1 on-chain point).
 * Give `deadline` (unix seconds) or `ttlSecs` (+ optional `nowSec`).
 */
export function buildOpenParams({
  descriptor,
  seatWallets = null,
  hostAddress = null,
  player1 = null,
  deadline = null,
  ttlSecs = 0,
  nowSec = null,
  rewardBudget = null,
  stakePerPlayer = 0n,
  feeCreate = EVM_FEE_CREATE,
  feeJoin = EVM_FEE_JOIN,
  rewardScale = 1n,
  rewardEpochs = EVM_REWARD_EPOCHS,
} = {}) {
  if (!descriptor || typeof descriptor !== 'object') throw new TypeError('descriptor is required');
  const sid = normalizeSid(descriptor.sessionIdHex);
  let rulesHashHex;
  if (descriptor.rulesHash instanceof Uint8Array) rulesHashHex = bytesToHex(descriptor.rulesHash);
  else if (typeof descriptor.rulesHash === 'string') rulesHashHex = descriptor.rulesHash.replace(/^0x/i, '').toLowerCase();
  else rulesHashHex = '';
  if (!/^[0-9a-f]{64}$/.test(rulesHashHex)) throw new RangeError('descriptor.rulesHash (32 bytes) is required');
  const genesisHashHex = String(descriptor.genesisHashHex || '').replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(genesisHashHex)) throw new RangeError('descriptor.genesisHashHex (32 bytes) is required');
  const scale = toBigInt(rewardScale, 'rewardScale');
  if (scale < 1n) throw new RangeError('rewardScale must be >= 1');
  const rewardPerEpoch = descriptor.params && descriptor.params.rewardPerEpoch !== undefined
    ? toBigInt(descriptor.params.rewardPerEpoch ?? 0, 'rewardPerEpoch')
    : 0n;
  const budget = rewardBudget !== null && rewardBudget !== undefined
    ? toBigInt(rewardBudget, 'rewardBudget')
    : rewardPerEpoch * toBigInt(rewardEpochs, 'rewardEpochs') * scale;
  const stakeOut = toBigInt(stakePerPlayer ?? 0n, 'stakePerPlayer') * scale;

  let seats;
  if (seatWallets !== null && seatWallets !== undefined) {
    if (!Array.isArray(seatWallets) || seatWallets.length !== 8) {
      throw new RangeError('seatWallets must be an array of 8 addresses');
    }
    seats = seatWallets.map((w) => normalizeAddress(w));
  } else {
    if (player1 === null || player1 === undefined || hostAddress === null || hostAddress === undefined) {
      throw new RangeError('player1 and hostAddress are required when seatWallets is omitted');
    }
    seats = [normalizeAddress(hostAddress), normalizeAddress(player1), ...new Array(6).fill(ZERO_ADDRESS)];
  }
  const seenNonzero = new Set();
  for (const addr of seats) {
    if (addr === ZERO_ADDRESS) continue;
    if (seenNonzero.has(addr)) throw new RangeError(`duplicate non-zero seat wallet: ${addr}`);
    seenNonzero.add(addr);
  }

  let deadlineOut;
  if (deadline !== null && deadline !== undefined) deadlineOut = Number(toBigInt(deadline, 'deadline'));
  else {
    const ttl = Number(toBigInt(ttlSecs, 'ttlSecs'));
    if (!(ttl > 0)) throw new RangeError('deadline or ttlSecs (> 0) is required');
    const now = nowSec !== null && nowSec !== undefined
      ? Number(toBigInt(nowSec, 'nowSec'))
      : Math.floor(Date.now() / 1000);
    deadlineOut = now + ttl;
  }
  return {
    sid,
    rulesHash: rulesHashHex,
    genesisHash: genesisHashHex,
    seatWallets: seats,
    rewardBudget: budget,
    stakePerPlayer: stakeOut,
    feeCreate: toBigInt(feeCreate, 'feeCreate'),
    feeJoin: toBigInt(feeJoin, 'feeJoin'),
    deadline: deadlineOut,
    rewardScale: scale,
  };
}

/** Points required by open(): rewardBudget + host's own stakePerPlayer + feeCreate (debited from host points). */
export function openValue(params) {
  return toBigInt(params.rewardBudget, 'rewardBudget')
    + toBigInt(params.stakePerPlayer ?? 0n, 'stakePerPlayer')
    + toBigInt(params.feeCreate, 'feeCreate');
}

/**
 * Sign a Settlement digest with validator secp256k1 keys → 65-byte r||s||v hex signatures
 * (low-s, v ∈ {27,28} — what PummelSettlement._recover accepts).
 * @returns {{ digest: string, digestHex: string, sigs: string[], signers: string[] }}
 */
export function signSettlement({ chainId, contract, settlement, validatorKeys }) {
  if (!Array.isArray(validatorKeys) || validatorKeys.length === 0) {
    throw new TypeError('validatorKeys must be a non-empty array');
  }
  const digestBytes = settlementDigest({ chainId, contract, settlement });
  const seen = new Set();
  const sigs = [];
  const signers = [];
  for (const key of validatorKeys) {
    const signer = addressFromPrivateKey(key);
    if (seen.has(signer)) throw new RangeError(`duplicate validator key for ${signer}`);
    seen.add(signer);
    sigs.push(signDigestHex(key, digestBytes));
    signers.push(signer);
  }
  const digestHex = bytesToHex(digestBytes);
  return { digest: '0x' + digestHex, digestHex, sigs, signers };
}

// ---------------------------------------------------------------------------
// Relayer
// ---------------------------------------------------------------------------

export class EvmRelayer {
  /**
   * @param {object} config
   * @param {JsonRpcClient} [config.client] pre-built RPC client (tests / custom transports)
   * @param {string} [config.rpcUrl] JSON-RPC endpoint (used when `client` is absent)
   * @param {Function} [config.fetchImpl] fetch implementation for the default client
   * @param {string|null} [config.contract] PummelSettlement address; omit/null for a deployer-only instance
   * @param {string|Uint8Array|bigint} config.privateKey sending key (msg.sender)
   * @param {string|number|bigint} [config.chainId] pin chainId (otherwise eth_chainId)
   * @param {boolean} [config.allowMainnet=false] explicit opt-in required to broadcast on a
   *   known mainnet chain id (the CLI sets it only with --mainnet-ack)
   */
  constructor({ client = null, rpcUrl = null, fetchImpl, contract = null, privateKey, chainId = null, allowMainnet = false } = {}) {
    if (!client) {
      if (!rpcUrl) throw new TypeError('rpcUrl or client is required');
      client = new JsonRpcClient(rpcUrl, fetchImpl ? { fetchImpl } : undefined);
    }
    this.client = client;
    this.contract = contract === null || contract === undefined ? null : normalizeAddress(contract);
    if (!privateKey) throw new TypeError('privateKey is required');
    this.privateKey = privateKey;
    this.address = addressFromPrivateKey(privateKey);
    this.chainId = chainId === null || chainId === undefined ? null : toBigInt(chainId, 'chainId');
    this.allowMainnet = Boolean(allowMainnet);
  }

  /** New relayer bound to the same RPC/contract but a different sending key. */
  withKey(privateKey, { chainId = undefined, allowMainnet = undefined } = {}) {
    return new EvmRelayer({
      client: this.client,
      contract: this.contract,
      privateKey,
      chainId: chainId !== undefined ? chainId : this.chainId,
      allowMainnet: allowMainnet !== undefined ? Boolean(allowMainnet) : this.allowMainnet,
    });
  }

  async resolveChainId() {
    if (this.chainId !== null) return this.chainId;
    const id = await this.client.call('eth_chainId', []);
    this.chainId = toBigInt(id, 'chainId');
    return this.chainId;
  }

  async getNonce() {
    return toBigInt(await this.client.call('eth_getTransactionCount', [this.address, 'pending']), 'nonce');
  }

  async estimateGas({ to = undefined, data, value = 0n, from = this.address } = {}) {
    const target = to === undefined ? this.contract : to;
    const tx = {
      from,
      ...(target !== null && target !== undefined ? { to: target } : {}),
      data: normalizeHex(data),
      value: '0x' + toBigInt(value, 'value').toString(16),
    };
    return toBigInt(await this.client.call('eth_estimateGas', [tx]), 'gas');
  }

  /** EIP-1559 fee params: explicit overrides > node suggestion > sane defaults. */
  async resolveFees({ maxFeePerGas = undefined, maxPriorityFeePerGas = undefined } = {}) {
    let tip = maxPriorityFeePerGas !== undefined && maxPriorityFeePerGas !== null
      ? toBigInt(maxPriorityFeePerGas, 'maxPriorityFeePerGas')
      : null;
    let maxFee = maxFeePerGas !== undefined && maxFeePerGas !== null
      ? toBigInt(maxFeePerGas, 'maxFeePerGas')
      : null;
    if (maxFee !== null && tip !== null) return { maxFeePerGas: maxFee, maxPriorityFeePerGas: tip };
    let baseFee = null;
    try {
      const block = await this.client.call('eth_getBlockByNumber', ['latest', false]);
      if (block && block.baseFeePerGas) baseFee = toBigInt(block.baseFeePerGas, 'baseFeePerGas');
    } catch {
      baseFee = null;
    }
    if (tip === null) {
      try {
        tip = toBigInt(await this.client.call('eth_maxPriorityFeePerGas', []), 'maxPriorityFeePerGas');
      } catch {
        tip = 1_000_000_000n;
      }
    }
    if (maxFee === null) maxFee = baseFee !== null ? baseFee * 2n + tip : (tip > 0n ? tip * 2n : 1_000_000_000n);
    if (maxFee < tip) maxFee = tip;
    return { maxFeePerGas: maxFee, maxPriorityFeePerGas: tip };
  }

  /**
   * Estimate (unless given) → sign EIP-1559 tx locally → eth_sendRawTransaction → optionally wait.
   * @returns {Promise<{from:string,to:string,chainId:string,nonce:bigint,value:bigint,gasLimit:bigint,
   *   maxFeePerGas:bigint,maxPriorityFeePerGas:bigint,data:string,hash:string,raw:string,receipt:object|null}>}
   */
  async send({
    data,
    value = 0n,
    to = undefined,
    gasLimit = null,
    maxFeePerGas = undefined,
    maxPriorityFeePerGas = undefined,
    nonce = null,
    wait = true,
    dryRun = false,
    pollMs = 300,
    timeoutMs = 60_000,
  } = {}) {
    const chainId = await this.resolveChainId();
    // Defense in depth (docs/mainnet-readiness.md): never broadcast on a known mainnet chain
    // unless the caller explicitly opted in (deploy CLI requires --mainnet-ack + readiness
    // attestation + --record on top of this). dryRun only signs locally, so it is not blocked.
    if (!dryRun && isMainnetChainId(chainId) && !this.allowMainnet) {
      throw new Error(
        `refusing to broadcast a transaction on mainnet chainId ${chainId} without explicit opt-in `
        + '(EvmRelayer allowMainnet / CLI --mainnet-ack; see docs/mainnet-readiness.md)',
      );
    }
    const target = to === undefined ? this.contract : (to === null ? null : normalizeAddress(to));
    const val = toBigInt(value, 'value');
    const dataHex = normalizeHex(data);
    let gas;
    if (gasLimit !== null && gasLimit !== undefined) {
      gas = toBigInt(gasLimit, 'gasLimit');
    } else {
      const estimate = await this.estimateGas({ to: target, data: dataHex, value: val });
      gas = (estimate * 125n) / 100n + 5000n;
    }
    const fees = await this.resolveFees({ maxFeePerGas, maxPriorityFeePerGas });
    const nonceOut = nonce !== null && nonce !== undefined ? toBigInt(nonce, 'nonce') : await this.getNonce();
    const signed = signEip1559Tx({
      chainId,
      nonce: nonceOut,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      gasLimit: gas,
      to: target,
      value: val,
      data: dataHex,
      privateKey: this.privateKey,
    });
    const result = {
      from: this.address,
      to: target,
      chainId: chainId.toString(),
      nonce: nonceOut,
      value: val,
      gasLimit: gas,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      data: dataHex,
      hash: signed.hash,
      raw: signed.raw,
      receipt: null,
    };
    if (dryRun) return result;
    const submitted = await this.client.call('eth_sendRawTransaction', [signed.raw]);
    if (typeof submitted === 'string' && submitted) result.hash = submitted.toLowerCase();
    if (wait) result.receipt = await this.waitForReceipt(result.hash, { pollMs, timeoutMs });
    return result;
  }

  async waitForReceipt(hash, { pollMs = 300, timeoutMs = 60_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const receipt = await this.client.call('eth_getTransactionReceipt', [hash]);
      if (receipt && receipt.blockNumber !== null && receipt.blockNumber !== undefined) {
        if (receipt.status !== undefined && receipt.status !== null && toBigInt(receipt.status, 'status') !== 1n) {
          const err = new Error(`transaction reverted: ${hash}`);
          err.hash = hash;
          err.receipt = receipt;
          throw err;
        }
        return receipt;
      }
      if (Date.now() > deadline) {
        const err = new Error(`timed out waiting for receipt: ${hash}`);
        err.hash = hash;
        throw err;
      }
      await sleep(pollMs);
    }
  }

  // ---- contract calls -----------------------------------------------------

  /**
   * Deploy a new PummelSettlement with this relayer's key (requires a contract-less instance).
   * `artifact` may be contracts/PummelSettlement.artifact.json, a Foundry artifact or solc output.
   * Returns the tx plus `contract` (receipt.contractAddress, null on dryRun/wait:false) and
   * `predictedContract` (CREATE address from sender + nonce).
   */
  async deploySettlement({ artifact, owner, arbiter, treasury } = {}, txOpts = {}) {
    if (this.contract) throw new Error('deploySettlement requires a relayer without contract');
    const bytecode = extractArtifactBytecode(artifact);
    const data = encodeSettlementDeployData({ bytecode, owner, arbiter, treasury });
    const tx = await this.send({ to: null, data, value: 0n, ...txOpts });
    const deployed = tx.receipt && tx.receipt.contractAddress ? normalizeAddress(tx.receipt.contractAddress) : null;
    return {
      ...tx,
      contract: deployed,
      predictedContract: computeCreateAddress(this.address, tx.nonce),
      owner: normalizeAddress(owner),
      arbiter: normalizeAddress(arbiter),
      treasury: normalizeAddress(treasury),
    };
  }

  async openSession(params, opts = {}) {
    const data = encodeOpenCalldata(params);
    return this.send({ data, value: 0n, ...opts });
  }

  async joinSession({ sid } = {}, opts = {}) {
    return this.send({ data: encodeJoinCalldata({ sid }), value: 0n, ...opts });
  }

  async settleSession({ sid, settlement, sigs }, opts = {}) {
    if (!settlement || typeof settlement !== 'object') throw new TypeError('settlement is required');
    // Fail-fast precheck via read-only getSession(sid) before any gas estimate / sign / broadcast:
    // session state must allow settle (Active=2 or Pending=3), prize must equal sess.playerPool,
    // and totalFee must equal sess.feeCreate + (popcount(joinedMask)-1)*sess.feeJoin.
    const sess = await this.getSession(sid);
    const st = Number(sess.state);
    if (st !== 2 && st !== 3) {
      throw new Error(`settleSession precheck failed: session state ${st} does not allow settle (expected Active=2 or Pending=3, BadState)`);
    }
    const pool = BigInt(sess.playerPool);
    if (toBigInt(settlement.prize, 'settlement.prize') !== pool) {
      throw new Error(`settleSession precheck failed: settlement.prize ${settlement.prize} != session playerPool ${pool} (BadPrizePool)`);
    }
    let mask = BigInt(sess.joinedMask);
    let pop = 0n;
    while (mask > 0n) { if (mask & 1n) pop += 1n; mask >>= 1n; }
    const joinedMinusOne = pop > 0n ? pop - 1n : 0n;
    const expectedTotalFee = BigInt(sess.feeCreate) + joinedMinusOne * BigInt(sess.feeJoin);
    if (toBigInt(settlement.totalFee, 'settlement.totalFee') !== expectedTotalFee) {
      throw new Error(`settleSession precheck failed: settlement.totalFee ${settlement.totalFee} != expectedTotalFee ${expectedTotalFee} (BadFeeTotal)`);
    }
    return this.send({ data: encodeSettleCalldata({ sid, settlement, sigs }), value: 0n, ...opts });
  }

  /**
   * Post-game convenience: room-chain settlement payload → Settlement tuple → sign with
   * validator keys → settle tx. Pass `sigs` instead of `validatorKeys` to submit signatures
   * collected out-of-band; both may be given (sigs first, then locally signed ones appended).
   */
  async settleFromPayload({
    descriptor,
    payload,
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
    validatorKeys = null,
    sigs = null,
    ...txOpts
  }) {
    const settlement = buildEvmSettlement({
      descriptor,
      settlement: payload,
      stateRoot,
      prize,
      feeCreate,
      feeJoin,
      rewardBudget,
      rewardScale,
      playerPool,
      expectedPlayerPool,
      expectedTotalFee,
      expectedChainTotalFee,
    });
    const chainId = await this.resolveChainId();
    let digest = null;
    let signers = null;
    let finalSigs = Array.isArray(sigs) ? sigs.slice() : null;
    if (Array.isArray(validatorKeys) && validatorKeys.length > 0) {
      const signed = signSettlement({ chainId, contract: this.contract, settlement, validatorKeys });
      digest = signed.digest;
      signers = signed.signers;
      finalSigs = finalSigs ? finalSigs.concat(signed.sigs) : signed.sigs;
    }
    if (!finalSigs) throw new TypeError('validatorKeys or sigs is required');
    const tx = await this.settleSession({ sid: settlement.sessionId, settlement, sigs: finalSigs }, txOpts);
    return { settlement, digest, signers, sigs: finalSigs, ...tx };
  }

  async challengeSession({ sid, evidenceHash }, opts = {}) {
    return this.send({
      data: encodeChallengeCalldata({ sid, evidenceHash }),
      value: 0n,
      ...opts,
    });
  }

  async expireSession({ sid }, opts = {}) {
    return this.send({ data: encodeExpireCalldata({ sid }), value: 0n, ...opts });
  }

  /** Arbiter ruling on a challenged (Disputed) session: uphold=true cancels + refunds, false executes. */
  async resolveDisputeSession({ sid, uphold, settlement }, opts = {}) {
    return this.send({ data: encodeResolveDisputeCalldata({ sid, uphold, settlement }), value: 0n, ...opts });
  }

  /** Arbiter distribution for an AUDIT_FREEZE (Frozen) session (winner = seat 0..7 or 255). */
  async resolveFrozenSession({ sid, rewards, winner = 255 }, opts = {}) {
    return this.send({ data: encodeResolveFrozenCalldata({ sid, rewards, winner }), value: 0n, ...opts });
  }

  async withdraw(opts = {}) {
    return this.send({ data: encodeWithdrawCalldata(), value: 0n, ...opts });
  }

  async setValidators(validators, opts = {}) {
    return this.send({ data: encodeSetValidatorsCalldata(validators), value: 0n, ...opts });
  }

  async setTreasury(address, opts = {}) {
    return this.send({ data: encodeSetTreasuryCalldata(address), value: 0n, ...opts });
  }

  async setArbiter(address, opts = {}) {
    return this.send({ data: encodeSetArbiterCalldata(address), value: 0n, ...opts });
  }

  async setChallengeConfig({ window, bond }, opts = {}) {
    return this.send({ data: encodeSetChallengeConfigCalldata(window, bond), value: 0n, ...opts });
  }

  async setSettleGrace({ grace }, opts = {}) {
    return this.send({ data: encodeSetSettleGraceCalldata(grace), value: 0n, ...opts });
  }

  /** Owner-only demo faucet: mint points to an address (no ETH involved). */
  async mintPoints(to, amount, opts = {}) {
    return this.send({ data: encodeMintPointsCalldata(to, amount), value: 0n, ...opts });
  }

  async setDisputeTimeout({ timeout } = {}, opts = {}) {
    return this.send({ data: encodeSetDisputeTimeoutCalldata(timeout), value: 0n, ...opts });
  }

  async transferOwnership(next, opts = {}) {
    return this.send({ data: encodeTransferOwnershipCalldata(next), value: 0n, ...opts });
  }

  async acceptOwnership(opts = {}) {
    return this.send({ data: encodeAcceptOwnershipCalldata(), value: 0n, ...opts });
  }

  async expireFrozenSession({ sid } = {}, opts = {}) {
    return this.send({ data: encodeExpireFrozenCalldata({ sid }), value: 0n, ...opts });
  }

  async expireDisputedSession({ sid, settlement }, opts = {}) {
    return this.send({ data: encodeExpireDisputedCalldata({ sid, settlement }), value: 0n, ...opts });
  }

  // ---- read-only helpers --------------------------------------------------

  async callView(data) {
    if (!this.contract) throw new TypeError('contract address is required for view calls');
    return this.client.call('eth_call', [{ to: this.contract, data: normalizeHex(data) }, 'latest']);
  }

  async getEscrow(sid) {
    return decodeUintWord(await this.callView(encodeEscrowOfCalldata({ sid })));
  }

  /** Read-only getSession(sid) decoded into the 33-field Session object (used by settle precheck). */
  async getSession(sid) {
    return decodeSessionReturn(await this.callView(encodeGetSessionCalldata({ sid })));
  }

  async getCredit(address) {
    return decodeUintWord(await this.callView(encodeCreditCalldata(address)));
  }

  /** Spendable points balance (open/join/challenge debit from here; withdraw() credits here). */
  async getPoints(address) {
    return decodeUintWord(await this.callView(encodePointsCalldata(address)));
  }

  async getTotalMinted() {
    return decodeUintWord(await this.callView(encodeTotalMintedCalldata()));
  }

  async getValEpoch() {
    return Number(decodeUintWord(await this.callView(encodeValEpochCalldata())));
  }

  async getValidator(epoch, index = 0) {
    const word = String(await this.callView(encodeValidatorsCalldata(epoch, index))).replace(/^0x/, '').padStart(64, '0');
    return '0x' + word.slice(-40).toLowerCase();
  }

  async getTreasury() {
    const word = String(await this.callView(encodeTreasuryCalldata())).replace(/^0x/, '').padStart(64, '0');
    return '0x' + word.slice(-40).toLowerCase();
  }

  async getOwner() {
    const word = String(await this.callView(encodeOwnerCalldata())).replace(/^0x/, '').padStart(64, '0');
    return '0x' + word.slice(-40).toLowerCase();
  }

  async getArbiter() {
    const word = String(await this.callView(encodeArbiterCalldata())).replace(/^0x/, '').padStart(64, '0');
    return '0x' + word.slice(-40).toLowerCase();
  }

  async getChallengeWindow() {
    return Number(decodeUintWord(await this.callView(encodeChallengeWindowCalldata())));
  }

  async getChallengeBond() {
    return decodeUintWord(await this.callView(encodeChallengeBondCalldata()));
  }

  async getSettleGrace() {
    return Number(decodeUintWord(await this.callView(encodeSettleGraceCalldata())));
  }

  async getPendingOwner() {
    const word = String(await this.callView(encodePendingOwnerCalldata())).replace(/^0x/, '').padStart(64, '0');
    return '0x' + word.slice(-40).toLowerCase();
  }

  async getDisputeTimeout() {
    return Number(decodeUintWord(await this.callView(encodeDisputeTimeoutCalldata())));
  }

  async getMinDisputeTimeout() {
    return Number(decodeUintWord(await this.callView(encodeMinDisputeTimeoutCalldata())));
  }
}