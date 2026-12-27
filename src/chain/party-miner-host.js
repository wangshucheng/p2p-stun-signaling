/**
 * LocalMinerSet: hosts several virtual miners inside one browser Worker/page.
 *
 * Every miner gets an Ed25519 seed (fresh random or caller-supplied minerSeeds, never leaves
 * this object), its own
 * VirtualMinerMesh registered on the shared MinerBusRouter, and its own MinerRuntime
 * with isolated MeshChainTransport. Seeds are only ever exposed through signatures or
 * an explicitly prepared continuation bundle (used by the ChainBank continue flow to
 * pre-register fresh miner keys before switching chains).
 */
import { MinerRuntime } from './miner-runtime.js';
import { VirtualMinerMesh } from './party-router.js';
import { PHASE } from './consensus-config.js';
import { keyPairFromSeed, signBytes } from './keys-pure.js';
import { bytesToHex, hexToBytes } from './bytes.js';

/**
 * @typedef {{ id: number, isFallback: boolean, endpointKey: string }} MinerSlot
 * @typedef {{ id: number, pubkeyHex: string, endpointKey: string, isFallback: boolean }} MinerKeyView
 * @typedef {{ slot: MinerSlot, seed: Uint8Array, pubkeyHex: string }} PreparedMinerEntry
 */

function randomSeed() {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

/**
 * @param {any} slot
 * @param {string} label
 */
function validateSlot(slot, label = 'slot') {
  if (!slot || typeof slot !== 'object') throw new TypeError(`${label} must be an object`);
  if (!Number.isInteger(slot.id) || slot.id < 0 || slot.id > 3) {
    throw new RangeError(`${label}.id must be an integer in 0..3`);
  }
  if (typeof slot.endpointKey !== 'string' || slot.endpointKey.length === 0) {
    throw new TypeError(`${label}.endpointKey must be a non-empty string`);
  }
}

export function minerPubkeyMapFromList(list) {
  const map = new Map();
  for (const m of Array.isArray(list) ? list : []) {
    if (!m) continue;
    const pkHex = m.pubkey instanceof Uint8Array
      ? bytesToHex(m.pubkey).toLowerCase()
      : (typeof m.pubkeyHex === 'string' ? m.pubkeyHex.toLowerCase() : null);
    if (pkHex) map.set(Number(m.id), pkHex);
  }
  return map;
}

export function validateMinerSeedsMap(minerSeeds, slots) {
  if (minerSeeds === null || minerSeeds === undefined) return null;
  if (typeof minerSeeds !== 'object' || Array.isArray(minerSeeds)) {
    throw new TypeError('minerSeeds must be an object mapping miner id to 64-hex seed');
  }
  const list = Array.isArray(slots) ? slots : [];
  for (const slot of list) {
    const v = minerSeeds[slot.id];
    if (v !== undefined && (typeof v !== 'string' || !/^[0-9a-fA-F]{64}$/.test(v))) {
      throw new TypeError(`minerSeeds[${slot.id}] must be a 64-char hex string`);
    }
  }
  return minerSeeds;
}

export class LocalMinerSet {
  /**
   * @param {{ router: import('./party-router.js').MinerBusRouter, verify: (pk: Uint8Array, msg: Uint8Array, sig: Uint8Array) => boolean, clock: () => number, transportOptions?: Record<string, any> }} options
   */
  constructor({ router, verify, clock, transportOptions = {} }) {
    if (!router || typeof router.register !== 'function') throw new TypeError('router is required');
    if (typeof verify !== 'function') throw new TypeError('verify must be a function');
    if (typeof clock !== 'function') throw new TypeError('clock must be a function');
    this.router = router;
    this.verify = verify;
    this.clock = clock;
    this.transportOptions = transportOptions || {};
    /** @type {Map<number, MinerSlot>} */
    this.slots = new Map();
    /** @type {Map<number, Uint8Array>} */
    this.seeds = new Map();
    /** @type {Map<number, string>} */
    this.pubkeys = new Map();
    /** @type {Map<number, VirtualMinerMesh>} */
    this.meshes = new Map();
    /** @type {Map<number, MinerRuntime>} */
    this.runtimes = new Map();
    this.genesis = null;
    this.genesisBytes = null;
    this.started = false;
    this.inboundErrors = 0;
  }

  /**
   * Assign (or keep) the miner slots hosted locally. Idempotent for existing ids.
   * Returns the public key view only - seeds never appear in the return value.
   * @param {MinerSlot[]} slots
   * @param {{ reset?: boolean, minerSeeds?: Record<string | number, string> | null }} [options]
   * @returns {MinerKeyView[]}
   */
  assignMiners(slots, { reset = false, minerSeeds = null } = {}) {
    if (!Array.isArray(slots)) throw new TypeError('slots must be an array');
    for (const slot of slots) validateSlot(slot);
    const hasCustom = validateMinerSeedsMap(minerSeeds, slots) !== null;
    if (reset) this.closeAll();
    for (const slot of slots) {
      if (this.slots.has(slot.id)) continue;
      const custom = hasCustom ? minerSeeds[slot.id] : undefined;
      const seed = custom !== undefined ? hexToBytes(custom.toLowerCase()) : randomSeed();
      const pubkeyHex = bytesToHex(keyPairFromSeed(seed).publicKey);
      const stored = { id: slot.id, isFallback: !!slot.isFallback, endpointKey: slot.endpointKey };
      this.slots.set(slot.id, stored);
      this.seeds.set(slot.id, seed);
      this.pubkeys.set(slot.id, pubkeyHex);
      const mesh = new VirtualMinerMesh(this.router, slot.endpointKey);
      this.meshes.set(slot.id, mesh);
      this.router.register(mesh);
    }
    return this._views();
  }

  /**
   * Adopt freshly prepared continuation miners without regenerating keys. The seeds must be
   * exactly those whose public keys were reported to ChainBank for the new genesis.
   * @param {PreparedMinerEntry[]} entries
   * @returns {MinerKeyView[]}
   */
  adoptPreparedMiners(entries) {
    if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
    if (this.runtimes.size !== 0) throw new Error('close all runtimes before adopting prepared miners');
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') throw new TypeError('prepared entry must be an object');
      validateSlot(entry.slot, 'entry.slot');
      if (!(entry.seed instanceof Uint8Array) || entry.seed.length !== 32) {
        throw new RangeError('entry.seed must be a 32-byte Uint8Array');
      }
      if (typeof entry.pubkeyHex !== 'string' || entry.pubkeyHex.length !== 64) {
        throw new TypeError('entry.pubkeyHex must be a 64-char hex string');
      }
      if (this.slots.has(entry.slot.id)) throw new Error(`miner slot ${entry.slot.id} already exists`);
    }
    for (const entry of entries) {
      const id = entry.slot.id;
      const stored = { id, isFallback: !!entry.slot.isFallback, endpointKey: entry.slot.endpointKey };
      this.slots.set(id, stored);
      this.seeds.set(id, entry.seed);
      this.pubkeys.set(id, entry.pubkeyHex);
      const mesh = new VirtualMinerMesh(this.router, stored.endpointKey);
      this.meshes.set(id, mesh);
      this.router.register(mesh);
    }
    return this._views();
  }

  /** @returns {MinerKeyView[]} */
  _views() {
    return [...this.slots.keys()].sort((a, b) => a - b).map((id) => {
      const slot = this.slots.get(id);
      return { id, pubkeyHex: this.pubkeys.get(id), endpointKey: slot.endpointKey, isFallback: slot.isFallback };
    });
  }

  /**
   * Sign the genesis preimage with every locally held miner seed.
   * @param {Uint8Array} preimageBytes
   * @returns {Array<{ minerId: number, sigHex: string }>}
   */
  signGenesisPreimage(preimageBytes) {
    return [...this.seeds.keys()].sort((a, b) => a - b).map((minerId) => ({
      minerId,
      sigHex: bytesToHex(signBytes(this.seeds.get(minerId), preimageBytes)),
    }));
  }

  /**
   * @param {any} genesis
   * @param {Uint8Array} genesisBytes
   * @param {{ engineFactory: () => any, endpointMap: Record<string | number, string>, onBlock?: ((block: any, minerId: number) => void) | null, onEndBlock?: ((block: any, minerId: number) => void) | null, transportOptions?: Record<string, any> }} options
   */
  startRuntimes(genesis, genesisBytes, {
    engineFactory, endpointMap, onBlock = null, onEndBlock = null, transportOptions = {},
  }) {
    if (this.started) return;
    if (typeof engineFactory !== 'function') throw new TypeError('engineFactory must be a function');
    if (!endpointMap || typeof endpointMap !== 'object') throw new TypeError('endpointMap must be an object');
    for (let id = 0; id < 4; id += 1) {
      if (typeof endpointMap[id] !== 'string' || endpointMap[id].length === 0) {
        throw new Error(`endpointMap is missing miner id ${id}`);
      }
    }
    for (const slot of this.slots.values()) {
      if (endpointMap[slot.id] !== slot.endpointKey) {
        throw new Error(`endpointMap[${slot.id}] does not match slot endpointKey`);
      }
    }
    const genPubById = minerPubkeyMapFromList(genesis && genesis.miners);
    for (const [id, pubHex] of this.pubkeys) {
      if (genPubById.get(Number(id)) !== String(pubHex).toLowerCase()) {
        throw new Error(`local miner ${id} pubkey does not match genesis miner pubkey`);
      }
    }
    const tOpts = {
      useHostBroadcast: false,
      reliable: true,
      ackTimeoutMs: 180,
      ackMaxRetries: 4,
      relayFallbackOnRetry: false,
      ...this.transportOptions,
      ...transportOptions,
    };
    for (const id of [...this.slots.keys()].sort((a, b) => a - b)) {
      const slot = this.slots.get(id);
      const seedBytes = this.seeds.get(id);
      const mesh = this.meshes.get(id);
      const rt = new MinerRuntime({
        id: slot.id,
        genesis,
        sign: (message) => signBytes(seedBytes, message),
        verify: this.verify,
        mesh,
        peerIds: endpointMap,
        localPeerId: slot.endpointKey,
        clock: this.clock,
        autoTick: false,
        replayPeerUpOnStart: true,
        syncClockOnMessage: true,
        transportOptions: tOpts,
        nodeOptions: {
          startBarrier: false,
          maxFutureCommitBufferEpochs: 64,
          // Keep followProposerHeaderImmediately paired with canonicalCommitConvergence (early close needs shared canonical pool).
          canonicalCommitConvergence: true,
          followProposerHeaderImmediately: true,
          pauseViewTimeoutWithoutQuorum: true,
          engine: engineFactory(),
          finalityStorage: null,
          onBlock: (b) => { if (onBlock) onBlock(b, slot.id); },
          onEndBlock: (b) => { if (onEndBlock) onEndBlock(b, slot.id); },
        },
      });
      rt.start(this.clock());
      this.runtimes.set(id, rt);
    }
    this.genesis = genesis;
    this.genesisBytes = genesisBytes;
    this.started = true;
    for (const mesh of this.meshes.values()) {
      for (const key of Object.keys(endpointMap)) {
        const ep = endpointMap[key];
        if (ep === mesh.localEndpointKey) continue;
        mesh.emitLink(ep, true);
      }
    }
  }

  /**
   * Inject one player TX (or any raw chain message) into every local miner's node.
   * @param {Uint8Array} bytes
   * @param {string|number|null} [fromId]
   */
  handleMessageBytes(bytes, fromId = null) {
    for (const rt of this.runtimes.values()) {
      try {
        rt.node.syncNow(this.clock());
        rt.node.handleMessage(bytes.slice(), fromId);
      } catch {
        this.inboundErrors += 1;
      }
    }
  }

  /** @param {number} nowMs */
  tick(nowMs) {
    for (const rt of this.runtimes.values()) rt.tick(nowMs);
  }

  /** @returns {Array<{ epoch: number, view: number, headerHex: string, payloadsHex: string[], commitsHex: string[] }>} */
  bestChainRecords() {
    /** @type {MinerRuntime|null} */
    let best = null;
    for (const rt of this.runtimes.values()) {
      if (!best || rt.node.chain.length > best.node.chain.length) best = rt;
    }
    if (!best) return [];
    return best.node.chain.map((b) => ({
      epoch: b.epoch,
      view: b.view,
      headerHex: bytesToHex(b.headerBytes),
      payloadsHex: b.payloads.map((p) => bytesToHex(p)),
      commitsHex: b.commits.map((c) => bytesToHex(c)),
    }));
  }

  /** @returns {string|null} */
  finalEndBlockHex() {
    for (const rt of this.runtimes.values()) {
      if (rt.node.endBlockFinal) return bytesToHex(rt.node.endBlockFinal);
    }
    return null;
  }

  chainHeight() {
    let max = 0;
    for (const rt of this.runtimes.values()) {
      if (rt.node.chain.length > max) max = rt.node.chain.length;
    }
    return max;
  }

  allDone() {
    if (this.runtimes.size === 0) return false;
    for (const rt of this.runtimes.values()) {
      if (rt.node.phase !== PHASE.Done) return false;
    }
    return true;
  }

  get independentCount() {
    let count = 0;
    for (const slot of this.slots.values()) if (!slot.isFallback) count += 1;
    return count;
  }

  get fallbackCount() {
    let count = 0;
    for (const slot of this.slots.values()) if (slot.isFallback) count += 1;
    return count;
  }

  get size() {
    return this.slots.size;
  }

  closeAll() {
    for (const rt of this.runtimes.values()) {
      try { rt.close(); } catch { /* ignore */ }
    }
    for (const mesh of this.meshes.values()) {
      try { this.router.unregister(mesh.localEndpointKey); } catch { /* ignore */ }
    }
    for (const seed of this.seeds.values()) seed.fill(0);
    this.seeds.clear();
    this.runtimes.clear();
    this.meshes.clear();
    this.slots.clear();
    this.pubkeys.clear();
    this.genesis = null;
    this.genesisBytes = null;
    this.started = false;
  }
}