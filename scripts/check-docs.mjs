#!/usr/bin/env node
/**
 * Zero-dependency documentation consistency gate (`npm run docs:check`).
 *
 * Test totals come from a fresh, matching all-green `.test-summary.json` written by
 * `npm test` (so CI does not run the suite twice); when missing/stale it falls back to
 * spawning `node --test` with the same summary reporter (identical CLI semantics).
 *  - Foundry cases: parsed from test/foundry/PummelSettlement.t.sol (`test*` + `invariant*`)
 *  - browser-chain allowlist: parsed from src/shared/browser-chain-files.js
 *  - test-file counts: read from tests/
 *
 * It then verifies README / docs / CI workflows state exactly those numbers, that every
 * `npm run <script>` referenced by docs or CI exists in package.json, and the safety/doc
 * contracts (positioning one-pager, unaudited red line, evmSign gating, evm-relayer
 * exclusion, rekey, --record).
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { readFreshTestSummary, childExitCode } from './lib/test-summary-report.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

const failures = [];
const checks = [];
function check(cond, message) {
  if (cond) checks.push(message);
  else failures.push(message);
}

const readme = read('README.md');
const lockstepDoc = read('docs/lockstep-chain.md');
const evmDoc = read('docs/evm-l2-settlement.md');
const deployReadme = read('deployments/README.md');
const deploymentDoc = read('docs/deployment.md');
const allowlistSrc = read('src/shared/browser-chain-files.js');
const pkg = JSON.parse(read('package.json'));
const workflowDir = path.join(ROOT, '.github', 'workflows');
const workflowFiles = fs.readdirSync(workflowDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
const workflowTexts = new Map(workflowFiles.map((f) => [f, read(path.join('.github', 'workflows', f))]));
const ciYml = workflowTexts.get('ci.yml') || '';
const chainE2eYml = workflowTexts.get('chain-e2e.yml') || '';

// ---- 0. live node:test totals (replaces the old hardcoded EXPECTED_TESTS) ---
const testDir = path.join(ROOT, 'tests');
const allTestFiles = fs.readdirSync(testDir).filter((f) => f.endsWith('.test.mjs')).sort();
const chainCountFiles = allTestFiles.filter((f) => /^chain-.*\.test\.mjs$/.test(f)).length;

async function countNodeTestsLive() {
  const tmpReport = path.join(os.tmpdir(), `p2p-test-summary-${process.pid}-${Date.now()}.json`);
  const reporterUrl = pathToFileURL(path.join(ROOT, 'scripts', 'lib', 'test-summary-reporter.mjs')).href;
  const files = allTestFiles.map((f) => path.join(testDir, f));
  let exitCode = 1;
  let stderr = '';
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--test', `--test-reporter=${reporterUrl}`, `--test-reporter-destination=${tmpReport}`, ...files,
      ], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.on('data', (c) => { stderr += c.toString(); });
      child.once('error', reject);
      child.once('exit', (code, signal) => { exitCode = childExitCode(code, signal); resolve(); });
    });
    if (!fs.existsSync(tmpReport)) throw new Error(`node --test exited ${exitCode} without summary report: ${stderr.slice(-1000)}`);
    const report = JSON.parse(fs.readFileSync(tmpReport, 'utf8'));
    const failed = Array.isArray(report.failed) ? [...report.failed] : ['summary report failed list missing'];
    if (exitCode !== 0 && failed.length === 0) failed.push(`node --test exited with code ${exitCode}`);
    return { total: Number(report.total) || 0, chain: Number(report.chain) || 0, failed };
  } finally {
    try { fs.rmSync(tmpReport, { force: true }); } catch { /* best effort */ }
  }
}

let liveTests = null;
let testEvidenceSource = 'live';
const summaryReportPath = process.env.P2P_TEST_REPORT ? path.resolve(process.env.P2P_TEST_REPORT) : path.join(ROOT, '.test-summary.json');
const freshSummary = readFreshTestSummary({ reportPath: summaryReportPath, testFiles: allTestFiles.map((f) => path.join(testDir, f)) });
if (freshSummary.ok) {
  liveTests = { total: freshSummary.total, chain: freshSummary.chain, failed: [] };
  testEvidenceSource = 'report';
  console.log(`[docs:check] using fresh npm test summary report (${path.basename(summaryReportPath)}): ${liveTests.total} passed, chain ${liveTests.chain} (suite re-run skipped)`);
} else {
  console.log(`[docs:check] no fresh summary report (${freshSummary.reason}); counting live node:test totals (${allTestFiles.length} files, ~45-70s) ...`);
  const startedAt = Date.now();
  liveTests = await countNodeTestsLive();
  console.log(`[docs:check] live node:test: ${liveTests.total} passed / ${liveTests.failed.length} failed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}
check(liveTests.total > 0, 'live node:test run produced at least one passing test');
check(
  liveTests.failed.length === 0,
  `live node:test suite has no failures${liveTests.failed.length ? `: ${liveTests.failed.slice(0, 5).join('; ')}` : ''}`,
);
const T = { total: liveTests.total, chain: liveTests.chain };

// ---- 0b. Foundry case counts derived from the Solidity test file -----------
const foundrySrc = read('test/foundry/PummelSettlement.t.sol');
const foundryUnit = (foundrySrc.match(/function\s+test\w*\s*\(/g) || []).length;
const foundryInvariant = (foundrySrc.match(/function\s+invariant\w*\s*\(/g) || []).length;
const foundryTotal = foundryUnit + foundryInvariant;
check(
  foundryUnit > 0 && foundryInvariant > 0 && foundryTotal === foundryUnit + foundryInvariant,
  `Foundry cases counted live: ${foundryUnit} test* + ${foundryInvariant} invariant* = ${foundryTotal}`,
);

// ---- 1. allowlist module count + inclusion/exclusion -----------------------
const moduleEntries = [...allowlistSrc.matchAll(/['"]([a-z0-9-]+\.js)['"]/g)].map((m) => m[1]);
const moduleCount = moduleEntries.length;
const uniqueModules = new Set(moduleEntries).size;
check(moduleCount === uniqueModules, `allowlist has no duplicate module entries`);
check(moduleEntries.includes('evm-descriptor.js'), 'allowlist includes evm-descriptor.js');
check(!moduleEntries.includes('evm-relayer.js'), 'allowlist excludes evm-relayer.js');
for (const m of ['consensus-config.js', 'consensus-sync.js', 'room-chain-config.js', 'room-chain-messaging.js']) {
  check(moduleEntries.includes(m), `allowlist includes split module ${m}`);
}
check(readme.includes(`\`deploy-site/chain/\` ${moduleCount} 文件`), `README build-site tree states ${moduleCount} files`);
check(readme.includes(`仅复制 ${moduleCount} 个浏览器安全链模块`), `README security section states ${moduleCount} modules`);
check(readme.includes(`将 ${moduleCount} 个浏览器安全链模块`), `README feature table states ${moduleCount} modules`);
check(readme.includes(`白名单共 ${moduleCount} 个模块`), `README EVM bullet states ${moduleCount} modules`);
check(evmDoc.includes(`白名单共 ${moduleCount} 个模块`), `evm doc states ${moduleCount} modules in allowlist`);
check(evmDoc.includes(`带出 ${moduleCount} 个浏览器安全模块`), `evm doc build-site section states ${moduleCount} modules`);
check(evmDoc.includes(`白名单共 ${moduleCount} 个模块`), `evm doc allowlist table row states ${moduleCount}`);
check(lockstepDoc.includes(`${moduleCount} 个文件`), `lockstep doc states ${moduleCount} allowlist files`);
check(lockstepDoc.includes(`只把 ${moduleCount} 个浏览器安全链模块`), `lockstep doc build-site states ${moduleCount} modules`);
check(lockstepDoc.includes(`仅按共享 allowlist（${moduleCount} 个文件）`), `lockstep doc allowlist states ${moduleCount} files`);

// ---- 2. test file counts + live totals vs docs -----------------------------
check(readme.includes(`（${allTestFiles.length} 个测试文件 + 辅助模块，${T.total} 项，其中链测试 ${T.chain} 项 / ${chainCountFiles} 文件）`), `README tree test stats = ${allTestFiles.length} files / ${T.total} tests / ${chainCountFiles} chain files`);
check(readme.includes(`npm test                 # ${T.total} 个自动化测试`), `README quickstart npm test = ${T.total}`);
check(readme.includes(`锁步对战链专项（\`npm run test:chain\`，${T.chain} 项，${chainCountFiles} 个测试文件）`), `README chain test section = ${T.chain}/${chainCountFiles}`);
check(readme.includes(`\`node:test\` ${T.total} 项单测/集成测（含锁步对战链 ${T.chain} 项`), `README headline test stats`);
check(evmDoc.includes(`npm test\` ${T.total} 例全过（${allTestFiles.length} 个测试文件、${chainCountFiles} 个链测试文件 ${T.chain} 例）`), `evm doc test stats = ${T.total} / ${allTestFiles.length} / ${chainCountFiles} / ${T.chain}`);
check(lockstepDoc.includes(`链测试 ${T.chain} 项 = ${T.total} 项`), `lockstep doc test totals`);
check(lockstepDoc.includes(`（${T.chain} 项 / ${chainCountFiles} 个测试文件）`), `lockstep doc chain test stats`);

// ---- 2b. Foundry counts vs README / EVM doc / deployments / CI -------------
check(readme.includes(`Foundry ${foundryTotal} 项测试（${foundryUnit} 个 test 函数含 fuzz + ${foundryInvariant} 个状态机 invariant 函数）`), `README states Foundry ${foundryTotal} (${foundryUnit}+${foundryInvariant})`);
check(evmDoc.includes(`Foundry 用例共 ${foundryTotal} 项（${foundryUnit} 个 test 函数含 fuzz + ${foundryInvariant} 个状态机 invariant 函数`), `evm doc states Foundry ${foundryTotal} (${foundryUnit}+${foundryInvariant})`);
check(deployReadme.includes(`${foundryTotal} 项：${foundryUnit} 个 test 函数含 fuzz + ${foundryInvariant} 个状态机守恒 invariant 函数`), `deployments README states Foundry ${foundryTotal} (${foundryUnit}+${foundryInvariant})`);
check(ciYml.includes(`- name: Foundry test (${foundryUnit} test + ${foundryInvariant} invariant = ${foundryTotal} cases)`), `ci.yml Foundry step label states ${foundryUnit} + ${foundryInvariant} = ${foundryTotal}`);

// ---- 3. stale claims that must stay dead -----------------------------------
const stalePatterns = [
  /\b328\b/, /\b184 项/, /\b390 例/, /\b53\/53\b/, /\b185 文件\b/, /\b873 imports\b/,
  /41 个测试文件/, /24 个测试文件/, /136 个 JS/, /656 条导入/,
  /20 个文件/, /20 文件/, /20 个浏览器/, /25 个模块/, /共 25 个模块/,
  /浏览器安全链模块（20 /, /\b54\/54\b/, /Foundry 54\b/, /\b53 cases\b/,
  /npm run evm:chain:evm:local/,
];
for (const [name, text] of [['README.md', readme], ['docs/lockstep-chain.md', lockstepDoc], ['docs/evm-l2-settlement.md', evmDoc]]) {
  for (const re of stalePatterns) {
    check(!re.test(text), `${name} has no stale claim matching ${re}`);
  }
}

// ---- 4. docs index + cross links + required docs ---------------------------
const docFiles = fs.readdirSync(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md'));
for (const f of docFiles) {
  check(readme.includes(f), `README lists docs/${f}`);
}
for (const rel of [
  'docs/evm-l2-settlement.md', 'docs/positioning.md', 'deployments/README.md', 'deployments/base-sepolia.example.json',
  'contracts/PummelSettlement.sol', 'test/foundry/PummelSettlement.t.sol',
  'src/chain/evm-descriptor.js', 'src/chain/backup-crypto.js',
  'src/chain/evm-mainnet-gate.js', 'tests/chain-evm-mainnet-gate.test.mjs',
  'docs/mainnet-readiness.md', 'docs/audit-readiness-package.md', 'docs/safe-key-management.md',
  'deployments/base-mainnet.example.json', 'deployments/mainnet-attestation.example.json',
  'scripts/e2e-chain-evm-local.mjs', 'scripts/e2e-evm-admin-dispute.mjs', 'scripts/lib/local-evm.mjs',
  'scripts/lib/e2e-evm-stage.mjs', 'src/chain/consensus-config.js', 'src/chain/consensus-sync.js',
  'src/chain/room-chain-config.js', 'src/chain/room-chain-messaging.js',
  '.github/workflows/chain-e2e.yml',
]) {
  check(exists(rel), `required file exists: ${rel}`);
}
check(readme.includes('docs/evm-l2-settlement.md') && readme.includes('deployments/README.md'), 'README links EVM + deployments docs');
check(evmDoc.includes('deployments/README.md') && evmDoc.includes('§13.6'), 'evm doc links deployments guide + operations section');

// ---- 4b. positioning one-pager + unaudited red line -------------------------
check(readme.includes('docs/positioning.md'), 'README links docs/positioning.md');
check(readme.includes('未审计即不接真资产') || readme.includes('未审计不接真资产'), 'README states the unaudited red line');
check(evmDoc.includes('未审计即不接真资产'), 'evm doc states the unaudited red line');
check(deployReadme.includes('未审计即不接真资产'), 'deployments README states the unaudited red line');
check(evmDoc.includes('positioning.md'), 'evm doc links the positioning one-pager');
const positioning = exists('docs/positioning.md') ? read('docs/positioning.md') : '';
for (const needle of ['Phase 1 网络指标', '能做什么', '不能做什么', '红线']) {
  check(positioning.includes(needle), `positioning.md covers "${needle}"`);
}
const protocolDocForKeys = read('docs/protocol.md');
check(
  positioning.includes('chainSeed') && !/playerSecret[^\n]{0,40}不得上传/.test(positioning),
  'positioning.md distinguishes playerSecret login credential (HTTPS auth) from never-uploaded chainSeed',
);
check(
  !/\/register-key[^\n]*(若附房间 Bearer|可选附房间 Bearer)/.test(protocolDocForKeys)
    && /\/register-key[^\n]*Bearer[^\n]*playerId/.test(protocolDocForKeys)
    && !/可选附房间 Bearer|若附房间 Bearer/.test(lockstepDoc)
    && !/\/register-key[^\n]*可选附[^\n]*Bearer/.test(lockstepDoc)
    && /\/register-key[^\n]*Bearer[^\n]*playerId/.test(lockstepDoc),
  'protocol.md and lockstep-chain.md register-key rows require Bearer token matching playerId (not optional)',
);

// ---- 5. package scripts referenced by docs / CI actually exist --------------
const scriptRefs = new Map();
for (const [name, text] of [
  ['README.md', readme],
  ['docs/lockstep-chain.md', lockstepDoc],
  ['docs/evm-l2-settlement.md', evmDoc],
  ['docs/deployment.md', deploymentDoc],
  ['deployments/README.md', deployReadme],
  ...workflowTexts.entries(),
]) {
  for (const m of text.matchAll(/npm run ([a-zA-Z0-9:_.-]+)/g)) {
    const script = m[1].replace(/[.:-]+$/, '');
    if (!scriptRefs.has(script)) scriptRefs.set(script, new Set());
    scriptRefs.get(script).add(name);
  }
}
for (const [script, sources] of [...scriptRefs.entries()].sort()) {
  check(typeof pkg.scripts?.[script] === 'string', `npm run ${script} (referenced by ${[...sources].join(', ')}) exists in package.json`);
}

// ---- 5b. chain browser E2E workflow gate -----------------------------------
check(chainE2eYml.includes('npm run e2e:chain\n') || chainE2eYml.includes('run: npm run e2e:chain'), 'chain-e2e workflow runs e2e:chain');
check(chainE2eYml.includes('run: npm run e2e:chain:cross-input'), 'chain-e2e workflow runs e2e:chain:cross-input');
check(chainE2eYml.includes("'src/chain/**'"), 'chain-e2e workflow triggers on src/chain/** path changes');
check(chainE2eYml.includes('schedule:') && chainE2eYml.includes('cron:'), 'chain-e2e workflow has a nightly schedule');
check(chainE2eYml.includes('pull_request:') && chainE2eYml.includes('workflow_dispatch:'), 'chain-e2e workflow supports PR + manual dispatch');

// ---- 5c. EVM commands + safety flags ---------------------------------------
for (const script of ['e2e:chain:evm:local', 'e2e:evm:admin-dispute', 'docs:check', 'evm:preflight:base-sepolia', 'evm:preflight:base-mainnet', 'lint', 'e2e:chain', 'e2e:chain:cross-input']) {
  check(typeof pkg.scripts[script] === 'string', `package.json defines script ${script}`);
}
check(pkg.scripts['e2e:chain:evm:local'].includes('e2e-chain-evm-local.mjs'), 'local EVM E2E script wiring');
check(pkg.scripts['e2e:evm:admin-dispute'].includes('e2e-evm-admin-dispute.mjs'), 'admin/dispute E2E script wiring');
for (const cmd of ['npm run e2e:chain:evm:local', 'npm run e2e:evm:admin-dispute', 'npm run docs:check', 'npm run evm:preflight:base-sepolia', 'npm run evm:preflight:base-mainnet']) {
  check(readme.includes(cmd), `README documents ${cmd}`);
}
check(readme.includes('--mainnet-ack') && evmDoc.includes('--mainnet-ack') && deployReadme.includes('--mainnet-ack'), 'mainnet ack gate documented');
check(readme.includes('docs/mainnet-readiness.md') && evmDoc.includes('mainnet-readiness.md') && deployReadme.includes('docs/mainnet-readiness.md'), 'mainnet readiness handbook cross-linked');
check(evmDoc.includes('§13.8') && evmDoc.includes('governance-calldata') && readme.includes('governance-calldata'), 'mainnet gate + Safe calldata export documented');
check(readme.includes('docs/audit-readiness-package.md') && readme.includes('docs/safe-key-management.md'), 'README links audit package + Safe key management runbook');
check(read('docs/mainnet-readiness.md').includes('docs/audit-readiness-package.md') && read('docs/mainnet-readiness.md').includes('docs/safe-key-management.md'), 'mainnet readiness handbook links audit package + Safe runbook');
const artifactMeta = JSON.parse(read('contracts/PummelSettlement.artifact.json'));
check(read('docs/audit-readiness-package.md').includes(artifactMeta.sourceSha256), 'audit package binds current artifact sourceSha256');
const evmShaRefs = [...evmDoc.matchAll(/sourceSha256[^0-9a-f\n]{1,20}([0-9a-f]{64})/g)];
check(
  evmShaRefs.length >= 3 && evmShaRefs.every((m) => m[1] === artifactMeta.sourceSha256
    || /旧字节码|此前版本|旧版|历史/.test(evmDoc.slice(Math.max(0, m.index - 60), m.index))),
  'every sourceSha256 value in evm doc is either current artifact sha or explicitly labeled historical (no stale sha on current artifact)',
);
check(lockstepDoc.includes('冻结结算时不向矿工入账') && !lockstepDoc.includes('已确认 epoch 的奖励照发'), 'lockstep doc states FrozenAudit pays nothing at freeze settle');
check(read('docs/safe-key-management.md').includes('governance-calldata') && read('docs/safe-key-management.md').includes('transferOwnership'), 'Safe runbook covers governance-calldata + two-step owner');
check(read('docs/safe-key-management.md').includes('safe-calldata') && read('docs/safe-key-management.md').includes('sync-record'), 'Safe runbook documents safe-calldata + sync-record');
check(evmDoc.includes('sync-record') && readme.includes('sync-record'), 'README + evm doc document sync-record');
check(!deployReadme.includes('--key "$DEPLOYER_KEY"'), 'deployments README avoids argv/plain --key in Base Sepolia steps');
check(readme.includes('--key-env') && deployReadme.includes('--key-env') && evmDoc.includes('--key-env'), 'env/file key input documented');
check(readme.includes('--record') && evmDoc.includes('--record') && deployReadme.includes('--record'), 'deploy record flag documented');
check(readme.includes('--encrypt') && readme.includes('rekey') && deployReadme.length > 0, 'backup encryption + rekey documented');
check(readme.includes('?evmSign=1') || readme.includes('evmSign=1'), 'README documents evmSign gating');
check(evmDoc.includes('?evmSign=1') && evmDoc.includes('dev-only'), 'evm doc documents dev-only panel gate');

// ---- 6. deployments example schema safety ----------------------------------
const example = JSON.parse(read('deployments/base-sepolia.example.json'));
check(example.version === 1 && example.network === 'base-sepolia' && example.chainId === '84532', 'deployment example version/network/chainId');
for (const field of ['contract', 'deployedAt', 'updatedAt', 'txHash', 'resumed']) {
  check(Object.prototype.hasOwnProperty.call(example, field), `deployment example field ${field}`);
}
const exampleText = JSON.stringify(example).toLowerCase();
check(!exampleText.includes('private') && !exampleText.includes('secret') && !exampleText.includes('passphrase'), 'deployment record example carries no secret fields');
check(deployReadme.includes('不含私钥') && deployReadme.includes('--force-redeploy'), 'deployments README documents secret-free record + force redeploy');
check(deployReadme.includes('有资金的部署私钥') && deployReadme.includes('base-sepolia.json'), 'deployments README documents funded-key prerequisite + record path');

// ---- 6b. mainnet example templates + attestation placeholder safety --------
const mainnetExample = JSON.parse(read('deployments/base-mainnet.example.json'));
check(
  mainnetExample.version === 1 && mainnetExample.network === 'base-mainnet' && mainnetExample.chainId === '8453',
  'mainnet deployment example version/network/chainId = base-mainnet/8453',
);
for (const field of ['contract', 'deployedAt', 'updatedAt', 'txHash', 'resumed', 'mainnetGate']) {
  check(Object.prototype.hasOwnProperty.call(mainnetExample, field), `mainnet deployment example field ${field}`);
}
const attExample = JSON.parse(read('deployments/mainnet-attestation.example.json'));
check(
  attExample.version === 1 && attExample.network === 'base-mainnet' && attExample.chainId === '8453',
  'mainnet attestation example version/network/chainId = base-mainnet/8453',
);
check(
  attExample.artifactSourceSha256 === artifactMeta.sourceSha256,
  'mainnet attestation example binds the current artifact sourceSha256',
);
check(
  attExample.audit?.completed === false && attExample.independentReview?.completed === false
  && attExample.keyManagement?.independent === false,
  'mainnet attestation example ships with every completed/independent flag false',
);
const mainnetTemplateText = JSON.stringify([mainnetExample, attExample]).toLowerCase();
check(
  !mainnetTemplateText.includes('private') && !mainnetTemplateText.includes('secret') && !mainnetTemplateText.includes('passphrase'),
  'mainnet templates carry no secret fields',
);

// ---- report ----------------------------------------------------------------
if (failures.length) {
  console.error(`[docs:check] FAIL — ${failures.length} issue(s):`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`[docs:check] OK — ${checks.length} checks; allowlist=${moduleCount} modules; tests=${allTestFiles.length} files (${T.total} tests, ${chainCountFiles} chain files / ${T.chain} chain tests; ${testEvidenceSource}); foundry=${foundryTotal} (${foundryUnit}+${foundryInvariant}); docs=${docFiles.length}`);