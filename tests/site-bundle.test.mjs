import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECKER = path.join(ROOT, 'scripts', 'check-site-bundle.mjs');
const BUILD = path.join(ROOT, 'scripts', 'build-site.mjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runChecker(dir, extra = []) {
  try {
    const stdout = execFileSync(process.execPath, [CHECKER, '--dir', dir, ...extra], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return { code: err.status === undefined ? 1 : err.status, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('bundle checker fails a static-host bundle whose config.js has an empty apiBase', () => {
  // The exact production failure: a bundle built without --api points /api/* at the static
  // host, which answers with the SPA fallback page, so the client got null and crashed.
  const dir = tmpDir('p2p-bundle-empty-api-');
  fs.writeFileSync(path.join(dir, 'config.js'), 'window.__P2P_CONFIG__ = { apiBase: "" };\n');
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><link rel="stylesheet" href="styles.css"><script src="js/main.js"></script>');
  const r = runChecker(dir, ['--require-api']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /apiBase must be an absolute http\(s\) URL/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bundle checker accepts the same bundle once apiBase is an absolute URL', () => {
  const dir = tmpDir('p2p-bundle-good-api-');
  fs.writeFileSync(path.join(dir, 'config.js'), 'window.__P2P_CONFIG__ = { apiBase: "https://api.example" };\n');
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><link rel="stylesheet" href="styles.css"><script src="js/main.js"></script>');
  const r = runChecker(dir, ['--require-api']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /apiBase=https:\/\/api\.example/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bundle checker rejects root-absolute asset and module specifiers', () => {
  const dir = tmpDir('p2p-bundle-abs-paths-');
  fs.writeFileSync(path.join(dir, 'config.js'), 'window.__P2P_CONFIG__ = { apiBase: "https://api.example" };\n');
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><script src="/js/main.js"></script>');
  // Built at runtime so this fixture is not itself parsed as an import by scripts/lint.mjs.
  const badSpecifier = '/' + 'shared/foo.js';
  fs.writeFileSync(path.join(dir, 'main.js'), "import { x } from '" + badSpecifier + "';\n");
  const r = runChecker(dir, ['--require-api']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /root-absolute asset/);
  assert.match(r.stderr, /root-absolute module specifier/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('build-site output passes the bundle checker for both apiBase modes', () => {
  const withApiDir = tmpDir('p2p-bundle-built-api-');
  execFileSync(process.execPath, [BUILD, '--api', 'https://api.example', '--out', withApiDir], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const withApi = runChecker(withApiDir, ['--require-api']);
  assert.equal(withApi.code, 0, withApi.stderr);
  assert.match(withApi.stdout, /apiBase=https:\/\/api\.example/);
  fs.rmSync(withApiDir, { recursive: true, force: true });

  // Same-origin bundle (served by the signaling server itself): fine without --require-api,
  // rejected for a static host that has no /api route of its own.
  const sameOriginDir = tmpDir('p2p-bundle-built-same-');
  execFileSync(process.execPath, [BUILD, '--out', sameOriginDir], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const sameOrigin = runChecker(sameOriginDir);
  assert.equal(sameOrigin.code, 0, sameOrigin.stderr);
  assert.match(sameOrigin.stdout, /apiBase=\(same origin\)/);
  const rejected = runChecker(sameOriginDir, ['--require-api']);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /apiBase must be an absolute http\(s\) URL/);
  fs.rmSync(sameOriginDir, { recursive: true, force: true });
});
