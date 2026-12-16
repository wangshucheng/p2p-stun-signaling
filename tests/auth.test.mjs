import test from 'node:test';
import assert from 'node:assert/strict';
import { signToken, verifyToken, bearerFromHeader, sha256Hex } from '../src/server/auth.js';
import { makeEphemeralTurnCredential, buildIceServers, isTurnConfigured } from '../src/server/turn.js';
import crypto from 'node:crypto';

const SECRET = 'unit-test-secret-0123456789';

test('signToken / verifyToken round-trip', () => {
  const token = signToken(SECRET, { sub: 'p1', room: 'ABC123', playerId: 'pl_abcdefgh', name: 'ann' }, 3600, 1_000_000_000_000);
  const payload = verifyToken(SECRET, token, 1_000_000_000_000 + 1000);
  assert.equal(payload.sub, 'p1');
  assert.equal(payload.room, 'ABC123');
  assert.equal(payload.playerId, 'pl_abcdefgh');
});

test('verifyToken rejects tampering, wrong secret and expiry', () => {
  const now = 1_000_000_000_000;
  const token = signToken(SECRET, { sub: 'p1', room: 'ABC123', playerId: 'pl_abcdefgh' }, 60, now);
  const parts = token.split('.');
  const forged = parts[0] + '.' + Buffer.from(JSON.stringify({ sub: 'p2', room: 'ABC123', exp: 9999999999 })).toString('base64url') + '.' + parts[2];
  assert.equal(verifyToken(SECRET, forged, now), null);
  assert.equal(verifyToken('another-secret-xxxx', token, now), null);
  assert.equal(verifyToken(SECRET, token, now + 61_000), null);
  assert.equal(verifyToken(SECRET, 'garbage', now), null);
  assert.equal(verifyToken(SECRET, '', now), null);
});

test('bearerFromHeader parses Bearer tokens only', () => {
  assert.equal(bearerFromHeader('Bearer abc.def.ghi'), 'abc.def.ghi');
  assert.equal(bearerFromHeader('bearer  xyz '), 'xyz');
  assert.equal(bearerFromHeader('Basic abc'), null);
  assert.equal(bearerFromHeader(undefined), null);
});

test('TURN ephemeral credentials follow coturn use-auth-secret (HMAC-SHA1)', () => {
  const now = 1_700_000_000_000;
  const cred = makeEphemeralTurnCredential('turn-secret-123', 600, 'pl_user1', now);
  const expectedUser = `${Math.floor(now / 1000) + 600}:pl_user1`;
  assert.equal(cred.username, expectedUser);
  const expected = crypto.createHmac('sha1', 'turn-secret-123').update(expectedUser).digest('base64');
  assert.equal(cred.credential, expected);
});

test('buildIceServers exposes STUN and short-lived TURN without leaking secret', () => {
  const base = { stunUrls: ['stun:a:3478'], turn: { urls: [], secret: '', ttlSec: 3600, staticUsername: '', staticCredential: '' } };
  assert.deepEqual(buildIceServers(base, { userId: 'u' }), [{ urls: ['stun:a:3478'] }]);
  assert.equal(isTurnConfigured(base.turn), false);

  const withTurn = { stunUrls: ['stun:a:3478'], turn: { urls: ['turn:t:3478'], secret: 'turn-secret-123', ttlSec: 300, staticUsername: '', staticCredential: '' } };
  assert.equal(isTurnConfigured(withTurn.turn), true);
  const servers = buildIceServers(withTurn, { userId: 'pl_x', nowMs: 1_700_000_000_000 });
  assert.equal(servers.length, 2);
  assert.equal(servers[1].urls[0], 'turn:t:3478');
  assert.match(servers[1].username, /^\d+:pl_x$/);
  assert.ok(!JSON.stringify(servers).includes('turn-secret-123'));

  const staticTurn = { stunUrls: [], turn: { urls: ['turn:t2:3478'], secret: '', staticUsername: 'u1', staticCredential: 'p1' } };
  assert.equal(isTurnConfigured(staticTurn.turn), true);
  assert.deepEqual(buildIceServers(staticTurn, { userId: 'x' }), [{ urls: ['turn:t2:3478'], username: 'u1', credential: 'p1' }]);
});

test('sha256Hex is stable', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});