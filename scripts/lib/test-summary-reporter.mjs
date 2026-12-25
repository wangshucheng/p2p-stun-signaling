import path from 'node:path';
import { buildSummaryReport } from './test-summary-report.mjs';

export default async function* testSummaryReporter(source) {
  const startedAt = Date.now();
  const perFile = new Map();
  const failed = [];
  let skipped = 0;
  for await (const event of source) {
    const d = (event && event.data) || {};
    if (d.nesting !== 0) continue;
    const isSkip = Boolean(d.skip || d.todo || (d.details && (d.details.skip || d.details.todo)));
    if (event.type === 'test:pass' && d.file) {
      if (isSkip) { skipped += 1; continue; }
      perFile.set(d.file, (perFile.get(d.file) || 0) + 1);
    } else if (event.type === 'test:fail') {
      const err = d.details && d.details.error;
      const code = err && (err.code || err.message || err);
      failed.push(`${path.basename(d.file || '?')} :: ${d.name}${code ? ` [${code}]` : ''}`);
    }
  }
  const report = buildSummaryReport({ perFile, failed, skipped, durationMs: Date.now() - startedAt });
  yield JSON.stringify(report) + '\n';
}
