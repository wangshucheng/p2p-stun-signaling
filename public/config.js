// Runtime client configuration. Override any field by editing this file or by
// injecting `window.__P2P_CONFIG__` before this script loads (deployment docs).
window.__P2P_CONFIG__ = Object.assign(
  {
    // API origin. Empty string means "same origin" (default when the static site
    // is served by the Node server). Set e.g. "https://api.example.com" when the
    // page is hosted separately from the signaling server.
    apiBase: '',
    // Optional display name shown on the home screen footer.
    siteName: '揍击派对 P2P',
  },
  window.__P2P_CONFIG__ || {}
);