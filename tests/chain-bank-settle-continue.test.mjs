import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { blake3 } from '../src/chain/blake3.js';
import { signBytes } from '../src/chain/keys.js';
import { signFeeRecord, encodeGenesisPreimage } from '../src/chain/protocol.js';
import { createPartyEngine, serializePartyState, deserializePartyState, partyStateRoot } from '../src/chain/party-engine.js';
import { totalLedgerValueV4 } from './chain-ledger-party-helpers.mjs';
import { assembleGenesisFields } from '../src/server/chain-bank.js';
import { mockDeterministicRandom } from './chain-bank-helpers.mjs';
import {
  makeTmpDir, makeClock, makeIdentities, makeBank, makeLadder, minerKeys, chainKeyPair, buildPartyChain,
} from './chain-bank-helpers.mjs';

function signFeeFor(chainKey, sessionIdHex, pid, kind, amount, nonce) {
  const rec = signFeeRecord({
    sessionId: hexToBytes(sessionIdHex), pubkey: chainKey.publicKey, playerId: pid, kind, amount: BigInt(amount), nonce,
  }, (m) => signBytes(chainKey.privateKey, m));
  return bytesToHex(rec.bytes);
}

/**
 * Sets up bank + identities + bound keys + optional ladder, then activates one party session.
 * humanCount humans sit in seats 0..R-1 (host = accounts[0]), `botCount` bots follow.
 */
function setupSession(t, { humanCount = 3, botCount = 1, settings = { boardId: 'town', trophiesToWin: 1 }, profile = 'online', ladderMinMatchMs = 0, withLadder = true, roomId = 'room-1', minerSeedBase = 60, pendingOnly = false } = {}) {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, humanCount + 1);
  const ladder = withLadder ? makeLadder(dir, clock) : null;
  const roomEvents = [];
  const bank = makeBank({
    dir, clock, identity, ladder, ladderCfg: { minMatchMs: ladderMinMatchMs },
    onRoomEvent: (rid, type, payload) => roomEvents.push({ rid, type, payload }),
  });
  const chainKeys = [];
  for (let i = 0; i < humanCount; i += 1) {
    const k = chainKeyPair(100 + i);
    chainKeys.push(k);
    bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: k.publicKeyHex });
  }
  const players = accounts.slice(0, humanCount);
  const peers = players.map((a, i) => ({ peerId: `peer-${i}`, playerId: a.playerId, role: 'player', name: a.name }));
  peers.push({ peerId: 'peer-spec', playerId: accounts[humanCount].playerId, role: 'spectator', name: accounts[humanCount].name });
  const others = players.slice(1).map((a) => a.playerId).sort();
  const seatPlayerIds = [players[0].playerId, ...others];
  const seatByPid = seatPlayerIds.map((pid) => players.find((a) => a.playerId === pid));
  const seatKeys = seatByPid.map((a) => chainKeys[players.indexOf(a)]);
  const req = bank.createSessionRequest({
    roomId, onlinePeers: peers, hostPlayerId: players[0].playerId, hostPeerId: 'peer-0',
    seatPlayerIds, botCount, settings, profile,
  });
  const sid = req.sessionIdHex;
  const mk = minerKeys(minerSeedBase);
  const slotByIndex = req.plan.feePlan;
  for (let id = 0; id < 4; id += 1) {
    const slot = req.minerSlots.find((m) => m.id === id);
    bank.submitMinerKey({ sessionIdHex: sid, peerId: slot.ownerPeerId, minerId: id, pubkeyHex: mk[id].publicKeyHex });
  }
  if (pendingOnly) {
    for (let pid = 0; pid < Math.min(1, R0(slotByIndex)); pid += 1) {
      const f = slotByIndex[pid];
      bank.submitFee({ sessionIdHex: sid, playerId: seatPlayerIds[pid], pid, feeRecordHex: signFeeFor(seatKeys[pid], sid, pid, f.kind, f.amount, f.nonce) });
    }
    return { dir, clock, bank, ladder, identity, accounts, players, seatPlayerIds, seatKeys, peers, roomId, sid, mk, req, roomEvents };
  }
  let last = null;
  for (let pid = 0; pid < R0(slotByIndex); pid += 1) {
    const f = slotByIndex[pid];
    last = bank.submitFee({ sessionIdHex: sid, playerId: seatPlayerIds[pid], pid, feeRecordHex: signFeeFor(seatKeys[pid], sid, pid, f.kind, f.amount, f.nonce) });
  }
  assert.equal(last.activated, true, 'last fee submission activates the session');
  return { dir, clock, bank, ladder, identity, accounts, players, seatPlayerIds, seatKeys, peers, roomId, sid, mk, req, roomEvents };
}

function R0(feePlan) { return feePlan.length; }

function balancesOf(bank, addrs) {
  return addrs.map((a) => bank.ledger.accounts.get(a)?.balance ?? null);
}

test('settle: tampered payloads / rewards / winnerSeat rejected with ledger untouched; valid settle pays pool + rewards + ladder once', (t) => {
  const s = setupSession(t, { botCount: 0 });
  const { bank, clock, sid, ladder, roomId } = s;
  const session = bank.ledger.sessions.get(sid);
  const R = session.plannedPubkeys.length;
  const chain = buildPartyChain({ session, minerKeyPairs: s.mk });
  assert.ok(chain.blocks.length >= 1);
  assert.equal(chain.lastEpoch, chain.blocks.length - 1);
  const evBefore = bank.ledger.events.length;
  const tracked = [bank.funderPubkey, ...session.plannedPubkeys, ...s.mk.map((k) => k.publicKeyHex)];
  const balBefore = balancesOf(bank, tracked);
  const totalBefore = totalLedgerValueV4(bank.ledger);
  const settle = (o = {}) => bank.settleSessionWithReplay({ sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks, ...o });
  // 1) tampered payloads
  const badBlocks = chain.blocks.map((b) => ({ ...b, payloadsHex: [...b.payloadsHex] }));
  const lastB = badBlocks[badBlocks.length - 1];
  const pIdx = lastB.payloadsHex.findIndex((h) => h.length > 2);
  const tamperIdx = pIdx >= 0 ? pIdx : 0;
  const pb = hexToBytes(lastB.payloadsHex[tamperIdx] || '');
  if (pb.length === 0) {
    lastB.payloadsHex[tamperIdx] = 'ff';
  } else {
    pb[pb.length - 1] ^= 0x01;
    lastB.payloadsHex[tamperIdx] = bytesToHex(pb);
  }
  assert.throws(() => settle({ blocks: badBlocks }), (e) => e.status === 400 && /^REPLAY_/.test(e.code));
  // 2) tampered rewards (+1 on first entry)
  const badRewards = chain.rewards.map((r) => ({ ...r }));
  badRewards[0].amount = (BigInt(badRewards[0].amount) + 1n).toString();
  assert.throws(() => settle({ rewards: badRewards }), (e) => e.status === 400 && e.code === 'REWARDS_MISMATCH');
  // missing reward entry
  assert.throws(() => settle({ rewards: chain.rewards.slice(0, -1) }), (e) => e.status === 400 && e.code === 'REWARDS_MISMATCH');
  // 3) same 3 miners sign a different winnerSeat
  const otherSeat = (chain.winnerSeat + 1) % session.seatCount;
  const badEnd = chain.buildEnd(chain.result, otherSeat, [0, 1, 2]);
  assert.throws(() => settle({ endBlockHex: badEnd }), (e) => e.status === 400 && e.code === 'WINNER_SEAT_REPLAY_MISMATCH');
  // 4) wrong block count (truncated chain)
  assert.throws(() => settle({ blocks: chain.blocks.slice(0, -1), endBlockHex: (() => { const e = { ...chain }; return e.buildEnd(chain.result, chain.winnerSeat); })() }), (e) => e.status === 400 && (e.code === 'CHAIN_DISCONTINUITY' || e.code === 'REPLAY_VERIFICATION_FAILED' || e.code === 'WINNER_SEAT_REPLAY_MISMATCH'));
  // ledger completely untouched by all rejected attempts
  assert.equal(bank.ledger.events.length, evBefore);
  assert.equal(bank.ledger.sessions.get(sid).status, 'active');
  assert.deepEqual(balancesOf(bank, tracked), balBefore);
  assert.equal(ladder.matches.size, 0);
  // 5) valid settle
  const res = settle();
  assert.equal(res.ok, true);
  assert.equal(res.duplicate, false);
  assert.equal(res.result, chain.result);
  assert.equal(res.winnerSeat, chain.winnerSeat);
  assert.equal(res.duplicate, false);
  assert.equal(res.session.status, 'settled');
  assert.equal(res.session.winnerSeat, chain.winnerSeat);
  assert.deepEqual(res.session.poolPayouts, res.settlement.poolPayouts);
  // Human winner takes the whole pool (150); otherwise everyone gets stake back
  const pool = 150n;
  if (chain.winnerSeat < R) {
    assert.deepEqual(res.settlement.poolPayouts, [{ pubkey: session.plannedPubkeys[chain.winnerSeat], amount: pool.toString() }]);
  } else {
    assert.equal(res.settlement.poolPayouts.length, R);
    assert.ok(res.settlement.poolPayouts.every((p) => p.amount === '50'));
  }
  assert.equal(bank.ledger.feesCollectedTotal, 10n, 'platform fee is the host feeCreate only');
  // rewards: sum of credits = totalReward = epochs * 2
  const totalReward = BigInt(res.settlement.totalReward);
  assert.equal(totalReward, BigInt(chain.lastEpoch + 1) * 2n);
  assert.equal(res.settlement.credits.reduce((a, c) => a + BigInt(c.amount), 0n), totalReward);
  for (const c of res.settlement.credits) {
    const expected = BigInt(chain.rewards.find((r) => r.minerId === c.minerId).amount);
    assert.equal(BigInt(c.amount), expected);
    assert.equal(bank.ledger.getAccount(c.pubkey).balance, expected);
  }
  // player balances: winner +150 (or everyone +50); funder got refund of unspent budget
  for (let i = 0; i < R; i += 1) {
    const pk = session.plannedPubkeys[i];
    const spent = BigInt(s.req.plan.feePlan[i].amount);
    const payout = res.settlement.poolPayouts.filter((p) => p.pubkey === pk).reduce((a, p) => a + BigInt(p.amount), 0n);
    assert.equal(bank.ledger.getAccount(pk).balance, 10000n - spent + payout);
  }
  const funderExpected = 100000000n - BigInt(R) * 10000n - 4800n + (4800n - totalReward);
  assert.equal(bank.ledger.getAccount(bank.funderPubkey).balance, funderExpected);
  assert.equal(totalLedgerValueV4(bank.ledger), totalBefore, 'value is conserved across settlement');
  // ladder: recorded exactly once against rootMatchId when a human won a NORMAL game
  if (chain.result === 0 && chain.winnerSeat < R) {
    assert.equal(res.ladderRecorded, true);
    assert.equal(res.ladderSkipped, null);
    assert.equal(ladder.matches.size, 1);
    const rootMatchId = session.rootMatchId;
    assert.equal(ladder.hasMatch(rootMatchId), true);
    const m = ladder.matches.get(rootMatchId);
    assert.equal(m.matchId, rootMatchId);
    assert.equal(m.winnerId, bank.ledger.bindingOwners.get(session.plannedPubkeys[chain.winnerSeat]));
    assert.equal(m.results.length, R);
    assert.equal(ladder.players.get(m.winnerId).points, m.winPoints);
    assert.ok(m.winPoints > 0);
  } else {
    assert.equal(res.ladderRecorded, false);
    assert.equal(res.ladderSkipped, 'BOT_OR_DRAW');
    assert.equal(ladder.matches.size, 0);
  }
  // room index cleared + recent-settled summary available
  assert.equal(bank.activeSessionForRoom(roomId).session.sessionIdHex, sid);
  assert.equal(bank.activeSessionForRoom(roomId).session.status, 'settled');
  assert.ok(s.roomEvents.some((e) => e.payload.subtype === 'settled' && e.payload.sessionIdHex === sid && e.payload.status === 'settled'));
  // 6) duplicate settle (even after verifiedPrefixes cleared) is idempotent: no second payout, no second ladder record
  bank.verifiedPrefixes.clear();
  const balAfter = balancesOf(bank, tracked);
  const evAfter = bank.ledger.events.length;
  const dup = settle();
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  const expectedLadRecorded = chain.result === 0 && chain.winnerSeat < R;
  const expectedLadSkipped = expectedLadRecorded ? null : 'BOT_OR_DRAW';
  assert.equal(dup.ladderRecorded, expectedLadRecorded, 'duplicate settle preserves actual ladderRecorded');
  assert.equal(dup.ladderSkipped, expectedLadSkipped, 'duplicate settle preserves actual ladderSkipped');
  const settledNotices = s.roomEvents.filter((e) => e.payload && e.payload.subtype === 'settled');
  assert.equal(settledNotices[settledNotices.length - 1].payload.ladderRecorded, expectedLadRecorded, 'duplicate settled broadcast preserves ladderRecorded');
  assert.equal(bank.getSessionJson(sid).ladderRecorded, expectedLadRecorded, 'getSessionJson exposes real ladderRecorded');
  assert.equal(bank.getSessionJson(sid).ladderSkipped, expectedLadSkipped, 'getSessionJson exposes real ladderSkipped');
  assert.equal(dup.winnerSeat, chain.winnerSeat);
  assert.equal(dup.result, chain.result);
  assert.equal(bank.ledger.events.length, evAfter, 'duplicate settle writes nothing');
  assert.deepEqual(balancesOf(bank, tracked), balAfter);
  assert.equal(ladder.matches.size, expectedLadRecorded ? 1 : 0);
  assert.equal(totalLedgerValueV4(bank.ledger), totalBefore);
});

test('settle: minMatchMs gate -> MIN_MATCH_DURATION; bot champion -> BOT_OR_DRAW and pool refunded to humans', (t) => {
  mockDeterministicRandom(t, 'bot-label-0');
  // (a) human-hosted 3-human game with a 60s minimum match duration recorded after only a few ms
  const s1 = setupSession(t, { ladderMinMatchMs: 60000 });
  const chain1 = buildPartyChain({ session: s1.bank.ledger.sessions.get(s1.sid), minerKeyPairs: s1.mk });
  const r1 = s1.bank.settleSessionWithReplay({ sessionIdHex: s1.sid, endBlockHex: chain1.endBlockHex, rewards: chain1.rewards, blocks: chain1.blocks });
  assert.equal(r1.duplicate, false);
  assert.equal(r1.ladderRecorded, false);
  if (chain1.result === 0 && chain1.winnerSeat < 3) {
    assert.equal(r1.ladderSkipped, 'MIN_MATCH_DURATION');
  } else {
    assert.equal(r1.ladderSkipped, 'BOT_OR_DRAW');
  }
  assert.equal(s1.ladder.matches.size, 0);
  assert.equal(totalLedgerValueV4(s1.bank.ledger), 100000000n);
  // (b) single human vs bot, human never submits a move -> bot wins; pool is refunded to the human, no ladder entry
  const s2 = setupSession(t, { humanCount: 1, botCount: 1, settings: { boardId: 'town', trophiesToWin: 1 } });
  const session2 = s2.bank.ledger.sessions.get(s2.sid);
  assert.equal(session2.seatCount, 2);
  assert.equal(session2.playerPool, 50n);
  const chain2 = buildPartyChain({ session: session2, minerKeyPairs: s2.mk, maxEpochsCap: 900, idleHumans: true });
  assert.equal(chain2.result, 0);
  assert.equal(chain2.winnerSeat, 1, 'bot seat wins when the human never acts');
  const r2 = s2.bank.settleSessionWithReplay({ sessionIdHex: s2.sid, endBlockHex: chain2.endBlockHex, rewards: chain2.rewards, blocks: chain2.blocks });
  assert.equal(r2.duplicate, false);
  assert.equal(r2.ladderRecorded, false);
  assert.equal(r2.ladderSkipped, 'BOT_OR_DRAW');
  assert.equal(s2.ladder.matches.size, 0);
  // pool refunded to the single human: host paid feeCreate (10, non-refundable platform fee) + stake (50, refunded)
  assert.deepEqual(r2.settlement.poolPayouts, [{ pubkey: session2.plannedPubkeys[0], amount: '50' }]);
  assert.equal(s2.bank.ledger.getAccount(session2.plannedPubkeys[0]).balance, 10000n - 10n);
  const totalReward = BigInt(r2.settlement.totalReward);
  // Miner-subsidy filter: only the non-fallback slot (the human peer) is paid to the miner; the
  // bot/fallback slots' rewards are redirected back to the treasury (the bank funder) in the same
  // settlement, so the funder keeps the redirected share.
  const redirected = r2.settlement.credits
    .filter((c) => c.toTreasury === true)
    .reduce((acc, c) => acc + BigInt(c.amount), 0n);
  assert.ok(redirected > 0n, 'fallback-slot rewards must be redirected to treasury');
  assert.equal(redirected + r2.settlement.credits.filter((c) => c.toTreasury !== true).reduce((acc, c) => acc + BigInt(c.amount), 0n), totalReward);
  assert.equal(s2.bank.ledger.getAccount(s2.bank.funderPubkey).balance, 100000000n - 10000n - 4800n + (4800n - totalReward) + redirected);
  assert.equal(totalLedgerValueV4(s2.bank.ledger), 100000000n);
});

test('verified prefix -> continuePrepare/continueSession: new active session, no double charge, old session continued, new chain settles once, ladder once', (t) => {
  mockDeterministicRandom(t, 'cont-label-0');
  const s = setupSession(t, { humanCount: 3, botCount: 0, settings: { boardId: 'town', trophiesToWin: 1 }, ladderMinMatchMs: 0, roomId: 'room-c' });
  const { bank, clock, sid, ladder, roomId } = s;
  const oldSession = bank.ledger.sessions.get(sid);
  const oldRootMatchId = oldSession.rootMatchId;
  const oldPool = oldSession.playerPool;
  assert.equal(oldPool, 150n);
  const R = oldSession.plannedPubkeys.length;
  const chain = buildPartyChain({ session: oldSession, minerKeyPairs: s.mk });
  assert.ok(chain.blocks.length >= 10, `chain should have enough blocks (got ${chain.blocks.length})`);
  const tracked = [bank.funderPubkey, ...oldSession.plannedPubkeys, ...s.mk.map((k) => k.publicKeyHex)];
  const balBeforePrefix = balancesOf(bank, tracked);
  // --- submitBlocks: incremental prefix accepted ---
  const prefixLen = Math.min(6, chain.blocks.length);
  const r1 = bank.submitBlocks({ sessionIdHex: sid, blocks: chain.blocks.slice(0, 3) });
  assert.deepEqual({ accepted: r1.accepted, contiguousHeight: r1.contiguousHeight, nextEpoch: r1.nextEpoch }, { accepted: 3, contiguousHeight: 2, nextEpoch: 3 });
  // re-sending known epochs is a no-op
  const r0 = bank.submitBlocks({ sessionIdHex: sid, blocks: chain.blocks.slice(0, 2) });
  assert.equal(r0.accepted, 0);
  assert.equal(r0.nextEpoch, 3);
  // append valid prefix + forged block: forged rejected, valid part accepted
  const forged = { ...chain.blocks[prefixLen], payloadsHex: [...chain.blocks[prefixLen].payloadsHex] };
  const fb = hexToBytes(forged.payloadsHex[0]); fb[fb.length - 1] ^= 0x7f; forged.payloadsHex[0] = bytesToHex(fb);
  const r2 = bank.submitBlocks({ sessionIdHex: sid, blocks: [...chain.blocks.slice(3, prefixLen), forged, ...chain.blocks.slice(prefixLen + 1, prefixLen + 2)] });
  assert.equal(r2.accepted, prefixLen - 3);
  assert.equal(r2.nextEpoch, prefixLen);
  // forged header signature as epoch 0 on a fresh session is rejected too (no partial accept)
  const rBad = bank.submitBlocks({ sessionIdHex: sid, blocks: [forged] });
  assert.equal(rBad.accepted, 0);
  // getVerifiedBlocks roundtrip + validation
  const got = bank.getVerifiedBlocks(sid, 0);
  assert.equal(got.nextEpoch, prefixLen);
  assert.equal(got.blocks.length, prefixLen);
  assert.deepEqual(got.blocks.map((b) => b.headerHex), chain.blocks.slice(0, prefixLen).map((b) => b.headerHex));
  assert.deepEqual(bank.getVerifiedBlocks(sid, 2).blocks.length, prefixLen - 2);
  assert.throws(() => bank.getVerifiedBlocks(sid, -1), (e) => e.status === 400 && e.code === 'BAD_FROM_EPOCH');
  assert.throws(() => bank.getVerifiedBlocks(sid, 1.5), (e) => e.status === 400 && e.code === 'BAD_FROM_EPOCH');
  assert.throws(() => bank.getVerifiedBlocks('ff'.repeat(16), 0), (e) => e.status === 404);
  // empty / oversized block batches rejected
  assert.throws(() => bank.submitBlocks({ sessionIdHex: sid, blocks: [] }), (e) => e.status === 400 && e.code === 'BAD_BLOCKS');
  assert.throws(() => bank.submitBlocks({ sessionIdHex: sid, blocks: new Array(65).fill(chain.blocks[0]) }), (e) => e.status === 400 && e.code === 'BAD_BLOCKS');
  assert.throws(() => bank.submitBlocks({ sessionIdHex: sid, blocks: [{ headerHex: 'zz', payloadsHex: [], commitsHex: [] }] }), (e) => e.status === 400 && e.code === 'BAD_BLOCKS');
  assert.deepEqual(balancesOf(bank, tracked), balBeforePrefix);
  // --- continue-prepare: host only; plan requires 4 keys; idle time enforced ---
  const peerHost = 'peer-0';
  assert.throws(() => bank.continuePrepare({ sessionIdHex: sid, onlinePeerIds: ['peer-0', 'peer-new-a'], requesterPeerId: 'peer-1', hostPeerId: peerHost }), (e) => e.status === 403 && e.code === 'NOT_HOST');
  const prep = bank.continuePrepare({ sessionIdHex: sid, onlinePeerIds: ['peer-new-b', 'peer-new-a', 'peer-0'], requesterPeerId: peerHost, hostPeerId: peerHost });
  assert.equal(prep.ok, true);
  assert.equal(prep.continuationGen, 1);
  assert.equal(prep.minerSlots.length, 4);
  assert.deepEqual(prep.minerSlots.map((m) => m.ownerPeerId), ['peer-0', 'peer-new-a', 'peer-new-b', 'peer-0']);
  assert.deepEqual(prep.minerSlots.map((m) => m.isFallback), [false, false, false, true]);
  assert.ok(prep.minerSlots.every((m) => m.endpointKey.endsWith(':r1')));
  assert.ok(s.roomEvents.some((e) => e.payload.subtype === 'continue-prepare' && e.payload.sessionIdHex === sid));
  // not ready without 4 keys
  assert.throws(() => bank.continueSession({ sessionIdHex: sid, requesterPeerId: peerHost, hostPeerId: peerHost }), (e) => e.status === 409 && e.code === 'CONTINUE_PLAN_NOT_READY');
  // submitMinerKey continue branch validations
  const nk = minerKeys(70);
  assert.throws(() => bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-0', minerId: 1, pubkeyHex: nk[1].publicKeyHex, phase: 'continue' }), (e) => e.status === 403 && e.code === 'NOT_SLOT_OWNER');
  assert.throws(() => bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-new-a', minerId: 1, pubkeyHex: oldSession.plannedPubkeys[0], phase: 'continue' }), (e) => e.status === 409 && e.code === 'MINER_KEY_LOCKED');
  assert.throws(() => bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-new-a', minerId: 1, pubkeyHex: bank.funderPubkey, phase: 'continue' }), (e) => e.status === 409 && e.code === 'MINER_KEY_LOCKED');
  const sub0 = bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-0', minerId: 0, pubkeyHex: nk[0].publicKeyHex, phase: 'continue' });
  assert.equal(sub0.submitted, true);
  assert.equal(sub0.ready, false);
  // same key again -> duplicate; different key for same slot -> locked
  assert.equal(bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-0', minerId: 0, pubkeyHex: nk[0].publicKeyHex, phase: 'continue' }).duplicate, true);
  assert.throws(() => bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-0', minerId: 0, pubkeyHex: nk[2].publicKeyHex, phase: 'continue' }), (e) => e.status === 409 && e.code === 'MINER_KEY_LOCKED');
  // duplicate key across slots locked
  assert.throws(() => bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-new-b', minerId: 2, pubkeyHex: nk[0].publicKeyHex, phase: 'continue' }), (e) => e.status === 409 && e.code === 'MINER_KEY_LOCKED');
  bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-new-a', minerId: 1, pubkeyHex: nk[1].publicKeyHex, phase: 'continue' });
  const sub2 = bank.submitMinerKey({ sessionIdHex: sid, peerId: 'peer-new-b', minerId: 2, pubkeyHex: nk[2].publicKeyHex, phase: 'continue' });
  assert.equal(sub2.ready, false);
  // all 4 keys in, but chain was still progressing recently -> idle gate
  clock.advance(500);
  bank.submitBlocks({ sessionIdHex: sid, blocks: chain.blocks.slice(prefixLen, prefixLen + 1) }); // bump lastBlockAtMs
  const sub3 = bank.submitMinerKey({ sessionIdHex: sid, peerId: peerHost, minerId: 3, pubkeyHex: nk[3].publicKeyHex, phase: 'continue' });
  assert.equal(sub3.ready, true);
  clock.advance(5000);
  assert.throws(() => bank.continueSession({ sessionIdHex: sid, requesterPeerId: peerHost, hostPeerId: peerHost }), (e) => e.status === 409 && e.code === 'CHAIN_NOT_IDLE_LONG_ENOUGH');
  clock.advance(20000);
  // non-host cannot continue even when ready
  assert.throws(() => bank.continueSession({ sessionIdHex: sid, requesterPeerId: 'peer-1', hostPeerId: peerHost }), (e) => e.status === 403 && e.code === 'NOT_HOST');
  // cold cache (restart-style): drop verifiedPrefixes and rehydrate it from client block submissions
  const balBeforeContinue = balancesOf(bank, tracked);
  const totalBefore = totalLedgerValueV4(bank.ledger);
  bank.verifiedPrefixes.delete(sid);
  assert.equal(bank.getVerifiedBlocks(sid, 0).nextEpoch, 0);
  const re = bank.submitBlocks({ sessionIdHex: sid, blocks: chain.blocks.slice(0, prefixLen + 1) });
  assert.equal(re.accepted, prefixLen + 1);
  assert.equal(bank.verifiedPrefixes.get(sid).lastBlockAtMs, clock.t);
  clock.advance(16000); // idle again after the rehydration submissions
  // --- continue! ---
  const cont = bank.continueSession({ sessionIdHex: sid, requesterPeerId: peerHost, hostPeerId: peerHost });
  const newSid = cont.sessionIdHex;
  assert.equal(cont.ok, true);
  assert.equal(cont.oldSessionIdHex, sid);
  assert.notEqual(newSid, sid);
  assert.equal(newSid.length, 32);
  assert.equal(cont.status, 'active');
  assert.equal(cont.roomId, 'room-c');
  // old session is continued, not settleable anymore
  const oldAfter = bank.ledger.sessions.get(sid);
  assert.equal(oldAfter.status, 'continued');
  assert.equal(oldAfter.continuedToSessionId, newSid);
  assert.equal(bank.activeSessionForRoom(roomId).session.sessionIdHex, newSid);
  const oldInfo = bank.getSessionJson(sid);
  assert.equal(oldInfo.session.continuedToSessionId, newSid);
  assert.throws(() => bank.settleSessionWithReplay({
    sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks,
  }), (e) => e.status === 409 && e.code === 'BAD_STATUS');
  assert.throws(() => bank.cancelSession({ sessionIdHex: sid, requesterPeerId: peerHost, hostPeerId: peerHost }), (e) => e.status === 409 && e.code === 'BAD_STATUS');
  // no double charge: player balances unchanged, funder unchanged (same budget), pool preserved
  const newSession = bank.ledger.sessions.get(newSid);
  assert.equal(newSession.status, 'active');
  assert.equal(newSession.kind, 'party');
  assert.equal(newSession.parentSessionId, sid);
  assert.equal(newSession.rootMatchId, oldRootMatchId);
  assert.equal(newSession.playerPool, 150n);
  assert.equal(newSession.playerPoolInitial, 150n);
  assert.equal(newSession.stakePerPlayer, 50n);
  assert.equal(newSession.feeCreate, 10n);
  assert.equal(newSession.escrowRemaining, 4800n);
  const oldMinerKeys = s.mk.map((k) => k.publicKeyHex);
  const balAfterContinue = balancesOf(bank, [bank.funderPubkey, ...oldSession.plannedPubkeys, ...oldMinerKeys, ...nk.map((k) => k.publicKeyHex)]);
  assert.deepEqual(balAfterContinue.slice(1, 1 + R), balBeforeContinue.slice(1, 1 + R), 'players are not charged again');
  // at continue time the old miners are paid the credits for the verified prefix blocks (ids 0..3 cycle over 7 blocks -> 2,2,2,1 epochs -> 4,4,4,2)
  const minerPrev = balAfterContinue.slice(1 + R, 1 + R + 4);
  assert.deepEqual(minerPrev, [4n, 4n, 4n, 2n]);
  const prevSum = minerPrev.reduce((a, v) => a + v, 0n);
  assert.equal(balAfterContinue[0], balBeforeContinue[0] - prevSum, 'funder pays the verified-prefix credits to old miners once');
  assert.deepEqual(balAfterContinue.slice(1 + R + 4), [0n, 0n, 0n, 0n], 'new miners start with a zero balance');
  // old miners were paid their prevCredits exactly once at continue time
  const prevCredits = oldAfter.prevMinerCredits;
  assert.ok(prevCredits.length >= 1);
  for (const c of prevCredits) {
    assert.equal(Number.isInteger(c.epochs) && c.epochs > 0, true);
    assert.equal(bank.ledger.getAccount(c.pubkey).balance, BigInt(c.amount));
  }
  assert.equal(prevCredits.reduce((a, c) => a + c.epochs, 0), prefixLen + 1);
  assert.equal(totalLedgerValueV4(bank.ledger), totalBefore);
  // new genesis recomputes identically and embeds the replayed state (logicFrame > 0)
  const info = bank.getSessionJson(newSid);
  const g = info.genesis;
  assert.equal(g.sessionIdHex, newSid);
  assert.deepEqual(g.miners, [0, 1, 2, 3].map((id) => ({ id, pubkeyHex: nk[id].publicKeyHex })));
  const pre = encodeGenesisPreimage(assembleGenesisFields(g));
  assert.equal(bytesToHex(pre), info.genesisPreimageHex);
  assert.equal(bytesToHex(blake3(pre)), info.genesisHashHex);
  assert.equal(bytesToHex(newSession.genesisHash), info.genesisHashHex);
  const newInit = deserializePartyState(hexToBytes(g.initialStateHex));
  assert.equal(bytesToHex(partyStateRoot(newInit)), g.initialStateRootHex);
  assert.equal(g.initialStateRootHex, info.plan.initialStateRootHex);
  assert.ok(newInit.logicFrame > 0, 'continued state has advanced frames');
  assert.equal(newInit.core.gameId, 'g' + sid, 'state continuity: the continued state keeps the original gameId');
  // recompute the advanced state independently by replaying the prefix blocks with a fresh engine
  const eng2 = createPartyEngine({ sessionId: hexToBytes(sid) });
  let ps2 = eng2.deserializeState(hexToBytes(oldSession.meta.initialStateHex));
  for (let i = 0; i < prefixLen + 1; i += 1) {
    const b = chain.blocks[i];
    const ex = eng2.execute(ps2, { epoch: i, k: oldSession.params.k, playerPayloads: b.payloadsHex.map((h) => hexToBytes(h)) });
    ps2 = ex.state;
  }
  assert.equal(bytesToHex(serializePartyState(ps2)), g.initialStateHex, 'continued initial state equals replayed prefix state');
  assert.equal(bytesToHex(partyStateRoot(ps2)), g.initialStateRootHex);
  // plan cleared + continued broadcast
  assert.equal(bank.continuePlans.has(sid), false);
  assert.ok(s.roomEvents.some((e) => e.payload.subtype === 'continued' && e.payload.oldSessionIdHex === sid && e.payload.sessionIdHex === newSid));
  // the new chain keeps rolling on the new miner set and settles exactly once
  const chain2 = buildPartyChain({ session: newSession, minerKeyPairs: nk, maxEpochsCap: 900 });
  assert.equal(chain2.blocks[0].payloadsHex.length, R);
  const res2 = bank.settleSessionWithReplay({ sessionIdHex: newSid, endBlockHex: chain2.endBlockHex, rewards: chain2.rewards, blocks: chain2.blocks });
  assert.equal(res2.ok, true);
  assert.equal(res2.duplicate, false);
  assert.equal(res2.session.status, 'settled');
  // ladder recorded once under the SAME rootMatchId
  assert.equal(ladder.matches.size, 1);
  assert.equal(ladder.hasMatch(oldRootMatchId), true);
  assert.equal(res2.ladderRecorded, true, 'all-human chain: winner is recorded exactly once under the root matchId');
  {
    const m = ladder.matches.get(oldRootMatchId);
    assert.equal(m.winnerId, bank.ledger.bindingOwners.get(newSession.seatPubkeys[chain2.winnerSeat]));
    assert.equal(m.results.length, R);
  }
  // duplicate settle of the new session is idempotent
  const dup2 = bank.settleSessionWithReplay({ sessionIdHex: newSid, endBlockHex: chain2.endBlockHex, rewards: chain2.rewards, blocks: chain2.blocks });
  assert.equal(dup2.duplicate, true);
  assert.equal(ladder.matches.size, 1);
  // the pool was paid out exactly once overall: every human's final balance = welcome - initial stake/fee + single payout + (nothing from prev credits, they are miners' keys)
  const totalPoolPaid = (res2.session.poolPayouts || []).reduce((a, p) => a + BigInt(p.amount), 0n);
  assert.equal(totalPoolPaid, 150n);
  for (let i = 0; i < R; i += 1) {
    const pk = oldSession.plannedPubkeys[i];
    const spent = BigInt(s.req.plan.feePlan[i].amount);
    const payout = (res2.session.poolPayouts || []).filter((p) => p.pubkey === pk).reduce((a, p) => a + BigInt(p.amount), 0n);
    assert.equal(bank.ledger.getAccount(pk).balance, 10000n - spent + payout);
  }
  assert.equal(totalLedgerValueV4(bank.ledger), 100000000n, 'value is conserved end-to-end');
});

test('continueSession refuses chains that already finished (settle instead)', (t) => {
  const s = setupSession(t, { humanCount: 3, botCount: 1, settings: { boardId: 'town', trophiesToWin: 1 } });
  const session = s.bank.ledger.sessions.get(s.sid);
  const chain = buildPartyChain({ session, minerKeyPairs: s.mk });
  for (let i = 0; i < chain.blocks.length; i += 64) {
    const r = s.bank.submitBlocks({ sessionIdHex: s.sid, blocks: chain.blocks.slice(i, i + 64) });
    assert.equal(r.accepted, Math.min(64, chain.blocks.length - i));
  }
  assert.equal(s.bank.getVerifiedBlocks(s.sid, 0).nextEpoch, chain.blocks.length);
  s.clock.advance(60000);
  const host = 'peer-0';
  s.bank.continuePrepare({ sessionIdHex: s.sid, onlinePeerIds: ['peer-0'], requesterPeerId: host, hostPeerId: host });
  const nk = minerKeys(75);
  for (let id = 0; id < 4; id += 1) {
    const slot = s.bank.continuePlans.get(s.sid).minerSlots.find((m) => m.id === id);
    s.bank.submitMinerKey({ sessionIdHex: s.sid, peerId: slot.ownerPeerId, minerId: id, pubkeyHex: nk[id].publicKeyHex, phase: 'continue' });
  }
  assert.throws(() => s.bank.continueSession({ sessionIdHex: s.sid, requesterPeerId: host, hostPeerId: host }), (e) => e.status === 409 && e.code === 'ALREADY_FINISHED_SETTLE_INSTEAD');
  assert.equal(s.bank.ledger.sessions.get(s.sid).status, 'active');
});

test('cancel + sweep: pending host-only cancel, pending TTL auto-expire (no debit), active cancel disabled, active TTL full refund, timer lifecycle', (t) => {
  // --- pending cancel ---
  const s = setupSession(t, { pendingOnly: true });
  const { bank, clock, sid, roomId } = s;
  const tracked = [bank.funderPubkey, ...s.bank.ledger.sessions.get(sid).plannedPubkeys];
  const bal0 = balancesOf(bank, tracked);
  assert.equal(bank.ledger.sessions.get(sid).status, 'pending');
  assert.throws(() => bank.cancelSession({ sessionIdHex: sid, requesterPeerId: 'peer-1', hostPeerId: 'peer-0', reason: 'x' }), (e) => e.status === 403 && e.code === 'NOT_HOST');
  const c1 = bank.cancelSession({ sessionIdHex: sid, requesterPeerId: 'peer-0', hostPeerId: 'peer-0', reason: 'host cancelled' });
  assert.equal(c1.ok, true);
  assert.equal(c1.duplicate, false);
  assert.equal(c1.session.status, 'cancelled');
  assert.deepEqual(balancesOf(bank, tracked), bal0, 'pending cancel moves no money');
  assert.equal(bank.activeSessionForRoom(roomId).session, null);
  assert.equal(s.roomEvents.filter((e) => e.payload.subtype === 'cancelled').length, 1);
  // cancelling again is idempotent and does not re-broadcast
  const c2 = bank.cancelSession({ sessionIdHex: sid, requesterPeerId: 'peer-0', hostPeerId: 'peer-0', reason: 'again' });
  assert.equal(c2.duplicate, true);
  assert.equal(s.roomEvents.filter((e) => e.payload.subtype === 'cancelled').length, 1);
  assert.equal(totalLedgerValueV4(bank.ledger), 100000000n);

  // --- pending TTL auto-expire ---
  const s2 = setupSession(t, { pendingOnly: true, roomId: 'room-p' });
  const { bank: bank2, clock: clock2, sid: sid2, roomId: room2 } = s2;
  const tracked2 = [bank2.funderPubkey, ...bank2.ledger.sessions.get(sid2).plannedPubkeys];
  const balP0 = balancesOf(bank2, tracked2);
  assert.equal(bank2.activeSessionForRoom(room2).session.sessionIdHex, sid2);
  clock2.advance(119000);
  const sw0 = bank2._sweep();
  assert.equal(sw0.expired.length, 0);
  assert.equal(bank2.ledger.sessions.get(sid2).status, 'pending');
  clock2.advance(2000);
  const sw = bank2._sweep();
  assert.equal(sw.ok, true);
  assert.equal(sw.expired.length, 1);
  assert.equal(sw.expired[0].sessionIdHex, sid2);
  assert.equal(sw.expired[0].reason, 'expired_pending');
  assert.equal(bank2.ledger.sessions.get(sid2).status, 'cancelled');
  assert.equal(bank2.activeSessionForRoom(room2).session, null);
  assert.deepEqual(balancesOf(bank2, tracked2), balP0, 'pending expiry never debited anyone');
  assert.ok(s2.roomEvents.some((e) => e.payload.subtype === 'expired' && e.payload.sessionIdHex === sid2 && e.payload.status === 'cancelled'));
  assert.equal(totalLedgerValueV4(bank2.ledger), 100000000n);
  // cancelled pending session cannot be activated later by late submissions
  assert.throws(() => bank2.submitMinerKey({ sessionIdHex: sid2, peerId: 'peer-spec', minerId: 3, pubkeyHex: minerKeys(66)[3].publicKeyHex }), (e) => e.status === 409 && e.code === 'BAD_STATUS');
  assert.throws(() => bank2.submitFee({ sessionIdHex: sid2, playerId: s2.seatPlayerIds[0], pid: 0, feeRecordHex: '00'.repeat(109) }), (e) => e.status === 409 && e.code === 'BAD_STATUS');

  // --- active: manual cancel disabled; TTL expiry refunds everyone fully ---
  const s3 = setupSession(t, { roomId: 'room-a' });
  const { bank: bank3, clock: clock3, sid: sid3, roomId: room3 } = s3;
  const session3 = bank3.ledger.sessions.get(sid3);
  assert.equal(session3.status, 'active');
  assert.throws(() => bank3.cancelSession({ sessionIdHex: sid3, requesterPeerId: 'peer-0', hostPeerId: 'peer-0', reason: 'nope' }), (e) => e.status === 409 && e.code === 'ACTIVE_CANCEL_DISABLED');
  assert.equal(session3.status, 'active');
  const totalBefore = totalLedgerValueV4(bank3.ledger);
  const tracked3 = [bank3.funderPubkey, ...session3.plannedPubkeys, ...s3.mk.map((k) => k.publicKeyHex)];
  // just before TTL nothing expires
  clock3.advance(7200000 - 1000);
  assert.equal(bank3._sweep().expired.length, 0);
  clock3.advance(2000);
  const sw3 = bank3._sweep();
  assert.equal(sw3.expired.length, 1);
  assert.equal(sw3.expired[0].sessionIdHex, sid3);
  assert.equal(sw3.expired[0].reason, 'expired_active');
  const s3After = bank3.ledger.sessions.get(sid3);
  assert.equal(s3After.status, 'cancelled');
  // full refunds: host gets feeCreate + stake back, other humans stake back, funder gets unspent escrow
  assert.equal(bank3.ledger.getAccount(session3.plannedPubkeys[0]).balance, 10000n);
  assert.equal(bank3.ledger.getAccount(session3.plannedPubkeys[1]).balance, 10000n);
  assert.equal(bank3.ledger.getAccount(session3.plannedPubkeys[2]).balance, 10000n);
  assert.equal(bank3.ledger.getAccount(bank3.funderPubkey).balance, 100000000n - 3n * 10000n);
  assert.equal(totalLedgerValueV4(bank3.ledger), totalBefore);
  assert.equal(totalBefore, 100000000n);
  assert.equal(bank3.activeSessionForRoom(room3).session, null);
  assert.ok(s3.roomEvents.some((e) => e.payload.subtype === 'expired' && e.payload.sessionIdHex === sid3 && e.payload.status === 'cancelled'));
  // expired active session can no longer accept blocks or settle
  assert.throws(() => bank3.submitBlocks({ sessionIdHex: sid3, blocks: [{ headerHex: '00', payloadsHex: [], commitsHex: [] }] }), (e) => e.status === 409);
  assert.throws(() => bank3.settleSessionWithReplay({ sessionIdHex: sid3, endBlockHex: '00', rewards: [], blocks: [] }), (e) => e.status === 409);
  // timer lifecycle
  assert.equal(bank3.timer, null);
  bank3.start();
  assert.ok(bank3.timer);
  bank3.stop();
  assert.equal(bank3.timer, null);
});
test('submitBlocks rejects missing/empty/malformed commitsHex and never caches tampered commit blocks', (t) => {
  const s = setupSession(t, { botCount: 0 });
  const { bank, sid } = s;
  const session = bank.ledger.sessions.get(sid);
  const chain = buildPartyChain({ session, minerKeyPairs: s.mk });
  assert.ok(chain.blocks.length >= 2);
  const b0 = chain.blocks[0];
  const R = b0.commitsHex.length;
  assert.ok(R >= 2);
  assert.ok(b0.commitsHex.every((c) => /^[0-9a-f]{64}$/.test(c)));

  assert.throws(() => bank.submitBlocks({ sessionIdHex: sid, blocks: [{ headerHex: b0.headerHex, payloadsHex: b0.payloadsHex }] }),
    (e) => e.status === 400 && e.code === 'BAD_BLOCKS');
  assert.throws(() => bank.submitBlocks({ sessionIdHex: sid, blocks: [{ ...b0, commitsHex: Array.from({ length: R }, () => '') }] }),
    (e) => e.status === 400 && e.code === 'BAD_BLOCKS');
  assert.equal(bank.getVerifiedBlocks(sid, 0).nextEpoch, 0, 'nothing cached after malformed commitsHex');

  // Valid-hex commitsHex but wrong count or wrong commit values -> verified-block mismatch, accepted 0.
  const wrongCount = bank.submitBlocks({ sessionIdHex: sid, blocks: [{ ...b0, commitsHex: [b0.commitsHex[0]] }] });
  assert.equal(wrongCount.accepted, 0);
  const wrongVal = bank.submitBlocks({
    sessionIdHex: sid,
    blocks: [{ ...b0, commitsHex: ['11'.repeat(32), b0.commitsHex[1]] }],
  });
  assert.equal(wrongVal.accepted, 0);
  assert.equal(bank.getVerifiedBlocks(sid, 0).nextEpoch, 0, 'tampered commit blocks never enter verified prefix');

  const ok = bank.submitBlocks({ sessionIdHex: sid, blocks: [b0] });
  assert.equal(ok.accepted, 1);
  assert.equal(bank.getVerifiedBlocks(sid, 0).nextEpoch, 1);
  // settle full-chain replay must also reject tampered/missing commits on later blocks.
  const badReplay = chain.blocks.map((b) => ({ ...b }));
  badReplay[1] = { ...badReplay[1], commitsHex: badReplay[1].commitsHex.map((c, i) => (i === 0 ? '22'.repeat(32) : c)) };
  assert.throws(() => bank.settleSessionWithReplay({ sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: badReplay }),
    (e) => e.status === 400 && (e.code === 'REPLAY_VERIFICATION_FAILED' || e.code === 'BAD_BLOCKS'));
});

test('settled broadcast carries ladderSkipped, session JSON exposes settlement, _sweep clears settled prefixes by settledAtMs', (t) => {
  mockDeterministicRandom(t, 'sweep-settled-label');
  const s = setupSession(t, { botCount: 0 });
  const { bank, clock, sid } = s;
  const session = bank.ledger.sessions.get(sid);
  const chain = buildPartyChain({ session, minerKeyPairs: s.mk });
  bank.submitBlocks({ sessionIdHex: sid, blocks: chain.blocks.slice(0, 3) });
  assert.equal(bank.verifiedPrefixes.has(sid), true);
  clock.advance(5000);
  const res = bank.settleSessionWithReplay({ sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks });
  assert.equal(res.ok, true);
  const settledEvents = s.roomEvents.filter((e) => e.payload && e.payload.subtype === 'settled');
  assert.ok(settledEvents.length >= 1, 'settled broadcast emitted');
  const lastPayload = settledEvents[settledEvents.length - 1].payload;
  assert.ok(Object.prototype.hasOwnProperty.call(lastPayload, 'ladderSkipped'), 'settled broadcast carries ladderSkipped field');
  assert.equal(typeof lastPayload.ladderRecorded, 'boolean');

  const info = bank.getSessionJson(sid);
  assert.ok(info.settlement && typeof info.settlement === 'object', 'getSessionJson exposes settlement detail');
  assert.ok(Array.isArray(info.settlement.credits) && Array.isArray(info.settlement.poolPayouts));
  assert.equal(typeof info.settlement.platformFee, 'string');

  assert.equal(bank.ledger.getSession(sid).settledAtMs, clock.t, 'settledAtMs recorded at settle time');
  const bankReload = makeBank({ dir: s.dir, clock, identity: s.identity });
  assert.equal(bankReload.ledger.getSession(sid).settledAtMs, clock.t, 'settledAtMs persisted across WAL restart');

  // Before 10 minutes prefix kept; after 10 minutes sweep frees verifiedPrefixes from memory.
  clock.advance(599000);
  bank._sweep();
  assert.equal(bank.verifiedPrefixes.has(sid), true, 'prefix retained within 10 minutes after settle');
  clock.advance(2000);
  bank._sweep();
  assert.equal(bank.verifiedPrefixes.has(sid), false, 'settled prefix evicted after 10 minutes');
});

test('settle: 1 human + bot human winner gets playerPool and ladder skipped with MIN_HUMANS', (t) => {
  mockDeterministicRandom(t, 'min-humans-win-6');
  const s = setupSession(t, {
    humanCount: 1, botCount: 1, settings: { boardId: 'town', trophiesToWin: 1 },
    ladderMinMatchMs: 0, withLadder: true, roomId: 'room-mh',
  });
  const session = s.bank.ledger.sessions.get(s.sid);
  assert.equal(session.seatCount, 2);
  assert.equal(session.playerPool, 50n);
  const chain = buildPartyChain({ session, minerKeyPairs: s.mk });
  assert.equal(chain.result, 0);
  assert.equal(chain.winnerSeat, 0, 'deterministic label makes human seat 0 win');

  const res = s.bank.settleSessionWithReplay({
    sessionIdHex: s.sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks,
  });
  assert.equal(res.duplicate, false);
  assert.equal(res.result, 0);
  assert.equal(res.winnerSeat, 0);
  assert.equal(res.ladderRecorded, false);
  assert.equal(res.ladderSkipped, 'MIN_HUMANS');
  assert.equal(s.ladder.matches.size, 0, 'MIN_HUMANS must not write ladder match record');
  assert.deepEqual(res.settlement.poolPayouts, [{ pubkey: session.plannedPubkeys[0], amount: '50' }]);
  // Human winner paid stake 50 + feeCreate 10, receives playerPool 50 -> net -10 (platform fee), ladder untouched.
  assert.equal(s.bank.ledger.getAccount(session.plannedPubkeys[0]).balance, 10000n - 10n);
  assert.equal(totalLedgerValueV4(s.bank.ledger), 100000000n);
});

test('settle: >=2 humans human champion below minMatchMs deterministically skips with MIN_MATCH_DURATION and still pays pool', (t) => {
  mockDeterministicRandom(t, 'three-human-win-0');
  const s = setupSession(t, {
    humanCount: 3, botCount: 0, settings: { boardId: 'town', trophiesToWin: 1 },
    ladderMinMatchMs: 60000, withLadder: true, roomId: 'room-h3',
  });
  const session = s.bank.ledger.sessions.get(s.sid);
  const chain = buildPartyChain({ session, minerKeyPairs: s.mk });
  assert.equal(chain.result, 0);
  assert.ok(chain.winnerSeat >= 0 && chain.winnerSeat < 3, 'deterministic label makes a human seat win');
  // clock is not advanced past activation, so matchMs = 0 < minMatchMs = 60000.
  const res = s.bank.settleSessionWithReplay({
    sessionIdHex: s.sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks,
  });
  assert.equal(res.result, 0);
  assert.equal(res.ladderRecorded, false);
  assert.equal(res.ladderSkipped, 'MIN_MATCH_DURATION');
  assert.equal(s.ladder.matches.size, 0);
  assert.deepEqual(res.settlement.poolPayouts, [{ pubkey: session.plannedPubkeys[chain.winnerSeat], amount: '150' }]);
  assert.equal(totalLedgerValueV4(s.bank.ledger), 100000000n);
});

test('MIN_HUMANS ladderSkipped is preserved on duplicate settle, broadcast, GET and restart', (t) => {
  mockDeterministicRandom(t, 'min-humans-win-6');
  const s = setupSession(t, {
    humanCount: 1, botCount: 1, settings: { boardId: 'town', trophiesToWin: 1 },
    ladderMinMatchMs: 0, withLadder: true, roomId: 'room-dup-mh',
  });
  const session = s.bank.ledger.sessions.get(s.sid);
  const chain = buildPartyChain({ session, minerKeyPairs: s.mk });
  const res = s.bank.settleSessionWithReplay({
    sessionIdHex: s.sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks,
  });
  assert.equal(res.ladderRecorded, false);
  assert.equal(res.ladderSkipped, 'MIN_HUMANS');

  const dup = s.bank.settleSessionWithReplay({
    sessionIdHex: s.sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks,
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.ladderRecorded, false);
  assert.equal(dup.ladderSkipped, 'MIN_HUMANS', 'duplicate settle preserves MIN_HUMANS skip reason');
  const settledEvents = s.roomEvents.filter((e) => e.payload && e.payload.subtype === 'settled');
  assert.equal(settledEvents[settledEvents.length - 1].payload.ladderSkipped, 'MIN_HUMANS', 'duplicate broadcast preserves MIN_HUMANS');
  const info = s.bank.getSessionJson(s.sid);
  assert.equal(info.ladderRecorded, false);
  assert.equal(info.ladderSkipped, 'MIN_HUMANS', 'getSessionJson exposes ladderSkipped');

  const bankReload = makeBank({
    dir: s.dir, clock: s.clock, identity: s.identity, ladder: makeLadder(s.dir, s.clock), ladderCfg: { minMatchMs: 0 },
  });
  const info2 = bankReload.getSessionJson(s.sid);
  assert.equal(info2.ladderRecorded, false);
  assert.equal(info2.ladderSkipped, 'MIN_HUMANS', 'ladderSkipped survives WAL restart via getSessionJson');
});

test('recorded ladder outcome stays true on duplicate settle, broadcast, GET and restart without double match', async (t) => {
  mockDeterministicRandom(t, 'three-human-win-0');
  const s = setupSession(t, {
    humanCount: 3, botCount: 0, settings: { boardId: 'town', trophiesToWin: 1 },
    ladderMinMatchMs: 0, withLadder: true, roomId: 'room-dup-rec',
  });
  const session = s.bank.ledger.sessions.get(s.sid);
  const chain = buildPartyChain({ session, minerKeyPairs: s.mk });
  const res = s.bank.settleSessionWithReplay({
    sessionIdHex: s.sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks,
  });
  assert.equal(res.ladderRecorded, true);
  assert.equal(res.ladderSkipped, null);
  assert.equal(s.ladder.matches.size, 1);

  const dup = s.bank.settleSessionWithReplay({
    sessionIdHex: s.sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks,
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.ladderRecorded, true, 'duplicate settle reports true for already-recorded ladder match');
  assert.equal(dup.ladderSkipped, null);
  assert.equal(s.ladder.matches.size, 1, 'duplicate settle still never double-records match');
  const settledEvents = s.roomEvents.filter((e) => e.payload && e.payload.subtype === 'settled');
  assert.equal(settledEvents[settledEvents.length - 1].payload.ladderRecorded, true, 'duplicate broadcast keeps ladderRecorded true');
  assert.equal(s.bank.getSessionJson(s.sid).ladderRecorded, true, 'getSessionJson reports ladderRecorded true');

  await s.ladder.flush();
  const bankReload = makeBank({
    dir: s.dir, clock: s.clock, identity: s.identity, ladder: makeLadder(s.dir, s.clock), ladderCfg: { minMatchMs: 0 },
  });
  assert.equal(bankReload.getSessionJson(s.sid).ladderRecorded, true, 'ladderRecorded true derived from persisted LadderStore after restart');
  assert.equal(bankReload.getSessionJson(s.sid).ladderSkipped, null);
});
