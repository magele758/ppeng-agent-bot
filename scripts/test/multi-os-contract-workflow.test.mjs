import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowPath = join(root, '.github/workflows/multi-os-contract.yml');

const NARROW_PATHS = [
  'packages/core/src/sandbox/**',
  'packages/core/src/workspace/**',
  'packages/core/src/storage.ts',
  'packages/agent-loop/src/mini.ts',
  'packages/agent-loop/src/assembly/**',
  'scripts/ci/test-tmpdir.mjs',
  'scripts/test/helpers/create-temp-dir.mjs',
];

const NODE_TESTS = [
  'packages/core/test/os-sandbox-e2e.test.js',
  'packages/core/test/file-tool-boundaries.test.js',
  'packages/core/test/approval-sandbox-matrix.test.js',
  'scripts/test/process-group-lifecycle.test.mjs',
];

function read(rel) {
  return readFileSync(join(root, rel), 'utf8');
}

test('narrow contract starts manually, nightly, and only on sandbox paths [AC:multi-os-narrow-contract#AC-1]', () => {
  const raw = read('.github/workflows/multi-os-contract.yml');
  const doc = parse(raw);
  assert.ok(doc.on.workflow_dispatch !== undefined);
  assert.equal(doc.on.schedule.length, 1);
  assert.match(String(doc.on.schedule[0].cron), /^\d+ \d+ \* \* \*$/);
  assert.deepEqual(doc.on.pull_request.paths.filter((path) => NARROW_PATHS.includes(path)), NARROW_PATHS);
  assert.equal(doc.on.push, undefined);
});

test('macos-15 and ubuntu-24.04-arm keep running when one side fails [AC:multi-os-narrow-contract#AC-2]', () => {
  const raw = read('.github/workflows/multi-os-contract.yml');
  const doc = parse(raw);
  const job = doc.jobs.contract;
  assert.equal(job.strategy['fail-fast'], false);
  assert.deepEqual(job.strategy.matrix.os, ['macos-15', 'ubuntu-24.04-arm']);
  assert.equal(job['runs-on'], '${{ matrix.os }}');
  const setup = job.steps.find((step) => step.uses === 'actions/setup-node@v4');
  assert.equal(setup.with['node-version-file'], '.nvmrc');
  assert.match(raw, /macos-15 is arm64/);
  assert.match(raw, /ubuntu-24\.04-arm is Linux arm64/);
});

test('both runners require sandbox enforcement and publish JUnit [AC:multi-os-narrow-contract#AC-3]', () => {
  const raw = readFileSync(workflowPath, 'utf8');
  const doc = parse(raw);
  const job = doc.jobs.contract;
  assert.equal(String(job.env.SANDBOX_E2E_REQUIRE_ENFORCEMENT), '1');
  assert.match(raw, /apt-get install -y bubblewrap/);
  assert.match(raw, /apparmor_restrict_unprivileged_userns/);
  assert.match(raw, /bwrap --version/);
  const run = job.steps.map((step) => step.run ?? '').join('\n');
  for (const file of NODE_TESTS) assert.match(run, new RegExp(file.replace(/[.*]/g, '\\$&')));
  assert.match(run, /src\/assembly\/create-assembled-loop\.test\.ts/);
  assert.match(run, /--test-reporter=junit/);
  assert.match(run, /--reporter=junit/);
  assert.match(run, /node\.xml/);
  assert.match(run, /mini\.xml/);
  const upload = job.steps.find((step) => step.uses === 'actions/upload-artifact@v4');
  assert.equal(upload.if, 'always()');
  assert.equal(upload.with.path, 'test-results/multi-os-contract/');
});

test('mutation, soak, and CI docs match the current gates [AC:multi-os-narrow-contract#AC-4]', () => {
  const mutation = read('doc/MUTATION_TESTING.md');
  assert.match(mutation, /11 片/);
  assert.match(mutation, /release-gate\.yml/);
  assert.match(mutation, /release-results\.mjs/);
  assert.match(mutation, /fail-fast: false/);
  assert.doesNotMatch(mutation, /也不是必需检查/);
  assert.doesNotMatch(mutation, /每周一 03:23/);
  assert.doesNotMatch(mutation, /切 3 片/);

  const soak = read('doc/COMPOSER_ATTACHMENT_SOAK.md');
  assert.match(soak, /8000/);
  assert.match(soak, /page/);
  assert.match(soak, /search/);
  assert.match(soak, /status/);
  assert.match(soak, /receive/);
  assert.match(soak, /session-leak-soak\.mjs/);
  assert.match(soak, /soak-fuzz-nightly\.yml/);
  assert.doesNotMatch(soak, /receive 上限改为 2000ms/);

  const testing = read('doc/TESTING.md');
  const ci = read('doc/CI.md');
  const guides = `${testing}\n${ci}`;
  for (const phrase of [
    'SANDBOX_E2E_REQUIRE_ENFORCEMENT',
    'os-sandbox-e2e.test.js',
    'approval-sandbox-matrix.test.js',
    'file-tool-boundaries.test.js',
    'wire-protocol-golden.test.js',
    'chunkGate',
    'context-snapshot-oracle.test.js',
    'deflake.yml',
    'soak-fuzz-nightly.yml',
    'eval-pr.yml',
    'multi-os-contract.yml',
    'check-raw-spawn.mjs',
  ]) {
    assert.match(guides, new RegExp(phrase.replace(/[.*]/g, '\\$&')), phrase);
  }
  assert.doesNotMatch(testing, /独立 workflow 只观察/);
});
