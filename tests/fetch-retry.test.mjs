import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  fetchWithRetry, isTransientConnectError, errorCodeChain,
} from './chain-helpers.mjs';

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** A loopback port with nothing listening, plus the real error fetch produces for it. */
async function fetchClosedPort() {
  for (let i = 0; i < 20; i += 1) {
    const probe = net.createServer();
    const port = await listen(probe);
    await close(probe);
    try {
      await fetch(`http://127.0.0.1:${port}/health`);
    } catch (err) {
      // Under heavy parallel test load the just-released ephemeral port can be
      // re-bound by another suite (or the stack can surface a transient socket
      // error); only accept a clean connect-refused probe and retry otherwise.
      if (errorCodeChain(err).includes('ECONNREFUSED')) return { port, err };
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('could not observe a closed loopback port');
}

test('isTransientConnectError accepts only fetch TypeErrors with a connect-phase cause', () => {
  const withCause = (code) => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('socket'), { code }),
  });
  assert.equal(isTransientConnectError(withCause('ECONNREFUSED')), true);
  assert.equal(isTransientConnectError(withCause('ECONNRESET')), true);
  assert.equal(isTransientConnectError(withCause('UND_ERR_SOCKET')), true);

  const nested = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('mid'), {
      cause: Object.assign(new Error('deep'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    }),
  });
  assert.equal(isTransientConnectError(nested), true);
  assert.deepEqual(errorCodeChain(nested), ['UND_ERR_CONNECT_TIMEOUT']);

  const aggregate = Object.assign(new TypeError('fetch failed'), {
    cause: new AggregateError([Object.assign(new Error('a'), { code: 'ETIMEDOUT' })], 'all failed'),
  });
  assert.equal(isTransientConnectError(aggregate), true);
  assert.deepEqual(errorCodeChain(aggregate), ['ETIMEDOUT']);

  assert.equal(isTransientConnectError(withCause('ERR_INVALID_ARG_TYPE')), false);
  assert.equal(isTransientConnectError(new TypeError('fetch failed')), false);
  assert.equal(isTransientConnectError(new Error('boom')), false);
  assert.equal(isTransientConnectError(null), false);
});

test('a real fetch to a closed loopback port is transient, and exhaustion keeps the socket code', async () => {
  const { port, err: realErr } = await fetchClosedPort();
  assert.equal(isTransientConnectError(realErr), true,
    `unexpected cause chain: ${errorCodeChain(realErr).join(', ') || '(none)'} — ${realErr.cause && realErr.cause.message}`);
  assert.ok(errorCodeChain(realErr).includes('ECONNREFUSED'), `codes: ${errorCodeChain(realErr).join(',')}`);

  const attempts = [];
  await assert.rejects(
    fetchWithRetry(`http://127.0.0.1:${port}/health`, undefined, {
      retries: 2, delayMs: 1, onRetry: (n) => attempts.push(n),
    }),
    (err) => {
      assert.equal(err.code, 'ECONNREFUSED');
      assert.match(err.message, /failed after 3 attempt\(s\) \[.*ECONNREFUSED/);
      assert.equal(isTransientConnectError(err.cause), true);
      return true;
    },
  );
  assert.deepEqual(attempts, [1, 2]);
});

test('fetchWithRetry retries a transient failure and returns the successful response', async () => {
  const { err: realErr } = await fetchClosedPort();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (calls.length < 3) throw realErr;
    return { status: 200, ok: true };
  };
  const retriedAt = [];
  const res = await fetchWithRetry('http://ledger.test/accounts', { method: 'POST', body: '{}' }, {
    retries: 3, fetchImpl, onRetry: (attempt) => retriedAt.push(attempt),
  });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 3);
  assert.deepEqual(retriedAt, [1, 2]);
  assert.equal(calls[2].init.method, 'POST');
  assert.equal(calls[2].init.body, '{}');
});

test('an HTTP error response is returned as-is and never retried', async () => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"ok":false}');
  });
  const port = await listen(server);
  try {
    let retried = 0;
    const res = await fetchWithRetry(`http://127.0.0.1:${port}/accounts`, undefined, {
      onRetry: () => { retried += 1; },
    });
    assert.equal(res.status, 500);
    assert.equal(requests, 1);
    assert.equal(retried, 0);
  } finally {
    await close(server);
  }
});

test('non-transient errors are not retried, and retries 0 means a single attempt', async () => {
  const plain = new Error('boom');
  let calls = 0;
  await assert.rejects(
    fetchWithRetry('http://ledger.test/x', undefined, {
      fetchImpl: async () => { calls += 1; throw plain; }, retries: 5, delayMs: 1,
    }),
    (err) => err === plain,
  );
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(
    fetchWithRetry('http://ledger.test/x', undefined, {
      fetchImpl: async () => { calls += 1; throw new TypeError('fetch failed'); }, retries: 5, delayMs: 1,
    }),
    /failed after 1 attempt\(s\)$/,
  );
  assert.equal(calls, 1);

  const transient = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
  });
  calls = 0;
  await assert.rejects(
    fetchWithRetry('http://ledger.test/x', undefined, {
      fetchImpl: async () => { calls += 1; throw transient; }, retries: 0, delayMs: 1,
    }),
    /failed after 1 attempt\(s\) \[ECONNREFUSED\]$/,
  );
  assert.equal(calls, 1);
});

test('delayMs 0 retries on the microtask queue, before any timer turn', async () => {
  const transient = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
  });
  let calls = 0;
  let timerFired = false;
  const pending = fetchWithRetry('http://ledger.test/x', undefined, {
    retries: 1, delayMs: 0,
    fetchImpl: async () => { calls += 1; if (calls === 1) throw transient; return { status: 200 }; },
  });
  setTimeout(() => { timerFired = true; }, 0);
  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.equal(timerFired, false, 'retry waited for a timer turn; cluster.run tick loops would give up first');
});