/**
 * Player-tx ACK and cross-peer input envelope handlers for RoomChainSession.
 * Extracted from room-chain.js; methods run with `this` bound to a RoomChainSession.
 */
import { blake3 } from './blake3.js';
import { bytesToHex } from './bytes.js';
import {
  decodePlayerTxEnvelope,
  encodePlayerTxEnvelope,
  hasPlayerTxAckEnvelope,
  decodePlayerTxAckEnvelope,
  encodePlayerTxAck,
  parsePlayerTxHeader,
} from './player-envelope.js';
import { CROSS_PEER_INPUT_KEY } from './cross-peer-input.js';

export class RoomChainMessagingMixin {
  _onMeshEnvelope(type, payload) {
    if (type !== 'message' || !payload || !payload.data) return;
    const data = payload.data;
    if (!data || typeof data !== 'object') return;
    if (hasPlayerTxAckEnvelope(data)) {
      this._onPlayerTxAck(payload);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(data, CROSS_PEER_INPUT_KEY)) {
      this._onInputEnvelope(payload);
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(data, '__chainTx')) return;
    const bytes = decodePlayerTxEnvelope(data);
    if (!bytes) {
      this.playerTxsInvalid += 1;
      return;
    }
    const from = payload.from;
    if (typeof from !== 'string' || !this.peerIds.includes(from)) {
      this.playerTxsInvalid += 1;
      return;
    }
    this.playerTxsReceived += 1;
    this._injectPlayerTx(bytes, from);
  }

  _onPlayerTxAck(payload) {
    const from = payload && payload.from;
    if (typeof from !== 'string' || !this.peerIds.includes(from) || from === this.localPeerId) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    const ack = decodePlayerTxAckEnvelope(payload.data);
    if (!ack || !this.descriptor || !this.descriptor.ready) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    const localPlayerId = this.descriptor.playerForPeer(this.localPeerId);
    if (localPlayerId < 0 || ack.playerId !== localPlayerId || ack.sessionIdHex !== this.descriptor.sessionIdHex) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    const miner = this.descriptor.miners.find((m) => m.id === ack.minerId);
    if (!miner || miner.peerId !== from || ack.minerId === this.localMinerId) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    const state = this._playerTxStates.get(ack.txHashHex);
    if (!state) {
      this.playerTxAcksIgnored += 1;
      return;
    }
    if (state.sessionIdHex !== ack.sessionIdHex || state.epoch !== ack.epoch
      || state.playerId !== ack.playerId || state.kind !== ack.kind) {
      this.playerTxAcksInvalid += 1;
      return;
    }
    if (state.ackedMiners.has(ack.minerId)) {
      this.playerTxAckDuplicates += 1;
      return;
    }
    state.ackedMiners.add(ack.minerId);
    this.playerTxAcksReceived += 1;
    if (this._maybeConfirmPlayerTx(state)) {
      if (this.runtime && this.runtime.node && this._matchBridge) {
        try {
          this._matchBridge.tick(this.runtime.node.now);
        } catch (err) {
          this.errors += 1;
          this.lastError = err && err.message ? err.message : String(err);
        }
      }
      this._notify();
    }
  }

  _sendPlayerTxAck(fromPeerId, header, bytes) {
    if (!this.descriptor || !this.descriptor.ready || this.localMinerId === null) return;
    let envelope;
    try {
      envelope = encodePlayerTxAck({
        sessionIdHex: header.sessionIdHex,
        epoch: header.epoch,
        playerId: header.playerId,
        kind: header.kind,
        txHashHex: bytesToHex(blake3(bytes)),
        minerId: this.localMinerId,
      });
    } catch {
      return;
    }
    this.playerTxAcksSent += 1;
    try {
      const pending = this.mesh.sendTo(fromPeerId, envelope);
      if (pending === false) {
        this.playerTxAckSendFailures += 1;
      } else if (pending && typeof pending.catch === 'function') {
        pending.catch(() => { this.playerTxAckSendFailures += 1; });
      }
    } catch {
      this.playerTxAckSendFailures += 1;
    }
  }

  _injectPlayerTx(bytes, fromPeerId = null) {
    if (!this.runtime || !this.runtime.started || this.runtime.closed) return { accepted: false };
    const header = parsePlayerTxHeader(bytes);
    const node = this.runtime.node;
    const before = node.dropped;
    const beforeInvalid = before ? before.invalid : 0;
    const beforeStale = before ? before.stale : 0;
    const beforeLate = before ? before.late : 0;
    this.playerTxInjects += 1;
    try {
      node.handleMessage(bytes, null);
    } catch (err) {
      this.errors += 1;
      this.lastError = err && err.message ? err.message : String(err);
      return { accepted: false };
    }
    const after = node.dropped || {};
    const rejected = ((after.invalid || 0) - beforeInvalid)
      + ((after.stale || 0) - beforeStale)
      + ((after.late || 0) - beforeLate);
    if (!header || rejected !== 0) return { accepted: false };
    if (this.descriptor && this.descriptor.ready && header.sessionIdHex !== this.descriptor.sessionIdHex) {
      return { accepted: false };
    }
    if (typeof fromPeerId === 'string' && fromPeerId !== this.localPeerId) {
      this._sendPlayerTxAck(fromPeerId, header, bytes);
    }
    return { accepted: true };
  }

  _maybeConfirmPlayerTx(state) {
    if (!state || state.confirmed) return false;
    if (!state.localAccepted || state.ackedMiners.size < this.txAckMinPeers) return false;
    state.confirmed = true;
    this.playerTxConfirmed += 1;
    return true;
  }

  _prunePlayerTxStates(currentEpoch) {
    for (const [key, state] of this._playerTxStates) {
      if (currentEpoch - state.epoch > 8) this._playerTxStates.delete(key);
    }
    while (this._playerTxStates.size > 128) {
      const oldest = this._playerTxStates.keys().next().value;
      this._playerTxStates.delete(oldest);
    }
  }

  _isPlayerTxDelivered(bytes) {
    if (!(bytes instanceof Uint8Array)) return false;
    try {
      const state = this._playerTxStates.get(bytesToHex(blake3(bytes)));
      return !!(state && state.confirmed);
    } catch {
      return false;
    }
  }

  /**
   * Broadcast a signed player transaction envelope to all four miners on first
   * attempt, then only to peers whose ACK has not arrived. Once the local miner
   * accepted it and at least `txAckMinPeers` remote miners acknowledged, later
   * bridge retries are suppressed. ACKs are unsigned delivery hints, so a forged
   * or lost ACK can never bypass node verification; lost ACKs fall back to the
   * same bounded retry schedule.
   */
  _sendPlayerTx(bytes) {
    let envelope;
    try {
      envelope = encodePlayerTxEnvelope(bytes);
    } catch (err) {
      this.errors += 1;
      this.lastError = err && err.message ? err.message : String(err);
      return false;
    }
    const header = parsePlayerTxHeader(bytes);
    let state = null;
    if (header && this.descriptor && this.descriptor.ready && header.sessionIdHex === this.descriptor.sessionIdHex) {
      const key = bytesToHex(blake3(bytes));
      state = this._playerTxStates.get(key);
      if (!state) {
        state = {
          key,
          sessionIdHex: header.sessionIdHex,
          epoch: header.epoch,
          playerId: header.playerId,
          kind: header.kind,
          localAccepted: false,
          ackedMiners: new Set(),
          confirmed: false,
        };
        this._playerTxStates.set(key, state);
        this._prunePlayerTxStates(header.epoch);
      }
      if (state.confirmed) {
        this.playerTxSuppressed += 1;
        return true;
      }
    }
    this.playerTxBroadcasts += 1;
    const targets = this.descriptor && this.descriptor.ready ? this.descriptor.minerPeers : [];
    for (const peerId of targets) {
      if (peerId === this.localPeerId) {
        if (state && state.localAccepted) continue;
        const injected = this._injectPlayerTx(bytes, null);
        if (state && injected && injected.accepted) {
          state.localAccepted = true;
          this.playerTxLocalAccepted += 1;
          this._maybeConfirmPlayerTx(state);
        }
        continue;
      }
      if (state) {
        const miner = this.descriptor.miners.find((m) => m.peerId === peerId);
        if (miner && state.ackedMiners.has(miner.id)) continue;
      }
      this.playerTxNetworkSends += 1;
      try {
        const pending = this.mesh.sendTo(peerId, envelope);
        if (pending === false) {
          this.playerTxSendFailures += 1;
        } else if (pending && typeof pending.catch === 'function') {
          pending.catch(() => { this.playerTxSendFailures += 1; });
        }
      } catch {
        this.playerTxSendFailures += 1;
      }
    }
    return true;
  }

  _onInputEnvelope(payload) {
    const from = payload.from;
    if (!this._matchBridge || !this.descriptor || typeof from !== 'string' || !this.peerIds.includes(from)) {
      this.inputEnvelopesInvalid += 1;
      return;
    }
    const localPlayerId = this.descriptor.playerForPeer(this.localPeerId);
    if (localPlayerId < 0) {
      this.inputEnvelopesInvalid += 1;
      return;
    }
    const opponent = this.descriptor.players[1 - localPlayerId];
    if (!opponent || opponent.peerId !== from) {
      this.inputEnvelopesInvalid += 1;
      return;
    }
    this.inputEnvelopesReceived += 1;
    const accepted = this._matchBridge.receiveInputEnvelope(payload.data, from);
    if (!accepted) {
      this.inputEnvelopesInvalid += 1;
      return;
    }
    if (this.runtime && this.runtime.node) {
      try {
        this._matchBridge.tick(this.runtime.node.now);
      } catch (err) {
        this.errors += 1;
        this.lastError = err && err.message ? err.message : String(err);
      }
    }
  }

  /** Send one signed cross-peer input envelope only to the opponent player peer. */
  _sendInputEnvelope(envelope) {
    if (this.closed || !this.descriptor || !this.descriptor.ready) return false;
    const localPlayerId = this.descriptor.playerForPeer(this.localPeerId);
    if (localPlayerId < 0) return false;
    const opponent = this.descriptor.players[1 - localPlayerId];
    if (!opponent || typeof opponent.peerId !== 'string') return false;
    this.inputEnvelopesSent += 1;
    this.inputEnvelopeNetworkSends += 1;
    try {
      const pending = this.mesh.sendTo(opponent.peerId, envelope);
      if (pending === false) {
        this.inputEnvelopeSendFailures += 1;
        return false;
      }
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => { this.inputEnvelopeSendFailures += 1; });
      }
      return true;
    } catch {
      this.inputEnvelopeSendFailures += 1;
      return false;
    }
  }
}
