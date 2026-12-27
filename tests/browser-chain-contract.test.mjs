import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { BROWSER_CHAIN_FILES } from '../src/shared/browser-chain-files.js';

/**
 * Contract between the browser surface (`public/**`), the shared allowlist
 * (`src/shared/browser-chain-files.js`), the `/chain/*` server route and the
 * static-site bundle (`scripts/build-site.mjs` -> deploy-site/chain/).
 *
 * These tests fail closed when a module split / new chain file forgets to
 * update the allowlist, leaks a Node-only import into the browser closure, or
 * lets `public/` reference a `/chain/` module that is not published.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHAIN_DIR = path.join(ROOT, 'src', 'chain');
const SHARED_DIR = path.join(ROOT, 'src', 'shared');
const PUBLIC_DIR = path.join(ROOT, 'public');
const ALLOW = new Set(BROWSER_CHAIN_FILES);

// Static import/export-from + literal dynamic import()/require() specifiers.
const SPECIFIER_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
// Any `node:` builtin import in any of the supported spellings.
const NODE_BUILTIN_RE = /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"]node:/;

function specifiersOf(file) {
  const src = fs.readFileSync(file, 'utf8');
  return [...new Set([...src.matchAll(SPECIFIER_RE)].map((m) => m[1]))];
}

function walkJs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, out);
    else if (/\.(?:js|mjs|html)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('browser-chain allowlist: unique, real files, no Node builtins, closed under relative imports', () => {
  assert.ok(Array.isArray(BROWSER_CHAIN_FILES) && BROWSER_CHAIN_FILES.length > 0, 'allowlist is a non-empty array');
  assert.equal(new Set(BROWSER_CHAIN_FILES).size, BROWSER_CHAIN_FILES.length, 'allowlist has no duplicates');

  for (const name of BROWSER_CHAIN_FILES) {
    assert.match(name, /^[a-z0-9-]+\.js$/, `allowlist entry ${name} uses a plain kebab-case file name`);
    const full = path.join(CHAIN_DIR, name);
    assert.ok(fs.existsSync(full), `allowlisted module exists: src/chain/${name}`);
    const src = fs.readFileSync(full, 'utf8');
    assert.doesNotMatch(src, NODE_BUILTIN_RE, `${name} must not import a node: builtin`);
    for (const spec of specifiersOf(full)) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${name}: specifier "${spec}" must be a relative path (no bare packages)`);
      const target = path.resolve(path.dirname(full), spec);
      if (target.startsWith(CHAIN_DIR + path.sep)) {
        assert.ok(ALLOW.has(path.basename(target)), `${name} imports src/chain/${path.basename(target)} which is missing from the allowlist`);
      } else {
        assert.ok(target.startsWith(SHARED_DIR + path.sep), `${name} may only import inside src/chain or src/shared, got ${spec}`);
      }
    }
  }
});

test('browser-chain allowlist excludes every module that imports a Node builtin', () => {
  const allChain = fs.readdirSync(CHAIN_DIR).filter((f) => f.endsWith('.js'));
  const nodeUsers = allChain.filter((f) => NODE_BUILTIN_RE.test(fs.readFileSync(path.join(CHAIN_DIR, f), 'utf8')));
  assert.ok(nodeUsers.length > 0, 'expected at least one Node-only chain module');
  for (const file of nodeUsers) {
    assert.ok(!ALLOW.has(file), `Node-only module ${file} must never be in BROWSER_CHAIN_FILES`);
  }
  // Known Node-only / relayer / simulation modules stay out of the browser surface.
  for (const file of [
    'keys.js', 'simulation.js', 'ledger.js', 'ledger-http.js', 'ledger-http-client.js', 'ledger-backup.js',
    'room-ledger.js', 'replay.js', 'raft.js', 'raft-ledger.js', 'raft-http.js', 'raft-file.js', 'raft-backup.js',
    'raft-postgres.js', 'postgres.js', 'evm-relayer.js', 'tls-mesh.js', 'backup-crypto.js',
  ]) {
    assert.ok(fs.existsSync(path.join(CHAIN_DIR, file)), `expected Node-only module src/chain/${file} to exist`);
    assert.ok(!ALLOW.has(file), `src/chain/${file} must not be browser-published`);
  }
});

test('public/ only references /chain/ modules that are in the allowlist', () => {
  const referenced = new Set();
  for (const file of walkJs(PUBLIC_DIR)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\/chain\/([a-z0-9-]+\.js)/g)) referenced.add(m[1]);
    for (const m of text.matchAll(/['"]\/chain\/([a-z0-9-]+)(?:\.js)?['"]/g)) {
      const name = m[1].endsWith('.js') ? m[1] : `${m[1]}.js`;
      referenced.add(name);
    }
  }
  assert.ok(referenced.size > 0, 'expected public/ to reference at least one /chain/ module');
  for (const name of referenced) {
    assert.ok(ALLOW.has(name), `public/ references /chain/${name} which is not in BROWSER_CHAIN_FILES`);
  }
  for (const name of ['evm-relayer.js', 'keys.js', 'room-ledger.js', 'ledger.js']) {
    assert.ok(!referenced.has(name), `public/ must never reference Node-only /chain/${name}`);
  }
});

test('server /chain route and static builder share the single allowlist source', () => {
  const httpApp = fs.readFileSync(path.join(ROOT, 'src', 'server', 'http-app.js'), 'utf8');
  assert.match(httpApp, /import\s*\{[^}]*BROWSER_CHAIN_FILES[^}]*\}\s*from\s*['"]\.\.\/shared\/browser-chain-files\.js['"]/, 'http-app imports the shared allowlist');
  assert.match(httpApp, /BROWSER_CHAIN_FILES\.includes\(name\)/, 'http-app gates /chain/* on BROWSER_CHAIN_FILES');
  const buildSite = fs.readFileSync(path.join(ROOT, 'scripts', 'build-site.mjs'), 'utf8');
  assert.match(buildSite, /import\s*\{[^}]*BROWSER_CHAIN_FILES[^}]*\}\s*from\s*['"]\.\.\/src\/shared\/browser-chain-files\.js['"]/, 'build-site imports the shared allowlist');
  assert.match(buildSite, /for\s*\(const file of BROWSER_CHAIN_FILES\)/, 'build-site copies exactly the allowlist');
});

test('build-site emits exactly the allowlisted chain modules, rewritten and Node-free', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pummel-p2p-contract-'));
  try {
    const stdout = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-site.mjs'), '--out', outDir], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.ok(stdout.includes(`chain modules: ${BROWSER_CHAIN_FILES.length} browser-safe files`), 'build-site reports the allowlist size');
    const chainOut = path.join(outDir, 'chain');
    const emitted = fs.readdirSync(chainOut).sort();
    assert.deepEqual(emitted, [...BROWSER_CHAIN_FILES].sort(), 'deploy-site/chain contains exactly the allowlist (no more, no less)');
    for (const name of emitted) {
      const src = fs.readFileSync(path.join(chainOut, name), 'utf8');
      assert.doesNotMatch(src, NODE_BUILTIN_RE, `${name} in deploy-site/chain must stay Node-free`);
      assert.ok(!/['"]\/chain\//.test(src), `${name} must have root-absolute /chain/ imports rewritten to relative paths`);
    }
    // public/ shared files are copied too and still resolve their /shared/ imports after rewrite.
    for (const rel of ['js/main.js', 'js/ui/chain.js']) {
      const full = path.join(outDir, rel);
      assert.ok(fs.existsSync(full), `${rel} exists in the built site`);
      assert.ok(!/['"]\/shared\//.test(fs.readFileSync(full, 'utf8')), `${rel} must not keep root-absolute /shared/ imports`);
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
test('typecheck contract (Spec §13.3): zero @ts-ignore in public/, Worker relative chain import, typed /chain declarations', () => {
  const jsFiles = walkJs(PUBLIC_DIR).filter((f) => f.endsWith('.js'));
  for (const f of jsFiles) {
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(!src.includes('@ts-ignore') && !src.includes('@ts-nocheck'), `${path.relative(ROOT, f)} must not use @ts-ignore/@ts-nocheck`);
  }

  const workerEntry = fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'chain-party-worker.js'), 'utf8');
  assert.match(workerEntry, /import\s*\{\s*PartyWorkerHost\s*\}\s*from\s*'\.\.\/chain\/party-worker-core\.js'/,
    "Worker entry uses Spec §8.1 relative import '../chain/party-worker-core.js'");

  // Relative browser chain imports must also point into the published allowlist.
  for (const f of jsFiles) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/['"]\.\.?\/(?:[^'"]*\/)?chain\/([a-z0-9-]+\.js)['"]/g)) {
      assert.ok(ALLOW.has(m[1]), `${path.relative(ROOT, f)} relative chain import ${m[1]} must be in BROWSER_CHAIN_FILES`);
    }
  }

  for (const rel of ['src/shared/bot-policy.js', 'src/chain/party-engine.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!src.includes('@param {any}') && !src.includes('@typedef {any}'), `${rel} must not use @param {any} / @typedef {any}`);
  }

  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'jsconfig.json'), 'utf8'));
  const co = cfg.compilerOptions || {};
  assert.deepEqual((co.paths || {})['/chain/*.js'], ['./types/chain/*.d.ts'], 'jsconfig paths maps /chain/*.js to typed .d.ts declarations');
  assert.ok(Array.isArray(co.rootDirs) && co.rootDirs.includes('public') && co.rootDirs.includes('types'), 'jsconfig rootDirs merges public and types');

  const typesDir = path.join(ROOT, 'types', 'chain');
  const dtsFiles = fs.readdirSync(typesDir).filter((f) => f.endsWith('.d.ts'));
  assert.ok(dtsFiles.length >= 8, 'typed declaration files exist for browser /chain modules');
  for (const f of dtsFiles) {
    const src = fs.readFileSync(path.join(typesDir, f), 'utf8');
    assert.ok(!/\bany\b/.test(src), `types/chain/${f} must not use any in public declarations`);
  }

  // jsconfig resolves /chain/*.js imports in public to existing .d.ts declarations for each specifier.
  const chainSpecifiers = new Set();
  for (const f of jsFiles) {
    for (const spec of specifiersOf(f)) {
      if (spec.startsWith('/chain/') && spec.endsWith('.js')) chainSpecifiers.add(spec.slice('/chain/'.length));
    }
  }
  assert.ok(chainSpecifiers.size > 0);
  for (const name of chainSpecifiers) {
    const dts = path.join(typesDir, name.replace(/\.js$/, '.d.ts'));
    assert.ok(fs.existsSync(dts), `declaration file exists for /chain/${name} (${path.relative(ROOT, dts)})`);
  }
});

test('C5-A: chain-party-session.js uses relative ../../chain/ imports for browser URL roots and typed .d.ts', () => {
  const f = path.join(PUBLIC_DIR, 'js', 'game', 'chain-party-session.js');
  const chainSpecs = specifiersOf(f).filter((s) => s.includes('/chain/') && !s.startsWith('/api/'));
  assert.ok(chainSpecs.length >= 6, `facade imports chain modules (${chainSpecs.length})`);
  for (const s of chainSpecs) {
    assert.ok(s.startsWith('../../chain/'), `facade chain import ${s} is relative ../../chain/ (no root-absolute /chain/)`);
    const modName = s.slice('../../chain/'.length);
    assert.ok(ALLOW.has(modName), `${s} module is in BROWSER_CHAIN_FILES`);
    const dts = path.join(ROOT, 'types', 'chain', modName.replace(/\.js$/, '.d.ts'));
    assert.ok(fs.existsSync(dts), `declaration exists for ${s}`);
    const devPath = new URL(s, 'http://127.0.0.1:8000/js/game/chain-party-session.js').pathname;
    const subPath = new URL(s, 'https://example.com/pummel-sub/js/game/chain-party-session.js').pathname;
    assert.equal(devPath, `/chain/${modName}`, `${s} resolves to dev /chain/ route`);
    assert.equal(subPath, `/pummel-sub/chain/${modName}`, `${s} resolves to subpath static /chain/ file`);
  }
});

test('C1-basic: public chain .d.ts interfaces have no loose [key: string] index signatures or bare object/unknown msg params', () => {
  const rc = fs.readFileSync(path.join(ROOT, 'types', 'chain', 'room-chain.d.ts'), 'utf8');
  assert.ok(!/\[key:\s*string\]/.test(rc), 'room-chain.d.ts has no [key: string] index signature fallback');
  assert.ok(!/constructor\(options:\s*object\)/.test(rc), 'RoomChainSession constructor takes a typed options interface, not bare object');
  assert.ok(!/\bany\b/.test(rc), 'room-chain.d.ts has no any');

  const pw = fs.readFileSync(path.join(ROOT, 'types', 'chain', 'party-worker-core.d.ts'), 'utf8');
  assert.ok(!/\[key:\s*string\]/.test(pw), 'party-worker-core.d.ts has no [key: string] index signature fallback');
  assert.ok(pw.includes('handleMainMessage(msg: { t: string } & Record<string, unknown>): void'),
    'PartyWorkerHost.handleMainMessage requires tagged message object type');
});
