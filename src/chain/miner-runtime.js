/**
 * Browser-safe MinerRuntime: wires one MinerNode to a PartyMesh-like transport.
 *
 * Responsibilities:
 * - Creates MinerNode + MeshChainTransport and maps logical miner ids <-> mesh
 *   peer ids (array or object `peerIds`, forwarded to MeshChainTransport).
 * - Routes miner sends through the transport, incoming fragments back into the
 *   consensus node, and keeps the node clock driven by `start()` / `tick()`.
 * - On transport `peer-up`: if the node is finished, retries the bounded
 *   Done-finality outbox for that peer; otherwise sends one bounded `SYNC_REQ`
 *   (unless a sync request is already awaiting a response). A `peer-up` seen
 *   before `start()` is queued and replayed once the node starts.
 * - Optional built-in ticker (`autoTick: true`, `tickIntervalMs`) can drive
 *   `tick()` from `setInterval`; it is opt-in so deterministic harnesses keep
 *   full control of virtual time. Timer handles are unref'd in Node.
 *
 * It deliberately does not create WebRTC links or a domain UI. The page (or a
 * test harness) starts the runtime, optionally enables autoTick, and owns the
 * mesh lifecycle. No Node.js imports are used here.
 */
import { MinerNode } from './consensus.js';
import { MeshChainTransport } from './transport.js';
import { signBytes as pureSignBytes, verifyBytes as pureVerifyBytes } from './keys-pure.js';

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeNow(now, label = 'now') {
  if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) {
    throw new RangeError(`${label} must be a finite number >= 0`);
  }
  return now;
}

function keyPairSeed(keyPair) {
  if (!keyPair || typeof keyPair !== 'object') throw new TypeError('keyPair must be an object');
  const raw = keyPair.seed !== undefined ? keyPair.seed : keyPair.privateKey;
  if (raw instanceof Uint8Array) {
    if (raw.length !== 32) throw new RangeError('keyPair seed must be 32 bytes');
    return raw;
  }
  if (typeof raw === 'string' && /^[0-9a-fA-F]{64}$/.test(raw)) return raw;
  throw new TypeError('keyPair must include a 32-byte seed (or pass a sign callback)');
}

export class MinerRuntime {
  constructor(options = {}) {
    if (!isPlainObject(options)) throw new TypeError('options must be an object');
    const {
      id,
      genesis,
      keyPair = null,
      sign = null,
      verify = pureVerifyBytes,
      mesh,
      peerIds = [],
      localPeerId = null,
      clock = () => Date.now(),
      nodeOptions = {},
      transportOptions = {},
      onEvent = null,
      onTick = null,
      syncOnPeerUp = true,
      retryFinalityOnPeerUp = true,
      autoTick = false,
      tickIntervalMs = 50,
      replayPeerUpOnStart = true,
      syncClockOnMessage = false,
      tickerFactory = null,
    } = options;

    if (!mesh || typeof mesh.sendTo !== 'function') throw new TypeError('mesh.sendTo is required');
    if (typeof verify !== 'function') throw new TypeError('verify must be a function');
    if (typeof clock !== 'function') throw new TypeError('clock must be a function');
    if (onEvent !== null && typeof onEvent !== 'function') throw new TypeError('onEvent must be a function or null');
    if (onTick !== null && typeof onTick !== 'function') throw new TypeError('onTick must be a function or null');
    if (typeof syncOnPeerUp !== 'boolean') throw new TypeError('syncOnPeerUp must be a boolean');
    if (typeof retryFinalityOnPeerUp !== 'boolean') throw new TypeError('retryFinalityOnPeerUp must be a boolean');
    if (typeof autoTick !== 'boolean') throw new TypeError('autoTick must be a boolean');
    if (typeof tickIntervalMs !== 'number' || !Number.isFinite(tickIntervalMs) || tickIntervalMs < 1) {
      throw new RangeError('tickIntervalMs must be a finite number >= 1');
    }
    if (typeof replayPeerUpOnStart !== 'boolean') throw new TypeError('replayPeerUpOnStart must be a boolean');
    if (typeof syncClockOnMessage !== 'boolean') throw new TypeError('syncClockOnMessage must be a boolean');
    if (tickerFactory !== null && tickerFactory !== undefined && typeof tickerFactory !== 'function') {
      throw new TypeError('tickerFactory must be a function or null');
    }
    if (!isPlainObject(nodeOptions)) throw new TypeError('nodeOptions must be an object');
    if (!isPlainObject(transportOptions)) throw new TypeError('transportOptions must be an object');

    let effectiveSign = sign;
    if (effectiveSign !== null && effectiveSign !== undefined) {
      if (typeof effectiveSign !== 'function') throw new TypeError('sign must be a function');
    } else if (keyPair !== null && keyPair !== undefined) {
      const seed = keyPairSeed(keyPair);
      effectiveSign = (message) => pureSignBytes(seed, message);
    } else {
      throw new TypeError('sign function or keyPair is required');
    }

    this.id = id;
    this.clock = clock;
    this.onEvent = onEvent;
    this.onTick = onTick;
    this.syncOnPeerUp = syncOnPeerUp;
    this.retryFinalityOnPeerUp = retryFinalityOnPeerUp;
    this.autoTick = autoTick;
    this.tickIntervalMs = tickIntervalMs;
    this.replayPeerUpOnStart = replayPeerUpOnStart;
    this.syncClockOnMessage = syncClockOnMessage;
    this.tickerFactory = tickerFactory || null;
    this._tickerStop = null;
    this.started = false;
    this.closed = false;
    this.sendCalls = 0;
    this.sendFailures = 0;
    this.peerUps = 0;
    this.peerDowns = 0;
    this.resyncRequests = 0;
    this.resyncSkipped = 0;
    this.finalityRetries = 0;
    this.eventErrors = 0;
    this.tickCallbackErrors = 0;
    this.timerTicks = 0;
    this.timerErrors = 0;
    this.peerUpReplays = 0;
    this._timer = null;
    this._pendingPeerUps = new Set();

    const {
      send: _send,
      now: _now,
      id: _id,
      genesis: _genesis,
      sign: _sign,
      verify: _verify,
      ...extraNodeOptions
    } = nodeOptions;
    this.node = new MinerNode({
      ...extraNodeOptions,
      id,
      genesis,
      sign: effectiveSign,
      verify,
      now: 0,
      send: (bytes, opts) => { this._sendFromNode(bytes, opts); },
    });

    const {
      mesh: _mesh,
      localId: _localId,
      peerIds: _peerIds,
      localPeerId: _localPeerId,
      onMessage: _onMessage,
      onEvent: _onEvent,
      now: _transportNow,
      ...extraTransportOptions
    } = transportOptions;
    this.transport = new MeshChainTransport({
      ...extraTransportOptions,
      mesh,
      localId: id,
      peerIds,
      localPeerId,
      now: clock,
      onMessage: (bytes, fromId) => {
        if (this.syncClockOnMessage) this.node.syncNow(this._clockNow());
        this.node.handleMessage(bytes, fromId);
      },
      onEvent: (type, payload) => {
        this._handleTransportEvent(type, payload);
      },
    });
  }

  _clockNow() {
    return normalizeNow(this.clock(), 'clock()');
  }

  _sendFromNode(bytes, opts) {
    this.send(bytes, opts || {});
  }

  /** Send one chain message through the transport; always resolves to boolean. */
  send(bytes, opts = {}) {
    if (this.closed) {
      this.sendFailures += 1;
      return Promise.resolve(false);
    }
    this.sendCalls += 1;
    let pending;
    try {
      pending = this.transport.send(bytes, opts || {});
    } catch {
      this.sendFailures += 1;
      return Promise.resolve(false);
    }
    if (!pending || typeof pending.then !== 'function') {
      const ok = !!pending;
      if (!ok) this.sendFailures += 1;
      return Promise.resolve(ok);
    }
    return pending.then(
      (ok) => {
        if (!ok) this.sendFailures += 1;
        return ok;
      },
      () => {
        this.sendFailures += 1;
        return false;
      },
    );
  }

  _emitEvent(type, payload) {
    if (!this.onEvent) return;
    try {
      this.onEvent(type, payload);
    } catch {
      this.eventErrors += 1;
    }
  }

  _handleTransportEvent(type, payload) {
    let enriched = payload;
    if (type === 'peer-up') {
      this.peerUps += 1;
      const peerId = payload ? payload.peerId : null;
      let action = 'none';
      let finalityRetried = 0;
      if (peerId !== null && peerId !== undefined) {
        if (!this.node.started) {
          if (this.replayPeerUpOnStart && this.syncOnPeerUp && !this.closed) {
            this._pendingPeerUps.add(peerId);
          }
          action = this.syncOnPeerUp ? 'not-started' : 'sync-disabled';
        } else if (this.node.finished) {
          if (this.retryFinalityOnPeerUp) {
            const retried = this.node.retryFinality(peerId, this.node.now);
            if (retried > 0) {
              this.finalityRetries += retried;
              finalityRetried = retried;
              action = 'finality-retry';
            } else {
              action = 'finality-idle';
            }
          } else {
            action = 'finality-disabled';
          }
        } else if (this.syncOnPeerUp) {
          if (this.node.sync && this.node.sync.active && this.node.sync.awaiting) {
            this.resyncSkipped += 1;
            action = 'sync-busy';
          } else {
            const req = this.node.requestSync(peerId);
            if (req) {
              this.resyncRequests += 1;
              action = 'sync-requested';
            } else {
              this.resyncSkipped += 1;
              action = 'sync-skipped';
            }
          }
        } else {
          action = 'sync-disabled';
        }
      }
      enriched = { ...(payload || {}), runtimeAction: action, finalityRetried };
    } else if (type === 'peer-down') {
      this.peerDowns += 1;
      const peerId = payload ? payload.peerId : null;
      if (peerId !== null && peerId !== undefined) this._pendingPeerUps.delete(peerId);
    }
    this._emitEvent(type, enriched);
  }

  _replayPendingPeerUps() {
    if (this._pendingPeerUps.size === 0) return;
    const peerIds = [...this._pendingPeerUps];
    this._pendingPeerUps.clear();
    for (const peerId of peerIds) {
      this.peerUpReplays += 1;
      let action = 'none';
      let finalityRetried = 0;
      if (this.node.finished) {
        if (this.retryFinalityOnPeerUp) {
          const retried = this.node.retryFinality(peerId, this.node.now);
          if (retried > 0) {
            this.finalityRetries += retried;
            finalityRetried = retried;
            action = 'finality-retry';
          } else {
            action = 'finality-idle';
          }
        } else {
          action = 'finality-disabled';
        }
      } else if (this.syncOnPeerUp) {
        if (this.node.sync && this.node.sync.active && this.node.sync.awaiting) {
          this.resyncSkipped += 1;
          action = 'sync-busy';
        } else {
          const req = this.node.requestSync(peerId);
          if (req) {
            this.resyncRequests += 1;
            action = 'sync-requested';
          } else {
            this.resyncSkipped += 1;
            action = 'sync-skipped';
          }
        }
      } else {
        action = 'sync-disabled';
      }
      this._emitEvent('peer-up-replay', { peerId, runtimeAction: action, finalityRetried });
    }
  }

  _startTimer() {
    if (this._timer !== null || this._tickerStop !== null || this.closed || !this.autoTick) return;
    const onTimer = () => {
      if (this.closed) return;
      this.timerTicks += 1;
      try {
        this.tick();
      } catch {
        this.timerErrors += 1;
      }
    };
    if (this.tickerFactory) {
      let stop = null;
      try { stop = this.tickerFactory(onTimer, this.tickIntervalMs); } catch { stop = null; }
      if (typeof stop === 'function') {
        this._tickerStop = stop;
        return;
      }
    }
    this._timer = globalThis.setInterval(onTimer, this.tickIntervalMs);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
  }

  _stopTimer() {
    if (this._tickerStop !== null) {
      const stop = this._tickerStop;
      this._tickerStop = null;
      try { stop(); } catch { /* ignore */ }
    }
    if (this._timer !== null) {
      try { globalThis.clearInterval(this._timer); } catch { /* ignore */ }
      this._timer = null;
    }
  }

  /** Start the consensus node at `now` (defaults to clock()). Returns false if already started. */
  start(now = undefined) {
    if (this.closed) throw new Error('runtime is closed');
    if (this.started) return false;
    const t = now === undefined ? this._clockNow() : normalizeNow(now, 'now');
    this.started = true;
    this.node.start(t);
    if (this.replayPeerUpOnStart) this._replayPendingPeerUps();
    if (this.autoTick) this._startTimer();
    return true;
  }

  /** Drive heartbeat, windows, sync retries and the Done finality outbox. */
  tick(now = undefined) {
    if (this.closed) return;
    const t = now === undefined ? this._clockNow() : normalizeNow(now, 'now');
    this.transport.prune(t);
    this.node.tick(t);
    if (this.onTick) {
      try {
        this.onTick(t);
      } catch {
        this.tickCallbackErrors += 1;
      }
    }
  }

  /** Inject one mesh message directly (custom bindings / tests). */
  receive(data, fromPeerId, via = 'unknown') {
    return this.transport.receive(data, fromPeerId, via);
  }

  peerIdFor(logicalId) {
    return this.transport.peerIdFor(logicalId);
  }

  /** Wait until all queued transport sends settle. */
  flush() {
    return this.transport.flush();
  }

  /** Detach from the mesh; subsequent sends fail cleanly and ticks are ignored. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this._stopTimer();
    this._pendingPeerUps.clear();
    this.transport.detach();
  }

  stats() {
    return {
      id: this.id,
      started: this.started,
      closed: this.closed,
      autoTick: this.autoTick,
      tickIntervalMs: this.tickIntervalMs,
      timerActive: this._timer !== null || this._tickerStop !== null,
      timerTicks: this.timerTicks,
      timerErrors: this.timerErrors,
      sendCalls: this.sendCalls,
      sendFailures: this.sendFailures,
      peerUps: this.peerUps,
      peerDowns: this.peerDowns,
      pendingPeerUps: this._pendingPeerUps.size,
      peerUpReplays: this.peerUpReplays,
      resyncRequests: this.resyncRequests,
      resyncSkipped: this.resyncSkipped,
      finalityRetries: this.finalityRetries,
      eventErrors: this.eventErrors,
      tickCallbackErrors: this.tickCallbackErrors,
      node: {
        ...this.node.stats(),
        started: this.node.started,
        finished: this.node.finished,
      },
      finality: this.node.finalityState(),
      sync: this.node.syncState(),
      transport: this.transport.stats(),
    };
  }
}