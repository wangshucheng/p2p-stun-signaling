import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAIN_ENVELOPE_KEY,
  MeshChainTransport,
  isChainEnvelope,
  splitChainMessage,
} from '../src/chain/transport.js';
import { PartyMesh } from '../public/js/net/mesh.js';
import { makeSim } from './chain-helpers.mjs';

class FakeMesh {
  constructor(peerId, hostPeerId = null) {
    this.peerId = peerId;
    this.hostPeerId = hostPeerId;
    this.listeners = new Set();
    this.sent = [];
    this.broadcasts = [];
    this.openLinks = new Set();
  }
  subscribe(listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  _emit(type, payload) {
    for (const listener of [...this.listeners]) listener(type, payload);
  }
  async sendTo(peerId, data, options = null) {
    this.sent.push({ kind: 'to', to: peerId, data, options });
    return this.openLinks.has(peerId);
  }
  sendBroadcast(data) {
    this.sent.push({ kind: 'broadcast', data });
    this.broadcasts.push(data);
  }
  emitMessage(from, data, via = 'dc') {
    this._emit('message', { from, data, via });
  }
}

function rawEnvelope(fields) {
  return { [CHAIN_ENVELOPE_KEY]: fields };
}

function byteRun(value, count) {
  return value.toString(16).padStart(2, '0').repeat(count);
}

test('transport fragments large messages, reassembles out of order, dedupes and ignores non-chain traffic', async () => {
  const mapping = ['peer-a', 'peer-b', 'peer-c', 'peer-d'];
  const meshA = new FakeMesh('peer-a', 'peer-a');
  const meshB = new FakeMesh('peer-b', 'peer-a');
  const received = [];
  const tA = new MeshChainTransport({ mesh: meshA, localId: 0, peerIds: mapping, now: () => 0 });
  const tB = new MeshChainTransport({
    mesh: meshB,
    localId: 1,
    peerIds: mapping,
    now: () => 0,
    onMessage: (bytes, from, meta) => received.push({ bytes, from, meta }),
  });

  const msg = new Uint8Array(5000);
  for (let i = 0; i < msg.length; i += 1) msg[i] = (i * 37) & 255;
  assert.equal(await tA.send(msg, { to: 1 }), true);
  assert.equal(meshA.sent.length, 3);
  for (const item of meshA.sent) {
    assert.equal(item.kind, 'to');
    assert.equal(item.to, 'peer-b');
    assert.ok(isChainEnvelope(item.data));
    assert.ok(JSON.stringify(item.data).length < 8192);
  }
  const statsA = tA.stats();
  assert.equal(statsA.messagesSent, 1);
  assert.equal(statsA.chunksSent, 3);
  assert.equal(statsA.dcChunks, 0);
  assert.equal(statsA.relayChunks, 3);

  meshB.emitMessage('peer-a', meshA.sent[2].data, 'relay');
  assert.equal(received.length, 0);
  assert.equal(tB.stats().inFlight, 1);
  meshB.emitMessage('peer-a', meshA.sent[0].data, 'relay');
  meshB.emitMessage('peer-a', meshA.sent[2].data, 'relay');
  assert.equal(tB.stats().duplicates, 1);
  assert.equal(received.length, 0);
  meshB.emitMessage('peer-a', meshA.sent[1].data, 'relay');

  assert.equal(received.length, 1);
  assert.deepEqual(received[0].bytes, msg);
  assert.equal(received[0].from, 0);
  assert.equal(received[0].meta.fromPeerId, 'peer-a');
  assert.equal(received[0].meta.via, 'relay');
  assert.equal(received[0].meta.chunks, 3);
  assert.equal(tB.stats().messagesReceived, 1);
  assert.equal(tB.stats().inFlight, 0);

  // Empty byte arrays are a valid chain message (one empty fragment).
  const emptySentBefore = meshA.sent.length;
  assert.equal(await tA.send(new Uint8Array(0), { to: 1 }), true);
  assert.equal(meshA.sent.length, emptySentBefore + 1);
  sumCheckEnvelope(meshA.sent[emptySentBefore].data, 0);
  meshB.emitMessage('peer-a', meshA.sent[emptySentBefore].data, 'relay');
  assert.equal(received.length, 2);
  assert.equal(received[1].bytes.length, 0);
  assert.equal(received[1].meta.chunks, 1);

  // Ordinary game traffic sharing the mesh must not touch chain counters.
  meshB.emitMessage('peer-a', { k: 'chat', text: 'hello' }, 'relay');
  meshB.emitMessage('peer-a', 'plain string', 'relay');
  assert.equal(tB.stats().invalidFragments, 0);
  assert.equal(received.length, 2);
  assert.equal(tB.stats().messagesReceived, 2);
});

function sumCheckEnvelope(data, expectedLength) {
  const env = data[CHAIN_ENVELOPE_KEY];
  assert.equal(env.len, expectedLength);
  assert.equal(env.n, 1);
  assert.equal(env.i, 0);
  assert.equal(env.d, '');
}

test('transport routing: host broadcasts, guests fan out targeted sends, bad targets and limits fail closed', async () => {
  const mapping = ['peer-a', 'peer-b', 'peer-c', 'peer-d'];
  const hostMesh = new FakeMesh('peer-a', 'peer-a');
  const host = new MeshChainTransport({ mesh: hostMesh, localId: 0, peerIds: mapping });
  const hostPayload = new Uint8Array(2500);
  assert.equal(await host.send(hostPayload), true);
  assert.equal(hostMesh.sent.length, 2);
  assert.equal(hostMesh.broadcasts.length, 2);
  assert.ok(hostMesh.sent.every((item) => item.kind === 'broadcast'));
  assert.equal(host.stats().messagesSent, 1);
  assert.equal(host.stats().chunksSent, 2);
  assert.equal(host.stats().broadcastCalls, 2);
  assert.equal(host.stats().dcChunks, 0);
  assert.equal(host.stats().relayChunks, 0);

  const guestMesh = new FakeMesh('peer-b', 'peer-a');
  guestMesh.openLinks.add('peer-a');
  guestMesh.openLinks.add('peer-c');
  const guest = new MeshChainTransport({ mesh: guestMesh, localId: 1, peerIds: mapping });
  const guestPayload = new Uint8Array(100);
  assert.equal(await guest.send(guestPayload), true);
  assert.deepEqual(guestMesh.sent.map((item) => item.to).sort(), ['peer-a', 'peer-c', 'peer-d']);
  assert.ok(guestMesh.sent.every((item) => item.kind === 'to'));
  assert.equal(guestMesh.broadcasts.length, 0);
  let stats = guest.stats();
  assert.equal(stats.messagesSent, 1);
  assert.equal(stats.chunksSent, 3);
  assert.equal(stats.broadcastCalls, 0);
  assert.equal(stats.dcChunks, 2);
  assert.equal(stats.relayChunks, 1);

  const beforeTargeted = guestMesh.sent.length;
  assert.equal(await guest.send(guestPayload, { to: 2 }), true);
  assert.equal(guestMesh.sent.length, beforeTargeted + 1);
  assert.equal(guestMesh.sent[beforeTargeted].to, 'peer-c');
  stats = guest.stats();
  assert.equal(stats.dcChunks, 3);
  assert.equal(stats.relayChunks, 1);

  assert.equal(await guest.send(guestPayload, { to: 9 }), false);
  assert.equal(await guest.send(guestPayload, { to: 1 }), false);
  assert.equal(guest.stats().unknownTargets, 2);
  assert.equal(guestMesh.sent.length, beforeTargeted + 1);
  assert.throws(() => guest.send('not bytes'), TypeError);
  assert.throws(() => guest.send([1, 2, 3], { to: 0 }), TypeError);

  // Constructor validation catches incoherent limits / mappings.
  assert.throws(() => new MeshChainTransport({ mesh: hostMesh, localId: 0, peerIds: mapping, chunkBytes: 4, maxMessageBytes: 9, maxFragments: 2 }), RangeError);
  assert.throws(() => new MeshChainTransport({ mesh: hostMesh, localId: 0, peerIds: ['dup', 'dup'] }), Error);
  assert.throws(() => new MeshChainTransport({ mesh: {}, localId: 0, peerIds: mapping }), TypeError);
  assert.throws(() => new MeshChainTransport({ mesh: hostMesh, peerIds: mapping }), TypeError);

  // Oversized messages are rejected before any fragment is submitted.
  const smallMesh = new FakeMesh('peer-s', 'peer-s');
  const small = new MeshChainTransport({
    mesh: smallMesh, localId: 0, peerIds: ['peer-s', 'peer-t'],
    chunkBytes: 8, maxMessageBytes: 16, maxFragments: 2,
  });
  assert.equal(await small.send(new Uint8Array(17)), false);
  assert.equal(small.stats().droppedMessages, 1);
  assert.equal(smallMesh.sent.length, 0);
  assert.equal(await small.send(new Uint8Array(16)), true);
  assert.equal(smallMesh.sent.length, 2);
  assert.equal(small.stats().messagesSent, 1);
  assert.equal(small.stats().chunksSent, 2);
  await small.flush();
  assert.equal(small.stats().pendingTasks, 0);

  // A failed mesh send is counted and does not poison the per-peer queue.
  const flakyMesh = new FakeMesh('peer-b', 'peer-a');
  const realSendTo = flakyMesh.sendTo.bind(flakyMesh);
  let failNext = true;
  flakyMesh.sendTo = async (peerId, data) => {
    if (failNext) { failNext = false; throw new Error('signal failed'); }
    return realSendTo(peerId, data);
  };
  const flaky = new MeshChainTransport({ mesh: flakyMesh, localId: 1, peerIds: mapping });
  assert.equal(await flaky.send(new Uint8Array(100), { to: 0 }), false);
  assert.equal(flaky.stats().sendErrors, 1);
  assert.equal(flaky.stats().chunksSent, 0);
  assert.equal(await flaky.send(new Uint8Array(100), { to: 0 }), true);
  assert.equal(flaky.stats().chunksSent, 1);
  assert.equal(flakyMesh.sent.length, 1);
});

test('transport rejects malformed and malicious fragments and bounds in-flight memory and TTL', () => {
  const mapping = ['peer-a', 'peer-b'];
  const mesh = new FakeMesh('peer-b', 'peer-a');
  let clock = 0;
  const received = [];
  const t = new MeshChainTransport({
    mesh,
    localId: 1,
    peerIds: mapping,
    chunkBytes: 8,
    maxMessageBytes: 16,
    maxFragments: 2,
    fragmentTtlMs: 100,
    maxInFlight: 2,
    now: () => clock,
    onMessage: (bytes, from, meta) => received.push({ bytes, from, meta }),
  });

  const expectInvalid = (data, from = 'peer-a') => {
    const before = t.stats().invalidFragments;
    assert.equal(t.receive(data, from), 'invalid');
    assert.equal(t.stats().invalidFragments, before + 1);
  };

  assert.equal(t.receive({ k: 'chat' }, 'peer-a'), 'ignored');
  expectInvalid(rawEnvelope({ v: 1, id: 'u', i: 0, n: 1, len: 2, d: '0102' }), 'unknown-peer');
  expectInvalid({ [CHAIN_ENVELOPE_KEY]: null });
  expectInvalid(rawEnvelope({ v: 2, id: 'a', i: 0, n: 1, len: 2, d: '0102' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 0, len: 2, d: '0102' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 3, len: 2, d: '0102' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 2, n: 2, len: 2, d: '0102' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: '0', n: 1, len: 2, d: '0102' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 1, len: 17, d: '0102' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 1, len: 2, d: '012' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 1, len: 2, d: 'zzzz' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 2, len: 16, d: byteRun(1, 9) }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 1, len: 2, d: '' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 2, len: 0, d: '' }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 2, len: 2, d: byteRun(2, 3) }));
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 1, len: 2, d: '0x0102' }));
  assert.equal(t.stats().inFlight, 0);

  // Duplicate identical chunk is harmless; conflicting content poisons and drops the buffer.
  const a0 = rawEnvelope({ v: 1, id: 'a', i: 0, n: 2, len: 16, d: byteRun(0, 8) });
  assert.equal(t.receive(a0, 'peer-a'), 'fragment');
  assert.equal(t.receive(a0, 'peer-a'), 'duplicate');
  assert.equal(t.stats().duplicates, 1);
  const beforeConflict = t.stats(); // snapshot clone via object spread? stats returns copy
  expectInvalid(rawEnvelope({ v: 1, id: 'a', i: 0, n: 2, len: 16, d: byteRun(0xff, 8) }));
  assert.equal(t.stats().droppedMessages, beforeConflict.droppedMessages + 1);
  assert.equal(t.stats().inFlight, 0);

  // Metadata mismatch and total-size overflow drop the in-flight message.
  assert.equal(t.receive(rawEnvelope({ v: 1, id: 'c', i: 0, n: 2, len: 16, d: byteRun(1, 8) }), 'peer-a'), 'fragment');
  expectInvalid(rawEnvelope({ v: 1, id: 'c', i: 1, n: 2, len: 8, d: byteRun(2, 8) }));
  assert.equal(t.stats().inFlight, 0);
  assert.equal(t.receive(rawEnvelope({ v: 1, id: 'd', i: 0, n: 2, len: 8, d: byteRun(3, 8) }), 'peer-a'), 'fragment');
  expectInvalid(rawEnvelope({ v: 1, id: 'd', i: 1, n: 2, len: 8, d: byteRun(4, 8) }));
  assert.equal(t.stats().inFlight, 0);

  // All required fragments present but total bytes shorter than len must not deliver.
  assert.equal(t.receive(rawEnvelope({ v: 1, id: 'e', i: 0, n: 2, len: 9, d: byteRun(5, 4) }), 'peer-a'), 'fragment');
  expectInvalid(rawEnvelope({ v: 1, id: 'e', i: 1, n: 2, len: 9, d: byteRun(6, 4) }));
  assert.equal(received.length, 0);
  assert.equal(t.stats().inFlight, 0);

  // A complete two-fragment message is assembled in index order.
  const b0 = rawEnvelope({ v: 1, id: 'b', i: 0, n: 2, len: 16, d: byteRun(0x11, 8) });
  const b1 = rawEnvelope({ v: 1, id: 'b', i: 1, n: 2, len: 16, d: byteRun(0x22, 8) });
  assert.equal(t.receive(b1, 'peer-a'), 'fragment');
  assert.equal(t.receive(b0, 'peer-a'), 'delivered');
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].bytes, new Uint8Array([...new Array(8).fill(0x11), ...new Array(8).fill(0x22)]));
  assert.equal(received[0].from, 0);
  assert.equal(received[0].meta.chunks, 2);

  // A zero-byte message is valid only as a single empty fragment.
  assert.equal(t.receive(rawEnvelope({ v: 1, id: 'z', i: 0, n: 1, len: 0, d: '' }), 'peer-a'), 'delivered');
  assert.equal(received[1].bytes.length, 0);

  // In-flight cap evicts the oldest incomplete message; newer messages still complete.
  const evicting = new MeshChainTransport({
    mesh, localId: 1, peerIds: mapping, chunkBytes: 8, maxMessageBytes: 16, maxFragments: 2,
    maxInFlight: 2, fragmentTtlMs: 1000, now: () => clock,
  });
  assert.equal(evicting.receive(rawEnvelope({ v: 1, id: 'm1', i: 0, n: 2, len: 8, d: byteRun(1, 4) }), 'peer-a'), 'fragment');
  assert.equal(evicting.receive(rawEnvelope({ v: 1, id: 'm2', i: 0, n: 2, len: 8, d: byteRun(2, 4) }), 'peer-a'), 'fragment');
  assert.equal(evicting.receive(rawEnvelope({ v: 1, id: 'm3', i: 0, n: 2, len: 8, d: byteRun(3, 4) }), 'peer-a'), 'fragment');
  assert.equal(evicting.stats().evictedIncomplete, 1);
  assert.equal(evicting.stats().inFlight, 2);
  assert.equal(evicting.receive(rawEnvelope({ v: 1, id: 'm3', i: 1, n: 2, len: 8, d: byteRun(4, 4) }), 'peer-a'), 'delivered');
  assert.equal(evicting.stats().messagesReceived, 1);

  // Expired partial messages are pruned (lazily on receive/prune) and never mixed into later fragments.
  const ttlMesh = new FakeMesh('peer-b', 'peer-a');
  let ttlClock = 1000;
  const ttl = new MeshChainTransport({
    mesh: ttlMesh, localId: 1, peerIds: mapping, chunkBytes: 8, maxMessageBytes: 16, maxFragments: 2,
    fragmentTtlMs: 100, now: () => ttlClock,
  });
  assert.equal(ttl.receive(rawEnvelope({ v: 1, id: 'x', i: 0, n: 2, len: 8, d: byteRun(9, 4) }), 'peer-a'), 'fragment');
  ttlClock = 1101;
  assert.equal(ttl.prune(), 1);
  assert.equal(ttl.stats().expiredIncomplete, 1);
  assert.equal(ttl.stats().droppedMessages, 1);
  assert.equal(ttl.stats().inFlight, 0);
  assert.equal(ttl.receive(rawEnvelope({ v: 1, id: 'x', i: 1, n: 2, len: 8, d: byteRun(10, 4) }), 'peer-a'), 'fragment');
  assert.equal(ttl.stats().inFlight, 1);
});

test('transport clears incomplete buffers on link close/reset and real PartyMesh fans out events to subscribers', async () => {
  const mapping = ['peer-a', 'peer-b'];
  const meshB = new FakeMesh('peer-b', 'peer-a');
  const events = [];
  const received = [];
  const tB = new MeshChainTransport({
    mesh: meshB,
    localId: 1,
    peerIds: mapping,
    now: () => 0,
    onEvent: (type, payload) => events.push({ type, payload }),
    onMessage: (bytes, from, meta) => received.push({ bytes, from, meta }),
  });
  const makeEnvelopes = (label) => splitChainMessage(new Uint8Array(16), {
    msgId: label,
    chunkBytes: 8,
  });

  const r1 = makeEnvelopes('r1');
  meshB._emit('link', { peerId: 'peer-a', open: true });
  assert.deepEqual(events[events.length - 1], { type: 'peer-up', payload: { peerId: 0, meshPeerId: 'peer-a', via: 'dc' } });
  meshB.emitMessage('peer-a', r1[0], 'relay');
  assert.equal(tB.stats().inFlight, 1);
  meshB._emit('link', { peerId: 'peer-a', open: false });
  assert.equal(tB.stats().inFlight, 0);
  assert.equal(tB.stats().resetIncomplete, 1);
  assert.equal(tB.stats().peerResets, 1);
  assert.equal(events[events.length - 1].type, 'peer-down');
  assert.equal(events[events.length - 1].payload.reason, 'link-closed');
  assert.equal(events[events.length - 1].payload.cleared, 1);
  const eventsAfterClose = events.length;
  meshB._emit('link', { peerId: 'peer-a', open: false });
  assert.equal(events.length, eventsAfterClose);
  assert.equal(tB.stats().peerResets, 1);

  // A fragment delivered after close starts a fresh buffer and cannot complete alone.
  meshB.emitMessage('peer-a', r1[0], 'relay');
  assert.equal(received.length, 0);
  assert.equal(tB.stats().inFlight, 1);

  meshB._emit('link', { peerId: 'peer-a', open: true });
  assert.equal(events[events.length - 1].type, 'peer-up');
  meshB._emit('peer-left', { peerId: 'peer-a' });
  assert.equal(events[events.length - 1].payload.reason, 'peer-left');
  assert.equal(tB.stats().inFlight, 0);
  const resetsAfterPeerLeft = tB.stats().peerResets;

  // A fresh complete message after reconnect is delivered end-to-end.
  const r2 = makeEnvelopes('r2');
  assert.equal(tB.receive(r2[0], 'peer-a', 'dc'), 'fragment');
  assert.equal(tB.receive(r2[1], 'peer-a', 'dc'), 'delivered');
  assert.equal(received.length, 1);
  assert.equal(received[0].from, 0);
  assert.equal(received[0].bytes.length, 16);
  assert.equal(received[0].meta.chunks, 2);

  // Reset clears buffers and emits peer-down even if the DataChannel was already down.
  meshB._emit('link', { peerId: 'peer-a', open: true });
  meshB.emitMessage('peer-a', r1[0], 'relay');
  assert.equal(tB.stats().inFlight, 1);
  meshB._emit('reset', { peerId: 'peer-a' });
  assert.equal(tB.stats().inFlight, 0);
  assert.equal(events[events.length - 1].type, 'peer-down');
  assert.equal(events[events.length - 1].payload.reason, 'reset');
  assert.equal(tB.stats().peerResets, resetsAfterPeerLeft + 1);

  // Reset while already marked down still clears newly received fragments without duplicate events.
  meshB.emitMessage('peer-a', r1[0], 'relay');
  const eventCountBeforeReset = events.length;
  meshB._emit('reset', { peerId: 'peer-a' });
  assert.equal(tB.stats().inFlight, 0);
  assert.equal(events.length, eventCountBeforeReset);

  // Real PartyMesh integration: subscribe() attaches without replacing onEvent.
  const legacyEvents = [];
  const api = {
    signal: async () => ({}),
    ice: async () => ({ iceServers: [] }),
    poll: async () => ({ seq: 0, peers: [], hostPeerId: null, messages: [] }),
  };
  const realMesh = new PartyMesh({
    api,
    peerId: 'peer-b',
    hostPeerId: 'peer-a',
    peers: [{ peerId: 'peer-a' }, { peerId: 'peer-b' }],
    onEvent: (type, payload) => legacyEvents.push({ type, payload }),
  });
  const realReceived = [];
  const realTransportEvents = [];
  const transport = new MeshChainTransport({
    mesh: realMesh,
    localId: 1,
    peerIds: mapping,
    onMessage: (bytes, from, meta) => realReceived.push({ bytes, from, meta }),
    onEvent: (type, payload) => realTransportEvents.push({ type, payload }),
  });
  assert.equal(transport.stats().attached, true);

  const sim = makeSim();
  const genesis = sim.genesisBytes;
  const genesisEnvelopes = splitChainMessage(genesis, { msgId: 'genesis', chunkBytes: 64 });
  assert.ok(genesisEnvelopes.length > 1);
  for (const env of genesisEnvelopes) {
    realMesh._dispatch({ type: 'relay', from: 'peer-a', data: env });
  }
  assert.equal(realReceived.length, 1);
  assert.equal(realReceived[0].from, 0);
  assert.deepEqual(realReceived[0].bytes, genesis);
  assert.equal(realReceived[0].meta.via, 'relay');
  assert.equal(realReceived[0].meta.chunks, genesisEnvelopes.length);
  assert.ok(legacyEvents.some((e) => e.type === 'message'));
  assert.equal(realTransportEvents.length, 0);

  // Non-chain game messages still reach the original listener and are ignored by the chain adapter.
  realMesh._dispatch({ type: 'relay', from: 'peer-a', data: { k: 'chat', text: 'hello' } });
  assert.equal(realReceived.length, 1);
  assert.equal(transport.stats().invalidFragments, 0);

  // A partial chain message followed by reset clears the buffer through the real event path.
  realMesh._dispatch({ type: 'relay', from: 'peer-a', data: genesisEnvelopes[0] });
  assert.equal(transport.stats().inFlight, 1);
  realMesh._dispatch({ type: 'reset', from: 'peer-a' });
  assert.equal(transport.stats().inFlight, 0);
  assert.equal(realTransportEvents[realTransportEvents.length - 1].type, 'peer-down');
  assert.equal(realTransportEvents[realTransportEvents.length - 1].payload.reason, 'reset');

  // Extra subscribers receive events until they unsubscribe; original onEvent keeps working.
  const extra = [];
  const unsubscribe = realMesh.subscribe((type, payload) => extra.push({ type, payload }));
  realMesh._dispatch({ type: 'relay', from: 'peer-a', data: { k: 'chat', text: 'again' } });
  assert.equal(extra.filter((e) => e.type === 'message').length, 1);
  const extraLength = extra.length;
  const legacyMessagesBeforeThird = legacyEvents.filter((e) => e.type === 'message').length;
  unsubscribe();
  realMesh._dispatch({ type: 'relay', from: 'peer-a', data: { k: 'chat', text: 'third' } });
  assert.equal(extra.length, extraLength);
  assert.equal(legacyEvents.filter((e) => e.type === 'message').length, legacyMessagesBeforeThird + 1);

  // detach stops chain delivery without affecting the mesh or other listeners.
  transport.detach();
  assert.equal(transport.stats().attached, false);
  realMesh._dispatch({ type: 'relay', from: 'peer-a', data: genesisEnvelopes[0] });
  assert.equal(transport.stats().inFlight, 0);
  transport.attach();
  assert.equal(transport.stats().attached, true);
});

test('transport reliable mode retries until ACK, suppresses duplicates and cancels on peer-down', async () => {
  const mapping = ['peer-a', 'peer-b', 'peer-c'];
  const meshA = new FakeMesh('peer-a', 'peer-a');
  const meshB = new FakeMesh('peer-b', 'peer-a');
  let clock = 0;
  const receivedB = [];
  const tA = new MeshChainTransport({
    mesh: meshA,
    localId: 0,
    peerIds: mapping,
    chunkBytes: 8,
    maxMessageBytes: 32,
    maxFragments: 4,
    reliable: true,
    ackTimeoutMs: 50,
    ackMaxRetries: 2,
    maxDeliveredIds: 2,
    deliveredIdTtlMs: 1000,
    reliableMaxPending: 4,
    now: () => clock,
  });
  const tB = new MeshChainTransport({
    mesh: meshB,
    localId: 1,
    peerIds: mapping,
    chunkBytes: 8,
    maxMessageBytes: 32,
    maxFragments: 4,
    now: () => clock,
    onMessage: (bytes, from, meta) => receivedB.push({ bytes, from, meta }),
  });

  // Constructor validation and per-call override type check.
  assert.throws(() => new MeshChainTransport({ mesh: meshA, localId: 0, peerIds: mapping, reliable: 'yes' }), /reliable/);
  assert.throws(() => new MeshChainTransport({ mesh: meshA, localId: 0, peerIds: mapping, ackTimeoutMs: 0 }), /ackTimeoutMs/);
  assert.throws(() => new MeshChainTransport({ mesh: meshA, localId: 0, peerIds: mapping, ackMaxRetries: 33 }), /ackMaxRetries/);
  assert.throws(() => new MeshChainTransport({ mesh: meshA, localId: 0, peerIds: mapping, maxDeliveredIds: 0 }), /maxDeliveredIds/);
  assert.throws(() => new MeshChainTransport({ mesh: meshA, localId: 0, peerIds: mapping, reliableMaxPending: 0 }), /reliableMaxPending/);
  assert.throws(() => new MeshChainTransport({ mesh: meshA, localId: 0, peerIds: mapping, deliveredIdTtlMs: -1 }), /deliveredIdTtlMs/);
  assert.throws(() => tA.send(new Uint8Array([1]), { to: 1, reliable: 'yes' }), /reliable must be a boolean/);

  const deliverToB = (envs) => {
    let status = '';
    for (const env of envs) status = tB.receive(env, 'peer-a', 'dc');
    return status;
  };

  // Initial reliable delivery: fragments carry a:1, receiver ACKs once, sender drains.
  const payload = new Uint8Array(16);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i + 1;
  let start = meshA.sent.length;
  assert.equal(await tA.send(payload, { to: 1 }), true);
  await tA.flush();
  const first = meshA.sent.slice(start);
  assert.equal(first.length, 2);
  assert.ok(first.every((item) => item.data[CHAIN_ENVELOPE_KEY].a === 1));
  assert.equal(first[0].data[CHAIN_ENVELOPE_KEY].id, first[1].data[CHAIN_ENVELOPE_KEY].id);
  assert.equal(tA.stats().reliableRequests, 1);
  assert.equal(tA.stats().pendingReliable, 1);

  assert.equal(deliverToB(first.map((item) => item.data)), 'delivered');
  assert.equal(receivedB.length, 1);
  assert.deepEqual(receivedB[0].bytes, payload);
  const ack1 = meshB.sent[meshB.sent.length - 1].data;
  assert.deepEqual(ack1, {
    [CHAIN_ENVELOPE_KEY]: { v: 1, t: 'ack', id: first[0].data[CHAIN_ENVELOPE_KEY].id },
  });
  assert.equal(tA.receive(ack1, 'peer-b', 'dc'), 'ack');
  assert.equal(tA.stats().acksReceived, 1);
  assert.equal(tA.stats().reliableAcked, 1);
  assert.equal(tA.stats().pendingReliable, 0);
  assert.equal(tB.stats().acksSent, 1);
  assert.equal(tB.stats().messagesReceived, 1);

  // Drop the next ACK, retransmit after ackTimeoutMs, suppress duplicate delivery on the receiver.
  start = meshA.sent.length;
  assert.equal(await tA.send(payload, { to: 1 }), true);
  await tA.flush();
  const second = meshA.sent.slice(start);
  assert.equal(second.length, 2);
  assert.equal(deliverToB(second.map((item) => item.data)), 'delivered');
  assert.equal(receivedB.length, 2);
  const acksBefore = meshB.sent.length;
  assert.equal(acksBefore, 2);
  clock = 50;
  tA.prune();
  await tA.flush();
  assert.equal(tA.stats().retransmitMessages, 1);
  assert.equal(tA.stats().retransmitFragments, 2);
  assert.equal(tA.stats().pendingReliable, 1);
  const retried = meshA.sent.slice(start + second.length);
  assert.equal(retried.length, 2);
  assert.equal(deliverToB(retried.map((item) => item.data)), 'duplicate');
  assert.equal(receivedB.length, 2, 'duplicate retransmission must not reach onMessage twice');
  assert.equal(tB.stats().duplicateDelivered, 1);
  assert.equal(meshB.sent.length, 3);
  const ack2 = meshB.sent[2].data;
  assert.equal(tA.receive(ack2, 'peer-b', 'dc'), 'ack');
  assert.equal(tA.stats().reliableAcked, 2);
  assert.equal(tA.stats().pendingReliable, 0);

  // Bounded retries: initial + ackMaxRetries retransmissions, then timeout stats.
  start = meshA.sent.length;
  assert.equal(await tA.send(new Uint8Array([7, 7]), { to: 2 }), true);
  await tA.flush();
  assert.equal(meshA.sent.slice(start).length, 1);
  assert.equal(tA.stats().pendingReliable, 1);
  clock = 100;
  tA.prune();
  await tA.flush();
  assert.equal(tA.stats().retransmitMessages, 2);
  assert.equal(tA.stats().retransmitFragments, 3);
  clock = 150;
  tA.prune();
  await tA.flush();
  assert.equal(tA.stats().retransmitMessages, 3);
  assert.equal(tA.stats().retransmitFragments, 4);
  assert.equal(tA.stats().pendingReliable, 1);
  clock = 200;
  tA.prune();
  assert.equal(tA.stats().reliableTimedOut, 1);
  assert.equal(tA.stats().pendingReliable, 0);
  clock = 500;
  tA.prune();
  assert.equal(tA.stats().retransmitMessages, 3);

  // Unknown/malformed ACKs never corrupt pending state.
  assert.equal(tA.receive({ [CHAIN_ENVELOPE_KEY]: { v: 1, t: 'ack', id: 'nope' } }, 'peer-b'), 'ack');
  assert.equal(tA.stats().unknownAcks, 1);
  const invalidBefore = tA.stats().invalidFragments;
  assert.equal(tA.receive({ [CHAIN_ENVELOPE_KEY]: { v: 1, t: 'ack' } }, 'peer-b'), 'invalid');
  assert.equal(tA.receive({ [CHAIN_ENVELOPE_KEY]: { v: 1, t: 'ack', id: 'x', extra: 1 } }, 'peer-b'), 'invalid');
  assert.equal(tA.stats().invalidFragments, invalidBefore + 2);

  // Reliable broadcast tracks each target independently; ack one target and peer-down cancels the rest.
  start = meshA.sent.length;
  assert.equal(await tA.send(new Uint8Array([1, 2, 3])), true);
  await tA.flush();
  const broadcast = meshA.sent.slice(start);
  assert.equal(broadcast.length, 1);
  assert.equal(broadcast[0].kind, 'broadcast');
  assert.equal(broadcast[0].data[CHAIN_ENVELOPE_KEY].a, 1);
  assert.equal(tA.stats().pendingReliable, 2);
  const broadcastId = broadcast[0].data[CHAIN_ENVELOPE_KEY].id;
  assert.equal(tA.receive({ [CHAIN_ENVELOPE_KEY]: { v: 1, t: 'ack', id: broadcastId } }, 'peer-b'), 'ack');
  assert.equal(tA.stats().pendingReliable, 1);
  meshA._emit('link', { peerId: 'peer-c', open: false });
  assert.equal(tA.stats().pendingReliable, 0);
  assert.equal(tA.stats().reliableCancelled, 1);

  // Per-call reliable override and pending cap.
  const overrideMesh = new FakeMesh('peer-a', 'peer-a');
  const override = new MeshChainTransport({
    mesh: overrideMesh, localId: 0, peerIds: mapping, chunkBytes: 8, maxMessageBytes: 32, maxFragments: 4, now: () => 0,
  });
  assert.equal(await override.send(new Uint8Array([9]), { to: 1, reliable: true }), true);
  await override.flush();
  assert.equal(override.stats().pendingReliable, 1);
  assert.equal(overrideMesh.sent[0].data[CHAIN_ENVELOPE_KEY].a, 1);
  override.detach();
  assert.equal(override.stats().pendingReliable, 0);
  assert.equal(override.stats().reliableCancelled, 1);

  const limitedMesh = new FakeMesh('peer-a', 'peer-a');
  const limited = new MeshChainTransport({
    mesh: limitedMesh, localId: 0, peerIds: mapping, reliable: true, reliableMaxPending: 1, now: () => 0,
  });
  assert.equal(await limited.send(new Uint8Array([1])), false);
  assert.equal(limited.stats().reliableRejected, 1);
  assert.equal(limited.stats().pendingReliable, 0);
});

test('transport reliable retries fall back to relay routing by default and can opt out', async () => {
  const mapping = ['peer-a', 'peer-b'];
  assert.throws(
    () => new MeshChainTransport({ mesh: new FakeMesh('peer-a', 'peer-a'), localId: 0, peerIds: mapping, relayFallbackOnRetry: 'yes' }),
    /relayFallbackOnRetry/,
  );

  // Default: first transmission is a normal mesh send; retries force relay to bypass a half-open DataChannel.
  const meshA = new FakeMesh('peer-a', 'peer-a');
  const meshB = new FakeMesh('peer-b', 'peer-a');
  const receivedB = [];
  let clock = 0;
  const tA = new MeshChainTransport({
    mesh: meshA,
    localId: 0,
    peerIds: mapping,
    chunkBytes: 8,
    maxMessageBytes: 32,
    maxFragments: 4,
    reliable: true,
    ackTimeoutMs: 50,
    ackMaxRetries: 2,
    now: () => clock,
  });
  const tB = new MeshChainTransport({
    mesh: meshB,
    localId: 1,
    peerIds: mapping,
    chunkBytes: 8,
    maxMessageBytes: 32,
    maxFragments: 4,
    now: () => clock,
    onMessage: (bytes) => receivedB.push(bytes),
  });
  assert.equal(tA.stats().relayFallbackOnRetry, true);
  assert.equal(tA.stats().reliableRelayFallbacks, 0);

  assert.equal(await tA.send(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), { to: 1 }), true);
  await tA.flush();
  const initial = meshA.sent.slice();
  assert.equal(initial.length, 2);
  assert.ok(initial.every((item) => item.options === null));

  clock = 50;
  tA.prune();
  await tA.flush();
  const retried = meshA.sent.slice(initial.length);
  assert.equal(retried.length, 2);
  assert.ok(retried.every((item) => item.to === 'peer-b'));
  assert.ok(retried.every((item) => item.options && item.options.forceRelay === true));
  assert.equal(tA.stats().reliableRelayFallbacks, 1);
  assert.equal(tA.stats().retransmitMessages, 1);

  // The relayed retry is delivered once and its ACK clears the pending entry.
  assert.equal(tB.receive(retried[0].data, 'peer-a', 'relay'), 'fragment');
  assert.equal(tB.receive(retried[1].data, 'peer-a', 'relay'), 'delivered');
  assert.equal(receivedB.length, 1);
  assert.deepEqual(receivedB[0], new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]));
  const ack = meshB.sent[meshB.sent.length - 1].data;
  assert.equal(tA.receive(ack, 'peer-b', 'relay'), 'ack');
  assert.equal(tA.stats().pendingReliable, 0);

  // Opt out preserves the old behaviour: retries stay on the ordinary send path.
  const optOutMesh = new FakeMesh('peer-a', 'peer-a');
  const optOut = new MeshChainTransport({
    mesh: optOutMesh,
    localId: 0,
    peerIds: mapping,
    reliable: true,
    ackTimeoutMs: 50,
    ackMaxRetries: 1,
    relayFallbackOnRetry: false,
    now: () => clock,
  });
  assert.equal(optOut.stats().relayFallbackOnRetry, false);
  assert.equal(await optOut.send(new Uint8Array([5]), { to: 1 }), true);
  await optOut.flush();
  const beforeRetry = optOutMesh.sent.length;
  clock = 100;
  optOut.prune();
  await optOut.flush();
  const retryItems = optOutMesh.sent.slice(beforeRetry);
  assert.equal(retryItems.length, 1);
  assert.equal(retryItems[0].options, null);
  assert.equal(optOut.stats().reliableRelayFallbacks, 0);
  assert.equal(optOut.stats().retransmitMessages, 1);
});