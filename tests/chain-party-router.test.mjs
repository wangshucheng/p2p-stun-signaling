import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeEndpointKey,
  isChainEnvelope,
  VirtualMinerMesh,
  MinerBusRouter,
} from '../src/chain/party-router.js';
import { MeshChainTransport } from '../src/chain/transport.js';

function patternBytes(length, seedByte) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (seedByte + i * 31) & 0xff;
  return out;
}

test('makeEndpointKey: canonical forms with continuation suffix', () => {
  assert.equal(
    makeEndpointKey({ ownerPeerId: 'peerA', minerId: 2, isFallback: false }),
    'm:peerA:s2',
  );
  assert.equal(
    makeEndpointKey({ ownerPeerId: 'peerA', minerId: 0, isFallback: true, hostPeerId: 'hostH' }),
    'm:hostH:local:0',
  );
  assert.equal(
    makeEndpointKey({ ownerPeerId: 'peerA', minerId: 1, isFallback: true }),
    'm:peerA:local:1',
  );
  assert.equal(
    makeEndpointKey({ ownerPeerId: 'peerA', minerId: 3, isFallback: false, continuationGen: 2 }),
    'm:peerA:s3:r2',
  );
  assert.equal(
    makeEndpointKey({ ownerPeerId: 'peerA', minerId: 3, isFallback: true, hostPeerId: 'hostH', continuationGen: 1 }),
    'm:hostH:local:3:r1',
  );
  assert.equal(
    makeEndpointKey({ ownerPeerId: 'peerA', minerId: 3, isFallback: false, continuationGen: 0 }),
    'm:peerA:s3',
  );
});

test('isChainEnvelope: boundary values', () => {
  assert.equal(isChainEnvelope({ __pc: 1 }), true);
  assert.equal(isChainEnvelope({ __pc: 1, k: 'cfrag' }), true);
  assert.equal(isChainEnvelope({ __pc: 2 }), false);
  assert.equal(isChainEnvelope({ pc: 1 }), false);
  assert.equal(isChainEnvelope(null), false);
  assert.equal(isChainEnvelope(undefined), false);
  assert.equal(isChainEnvelope(0), false);
  assert.equal(isChainEnvelope('x'), false);
  assert.equal(isChainEnvelope([]), false);
});

test('router registry basics: register/unregister/duplicate/localEndpointKeys', () => {
  const router = new MinerBusRouter();
  const meshA = new VirtualMinerMesh(router, 'ep-a');
  const meshB = new VirtualMinerMesh(router, 'ep-b');
  assert.equal(meshA.peerId, 'ep-a');
  assert.equal(meshA.hostPeerId, null);
  router.register(meshA);
  router.register(meshB);
  assert.throws(() => router.register(new VirtualMinerMesh(router, 'ep-a')), /already registered/);
  assert.equal(router.has('ep-a'), true);
  assert.equal(router.get('ep-a'), meshA);
  assert.equal(router.get('nope'), null);
  assert.deepEqual(router.localEndpointKeys().sort(), ['ep-a', 'ep-b']);
  assert.equal(router.unregister('ep-a'), true);
  assert.equal(router.has('ep-a'), false);
  assert.equal(router.unregister('ep-a'), false);
});

test('real MeshChainTransport instances stay isolated through VirtualMinerMesh and interleaved remote delivery', async () => {
  const routerA = new MinerBusRouter();
  const routerB = new MinerBusRouter();
  routerA.sessionIdHex = 'sid-router';
  routerB.sessionIdHex = 'sid-router';

  const ep = {
    0: makeEndpointKey({ ownerPeerId: 'peerA', minerId: 0, isFallback: false }),
    1: makeEndpointKey({ ownerPeerId: 'peerB', minerId: 1, isFallback: false }),
    2: makeEndpointKey({ ownerPeerId: 'peerB', minerId: 2, isFallback: false }),
    3: makeEndpointKey({ ownerPeerId: 'peerA', minerId: 3, isFallback: false }),
    // Same ownerPeerId as ep0, different endpointKey: must never be filtered as self.
    4: makeEndpointKey({ ownerPeerId: 'peerA', minerId: 2, isFallback: false }),
  };
  assert.equal(ep[4], 'm:peerA:s2');
  assert.equal(ep[0], 'm:peerA:s0');

  /** @type {Array<{ router: MinerBusRouter, envelope: Record<string, any> }>} */
  const inFlight = [];
  routerA.onRemoteSend = (owner, envelope) => {
    inFlight.push({ router: owner === 'peerA' ? routerA : routerB, envelope });
  };
  routerB.onRemoteSend = (owner, envelope) => {
    inFlight.push({ router: owner === 'peerA' ? routerA : routerB, envelope });
  };
  const owners = {
    [ep[0]]: 'peerA',
    [ep[3]]: 'peerA',
    [ep[4]]: 'peerA',
    [ep[1]]: 'peerB',
    [ep[2]]: 'peerB',
  };
  routerA.setEndpointOwners(owners);
  routerB.setEndpointOwners(owners);

  const mesh = {};
  for (const id of [0, 3, 4]) mesh[id] = new VirtualMinerMesh(routerA, ep[id]);
  for (const id of [1, 2]) mesh[id] = new VirtualMinerMesh(routerB, ep[id]);
  routerA.register(mesh[0]);
  routerA.register(mesh[3]);
  routerA.register(mesh[4]);
  routerB.register(mesh[1]);
  routerB.register(mesh[2]);

  /** @type {Record<number, Array<{ bytes: Uint8Array, fromId: number }>>} */
  const received = { 0: [], 1: [], 2: [], 3: [], 4: [] };
  const peerIds = { 0: ep[0], 1: ep[1], 2: ep[2], 3: ep[3], 4: ep[4] };
  /** @type {Record<number, MeshChainTransport>} */
  const transports = {};
  for (const id of [0, 1, 2, 3, 4]) {
    transports[id] = new MeshChainTransport({
      mesh: mesh[id],
      localId: id,
      peerIds,
      chunkBytes: 512,
      maxMessageBytes: 512 * 128,
      useHostBroadcast: false,
      onMessage: (bytes, fromId) => { received[id].push({ bytes: new Uint8Array(bytes), fromId }); },
    });
  }
  // Every transport derives its own selfPeerId from its distinct endpoint key.
  for (const id of [0, 1, 2, 3, 4]) {
    assert.equal(transports[id].selfPeerId, ep[id]);
  }

  const msgA = patternBytes(5000, 3); // 0 -> 2 (routerA -> routerB)
  const msgB = patternBytes(4200, 91); // 2 -> 0 (routerB -> routerA)
  const msgC = patternBytes(3100, 17); // 0 -> 4 (same owner, local routerA delivery)
  const msgD = patternBytes(2600, 55); // 4 -> 0 (same owner, local routerA delivery)

  const sending = Promise.all([
    transports[0].send(msgA, { to: 2 }),
    transports[2].send(msgB, { to: 0 }),
    transports[0].send(msgC, { to: 4 }),
    transports[4].send(msgD, { to: 0 }),
  ]);
  // Remote envelopes are queued as fragments while local deliveries run on microtasks.
  const sentOk = await sending;
  assert.deepEqual(sentOk, [true, true, true, true]);
  await Promise.all(Object.values(transports).map((t) => t.flush()));

  const remote = inFlight.filter((item) => item.envelope.toEp === ep[2] || item.envelope.toEp === ep[0]);
  assert.ok(remote.length >= 18, `expected many remote fragments, got ${remote.length}`);
  const toTwo = inFlight.filter((item) => item.envelope.toEp === ep[2]);
  const toZero = inFlight.filter((item) => item.envelope.toEp === ep[0]);
  assert.ok(toTwo.length >= 10);
  assert.ok(toZero.length >= 9);
  // Interleave fragments of both directions: alternate deliveries.
  const interleaved = [];
  for (let i = 0; i < Math.max(toTwo.length, toZero.length); i += 1) {
    if (i < toTwo.length) interleaved.push(toTwo[i]);
    if (i < toZero.length) interleaved.push(toZero[i]);
  }
  for (const item of interleaved) {
    const ok = item.router.deliverRemoteEnvelope(item.envelope);
    assert.equal(ok, true);
  }
  // Local microtask deliveries (0 -> 4 and 4 -> 0) settle too.
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(received[2].length, 1);
  assert.deepEqual(Array.from(received[2][0].bytes), Array.from(msgA));
  assert.equal(received[2][0].fromId, 0);

  assert.equal(received[0].length, 2);
  const fromTwo = received[0].find((r) => r.fromId === 2);
  const fromFour = received[0].find((r) => r.fromId === 4);
  assert.ok(fromTwo, 'miner 0 must receive miner 2 reply');
  assert.deepEqual(Array.from(fromTwo.bytes), Array.from(msgB));
  assert.ok(fromFour, 'miner 0 must receive same-owner different-endpoint miner 4 message');
  assert.deepEqual(Array.from(fromFour.bytes), Array.from(msgD));

  assert.equal(received[4].length, 1);
  assert.deepEqual(Array.from(received[4][0].bytes), Array.from(msgC));
  assert.equal(received[4][0].fromId, 0);
  assert.equal(received[1].length, 0);
  assert.equal(received[3].length, 0);

  for (const id of [0, 1, 2, 3, 4]) {
    const stats = transports[id].stats();
    assert.equal(stats.invalidFragments, 0, `transport ${id} invalidFragments`);
    assert.equal(stats.droppedMessages, 0, `transport ${id} droppedMessages`);
  }
});

test('local delivery is non-reentrant (microtask) and FIFO', async () => {
  const router = new MinerBusRouter();
  const meshA = new VirtualMinerMesh(router, 'ep:from');
  const meshB = new VirtualMinerMesh(router, 'ep:to');
  router.register(meshA);
  router.register(meshB);
  let depth = 0;
  const seen = [];
  /** @type {number[]} */
  const seenDepth = [];
  meshB.subscribe((type, payload) => {
    if (type !== 'message') return;
    seenDepth.push(depth);
    seen.push(payload.data.n);
    assert.equal(payload.via, 'local-ipc');
    assert.equal(payload.from, 'ep:from');
  });
  depth += 1;
  const self = router.sendFrom('ep:from', 'ep:from', { n: 0 });
  const p1 = router.sendFrom('ep:from', 'ep:to', { n: 1 });
  const p2 = router.sendFrom('ep:from', 'ep:to', { n: 2 });
  const p3 = meshA.sendTo('ep:to', { n: 3 });
  depth -= 1;
  assert.equal(seen.length, 0, 'must not deliver synchronously');
  const results = await Promise.all([self, p1, p2, p3]);
  assert.deepEqual(results, [false, true, true, true]);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(seenDepth, [0, 0, 0]);
});

test('deliverRemoteEnvelope never loops/forwards and sendFrom wraps remote targets as cfrag', async () => {
  const router = new MinerBusRouter();
  router.sessionIdHex = 'abc123';
  const local = new VirtualMinerMesh(router, 'ep-local');
  router.register(local);
  const owners = { 'ep-local': 'ownerA', 'ep-remote': 'ownerRemote' };
  router.setEndpointOwners(owners);
  /** @type {Array<{ owner: string, envelope: Record<string, any> }>} */
  const calls = [];
  router.onRemoteSend = (owner, envelope) => {
    calls.push({ owner, envelope });
    return true;
  };
  const events = [];
  local.subscribe((type, payload) => { events.push({ type, payload }); });

  const unknownEnvelope = {
    __pc: 1, k: 'cfrag', sid: 'abc123', fromEp: 'ep-remote', toEp: 'ep-not-local', env: { x: 1 },
  };
  assert.equal(router.deliverRemoteEnvelope(unknownEnvelope), false);
  assert.equal(calls.length, 0);
  assert.equal(events.length, 0);

  assert.equal(router.deliverRemoteEnvelope(null), false);
  assert.equal(router.deliverRemoteEnvelope({ __pc: 2, k: 'cfrag', toEp: 'ep-local' }), false);
  assert.equal(router.deliverRemoteEnvelope({ __pc: 1, k: 'other', toEp: 'ep-local' }), false);
  assert.equal(router.deliverRemoteEnvelope({ __pc: 1, k: 'cfrag', toEp: 42 }), false);
  assert.equal(events.length, 0);

  // Remote send wraps the inner env with routing metadata and passes ownerPeerId.
  const inner = { hello: 'world' };
  const ok = await router.sendFrom('ep-local', 'ep-remote', inner);
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].owner, 'ownerRemote');
  assert.deepEqual(calls[0].envelope, {
    __pc: 1, k: 'cfrag', sid: 'abc123', fromEp: 'ep-local', toEp: 'ep-remote', env: inner,
  });

  // Unknown remote target without owner is dropped.
  assert.equal(await router.sendFrom('ep-local', 'ep-missing', inner), false);
  assert.equal(calls.length, 1);

  // Inbound remote envelope addressed to a local endpoint reaches exactly that endpoint.
  const inbound = {
    __pc: 1, k: 'cfrag', sid: 'abc123', fromEp: 'ep-remote', toEp: 'ep-local', env: { y: 2 },
  };
  assert.equal(router.deliverRemoteEnvelope(inbound), true);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'message');
  assert.equal(events[0].payload.via, 'p2p');
  assert.equal(events[0].payload.from, 'ep-remote');
  assert.deepEqual(events[0].payload.data, { y: 2 });
  assert.equal(events[1].type, 'link');
  assert.deepEqual(events[1].payload, { peerId: 'ep-remote', open: true });
  // A second fragment from the same endpoint is delivered but does not re-announce link-open.
  assert.equal(router.deliverRemoteEnvelope({ ...inbound, env: { y: 3 } }), true);
  assert.equal(events.length, 3);
  assert.equal(events[2].type, 'message');
  assert.deepEqual(events[2].payload.data, { y: 3 });
  assert.equal(calls.length, 1, 'delivering never triggers onRemoteSend');
});