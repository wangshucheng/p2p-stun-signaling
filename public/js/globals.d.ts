interface Window {
  __P2P_CONFIG__?: { apiBase?: string; siteName?: string } & Record<string, unknown>;
  __P2P_FORCE_RELAY__?: boolean;
  __P2P_CHAIN_MODE__?: boolean;
  __P2P_DUEL_MODE__?: boolean;
  __P2P_CROSS_INPUT__?: boolean;
  __p2pApp?: any;
  webkitAudioContext?: typeof AudioContext;
}