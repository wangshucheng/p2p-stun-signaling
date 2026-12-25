#!/usr/bin/env node
// Reproducible builder for contracts/PummelSettlement.artifact.json.
// Runs `forge build` (Foundry pinned via foundry.toml solc 0.8.24) and writes the
// minimal zero-dependency artifact consumed by evm-relayer / evm-deploy / browser:
//   contractName, source, compiler {name, version}, settings {optimizer, evmVersion},
//   sourceSha256 (sha256 hex of LF-normalized contracts/PummelSettlement.sol bytes), abi, bytecode,
//   deployedBytecode.
// Usage: npm run contract:artifact

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOL_REL = 'contracts/PummelSettlement.sol';
const OUT_FILE = path.join(ROOT, 'contracts/PummelSettlement.artifact.json');

function findForgeBinary() {
  if (process.env.FORGE_PATH && fs.existsSync(process.env.FORGE_PATH)) return process.env.FORGE_PATH;
  const names = process.platform === 'win32' ? ['forge.exe', 'forge'] : ['forge'];
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  for (const d of [
    process.env.TEMP ? path.join(process.env.TEMP, 'foundry-bin') : null,
    path.join(home, '.foundry', 'bin'),
    '/usr/local/bin',
    '/usr/bin',
  ].filter(Boolean)) dirs.push(d);
  for (const dir of dirs) {
    for (const n of names) {
      const p = path.join(dir, n);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
    }
  }
  throw new Error('forge binary not found; install Foundry or set FORGE_PATH');
}

export function sourceSha256OfBytes(bytes) {
  const lfText = Buffer.from(bytes).toString('utf8').replace(/\r\n?/g, '\n');
  return crypto.createHash('sha256').update(Buffer.from(lfText, 'utf8')).digest('hex');
}

export function buildContractArtifact({ forgeBin = findForgeBinary(), root = ROOT } = {}) {
  const res = spawnSync(forgeBin, ['build', '--force'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.status !== 0) {
    throw new Error(`forge build failed (${res.status}):\n${res.stdout || ''}\n${res.stderr || ''}`);
  }
  const out = JSON.parse(fs.readFileSync(path.join(root, 'contracts/out/PummelSettlement.sol/PummelSettlement.json'), 'utf8'));
  const solBytes = fs.readFileSync(path.join(root, SOL_REL));
  const optimizer = out.metadata.settings.optimizer;
  const evmVersion = out.metadata.settings.evmVersion;
  return {
    contractName: 'PummelSettlement',
    source: SOL_REL,
    compiler: { name: 'solc', version: out.metadata.compiler.version },
    settings: { optimizer: { enabled: Boolean(optimizer.enabled), runs: Number(optimizer.runs) }, evmVersion },
    sourceSha256: sourceSha256OfBytes(solBytes),
    abi: out.abi,
    bytecode: out.bytecode.object,
    deployedBytecode: out.deployedBytecode.object,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const artifact = buildContractArtifact();
  fs.writeFileSync(OUT_FILE, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  const bytes = (hex) => (hex.length - 2) / 2;
  console.log(JSON.stringify({
    ok: true,
    file: 'contracts/PummelSettlement.artifact.json',
    sourceSha256: artifact.sourceSha256,
    abiCount: artifact.abi.length,
    initcodeBytes: bytes(artifact.bytecode),
    runtimeBytes: bytes(artifact.deployedBytecode),
  }));
}
