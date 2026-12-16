import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createStunServer, parseBindingRequest, buildBindingRequest, buildBindingSuccess, parseResponse, xorMappedAddress, runSelfTest } from '../src/stun/stun-server.js';
import crypto from 'node:crypto';

test('parseBindingRequest accepts valid requests and rejects junk', () => {
  const req = buildBindingRequest(crypto.randomBytes(12));
  assert.ok(parseBindingRequest(req));
  assert.equal(parseBindingRequest(Buffer.alloc(10)), null);
  assert.equal(parseBindingRequest(Buffer.alloc(20)), null);
  const badLen = Buffer.from(req); badLen.writeUInt16BE(8, 2); // claims 8 bytes of attrs but has none
  assert.equal(parseBindingRequest(badLen), null);
  const badType = Buffer.from(req); badType.writeUInt16BE(0x0011, 0);
  assert.equal(parseBindingRequest(badType), null);
});

test('xorMappedAddress + parseResponse round-trip for IPv4 and IPv6', () => {
  const tx = crypto.randomBytes(12);
  const v4 = xorMappedAddress('203.0.113.7', 51234, tx);
  assert.equal(v4.length, 8);
  const v6 = xorMappedAddress('2001:db8::1', 51234, tx);
  assert.equal(v6.length, 20);
  const resp = buildBindingSuccess('198.51.100.9', 40000, tx);
  const parsed = parseResponse(resp);
  assert.equal(parsed.type, 0x0101);
  assert.deepEqual(parsed.xorMapped, { family: 4, port: 40000, address: '198.51.100.9' });
  assert.deepEqual(parsed.mapped, { family: 4, port: 40000, address: '198.51.100.9' });
  assert.ok(parsed.transactionId.equals(tx));
});

test('STUN server IPv4 self-test: binds ephemeral port, replies with client mapping', async () => {
  const res = await runSelfTest({ port: 0, family: 4 });
  assert.equal(res.ok, true);
  assert.equal(res.mapped.family, 4);
  assert.equal(res.mapped.address, '127.0.0.1');
  assert.equal(res.mapped.port, res.localPort);
});

test('STUN server ignores non-binding packets and honors per-IP rate limit', async () => {
  const srv = await createStunServer({ host: '127.0.0.1', port: 0, family: 4, maxPerSecPerIp: 2 });
  try {
    const dgram = await import('node:dgram');
    const client = dgram.createSocket('udp4');
    await new Promise((r) => client.bind(0, '127.0.0.1', r));
    const tx = crypto.randomBytes(12);
    const req = buildBindingRequest(tx);
    const replies = [];
    client.on('message', (msg) => replies.push(msg));
    for (let i = 0; i < 5; i += 1) {
      client.send(Buffer.from('junk'), srv.port, '127.0.0.1');
      client.send(req, srv.port, '127.0.0.1');
    }
    await new Promise((r) => setTimeout(r, 300));
    client.close();
    assert.ok(srv.stats.ignored >= 5);
    assert.equal(srv.stats.replied, 2);
    assert.ok(srv.stats.rateLimited >= 3);
    assert.equal(replies.length, 2);
  } finally {
    srv.close();
  }
});

test('STUN IPv6 self-test works when loopback IPv6 is available', async (t) => {
  try {
    const res = await runSelfTest({ port: 0, family: 6 });
    assert.equal(res.mapped.family, 6);
  } catch (err) {
    if (err && (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')) { t.skip('IPv6 loopback unavailable'); return; }
    throw err;
  }
});

test('STUN --family 6 defaults to :: (no EINVAL regression)', async (t) => {
  try {
    const srv = await createStunServer({ port: 0, family: 6, maxPerSecPerIp: 0 });
    assert.equal(srv.host, '::');
    srv.close();
  } catch (err) {
    if (err && (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')) { t.skip('IPv6 unavailable'); return; }
    throw err;
  }
});