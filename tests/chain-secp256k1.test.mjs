import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  SECP256K1_N,
  SECP256K1_HALF_N,
  sha256,
  hmacSha256,
  parsePrivateKey,
  publicKeyFromPrivate,
  compressedPublicKey,
  uncompressedPublicKey,
  publicKeyToAddress,
  addressFromPrivateKey,
  signDigest,
  signDigestHex,
  splitSignature,
  recoverAddress,
  verifyDigest,
  isCanonicalSignature,
} from '../src/chain/secp256k1.js';
import { bytesToHex, hexToBytes, utf8, concatBytes } from '../src/chain/bytes.js';
import { keccak256 } from '../src/chain/evm-settlement.js';

// Golden vectors below were cross-checked against viem (privateKeyToAccount / sign) and
// node:crypto (sha256 / hmac-sha256); signatures matched viem byte-for-byte (RFC 6979).
const KEY1 = '0x' + '0'.repeat(63) + '1';
const KEY2 = '0x' + '0'.repeat(63) + '2';
const KEY_ANVIL0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const KEY_ANVIL1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const KEY_11 = '0x' + '11'.repeat(32);

// ---------------------------------------------------------------------------
// SHA-256 / HMAC-SHA256
// ---------------------------------------------------------------------------

test('sha256 matches FIPS 180-4 vectors and node:crypto across padding boundaries', () => {
  assert.equal(bytesToHex(sha256(new Uint8Array(0))),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(bytesToHex(sha256(utf8('abc'))),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(bytesToHex(sha256(utf8('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  for (const len of [1, 3, 55, 56, 63, 64, 65, 119, 120, 128, 1000]) {
    const data = new Uint8Array(len).map((_, i) => (i * 13 + 7) & 0xff);
    const ref = crypto.createHash('sha256').update(data).digest('hex');
    assert.equal(bytesToHex(sha256(data)), ref, `sha256 len=${len}`);
  }
  assert.throws(() => sha256('abc'), TypeError);
});

test('hmacSha256 matches RFC 4231 vectors and node:crypto', () => {
  // RFC 4231 test case 1
  assert.equal(bytesToHex(hmacSha256(new Uint8Array(20).fill(0x0b), utf8('Hi There'))),
    'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7');
  // RFC 4231 test case 2
  assert.equal(bytesToHex(hmacSha256(utf8('Jefe'), utf8('what do ya want for nothing?'))),
    '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  for (const [klen, mlen] of [[0, 0], [20, 5], [32, 32], [64, 63], [65, 100], [100, 1]]) {
    const key = new Uint8Array(klen).map((_, i) => (i + 1) & 0xff);
    const msg = new Uint8Array(mlen).map((_, i) => (i * 3 + 2) & 0xff);
    const ref = crypto.createHmac('sha256', key).update(msg).digest('hex');
    assert.equal(bytesToHex(hmacSha256(key, msg)), ref, `hmac key=${klen} msg=${mlen}`);
  }
});

// ---------------------------------------------------------------------------
// Keys & addresses
// ---------------------------------------------------------------------------

test('addresses match well-known secp256k1 test keys (viem cross-checked)', () => {
  assert.equal(addressFromPrivateKey(KEY1), '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
  assert.equal(addressFromPrivateKey(KEY2), '0x2b5ad5c4795c026514f8317c7a215e218dccd6cf');
  assert.equal(addressFromPrivateKey(KEY_ANVIL0), '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266');
  assert.equal(addressFromPrivateKey(KEY_ANVIL1), '0x70997970c51812dc3a010c7d01b50e0d17dc79c8');
  assert.equal(addressFromPrivateKey(KEY_11), '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a');
});

test('public key encodings: 33-byte compressed, 65-byte uncompressed, 64-byte, {x,y}, bigint/Uint8Array keys', () => {
  const unc = uncompressedPublicKey(KEY1);
  assert.equal(unc.length, 65);
  assert.equal(unc[0], 0x04);
  assert.equal(bytesToHex(unc.slice(1, 33)), '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
  assert.equal(bytesToHex(unc.slice(33)), '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8');
  const comp = compressedPublicKey(KEY1);
  assert.equal(comp.length, 33);
  assert.equal(bytesToHex(comp), '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
  // odd-y point compresses with 0x03
  const comp2 = compressedPublicKey(KEY2);
  const unc2 = uncompressedPublicKey(KEY2);
  const y2 = BigInt('0x' + bytesToHex(unc2.slice(33)));
  assert.equal(comp2[0], (y2 & 1n) === 1n ? 0x03 : 0x02);

  const addr = addressFromPrivateKey(KEY1);
  assert.equal(publicKeyToAddress(unc), addr);
  assert.equal(publicKeyToAddress(unc.slice(1)), addr);
  assert.equal(publicKeyToAddress(publicKeyFromPrivate(KEY1)), addr);
  assert.equal(publicKeyToAddress(publicKeyFromPrivate(parsePrivateKey(hexToBytes(KEY1)))), addr);
  assert.equal(publicKeyToAddress(publicKeyFromPrivate(1n)), addr);
});

test('private keys out of range or malformed are rejected', () => {
  assert.throws(() => parsePrivateKey('0x' + '00'.repeat(32)), RangeError); // zero
  assert.throws(() => parsePrivateKey('0x' + SECP256K1_N.toString(16)), RangeError); // == n
  assert.throws(() => parsePrivateKey('0x' + 'ff'.repeat(32)), RangeError); // > n
  assert.throws(() => parsePrivateKey(12.5), TypeError);
});

// ---------------------------------------------------------------------------
// ECDSA sign / recover
// ---------------------------------------------------------------------------

const digest1 = keccak256(utf8('pummel-settlement-test'));
const digest2 = keccak256(utf8('pummel-settlement-test-2'));

test('signDigest golden vectors (RFC 6979 deterministic, low-s, v ∈ {27,28})', () => {
  assert.equal(bytesToHex(digest1), '9c5c9ef819449ada9e1cdf717b7621140f32f6d997a3087991cb6f258794063e');
  assert.equal(signDigestHex(KEY1, digest1),
    '0x71ec3463aabd5b19fc1ed4a4bf0c07f6547ae75b8fc1f5126a5394ea4c694e667f73447798a62b6005802b9f65e66c3c8ae4baf27db26a1a23efee750e4ef6e61b');
  assert.equal(signDigestHex(KEY_11, digest1),
    '0x71417013e4014b7b562f21eb94f8cdbfa9ae8228635df256ceb80f0a8085d53e1f595799f60d064cdfcec46da6158a87c20db8edf91570ad8ade0ce92e1d34b11c');
  assert.equal(signDigestHex(KEY1, digest2),
    '0x2fcc83e17a2736bf6aa7828c5eb6e043521afea8d9e42d00d97d147de05b804b52815ee9312755c6d1c56b9c838f966e43b3e5b2c50306bebe429d101bcd923f1b');
  // deterministic: repeated calls identical
  assert.deepEqual(signDigest(KEY1, digest1), signDigest(KEY1, digest1));
  // hex-string digest accepted, with or without 0x
  assert.deepEqual(signDigest(KEY1, '0x' + bytesToHex(digest1)), signDigest(KEY1, digest1));
  assert.deepEqual(signDigest(KEY1, bytesToHex(digest1)), signDigest(KEY1, digest1));
  assert.throws(() => signDigest(KEY1, new Uint8Array(31)), RangeError);
});

test('signatures are canonical: r,s < n, s <= n/2, v 27/28, 65 bytes r||s||v', () => {
  for (const key of [KEY1, KEY2, KEY_ANVIL0, KEY_ANVIL1, KEY_11]) {
    for (const digest of [digest1, digest2]) {
      const sig = signDigest(key, digest);
      assert.equal(sig.length, 65);
      const { r, s, v } = splitSignature(sig);
      assert.ok(r > 0n && r < SECP256K1_N);
      assert.ok(s > 0n && s <= SECP256K1_HALF_N);
      assert.ok(v === 27 || v === 28);
      assert.equal(isCanonicalSignature(sig), true);
      assert.equal(isCanonicalSignature('0x' + bytesToHex(sig)), true);
    }
  }
  // PummelSettlement._recover constants line up with the module's
  assert.equal(SECP256K1_HALF_N, 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n);
});

test('recoverAddress / verifyDigest agree with the signing key', () => {
  const sig = signDigest(KEY1, digest1);
  assert.equal(recoverAddress(digest1, sig), '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
  assert.equal(recoverAddress('0x' + bytesToHex(digest1), '0x' + bytesToHex(sig)), '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
  assert.equal(verifyDigest('0x7E5F4552091A69125D5DFCB7B8C2659029395BDF', digest1, sig), true);
  assert.equal(verifyDigest(addressFromPrivateKey(KEY2), digest1, sig), false);
  assert.equal(verifyDigest(addressFromPrivateKey(KEY1), digest2, sig), false);
  // high-s malleated twin (flip s, flip parity) still recovers the same key mathematically
  const { r, s, v } = splitSignature(sig);
  const malleated = concatBytes(
    hexToBytes(r.toString(16).padStart(64, '0')),
    hexToBytes((SECP256K1_N - s).toString(16).padStart(64, '0')),
    Uint8Array.of(v === 27 ? 28 : 27),
  );
  assert.equal(isCanonicalSignature(malleated), false);
  assert.equal(recoverAddress(digest1, malleated), addressFromPrivateKey(KEY1));
});

test('splitSignature / verifyDigest reject malformed signatures', () => {
  const sig = signDigest(KEY1, digest1);
  assert.throws(() => splitSignature(new Uint8Array(64)), RangeError);
  const badV = sig.slice();
  badV[64] = 29;
  assert.throws(() => splitSignature(badV), RangeError);
  const zeroR = new Uint8Array(65);
  zeroR[64] = 27;
  assert.throws(() => splitSignature(zeroR), RangeError);
  assert.equal(verifyDigest(addressFromPrivateKey(KEY1), digest1, new Uint8Array(10)), false);
  assert.equal(isCanonicalSignature('0x1234'), false);
});