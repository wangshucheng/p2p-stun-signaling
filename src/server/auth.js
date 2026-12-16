import crypto from 'node:crypto';

export const TOKEN_VERSION = 'v1';
const B64U = 'base64url';

function sign(data, secret) {
  return crypto.createHmac('sha256', secret).update(data).digest(B64U);
}

/**
 * Sign a compact HMAC token: v1.<base64url payload>.<base64url signature>
 * payload: { sub: peerId, room: roomId, playerId, name, iat, exp }
 */
export function signToken(secret, payload, ttlSec, nowMs = Date.now()) {
  if (!secret || String(secret).length < 8) throw new Error('signToken: secret too short');
  const iat = Math.floor(nowMs / 1000);
  const body = { ...payload, iat, exp: iat + ttlSec };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString(B64U);
  const head = `${TOKEN_VERSION}.${encoded}`;
  return `${head}.${sign(head, secret)}`;
}

/** Verify token signature + expiry. Returns payload or null. */
export function verifyToken(secret, token, nowMs = Date.now()) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return null;
  const head = `${parts[0]}.${parts[1]}`;
  const expected = sign(head, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(parts[2], 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], B64U).toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const nowSec = Math.floor(nowMs / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (typeof payload.sub !== 'string' || typeof payload.room !== 'string') return null;
  return payload;
}

export function bearerFromHeader(header) {
  if (typeof header !== 'string') return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1] : null;
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}