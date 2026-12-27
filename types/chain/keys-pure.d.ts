export interface Ed25519KeyPair {
  seed: Uint8Array;
  publicKey: Uint8Array;
  publicKeyHex: string;
  privateKey: Uint8Array;
}

export declare function keyPairFromSeed(seed: Uint8Array | string): Ed25519KeyPair;
export declare function signBytes(seed: Uint8Array, message: Uint8Array): Uint8Array;
export declare function verifyBytes(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
