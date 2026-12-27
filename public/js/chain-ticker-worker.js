// Same-origin Web Worker metronome for browser lockstep miners.
// Window `setInterval` in hidden tabs is throttled by browsers (typically to 1 Hz);
// a dedicated worker timer is not subject to window timer alignment, so it posts
// tick messages that the page uses to run MinerRuntime.tick on the main thread.
let timer = null;

self.onmessage = (ev) => {
  const data = ev && ev.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'start') {
    const ms = Number(data.intervalMs);
    if (!Number.isFinite(ms) || ms < 1) return;
    if (timer !== null) clearInterval(timer);
    timer = setInterval(() => { self.postMessage({ type: 'tick' }); }, ms);
  } else if (data.type === 'stop') {
    if (timer !== null) clearInterval(timer);
    timer = null;
    self.close();
  }
};
