/**
 * ChainBank (Node-only): bank/treasury/accounts layer on top of LedgerService + deterministic
 * PartyEngine replay verification. Handles key binding, daily faucet, party session request /
 * activation, verified prefix caching, full-chain replay settlement (with ladder), and
 * chain continuation when the miner committee goes offline.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LedgerService, LedgerError } from '../chain/ledger.js';
import { blake3 } from '../chain/blake3.js';
import { verifyBytes, keyPairFromSeed } from '../chain/keys.js';
import { bytesToHex, hexToBytes, bytesEqual } from '../chain/bytes.js';
import {
  encodeGenesisPreimage, decodeFeeRecord, decodeEndBlock, decodeBlockHeader, END_RESULT,
  assembleGenesisFields, computeProposerRewards,
} from '../chain/protocol.js';
import { validateChainParams } from '../chain/params.js';
import { makeEndpointKey } from '../chain/party-router.js';
import {
  PARTY_RULES_HASH_HEX, PARTY_RULES_HASH_BYTES, PARTY_DEFAULTS, createInitialPartyState,
  serializePartyState, partyStateRoot, createPartyEngine, winnerSeatOfParty,
} from '../chain/party-engine.js';
import { applyVerifiedBlockToState } from '../chain/client.js';
import { makeCachedVerify } from '../chain/verify-cache.js';
import { DEFAULT_CHAIN_BANK_CONFIG, deepMerge } from './config.js';
import { LADDER_RULES } from '../shared/ladder.js';
import { BOARD_IDS } from '../shared/constants.js';

const CACHED_VERIFY = makeCachedVerify(verifyBytes);

const ONLINE_PROFILE = Object.freeze({
  k: 24, wcMs: 180, wrMs: 180, maxView: 8, rewardPerEpoch: 2, proposeTimeoutMs: 300, voteTimeoutMs: 300,
  heartbeatTimeoutMs: 1500, commitReveal: true, turnBased: false, tExecMs: 80, marginMs: 30,
});
const ONLINE_FAR_PROFILE = Object.freeze({
  ...ONLINE_PROFILE, wcMs: 350, wrMs: 350, proposeTimeoutMs: 600, voteTimeoutMs: 600, heartbeatTimeoutMs: 2500,
});
const LOCAL_PROFILE = Object.freeze({
  ...ONLINE_PROFILE, wcMs: 300, wrMs: 300, proposeTimeoutMs: 450, voteTimeoutMs: 450, heartbeatTimeoutMs: 2000, rewardPerEpoch: 0,
});

/** Whitelisted consensus timing profiles (rewardPerEpoch is overridden by ChainBank config). */
export const PARTY_PROFILES = Object.freeze({
  online: ONLINE_PROFILE, 'online-far': ONLINE_FAR_PROFILE, local: LOCAL_PROFILE,
});

const HEX_RE = /^(?:[0-9a-fA-F]{2})*$/;
const PUBKEY_RE = /^[0-9a-fA-F]{64}$/;

/**
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {any} [details]
 */
export function bankError(status, code, message, details) {
  /** @type {any} */
  const err = Object.assign(new Error(message), { status, code });
  if (details !== undefined) err.details = details;
  return err;
}

function isHexString(v) {
  return typeof v === 'string' && HEX_RE.test(v);
}

function normalizeBlockInput(b, maxPayloadBytes = Infinity) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw bankError(400, 'BAD_BLOCKS', 'each block must be an object');
  if (!isHexString(b.headerHex) || b.headerHex.length !== 428) throw bankError(400, 'BAD_BLOCKS', 'headerHex must be 214 bytes of hex');
  // O(1) length bound before the hex regex / later hashing: valid party payloads are ≤ max(13, k+1) bytes.
  if (!Array.isArray(b.payloadsHex) || b.payloadsHex.some((x) => typeof x !== 'string'
    || (x.length & 1) !== 0 || x.length / 2 > maxPayloadBytes || !isHexString(x))) {
    throw bankError(400, 'BAD_BLOCKS', 'payloadsHex must be an array of hex strings');
  }
  const commitsHex = b.commitsHex;
  if (!Array.isArray(commitsHex) || commitsHex.some((x) => typeof x !== 'string' || !PUBKEY_RE.test(x))) {
    throw bankError(400, 'BAD_BLOCKS', 'commitsHex must be an array of 32-byte hex strings');
  }
  return {
    headerHex: b.headerHex.toLowerCase(),
    payloadsHex: b.payloadsHex.map((x) => x.toLowerCase()),
    commitsHex: commitsHex.map((x) => x.toLowerCase()),
  };
}

function buildFeePlan(s) {
  const out = [];
  const pkList = s.plannedPubkeys || [];
  for (let pid = 0; pid < pkList.length; pid += 1) {
    out.push({
      pid, pubkeyHex: pkList[pid], kind: pid === 0 ? 0 : 1,
      amount: (pid === 0 ? s.feeCreate + s.stakePerPlayer : s.stakePerPlayer).toString(),
      nonce: (s.expectedFeeNonces || [])[pid], sessionIdHex: s.sessionIdHex,
    });
  }
  return out;
}

/** JSON-safe genesis fields derived purely from persisted session fields (restart-stable). */
export function jsonSafeGenesis(s) {
  const meta = s.meta || {};
  const players = (s.feeRecordBytesList || []).map((recHex, i) => ({
    pubkeyHex: s.plannedPubkeys[i], feeRecordHex: recHex,
  }));
  const miners = (s.miners || []).map((m) => ({ id: m.id, pubkeyHex: m.pubkey })).sort((a, b) => a.id - b.id);
  const rootHex = meta.initialStateRootHex || (s.initialStateRoot ? bytesToHex(s.initialStateRoot) : null);
  return {
    sessionIdHex: s.sessionIdHex, rulesHashHex: meta.rulesHashHex || PARTY_RULES_HASH_HEX,
    players, miners, initialStateRootHex: rootHex, seedHex: meta.genesisSeedHex || null,
    params: meta.params || s.params || null, escrowRef: s.escrowRef || null,
    initialStateHex: meta.initialStateHex || s.initialStateHex || null,
  };
}

export { assembleGenesisFields };

export class ChainBank {
  /**
   * @param {{ config?: any, walPath?: string|null, treasuryKeyFile?: string|null, ledger?: LedgerService|null,
   *   now?: () => number, identity?: any, ladder?: any, onRoomEvent?: (roomId: string, type: string, payload: any) => void,
   *   logger?: any }} [opts]
   */
  constructor({
    config, walPath = null, treasuryKeyFile = null, ledger = null, now = () => Date.now(),
    identity = null, ladder = null, onRoomEvent = () => {}, logger = null,
  } = {}) {
    const rawCfg = config && config.chainBank ? config.chainBank : (config || {});
    this.cfg = deepMerge({ ...DEFAULT_CHAIN_BANK_CONFIG }, rawCfg || {});
    this.ladderCfg = config && config.ladder ? config.ladder : null;
    this.now = now;
    this.identity = identity;
    this.ladder = ladder;
    this.onRoomEvent = typeof onRoomEvent === 'function' ? onRoomEvent : () => {};
    this.logger = logger;
    this.ledger = ledger || new LedgerService({ walPath: walPath || this.cfg.walFile });
    this.treasuryKeyFile = treasuryKeyFile || this.cfg.treasuryKeyFile;
    /** @type {Map<string, Set<string>>} roomId -> pending/active party sessionIds (index over ledger.sessions) */
    this.roomBlocking = new Map();
    /** @type {Map<string, string>} */
    this.activeRoomSession = new Map();
    /** @type {Map<string, { records: any[], ctx: any, lastBlockAtMs: number }>} */
    this.verifiedPrefixes = new Map();
    /** @type {Map<string, { minerSlots: any[], continuationGen: number, pubkeys: Record<string, string>, createdAtMs: number }>} */
    this.continuePlans = new Map();
    this._ladderOutcomeBySid = new Map();
    /** @type {Map<string, number>} */
    this.lastContinueAtByRoom = new Map();
    /** @type {Map<string, number>} */
    this.roomContinuationGen = new Map();
    /** @type {Map<string, { genesisPreimageHex: string, genesisHashHex: string }>} */
    this._sessionGenesisCache = new Map();
    /** @type {Map<string, { sessionIdHex: string, atMs: number }>} */
    this.lastSettledByRoom = new Map();
    /** @type {Map<string, number>} roomId -> last pending cancel/expiry timestamp (session-request cooldown) */
    this.lastSessionCancelByRoom = new Map();
    /** @type {Map<string, number[]>} host playerId -> accepted session-request timestamps in the last minute */
    this.sessionRequestTimesByPlayer = new Map();
    this.chainBankStartedAtMs = this.now();
    this.timer = null;
    this.funderPubkey = null;
    this._initTreasury();
    // Optional startup compaction when the WAL has grown well past the configured threshold.
    if (this.cfg.walCompaction) this._maybeCompactWal(Math.max(1, Number(this.cfg.walCompactionMinBytes) || 0) * 2);
    // Cancel overdue pending sessions before indexing so an expired WAL entry is never left activatable.
    this._expireAllDuePendingSessions();
    // Rebuild room -> pending/active session index from the WAL-replayed ledger.
    for (const s of this.ledger.sessions.values()) {
      if (s.kind !== 'party') continue;
      const roomId = s.meta && s.meta.roomId;
      if (roomId && s.meta.continuationGen && Number(s.meta.continuationGen) > Number(this.roomContinuationGen.get(roomId) || 0)) {
        this.roomContinuationGen.set(roomId, Number(s.meta.continuationGen));
      }
      if (!this._isRoomBlockingSession(s) || !roomId) continue;
      this._roomBlockingAdd(roomId, s.sessionIdHex);
      const cur = this.ledger.sessions.get(this.activeRoomSession.get(roomId));
      if (!cur || this._roomSessionRank(s) >= this._roomSessionRank(cur)) {
        this.activeRoomSession.set(roomId, s.sessionIdHex);
      }
    }
  }

  _roomBlockingAdd(roomId, sid) {
    if (!roomId || !sid) return;
    let set = this.roomBlocking.get(roomId);
    if (!set) { set = new Set(); this.roomBlocking.set(roomId, set); }
    set.add(sid);
  }

  _roomBlockingRemove(roomId, sid) {
    const set = roomId ? this.roomBlocking.get(roomId) : null;
    if (!set) return;
    set.delete(sid);
    if (set.size === 0) this.roomBlocking.delete(roomId);
  }

  /** O(1) sized upper bound for a party payload: board (1+3*4=13) or minigame (k+1) bytes. */
  _partyMaxPayloadBytes(s) {
    const params = (s && s.meta && s.meta.params) || (s && s.params) || null;
    const k = Number(params && params.k);
    return Math.max(13, (Number.isInteger(k) && k > 0 ? k : 24) + 1);
  }

  _isRoomBlockingSession(s) {
    return !!(s && s.kind === 'party' && (s.status === 'active' || s.status === 'pending'));
  }

  _isPendingExpired(s, nowMs = this.now()) {
    if (!s || s.kind !== 'party' || s.status !== 'pending') return false;
    if (s.createdAtMs === null || s.createdAtMs === undefined) return false;
    return nowMs - Number(s.createdAtMs) >= Number(this.cfg.pendingTtlMs);
  }

  _cancelExpiredPending(s) {
    if (!this._isPendingExpired(s)) return false;
    const sid = s.sessionIdHex;
    const roomId = s.meta ? s.meta.roomId : null;
    this.ledger.cancelSession(sid, { reason: 'expired_pending', nowMs: this.now() });
    this._roomBlockingRemove(roomId, sid);
    if (roomId && this.activeRoomSession.get(roomId) === sid) this.activeRoomSession.delete(roomId);
    if (this.verifiedPrefixes) this.verifiedPrefixes.delete(sid);
    if (this.continuePlans) this.continuePlans.delete(sid);
    this.onRoomEvent(roomId, 'chain-bank', { subtype: 'expired', sessionIdHex: sid, status: 'cancelled' });
    return true;
  }

  _expireDuePendingForRoom(roomId) {
    const rid = String(roomId ?? '');
    if (!rid) return;
    const set = this.roomBlocking.get(rid);
    if (!set || set.size === 0) return;
    const now = this.now();
    for (const sid of [...set]) {
      const s = this.ledger.sessions.get(sid);
      if (s && this._isPendingExpired(s, now)) this._cancelExpiredPending(s);
    }
  }

  _expireAllDuePendingSessions() {
    const now = this.now();
    for (const s of [...this.ledger.sessions.values()]) {
      if (this._isPendingExpired(s, now)) this._cancelExpiredPending(s);
    }
  }

  _roomSessionRank(s) {
    return (s.status === 'active' ? 1e15 : 0) + Number(s.createdAtSeq || 0);
  }

  _findRoomBlockingSessionId(roomId) {
    const rid = String(roomId ?? '');
    if (!rid) return null;
    this._expireDuePendingForRoom(rid);
    const set = this.roomBlocking.get(rid);
    if (!set || set.size === 0) {
      this.activeRoomSession.delete(rid);
      return null;
    }
    let found = null;
    for (const sid of [...set]) {
      const s = this.ledger.sessions.get(sid);
      if (!this._isRoomBlockingSession(s) || !s.meta || s.meta.roomId !== rid) {
        set.delete(sid);
        continue;
      }
      if (!found || this._roomSessionRank(s) >= this._roomSessionRank(found)) found = s;
    }
    if (set.size === 0) this.roomBlocking.delete(rid);
    if (found) {
      this.activeRoomSession.set(rid, found.sessionIdHex);
      return found.sessionIdHex;
    }
    this.activeRoomSession.delete(rid);
    return null;
  }

  _initTreasury() {
    let seedHex = null;
    if (this.treasuryKeyFile) {
      if (fs.existsSync(this.treasuryKeyFile)) {
        let parsed = null;
        try { parsed = JSON.parse(fs.readFileSync(this.treasuryKeyFile, 'utf8')); } catch { parsed = null; }
        if (!parsed || typeof parsed.seedHex !== 'string' || !PUBKEY_RE.test(parsed.seedHex)) {
          throw new LedgerError('BAD_TREASURY_FILE', 'treasury key file is malformed');
        }
        seedHex = parsed.seedHex.toLowerCase();
      } else {
        seedHex = crypto.randomBytes(32).toString('hex');
        fs.mkdirSync(path.dirname(this.treasuryKeyFile), { recursive: true });
        fs.writeFileSync(this.treasuryKeyFile, `${JSON.stringify({ version: 1, seedHex }, null, 2)}\n`, { mode: 0o600 });
        try { fs.chmodSync(this.treasuryKeyFile, 0o600); } catch (err) { this.logger?.debug?.('treasury key chmod failed', err); }
      }
    } else {
      seedHex = crypto.randomBytes(32).toString('hex');
    }
    const funderPubkey = keyPairFromSeed(hexToBytes(seedHex)).publicKeyHex;
    if (this.ledger.bankFunderPubkey) {
      if (this.ledger.bankFunderPubkey !== funderPubkey) {
        throw new LedgerError('TREASURY_KEY_MISMATCH', 'treasury key file does not match the ledger bank funder');
      }
    } else {
      this.ledger.ensureBankMeta({ funderPubkey, initialMint: BigInt(this.cfg.initialTreasuryBalance) });
    }
    this.funderPubkey = funderPubkey;
  }

  // ------------------------------------------------------------------
  // Accounts / faucet
  // ------------------------------------------------------------------

  bindKey({ playerId, playerSecret, chainPubkey, cid = null, ip = null } = {}) {
    if (!this.identity || !this.identity.authenticate(playerId, playerSecret)) {
      throw bankError(401, 'UNAUTHORIZED', 'invalid player credentials');
    }
    if (typeof chainPubkey !== 'string' || !PUBKEY_RE.test(chainPubkey)) {
      throw bankError(400, 'BAD_PUBKEY', 'chainPubkey must be 64 hex chars');
    }
    const res = this.ledger.bindAccountKey({
      playerId, chainPubkey: chainPubkey.toLowerCase(), nowMs: this.now(), cooldownMs: this.cfg.rebindCooldownMs,
      welcomeGrant: BigInt(this.cfg.welcomeGrant), funderPubkey: this.funderPubkey,
      cid, ip, welcomeDailyPerCid: Number(this.cfg.welcomeDailyPerCid) || 0, welcomeDailyPerIp: Number(this.cfg.welcomeDailyPerIp) || 0,
    });
    const acct = this.ledger.getAccount(res.chainPubkey);
    return {
      ok: true, duplicate: res.duplicate, rebound: res.rebound, chainPubkey: res.chainPubkey,
      welcomeGranted: res.welcomeGranted, balance: acct ? acct.balance.toString() : '0',
    };
  }

  accountView(playerId) {
    const pid = playerId === null || playerId === undefined ? '' : String(playerId);
    const pk = this.ledger.accountBindings.get(pid) || null;
    const acct = pk ? this.ledger.getAccount(pk) : null;
    return { ok: true, bound: !!pk, playerId: pid, chainPubkey: pk, balance: acct ? acct.balance.toString() : '0' };
  }

  claimDailyFaucet(playerId) {
    const pid = String(playerId ?? '');
    const pk = this.ledger.accountBindings.get(pid);
    if (!pk) throw bankError(400, 'PLAYER_KEY_NOT_BOUND', 'register a chain key before claiming');
    const dayKey = new Date(this.now()).toISOString().slice(0, 10);
    const claimKey = `daily:${pid}:${dayKey}`;
    const balanceOf = () => {
      const a = this.ledger.getAccount(pk);
      return a ? a.balance.toString() : '0';
    };
    if (this.ledger.bankClaims.has(claimKey)) {
      return { ok: true, duplicate: true, amount: '0', balance: balanceOf() };
    }
    const amt = BigInt(this.cfg.faucetDaily);
    try {
      this.ledger.bankTransfer({ fromPubkey: this.funderPubkey, toPubkey: pk, amount: amt, claimKey, playerId: pid, reason: 'faucet' });
    } catch (err) {
      if (err instanceof LedgerError && err.code === 'INSUFFICIENT_BALANCE') {
        throw bankError(409, 'INSUFFICIENT_BALANCE', 'treasury balance is insufficient for the faucet');
      }
      throw err;
    }
    return { ok: true, duplicate: false, amount: amt.toString(), balance: balanceOf() };
  }

  // ------------------------------------------------------------------
  // Session views
  // ------------------------------------------------------------------

  getSessionJson(sessionIdHex) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    const meta = s.meta || null;
    const pendingMinerKeys = s.pendingMinerKeys || {};
    const pendingFeeRecords = s.pendingFeeRecords || {};
    const R = (s.plannedPubkeys || []).length;
    const feeRecords = [];
    for (let pid = 0; pid < R; pid += 1) {
      if (pendingFeeRecords[String(pid)]) feeRecords.push(pendingFeeRecords[String(pid)]);
      else if (s.feeRecordBytesList && s.feeRecordBytesList[pid]) feeRecords.push(s.feeRecordBytesList[pid]);
      else feeRecords.push(null);
    }
    const feePlan = s.status === 'pending' && meta && Array.isArray(meta.feePlan) ? meta.feePlan : buildFeePlan(s);
    const continuePlan = this.continuePlans.get(sid) || null;
    const continuePlanSummary = continuePlan ? {
      continuationGen: continuePlan.continuationGen,
      minerSlots: continuePlan.minerSlots,
      submittedMinerIds: Object.keys(continuePlan.pubkeys).map(Number).sort((a, b) => a - b),
      missingMinerIds: [0, 1, 2, 3].filter((id) => !continuePlan.pubkeys[String(id)]),
    } : null;
    const out = {
      ok: true,
      sessionIdHex: sid,
      roomId: meta ? meta.roomId : null,
      status: s.status,
      session: this.ledger.getSession(sid),
      minerSlots: meta && meta.minerSlots ? meta.minerSlots : (s.miners || []),
      plan: {
        roster: meta && meta.roster ? meta.roster : [],
        seatPlayerIds: meta && meta.seatPlayerIds ? meta.seatPlayerIds : [],
        profile: meta ? meta.profile : null,
        settings: meta && meta.settings ? meta.settings : {},
        botCount: meta && meta.botCount !== undefined ? meta.botCount : 0,
        params: (meta && meta.params) || s.params || null,
        genesisSeedHex: meta ? meta.genesisSeedHex : null,
        initialStateRootHex: (meta && meta.initialStateRootHex) || (s.initialStateRoot ? bytesToHex(s.initialStateRoot) : null),
        initialStateHex: (meta && meta.initialStateHex) || s.initialStateHex || null,
        rulesHashHex: (meta && meta.rulesHashHex) || PARTY_RULES_HASH_HEX,
        escrowRef: (meta && meta.escrowRef) || s.escrowRef || null,
        feePlan, feeRecords,
        feeSubmittedPids: Object.keys(pendingFeeRecords).map(Number).sort((a, b) => a - b),
        minerKeySubmittedIds: Object.keys(pendingMinerKeys).map(Number).sort((a, b) => a - b),
        pendingFeePids: Array.from({ length: R }, (_, pid) => pid).filter((pid) => !pendingFeeRecords[String(pid)]),
        pendingMinerIds: [0, 1, 2, 3].filter((id) => !pendingMinerKeys[String(id)]),
      },
      continuePlanSummary,
      settlement: null,
    };
    if (s.settledKey) {
      const stl = this.ledger.getSettlement(s.settledKey);
      if (stl) {
        out.settlement = { ...stl };
        const ladOut = this._ladderOutcomeForSettled(s, { result: stl.result, winnerSeat: stl.winnerSeat });
        out.ladderRecorded = ladOut.ladderRecorded;
        out.ladderSkipped = ladOut.ladderSkipped;
      }
    }
    if (s.genesisHash && meta && meta.initialStateRootHex && (s.feeRecordBytesList || []).length === R && R > 0) {
      const gJson = jsonSafeGenesis(s);
      let cached = this._sessionGenesisCache.get(sid);
      if (!cached) {
        const preimage = encodeGenesisPreimage(assembleGenesisFields(gJson));
        cached = { genesisPreimageHex: bytesToHex(preimage), genesisHashHex: bytesToHex(blake3(preimage)) };
        this._sessionGenesisCache.set(sid, cached);
      }
      out.genesis = gJson;
      out.genesisPreimageHex = cached.genesisPreimageHex;
      out.genesisHashHex = cached.genesisHashHex;
    }
    return out;
  }

  /** O(1) session header lookup (no JSON assembly) for pre-body authorization checks. */
  getSessionMeta(sessionIdHex) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) return null;
    return { sessionIdHex: sid, roomId: s.meta ? s.meta.roomId : null, status: s.status, kind: s.kind };
  }

  activeSessionForRoom(roomId) {
    const rid = String(roomId ?? '');
    const sid = this._findRoomBlockingSessionId(rid);
    if (sid) {
      const s = this.ledger.sessions.get(sid);
      return { ok: true, session: this.ledger.getSession(sid), continuedFrom: s.parentSessionId || null };
    }
    const last = this.lastSettledByRoom.get(rid);
    if (last && this.now() - last.atMs <= 600000) {
      const s = this.ledger.sessions.get(last.sessionIdHex);
      if (s) return { ok: true, session: this.ledger.getSession(s.sessionIdHex), continuedFrom: s.parentSessionId || null };
    }
    return { ok: true, session: null };
  }

  // ------------------------------------------------------------------
  // Miner slots + session request / activation
  // ------------------------------------------------------------------

  /**
   * Enrich a miner slot with the owner's identity context for the miner-subsidy filter:
   * `ownerPlayerId` (seat owner's playerId when known) and `ownerRegistered` (true when the owner
   * joined with a verified playerSecret; legacy callers without peer metadata default to true).
   */
  _slotWithOwner(slot, peers) {
    if (slot.isFallback) return { ...slot, ownerPlayerId: null, ownerRegistered: false };
    const owner = Array.isArray(peers) ? peers.find((p) => p && p.peerId === slot.ownerPeerId) : null;
    return {
      ...slot,
      ownerPlayerId: owner && typeof owner.playerId === 'string' && owner.playerId ? owner.playerId : null,
      ownerRegistered: owner ? owner.registered !== false : true,
    };
  }

  /**
   * Miner-subsidy policy for a party session (passed to ledger.settleSession / continueSession):
   * only non-fallback slots whose owner is a verified registered identity qualify, and only when
   * all non-fallback slot owners have pairwise-distinct playerIds. Everything else is redirected
   * to the treasury (rewards_root / consensus untouched). Per-playerId daily cap is applied by
   * the ledger in UTC days; 0 disables the cap.
   */
  _subsidyPolicy(s) {
    if (!s || s.kind !== 'party') return null;
    const slots = (s.meta && Array.isArray(s.meta.minerSlots)) ? s.meta.minerSlots : [];
    const nonFallback = slots.filter((sl) => sl && sl.isFallback !== true);
    const pids = nonFallback.map((sl) => (typeof sl.ownerPlayerId === 'string' && sl.ownerPlayerId ? sl.ownerPlayerId : null));
    const allKnown = pids.length > 0 && pids.every(Boolean);
    const distinct = allKnown ? new Set(pids).size === pids.length : true;
    const eligible = {};
    if (distinct) {
      for (const sl of nonFallback) {
        if (sl.ownerRegistered === false) continue;
        const pid = (typeof sl.ownerPlayerId === 'string' && sl.ownerPlayerId) ? sl.ownerPlayerId : null;
        eligible[String(sl.id)] = pid;
      }
    }
    const capNum = Number(this.cfg.minerRewardDailyCap);
    return {
      treasuryPubkey: this.funderPubkey,
      eligible,
      dailyCap: capNum > 0 ? BigInt(Math.floor(capNum)) : null,
    };
  }

  computeMinerSlots(onlinePeerIds, hostPeerId, continuationGen = 0) {
    const uniq = [...new Set((onlinePeerIds || []).filter((p) => typeof p === 'string' && p.length > 0))].sort();
    /** @type {any[]} */
    const slots = [];
    const k = Math.min(4, uniq.length);
    for (let i = 0; i < k; i += 1) {
      slots.push({
        id: i, ownerPeerId: uniq[i], isFallback: false,
        endpointKey: makeEndpointKey({ ownerPeerId: uniq[i], minerId: i, isFallback: false, hostPeerId, continuationGen }),
      });
    }
    for (let i = k; i < 4; i += 1) {
      slots.push({
        id: i, ownerPeerId: hostPeerId, isFallback: true,
        endpointKey: makeEndpointKey({ ownerPeerId: hostPeerId, minerId: i, isFallback: true, hostPeerId, continuationGen }),
      });
    }
    return slots;
  }

  createSessionRequest({
    roomId, onlinePeers, hostPlayerId, hostPeerId, seatPlayerIds, botCount, settings = {}, profile = 'online', stakePerPlayer,
  } = {}) {
    if (typeof roomId !== 'string' || !roomId) throw bankError(400, 'BAD_FIELD', 'roomId required');
    const nowMs = this.now();
    const retryCooldownMs = Number(this.cfg.sessionRetryCooldownMs ?? 0);
    if (retryCooldownMs > 0) {
      const lastCancel = this.lastSessionCancelByRoom.get(roomId);
      if (lastCancel !== undefined && nowMs - lastCancel < retryCooldownMs) {
        const retryAfterMs = retryCooldownMs - (nowMs - lastCancel);
        throw bankError(429, 'SESSION_RATE_LIMIT', 'session request too soon after a cancelled pending session', { retryAfterMs });
      }
    }
    const perMinute = Number(this.cfg.sessionRequestPerMinute ?? 0);
    if (perMinute > 0 && typeof hostPlayerId === 'string' && hostPlayerId) {
      const recent = (this.sessionRequestTimesByPlayer.get(hostPlayerId) || []).filter((t) => nowMs - t < 60000);
      if (recent.length >= perMinute) {
        const retryAfterMs = Math.max(1, 60000 - (nowMs - recent[0]));
        this.sessionRequestTimesByPlayer.set(hostPlayerId, recent);
        throw bankError(429, 'SESSION_RATE_LIMIT', 'too many session requests from this host, slow down', { retryAfterMs });
      }
    }
    const peers = Array.isArray(onlinePeers) ? onlinePeers.filter((p) => p && typeof p.peerId === 'string') : [];
    const existingSid = this._findRoomBlockingSessionId(roomId);
    if (existingSid) {
      throw bankError(409, 'ROOM_CHAIN_SESSION_ACTIVE', 'room already has a pending or active chain session', { sessionIdHex: existingSid });
    }
    const hostPeer = peers.find((p) => p.peerId === hostPeerId);
    if (!hostPeer || hostPeer.playerId !== hostPlayerId || hostPeer.role === 'spectator') {
      throw bankError(403, 'NOT_HOST', 'hostPlayerId/hostPeerId must identify the room host');
    }
    const humans = peers.filter((p) => p.role !== 'spectator' && typeof p.playerId === 'string' && p.playerId);
    const expectedOthers = humans.filter((p) => p.playerId !== hostPlayerId).map((p) => p.playerId).sort();
    if (!Array.isArray(seatPlayerIds)) throw bankError(400, 'SEAT_PLAYER_MISMATCH', 'seatPlayerIds array required', { expected: [hostPlayerId, ...expectedOthers] });
    const R = seatPlayerIds.length;
    if (!Number.isInteger(R) || R < 1 || R > 8) throw bankError(400, 'SEAT_PLAYER_MISMATCH', 'seatPlayerIds length must be 1..8', { expected: [hostPlayerId, ...expectedOthers] });
    if (seatPlayerIds[0] !== hostPlayerId) throw bankError(400, 'SEAT_PLAYER_MISMATCH', 'seat 0 must be the host', { expected: [hostPlayerId, ...expectedOthers] });
    const gotOthers = seatPlayerIds.slice(1);
    if (new Set(seatPlayerIds).size !== R || gotOthers.length !== expectedOthers.length || gotOthers.some((p, i) => p !== expectedOthers[i])) {
      throw bankError(400, 'SEAT_PLAYER_MISMATCH', 'human seats must be host + all other online non-spectator members sorted by playerId', { expected: [hostPlayerId, ...expectedOthers] });
    }
    if (R > 8) throw bankError(400, 'BAD_SEATS', 'too many human players');
    const bc = Number(botCount);
    if (!Number.isInteger(bc) || bc < 0 || bc > 7) throw bankError(400, 'BAD_SEATS', 'botCount must be an integer 0..7');
    const N = R + bc;
    if (N < 2 || N > 8) throw bankError(400, 'BAD_SEATS', 'total seats must be 2..8');
    if (profile !== 'online' && profile !== 'online-far') throw bankError(400, 'BAD_PROFILE', 'profile must be online or online-far');
    if (stakePerPlayer !== undefined && Number(stakePerPlayer) !== Number(this.cfg.stakePerPlayer)) {
      throw bankError(400, 'STAKE_MISMATCH', 'stakePerPlayer does not match server configuration');
    }
    if (settings !== undefined && settings !== null && (typeof settings !== 'object' || Array.isArray(settings))) {
      throw bankError(400, 'BAD_SETTINGS', 'settings must be an object');
    }
    const cleanSettings = {};
    const rawSettings = settings && typeof settings === 'object' ? settings : {};
    if (rawSettings.boardId !== undefined) {
      if (typeof rawSettings.boardId !== 'string' || !BOARD_IDS.includes(rawSettings.boardId)) {
        throw bankError(400, 'BAD_SETTINGS', 'settings.boardId must be a whitelisted board id');
      }
      cleanSettings.boardId = rawSettings.boardId;
    }
    if (rawSettings.trophiesToWin !== undefined) {
      if (!Number.isInteger(rawSettings.trophiesToWin) || rawSettings.trophiesToWin < 1 || rawSettings.trophiesToWin > 10) {
        throw bankError(400, 'BAD_SETTINGS', 'settings.trophiesToWin must be an integer in 1..10');
      }
      cleanSettings.trophiesToWin = rawSettings.trophiesToWin;
    }
    if (rawSettings.minigameEveryRounds !== undefined) {
      const mer = rawSettings.minigameEveryRounds;
      if (!Number.isInteger(mer) || mer < 0 || mer > 5) {
        throw bankError(400, 'BAD_SETTINGS', 'settings.minigameEveryRounds must be an integer in 0..5');
      }
      cleanSettings.minigameEveryRounds = mer;
    }
    const missingPlayerIds = seatPlayerIds.filter((pid) => !this.ledger.accountBindings.get(pid));
    if (missingPlayerIds.length) {
      throw bankError(409, 'PLAYER_KEY_NOT_BOUND', 'all human players must register a chain key first', { missingPlayerIds });
    }
    const plannedPubkeys = seatPlayerIds.map((pid) => this.ledger.accountBindings.get(pid));
    let sessionIdHex = null;
    for (let i = 0; i < 8; i += 1) {
      const cand = crypto.randomBytes(16).toString('hex');
      if (!this.ledger.sessions.has(cand)) { sessionIdHex = cand; break; }
    }
    if (!sessionIdHex) throw bankError(500, 'SESSION_ID_COLLISION', 'could not allocate session id');
    const genesisSeed = crypto.randomBytes(32);
    const roster = [];
    for (let i = 0; i < R; i += 1) {
      const peer = peers.find((p) => p.playerId === seatPlayerIds[i]);
      roster.push({ id: peer.peerId, name: String(peer.name || `玩家${i + 1}`).slice(0, 24), isBot: false });
    }
    for (let s = R; s < N; s += 1) roster.push({ id: `bot:${s}`, name: `机器人${s - R + 1}`, isBot: true });
    const initial = createInitialPartyState({
      seed32: genesisSeed, sessionIdHex, roster,
      rules: {
        settings: cleanSettings, maxEpochs: PARTY_DEFAULTS.maxEpochs,
        botDelayFrames: PARTY_DEFAULTS.botDelayFrames, turnTimeoutFrames: PARTY_DEFAULTS.turnTimeoutFrames,
      },
    });
    const initialStateHex = bytesToHex(serializePartyState(initial));
    const initialStateRootHex = bytesToHex(partyStateRoot(initial));
    const params = { ...PARTY_PROFILES[profile], rewardPerEpoch: Number(this.cfg.rewardPerEpoch) };
    const paramErrs = validateChainParams(params);
    if (paramErrs.length) throw bankError(500, 'BAD_PROFILE_PARAMS', paramErrs.join('; '));
    const expectedFeeNonces = plannedPubkeys.map(() => crypto.randomBytes(4).readUInt32BE(0));
    const minerSlots = this.computeMinerSlots(peers.map((p) => p.peerId), hostPeerId, 0)
      .map((slot) => this._slotWithOwner(slot, peers));
    const rewardPerEpoch = Number(this.cfg.rewardPerEpoch);
    const feeCreate = Number(this.cfg.feeCreate);
    const stake = Number(this.cfg.stakePerPlayer);
    const rewardBudget = BigInt(rewardPerEpoch) * BigInt(PARTY_DEFAULTS.maxEpochs);
    const escrowRef = `chain-bank:${sessionIdHex}`;
    const feePlan = buildFeePlan({ sessionIdHex, feeCreate, stakePerPlayer: stake, expectedFeeNonces, plannedPubkeys });
    const meta = {
      roomId, profile, settings: cleanSettings, botCount: bc, seatPlayerIds: [...seatPlayerIds], roster,
      genesisSeedHex: bytesToHex(genesisSeed), initialStateHex, initialStateRootHex,
      rulesHashHex: PARTY_RULES_HASH_HEX, escrowRef, params: { ...params }, rewardPerEpoch,
      stakePerPlayer: stake, feeCreate, minerSlots, feePlan, continuationGen: 0,
    };
    this.ledger.requestSession({
      hostPubkey: plannedPubkeys[0], rulesHash: PARTY_RULES_HASH_BYTES, rewardBudget, feeCreate, feeJoin: 0n,
      escrowRef, sessionId: sessionIdHex, kind: 'party', funderPubkey: this.funderPubkey, stakePerPlayer: BigInt(stake),
      seatCount: N, seatIsBot: Array.from({ length: N }, (_, i) => i >= R), expectedFeeNonces, plannedPubkeys, meta,
      nowMs: this.now(),
    });
    this._roomBlockingAdd(roomId, sessionIdHex);
    this.activeRoomSession.set(roomId, sessionIdHex);
    if (perMinute > 0 && typeof hostPlayerId === 'string' && hostPlayerId) {
      const recent = (this.sessionRequestTimesByPlayer.get(hostPlayerId) || []).filter((t) => nowMs - t < 60000);
      recent.push(nowMs);
      this.sessionRequestTimesByPlayer.set(hostPlayerId, recent);
    }
    this.onRoomEvent(roomId, 'chain-bank', { subtype: 'prepare', sessionIdHex, status: 'pending' });
    return { ...this.getSessionJson(sessionIdHex), sessionIdHex };
  }

  submitMinerKey({ sessionIdHex, peerId, minerId, pubkeyHex, phase = 'initial' } = {}) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const mid = Number(minerId);
    if (typeof pubkeyHex !== 'string' || !PUBKEY_RE.test(pubkeyHex)) throw bankError(400, 'BAD_PUBKEY', 'pubkeyHex must be 64 hex chars');
    const pk = pubkeyHex.toLowerCase();
    if (phase === 'continue') {
      const plan = this.continuePlans.get(sid);
      if (!plan) throw bankError(409, 'CONTINUE_PLAN_NOT_READY', 'call continue-prepare first');
      const slot = plan.minerSlots.find((m) => Number(m.id) === mid);
      if (!slot) throw bankError(400, 'BAD_MINERS', 'unknown miner slot');
      if (slot.ownerPeerId !== peerId) throw bankError(403, 'NOT_SLOT_OWNER', 'only the slot owner may submit this miner key');
      const s = this.ledger.sessions.get(sid);
      const existing = plan.pubkeys[String(mid)];
      if (existing) {
        if (existing === pk) return { ok: true, duplicate: true, submitted: false, ready: Object.keys(plan.pubkeys).length === 4 };
        throw bankError(409, 'MINER_KEY_LOCKED', 'miner key already locked for this continuation slot');
      }
      for (const [k, v] of Object.entries(plan.pubkeys)) {
        if (v === pk) throw bankError(409, 'MINER_KEY_LOCKED', `miner pubkey already used by slot ${k}`);
      }
      if (s && ((s.plannedPubkeys || []).includes(pk) || pk === s.funderPubkey)) {
        throw bankError(409, 'MINER_KEY_LOCKED', 'miner pubkey overlaps player or treasury key');
      }
      plan.pubkeys[String(mid)] = pk;
      return { ok: true, duplicate: false, submitted: true, ready: Object.keys(plan.pubkeys).length === 4 };
    }
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    const slots = (s.meta && Array.isArray(s.meta.minerSlots)) ? s.meta.minerSlots : [];
    const slot = slots.find((m) => Number(m && m.id) === mid);
    if (!slot) throw bankError(400, 'BAD_MINERS', 'unknown miner slot');
    if (slot.ownerPeerId !== peerId) throw bankError(403, 'NOT_SLOT_OWNER', 'only the slot owner may submit this miner key');
    if (s.status !== 'pending') {
      if (s.status === 'active') return { ok: true, duplicate: true, submitted: false, activated: true, ready: true, sessionIdHex: sid };
      throw bankError(409, 'BAD_STATUS', `session is ${s.status}`);
    }
    if (this._isPendingExpired(s)) {
      this._cancelExpiredPending(s);
      throw bankError(409, 'SESSION_EXPIRED', 'pending session TTL expired and session was cancelled');
    }
    const rec = this.ledger.recordPendingMinerKey(sid, { minerId: mid, pubkeyHex: pk });
    const act = this.activateSessionIfReady(sid);
    return {
      ok: true, submitted: true, duplicate: !!rec.duplicate, activated: !!(act && act.activated), ready: !!(act && act.ready),
      missingMinerIds: act && act.missingMinerIds, missingFeePids: act && act.missingFeePids,
      reason: act && act.reason, sessionIdHex: sid,
    };
  }

  submitFee({ sessionIdHex, playerId, pid, feeRecordHex } = {}) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    const seats = (s.meta && s.meta.seatPlayerIds) || [];
    const idx = Number(pid);
    if (!Number.isInteger(idx) || idx < 0 || idx >= seats.length) throw bankError(400, 'BAD_PID', 'pid out of range');
    if (seats[idx] !== playerId) throw bankError(403, 'FEE_PID_NOT_YOURS', 'players may only submit their own seat fee record');
    if (s.status === 'active') return { ok: true, duplicate: true, submitted: false, activated: true, ready: true, sessionIdHex: sid };
    if (s.status !== 'pending') throw bankError(409, 'BAD_STATUS', `session is ${s.status}`);
    if (this._isPendingExpired(s)) {
      this._cancelExpiredPending(s);
      throw bankError(409, 'SESSION_EXPIRED', 'pending session TTL expired and session was cancelled');
    }
    const rec = this.ledger.recordPendingFeeRecord(sid, { pid: idx, feeRecordHex });
    const act = this.activateSessionIfReady(sid);
    return {
      ok: true, submitted: true, duplicate: !!rec.duplicate, activated: !!(act && act.activated), ready: !!(act && act.ready),
      missingMinerIds: act && act.missingMinerIds, missingFeePids: act && act.missingFeePids,
      reason: act && act.reason, sessionIdHex: sid,
    };
  }

  _genesisFieldsForPending(s) {
    const meta = s.meta;
    const players = [];
    for (let pid = 0; pid < (s.plannedPubkeys || []).length; pid += 1) {
      const bytes = hexToBytes(s.pendingFeeRecords[String(pid)]);
      players.push({ pubkey: hexToBytes(s.plannedPubkeys[pid]), feeRecord: { ...decodeFeeRecord(bytes), bytes } });
    }
    const miners = [...(meta.minerSlots || [])].sort((a, b) => a.id - b.id).map((slot) => ({
      id: Number(slot.id), pubkey: hexToBytes(s.pendingMinerKeys[String(slot.id)]),
    }));
    return {
      sessionId: hexToBytes(s.sessionIdHex), rulesHash: PARTY_RULES_HASH_BYTES, players, miners,
      initialStateRoot: hexToBytes(meta.initialStateRootHex), seed: hexToBytes(meta.genesisSeedHex),
      params: meta.params, escrowRef: meta.escrowRef, initialState: hexToBytes(meta.initialStateHex),
    };
  }

  activateSessionIfReady(sessionIdHex) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    if (s.kind !== 'party') throw bankError(400, 'BAD_KIND', 'not a party session');
    if (s.status === 'active') {
      return { ok: true, ready: true, duplicate: true, activated: true, sessionIdHex: sid, session: this.getSessionJson(sid) };
    }
    if (s.status !== 'pending') throw bankError(409, 'BAD_STATUS', `session is ${s.status}`);
    if (this._isPendingExpired(s)) {
      this._cancelExpiredPending(s);
      throw bankError(409, 'SESSION_EXPIRED', 'pending session TTL expired and session was cancelled');
    }
    const roomIdForGuard = s.meta && s.meta.roomId;
    if (roomIdForGuard) {
      const currentSid = this._findRoomBlockingSessionId(roomIdForGuard);
      if (currentSid && currentSid !== sid) {
        throw bankError(409, 'ROOM_CHAIN_SESSION_ACTIVE', 'another chain session is current for this room', { sessionIdHex: currentSid });
      }
    }
    const meta = s.meta;
    const pendingMinerKeys = s.pendingMinerKeys || {};
    const pendingFeeRecords = s.pendingFeeRecords || {};
    const slotIds = (meta && meta.minerSlots ? meta.minerSlots : [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }]).map((m) => Number(m.id));
    const R = (s.plannedPubkeys || []).length;
    const missingMinerIds = slotIds.filter((id) => !pendingMinerKeys[String(id)]);
    const missingFeePids = [];
    for (let pid = 0; pid < R; pid += 1) if (!pendingFeeRecords[String(pid)]) missingFeePids.push(pid);
    if (missingMinerIds.length || missingFeePids.length) {
      return { ok: true, ready: false, activated: false, missingMinerIds, missingFeePids };
    }
    const sortedSlotIds = slotIds.slice().sort((a, b) => a - b);
    for (const id of sortedSlotIds) {
      const pk = pendingMinerKeys[String(id)];
      if (!this.ledger.getAccount(pk)) this.ledger.createAccount(pk, { balance: 0n });
    }
    const gFields = this._genesisFieldsForPending(s);
    const preimage = encodeGenesisPreimage(gFields);
    const genesisPreimageHex = bytesToHex(preimage);
    const genesisHashHex = bytesToHex(blake3(preimage));
    const miners = sortedSlotIds.map((id) => ({ id, pubkey: pendingMinerKeys[String(id)] }));
    const players = [];
    for (let pid = 0; pid < R; pid += 1) {
      const bytes = hexToBytes(pendingFeeRecords[String(pid)]);
      players.push({ playerId: pid, pubkey: s.plannedPubkeys[pid], feeRecord: { ...decodeFeeRecord(bytes), bytes } });
    }
    try {
      this.ledger.activateSession(sid, {
        players, miners, params: meta.params, genesisHash: genesisHashHex,
        initialStateRoot: meta.initialStateRootHex, initialStateHex: meta.initialStateHex, nowMs: this.now(),
      });
    } catch (err) {
      if (err instanceof LedgerError && err.code === 'INSUFFICIENT_BALANCE') {
        return { ok: true, ready: false, activated: false, reason: 'INSUFFICIENT_BALANCE', missingMinerIds: [], missingFeePids: [] };
      }
      throw err;
    }
    this._roomBlockingAdd(s.meta && s.meta.roomId, sid);
    this._sessionGenesisCache.set(sid, { genesisPreimageHex, genesisHashHex });
    this.onRoomEvent(meta.roomId, 'chain-bank', { subtype: 'activated', sessionIdHex: sid, status: 'active' });
    return { ok: true, ready: true, activated: true, duplicate: false, sessionIdHex: sid, session: this.getSessionJson(sid) };
  }

  // ------------------------------------------------------------------
  // Verified prefix cache + full-chain replay settlement
  // ------------------------------------------------------------------

  _makeReplayContext(s, playerCount) {
    const sid = s.sessionIdHex;
    const engine = createPartyEngine({ sessionId: hexToBytes(sid) });
    const meta = s.meta || {};
    const params = meta.params || s.params;
    const initPs = engine.deserializeState(hexToBytes(meta.initialStateHex || s.initialStateHex));
    const minerIds = (s.miners || []).map((m) => m.id).sort((a, b) => a - b);
    const minerPubKeys = {};
    for (const m of s.miners || []) minerPubKeys[m.id] = hexToBytes(m.pubkey);
    let genesisHashBytes = s.genesisHash;
    if (!genesisHashBytes) {
      const gJson = jsonSafeGenesis(s);
      genesisHashBytes = blake3(encodeGenesisPreimage(assembleGenesisFields(gJson)));
    }
    const stateObj = {
      sessionId: hexToBytes(sid), playerCount, k: params.k, minerIds, minerPubKeys,
      confirmedState: initPs, confirmedEpoch: -1, confirmedTipHash: genesisHashBytes.slice(),
      confirmedStateRoot: hexToBytes(meta.initialStateRootHex || bytesToHex(s.initialStateRoot)),
      blocks: [], consecutiveMismatches: 0, anomaly: false, auditTriggered: false, needsSync: false,
      mismatchThreshold: 5, divergences: [],
    };
    return { engine, verifyFn: CACHED_VERIFY, stateObj };
  }

  submitBlocks({ sessionIdHex, blocks } = {}) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    if (s.kind !== 'party') throw bankError(400, 'BAD_KIND', 'not a party session');
    if (s.status !== 'active') throw bankError(409, 'BAD_STATUS', `session is ${s.status}`);
    if (!Array.isArray(blocks) || blocks.length < 1 || blocks.length > 64) throw bankError(400, 'BAD_BLOCKS', 'blocks must be 1..64 entries');
    const maxPayloadBytes = this._partyMaxPayloadBytes(s);
    const normBlocks = blocks.map((b) => normalizeBlockInput(b, maxPayloadBytes));
    let prefix = this.verifiedPrefixes.get(sid);
    if (!prefix) {
      prefix = { records: [], ctx: null, lastBlockAtMs: 0, bytes: 0 };
      this.verifiedPrefixes.set(sid, prefix);
    }
    if (!prefix.ctx) prefix.ctx = this._makeReplayContext(s, (s.players || []).length);
    const maxBlocks = PARTY_DEFAULTS.maxEpochs + 8;
    let accepted = 0;
    for (const b of normBlocks) {
      let h;
      try { h = decodeBlockHeader(hexToBytes(b.headerHex)); } catch { break; }
      const epoch = h.epoch;
      if (epoch < prefix.records.length) continue;
      if (epoch > prefix.records.length) break;
      if (prefix.records.length >= maxBlocks) break;
      const res = applyVerifiedBlockToState(prefix.ctx.stateObj, {
        epoch, view: 0, headerBytes: hexToBytes(b.headerHex), payloads: b.payloadsHex, commits: b.commitsHex,
      }, prefix.ctx.verifyFn, prefix.ctx.engine);
      if (!res.ok) break;
      const record = { headerHex: b.headerHex, payloadsHex: [...b.payloadsHex], commitsHex: [...b.commitsHex] };
      prefix.records.push(record);
      prefix.bytes = (prefix.bytes || 0) + this._verifiedRecordBytes(record);
      accepted += 1;
    }
    if (accepted > 0) prefix.lastBlockAtMs = this.now();
    this._enforceVerifiedPrefixBudget(sid);
    return { ok: true, accepted, contiguousHeight: prefix.records.length - 1, nextEpoch: prefix.records.length };
  }

  _verifiedRecordBytes(record) {
    let bytes = 256 + (record.headerHex ? record.headerHex.length : 0);
    for (const p of record.payloadsHex || []) bytes += (p ? p.length : 0) + 8;
    for (const c of record.commitsHex || []) bytes += (c ? c.length : 0) + 8;
    return bytes;
  }

  _estimateVerifiedPrefixBytes(prefix) {
    let total = 0;
    for (const r of prefix.records || []) total += this._verifiedRecordBytes(r);
    return total;
  }

  /** Keep verifiedPrefixes under chainBank.maxVerifiedPrefixBytes: evict terminal / oldest sessions first. */
  _enforceVerifiedPrefixBudget(keepSid = null) {
    const max = Number(this.cfg.maxVerifiedPrefixBytes ?? 0);
    if (!Number.isFinite(max) || max <= 0) return 0;
    let total = 0;
    for (const p of this.verifiedPrefixes.values()) {
      if (p.bytes === undefined) p.bytes = this._estimateVerifiedPrefixBytes(p);
      total += p.bytes;
    }
    if (total <= max) return 0;
    const candidates = [];
    for (const [sid, p] of this.verifiedPrefixes.entries()) {
      if (sid === keepSid) continue;
      const s = this.ledger.sessions.get(sid);
      const terminal = !s || s.status === 'settled' || s.status === 'cancelled' || s.status === 'continued';
      candidates.push({ sid, p, terminal: terminal ? 0 : 1, atMs: Number(p.lastBlockAtMs || 0) });
    }
    candidates.sort((a, b) => (a.terminal - b.terminal) || (a.atMs - b.atMs));
    let evicted = 0;
    for (const c of candidates) {
      if (total <= max) break;
      this.verifiedPrefixes.delete(c.sid);
      total -= c.p.bytes || 0;
      evicted += 1;
    }
    return evicted;
  }

  getVerifiedBlocks(sessionIdHex, fromEpoch) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    const fe = Number(fromEpoch);
    if (!Number.isInteger(fe) || fe < 0 || fe > 1000000) throw bankError(400, 'BAD_FROM_EPOCH', 'fromEpoch must be an integer 0..1000000');
    const prefix = this.verifiedPrefixes.get(sid);
    const records = prefix ? prefix.records : [];
    return {
      ok: true, nextEpoch: records.length,
      blocks: records.slice(fe, fe + 100).map((r) => ({ headerHex: r.headerHex, payloadsHex: [...r.payloadsHex], commitsHex: [...r.commitsHex] })),
    };
  }

  _ladderEligibility(s, result, winnerSeat, nowMs = this.now()) {
    const ladderCfg = this.ladderCfg || {};
    if (ladderCfg.enabled === false || !this.ladder) return { reason: 'LADDER_DISABLED', humans: [], winnerId: null };
    if (Number(result) !== END_RESULT.NORMAL) return { reason: 'BOT_OR_DRAW', humans: [], winnerId: null };
    const seatPks = s.seatPubkeys || [];
    const winPk = seatPks[Number(winnerSeat)];
    const winnerId = winPk ? this.ledger.bindingOwners.get(winPk) : null;
    if (!winnerId) return { reason: 'BOT_OR_DRAW', humans: [], winnerId: null };
    const humans = [];
    const seen = new Set();
    for (let i = 0; i < seatPks.length; i += 1) {
      const pk = seatPks[i];
      if (!pk) continue;
      const pid = this.ledger.bindingOwners.get(pk);
      if (!pid || seen.has(pid)) continue;
      seen.add(pid);
      const rosterEntry = s.meta && Array.isArray(s.meta.roster) ? s.meta.roster[i] : null;
      humans.push({ playerId: pid, name: (rosterEntry && rosterEntry.name) ? rosterEntry.name : `玩家${i + 1}` });
    }
    if (humans.length < LADDER_RULES.minPlayers) return { reason: 'MIN_HUMANS', humans, winnerId };
    if (!humans.some((h) => h.playerId === winnerId)) return { reason: 'BOT_OR_DRAW', humans, winnerId };
    const minMatchMs = Number(ladderCfg.minMatchMs || 0);
    const started = Number(s.rootActivatedAtMs !== null && s.rootActivatedAtMs !== undefined ? s.rootActivatedAtMs : (s.activatedAtMs || 0));
    if (nowMs - started < minMatchMs) return { reason: 'MIN_MATCH_DURATION', humans, winnerId };
    return { reason: null, humans, winnerId };
  }

  _ladderOutcomeForSettled(s, { result, winnerSeat }) {
    const sid = s.sessionIdHex;
    const cached = this._ladderOutcomeBySid.get(sid);
    if (cached) return { ...cached };
    let outcome;
    if (this.ladder && s.rootMatchId && typeof this.ladder.hasMatch === 'function' && this.ladder.hasMatch(s.rootMatchId)) {
      outcome = { ladderRecorded: true, ladderSkipped: null };
    } else {
      const atMs = Number.isFinite(Number(s.settledAtMs)) && s.settledAtMs !== null && s.settledAtMs !== undefined
        ? Number(s.settledAtMs) : this.now();
      const el = this._ladderEligibility(s, result, winnerSeat, atMs);
      outcome = { ladderRecorded: false, ladderSkipped: el.reason || 'LADDER_ERROR' };
    }
    this._ladderOutcomeBySid.set(sid, { ...outcome });
    return outcome;
  }

  _maybeRecordLadder(s, decodedEnd, settlement) {
    const el = this._ladderEligibility(s, decodedEnd.result, decodedEnd.winnerSeat);
    if (el.reason) return { recorded: false, skipped: el.reason };
    try {
      this.ladder.recordMatch({ matchId: s.rootMatchId, roomId: (s.meta && s.meta.roomId) || '', players: el.humans, winnerId: el.winnerId });
      return { recorded: true, skipped: null };
    } catch (err) {
      this.logger?.warn?.('ladder record failed', err);
      return { recorded: false, skipped: 'LADDER_ERROR' };
    }
  }

  settleSessionWithReplay({ sessionIdHex, endBlockHex, rewards, blocks } = {}) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    if (s.kind !== 'party') throw bankError(400, 'BAD_KIND', 'not a party session');
    if (s.status !== 'settled' && s.status !== 'active') throw bankError(409, 'BAD_STATUS', `session is ${s.status}`);
    if (typeof endBlockHex !== 'string' || !isHexString(endBlockHex)) throw bankError(400, 'BAD_END_BLOCK', 'endBlockHex must be hex');
    const rawEnd = hexToBytes(endBlockHex);
    let decodedEnd;
    try { decodedEnd = decodeEndBlock(rawEnd); } catch (err) { throw bankError(400, 'BAD_END_BLOCK', err.message); }
    const roomId = s.meta && s.meta.roomId;
    if (s.status === 'settled') {
      const roomIdSettled = s.meta && s.meta.roomId;
      this._roomBlockingRemove(roomIdSettled, sid);
      const r = this.ledger.settleSession(sid, { endBlock: rawEnd, rewards: Array.isArray(rewards) ? rewards : [], headers: [], nowMs: this.now() });
      const st = r.settlement || {};
      const lad = this._ladderOutcomeForSettled(s, { result: st.result, winnerSeat: st.winnerSeat });
      this.onRoomEvent(roomId, 'chain-bank', {
        subtype: 'settled', sessionIdHex: sid, status: 'settled', result: st.result, winnerSeat: st.winnerSeat,
        poolPayouts: st.poolPayouts || [], ladderRecorded: lad.ladderRecorded, ladderSkipped: lad.ladderSkipped,
      });
      return {
        ok: true, duplicate: true, settlement: r.settlement, session: this.ledger.getSession(sid),
        ladderRecorded: lad.ladderRecorded, ladderSkipped: lad.ladderSkipped, winnerSeat: st.winnerSeat, result: st.result,
      };
    }
    if (s.status !== 'active') throw bankError(409, 'BAD_STATUS', `session is ${s.status}`);
    if (!Array.isArray(blocks) || blocks.length === 0) throw bankError(400, 'CHAIN_DISCONTINUITY', 'blocks required');
    // O(1) bound before comparing against EndBlock: a party chain can never exceed maxEpochs+8 blocks.
    if (blocks.length > PARTY_DEFAULTS.maxEpochs + 8) throw bankError(400, 'CHAIN_DISCONTINUITY', 'too many blocks');
    if (blocks.length !== decodedEnd.lastEpoch + 1) {
      throw bankError(400, 'CHAIN_DISCONTINUITY', `expected ${decodedEnd.lastEpoch + 1} blocks for lastEpoch ${decodedEnd.lastEpoch}, got ${blocks.length}`);
    }
    const R = (s.players || []).length;
    const maxPayloadBytes = this._partyMaxPayloadBytes(s);
    const normBlocks = blocks.map((b) => normalizeBlockInput(b, maxPayloadBytes));
    const ctx = this._makeReplayContext(s, R);
    const proposerCounts = new Map();
    let lastRes = null;
    for (let i = 0; i < normBlocks.length; i += 1) {
      const b = normBlocks[i];
      let h;
      try { h = decodeBlockHeader(hexToBytes(b.headerHex)); } catch { throw bankError(400, 'REPLAY_VERIFICATION_FAILED', `block ${i}: bad header`); }
      if (h.epoch !== i) throw bankError(400, 'REPLAY_VERIFICATION_FAILED', `block ${i}: unexpected epoch ${h.epoch}`);
      const res = applyVerifiedBlockToState(ctx.stateObj, {
        epoch: i, view: 0, headerBytes: hexToBytes(b.headerHex), payloads: b.payloadsHex, commits: b.commitsHex,
      }, ctx.verifyFn, ctx.engine);
      if (!res.ok) {
        const code = res.reason === 'state root mismatch' ? 'REPLAY_STATE_ROOT_MISMATCH' : 'REPLAY_VERIFICATION_FAILED';
        throw bankError(400, code, `block ${i}: ${res.error || res.reason || 'verification failed'}`);
      }
      proposerCounts.set(h.proposerId, (proposerCounts.get(h.proposerId) || 0) + 1);
      lastRes = res;
    }
    if (!bytesEqual(ctx.stateObj.confirmedTipHash, decodedEnd.lastBlockHash)) {
      throw bankError(400, 'CHAIN_DISCONTINUITY', 'last block hash does not match EndBlock lastBlockHash');
    }
    const params = (s.meta && s.meta.params) || s.params;
    const rewardPerEpoch = BigInt(params.rewardPerEpoch);
    const expectedRewards = computeProposerRewards(proposerCounts, rewardPerEpoch);
    const reqRewards = (Array.isArray(rewards) ? rewards : []).map((r) => ({
      minerId: Number(r && r.minerId), epochs: Number(r && r.epochs !== undefined ? r.epochs : -1), amount: String(r && r.amount),
    })).sort((a, b) => a.minerId - b.minerId);
    if (reqRewards.length !== expectedRewards.length) throw bankError(400, 'REWARDS_MISMATCH', 'rewards length does not match block proposers');
    for (let i = 0; i < expectedRewards.length; i += 1) {
      const e = expectedRewards[i];
      const r = reqRewards[i];
      if (!r || r.minerId !== e.minerId || r.epochs !== e.epochs || !/^\d+$/.test(r.amount) || BigInt(r.amount) !== BigInt(e.amount)) {
        throw bankError(400, 'REWARDS_MISMATCH', `reward entry ${i} does not match block proposers`);
      }
    }
    if (decodedEnd.result === END_RESULT.NORMAL) {
      if (!lastRes || lastRes.finished !== true) throw bankError(400, 'REPLAY_NOT_FINISHED', 'replay state is not finished for a NORMAL EndBlock');
      const replayWinnerSeat = winnerSeatOfParty(ctx.stateObj.confirmedState, 0);
      if (replayWinnerSeat !== decodedEnd.winnerSeat) {
        throw bankError(400, 'WINNER_SEAT_REPLAY_MISMATCH', `replay winner seat ${replayWinnerSeat} != EndBlock winnerSeat ${decodedEnd.winnerSeat}`);
      }
    } else if (decodedEnd.result === END_RESULT.DRAW) {
      if (!lastRes || lastRes.finished !== true) throw bankError(400, 'REPLAY_NOT_FINISHED', 'replay state is not finished for a DRAW EndBlock');
    }
    const ledgerRewards = Array.isArray(rewards) ? rewards : [];
    const res = this.ledger.settleSession(sid, {
      endBlock: rawEnd, rewards: ledgerRewards, headers: normBlocks.map((b) => b.headerHex), nowMs: this.now(),
      subsidy: this._subsidyPolicy(s),
    });
    let ladderRecorded = false;
    let ladderSkipped = null;
    if (!res.duplicate) {
      const lad = this._maybeRecordLadder(s, decodedEnd, res.settlement);
      ladderRecorded = lad.recorded;
      ladderSkipped = lad.skipped;
      this._ladderOutcomeBySid.set(sid, { ladderRecorded, ladderSkipped });
    } else {
      const lad = this._ladderOutcomeForSettled(s, {
        result: res.settlement && res.settlement.result, winnerSeat: res.settlement && res.settlement.winnerSeat,
      });
      ladderRecorded = lad.ladderRecorded;
      ladderSkipped = lad.ladderSkipped;
    }
    this._roomBlockingRemove(roomId, sid);
    if (roomId && this.activeRoomSession.get(roomId) === sid) this.activeRoomSession.delete(roomId);
    if (roomId) this.lastSettledByRoom.set(roomId, { sessionIdHex: sid, atMs: this.now() });
    const st = res.settlement || {};
    this.onRoomEvent(roomId, 'chain-bank', {
      subtype: 'settled', sessionIdHex: sid, status: 'settled', result: st.result,
      winnerSeat: st.winnerSeat, poolPayouts: st.poolPayouts || [], ladderRecorded, ladderSkipped,
    });
    return {
      ok: true, duplicate: !!res.duplicate, settlement: st, session: this.ledger.getSession(sid),
      ladderRecorded, ladderSkipped, winnerSeat: st.winnerSeat, result: st.result,
    };
  }

  // ------------------------------------------------------------------
  // Continuation + cancel + sweep
  // ------------------------------------------------------------------

  continuePrepare({ sessionIdHex, onlinePeerIds, onlinePeers = null, requesterPeerId, hostPeerId } = {}) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    if (requesterPeerId !== hostPeerId) throw bankError(403, 'NOT_HOST', 'only the host can prepare a chain continuation');
    if (s.kind !== 'party' || s.status !== 'active') throw bankError(409, 'BAD_STATUS', 'only active party sessions can continue');
    const roomId = s.meta && s.meta.roomId;
    const gen = Number(this.roomContinuationGen.get(roomId) || 0) + 1;
    this.roomContinuationGen.set(roomId, gen);
    const peers = Array.isArray(onlinePeers) && onlinePeers.length
      ? onlinePeers
      : (Array.isArray(onlinePeerIds) ? onlinePeerIds.map((peerId) => ({ peerId })) : []);
    const ownerPeerIds = Array.isArray(onlinePeers) && onlinePeers.length
      ? onlinePeers.map((p) => p && p.peerId)
      : (onlinePeerIds || []);
    const minerSlots = this.computeMinerSlots(ownerPeerIds, hostPeerId, gen)
      .map((slot) => this._slotWithOwner(slot, peers));
    this.continuePlans.set(sid, { minerSlots, continuationGen: gen, pubkeys: {}, createdAtMs: this.now() });
    this.onRoomEvent(roomId, 'chain-bank', { subtype: 'continue-prepare', sessionIdHex: sid, status: 'active' });
    return { ok: true, minerSlots, continuationGen: gen };
  }

  continueSession({ sessionIdHex, requesterPeerId, hostPeerId } = {}) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    if (requesterPeerId !== hostPeerId) throw bankError(403, 'NOT_HOST', 'only the host can continue the chain');
    if (s.kind !== 'party' || s.status !== 'active') throw bankError(409, 'BAD_STATUS', 'only active party sessions can continue');
    const plan = this.continuePlans.get(sid);
    if (!plan || Object.keys(plan.pubkeys).length !== 4) {
      throw bankError(409, 'CONTINUE_PLAN_NOT_READY', 'all four new miner keys are required before continuing');
    }
    const roomId = s.meta && s.meta.roomId;
    const prefix = this.verifiedPrefixes.get(sid);
    const records = prefix ? prefix.records : [];
    const lastProgMs = Math.max(Number(s.activatedAtMs || 0), (prefix && prefix.lastBlockAtMs) || 0, this.chainBankStartedAtMs);
    if (this.now() - lastProgMs < this.cfg.continueMinIdleMs) {
      throw bankError(409, 'CHAIN_NOT_IDLE_LONG_ENOUGH', 'chain is still making progress; wait before continuing');
    }
    if (this.now() - (this.lastContinueAtByRoom.get(roomId) || 0) < 30000) {
      throw bankError(409, 'CONTINUE_COOLDOWN', 'continuation cooldown active for this room');
    }
    const R = (s.players || []).length;
    const ctx = this._makeReplayContext(s, R);
    const proposerCounts = new Map();
    for (let i = 0; i < records.length; i += 1) {
      const b = records[i];
      let h;
      try { h = decodeBlockHeader(hexToBytes(b.headerHex)); } catch { throw bankError(409, 'CONTINUE_REPLAY_FAILED', `block ${i}: bad header`); }
      if (h.epoch !== i) throw bankError(409, 'CONTINUE_REPLAY_FAILED', `block ${i}: unexpected epoch ${h.epoch}`);
      const res = applyVerifiedBlockToState(ctx.stateObj, {
        epoch: i, view: 0, headerBytes: hexToBytes(b.headerHex), payloads: b.payloadsHex, commits: b.commitsHex,
      }, ctx.verifyFn, ctx.engine);
      if (!res.ok) throw bankError(409, 'CONTINUE_REPLAY_FAILED', `block ${i}: ${res.error || res.reason || 'verification failed'}`);
      proposerCounts.set(h.proposerId, (proposerCounts.get(h.proposerId) || 0) + 1);
      if (res.finished) throw bankError(409, 'ALREADY_FINISHED_SETTLE_INSTEAD', 'chain already finished; settle instead of continuing');
    }
    const curPs = ctx.stateObj.confirmedState;
    if (curPs.core.phase === 'finished') throw bankError(409, 'ALREADY_FINISHED_SETTLE_INSTEAD', 'chain already finished; settle instead of continuing');
    const oldParams = (s.meta && s.meta.params) || s.params;
    const rewardPerEpochOld = BigInt(oldParams.rewardPerEpoch);
    const prevCredits = computeProposerRewards(proposerCounts, rewardPerEpochOld).map((r) => {
      const m = (s.miners || []).find((x) => Number(x.id) === Number(r.minerId));
      return { minerId: r.minerId, pubkey: m.pubkey, epochs: r.epochs, amount: r.amount };
    });
    const newSid = crypto.randomBytes(16).toString('hex');
    const newSeedHex = crypto.randomBytes(32).toString('hex');
    const newParams = { ...oldParams };
    const newMiners = plan.minerSlots.slice().sort((a, b) => a.id - b.id).map((slot) => ({ id: Number(slot.id), pubkey: plan.pubkeys[String(slot.id)] }));
    const newInitialStateBytes = serializePartyState(curPs);
    const newInitialStateHex = bytesToHex(newInitialStateBytes);
    const newInitialStateRootHex = bytesToHex(partyStateRoot(curPs));
    const newMeta = {
      ...JSON.parse(JSON.stringify(s.meta)),
      minerSlots: JSON.parse(JSON.stringify(plan.minerSlots)),
      continuationGen: plan.continuationGen, genesisSeedHex: newSeedHex,
      initialStateHex: newInitialStateHex, initialStateRootHex: newInitialStateRootHex,
      escrowRef: `chain-bank:${newSid}`, params: JSON.parse(JSON.stringify(newParams)),
    };
    const genesisFields = {
      sessionId: hexToBytes(newSid), rulesHash: PARTY_RULES_HASH_BYTES,
      players: (s.feeRecordBytesList || []).map((recHex, i) => {
        const bytes = hexToBytes(recHex);
        return { pubkey: hexToBytes(s.plannedPubkeys[i]), feeRecord: { ...decodeFeeRecord(bytes), bytes } };
      }),
      miners: newMiners.map((m) => ({ id: m.id, pubkey: hexToBytes(m.pubkey) })),
      initialStateRoot: hexToBytes(newInitialStateRootHex), seed: hexToBytes(newSeedHex), params: newParams,
      escrowRef: newMeta.escrowRef, initialState: newInitialStateBytes,
    };
    const newPreimage = encodeGenesisPreimage(genesisFields);
    const newGenesisHashHex = bytesToHex(blake3(newPreimage));
    const newRewardBudget = BigInt(newParams.rewardPerEpoch) * BigInt(curPs.maxEpochs);
    this.ledger.continueSession(sid, {
      newSessionId: newSid, newMiners, newParams, newGenesisHash: newGenesisHashHex,
      newInitialStateRoot: newInitialStateRootHex, newInitialStateHex, prevCredits,
      newRewardBudget, newMeta, nowMs: this.now(),
      subsidy: this._subsidyPolicy(s),
    });
    this.continuePlans.delete(sid);
    this.verifiedPrefixes.delete(sid);
    this._roomBlockingRemove(roomId, sid);
    this._roomBlockingAdd(roomId, newSid);
    if (roomId) this.activeRoomSession.set(roomId, newSid);
    if (roomId) this.lastContinueAtByRoom.set(roomId, this.now());
    this._sessionGenesisCache.set(newSid, { genesisPreimageHex: bytesToHex(newPreimage), genesisHashHex: newGenesisHashHex });
    this.onRoomEvent(roomId, 'chain-bank', { subtype: 'continued', oldSessionIdHex: sid, sessionIdHex: newSid, status: 'active' });
    return { ...this.getSessionJson(newSid), ok: true, oldSessionIdHex: sid, sessionIdHex: newSid };
  }

  cancelSession({ sessionIdHex, requesterPeerId, hostPeerId, reason } = {}) {
    const sid = String(sessionIdHex || '').toLowerCase();
    const s = this.ledger.sessions.get(sid);
    if (!s) throw bankError(404, 'NO_SESSION', 'unknown chain session');
    if (s.status === 'active') throw bankError(409, 'ACTIVE_CANCEL_DISABLED', 'active chain sessions cannot be cancelled manually');
    if (s.status === 'settled' || s.status === 'continued') throw bankError(409, 'BAD_STATUS', `session is ${s.status}`);
    if (s.status === 'pending' && requesterPeerId !== hostPeerId) throw bankError(403, 'NOT_HOST', 'only the host can cancel a pending session');
    const res = this.ledger.cancelSession(sid, { reason: typeof reason === 'string' && reason ? reason : 'cancelled', nowMs: this.now() });
    const roomId = s.meta && s.meta.roomId;
    if (roomId) this.lastSessionCancelByRoom.set(roomId, this.now());
    this._roomBlockingRemove(roomId, sid);
    this.continuePlans.delete(sid);
    this.verifiedPrefixes.delete(sid);
    if (roomId && this.activeRoomSession.get(roomId) === sid) this.activeRoomSession.delete(roomId);
    if (!res.duplicate) this.onRoomEvent(roomId, 'chain-bank', { subtype: 'cancelled', sessionIdHex: sid, status: 'cancelled' });
    return res;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try { this._sweep(); } catch (err) { this.logger?.warn?.('chain-bank sweep failed', err); }
    }, 30000);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  _maybeCompactWal(minBytes) {
    if (!this.cfg.walCompaction || !this.ledger || !this.ledger.walPath) return null;
    try {
      const walPath = this.ledger.walPath;
      if (!fs.existsSync(walPath)) return null;
      const bytes = fs.statSync(walPath).size;
      if (!(bytes > Number(minBytes || 0))) return null;
      const res = this.ledger.compact();
      this.logger?.info?.(`chain-bank: compacted WAL ${res.walBytesBefore} -> ${res.walBytesAfter} bytes at seq ${res.seq}`);
      return res;
    } catch (err) {
      this.logger?.warn?.('chain-bank: WAL compaction failed', err);
      return null;
    }
  }

  _sweep() {
    const now = this.now();
    const res = this.ledger.expireSessions({
      nowMs: now, pendingTtlMs: this.cfg.pendingTtlMs, activeTtlMs: this.cfg.activeTtlMs,
    });
    const expired = Array.isArray(res.expired) ? res.expired : [];
    for (const item of expired) {
      const sid = item.sessionIdHex;
      const s = this.ledger.sessions.get(sid);
      const roomId = s && s.meta ? s.meta.roomId : null;
      this._roomBlockingRemove(roomId, sid);
      if (roomId && this.activeRoomSession.get(roomId) === sid) this.activeRoomSession.delete(roomId);
      this.onRoomEvent(roomId, 'chain-bank', { subtype: 'expired', sessionIdHex: sid, status: 'cancelled' });
    }
    // Terminal session retention: evict settled / cancelled / continued sessions (plus their
    // idempotency entries and per-session caches) once they are older than sessionRetentionMs.
    const retentionMs = Number(this.cfg.sessionRetentionMs);
    if (Number.isFinite(retentionMs) && retentionMs > 0) {
      for (const [sid, s] of [...this.ledger.sessions.entries()]) {
        if (s.status !== 'settled' && s.status !== 'cancelled' && s.status !== 'continued') continue;
        const endAt = Number(s.settledAtMs ?? s.cancelledAtMs ?? s.continuedAtMs ?? 0) || 0;
        if (!endAt || now - endAt < retentionMs) continue;
        const roomId = s.meta ? s.meta.roomId : null;
        this.ledger.evictTerminalSession(sid);
        this._roomBlockingRemove(roomId, sid);
        if (roomId && this.activeRoomSession.get(roomId) === sid) this.activeRoomSession.delete(roomId);
        this._ladderOutcomeBySid.delete(sid);
        this._sessionGenesisCache.delete(sid);
        this.continuePlans.delete(sid);
        this.verifiedPrefixes.delete(sid);
      }
      for (const [rid, last] of [...this.lastSettledByRoom.entries()]) {
        if (!last || now - Number(last.atMs || 0) > retentionMs || !this.ledger.sessions.has(last.sessionIdHex)) {
          this.lastSettledByRoom.delete(rid);
        }
      }
      for (const [rid, atMs] of [...this.lastContinueAtByRoom.entries()]) {
        if (now - Number(atMs || 0) <= retentionMs) continue;
        if ((this.roomBlocking.get(rid)?.size || 0) > 0) continue;
        this.lastContinueAtByRoom.delete(rid);
        this.roomContinuationGen.delete(rid);
      }
    }
    for (const sid of [...this._ladderOutcomeBySid.keys()]) {
      if (!this.ledger.sessions.has(sid)) this._ladderOutcomeBySid.delete(sid);
    }
    for (const sid of [...this._sessionGenesisCache.keys()]) {
      if (!this.ledger.sessions.has(sid)) this._sessionGenesisCache.delete(sid);
    }
    for (const [sid, prefix] of [...this.verifiedPrefixes.entries()]) {
      const s = this.ledger.sessions.get(sid);
      if (s && (s.status === 'settled' || s.status === 'cancelled' || s.status === 'continued')) {
        const endAt = Number(s.settledAtMs ?? s.cancelledAtMs ?? s.continuedAtMs ?? 0) || Number(prefix.lastBlockAtMs || 0);
        if (endAt && now - endAt > 600000) this.verifiedPrefixes.delete(sid);
      } else if (prefix.ctx && !s) {
        this.verifiedPrefixes.delete(sid);
      }
    }
    this._enforceVerifiedPrefixBudget(null);
    const retryCooldownMs = Number(this.cfg.sessionRetryCooldownMs ?? 0);
    for (const [rid, atMs] of [...this.lastSessionCancelByRoom.entries()]) {
      if (Number.isFinite(retryCooldownMs) && retryCooldownMs > 0 && now - Number(atMs || 0) <= retryCooldownMs) continue;
      if ((this.roomBlocking.get(rid)?.size || 0) > 0) continue;
      this.lastSessionCancelByRoom.delete(rid);
    }
    for (const [pid, times] of [...this.sessionRequestTimesByPlayer.entries()]) {
      const fresh = (Array.isArray(times) ? times : []).filter((t) => now - t < 60000);
      if (fresh.length) this.sessionRequestTimesByPlayer.set(pid, fresh);
      else this.sessionRequestTimesByPlayer.delete(pid);
    }
    for (const [sid, plan] of [...this.continuePlans.entries()]) {
      if (now - plan.createdAtMs > 120000) this.continuePlans.delete(sid);
    }
    this._maybeCompactWal(Number(this.cfg.walCompactionMinBytes) || 16777216);
    return { ok: true, expired };
  }
}