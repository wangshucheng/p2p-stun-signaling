import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, deepMerge, PROJECT_ROOT } from '../src/server/config.js';
import { createApp, listen } from '../src/server/http-app.js';
import { silentLogger } from '../src/server/logger.js';
import { bytesToHex, hexToBytes } from '../src/chain/bytes.js';
import { blake3 } from '../src/chain/blake3.js';
import { signBytes } from '../src/chain/keys.js';
import { signFeeRecord, encodeGenesisPreimage } from '../src/chain/protocol.js';
import { deserializePartyState, partyStateRoot } from '../src/chain/party-engine.js';
import { assembleGenesisFields } from '../src/server/chain-bank.js';
import { totalLedgerValueV4 } from './chain-ledger-party-helpers.mjs';
import { makeTmpDir, makeClock, makeIdentities, makeBank, minerKeys, chainKeyPair, buildPartyChain } from './chain-bank-helpers.mjs';

const SECRET = 'test-secret-chain-bank-0123456789';

async function boot(t, overrides = {}) {
  const dir = makeTmpDir(t, 'p2p-chain-bank-http-');
  let cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg = deepMerge(cfg, {
    server: { host: '127.0.0.1', port: 0, secret: SECRET },
    rateLimit: { enabled: true },
    log: { level: 'silent' },
    identity: { file: path.join(dir, 'identity.json') },
    ladder: { file: path.join(dir, 'ladder.json'), minMatchMs: 0 },
    chainBank: { enabled: true, walFile: path.join(dir, 'chain-bank.wal.jsonl'), treasuryKeyFile: path.join(dir, 'treasury.json') },
  });
  cfg = deepMerge(cfg, overrides);
  const app = createApp(cfg, { logger: silentLogger });
  const addr = await listen(app);
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(async () => { await app.close(); });
  const call = (method, pathname, opts) => httpCall(base, method, pathname, opts);
  return { app, base, dir, call };
}

async function httpCall(base, method, pathname, { token, body, rawBody, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.Authorization = 'Bearer ' + token;
  let payload;
  if (rawBody !== undefined) { h['Content-Type'] = 'application/json'; payload = rawBody; }
  else if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + pathname, { method, headers: h, body: payload });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function newIdentity(call, name) {
  const r = await call('POST', '/api/identity', { body: { name } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return { playerId: r.data.identity.playerId, playerSecret: r.data.playerSecret, name };
}

function signFeeHex(chainKey, sessionIdHex, pid, kind, amount, nonce) {
  const rec = signFeeRecord({
    sessionId: hexToBytes(sessionIdHex), pubkey: chainKey.publicKey, playerId: pid, kind, amount: BigInt(amount), nonce,
  }, (m) => signBytes(chainKey.privateKey, m));
  return bytesToHex(rec.bytes);
}

test('HTTP full chain-bank flow: register-key, faucet, session request, miner keys, fees, activation, genesis, big settle body, concurrency, IDOR', async (t) => {
  const env = await boot(t);
  const { app, call } = env;
  // identities: h1 (host), h2, h3 players, spec spectator, plus an outsider for IDOR
  const h1 = await newIdentity(call, '甲');
  const h2 = await newIdentity(call, '乙');
  const h3 = await newIdentity(call, '丙');
  const spec = await newIdentity(call, '观战');
  const outsider = await newIdentity(call, '外人');
  // room + joins
  const cr = await call('POST', '/api/rooms', { body: { name: h1.name, playerId: h1.playerId, playerSecret: h1.playerSecret, roomName: '链测试房' } });
  assert.equal(cr.status, 201, JSON.stringify(cr.data));
  const roomId = cr.data.room.id;
  h1.token = cr.data.token; h1.peerId = cr.data.peerId;
  for (const [acc, spectator] of [[h2, false], [h3, false], [spec, true]]) {
    const jr = await call('POST', `/api/rooms/${roomId}/join`, { body: { name: acc.name, playerId: acc.playerId, playerSecret: acc.playerSecret, spectator } });
    assert.equal(jr.status, 200, JSON.stringify(jr.data));
    acc.token = jr.data.token; acc.peerId = jr.data.peerId;
  }
  const tokenByPeer = new Map([h1, h2, h3, spec].map((a) => [a.peerId, a.token]));
  // outsider's own room
  const crB = await call('POST', '/api/rooms', { body: { name: outsider.name, playerId: outsider.playerId, playerSecret: outsider.playerSecret } });
  assert.equal(crB.status, 201);
  outsider.token = crB.data.token; outsider.peerId = crB.data.peerId;

  // chain keys for the three humans + four miner keys
  const humans = [h1, h2, h3];
  const chainKeys = humans.map((_, i) => chainKeyPair(100 + i));
  const mk = minerKeys(60);
  // register-key: dual factor required (playerSecret + Bearer token bound to same playerId).
  // Valid secret without any token -> 401, no binding and no welcome grant.
  const noTokReg = await call('POST', '/api/chain/bank/register-key', { body: { playerId: h1.playerId, playerSecret: h1.playerSecret, chainPubkey: chainKeys[0].publicKeyHex } });
  assert.equal(noTokReg.status, 401);
  assert.equal(noTokReg.data.error.code, 'UNAUTHORIZED');
  const badTokReg = await call('POST', '/api/chain/bank/register-key', { token: 'invalid.token.value', body: { playerId: h1.playerId, playerSecret: h1.playerSecret, chainPubkey: chainKeys[0].publicKeyHex } });
  assert.equal(badTokReg.status, 401);
  // Another room member's valid token must not bind h1 (token playerId != body playerId).
  const otherTokReg = await call('POST', '/api/chain/bank/register-key', { token: h2.token, body: { playerId: h1.playerId, playerSecret: h1.playerSecret, chainPubkey: chainKeys[0].publicKeyHex } });
  assert.equal(otherTokReg.status, 401);
  assert.equal(otherTokReg.data.error.code, 'UNAUTHORIZED');
  const outsiderTokReg = await call('POST', '/api/chain/bank/register-key', { token: outsider.token, body: { playerId: h1.playerId, playerSecret: h1.playerSecret, chainPubkey: chainKeys[0].publicKeyHex } });
  assert.equal(outsiderTokReg.status, 401);
  assert.equal((await call('GET', `/api/chain/bank/account?playerId=${encodeURIComponent(h1.playerId)}`)).data.bound, false, 'rejected register-key attempts never bind key');

  // register-key: valid token + wrong secret 401, valid token + right secret 200 with welcome grant, duplicate does not mint again
  const badReg = await call('POST', '/api/chain/bank/register-key', { token: h1.token, body: { playerId: h1.playerId, playerSecret: 'nope-wrong', chainPubkey: chainKeys[0].publicKeyHex } });
  assert.equal(badReg.status, 401);
  assert.equal(badReg.data.ok, false);
  assert.equal(badReg.data.error.code, 'UNAUTHORIZED');
  for (let i = 0; i < 3; i += 1) {
    const reg = await call('POST', '/api/chain/bank/register-key', { token: humans[i].token, body: { playerId: humans[i].playerId, playerSecret: humans[i].playerSecret, chainPubkey: chainKeys[i].publicKeyHex } });
    assert.equal(reg.status, 200, JSON.stringify(reg.data));
    assert.equal(reg.data.duplicate, false);
    assert.equal(reg.data.welcomeGranted, '10000');
    assert.equal(reg.data.account.balance, '10000');
    assert.equal(reg.data.chainPubkey, chainKeys[i].publicKeyHex);
  }
  const dupReg = await call('POST', '/api/chain/bank/register-key', { token: h1.token, body: { playerId: h1.playerId, playerSecret: h1.playerSecret, chainPubkey: chainKeys[0].publicKeyHex } });
  assert.equal(dupReg.status, 200, JSON.stringify(dupReg.data));
  assert.equal(dupReg.data.duplicate, true);
  assert.equal(dupReg.data.welcomeGranted, '0');
  assert.equal(dupReg.data.account.balance, '10000');
  // KEY_REBIND_BLOCKED maps to 409 (spec §10.6), not 400: h1 tries rebinding within cooldown to a fresh key.
  const rebindBlocked = await call('POST', '/api/chain/bank/register-key', {
    token: h1.token,
    body: { playerId: h1.playerId, playerSecret: h1.playerSecret, chainPubkey: chainKeyPair(199).publicKeyHex },
  });
  assert.equal(rebindBlocked.status, 409, `expected 409 KEY_REBIND_BLOCKED, got ${rebindBlocked.status} ${JSON.stringify(rebindBlocked.data)}`);
  assert.equal(rebindBlocked.data.error.code, 'KEY_REBIND_BLOCKED');
  // my-account / public account
  const my1 = await call('GET', '/api/chain/bank/my-account', { token: h1.token });
  assert.equal(my1.status, 200);
  assert.equal(my1.data.bound, true);
  assert.equal(my1.data.balance, '10000');
  assert.equal(my1.data.chainPubkey, chainKeys[0].publicKeyHex);
  const pubAcc = await call('GET', `/api/chain/bank/account?playerId=${encodeURIComponent(h2.playerId)}`);
  assert.equal(pubAcc.status, 200);
  assert.equal(pubAcc.data.bound, true);
  assert.equal(pubAcc.data.balance, '10000');
  assert.equal(JSON.stringify(pubAcc.data).includes(h2.playerSecret), false);
  // faucet: 500 once per UTC day
  const f1 = await call('POST', '/api/chain/bank/faucet', { token: h1.token });
  assert.equal(f1.status, 200, JSON.stringify(f1.data));
  assert.deepEqual({ duplicate: f1.data.duplicate, amount: f1.data.amount, balance: f1.data.balance }, { duplicate: false, amount: '500', balance: '10500' });
  const f2 = await call('POST', '/api/chain/bank/faucet', { token: h1.token });
  assert.equal(f2.status, 200);
  assert.deepEqual({ duplicate: f2.data.duplicate, amount: f2.data.amount, balance: f2.data.balance }, { duplicate: true, amount: '0', balance: '10500' });
  // unbound faucet -> 400 PLAYER_KEY_NOT_BOUND
  const fUnbound = await call('POST', '/api/chain/bank/faucet', { token: outsider.token });
  assert.equal(fUnbound.status, 400);
  assert.equal(fUnbound.data.error.code, 'PLAYER_KEY_NOT_BOUND');

  // session/request: non-host 403, host OK
  const others = [h2.playerId, h3.playerId].sort();
  const seatPlayerIds = [h1.playerId, ...others];
  const reqBody = { seatPlayerIds, botCount: 0, settings: { boardId: 'town', trophiesToWin: 10, minigameEveryRounds: 1, evil: 1 }, profile: 'online' };
  const nonHost = await call('POST', '/api/chain/bank/session/request', { token: h2.token, body: reqBody });
  assert.equal(nonHost.status, 403);
  assert.equal(nonHost.data.error.code, 'NOT_HOST');
  const req = await call('POST', '/api/chain/bank/session/request', { token: h1.token, body: reqBody });
  assert.equal(req.status, 200, JSON.stringify(req.data));
  const sid = req.data.sessionIdHex;
  assert.match(sid, /^[0-9a-f]{32}$/);
  assert.equal(req.data.status, 'pending');
  assert.equal(req.data.session.status, 'pending');
  assert.equal(req.data.session.kind, 'party');
  assert.equal(req.data.roomId, roomId);
  assert.equal(req.data.plan.feePlan.length, 3);
  assert.deepEqual(req.data.plan.feePlan.map((f) => f.amount), ['60', '50', '50']);
  assert.deepEqual(req.data.plan.feePlan.map((f) => f.kind), [0, 1, 1]);
  assert.deepEqual(req.data.plan.settings, { boardId: 'town', trophiesToWin: 10, minigameEveryRounds: 1 });
  assert.equal(req.data.minerSlots.length, 4);
  assert.deepEqual(req.data.minerSlots.map((m) => m.id), [0, 1, 2, 3]);
  assert.ok(req.data.minerSlots.every((m) => tokenByPeer.has(m.ownerPeerId)));
  // duplicate request while pending -> 409 ROOM_CHAIN_SESSION_ACTIVE
  const dupReq = await call('POST', '/api/chain/bank/session/request', { token: h1.token, body: reqBody });
  assert.equal(dupReq.status, 409);
  assert.equal(dupReq.data.error.code, 'ROOM_CHAIN_SESSION_ACTIVE');
  // GET session is public; active-session points at pending session
  const g0 = await call('GET', `/api/chain/bank/session/${sid}`);
  assert.equal(g0.status, 200);
  assert.equal(g0.data.sessionIdHex, sid);
  assert.equal(g0.data.genesis, undefined);
  assert.equal(g0.data.plan.feeRecords.length, 3);
  assert.deepEqual(g0.data.plan.pendingFeePids, [0, 1, 2]);
  assert.deepEqual(g0.data.plan.pendingMinerIds, [0, 1, 2, 3]);
  const act0 = await call('GET', `/api/chain/bank/active-session?roomId=${encodeURIComponent(roomId)}`);
  assert.equal(act0.status, 200);
  assert.equal(act0.data.session.sessionIdHex, sid);
  assert.equal(act0.data.session.status, 'pending');
  assert.equal((await call('GET', '/api/chain/bank/active-session?roomId=')).status, 400);
  assert.equal((await call('GET', '/api/chain/bank/active-session?roomId=nope')).data.session, null);
  // invalid session ids / routes
  assert.equal((await call('GET', '/api/chain/bank/session/not-a-session')).status, 404);
  assert.equal((await call('GET', `/api/chain/bank/session/${'ff'.repeat(16)}`)).status, 404);
  assert.equal((await call('GET', `/api/chain/bank/session/${sid}/blocks?fromEpoch=abc`)).status, 400);
  assert.equal((await call('GET', `/api/chain/bank/session/${sid}/blocks?fromEpoch=0`)).data.nextEpoch, 0);

  // miner-key: non-owner token rejected, owners accepted
  const slot0 = req.data.minerSlots[0];
  const wrongOwnerToken = [...tokenByPeer.entries()].find(([pid]) => pid !== slot0.ownerPeerId)[1];
  const mkBad = await call('POST', `/api/chain/bank/session/${sid}/miner-key`, { token: wrongOwnerToken, body: { minerId: 0, pubkeyHex: mk[0].publicKeyHex } });
  assert.equal(mkBad.status, 403);
  assert.equal(mkBad.data.error.code, 'NOT_SLOT_OWNER');
  for (const slot of req.data.minerSlots) {
    const r = await call('POST', `/api/chain/bank/session/${sid}/miner-key`, { token: tokenByPeer.get(slot.ownerPeerId), body: { minerId: slot.id, pubkeyHex: mk[slot.id].publicKeyHex } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.submitted, true);
    assert.equal(r.data.activated, false);
  }
  // submit-fee: wrong pid rejected, then all three pay -> auto activate
  const feePlan = req.data.plan.feePlan;
  const keyByPid = feePlan.map((f) => chainKeys.find((k) => k.publicKeyHex === f.pubkeyHex));
  const fee0 = signFeeHex(keyByPid[0], sid, 0, feePlan[0].kind, feePlan[0].amount, feePlan[0].nonce);
  const wrongPid = await call('POST', `/api/chain/bank/session/${sid}/submit-fee`, { token: h2.token, body: { pid: 0, feeRecordHex: fee0 } });
  assert.equal(wrongPid.status, 403);
  assert.equal(wrongPid.data.error.code, 'FEE_PID_NOT_YOURS');
  const accByPid = feePlan.map((f) => humans.find((a) => a.playerId === seatPlayerIds[f.pid]));
  let lastFee = null;
  for (let pid = 0; pid < 3; pid += 1) {
    const f = feePlan[pid];
    const hex = signFeeHex(keyByPid[pid], sid, pid, f.kind, f.amount, f.nonce);
    lastFee = await call('POST', `/api/chain/bank/session/${sid}/submit-fee`, { token: accByPid[pid].token, body: { pid, feeRecordHex: hex } });
    assert.equal(lastFee.status, 200, JSON.stringify(lastFee.data));
  }
  assert.equal(lastFee.data.activated, true);
  // GET session: active with verifiable genesis
  const g1 = await call('GET', `/api/chain/bank/session/${sid}`);
  assert.equal(g1.status, 200);
  assert.equal(g1.data.status, 'active');
  assert.equal(g1.data.session.status, 'active');
  const gen = g1.data.genesis;
  assert.ok(gen);
  assert.equal(gen.sessionIdHex, sid);
  assert.equal(gen.players.length, 3);
  assert.equal(gen.miners.length, 4);
  assert.deepEqual(gen.miners.map((m) => m.pubkeyHex), mk.map((k) => k.publicKeyHex));
  const pre = encodeGenesisPreimage(assembleGenesisFields(gen));
  assert.equal(bytesToHex(pre), g1.data.genesisPreimageHex);
  assert.equal(bytesToHex(blake3(pre)), g1.data.genesisHashHex);
  assert.equal(bytesToHex(app.chainBank.ledger.sessions.get(sid).genesisHash), g1.data.genesisHashHex);
  const ps = deserializePartyState(hexToBytes(gen.initialStateHex));
  assert.equal(bytesToHex(partyStateRoot(ps)), gen.initialStateRootHex);
  assert.equal(ps.core.gameId, 'g' + sid);
  // balances after activation: host paid 60 (from 10500), others 50 each (from 10000)
  assert.equal((await call('GET', '/api/chain/bank/my-account', { token: h1.token })).data.balance, '10440');
  assert.equal((await call('GET', '/api/chain/bank/my-account', { token: h2.token })).data.balance, '9950');
  assert.equal((await call('GET', '/api/chain/bank/my-account', { token: h3.token })).data.balance, '9950');
  // active session cannot be cancelled manually via HTTP
  const cancelActive = await call('POST', `/api/chain/bank/session/${sid}/cancel`, { token: h1.token, body: {} });
  assert.equal(cancelActive.status, 409);
  assert.equal(cancelActive.data.error.code, 'ACTIVE_CANCEL_DISABLED');

  // build the real deterministic chain for this session
  const bank = app.chainBank;
  const session = bank.ledger.sessions.get(sid);
  const chain = buildPartyChain({ session, minerKeyPairs: mk, maxEpochsCap: 2400 });
  const settlePayload = { endBlock: chain.endBlockHex, rewards: chain.rewards, blocks: chain.blocks };
  const rawJson = JSON.stringify(settlePayload);
  // Pad with trailing JSON whitespace so the body is > 100KB (above the 64KB default limit) yet valid JSON.
  const padTo = 120 * 1024;
  const paddedRaw = rawJson.length >= padTo ? rawJson : rawJson + ' '.repeat(padTo - rawJson.length);
  assert.ok(Buffer.byteLength(paddedRaw) > 100 * 1024, 'settle body must exceed 100KB');
  assert.ok(Buffer.byteLength(paddedRaw) < 8 * 1024 * 1024);

  // cross-room IDOR: outsider token cannot settle or submit fees, and nothing changes on the ledger
  const evBefore = bank.ledger.events.length;
  const idorSettle = await call('POST', `/api/chain/bank/session/${sid}/settle`, { token: outsider.token, rawBody: paddedRaw });
  assert.equal(idorSettle.status, 403);
  assert.equal(idorSettle.data.error.code, 'SESSION_ROOM_MISMATCH');
  const idorFee = await call('POST', `/api/chain/bank/session/${sid}/submit-fee`, { token: outsider.token, body: { pid: 0, feeRecordHex: fee0 } });
  assert.equal(idorFee.status, 403);
  assert.equal(idorFee.data.error.code, 'SESSION_ROOM_MISMATCH');
  assert.equal(bank.ledger.events.length, evBefore);
  assert.equal(bank.ledger.sessions.get(sid).status, 'active');

  // normal routes still enforce the 64KB global limit: 100KB playerSecret -> 413
  const bigReg = await call('POST', '/api/chain/bank/register-key', { body: { playerId: h1.playerId, playerSecret: 'x'.repeat(100 * 1024), chainPubkey: chainKeys[0].publicKeyHex } });
  assert.equal(bigReg.status, 413);
  assert.equal(bigReg.data.error.code, 'BODY_TOO_LARGE');

  // concurrent settle from two room members: both 200 (one padded >100KB body), exactly one applies
  const [s1, s2] = await Promise.all([
    call('POST', `/api/chain/bank/session/${sid}/settle`, { token: h1.token, rawBody: paddedRaw }),
    call('POST', `/api/chain/bank/session/${sid}/settle`, { token: h2.token, body: settlePayload }),
  ]);
  assert.equal(s1.status, 200, JSON.stringify(s1.data).slice(0, 300));
  assert.equal(s2.status, 200, JSON.stringify(s2.data).slice(0, 300));
  const dups = [s1.data.duplicate, s2.data.duplicate].sort();
  assert.deepEqual(dups, [false, true]);
  const first = s1.data.duplicate === false ? s1.data : s2.data;
  assert.equal(first.ok, true);
  assert.equal(first.result, chain.result);
  assert.equal(first.winnerSeat, chain.winnerSeat);
  assert.equal(first.session.status, 'settled');
  assert.equal(first.ladderRecorded, true);
  assert.equal(first.session.poolPayouts.length, 1);
  assert.equal(first.session.poolPayouts[0].amount, '150');
  assert.equal(first.session.poolPayouts[0].pubkey, chainKeys[chain.winnerSeat].publicKeyHex);
  assert.equal(first.session.roomId, roomId);
  // ledger: only one new settle event, ladder recorded once, balances credited once
  const settleEvents = bank.ledger.events.slice(evBefore).filter((e) => e.type === 'settle');
  assert.equal(settleEvents.length, 1);
  assert.equal(app.ladder.matches.size, 1);
  assert.equal(app.ladder.hasMatch('chain-' + sid), true);
  const winnerAcc = humans.find((a) => a.playerId === seatPlayerIds[chain.winnerSeat]);
  const winnerMy = await call('GET', '/api/chain/bank/my-account', { token: winnerAcc.token });
  const baseBefore = winnerAcc === h1 ? 10440 : 9950;
  assert.equal(Number(winnerMy.data.balance), baseBefore + 150);
  for (const acc of humans) {
    if (acc === winnerAcc) continue;
    const bal = Number((await call('GET', '/api/chain/bank/my-account', { token: acc.token })).data.balance);
    assert.equal(bal, acc === h1 ? 10440 : 9950, 'losers keep exactly their post-entry balance');
  }
  assert.equal(totalLedgerValueV4(bank.ledger), 100000000n);
  // room can now see the settled session via active-session (recent summary), and GET reflects settled
  const actAfter = await call('GET', `/api/chain/bank/active-session?roomId=${encodeURIComponent(roomId)}`);
  assert.equal(actAfter.data.session.sessionIdHex, sid);
  assert.equal(actAfter.data.session.status, 'settled');
  const gAfter = await call('GET', `/api/chain/bank/session/${sid}`);
  assert.equal(gAfter.data.status, 'settled');
  assert.equal(gAfter.data.genesisHashHex, g1.data.genesisHashHex);
  // genesis is built once per session; blocks endpoint still answers after settle (prefix cache is per-process)
  const blocksRes = await call('GET', `/api/chain/bank/session/${sid}/blocks?fromEpoch=0`);
  assert.equal(blocksRes.status, 200);
  assert.equal(typeof blocksRes.data.nextEpoch, 'number');
});

test('HTTP rate limit: chainBank bucket returns 429 with Retry-After for repeated faucet calls', async (t) => {
  const env = await boot(t, { rateLimit: { chainBank: { capacity: 2, refillPerSec: 0.01 } } });
  const { call } = env;
  const a = await newIdentity(call, '限流甲');
  const cr = await call('POST', '/api/rooms', { body: { name: a.name, playerId: a.playerId, playerSecret: a.playerSecret } });
  a.token = cr.data.token;
  const ck = chainKeyPair(130);
  const reg = await call('POST', '/api/chain/bank/register-key', { token: a.token, body: { playerId: a.playerId, playerSecret: a.playerSecret, chainPubkey: ck.publicKeyHex } });
  assert.equal(reg.status, 200);
  const r1 = await call('POST', '/api/chain/bank/faucet', { token: a.token });
  assert.equal(r1.status, 200);
  const r2 = await call('POST', '/api/chain/bank/faucet', { token: a.token });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.duplicate, true);
  const r3 = await call('POST', '/api/chain/bank/faucet', { token: a.token });
  assert.equal(r3.status, 429);
  assert.equal(r3.data.ok, false);
  assert.equal(r3.data.error.code, 'RATE_LIMITED');
  const retryAfter = r3.headers.get('retry-after');
  assert.ok(retryAfter && Number(retryAfter) >= 1, `Retry-After header expected, got ${retryAfter}`);
  // server still healthy after a 429
  const health = await call('GET', '/api/health');
  assert.equal(health.status, 200);
});

test('HTTP chain bank disabled -> 503 CHAIN_BANK_DISABLED', async (t) => {
  const env = await boot(t, { chainBank: { enabled: false } });
  const r = await env.call('GET', '/api/chain/bank/active-session?roomId=ABCD');
  assert.equal(r.status, 503);
  assert.equal(r.data.error.code, 'CHAIN_BANK_DISABLED');
  const r2 = await env.call('GET', '/api/chain/bank/account?playerId=player_abcdef');
  assert.equal(r2.status, 503);
  assert.equal(env.app.chainBank, null, 'lazy singleton stays null when disabled');
});

test('room broadcast messages: chain-bank lifecycle notifications are lightweight and reach waiting peers', async () => {
  // Unit-level: exercise ChainBank onRoomEvent payload shapes used by the HTTP singleton.
  const dir = makeTmpDir({ after() {} });
  try {
    const clock = makeClock();
    const { identity, accounts } = makeIdentities(dir, clock, 3);
    const events = [];
    const bank = makeBank({ dir, clock, identity, onRoomEvent: (roomId, type, payload) => events.push({ roomId, type, payload }) });
    const keys = [chainKeyPair(140), chainKeyPair(141)];
    for (let i = 0; i < 2; i += 1) bank.bindKey({ playerId: accounts[i].playerId, playerSecret: accounts[i].playerSecret, chainPubkey: keys[i].publicKeyHex });
    const peers = [
      { peerId: 'p1', playerId: accounts[0].playerId, role: 'player', name: 'A' },
      { peerId: 'p2', playerId: accounts[1].playerId, role: 'player', name: 'B' },
    ];
    const seatPlayerIds = [accounts[0].playerId, accounts[1].playerId];
    const req = bank.createSessionRequest({ roomId: 'ROOM-X', onlinePeers: peers, hostPlayerId: accounts[0].playerId, hostPeerId: 'p1', seatPlayerIds, botCount: 1, settings: { trophiesToWin: 1 }, profile: 'online' });
    bank.cancelSession({ sessionIdHex: req.sessionIdHex, requesterPeerId: 'p1', hostPeerId: 'p1', reason: 'test' });
    for (const e of events) {
      assert.equal(e.roomId, 'ROOM-X');
      assert.equal(e.type, 'chain-bank');
      assert.ok(Buffer.byteLength(JSON.stringify(e.payload)) < 1024, 'room broadcast stays lightweight');
      assert.equal(typeof e.payload.subtype, 'string');
      assert.equal(e.payload.sessionIdHex, req.sessionIdHex);
    }
    assert.deepEqual(events.map((e) => e.payload.subtype), ['prepare', 'cancelled']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});