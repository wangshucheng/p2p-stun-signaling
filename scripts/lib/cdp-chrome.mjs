// Shared headless-Chrome CDP launcher for the browser E2E / capture scripts.
//
// History: the CDP handshake used to give Chrome a flat 15s to open its debugging
// port. On CI runners a cold start (first-run profile init, slow overlay disk,
// antivirus scan) occasionally exceeded that and every script failed with
// `timeout waiting for <name> chrome cdp`. Now the wait is 30s, the page-target
// wait is 20s, and a browser that still misses the deadline is killed and
// relaunched once on a fresh profile before the script gives up.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CDP_READY_TIMEOUT_MS = 30000;
export const CDP_TARGET_TIMEOUT_MS = 20000;
export const CDP_RELAUNCH_ATTEMPTS = 2;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout, interval = 150, label }) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label}` + (lastErr ? ` :: ${lastErr.message}` : ''));
}

/** Wait until the DevTools HTTP endpoint answers and the first page target exists. */
export async function waitForCdpTarget(cdpPort, name, {
  timeout = CDP_READY_TIMEOUT_MS,
  targetTimeout = CDP_TARGET_TIMEOUT_MS,
} = {}) {
  await waitFor(async () => {
    try { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`); return r.ok; } catch { return false; }
  }, { label: `${name} chrome cdp`, timeout });
  let target;
  await waitFor(async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
      return !!target;
    } catch { return false; }
  }, { label: `${name} page target`, timeout: targetTimeout });
  return target;
}

/** Poll until a killed browser lets go of its debugging port (best effort, bounded). */
async function waitForPortRelease(cdpPort, timeout = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { await fetch(`http://127.0.0.1:${cdpPort}/json/version`); } catch { return true; }
    await sleep(150);
  }
  return false;
}

/**
 * Spawn headless Chrome and wait for its first CDP page target.
 *
 * - `chromeArgs(cdpPort, profileDir)` returns the full argv (must already carry the matching
 *   `--remote-debugging-port` / `--user-data-dir`).
 * - `register({ child, dir })` hands every spawned process and temp profile dir to the caller's
 *   cleanup list, including the failed attempt of a relaunch.
 * - On timeout the child is killed, its port release is awaited, and a second attempt runs on a
 *   fresh profile; only if both attempts miss the deadline is the last error rethrown.
 */
export async function launchChromeCdp({
  binary, name, cdpPort, profilePrefix, chromeArgs, register,
  attempts = CDP_RELAUNCH_ATTEMPTS, timeout = CDP_READY_TIMEOUT_MS,
}) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), profilePrefix));
    const child = spawn(binary, chromeArgs(cdpPort, dir), { stdio: 'ignore' });
    if (register) register({ child, dir });
    try {
      const target = await waitForCdpTarget(cdpPort, name, { timeout });
      return { child, dir, target, attempts: attempt };
    } catch (err) {
      lastErr = err;
      try { child.kill(); } catch { /* ignore */ }
      await waitForPortRelease(cdpPort);
      if (attempt < attempts) {
        console.warn(`[cdp] ${name}: ${err.message} — relaunching Chrome (attempt ${attempt + 1}/${attempts})`);
      }
    }
  }
  throw lastErr;
}