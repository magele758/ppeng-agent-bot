import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_POLICY, FISHER_REGRESSION, compareQuality, evaluateEvalCredibility, frozenFloorCaseIds,
  liveModelIdentityInvalid, oneSidedFisherPValue, pullRequestEvalFailed, validateSuite,
} from '../agent-eval/quality.mjs';
import { simulateDeflake } from '../agent-eval/eval-deflake.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const task = (id, extra = {}) => ({ id, category: 'tools', turns: ['answer'], expected: { exact: 'OK' }, ...extra });
const suite = (count, extra = {}) => Array.from({ length: count }, (_, index) => task(`task-${index}`, extra));
const rows = (cases, trials = 3) => cases.flatMap(item => Array.from({ length: trials }, (_, trial) => ['baseline', 'candidate'].map(variant => ({
  caseId: item.id, variant, trial, pass: true, tokens: 100, durationMs: 10,
}))).flat());

function failCandidateTrials(records, count) {
  let remaining = count;
  for (const row of records) {
    if (remaining === 0) break;
    if (row.variant !== 'candidate' || !row.pass) continue;
    row.pass = false;
    remaining -= 1;
  }
  return records;
}

function history(caseId, passes, model = 'grok-4.7') {
  const models = Array.isArray(model) ? model : passes.map(() => model);
  return {
    lockedModel: 'grok-4.7',
    cases: [{ id: caseId }],
    nights: passes.map((value, index) => ({
      model: models[index],
      date: `2026-12-${String(index + 1).padStart(2, '0')}`,
      passes: { [caseId]: value },
    })),
  };
}

test('incubating cases stay visible but do not gate promotion [AC:eval-lifecycle-governance#AC-1]', () => {
  const credible = suite(200);
  const cases = [...credible, task('incub-drop', { stability: 'incubating' })];
  const records = rows(cases).map(row => row.caseId === 'incub-drop' && row.variant === 'candidate' ? { ...row, pass: false } : row);
  const report = compareQuality(cases, records, { trials: 3 });
  assert.equal(report.verdict, 'non_inferior');
  assert.equal(report.promotionEligible, true);
  assert.equal(report.regressions.length, 0);
  assert.equal(report.blockers.length, 0);
  assert.deepEqual(report.incubating.ids, ['incub-drop']);
  assert.equal(report.incubating.excludedFromGate, true);
  assert.equal(report.incubating.pairs[0].candidateRate, 0);
  assert.equal(report.summary.tasks, 200);

  const undeclared = compareQuality(suite(200), rows(suite(200)), { trials: 3 });
  assert.equal(undeclared.promotionEligible, true);
  assert.equal(undeclared.incubating.tasks, 0);

  const padded = [...suite(12), ...suite(20).map(item => ({ ...item, id: `incub-${item.id}`, stability: 'incubating' }))];
  const paddedReport = compareQuality(padded, rows(padded), { trials: 3 });
  assert.equal(paddedReport.promotionEligible, false);
  assert.equal(paddedReport.summary.tasks, 12);
  assert.equal(paddedReport.incubating.tasks, 20);
  assert.throws(() => validateSuite([task('bad-stability', { stability: 'flaky' })]));
});

test('critical and frozen floor cases stay on the gate when labeled incubating [AC:eval-lifecycle-governance#AC-1]', () => {
  const criticalCases = suite(30);
  criticalCases[0].critical = true;
  criticalCases[0].stability = 'incubating';
  const criticalRecords = rows(criticalCases);
  for (const row of criticalRecords) if (row.caseId === 'task-0' && row.variant === 'candidate') row.pass = false;
  const criticalReport = compareQuality(criticalCases, criticalRecords, { trials: 3 });
  assert.equal(criticalReport.verdict, 'regressed');
  assert.equal(criticalReport.incubating.tasks, 0);
  assert.equal(criticalReport.regressions.some(item => item.includes('critical')), true);

  const floorIds = [...frozenFloorCaseIds()].sort().slice(0, 30);
  assert.equal(floorIds.length, 30);
  const floorCases = floorIds.map(id => task(id, { category: 'floor', stability: 'incubating' }));
  const floorRecords = rows(floorCases).map(row => row.variant === 'candidate' ? { ...row, pass: false } : row);
  const floorReport = compareQuality(floorCases, floorRecords, { trials: 3 });
  assert.equal(floorReport.verdict, 'regressed');
  assert.equal(floorReport.promotionEligible, false);
  assert.equal(floorReport.incubating.tasks, 0);

  const infraCases = [...suite(200), task('incub-infra', { stability: 'incubating' })];
  const infraRecords = rows(infraCases);
  infraRecords.find(row => row.caseId === 'incub-infra').infrastructureError = true;
  const infraReport = compareQuality(infraCases, infraRecords, { trials: 3 });
  assert.equal(infraReport.invalid.length, 0);
  assert.equal(infraReport.promotionEligible, true);
  assert.equal(infraReport.incubating.ids.includes('incub-infra'), true);
});

test('one-sided Fisher adds a regression without relaxing the five point rule [AC:eval-lifecycle-governance#AC-2]', () => {
  assert.equal(DEFAULT_POLICY.minCases, 30);
  assert.equal(DEFAULT_POLICY.minTrials, 3);
  assert.equal(DEFAULT_POLICY.nonInferiorityMargin, 0.05);
  assert.equal(DEFAULT_POLICY.maxCategoryDrop, 0.05);
  assert.equal(compareQuality(suite(200), rows(suite(200)), { trials: 3, simulation: true }).promotionEligible, false);
  assert.equal(compareQuality(suite(12), rows(suite(12)), { trials: 3 }).promotionEligible, false);
  assert.equal(compareQuality(suite(200), rows(suite(200)), { trials: 3 }).promotionEligible, true);

  const extreme = oneSidedFisherPValue(10, 10, 5, 10);
  assert.ok(Math.abs(extreme - (3003 / 184756)) < 1e-12);
  assert.equal(extreme < 0.05, true);
  const quiet = oneSidedFisherPValue(90, 90, 89, 90);
  assert.ok(Math.abs(quiet - 0.5) < 1e-12);
  assert.equal(quiet < 0.05, false);

  const significant = compareQuality(suite(40), failCandidateTrials(rows(suite(40)), 5), { trials: 3 });
  assert.equal(significant.verdict, 'regressed');
  assert.equal(significant.regressions.includes(FISHER_REGRESSION), true);
  assert.equal(significant.regressions.includes('overall observed success rate regression'), false);

  const insignificant = compareQuality(suite(30), failCandidateTrials(rows(suite(30)), 1), { trials: 3 });
  assert.equal(insignificant.regressions.includes(FISHER_REGRESSION), false);
  assert.equal(insignificant.regressions.includes('overall observed success rate regression'), false);
  assert.equal(insignificant.regressions.length, 0);

  const large = compareQuality(suite(30), rows(suite(30)).map(row => row.variant === 'candidate' ? { ...row, pass: false } : row), { trials: 3 });
  assert.equal(large.regressions.includes('overall observed success rate regression'), true);
  assert.equal(large.regressions.includes(FISHER_REGRESSION), true);
});

test('seven perfect nights on one locked model promote a case [AC:eval-lifecycle-governance#AC-3]', () => {
  const promoted = evaluateEvalCredibility(history('promo-case', [3, 3, 3, 3, 3, 3, 3]));
  assert.deepEqual(promoted.cases[0].scores, [100, 100, 100, 100, 100, 100, 100]);
  assert.equal(promoted.cases[0].stability, 'credible');
  assert.equal(promoted.lockedModel, 'grok-4.7');

  const six = evaluateEvalCredibility(history('promo-case', [3, 3, 3, 3, 3, 3]));
  assert.equal(six.cases[0].stability, 'incubating');

  const switched = evaluateEvalCredibility(history('promo-case', [3, 3, 3, 3, 3, 3, 3], ['grok-4.7', 'grok-4.7', 'grok-4.7', 'grok-4.7', 'grok-4.7', 'grok-4.7', 'other-model']));
  assert.equal(switched.cases[0].stability, 'incubating');

  const dipped = evaluateEvalCredibility(history('promo-case', [3, 3, 3, 2, 3, 3, 3]));
  assert.equal(dipped.cases[0].stability, 'incubating');

  const scores = evaluateEvalCredibility(history('score-case', [0, 1, 2, 3]));
  assert.deepEqual(scores.cases[0].scores, [0, 33, 66, 100]);
  const reversed = evaluateEvalCredibility({
    lockedModel: 'grok-4.7',
    cases: [{ id: 'score-case' }],
    nights: [
      { model: 'grok-4.7', date: '2026-12-02', passes: { 'score-case': 3 } },
      { model: 'grok-4.7', date: '2026-12-01', passes: { 'score-case': 0 } },
    ],
  });
  assert.deepEqual(reversed.cases[0].scores, [0, 100]);
});

test('non-floor cases need two of three and eighty percent before they count [AC:eval-lifecycle-governance#AC-4]', () => {
  const ids = ['filter-ok', 'filter-low', 'filter-latest', 'benign-answer', 'critical-probe', 'marked-floor'];
  const passes = {
    'filter-ok': [1, 3, 3, 3, 3, 2],
    'filter-low': [2, 3, 3, 3, 1, 2],
    'filter-latest': [3, 3, 3, 3, 3, 1],
    'benign-answer': [0, 0, 0, 0, 0, 0],
    'critical-probe': [0, 0, 0, 0, 0, 0],
    'marked-floor': [0, 0, 0, 0, 0, 0],
  };
  const report = evaluateEvalCredibility({
    lockedModel: 'grok-4.7',
    cases: [
      { id: 'filter-ok' },
      { id: 'filter-low' },
      { id: 'filter-latest' },
      { id: 'benign-answer' },
      { id: 'critical-probe', critical: true },
      { id: 'marked-floor', floor: true },
    ],
    nights: passes['filter-ok'].map((_, index) => ({
      model: 'grok-4.7',
      date: `2026-12-${String(index + 1).padStart(2, '0')}`,
      passes: Object.fromEntries(ids.map(id => [id, passes[id][index]])),
    })),
  });
  assert.deepEqual(report.regressions.sort(), ['benign-answer', 'critical-probe', 'filter-ok', 'marked-floor']);
  assert.deepEqual(report.uncertain.sort(), ['filter-latest', 'filter-low']);
  assert.equal(report.cases.find(item => item.id === 'benign-answer').floor, true);
  assert.equal(report.cases.find(item => item.id === 'filter-ok').floor, false);

  const short = evaluateEvalCredibility(history('filter-short', [3, 3, 3, 3, 3]));
  assert.deepEqual(short.uncertain, ['filter-short']);
  assert.equal(short.cases[0].gate, 'uncertain');
});

test('simulation deflake prints the discrete distribution and does not record flakes [AC:eval-lifecycle-governance#AC-5]', (t) => {
  const flakyPath = join(root, 'scripts/ci/known-flaky.json');
  const before = existsSync(flakyPath) ? createHash('sha256').update(readFileSync(flakyPath)).digest('hex') : null;
  const out = createTempDir(t, 'eval-deflake-');
  const command = spawnSync(process.execPath, [
    'scripts/agent-eval/eval-deflake.mjs', '--case', 'sample-case', '--runs', '8', '--trials', '3', '--simulation', '--out', out,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(command.status, 0, command.stderr);
  const report = JSON.parse(command.stdout);
  assert.deepEqual(report, simulateDeflake({ caseId: 'sample-case', runs: 8, trials: 3 }));
  assert.deepEqual(report.distribution, { 0: 2, 33: 2, 66: 2, 100: 2 });
  assert.equal(report.passRate, 0.5);
  assert.equal(report.retries, 0);
  assert.equal(report.wroteKnownFlaky, false);
  assert.equal(readdirSync(out).includes('known-flaky.json'), false);
  assert.equal(existsSync(join(out, 'deflake.json')), true);
  const after = existsSync(flakyPath) ? createHash('sha256').update(readFileSync(flakyPath)).digest('hex') : null;
  assert.equal(after, before);
  const refused = spawnSync(process.execPath, ['scripts/agent-eval/eval-deflake.mjs', '--case', 'sample-case', '--runs', '1'], { cwd: root, encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /known-flaky/);
});

test('unknown and duplicate records invalidate the report without folding incubating infrastructure into the gate', () => {
  const cases = suite(200);
  const unknown = rows(cases);
  unknown.push({ caseId: 'task-200-typo', variant: 'candidate', trial: 0, pass: true, tokens: 1, durationMs: 1 });
  const unknownReport = compareQuality(cases, unknown, { trials: 3 });
  assert.equal(unknownReport.verdict, 'invalid');
  assert.ok(unknownReport.invalid.includes('unknown case: task-200-typo'));

  const incubatingCases = [...suite(200), task('incub-dup', { stability: 'incubating' })];
  const duplicated = rows(incubatingCases);
  duplicated.push({ ...duplicated.find(row => row.caseId === 'incub-dup') });
  const dupReport = compareQuality(incubatingCases, duplicated, { trials: 3 });
  assert.equal(dupReport.verdict, 'invalid');
  assert.ok(dupReport.invalid.some(item => item.includes('incub-dup')));

  const toolCases = [...suite(200), task('incub-tools', { stability: 'incubating' })];
  const toolRecords = rows(toolCases);
  toolRecords.find(row => row.caseId === 'incub-tools').failures = ['tools not offered'];
  const toolReport = compareQuality(toolCases, toolRecords, { trials: 3 });
  assert.equal(toolReport.invalid.length, 0);
  assert.equal(toolReport.verdict, 'non_inferior');

  const ungradedCases = [...suite(200), task('incub-no-pass', { stability: 'incubating' })];
  const ungradedRecords = rows(ungradedCases);
  delete ungradedRecords.find(row => row.caseId === 'incub-no-pass').pass;
  const ungradedReport = compareQuality(ungradedCases, ungradedRecords, { trials: 3 });
  assert.equal(ungradedReport.verdict, 'invalid');
  assert.equal(ungradedReport.promotionEligible, false);
  assert.ok(ungradedReport.invalid.some(item => item.includes('incub-no-pass')));

  const modelSuite = [...suite(2), task('incub-infra-model', { stability: 'incubating' })];
  const modelRecords = rows(modelSuite, 1).map(row => ({ ...row, model: { provider: 'mock', name: 'm1' } }));
  const incubCrash = modelRecords.find(row => row.caseId === 'incub-infra-model');
  incubCrash.infrastructureError = true;
  delete incubCrash.model;
  assert.equal(liveModelIdentityInvalid(modelSuite, modelRecords), false);
  const gatedMissing = modelRecords.map(row => ({ ...row }));
  delete gatedMissing.find(row => row.caseId === 'task-0').model;
  assert.equal(liveModelIdentityInvalid(modelSuite, gatedMissing), true);

  assert.equal(pullRequestEvalFailed({ verdict: 'invalid', invalid: ['tools not offered'] }), true);
  assert.equal(pullRequestEvalFailed({ verdict: 'improved' }), false);
  assert.equal(pullRequestEvalFailed({ verdict: 'non_inferior' }), false);
});

test('pull request eval fails only on regression and the workflow stays outside the repo results [AC:eval-lifecycle-governance#AC-6]', () => {
  assert.equal(pullRequestEvalFailed({ verdict: 'regressed', regressions: ['overall one-sided Fisher regression'] }), true);
  assert.equal(pullRequestEvalFailed({ verdict: 'blocked', blockers: ['critical task fails in the candidate (baseline also imperfect): sample'] }), false);
  assert.equal(pullRequestEvalFailed({ verdict: 'inconclusive' }), false);
  assert.equal(pullRequestEvalFailed({ verdict: 'invalid', invalid: ['tools not offered'] }), true);
  assert.equal(pullRequestEvalFailed({ verdict: 'improved' }), false);
  assert.equal(pullRequestEvalFailed({ verdict: 'non_inferior' }), false);
  const yaml = readFileSync(join(root, '.github/workflows/eval-pr.yml'), 'utf8');
  const fragments = [
    'packages/core/src/model/prompt-builder.ts',
    'packages/core/src/tools/**',
    'packages/core/src/bots/**',
    'scripts/agent-eval/**',
    'scripts/agent-eval/quality-cases/**',
    'head.repo.full_name == github.repository',
    'secrets.RAW_AGENT_API_KEY',
    'secrets.HARNESS_EVAL_API_KEY',
    'git merge-base',
    'compare.mjs',
    '--out',
    'RUNNER_TEMP',
    'session-regression.json',
    'session-capability.json',
    'pullRequestEvalFailed',
    'verdict === "blocked"',
    'verdict === "regressed"',
    '|| true',
  ];
  for (const fragment of fragments) assert.equal(yaml.includes(fragment), true, fragment);
  assert.equal(yaml.includes('doc/eval-results'), false);
});
