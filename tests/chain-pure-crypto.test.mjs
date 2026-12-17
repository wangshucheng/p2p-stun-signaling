import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  keyPairFromSeed as nodeKeyPairFromSeed,
  signBytes as nodeSignBytes,
  verifyBytes as nodeVerifyBytes,
  makeSigner as nodeMakeSigner,
} from '../src/chain/keys.js';
import {
  keyPairFromSeed,
  generateKeyPair,
  signBytes,
  verifyBytes,
  makeSigner,
} from '../src/chain/keys-pure.js';
import { bytesToHex, hexToBytes, utf8 } from '../src/chain/bytes.js';

const RFC8032_VECTORS = [
  {
    seed: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
    publicKey: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    message: '',
    signature: 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
  },
  {
    seed: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
    publicKey: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
    message: '72',
    signature: '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
  },
  {
    seed: 'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7',
    publicKey: 'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025',
    message: 'af82',
    signature: '6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a',
  },
];

test('pure Ed25519 matches RFC 8032 vectors and rejects tampered/malformed input', () => {
  for (const vector of RFC8032_VECTORS) {
    const seed = hexToBytes(vector.seed);
    const msg = hexToBytes(vector.message);
    const pair = keyPairFromSeed(seed);
    assert.equal(pair.publicKeyHex, vector.publicKey);
    assert.equal(bytesToHex(pair.publicKey), vector.publicKey);
    assert.equal(bytesToHex(pair.privateKey), vector.seed);
    const sig = signBytes(pair.privateKey, msg);
    assert.equal(bytesToHex(sig), vector.signature);
    assert.equal(verifyBytes(pair.publicKey, msg, sig), true);
    assert.equal(verifyBytes(pair.publicKeyHex, msg, sig), true);

    const badSig = sig.slice();
    badSig[0] ^= 1;
    assert.equal(verifyBytes(pair.publicKey, msg, badSig), false);
    assert.equal(verifyBytes(pair.publicKey, utf8('x'), sig), false);
    const badPub = pair.publicKey.slice();
    badPub[0] ^= 1;
    assert.equal(verifyBytes(badPub, msg, sig), false);
    const badSeedSignal = pair.privateKey.slice();
    badSeedSignal[0] ^= 1;
    assert.notDeepEqual(signBytes(badSeedSignal, msg), sig);
  }

  const pair = keyPairFromSeed(new Uint8Array(32).fill(7));
  const sig = signBytes(pair, utf8('message'));
  assert.equal(verifyBytes(pair.publicKey, utf8('message'), sig), true);
  assert.equal(verifyBytes(pair.publicKey, utf8('message'), null), false);
  assert.equal(verifyBytes(pair.publicKey, utf8('message'), sig.subarray(0, 63)), false);
  assert.equal(verifyBytes(new Uint8Array(31), utf8('message'), sig), false);
  assert.equal(verifyBytes('zz', utf8('message'), sig), false);
  assert.equal(verifyBytes(hexToBytes('f'.repeat(64)), utf8('message'), sig), false);
  const nonCanonicalS = sig.slice();
  nonCanonicalS.set(hexToBytes('f'.repeat(32)), 32);
  assert.equal(verifyBytes(pair.publicKey, utf8('message'), nonCanonicalS), false);
  assert.equal(verifyBytes(pair.publicKey, utf8('message'), Array.from(sig)), false);
  assert.throws(() => keyPairFromSeed(new Uint8Array(31)), /32 bytes/);
  assert.throws(() => signBytes(new Uint8Array(31), utf8('x')), /32 bytes/);
  assert.throws(() => signBytes(new ArrayBuffer(32), utf8('x')), /private key/);
  assert.throws(() => signBytes(pair.privateKey, 123), /Uint8Array/);
});

test('pure Ed25519 signatures and public keys are byte-identical to Node crypto across message lengths', () => {
  const lengths = [0, 1, 2, 31, 64, 111, 112, 127, 128, 129, 255, 300, 1024];
  for (let seedIndex = 0; seedIndex < 5; seedIndex += 1) {
    const seed = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) seed[i] = (seedIndex * 53 + i * 17 + 11) & 0xff;
    const purePair = keyPairFromSeed(seed);
    const nodePair = nodeKeyPairFromSeed(seed);
    assert.equal(purePair.publicKeyHex, nodePair.publicKeyHex);
    assert.deepEqual(purePair.publicKey, nodePair.publicKey);

    for (const len of lengths) {
      const msg = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) msg[i] = (i * 29 + seedIndex * 7 + len) & 0xff;
      const pureSig = signBytes(purePair.privateKey, msg);
      const nodeSig = nodeSignBytes(nodePair.privateKey, msg);
      assert.equal(pureSig.length, 64);
      assert.deepEqual(pureSig, nodeSig, `seed=${seedIndex} len=${len}`);
      assert.equal(nodeVerifyBytes(purePair.publicKey, msg, pureSig), true, `node verifies pure sig len=${len}`);
      assert.equal(verifyBytes(nodePair.publicKey, msg, nodeSig), true, `pure verifies node sig len=${len}`);
      assert.equal(verifyBytes(purePair.publicKey, msg, pureSig), true);

      const tampered = pureSig.slice();
      tampered[63] ^= 0x80;
      assert.equal(verifyBytes(purePair.publicKey, msg, tampered), false);
      assert.equal(nodeVerifyBytes(purePair.publicKey, msg, tampered), false);
    }
  }
});

test('pure signer helpers interoperate with Node signers and deterministic random injection', () => {
  const seed = crypto.createHash('sha512').update('pure-key-test').digest().subarray(0, 32);
  const purePair = keyPairFromSeed(seed);
  const nodePair = nodeKeyPairFromSeed(seed);
  const pureSigner = makeSigner(purePair);
  const nodeSigner = nodeMakeSigner(nodePair);
  assert.deepEqual(pureSigner.publicKey, nodeSigner.publicKey);
  assert.equal(pureSigner.publicKeyHex, nodeSigner.publicKeyHex);
  const msg = utf8('pummel-p2p pure ed25519 signer');
  assert.deepEqual(pureSigner.sign(msg), nodeSigner.sign(msg));
  assert.equal(verifyBytes(nodeSigner.publicKey, msg, pureSigner.sign(msg)), true);
  assert.equal(nodeVerifyBytes(pureSigner.publicKey, msg, nodeSigner.sign(msg)), true);

  let requested = null;
  const deterministic = generateKeyPair((n) => {
    requested = n;
    return seed;
  });
  assert.equal(requested, 32);
  assert.equal(deterministic.publicKeyHex, purePair.publicKeyHex);
  assert.throws(() => generateKeyPair(() => new Uint8Array(31)), /32 bytes/);
  assert.throws(() => generateKeyPair('nope'), /function/);

  const randomPair = generateKeyPair();
  assert.equal(randomPair.publicKey.length, 32);
  assert.equal(randomPair.publicKeyHex.length, 64);
  const randomSigner = makeSigner(randomPair);
  const randomSig = randomSigner.sign(msg);
  assert.equal(verifyBytes(randomPair.publicKey, msg, randomSig), true);
  assert.equal(nodeVerifyBytes(randomPair.publicKey, msg, randomSig), true);
});