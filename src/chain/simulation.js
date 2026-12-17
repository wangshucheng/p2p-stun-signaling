/**
 * In-process network simulator + match harness for tests, replay generation and demos.
 * Zero-dependency, deterministic. Messages are raw protocol bytes; latency/drop/partition
 * and offline miners can be injected to exercise the §15 fault matrix.
 */
import { blake3 } from './blake3.js';
import {
  bytesToHex, hexToBytes, utf8, concatBytes, bytesEqual, randomBytes,
} from './bytes.js';
import { makeSigner, verifyBytes, keyPairFromSeed } from './keys.js';
import {
  PROTOCOL_VERSION, MSG, signTxCommit, signTxReveal, computeCommitHash, signFeeRecord, encodeCommitPreimage,
  collectGenesisSigs, encodeGenesis, encodeGenesisPreimage, verifyGenesis, decodeGenesis,
  fixed16, decodeTxCommit, decodeTxReveal, decodeBlockHeader,
} from './protocol.js';
import {
  createDeckOpenings, createInitialDuelState, serializeCoreState, deserializeCoreState,
  encodePlayerPayload, encodePlayAction, encodeDrawAction, encodePassAction,
  applyDuelFrame, cloneDuelState, duelStateRoot, duelShardRoots, OP, DUEL_HAND_LIMIT, CARD_EFFECTS,
} from './core.js';
import { merkleProofFromNodes } from './state.js';
import { MinerNode, defaultEngine, QUORUM } from './consensus.js';
import { DEFAULT_CHAIN_PARAMS, validateChainParams } from './params.js';

/** Deterministic key material for reproducible tests/demos. */
export function deterministicKey(domain, label) {
  const seed = blake3(utf8(`${domain}:${label}`));
  return keyPairFromSeed(seed);
}

export class SimNetwork {
  constructor({
    latencyMs = 0, dropFn = null, partitionFn = null, latencyFn = null,
  } = {}) {
    this.now = 0;
    this.latencyMs = latencyMs;
    this.latencyFn = latencyFn;
    this.dropFn = dropFn;
    this.partitionFn = partitionFn;
    this.nodes = new Map();
    this.offline = new Set();
    this.queue = [];
    this.seq = 0;
    this.delivered = 0;
    this.dropped = 0;
    this.blocked = 0;
    this.sentBytes = 0;
    this.deliveredBytes = 0;
  }

  add(node) {
    this.nodes.set(node.id, node);
    return node;
  }

  setOffline(id, offline = true) {
    if (offline) this.offline.add(id);
    else this.offline.delete(id);
  }

  broadcast(bytes, fromId, opts = {}) {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.sentBytes += buf.length;
    const ids = opts.to !== undefined
      ? [opts.to]
      : [...this.nodes.keys()].filter((id) => id !== fromId);
    for (const toId of ids) {
      if (this.offline.has(toId)) continue;
      if (this.partitionFn && fromId !== 'system' && this.partitionFn(fromId, toId)) {
        this.blocked += 1;
        continue;
      }
      if (this.dropFn && this.dropFn(fromId, toId, buf, this.seq)) {
        this.dropped += 1;
        continue;
      }
      const lat = typeof this.latencyFn === 'function' ? this.latencyFn(fromId, toId) : this.latencyMs;
      this.queue.push({ at: this.now + lat, seq: this.seq++, to: toId, from: fromId, bytes: buf.slice() });
    }
  }

  /** Deliver all queued messages due at or before `now` (including zero-latency chains). */
  deliverDue(now = this.now) {
    this.now = Math.max(this.now, now);
    let guard = 0;
    while (true) {
      const due = this.queue.filter((m) => m.at <= this.now);
      if (!due.length) break;
      due.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const m = due[0];
      this.queue.splice(this.queue.indexOf(m), 1);
      const node = this.nodes.get(m.to);
      if (!node || this.offline.has(m.to)) continue;
      this.delivered += 1;
      this.deliveredBytes += m.bytes.length;
      node.now = Math.max(node.now, m.at);
      node.handleMessage(m.bytes, m.from);
      guard += 1;
      if (guard > 100000) throw new Error('SimNetwork delivery loop exceeded guard');
    }
  }

  queueSize() {
    return this.queue.length;
  }
}

export function encodeFeeRecordFor(sessionId, playerId, pubkey, kind, amount, nonce, signFn) {
  return signFeeRecord({ sessionId, playerId, pubkey, kind, amount, nonce }, signFn);
}

/**
 * Build genesis + 2 players + 4 miners + simulated network.
 * `params` defaults to DEFAULT_CHAIN_PARAMS; `dealSeed`/`seed` accept hex or 'deterministic'.
 */
export function createSimulation({
  sessionId = null, seed = null, dealSeed = null, params = DEFAULT_CHAIN_PARAMS,
  feeCreate = 10n, feeJoin = 5n, escrowRef = 'escrow-demo', observeOnly = false,
  engine = defaultEngine, latencyMs = 0, dropFn = null, partitionFn = null, latencyFn = null,
  playerKeys = null, minerKeys = null, rulesHash = null, network = null,
} = {}) {
  const pErrs = validateChainParams(params);
  if (pErrs.length) throw new Error(`invalid params: ${pErrs.join('; ')}`);
  const normalize32 = (v, fallbackTag) => {
    if (v instanceof Uint8Array) {
      if (v.length !== 32) throw new Error(`${fallbackTag} must be 32 bytes`);
      return v.slice();
    }
    if (v === 'deterministic') return blake3(utf8(`pummel-duel:${fallbackTag}`));
    const s = String(v);
    if (/^[0-9a-fA-F]{64}$/.test(s)) return hexToBytes(s);
    return blake3(utf8(s));
  };
  const sessionBytes = sessionId
    ? fixed16(typeof sessionId === 'string' ? hexToBytes(sessionId) : sessionId, 'sessionId')
    : new Uint8Array(randomBytes(16));
  const seedBytes = seed ? normalize32(seed, 'seed') : new Uint8Array(randomBytes(32));
  const dealSeedBytes = dealSeed ? normalize32(dealSeed, 'deal') : new Uint8Array(randomBytes(32));

  const players = (playerKeys || [deterministicKey('player', 'p0'), deterministicKey('player', 'p1')]).map((kp, i) => {
    const signer = makeSigner(kp);
    return { id: i, keyPair: kp, publicKey: kp.publicKey, publicKeyHex: kp.publicKeyHex, signer };
  });
  const minerKeyPairs = minerKeys || [0, 1, 2, 3].map((i) => deterministicKey('miner', String(i)));
  const miners = minerKeyPairs.map((kp, i) => {
    const signer = makeSigner(kp);
    return { id: i, keyPair: kp, publicKey: kp.publicKey, publicKeyHex: kp.publicKeyHex, signer };
  });

  const deck = createDeckOpenings(dealSeedBytes);
  const initialState = createInitialDuelState({ sessionId: sessionBytes, seed: seedBytes, deck });
  const initialStateBytes = serializeCoreState(initialState);
  const initialStateRoot = duelStateRoot(initialState);
  const rulesHashBytes = rulesHash || blake3(utf8('pummel-chain.rules.duel.v1'));

  const feeRecords = players.map((p, i) => {
    const kind = i === 0 ? 0 : 1;
    const amount = kind === 0 ? BigInt(feeCreate) : BigInt(feeJoin);
    const rec = signFeeRecord({
      sessionId: sessionBytes, playerId: i, pubkey: p.publicKey, kind, amount, nonce: i + 1,
    }, p.signer.sign);
    return rec;
  });

  const genesisFields = {
    version: PROTOCOL_VERSION,
    sessionId: sessionBytes,
    rulesHash: rulesHashBytes,
    players: players.map((p, i) => ({ pubkey: p.publicKey, feeRecord: feeRecords[i] })),
    miners: miners.map((m) => ({ id: m.id, pubkey: m.publicKey })),
    initialStateRoot,
    seed: seedBytes,
    params: { ...params, rewardPerEpoch: Number(params.rewardPerEpoch), tExecMs: params.tExecMs === undefined ? 10 : params.tExecMs, marginMs: params.marginMs === undefined ? 20 : params.marginMs },
    escrowRef,
    initialState: initialStateBytes,
  };
  const preimage = encodeGenesisPreimage(genesisFields);
  const minerSigs = collectGenesisSigs(genesisFields, miners.map((m) => ({ id: m.id, sign: m.signer.sign })));
  const genesisBytes = encodeGenesis({ ...genesisFields, minerSigs });
  const genesis = decodeGenesis(genesisBytes);
  const gcheck = verifyGenesis(genesis, verifyBytes, QUORUM);
  if (!gcheck.ok) throw new Error(`genesis verification failed: ${gcheck.error}`);

  const net = network || new SimNetwork({ latencyMs, dropFn, partitionFn, latencyFn });
  const nodes = miners.map((m) => {
    const node = new MinerNode({
      id: m.id,
      sign: m.signer.sign,
      verify: verifyBytes,
      genesis,
      send: (bytes, opts) => net.broadcast(bytes, m.id, opts || {}),
      now: 0,
      engine,
      observeOnly,
    });
    net.add(node);
    return node;
  });

  // Private openings indexed by leaf hex (players/dealer only; miners never get this map).
  const leafOpenings = new Map();
  deck.openings.forEach((o, index) => {
    const leaf = deck.leaves[index];
    leafOpenings.set(bytesToHex(leaf), {
      index, cardId: o.cardId, nonce: o.nonce, proof: merkleProofFromNodes(deck.leaves, index), leaf: bytesToHex(leaf),
    });
  });

  const playerBundles = players.map((p) => ({
    id: p.id,
    signer: p.signer,
    publicKey: p.publicKey,
    makeCommit(epoch, payload, nonce) {
      const commit = computeCommitHash(sessionBytes, epoch, p.id, payload, nonce);
      const fields = { version: PROTOCOL_VERSION, sessionId: sessionBytes, epoch, playerId: p.id, commit };
      return signTxCommit(fields, p.signer.sign);
    },
    makeReveal(epoch, payload, nonce) {
      const fields = { version: PROTOCOL_VERSION, sessionId: sessionBytes, epoch, playerId: p.id, payload, nonce };
      return signTxReveal(fields, p.signer.sign);
    },
  }));

  return {
    sessionId: sessionBytes,
    sessionIdHex: bytesToHex(sessionBytes),
    seed: seedBytes,
    dealSeed: dealSeedBytes,
    params: genesisFields.params,
    rulesHash: rulesHashBytes,
    genesisFields,
    genesisBytes,
    genesis,
    genesisHash: blake3(genesis.preimage),
    initialState,
    initialStateBytes,
    initialStateRoot,
    deck,
    leafOpenings,
    players: playerBundles,
    miners,
    nodes,
    net,
    feeRecords,
    escrowRef,
    async submitCommit(epoch, playerId, payload, nonce) {
      const tx = playerBundles[playerId].makeCommit(epoch, payload, nonce);
      net.broadcast(tx, `player${playerId}`);
      net.deliverDue(net.now);
      return tx;
    },
    async submitReveal(epoch, playerId, payload, nonce) {
      const tx = playerBundles[playerId].makeReveal(epoch, payload, nonce);
      net.broadcast(tx, `player${playerId}`);
      net.deliverDue(net.now);
      return tx;
    },
    start(now = 0) {
      for (const n of nodes) n.start(now);
      net.deliverDue(now);
    },
    advanceTo(time) {
      const t = Math.max(net.now, time);
      net.now = t;
      for (const n of nodes) {
        if (!net.offline.has(n.id)) n.tick(t);
      }
      net.deliverDue(t);
    },
  };
}

/**
 * Cooperative deterministic planner used by demos/tests: given a public core state and the
 * dealer's leaf→opening map, produce both players' K-frame payloads for one epoch and the
 * resulting state after executing them (as a shadow).
 */
const AGGRESSIVE_KINDS = new Set(['damage', 'drain', 'pierce', 'smash']);

function openingScore(opening) {
  const eff = opening && CARD_EFFECTS[opening.cardId];
  if (!eff) return -1;
  if (AGGRESSIVE_KINDS.has(eff.kind)) return Number(eff.amountQ);
  return -1;
}

export function planEpochPayloads(state, k, leafOpenings, { preferDrawFirst = true } = {}) {
  const temp = cloneDuelState(state);
  const frames = [[], []];
  for (let f = 0; f < k && !temp.finished; f += 1) {
    const p = temp.turn.current;
    let action = null;
    let bestSlot = -1;
    let bestScore = -1;
    let bestOpening = null;
    const hand = temp.hands[p];
    for (let slot = 0; slot < hand.length; slot += 1) {
      const opening = leafOpenings.get(hand[slot]);
      if (!opening) continue;
      const score = openingScore(opening);
      if (score > bestScore) { bestScore = score; bestSlot = slot; bestOpening = opening; }
    }
    // Play the strongest damage card; otherwise draw (if room) or play a utility card.
    if (bestScore > 0 && bestSlot >= 0) {
      action = encodePlayAction({
        slot: bestSlot, index: bestOpening.index, cardId: bestOpening.cardId, nonce: bestOpening.nonce, proof: bestOpening.proof,
      });
    } else if (temp.hands[p].length < DUEL_HAND_LIMIT && temp.drawCursor < temp.deckLeaves.length) {
      const nextLeafHex = temp.deckLeaves[temp.drawCursor];
      const opening = leafOpenings.get(nextLeafHex);
      if (opening) {
        action = encodeDrawAction({
          index: opening.index, cardId: opening.cardId, nonce: opening.nonce, proof: opening.proof,
        });
      }
    }
    if (!action && bestSlot >= 0 && bestOpening) {
      action = encodePlayAction({
        slot: bestSlot, index: bestOpening.index, cardId: bestOpening.cardId, nonce: bestOpening.nonce, proof: bestOpening.proof,
      });
    }
    if (!action && preferDrawFirst && temp.hands[p].length < DUEL_HAND_LIMIT && temp.drawCursor < temp.deckLeaves.length) {
      const nextLeafHex = temp.deckLeaves[temp.drawCursor];
      const opening = leafOpenings.get(nextLeafHex);
      if (opening) {
        action = encodeDrawAction({
          index: opening.index, cardId: opening.cardId, nonce: opening.nonce, proof: opening.proof,
        });
      }
    }
    if (!action) action = encodePassAction();
    frames[p][f] = action;
    applyDuelFrame(temp, [frames[0][f] || new Uint8Array(0), frames[1][f] || new Uint8Array(0)], { epoch: 0, frame: f });
  }
  const payloads = [0, 1].map((pid) => encodePlayerPayload(frames[pid], k));
  return { payloads, nextState: temp, frames };
}

export { bytesToHex, hexToBytes, decodeTxCommit, decodeTxReveal, decodeBlockHeader, concatBytes };