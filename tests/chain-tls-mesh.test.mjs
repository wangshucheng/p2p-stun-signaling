import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { MinerRuntime } from '../src/chain/miner-runtime.js';
import { PHASE } from '../src/chain/consensus.js';
import { planEpochPayloads } from '../src/chain/planner.js';
import {
  TlsMesh,
  TLS_MESH_MIN_VERSION,
  certificateFingerprint,
  planTlsDialPeers,
} from '../src/chain/tls-mesh.js';
import { makeSim, nonceFor, verifyBytes } from './chain-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures', 'tls');
const PEER_IDS = ['peer-a', 'peer-b', 'peer-c', 'peer-d'];
const FIXTURE_CA = fs.readFileSync(path.join(FIXTURES, 'ca.pem'), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(5);
  }
  return false;
}

function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

function certOf(peerId) {
  return fixture(`${peerId}-cert.pem`);
}

function keyOf(peerId) {
  return fixture(`${peerId}-key.pem`);
}

function makePeer(peerId, options = {}) {
  const { peerIds = PEER_IDS, peerCerts = null, ...rest } = options;
  const defaultPeerCerts = Object.fromEntries(
    peerIds.filter((id) => id !== peerId).map((id) => [id, certOf(id)]),
  );
  return new TlsMesh({
    peerId,
    cert: certOf(peerId),
    key: keyOf(peerId),
    ca: FIXTURE_CA,
    peerCerts: peerCerts || defaultPeerCerts,
    ...rest,
  });
}

async function reservePorts(count) {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  })));
  const ports = servers.map((server) => server.address().port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

function rawTlsConnect(port, peerId = 'peer-a') {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: '127.0.0.1',
      port,
      servername: 'localhost',
      ca: FIXTURE_CA,
      cert: certOf(peerId),
      key: keyOf(peerId),
      minVersion: TLS_MESH_MIN_VERSION,
      maxVersion: TLS_MESH_MIN_VERSION,
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('raw TLS connect timeout'));
    }, 3000);
    if (typeof timer.unref === 'function') timer.unref();
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      socket.on('error', () => {});
      resolve(socket);
    });
  });
}

function rawFrame(textPayload) {
  const payload = Buffer.isBuffer(textPayload) ? textPayload : Buffer.from(textPayload, 'utf8');
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

test('TlsMesh validates options, helpers normalize fingerprints and plan one-direction dialing', () => {
  assert.equal(TLS_MESH_MIN_VERSION, 'TLSv1.3');
  const fpA = certificateFingerprint(certOf('peer-a'));
  assert.match(fpA, /^[0-9A-F]{64}$/);
  assert.equal(certificateFingerprint(certOf('peer-a')), fpA);
  assert.throws(() => certificateFingerprint('not a cert'), /invalid certificate/);
  assert.deepEqual(planTlsDialPeers('peer-a', ['peer-d', 'peer-b', 'peer-a', 'peer-c', 'peer-b']), ['peer-b', 'peer-c', 'peer-d']);
  assert.deepEqual(planTlsDialPeers('peer-c', ['peer-a', 'peer-b', 'peer-c', 'peer-d']), ['peer-d']);
  assert.deepEqual(planTlsDialPeers('peer-d', PEER_IDS), []);
  assert.throws(() => planTlsDialPeers('', PEER_IDS), /localPeerId/);
  assert.throws(() => planTlsDialPeers('peer-a', 'peer-b'), /peerIds must be an array/);

  const base = {
    peerId: 'peer-a',
    cert: certOf('peer-a'),
    key: keyOf('peer-a'),
    ca: FIXTURE_CA,
    peerCerts: { 'peer-b': certOf('peer-b') },
  };
  assert.throws(() => new TlsMesh(null), /Cannot destructure/);
  assert.throws(() => new TlsMesh({ ...base, peerId: '' }), /peerId/);
  assert.throws(() => new TlsMesh({ ...base, cert: 'bad' }), /cert is not a valid PEM certificate/);
  assert.throws(() => new TlsMesh({ ...base, ca: [] }), /ca must be/);
  assert.throws(() => new TlsMesh({ ...base, peerCerts: { 'peer-a': certOf('peer-a'), 'peer-b': certOf('peer-b') } }), /local peerId/);
  assert.throws(() => new TlsMesh({ ...base, peerCerts: { 'peer-b': certOf('peer-b'), 'peer-c': certOf('peer-b') } }), /duplicate certificate fingerprint/);
  assert.throws(() => new TlsMesh({ ...base, peers: { 'peer-c': { host: '127.0.0.1', port: 12345 } } }), /no peerCerts/);
  assert.throws(() => new TlsMesh({ ...base, peers: { 'peer-b': { host: '127.0.0.1', port: 0 } } }), /port must be/);
  assert.throws(() => new TlsMesh({ ...base, listen: { port: -1 } }), /listen.port/);
  assert.throws(() => new TlsMesh({ ...base, maxFrameBytes: 0 }), /maxFrameBytes/);
  assert.throws(() => new TlsMesh({ ...base, maxBufferedBytes: 1.5 }), /maxBufferedBytes/);
  assert.throws(() => new TlsMesh({ ...base, reconnectJitter: 2 }), /reconnectJitter/);
  assert.throws(() => new TlsMesh({ ...base, onEvent: 'nope' }), /onEvent/);
  assert.throws(() => new TlsMesh({ ...base, random: 'nope' }), /random/);

  const mesh = new TlsMesh({ ...base, listen: { host: '127.0.0.1', port: 0 }, reconnectMinMs: 25, reconnectMaxMs: 100, reconnectJitter: 0, random: () => 0.5 });
  assert.equal(mesh.stats().reconnect, true);
  assert.equal(mesh.stats().openLinks, 0);
  assert.equal(mesh.stats().listening, false);
  assert.deepEqual([0, 1, 2, 5].map((index) => mesh._reconnectDelayMs(index)), [25, 50, 100, 100]);
  const jittered = new TlsMesh({ ...base, reconnectMinMs: 25, reconnectMaxMs: 100, reconnectJitter: 0.2, random: () => 1 });
  assert.deepEqual([0, 1, 2].map((index) => jittered._reconnectDelayMs(index)), [30, 60, 100]);
});

test('TlsMesh exchanges framed JSON over mutual TLS 1.3 in both directions and emits mesh-compatible events', async (t) => {
  const [port] = await reservePorts(1);
  const eventsA = [];
  const eventsB = [];
  const server = makePeer('peer-b', {
    listen: { host: '127.0.0.1', port },
    reconnect: false,
    onEvent: (type, payload) => eventsB.push({ type, payload }),
  });
  const client = makePeer('peer-a', {
    peers: { 'peer-b': { host: '127.0.0.1', port, servername: 'localhost' } },
    reconnect: false,
    onEvent: (type, payload) => eventsA.push({ type, payload }),
  });
  t.after(async () => {
    await client.stop();
    await server.stop();
  });
  const addr = await server.start();
  assert.equal(addr.port, port);
  await client.start();
  assert.ok(await waitFor(() => client.isOpen('peer-b') && server.isOpen('peer-a')), 'TLS link established');
  assert.equal(client.stats().tls13Links, 1);
  assert.equal(client.stats().outboundLinks, 1);
  assert.equal(server.stats().tls13Links, 1);
  assert.equal(server.stats().inboundLinks, 1);
  assert.ok(eventsA.some((e) => e.type === 'link' && e.payload.peerId === 'peer-b' && e.payload.open === true && e.payload.protocol === 'TLSv1.3'));
  assert.ok(eventsB.some((e) => e.type === 'link' && e.payload.peerId === 'peer-a' && e.payload.open === true));

  assert.equal(client.sendTo('peer-b', { kind: 'ping', n: 1 }), true);
  assert.equal(server.sendTo('peer-a', { kind: 'pong', n: 2 }), true);
  assert.ok(await waitFor(() => eventsB.some((e) => e.type === 'message')), 'server received client frame');
  assert.ok(await waitFor(() => eventsA.some((e) => e.type === 'message')), 'client received server frame');
  const receivedByB = eventsB.find((e) => e.type === 'message').payload;
  assert.deepEqual(receivedByB, { from: 'peer-a', data: { kind: 'ping', n: 1 }, via: 'tls' });
  const receivedByA = eventsA.find((e) => e.type === 'message').payload;
  assert.deepEqual(receivedByA, { from: 'peer-b', data: { kind: 'pong', n: 2 }, via: 'tls' });
  assert.equal(client.stats().messagesSent, 1);
  assert.equal(server.stats().messagesReceived, 1);
  assert.equal(server.stats().messagesSent, 1);
  assert.equal(client.stats().messagesReceived, 1);
  assert.ok(client.stats().bytesSent > 0 && server.stats().bytesReceived > 0);

  // Broadcast reaches every open link and unknown targets fail closed.
  assert.equal(client.sendBroadcast({ broadcast: true }), true);
  assert.ok(await waitFor(() => eventsB.filter((e) => e.type === 'message').length === 2));
  assert.equal(client.sendTo('peer-z', { nope: true }), false);
  assert.equal(client.stats().unknownTargets, 1);
  assert.equal(client.sendTo('peer-a', { self: true }), false);

  const beforeStopSignals = client.stats().messagesSent;
  await client.stop();
  await server.stop();
  assert.equal(client.isOpen('peer-b'), false);
  assert.equal(server.isOpen('peer-a'), false);
  assert.equal(client.stats().messagesSent, beforeStopSignals);
  assert.ok(eventsA.some((e) => e.type === 'link' && e.payload.open === false));
  assert.ok(eventsB.some((e) => e.type === 'link' && e.payload.open === false));
  assert.equal(client.stats().reconnectTimers, 0);
  assert.equal(server.stats().reconnectTimers, 0);
});

test('TlsMesh enforces mTLS certificate fingerprints in both directions and rejects duplicate links', async (t) => {
  // 1) Unknown CA-signed certificate (peer-e) rejected by the server's peerCerts fingerprint map.
  const [port1] = await reservePorts(1);
  const server1 = makePeer('peer-b', { listen: { host: '127.0.0.1', port: port1 }, peerCerts: { 'peer-a': certOf('peer-a') }, reconnect: false });
  const rogue = new TlsMesh({
    peerId: 'peer-e',
    cert: certOf('peer-e'),
    key: keyOf('peer-e'),
    ca: FIXTURE_CA,
    peerCerts: { 'peer-b': certOf('peer-b') },
    peers: { 'peer-b': { host: '127.0.0.1', port: port1, servername: 'localhost' } },
    reconnect: false,
  });
  t.after(async () => {
    await rogue.stop();
    await server1.stop();
  });
  await server1.start();
  await rogue.start();
  assert.ok(await waitFor(() => server1.stats().authFailures >= 1), 'unknown certificate rejected by server');
  assert.equal(server1.isOpen('peer-e'), false);
  assert.equal(server1.stats().openLinks, 0);
  assert.equal(server1.stats().linksOpened, 0);
  assert.ok(await waitFor(() => !rogue.isOpen('peer-b')), 'rogue client observes rejected link close');
  assert.equal(rogue.stats().outboundLinks, 0);
  await rogue.stop();
  await server1.stop();

  // 2) Client rejects a CA-valid server certificate whose fingerprint differs from the configured peer cert.
  const [port2] = await reservePorts(1);
  const server2 = makePeer('peer-b', {
    listen: { host: '127.0.0.1', port: port2 },
    peerCerts: { 'peer-a': certOf('peer-a'), 'peer-c': certOf('peer-c') },
    reconnect: false,
  });
  const wrongPinned = new TlsMesh({
    peerId: 'peer-a',
    cert: certOf('peer-a'),
    key: keyOf('peer-a'),
    ca: FIXTURE_CA,
    peerCerts: { 'peer-b': certOf('peer-c') }, // valid CA cert but not peer-b's actual certificate
    peers: { 'peer-b': { host: '127.0.0.1', port: port2, servername: 'localhost' } },
    reconnect: false,
  });
  t.after(async () => {
    await wrongPinned.stop();
    await server2.stop();
  });
  await server2.start();
  await wrongPinned.start();
  assert.ok(await waitFor(() => wrongPinned.stats().authFailures >= 1), 'server fingerprint mismatch rejected by client');
  assert.equal(wrongPinned.stats().linksOpened, 0);
  assert.equal(wrongPinned.stats().outboundLinks, 0);
  assert.equal(wrongPinned.isOpen('peer-b'), false);
  await wrongPinned.stop();
  await server2.stop();

  // 3) A second connection with the same peer certificate is rejected while a link is active.
  const [port3] = await reservePorts(1);
  const server3 = makePeer('peer-b', { listen: { host: '127.0.0.1', port: port3 }, peerCerts: { 'peer-a': certOf('peer-a') }, reconnect: false });
  const client3 = makePeer('peer-a', {
    peers: { 'peer-b': { host: '127.0.0.1', port: port3, servername: 'localhost' } },
    reconnect: false,
  });
  t.after(async () => {
    await client3.stop();
    await server3.stop();
  });
  await server3.start();
  await client3.start();
  assert.ok(await waitFor(() => client3.isOpen('peer-b') && server3.isOpen('peer-a')), 'primary link established');
  const duplicate = await rawTlsConnect(port3, 'peer-a').catch(() => null);
  if (duplicate) duplicate.on('error', () => {});
  assert.ok(await waitFor(() => server3.stats().duplicateLinks >= 1), 'duplicate link rejected');
  assert.equal(server3.isOpen('peer-a'), true, 'existing link survives duplicate connection');
  assert.equal(server3.stats().openLinks, 1);
  assert.equal(client3.sendTo('peer-b', { still: 'open' }), true);
  await waitFor(() => client3.stats().messagesSent === 1);
  if (duplicate) duplicate.destroy();
  await client3.stop();
  await server3.stop();
});

test('TlsMesh parses fragmented frames and fails closed on malformed, non-object, zero and oversized frames', async (t) => {
  const [port] = await reservePorts(1);
  const events = [];
  const server = makePeer('peer-b', {
    listen: { host: '127.0.0.1', port },
    peerCerts: { 'peer-a': certOf('peer-a') },
    reconnect: false,
    maxFrameBytes: 64,
    onEvent: (type, payload) => events.push({ type, payload }),
  });
  t.after(async () => { await server.stop(); });
  await server.start();
  const openCount = () => events.filter((e) => e.type === 'link' && e.payload.open === true).length;
  const messages = () => events.filter((e) => e.type === 'message');

  // Fragmented 2-byte + 5-byte + rest writes reassemble into one frame.
  const socket1 = await rawTlsConnect(port, 'peer-a');
  assert.ok(await waitFor(() => server.isOpen('peer-a') && openCount() === 1), 'raw client link open');
  const frame = rawFrame(JSON.stringify({ split: true, value: 7 }));
  socket1.write(frame.subarray(0, 2));
  await sleep(8);
  socket1.write(frame.subarray(2, 7));
  await sleep(8);
  socket1.write(frame.subarray(7));
  assert.ok(await waitFor(() => messages().length === 1), 'fragmented frame received');
  assert.deepEqual(messages()[0].payload, { from: 'peer-a', data: { split: true, value: 7 }, via: 'tls' });
  assert.equal(server.stats().parseErrors, 0);

  // Invalid JSON closes the link and counts a parse + protocol error.
  socket1.write(rawFrame('{broken'));
  assert.ok(await waitFor(() => server.stats().parseErrors === 1 && server.stats().protocolErrors === 1), 'bad JSON rejected');
  assert.ok(await waitFor(() => !server.isOpen('peer-a') && server.stats().openLinks === 0), 'link closed after bad JSON');
  assert.equal(messages().length, 1);
  socket1.destroy();
  await sleep(10);

  // Oversized length header (maxFrameBytes + 1) is rejected without waiting for payload.
  const socket2 = await rawTlsConnect(port, 'peer-a');
  assert.ok(await waitFor(() => server.isOpen('peer-a') && openCount() === 2), 'second raw link open');
  const bigHeader = Buffer.alloc(4);
  bigHeader.writeUInt32BE(65, 0);
  socket2.write(bigHeader);
  assert.ok(await waitFor(() => server.stats().oversizedFrames === 1 && server.stats().protocolErrors === 2), 'oversized frame rejected');
  assert.ok(await waitFor(() => !server.isOpen('peer-a') && server.stats().openLinks === 0), 'link closed after oversized frame');
  socket2.destroy();
  await sleep(10);

  // Zero-length length header is rejected too.
  const socket3 = await rawTlsConnect(port, 'peer-a');
  assert.ok(await waitFor(() => server.isOpen('peer-a') && openCount() === 3), 'third raw link open');
  const zeroHeader = Buffer.alloc(4);
  socket3.write(zeroHeader);
  assert.ok(await waitFor(() => server.stats().oversizedFrames === 2 && server.stats().protocolErrors === 3), 'zero-length frame rejected');
  assert.ok(await waitFor(() => server.stats().openLinks === 0));
  socket3.destroy();
  await sleep(10);

  // Non-object JSON frame (array) is a parse error and closes the link.
  const socket4 = await rawTlsConnect(port, 'peer-a');
  assert.ok(await waitFor(() => server.isOpen('peer-a') && openCount() === 4), 'fourth raw link open');
  socket4.write(rawFrame('[1,2,3]'));
  assert.ok(await waitFor(() => server.stats().parseErrors === 2 && server.stats().protocolErrors === 4), 'non-object frame rejected');
  assert.ok(await waitFor(() => server.stats().openLinks === 0));
  socket4.destroy();
  await server.stop();
});

test('TlsMesh rejects oversized payloads, backpressure and unserializable data while keeping the link usable', async (t) => {
  const [port] = await reservePorts(1);
  const events = [];
  const server = makePeer('peer-b', { listen: { host: '127.0.0.1', port }, reconnect: false, onEvent: (type, payload) => events.push({ type, payload }) });
  const client = makePeer('peer-a', {
    peers: { 'peer-b': { host: '127.0.0.1', port, servername: 'localhost' } },
    reconnect: false,
    maxFrameBytes: 128,
    maxBufferedBytes: 32,
  });
  t.after(async () => {
    await client.stop();
    await server.stop();
  });
  await server.start();
  await client.start();
  assert.ok(await waitFor(() => client.isOpen('peer-b') && server.isOpen('peer-a')), 'link open');

  const socket = client._links.get('peer-b').socket;
  socket.cork();
  assert.equal(client.sendTo('peer-b', { pad: 'a'.repeat(10) }), true);
  assert.equal(client.sendTo('peer-b', { pad: 'b'.repeat(10) }), false);
  assert.equal(client.stats().backpressureRejects, 1);
  socket.uncork();
  assert.ok(await waitFor(() => events.filter((e) => e.type === 'message').length === 1), 'corked frame delivered after uncork');

  assert.equal(client.sendTo('peer-b', { pad: 'x'.repeat(200) }), false);
  assert.equal(client.stats().oversizedFrames, 1);

  const circular = {};
  circular.self = circular;
  assert.equal(client.sendTo('peer-b', circular), false);
  assert.equal(client.stats().sendErrors, 1);

  assert.equal(client.sendTo('peer-b', { ok: true }), true);
  assert.ok(await waitFor(() => events.filter((e) => e.type === 'message').length === 2), 'link remains usable after rejected sends');
  assert.equal(client.sendTo('peer-x', { nope: true }), false);
  assert.equal(client.stats().unknownTargets, 1);
  assert.equal(client.isOpen('peer-b'), true);
});

test('TlsMesh outbound peer auto-reconnects with backoff after socket loss and continues delivering frames', async (t) => {
  const [port] = await reservePorts(1);
  const eventsA = [];
  const eventsB = [];
  const server = makePeer('peer-b', {
    listen: { host: '127.0.0.1', port },
    reconnect: false,
    onEvent: (type, payload) => eventsB.push({ type, payload }),
  });
  const client = makePeer('peer-a', {
    peers: { 'peer-b': { host: '127.0.0.1', port, servername: 'localhost' } },
    reconnectMinMs: 20,
    reconnectMaxMs: 80,
    reconnectJitter: 0,
    random: () => 0.5,
    onEvent: (type, payload) => eventsA.push({ type, payload }),
  });
  t.after(async () => {
    await client.stop();
    await server.stop();
  });
  await server.start();
  await client.start();
  assert.ok(await waitFor(() => client.isOpen('peer-b') && server.isOpen('peer-a')), 'initial link open');
  assert.equal(client.stats().reconnects, 0);

  // Drop the server-side socket; the outbound (peer-a) side reconnects automatically.
  server._links.get('peer-a').socket.destroy();
  assert.ok(await waitFor(() => !client.isOpen('peer-b') || !server.isOpen('peer-a'), 1000), 'link down observed');
  assert.ok(await waitFor(() => client.isOpen('peer-b') && server.isOpen('peer-a'), 3000), 'reconnect timed out');
  assert.equal(client.stats().reconnects, 1);
  assert.equal(client.stats().reconnectScheduled >= 1, true);
  assert.ok(client.stats().linksOpened >= 2);
  assert.ok(server.stats().inboundConnections >= 2);
  assert.equal(client.stats().reconnectTimers, 0);
  assert.equal(eventsA.filter((e) => e.type === 'link' && e.payload.open === false).length >= 1, true);
  assert.equal(eventsA.filter((e) => e.type === 'link' && e.payload.open === true).length >= 2, true);
  assert.equal(eventsB.filter((e) => e.type === 'link' && e.payload.open === false).length >= 1, true);

  assert.equal(client.sendTo('peer-b', { after: 'reconnect' }), true);
  assert.ok(await waitFor(() => eventsB.some((e) => e.type === 'message' && e.payload.data && e.payload.data.after === 'reconnect')), 'frame delivered after reconnect');
  await client.stop();
  await server.stop();
  assert.equal(client.stats().reconnectTimers, 0);
  assert.equal(server.stats().openLinks, 0);
});

test('TlsMesh rejects invalid reconnect configuration and stops cleanly before start', async () => {
  const base = {
    peerId: 'peer-a',
    cert: certOf('peer-a'),
    key: keyOf('peer-a'),
    ca: FIXTURE_CA,
    peerCerts: { 'peer-b': certOf('peer-b') },
  };
  assert.throws(() => new TlsMesh({ ...base, reconnect: 'yes' }), /reconnect/);
  assert.throws(() => new TlsMesh({ ...base, reconnectMinMs: -1 }), /reconnectMinMs/);
  assert.throws(() => new TlsMesh({ ...base, reconnectMaxMs: 5, reconnectMinMs: 10 }), /reconnectMaxMs/);
  const mesh = new TlsMesh({ ...base, listen: null });
  await mesh.stop();
  assert.equal(mesh.stats().running, false);
});

test('MinerRuntime completes a full game over a TLS 1.3 mesh and recovers a dropped link via peer-up events', async (t) => {
  const ports = await reservePorts(PEER_IDS.length);
  const meshes = new Array(PEER_IDS.length);
  t.after(async () => {
    await Promise.all(meshes.filter(Boolean).map((mesh) => mesh.stop()));
  });
  // Start from the largest id downwards so every outbound dial target is already listening.
  for (let index = PEER_IDS.length - 1; index >= 0; index -= 1) {
    const peerId = PEER_IDS[index];
    const dialIds = planTlsDialPeers(peerId, PEER_IDS);
    const peers = Object.fromEntries(dialIds.map((targetId) => [
      targetId,
      { host: '127.0.0.1', port: ports[PEER_IDS.indexOf(targetId)], servername: 'localhost' },
    ]));
    meshes[index] = makePeer(peerId, {
      listen: { host: '127.0.0.1', port: ports[index] },
      peers,
      reconnectMinMs: 30,
      reconnectMaxMs: 120,
      reconnectJitter: 0,
      random: () => 0.5,
    });
    await meshes[index].start();
  }
  assert.ok(await waitFor(() => PEER_IDS.every((id, i) => PEER_IDS.every((other, j) => i === j || meshes[i].isOpen(other))), 4000), 'full TLS mesh did not form');
  for (const mesh of meshes) {
    assert.equal(mesh.stats().tls13Links, 3);
    assert.equal(mesh.stats().openLinks, 3);
    assert.equal(mesh.stats().authFailures, 0);
  }

  const sim = makeSim({
    params: { k: 2, proposeTimeoutMs: 20, voteTimeoutMs: 30 },
    finalityRetryMs: 10000,
  });
  const state = { now: 0 };
  const events = PEER_IDS.map(() => []);
  const runtimes = sim.miners.map((miner, index) => new MinerRuntime({
    id: index,
    genesis: sim.genesis,
    peerIds: PEER_IDS,
    mesh: meshes[index],
    clock: () => state.now,
    sign: miner.signer.sign,
    verify: verifyBytes,
    onEvent: (type, payload) => events[index].push({ type, payload }),
  }));
  t.after(() => { for (const runtime of runtimes) runtime.close(); });

  async function pumpTls(advanceMs = 0) {
    state.now += advanceMs;
    for (const runtime of runtimes) {
      if (runtime.started && !runtime.closed) runtime.tick(state.now);
    }
    await Promise.all(runtimes.map((runtime) => runtime.flush()));
    // Let loopback TLS sockets deliver frames and process their handlers.
    await sleep(6);
    await Promise.all(runtimes.map((runtime) => runtime.flush()));
  }

  for (const runtime of runtimes) runtime.start(0);
  await pumpTls();
  let shadow = sim.initialState;
  let epochs = 0;
  let waitSteps = 0;
  while (!runtimes[0].node.finished && epochs < 40) {
    const node0 = runtimes[0].node;
    if (node0.phase === PHASE.FrozenAudit) throw new Error('unexpected FrozenAudit over TLS mesh');
    if (runtimes.some((runtime) => runtime.node.epoch !== node0.epoch || runtime.node.phase !== PHASE.CommitWindow)) {
      waitSteps += 1;
      if (waitSteps > 400) {
        throw new Error(`TLS runtimes out of sync at epoch ${node0.epoch}: ${runtimes.map((r) => `${r.node.epoch}/${r.node.phase}`).join(',')}`);
      }
      await pumpTls(2);
      continue;
    }
    waitSteps = 0;
    const epoch = node0.epoch;
    const plan = planEpochPayloads(shadow, sim.params.k, sim.leafOpenings);
    const nonces = [nonceFor(epoch, 0), nonceFor(epoch, 1)];
    for (let pid = 0; pid < 2; pid += 1) {
      const tx = sim.players[pid].makeCommit(epoch, plan.payloads[pid], nonces[pid]);
      for (const runtime of runtimes) runtime.node.handleMessage(tx, `player${pid}`);
    }
    await pumpTls();
    await pumpTls(sim.params.wcMs + 1);
    for (let pid = 0; pid < 2; pid += 1) {
      const tx = sim.players[pid].makeReveal(epoch, plan.payloads[pid], nonces[pid]);
      for (const runtime of runtimes) runtime.node.handleMessage(tx, `player${pid}`);
    }
    await pumpTls();
    await pumpTls(sim.params.wrMs + 1);
    shadow = plan.nextState;
    epochs += 1;
  }
  let settle = 0;
  while (!runtimes.every((runtime) => runtime.node.finished) && settle < 100) {
    await pumpTls(20);
    settle += 1;
  }
  assert.ok(epochs >= 1 && epochs <= 40);
  assert.equal(runtimes.every((runtime) => runtime.node.finished), true, 'all runtimes finished over TLS');
  const reference = runtimes[0].node;
  assert.equal(reference.phase, PHASE.Done);
  assert.equal(reference.chain.length, epochs);
  let finalityOk = false;
  for (let round = 0; round < 40; round += 1) {
    await pumpTls(round === 0 ? 0 : 25);
    if (runtimes.every((runtime) => {
      const st = runtime.node.finalityState();
      return st.delivered === 3 && st.pending === 0;
    })) {
      finalityOk = true;
      break;
    }
  }
  assert.equal(finalityOk, true, 'finality outboxes drained over TLS');
  for (let index = 0; index < runtimes.length; index += 1) {
    const runtime = runtimes[index];
    assert.deepEqual(runtime.node.tipHash, reference.tipHash);
    assert.equal(runtime.node.endBlockFinalDecoded.lastEpoch, reference.endBlockFinalDecoded.lastEpoch);
    assert.equal(runtime.node.endBlockFinalDecoded.result, reference.endBlockFinalDecoded.result);
    assert.deepEqual(runtime.node.endBlockFinalDecoded.lastBlockHash, reference.endBlockFinalDecoded.lastBlockHash);
    assert.deepEqual(runtime.node.endBlockFinalDecoded.rewardsRoot, reference.endBlockFinalDecoded.rewardsRoot);
    const stats = runtime.stats();
    assert.equal(stats.node.finished, true);
    assert.equal(stats.node.phase, PHASE.Done);
    assert.equal(stats.transport.sendErrors, 0);
    assert.equal(stats.transport.invalidFragments, 0);
    assert.ok(stats.transport.messagesSent > 0);
    assert.ok(stats.transport.messagesReceived > 0);
    const meshStats = meshes[index].stats();
    assert.equal(meshStats.tls13Links, 3);
    assert.equal(meshStats.authFailures, 0);
    assert.equal(meshStats.protocolErrors, 0);
    assert.equal(meshStats.parseErrors, 0);
    assert.ok(meshStats.messagesSent > 0);
    assert.ok(meshStats.messagesReceived > 0);
  }

  // Drop one live TLS link after completion; TlsMesh reconnects and MinerRuntime sees peer-down/peer-up.
  // Transport maps mesh peers back to logical miner ids (peer-b -> logical 1).
  const peerId = 1;
  const peerUpsBefore = events[0].filter((e) => e.type === 'peer-up' && e.payload.peerId === peerId).length;
  const peerDownsBefore = events[0].filter((e) => e.type === 'peer-down' && e.payload.peerId === peerId).length;
  const bytesBefore = meshes[1].stats().bytesReceived;
  meshes[0]._links.get('peer-b').socket.destroy();
  assert.ok(await waitFor(() => meshes[0].isOpen('peer-b') && meshes[1].isOpen('peer-a'), 3000), 'runtime TLS link reconnected');
  assert.ok(await waitFor(() => events[0].some((e) => e.type === 'peer-up' && e.payload.peerId === peerId)
    && events[0].filter((e) => e.type === 'peer-up' && e.payload.peerId === peerId).length > peerUpsBefore), 'runtime observed peer-up');
  assert.ok(events[0].filter((e) => e.type === 'peer-down' && e.payload.peerId === peerId).length > peerDownsBefore);
  assert.ok(meshes[0].stats().reconnects >= 1);
  assert.ok(meshes[0].stats().reconnectScheduled >= 1);
  assert.equal(meshes[0].sendTo('peer-b', { after: 'reconnect' }), true);
  assert.ok(await waitFor(() => meshes[1].stats().bytesReceived > bytesBefore), 'frame delivered after runtime reconnect');
  await waitFor(() => meshes[0].stats().reconnectTimers === 0 && meshes[1].stats().reconnectTimers === 0);

  for (const runtime of runtimes) runtime.close();
  await Promise.all(meshes.map((mesh) => mesh.stop()));
  for (const mesh of meshes) {
    assert.equal(mesh.stats().openLinks, 0);
    assert.equal(mesh.stats().reconnectTimers, 0);
    assert.equal(mesh.stats().running, false);
  }
});