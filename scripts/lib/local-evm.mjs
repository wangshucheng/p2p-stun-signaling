/**
 * Zero-dependency local EVM node helper: starts Foundry's `anvil` on a free
 * loopback port and exposes raw JSON-RPC helpers. Used by the local EVM E2E
 * scripts (no npm packages, no ganache/viem required).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { isForbiddenFetchPort } from '../../src/server/port-policy.js';

function executableNames(name) {
  return process.platform === 'win32' ? [`${name}.exe`, name] : [name];
}

export function findAnvilBinary() {
  const envPath = process.env.ANVIL_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [];
  for (const dir of pathDirs) {
    for (const n of executableNames('anvil')) candidates.push(path.join(dir, n));
  }
  const home = os.homedir();
  const extra = [
    process.env.TEMP ? path.join(process.env.TEMP, 'foundry-bin') : null,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'foundry', 'bin') : null,
    path.join(home, '.foundry', 'bin'),
    '/usr/local/bin',
    '/usr/bin',
  ].filter(Boolean);
  for (const dir of extra) {
    for (const n of executableNames('anvil')) candidates.push(path.join(dir, n));
  }
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ }
  }
  return null;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const tryOnce = (left) => {
      const srv = net.createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        srv.close(() => {
          if (isForbiddenFetchPort(port) && left > 0) tryOnce(left - 1);
          else resolve(port);
        });
      });
    };
    tryOnce(25);
  });
}

export async function rpcCall(rpcUrl, method, params = []) {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) {
    const err = new Error(`${method}: ${body.error.message || JSON.stringify(body.error)}`);
    err.rpcError = body.error;
    throw err;
  }
  return body.result;
}

export async function waitForReceipt(rpcUrl, hash, { timeoutMs = 30000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await rpcCall(rpcUrl, 'eth_getTransactionReceipt', [hash]);
    if (r && r.blockNumber) return r;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('receipt timeout ' + hash);
}

export async function sendUnlocked(rpcUrl, tx) {
  const t = { ...tx };
  if (t.gas === undefined) {
    const est = BigInt(await rpcCall(rpcUrl, 'eth_estimateGas', [t]));
    t.gas = '0x' + ((est * 13n) / 10n + 20000n).toString(16);
  }
  const hash = await rpcCall(rpcUrl, 'eth_sendTransaction', [t]);
  const receipt = await waitForReceipt(rpcUrl, hash);
  if (BigInt(receipt.status) !== 1n) throw new Error('unlocked tx reverted: ' + hash);
  return receipt;
}

export async function startLocalEvm({ chainId = 31337, host = '127.0.0.1', binary = null } = {}) {
  const bin = binary || findAnvilBinary();
  if (!bin) throw new Error('anvil not found: install Foundry (forge/anvil) or set ANVIL_PATH');
  const port = await freePort();
  const proc = spawn(bin, [
    '--host', host,
    '--port', String(port),
    '--chain-id', String(chainId),
    '--silent',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += String(chunk); });
  let exited = null;
  proc.on('close', (code, signal) => { exited = { code, signal }; });
  const rpcUrl = `http://${host}:${port}`;
  const deadline = Date.now() + 20000;
  let ready = false;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`anvil exited early (code=${exited.code}): ${stderr.slice(-500)}`);
    try {
      const id = BigInt(await rpcCall(rpcUrl, 'eth_chainId', []));
      if (id === BigInt(chainId)) { ready = true; break; }
    } catch { /* wait */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ready) {
    try { proc.kill(); } catch { /* ignore */ }
    throw new Error(`anvil did not become ready on ${rpcUrl}: ${stderr.slice(-500)}`);
  }
  return {
    rpcUrl,
    chainId,
    binary: bin,
    process: proc,
    async stop() {
      if (exited) return;
      try { proc.kill(); } catch { /* ignore */ }
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 1500);
        proc.once('close', () => { clearTimeout(t); resolve(); });
      });
    },
  };
}