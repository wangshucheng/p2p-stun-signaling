import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { blake3 } from '../src/chain/blake3.js';
import { bytesToHex, bytesEqual, utf8 } from '../src/chain/bytes.js';
import { keyPairFromSeed, signBytes, verifyBytes } from '../src/chain/keys.js';
import { keyPairFromSeed as pureKeyPairFromSeed } from '../src/chain/keys-pure.js';
import {
  PROTOCOL_VERSION, signTxCommit, signTxReveal, computeCommitHash, signFeeRecord,
  encodeGenesisPreimage, encodeGenesis, decodeGenesis, verifyGenesis,
} from '../src/chain/protocol.js';
import { MinerNode, PHASE, QUORUM, defaultEngine } from '../src/chain/consensus.js';
import { cloneDuelState, deserializeCoreState, duelStateRoot } from '../src/chain/core.js';
import { DEFAULT_CHAIN_PARAMS } from '../src/chain/params.js';
import { createSimulation } from '../src/chain/simulation.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function seedFrom(label) {
  return blake3(utf8(label));
}

function testParams(overrides = {}) {
  return {
    ...DEFAULT_CHAIN_PARAMS, k: 4, wcMs: 40, wrMs: 40,
    proposeTimeoutMs: 160, voteTimeoutMs: 160, commitReveal: true, turnBased: false,
    rewardPerEpoch: 100, ...overrides,
  };
}

/** Deterministic N-player mock engine: state is pure JSON, slots accumulate payload first bytes. */
function makeMockNEngine(playerCount, { rulesHash = null } = {}) {
  const engine = {
    cloneState: (s) => JSON.parse(JSON.stringify(s)),
    serializeState: (s) => utf8(JSON.stringify(s)),
    deserializeState: (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8')),
    stateRoot: (s) => blake3(utf8(JSON.stringify(s))),
    execute(base, { epoch, k, playerPayloads }) {
      const st = JSON.parse(JSON.stringify(base));
      st.epoch = epoch + 1;
      st.k = k;
      const inputErrors = {};
      const results = [];
      for (let pid = 0; pid < playerCount; pid += 1) {
        const p = playerPayloads[pid] || new Uint8Array(0);
        if (p.length && p[0] === 0xff) {
          inputErrors[pid] = 'bad_magic';
          results.push({ player: pid, applied: 'invalid', reason: 'bad_magic' });
          continue;
        }
        st.slots[pid] = (st.slots[pid] + (p.length ? p[0] : 0) + 1) & 0xffff;
        results.push({ player: pid, applied: 'ok' });
      }
      const finished = st.epoch >= st.finishEpoch;
      return {
        state: st,
        stateRoot: engine.stateRoot(st),
        finished,
        resultCode: finished ? 0 : null,
        winner: finished ? 'p0' : null,
        results,
        inputErrors: Object.keys(inputErrors).length ? inputErrors : null,
      };
    },
  };
  if (rulesHash) engine.rulesHash = rulesHash;
  return engine;
}

class MeshNet {
  constructor() { this.now = 0; this.queue = []; this.nodes = new Map(); }
  add(node) { this.nodes.set(node.id, node); return node; }
  send(fromId, bytes, opts = {}) {
    const ids = opts && opts.to !== undefined ? [opts.to] : [...this.nodes.keys()].filter((id) => id !== fromId);
    for (const to of ids) this.queue.push({ from: fromId, to, bytes: bytes.slice() });
  }
  deliver() {
    let guard = 0;
    while (this.queue.length) {
      if (++guard > 200000) throw new Error('MeshNet delivery storm');
      const m = this.queue.shift();
      const node = this.nodes.get(m.to);
      if (node) node.handleMessage(m.bytes, m.from);
    }
  }
}

function advance(net, nodes, ms, step = 5) {
  let remaining = ms;
  while (remaining > 0) {
    const d = Math.min(step, remaining);
    net.now += d;
    for (const n of nodes) n.tick(net.now);
    net.deliver();
    remaining -= d;
  }
}

function setupNPlayerRun(R, { params = testParams(), engine = null, rulesHash = null, onPlayerAudit = null } = {}) {
  const sessionId = new Uint8Array(16).fill(0x5a);
  const eng = engine || makeMockNEngine(R, { rulesHash });
  const playerKeys = Array.from({ length: R }, (_, i) => keyPairFromSeed(seedFrom(`nplayer:${R}:player:${i}`)));
  const minerKeys = Array.from({ length: 4 }, (_, i) => keyPairFromSeed(seedFrom(`nplayer:${R}:miner:${i}`)));
  const initialState = { epoch: 0, slots: new Array(R).fill(0), finishEpoch: 99999 };
  const initialStateBytes = utf8(JSON.stringify(initialState));
  const initialStateRoot = eng.stateRoot(initialState);
  const feeRecords = playerKeys.map((kp, i) => signFeeRecord({
    sessionId, playerId: i, pubkey: kp.publicKey, kind: i === 0 ? 0 : 1,
    amount: i === 0 ? 10n : 5n, nonce: i + 1,
  }, (m) => signBytes(kp.privateKey, m)));
  const genesisFields = {
    version: PROTOCOL_VERSION,
    sessionId,
    rulesHash: rulesHash || blake3(utf8(`nplayer:${R}:rules`)),
    players: playerKeys.map((kp, i) => ({ pubkey: kp.publicKey, feeRecord: feeRecords[i] })),
    miners: minerKeys.map((kp, i) => ({ id: i, pubkey: kp.publicKey })),
    initialStateRoot,
    seed: seedFrom(`nplayer:${R}:seed`),
    params: { ...params, rewardPerEpoch: Number(params.rewardPerEpoch) },
    escrowRef: 'escrow-n',
    initialState: initialStateBytes,
  };
  const preimage = encodeGenesisPreimage(genesisFields);
  const minerSigs = minerKeys.map((kp, i) => ({ minerId: i, sig: signBytes(kp.privateKey, preimage) }));
  const genesis = decodeGenesis(encodeGenesis({ ...genesisFields, minerSigs }));
  assert.equal(verifyGenesis(genesis, verifyBytes, QUORUM).ok, true);

  const net = new MeshNet();
  const nodes = minerKeys.map((kp, i) => {
    const node = new MinerNode({
      id: i,
      sign: (m) => signBytes(kp.privateKey, m),
      verify: verifyBytes,
      genesis,
      engine: eng,
      send: (bytes, opts) => net.send(i, bytes, opts || {}),
      now: 0,
      onPlayerAudit,
      finalityPush: false,
    });
    net.add(node);
    return node;
  });
  return { net, nodes, playerKeys, minerKeys, sessionId, engine: eng, genesis };
}

function payloadFor(epoch, pid) {
  return new Uint8Array([((epoch * 17 + pid * 31) % 250) + 1, epoch & 0xff]);
}

function nonceFor(epoch, pid) {
  return blake3(utf8(`nplayer-nonce:${epoch}:${pid}`)).slice(0, 16);
}

function runNPlayerEpochs(R, epochs, { badPid = null, onPlayerAudit = null } = {}) {
  const setup = setupNPlayerRun(R, { onPlayerAudit });
  const { net, nodes, playerKeys, sessionId } = setup;
  for (const n of nodes) n.start(0);
  net.deliver();
  for (let e = 0; e < epochs; e += 1) {
    let guard = 0;
    while (!nodes.every((n) => n.epoch === e && n.phase === PHASE.CommitWindow)) {
      advance(net, nodes, 5);
      if (++guard > 400) throw new Error(`nodes did not reach CommitWindow at epoch ${e}: ${nodes.map((n) => `${n.id}:${n.epoch}/${n.phase}`).join(',')}`);
    }
    const payloads = Array.from({ length: R }, (_, pid) => (
      badPid !== null && pid === badPid ? new Uint8Array([0xff, e & 0xff, pid]) : payloadFor(e, pid)
    ));
    const nonces = Array.from({ length: R }, (_, pid) => nonceFor(e, pid));
    for (let pid = 0; pid < R; pid += 1) {
      const commit = computeCommitHash(sessionId, e, pid, payloads[pid], nonces[pid]);
      const tx = signTxCommit({ version: PROTOCOL_VERSION, sessionId, epoch: e, playerId: pid, commit }, (m) => signBytes(playerKeys[pid].privateKey, m));
      for (const n of nodes) n.handleMessage(tx, 'player');
    }
    net.deliver();
    advance(net, nodes, 41);
    for (let pid = 0; pid < R; pid += 1) {
      const tx = signTxReveal({ version: PROTOCOL_VERSION, sessionId, epoch: e, playerId: pid, payload: payloads[pid], nonce: nonces[pid] }, (m) => signBytes(playerKeys[pid].privateKey, m));
      for (const n of nodes) n.handleMessage(tx, 'player');
    }
    net.deliver();
    advance(net, nodes, 41);
    guard = 0;
    while (!nodes.every((n) => n.epoch === e + 1 || n.finished)) {
      advance(net, nodes, 10);
      if (++guard > 400) throw new Error(`nodes did not confirm epoch ${e}: ${nodes.map((n) => `${n.id}:${n.epoch}/${n.phase}`).join(',')}`);
    }
  }
  return { ...setup, payloadsFor: payloadFor };
}

for (const R of [1, 3, 5, 8]) {
  test(`N-player consensus R=${R}: 4 miners agree on coreState/stateRoot across 6 epochs`, () => {
    const N = 6;
    const { nodes, engine } = runNPlayerEpochs(R, N);
    for (const n of nodes) {
      assert.equal(n.playerCount, R);
      assert.equal(n.chain.length, N);
      assert.equal(n.violations.length, 0);
      assert.equal(n.phase, PHASE.CommitWindow);
      assert.equal(n.epoch, N);
    }
    const ref = nodes[0];
    for (const n of nodes) {
      assert.equal(JSON.stringify(n.coreState), JSON.stringify(ref.coreState));
      assert.equal(bytesToHex(n.tipStateRoot), bytesToHex(ref.tipStateRoot));
      assert.equal(n.chain.length, ref.chain.length);
      for (let e = 0; e < N; e += 1) {
        assert.equal(bytesToHex(n.chain[e].stateRoot), bytesToHex(ref.chain[e].stateRoot));
        assert.equal(n.chain[e].payloads.length, R);
        assert.equal(n.chain[e].commits.length, R);
      }
    }
    // deterministic slot accumulation: each epoch adds payload[0] + 1
    const expected = new Array(R).fill(0);
    for (let e = 0; e < N; e += 1) {
      for (let pid = 0; pid < R; pid += 1) expected[pid] = (expected[pid] + payloadFor(e, pid)[0] + 1) & 0xffff;
    }
    assert.deepEqual(ref.coreState.slots, expected);
    assert.equal(bytesToHex(ref.tipStateRoot), bytesToHex(engine.stateRoot(ref.coreState)));

    const block0 = ref.chain[0];
    if (R === 1) {
      // single-leaf commit root is the leaf itself
      assert.equal(bytesToHex(block0.commitRoot), bytesToHex(block0.commits[0]));
    }
  });
}

test('static source guard: consensus files contain no hard-coded 2-player loops or arrays', () => {
  const files = ['consensus.js', 'consensus-gossip.js', 'consensus-sync.js'];
  const patterns = [
    /\bpid\s*<\s*2\b/,
    /playerId\s*>\s*1/,
    /r\.player\s*===\s*0\s*\|\|\s*r\.player\s*===\s*1/,
    /\[null,\s*null\]/,
    /\[false,\s*false\]/,
    /\[0,\s*1\]/,
  ];
  for (const f of files) {
    const text = fs.readFileSync(path.join(ROOT, 'src', 'chain', f), 'utf8');
    for (const re of patterns) {
      const m = text.match(re);
      assert.equal(m, null, `${f} still matches ${re}: ${m && m[0]}`);
    }
  }
});

test('violations generalize to pid >= 2: invalid payload on pid 4 reaches audit after 5 epochs', () => {
  const audits = [];
  const { nodes } = runNPlayerEpochs(5, 6, { badPid: 4, onPlayerAudit: (a) => audits.push(a) });
  const node = nodes[0];
  assert.equal(node.violations.length > 0, true);
  assert.ok(node.playerStreaks[4] >= 5, `streak=${node.playerStreaks[4]}`);
  assert.ok(audits.length >= 1, 'onPlayerAudit must fire for pid 4');
  assert.equal(audits[0].playerId, 4);
  assert.equal(audits[0].kind, 'player_audit_triggered');
  // out-of-range pid is ignored without throwing
  const before = node.violations.length;
  node._noteViolation(9, 'x');
  node._noteViolation(-1, 'x');
  assert.equal(node.violations.length, before);
  // reputation streak did not affect other players
  assert.equal(node.playerStreaks[0], 0);
});

test('rulesHash mismatch with engine throws at MinerNode construction', () => {
  const R = 3;
  const wrong = new Uint8Array(32).fill(0x11);
  const engine = makeMockNEngine(R, { rulesHash: wrong });
  assert.throws(
    () => setupNPlayerRun(R, { engine, rulesHash: blake3(utf8('different-rules')) }),
    /genesis rulesHash mismatch with engine/,
  );
});

test('default engine (playerCount=2) falls back byte-for-byte to Duel clone/stateRoot helpers', () => {
  const sim = createSimulation({
    sessionId: '00112233445566778899aabbccddeeff',
    seed: 'deterministic', dealSeed: 'deterministic',
    params: { ...DEFAULT_CHAIN_PARAMS, k: 4, wcMs: 10, wrMs: 10 },
  });
  const node = sim.nodes[0];
  assert.equal(node.playerCount, 2);
  assert.equal(node.engine, defaultEngine);
  assert.equal(bytesToHex(node._stateRootOf(node.coreState)), bytesToHex(duelStateRoot(node.coreState)));
  assert.deepEqual(node._cloneCoreState(node.coreState), cloneDuelState(node.coreState));
  const reDeserialized = node._deserializeCoreState(sim.genesis.initialState);
  assert.equal(bytesToHex(duelStateRoot(reDeserialized)), bytesToHex(duelStateRoot(deserializeCoreState(sim.genesis.initialState))));
  assert.equal(bytesToHex(node.tipStateRoot), bytesToHex(sim.genesis.initialStateRoot));
  // keys-pure derivation is byte-identical to keys.js derivation (test key provenance)
  const seed = seedFrom('nplayer:3:miner:0');
  assert.equal(bytesToHex(keyPairFromSeed(seed).publicKey), bytesToHex(pureKeyPairFromSeed(seed).publicKey));
});