/**
 * Shared N-player chain test harness: genesis builder for arbitrary playerCount,
 * zero-latency mesh network, epoch driver and outcome-commit mock engines.
 */
import assert from 'node:assert/strict';
import { blake3 } from '../src/chain/blake3.js';
import { utf8, bytesEqual } from '../src/chain/bytes.js';
import { keyPairFromSeed, signBytes, verifyBytes } from '../src/chain/keys.js';
import {
  PROTOCOL_VERSION, signTxCommit, signTxReveal, computeCommitHash, signFeeRecord,
  encodeGenesisPreimage, encodeGenesis, decodeGenesis, verifyGenesis,
} from '../src/chain/protocol.js';
import { MinerNode, PHASE, QUORUM } from '../src/chain/consensus.js';
import { DEFAULT_CHAIN_PARAMS } from '../src/chain/params.js';

export function partyTestParams(overrides = {}) {
  return {
    ...DEFAULT_CHAIN_PARAMS, k: 4, wcMs: 40, wrMs: 40,
    proposeTimeoutMs: 160, voteTimeoutMs: 160, commitReveal: true, turnBased: false,
    rewardPerEpoch: 100, ...overrides,
  };
}

export function buildPartyGenesis({
  R = 2, engine, sessionId = null, rulesHash = null, params = partyTestParams(),
  initialState, initialStateBytes = null, seedLabel = 'party',
}) {
  const sid = sessionId || Uint8Array.from({ length: 16 }, (_, i) => 0x30 + i);
  const playerKeys = Array.from({ length: R }, (_, i) => keyPairFromSeed(blake3(utf8(`${seedLabel}:player:${i}`))));
  const minerKeys = Array.from({ length: 4 }, (_, i) => keyPairFromSeed(blake3(utf8(`${seedLabel}:miner:${i}`))));
  const stateBytes = initialStateBytes || utf8(JSON.stringify(initialState));
  const initialStateRoot = engine.stateRoot(initialState);
  const feeRecords = playerKeys.map((kp, i) => signFeeRecord({
    sessionId: sid, playerId: i, pubkey: kp.publicKey, kind: i === 0 ? 0 : 1,
    amount: i === 0 ? 10n : 5n, nonce: i + 1,
  }, (m) => signBytes(kp.privateKey, m)));
  const genesisFields = {
    version: PROTOCOL_VERSION,
    sessionId: sid,
    rulesHash: rulesHash || blake3(utf8(`${seedLabel}:rules`)),
    players: playerKeys.map((kp, i) => ({ pubkey: kp.publicKey, feeRecord: feeRecords[i] })),
    miners: minerKeys.map((kp, i) => ({ id: i, pubkey: kp.publicKey })),
    initialStateRoot,
    seed: blake3(utf8(`${seedLabel}:seed`)),
    params: { ...params, rewardPerEpoch: Number(params.rewardPerEpoch) },
    escrowRef: 'escrow-party-test',
    initialState: stateBytes,
  };
  const preimage = encodeGenesisPreimage(genesisFields);
  const minerSigs = minerKeys.map((kp, i) => ({ minerId: i, sig: signBytes(kp.privateKey, preimage) }));
  const genesis = decodeGenesis(encodeGenesis({ ...genesisFields, minerSigs }));
  assert.equal(verifyGenesis(genesis, verifyBytes, QUORUM).ok, true);
  return { genesis, playerKeys, minerKeys, sessionId: sid, initialState, initialStateRoot };
}

export class MeshNet {
  constructor() { this.now = 0; this.queue = []; this.nodes = new Map(); this.sent = []; }
  add(node) { this.nodes.set(node.id, node); return node; }
  send(fromId, bytes, opts = {}) {
    this.sent.push({ from: fromId, to: opts ? opts.to : undefined, type: bytes[1], len: bytes.length });
    const ids = opts && opts.to !== undefined ? [opts.to] : [...this.nodes.keys()].filter((id) => id !== fromId);
    for (const to of ids) this.queue.push({ from: fromId, to, bytes: bytes.slice() });
  }
  deliver() {
    let guard = 0;
    while (this.queue.length) {
      if (++guard > 400000) throw new Error('MeshNet delivery storm');
      const m = this.queue.shift();
      const node = this.nodes.get(m.to);
      if (node) node.handleMessage(m.bytes, m.from);
    }
  }
}

export function advance(net, nodes, ms, step = 5) {
  let remaining = ms;
  while (remaining > 0) {
    const d = Math.min(step, remaining);
    net.now += d;
    for (const n of nodes) n.tick(net.now);
    net.deliver();
    remaining -= d;
  }
}

export function createPartyNodes({
  R, genesis, engine, minerKeys, params, onPlayerAudit = null, finalityPush = false,
}) {
  const net = new MeshNet();
  const nodes = minerKeys.map((kp, i) => {
    const node = new MinerNode({
      id: i,
      sign: (m) => signBytes(kp.privateKey, m),
      verify: verifyBytes,
      genesis,
      engine,
      send: (bytes, opts) => net.send(i, bytes, opts || {}),
      now: 0,
      onPlayerAudit,
      finalityPush,
    });
    net.add(node);
    return node;
  });
  return { net, nodes };
}

export function payloadForEpoch(epoch, pid) {
  return new Uint8Array([((epoch * 17 + pid * 31) % 250) + 1, epoch & 0xff]);
}

export function nonceForEpoch(epoch, pid) {
  return blake3(utf8(`party-nonce:${epoch}:${pid}`)).slice(0, 16);
}

/** Drive `epochs` full epochs with all players submitting valid commit/reveal txs. */
export function runPartyEpochs({
  R, genesis, engine, minerKeys, playerKeys, sessionId, nodes, net, epochs,
  payloadFor = payloadForEpoch, params = partyTestParams(),
}) {
  for (const n of nodes) n.start(0);
  net.deliver();
  const wc = params.wcMs;
  const wr = params.wrMs;
  for (let e = 0; e < epochs; e += 1) {
    let guard = 0;
    while (!nodes.every((n) => n.epoch === e && n.phase === PHASE.CommitWindow)) {
      advance(net, nodes, 5);
      if (++guard > 400) throw new Error(`nodes did not reach CommitWindow at epoch ${e}: ${nodes.map((n) => `${n.id}:${n.epoch}/${n.phase}`).join(',')}`);
    }
    const payloads = Array.from({ length: R }, (_, pid) => payloadFor(e, pid));
    const nonces = Array.from({ length: R }, (_, pid) => nonceForEpoch(e, pid));
    for (let pid = 0; pid < R; pid += 1) {
      const commit = computeCommitHash(sessionId, e, pid, payloads[pid], nonces[pid]);
      const tx = signTxCommit({ version: PROTOCOL_VERSION, sessionId, epoch: e, playerId: pid, commit }, (m) => signBytes(playerKeys[pid].privateKey, m));
      for (const n of nodes) n.handleMessage(tx, 'player');
    }
    net.deliver();
    advance(net, nodes, wc + 1);
    for (let pid = 0; pid < R; pid += 1) {
      const tx = signTxReveal({ version: PROTOCOL_VERSION, sessionId, epoch: e, playerId: pid, payload: payloads[pid], nonce: nonces[pid] }, (m) => signBytes(playerKeys[pid].privateKey, m));
      for (const n of nodes) n.handleMessage(tx, 'player');
    }
    net.deliver();
    advance(net, nodes, wr + 1);
    guard = 0;
    while (!nodes.every((n) => n.epoch === e + 1 || n.finished)) {
      advance(net, nodes, 10);
      if (++guard > 400) throw new Error(`nodes did not confirm epoch ${e}: ${nodes.map((n) => `${n.id}:${n.epoch}/${n.phase}`).join(',')}`);
    }
  }
}

/** Wait until every node is Done with a final EndBlock. */
export function waitForDone(net, nodes, guardMax = 200) {
  let guard = 0;
  while (!nodes.every((n) => n.phase === PHASE.Done && n.endBlockFinal)) {
    advance(net, nodes, 20);
    if (++guard > guardMax) throw new Error(`nodes did not reach Done: ${nodes.map((n) => `${n.id}:${n.phase}`).join(',')}`);
  }
}

/** Generic N-player JSON state mock engine (slots accumulate payload first bytes). */
export function makeMockNEngine(playerCount, { rulesHash = null, finishEpoch = 99999, draw = false, badWinnerSeat = false } = {}) {
  const textDecoder = new TextDecoder();
  const engine = {
    outcomeCommit: true,
    cloneState: (s) => JSON.parse(JSON.stringify(s)),
    serializeState: (s) => utf8(JSON.stringify(s)),
    deserializeState: (bytes) => JSON.parse(textDecoder.decode(bytes)),
    stateRoot: (s) => blake3(utf8(JSON.stringify(s))),
    winnerSeatOf: (state, result) => (result === 0 ? (badWinnerSeat ? 255 : state.winnerSeat) : 255),
    execute(base, { epoch, k, playerPayloads }) {
      const st = JSON.parse(JSON.stringify(base));
      st.epoch = epoch + 1;
      st.k = k;
      for (let pid = 0; pid < playerCount; pid += 1) {
        const p = playerPayloads[pid] || new Uint8Array(0);
        st.slots[pid] = (st.slots[pid] + (p.length ? p[0] : 0) + 1) & 0xffff;
      }
      const finished = st.epoch >= (st.finishEpoch === undefined ? finishEpoch : st.finishEpoch);
      return {
        state: st,
        stateRoot: engine.stateRoot(st),
        finished,
        resultCode: finished ? (draw ? 2 : 0) : null,
        winner: finished && !draw ? 'p0' : null,
        winnerSeat: finished ? (draw ? 255 : st.winnerSeat) : 255,
        results: [],
        inputErrors: null,
        mgResults: [{ game: 'mock', epoch }],
        events: [{ type: 'epoch', epoch }],
      };
    },
  };
  if (rulesHash) engine.rulesHash = rulesHash;
  return engine;
}

export function bytesEq(a, b) {
  return bytesEqual(a, b);
}