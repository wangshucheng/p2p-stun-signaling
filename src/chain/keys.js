/**
 * Ed25519 wrapper (Node.js built-in crypto). Raw keys are 32 bytes, signatures 64 bytes.
 * Protocol/consensus modules only consume byte arrays and callbacks; this file is the
 * Node-side signer/verifier used by miners, ledger service, tools and tests.
 */
import crypto from 'node:crypto';
import { bytesToHex, hexToBytes, concatBytes } from './bytes.js';

const PKCS8_PREFIX = hexToBytes('302e020100300506032b657004220420');
const SPKI_PREFIX = hexToBytes('302a300506032b6570032100');

const pubKeyCache = new Map();

/** Derive an Ed25519 keypair deterministically from a 32-byte seed. */
export function keyPairFromSeed(seed) {
  const seedBytes = seed instanceof Uint8Array ? seed : hexToBytes(seed);
  if (seedBytes.length !== 32) throw new RangeError('Ed25519 seed must be 32 bytes');
  const privateKey = crypto.createPrivateKey({
    key: Buffer.from(concatBytes(PKCS8_PREFIX, seedBytes)),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKeyObject = crypto.createPublicKey(privateKey);
  const spki = new Uint8Array(publicKeyObject.export({ format: 'der', type: 'spki' }));
  const publicKey = spki.slice(spki.length - 32);
  return {
    seed: seedBytes,
    publicKey,
    publicKeyHex: bytesToHex(publicKey),
    privateKey,
  };
}

export function generateKeyPair() {
  const seed = new Uint8Array(crypto.randomBytes(32));
  return keyPairFromSeed(seed);
}

function cachedPublicKey(publicKey) {
  const raw = publicKey instanceof Uint8Array ? publicKey : hexToBytes(publicKey);
  if (raw.length !== 32) throw new RangeError('Ed25519 public key must be 32 bytes');
  const key = bytesToHex(raw);
  let obj = pubKeyCache.get(key);
  if (!obj) {
    obj = crypto.createPublicKey({
      key: Buffer.from(concatBytes(SPKI_PREFIX, raw)),
      format: 'der',
      type: 'spki',
    });
    pubKeyCache.set(key, obj);
  }
  return obj;
}

/** Sign bytes with a private KeyObject; returns a 64-byte Uint8Array. */
export function signBytes(privateKey, message) {
  const sig = crypto.sign(null, Buffer.from(message), privateKey);
  return new Uint8Array(sig);
}

/** Verify an Ed25519 signature. Never throws on malformed input. */
export function verifyBytes(publicKey, message, signature) {
  try {
    if (!signature || signature.length !== 64) return false;
    const raw = publicKey instanceof Uint8Array ? publicKey : hexToBytes(publicKey);
    if (raw.length !== 32) return false;
    return crypto.verify(null, Buffer.from(message), cachedPublicKey(raw), Buffer.from(signature));
  } catch {
    return false;
  }
}

/** Create a signer/verifier pair bound to a keypair (convenience for tests and sims). */
export function makeSigner(keyPair) {
  return {
    publicKey: keyPair.publicKey,
    publicKeyHex: keyPair.publicKeyHex,
    sign: (message) => signBytes(keyPair.privateKey, message),
  };
}