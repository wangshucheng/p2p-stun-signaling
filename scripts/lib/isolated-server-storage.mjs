/**
 * Shared test/E2E storage isolation helpers (zero npm dependencies).
 * Keeps spawned server.js children and in-process createApp test boots from reading or
 * writing the repo's local development data/*.json and ChainBank WAL/treasury key files.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const trackedDirs = new Set();
let exitHookInstalled = false;

function trackTempDir(dir) {
  trackedDirs.add(dir);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      for (const d of trackedDirs) {
        try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* ignore */ }
      }
    });
  }
  return dir;
}

export function createIsolatedStorageDir(prefix = 'p2p-e2e-store-') {
  return trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function isolatedStoragePathsForDir(dir) {
  return {
    identity: { file: path.join(dir, 'identities.json') },
    ladder: { file: path.join(dir, 'ladder.json') },
    chainBank: {
      walFile: path.join(dir, 'chain-bank.wal.jsonl'),
      treasuryKeyFile: path.join(dir, 'chain-bank-treasury.json'),
    },
  };
}

/**
 * Config fragment with all 4 persistent store paths pointed at a fresh temp dir.
 * Merge right after loadConfig() and BEFORE caller-specific defaults/overrides so
 * explicit overrides (e.g. identity.file='' memory-only) still take precedence.
 */
export function freshIsolatedStorageConfig(prefix = 'p2p-test-store-') {
  const dir = createIsolatedStorageDir(prefix);
  return isolatedStoragePathsForDir(dir);
}

/**
 * Env for spawning `server.js`: sets P2P_CONFIG JSON (covers treasuryKeyFile which has no
 * dedicated env var) plus explicit file env vars so pre-existing P2P_* env vars cannot
 * redirect writes back to repo data/.
 */
export function isolatedServerEnv(baseEnv, dir) {
  const paths = isolatedStoragePathsForDir(dir);
  const configPath = path.join(dir, 'isolated-p2p-config.json');
  fs.writeFileSync(configPath, JSON.stringify(paths, null, 2), 'utf8');
  return {
    ...baseEnv,
    P2P_CONFIG: configPath,
    P2P_IDENTITY_FILE: paths.identity.file,
    P2P_LADDER_FILE: paths.ladder.file,
    P2P_CHAIN_BANK_WAL: paths.chainBank.walFile,
  };
}
