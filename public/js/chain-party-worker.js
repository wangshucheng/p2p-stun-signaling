/**
 * Browser Chain Worker entry (thin): owns PartyWorkerHost and relays messages
 * between the main thread and the worker-resident chain engine.
 * Served from `/js/chain-party-worker.js`; `build-site.mjs` rewrites the
 * root-absolute `/chain/...` import to the correct relative path.
 */
// @ts-ignore -- browser-safe chain modules are not part of the frontend tsc program
import { PartyWorkerHost } from '/chain/party-worker-core.js';

const host = new PartyWorkerHost({
  postToMain: (msg) => { self.postMessage(msg); },
});

self.onmessage = (ev) => {
  const data = ev && ev.data !== undefined ? ev.data : ev;
  host.handleMainMessage(data);
  if (data && data.t === 'destroy') self.close();
};

self.addEventListener('error', (ev) => {
  try {
    const message = ev && /** @type {any} */ (ev).message ? /** @type {any} */ (ev).message : 'unknown';
    self.postMessage({ t: 'toast', text: '链 Worker 运行错误: ' + String(message) });
  } catch { /* ignore */ }
});