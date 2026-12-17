import test from 'node:test';
import assert from 'node:assert/strict';
import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, utf8, concatBytes } from '../src/chain/bytes.js';
import { makeSigner, verifyBytes } from '../src/chain/keys.js';
import { deterministicKey } from '../src/chain/simulation.js';
import {
  entityKey, selectionSeed, consecutiveNominations, recordHistory, selectMiners,
  attackProbability, verifyEquivocationEvidence,
} from '../src/chain/miner-select.js';
import { PROTOCOL_VERSION, signBlockHeader, decodeBlockHeader } from '../src/chain/protocol.js';
import { LedgerService } from '../src/chain/ledger.js';

const p0 = deterministicKey('player', 'p0');
const p1 = deterministicKey('player', 'p1');

function makePool(n = 8) {
  return Array.from({ length: n }, (_, i) => {
    const kp = deterministicKey('pool', String(i));
    return {
      minerId: i, pubkey: kp.publicKey, pubkeyHex: kp.publicKeyHex,
      paymentAccount: `acct-${i}`, asn: `AS6450${i}`,
      stake: BigInt(100 + i * 10), reputation: 40 + i,
    };
  });
}

function makePlayers({ nom0 = 2, nom1 = 5, nonce0 = blake3(utf8('p0-nonce')), nonce1 = blake3(utf8('p1-nonce')) } = {}) {
  return [
    { id: 0, pubkey: p0.publicKey, paymentAccount: 'acct-p0', nonce: nonce0, nomination: nom0 },
    { id: 1, pubkey: p1.publicKey, paymentAccount: 'acct-p1', nonce: nonce1, nomination: nom1 },
  ];
}

test('hybrid selection: 2 nominations + 2 system draws, deterministic seed, fully constrained order', () => {
  const pool = makePool(8);
  const players = makePlayers();
  const systemEntropy = blake3(utf8('system-entropy-1'));
  const input = { players, pool, systemEntropy, minStake: 50n };
  const a = selectMiners(input);
  assert.equal(a.ok, true);
  assert.equal(a.miners.length, 4);
  assert.deepEqual(a.miners.map((m) => m.id), [0, 1, 2, 3]);
  assert.deepEqual(a.miners.map((m) => m.order), [0, 1, 2, 3]);
  assert.equal(new Set(a.miners.map((m) => m.minerId)).size, 4, 'four distinct miners');
  assert.equal(new Set(a.miners.map((m) => m.pubkeyHex || bytesToHex(m.pubkey))).size, 4, 'four distinct pubkeys');
  const via = a.miners.map((m) => m.via);
  assert.equal(via.filter((v) => v === 'nomination:p0').length, 1);
  assert.equal(via.filter((v) => v === 'nomination:p1').length, 1);
  assert.equal(via.filter((v) => v === 'system_draw').length, 2);
  assert.ok(a.miners.some((m) => m.minerId === 2 && m.via === 'nomination:p0'));
  assert.ok(a.miners.some((m) => m.minerId === 5 && m.via === 'nomination:p1'));
  // seed = Blake3(P0_nonce || P1_nonce || system_entropy); neither player alone controls it
  const expectedSeed = selectionSeed(players[0].nonce, players[1].nonce, systemEntropy);
  assert.equal(a.seedHex, bytesToHex(expectedSeed));
  assert.equal(a.seedHex, bytesToHex(blake3(concatBytes(players[0].nonce, players[1].nonce, systemEntropy))));
  // deterministic for identical inputs
  const b = selectMiners(input);
  assert.equal(b.seedHex, a.seedHex);
  assert.deepEqual(b.miners.map((m) => m.minerId), a.miners.map((m) => m.minerId));
  assert.deepEqual(a.nominations.map((m) => m.minerId).sort(), [2, 5]);
  assert.equal(a.drawn.length, 2);
  // varying one side's nonce changes the seed and therefore the shuffle/draw
  const seeds = new Set();
  for (let i = 0; i < 5; i += 1) {
    const c = selectMiners({
      ...input,
      players: makePlayers({ nonce0: blake3(utf8(`p0-nonce-${i}`)) }),
    });
    assert.equal(c.ok, true);
    assert.notEqual(c.seedHex, a.seedHex);
    seeds.add(c.seedHex);
  }
  assert.equal(seeds.size, 5);
  // nomination can also be given by pubkey hex
  const byPk = selectMiners({
    ...input,
    players: makePlayers({ nom0: pool[2].pubkeyHex, nom1: pool[5].pubkeyHex }),
  });
  assert.equal(byPk.ok, true);
  assert.ok(byPk.miners.some((m) => m.minerId === 2 && m.via === 'nomination:p0'));
  assert.ok(byPk.miners.some((m) => m.minerId === 5 && m.via === 'nomination:p1'));
});

test('constraints: stake threshold, one-entity-one-seat, players excluded, duplicate/invalid nominations', () => {
  const basePool = makePool(8);
  const players = makePlayers();
  const systemEntropy = blake3(utf8('sys-2'));

  // stake below minStake is rejected from the eligible pool
  const lowStakePool = basePool.map((m) => (m.minerId === 7 ? { ...m, stake: 10n } : m));
  let r = selectMiners({ players: makePlayers({ nom0: 2, nom1: 7 }), pool: lowStakePool, systemEntropy, minStake: 50n });
  assert.equal(r.ok, false);
  assert.match(r.error, /not eligible/);
  const lowStake = selectMiners({ players: makePlayers({ nom0: 2, nom1: 5 }), pool: lowStakePool, systemEntropy, minStake: 50n });
  assert.equal(lowStake.ok, true);
  assert.ok(lowStake.rejected.some((x) => x.minerId === 7 && x.reason.includes('stake_below_min')));
  assert.ok(!lowStake.miners.some((m) => m.minerId === 7));

  // one entity one seat: duplicate pubkey, duplicate payment account, duplicate ASN are all rejected
  const dupKeyPool = [...basePool, { ...basePool[1], minerId: 20, paymentAccount: 'acct-20', asn: 'AS99920' }];
  r = selectMiners({ players: makePlayers({ nom0: 2, nom1: 20 }), pool: dupKeyPool, systemEntropy, minStake: 50n });
  assert.equal(r.ok, false);
  assert.match(r.error, /not eligible/);
  const dupKeyOk = selectMiners({ players, pool: dupKeyPool, systemEntropy, minStake: 50n });
  assert.equal(dupKeyOk.ok, true);
  assert.ok(dupKeyOk.rejected.some((x) => x.minerId === 20 && x.reason.includes('duplicate_entity')));

  const dupAcctPool = [...basePool, { ...basePool[3], minerId: 21, pubkey: deterministicKey('pool', 'acct-dup').publicKey, asn: 'AS99921' }];
  const dupAcct = selectMiners({ players, pool: dupAcctPool, systemEntropy, minStake: 50n });
  assert.equal(dupAcct.ok, true);
  assert.ok(dupAcct.rejected.some((x) => x.minerId === 21 && x.reason.includes('duplicate_entity')));

  const dupAsnPool = [...basePool, { ...basePool[4], minerId: 22, pubkey: deterministicKey('pool', 'asn-dup').publicKey, paymentAccount: 'acct-22' }];
  const dupAsn = selectMiners({ players, pool: dupAsnPool, systemEntropy, minStake: 50n });
  assert.equal(dupAsn.ok, true);
  assert.ok(dupAsn.rejected.some((x) => x.minerId === 22 && x.reason.includes('duplicate_entity')));

  // players (by pubkey or payment account) may not be miners
  const playerAsMiner = [
    ...basePool.slice(0, 6),
    { minerId: 30, pubkey: p0.publicKey, paymentAccount: 'acct-30', asn: 'AS99930', stake: 500n, reputation: 90 },
    { minerId: 31, pubkey: deterministicKey('pool', 'pm-acct').publicKey, paymentAccount: 'acct-p0', asn: 'AS99931', stake: 500n, reputation: 90 },
  ];
  r = selectMiners({ players, pool: playerAsMiner, systemEntropy, minStake: 50n });
  assert.equal(r.ok, true);
  assert.ok(r.rejected.some((x) => x.minerId === 30 && x.reason.includes('player_is_miner')));
  assert.ok(r.rejected.some((x) => x.minerId === 31 && x.reason.includes('player_account_is_miner')));
  assert.ok(!r.miners.some((m) => m.minerId === 30 || m.minerId === 31));

  // both players nominating the same miner is rejected
  r = selectMiners({ players: makePlayers({ nom0: 2, nom1: 2 }), pool: basePool, systemEntropy, minStake: 50n });
  assert.equal(r.ok, false);
  assert.match(r.error, /duplicate nomination/);
  // two separate pool entries from the same entity can never both be nominated or drawn
  const sameEntityNom = selectMiners({
    players: makePlayers({ nom0: 1, nom1: 20 }), pool: dupKeyPool, systemEntropy, minStake: 50n,
  });
  assert.equal(sameEntityNom.ok, false);
  // not enough eligible / not enough draw candidates
  r = selectMiners({ players, pool: basePool.slice(0, 3), systemEntropy, minStake: 50n });
  assert.equal(r.ok, false);
  assert.match(r.error, /not enough eligible/);
  r = selectMiners({ players: makePlayers({ nom0: 2, nom1: 3 }), pool: basePool.slice(0, 5), systemEntropy, minStake: 50n });
  assert.equal(r.ok, true, '5 eligible = 2 nominated + 3 candidates, draw 2 works');
  assert.equal(r.miners.length, 4);
  assert.equal(new Set(r.miners.map((m) => m.minerId)).size, 4);
  // entityKey is the pubkey|account|asn tuple
  assert.equal(entityKey(basePool[0]), `${basePool[0].pubkeyHex}|acct-0|AS64500`);
});

test('conflict avoidance: same miner cannot be nominated > maxConsecutive games in a row for one player', () => {
  const pool = makePool(8);
  const systemEntropy = blake3(utf8('sys-3'));
  let history = [];
  for (let i = 0; i < 2; i += 1) {
    history = recordHistory(history, {
      epoch: i, nominations: [{ playerId: 0, minerId: 2 }, { playerId: 1, minerId: 5 }], selected: [2, 5],
    });
  }
  assert.equal(consecutiveNominations(history, 0, 2), 2);
  assert.equal(consecutiveNominations(history, 1, 5), 2);
  assert.equal(consecutiveNominations(history, 0, 5), 0);
  // below limit: still allowed
  let ok = selectMiners({ players: makePlayers(), pool, systemEntropy, history, minStake: 50n, maxConsecutive: 3 });
  assert.equal(ok.ok, true);
  // third consecutive game hits the limit: miner 2 is ineligible for p0's nomination
  history = recordHistory(history, {
    epoch: 2, nominations: [{ playerId: 0, minerId: 2 }, { playerId: 1, minerId: 5 }], selected: [2, 5],
  });
  assert.equal(consecutiveNominations(history, 0, 2), 3);
  const blocked = selectMiners({ players: makePlayers(), pool, systemEntropy, history, minStake: 50n, maxConsecutive: 3 });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /not eligible|conflict avoidance/);
  assert.ok(blocked.rejected.some((x) => x.minerId === 2 && x.reason.some((c) => c.includes('conflict'))));
  // a different nomination for p0 succeeds; miner 5 is also blocked for p1 since p1 nominated it 3 times
  const fresh = selectMiners({ players: makePlayers({ nom0: 3, nom1: 6 }), pool, systemEntropy, history, minStake: 50n, maxConsecutive: 3 });
  assert.equal(fresh.ok, true);
  assert.ok(fresh.rejected.some((x) => x.minerId === 2));
  assert.ok(fresh.rejected.some((x) => x.minerId === 5));
  // custom maxConsecutive
  const strict = selectMiners({ players: makePlayers(), pool, systemEntropy, history: history.slice(0, 1), minStake: 50n, maxConsecutive: 1 });
  assert.equal(strict.ok, false);
});

test('reputation/stake weighted system draw favors higher weight candidates', () => {
  const pool = [
    { minerId: 0, pubkey: deterministicKey('w', '0').publicKey, paymentAccount: 'a0', asn: 'AS1', stake: 100n, reputation: 10 },
    { minerId: 1, pubkey: deterministicKey('w', '1').publicKey, paymentAccount: 'a1', asn: 'AS2', stake: 100n, reputation: 10 },
    { minerId: 2, pubkey: deterministicKey('w', '2').publicKey, paymentAccount: 'a2', asn: 'AS3', stake: 10n, reputation: 0 }, // weight 1000
    { minerId: 3, pubkey: deterministicKey('w', '3').publicKey, paymentAccount: 'a3', asn: 'AS4', stake: 1000n, reputation: 100 }, // weight 200000
    { minerId: 4, pubkey: deterministicKey('w', '4').publicKey, paymentAccount: 'a4', asn: 'AS5', stake: 100n, reputation: 10 },
    { minerId: 5, pubkey: deterministicKey('w', '5').publicKey, paymentAccount: 'a5', asn: 'AS6', stake: 100n, reputation: 10 },
  ];
  let countLow = 0;
  let countHigh = 0;
  for (let i = 0; i < 160; i += 1) {
    const r = selectMiners({
      players: makePlayers({ nom0: 0, nom1: 1 }), pool, minStake: 1n,
      systemEntropy: blake3(utf8(`weight-entropy-${i}`)),
    });
    assert.equal(r.ok, true);
    if (r.drawn.some((m) => m.minerId === 2)) countLow += 1;
    if (r.drawn.some((m) => m.minerId === 3)) countHigh += 1;
  }
  assert.ok(countHigh > countLow, `high weight drawn ${countHigh} times, low weight ${countLow} times`);
  assert.ok(countHigh > 30, `high weight should be drawn frequently (got ${countHigh}/160)`);
});

test('attack probability table matches §13 (pure random 4r^3, hybrid r^2, player-nominated 1)', () => {
  for (const r of [0.05, 0.1, 0.2]) {
    assert.ok(Math.abs(attackProbability('pure_random', r) - 4 * r ** 3) < 1e-12);
    assert.ok(Math.abs(attackProbability('hybrid', r) - r ** 2) < 1e-12);
  }
  assert.ok(Math.abs(attackProbability('hybrid', 0.05) - 0.0025) < 1e-12);
  assert.ok(Math.abs(attackProbability('hybrid', 0.2) - 0.04) < 1e-12);
  assert.equal(attackProbability('player_nominated', 0.05), 1);
  assert.throws(() => attackProbability('unknown', 0.1), /unknown selection model/);
});

test('equivocation evidence: two conflicting signed headers by same proposer, usable for slashing', () => {
  const miner = deterministicKey('miner', 'equivocator');
  const sign = makeSigner(miner).sign;
  const sessionId = new Uint8Array(16).fill(7);
  const base = {
    version: PROTOCOL_VERSION, sessionId, epoch: 3,
    prevStateRoot: blake3(utf8('prev')), commitRoot: blake3(utf8('commit')),
    revealRoot: blake3(utf8('reveal')), newStateRoot: blake3(utf8('state-a')),
    proposerId: 2,
  };
  const bytesA = signBlockHeader(base, sign);
  const bytesB = signBlockHeader({ ...base, newStateRoot: blake3(utf8('state-b')) }, sign);
  const headerA = { ...decodeBlockHeader(bytesA), bytes: bytesA };
  const headerB = { ...decodeBlockHeader(bytesB), bytes: bytesB };
  assert.notEqual(bytesToHex(headerA.sig), bytesToHex(headerB.sig));
  assert.equal(verifyEquivocationEvidence(headerA, headerB, verifyBytes, miner.publicKey), true);
  // same header twice is not equivocation
  assert.equal(verifyEquivocationEvidence(headerA, headerA, verifyBytes, miner.publicKey), false);
  // different epoch / proposer / session is not evidence for this height
  const bytesC = signBlockHeader({ ...base, epoch: 4, newStateRoot: blake3(utf8('state-c')) }, sign);
  const headerC = { ...decodeBlockHeader(bytesC), bytes: bytesC };
  assert.equal(verifyEquivocationEvidence(headerA, headerC, verifyBytes, miner.publicKey), false);
  const other = deterministicKey('miner', 'other');
  const wrongKey = signBlockHeader({ ...base, newStateRoot: blake3(utf8('state-d')) }, makeSigner(other).sign);
  const headerD = { ...decodeBlockHeader(wrongKey), bytes: wrongKey };
  assert.equal(verifyEquivocationEvidence(headerA, headerD, verifyBytes, miner.publicKey), false);
  // missing raw bytes -> cannot verify signature preimage
  assert.equal(verifyEquivocationEvidence(decodeBlockHeader(bytesA), headerB, verifyBytes, miner.publicKey), false);
  // ledger slashing hook: stake is reduced on verified equivocation
  const ledger = new LedgerService();
  ledger.createAccount(miner.publicKey, { balance: 100n, staked: 100n });
  assert.equal(verifyEquivocationEvidence(headerA, headerB, verifyBytes, miner.publicKey), true);
  ledger.slash(miner.publicKey, 50n, 'equivocation');
  assert.equal(ledger.getAccount(miner.publicKey).staked, 50n);
  assert.equal(ledger.stats().slashedTotal, '50');
});