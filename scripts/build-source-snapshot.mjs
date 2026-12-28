#!/usr/bin/env node
/**
 * Builds a clean, immutable source snapshot for the website deploy tool.
 *
 * The deploy tool archives `source_path` as a private source backup. Pointing it
 * at the project root drags in two things that break that archive:
 *
 *   - `.git/`  — thousands of loose objects (GBs) plus interrupted temp files;
 *   - `data/` — live runtime state that the running server rewrites in place,
 *                so a file can grow between the archiver's stat() and read(),
 *                and the recorded entry size no longer matches the bytes.
 *
 * This script materialises exactly the tracked source at HEAD into
 * `deploy-source/` using only git, so the snapshot is never written by the
 * server and the archive metadata always matches.
 *
 * Usage: node scripts/build-source-snapshot.mjs [--out deploy-source]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { out: 'deploy-source' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) { out.out = argv[i + 1]; i += 1; }
  }
  return out;
}

function git(args, enc) {
  const opts = { cwd: ROOT, encoding: enc || 'utf8', maxBuffer: 64 * 1024 * 1024 };
  return execFileSync('git', args, opts);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(ROOT, args.out);

  const files = git(['ls-files', '-z']).split('\0').filter(Boolean);
  if (!files.length) throw new Error('no tracked files found');

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  let bytes = 0;
  for (const rel of files) {
    const buf = git(['show', 'HEAD:' + rel], 'buffer');
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    bytes += buf.length;
  }

  console.log('[source-snapshot] output: ' + path.relative(ROOT, outDir));
  console.log('[source-snapshot] files: ' + files.length + ', total: ' + (bytes / 1024).toFixed(1) + ' KB');
  console.log('[source-snapshot] excludes .git/, data/, build output and other untracked state');
}

main().catch((err) => {
  console.error('[source-snapshot] failed:', err.message);
  process.exitCode = 1;
});
