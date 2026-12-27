export interface RoomChainMatchOptions {
  crossPeerInput?: boolean;
}

export interface RoomChainRuntimeOptions {
  matchOptions?: RoomChainMatchOptions;
}

export interface RoomChainSessionOptions {
  mesh: { sendTo: (...args: never[]) => unknown };
  roomId: string;
  localPeerId: string;
  peers?: Array<string | { peerId: string }>;
  params?: Record<string, unknown> | null;
  autoStart?: boolean;
  autoTick?: boolean;
  workerTicker?: boolean;
  tickIntervalMs?: number;
  reliable?: boolean;
  autoMatch?: boolean;
  runtimeOptions?: RoomChainRuntimeOptions;
  txAckMinPeers?: number;
  clock?: () => number;
  onUpdate?: (() => void) | null;
}

export interface ChainStatsView {
  state: string;
  reason?: string;
  roomId: string;
  localPeerId?: string;
  peerCount: number;
  requiredPeers?: number;
  localMinerId: number | null;
  localPlayerId: number | null;
  ready?: boolean;
  sessionIdHex?: string | null;
  genesisHashHex?: string | null;
  runtime?: { node?: { stateRoot?: string } | null } | null;
  playerTx?: {
    broadcasts: number;
    networkSends: number;
    acksReceived: number;
    suppressed: number;
  } | null;
  inputEnvelopes?: {
    sent: number;
    received: number;
    invalid: number;
  } | null;
  match?: {
    finished?: boolean;
    blocksApplied?: number;
    chainLen?: number;
    crossPeerInputEnabled?: boolean;
    crossPeerModes?: { joint: number; empty: number; safe: number } | null;
    crossPeerTranscript?: { digest?: string } | null;
    inputWindows?: { frozenRecords?: number; jointConsumed?: number; leftoverMax?: number } | null;
    txConfirmed?: number;
    txRetries?: number;
  } | null;
}

export interface SettleDescriptorView {
  ready?: boolean;
  sessionIdHex?: string | null;
  genesisHashHex?: string | null;
  settleAddressForMiner?: (minerId: number) => string | null;
  settleKeyForMiner: (minerId: number) => { privateKeyHex: string; address?: string };
}

export declare class RoomChainSession {
  constructor(options: RoomChainSessionOptions);
  readonly descriptor: SettleDescriptorView;
  closed: boolean;
  start(now?: number): void;
  tick(now?: number): void;
  close(): void;
  recordPartyInput(input: Record<string, unknown>): Record<string, unknown> | null;
  reconcile(peers: Array<string | { peerId: string }>): ChainStatsView;
  stats(): ChainStatsView;
  summary(): string;
  settlementPayload(): Record<string, unknown> | null;
}
