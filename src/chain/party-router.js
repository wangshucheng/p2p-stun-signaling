/**
 * Endpoint routing and multi-miner network isolation for the chain-native party (browser-safe,
 * zero Node dependencies). A single page may host several virtual miners (native slots owned by
 * this peer plus host fallback slots); every miner binds to its own endpointKey-scoped
 * VirtualMinerMesh, and MinerBusRouter keeps co-located miners isolated from each other while
 * forwarding only explicitly addressed cross-peer envelopes.
 */

/**
 * Build the canonical endpoint key for a miner slot. Shared by the server (ChainBank.computeMinerSlots)
 * and browser workers so both sides agree on routing identities.
 * @param {{ ownerPeerId: string, minerId: number, isFallback: boolean, hostPeerId?: string|null, continuationGen?: number }} args
 * @returns {string}
 */
export function makeEndpointKey({ ownerPeerId, minerId, isFallback, hostPeerId = null, continuationGen = 0 }) {
  const id = Number(minerId);
  const base = isFallback
    ? `m:${hostPeerId || ownerPeerId}:local:${id}`
    : `m:${ownerPeerId}:s${id}`;
  return Number(continuationGen) > 0 ? `${base}:r${Number(continuationGen)}` : base;
}

/**
 * @param {any} data
 * @returns {boolean}
 */
export function isChainEnvelope(data) {
  return !!data && typeof data === 'object' && data.__pc === 1;
}

/** Mesh-compatible endpoint scoped to a single virtual miner. */
export class VirtualMinerMesh {
  /**
   * @param {MinerBusRouter} router
   * @param {string} localEndpointKey
   */
  constructor(router, localEndpointKey) {
    this.router = router;
    this.localEndpointKey = localEndpointKey;
    this.peerId = localEndpointKey;
    this.hostPeerId = null;
    /** @type {Set<(type: string, payload: any) => void>} */
    this.listeners = new Set();
  }

  /**
   * @param {(type: string, payload: any) => void} listener
   * @returns {() => void}
   */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * @param {string} targetEndpointKey
   * @param {Record<string, any>} env
   * @param {{ via?: string }} [opts]
   * @returns {Promise<boolean>}
   */
  sendTo(targetEndpointKey, env, opts) {
    return this.router.sendFrom(this.localEndpointKey, targetEndpointKey, env, opts);
  }

  /**
   * @param {string} fromEndpointKey
   * @param {Record<string, any>} env
   * @param {string} [via]
   */
  deliverInbound(fromEndpointKey, env, via = 'p2p') {
    for (const listener of [...this.listeners]) {
      try {
        listener('message', { data: env, from: fromEndpointKey, via });
      } catch {
        // A single broken listener must not starve the other endpoints.
      }
    }
  }

  /**
   * @param {string} linkPeerId
   * @param {boolean} open
   */
  emitLink(linkPeerId, open) {
    for (const listener of [...this.listeners]) {
      try {
        listener('link', { peerId: linkPeerId, open });
      } catch {
        // ignore listener errors
      }
    }
  }
}

/** Routes envelopes between locally hosted virtual miners and remote owners. */
export class MinerBusRouter {
  /**
   * @param {{ onRemoteSend?: ((ownerPeerId: string, envelope: Record<string, any>) => any) | null }} [opts]
   */
  constructor({ onRemoteSend = null } = {}) {
    /** @type {string|null} */
    this.sessionIdHex = null;
    /** @type {Record<string, string>} */
    this.endpointOwners = {};
    /** @type {Map<string, VirtualMinerMesh>} */
    this.meshes = new Map();
    /** Tracks link-open edges already announced per (targetEp, fromEp) so per-fragment traffic is not mistaken for link transitions. */
    this._upLinks = new Set();
    this.onRemoteSend = onRemoteSend;
  }

  /** @param {VirtualMinerMesh} mesh */
  register(mesh) {
    if (this.meshes.has(mesh.localEndpointKey)) {
      throw new Error(`endpoint already registered: ${mesh.localEndpointKey}`);
    }
    this.meshes.set(mesh.localEndpointKey, mesh);
  }

  /** @param {string} endpointKey */
  unregister(endpointKey) {
    const prefix = `${endpointKey}\u0000`;
    for (const key of [...this._upLinks]) {
      if (key.startsWith(prefix)) this._upLinks.delete(key);
    }
    return this.meshes.delete(endpointKey);
  }

  /** @param {string} endpointKey */
  get(endpointKey) {
    return this.meshes.get(endpointKey) || null;
  }

  /** @param {string} endpointKey */
  has(endpointKey) {
    return this.meshes.has(endpointKey);
  }

  /** @returns {string[]} */
  localEndpointKeys() {
    return [...this.meshes.keys()];
  }

  /** @param {Record<string, string>} mapObj */
  setEndpointOwners(mapObj) {
    this.endpointOwners = { ...(mapObj || {}) };
  }

  /**
   * Deliver asynchronously (microtask) so chains of sends never recurse synchronously.
   * @param {string} fromEndpointKey
   * @param {string} toEndpointKey
   * @param {Record<string, any>} env
   * @param {{ via?: string }} [opts]
   * @returns {Promise<boolean>}
   */
  sendFrom(fromEndpointKey, toEndpointKey, env, opts = {}) {
    if (!toEndpointKey || toEndpointKey === fromEndpointKey) return Promise.resolve(false);
    const local = this.meshes.get(toEndpointKey);
    if (local) {
      const via = opts && opts.via ? opts.via : 'local-ipc';
      queueMicrotask(() => { local.deliverInbound(fromEndpointKey, env, via); });
      return Promise.resolve(true);
    }
    const owner = this.endpointOwners[toEndpointKey];
    if (owner && typeof this.onRemoteSend === 'function') {
      const envelope = {
        __pc: 1, k: 'cfrag', sid: this.sessionIdHex, fromEp: fromEndpointKey, toEp: toEndpointKey, env,
      };
      this.onRemoteSend(owner, envelope);
      return Promise.resolve(true);
    }
    return Promise.resolve(false);
  }

  /**
   * Deliver a remote fragment envelope to its exact local endpoint. Never broadcasts or forwards.
   * @param {Record<string, any>} envelope
   * @returns {boolean}
   */
  deliverRemoteEnvelope(envelope) {
    if (!isChainEnvelope(envelope) || envelope.k !== 'cfrag') return false;
    if (typeof envelope.toEp !== 'string' || typeof envelope.fromEp !== 'string') return false;
    const target = this.meshes.get(envelope.toEp);
    if (!target) return false;
    target.deliverInbound(envelope.fromEp, envelope.env, 'p2p');
    const linkKey = `${envelope.toEp}\u0000${envelope.fromEp}`;
    if (!this._upLinks.has(linkKey)) {
      this._upLinks.add(linkKey);
      target.emitLink(envelope.fromEp, true);
    }
    return true;
  }
}