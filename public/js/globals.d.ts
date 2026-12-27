interface Window {
  __P2P_CONFIG__?: { apiBase?: string; siteName?: string } & Record<string, unknown>;
  __P2P_FORCE_RELAY__?: boolean;
  __P2P_FORCE_ICE_POLICY__?: string | null;
  __P2P_CHAIN_MODE__?: boolean;
  __P2P_DUEL_MODE__?: boolean;
  __P2P_CROSS_INPUT__?: boolean;
  __P2P_EVM_SIGN__?: boolean;
  __p2pApp?: any;
  webkitAudioContext?: typeof AudioContext;
}

/** Idempotency markers for the delegated motion listeners (ui/motion.js). */
interface Document {
  __p2pRipple?: boolean;
}

interface Element {
  __p2pTilt?: boolean;
}

/** Handle returned by ui/aura.js so the shader can be stopped on re-entry. */
interface HTMLCanvasElement {
  __p2pAura?: { stop: () => void };
}