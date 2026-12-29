import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient, ApiError } from '../public/js/net/api.js';

/** Minimal fetch Response stub: only what ApiClient.request() touches. */
function stubResponse({ ok = true, status = 200, statusText = 'OK', body = '', headers = {} } = {}) {
  return {
    ok,
    status,
    statusText,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => body,
  };
}

async function withFetch(stub, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try { return await fn(); } finally { globalThis.fetch = original; }
}

test('ApiClient throws INVALID_RESPONSE when a 2xx body is not JSON (static SPA fallback)', async () => {
  // A static host answers /api/* with index.html (200, text/html) when apiBase is empty or
  // points at the wrong origin. That used to be handed to callers as null, which crashed
  // with "Cannot read properties of null (reading 'rooms')".
  const client = new ApiClient({ base: 'https://static.example' });
  await withFetch(async () => stubResponse({ body: '<!doctype html><html><body>app</body></html>' }), async () => {
    await assert.rejects(
      () => client.listRooms(),
      (err) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, 'INVALID_RESPONSE');
        assert.match(err.message, /apiBase/);
        return true;
      },
    );
  });
});

test('ApiClient throws INVALID_RESPONSE for an empty 2xx body', async () => {
  const client = new ApiClient({ base: 'https://static.example' });
  await withFetch(async () => stubResponse({ body: '' }), async () => {
    await assert.rejects(() => client.listRooms(), (err) => {
      assert.equal(err.code, 'INVALID_RESPONSE');
      return true;
    });
  });
});

test('ApiClient throws INVALID_RESPONSE when the 2xx body is the JSON literal null', async () => {
  const client = new ApiClient({ base: 'https://static.example' });
  await withFetch(async () => stubResponse({ body: 'null' }), async () => {
    await assert.rejects(() => client.listRooms(), (err) => {
      assert.equal(err.code, 'INVALID_RESPONSE');
      return true;
    });
  });
});

test('ApiClient still parses a JSON 2xx body into an object', async () => {
  const client = new ApiClient({ base: 'https://api.example' });
  const body = JSON.stringify({ ok: true, rooms: [{ id: 'ABC123' }], maxPeers: 8 });
  await withFetch(async () => stubResponse({ body }), async () => {
    const data = await client.listRooms();
    assert.equal(data.ok, true);
    assert.equal(data.rooms[0].id, 'ABC123');
  });
});

test('ApiClient maps a JSON error body to the server error code and keeps Retry-After', async () => {
  const client = new ApiClient({ base: 'https://api.example' });
  const body = JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } });
  await withFetch(async () => stubResponse({
    ok: false,
    status: 429,
    statusText: 'Too Many Requests',
    body,
    headers: { 'retry-after': '7' },
  }), async () => {
    await assert.rejects(() => client.listRooms(), (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 429);
      assert.equal(err.code, 'RATE_LIMITED');
      assert.equal(err.message, 'slow down');
      assert.equal(err.retryAfterSec, 7);
      return true;
    });
  });
});

test('ApiClient reports transport failures as NETWORK', async () => {
  const client = new ApiClient({ base: 'https://api.example' });
  await withFetch(async () => { throw new TypeError('fetch failed'); }, async () => {
    await assert.rejects(() => client.listRooms(), (err) => {
      assert.equal(err.code, 'NETWORK');
      return true;
    });
  });
});
