export const MG_INPUT_THROTTLE_MS = 45;

/**
 * Decide whether a guest should send a minigame input packet now.
 * Held key states are throttled to ~22 Hz; `force` (a press/release edge) always passes
 * so a quick release can never be swallowed by the throttle window (stuck-key bug).
 */
export function shouldSendMgInput(lastSentAt, now, force = false, throttleMs = MG_INPUT_THROTTLE_MS) {
  if (force) return true;
  if (!now || !lastSentAt) return true;
  return now - lastSentAt >= throttleMs;
}