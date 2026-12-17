import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, utf8 } from '../src/chain/bytes.js';
import { verifyBytes } from '../src/chain/keys.js';
import {
  MSG, PROTOCOL_VERSION, SYNC_SUBTYPE, MAX_SYNC_PAGE_BLOCKS, MAX_SYNC_PAYLOAD_BYTES,
  decodeSync, encodeSyncReq, encodeSyncResp, verifyEndBlock,
} from '../src/chain/protocol.js';
import {
  PHASE, QUORUM,
  DEFAULT_SYNC_PAGE_SIZE, DEFAULT_SYNC_MAX_RETRIES, DEFAULT_SYNC_RETRY_MS, DEFAULT_SYNC_MAX_PAGES,
} from '../src/chain/consensus.js';
import { planEpochPayloads } from '../src/chain/simulation.js';
import { makeSim, submitEpochZeroLatency } from './chain-helpers.mjs';

const SID = new Uint8Array(16).map((_, i) => i + 1);

function rawSync(sessionId, subtype, epoch, data, { version = PROTOCOL_VERSION } = {}) {
  const payload = utf8(typeof data === 'string' ? data : JSON.stringify(data));
  const out = new Uint8Array(27 + payload.length);
  out[0] = version;
  out[1] = MSG.SYNC;
  out[2] = subtype;
  out.set(sessionId, 3);
  const dv = new DataView(out.buffer);
  dv.setUint32(19, epoch, true);
  dv.setUint32(23, payload.length, true);
  out.set(payload, 27);
  return out;
}

function blockRecord(node, index) {
  const b = node.chain[index];
  return {
    epoch: b.epoch,
    view: b.view,
    header: bytesToHex(b.headerBytes),
    payloads: b.payloads.map((p) => bytesToHex(p)),
    commits: b.commits.map((c) => bytesToHex(c)),
  };
}

function finishGameOfflinePeer(options = {}) {
  const sim = makeSim({
    params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 },
    ...options,
  });
  const lagId = 3;
  sim.net.setOffline(lagId, true);
  sim.start(0);
  const online = sim.nodes.filter((n) => n.id !== lagId);
  let shadow = sim.initialState;
  let steps = 0;
  while (!online[0].finished && steps < 600) {
    if (online.some((n) => n.epoch !== online[0].epoch || n.phase !== PHASE.CommitWindow)) {
      sim.advanceTo(sim.net.now + 1);
      steps += 1;
      continue;
    }
    const epoch = online[0].epoch;
    const plan = planEpochPayloads(shadow, sim.params.k, sim.leafOpenings);
    submitEpochZeroLatency(sim, plan.payloads, { epoch });
    shadow = plan.nextState;
    steps += 1;
  }
  let settle = 0;
  while (!online.every((n) => n.finished) && settle < 100) {
    sim.advanceTo(sim.net.now + 20);
    settle += 1;
  }
  assert.ok(online.every((n) => n.finished));
  return { sim, lag: sim.nodes[lagId], online, source: online[0] };
}

function buildConfirmedEpochWithLaggingMiner(options = {}) {
  const sim = makeSim({
    params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 },
    ...options,
  });
  sim.start(0);
  sim.net.setOffline(0, true);
  const plan0 = planEpochPayloads(sim.initialState, 2, sim.leafOpenings);
  submitEpochZeroLatency(sim, plan0.payloads);
  sim.advanceTo(sim.net.now + sim.params.proposeTimeoutMs + 1);
  assert.ok(sim.nodes[1].chain.length >= 1);
  return { sim, plan0 };
}

test('sync protocol paging metadata encodes/decodes and rejects invalid limits', () => {
  const legacyReq = encodeSyncReq({ sessionId: SID, epoch: 3 });
  assert.deepEqual(decodeSync(legacyReq).data, { fromEpoch: 3 });
  const reqDec = decodeSync(encodeSyncReq({ sessionId: SID, epoch: 5, maxBlocks: 4 }));
  assert.equal(reqDec.epoch, 5);
  assert.equal(reqDec.subtype, SYNC_SUBTYPE.REQ);
  assert.deepEqual(reqDec.data, { fromEpoch: 5, maxBlocks: 4 });
  assert.throws(() => encodeSyncReq({ sessionId: SID, epoch: -1 }), /invalid sync epoch/);
  assert.throws(() => encodeSyncReq({ sessionId: SID, epoch: 1.5 }), /invalid sync epoch/);
  assert.throws(() => encodeSyncReq({ sessionId: SID, epoch: 1, maxBlocks: 0 }), /maxBlocks/);
  assert.throws(() => encodeSyncReq({ sessionId: SID, epoch: 1, maxBlocks: 1.5 }), /maxBlocks/);
  assert.throws(() => encodeSyncReq({ sessionId: SID, epoch: 1, maxBlocks: MAX_SYNC_PAGE_BLOCKS + 1 }), /maxBlocks/);

  const legacyResp = encodeSyncResp({ sessionId: SID, epoch: 3, blocks: [{ epoch: 3 }] });
  const legacyDec = decodeSync(legacyResp);
  assert.deepEqual(legacyDec.data, { blocks: [{ epoch: 3 }] });
  assert.equal('more' in legacyDec.data, false);
  assert.equal('nextEpoch' in legacyDec.data, false);

  const pagedDec = decodeSync(encodeSyncResp({
    sessionId: SID, epoch: 3, blocks: [{ epoch: 3 }], more: true, nextEpoch: 4,
  }));
  assert.deepEqual(pagedDec.data, { blocks: [{ epoch: 3 }], more: true, nextEpoch: 4 });
  assert.throws(() => encodeSyncResp({ sessionId: SID, epoch: 0, blocks: [], more: true }), /nextEpoch required/);
  assert.throws(() => encodeSyncResp({
    sessionId: SID, epoch: 0, blocks: [{ epoch: 0 }], more: true, nextEpoch: 1, endBlock: '00',
  }), /endBlock not allowed/);
  assert.throws(() => encodeSyncResp({ sessionId: SID, epoch: 0, blocks: [], more: 'yes' }), /more must be a boolean/);
  assert.throws(() => encodeSyncResp({
    sessionId: SID, epoch: 0, blocks: Array.from({ length: MAX_SYNC_PAGE_BLOCKS + 1 }, () => ({})),
  }), /exceeds/);

  const huge = new Uint8Array(27);
  huge.set([PROTOCOL_VERSION, MSG.SYNC, SYNC_SUBTYPE.RESP], 0);
  huge.set(SID, 3);
  const dv = new DataView(huge.buffer);
  dv.setUint32(19, 0, true);
  dv.setUint32(23, MAX_SYNC_PAYLOAD_BYTES + 1, true);
  assert.throws(() => decodeSync(huge), /sync payload too large/);
});

test('sync node options validate and default cleanly', () => {
  const sim = makeSim();
  for (const node of sim.nodes) {
    assert.equal(node.syncPageSize, DEFAULT_SYNC_PAGE_SIZE);
    assert.equal(node.syncMaxRetries, DEFAULT_SYNC_MAX_RETRIES);
    assert.equal(node.syncRetryMs, DEFAULT_SYNC_RETRY_MS);
    assert.equal(node.syncMaxPages, DEFAULT_SYNC_MAX_PAGES);
    const st = node.syncState();
    assert.equal(st.active, false);
    assert.equal(st.awaiting, false);
    assert.equal(st.syncRequests, 0);
    assert.equal(st.syncResponses, 0);
    assert.equal(st.syncRetries, 0);
    assert.equal(st.syncFailures, 0);
  }
  assert.throws(() => makeSim({ syncPageSize: 0 }), /syncPageSize/);
  assert.throws(() => makeSim({ syncPageSize: MAX_SYNC_PAGE_BLOCKS + 1 }), /syncPageSize/);
  assert.throws(() => makeSim({ syncPageSize: 1.5 }), /syncPageSize/);
  assert.throws(() => makeSim({ syncMaxRetries: -1 }), /syncMaxRetries/);
  assert.throws(() => makeSim({ syncRetryMs: 0 }), /syncRetryMs/);
  assert.throws(() => makeSim({ syncMaxPages: 0 }), /syncMaxPages/);

  sim.start(0);
  const node = sim.nodes[0];
  assert.equal(node.requestSync(null), null);
  assert.equal(node.requestSync(0), null);
  assert.throws(() => node.requestSync(1, { maxBlocks: 0 }), /maxBlocks/);
  assert.throws(() => node.requestSync(1, { maxBlocks: MAX_SYNC_PAGE_BLOCKS + 1 }), /maxBlocks/);
  assert.throws(() => node.requestSync(1, { fromEpoch: 1 }), /fromEpoch/);
  assert.throws(() => node.requestSync(1, { fromEpoch: -1 }), /fromEpoch/);
});

test('paged sync from a Done miner clamps page size and auto-continues to finality', () => {
  const { sim, lag, source } = finishGameOfflinePeer({ syncPageSize: 4 });
  const total = source.chain.length;
  assert.ok(total > 4, `expected a multi-page chain, got ${total}`);
  assert.equal(lag.chain.length, 0);
  assert.equal(lag.finished, false);

  sim.net.setOffline(3, false);
  // A hostile/large maxBlocks request is clamped to the responder's configured page size.
  const probeReq = encodeSyncReq({ sessionId: lag.sessionId, epoch: 0, maxBlocks: MAX_SYNC_PAGE_BLOCKS });
  const beforeProbe = sim.net.queueSize();
  source.handleMessage(probeReq, 3);
  assert.equal(sim.net.queueSize(), beforeProbe + 1);
  const probeMsg = sim.net.queue.find((m) => m.to === 3 && m.bytes[1] === MSG.SYNC);
  assert.ok(probeMsg);
  const probe = decodeSync(probeMsg.bytes);
  assert.equal(probe.epoch, 0);
  assert.equal(probe.data.blocks.length, 4);
  assert.equal(probe.data.more, true);
  assert.equal(probe.data.nextEpoch, 4);
  assert.equal('endBlock' in probe.data, false);
  sim.net.queue.splice(sim.net.queue.indexOf(probeMsg), 1);

  const beforeRequests = lag.syncRequests;
  const beforeResponses = lag.syncResponses;
  const req = lag.requestSync(0, { maxBlocks: 4 });
  assert.ok(req instanceof Uint8Array);
  assert.equal(lag.syncState().active, true);
  assert.equal(lag.syncState().awaiting, true);
  assert.equal(lag.syncState().requestedEpoch, 0);

  sim.net.deliverDue(sim.net.now);
  const expectedPages = Math.ceil(total / 4);
  assert.equal(lag.finished, true);
  assert.equal(lag.phase, PHASE.Done);
  assert.equal(lag.chain.length, total);
  assert.equal(bytesToHex(lag.tipHash), bytesToHex(source.tipHash));
  assert.equal(bytesToHex(lag.tipStateRoot), bytesToHex(source.tipStateRoot));
  assert.equal(lag.endBlockFinalDecoded.lastEpoch, source.endBlockFinalDecoded.lastEpoch);
  assert.equal(bytesToHex(lag.endBlockFinalDecoded.lastBlockHash), bytesToHex(source.endBlockFinalDecoded.lastBlockHash));
  assert.equal(bytesToHex(lag.endBlockFinalDecoded.rewardsRoot), bytesToHex(source.endBlockFinalDecoded.rewardsRoot));
  assert.equal(lag.endBlockFinalDecoded.result, source.endBlockFinalDecoded.result);
  const st = lag.syncState();
  assert.equal(st.active, false);
  assert.equal(st.awaiting, false);
  assert.equal(st.completed, true);
  assert.equal(st.failed, false);
  assert.equal(st.lastError, null);
  assert.equal(st.pages, expectedPages);
  assert.equal(st.peerId, 0);
  assert.equal(lag.syncRequests - beforeRequests, expectedPages);
  assert.equal(lag.syncResponses - beforeResponses, expectedPages);
  assert.equal(lag.syncRetries, 0);
  assert.equal(lag.syncFailures, 0);
  const stats = lag.stats();
  assert.equal(stats.syncActive, false);
  assert.equal(stats.syncAwaiting, false);
  assert.equal(stats.syncRequests, expectedPages);
  assert.equal(stats.syncResponses, expectedPages);
  assert.equal(stats.syncPages, expectedPages);
  assert.equal(stats.syncFailures, 0);
  const pubKeys = Object.fromEntries(sim.miners.map((m) => [m.id, m.publicKey]));
  assert.equal(verifyEndBlock(lag.endBlockFinalDecoded, pubKeys, verifyBytes, QUORUM).ok, true);
  assert.equal(sim.net.queueSize(), 0);
});

test('sync retry heals a dropped request and a dropped response then finishes remaining pages', () => {
  let droppedReq = 0;
  let droppedResp = 0;
  const dropFn = (from, to, buf) => {
    if (from === 3 && to === 0 && buf.length >= 3 && buf[1] === MSG.SYNC && buf[2] === SYNC_SUBTYPE.REQ && droppedReq === 0) {
      droppedReq += 1;
      return true;
    }
    if (from === 0 && to === 3 && buf.length >= 3 && buf[1] === MSG.SYNC && buf[2] === SYNC_SUBTYPE.RESP && droppedResp === 0) {
      droppedResp += 1;
      return true;
    }
    return false;
  };
  const { sim, lag, source } = finishGameOfflinePeer({
    syncPageSize: 4, syncRetryMs: 30, syncMaxRetries: 3, dropFn,
  });
  const total = source.chain.length;
  const expectedPages = Math.ceil(total / 4);
  sim.net.setOffline(3, false);
  lag.now = sim.net.now;

  const req = lag.requestSync(0, { maxBlocks: 4 });
  assert.ok(req instanceof Uint8Array);
  sim.net.deliverDue(sim.net.now);
  assert.equal(droppedReq, 1);
  assert.equal(droppedResp, 0);
  assert.equal(lag.chain.length, 0);
  assert.equal(lag.syncRequests, 1);
  assert.equal(lag.syncRetries, 0);
  assert.equal(lag.syncState().awaiting, true);

  lag.tick(lag.now + 31);
  sim.net.deliverDue(lag.now);
  assert.equal(droppedResp, 1);
  assert.equal(lag.chain.length, 0);
  assert.equal(lag.syncRetries, 1);
  assert.equal(lag.syncRequests, 2);
  assert.equal(lag.syncState().awaiting, true);
  assert.equal(lag.syncState().retries, 1);

  lag.tick(lag.now + 31);
  sim.net.deliverDue(lag.now);
  assert.equal(lag.finished, true);
  assert.equal(lag.phase, PHASE.Done);
  assert.equal(lag.chain.length, total);
  assert.equal(bytesToHex(lag.tipHash), bytesToHex(source.tipHash));
  const st = lag.syncState();
  assert.equal(st.completed, true);
  assert.equal(st.failed, false);
  assert.equal(st.pages, expectedPages);
  assert.equal(lag.syncResponses, expectedPages);
  assert.equal(lag.syncRetries, 2);
  assert.equal(lag.syncRequests, 2 + expectedPages);
  assert.equal(lag.syncFailures, 0);
});

test('sync retries are bounded, record failure, and allow a later restart', () => {
  let dropAll = true;
  const dropFn = (from, to, buf) => dropAll && from === 0 && to === 1
    && buf.length >= 3 && buf[1] === MSG.SYNC && buf[2] === SYNC_SUBTYPE.REQ;
  const { sim } = buildConfirmedEpochWithLaggingMiner({
    syncRetryMs: 20, syncMaxRetries: 2, dropFn,
  });
  sim.net.setOffline(0, false);
  const lag = sim.nodes[0];
  lag.now = sim.net.now;
  const req = lag.requestSync(1, { maxBlocks: 1 });
  assert.ok(req instanceof Uint8Array);
  sim.net.deliverDue(sim.net.now);
  assert.equal(sim.net.queueSize(), 0);
  assert.equal(lag.syncRequests, 1);
  assert.equal(lag.syncState().retries, 0);

  for (let i = 1; i <= 2; i += 1) {
    lag.tick(lag.now + 21);
    sim.net.deliverDue(lag.now);
    assert.equal(lag.syncRetries, i);
    assert.equal(lag.syncRequests, 1 + i);
    assert.equal(lag.syncState().awaiting, true);
    assert.equal(lag.syncFailures, 0);
  }
  lag.tick(lag.now + 21);
  assert.equal(lag.syncFailures, 1);
  assert.equal(lag.syncRequests, 3);
  assert.equal(lag.syncRetries, 2);
  const st = lag.syncState();
  assert.equal(st.active, false);
  assert.equal(st.awaiting, false);
  assert.equal(st.failed, true);
  assert.equal(st.completed, false);
  assert.equal(st.lastError, 'retry_exhausted');
  assert.equal(lag.chain.length, 0);
  assert.equal(lag.stats().syncFailures, 1);
  assert.equal(lag.stats().syncActive, false);

  dropAll = false;
  const again = lag.requestSync(1, { maxBlocks: 1 });
  assert.ok(again instanceof Uint8Array);
  sim.net.deliverDue(lag.now);
  assert.equal(lag.chain.length, 1);
  assert.equal(lag.syncRequests, 4);
  assert.equal(lag.syncResponses, 1);
  assert.equal(lag.syncFailures, 1);
  const recovered = lag.syncState();
  assert.equal(recovered.completed, true);
  assert.equal(recovered.failed, false);
  assert.equal(recovered.lastError, null);
});

test('malformed paged responses fail closed before applying blocks; legacy full response still works', () => {
  const dropFn = (from, to, buf) => from === 0 && buf.length >= 3
    && buf[1] === MSG.SYNC && buf[2] === SYNC_SUBTYPE.REQ;
  const { sim } = buildConfirmedEpochWithLaggingMiner({ dropFn });
  sim.net.setOffline(0, false);
  const lag = sim.nodes[0];
  const source = sim.nodes[1];
  const rec = blockRecord(source, 0);
  lag.now = sim.net.now;

  const send = (msg) => lag.handleMessage(msg, 1);
  const invalidBase = lag.dropped.invalid;

  lag.requestSync(1, { maxBlocks: 1 });
  send(rawSync(lag.sessionId, SYNC_SUBTYPE.RESP, 0, { blocks: [rec], more: true, nextEpoch: 2 }));
  assert.equal(lag.chain.length, 0);
  assert.equal(lag.dropped.invalid, invalidBase + 1);
  assert.equal(lag.syncFailures, 1);
  assert.equal(lag.syncState().lastError, 'next_epoch_mismatch');

  lag.requestSync(1, { maxBlocks: 1 });
  send(rawSync(lag.sessionId, SYNC_SUBTYPE.RESP, 0, {
    blocks: [rec], more: true, nextEpoch: 1, endBlock: bytesToHex(source.endBlockFinal || new Uint8Array([0])),
  }));
  assert.equal(lag.chain.length, 0);
  assert.equal(lag.dropped.invalid, invalidBase + 2);
  assert.equal(lag.syncFailures, 2);
  assert.equal(lag.syncState().lastError, 'endblock_on_partial_page');

  lag.requestSync(1, { maxBlocks: 1 });
  send(rawSync(lag.sessionId, SYNC_SUBTYPE.RESP, 0, {
    blocks: Array.from({ length: MAX_SYNC_PAGE_BLOCKS + 1 }, () => ({ epoch: 0 })),
  }));
  assert.equal(lag.chain.length, 0);
  assert.equal(lag.dropped.invalid, invalidBase + 3);
  assert.equal(lag.syncFailures, 3);
  assert.equal(lag.syncState().lastError, 'page_too_large');

  lag.requestSync(1, { maxBlocks: 1 });
  send(rawSync(lag.sessionId, SYNC_SUBTYPE.RESP, 0, {
    blocks: [{ ...rec, header: '00'.repeat(214) }],
    endBlock: bytesToHex(source.endBlockFinal || new Uint8Array([0])),
  }));
  assert.equal(lag.chain.length, 0);
  assert.equal(lag.finished, false);
  assert.equal(lag.endBlockFinal, null);
  assert.equal(lag.dropped.invalid, invalidBase + 4);
  assert.equal(lag.syncFailures, 4);
  assert.equal(lag.syncState().lastError, 'bad_block_header');

  const legacyBefore = lag.syncResponses;
  const legacy = encodeSyncResp({ sessionId: lag.sessionId, epoch: 0, blocks: [rec] });
  send(legacy);
  assert.equal(lag.chain.length, 1);
  assert.equal(lag.epoch, 1);
  assert.equal(lag.phase, PHASE.CommitWindow);
  assert.equal(lag.syncResponses, legacyBefore + 1);
  assert.equal(lag.syncFailures, 4);
  assert.equal(lag.dropped.invalid, invalidBase + 4);
  assert.equal(bytesToHex(lag.tipStateRoot), bytesToHex(source.tipStateRoot));
});