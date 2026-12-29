// P0-4: O(1) chain input bounds (payload bytes, block count) and terminal-session TTL eviction.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { signBytes } from '../src/chain/keys.js';
import { signFeeRecord } from '../src/chain/protocol.js';
import { PARTY_DEFAULTS } from '../src/chain/party-engine.js';
import {
  makeTmpDir, makeClock, makeIdentities, makeBank, minerKeys, chainKeyPair, buildPartyChain,
} from './chain-bank-helpers.mjs';

function signFeeFor(chainKey, sessionIdHex, pid, kind, amount, nonce) {
  const rec = signFeeRecord({
    sessionId: hexToBytes(sessionIdHex), pubkey: chainKey.publicKey, playerId: pid, kind, amount: BigInt(amount), nonce,
  }, (m) => signBytes(chainKey.privateKey, m));
  return bytesToHex(rec.bytes);
}

function setupActiveSession(t, { roomId = 'room-bounds', configPatch = {}, humanCount = 3 } = {}) {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, humanCount);
  const bank = makeBank({ dir, clock, identity, configPatch });
  const chainKeys = [];
  for (let i = 0; i < humanCount; i += 1) {
    const k = chainKeyPair(100 + i);
    chainKeys.push(k);
    bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: k.publicKeyHex });
  }
  const peers = accounts.slice(0, humanCount).map((a, i) => ({ peerId: `peer-${i}`, playerId: a.playerId, role: 'player', name: a.name, registered: true }));
  const seatPlayerIds = [accounts[0].playerId, ...accounts.slice(1).map((a) => a.playerId).sort()];
  const seatByPid = seatPlayerIds.map((pid) => accounts.find((a) => a.playerId === pid));
  const seatKeys = seatByPid.map((a) => chainKeys[accounts.indexOf(a)]);
  const req = bank.createSessionRequest({
    roomId, onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-0',
    seatPlayerIds, botCount: 0, settings: { boardId: 'town', trophiesToWin: 1 }, profile: 'online',
  });
  const sid = req.sessionIdHex;
  const mk = minerKeys(60);
  for (let id = 0; id < 4; id += 1) {
    const slot = req.minerSlots.find((m) => m.id === id);
    bank.submitMinerKey({ sessionIdHex: sid, peerId: slot.ownerPeerId, minerId: id, pubkeyHex: mk[id].publicKeyHex });
  }
  for (let pid = 0; pid < req.plan.feePlan.length; pid += 1) {
    const f = req.plan.feePlan[pid];
    bank.submitFee({ sessionIdHex: sid, playerId: seatPlayerIds[pid], pid, feeRecordHex: signFeeFor(seatKeys[pid], sid, pid, f.kind, f.amount, f.nonce) });
  }
  assert.equal(bank.ledger.sessions.get(sid).status, 'active');
  return { dir, clock, bank, accounts, sid, req, mk, roomId };
}

test('P0-4: party payload/block bounds reject junk before hashing/replay, while valid blocks and settlement still pass', (t) => {
  const s = setupActiveSession(t, { configPatch: { sessionRetentionMs: 60000 } });
  const { bank, sid, mk } = s;
  const session = bank.ledger.sessions.get(sid);
  const chain = buildPartyChain({ session, minerKeyPairs: mk });

  // Legitimate first block (canonical party payloads ≤ 13 bytes) is accepted.
  const validSubmit = bank.submitBlocks({ sessionIdHex: sid, blocks: [chain.blocks[0]] });
  assert.equal(validSubmit.ok, true);
  assert.equal(validSubmit.accepted, 1);

  // A block with an oversized payload (> max(13, k+1) bytes) is rejected before any hex regex/hash.
  const oversizedBlock = {
    headerHex: chain.blocks[0].headerHex,
    payloadsHex: chain.blocks[0].payloadsHex.map((h, i) => (i === 0 ? 'ab'.repeat(100) : h)),
    commitsHex: chain.blocks[0].commitsHex,
  };
  assert.throws(
    () => bank.submitBlocks({ sessionIdHex: sid, blocks: [oversizedBlock] }),
    (e) => e.status === 400 && e.code === 'BAD_BLOCKS',
  );
  const badChain = chain.blocks.map((b, i) => (i === 0 ? oversizedBlock : b));
  assert.throws(
    () => bank.settleSessionWithReplay({ sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: badChain }),
    (e) => e.status === 400 && e.code === 'BAD_BLOCKS',
  );

  // More blocks than maxEpochs+8 is rejected with CHAIN_DISCONTINUITY before normalizing any block.
  const tooMany = new Array(PARTY_DEFAULTS.maxEpochs + 9).fill(chain.blocks[0]);
  assert.throws(
    () => bank.settleSessionWithReplay({ sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: tooMany }),
    (e) => e.status === 400 && e.code === 'CHAIN_DISCONTINUITY',
  );

  // Unmodified chain still settles normally.
  const res = bank.settleSessionWithReplay({ sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks });
  assert.equal(res.ok, true);
  assert.equal(res.duplicate, false);
  assert.equal(res.session.status, 'settled');
});

test('P0-4: terminal sessions (settled) are evicted after sessionRetentionMs; duplicate settle then returns NO_SESSION', (t) => {
  const s = setupActiveSession(t, { configPatch: { sessionRetentionMs: 60000 } });
  const { bank, clock, sid, mk, roomId } = s;
  const session = bank.ledger.sessions.get(sid);
  const chain = buildPartyChain({ session, minerKeyPairs: mk });
  const settled = bank.settleSessionWithReplay({ sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks });
  assert.equal(settled.session.status, 'settled');
  // Populate the genesis cache and ladder outcome tracking as a live server would.
  assert.ok(bank.getSessionJson(sid));
  assert.ok(bank.lastSettledByRoom.has(roomId));

  clock.advance(59999);
  bank._sweep();
  assert.equal(bank.getSessionMeta(sid)?.status, 'settled', 'must not evict before retention elapses');

  clock.advance(2);
  bank._sweep();
  assert.equal(bank.getSessionMeta(sid), null);
  assert.equal(bank.ledger.sessions.has(sid), false);
  assert.equal(bank.ledger.settlements.size, 0);
  assert.equal(bank._ladderOutcomeBySid.has(sid), false);
  assert.equal(bank._sessionGenesisCache.has(sid), false);
  assert.equal(bank.lastSettledByRoom.has(roomId), false);
  assert.equal(bank.roomBlocking.has(roomId), false);
  assert.throws(() => bank.getSessionJson(sid), (e) => e.status === 404 && e.code === 'NO_SESSION');
  assert.throws(
    () => bank.settleSessionWithReplay({ sessionIdHex: sid, endBlockHex: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks }),
    (e) => e.status === 404 && e.code === 'NO_SESSION',
  );
});

test('P0-4: cancelled pending sessions are evicted after TTL and stop blocking their room', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, 2);
  const bank = makeBank({ dir, clock, identity, configPatch: { sessionRetentionMs: 60000 } });
  const ck = chainKeyPair(101);
  bank.bindKey({ playerId: accounts[0].playerId, playerSecret: accounts[0].playerSecret, chainPubkey: ck.publicKeyHex });
  const roomId = 'room-cancel';
  const req = bank.createSessionRequest({
    roomId,
    onlinePeers: [{ peerId: 'peer-0', playerId: accounts[0].playerId, role: 'player', name: accounts[0].name }],
    hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-0',
    seatPlayerIds: [accounts[0].playerId], botCount: 1, settings: { boardId: 'town', trophiesToWin: 1 },
  });
  const sid = req.sessionIdHex;
  assert.equal(bank.getSessionMeta(sid)?.status, 'pending');
  assert.equal(bank.roomBlocking.get(roomId)?.has(sid), true);
  bank.cancelSession({ sessionIdHex: sid, requesterPeerId: 'peer-0', hostPeerId: 'peer-0', reason: 'test-cancel' });
  assert.equal(bank.ledger.sessions.get(sid).status, 'cancelled');
  assert.equal(bank.roomBlocking.has(roomId), false);

  clock.advance(60001);
  bank._sweep();
  assert.equal(bank.getSessionMeta(sid), null);
  assert.equal(bank.ledger.sessions.has(sid), false);

  // Room is free again: a fresh session request in the same room succeeds.
  const req2 = bank.createSessionRequest({
    roomId,
    onlinePeers: [{ peerId: 'peer-0', playerId: accounts[0].playerId, role: 'player', name: accounts[0].name }],
    hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-0',
    seatPlayerIds: [accounts[0].playerId], botCount: 1, settings: { boardId: 'town', trophiesToWin: 1 },
  });
  assert.notEqual(req2.sessionIdHex, sid);
});

test('P0-4: session-request cooldown after cancel and per-host per-minute cap return SESSION_RATE_LIMIT', (t) => {
  const dir = makeTmpDir(t);
  const clock = makeClock(1_700_000_000_000);
  const { identity, accounts } = makeIdentities(dir, clock, 1);
  const bank = makeBank({
    dir, clock, identity,
    configPatch: { sessionRetryCooldownMs: 5000, sessionRequestPerMinute: 3, sessionRetentionMs: 60000 },
  });
  const ck = chainKeyPair(101);
  bank.bindKey({ playerId: accounts[0].playerId, playerSecret: accounts[0].playerSecret, chainPubkey: ck.publicKeyHex });
  const peer = { peerId: 'peer-0', playerId: accounts[0].playerId, role: 'player', name: accounts[0].name };
  const reqIn = (roomId) => bank.createSessionRequest({
    roomId, onlinePeers: [peer], hostPlayerId: accounts[0].playerId, hostPeerId: 'peer-0',
    seatPlayerIds: [accounts[0].playerId], botCount: 1, settings: { boardId: 'town', trophiesToWin: 1 },
  });

  const r1 = reqIn('room-throttle');
  bank.cancelSession({ sessionIdHex: r1.sessionIdHex, requesterPeerId: 'peer-0', hostPeerId: 'peer-0' });
  assert.throws(() => reqIn('room-throttle'), (e) => e.status === 429 && e.code === 'SESSION_RATE_LIMIT' && Number(e.details?.retryAfterMs) > 0);
  clock.advance(4999);
  assert.throws(() => reqIn('room-throttle'), (e) => e.status === 429 && e.code === 'SESSION_RATE_LIMIT');
  clock.advance(2);
  const r2 = reqIn('room-throttle'); // accepted #2
  bank.cancelSession({ sessionIdHex: r2.sessionIdHex, requesterPeerId: 'peer-0', hostPeerId: 'peer-0' });
  clock.advance(5001);
  const r3 = reqIn('room-throttle'); // accepted #3
  bank.cancelSession({ sessionIdHex: r3.sessionIdHex, requesterPeerId: 'peer-0', hostPeerId: 'peer-0' });
  clock.advance(5001);
  // 4th request within 60s of the first -> per-host per-minute cap.
  assert.throws(() => reqIn('room-throttle'), (e) => e.status === 429 && e.code === 'SESSION_RATE_LIMIT' && Number(e.details?.retryAfterMs) > 0);
  // A different room does not dodge the host-level cap.
  assert.throws(() => reqIn('room-throttle-other'), (e) => e.status === 429 && e.code === 'SESSION_RATE_LIMIT');
  // After the 60s window rolls past the first accepted request, requests work again.
  clock.advance(45000);
  const r4 = reqIn('room-throttle');
  assert.equal(bank.ledger.sessions.get(r4.sessionIdHex).status, 'pending');
});

test('P0-4: verifiedPrefixes is bounded by maxVerifiedPrefixBytes and evicts oldest/terminal sessions first', (t) => {
  const s1 = setupActiveSession(t, { roomId: 'room-budget-a', configPatch: { maxVerifiedPrefixBytes: 40000 } });
  const session1 = s1.bank.ledger.sessions.get(s1.sid);
  const chain1 = buildPartyChain({ session: session1, minerKeyPairs: s1.mk });
  const firstBlockBytes = s1.bank._verifiedRecordBytes({
    headerHex: chain1.blocks[0].headerHex, payloadsHex: chain1.blocks[0].payloadsHex, commitsHex: chain1.blocks[0].commitsHex,
  });
  assert.ok(firstBlockBytes > 500, `each verified block record has a non-trivial byte estimate (got ${firstBlockBytes})`);

  const subA = s1.bank.submitBlocks({ sessionIdHex: s1.sid, blocks: [chain1.blocks[0]] });
  assert.equal(subA.accepted, 1);
  const prefixA = s1.bank.verifiedPrefixes.get(s1.sid);
  assert.equal(prefixA.bytes, firstBlockBytes);

  // Two other cached prefixes: one older, one newer, each the size of one block. Budget fits 3 blocks + 100.
  const recordB = { headerHex: chain1.blocks[1].headerHex, payloadsHex: chain1.blocks[1].payloadsHex, commitsHex: chain1.blocks[1].commitsHex };
  const blockBytes = s1.bank._verifiedRecordBytes(recordB);
  const otherSid = 'f'.repeat(32);
  const newerSid = 'e'.repeat(32);
  s1.bank.verifiedPrefixes.set(otherSid, { records: [recordB], ctx: {}, lastBlockAtMs: s1.clock.t - 1000, bytes: blockBytes });
  s1.bank.verifiedPrefixes.set(newerSid, { records: [recordB], ctx: {}, lastBlockAtMs: s1.clock.t + 10, bytes: blockBytes });
  s1.bank.cfg.maxVerifiedPrefixBytes = firstBlockBytes + blockBytes * 2 + 100;

  // Appending to A pushes total over budget: the oldest other prefix is evicted, A and the newer one survive.
  const subA2 = s1.bank.submitBlocks({ sessionIdHex: s1.sid, blocks: [chain1.blocks[1]] });
  assert.equal(subA2.accepted, 1);
  assert.equal(s1.bank.verifiedPrefixes.has(otherSid), false, 'oldest prefix was evicted');
  assert.equal(s1.bank.verifiedPrefixes.has(s1.sid), true, 'the session being updated is kept');
  assert.equal(s1.bank.verifiedPrefixes.has(newerSid), true);
  assert.equal(s1.bank.verifiedPrefixes.get(s1.sid).bytes, firstBlockBytes + blockBytes);

  // Terminal sessions are evicted before active ones even if they were touched more recently.
  s1.bank.ledger.sessions.set(newerSid, { sessionIdHex: newerSid, status: 'active', kind: 'party' });
  const sessionA = s1.bank.ledger.sessions.get(s1.sid);
  sessionA.status = 'cancelled'; // simulate terminal state without going through cancel cooldown
  prefixA.lastBlockAtMs = s1.clock.t + 1000;
  s1.bank.verifiedPrefixes.get(newerSid).lastBlockAtMs = 1;
  s1.bank.cfg.maxVerifiedPrefixBytes = firstBlockBytes * 2 + 100;
  s1.bank._enforceVerifiedPrefixBudget(null);
  assert.equal(s1.bank.verifiedPrefixes.has(s1.sid), false, 'terminal prefix is evicted before the older active one');
  assert.equal(s1.bank.verifiedPrefixes.has(newerSid), true, 'active prefix survives while budget allows');
  // Budget 0 disables eviction.
  s1.bank.cfg.maxVerifiedPrefixBytes = 0;
  assert.equal(s1.bank._enforceVerifiedPrefixBudget(null), 0);
});
