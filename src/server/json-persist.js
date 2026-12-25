import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * Coalescing JSON-snapshot persister for the small server-side stores (identities, ladder).
 *
 * Why not write synchronously on every mutation: every mutation used to serialize and
 * `writeFileSync` the *entire* store. Under a burst (e.g. identity creation at the HTTP rate
 * limit) that is O(n) disk writes per request on the event loop, so the write cost grows with
 * store size and a single caller can stall signaling for everyone. Here `persist()` only marks
 * the snapshot dirty; one writer serializes and atomically replaces the file (temp + rename)
 * off the request path, and multiple mutations inside one event-loop turn collapse into one
 * write. `flush()` awaits all pending work (tests, graceful shutdown).
 */
export function createJsonPersister({ file, snapshot, label = 'store', logger = null }) {
  const target = file ? path.resolve(file) : '';
  let dirty = false;
  let scheduled = false;
  let timer = null;
  let inflight = null;
  let writes = 0;
  let lastError = null;
  let lastErrorCode = null;

  function reportError(err) {
    lastError = err;
    lastErrorCode = err && err.code ? String(err.code) : (err && err.name ? String(err.name) : 'ERROR');
    if (logger) logger.warn(`${label}: persist failed (${target}): ${err && err.message ? err.message : err}`);
  }

  async function writeOnce() {
    let body;
    try {
      body = JSON.stringify(snapshot());
    } catch (err) {
      reportError(err);
      return;
    }
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, body, 'utf8');
      await fsp.rename(tmp, target);
      writes += 1;
      lastError = null;
      lastErrorCode = null;
    } catch (err) {
      reportError(err);
    }
  }

  function drain() {
    if (inflight) return inflight;
    if (!dirty) return Promise.resolve();
    dirty = false;
    inflight = writeOnce().finally(() => {
      inflight = null;
      if (dirty && !scheduled) schedule();
    });
    return inflight;
  }

  function schedule() {
    if (!target) return;
    dirty = true;
    if (scheduled || inflight) return;
    scheduled = true;
    timer = setTimeout(() => {
      scheduled = false;
      timer = null;
      drain();
    }, 0);
    if (timer.unref) timer.unref();
  }

  async function flush() {
    if (!target) return;
    if (scheduled) {
      clearTimeout(timer);
      timer = null;
      scheduled = false;
    }
    for (;;) {
      if (inflight) { await inflight; continue; }
      if (dirty) { await drain(); continue; }
      break;
    }
  }

  return {
    persist: schedule,
    flush,
    get pending() { return dirty || Boolean(inflight) || scheduled; },
    get writes() { return writes; },
    get lastError() { return lastError; },
    get lastErrorCode() { return lastErrorCode; },
  };
}