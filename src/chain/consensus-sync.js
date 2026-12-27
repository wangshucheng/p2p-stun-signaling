/**
 * Sync request/response handler mixin for the BFT miner state machine.
 * Extracted from consensus.js to keep the core state machine file focused; every method
 * still runs with `this` bound to a MinerNode instance (fields initialized by its constructor).
 */
import {
  PROTOCOL_VERSION, MAX_SYNC_PAGE_BLOCKS, encodeSyncReq, encodeSyncResp, decodeBlockHeader,
  headerHash, headerPreimageFromBytes, computeCommitRoot, computeRevealRoot,
  encodeEndBlock, bytesToHex, hexToBytes, bytesEqual,
} from './protocol.js';
import { PHASE } from './consensus-config.js';

export class ConsensusSyncMixin {
  _emptySyncState() {
    return {
      active: false,
      peerId: null,
      maxBlocks: this.syncPageSize,
      requestedEpoch: null,
      retries: 0,
      pages: 0,
      lastRequestAt: null,
      lastResponseAt: null,
      awaiting: false,
      completed: false,
      failed: false,
      lastError: null,
    };
  }

  syncState() {
    return {
      ...this.sync,
      syncRequests: this.syncRequests,
      syncResponses: this.syncResponses,
      syncRetries: this.syncRetries,
      syncFailures: this.syncFailures,
      frozenRecoveryRequests: this.frozenRecoveryRequests,
      frozenRecoveries: this.frozenRecoveries,
    };
  }

  makeSyncReq({ maxBlocks = this.syncPageSize, epoch = this.chain.length } = {}) {
    const req = encodeSyncReq({ sessionId: this.sessionId, epoch, maxBlocks });
    const effectiveMax = maxBlocks === null || maxBlocks === undefined ? null : maxBlocks;
    this._lastSyncReqMeta = { epoch, maxBlocks: effectiveMax };
    return req;
  }

  /** Start a managed sync session with one peer: single-flight paging plus bounded retries. */
  requestSync(peerId, { maxBlocks = this.syncPageSize, fromEpoch = this.chain.length } = {}) {
    if (!this.started || this.finished) return null;
    if (peerId === null || peerId === undefined || peerId === this.id) return null;
    if (!Number.isInteger(fromEpoch) || fromEpoch < 0 || fromEpoch > this.chain.length) {
      throw new RangeError(`fromEpoch must be an integer in 0..${this.chain.length}`);
    }
    if (!Number.isInteger(maxBlocks) || maxBlocks < 1 || maxBlocks > MAX_SYNC_PAGE_BLOCKS) {
      throw new RangeError(`maxBlocks must be an integer in 1..${MAX_SYNC_PAGE_BLOCKS}`);
    }
    const req = encodeSyncReq({ sessionId: this.sessionId, epoch: fromEpoch, maxBlocks });
    this.sync = {
      active: true,
      peerId,
      maxBlocks,
      requestedEpoch: fromEpoch,
      retries: 0,
      pages: 0,
      lastRequestAt: this.now,
      lastResponseAt: null,
      awaiting: true,
      completed: false,
      failed: false,
      lastError: null,
    };
    this._lastSyncReqMeta = { epoch: fromEpoch, maxBlocks };
    this.syncRequests += 1;
    this.send(req, { to: peerId });
    return req;
  }

  _maybeRetrySync() {
    const s = this.sync;
    if (!s.active || !s.awaiting) return;
    if (this.now - s.lastRequestAt < this.syncRetryMs) return;
    if (s.retries >= this.syncMaxRetries) {
      this._failSync('retry_exhausted');
      return;
    }
    s.retries += 1;
    s.lastRequestAt = this.now;
    this.syncRetries += 1;
    this.syncRequests += 1;
    const req = encodeSyncReq({ sessionId: this.sessionId, epoch: s.requestedEpoch, maxBlocks: s.maxBlocks });
    this.send(req, { to: s.peerId });
  }

  _failSync(reason) {
    this.syncFailures += 1;
    const s = this.sync;
    if (s.active && s.awaiting) {
      s.failed = true;
      s.completed = false;
      s.lastError = reason;
      s.lastResponseAt = this.now;
      s.active = false;
      s.awaiting = false;
    } else {
      this.sync = {
        ...this._emptySyncState(),
        failed: true,
        lastError: reason,
        lastResponseAt: this.now,
      };
    }
    this._afterSyncSettled();
    this._maybeContinueFrozenRecovery();
  }

  _afterSyncSettled() {
    if (this._quorumSyncEpoch !== null && this.chain.length > this.epoch) this._resetQuorumBlockSync();
    if (this.finished) return;
    if (this.phase === PHASE.Done || this.phase === PHASE.EndSettlement || this.phase === PHASE.FrozenAudit) return;
    if (this.chain.length > this.epoch) {
      this.epoch = this.chain.length;
      this._beginEpoch();
      return;
    }
    if (this._quorumSyncEpoch !== null) {
      // Block not available yet (peer has not confirmed it or the response was
      // empty/failed): retry from the next approving peer after a short pause
      // without letting vote timeouts rotate the view.
      this._quorumSyncNextAt = this.now + Math.max(20, this.syncRetryMs || 100);
    }
  }

  _closeSyncSessionOnFinish() {
    const s = this.sync;
    if (!s.active && !s.awaiting) return;
    s.active = false;
    s.awaiting = false;
    s.lastResponseAt = this.now;
    if (!s.failed) {
      s.completed = true;
      s.lastError = null;
    }
  }

  _currentEndBlockBytes() {
    if (this.endBlockFinal) return this.endBlockFinal;
    if (!this.endBlockBase || !this.endBlockSigs || !this.endBlockSigs.size) return null;
    const minerSigs = [...this.endBlockSigs.entries()].sort((a, b) => a[0] - b[0]).map(([minerId, sig]) => ({ minerId, sig }));
    return encodeEndBlock({ ...this.endBlockBase, minerSigs });
  }

  _onSyncReq(msg, fromId) {
    if (fromId === null || fromId === undefined) return;
    if (msg.version !== PROTOCOL_VERSION) { this.dropped.invalid += 1; return; }
    if (!bytesEqual(msg.sessionId, this.sessionId)) { this.dropped.stale += 1; return; }
    const data = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data) ? msg.data : null;
    if (!data) { this.dropped.invalid += 1; return; }
    const rawFrom = data.fromEpoch;
    if (!Number.isInteger(rawFrom) || rawFrom < 0 || rawFrom > 0xffffffff || msg.epoch !== rawFrom) {
      this.dropped.invalid += 1;
      return;
    }
    let requested = this.syncPageSize;
    if (data.maxBlocks !== undefined && data.maxBlocks !== null) {
      if (!Number.isInteger(data.maxBlocks) || data.maxBlocks < 1 || data.maxBlocks > 0xffffffff) {
        this.dropped.invalid += 1;
        return;
      }
      requested = Math.min(data.maxBlocks, this.syncPageSize);
    }
    const limit = Math.max(1, Math.min(requested, MAX_SYNC_PAGE_BLOCKS));
    const from = rawFrom;
    const page = this.chain.slice(from, from + limit);
    const to = from + page.length;
    const more = to < this.chain.length;
    const eb = this._currentEndBlockBytes();
    const blocks = page.map((b) => ({
      epoch: b.epoch,
      view: b.view,
      header: bytesToHex(b.headerBytes),
      payloads: b.payloads.map((p) => bytesToHex(p)),
      commits: b.commits.map((c) => bytesToHex(c)),
    }));
    const raw = encodeSyncResp({
      sessionId: this.sessionId,
      epoch: from,
      blocks,
      endBlock: !more && eb ? bytesToHex(eb) : null,
      more,
      nextEpoch: to,
    });
    this.send(raw, { to: fromId });
  }

  _onSyncResp(msg, fromId = null) {
    if (msg.version !== PROTOCOL_VERSION) { this.dropped.invalid += 1; return; }
    if (!bytesEqual(msg.sessionId, this.sessionId)) { this.dropped.stale += 1; return; }
    const data = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data) ? msg.data : null;
    if (!data || !Array.isArray(data.blocks)) {
      this.dropped.invalid += 1;
      this._failSync('malformed_response');
      return;
    }
    const blocks = data.blocks;
    const hasMore = Object.prototype.hasOwnProperty.call(data, 'more');
    const more = hasMore ? data.more : false;
    const hasNext = Object.prototype.hasOwnProperty.call(data, 'nextEpoch');
    if (hasMore && typeof data.more !== 'boolean') {
      this.dropped.invalid += 1;
      this._failSync('invalid_more_flag');
      return;
    }
    if (hasNext && (!Number.isInteger(data.nextEpoch) || data.nextEpoch < 0 || data.nextEpoch > 0xffffffff)) {
      this.dropped.invalid += 1;
      this._failSync('invalid_next_epoch');
      return;
    }
    if (blocks.length > MAX_SYNC_PAGE_BLOCKS) {
      this.dropped.invalid += 1;
      this._failSync('page_too_large');
      return;
    }
    const expectedNext = msg.epoch + blocks.length;
    if (hasNext && data.nextEpoch !== expectedNext) {
      this.dropped.invalid += 1;
      this._failSync('next_epoch_mismatch');
      return;
    }
    if (more) {
      if (blocks.length === 0) {
        this.dropped.invalid += 1;
        this._failSync('empty_non_final_page');
        return;
      }
      if (!hasNext) {
        this.dropped.invalid += 1;
        this._failSync('missing_next_epoch');
        return;
      }
      if (typeof data.endBlock === 'string' && data.endBlock.length > 0) {
        this.dropped.invalid += 1;
        this._failSync('endblock_on_partial_page');
        return;
      }
    }
    const s = this.sync;
    const awaiting = s.active && s.awaiting;
    if (awaiting) {
      if (fromId !== null && fromId !== undefined && fromId !== s.peerId) {
        this.dropped.stale += 1;
        return;
      }
      if (msg.epoch !== s.requestedEpoch) {
        this.dropped.stale += 1;
        return;
      }
    }

    const startLen = this.chain.length;
    const startedFrozen = this.phase === PHASE.FrozenAudit;
    let blockError = null;
    for (const rec of blocks) {
      if (!rec || typeof rec !== 'object') { blockError = 'invalid_block_record'; break; }
      const epoch = Number(rec.epoch);
      if (!Number.isInteger(epoch) || epoch < 0) { blockError = 'invalid_block_epoch'; break; }
      if (epoch < this.chain.length) continue;
      if (epoch !== this.chain.length) { blockError = 'block_epoch_gap'; break; }
      let headerBytes, header, payloads, commits;
      try {
        if (!Array.isArray(rec.payloads) || rec.payloads.length !== this.playerCount
          || !Array.isArray(rec.commits) || rec.commits.length !== this.playerCount) {
          blockError = 'malformed_block';
          break;
        }
        headerBytes = hexToBytes(rec.header);
        header = decodeBlockHeader(headerBytes);
        payloads = rec.payloads.map((p) => hexToBytes(p || ''));
        commits = rec.commits.map((c) => hexToBytes(c || ''));
      } catch { blockError = 'malformed_block'; break; }
      if (header.epoch !== epoch || !bytesEqual(header.sessionId, this.sessionId)) { blockError = 'bad_block_header'; break; }
      const proposer = this.minerIds[(epoch + Number(rec.view || 0)) % this.minerIds.length];
      if (header.proposerId !== proposer) { blockError = 'bad_block_proposer'; break; }
      if (!this.verify(this.minerPubKeys[proposer], headerPreimageFromBytes(headerBytes), header.sig)) { blockError = 'bad_block_signature'; break; }
      if (!bytesEqual(header.prevStateRoot, this.tipStateRoot)) { blockError = 'block_prev_root_mismatch'; break; }
      if (!bytesEqual(header.commitRoot, computeCommitRoot(this.sessionId, epoch, commits, this.playerCount))) { blockError = 'block_commit_root_mismatch'; break; }
      if (!bytesEqual(header.revealRoot, computeRevealRoot(payloads, this.playerCount))) { blockError = 'block_reveal_root_mismatch'; break; }
      let exec;
      try {
        exec = this.engine.execute(this._cloneCoreState(this.coreState), { epoch, k: this.k, playerPayloads: payloads });
      } catch { blockError = 'block_execution_failed'; break; }
      if (!bytesEqual(exec.stateRoot, header.newStateRoot)) { blockError = 'block_state_root_mismatch'; break; }
      const block = {
        epoch, view: Number(rec.view || 0), headerBytes, header, hash: headerHash(headerBytes),
        stateRoot: header.newStateRoot.slice(), payloads, commits,
        commitRoot: header.commitRoot.slice(), revealRoot: header.revealRoot.slice(),
        resultCode: exec.resultCode === null || exec.resultCode === undefined ? 0 : exec.resultCode, winner: exec.winner,
      };
      const isCurrentEpoch = epoch === this.epoch;
      const localMissing = isCurrentEpoch ? this._localMissingReveal.slice() : null;
      if (isCurrentEpoch) {
        this._reconcileLocalMissingReveals(payloads, epoch);
        this._reconcileUnverifiedReveals(commits, epoch);
      }
      let skipPlayers = null;
      if (localMissing) {
        skipPlayers = new Array(this.playerCount).fill(false);
        for (let pid = 0; pid < this.playerCount; pid += 1) {
          skipPlayers[pid] = localMissing[pid] && (!payloads[pid] || payloads[pid].length === 0);
        }
      }
      this._collectExecutionViolations(exec, {
        skipPlayers,
        skipMalformedPlayers: payloads.map((p) => p.length === 0),
        epoch,
      });
      this.chain.push(block);
      this.tipHash = block.hash.slice();
      this.tipStateRoot = block.stateRoot.slice();
      this.coreState = exec.state;
      this.rewards.push({ minerId: proposer, epoch, amount: BigInt(this.params.rewardPerEpoch) });
      if (this.onBlock) this.onBlock(block);
      if (exec.finished) {
        this.finalResult = { finished: true, resultCode: block.resultCode, winner: exec.winner };
        this._resetEpochState();
        this.phase = PHASE.EndSettlement;
        this._startEndBlock(block.resultCode);
        break;
      }
    }
    if (blockError) {
      this.dropped.invalid += 1;
      this._failSync(blockError);
      return;
    }
    if (startedFrozen && this.chain.length > startLen) {
      this._frozenRecoveryArmed = true;
      if (this.phase === PHASE.FrozenAudit) {
        const last = this.chain[this.chain.length - 1];
        if (this.endBlockBase && (this.endBlockBase.lastEpoch !== last.epoch
          || !bytesEqual(this.endBlockBase.lastBlockHash, last.hash))) {
          // The frozen EndBlock base refers to a tip we have now left behind; drop it so
          // the synced tip's quorum finality (from this page or a later EndBlock) can install.
          this.endBlockBase = null;
          this.endBlockSigs = new Map();
        }
      }
    }
    if (more && this.chain.length <= startLen) {
      this.dropped.invalid += 1;
      this._failSync('non_progressing_page');
      return;
    }
    if (more && this.chain.length !== data.nextEpoch) {
      this.dropped.invalid += 1;
      this._failSync('next_epoch_mismatch');
      return;
    }

    this.syncResponses += 1;
    if (awaiting) {
      s.pages += 1;
      s.lastResponseAt = this.now;
    }

    if (more) {
      if (fromId === null || fromId === undefined) {
        this._failSync('missing_peer');
        return;
      }
      let session = awaiting ? s : null;
      if (!session) {
        const meta = this._lastSyncReqMeta && this._lastSyncReqMeta.epoch === msg.epoch ? this._lastSyncReqMeta : null;
        const metaMax = meta && Number.isInteger(meta.maxBlocks) ? meta.maxBlocks : this.syncPageSize;
        session = {
          active: true,
          peerId: fromId,
          maxBlocks: metaMax,
          requestedEpoch: msg.epoch,
          retries: 0,
          pages: 1,
          lastRequestAt: this.now,
          lastResponseAt: this.now,
          awaiting: true,
          completed: false,
          failed: false,
          lastError: null,
        };
        this.sync = session;
      }
      if (session.pages >= this.syncMaxPages) {
        this.dropped.invalid += 1;
        this._failSync('too_many_pages');
        return;
      }
      const nextEpoch = this.chain.length;
      session.active = true;
      session.awaiting = true;
      session.requestedEpoch = nextEpoch;
      session.retries = 0;
      session.lastRequestAt = this.now;
      session.lastError = null;
      const req = encodeSyncReq({ sessionId: this.sessionId, epoch: nextEpoch, maxBlocks: session.maxBlocks });
      this._lastSyncReqMeta = { epoch: nextEpoch, maxBlocks: session.maxBlocks };
      this.syncRequests += 1;
      this.send(req, { to: session.peerId });
      return;
    }

    const ebHex = typeof data.endBlock === 'string' ? data.endBlock : null;
    if (ebHex) {
      let eb = null;
      try { eb = hexToBytes(ebHex); } catch { this.dropped.invalid += 1; }
      if (eb) this._onEndBlock(eb, fromId);
    }
    if (awaiting) {
      s.active = false;
      s.awaiting = false;
      s.completed = true;
      s.failed = false;
      s.lastError = null;
      s.lastResponseAt = this.now;
    }
    this._afterSyncSettled();
    this._maybeContinueFrozenRecovery();
  }
}
