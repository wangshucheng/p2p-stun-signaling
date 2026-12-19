/**
 * JSON-safe duel settlement payload + cross-input transcript digest helpers.
 *
 * Extracted from duel-match.js so payload encoding/decoding and the rolling joint transcript
 * digest chain stay a small, browser-safe leaf module that both the DuelPlayer /
 * DuelMatchBridge state machines and the Node ledger can share. duel-match.js re-exports
 * every public symbol below, so existing import sites keep working unchanged.
 */
import { blake3 } from './blake3.js';
import { bytesToHex, hexToBytes, utf8, canonicalJson, concatBytes, u32LE } from './bytes.js';
import { decodeEndBlock } from './protocol.js';

export const SETTLEMENT_PAYLOAD_VERSION = 1;
export const CROSS_INPUT_TRANSCRIPT_VERSION = 1;
export const CROSS_INPUT_TRANSCRIPT_DOMAIN = 'pummel-cross-input-transcript:v1:';
export const MAX_CROSS_TRANSCRIPT_ENTRIES = 128;
export const ZERO_TRANSCRIPT_DIGEST = '00'.repeat(32);

export function normalizeUsageForTranscript(usage) {
  const u = usage || {};
  const bySource = u.bySource || {};
  const byOp = u.byOp || {};
  return {
    localFrames: u.localFrames || 0,
    realFrames: u.realFrames || 0,
    fallbackFrames: u.fallbackFrames || 0,
    consumed: u.consumed || 0,
    bySource: { turn: bySource.turn || 0, render: bySource.render || 0 },
    byOp: {
      roll: byOp.roll || 0,
      useItem: byOp.useItem || 0,
      shopBuy: byOp.shopBuy || 0,
      mgInput: byOp.mgInput || 0,
    },
  };
}

/** Digest of both players' encoded K-frame payloads for one joint epoch. */
export function digestJointPayloadPair(payloads) {
  if (!Array.isArray(payloads) || payloads.length !== 2
    || !(payloads[0] instanceof Uint8Array) || !(payloads[1] instanceof Uint8Array)) {
    throw new TypeError('payloads must be two Uint8Array entries');
  }
  const bytes = concatBytes(
    utf8(`${CROSS_INPUT_TRANSCRIPT_DOMAIN}payload:`),
    u32LE(payloads[0].length), payloads[0],
    u32LE(payloads[1].length), payloads[1],
  );
  return bytesToHex(blake3(bytes));
}

/** Chain a transcript entry into the rolling joint transcript digest. */
export function updateJointTranscriptDigest(prevDigestHex, entry) {
  const prev = isHex(prevDigestHex, 32) ? prevDigestHex : ZERO_TRANSCRIPT_DIGEST;
  return bytesToHex(blake3(utf8(`${CROSS_INPUT_TRANSCRIPT_DOMAIN}${prev}:${canonicalJson(entry)}`)));
}

export function isHex(str, bytesLen = null) {
  if (typeof str !== 'string' || str.length === 0 || str.length % 2 !== 0) return false;
  if (bytesLen !== null && str.length !== bytesLen * 2) return false;
  return /^[0-9a-f]+$/.test(str);
}

/**
 * JSON-safe settlement payload derived from a final miner EndBlock + rewards + headers.
 * `decodeSettlementPayload` turns it back into LedgerService.settleSession arguments.
 */
export function buildSettlementPayload({
  sessionIdHex,
  endBlockBytes,
  rewards,
  headers = [],
  winner = null,
  resultCode = null,
}) {
  if (!isHex(sessionIdHex, 16)) throw new TypeError('sessionIdHex must be 16-byte lowercase hex');
  if (!(endBlockBytes instanceof Uint8Array)) throw new TypeError('endBlockBytes must be a Uint8Array');
  const decoded = decodeEndBlock(endBlockBytes);
  if (bytesToHex(decoded.sessionId) !== sessionIdHex) throw new Error('EndBlock session mismatch');
  if (!Array.isArray(rewards)) throw new TypeError('rewards must be an array');
  const normalizedRewards = rewards.map((r) => {
    const minerId = Number(r.minerId);
    const epochs = Number(r.epochs);
    if (!Number.isInteger(minerId) || minerId < 0 || minerId > 255) throw new RangeError('bad reward minerId');
    if (!Number.isInteger(epochs) || epochs < 0) throw new RangeError('bad reward epochs');
    return { minerId, epochs, amount: String(r.amount) };
  }).sort((a, b) => a.minerId - b.minerId);
  if (!Array.isArray(headers)) throw new TypeError('headers must be an array');
  const headersHex = headers.map((h) => {
    const raw = h instanceof Uint8Array ? h : hexToBytes(h);
    if (raw.length === 0) throw new RangeError('empty header');
    return bytesToHex(raw);
  });
  return {
    version: SETTLEMENT_PAYLOAD_VERSION,
    sessionIdHex,
    endBlockHex: bytesToHex(endBlockBytes),
    rewards: normalizedRewards,
    headersHex,
    lastEpoch: decoded.lastEpoch,
    result: decoded.result,
    winner: winner === undefined ? null : winner,
    resultCode: resultCode === undefined ? null : resultCode,
  };
}

/** Decode a JSON settlement payload into LedgerService.settleSession arguments. */
export function decodeSettlementPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('settlement payload must be an object');
  }
  if (payload.version !== SETTLEMENT_PAYLOAD_VERSION) throw new Error('unsupported settlement payload version');
  if (!isHex(payload.sessionIdHex, 16)) throw new TypeError('sessionIdHex must be 16-byte lowercase hex');
  if (!isHex(payload.endBlockHex)) throw new TypeError('endBlockHex must be lowercase hex');
  if (!Array.isArray(payload.rewards)) throw new TypeError('rewards must be an array');
  const rewards = payload.rewards.map((r) => {
    if (!r || typeof r !== 'object') throw new TypeError('reward entry must be an object');
    const minerId = Number(r.minerId);
    const epochs = Number(r.epochs);
    if (!Number.isInteger(minerId) || minerId < 0 || minerId > 255) throw new RangeError('bad reward minerId');
    if (!Number.isInteger(epochs) || epochs < 0) throw new RangeError('bad reward epochs');
    if (typeof r.amount !== 'string' || !/^\d+$/.test(r.amount)) throw new TypeError('reward amount must be a decimal string');
    return { minerId, epochs, amount: BigInt(r.amount) };
  });
  if (!Array.isArray(payload.headersHex)) throw new TypeError('headersHex must be an array');
  const headers = payload.headersHex.map((h) => {
    if (!isHex(h)) throw new TypeError('header hex invalid');
    return hexToBytes(h);
  });
  return {
    sessionIdHex: payload.sessionIdHex,
    endBlock: hexToBytes(payload.endBlockHex),
    rewards,
    headers,
    lastEpoch: payload.lastEpoch,
    result: payload.result,
    winner: payload.winner === undefined ? null : payload.winner,
    resultCode: payload.resultCode === undefined ? null : payload.resultCode,
  };
}
