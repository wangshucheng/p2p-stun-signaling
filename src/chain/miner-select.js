/**
 * Miner selection & staking constraints (§13, §22).
 *
 * Hybrid rule: P0 and P1 each nominate 1 miner + system draws 2 from the eligible pool.
 * seed = Blake3(P0_nonce || P1_nonce || system_entropy), so neither side alone controls it.
 *
 * Mandatory constraints (all enforced here):
 *  - stake >= minStake (Sybil defence)
 *  - one entity one seat: dedupe by pubkey + paymentAccount + ASN; players may not be miners
 *  - conflict avoidance: the same miner may not be nominated for the same player more than
 *    maxConsecutive nominations in a row
 *  - invalid/duplicate nominations are rejected (caller may retry with fresh nonces)
 *
 * System random draw uses reputation-weighted sampling without replacement:
 *   weight = max(1, stake * (100 + clamp(reputation,0,100))) as BigInt.
 */
import { blake3 } from './blake3.js';
import { bytesToHex, utf8, concatBytes, bytesEqual } from './bytes.js';
import { ChaChaRng } from './rng.js';

export function entityKey(m) {
  const pk = typeof m.pubkey === 'string' ? m.pubkey.toLowerCase() : bytesToHex(m.pubkey);
  return `${pk}|${String(m.paymentAccount || '').toLowerCase()}|${String(m.asn || '')}`;
}

export function selectionSeed(p0Nonce, p1Nonce, systemEntropy) {
  const norm = (v) => (typeof v === 'string' ? utf8(v) : v);
  return blake3(concatBytes(norm(p0Nonce), norm(p1Nonce), norm(systemEntropy)));
}

function historyKey(playerId, minerId) {
  return `${playerId}:${minerId}`;
}

export function consecutiveNominations(history, playerId, minerId) {
  if (!Array.isArray(history)) return 0;
  let count = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const h = history[i];
    const nominations = h.nominations || h;
    const list = Array.isArray(nominations) ? nominations : [nominations];
    const has = list.some((n) => n && n.playerId === playerId && (n.minerId === minerId || n.minerPubkey === minerId));
    if (!has) break;
    count += 1;
  }
  return count;
}

export function recordHistory(history, { epoch = null, nominations = [], selected = [] }) {
  const list = Array.isArray(history) ? history : [];
  list.push({ epoch, nominations, selected });
  return list;
}

function eligiblePool({ players, pool, minStake, history, maxConsecutive }) {
  const playerPubkeys = new Set();
  const playerAccounts = new Set();
  for (const p of players) {
    const pk = typeof p.pubkey === 'string' ? p.pubkey.toLowerCase() : bytesToHex(p.pubkey);
    playerPubkeys.add(pk);
    if (p.paymentAccount) playerAccounts.add(String(p.paymentAccount).toLowerCase());
  }
  const seenPubkeys = new Set();
  const seenAccounts = new Set();
  const seenAsns = new Set();
  const eligible = [];
  const rejected = [];
  for (const m of pool || []) {
    const reason = [];
    if (BigInt(m.stake || 0) < BigInt(minStake)) reason.push('stake_below_min');
    const pk = typeof m.pubkey === 'string' ? m.pubkey.toLowerCase() : bytesToHex(m.pubkey);
    if (playerPubkeys.has(pk)) reason.push('player_is_miner');
    const acctKey = m.paymentAccount ? String(m.paymentAccount).toLowerCase() : '';
    const asnKey = m.asn ? String(m.asn) : '';
    if (acctKey && playerAccounts.has(acctKey)) reason.push('player_account_is_miner');
    // One entity one seat: the same pubkey, payment account, or ASN must not occupy two seats.
    if (seenPubkeys.has(pk) || (acctKey && seenAccounts.has(acctKey)) || (asnKey && seenAsns.has(asnKey))) {
      reason.push('duplicate_entity');
    }
    if (reason.length) {
      rejected.push({ minerId: m.minerId, reason });
      continue;
    }
    // conflict avoidance: same miner nominated for either player maxConsecutive times in a row
    for (const p of players) {
      if (consecutiveNominations(history, p.id, m.minerId) >= maxConsecutive) {
        reason.push(`conflict_player_${p.id}`);
      }
    }
    if (reason.length) {
      rejected.push({ minerId: m.minerId, reason });
      continue;
    }
    seenPubkeys.add(pk);
    if (acctKey) seenAccounts.add(acctKey);
    if (asnKey) seenAsns.add(asnKey);
    eligible.push({ ...m, _pk: pk, _entity: entityKey(m), _account: acctKey, _asn: asnKey });
  }
  return { eligible, rejected };
}

function weightedPick(rng, items, weights) {
  let total = 0n;
  for (const w of weights) total += w;
  if (total <= 0n) return -1;
  // 128-bit random from 4 u32 words for negligible modulo bias.
  let r = 0n;
  for (let i = 0; i < 4; i += 1) r = (r << 32n) | BigInt(rng.u32());
  let target = r % total;
  for (let i = 0; i < items.length; i += 1) {
    if (target < weights[i]) return i;
    target -= weights[i];
  }
  return items.length - 1;
}

/**
 * Run hybrid selection. Returns {ok:false,error} on invalid inputs, otherwise
 * {ok:true, seed:Uint8Array, seedHex, miners:[{id, order, minerId, pubkey, paymentAccount, asn, via}]}.
 */
export function selectMiners({
  players, // [{id, pubkey, paymentAccount?, nonce, nomination}] — nonce 32B/hex, nomination = minerId
  pool, // [{minerId, pubkey, paymentAccount, asn, stake, reputation}]
  systemEntropy, // 32B or hex
  history = [],
  minStake = 0n,
  maxConsecutive = 3,
} = {}) {
  if (!Array.isArray(players) || players.length !== 2) return { ok: false, error: 'exactly 2 players required' };
  const seed = selectionSeed(players[0].nonce, players[1].nonce, systemEntropy);
  const { eligible, rejected } = eligiblePool({ players, pool: pool || [], minStake, history, maxConsecutive });
  if (eligible.length < 4) return { ok: false, error: `not enough eligible miners (${eligible.length} < 4)`, rejected };

  const nominations = [];
  const usedEntities = new Set();
  const usedIds = new Set();
  for (const p of players) {
    const minerId = p.nomination;
    const normNom = typeof minerId === 'string'
      ? minerId.toLowerCase().replace(/^0x/, '')
      : (minerId instanceof Uint8Array ? bytesToHex(minerId) : null);
    const m = eligible.find((x) => x.minerId === minerId || (normNom && x._pk === normNom));
    if (!m) return { ok: false, error: `player ${p.id} nomination '${minerId}' is not eligible`, rejected };
    if (usedEntities.has(m._entity) || usedIds.has(m.minerId)) {
      return { ok: false, error: `duplicate nomination for miner ${m.minerId}` };
    }
    if (consecutiveNominations(history, p.id, m.minerId) >= maxConsecutive) {
      return { ok: false, error: `conflict avoidance: miner ${m.minerId} nominated too many consecutive games for player ${p.id}` };
    }
    usedEntities.add(m._entity);
    usedIds.add(m.minerId);
    nominations.push({ ...m, via: `nomination:p${p.id}` });
  }

  const candidates = eligible.filter((m) => !usedIds.has(m.minerId) && !usedEntities.has(m._entity));
  if (candidates.length < 2) return { ok: false, error: `not enough candidates for system draw (${candidates.length} < 2)`, rejected };
  const rng = new ChaChaRng(seed);
  const drawn = [];
  let remaining = candidates.slice();
  let weights = remaining.map((m) => {
    const rep = Math.max(0, Math.min(100, Math.floor(Number(m.reputation) || 0)));
    const stake = BigInt(m.stake || 0);
    const w = stake * BigInt(100 + rep);
    return w > 0n ? w : 1n;
  });
  for (let n = 0; n < 2; n += 1) {
    const idx = weightedPick(rng, remaining, weights);
    const chosen = remaining[idx];
    drawn.push({ ...chosen, via: 'system_draw' });
    remaining = remaining.filter((_, i) => i !== idx);
    weights = weights.filter((_, i) => i !== idx);
  }
  // Deterministic order of the 4 seats via ChaCha20 shuffle on pubkeys.
  const all = [...nominations, ...drawn].map((m) => ({
    minerId: m.minerId, pubkey: m.pubkey, paymentAccount: m.paymentAccount, asn: m.asn,
    stake: String(m.stake ?? '0'), reputation: m.reputation ?? 0, via: m.via,
  }));
  const order = rng.shuffle(all.map((_, i) => i));
  const miners = order.map((srcIdx, seat) => ({ id: seat, order: seat, ...all[srcIdx] }));
  return {
    ok: true,
    seed,
    seedHex: bytesToHex(seed),
    miners,
    nominations: nominations.map((m) => ({ minerId: m.minerId, via: m.via })),
    drawn: drawn.map((m) => ({ minerId: m.minerId })),
    rejected,
  };
}

/** Attack probabilities from §13: pure random with replacement ≈ 4r³; hybrid ≈ r². */
export function attackProbability(model, r) {
  if (model === 'pure_random') return 4 * r ** 3;
  if (model === 'hybrid') return r ** 2;
  if (model === 'player_nominated') return 1;
  throw new Error('unknown selection model');
}

/** Slash evidence: two valid, different signed headers by the same proposer for same (epoch, view/slot). */
export function verifyEquivocationEvidence(headerA, headerB, verifyFn, pubkey) {
  try {
    if (!bytesEqual(headerA.sessionId, headerB.sessionId)) return false;
    if (headerA.epoch !== headerB.epoch) return false;
    if (headerA.proposerId !== headerB.proposerId) return false;
    if (bytesEqual(headerA.sig, headerB.sig)) return false;
    const rawA = headerA.bytes || null;
    const rawB = headerB.bytes || null;
    if (!rawA || !rawB) return false;
    const preA = rawA.slice(0, 150);
    const preB = rawB.slice(0, 150);
    if (bytesEqual(preA, preB)) return false;
    return verifyFn(pubkey, preA, headerA.sig) && verifyFn(pubkey, preB, headerB.sig);
  } catch {
    return false;
  }
}