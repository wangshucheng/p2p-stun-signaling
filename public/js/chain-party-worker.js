/**
 * Browser Chain Worker entry (thin): owns PartyWorkerHost and relays messages
 * between the main thread and the worker-resident chain engine.
 * Served from `<base>/js/chain-party-worker.js`; the relative `../chain/...` import
 * resolves to `<base>/chain/...` in both dev server and subpath static deploy.
 */
import { PartyWorkerHost } from '../chain/party-worker-core.js';

const host = new PartyWorkerHost({
  postToMain: (msg) => { self.postMessage(msg); },
});

self.onmessage = (ev) => {
  const data = ev && ev.data !== undefined ? ev.data : ev;
  host.handleMainMessage(data);
  if (data && typeof data === 'object' && data.t === 'destroy') self.close();
};

self.addEventListener('error', (ev) => {
  try {
    const message = ev && ev.message ? String(ev.message) : 'unknown';
    self.postMessage({ t: 'toast', text: '链 Worker 运行错误: ' + message });
  } catch { /* ignore */ }
});
