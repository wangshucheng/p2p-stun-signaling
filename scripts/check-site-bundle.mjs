#!/usr/bin/env node
/**
 * Verifies a built static bundle before it is published.
 *
 * The bundle is produced by scripts/build-site.mjs into deploy-site/. Two failure modes
 * are checked here, both of which ship a site that looks fine but cannot talk to the
 * signaling API:
 *
 *   1. config.js carries an empty apiBase -> the page requests /api/* from the static
 *      host itself. A static host answers unknown paths with the SPA fallback page
 *      (200, text/html), so the client parses HTML, gets null and crashes with
 *      "Cannot read properties of null (reading 'rooms')".
 *   2. A root-absolute asset or module specifier ("/shared/x.js", "/chain/x.js") left in
 *      the bundle -> it resolves against the domain root and 404s on a subpath host.
 *
 * Usage: node scripts/check-site-bundle.mjs [--dir deploy-site] [--require-api]
 *
 *   --require-api  fail when config.js has no absolute http(s) apiBase. Use it for
 *                  bundles published to a static host; omit it for same-origin bundles
 *                  that are served by the signaling server itself.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { dir: 'deploy-site', requireApi: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dir' && argv[i + 1]) { out.dir = argv[i + 1]; i += 1; }
    else if (argv[i] === '--require-api') out.requireApi = true;
  }
  return out;
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const failures = [];
function check(cond, message) {
  if (!cond) failures.push(message);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dir = path.resolve(ROOT, args.dir);
  if (!fs.existsSync(dir)) {
    console.error('[site-bundle] FAIL — bundle directory not found: ' + path.relative(ROOT, dir));
    process.exitCode = 1;
    return;
  }

  // 1. config.js apiBase
  const configPath = path.join(dir, 'config.js');
  check(fs.existsSync(configPath), 'config.js is missing from the bundle');
  let apiBase = '';
  if (fs.existsSync(configPath)) {
    const src = fs.readFileSync(configPath, 'utf8');
    const m = /apiBase:\s*("(?:[^"\\]|\\.)*")/.exec(src);
    apiBase = m ? JSON.parse(m[1]) : '';
    if (args.requireApi) {
      check(/^https?:\/\//.test(apiBase), 'config.js apiBase must be an absolute http(s) URL for a static host (got ' + JSON.stringify(apiBase) + ')');
    }
  }

  // 2. root-absolute asset / module specifiers
  const files = walk(dir);
  let checked = 0;
  for (const file of files) {
    const rel = path.relative(dir, file);
    if (file.endsWith('.html')) {
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
        const value = m[1];
        check(!(value.startsWith('/') && !value.startsWith('//')),
          rel + ' references a root-absolute asset "' + value + '" (must be relative)');
      }
      checked += 1;
    } else if (file.endsWith('.js')) {
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/['"]\/(shared|chain)\//g)) {
        check(false, rel + ' contains the root-absolute module specifier "' + m[0] + '" (must be relative)');
      }
      checked += 1;
    }
  }

  if (failures.length) {
    console.error('[site-bundle] FAIL — ' + failures.length + ' issue(s):');
    for (const f of failures) console.error('  - ' + f);
    process.exitCode = 1;
    return;
  }
  console.log('[site-bundle] OK — ' + path.relative(ROOT, dir) + ': ' + checked + ' files checked; apiBase=' + (apiBase || '(same origin)'));
}

main();
