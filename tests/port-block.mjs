/**
 * Loopback port allocation for multi-process fixtures.
 *
 * Single-process fixtures should pass `P2P_LEDGER_PORT=0` and read the bound
 * port back from the startup banner; they never race with anything. Multi-node
 * clusters cannot do that because every peer URL has to be known before the
 * first process boots. Probing N random ports one by one is racy twice over:
 * the kernel may hand the same ephemeral port to two concurrent probes, and a
 * probed-then-closed port is free for anyone else to grab before our child
 * binds it. So clusters reserve a whole block of consecutive ports outside the
 * OS ephemeral range and, if a child still dies with EADDRINUSE, stop the
 * attempt and relaunch on a fresh block (bounded attempts).
 */
import net from 'node:net';

// Below the ephemeral / dynamic port range on Linux (32768+), macOS (49152+) and
// Windows (49152+), so outbound sockets and `listen(0)` allocations never draw
// from this band. Also above the Windows excluded ranges seen on dev machines.
const BLOCK_BASE_MIN = 20000;
const BLOCK_BASE_MAX = 32000;
const MAX_BLOCK_ATTEMPTS = 64;

// Ports this process already handed out. Callers bind them asynchronously, so
// without the lease two back-to-back allocPortBlock() calls could return the
// same port before either server has bound it. The band is 12000 ports wide and
// a test process leases a few dozen, so never recycling is fine.
const leased = new Set();

function canBindLoopback(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => { probe.close(() => resolve(true)); });
  });
}

/**
 * Reserve `count` consecutive free loopback ports in the [20000, 32000) band.
 * Every port in the block is probed (and released again) before returning.
 */
export async function allocPortBlock(count, { random = Math.random, maxAttempts = MAX_BLOCK_ATTEMPTS } = {}) {
  if (!Number.isInteger(count) || count < 1) throw new RangeError('allocPortBlock: count must be a positive integer');
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const span = BLOCK_BASE_MAX - BLOCK_BASE_MIN - count;
    const base = BLOCK_BASE_MIN + Math.floor(random() * span);
    const ports = Array.from({ length: count }, (_, i) => base + i);
    if (ports.some((port) => leased.has(port))) continue;
    let free = true;
    for (const port of ports) {
      // Sequential on purpose: the whole block must be free at the same time.
      // eslint-disable-next-line no-await-in-loop
      if (!(await canBindLoopback(port))) { free = false; break; }
    }
    if (free) {
      for (const port of ports) leased.add(port);
      return ports;
    }
  }
  throw new Error(`allocPortBlock: no free block of ${count} consecutive loopback ports in ${BLOCK_BASE_MIN}..${BLOCK_BASE_MAX}`);
}

/** True when `err` (or its message text) reports a listen-side EADDRINUSE. */
export function isAddrInUseError(err) {
  return /EADDRINUSE/.test(String(err && err.message ? err.message : err));
}

/**
 * Boot a cluster on a probed port block. `start(ports, attempt, index)` must
 * return a handle shaped like `startLedger()`'s (`{ child, banner }`, where
 * `banner` rejects when the child exits early); `stop(handle)` tears one down.
 * With `concurrent: true` every node of the attempt is spawned before any
 * banner is awaited (for "all processes start at once" scenarios). If any node
 * exits with EADDRINUSE, all children of that attempt are stopped and the
 * cluster is relaunched on a fresh block; other errors propagate immediately.
 */
export async function launchClusterOnPortBlock({ count, attempts = 4, concurrent = false, start, stop }) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const ports = await allocPortBlock(count);
    const handles = [];
    try {
      if (concurrent) {
        for (let i = 0; i < count; i += 1) handles.push(start(ports, attempt, i));
        const banners = await Promise.all(handles.map((handle) => handle.banner));
        return { ports, handles, banners, attempt };
      }
      const banners = [];
      for (let i = 0; i < count; i += 1) {
        const handle = start(ports, attempt, i);
        handles.push(handle);
        // eslint-disable-next-line no-await-in-loop
        banners.push(await handle.banner);
      }
      return { ports, handles, banners, attempt };
    } catch (err) {
      for (const handle of handles) await stop(handle);
      lastError = err;
      if (!isAddrInUseError(err)) throw err;
    }
  }
  throw lastError;
}