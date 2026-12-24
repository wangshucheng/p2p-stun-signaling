/**
 * Ladder (天梯) rules shared by the Node server (authoritative award) and the browser UI
 * (rule text, tier badge, sorting). Pure functions, no IO, browser-safe.
 *
 * Rules (v1):
 *  - Only online multiplayer games where >= 2 human players finished count.
 *  - The champion (winner) earns points: winBase + winPerOpponent * (humanPlayers - 1).
 *  - Everybody else earns 0 (no deduction); every participant still records a game.
 *  - Per-player daily cap (UTC day, default 500): further wins that day still count as wins
 *    but award 0 points; the server may override the cap via `ladder.dailyPointCap`.
 *  - Points never go negative; tiers are derived from the point total.
 */

export const LADDER_RULES = Object.freeze({
  minPlayers: 2,
  maxPlayers: 8,
  winBase: 20,
  winPerOpponent: 10,
  lossPenalty: 0,
  dailyPointCap: 500,
});

/** Points awarded to the winner of a match with `humanPlayers` human participants. */
export function computeWinPoints(humanPlayers) {
  const n = Math.floor(Number(humanPlayers));
  if (!Number.isFinite(n) || n < LADDER_RULES.minPlayers) return 0;
  const capped = Math.min(n, LADDER_RULES.maxPlayers);
  return LADDER_RULES.winBase + LADDER_RULES.winPerOpponent * (capped - 1);
}

export const LADDER_TIERS = Object.freeze([
  Object.freeze({ id: 'bronze', name: '青铜', icon: '🥉', min: 0 }),
  Object.freeze({ id: 'silver', name: '白银', icon: '🥈', min: 100 }),
  Object.freeze({ id: 'gold', name: '黄金', icon: '🥇', min: 300 }),
  Object.freeze({ id: 'diamond', name: '钻石', icon: '💎', min: 600 }),
  Object.freeze({ id: 'master', name: '王者', icon: '👑', min: 1000 }),
]);

/** Tier descriptor for a point total: `{ id, name, icon, min, next, toNext }`. */
export function ladderTier(points) {
  const pts = Math.max(0, Math.floor(Number(points) || 0));
  let cur = LADDER_TIERS[0];
  let next = null;
  for (let i = 0; i < LADDER_TIERS.length; i += 1) {
    if (pts >= LADDER_TIERS[i].min) {
      cur = LADDER_TIERS[i];
      next = LADDER_TIERS[i + 1] || null;
    }
  }
  return {
    id: cur.id,
    name: cur.name,
    icon: cur.icon,
    min: cur.min,
    next: next ? { id: next.id, name: next.name, icon: next.icon, min: next.min } : null,
    toNext: next ? next.min - pts : 0,
  };
}

/** Total order for the leaderboard: points desc, wins desc, then playerId asc (deterministic). */
export function compareLadderEntries(a, b) {
  const pa = Number(a && a.points) || 0;
  const pb = Number(b && b.points) || 0;
  if (pa !== pb) return pb - pa;
  const wa = Number(a && a.wins) || 0;
  const wb = Number(b && b.wins) || 0;
  if (wa !== wb) return wb - wa;
  return String((a && a.playerId) || '').localeCompare(String((b && b.playerId) || ''));
}

/** Human-readable rule summary shown on the home screen and returned by GET /api/ladder. */
export function describeLadderRules({ dailyPointCap = LADDER_RULES.dailyPointCap } = {}) {
  const r = LADDER_RULES;
  const cap = Math.max(0, Math.floor(Number(dailyPointCap) || 0));
  const base = `线上联机至少 ${r.minPlayers} 名真人玩家开局才计入天梯；冠军获得 ${r.winBase} + ${r.winPerOpponent}×(真人玩家数−1) 积分`
    + `（2 人 ${computeWinPoints(2)} 分、4 人 ${computeWinPoints(4)} 分、8 人 ${computeWinPoints(8)} 分），失败不扣分。`;
  return cap > 0 ? `${base}每名玩家每天（UTC）最多获得 ${cap} 积分，达到上限后胜场仍计入但不加分。` : base;
}