#!/usr/bin/env node
/**
 * Builds a self-contained static bundle in deploy-site/:
 *   deploy-site/index.html, styles.css, config.js, js/**, shared/**, chain/**
 *
 * `chain/**` carries only browser-safe lockstep-chain modules (no `node:*`
 * imports): pure Ed25519, MinerRuntime, MinerNode, MeshChainTransport, protocol
 * helpers and the browser ledger client.
 *
 * Usage:
 *   node scripts/build-site.mjs [--api https://api.example.com] [--out deploy-site]
 *                                [--paths relative|absolute]
 *
 * The API base is injected into deploy-site/config.js so the same static files
 * can be hosted on any CDN/static host while talking to a separate signaling server.
 *
 * Asset paths default to relative, so one bundle works at a domain root, under a
 * subpath (GitHub Pages project sites live at /<repo>/) and behind any CDN prefix.
 * Pass --paths absolute only when the host guarantees the bundle sits at the root.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Explicit allowlist: Node-only chain modules (keys.js, simulation.js, ledger*.js,
// replay.js) stay out of the static browser bundle.
const BROWSER_CHAIN_FILES = [
  'bytes.js',
  'blake3.js',
  'fixed.js',
  'rng.js',
  'state.js',
  'core.js',
  'protocol.js',
  'params.js',
  'finality-outbox.js',
  'consensus.js',
  'transport.js',
  'keys-pure.js',
  'miner-runtime.js',
  'client.js',
  'planner.js',
];

function parseArgs(argv) {
  const out = { api: process.env.P2P_API_BASE || '', out: 'deploy-site', paths: 'relative' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--api' && argv[i + 1]) { out.api = argv[i + 1]; i += 1; }
    else if (argv[i] === '--out' && argv[i + 1]) { out.out = argv[i + 1]; i += 1; }
    else if (argv[i] === '--paths' && argv[i + 1]) {
      const mode = String(argv[i + 1]).toLowerCase();
      if (mode !== 'relative' && mode !== 'absolute') throw new Error('--paths must be relative or absolute');
      out.paths = mode; i += 1;
    }
  }
  return out;
}

/**
 * Rewrites root-absolute asset references to relative ones so the bundle can be
 * served from any subpath.
 *
 * index.html:  /styles.css -> styles.css, /js/main.js -> js/main.js
 * ES modules:  '/shared/x.js' -> '../shared/x.js' (depth depends on the file's
 *              directory, because module specifiers resolve against the importing
 *              module URL, not the document URL).
 */
async function rewritePathsToRelative(outDir) {
  const indexPath = path.join(outDir, 'index.html');
  const html = await fsp.readFile(indexPath, 'utf8');
  const relHtml = html.replace(/(\s(?:href|src))="\/(?!\/)([^"]+)"/g, '$1="$2"');
  if (relHtml !== html) await fsp.writeFile(indexPath, relHtml, 'utf8');

  const walk = async (dir) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      if (!entry.name.endsWith('.js')) continue;
      const relDir = path.relative(outDir, path.dirname(full));
      const depth = relDir ? relDir.split(/[\\/]/).filter(Boolean).length : 0;
      const prefix = depth === 0 ? './' : '../'.repeat(depth);
      const src = await fsp.readFile(full, 'utf8');
      const out = src.replace(/(['"])\/shared\//g, (m, quote) => quote + prefix + 'shared/');
      if (out !== src) await fsp.writeFile(full, out, 'utf8');
    }
  };
  await walk(outDir);
}

async function copyDir(src, dst) {
  await fsp.mkdir(dst, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  let bytes = 0;
  let files = 0;
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      const sub = await copyDir(s, d);
      bytes += sub.bytes;
      files += sub.files;
    } else {
      await fsp.copyFile(s, d);
      bytes += (await fsp.stat(s)).size;
      files += 1;
    }
  }
  return { bytes, files };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(ROOT, args.out);
  const publicDir = path.join(ROOT, 'public');
  const sharedDir = path.join(ROOT, 'src', 'shared');
  const api = String(args.api || '').replace(/\/+$/, '');

  await fsp.rm(outDir, { recursive: true, force: true });
  await fsp.mkdir(outDir, { recursive: true });

  const pub = await copyDir(publicDir, outDir);
  const shared = await copyDir(sharedDir, path.join(outDir, 'shared'));
  const chainDir = path.join(ROOT, 'src', 'chain');
  const chainOut = path.join(outDir, 'chain');
  await fsp.mkdir(chainOut, { recursive: true });
  let chainBytes = 0;
  for (const file of BROWSER_CHAIN_FILES) {
    const src = path.join(chainDir, file);
    await fsp.copyFile(src, path.join(chainOut, file));
    chainBytes += (await fsp.stat(src)).size;
  }
  const chain = { bytes: chainBytes, files: BROWSER_CHAIN_FILES.length };

  // Rewrite config.js with the build-time apiBase baked in.
  const configJs = `// Generated by scripts/build-site.mjs — do not edit in deploy-site/.
window.__P2P_CONFIG__ = Object.assign(
  {
    apiBase: ${JSON.stringify(api)},
    siteName: '揍击派对 P2P',
  },
  window.__P2P_CONFIG__ || {}
);
`;
  await fsp.writeFile(path.join(outDir, 'config.js'), configJs, 'utf8');

  if (args.paths === 'relative') await rewritePathsToRelative(outDir);

  const total = pub.bytes + shared.bytes + chain.bytes + Buffer.byteLength(configJs);
  console.log(`[build-site] output: ${path.relative(ROOT, outDir)}`);
  console.log(`[build-site] apiBase: ${api || '(same origin)'}`);
  console.log(`[build-site] asset paths: ${args.paths}`);
  console.log(`[build-site] chain modules: ${chain.files} browser-safe files, ${(chain.bytes / 1024).toFixed(1)} KB`);
  console.log(`[build-site] files: ${pub.files + shared.files + chain.files + 1}, total: ${(total / 1024).toFixed(1)} KB`);
  if (!fs.existsSync(path.join(outDir, 'index.html'))) {
    console.error('[build-site] missing index.html');
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[build-site] failed:', err);
  process.exitCode = 1;
});