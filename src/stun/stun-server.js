#!/usr/bin/env node
/**
 * Minimal STUN server (RFC 5389 binding) over UDP, zero dependencies.
 *
 *   node src/stun/stun-server.js [--port 3478] [--host 0.0.0.0] [--family 4|6]
 *                                [--max-rate 50] [--self-test]
 *
 * STUN needs a reachable public UDP port (VM / host networking / port mapping).
 * No authentication, no TURN relay, no RESPONSE-PORT — a public discovery server
 * for WebRTC ICE only, with optional per-IP rate limiting against amplification.
 */
import dgram from 'node:dgram';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const MAGIC_COOKIE = 0x2112a442;
export const BINDING_REQUEST = 0x0001;
export const BINDING_SUCCESS = 0x0101;
export const BINDING_ERROR = 0x0111;
const ATTR_MAPPED_ADDRESS = 0x0001;
const ATTR_ERROR_CODE = 0x0009;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const ATTR_SOFTWARE = 0x8022;
const SOFTWARE = Buffer.from('pummel-p2p-mini-stun/2.0', 'utf8');

export function parseArgs(argv) {
  const opts = { port: 3478, host: null, family: 4, selfTest: false, maxRate: 50 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') opts.port = Number(argv[++i]);
    else if (arg === '--host') opts.host = String(argv[++i]);
    else if (arg === '--family') opts.family = Number(argv[++i]) === 6 ? 6 : 4;
    else if (arg === '--max-rate') opts.maxRate = Number(argv[++i]);
    else if (arg === '--self-test') opts.selfTest = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node src/stun/stun-server.js [--port 3478] [--host 0.0.0.0] [--family 4|6] [--max-rate 50] [--self-test]');
      process.exit(0);
    }
  }
  if (opts.maxRate === 0) opts.maxRate = 0; // 0 disables rate limiting
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) throw new Error('invalid --port');
  if (!Number.isFinite(opts.maxRate) || opts.maxRate < 0) throw new Error('invalid --max-rate');
  if (opts.host === null) opts.host = opts.family === 6 ? '::' : '0.0.0.0';
  return opts;
}

function buildAttribute(type, value) {
  const padLen = (4 - (value.length % 4)) % 4;
  const attr = Buffer.alloc(4 + value.length + padLen);
  attr.writeUInt16BE(type, 0);
  attr.writeUInt16BE(value.length, 2);
  value.copy(attr, 4);
  return attr;
}

function ipv4ToBuffer(ip) {
  return Buffer.from(ip.split('.').map((part) => Number(part) & 0xff));
}

function expandIpv6(address) {
  let text = String(address);
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (text.startsWith('::ffff:') && net.isIPv4(text.slice(7))) {
    const v4 = ipv4ToBuffer(text.slice(7));
    return [0, 0, 0, 0, 0, 0, (v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
  }
  const parts = text.split('::');
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
  const zeros = new Array(Math.max(0, 8 - head.length - tail.length)).fill('0');
  return head.concat(zeros, tail).map((g) => parseInt(g || '0', 16) & 0xffff);
}

function ipv6ToBuffer(address) {
  const buf = Buffer.alloc(16);
  expandIpv6(address).forEach((group, i) => buf.writeUInt16BE(group, i * 2));
  return buf;
}

/** Build XOR-MAPPED-ADDRESS (IPv4 or IPv6) per RFC 5389 section 15.2. */
export function xorMappedAddress(address, port, transactionId) {
  const v4 = net.isIP(address) === 4;
  const cookie = Buffer.alloc(4);
  cookie.writeUInt32BE(MAGIC_COOKIE, 0);
  const xorKey = v4 ? cookie : Buffer.concat([cookie, transactionId]);
  const raw = v4 ? ipv4ToBuffer(address) : ipv6ToBuffer(address);
  const xored = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i += 1) xored[i] = raw[i] ^ xorKey[i % xorKey.length];
  const value = Buffer.alloc(4 + xored.length);
  value.writeUInt8(0, 0);
  value.writeUInt8(v4 ? 0x01 : 0x02, 1);
  value.writeUInt16BE((port & 0xffff) ^ (MAGIC_COOKIE >>> 16), 2);
  xored.copy(value, 4);
  return value;
}

/** Build MAPPED-ADDRESS (unobfuscated) for legacy clients. */
export function mappedAddress(address, port) {
  const v4 = net.isIP(address) === 4;
  const raw = v4 ? ipv4ToBuffer(address) : ipv6ToBuffer(address);
  const value = Buffer.alloc(4 + raw.length);
  value.writeUInt8(0, 0);
  value.writeUInt8(v4 ? 0x01 : 0x02, 1);
  value.writeUInt16BE(port & 0xffff, 2);
  raw.copy(value, 4);
  return value;
}

/** Validate a STUN binding request; returns null for anything else. */
export function parseBindingRequest(msg) {
  if (!Buffer.isBuffer(msg) || msg.length < 20) return null;
  const type = msg.readUInt16BE(0);
  const length = msg.readUInt16BE(2);
  const cookie = msg.readUInt32BE(4);
  if (type !== BINDING_REQUEST || cookie !== MAGIC_COOKIE) return null;
  if (length % 4 !== 0) return null;
  if (msg.length < 20 + length) return null;
  return { transactionId: msg.subarray(8, 20), length };
}

export function buildBindingSuccess(address, port, transactionId) {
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

/** Parse a binding success / error response (used by tests and self-test). */
export function parseResponse(msg) {
  if (!Buffer.isBuffer(msg) || msg.length < 20) return null;
  const type = msg.readUInt16BE(0);
  const length = msg.readUInt16BE(2);
  if (msg.readUInt32BE(4) !== MAGIC_COOKIE || msg.length < 20 + length) return null;
  const result = { type, transactionId: msg.subarray(8, 20), xorMapped: null, mapped: null, errorCode: null };
  let off = 20;
  const end = 20 + length;
  while (off + 4 <= end) {
    const attrType = msg.readUInt16BE(off);
    const attrLen = msg.readUInt16BE(off + 2);
    const val = msg.subarray(off + 4, off + 4 + attrLen);
    if (attrType === ATTR_XOR_MAPPED_ADDRESS && val.length >= 8) {
      const fam = val.readUInt8(1);
      const port = val.readUInt16BE(2) ^ (MAGIC_COOKIE >>> 16);
      if (fam === 0x01) {
        const x = Buffer.from(val.subarray(4, 8));
        const cookie = Buffer.alloc(4); cookie.writeUInt32BE(MAGIC_COOKIE, 0);
        for (let i = 0; i < 4; i += 1) x[i] ^= cookie[i];
        result.xorMapped = { family: 4, port, address: [...x].join('.') };
      } else if (fam === 0x02 && val.length >= 20) {
        const x = Buffer.from(val.subarray(4, 20));
        const cookie = Buffer.alloc(4); cookie.writeUInt32BE(MAGIC_COOKIE, 0);
        const key = Buffer.concat([cookie, result.transactionId]);
        for (let i = 0; i < 16; i += 1) x[i] ^= key[i % key.length];
        const groups = [];
        for (let i = 0; i < 16; i += 2) groups.push(x.readUInt16BE(i).toString(16));
        result.xorMapped = { family: 6, port, address: groups.join(':') };
      }
    } else if (attrType === ATTR_MAPPED_ADDRESS && val.length >= 8) {
      const fam = val.readUInt8(1);
      const port = val.readUInt16BE(2);
      if (fam === 0x01) result.mapped = { family: 4, port, address: [...val.subarray(4, 8)].join('.') };
    } else if (attrType === ATTR_ERROR_CODE && val.length >= 4) {
      result.errorCode = val.readUInt8(2) * 100 + val.readUInt8(3);
    }
    off += 4 + attrLen + ((4 - (attrLen % 4)) % 4);
  }
  return result;
}

/**
 * Start a STUN UDP server. Returns { socket, port, host, family, stats, close() }.
 */
/** Bounded per-IP token bucket limiter for the STUN server (exported for unit tests). */
export function createStunRateLimiter({ maxPerSecPerIp = 50, maxBuckets = 65536, now = () => Date.now() } = {}) {
  const buckets = new Map(); // ip -> { tokens, updatedAt }
  const bucketCap = Number.isFinite(Number(maxBuckets)) && Number(maxBuckets) > 0 ? Math.floor(Number(maxBuckets)) : 65536;
  let lastOverflowAt = 0;
  let overflowCount = 0;
  function prune(idleMs = 60000) {
    const t = now();
    for (const [ip, b] of buckets) if (t - b.updatedAt > idleMs) buckets.delete(ip);
  }
  function allow(ip) {
    if (!maxPerSecPerIp || maxPerSecPerIp <= 0) return true;
    const t = now();
    let b = buckets.get(ip);
    if (!b) {
      if (buckets.size >= bucketCap) {
        prune();
        if (buckets.size >= bucketCap) {
          if (t - lastOverflowAt > 1000) { overflowCount += 1; lastOverflowAt = t; }
          return false;
        }
      }
      b = { tokens: maxPerSecPerIp, updatedAt: t };
      buckets.set(ip, b);
    }
    const elapsed = Math.max(0, (t - b.updatedAt) / 1000);
    b.tokens = Math.min(maxPerSecPerIp, b.tokens + elapsed * maxPerSecPerIp);
    b.updatedAt = t;
    if (b.tokens >= 1) { b.tokens -= 1; return true; }
    return false;
  }
  return {
    allow, prune,
    get size() { return buckets.size; },
    get overflowCount() { return overflowCount; },
  };
}

/**
 * Start a STUN UDP server. Returns { socket, port, host, family, stats, close() }.
 */
export function createStunServer({ host, port = 3478, family = 4, maxPerSecPerIp = 50, maxBuckets = 65536, logger = null } = {}) {
  const bindHost = host || (family === 6 ? '::' : '0.0.0.0');
  const socket = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
  const stats = { requests: 0, replied: 0, ignored: 0, rateLimited: 0, sendErrors: 0, bucketOverflow: 0 };
  const limiter = createStunRateLimiter({ maxPerSecPerIp, maxBuckets });
  let lastOverflowSnapshot = 0;

  const sweepTimer = setInterval(() => {
    limiter.prune();
  }, 30000);
  if (sweepTimer.unref) sweepTimer.unref();

  socket.on('message', (msg, rinfo) => {
    stats.requests += 1;
    const request = parseBindingRequest(msg);
    if (!request) { stats.ignored += 1; return; }
    if (!limiter.allow(rinfo.address)) {
      stats.rateLimited += 1;
      if (limiter.overflowCount !== lastOverflowSnapshot) {
        stats.bucketOverflow += limiter.overflowCount - lastOverflowSnapshot;
        lastOverflowSnapshot = limiter.overflowCount;
      }
      return;
    }
    const reply = buildBindingSuccess(rinfo.address, rinfo.port, request.transactionId);
    socket.send(reply, rinfo.port, rinfo.address, (err) => {
      if (err) stats.sendErrors += 1;
      else { stats.replied += 1; if (logger) logger.debug(`stun reply -> ${rinfo.address}:${rinfo.port}`); }
    });
  });

  return new Promise((resolve, reject) => {
    const onBindError = (err) => { clearInterval(sweepTimer); socket.close(); reject(err); };
    socket.once('error', onBindError);
    socket.bind(port, bindHost, () => {
      socket.removeListener('error', onBindError);
      socket.on('error', (err) => { if (logger) logger.error('stun socket error:', err.message); });
      const addr = socket.address();
      resolve({
        socket, port: addr.port, host: bindHost, family, stats,
        close: () => { clearInterval(sweepTimer); try { socket.close(); } catch { /* ignore */ } },
      });
    });
  });
}

export function buildBindingRequest(transactionId) {
  const req = Buffer.alloc(20);
  req.writeUInt16BE(BINDING_REQUEST, 0);
  req.writeUInt16BE(0, 2);
  req.writeUInt32BE(MAGIC_COOKIE, 4);
  transactionId.copy(req, 8);
  return req;
}

/** Send one binding request to host:port and resolve the parsed response. */
export function sendBindingRequest({ host, port, family = 4, timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    const client = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
    const transactionId = crypto.randomBytes(12);
    const req = buildBindingRequest(transactionId);
    let localPort = null;
    const timer = setTimeout(() => { client.close(); reject(new Error(`stun request timeout to ${host}:${port}`)); }, timeoutMs);
    client.on('message', (msg) => {
      const parsed = parseResponse(msg);
      if (!parsed || !parsed.transactionId.equals(transactionId)) return;
      clearTimeout(timer);
      client.close();
      resolve({ response: parsed, localPort });
    });
    client.on('error', (err) => { clearTimeout(timer); client.close(); reject(err); });
    client.bind(0, family === 6 ? '::1' : '127.0.0.1', () => {
      localPort = client.address().port;
      client.send(req, port, host, (err) => { if (err) { clearTimeout(timer); client.close(); reject(err); } });
    });
  });
}

export async function runSelfTest({ port = 0, family = 4, host } = {}) {
  const loopHost = host || (family === 6 ? '::1' : '127.0.0.1');
  const srv = await createStunServer({ host: loopHost, port, family, maxPerSecPerIp: 0 });
  try {
    const { response, localPort } = await sendBindingRequest({ host: loopHost, port: srv.port, family, timeoutMs: 2000 });
    if (response.type !== BINDING_SUCCESS) throw new Error(`unexpected response type 0x${response.type.toString(16)}`);
    if (!response.xorMapped) throw new Error('missing XOR-MAPPED-ADDRESS');
    if (response.xorMapped.port !== localPort) throw new Error(`mapped port ${response.xorMapped.port} !== client port ${localPort}`);
    if (family === 4 && response.xorMapped.address !== '127.0.0.1') throw new Error(`unexpected mapped ip ${response.xorMapped.address}`);
    return { ok: true, mapped: response.xorMapped, localPort, serverPort: srv.port };
  } finally {
    srv.close();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  (async () => {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.selfTest) {
      try {
        const res = await runSelfTest({ port: 0, family: opts.family });
        console.log(`self-test OK: family ${res.mapped.family}, mapped ${res.mapped.address}:${res.mapped.port} (client port ${res.localPort})`);
        process.exit(0);
      } catch (err) {
        console.error('self-test FAILED:', err.message);
        process.exit(1);
      }
    }
    const srv = await createStunServer({ host: opts.host, port: opts.port, family: opts.family, maxPerSecPerIp: opts.maxRate });
    console.log(`stun server listening on udp ${srv.host}:${srv.port} (family ${srv.family}, rate limit ${opts.maxRate || 'off'}/s/ip)`);
    console.log(`use in browser: { urls: ["stun:<public-ip>:${srv.port}"] }`);
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { srv.close(); process.exit(0); });
  })().catch((err) => { console.error('stun server error:', err.message); process.exit(1); });
}