export interface DecodedBlockHeader {
  version: number;
  sessionId: Uint8Array;
  epoch: number;
  prevStateRoot: Uint8Array;
  commitRoot: Uint8Array;
  revealRoot: Uint8Array;
  newStateRoot: Uint8Array;
  proposerId: number;
  sig: Uint8Array;
}

export declare function decodeBlockHeader(bytes: Uint8Array | ArrayLike<number>): DecodedBlockHeader;
export declare function computeCommitHash(sessionId: Uint8Array, epoch: number, playerId: number, payload: Uint8Array, nonce: Uint8Array): Uint8Array;
export declare function computeCommitRoot(sessionId: Uint8Array, epoch: number, commits: Uint8Array[], playerCount?: number): Uint8Array;
export declare function computeRevealRoot(payloads: Uint8Array[], playerCount?: number): Uint8Array;
