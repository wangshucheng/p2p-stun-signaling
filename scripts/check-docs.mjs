#!/usr/bin/env node
/**
 * Zero-dependency documentation consistency gate (`npm run docs:check`).
 *
 * Guards the numbers that drifted historically:
 *  - browser-chain allowlist count vs README / docs
 *  - test-file counts vs tests/ directory
 *  - canonical test totals (393 total / 249 chain) and absence of stale claims
 *  - every docs/*.md listed in README; EVM + deployment docs exist and cross-link
 *  - deployments example schema carries no secrets
 *  - package scripts referenced by docs actually exist
 *  - critical safety/doco contracts (evmSign gating, evm-relayer exclusion, rekey, --record)
 *
 * Update EXPECTED_TESTS below when the suite intentionally grows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_TESTS = { total: 393, chain: 249 };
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
const allowlistSrc = read('src/shared/browser-chain-files.js');
const pkg = JSON.parse(read('package.json'));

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

// ---- 2. test file counts vs filesystem -------------------------------------
const testDir = path.join(ROOT, 'tests');
const allTestFiles = fs.readdirSync(testDir).filter((f) => f.endsWith('.test.mjs'));
const chainTestFiles = allTestFiles.filter((f) => f.startsWith('chain-') && f.startsWith('chain-')).filter((f) => /^chain-.*\.test\.mjs$/.test(f));
// chain tests are tests/chain-*.test.mjs
const chainCountFiles = allTestFiles.filter((f) => /^chain-.*\.test\.mjs$/.test(f)).length;
check(chainCountFiles === chainTestFiles.length, 'chain test file count');
check(readme.includes(`（${allTestFiles.length} 个测试文件 + 辅助模块，${EXPECTED_TESTS.total} 项，其中链测试 ${EXPECTED_TESTS.chain} 项 / ${chainCountFiles} 文件）`), `README tree test stats = ${allTestFiles.length} files / ${EXPECTED_TESTS.total} tests / ${chainCountFiles} chain files`);
check(readme.includes(`npm test                 # ${EXPECTED_TESTS.total} 个自动化测试`), `README quickstart npm test = ${EXPECTED_TESTS.total}`);
check(readme.includes(`锁步对战链专项（\`npm run test:chain\`，${EXPECTED_TESTS.chain} 项，${chainCountFiles} 个测试文件）`), `README chain test section = ${EXPECTED_TESTS.chain}/${chainCountFiles}`);
check(readme.includes(`\`node:test\` ${EXPECTED_TESTS.total} 项单测/集成测（含锁步对战链 ${EXPECTED_TESTS.chain} 项`), `README headline test stats`);
check(evmDoc.includes(`npm test\` ${EXPECTED_TESTS.total} 例全过（${allTestFiles.length} 个测试文件、${chainCountFiles} 个链测试文件 ${EXPECTED_TESTS.chain} 例）`), `evm doc test stats = ${EXPECTED_TESTS.total} / ${allTestFiles.length} / ${chainCountFiles} / ${EXPECTED_TESTS.chain}`);
check(lockstepDoc.includes(`链测试 ${EXPECTED_TESTS.chain} 项 = ${EXPECTED_TESTS.total} 项`), `lockstep doc test totals`);
check(lockstepDoc.includes(`（${EXPECTED_TESTS.chain} 项 / ${chainCountFiles} 个测试文件）`), `lockstep doc chain test stats`);

// ---- 3. stale claims that must stay dead -----------------------------------
const stalePatterns = [
  /\b328\b/, /\b290 项/, /\b184 项/, /\b390 例/, /\b53\/53\b/, /\b185 文件\b/, /\b873 imports\b/,
  /41 个测试文件/, /24 个测试文件/, /136 个 JS/, /656 条导入/,
  /20 个文件/, /20 文件/, /20 个浏览器/, /25 个模块/, /共 25 个模块/,
  /浏览器安全链模块（20 /,
];
for (const [name, text] of [['README.md', readme], ['docs/lockstep-chain.md', lockstepDoc], ['docs/evm-l2-settlement.md', evmDoc]]) {
  for (const re of stalePatterns) {
    // historical notes about ganache/viem are allowed; numeric claims above are not.
    check(!re.test(text), `${name} has no stale claim matching ${re}`);
  }
}

// ---- 4. docs index + cross links + required docs ---------------------------
const docFiles = fs.readdirSync(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md'));
for (const f of docFiles) {
  check(readme.includes(f), `README lists docs/${f}`);
}
for (const rel of [
  'docs/evm-l2-settlement.md', 'deployments/README.md', 'deployments/base-sepolia.example.json',
  'contracts/PummelSettlement.sol', 'test/foundry/PummelSettlement.t.sol',
  'src/chain/evm-descriptor.js', 'src/chain/backup-crypto.js',
  'scripts/e2e-chain-evm-local.mjs', 'scripts/e2e-evm-admin-dispute.mjs', 'scripts/lib/local-evm.mjs',
  'scripts/lib/e2e-evm-stage.mjs', 'src/chain/consensus-config.js', 'src/chain/consensus-sync.js',
  'src/chain/room-chain-config.js', 'src/chain/room-chain-messaging.js',
]) {
  check(exists(rel), `required file exists: ${rel}`);
}
check(readme.includes('docs/evm-l2-settlement.md') && readme.includes('deployments/README.md'), 'README links EVM + deployments docs');
check(evmDoc.includes('deployments/README.md') && evmDoc.includes('§13.6'), 'evm doc links deployments guide + operations section');

// ---- 5. package scripts + commands referenced by docs ----------------------
for (const script of ['e2e:chain:evm:local', 'e2e:evm:admin-dispute', 'docs:check', 'evm:preflight:base-sepolia', 'lint']) {
  check(typeof pkg.scripts[script] === 'string', `package.json defines script ${script}`);
}
check(pkg.scripts['e2e:chain:evm:local'].includes('e2e-chain-evm-local.mjs'), 'local EVM E2E script wiring');
check(pkg.scripts['e2e:evm:admin-dispute'].includes('e2e-evm-admin-dispute.mjs'), 'admin/dispute E2E script wiring');
for (const cmd of ['npm run e2e:chain:evm:local', 'npm run e2e:evm:admin-dispute', 'npm run docs:check', 'npm run evm:preflight:base-sepolia']) {
  check(readme.includes(cmd), `README documents ${cmd}`);
}
check(readme.includes('--record') && evmDoc.includes('--record') && deployReadme.includes('--record'), 'deploy record flag documented');
check(readme.includes('--encrypt') && readme.includes('rekey') && deployReadme.length > 0, 'backup encryption + rekey documented');
check(readme.includes('?evmSign=1') || readme.includes('evmSign=1'), 'README documents evmSign gating');
check(evmDoc.includes('?evmSign=1') && evmDoc.includes('dev-only'), 'evm doc documents dev-only panel gate');
check(readme.includes('54/54') && evmDoc.includes('54/54') && evmDoc.includes('invariant'), 'Foundry 54 tests + invariant documented');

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

// ---- report ----------------------------------------------------------------
if (failures.length) {
  console.error(`[docs:check] FAIL — ${failures.length} issue(s):`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`[docs:check] OK — ${checks.length} checks; allowlist=${moduleCount} modules; tests=${allTestFiles.length} files (${EXPECTED_TESTS.total} tests, ${chainCountFiles} chain files / ${EXPECTED_TESTS.chain} chain tests); docs=${docFiles.length}`);