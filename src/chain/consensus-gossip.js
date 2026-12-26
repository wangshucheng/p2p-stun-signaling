/**
 * Player-transaction intake + miner-to-miner gossip mixin for the BFT miner state machine.
 * Extracted from consensus.js (MinerNode): _onCommit / _onReveal validate and buffer signed
 * player transactions, while _relayPlayerTx / _retransmitGossip heal dropped deliveries inside
 * the active window via a deterministic miner ring with bounded retries. Every method runs
 * with `this` bound to a MinerNode instance; extends ConsensusSyncMixin purely as the
 * inheritance anchor of the mixin chain Sync -> Gossip -> Finality -> MinerNode.
 */
import {
  PROTOCOL_VERSION, decodeTxCommit, decodeTxReveal, computeCommitHash,
  EMPTY_PAYLOAD, EMPTY_NONCE, bytesEqual, bytesToHex,
} from './protocol.js';
import { PHASE } from './consensus-config.js';
import { ConsensusSyncMixin } from './consensus-sync.js';

const MAX_PAYLOAD_BYTES = 16384;

function cmpBytes32(a, b) {
  for (let i = 0; i < 32; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

export class ConsensusGossipMixin extends ConsensusSyncMixin {
  // -------------------------------------------------------------------------
  // Player transactions
  // -------------------------------------------------------------------------

  _broadcastCanonTx(bytes, keyBytes, prefix) {
    if (!this._canonBroadcastKeys) this._canonBroadcastKeys = new Set();
    const key = `${prefix}:${bytesToHex(keyBytes)}`;
    if (this._canonBroadcastKeys.has(key)) return;
    if (this._canonBroadcastKeys.size >= 8192) return;
    this._canonBroadcastKeys.add(key);
    for (const mid of this.minerIds) {
      if (mid !== this.id) this.send(bytes, { to: mid });
    }
  }

  _onCommitCanonical(bytes) {
    if (!this.params.commitReveal || this.phase === PHASE.FrozenAudit || this.phase === PHASE.Done) {
      this.dropped.stale += 1;
      return;
    }
    let tx;
    try { tx = decodeTxCommit(bytes); } catch { this.dropped.invalid += 1; return; }
    if (tx.version !== PROTOCOL_VERSION || !bytesEqual(tx.sessionId, this.sessionId)) {
      this.dropped.stale += 1;
      return;
    }
    const maxAhead = this.maxFutureCommitBufferEpochs || 1;
    const baseEpoch = maxAhead > 1 && this.chain && this.chain.length > this.epoch ? this.chain.length : this.epoch;
    const isCurrent = tx.epoch === this.epoch;
    const isNext = tx.epoch > this.epoch && tx.epoch <= baseEpoch + maxAhead;
    if (!isCurrent && !isNext) {
      this.dropped.stale += 1;
      return;
    }
    if (!Number.isInteger(tx.playerId) || tx.playerId < 0 || tx.playerId >= this.playerCount) { this.dropped.invalid += 1; return; }
    const pub = this.playerPubKeys[tx.playerId];
    if (!this.verify(pub, tx.preimage, tx.sig)) { this.dropped.invalid += 1; return; }

    if (isCurrent && this._canonPool && this._canonPool.epoch === this.epoch) {
      const prevRaw = this._canonPool.commits[tx.playerId];
      let keep = !prevRaw;
      if (prevRaw) {
        try { keep = cmpBytes32(tx.commit, decodeTxCommit(prevRaw).commit) < 0; } catch { keep = true; }
      }
      if (keep) this._canonPool.commits[tx.playerId] = bytes.slice();
    }

    this._broadcastCanonTx(bytes, tx.commit, 'c');

    if (isNext) {
      if (!this._nextCommits.has(tx.epoch) && this._nextCommits.size >= 256) { this.dropped.stale += 1; return; }
      const arr = this._nextCommits.get(tx.epoch) || new Array(this.playerCount).fill(null);
      const prevRaw = arr[tx.playerId];
      if (!prevRaw) {
        arr[tx.playerId] = bytes.slice();
        this._nextCommits.set(tx.epoch, arr);
      } else {
        let prevCommit = null;
        try { prevCommit = decodeTxCommit(prevRaw).commit; } catch { prevCommit = null; }
        if (!prevCommit || cmpBytes32(tx.commit, prevCommit) < 0) {
          arr[tx.playerId] = bytes.slice();
          this._nextCommits.set(tx.epoch, arr);
        } else {
          this.dropped.duplicates += 1;
          return;
        }
      }
      return;
    }
    if (this.phase === PHASE.Genesis) {
      const prevRaw = this.earlyCommits[tx.playerId];
      if (!prevRaw) {
        this.earlyCommits[tx.playerId] = bytes.slice();
        return;
      }
      let prevCommit = null;
      try { prevCommit = decodeTxCommit(prevRaw).commit; } catch { prevCommit = null; }
      if (!prevCommit || cmpBytes32(tx.commit, prevCommit) < 0) this.earlyCommits[tx.playerId] = bytes.slice();
      else this.dropped.duplicates += 1;
      return;
    }
    if (this.phase !== PHASE.CommitWindow) { this.dropped.stale += 1; return; }
    const cur = this.commits[tx.playerId];
    if (cur && cmpBytes32(tx.commit, cur.commit) >= 0) { this.dropped.duplicates += 1; return; }
    this.commits[tx.playerId] = { commit: tx.commit, raw: bytes.slice() };
  }

  _onRevealCanonical(bytes) {
    if (!this.params.commitReveal || this.phase === PHASE.FrozenAudit || this.phase === PHASE.Done) {
      this.dropped.stale += 1;
      return;
    }
    let tx;
    try { tx = decodeTxReveal(bytes); } catch { this.dropped.invalid += 1; return; }
    if (tx.version !== PROTOCOL_VERSION || !bytesEqual(tx.sessionId, this.sessionId)) {
      this.dropped.stale += 1;
      return;
    }
    const maxAhead = this.maxFutureCommitBufferEpochs || 1;
    const baseEpoch = maxAhead > 1 && this.chain && this.chain.length > this.epoch ? this.chain.length : this.epoch;
    const isCurrent = tx.epoch === this.epoch;
    const isNext = tx.epoch > this.epoch && tx.epoch <= baseEpoch + maxAhead;
    if (!isCurrent && !isNext) {
      this.dropped.stale += 1;
      return;
    }
    if (!Number.isInteger(tx.playerId) || tx.playerId < 0 || tx.playerId >= this.playerCount || tx.payload.length > MAX_PAYLOAD_BYTES) { this.dropped.invalid += 1; return; }
    const pub = this.playerPubKeys[tx.playerId];
    if (!this.verify(pub, tx.preimage, tx.sig)) { this.dropped.invalid += 1; return; }

    const actualCommit = computeCommitHash(this.sessionId, tx.epoch, tx.playerId, tx.payload, tx.nonce);
    if (isCurrent && this._canonPool && this._canonPool.epoch === this.epoch) {
      const prevRaw = this._canonPool.reveals[tx.playerId];
      let keep = !prevRaw;
      if (prevRaw) {
        try {
          const prev = decodeTxReveal(prevRaw);
          keep = cmpBytes32(actualCommit, computeCommitHash(this.sessionId, tx.epoch, tx.playerId, prev.payload, prev.nonce)) < 0;
        } catch { keep = true; }
      }
      if (keep) this._canonPool.reveals[tx.playerId] = bytes.slice();
    }
    this._broadcastCanonTx(bytes, actualCommit, 'r');

    if (isNext) {
      if (!this._nextReveals.has(tx.epoch) && this._nextReveals.size >= 256) { this.dropped.stale += 1; return; }
      const arr = this._nextReveals.get(tx.epoch) || new Array(this.playerCount).fill(null);
      const prevRaw = arr[tx.playerId];
      let keepNew = !prevRaw;
      if (prevRaw) {
        try {
          const prev = decodeTxReveal(prevRaw);
          const prevC = computeCommitHash(this.sessionId, tx.epoch, tx.playerId, prev.payload, prev.nonce);
          keepNew = cmpBytes32(actualCommit, prevC) < 0;
        } catch { keepNew = true; }
      }
      if (keepNew) {
        arr[tx.playerId] = bytes.slice();
        this._nextReveals.set(tx.epoch, arr);
      } else {
        this.dropped.duplicates += 1;
      }
      return;
    }
    if (this.phase === PHASE.Genesis || this.phase === PHASE.CommitWindow) {
      const prevRaw = this.earlyReveals[tx.playerId];
      let keepNew = !prevRaw;
      if (prevRaw) {
        try {
          const prev = decodeTxReveal(prevRaw);
          const prevC = computeCommitHash(this.sessionId, this.epoch, tx.playerId, prev.payload, prev.nonce);
          keepNew = cmpBytes32(actualCommit, prevC) < 0;
        } catch { keepNew = true; }
      }
      if (keepNew) this.earlyReveals[tx.playerId] = bytes.slice();
      else this.dropped.duplicates += 1;
      return;
    }
    if (this.phase !== PHASE.RevealWindow) { this.dropped.stale += 1; return; }
    const expectedCommit = this.effectiveCommits[tx.playerId];
    if (expectedCommit && bytesEqual(actualCommit, expectedCommit)) {
      const prev = this.reveals[tx.playerId];
      this.revealProcessed[tx.playerId] = true;
      this._unverifiedReveals[tx.playerId] = null;
      this.reveals[tx.playerId] = { payload: tx.payload.slice(), nonce: tx.nonce.slice() };
      if (prev && prev.payload && bytesEqual(prev.payload, tx.payload)) this.dropped.duplicates += 1;
      return;
    }
    // Non-canonical reveal: leave room for the reveal matching the canonical commit; canonical
    // block confirmation reconciles any real missing-reveal without penalizing transient duplicates.
    if (!this.commits[tx.playerId] && !this._unverifiedReveals[tx.playerId]) {
      this._unverifiedReveals[tx.playerId] = { epoch: this.epoch, commit: actualCommit.slice() };
    }
    this.dropped.stale += 1;
  }

  _onCommit(bytes) {
    if (this.canonicalCommitConvergence && this.params.commitReveal) {
      return this._onCommitCanonical(bytes);
    }
    if (!this.params.commitReveal || this.phase === PHASE.FrozenAudit || this.phase === PHASE.Done) {
      this.dropped.stale += 1;
      return;
    }
    let tx;
    try { tx = decodeTxCommit(bytes); } catch { this.dropped.invalid += 1; return; }
    if (tx.version !== PROTOCOL_VERSION || !bytesEqual(tx.sessionId, this.sessionId)) {
      this.dropped.stale += 1;
      return;
    }
    const isCurrent = tx.epoch === this.epoch;
    const maxAhead = this.maxFutureCommitBufferEpochs || 1;
    const baseEpoch = maxAhead > 1 && this.chain && this.chain.length > this.epoch ? this.chain.length : this.epoch;
    const isNext = this.params.commitReveal && tx.epoch > this.epoch && tx.epoch <= baseEpoch + maxAhead;
    if (!isCurrent && !isNext) {
      this.dropped.stale += 1;
      return;
    }
    if (!Number.isInteger(tx.playerId) || tx.playerId < 0 || tx.playerId >= this.playerCount) { this.dropped.invalid += 1; return; }
    const pub = this.playerPubKeys[tx.playerId];
    if (!this.verify(pub, tx.preimage, tx.sig)) { this.dropped.invalid += 1; return; }
    if (isNext) {
      if (!this._nextCommits.has(tx.epoch) && this._nextCommits.size >= 256) { this.dropped.stale += 1; return; }
      const buffered = this._nextCommits.get(tx.epoch) || new Array(this.playerCount).fill(null);
      if (buffered[tx.playerId]) { this.dropped.duplicates += 1; return; }
      buffered[tx.playerId] = bytes.slice();
      this._nextCommits.set(tx.epoch, buffered);
      return;
    }
    if (this.phase === PHASE.Genesis && this.params.commitReveal) {
      if (this.earlyCommits[tx.playerId]) { this.dropped.duplicates += 1; return; }
      this.earlyCommits[tx.playerId] = bytes.slice();
      return;
    }
    if (this.phase !== PHASE.CommitWindow) {
      this.dropped.stale += 1;
      return;
    }
    if (this.commits[tx.playerId]) { this.dropped.duplicates += 1; return; }
    this.commits[tx.playerId] = { commit: tx.commit, raw: bytes.slice() };
    this._relayPlayerTx(bytes, tx.playerId);
  }

  /**
   * Miner-to-miner gossip within the active window (§7 A/B, §15 "窗口内补传"): once a miner
   * accepts a valid player commit/reveal it forwards the exact signed bytes to the next miner
   * in a deterministic ring (id order). Any single miner that received the player broadcast
   * directly seeds the whole ring, so dropped player→miner deliveries for other miners are
   * healed inside the window while each miner sends only one relayed copy per tx (bounded
   * overhead). Duplicates are rejected before reaching here, so relay loops terminate at the
   * originating miner.
   *
   * To survive lossy miner-to-miner links too, each accepted tx is re-sent to the same next
   * hop on a bounded schedule during the same window (up to 3 retries, spaced from the window
   * length); receivers dedupe retries, and tick() stops retries as soon as the window closes.
   */
  _relayPlayerTx(bytes, playerId = null) {
    this.gossipRelayed += 1;
    const idx = this.minerIds.indexOf(this.id);
    if (idx < 0) return;
    const nextId = this.minerIds[(idx + 1) % this.minerIds.length];
    if (nextId === this.id) return;
    this.send(bytes, { to: nextId });
    const windowMs = this.phase === PHASE.CommitWindow ? this.wcMs : this.wrMs;
    const retryMs = Math.max(1, Math.min(20, Math.floor(windowMs / 4) || 1));
    const key = `${this.phase}:${bytes[1]}:${playerId === null ? bytes.length : playerId}`;
    this.gossipPending.set(key, {
      bytes: bytes.slice(), to: nextId, phase: this.phase, retriesLeft: 3, retryMs, nextAt: this.now + retryMs,
    });
  }

  _retransmitGossip() {
    if (!this.gossipPending || !this.gossipPending.size) return;
    if (this.now >= this.phaseDeadline) return;
    for (const [key, item] of this.gossipPending) {
      if (item.phase !== this.phase) { this.gossipPending.delete(key); continue; }
      if (this.now < item.nextAt) continue;
      if (item.retriesLeft <= 0) { this.gossipPending.delete(key); continue; }
      item.retriesLeft -= 1;
      item.nextAt = this.now + item.retryMs;
      this.gossipRetransmits += 1;
      this.send(item.bytes, { to: item.to });
      if (item.retriesLeft <= 0) this.gossipPending.delete(key);
    }
  }

  _onReveal(bytes) {
    if (this.canonicalCommitConvergence && this.params.commitReveal) {
      return this._onRevealCanonical(bytes);
    }
    let tx;
    try { tx = decodeTxReveal(bytes); } catch { this.dropped.invalid += 1; return; }
    if (tx.version !== PROTOCOL_VERSION || !bytesEqual(tx.sessionId, this.sessionId)) {
      this.dropped.stale += 1;
      return;
    }
    const isCurrent = tx.epoch === this.epoch;
    const maxAhead = this.maxFutureCommitBufferEpochs || 1;
    const baseEpoch = maxAhead > 1 && this.chain && this.chain.length > this.epoch ? this.chain.length : this.epoch;
    const isNext = this.params.commitReveal && tx.epoch > this.epoch && tx.epoch <= baseEpoch + maxAhead
      && this.phase !== PHASE.FrozenAudit && this.phase !== PHASE.Done;
    if (!isCurrent && !isNext) {
      this.dropped.stale += 1;
      return;
    }
    if (!Number.isInteger(tx.playerId) || tx.playerId < 0 || tx.playerId >= this.playerCount || tx.payload.length > MAX_PAYLOAD_BYTES) { this.dropped.invalid += 1; return; }
    const pub = this.playerPubKeys[tx.playerId];
    if (!this.verify(pub, tx.preimage, tx.sig)) { this.dropped.invalid += 1; return; }
    if (isNext) {
      if (!this._nextReveals.has(tx.epoch) && this._nextReveals.size >= 256) { this.dropped.stale += 1; return; }
      const buffered = this._nextReveals.get(tx.epoch) || new Array(this.playerCount).fill(null);
      if (buffered[tx.playerId]) { this.dropped.duplicates += 1; return; }
      buffered[tx.playerId] = bytes.slice();
      this._nextReveals.set(tx.epoch, buffered);
      return;
    }

    if (!this.params.commitReveal) {
      // Turn-based direct input: accept only during the single input window.
      if (this.phase !== PHASE.CommitWindow) { this.dropped.stale += 1; return; }
      if (this.directReveals[tx.playerId]) { this.dropped.duplicates += 1; return; }
      this.directReveals[tx.playerId] = { payload: tx.payload.slice(), nonce: tx.nonce.slice() };
      this._relayPlayerTx(bytes, tx.playerId);
      return;
    }

    if (this.phase === PHASE.Genesis || this.phase === PHASE.CommitWindow) {
      if (this.earlyReveals[tx.playerId]) { this.dropped.duplicates += 1; return; }
      this.earlyReveals[tx.playerId] = bytes.slice();
      return;
    }
    if (this.phase !== PHASE.RevealWindow) { this.dropped.stale += 1; return; }
    if (this.revealProcessed[tx.playerId]) { this.dropped.duplicates += 1; return; }
    this.revealProcessed[tx.playerId] = true;
    const hadCommit = !!this.commits[tx.playerId];
    const expectedCommit = this.effectiveCommits[tx.playerId];
    const actualCommit = computeCommitHash(this.sessionId, this.epoch, tx.playerId, tx.payload, tx.nonce);
    if (!expectedCommit || !bytesEqual(actualCommit, expectedCommit)) {
      if (!hadCommit) {
        // We closed our commit window without this player's commit (network lag).
        // Hold the reveal's computed commitment and let canonical confirmation decide:
        // a matching canonical commit clears it; otherwise it is a real invalid_reveal.
        this._unverifiedReveals[tx.playerId] = { epoch: this.epoch, commit: actualCommit.slice() };
        this.reveals[tx.playerId] = { payload: EMPTY_PAYLOAD, nonce: EMPTY_NONCE };
        return;
      }
      this._noteViolation(tx.playerId, 'invalid_reveal');
      this.reveals[tx.playerId] = { payload: EMPTY_PAYLOAD, nonce: EMPTY_NONCE };
      return;
    }
    this.reveals[tx.playerId] = { payload: tx.payload.slice(), nonce: tx.nonce.slice() };
    this._relayPlayerTx(bytes, tx.playerId);
  }
}
