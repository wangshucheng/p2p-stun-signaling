export interface ChainStatsView {
  localMinerId?: number | null;
  localPlayerId?: number | null;
  match?: { finished?: boolean } | null;
  runtime?: { node?: { stateRoot?: string } | null } | null;
  [key: string]: unknown;
}

export interface SettleDescriptorView {
  settleAddressForMiner?: (minerId: number) => string | null;
  settleKeyForMiner: (minerId: number) => { privateKeyHex: string; address?: string };
  [key: string]: unknown;
}

export declare class RoomChainSession {
  constructor(options: object);
  readonly descriptor: SettleDescriptorView;
  closed?: boolean;
  close(): void;
  recordPartyInput(entry: unknown): unknown;
  reconcile(peers: unknown): unknown;
  stats(): ChainStatsView;
  settlementPayload(): unknown;
  [key: string]: unknown;
}
