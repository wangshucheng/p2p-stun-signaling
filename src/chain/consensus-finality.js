/**
 * EndBlock settlement / finality / heartbeat mixin for the BFT miner state machine.
 * Extracted from consensus.js (MinerNode) so the core epoch state machine stays focused;
 * every method still runs with `this` bound to a MinerNode instance (fields initialized by
 * its constructor). Extends ConsensusGossipMixin, which chains down to ConsensusSyncMixin, so
 * _enterDone() can call _closeSyncSessionOnFinish() and _requestFrozenRecovery() can call requestSync().
 */
import {
  PROTOCOL_VERSION, encodeEndBlock, decodeEndBlock, encodeEndBlockPreimage, verifyEndBlock,
  computeRewardsRoot, signHeartbeat, decodeHeartbeat, bytesEqual, sameEndBlockFields,
} from './protocol.js';
import { QUORUM, PHASE, aggregateRewards } from './consensus-config.js';
import {
  FinalityOutbox, finalityStorageKey as defaultFinalityStorageKey,
} from './finality-outbox.js';
import { ConsensusGossipMixin } from './consensus-gossip.js';

export class ConsensusFinalityMixin extends ConsensusGossipMixin {
  // -------------------------------------------------------------------------
  // EndBlock settlement
  // -------------------------------------------------------------------------

  _startEndBlock(result) {
    const lastBlock = this.chain[this.chain.length - 1] || null;
    const aggregated = aggregateRewards(this.rewards);
    const outcomeCommit = this.engine.outcomeCommit === true;
    const fields = {
      version: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      lastEpoch: lastBlock ? lastBlock.epoch : 0,
      lastBlockHash: lastBlock ? lastBlock.hash : this.genesisHash,
      rewardsRoot: computeRewardsRoot(aggregated),
      totalFee: this.totalFee,
      result: result & 0xff,
    };
    if (outcomeCommit) {
      // Party chains sign the winning human seat inside the EndBlock preimage (99B).
      const ws = (result === 0 && this.engine.winnerSeatOf) ? this.engine.winnerSeatOf(this.coreState, result) : 255;
      if (result === 0 && (!Number.isInteger(ws) || ws < 0 || ws > 7)) {
        throw new Error('missing winner seat at finality');
      }
      fields.outcomeCommit = true;
      fields.winnerSeat = ws & 0xff;
    }
    const preimage = encodeEndBlockPreimage(fields);
    const sig = this.sign(preimage);
    this.endBlockBase = fields;
    this.endBlockSigs = new Map([[this.id, sig]]);
    const partial = encodeEndBlock({ ...fields, minerSigs: [{ minerId: this.id, sig }] });
    this.send(partial);
    this._checkEndBlockQuorum();
  }

  _onEndBlock(bytes, fromId = null) {
    let block;
    try { block = decodeEndBlock(bytes); } catch { this.dropped.invalid += 1; return; }
    if (block.version !== PROTOCOL_VERSION || !bytesEqual(block.sessionId, this.sessionId)) { this.dropped.stale += 1; return; }
    // Format admission guard: legacy (95B) and outcomeCommit (99B) EndBlocks must never mix in one session.
    if ((block.outcomeCommit === true) !== (this.engine.outcomeCommit === true)) { this.dropped.invalid += 1; return; }
    const sigValid = [];
    for (const ms of block.minerSigs) {
      const pk = this.minerPubKeys[ms.minerId];
      if (!pk) continue;
      if (this.verify(pk, block.preimage, ms.sig)) sigValid.push(ms);
      else this.divergences.push({ epoch: block.lastEpoch, kind: 'cheat', reason: `bad_endblock_sig:${ms.minerId}` });
    }
    if (!sigValid.length) { this.dropped.invalid += 1; return; }

    if (this.phase === PHASE.Done) {
      const final = this.endBlockFinalDecoded;
      if (!final) { this.dropped.late += 1; return; }
      const sameFields = sameEndBlockFields(block, final);
      if (!sameFields) {
        this.divergences.push({ epoch: block.lastEpoch, kind: 'cheat', reason: 'conflicting_endblock_after_done' });
        this.dropped.invalid += 1;
        return;
      }
      const signerCount = new Set(sigValid.map((ms) => ms.minerId)).size;
      if (signerCount < QUORUM && fromId !== null && fromId !== undefined
        && fromId !== this.id && this.minerPubKeys[fromId]) {
        this.send(this.endBlockFinal.slice(), { to: fromId });
        this.finalityResends += 1;
      } else {
        this.dropped.duplicates += 1;
        if (signerCount >= QUORUM && fromId !== null && fromId !== undefined
          && fromId !== this.id && this.minerPubKeys[fromId] && this.finalityPush) {
          // A finalized duplicate from a known peer proves that peer holds the final
          // result; acknowledge it with a targeted Done heartbeat so the peer drains
          // our direction of its outbox as well.
          if (this.finalityOutbox && this.finalityOutbox.ack(fromId, this.now)) {
            this.finalityAcksReceived += 1;
          }
          this._sendHeartbeat(fromId);
          this.finalityAcksSent += 1;
        }
      }
      return;
    }
    if (this.phase === PHASE.FrozenAudit) {
      // A peer may have finalized a chain tip that extends beyond our frozen chain.
      // Our own frozen EndBlock base references the old tip, so comparing against it
      // would record bogus divergences; instead, require quorum proof and ask that
      // peer for blocks. Non-quorum or forged ahead EndBlocks are simply stale.
      const last = this.chain[this.chain.length - 1] || null;
      const localLastEpoch = last ? last.epoch : 0;
      const localLastHash = last ? last.hash : this.genesisHash;
      const ahead = this.chain.length === 0
        ? (block.lastEpoch > 0 || !bytesEqual(block.lastBlockHash, localLastHash))
        : block.lastEpoch > localLastEpoch;
      if (ahead) {
        this.dropped.stale += 1;
        if (verifyEndBlock(block, this.minerPubKeys, this.verify, QUORUM).ok) {
          this._requestFrozenRecovery(fromId);
        }
        return;
      }
    }
    if (this.phase === PHASE.EndSettlement || this.phase === PHASE.FrozenAudit) {
      if (!this.endBlockBase) {
        // Accept fields only if they refer to our known confirmed tip.
        const last = this.chain[this.chain.length - 1] || null;
        const expectedLastHash = last ? last.hash : this.genesisHash;
        const expectedLastEpoch = last ? last.epoch : 0;
        if (block.lastEpoch !== expectedLastEpoch || !bytesEqual(block.lastBlockHash, expectedLastHash)) {
          this.dropped.stale += 1;
          return;
        }
        this.endBlockBase = {
          version: block.version, sessionId: block.sessionId, lastEpoch: block.lastEpoch,
          lastBlockHash: block.lastBlockHash, rewardsRoot: block.rewardsRoot, totalFee: block.totalFee, result: block.result,
          ...(block.outcomeCommit === true ? { outcomeCommit: true, winnerSeat: block.winnerSeat } : {}),
        };
        this.endBlockSigs = new Map();
      } else {
        const base = this.endBlockBase;
        if (!sameEndBlockFields(block, base)) {
          this.divergences.push({ epoch: block.lastEpoch, kind: 'cheat', reason: 'endblock_fields_mismatch' });
          this.dropped.invalid += 1;
          return;
        }
      }
      let changed = false;
      for (const ms of sigValid) {
        if (!this.endBlockSigs.has(ms.minerId)) {
          this.endBlockSigs.set(ms.minerId, ms.sig);
          changed = true;
        }
      }
      if (!this.endBlockSigs.has(this.id)) {
        const preimage = encodeEndBlockPreimage(this.endBlockBase);
        this.endBlockSigs.set(this.id, this.sign(preimage));
        changed = true;
      }
      if (changed) this._broadcastMergedEndBlock();
      this._checkEndBlockQuorum();
      return;
    }

    // Not in settlement: only a finalized (>=3 sig) EndBlock matching our confirmed tip is accepted as a hard fact.
    if (block.minerSigs.length >= QUORUM) {
      const last = this.chain[this.chain.length - 1] || null;
      const expectedLastHash = last ? last.hash : this.genesisHash;
      const expectedLastEpoch = last ? last.epoch : 0;
      if (block.lastEpoch !== expectedLastEpoch || !bytesEqual(block.lastBlockHash, expectedLastHash)) {
        this.dropped.stale += 1;
        return;
      }
      const check = verifyEndBlock(block, this.minerPubKeys, this.verify, QUORUM);
      if (check.ok) {
        this._enterDone(bytes.slice(), block);
      }
    }
  }

  _broadcastMergedEndBlock() {
    if (!this.endBlockBase || !this.endBlockSigs.size) return;
    const minerSigs = [...this.endBlockSigs.entries()].sort((a, b) => a[0] - b[0]).map(([minerId, sig]) => ({ minerId, sig }));
    const merged = encodeEndBlock({ ...this.endBlockBase, minerSigs });
    this.send(merged);
  }

  _checkEndBlockQuorum() {
    if (!this.endBlockBase || this.endBlockSigs.size < QUORUM) return;
    if (this.phase !== PHASE.EndSettlement && this.phase !== PHASE.FrozenAudit) return;
    const minerSigs = [...this.endBlockSigs.entries()].sort((a, b) => a[0] - b[0]).map(([minerId, sig]) => ({ minerId, sig }));
    const bytes = encodeEndBlock({ ...this.endBlockBase, minerSigs });
    const decoded = decodeEndBlock(bytes);
    const check = verifyEndBlock(decoded, this.minerPubKeys, this.verify, QUORUM);
    if (!check.ok) return;
    this._enterDone(bytes, decoded);
  }

  _requestFrozenRecovery(peerId) {
    if (this.phase !== PHASE.FrozenAudit || this.finished) return false;
    if (!Number.isInteger(peerId) || peerId === this.id || !this.minerIds.includes(peerId)) return false;
    if (this.sync.active && this.sync.awaiting) {
      this._frozenRecoveryPendingPeer = peerId;
      return false;
    }
    this.frozenRecoveryRequests += 1;
    const req = this.requestSync(peerId, { fromEpoch: this.chain.length });
    return Boolean(req);
  }

  _maybeContinueFrozenRecovery() {
    if (this.phase !== PHASE.FrozenAudit || this.finished) return false;
    if (this.sync.active && this.sync.awaiting) return false;
    const peerId = this._frozenRecoveryPendingPeer;
    if (!Number.isInteger(peerId)) return false;
    this._frozenRecoveryPendingPeer = null;
    return this._requestFrozenRecovery(peerId);
  }

  _enterDone(endBlockBytes, decoded) {
    if (this._frozenRecoveryArmed) {
      this.frozenRecoveries += 1;
      this._frozenRecoveryArmed = false;
    }
    this._frozenRecoveryPendingPeer = null;
    this.endBlockFinal = endBlockBytes;
    this.endBlockFinalDecoded = decoded;
    this.phase = PHASE.Done;
    this.finished = true;
    this._closeSyncSessionOnFinish();
    this._startFinalityOutbox();
    if (this.onEndBlock) this.onEndBlock(this.endBlockFinal, decoded);
  }

  _startFinalityOutbox() {
    if (!this.finalityPush || this.finalityOutbox || !this.endBlockFinal) return;
    const peers = this.minerIds.filter((mid) => mid !== this.id);
    const storageKey = this.finalityStorage
      ? (this.finalityStorageKey || defaultFinalityStorageKey(this.sessionId, this.id))
      : null;
    this.finalityOutbox = new FinalityOutbox({
      sessionId: this.sessionId,
      endBlock: this.endBlockFinal,
      tipHash: this.tipHash,
      peers,
      send: (bytes, opts) => {
        this.finalityPushes += 1;
        this.send(bytes, opts);
      },
      now: this.now,
      retryMs: this.finalityRetryMs,
      maxAttempts: this.finalityMaxAttempts,
      storage: this.finalityStorage,
      storageKey,
    });
    this.finalityOutbox.start(this.now);
  }

  finalityState() {
    const fs = this.finalityOutbox ? this.finalityOutbox.stats() : null;
    return {
      enabled: this.finalityPush,
      started: Boolean(this.finalityOutbox),
      restored: fs ? fs.restored : false,
      totalPeers: this.minerIds.length - 1,
      delivered: fs ? fs.delivered : 0,
      pending: fs ? fs.pending : 0,
      exhausted: fs ? fs.exhausted : 0,
      attempts: fs ? fs.attempts : 0,
      retries: fs ? fs.retries : 0,
      sendErrors: fs ? fs.sendErrors : 0,
      persistenceErrors: fs ? fs.persistenceErrors : 0,
      storageKey: fs ? fs.storageKey : null,
      pushes: this.finalityPushes,
      acksSent: this.finalityAcksSent,
      acksReceived: this.finalityAcksReceived,
      peers: this.finalityOutbox ? this.finalityOutbox.peerStates() : [],
    };
  }

  /** Re-arm exhausted/undelivered finality peers after reconnect. Returns peers retried. */
  retryFinality(peerId = null, now = this.now) {
    if (!this.finalityOutbox) return 0;
    this.now = Math.max(this.now, now);
    let count = 0;
    for (const mid of this.minerIds) {
      if (mid === this.id) continue;
      if (peerId !== null && peerId !== undefined && mid !== peerId) continue;
      if (this.finalityOutbox.retryPeer(mid, this.now) > 0) count += 1;
    }
    return count;
  }

  // -------------------------------------------------------------------------
  // Heartbeat / sync
  // -------------------------------------------------------------------------

  _sendHeartbeat(toId = null) {
    const hb = signHeartbeat({
      sessionId: this.sessionId,
      epoch: this.epoch,
      view: this.view,
      phase: this.phase,
      minerId: this.id,
      tipHash: this.tipHash,
    }, this.sign);
    if (toId === null || toId === undefined) this.send(hb);
    else this.send(hb, { to: toId });
  }

  _onHeartbeat(bytes) {
    let hb;
    try { hb = decodeHeartbeat(bytes); } catch { this.dropped.invalid += 1; return; }
    if (hb.version !== PROTOCOL_VERSION || !bytesEqual(hb.sessionId, this.sessionId)) { this.dropped.stale += 1; return; }
    const pk = this.minerPubKeys[hb.minerId];
    if (!pk || !this.verify(pk, hb.preimage, hb.sig)) { this.dropped.invalid += 1; return; }
    this.lastSeen.set(hb.minerId, this.now);
    if (this.pauseViewTimeoutWithoutQuorum) this._hbSeenSinceStart.set(hb.minerId, this.now);
    if (this.phase === PHASE.Genesis && hb.minerId !== this.id) {
      this.genesisSeen.add(hb.minerId);
      return;
    }
    if (this.finished && this.finalityOutbox && hb.phase === PHASE.Done
      && bytesEqual(hb.tipHash, this.tipHash)) {
      if (this.finalityOutbox.ack(hb.minerId, this.now)) this.finalityAcksReceived += 1;
    }
  }

  isPeerOffline(minerId, now = this.now) {
    const last = this.lastSeen.get(minerId);
    return last === undefined || now - last > this.params.heartbeatTimeoutMs;
  }
}
