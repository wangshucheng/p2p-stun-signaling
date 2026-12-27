// v4 multi-seat PummelSettlement stage for scripts/e2e-chain-evm-local.mjs:
// non-zero stakePerPlayer playerPool across humanCount=2/3 multi-seat sessions covering
//   M1: partial join stays Opened, all join -> Active, normal human seat-2 winner takes pool
//   M2: bot/empty seat winner (seat 2 wallet = 0) refunds every joined human stakePerPlayer
//   M3: draw result=2 winner=255 refunds joined stakes (+ on-chain BadWinner reject for winner!=255)
//   M4: audit-freeze settle (result=1, winner=255) -> Frozen, no payout, non-arbiter resolveFrozen
//       rejected, arbiter resolveFrozen(bytes16,uint128[4],uint8) distributes pool + rewards
// Every path asserts exact per-recipient credit deltas and escrow conservation, plus
// EvmRelayer.settleSession getSession precheck running for real before each settle tx.
import crypto from 'node:crypto';
import { EvmRelayer, signSettlement, buildOpenParams, openValue } from '../../src/chain/evm-relayer.js';
import { encodeSettleCalldata, encodeResolveFrozenCalldata } from '../../src/chain/evm-tx.js';
import { EVM_EVENT_TOPICS } from '../../src/chain/evm-indexer.js';
import { addressFromPrivateKey } from '../../src/chain/secp256k1.js';

const ZERO = '0x0000000000000000000000000000000000000000';
const TX_OPTS = { pollMs: 40, timeoutMs: 20000 };

function popcountBig(n) {
  let m = BigInt(n);
  let c = 0;
  while (m > 0n) { if (m & 1n) c += 1; m >>= 1n; }
  return c;
}

export async function runEvmMultiSeatV4({
  rpcUrl,
  contract,
  chainId = 31337,
  ownerKey,
  relayerKey,
  humanKeys,
  validatorKeys,
}) {
  if (!Array.isArray(humanKeys) || humanKeys.length !== 3) throw new Error('multi-seat stage needs 3 human keys');
  if (!Array.isArray(validatorKeys) || validatorKeys.length !== 4) throw new Error('multi-seat stage needs 4 validator keys');

  let count = 0;
  const ok = (cond, msg) => {
    count += 1;
    if (!cond) throw new Error(`[multiseat-v4] ASSERT FAILED: ${msg}`);
    console.log('  ok - ' + msg);
  };
  const eqBig = (got, want, msg) => ok(BigInt(got) === BigInt(want), `${msg} (got ${got}, want ${want})`);

  const owner = new EvmRelayer({ rpcUrl, contract, privateKey: ownerKey, chainId });
  const submitter = new EvmRelayer({ rpcUrl, contract, privateKey: relayerKey, chainId });
  const humans = humanKeys.map((key) => new EvmRelayer({ rpcUrl, contract, privateKey: key, chainId }));
  const humanAddrs = humans.map((r) => r.address.toLowerCase());
  const validatorAddrs = validatorKeys.map((k) => addressFromPrivateKey(k).toLowerCase());
  const treasury = (await owner.getTreasury()).toLowerCase();

  const valEpochBefore = await owner.getValEpoch();
  await owner.setValidators(validatorAddrs, TX_OPTS);
  await owner.setChallengeConfig({ window: 0, bond: 0 }, TX_OPTS);
  eqBig(await owner.getValEpoch(), valEpochBefore + 1, 'multi-seat setValidators advanced valEpoch by +1');
  const pointsBeforeMint = [];
  for (const h of humans) pointsBeforeMint.push(await h.getPoints(h.address));
  for (const h of humans) await owner.mintPoints(h.address, 2_000_000n, TX_OPTS);
  const mintedDeltas = [];
  for (let i = 0; i < humans.length; i += 1) mintedDeltas.push((await humans[i].getPoints(humans[i].address)) - pointsBeforeMint[i]);
  ok(mintedDeltas.every((d) => d === 2_000_000n), 'owner faucet minted +2,000,000 spendable points to each of the 3 human seat wallets');

  const involvedUniverse = [...new Set([...humanAddrs, ...validatorAddrs, treasury, humanAddrs[0]])];
  const snapCredits = async (addrs) => {
    const out = new Map();
    for (const a of addrs) out.set(a.toLowerCase(), await owner.getCredit(a));
    return out;
  };
  const diffCredits = (after, before) => {
    const d = new Map();
    for (const [k, v] of after) d.set(k, v - (before.get(k) || 0n));
    return d;
  };

  const openAndJoin = async (label, { seats, stake, budget, partialCheck = false }) => {
    const sid = crypto.randomBytes(16).toString('hex');
    const humanCount = seats.filter((a) => a.toLowerCase() !== ZERO).length;
    const openParams = buildOpenParams({
      descriptor: { sessionIdHex: sid, rulesHash: 'aa'.repeat(32), genesisHashHex: 'bb'.repeat(32), params: { rewardPerEpoch: 0 } },
      seatWallets: seats,
      rewardBudget: budget,
      stakePerPlayer: stake,
      feeCreate: 10n,
      feeJoin: 5n,
      ttlSecs: 3600,
    });
    const h0 = humans[0];
    const pointsBeforeOpen = await h0.getPoints(h0.address);
    await h0.openSession(openParams, TX_OPTS);
    const afterOpenPts = await h0.getPoints(h0.address);
    eqBig(pointsBeforeOpen - afterOpenPts, openValue(openParams), `${label} open debits host rewardBudget + stake + feeCreate from points`);
    let sess = await owner.getSession(sid);
    ok(sess.state === 1 && sess.playerPool === stake, `${label} after open: state=Opened(1), playerPool=stakePerPlayer=${stake}`);

    let seatIdx = 1;
    for (const r of humans.slice(1)) {
      if (seatIdx >= seats.length || seats[seatIdx].toLowerCase() === ZERO) break;
      const beforeP = await r.getPoints(r.address);
      await r.joinSession({ sid }, TX_OPTS);
      const afterP = await r.getPoints(r.address);
      eqBig(beforeP - afterP, stake + 5n, `${label} seat ${seatIdx} join debits stakePerPlayer + feeJoin (${stake}+5)`);
      sess = await owner.getSession(sid);
      seatIdx += 1;
      if (partialCheck && seatIdx < humanCount) {
        ok(sess.state === 1, `${label} partial join (joined < humanCount) remains Opened, playerPool=${sess.playerPool}`);
      }
    }
    ok(sess.state === 2 && sess.playerPool === BigInt(humanCount) * stake,
      `${label} all ${humanCount} humans joined -> Active(2), playerPool=${sess.playerPool} == humanCount*stake`);
    return { sid, sess, openParams };
  };

  const makeSettlement = (sid, { result, winner, rewards, prize, totalFee, lastEpoch = 17 }) => ({
    sessionId: sid,
    lastEpoch,
    lastBlockHash: '11'.repeat(32),
    stateRoot: '22'.repeat(32),
    headerRoot: '33'.repeat(32),
    rewards: rewards.map((x) => BigInt(x)),
    prize: BigInt(prize),
    totalFee: BigInt(totalFee),
    winner,
    result,
  });

  // Computes the exact on-chain _payout map (validators + treasury fee + _payoutPlayerPool + host unused budget).
  const expectedPayoutDeltas = (sess, rewards, winner) => {
    const d = new Map();
    const add = (addr, amt) => {
      const k = addr.toLowerCase();
      d.set(k, (d.get(k) || 0n) + BigInt(amt));
    };
    for (let i = 0; i < 4; i += 1) if (rewards[i]) add(validatorAddrs[i], rewards[i]);
    const joinedPop = BigInt(popcountBig(sess.joinedMask));
    const feeTotal = sess.feeCreate + (joinedPop - 1n) * sess.feeJoin;
    add(treasury, feeTotal);
    let poolPaidToSeat = false;
    if (winner <= 7) {
      const w = sess.seatWallets[winner].toLowerCase();
      if (w !== ZERO && ((sess.joinedMask >> BigInt(winner)) & 1n) === 1n) {
        add(w, sess.playerPool);
        poolPaidToSeat = true;
      }
    }
    if (!poolPaidToSeat) {
      for (let i = 0; i < 8; i += 1) {
        const w = sess.seatWallets[i].toLowerCase();
        if (w !== ZERO && ((sess.joinedMask >> BigInt(i)) & 1n) === 1n) add(w, sess.stakePerPlayer);
      }
    }
    const rewardSum = rewards.reduce((a, b) => a + BigInt(b), 0n);
    add(sess.host, sess.rewardBudget - rewardSum);
    return { d, feeTotal, rewardSum };
  };

  const matchesFullDelta = (watch, actualDelta, expected) => {
    for (const addr of watch) {
      const k = addr.toLowerCase();
      if ((actualDelta.get(k) || 0n) !== (expected.get(k) || 0n)) return false;
    }
    let sumActual = 0n;
    let sumExpected = 0n;
    for (const v of actualDelta.values()) sumActual += v;
    for (const v of expected.values()) sumExpected += v;
    return sumActual === sumExpected;
  };

  const assertPayout = async (label, { sid, sessBefore, escrowBefore, rewards, winner, specific = [] }) => {
    const watch = [...new Set([...involvedUniverse, sessBefore.host.toLowerCase(), ...sessBefore.seatWallets.map((a) => a.toLowerCase())])];
    const before = await snapCredits(watch);
    const signed = signSettlement({ chainId, contract, settlement: sessBefore._settlement, validatorKeys: validatorKeys.slice(0, 3) });
    const tx = await submitter.settleSession({ sid, settlement: sessBefore._settlement, sigs: signed.sigs }, TX_OPTS);
    ok(BigInt(tx.receipt.status) === 1n, `${label} settle tx confirmed with 3-of-4 validator sigs (precheck passed)`);
    const after = await snapCredits(watch);
    const actualDelta = diffCredits(after, before);
    const { d: expected, feeTotal, rewardSum } = expectedPayoutDeltas(sessBefore, rewards, winner);
    let sumExpected = 0n;
    for (const v of expected.values()) sumExpected += v;
    eqBig(sumExpected, escrowBefore, `${label} payout conserves escrow: Σ all recipient deltas == escrowOf ${escrowBefore}`);
    ok(matchesFullDelta(watch, actualDelta, expected), `${label} every watched account credit delta (incl. 0-reward validators) matches contract _payout (fee=${feeTotal}, rewards=${rewardSum})`);
    for (const s of specific) {
      eqBig(actualDelta.get(s.addr.toLowerCase()) || 0n, s.amount, `${label} ${s.label}`);
    }
    const sessAfter = await owner.getSession(sid);
    ok(sessAfter.state === 4, `${label} session state == Settled(4)`);
    return signed;
  };

  const attachSettlement = (sess, set) => ({ ...sess, _settlement: set });

  // ---- M1: humanCount=3 partial join + normal human winner at seat 2 ----
  console.log('--- [multiseat-v4] M1: humanCount=3 multi-seat open/join, normal winner seat 2 ---');
  {
    const seats = [humanAddrs[0], humanAddrs[1], humanAddrs[2], ...new Array(5).fill(ZERO)];
    const ctx = await openAndJoin('M1', { seats, stake: 50n, budget: 4000n, partialCheck: true });
    const rewards = [120n, 80n, 200n, 0n]; // sum 400
    const totalFee = 20n; // 10 + (3-1)*5
    const set = makeSettlement(ctx.sid, { result: 0, winner: 2, rewards, prize: ctx.sess.playerPool, totalFee });
    await assertPayout('M1', {
      sid: ctx.sid, sessBefore: attachSettlement(ctx.sess, set), escrowBefore: await owner.getEscrow(ctx.sid),
      rewards, winner: 2,
      specific: [
        { addr: humanAddrs[2], amount: ctx.sess.playerPool, label: 'seat-2 wallet receives full playerPool 150 (not host/seat-0)' },
        { addr: humanAddrs[1], amount: 0n, label: 'non-winner seat-1 human credit unchanged' },
      ],
    });
  }

  // ---- M2: bot/empty seat winner refunds every joined human stakePerPlayer ----
  console.log('--- [multiseat-v4] M2: bot/empty seat winner (winner=2, seatWallets[2]=0) refunds humans ---');
  {
    const seats = [humanAddrs[0], humanAddrs[1], ...new Array(6).fill(ZERO)];
    const ctx = await openAndJoin('M2', { seats, stake: 50n, budget: 2000n });
    const rewards = [50n, 50n, 50n, 50n]; // sum 200
    const set = makeSettlement(ctx.sid, { result: 0, winner: 2, rewards, prize: ctx.sess.playerPool, totalFee: 15n });
    await assertPayout('M2', {
      sid: ctx.sid, sessBefore: attachSettlement(ctx.sess, set), escrowBefore: await owner.getEscrow(ctx.sid),
      rewards, winner: 2,
      specific: [
        { addr: humanAddrs[1], amount: 50n, label: 'human seat-1 refunded exactly stakePerPlayer 50 (no prize to bot)' },
        { addr: humanAddrs[0], amount: (2000n - 200n) + 50n, label: 'host credited unused budget 1800 + own stake refund 50' },
      ],
    });
  }

  // ---- M3: draw result=2 winner=255 refunds stakes; bad winner rejected on-chain ----
  console.log('--- [multiseat-v4] M3: draw result=2 winner=255 refund path ---');
  {
    const seats = [humanAddrs[0], humanAddrs[1], ...new Array(6).fill(ZERO)];
    const ctx = await openAndJoin('M3', { seats, stake: 50n, budget: 1500n });
    const rewards = [40n, 40n, 40n, 40n]; // sum 160
    const badSet = makeSettlement(ctx.sid, { result: 2, winner: 1, rewards, prize: ctx.sess.playerPool, totalFee: 15n });
    const badSigned = signSettlement({ chainId, contract, settlement: badSet, validatorKeys: validatorKeys.slice(0, 3) });
    let badReverted = false;
    try {
      await submitter.estimateGas({ data: encodeSettleCalldata({ sid: ctx.sid, settlement: badSet, sigs: badSigned.sigs }), value: 0n });
    } catch { badReverted = true; }
    ok(badReverted, 'M3 draw with winner!=255 reverts on-chain (BadWinner) at estimateGas without broadcasting');

    const set = makeSettlement(ctx.sid, { result: 2, winner: 255, rewards, prize: ctx.sess.playerPool, totalFee: 15n });
    await assertPayout('M3', {
      sid: ctx.sid, sessBefore: attachSettlement(ctx.sess, set), escrowBefore: await owner.getEscrow(ctx.sid),
      rewards, winner: 255,
      specific: [
        { addr: humanAddrs[1], amount: 50n, label: 'draw refunds human seat-1 stake 50' },
        { addr: humanAddrs[0], amount: (1500n - 160n) + 50n, label: 'draw host credited unused budget + own stake refund' },
      ],
    });
  }

  // ---- M4: audit-freeze settle -> Frozen -> arbiter resolveFrozen payout ----
  console.log('--- [multiseat-v4] M4: settle result=1 audit freeze -> Frozen -> arbiter resolveFrozen ---');
  {
    const seats = [humanAddrs[0], humanAddrs[1], humanAddrs[2], ...new Array(5).fill(ZERO)];
    const ctx = await openAndJoin('M4', { seats, stake: 50n, budget: 3000n });
    const watch = [...new Set([...involvedUniverse, ...humanAddrs])];
    const creditsBeforeFreeze = await snapCredits(watch);
    const freezeRewards = [30n, 30n, 30n, 30n]; // sum 120
    const freezeSet = makeSettlement(ctx.sid, { result: 1, winner: 255, rewards: freezeRewards, prize: ctx.sess.playerPool, totalFee: 20n });
    const freezeSigned = signSettlement({ chainId, contract, settlement: freezeSet, validatorKeys: validatorKeys.slice(0, 3) });
    await submitter.settleSession({ sid: ctx.sid, settlement: freezeSet, sigs: freezeSigned.sigs }, TX_OPTS);
    const frozenSess = await owner.getSession(ctx.sid);
    ok(frozenSess.state === 5, 'M4 settle result=1 moves session to Frozen(5) (not Settled)');
    ok(frozenSess.pendingDigest === freezeSigned.digest, 'M4 Frozen session stores signed certificate pendingDigest');
    const creditsAfterFreeze = await snapCredits(watch);
    const frozenDelta = diffCredits(creditsAfterFreeze, creditsBeforeFreeze);
    ok([...frozenDelta.values()].every((v) => v === 0n), 'M4 audit freeze pays no credits and holds escrow for arbiter');

    // Non-arbiter resolveFrozen must revert at estimateGas.
    let nonArbiterRejected = false;
    try {
      await submitter.estimateGas({ data: encodeResolveFrozenCalldata({ sid: ctx.sid, rewards: [10n, 0n, 0n, 0n], winner: 1 }), value: 0n });
    } catch { nonArbiterRejected = true; }
    ok(nonArbiterRejected, 'M4 non-arbiter resolveFrozen rejected on-chain (NotArbiter)');

    // Arbiter resolves with winner=seat 1 human: playerPool paid to seat 1 wallet, rewards in budget.
    const resolveRewards = [100n, 60n, 40n, 0n]; // sum 200
    const resolveSnapBefore = await snapCredits(watch);
    const frzTx = await owner.resolveFrozenSession({ sid: ctx.sid, rewards: resolveRewards, winner: 1 }, TX_OPTS);
    const hasFrozenResolved = (frzTx.receipt.logs || []).some((l) => l.address.toLowerCase() === contract.toLowerCase()
      && (l.topics || [])[0] && l.topics[0].toLowerCase() === EVM_EVENT_TOPICS.FrozenResolved.toLowerCase());
    ok(hasFrozenResolved, 'M4 arbiter resolveFrozen emits FrozenResolved event (v4 topic)');
    const frozenSessAfter = await owner.getSession(ctx.sid);
    ok(frozenSessAfter.state === 4, 'M4 session transitions Frozen -> Settled(4) after resolveFrozen');
    const resolveDelta = diffCredits(await snapCredits(watch), resolveSnapBefore);
    const sessForPayout = { ...frozenSess, rewardBudget: ctx.sess.rewardBudget };
    const { d: expectedRes } = expectedPayoutDeltas(sessForPayout, resolveRewards, 1);
    let sumRes = 0n;
    for (const v of expectedRes.values()) sumRes += v;
    eqBig(sumRes, await owner.getEscrow(ctx.sid), 'M4 resolveFrozen payout conserves full escrow');
    ok(matchesFullDelta(watch, resolveDelta, expectedRes), 'M4 resolveFrozen per-account credit deltas (incl. 0-reward validator) match arbiter split');
    eqBig(resolveDelta.get(humanAddrs[1]), 150n, 'M4 arbiter-chosen seat-1 wallet receives playerPool 150');
  }

  console.log(`[multiseat-v4] PASS — ${count} assertions`);
  return { count };
}
