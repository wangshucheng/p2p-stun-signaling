export declare function makeEndpointKey(opts: {
  ownerPeerId: string;
  minerId: number;
  isFallback?: boolean;
  hostPeerId?: string;
  continuationGen?: number;
}): string;

export declare function isChainEnvelope(data: unknown): boolean;
