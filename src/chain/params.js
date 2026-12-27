/**
 * Epoch timing, K calculation, adaptive window tuning and bandwidth estimation.
 * Genesis fixes K and initial Wc/Wr; during a match only window adaptation is allowed.
 */

export const DEFAULT_CHAIN_PARAMS = {
  k: 5,
  wcMs: 40,
  wrMs: 40,
  maxView: 2,
  rewardPerEpoch: 100,
  proposeTimeoutMs: 160,
  voteTimeoutMs: 160,
  heartbeatTimeoutMs: 1200,
  commitReveal: true,
  turnBased: false,
  tExecMs: 10,
  marginMs: 20,
};

export const WINDOW_MIN_MS = 20;
export const WINDOW_MAX_MS = 150;
export const SAFETY_MARGIN_MS = 20;

/** W = clamp(factor * EWMA(max one-way), minMs, maxMs) ms; defaults are 1.5x / [20, 150] ms. */
export function adaptiveWindowMs(ewmaOneWayMs, { minMs = WINDOW_MIN_MS, maxMs = WINDOW_MAX_MS, factor = 1.5 } = {}) {
  if (!Number.isFinite(ewmaOneWayMs) || ewmaOneWayMs <= 0) return minMs;
  const w = Math.round(ewmaOneWayMs * factor);
  return Math.max(minMs, Math.min(maxMs, w));
}

/** T_epoch = Wc + Wr + 2 * RTT_P95 + T_exec + M. */
export function estimateEpochMs({
  wcMs, wrMs, rttP95Ms = 0, tExecMs = 10, marginMs = SAFETY_MARGIN_MS,
}) {
  return wcMs + wrMs + 2 * rttP95Ms + tExecMs + marginMs;
}

/** K = ceil(f_logic * T_epoch); never below 1. */
export function computeK({ fLogicHz, epochMs }) {
  if (!(fLogicHz > 0) || !(epochMs > 0)) throw new RangeError('fLogicHz and epochMs must be positive');
  return Math.max(1, Math.ceil((fLogicHz * epochMs) / 1000));
}

export const SCENARIO_PRESETS = {
  directNear: { label: '全直连近距', rttP95Ms: 60, ewmaOneWayMs: 27, wcMs: 40, wrMs: 40, targetFps: 20, expectedK: 5, actualFps: 21.7 },
  crossCity: { label: '跨城直连', rttP95Ms: 90, ewmaOneWayMs: 37, wcMs: 55, wrMs: 55, targetFps: 15, expectedK: 5, actualFps: 15.6 },
  withTurn: { label: '含 TURN', rttP95Ms: 200, ewmaOneWayMs: 73, wcMs: 110, wrMs: 110, targetFps: 10, expectedK: 7, actualFps: 10.7 },
  crossContinent: { label: '跨洲', rttP95Ms: 150, ewmaOneWayMs: 57, wcMs: 85, wrMs: 85, targetFps: 15, expectedK: 8, actualFps: 16.0 },
};

/**
 * Recommend genesis parameters for a scenario. `commitReveal=false` (turn-based fast path)
 * removes Wc+Wr+RTT (~120 ms) from the epoch.
 */
export function recommendParams({
  rttP95Ms = 60, ewmaOneWayMs = 27, fLogicHz = 20, tExecMs = 10, marginMs = SAFETY_MARGIN_MS,
  commitReveal = true, turnBased = false, maxView = 2, rewardPerEpoch = 100,
} = {}) {
  const w = Math.max(WINDOW_MIN_MS, Math.min(WINDOW_MAX_MS, adaptiveWindowMs(ewmaOneWayMs)));
  const wcMs = w;
  const wrMs = w;
  // Turn-based fast path omits commit-reveal, reducing epoch by Wc+Wr+RTT.
  const epochMs = commitReveal
    ? estimateEpochMs({ wcMs, wrMs, rttP95Ms, tExecMs, marginMs })
    : Math.round(tExecMs + marginMs + rttP95Ms);
  const k = Math.max(1, Math.round(fLogicHz * (epochMs / 1000)));
  const proposeTimeoutMs = Math.max(60, Math.round(rttP95Ms * 2 + tExecMs + marginMs));
  const voteTimeoutMs = Math.max(60, Math.round(rttP95Ms * 2 + marginMs));
  return {
    ...DEFAULT_CHAIN_PARAMS,
    k,
    wcMs,
    wrMs,
    maxView,
    rewardPerEpoch,
    proposeTimeoutMs,
    voteTimeoutMs,
    commitReveal,
    turnBased,
    tExecMs,
    marginMs,
  };
}

export function validateChainParams(params) {
  const errs = [];
  if (!params || typeof params !== 'object') return ['params must be an object'];
  if (!Number.isInteger(params.k) || params.k < 1 || params.k > 64) errs.push('k must be integer in 1..64');
  for (const key of ['wcMs', 'wrMs']) {
    if (!Number.isInteger(params[key]) || params[key] < 0 || params[key] > 5000) errs.push(`${key} must be integer 0..5000 ms`);
  }
  if (!Number.isInteger(params.maxView) || params.maxView < 0 || params.maxView > 255) errs.push('maxView must be integer 0..255');
  const rpe = params.rewardPerEpoch;
  const rpeOk = (Number.isInteger(rpe) && rpe >= 0) || (typeof rpe === 'bigint' && rpe >= 0n);
  if (!rpeOk) errs.push('rewardPerEpoch must be non-negative integer');
  for (const key of ['proposeTimeoutMs', 'voteTimeoutMs', 'heartbeatTimeoutMs']) {
    if (!Number.isInteger(params[key]) || params[key] < 1 || params[key] > 65535) errs.push(`${key} must be integer 1..65535 ms`);
  }
  if (typeof params.commitReveal !== 'boolean') errs.push('commitReveal must be boolean');
  if (typeof params.turnBased !== 'boolean') errs.push('turnBased must be boolean');
  if (params.turnBased && params.commitReveal) errs.push('turnBased fast path should set commitReveal=false');
  return errs;
}

/**
 * Per-node uplink estimate per epoch (§17 ≈1–1.5 KB, 5 epochs/s ≈50–60 kbps):
 * own commit+reveal (sent to miners/opponent, counted x2 for ingress/egress symmetry),
 * proposal header, 4 votes, amortized heartbeat, plus ~10% QUIC/framing overhead.
 */
export function estimateEpochBandwidth({ k = 5, payloadBytes = 8 } = {}) {
  const txCommit = 119; // TX_COMMIT
  const txReveal = 105 + payloadBytes; // TX_REVEAL
  const header = 214;
  const vote = 120;
  const heartbeatAmortized = 40;
  const raw = (txCommit + txReveal) * 2 + header + 4 * vote + heartbeatAmortized;
  const bytes = Math.round(raw * 1.1);
  const bytesPerSecAt5Epochs = bytes * 5;
  const kbps = (bytesPerSecAt5Epochs * 8) / 1000;
  return { bytesPerEpoch: bytes, kbpsAt5Epochs: Number(kbps.toFixed(2)), k };
}

/** EWMA helper with deterministic alpha. */
export function ewma(prev, sample, alpha = 0.2) {
  if (prev === null || prev === undefined) return sample;
  return prev * (1 - alpha) + sample * alpha;
}

/** Compute P99 from unsorted samples (nearest-rank). */
export function p99(samples) {
  const arr = samples.filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (!arr.length) return 0;
  const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * 0.99) - 1));
  return arr[idx];
}

export const TURN_RATIO_DEGRADE_THRESHOLD = 0.3;

/**
 * Self-tuning telemetry collector per §17: records per-epoch metrics and suggests next-genesis
 * windows/K; warns when TURN share exceeds 30% (lower K or degrade gameplay).
 */
export class EpochTuner {
  constructor({ alpha = 0.2, maxSamples = 5000, windowBounds = { minMs: WINDOW_MIN_MS, maxMs: WINDOW_MAX_MS, factor: 1.5 } } = {}) {
    this.alpha = alpha;
    this.maxSamples = maxSamples;
    this.windowBounds = windowBounds;
    this.samples = [];
    this.ewmaOneWayMs = null;
  }

  record({ wcActualMs, wrActualMs, tVoteQuorumMs, tEpochMs, oneWayMs, transport = 'direct' }) {
    const s = {
      wcActualMs,
      wrActualMs,
      tVoteQuorumMs,
      tEpochMs,
      oneWayMs,
      transport,
    };
    this.samples.push(s);
    if (this.samples.length > this.maxSamples) this.samples.shift();
    if (Number.isFinite(oneWayMs)) this.ewmaOneWayMs = ewma(this.ewmaOneWayMs, oneWayMs, this.alpha);
    return s;
  }

  stats() {
    const oneWay = this.samples.map((s) => s.oneWayMs).filter(Number.isFinite);
    const turnShare = this.samples.length ? this.samples.filter((s) => s.transport === 'turn').length / this.samples.length : 0;
    return {
      samples: this.samples.length,
      ewmaOneWayMs: this.ewmaOneWayMs,
      p99OneWayMs: p99(oneWay),
      turnShare,
      shouldDegrade: turnShare > TURN_RATIO_DEGRADE_THRESHOLD,
      recommendedWindowMs: adaptiveWindowMs(this.ewmaOneWayMs || 0, this.windowBounds),
    };
  }

  /** Suggest genesis params for the *next* match (K may change only in a new genesis). */
  recommendNext({ fLogicHz = 20, tExecMs = 10, marginMs = SAFETY_MARGIN_MS, commitReveal = true, turnBased = false, maxView = 2, rewardPerEpoch = 100 } = {}) {
    const st = this.stats();
    const win = st.recommendedWindowMs;
    const rttP95Ms = st.p99OneWayMs * 2;
    const p = recommendParams({
      rttP95Ms, ewmaOneWayMs: st.ewmaOneWayMs || 0, fLogicHz, tExecMs, marginMs, commitReveal, turnBased, maxView, rewardPerEpoch,
    });
    // Keep clamp semantics for W even if recommendParams used same function.
    p.wcMs = win;
    p.wrMs = win;
    return p;
  }
}

/**
 * Runtime adaptive window: K stays fixed; only Wc/Wr adjust to observed EWMA within [20,150].
 */
export function adaptWindow(currentParams, runtimeEwmaOneWayMs) {
  const w = adaptiveWindowMs(runtimeEwmaOneWayMs);
  return { ...currentParams, wcMs: w, wrMs: w };
}