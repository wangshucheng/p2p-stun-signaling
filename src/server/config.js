import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, extra) {
  if (!isPlainObject(extra)) return extra === undefined ? base : extra;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(extra)) {
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

function toInt(value, name, { min = -Infinity, max = Infinity } = {}) {
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`config: ${name} must be an integer in [${min}, ${max}], got ${JSON.stringify(value)}`);
  }
  return n;
}

function toBool(value) {
  if (typeof value === 'boolean') return value;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function toList(value) {
  if (Array.isArray(value)) return value.map((s) => String(s).trim()).filter(Boolean);
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** Union of two origin lists, de-duplicated, first occurrence wins. */
function unionList(base, extra) {
  const out = [];
  const seen = new Set();
  for (const item of [...(base || []), ...(extra || [])]) {
    const v = String(item || '').trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

export const DEFAULT_CHAIN_BANK_CONFIG = Object.freeze({
  enabled: true,
  walFile: 'data/chain-bank.wal.jsonl',
  treasuryKeyFile: 'data/chain-bank-treasury.json',
  initialTreasuryBalance: 100000000,
  welcomeGrant: 10000,
  faucetDaily: 500,
  stakePerPlayer: 50,
  feeCreate: 10,
  rewardPerEpoch: 2,
  rebindCooldownMs: 60000,
  pendingTtlMs: 120000,
  activeTtlMs: 7200000,
  maxSettleBodyBytes: 8388608,
  maxSyncBodyBytes: 2097152,
  continueMinIdleMs: 15000,
  // Terminal (settled / cancelled / continued) session retention before _sweep evicts them.
  sessionRetentionMs: 86400000,
  // Per playerId per UTC day cap on miner subsidy credited to the miner's own pubkey (0 = off).
  minerRewardDailyCap: 1000,
  // Per UTC day caps on new welcome grants (0 = off).
  welcomeDailyPerCid: 2,
  welcomeDailyPerIp: 10,
  // Session-request pacing: cooldown after a pending room was cancelled + per-host requests/minute.
  sessionRetryCooldownMs: 5000,
  sessionRequestPerMinute: 12,
  // Global memory budget for verifiedPrefixes (0 = unlimited).
  maxVerifiedPrefixBytes: 67108864,
  // Sidecar WAL snapshot compaction (opt-in; old WAL remains readable without it).
  walCompaction: false,
  walCompactionMinBytes: 16777216,
});

export const DEFAULT_CHAIN_BANK_RATE_LIMIT = Object.freeze({ capacity: 120, refillPerSec: 2 });
export const DEFAULT_PATH_METRICS_RATE_LIMIT = Object.freeze({ capacity: 120, refillPerSec: 1 });
export const DEFAULT_STATIC_RATE_LIMIT = Object.freeze({ capacity: 600, refillPerSec: 50 });

/** Default NAT traversal path metrics config (docs/nat-traversal-flow.md §7); disabled by default. */
export const DEFAULT_PATH_METRICS_CONFIG = Object.freeze({ path: Object.freeze({ enabled: false }) });

/** Default NAT traversal path policy (docs/nat-traversal-flow.md); served by GET /api/ice. */
export const DEFAULT_ICE_PATH_POLICY = Object.freeze({
  gatherBudgetMs: 3000,
  directProbeMs: 6000,
  turnProbeMs: 5000,
  restartProbeMs: 8000,
  reprobeBaseMs: 30000,
  reprobeMaxMs: 300000,
  relayOnlyAfterFailures: 2,
  minStableOpenMs: 2000,
  credentialRefreshMarginMs: 600000,
});

/** Apply P2P_* environment variable overrides to a raw config object (mutates a copy). */
export function applyEnv(cfg, env) {
  const out = structuredClone(cfg);
  const has = (k) => env[k] !== undefined && env[k] !== '';
  const num = (k, set, opts) => { if (has(k)) set(toInt(env[k], k, opts)); };
  out.chainBank = deepMerge(DEFAULT_CHAIN_BANK_CONFIG, out.chainBank || {});
  out.metrics = deepMerge(DEFAULT_PATH_METRICS_CONFIG, out.metrics || {});

  if (has('P2P_HOST')) out.server.host = String(env.P2P_HOST);
  if (has('P2P_API_BASE')) out.server.apiBase = String(env.P2P_API_BASE).trim().replace(/\/+$/, '');
  num('P2P_PORT', (v) => { out.server.port = v; }, { min: 0, max: 65535 });
  if (has('P2P_SECRET')) out.server.secret = String(env.P2P_SECRET);
  num('P2P_TOKEN_TTL_SEC', (v) => { out.server.tokenTtlSec = v; }, { min: 60, max: 31536000 });
  if (has('P2P_TRUST_PROXY')) out.server.trustProxy = toBool(env.P2P_TRUST_PROXY);
  num('P2P_TRUST_PROXY_HOPS', (v) => { out.server.trustedProxyHops = v; }, { min: 1, max: 10 });
  if (has('P2P_CORS_ORIGINS')) {
    // Union with the configured list instead of replacing it: the default
    // origins are this project's own static hosts, and a stale env var on one
    // deployment must not silently drop the other deployment's origin.
    out.server.cors.allowedOrigins = unionList(out.server.cors.allowedOrigins, toList(env.P2P_CORS_ORIGINS));
  }
  if (has('P2P_CSP_CONNECT_SRC')) out.server.csp.connectSrc = toList(env.P2P_CSP_CONNECT_SRC);
  if (has('P2P_STUN_URLS')) out.ice.stunUrls = toList(env.P2P_STUN_URLS);
  if (has('P2P_TURN_URLS')) out.ice.turn.urls = toList(env.P2P_TURN_URLS);
  if (has('P2P_TURN_SECRET')) out.ice.turn.secret = String(env.P2P_TURN_SECRET);
  if (has('P2P_TURN_USERNAME')) out.ice.turn.staticUsername = String(env.P2P_TURN_USERNAME);
  if (has('P2P_TURN_CREDENTIAL')) out.ice.turn.staticCredential = String(env.P2P_TURN_CREDENTIAL);
  num('P2P_TURN_TTL_SEC', (v) => { out.ice.turn.ttlSec = v; }, { min: 60, max: 86400 });
  if (has('P2P_ICE_PATH_POLICY')) {
    let parsed;
    try { parsed = JSON.parse(String(env.P2P_ICE_PATH_POLICY)); } catch { throw new Error('config: P2P_ICE_PATH_POLICY must be valid JSON'); }
    if (!isPlainObject(parsed)) throw new Error('config: P2P_ICE_PATH_POLICY must be a JSON object');
    out.ice.pathPolicy = deepMerge(out.ice.pathPolicy || DEFAULT_ICE_PATH_POLICY, parsed);
  }
  if (has('P2P_RATE_LIMIT')) out.rateLimit.enabled = toBool(env.P2P_RATE_LIMIT);
  num('P2P_MAX_PEERS', (v) => { out.limits.maxPeersPerRoom = v; out.limits.defaultMaxPeers = Math.min(out.limits.defaultMaxPeers, v); }, { min: 2, max: 8 });
  num('P2P_MAX_ROOMS', (v) => { out.limits.maxRooms = v; }, { min: 1, max: 100000 });
  num('P2P_MAX_BODY_BYTES', (v) => { out.limits.maxBodyBytes = v; }, { min: 256, max: 1048576 });
  num('P2P_MAX_SIGNAL_BYTES', (v) => { out.limits.maxSignalBytes = v; }, { min: 512, max: 1048576 });
  num('P2P_MAX_RELAY_BYTES', (v) => { out.limits.maxRelayBytes = v; }, { min: 512, max: 1048576 });
  num('P2P_MAX_HISTORY_BYTES', (v) => { out.limits.maxHistoryBytes = v; }, { min: 4096, max: 67108864 });
  num('P2P_MAX_CHECKPOINT_BYTES', (v) => { out.limits.maxCheckpointBytes = v; }, { min: 1024, max: 262144 });
  num('P2P_MAX_SPECTATORS', (v) => { out.limits.maxSpectatorsPerRoom = v; }, { min: 0, max: 32 });
  if (has('P2P_BAN_BY_IP')) {
    const raw = String(env.P2P_BAN_BY_IP).trim().toLowerCase();
    out.limits.banByIp = raw === 'auto' ? 'auto' : toBool(raw);
  }
  if (has('P2P_LOG_LEVEL')) out.log.level = String(env.P2P_LOG_LEVEL);
  if (has('P2P_LOG_JSON')) out.log.json = toBool(env.P2P_LOG_JSON);
  if (has('P2P_LADDER')) out.ladder.enabled = toBool(env.P2P_LADDER);
  if (has('P2P_LADDER_FILE')) out.ladder.file = String(env.P2P_LADDER_FILE);
  num('P2P_LADDER_DAILY_POINT_CAP', (v) => { out.ladder.dailyPointCap = v; }, { min: 0, max: 1000000 });
  num('P2P_LADDER_MIN_MATCH_MS', (v) => { out.ladder.minMatchMs = v; }, { min: 0, max: 3600000 });
  if (has('P2P_IDENTITY_FILE')) out.identity.file = String(env.P2P_IDENTITY_FILE);
  if (has('P2P_CHAIN_BANK')) out.chainBank.enabled = toBool(env.P2P_CHAIN_BANK);
  if (has('P2P_PATH_METRICS')) out.metrics.path.enabled = toBool(env.P2P_PATH_METRICS);
  if (has('P2P_CHAIN_BANK_WAL')) out.chainBank.walFile = String(env.P2P_CHAIN_BANK_WAL);
  if (has('P2P_DATA_DIR')) {
    // Rebase relative store files into one writable directory (e.g. /tmp on read-only app filesystems).
    // Absolute paths stay untouched, so explicit *_FILE / *_WAL overrides still win.
    const dir = path.resolve(String(env.P2P_DATA_DIR));
    const rebase = (p) => (typeof p === 'string' && p && !path.isAbsolute(p) ? path.join(dir, path.basename(p)) : p);
    out.identity.file = rebase(out.identity.file);
    out.ladder.file = rebase(out.ladder.file);
    out.chainBank.walFile = rebase(out.chainBank.walFile);
    out.chainBank.treasuryKeyFile = rebase(out.chainBank.treasuryKeyFile);
  }
  num('P2P_CHAIN_STAKE_PER_PLAYER', (v) => { out.chainBank.stakePerPlayer = v; }, { min: 1, max: 100000 });
  num('P2P_CHAIN_FEE_CREATE', (v) => { out.chainBank.feeCreate = v; }, { min: 0, max: 100000 });
  num('P2P_CHAIN_REWARD_PER_EPOCH', (v) => { out.chainBank.rewardPerEpoch = v; }, { min: 0, max: 1000 });
  num('P2P_CHAIN_FAUCET_DAILY', (v) => { out.chainBank.faucetDaily = v; }, { min: 0, max: 1000000000 });
  num('P2P_CHAIN_WELCOME_GRANT', (v) => { out.chainBank.welcomeGrant = v; }, { min: 0, max: 1000000000 });
  if (has('P2P_STUN_PORT')) out.stun.port = toInt(env.P2P_STUN_PORT, 'P2P_STUN_PORT', { min: 0, max: 65535 });
  if (has('P2P_STUN_HOST')) out.stun.host = String(env.P2P_STUN_HOST);
  num('P2P_STUN_FAMILY', (v) => { out.stun.family = v === 6 ? 6 : 4; }, { min: 4, max: 6 });
  num('P2P_STUN_RATE', (v) => { out.stun.maxPerSecPerIp = v; }, { min: 0, max: 100000 });
  return out;
}

export function validateConfig(cfg) {
  const fail = (m) => { throw new Error('config: ' + m); };
  cfg.chainBank = deepMerge(DEFAULT_CHAIN_BANK_CONFIG, cfg.chainBank || {});
  cfg.metrics = deepMerge(DEFAULT_PATH_METRICS_CONFIG, cfg.metrics || {});
  if (typeof cfg.metrics.path.enabled !== 'boolean') fail('metrics.path.enabled must be a boolean');
  const cb = cfg.chainBank;
  if (typeof cb.enabled !== 'boolean') fail('chainBank.enabled must be a boolean');
  if (typeof cb.walFile !== 'string' || !cb.walFile) fail('chainBank.walFile must be a non-empty string');
  if (typeof cb.treasuryKeyFile !== 'string' || !cb.treasuryKeyFile) fail('chainBank.treasuryKeyFile must be a non-empty string');
  toInt(cb.initialTreasuryBalance, 'chainBank.initialTreasuryBalance', { min: 0, max: Number.MAX_SAFE_INTEGER });
  toInt(cb.welcomeGrant, 'chainBank.welcomeGrant', { min: 0, max: 1000000000000 });
  toInt(cb.faucetDaily, 'chainBank.faucetDaily', { min: 0, max: 1000000000000 });
  toInt(cb.stakePerPlayer, 'chainBank.stakePerPlayer', { min: 1, max: 100000 });
  toInt(cb.feeCreate, 'chainBank.feeCreate', { min: 0, max: 100000 });
  toInt(cb.rewardPerEpoch, 'chainBank.rewardPerEpoch', { min: 0, max: 1000 });
  toInt(cb.rebindCooldownMs, 'chainBank.rebindCooldownMs', { min: 1, max: 86400000 });
  toInt(cb.pendingTtlMs, 'chainBank.pendingTtlMs', { min: 1, max: 86400000 });
  toInt(cb.activeTtlMs, 'chainBank.activeTtlMs', { min: 1, max: 864000000 });
  toInt(cb.continueMinIdleMs, 'chainBank.continueMinIdleMs', { min: 1, max: 86400000 });
  toInt(cb.maxSettleBodyBytes, 'chainBank.maxSettleBodyBytes', { min: 65536, max: 33554432 });
  toInt(cb.maxSyncBodyBytes, 'chainBank.maxSyncBodyBytes', { min: 65536, max: 33554432 });
  toInt(cb.sessionRetentionMs ?? 86400000, 'chainBank.sessionRetentionMs', { min: 60000, max: 2592000000 });
  toInt(cb.minerRewardDailyCap ?? 1000, 'chainBank.minerRewardDailyCap', { min: 0, max: 1000000000000 });
  toInt(cb.sessionRetryCooldownMs ?? 5000, 'chainBank.sessionRetryCooldownMs', { min: 0, max: 3600000 });
  toInt(cb.sessionRequestPerMinute ?? 12, 'chainBank.sessionRequestPerMinute', { min: 0, max: 100000 });
  toInt(cb.maxVerifiedPrefixBytes ?? 67108864, 'chainBank.maxVerifiedPrefixBytes', { min: 0, max: 4294967296 });
  if (cb.walCompaction !== undefined && typeof cb.walCompaction !== 'boolean') fail('chainBank.walCompaction must be a boolean');
  toInt(cb.walCompactionMinBytes ?? 16777216, 'chainBank.walCompactionMinBytes', { min: 65536, max: 4294967296 });
  toInt(cb.welcomeDailyPerCid ?? 2, 'chainBank.welcomeDailyPerCid', { min: 0, max: 100000 });
  toInt(cb.welcomeDailyPerIp ?? 10, 'chainBank.welcomeDailyPerIp', { min: 0, max: 1000000 });
  const s = cfg.server;
  if (!s || typeof s !== 'object') fail('server section missing');
  if (typeof s.secret !== 'string') fail('server.secret must be a string');
  toInt(s.port, 'server.port', { min: 0, max: 65535 });
  toInt(s.tokenTtlSec, 'server.tokenTtlSec', { min: 60, max: 31536000 });
  toInt(s.trustedProxyHops ?? 1, 'server.trustedProxyHops', { min: 1, max: 10 });
  toInt(s.maxConnections ?? 4096, 'server.maxConnections', { min: 0, max: 10000000 });
  toInt(s.maxConnectionsPerIp ?? 32, 'server.maxConnectionsPerIp', { min: 0, max: 100000 });
  if (s.apiBase !== undefined && typeof s.apiBase !== 'string') fail('server.apiBase must be a string');
  if (typeof s.apiBase === 'string' && s.apiBase) {
    let parsed = null;
    try { parsed = new URL(s.apiBase); } catch { parsed = null; }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      fail('server.apiBase must be an absolute http(s) URL');
    }
  }
  if (!Array.isArray(s.cors?.allowedOrigins)) fail('server.cors.allowedOrigins must be an array');
  if (s.cors.allowLocalhost !== undefined && typeof s.cors.allowLocalhost !== 'boolean') fail('server.cors.allowLocalhost must be a boolean');
  const l = cfg.limits;
  if (!l) fail('limits section missing');
  toInt(l.maxBodyBytes, 'limits.maxBodyBytes', { min: 256, max: 1048576 });
  toInt(l.maxSignalBytes ?? 16384, 'limits.maxSignalBytes', { min: 512, max: 1048576 });
  toInt(l.maxRelayBytes ?? 32768, 'limits.maxRelayBytes', { min: 512, max: 1048576 });
  toInt(l.maxHistoryBytes ?? 2097152, 'limits.maxHistoryBytes', { min: 4096, max: 67108864 });
  toInt(l.maxCheckpointBytes ?? 49152, 'limits.maxCheckpointBytes', { min: 1024, max: 262144 });
  if ((l.maxCheckpointBytes ?? 49152) > l.maxBodyBytes) fail('limits.maxCheckpointBytes must not exceed limits.maxBodyBytes');
  if (!(l.banByIp === true || l.banByIp === false || l.banByIp === 'auto')) fail('limits.banByIp must be true, false or "auto"');
  toInt(l.maxPeersPerRoom, 'limits.maxPeersPerRoom', { min: 2, max: 8 });
  toInt(l.defaultMaxPeers, 'limits.defaultMaxPeers', { min: 2, max: l.maxPeersPerRoom });
  toInt(l.maxSpectatorsPerRoom ?? 4, 'limits.maxSpectatorsPerRoom', { min: 0, max: 32 });
  toInt(l.maxRooms, 'limits.maxRooms', { min: 1, max: 100000 });
  toInt(l.maxRoomsPerIp ?? 2, 'limits.maxRoomsPerIp', { min: 0, max: 100000 });
  toInt(l.anonymousRoomQuota ?? 350, 'limits.anonymousRoomQuota', { min: 0, max: 100000 });
  toInt(l.maxHistory, 'limits.maxHistory', { min: 10, max: 10000 });
  toInt(l.maxWaitMs, 'limits.maxWaitMs', { min: 100, max: 60000 });
  toInt(l.peerStaleMs, 'limits.peerStaleMs', { min: 5000, max: 600000 });
  toInt(l.sweepIntervalMs, 'limits.sweepIntervalMs', { min: 500, max: 600000 });
  toInt(l.roomIdleMs, 'limits.roomIdleMs', { min: 1000, max: 86400000 });
  toInt(l.passwordFailWindowMs ?? 10000, 'limits.passwordFailWindowMs', { min: 1000, max: 3600000 });
  toInt(l.passwordFailThreshold ?? 5, 'limits.passwordFailThreshold', { min: 1, max: 1000 });
  toInt(l.passwordBackoffMs ?? 30000, 'limits.passwordBackoffMs', { min: 1000, max: 3600000 });
  toInt(l.passwordBackoffMaxMs ?? 300000, 'limits.passwordBackoffMaxMs', { min: 1000, max: 86400000 });
  if ((l.passwordBackoffMaxMs ?? 300000) < (l.passwordBackoffMs ?? 30000)) fail('limits.passwordBackoffMaxMs must be >= limits.passwordBackoffMs');
  if (!cfg.rateLimit || typeof cfg.rateLimit !== 'object') fail('rateLimit section missing');
  if (!cfg.rateLimit.chainBank) cfg.rateLimit.chainBank = { ...DEFAULT_CHAIN_BANK_RATE_LIMIT };
  if (!cfg.rateLimit.pathMetrics) cfg.rateLimit.pathMetrics = { ...DEFAULT_PATH_METRICS_RATE_LIMIT };
  if (!cfg.rateLimit.static) cfg.rateLimit.static = { ...DEFAULT_STATIC_RATE_LIMIT };
  for (const name of ['ip', 'identity', 'roomCreate', 'join', 'poll', 'signal', 'ice', 'checkpoint', 'ladder', 'chainBank', 'pathMetrics', 'static']) {
    const b = cfg.rateLimit[name];
    if (!b) fail(`rateLimit.${name} missing`);
    toInt(b.capacity, `rateLimit.${name}.capacity`, { min: 1 });
    if (!(Number(b.refillPerSec) > 0)) fail(`rateLimit.${name}.refillPerSec must be > 0`);
  }
  const ld = cfg.ladder;
  if (!ld || typeof ld !== 'object') fail('ladder section missing');
  if (typeof ld.file !== 'string') fail('ladder.file must be a string');
  toInt(ld.leaderboardLimit, 'ladder.leaderboardLimit', { min: 1, max: 500 });
  toInt(ld.defaultLimit, 'ladder.defaultLimit', { min: 1, max: ld.leaderboardLimit });
  toInt(ld.maxPlayers, 'ladder.maxPlayers', { min: 1, max: 1000000 });
  toInt(ld.maxMatches, 'ladder.maxMatches', { min: 1, max: 100000 });
  toInt(ld.dailyPointCap ?? 500, 'ladder.dailyPointCap', { min: 0, max: 1000000 });
  toInt(ld.minMatchMs ?? 60000, 'ladder.minMatchMs', { min: 0, max: 3600000 });
  const idn = cfg.identity;
  if (!idn || typeof idn !== 'object') fail('identity section missing');
  if (typeof idn.file !== 'string') fail('identity.file must be a string');
  toInt(idn.maxIdentities, 'identity.maxIdentities', { min: 1, max: 1000000 });
  if (!cfg.ice || !Array.isArray(cfg.ice.stunUrls)) fail('ice.stunUrls must be an array');
  if (!cfg.ice.turn || !Array.isArray(cfg.ice.turn.urls)) fail('ice.turn.urls must be an array');
  cfg.ice.pathPolicy = deepMerge(DEFAULT_ICE_PATH_POLICY, cfg.ice.pathPolicy || {});
  const pp = cfg.ice.pathPolicy;
  toInt(pp.gatherBudgetMs, 'ice.pathPolicy.gatherBudgetMs', { min: 500, max: 10000 });
  toInt(pp.directProbeMs, 'ice.pathPolicy.directProbeMs', { min: 2000, max: 15000 });
  toInt(pp.turnProbeMs, 'ice.pathPolicy.turnProbeMs', { min: 2000, max: 15000 });
  toInt(pp.restartProbeMs, 'ice.pathPolicy.restartProbeMs', { min: 2000, max: 15000 });
  toInt(pp.reprobeBaseMs, 'ice.pathPolicy.reprobeBaseMs', { min: 1000, max: 600000 });
  toInt(pp.reprobeMaxMs, 'ice.pathPolicy.reprobeMaxMs', { min: pp.reprobeBaseMs, max: 3600000 });
  toInt(pp.relayOnlyAfterFailures, 'ice.pathPolicy.relayOnlyAfterFailures', { min: 1, max: 10 });
  toInt(pp.minStableOpenMs, 'ice.pathPolicy.minStableOpenMs', { min: 0, max: 10000 });
  toInt(pp.credentialRefreshMarginMs, 'ice.pathPolicy.credentialRefreshMarginMs', { min: 0, max: 86400000 });
  if (!cfg.stun) fail('stun section missing');
  if (!cfg.log) fail('log section missing');
  return cfg;
}

/**
 * Load configuration: config/default.json <- config/local.json <- P2P_CONFIG file <- P2P_* env vars.
 */
export function loadConfig({ env = process.env, cwd = PROJECT_ROOT } = {}) {
  const defaultsPath = path.join(PROJECT_ROOT, 'config', 'default.json');
  let cfg = JSON.parse(fs.readFileSync(defaultsPath, 'utf8'));
  const localPath = path.join(cwd, 'config', 'local.json');
  if (fs.existsSync(localPath)) cfg = deepMerge(cfg, JSON.parse(fs.readFileSync(localPath, 'utf8')));
  if (env.P2P_CONFIG) {
    const p = path.resolve(cwd, env.P2P_CONFIG);
    cfg = deepMerge(cfg, JSON.parse(fs.readFileSync(p, 'utf8')));
  }
  cfg = applyEnv(cfg, env);
  validateConfig(cfg);
  return cfg;
}

export function resolveProjectPath(cwd, p) {
  return path.isAbsolute(p) ? p : path.resolve(cwd || PROJECT_ROOT, p);
}