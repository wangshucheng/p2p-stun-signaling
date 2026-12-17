import test from 'node:test';
import assert from 'node:assert/strict';
import { blake3, blake3Hex } from '../src/chain/blake3.js';
import {
  bytesToHex, hexToBytes, concatBytes, ByteWriter, ByteReader, canonicalJson, utf8,
} from '../src/chain/bytes.js';
import { keyPairFromSeed, signBytes, verifyBytes, makeSigner } from '../src/chain/keys.js';
import { Q_ONE, HALF_PI_Q, toQ, fromQ, addQ, subQ, mulQ, divQ, sinQ, cosQ, clampQ } from '../src/chain/fixed.js';
import { chainNonce, chacha20Block, ChaChaRng } from '../src/chain/rng.js';
import {
  merkleRootFromNodes, merkleProofFromNodes, verifyMerkleProofFromNodes, cardLeafHash,
  buildDeckTree, verifyCardOpening, computeStateRoot, computeShardRoots, stateRootFromShards, diffShards,
} from '../src/chain/state.js';
import {
  PROTOCOL_VERSION, MSG, VOTE, END_RESULT, BLOCK_HEADER_SIZE, VOTE_SIZE, TX_COMMIT_SIZE,
  TX_REVEAL_OVERHEAD, END_BLOCK_BASE_SIZE, END_BLOCK_SIG_SIZE, HEARTBEAT_SIZE, SESSION_FEE_RECORD_SIZE,
  encodeBlockHeaderPreimage, signBlockHeader, decodeBlockHeader, headerHash, headerPreimageFromBytes,
  encodeVotePreimage, signVote, decodeVote,
  signTxCommit, decodeTxCommit, signTxReveal, decodeTxReveal, computeCommitHash, computeCommitRoot, computeRevealRoot,
  encodeEndBlockPreimage, encodeEndBlock, signEndBlock, decodeEndBlock, verifyEndBlock, computeRewardsRoot,
  signFeeRecord, decodeFeeRecord, verifyFeeRecord,
  decodeGenesis, verifyGenesis,
  encodeSyncReq, encodeSyncResp, decodeSync, signHeartbeat, decodeHeartbeat, sniffMessage,
} from '../src/chain/protocol.js';
import { createSimulation } from '../src/chain/simulation.js';
import {
  DEFAULT_CHAIN_PARAMS, adaptiveWindowMs, estimateEpochMs, computeK, SCENARIO_PRESETS,
  recommendParams, validateChainParams, estimateEpochBandwidth, ewma, p99, EpochTuner, adaptWindow,
} from '../src/chain/params.js';

const kp = (label) => keyPairFromSeed(blake3(utf8(`test-key:${label}`)));
const sid = hexToBytes('00112233445566778899aabbccddeeff');
const root = (n) => blake3(utf8(`root:${n}`));

test('blake3 official vectors: empty, abc, 2048-byte pattern', () => {
  assert.equal(blake3Hex(new Uint8Array(0)), 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262');
  assert.equal(blake3Hex(utf8('abc')), '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85');
  const input = new Uint8Array(2048);
  for (let i = 0; i < input.length; i += 1) input[i] = i % 251;
  assert.equal(blake3Hex(input), 'e776b6028c7cd22a4d0ba182a8bf62205d2ef576467e838ed6f2529b85fba24a');
  assert.equal(blake3(utf8('x')).length, 32);
});

test('ed25519 RFC 8032 vector 1 + tamper detection', () => {
  const seed = hexToBytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
  const pair = keyPairFromSeed(seed);
  assert.equal(bytesToHex(pair.publicKey), 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const sig = signBytes(pair.privateKey, new Uint8Array(0));
  assert.equal(bytesToHex(sig), 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b');
  assert.equal(verifyBytes(pair.publicKey, new Uint8Array(0), sig), true);
  assert.equal(verifyBytes(pair.publicKey, utf8('x'), sig), false);
  const bad = sig.slice(); bad[0] ^= 1;
  assert.equal(verifyBytes(pair.publicKey, new Uint8Array(0), bad), false);
  assert.equal(verifyBytes(new Uint8Array(3), new Uint8Array(0), sig), false);
  const signer = makeSigner(pair);
  assert.equal(signer.publicKeyHex, pair.publicKeyHex);
});

test('chacha20 RFC 8439 block vector + deterministic RNG/shuffle', () => {
  const key = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) key[i] = i;
  const nonce = hexToBytes('000000090000004a00000000');
  const block = chacha20Block(key, 1, nonce);
  assert.equal(block.length, 64);
  const hex = bytesToHex(block);
  assert.ok(hex.startsWith('10f1e7e4d13b5915500fdd1fa32071c4'));
  const rngA = new ChaChaRng(key);
  const rngB = new ChaChaRng(key);
  const seqA = Array.from({ length: 8 }, () => rngA.u32());
  const seqB = Array.from({ length: 8 }, () => rngB.u32());
  assert.deepEqual(seqA, seqB);
  const shuf = new ChaChaRng(key).shuffle([0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(shuf.slice().sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.notDeepEqual(shuf, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(chainNonce(1, 2, 3).length, 12);
  assert.deepEqual(chainNonce(1, 2, 3), chainNonce(1, 2, 3));
  assert.notDeepEqual(chainNonce(1, 2, 3), chainNonce(1, 2, 4));
});

test('canonical bytes: ByteWriter/ByteReader, canonicalJson, hex validation', () => {
  const w = new ByteWriter();
  w.u8(7).u16(0x1234).u32(0xdeadbeef).u64(2n ** 40n).str('锁步').bytes(new Uint8Array([1, 2, 3]));
  const r = new ByteReader(w.finish());
  assert.equal(r.u8(), 7);
  assert.equal(r.u16(), 0x1234);
  assert.equal(r.u32(), 0xdeadbeef);
  assert.equal(r.u64(), 2n ** 40n);
  assert.equal(r.str(), '锁步');
  assert.deepEqual(Array.from(r.bytes(3)), [1, 2, 3]);
  assert.equal(r.remaining, 0);
  assert.throws(() => r.bytes(1));
  const extra = new ByteReader(new Uint8Array([1, 2]));
  extra.u8();
  assert.throws(() => extra.expectEnd('x'));
  assert.throws(() => hexToBytes('abc'));
  assert.throws(() => hexToBytes('zz'));
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  assert.deepEqual(Array.from(utf8('ab')), [97, 98]);
});

test('fixed-point Q32.32 arithmetic and trig are deterministic integer math', () => {
  assert.equal(fromQ(Q_ONE), 1n);
  assert.equal(toQ(3), 3n * Q_ONE);
  assert.equal(addQ(toQ(1), toQ(2)), toQ(3));
  assert.equal(subQ(toQ(5), toQ(2)), toQ(3));
  assert.equal(mulQ(toQ(2), toQ(3)), toQ(6));
  assert.equal(divQ(toQ(6), toQ(3)), toQ(2));
  assert.ok(typeof divQ(toQ(7), toQ(2)) === 'bigint');
  assert.equal(clampQ(toQ(99), toQ(0), toQ(10)), toQ(10));
  assert.equal(sinQ(0n), 0n);
  assert.ok(sinQ(HALF_PI_Q) <= Q_ONE && Q_ONE - sinQ(HALF_PI_Q) < 500n);
  assert.ok(cosQ(0n) === Q_ONE);
  assert.ok(cosQ(HALF_PI_Q) >= -500n && cosQ(HALF_PI_Q) <= 500n);
  assert.equal(sinQ(-HALF_PI_Q), -sinQ(HALF_PI_Q));
  for (let i = 0; i < 20; i += 1) {
    const x = (HALF_PI_Q / 10n) * BigInt(i);
    const s = sinQ(x);
    assert.ok(s >= -Q_ONE && s <= Q_ONE);
    const c = cosQ(x);
    assert.ok(c >= -Q_ONE && c <= Q_ONE);
  }
});

test('merkle proofs, card hash commitments, sharded state root', () => {
  const leaves = Array.from({ length: 16 }, (_, i) => blake3(utf8(`leaf:${i}`)));
  const rootNode = merkleRootFromNodes(leaves);
  for (let i = 0; i < leaves.length; i += 1) {
    const proof = merkleProofFromNodes(leaves, i);
    assert.equal(verifyMerkleProofFromNodes(rootNode, leaves[i], proof), true);
    const tampered = { ...proof, index: (i + 1) % leaves.length };
    assert.equal(verifyMerkleProofFromNodes(rootNode, leaves[i], tampered), false);
  }
  assert.equal(merkleRootFromNodes([]).length, 32);
  assert.equal(merkleRootFromNodes([leaves[0]]).toString(), leaves[0].toString());

  const nonce = hexToBytes('000102030405060708090a0b0c0d0e0f');
  const deck = buildDeckTree([{ cardId: 'strike', nonce }, { cardId: 'guard', nonce }, { cardId: 'heavy', nonce }]);
  const leaf = cardLeafHash('strike', nonce);
  const proof = merkleProofFromNodes(deck.leaves, 0);
  assert.equal(verifyCardOpening(deck.root, leaf, { cardId: 'strike', nonce, proof }), true);
  assert.equal(verifyCardOpening(deck.root, leaf, { cardId: 'guard', nonce, proof }), false);
  const badProof = { ...proof, siblings: [blake3(utf8('bogus')), ...proof.siblings.slice(1)] };
  assert.equal(verifyCardOpening(deck.root, leaf, { cardId: 'strike', nonce, proof: badProof }), false);

  const shards = {
    units: ['u0', 'u1'], entities: ['e0'], hand: [blake3(utf8('h0')), blake3(utf8('h1'))],
    map: ['m0'], turn: ['t0'], rng: ['r0'],
  };
  const shardRoots = computeShardRoots(shards);
  const sr = computeStateRoot(shards);
  assert.deepEqual(stateRootFromShards(shardRoots), sr);
  assert.deepEqual(diffShards(shardRoots, shardRoots), []);
  const altered = { ...shards, turn: ['t1'] };
  const alteredRoots = computeShardRoots(altered);
  assert.deepEqual(diffShards(shardRoots, alteredRoots), ['turn']);
  assert.notDeepEqual(computeStateRoot(altered), sr);
  // domain separation: same shard roots hashed with 0x01 prefix
  assert.equal(bytesToHex(stateRootFromShards(shardRoots)), bytesToHex(blake3(concatBytes(new Uint8Array([1]), ...['units', 'entities', 'hand', 'map', 'turn', 'rng'].map((n) => shardRoots[n])))));
});

test('protocol fixed layouts and signature domains', () => {
  const signer = kp('miner0');
  const signerFn = makeSigner(signer).sign;
  const headerFields = {
    version: PROTOCOL_VERSION, sessionId: sid, epoch: 42, prevStateRoot: root('prev'),
    commitRoot: root('commit'), revealRoot: root('reveal'), newStateRoot: root('new'), proposerId: 0,
  };
  const header = signBlockHeader(headerFields, signerFn);
  assert.equal(header.length, BLOCK_HEADER_SIZE);
  assert.equal(BLOCK_HEADER_SIZE, 214);
  assert.equal(encodeBlockHeaderPreimage(headerFields).length, 150);
  const hd = decodeBlockHeader(header);
  assert.equal(hd.epoch, 42);
  assert.equal(hd.proposerId, 0);
  assert.equal(headerPreimageFromBytes(header).length, 150);
  assert.equal(verifyBytes(signer.publicKey, headerPreimageFromBytes(header), hd.sig), true);
  assert.equal(headerHash(header).length, 32);
  const tampered = header.slice(); tampered[20] ^= 1;
  assert.equal(verifyBytes(signer.publicKey, headerPreimageFromBytes(tampered), hd.sig), false);

  const voteFields = { version: PROTOCOL_VERSION, sessionId: sid, epoch: 42, headerHash: headerHash(header), voterId: 1, voteType: VOTE.APPROVE };
  const vote = signVote(voteFields, signerFn);
  assert.equal(vote.length, VOTE_SIZE);
  assert.equal(VOTE_SIZE, 120);
  const vd = decodeVote(vote);
  assert.equal(vd.preimage.length, 56);
  assert.equal(verifyBytes(signer.publicKey, encodeVotePreimage(voteFields), vd.sig), true);

  const commitHash = computeCommitHash(sid, 42, 0, utf8('payload'), new Uint8Array(16));
  const commit = signTxCommit({ version: PROTOCOL_VERSION, sessionId: sid, epoch: 42, playerId: 0, commit: commitHash }, signerFn);
  assert.equal(commit.length, TX_COMMIT_SIZE);
  assert.equal(TX_COMMIT_SIZE, 119);
  const cd = decodeTxCommit(commit);
  assert.equal(cd.preimage.length, 55);
  assert.equal(verifyBytes(signer.publicKey, cd.preimage, cd.sig), true);

  const payload = utf8('hello!!');
  const reveal = signTxReveal({ version: PROTOCOL_VERSION, sessionId: sid, epoch: 42, playerId: 1, payload, nonce: new Uint8Array(16).fill(3) }, signerFn);
  assert.equal(reveal.length, TX_REVEAL_OVERHEAD + payload.length);
  assert.equal(TX_REVEAL_OVERHEAD, 105);
  const rd = decodeTxReveal(reveal);
  assert.equal(rd.payload.length, 7);
  assert.equal(rd.preimage.length, 41 + payload.length);
  assert.equal(verifyBytes(signer.publicKey, rd.preimage, rd.sig), true);
  assert.deepEqual(computeCommitRoot(sid, 42, [commitHash, null]).length, 32);
  assert.equal(computeRevealRoot([payload, new Uint8Array(0)]).length, 32);
  assert.equal(sniffMessage(header), MSG.BLOCK_HEADER);
  assert.equal(sniffMessage(vote), MSG.VOTE);
  assert.equal(sniffMessage(commit), MSG.TX_COMMIT);
  assert.equal(sniffMessage(reveal), MSG.TX_REVEAL);
});

test('EndBlock: 96+n*65 layout, 95-byte preimage, partial-signature merge, quorum', () => {
  const miners = [0, 1, 2, 3].map((i) => kp(`miner${i}`));
  const pubById = Object.fromEntries(miners.map((k, i) => [i, k.publicKey]));
  const fields = {
    version: PROTOCOL_VERSION, sessionId: sid, lastEpoch: 9, lastBlockHash: root('tip'),
    rewardsRoot: computeRewardsRoot([{ minerId: 0, epochs: 2, amount: '200' }, { minerId: 1, epochs: 1, amount: '100' }]),
    totalFee: 15n, result: END_RESULT.NORMAL,
  };
  assert.equal(encodeEndBlockPreimage(fields).length, 95);
  const signers = miners.slice(0, 3).map((k, i) => ({ id: i, sign: makeSigner(k).sign }));
  const full = signEndBlock(fields, signers);
  assert.equal(full.length, END_BLOCK_BASE_SIZE + 3 * END_BLOCK_SIG_SIZE);
  assert.equal(full.length, 291);
  const decoded = decodeEndBlock(full);
  assert.equal(decoded.preimage.length, 95);
  assert.equal(decoded.minerSigs.length, 3);
  assert.equal(verifyEndBlock(decoded, pubById, verifyBytes, 3).ok, true);
  assert.equal(verifyEndBlock(decoded, pubById, verifyBytes, 3).valid, 3);
  // two signatures must fail quorum
  const partial = signEndBlock(fields, signers.slice(0, 2));
  assert.equal(verifyEndBlock(decodeEndBlock(partial), pubById, verifyBytes, 3).ok, false);
  // merge: a third signer signs the same 95-byte preimage and appends its signature
  const partialDecoded = decodeEndBlock(partial);
  const sig2 = signBytes(miners[2].privateKey, partialDecoded.preimage);
  assert.equal(bytesToHex(partialDecoded.preimage), bytesToHex(decoded.preimage));
  const merged = encodeEndBlock({ ...fields, minerSigs: [...partialDecoded.minerSigs, { minerId: 2, sig: sig2 }] });
  assert.equal(verifyEndBlock(decodeEndBlock(merged), pubById, verifyBytes, 3).ok, true);
  // tamper result -> all signatures invalid
  const tampered = full.slice(); tampered[94] ^= 1;
  assert.equal(verifyEndBlock(decodeEndBlock(tampered), pubById, verifyBytes, 3).ok, false);
  assert.equal(sniffMessage(full), MSG.END_BLOCK);
  // aggregate RewardsRoot ignores order
  assert.equal(
    bytesToHex(computeRewardsRoot([{ minerId: 1, epochs: 1, amount: '100' }, { minerId: 0, epochs: 2, amount: '200' }])),
    bytesToHex(fields.rewardsRoot),
  );
});

test('FeeRecord 109 B + genesis roundtrip via simulation', () => {
  const p = kp('player-fee');
  const rec = signFeeRecord({ sessionId: sid, playerId: 0, pubkey: p.publicKey, kind: 0, amount: 10n, nonce: 7 }, makeSigner(p).sign);
  assert.equal(rec.bytes.length, SESSION_FEE_RECORD_SIZE);
  assert.equal(SESSION_FEE_RECORD_SIZE, 109);
  const decoded = decodeFeeRecord(rec.bytes);
  assert.equal(decoded.amount, 10n);
  assert.equal(verifyFeeRecord(decoded, sid, 0, verifyBytes), true);
  assert.equal(verifyFeeRecord(decoded, sid, 1, verifyBytes), false);
  const tampered = rec.bytes.slice(); tampered[40] ^= 1;
  assert.equal(verifyFeeRecord(decodeFeeRecord(tampered), sid, 0, verifyBytes), false);

  const sim = createSimulation({
    sessionId: '00112233445566778899aabbccddeeff', seed: 'deterministic', dealSeed: 'deterministic',
    params: { ...DEFAULT_CHAIN_PARAMS, k: 2, wcMs: 10, wrMs: 10, rewardPerEpoch: Number(DEFAULT_CHAIN_PARAMS.rewardPerEpoch) },
  });
  assert.equal(sim.genesis.players.length, 2);
  assert.equal(sim.genesis.miners.length, 4);
  assert.equal(sim.genesis.escrowRef, 'escrow-demo');
  assert.equal(sim.genesis.params.k, 2);
  assert.ok(sim.genesis.preimage.length > 0);
  // fee record bound to the ledger-issued session id
  assert.equal(verifyFeeRecord(decodeFeeRecord(sim.feeRecords[0].bytes), sid, 0, verifyBytes), true);
  const decodedGen = decodeGenesis(sim.genesisBytes);
  assert.equal(bytesToHex(decodedGen.sessionId), bytesToHex(sid));
  assert.equal(verifyGenesis(decodedGen, verifyBytes, 3).ok, true);
  // truncate signatures below quorum -> reject
  const onlyTwo = { ...decodedGen, minerSigs: decodedGen.minerSigs.slice(0, 2) };
  assert.equal(verifyGenesis(onlyTwo, verifyBytes, 3).ok, false);
  // tampered signature -> reject
  const badSig = decodedGen.minerSigs.slice();
  const sig0 = badSig[0].sig.slice(); sig0[0] ^= 1;
  badSig[0] = { ...badSig[0], sig: sig0 };
  assert.equal(verifyGenesis({ ...decodedGen, minerSigs: badSig }, verifyBytes, 3).ok, false);
  assert.equal(sniffMessage(sim.genesisBytes), MSG.GENESIS);
});

test('sync + heartbeat encode/decode and signature check', () => {
  const signer = kp('hb');
  const signerFn = makeSigner(signer).sign;
  const req = encodeSyncReq({ sessionId: sid, epoch: 3 });
  const reqDec = decodeSync(req);
  assert.equal(reqDec.subtype, 0);
  assert.equal(reqDec.data.fromEpoch, 3);
  const resp = encodeSyncResp({ sessionId: sid, epoch: 3, blocks: [{ epoch: 3 }] });
  const respDec = decodeSync(resp);
  assert.equal(respDec.subtype, 1);
  assert.deepEqual(respDec.data.blocks, [{ epoch: 3 }]);
  const hb = signHeartbeat({ sessionId: sid, epoch: 3, view: 1, phase: 6, minerId: 2, tipHash: root('tip') }, signerFn);
  assert.equal(hb.length, HEARTBEAT_SIZE);
  assert.equal(HEARTBEAT_SIZE, 121);
  const dec = decodeHeartbeat(hb);
  assert.equal(dec.minerId, 2);
  assert.equal(dec.preimage.length, 57);
  assert.equal(verifyBytes(signer.publicKey, dec.preimage, dec.sig), true);
  assert.equal(sniffMessage(hb), MSG.HEARTBEAT);
});

test('params: doc scenario formulas, windows clamp, turn-based path, tuner degrade', () => {
  assert.equal(adaptiveWindowMs(10), 20);
  assert.equal(adaptiveWindowMs(27), 41); // round(40.5)
  assert.equal(adaptiveWindowMs(200), 150);
  assert.equal(estimateEpochMs({ wcMs: 40, wrMs: 40, rttP95Ms: 60, tExecMs: 10, marginMs: 20 }), 230);
  assert.equal(computeK({ fLogicHz: 20, epochMs: 230 }), 5);
  assert.equal(computeK({ fLogicHz: 15, epochMs: 320 }), 5);
  assert.equal(computeK({ fLogicHz: 10, epochMs: 655 }), 7);
  assert.equal(computeK({ fLogicHz: 15, epochMs: 500 }), 8);
  assert.equal(SCENARIO_PRESETS.directNear.expectedK, 5);
  assert.equal(SCENARIO_PRESETS.withTurn.expectedK, 7);
  const rec = recommendParams({ rttP95Ms: 60, ewmaOneWayMs: 27, fLogicHz: 20 });
  assert.equal(rec.k, 5);
  assert.equal(rec.wcMs, 41);
  assert.equal(validateChainParams(rec).length, 0);
  assert.ok(validateChainParams({ ...rec, k: 0 }).length > 0);
  assert.ok(validateChainParams({ ...rec, turnBased: true, commitReveal: true }).some((e) => e.includes('turnBased')));
  const turn = recommendParams({ rttP95Ms: 60, ewmaOneWayMs: 27, fLogicHz: 20, commitReveal: false, turnBased: true });
  assert.equal(turn.commitReveal, false);
  assert.equal(turn.k, Math.round(20 * 90 / 1000)); // 2
  assert.equal(validateChainParams({ ...turn, rewardPerEpoch: turn.rewardPerEpoch }).length, 0);
  assert.equal(validateChainParams({ ...turn, rewardPerEpoch: BigInt(turn.rewardPerEpoch) }).length, 0);
  const bw = estimateEpochBandwidth({ k: 5, payloadBytes: 8 });
  assert.ok(bw.bytesPerEpoch >= 900 && bw.bytesPerEpoch < 2000);
  assert.ok(bw.kbpsAt5Epochs > 0);
  assert.equal(ewma(null, 10), 10);
  assert.equal(ewma(10, 20, 0.2), 12);
  assert.equal(p99([1, 2, 3, 4, 5, 100]), 100);
  const tuner = new EpochTuner();
  tuner.record({ wcActualMs: 40, wrActualMs: 40, tVoteQuorumMs: 20, tEpochMs: 230, oneWayMs: 30, transport: 'direct' });
  tuner.record({ wcActualMs: 40, wrActualMs: 40, tVoteQuorumMs: 20, tEpochMs: 230, oneWayMs: 30, transport: 'turn' });
  const st = tuner.stats();
  assert.equal(st.samples, 2);
  assert.equal(st.turnShare, 0.5);
  assert.equal(st.shouldDegrade, true);
  const next = tuner.recommendNext({ fLogicHz: 20 });
  assert.equal(next.k >= 1, true);
  assert.equal(adaptWindow({ ...DEFAULT_CHAIN_PARAMS }, 100).wcMs, 150);
  assert.equal(adaptWindow({ ...DEFAULT_CHAIN_PARAMS }, 100).k, DEFAULT_CHAIN_PARAMS.k);
});