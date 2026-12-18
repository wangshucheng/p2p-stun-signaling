import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { allocPortBlock, isAddrInUseError, launchClusterOnPortBlock } from './port-block.mjs';

const BLOCK_MIN = 20000;
const BLOCK_MAX = 32000;

function holdPort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function releasePort(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// Feeds allocPortBlock a `random()` that always lands on `port` for blocks of
// `count` ports: base = BLOCK_MIN + floor(random() * (BLOCK_MAX - BLOCK_MIN - count)).
function randomFor(port, count) {
  return (0.5 + port - BLOCK_MIN) / (BLOCK_MAX - BLOCK_MIN - count);
}

test('allocPortBlock returns a bindable block of consecutive ports outside the ephemeral range', async () => {
  const ports = await allocPortBlock(3);
  assert.equal(ports.length, 3);
  assert.ok(ports.every((p) => Number.isInteger(p) && p >= BLOCK_MIN && p < BLOCK_MAX));
  assert.deepEqual(ports, [ports[0], ports[0] + 1, ports[0] + 2]);
  // The probe must have released everything it touched.
  const holders = await Promise.all(ports.map(holdPort));
  await Promise.all(holders.map(releasePort));
});

test('allocPortBlock skips a candidate block when any port in it is busy, and never re-leases a port', async () => {
  const blockedBase = 26000;
  const holder = await holdPort(blockedBase + 1);
  try {
    const sequence = [randomFor(blockedBase, 3), randomFor(28000, 3), randomFor(29000, 3)];
    let calls = 0;
    const random = () => sequence[Math.min(calls++, sequence.length - 1)];
    const ports = await allocPortBlock(3, { random });
    assert.deepEqual(ports, [28000, 28001, 28002], 'must move on to the next candidate after hitting a busy port');
    assert.equal(calls, 2);
    // Even though the probe released 28000..28002, the lease forbids handing it out again.
    const again = await allocPortBlock(3, { random });
    assert.deepEqual(again, [29000, 29001, 29002]);
    assert.equal(calls, 3);
  } finally {
    await releasePort(holder);
  }
});

test('allocPortBlock throws after exhausting its candidate attempts', async () => {
  const holder = await holdPort(30000);
  try {
    await assert.rejects(
      () => allocPortBlock(2, { random: () => randomFor(30000, 2), maxAttempts: 1 }),
      /no free block/,
    );
  } finally {
    await releasePort(holder);
  }
});

test('isAddrInUseError only flags EADDRINUSE text', () => {
  assert.equal(isAddrInUseError(new Error('ledger server exited early (1): {"error":"EADDRINUSE"}')), true);
  assert.equal(isAddrInUseError(new Error('ledger server exited early (1): {"error":"ERROR"}')), false);
  assert.equal(isAddrInUseError('EADDRINUSE'), true);
});

test('launchClusterOnPortBlock relaunches the whole cluster on a fresh block after EADDRINUSE', async () => {
  const calls = [];
  const stops = [];
  const result = await launchClusterOnPortBlock({
    count: 3,
    start: (ports, attempt, i) => {
      calls.push({ ports, attempt, i });
      const handle = {
        banner: attempt === 1 && i === 1
          ? Promise.reject(new Error('ledger server exited early (1): {"error":"EADDRINUSE"}'))
          : Promise.resolve({ ok: true, attempt, port: ports[i] }),
        stop: () => stops.push(`${attempt}:${i}`),
      };
      return handle;
    },
    stop: (handle) => handle.stop(),
  });
  assert.equal(result.attempt, 2);
  assert.equal(result.handles.length, 3);
  assert.equal(result.banners.length, 3);
  // Attempt 1 spawned nodes 0 and 1 (node 1's banner rejected); both were stopped.
  assert.deepEqual(stops, ['1:0', '1:1']);
  assert.equal(calls.filter((c) => c.attempt === 1).length, 2);
  assert.equal(calls.filter((c) => c.attempt === 2).length, 3);
  const firstPorts = calls.find((c) => c.attempt === 1).ports;
  const secondPorts = calls.find((c) => c.attempt === 2).ports;
  assert.notDeepEqual(firstPorts, secondPorts);
  assert.deepEqual(result.ports, secondPorts);
  assert.ok(result.banners.every((b) => b.ok && b.attempt === 2));
});

test('launchClusterOnPortBlock rethrows non-EADDRINUSE errors immediately without retrying', async () => {
  let spawned = 0;
  let stopped = 0;
  await assert.rejects(() => launchClusterOnPortBlock({
    count: 2,
    start: (ports, attempt, i) => {
      spawned += 1;
      return {
        banner: i === 1
          ? Promise.reject(new Error('ledger server exited early (1): P2P_LEDGER_TLS_CERT and P2P_LEDGER_TLS_KEY are required'))
          : Promise.resolve({ ok: true }),
        stop: () => { stopped += 1; },
      };
    },
    stop: (handle) => handle.stop(),
  }), /are required/);
  assert.equal(spawned, 2, 'must not relaunch on a config error');
  assert.equal(stopped, 2, 'every handle spawned in the failed attempt must be stopped (already-exited ones included)');
});

test('launchClusterOnPortBlock concurrent mode spawns all nodes first and retries on EADDRINUSE', async () => {
  const spawnOrder = [];
  const stops = [];
  const result = await launchClusterOnPortBlock({
    count: 3,
    concurrent: true,
    start: (ports, attempt, i) => {
      spawnOrder.push(`${attempt}:${i}`);
      const fail = attempt === 1 && i === 2;
      return {
        banner: fail ? Promise.reject(new Error('exited early: EADDRINUSE')) : Promise.resolve({ ok: true, i }),
        stop: () => stops.push(`${attempt}:${i}`),
      };
    },
    stop: (handle) => handle.stop(),
  });
  assert.deepEqual(spawnOrder, ['1:0', '1:1', '1:2', '2:0', '2:1', '2:2']);
  assert.deepEqual(stops, ['1:0', '1:1', '1:2']);
  assert.equal(result.attempt, 2);
  assert.ok(result.banners.every((b) => b.ok));
});

test('launchClusterOnPortBlock gives up after the bounded attempt count', async () => {
  let spawned = 0;
  await assert.rejects(() => launchClusterOnPortBlock({
    count: 1,
    attempts: 3,
    start: () => {
      spawned += 1;
      return { banner: Promise.reject(new Error('ledger server exited early (1): EADDRINUSE')) };
    },
    stop: () => {},
  }), /EADDRINUSE/);
  assert.equal(spawned, 3);
});