// EVM settlement stage for scripts/e2e-chain-duel.mjs (--evm): pre-game open/join,
// browser signing panel verification, post-game settle/payout/withdraw assertions.
// Extracted from e2e-chain-duel.mjs; zero npm deps, shares the same CLI flags/env vars.
import { bytesToHex, utf8 } from '../../src/chain/bytes.js';
import {
  EvmRelayer, buildOpenParams, descriptorToJson, descriptorFromJson,
  openValue,
} from '../../src/chain/evm-relayer.js';
import { buildEvmSettlement, keccak256Hex, settlementDigest } from '../../src/chain/evm-settlement.js';
import { encodeGetSessionCalldata, encodeSettleCalldata, decodeSessionReturn } from '../../src/chain/evm-tx.js';
import { addressFromPrivateKey, verifyDigest } from '../../src/chain/secp256k1.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 12000, interval = 150, label = 'condition' } = {}) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label}` + (lastErr ? ` :: ${lastErr.message}` : ''));
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  console.log('  ok - ' + msg);
}

// ---------------------------------------------------------------------------
// EVM settlement stage (--evm): PummelSettlement open → join → settle → withdraw
// ---------------------------------------------------------------------------

const TOPIC = {
  SessionOpened: '0x' + keccak256Hex(utf8('SessionOpened(bytes16,address,address[8],uint128,uint128,uint128,uint128,uint128,uint32,uint16,bytes32,bytes32)')),
  SessionJoined: '0x' + keccak256Hex(utf8('SessionJoined(bytes16,address,uint8,uint128,uint128)')),
  SessionSettled: '0x' + keccak256Hex(utf8('SessionSettled(bytes16,bytes32,uint8,uint8,uint32,bytes32,bytes32,bytes32,uint128,uint128[4],uint128,uint8)')),
  Withdrawn: '0x' + keccak256Hex(utf8('Withdrawn(address,uint256)')),
  ValidatorsChanged: '0x' + keccak256Hex(utf8('ValidatorsChanged(uint16,address[4])')),
};

const ZERO_ADDRESS = '0x' + '00'.repeat(20);

/** getSession(bytes16) → decoded v4 Session struct (33 ABI words). */
export async function readSession(relayer, sid) {
  const raw = await relayer.callView(encodeGetSessionCalldata({ sid }));
  return decodeSessionReturn(raw);
}

function parseFlag(name) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Error(`${name} requires a value`);
  return v;
}

export function loadEvmConfig() {
  const get = (flag, env) => {
    const arg = parseFlag(flag);
    if (arg !== null) return arg;
    const e = process.env[env];
    return e !== undefined && e !== '' ? e : null;
  };
  const need = (flag, env) => {
    const v = get(flag, env);
    if (!v) throw new Error(`${flag} (or env ${env}) is required with --evm`);
    return v;
  };
  const cfg = {
    rpcUrl: need('--evm-rpc', 'E2E_EVM_RPC'),
    contract: need('--evm-contract', 'E2E_EVM_CONTRACT'),
    hostKey: need('--evm-host-key', 'E2E_EVM_HOST_KEY'),
    player1Key: need('--evm-player1-key', 'E2E_EVM_PLAYER1_KEY'),
    ownerKey: get('--evm-owner-key', 'E2E_EVM_OWNER_KEY'),
    relayerKey: get('--evm-relayer-key', 'E2E_EVM_RELAYER_KEY'),
    rewardScaleRaw: get('--evm-reward-scale', 'E2E_EVM_REWARD_SCALE'),
    validatorKeysRaw: get('--evm-validator-keys', 'E2E_EVM_VALIDATOR_KEYS'),
    ttlRaw: get('--evm-ttl-secs', 'E2E_EVM_TTL_SECS'),
    timeoutRaw: get('--evm-timeout-ms', 'E2E_EVM_TIMEOUT_MS'),
  };
  cfg.relayerKey = cfg.relayerKey || cfg.hostKey;
  cfg.rewardScale = cfg.rewardScaleRaw ? BigInt(cfg.rewardScaleRaw) : 1n;
  if (cfg.rewardScale < 1n) throw new Error('--evm-reward-scale must be >= 1');
  cfg.ttlSecs = cfg.ttlRaw ? Number(cfg.ttlRaw) : 3600;
  if (!Number.isFinite(cfg.ttlSecs) || !(cfg.ttlSecs > 0)) throw new Error('--evm-ttl-secs must be > 0');
  cfg.timeoutMs = cfg.timeoutRaw ? Number(cfg.timeoutRaw) : 90000;
  if (!Number.isFinite(cfg.timeoutMs) || !(cfg.timeoutMs > 0)) throw new Error('--evm-timeout-ms must be > 0');
  cfg.pollMs = 250;
  // Validate keys eagerly so a typo fails before spawning four browsers.
  for (const name of ['hostKey', 'player1Key', 'relayerKey', 'ownerKey']) {
    if (cfg[name]) cfg[name + 'Address'] = addressFromPrivateKey(cfg[name]);
  }
  return cfg;
}

function receiptHasEvent(receipt, contract, topic0) {
  const logs = receipt && Array.isArray(receipt.logs) ? receipt.logs : [];
  const addr = String(contract).toLowerCase();
  const t0 = String(topic0).toLowerCase();
  return logs.some((log) => String(log.address || '').toLowerCase() === addr
    && String((log.topics && log.topics[0]) || '').toLowerCase() === t0);
}

/** eth_call a no-arg view returning one address (e.g. treasury(), challengeWindow() as uint). */
async function callWord(relayer, signature) {
  const selector = '0x' + keccak256Hex(utf8(signature)).slice(0, 8);
  const word = String(await relayer.callView(selector)).replace(/^0x/, '').padStart(64, '0');
  return word.slice(-64);
}

async function callAddressView(relayer, signature) {
  return '0x' + (await callWord(relayer, signature)).slice(-40).toLowerCase();
}

/** Pre-game: optional setValidators → host open() → player1 join(); returns the EVM session context. */
export async function evmPreGame(evm, descriptor) {
  const descriptorJson = descriptorFromJson(descriptorToJson(descriptor));
  const sortedMiners = [...descriptorJson.miners].sort((a, b) => a.id - b.id);
  const host = new EvmRelayer({ rpcUrl: evm.rpcUrl, contract: evm.contract, privateKey: evm.hostKey });
  const player1 = host.withKey(evm.player1Key);
  const relayer = host.withKey(evm.relayerKey);
  const owner = evm.ownerKey ? host.withKey(evm.ownerKey) : null;
  assert(host.address !== player1.address, `EVM host ${host.address} and player1 ${player1.address} are distinct accounts`);

  const chainId = await host.resolveChainId();
  console.log(`  info - EVM chainId=${chainId} contract=${host.contract} host=${host.address} player1=${player1.address} relayer=${relayer.address}`);
  const challengeWindow = BigInt('0x' + await callWord(host, 'challengeWindow()'));
  if (challengeWindow !== 0n) {
    throw new Error(`EVM contract challengeWindow=${challengeWindow} != 0; --evm expects a one-phase settle contract (setChallengeConfig(0, 0) as owner first)`);
  }

  let valEpoch = await host.getValEpoch();
  if (owner) {
    const nextValidators = sortedMiners.map((m) => m.settleAddress);
    const tx = await owner.setValidators(nextValidators, { timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
    assert(receiptHasEvent(tx.receipt, host.contract, TOPIC.ValidatorsChanged),
      `EVM owner setValidators([${nextValidators.map((v) => v.slice(0, 8) + '…').join(', ')}]) emitted ValidatorsChanged (tx ${tx.hash.slice(0, 14)}…)`);
    const nextEpoch = await host.getValEpoch();
    assert(nextEpoch === valEpoch + 1, `EVM valEpoch advanced ${valEpoch} -> ${nextEpoch}`);
    valEpoch = nextEpoch;
  }
  const validators = await Promise.all([0, 1, 2, 3].map((i) => host.getValidator(valEpoch, i)));
  assert(validators.every((v) => /^0x[0-9a-f]{40}$/.test(v) && !/^0x0{40}$/.test(v)),
    `EVM validators[${valEpoch}] = ${validators.map((v) => v.slice(0, 10) + '…').join(', ')}`);

  // Validator signing keys: default = room-chain dev settle keys (they match descriptor
  // miners[].settleAddress, which --evm-owner-key just registered); override with
  // --evm-validator-keys for an externally configured validator set.
  const candidates = evm.validatorKeysRaw
    ? evm.validatorKeysRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [0, 1, 2, 3].map((id) => descriptor.settleKeyForMiner(id).privateKeyHex);
  const validatorKeys = [];
  for (const key of candidates) {
    const addr = addressFromPrivateKey(key);
    if (validators.includes(addr) && !validatorKeys.some((k) => addressFromPrivateKey(k) === addr)) validatorKeys.push(key);
  }
  assert(validatorKeys.length >= 3,
    `EVM has ${validatorKeys.length}/4 signing keys matching on-chain validators (quorum 3)`
    + (validatorKeys.length < 3 ? ' — pass --evm-owner-key to register miners[].settleAddress, or --evm-validator-keys for external validators' : ''));

  const sid = descriptorJson.sessionIdHex;
  // v4 multi-seat: 2 human seats (host seat 0, player1 seat 1) + 6 empty seats, stake 0
  // (playerPool = 0, matching the legacy Duel prize = 0 E2E path).
  const openParams = buildOpenParams({
    descriptor: descriptorJson,
    hostAddress: host.address,
    player1: player1.address,
    ttlSecs: evm.ttlSecs,
    rewardScale: evm.rewardScale,
  });
  const expectedSeats = [host.address, player1.address, ...new Array(6).fill(ZERO_ADDRESS)];
  assert(JSON.stringify(openParams.seatWallets) === JSON.stringify(expectedSeats),
    `EVM v4 seatWallets = [host, player1, 0×6] (humanCount=2, stakePerPlayer=${openParams.stakePerPlayer})`);
  const treasuryAddr = await callAddressView(host, 'treasury()');
  const beforeCredits = await Promise.all(validators.map((a) => host.getCredit(a)));
  const hostCreditBefore = await host.getCredit(host.address);
  const player1CreditBefore = await host.getCredit(player1.address);
  const treasuryBefore = await host.getCredit(treasuryAddr);

  // Points-escrow mode: open/join debit spendable points. The owner faucet mints enough demo
  // points for the host and player1; without --evm-owner-key the accounts must be pre-funded.
  if (owner) {
    const mintHost = openValue(openParams) + 1000000n;
    const mintPlayer1 = openParams.stakePerPlayer + openParams.feeJoin + 1000000n;
    await owner.mintPoints(host.address, mintHost, { timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
    await owner.mintPoints(player1.address, mintPlayer1, { timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
  }
  const hostPoints = await host.getPoints(host.address);
  const player1Points = await player1.getPoints(player1.address);
  assert(hostPoints >= openValue(openParams),
    `EVM host has ${hostPoints} spendable points >= open cost ${openValue(openParams)} (rewardBudget + stakePerPlayer + feeCreate)`);
  assert(player1Points >= openParams.stakePerPlayer + openParams.feeJoin,
    `EVM player1 has ${player1Points} spendable points >= stakePerPlayer ${openParams.stakePerPlayer} + feeJoin ${openParams.feeJoin}`);
  const hostPointsBeforeOpen = hostPoints;
  const player1PointsBeforeJoin = player1Points;

  const openTx = await host.openSession(openParams, { timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
  assert(receiptHasEvent(openTx.receipt, host.contract, TOPIC.SessionOpened),
    `EVM host open(sid=${sid.slice(0, 8)}…, budget=${openParams.rewardBudget} points, stake=${openParams.stakePerPlayer}, fees=${openParams.feeCreate}/${openParams.feeJoin}) emitted SessionOpened (tx ${openTx.hash.slice(0, 14)}…)`);
  let sess = await readSession(host, sid);
  assert(sess.state === 1 && sess.joinedMask === 1n && sess.nonzeroMask === 0b11n,
    `EVM getSession after open: state=Opened, joinedMask=0b01, nonzeroMask=0b11, seatWallets[0..1] match host/player1`);
  assert(sess.seatWallets[0] === host.address && sess.seatWallets[1] === player1.address
    && sess.seatWallets.slice(2).every((a) => a === ZERO_ADDRESS),
    'EVM getSession seatWallets = [host, player1, 0×6]');
  assert(sess.playerPool === 0n && sess.stakePerPlayer === openParams.stakePerPlayer
    && sess.feeCreate === openParams.feeCreate && sess.feeJoin === openParams.feeJoin,
    `EVM getSession params: stakePerPlayer=${sess.stakePerPlayer}, playerPool=${sess.playerPool}, fees=${sess.feeCreate}/${sess.feeJoin}`);
  let escrow = await host.getEscrow(sid);
  assert(escrow === openValue(openParams), `EVM escrow after open = ${escrow} points (rewardBudget + stakePerPlayer + feeCreate)`);
  assert((await host.getPoints(host.address)) === hostPointsBeforeOpen - openValue(openParams),
    `EVM host spendable points debited by ${openValue(openParams)} == open escrow`);

  const joinTx = await player1.joinSession({ sid }, { timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
  assert(receiptHasEvent(joinTx.receipt, host.contract, TOPIC.SessionJoined),
    `EVM player1 join(${sid.slice(0, 8)}…) emitted SessionJoined (tx ${joinTx.hash.slice(0, 14)}…)`);
  sess = await readSession(host, sid);
  assert(sess.state === 2 && sess.joinedMask === 0b11n,
    'EVM getSession after join: state=Active (2), joinedMask=0b11');
  assert(sess.playerPool === openParams.stakePerPlayer * 2n,
    `EVM getSession playerPool=${sess.playerPool} == 2 * stakePerPlayer (${openParams.stakePerPlayer})`);
  escrow = await host.getEscrow(sid);
  assert(escrow === openValue(openParams) + openParams.stakePerPlayer + openParams.feeJoin,
    `EVM escrow after join = ${escrow} points (rewardBudget + playerPool + feeCreate + feeJoin)`);
  assert((await player1.getPoints(player1.address)) === player1PointsBeforeJoin - openParams.stakePerPlayer - openParams.feeJoin,
    `EVM player1 spendable points debited by stakePerPlayer ${openParams.stakePerPlayer} + feeJoin ${openParams.feeJoin}`);

  return {
    descriptorJson, host, player1, relayer, chainId, valEpoch, validators, validatorKeys,
    beforeCredits, hostCreditBefore, player1CreditBefore, treasuryAddr, treasuryBefore,
    openParams, escrowActive: escrow, openTx, joinTx,
  };
}

/**
 * Browser signing panel: the page builds its own settlement digest from the finished duel,
 * signs it with the local miner's dev-only settlement key, and exports digest+sig JSON;
 * Node re-verifies the signature and compares the digest with the relayer's.
 */
export async function checkBrowserSigningPanel(pages, state, evmResult) {
  const contract = state.relayer.contract;
  let picked = null;
  let info = null;
  await waitFor(async () => {
    for (const pg of pages) {
      const got = await pg.eval(`(() => {
        const app = window.__p2pApp;
        const panel = document.getElementById('evm-settlement');
        const st = app && app.chain ? app.chain.stats() : null;
        return {
          hasPanel: !!panel,
          hidden: panel ? panel.classList.contains('hidden') : null,
          localMinerId: st ? st.localMinerId : null,
          settleAddress: app && app.chain && app.chain.descriptor && st && Number.isInteger(st.localMinerId)
            ? app.chain.descriptor.settleAddressForMiner(st.localMinerId) : null,
        };
      })()`);
      if (got.hasPanel && got.hidden === false && Number.isInteger(got.localMinerId)) {
        picked = pg;
        info = got;
        return true;
      }
    }
    return false;
  }, { timeout: 8000, interval: 200, label: 'visible browser signing panel' });
  assert(!!picked, 'browser EVM settlement panel is visible after the duel on a miner page');
  assert(info.localMinerId >= 0 && info.localMinerId < 4 && /^0x[0-9a-f]{40}$/i.test(info.settleAddress || ''),
    `browser signing panel shows local miner #${info.localMinerId} (${String(info.settleAddress).slice(0, 10)}…)`);

  await picked.eval(`(() => {
    document.getElementById('evm-chain-id').value = '${Number(state.chainId)}';
    document.getElementById('evm-contract').value = '${contract}';
    document.getElementById('evm-generate').click();
    return true;
  })()`);
  const digest = await picked.waitFor(`(() => {
    const s = window.__p2pApp && window.__p2pApp._evmSettlement;
    return s && s.bundle ? s.bundle.digest : null;
  })()`, 'browser settlement digest', 8000);
  assert(digest === evmResult.digest,
    `browser settlement panel digest ${digest.slice(0, 18)}… == Node relayer digest ${evmResult.digest.slice(0, 18)}…`);

  await picked.eval(`(() => { document.getElementById('evm-sign').click(); return true; })()`);
  const signer = String(info.settleAddress).toLowerCase();
  const sig = await picked.waitFor(`(() => {
    const s = window.__p2pApp && window.__p2pApp._evmSettlement;
    return s && s.sigs ? (s.sigs['${signer}'] || null) : null;
  })()`, 'browser settlement signature', 8000);
  assert(/^0x[0-9a-f]{130}$/.test(sig), `browser signing panel produced a canonical 65-byte signature (${sig.slice(0, 14)}…)`);
  assert(verifyDigest(info.settleAddress, digest, sig) === true,
    `browser signature verifies against miner #${info.localMinerId} settleAddress ${info.settleAddress.slice(0, 10)}…`);

  const exported = await picked.eval(`(() => {
    const out = document.getElementById('evm-out');
    return out ? out.value : '';
  })()`);
  let parsed = null;
  try { parsed = JSON.parse(exported); } catch { parsed = null; }
  assert(!!(parsed && parsed.digest === digest && parsed.contract === contract.toLowerCase()
    && parsed.sigs && parsed.sigs[signer] === sig),
    'browser signing panel exports JSON with digest, contract and collected signature');
}

/** Post-game: browser payload → Settlement → validator sigs → settle() → assert payouts/events. */
export async function evmPostGame(evm, state, payload, stateRootHex) {
  const { host, player1, relayer, validators, validatorKeys, descriptorJson } = state;
  assert(typeof stateRootHex === 'string' && /^[0-9a-f]{64}$/.test(stateRootHex),
    `EVM settlement stateRoot ${String(stateRootHex).slice(0, 16)}… is the 64-hex page tip state root`);
  const settlement = buildEvmSettlement({
    descriptor: descriptorJson,
    settlement: payload,
    stateRoot: stateRootHex,
    rewardScale: evm.rewardScale,
  });
  const res = await relayer.settleFromPayload({
    descriptor: descriptorJson,
    payload,
    stateRoot: stateRootHex,
    rewardScale: evm.rewardScale,
    validatorKeys,
    timeoutMs: evm.timeoutMs,
    pollMs: evm.pollMs,
  });
  const digestHex = bytesToHex(settlementDigest({ chainId: state.chainId, contract: relayer.contract, settlement }));
  assert(res.digest === '0x' + digestHex,
    `EVM settle() digest ${res.digest.slice(0, 18)}… matches local settlementDigest(chainId=${state.chainId}, contract)`);
  assert(res.sigs.length === res.signers.length && res.signers.length >= 3
    && res.sigs.every((s) => /^0x[0-9a-f]{130}$/.test(s))
    && res.signers.every((s) => validators.includes(s)),
    `EVM settle() carries ${res.signers.length}/4 canonical 65-byte validator signatures (${res.signers.map((s) => s.slice(0, 8) + '…').join(', ')})`);
  assert(res.receipt && BigInt(res.receipt.status) === 1n,
    `EVM settle() confirmed status=1 (tx ${res.hash.slice(0, 14)}…, gasUsed=${BigInt(res.receipt.gasUsed).toString()})`);
  assert(receiptHasEvent(res.receipt, relayer.contract, TOPIC.SessionSettled),
    `EVM settle() emitted SessionSettled(lastEpoch=${settlement.lastEpoch}, result=${settlement.result}, winner=${settlement.winner})`);
  const settledSession = await readSession(host, settlement.sessionId);
  assert(settledSession.state === 4 && settledSession.playerPool === settlement.prize
    && settledSession.pendingDigest === '0x' + '00'.repeat(32),
    `EVM getSession after settle: state=Settled (4), playerPool=${settledSession.playerPool} == prize ${settlement.prize}`);

  const expectedRewards = settlement.rewards;
  const rewardSum = expectedRewards.reduce((a, b) => a + b, 0n);
  const creditsAfter = await Promise.all(validators.map((a) => host.getCredit(a)));
  for (let i = 0; i < 4; i += 1) {
    assert(creditsAfter[i] - state.beforeCredits[i] === expectedRewards[i],
      `EVM validators[${state.valEpoch}][${i}] ${validators[i].slice(0, 10)}… credit +${creditsAfter[i] - state.beforeCredits[i]} == rewards[${i}] ${expectedRewards[i]}`);
  }
  const fee = settlement.totalFee;
  const hostCreditAfter = await host.getCredit(host.address);
  const expectedRefund = state.escrowActive - rewardSum - settlement.prize - fee;
  assert(hostCreditAfter - state.hostCreditBefore === expectedRefund,
    `EVM host credit +${hostCreditAfter - state.hostCreditBefore} == escrow ${state.escrowActive} - rewards ${rewardSum} - playerPool prize ${settlement.prize} - fee ${fee}`);
  const treasuryAfter = await host.getCredit(state.treasuryAddr);
  assert(treasuryAfter - state.treasuryBefore === fee,
    `EVM treasury ${state.treasuryAddr.slice(0, 10)}… credit +${treasuryAfter - state.treasuryBefore} == totalFee ${fee}`);
  const player1CreditAfter = await host.getCredit(player1.address);
  assert(player1CreditAfter - state.player1CreditBefore === settlement.prize,
    `EVM player1 (seat 1) credit +${player1CreditAfter - state.player1CreditBefore} == playerPool prize ${settlement.prize}`);
  const credited = expectedRewards.reduce((a, b) => a + b, 0n)
    + (hostCreditAfter - state.hostCreditBefore)
    + (treasuryAfter - state.treasuryBefore)
    + (player1CreditAfter - state.player1CreditBefore);
  assert(credited === state.escrowActive,
    `EVM credits conserved: Σvalidators ${rewardSum} + host ${hostCreditAfter - state.hostCreditBefore} + treasury ${fee} + player1 ${settlement.prize} == escrow ${state.escrowActive}`);

  // A second settle for the same sid must be rejected by the contract (state Settled).
  const settleData = encodeSettleCalldata({ sid: settlement.sessionId, settlement, sigs: res.sigs });
  let rejectedErr = null;
  try {
    await relayer.estimateGas({ data: settleData, value: 0n });
  } catch (err) {
    rejectedErr = err;
  }
  assert(!!rejectedErr,
    `EVM replay settle(sid) is rejected on-chain (${rejectedErr ? String(rejectedErr.message).slice(0, 72) : 'unexpectedly accepted'})`);

  // Claim: withdraw() moves credit -> spendable points (no ETH/asset leaves the contract).
  assert(hostCreditAfter > 0n, `EVM host has claimable credit ${hostCreditAfter} points`);
  const hostPointsBeforeWithdraw = await host.getPoints(host.address);
  const withdrawTx = await host.withdraw({ timeoutMs: evm.timeoutMs, pollMs: evm.pollMs });
  assert(receiptHasEvent(withdrawTx.receipt, host.contract, TOPIC.Withdrawn),
    `EVM host withdraw() emitted Withdrawn (tx ${withdrawTx.hash.slice(0, 14)}…)`);
  assert((await host.getCredit(host.address)) === 0n, 'EVM host credit is 0 after withdraw');
  const hostPointsAfterWithdraw = await host.getPoints(host.address);
  assert(hostPointsAfterWithdraw - hostPointsBeforeWithdraw === hostCreditAfter,
    `EVM host spendable points +${hostPointsAfterWithdraw - hostPointsBeforeWithdraw} == claimed credit ${hostCreditAfter}`);

  return {
    settlement,
    settleTx: res.hash,
    settleGasUsed: BigInt(res.receipt.gasUsed),
    digest: res.digest,
    signers: res.signers,
    rewardSum,
    expectedRefund,
    fee,
    withdrawTx: withdrawTx.hash,
  };
}
