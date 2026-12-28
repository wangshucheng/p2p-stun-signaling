#!/usr/bin/env node
/**
 * Zero-dependency lint: syntax check every JS/MJS file, verify relative, /shared/ and
 * browser virtual-root chain module imports resolve (and browser chain imports obey
 * the allowlist), and forbid innerHTML-style sinks in browser code.
 *
 * Usage: node scripts/lint.mjs   (or: npm run lint)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_CHAIN_FILES } from '../src/shared/browser-chain-files.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_ROOT = path.join(ROOT, 'public');
const CHAIN_SRC_DIR = path.join(ROOT, 'src', 'chain');
const ALLOW_SET = new Set(BROWSER_CHAIN_FILES);
const SKIP_DIRS = new Set(['node_modules', '.git', 'deploy-site', 'deploy-source', '.screenshots', 'deploy']);
const errors = [];
let checked = 0;
let importsChecked = 0;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (/\.(m?js)$/.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const files = walk(ROOT);

const IMPORT_RE = /(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
const FORBIDDEN = [
  { re: /\.innerHTML\s*=/, why: 'innerHTML assignment (use DOM helpers; XSS sink)' },
  { re: /\.outerHTML\s*=/, why: 'outerHTML assignment' },
  { re: /document\.write\s*\(/, why: 'document.write' },
  { re: /\beval\s*\(/, why: 'eval' },
  { re: /new\s+Function\s*\(/, why: 'new Function' },
];

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  checked += 1;

  const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (syntax.status !== 0) {
    errors.push(`${rel}: syntax error\n${(syntax.stderr || '').trim()}`);
    continue;
  }

  const src = fs.readFileSync(file, 'utf8');
  const isBrowserCode = rel.startsWith('public/');

  if (isBrowserCode) {
    for (const rule of FORBIDDEN) {
      if (rule.re.test(src)) errors.push(`${rel}: forbidden ${rule.why}`);
    }
  }

  let m;
  IMPORT_RE.lastIndex = 0;
  while ((m = IMPORT_RE.exec(src))) {
    const spec = m[1];
    // `?query` / `#hash` suffixes are legal ESM specifiers (used by tests to get
    // a fresh module instance); resolve the path part only.
    const specPath = spec.replace(/[?#].*$/, '');
    importsChecked += 1;
    if (specPath.startsWith('/shared/')) {
      const target = path.join(ROOT, 'src', 'shared', specPath.slice('/shared/'.length));
      if (!fs.existsSync(target)) errors.push(`${rel}: unresolved import '${spec}' -> ${path.relative(ROOT, target)}`);
    } else if (specPath.startsWith('/chain/')) {
      const target = path.join(CHAIN_SRC_DIR, specPath.slice('/chain/'.length));
      if (!fs.existsSync(target)) errors.push(`${rel}: unresolved import '${spec}' -> ${path.relative(ROOT, target)}`);
      if (isBrowserCode && !ALLOW_SET.has(path.basename(target))) errors.push(`${rel}: browser chain import '${spec}' not in BROWSER_CHAIN_FILES`);
    } else if (specPath.startsWith('.')) {
      let target = path.resolve(path.dirname(file), specPath);
      if (!fs.existsSync(target) && file.startsWith(PUBLIC_ROOT + path.sep)) {
        // Browser URL relative import with virtual roots public/ + src/ (matches tsc rootDirs):
        // e.g. /js/chain-party-worker.js '../chain/foo.js' resolves to /chain/foo.js from src/chain/foo.js.
        const relDirFromPublic = path.relative(PUBLIC_ROOT, path.dirname(file));
        const mapped = path.resolve(ROOT, 'src', relDirFromPublic, specPath);
        if (fs.existsSync(mapped)) target = mapped;
      }
      if (!fs.existsSync(target)) {
        errors.push(`${rel}: unresolved relative import '${spec}'`);
      } else if (isBrowserCode && (target === CHAIN_SRC_DIR || target.startsWith(CHAIN_SRC_DIR + path.sep))) {
        if (!target.startsWith(CHAIN_SRC_DIR + path.sep) || !ALLOW_SET.has(path.basename(target))) {
          errors.push(`${rel}: browser relative chain import '${spec}' resolves outside BROWSER_CHAIN_FILES`);
        }
      }
    }
    // bare / node: imports are left to the runtime
  }
}

// index.html references must exist
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
for (const m of html.matchAll(/(?:href|src)="\/([^"/][^"]*)"/g)) {
  if (!fs.existsSync(path.join(ROOT, 'public', m[1]))) errors.push(`public/index.html: missing asset '/${m[1]}'`);
}

if (errors.length) {
  console.error(`[lint] FAILED (${errors.length} problem${errors.length === 1 ? '' : 's'})`);
  for (const e of errors) console.error('  - ' + e);
  process.exitCode = 1;
} else {
  console.log(`[lint] OK — ${checked} files syntax-checked, ${importsChecked} imports resolved, no forbidden DOM sinks in browser code`);
}