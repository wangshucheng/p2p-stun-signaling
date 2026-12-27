/**
 * Pure ChainPartySession constructor options builder (zero runtime chain imports).
 * Shared by online lobby start, main.js notice/reload resume and home local start so
 * required callbacks (getInput) and per-mode fields can never drift between call sites.
 * Safe to import statically in legacy pages: no chain runtime is loaded.
 */

/**
 * @param {{
 *   mode?: string,
 *   mesh?: object | null,
 *   myPeerId?: string | null,
 *   peers?: object[],
 *   botCount?: number,
 *   settings?: Record<string, unknown> | null,
 *   localCfg?: Record<string, unknown> | null,
 *   sessionIdHex?: string | null,
 *   autoPrepare?: boolean,
 *   getInput: (scheme: number) => unknown,
 *   api?: object | null,
 *   playerId?: string | null,
 *   playerSecret?: string | null,
 *   roomId?: string | null,
 * }} args
 */
export function buildChainPartySessionOptions({
  mode,
  mesh = null,
  myPeerId = null,
  peers = [],
  botCount = 0,
  settings = null,
  localCfg = null,
  sessionIdHex = null,
  autoPrepare,
  getInput,
  api = null,
  playerId = null,
  playerSecret = null,
  roomId = null,
} = /** @type {any} */ ({})) {
  if (typeof getInput !== 'function') throw new TypeError('buildChainPartySessionOptions requires a getInput function');
  /** @type {'local' | 'host' | 'guest'} */
  const normalizedMode = mode === 'local' ? 'local' : (mode === 'host' ? 'host' : 'guest');
  return {
    mode: normalizedMode,
    mesh,
    myPeerId,
    peers,
    botCount,
    getInput,
    api,
    playerId,
    playerSecret,
    roomId,
    autoPrepare: typeof autoPrepare === 'boolean' ? autoPrepare : normalizedMode !== 'guest',
    ...(localCfg && typeof localCfg === 'object' ? { localCfg: { ...localCfg } } : {}),
    ...(settings && typeof settings === 'object' ? { settings: { ...settings } } : {}),
    ...(typeof sessionIdHex === 'string' && sessionIdHex ? { sessionIdHex } : {}),
  };
}
