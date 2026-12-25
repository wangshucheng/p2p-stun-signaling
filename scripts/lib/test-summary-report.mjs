import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function childExitCode(code, signal = null) {
  if (signal || typeof code !== 'number') return 1;
  return code;
}

export function defaultSourceFiles(root = REPO_ROOT) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(m?js)$/.test(e.name)) out.push(p);
    }
  };
  for (const sub of ['src', 'public', 'scripts']) walk(path.join(root, sub));
  for (const f of ['package.json', 'config/default.json', 'contracts/PummelSettlement.sol']) {
    const p = path.join(root, f);
    if (fs.existsSync(p)) out.push(p);
  }
  return out;
}

function maxMtimeMs(files) {
  let max = 0;
  for (const f of files || []) {
    try {
      const mt = fs.statSync(f).mtimeMs;
      if (mt > max) max = mt;
    } catch { /* missing file ignored in max; mtime freshness check handles listed files */ }
  }
  return max;
}

export const SUMMARY_REPORT_VERSION = 1;
export const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;

export function buildSummaryReport({
  perFile, failed = [], skipped = 0, durationMs = 0, now = () => Date.now(), sourceFiles = defaultSourceFiles(),
}) {
  const entries = perFile instanceof Map ? [...perFile.entries()] : Object.entries(perFile || {});
  entries.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  let total = 0;
  let chain = 0;
  let newestTestMtimeMs = 0;
  const files = [];
  for (const [file, count] of entries) {
    const n = Number(count) || 0;
    total += n;
    const base = path.basename(String(file));
    if (/^chain-.*\.test\.mjs$/.test(base)) chain += n;
    files.push(base);
    try {
      const mt = fs.statSync(file).mtimeMs;
      if (mt > newestTestMtimeMs) newestTestMtimeMs = mt;
    } catch { /* non-file synthetic entry in tests */ }
  }
  const finishedAtMs = now();
  return {
    version: SUMMARY_REPORT_VERSION,
    finishedAt: new Date(finishedAtMs).toISOString(),
    finishedAtMs,
    durationMs,
    total,
    chain,
    failed: [...failed],
    skipped: Number(skipped) || 0,
    files: files.sort(),
    newestTestMtimeMs,
    sourceMaxMtimeMs: maxMtimeMs(sourceFiles),
  };
}

export function readFreshTestSummary({
  reportPath, testFiles, sourceFiles = defaultSourceFiles(), now = () => Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS,
} = {}) {
  if (!reportPath || !fs.existsSync(reportPath)) return { ok: false, reason: 'report file missing' };
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch (err) {
    return { ok: false, reason: `report JSON unreadable: ${err.message}` };
  }
  if (!report || report.version !== SUMMARY_REPORT_VERSION) return { ok: false, reason: 'unsupported report version' };
  const nowMs = now();
  if (!Number.isFinite(report.finishedAtMs) || nowMs - report.finishedAtMs > maxAgeMs || report.finishedAtMs > nowMs + 60_000) {
    return { ok: false, reason: 'report expired or has future timestamp' };
  }
  if (!Array.isArray(report.failed) || report.failed.length !== 0 || !Number.isInteger(report.total) || report.total <= 0 || !Number.isInteger(report.chain)) {
    return { ok: false, reason: 'report is not all-green or has invalid counts' };
  }
  if (typeof report.sourceMaxMtimeMs !== 'number') return { ok: false, reason: 'report lacks source mtime fingerprint' };
  for (const f of sourceFiles || []) {
    let st;
    try { st = fs.statSync(f); } catch { return { ok: false, reason: `source file missing: ${f}` }; }
    if (st.mtimeMs > report.finishedAtMs + 1000) return { ok: false, reason: `source file modified after report: ${path.basename(f)}` };
  }
  if (!Array.isArray(report.files)) return { ok: false, reason: 'report files list missing' };
  const expectedFiles = (testFiles || []).map((f) => path.basename(f)).sort();
  const actualFiles = [...report.files].sort();
  if (expectedFiles.length === 0 || JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    return { ok: false, reason: 'test file set changed since report was written' };
  }
  for (const f of testFiles) {
    let st;
    try { st = fs.statSync(f); } catch { return { ok: false, reason: `test file missing: ${f}` }; }
    if (st.mtimeMs > report.finishedAtMs + 1000) return { ok: false, reason: `test file modified after report: ${path.basename(f)}` };
  }
  return { ok: true, total: report.total, chain: report.chain };
}
