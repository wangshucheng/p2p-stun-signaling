import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KCP_HEADER_BYTES, KCP_MAGIC, KCP_TYPE_ACK, KCP_TYPE_DATA,
  KcpSession, KcpMesh, kcpConversationId, encodeKcpSegment, decodeKcpSegment,
} from '../src/chain/kcp.js';
import { MeshChainTransport } from '../src/chain/transport.js';
import { bytesEqual } from '../src/chain/bytes.js';

class DatagramRouter {
  constructor({ latencyMs = 2, dropEvery = 0, dupEvery = 0 } = {}) {
    this.now = 0;
    this.latencyMs = latencyMs;
    this.dropEvery = dropEvery;
    this.dupEvery = dupEvery;
    this.queue = [];
    this.packets = 0;
    this.dropped = 0;
    this.duplicated = 0;
    this.endpoints = new Map();
  }

  attach(id, onDatagram) {
    this.endpoints.set(id, onDatagram);
  }

  send(from, to, bytes) {
    this.packets += 1;
    const seq = this.packets;
    if (this.dropEvery > 0 && seq % this.dropEvery === 0) {
      this.dropped += 1;
      return;
    }
    // Alternate extra delay so packets occasionally arrive out of order.
    const lat = this.latencyMs + (seq % 3 === 0 ? 9 : 0);
    const packet = { at: this.now + lat, seq, from, to, bytes: bytes.slice() };
    this.queue.push(packet);
    if (this.dupEvery > 0 && seq % this.dupEvery === 0) {
      this.duplicated += 1;
      this.queue.push({ ...packet, at: packet.at + 1, seq: seq + 1000000 });
    }
  }

  deliverDue(now) {
    this.now = Math.max(this.now, now);
    let guard = 0;
    while (true) {
      const due = this.queue.filter((p) => p.at <= this.now);
      if (!due.length) break;
      due.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const packet = due[0];
      this.queue.splice(this.queue.indexOf(packet), 1);
      const handler = this.endpoints.get(packet.to);
      if (handler) handler(packet.from, packet.bytes, packet.at);
      guard += 1;
      if (guard > 200000) throw new Error('DatagramRouter delivery loop exceeded guard');
    }
  }

  runUntil(predicate, { maxMs = 12000, stepMs = 2, onStep = null } = {}) {
    const deadline = this.now + maxMs;
    while (this.now < deadline) {
      const t = this.now + stepMs;
      this.now = t;
      if (onStep) onStep(t);
      this.deliverDue(t);
      if (predicate()) return true;
    }
    return predicate();
  }
}

function makeBytes(n, seed = 7) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) out[i] = (i * 37 + seed) & 0xff;
  return out;
}

test('KCP segment codec validates header fields and rejects malformed datagrams', () => {
  assert.equal(kcpConversationId('peer-a', 'peer-b'), kcpConversationId('peer-b', 'peer-a'));
  assert.notEqual(kcpConversationId('peer-a', 'peer-b'), 0);

  const payload = makeBytes(33, 3);
  const data = encodeKcpSegment({
    type: KCP_TYPE_DATA, conv: 0x12345678, seq: 9, ack: 0, msgId: 4,
    fragIndex: 1, fragCount: 3, payload,
  });
  assert.equal(data.length, KCP_HEADER_BYTES + payload.length);
  assert.equal(new DataView(data.buffer).getUint32(0, false), KCP_MAGIC);
  const decoded = decodeKcpSegment(data);
  assert.equal(decoded.type, KCP_TYPE_DATA);
  assert.equal(decoded.conv, 0x12345678);
  assert.equal(decoded.seq, 9);
  assert.equal(decoded.msgId, 4);
  assert.equal(decoded.fragIndex, 1);
  assert.equal(decoded.fragCount, 3);
  assert.equal(bytesEqual(decoded.payload, payload), true);

  const ack = encodeKcpSegment({ type: KCP_TYPE_ACK, conv: 7, ack: 42 });
  const decodedAck = decodeKcpSegment(ack);
  assert.equal(decodedAck.type, KCP_TYPE_ACK);
  assert.equal(decodedAck.ack, 42);
  assert.equal(decodedAck.payload.length, 0);

  assert.equal(decodeKcpSegment(new Uint8Array(0)), null);
  assert.equal(decodeKcpSegment(data.subarray(0, data.length - 1)), null);
  const badMagic = data.slice();
  new DataView(badMagic.buffer).setUint32(0, 0xdeadbeef, false);
  assert.equal(decodeKcpSegment(badMagic), null);
  const badConv = data.slice();
  new DataView(badConv.buffer).setUint32(6, 0, false);
  assert.equal(decodeKcpSegment(badConv), null);
  assert.equal(decodeKcpSegment(encodeKcpSegment({
    type: KCP_TYPE_DATA, conv: 1, seq: 1, msgId: 1, fragIndex: 1, fragCount: 1,
  })), null);
  assert.throws(() => encodeKcpSegment({ type: 9, conv: 1 }), /invalid KCP segment type/);
  assert.throws(() => encodeKcpSegment({ type: KCP_TYPE_ACK, conv: 0 }), /conv/);

  assert.throws(() => new KcpSession({ mtu: 20 }), /mtu/);
  assert.throws(() => new KcpSession({ windowSize: 0 }), /windowSize/);
  assert.throws(() => new KcpSession({ rtoMs: 0 }), /rtoMs/);
  assert.throws(() => new KcpSession({ minRtoMs: 100, maxRtoMs: 50 }), /maxRtoMs/);
  assert.throws(() => new KcpSession({ maxRetries: 65 }), /maxRetries/);
  const session = new KcpSession({ mtu: 100, maxMessageBytes: 100, maxFragments: 2 });
  assert.throws(() => session.send(makeBytes(101)), /maxMessageBytes/);
  assert.throws(() => new KcpSession({ maxMessageBytes: 1000, mtu: 64, maxFragments: 2 }), /maxMessageBytes/);
});

test('KcpSession retransmits lost segments, deduplicates reordered copies and delivers messages in order', () => {
  const router = new DatagramRouter({ latencyMs: 2, dropEvery: 4, dupEvery: 5 });
  const options = {
    conv: 99, mtu: 160, windowSize: 4, rtoMs: 45, minRtoMs: 30, maxRtoMs: 400, maxRetries: 24,
  };
  const recvA = [];
  const recvB = [];
  const a = new KcpSession({
    ...options,
    output: (bytes) => router.send('a', 'b', bytes),
    onMessage: (bytes) => recvA.push(bytes.slice()),
  });
  const b = new KcpSession({
    ...options,
    output: (bytes) => router.send('b', 'a', bytes),
    onMessage: (bytes) => recvB.push(bytes.slice()),
  });
  router.attach('a', (from, bytes, at) => a.input(bytes, at));
  router.attach('b', (from, bytes, at) => b.input(bytes, at));

  const aMessages = [makeBytes(1, 1), makeBytes(250, 2), makeBytes(4000, 3), makeBytes(777, 4)];
  const bMessages = [makeBytes(1500, 5), makeBytes(0, 6), makeBytes(2300, 7)];
  for (const msg of aMessages) a.send(msg, 0);
  for (const msg of bMessages) b.send(msg, 0);

  const delivered = router.runUntil(() => recvA.length === bMessages.length && recvB.length === aMessages.length, {
    maxMs: 12000,
    stepMs: 2,
    onStep: (t) => { a.tick(t); b.tick(t); },
  });
  assert.equal(delivered, true, `messages not delivered: A=${recvA.length}, B=${recvB.length}`);
  // Let the final ACKs drain so sender-side in-flight accounting settles to zero.
  router.runUntil(() => false, { maxMs: 2000, stepMs: 2, onStep: (t) => { a.tick(t); b.tick(t); } });
  assert.equal(recvA.length, bMessages.length);
  assert.equal(recvB.length, aMessages.length);
  for (let i = 0; i < bMessages.length; i += 1) assert.equal(bytesEqual(recvA[i], bMessages[i]), true);
  for (let i = 0; i < aMessages.length; i += 1) assert.equal(bytesEqual(recvB[i], aMessages[i]), true);

  const sa = a.stats();
  const sb = b.stats();
  assert.ok(sa.segmentsRetransmitted > 0 || sb.segmentsRetransmitted > 0, 'loss should trigger retransmission');
  assert.ok(sa.acksSent > 0 && sb.acksSent > 0, 'both sides ACK DATA segments');
  assert.ok(sa.acksReceived > 0 && sb.acksReceived > 0, 'both sides receive ACKs');
  assert.ok(sa.duplicateSegments > 0 || sb.duplicateSegments > 0, 'duplicated/reordered copies are detected');
  assert.equal(sa.messagesDelivered, bMessages.length);
  assert.equal(sb.messagesDelivered, aMessages.length);
  assert.equal(sa.callbackErrors, 0);
  assert.equal(sb.callbackErrors, 0);
  assert.equal(sa.inFlight, 0);
  assert.equal(sb.inFlight, 0);
  assert.ok(sa.rtoMs >= sa.minRtoMs && sa.rtoMs <= sa.maxRtoMs);
});

test('KcpSession re-ACKs duplicate DATA without redelivering and gives up after maxRetries', () => {
  let now = 0;
  const payload = makeBytes(20, 11);
  const acks = [];
  const receiverMsgs = [];
  const receiver = new KcpSession({
    conv: 6, mtu: 80, rtoMs: 20, minRtoMs: 20, maxRtoMs: 100, maxRetries: 1,
    output: (d) => acks.push(d),
    onMessage: (bytes) => receiverMsgs.push(bytes),
  });
  const sender = new KcpSession({
    conv: 6, mtu: 80, rtoMs: 20, minRtoMs: 20, maxRtoMs: 100, maxRetries: 1,
    output: () => {},
    onMessage: () => {},
  });
  const dataSeg = encodeKcpSegment({
    type: KCP_TYPE_DATA, conv: 6, seq: 1, msgId: 1, fragIndex: 0, fragCount: 1, payload,
  });
  receiver.input(dataSeg, now);
  receiver.input(dataSeg, now);
  assert.equal(receiverMsgs.length, 1);
  assert.equal(acks.length, 2, 'duplicate DATA is ACKed again');
  assert.equal(decodeKcpSegment(acks[0]).ack, 1);
  assert.equal(receiver.stats().duplicateSegments, 1);
  assert.equal(receiver.stats().messagesDelivered, 1);

  let gaveUp = null;
  const sent = [];
  const dead = new KcpSession({
    conv: 8, mtu: 80, rtoMs: 20, minRtoMs: 20, maxRtoMs: 100, maxRetries: 2,
    output: (d) => sent.push(d),
    onMessage: () => {},
    onGiveUp: (info) => { gaveUp = info; },
  });
  dead.send(payload, 0);
  dead.tick(20);
  assert.equal(dead.stats().segmentsRetransmitted, 1);
  dead.tick(40);
  assert.equal(dead.stats().segmentsRetransmitted, 2);
  dead.tick(60);
  const afterGiveUp = dead.stats();
  assert.equal(afterGiveUp.timeouts, 1);
  assert.equal(afterGiveUp.inFlight, 0);
  assert.equal(gaveUp.seq, 1);
  assert.equal(gaveUp.retransmits, 2);
  const packetsAtGiveUp = sent.length;
  dead.tick(1000);
  assert.equal(sent.length, packetsAtGiveUp, 'no more retransmissions after give-up');
});

test('KcpMesh adapts to MeshChainTransport and carries fragmented chain messages over a lossy datagram link', async () => {
  const router = new DatagramRouter({ latencyMs: 2, dropEvery: 5, dupEvery: 7 });
  const meshes = new Map();
  const create = (id, peers, opts = {}) => {
    const mesh = new KcpMesh({
      localPeerId: id,
      peerIds: peers,
      now: () => router.now,
      sendDatagram: (to, bytes) => router.send(id, to, bytes),
      sessionOptions: { mtu: 180, windowSize: 8, rtoMs: 45, minRtoMs: 30, maxRtoMs: 400, maxRetries: 30 },
      ...opts,
    });
    meshes.set(id, mesh);
    router.attach(id, (from, bytes, at) => mesh.receive(from, bytes, at));
    return mesh;
  };
  const meshA = create('a', ['b']);
  const meshB = create('b', ['a']);

  const received = [];
  const transportA = new MeshChainTransport({
    mesh: meshA, localId: 0, peerIds: { 0: 'a', 1: 'b' }, localPeerId: 'a',
    chunkBytes: 512, maxMessageBytes: 512 * 64, reliable: false, onMessage: () => {}, onEvent: () => {},
  });
  const transportB = new MeshChainTransport({
    mesh: meshB, localId: 1, peerIds: { 0: 'a', 1: 'b' }, localPeerId: 'b',
    chunkBytes: 512, maxMessageBytes: 512 * 64, reliable: false, onMessage: (bytes, from) => received.push({ bytes, from }), onEvent: () => {},
  });
  assert.ok(transportA.stats().attached && transportB.stats().attached);

  const payload = makeBytes(4300, 19);
  const ok = await transportA.send(payload, { to: 1 });
  assert.equal(ok, true);
  const delivered = router.runUntil(() => received.length === 1, {
    maxMs: 15000,
    stepMs: 2,
    onStep: (t) => { meshA.tick(t); meshB.tick(t); },
  });
  assert.equal(delivered, true, 'chain message did not arrive over KcpMesh');
  assert.equal(received.length, 1);
  assert.equal(received[0].from, 0);
  assert.equal(bytesEqual(received[0].bytes, payload), true);
  const ts = transportB.stats();
  assert.ok(ts.chunksReceived >= Math.ceil(payload.length / 512));
  const kcpA = meshA.stats();
  const kcpB = meshB.stats();
  assert.equal(kcpB.messagesReceived, ts.chunksReceived);
  assert.ok(kcpA.segmentsRetransmitted > 0 || kcpB.segmentsRetransmitted > 0, 'KCP retransmits segments lost on the datagram link');
  assert.ok(kcpB.acksSent > 0 && kcpA.acksReceived > 0, 'receiver ACKs DATA segments');
  assert.ok(kcpA.segmentsAcked > 0, 'sender processes ACKs');
  assert.ok(kcpB.duplicateSegments > 0, 'duplicated datagrams are detected');
  assert.ok(kcpA.linksOpen === 1 && kcpB.linksOpen === 1, 'link-open event fires on first valid inbound datagram');

  assert.equal(await meshA.sendTo('missing', { __chainMsg: {} }), false);
  assert.equal(await meshA.sendTo('b', { __chainMsg: { v: 1 } }), true);
  router.runUntil(() => false, { maxMs: 300, stepMs: 2, onStep: (t) => { meshA.tick(t); meshB.tick(t); } });
  assert.equal(meshB.stats().invalidPayloads, 0);

  meshA.close();
  meshB.close();
  transportA.detach();
  transportB.detach();
});

test('KcpMesh counts malformed JSON payloads and refuses sends after close', async () => {
  let deliver = null;
  const mesh = new KcpMesh({
    localPeerId: 'x',
    peerIds: ['y'],
    sendDatagram: (to, bytes) => { deliver = { to, bytes }; },
  });
  assert.equal(await mesh.sendTo('y', { hello: 'world' }), true);
  assert.ok(deliver && deliver.to === 'y');
  // Feed a valid KCP DATA segment carrying invalid JSON to the receiver.
  const raw = new TextEncoder().encode('{not-json');
  const bad = encodeKcpSegment({
    type: KCP_TYPE_DATA, conv: kcpConversationId('x', 'y'), seq: 1, msgId: 1, fragIndex: 0, fragCount: 1, payload: raw,
  });
  assert.equal(mesh.receive('y', bad, 0), true);
  assert.equal(mesh.stats().invalidPayloads, 1);
  assert.equal(mesh.receive('unknown', bad, 0), false);
  mesh.close();
  assert.equal(await mesh.sendTo('y', { after: 'close' }), false);
  assert.equal(mesh.tick(10).sessions, 1);
});