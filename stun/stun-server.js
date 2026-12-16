'use strict';

/**
 * Minimal STUN server (RFC 5389 binding) over UDP.
 *
 * Usage:
 *   node stun/stun-server.js [--port 3478] [--host 0.0.0.0] [--family 4|6] [--self-test]
 *
 * Notes:
 * - STUN works over UDP, so it must run on a host with a reachable public UDP port
 *   (a VM, a container with host networking, or your own machine behind port mapping).
 *   It cannot run on an HTTP-only hosting platform.
 * - No authentication (short-term/long-term credentials) and no TURN relay are
 *   implemented; this is a public discovery server for WebRTC ICE only.
 */

const dgram = require('dgram');

const MAGIC_COOKIE = 0x2112a442;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const ATTR_MAPPED_ADDRESS = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const ATTR_SOFTWARE = 0x8022;
const SOFTWARE = Buffer.from('node-mini-stun/1.0', 'utf8');

function parseArgs(argv) {
  const opts = { port: 3478, host: '0.0.0.0', family: 4, selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') opts.port = Number(argv[++i]);
    else if (arg === '--host') opts.host = String(argv[++i]);
    else if (arg === '--family') opts.family = Number(argv[++i]) === 6 ? 6 : 4;
    else if (arg === '--self-test') opts.selfTest = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node stun/stun-server.js [--port 3478] [--host 0.0.0.0] [--family 4|6] [--self-test]');
      process.exit(0);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error('invalid --port');
  }
  return opts;
}

function buildAttribute(type, value) {
  const attr = Buffer.alloc(4 + value.length + ((4 - (value.length % 4)) % 4));
  attr.writeUInt16BE(type, 0);
  attr.writeUInt16BE(value.length, 2);
  value.copy(attr, 4);
  return attr;
}

function ipv4ToBuffer(ip) {
  return Buffer.from(ip.split('.').map((part) => Number(part) & 0xff));
}

/** Build XOR-MAPPED-ADDRESS (IPv4 or IPv6) per RFC 5389 section 15.2. */
function xorMappedAddress(address, port, transactionId) {
  const isV4 = !address.includes(':') && !(address === '::1');
  const cookie = Buffer.alloc(4);
  cookie.writeUInt32BE(MAGIC_COOKIE, 0);
  const xorKey = isV4 ? cookie : Buffer.concat([cookie, transactionId]);
  const raw = isV4 ? ipv4ToBuffer(address) : ipv6ToBuffer(address);
  const xored = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i += 1) xored[i] = raw[i] ^ xorKey[i % xorKey.length];

  const value = Buffer.alloc(4 + xored.length);
  value.writeUInt8(0, 0);
  value.writeUInt8(isV4 ? 0x01 : 0x02, 1);
  value.writeUInt16BE(port ^ (MAGIC_COOKIE >>> 16), 2);
  xored.copy(value, 4);
  return value;
}

/** Build MAPPED-ADDRESS (unobfuscated) for legacy clients. */
function mappedAddress(address, port) {
  const isV4 = !address.includes(':') && !(address === '::1');
  const raw = isV4 ? ipv4ToBuffer(address) : ipv6ToBuffer(address);
  const value = Buffer.alloc(4 + raw.length);
  value.writeUInt8(0, 0);
  value.writeUInt8(isV4 ? 0x01 : 0x02, 1);
  value.writeUInt16BE(port, 2);
  raw.copy(value, 4);
  return value;
}

function ipv6ToBuffer(address) {
  const expanded = expandIpv6(address);
  const buf = Buffer.alloc(16);
  expanded.forEach((group, index) => buf.writeUInt16BE(group, index * 2));
  return buf;
}

function expandIpv6(address) {
  let text = address;
  const zoneIndex = text.indexOf('%');
  if (zoneIndex !== -1) text = text.slice(0, zoneIndex);
  const parts = text.split('::');
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
  const zeros = new Array(8 - head.length - tail.length).fill('0');
  return head.concat(zeros, tail).map((group) => parseInt(group || '0', 16));
}

/** Parse the message header; returns null for anything that is not a STUN binding request. */
function parseBindingRequest(msg) {
  if (msg.length < 20) return null;
  const type = msg.readUInt16BE(0);
  const length = msg.readUInt16BE(2);
  const cookie = msg.readUInt32BE(4);
  if (type !== BINDING_REQUEST) return null;
  if (cookie !== MAGIC_COOKIE) return null;
  if (msg.length < 20 + length) return null;
  return { transactionId: msg.subarray(8, 20), length };
}

function buildBindingSuccess(address, port, transactionId) {
  const attrs = Buffer.concat([
    buildAttribute(ATTR_XOR_MAPPED_ADDRESS, xorMappedAddress(address, port, transactionId)),
    buildAttribute(ATTR_MAPPED_ADDRESS, mappedAddress(address, port)),
    buildAttribute(ATTR_SOFTWARE, SOFTWARE),
  ]);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(BINDING_SUCCESS, 0);
  header.writeUInt16BE(attrs.length, 2);
  header.writeUInt32BE(MAGIC_COOKIE, 4);
  transactionId.copy(header, 8);
  return Buffer.concat([header, attrs]);
}

function startServer(opts) {
  const socket = dgram.createSocket(opts.family === 6 ? 'udp6' : 'udp4');
  let total = 0;

  socket.on('message', (msg, rinfo) => {
    const request = parseBindingRequest(msg);
    if (!request) return;
    const reply = buildBindingSuccess(rinfo.address, rinfo.port, request.transactionId);
    socket.send(reply, rinfo.port, rinfo.address, (err) => {
      if (err) console.error('send failed:', err.message);
    });
    total += 1;
    console.log(
      '[' + new Date().toISOString() + '] binding request #' + total +
      ' from ' + rinfo.address + ':' + rinfo.port + ' -> replied'
    );
  });

  socket.on('error', (err) => {
    console.error('stun server error:', err.message);
    process.exit(1);
  });

  socket.bind(opts.port, opts.host, () => {
    console.log('stun server listening on udp ' + opts.host + ':' + opts.port + ' (family ' + opts.family + ')');
    console.log('use in browser: { urls: ["stun:<public-ip>:' + opts.port + '"] }');
  });

  return socket;
}

function selfTest(opts) {
  const client = dgram.createSocket(opts.family === 6 ? 'udp6' : 'udp4');
  const transactionId = require('crypto').randomBytes(12);
  const request = Buffer.alloc(20);
  request.writeUInt16BE(BINDING_REQUEST, 0);
  request.writeUInt16BE(0, 2);
  request.writeUInt32BE(MAGIC_COOKIE, 4);
  transactionId.copy(request, 8);

  const target = opts.family === 6 ? (opts.host === '0.0.0.0' ? '::1' : opts.host) : '127.0.0.1';
  const timer = setTimeout(() => {
    console.error('self-test timeout: no response from ' + target + ':' + opts.port);
    client.close();
    process.exit(1);
  }, 3000);

  client.on('message', (msg) => {
    clearTimeout(timer);
    const type = msg.readUInt16BE(0);
    const ok = type === BINDING_SUCCESS && msg.readUInt32BE(4) === MAGIC_COOKIE;
    console.log('self-test ' + (ok ? 'OK' : 'unexpected response') + ': binding success, ' + msg.length + ' bytes');
    client.close();
    process.exit(ok ? 0 : 1);
  });

  client.send(request, opts.port, target, (err) => {
    if (err) {
      clearTimeout(timer);
      console.error('self-test send failed:', err.message);
      process.exit(1);
    }
  });
}

const options = parseArgs(process.argv.slice(2));
startServer(options);
if (options.selfTest) {
  setTimeout(() => selfTest(options), 300);
}
