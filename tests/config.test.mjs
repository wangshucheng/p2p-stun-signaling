import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig, applyEnv, deepMerge, validateConfig, PROJECT_ROOT } from '../src/server/config.js';

test('loadConfig loads and validates defaults', () => {
  const cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  assert.equal(cfg.server.port, 8000);
  assert.equal(cfg.limits.maxPeersPerRoom, 8);
  assert.ok(Array.isArray(cfg.ice.stunUrls) && cfg.ice.stunUrls.length > 0);
  assert.equal(cfg.rateLimit.enabled, true);
  assert.deepEqual(cfg.server.cors.allowedOrigins, ['https://wangshucheng.github.io', 'https://7yhxzikn4xk53.space.mcode.cn']);
});

test('deepMerge merges nested objects and replaces arrays', () => {
  const a = { x: { a: 1, b: 2 }, list: [1, 2] };
  const b = { x: { b: 3 }, list: [9] };
  assert.deepEqual(deepMerge(a, b), { x: { a: 1, b: 3 }, list: [9] });
});

test('env overrides apply for ports, secrets, lists, TURN', () => {
  const cfg = applyEnv(loadConfig({ env: {}, cwd: PROJECT_ROOT }), {
    P2P_PORT: '9090',
    P2P_SECRET: 'super-secret-value',
    P2P_STUN_URLS: 'stun:a:3478, stun:b:3478',
    P2P_TURN_URLS: 'turn:relay.example:3478?transport=udp',
    P2P_TURN_SECRET: 'turn-secret-123',
    P2P_TURN_TTL_SEC: '600',
    P2P_CORS_ORIGINS: 'https://a.example,https://b.example',
    P2P_RATE_LIMIT: 'false',
    P2P_MAX_PEERS: '4',
  });
  assert.equal(cfg.server.port, 9090);
  assert.equal(cfg.server.secret, 'super-secret-value');
  assert.deepEqual(cfg.ice.stunUrls, ['stun:a:3478', 'stun:b:3478']);
  assert.deepEqual(cfg.ice.turn.urls, ['turn:relay.example:3478?transport=udp']);
  assert.equal(cfg.ice.turn.secret, 'turn-secret-123');
  assert.equal(cfg.ice.turn.ttlSec, 600);
  assert.deepEqual(cfg.server.cors.allowedOrigins, [
    'https://wangshucheng.github.io',
    'https://7yhxzikn4xk53.space.mcode.cn',
    'https://a.example',
    'https://b.example',
  ]);
  assert.equal(cfg.rateLimit.enabled, false);
  assert.equal(cfg.limits.maxPeersPerRoom, 4);
});

test('P2P_CORS_ORIGINS unions with the configured origins and never drops them', () => {
  const base = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  // A stale env var naming only one origin must not remove the other default.
  const cfg = applyEnv(base, { P2P_CORS_ORIGINS: 'https://wangshucheng.github.io' });
  assert.ok(cfg.server.cors.allowedOrigins.includes('https://wangshucheng.github.io'));
  assert.ok(cfg.server.cors.allowedOrigins.includes('https://7yhxzikn4xk53.space.mcode.cn'));
  // Duplicates collapse, order is stable.
  const dup = applyEnv(base, { P2P_CORS_ORIGINS: 'https://a.example,https://a.example' });
  assert.deepEqual(dup.server.cors.allowedOrigins, [
    'https://wangshucheng.github.io',
    'https://7yhxzikn4xk53.space.mcode.cn',
    'https://a.example',
  ]);
  // An empty value leaves the configured list untouched.
  const empty = applyEnv(base, { P2P_CORS_ORIGINS: '' });
  assert.deepEqual(empty.server.cors.allowedOrigins, base.server.cors.allowedOrigins);
});

test('local.json and P2P_CONFIG file are layered between defaults and env', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-cfg-'));
  fs.mkdirSync(path.join(dir, 'config'));
  fs.writeFileSync(path.join(dir, 'config', 'local.json'), JSON.stringify({ server: { port: 8111 } }));
  const prod = path.join(dir, 'prod.json');
  fs.writeFileSync(prod, JSON.stringify({ server: { port: 8222, host: '127.0.0.1' } }));
  const cfg = loadConfig({ env: { P2P_CONFIG: prod }, cwd: dir });
  assert.equal(cfg.server.port, 8222);
  assert.equal(cfg.server.host, '127.0.0.1');
  const cfg2 = loadConfig({ env: { P2P_PORT: '8333' }, cwd: dir });
  assert.equal(cfg2.server.port, 8333);
});

test('validateConfig rejects invalid values', () => {
  const cfg = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg.limits.maxPeersPerRoom = 99;
  assert.throws(() => validateConfig(cfg), /maxPeersPerRoom/);
  const cfg2 = loadConfig({ env: {}, cwd: PROJECT_ROOT });
  cfg2.rateLimit.join.capacity = 0;
  assert.throws(() => validateConfig(cfg2), /rateLimit\.join\.capacity/);
});