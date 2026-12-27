import { RoomChainSession } from './room-chain.js';
import { PartyWorkerHost } from './party-worker-core.js';

declare const session: RoomChainSession;

session.close();
const peerCount: number = session.stats().peerCount;
const summaryText: string = session.summary();
void peerCount;
void summaryText;

// @ts-expect-error RoomChainSession must not allow unknown methods via an index signature
session.nonExistentChainMethod();

// @ts-expect-error RoomChainSession must not allow arbitrary unknown properties
session.totallyUnknownField = 123;

// @ts-expect-error close() returns void, not a number
const closeReturn: number = session.close();

declare const host: PartyWorkerHost;

// @ts-expect-error handleMainMessage expects a tagged message object, not a string
host.handleMainMessage('not-a-message');

// @ts-expect-error handleMainMessage message must include a string t tag
host.handleMainMessage({ payload: 1 });
