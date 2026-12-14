import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import {
  REVIEW_GATES,
  collectReviewReports,
  emitReviewedVerificationInputs,
  emitReviewDriftReport,
  formatAnnotation,
  formatAnnotations,
  formatMarkdownTable,
  formatRemediation,
  formatReviewDriftSummary,
  hasDrift,
  statusLine,
} from '../ci/review-drift-report.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REVIEWED_INPUTS = join(ROOT, 'scripts/ci/reviewed-verification-inputs.mjs');
const DRIFT_REPORT = join(ROOT, 'scripts/ci/review-drift-report.mjs');
const STATUS_LINE = /^(pairing|lifecycle|restart|concurrency): (reviewed|needs-review)/m;

const FAKE_DRIFT = {
  pairing: { status: 'needs-review', changed: ['packages/core/src/runtime/tool-loop.ts'] },
  lifecycle: { status: 'reviewed', changed: [] },
  restart: { status: 'needs-review', changed: ['packages/core/src/runtime.ts', 'scripts/formal/restart-model.mjs'] },
  concurrency: { status: 'reviewed', changed: [] },
};

function spawnScript(script, extraEnv = {}) {
  return spawnSync(process.execPath, [script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

function assertStatusLines(stdout) {
  for (const gate of REVIEW_GATES) {
    assert.match(stdout, new RegExp(`^${gate}: (reviewed|needs-review)`, 'm'));
  }
  assert.match(stdout, STATUS_LINE);
}

function expectedExit(stdout) {
  return REVIEW_GATES.every((gate) => new RegExp(`^${gate}: reviewed(?:$|:)`, 'm').test(stdout)) ? 0 : 1;
}

test('status lines and annotations keep the Formal review-drift contract', () => {
  assert.equal(statusLine('pairing', { status: 'reviewed', changed: [] }), 'pairing: reviewed');
  assert.equal(
    statusLine('restart', { status: 'needs-review', changed: ['a.ts', 'b.ts'] }),
    'restart: needs-review: a.ts, b.ts',
  );
  assert.equal(
    formatAnnotation('packages/core/src/runtime.ts', 'restart'),
    '::error file=packages/core/src/runtime.ts,title=Formal review drift (restart)::packages/core/src/runtime.ts needs review for restart',
  );
  assert.deepEqual(formatAnnotations(FAKE_DRIFT), [
    '::error file=packages/core/src/runtime/tool-loop.ts,title=Formal review drift (pairing)::packages/core/src/runtime/tool-loop.ts needs review for pairing',
    '::error file=packages/core/src/runtime.ts,title=Formal review drift (restart)::packages/core/src/runtime.ts needs review for restart',
    '::error file=scripts/formal/restart-model.mjs,title=Formal review drift (restart)::scripts/formal/restart-model.mjs needs review for restart',
  ]);
  assert.equal(hasDrift(FAKE_DRIFT), true);
  assert.equal(hasDrift(collectReviewReports()), false);
  const table = formatMarkdownTable(FAKE_DRIFT);
  assert.match(table, /^\| Gate \| Files \| Status \|$/m);
  assert.match(table, /^\| pairing \| packages\/core\/src\/runtime\/tool-loop\.ts \| needs-review \|$/m);
  assert.match(table, /^\| lifecycle \| — \| reviewed \|$/m);
  const remediation = formatRemediation();
  assert.match(remediation, /Fingerprints drifted/);
  assert.match(remediation, /skills\/verify-\*\/SKILL\.md/);
  assert.match(remediation, /specs\/formal\/\*-review\.json/);
  assert.match(remediation, /Do not bulk-refresh hashes/);
});

test('emit helpers write GitHub annotations and a step summary for fake drift', (t) => {
  const dir = createTempDir(t, 'review-drift-emit-');
  const summary = join(dir, 'step-summary.md');
  writeFileSync(summary, '');
  const reviewedLines = [];
  const reviewedCode = emitReviewedVerificationInputs(FAKE_DRIFT, {
    env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary },
    write: (line) => reviewedLines.push(line),
  });
  assert.equal(reviewedCode, 1);
  assert.deepEqual(reviewedLines.slice(0, 4), [
    'pairing: needs-review: packages/core/src/runtime/tool-loop.ts',
    'lifecycle: reviewed',
    'restart: needs-review: packages/core/src/runtime.ts, scripts/formal/restart-model.mjs',
    'concurrency: reviewed',
  ]);
  assert.deepEqual(reviewedLines.slice(4), formatAnnotations(FAKE_DRIFT));
  const reviewedSummary = readFileSync(summary, 'utf8');
  assert.match(reviewedSummary, /Fingerprints drifted/);
  assert.match(reviewedSummary, /skills\/verify-\*\/SKILL\.md/);
  assert.match(reviewedSummary, /specs\/formal\/\*-review\.json/);
  assert.match(reviewedSummary, /Do not bulk-refresh hashes/);

  writeFileSync(summary, '');
  const reportLines = [];
  const reportCode = emitReviewDriftReport(FAKE_DRIFT, {
    env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary },
    write: (line) => reportLines.push(line),
  });
  assert.equal(reportCode, 1);
  assert.deepEqual(reportLines.slice(4), formatAnnotations(FAKE_DRIFT));
  const reportSummary = readFileSync(summary, 'utf8');
  assert.equal(reportSummary, formatReviewDriftSummary(FAKE_DRIFT));
  assert.match(reportSummary, /::error file=packages\/core\/src\/runtime\/tool-loop\.ts/);
  assert.match(reportSummary, /\| pairing \| packages\/core\/src\/runtime\/tool-loop\.ts \| needs-review \|/);
});

test('reviewed-verification-inputs stdout keeps the four gate status lines', () => {
  const result = spawnScript(REVIEWED_INPUTS, { GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: '' });
  assert.equal(result.error, undefined, result.stderr);
  assertStatusLines(result.stdout);
  assert.equal(result.status, expectedExit(result.stdout));
});

test('review-drift-report stdout keeps the four gate status lines', () => {
  const result = spawnScript(DRIFT_REPORT, { GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: '' });
  assert.equal(result.error, undefined, result.stderr);
  assertStatusLines(result.stdout);
  assert.equal(result.status, expectedExit(result.stdout));
});

test('GITHUB_ACTIONS summary capture uses a temp file from createTempDir', (t) => {
  const dir = createTempDir(t, 'review-drift-summary-');
  const summary = join(dir, 'github-step-summary.md');
  writeFileSync(summary, '');
  const env = { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary };

  const reviewed = spawnScript(REVIEWED_INPUTS, env);
  assertStatusLines(reviewed.stdout);
  assert.equal(reviewed.status, expectedExit(reviewed.stdout));
  if (reviewed.status === 1) {
    assert.match(reviewed.stdout, /::error file=.+,title=Formal review drift \((pairing|lifecycle|restart|concurrency)\)::/);
    assert.match(readFileSync(summary, 'utf8'), /Fingerprints drifted/);
  }

  writeFileSync(summary, '');
  const report = spawnScript(DRIFT_REPORT, env);
  assertStatusLines(report.stdout);
  assert.equal(report.status, expectedExit(report.stdout));
  const reportSummary = readFileSync(summary, 'utf8');
  assert.match(reportSummary, /\| Gate \| Files \| Status \|/);
  for (const gate of REVIEW_GATES) assert.match(reportSummary, new RegExp(`\\| ${gate} \\|`));
  if (report.status === 1) {
    assert.match(report.stdout, /::error file=.+,title=Formal review drift \((pairing|lifecycle|restart|concurrency)\)::/);
    assert.match(reportSummary, /Fingerprints drifted/);
  }
});

test('formal-only.yml runs a cheap review-drift job before the formal shards', () => {
  const workflow = parse(readFileSync(join(ROOT, '.github/workflows/formal-only.yml'), 'utf8'));
  const drift = workflow.jobs['review-drift'];
  assert.ok(drift, 'review-drift job exists');
  const runs = (drift.steps ?? []).map((step) => String(step.run ?? ''));
  assert.equal(runs.some((run) => run.includes('pnpm install')), false);
  assert.equal((drift.steps ?? []).some((step) => String(step.uses ?? '').includes('pnpm/action-setup')), false);
  assert.equal(runs.some((run) => run.includes('reviewed-verification-inputs.mjs')), false);
  assert.equal(runs.includes('node scripts/ci/review-drift-report.mjs'), true);
  const setup = (drift.steps ?? []).find((step) => String(step.uses ?? '').startsWith('actions/setup-node@'));
  assert.equal(setup.with['node-version-file'], '.nvmrc');
  assert.equal(workflow.jobs.formal.needs, 'review-drift');
  assert.equal(workflow.jobs.formal.name, 'Formal + real process verification (${{ matrix.shard }}/4)');
  assert.equal(workflow.jobs.formal.strategy['fail-fast'], false);
  assert.deepEqual(workflow.jobs.formal.strategy.matrix.shard, [1, 2, 3, 4]);
  const preflight = workflow.jobs.formal.steps.find((step) => step.name === 'Review fingerprint preflight');
  assert.equal(preflight.run, 'node scripts/ci/reviewed-verification-inputs.mjs');
  assert.equal(workflow.jobs.verify.needs, 'formal');
});
