import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, gradeTask } from '../../../scripts/agent-eval/quality.mjs';
import { auditPairedRegret, auditSessionTrial } from '../../../scripts/agent-eval/failure-audit.mjs';
import { classifyRuntimeErrorKind, computeDirectionalRegret, isInfraOrHarnessFailure } from '../../../scripts/agent-eval/regret-diff.mjs';
import { sanitizeScriptEnv } from '../../../scripts/spawn-utils.mjs';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const timeoutTask = {
  id: 'product-turn-timeout',
  category: 'execution',
  turns: ['Say DONE'],
  expected: { exact: 'DONE' },
};

function summaryFor(taskId, candidate, baseline = [{ taskId, trial: 0, pass: true, failures: [] }]) {
  return computeDirectionalRegret({
    baselineTrials: baseline,
    candidateTrials: candidate ? [{ taskId, trial: 0, pass: false, ...candidate }] : [],
  }).summary;
}

test('product turn timeout stays a regression while harness and upstream failures stay infra', () => {
  assert.deepEqual(DEFAULT_POLICY, {
    minCases: 30, minTrials: 3, minBaselinePassRate: 0.8,
    nonInferiorityMargin: 0.05, maxCategoryDrop: 0.05,
    maxTokenRatio: 1.2, maxLatencyRatio: 1.5, requireUsage: true,
  });
  assert.equal(classifyRuntimeErrorKind('turn timeout', false), 'product_turn_timeout');
  assert.equal(classifyRuntimeErrorKind('max turn duration exceeded', false), 'product_turn_timeout');
  assert.equal(classifyRuntimeErrorKind('model step timeout', false), 'product_turn_timeout');
  assert.equal(classifyRuntimeErrorKind('turn timeout', true), 'upstream_infra');
  assert.equal(classifyRuntimeErrorKind('provider returned HTTP 503', false), 'upstream_infra');
  assert.equal(classifyRuntimeErrorKind('socket hang up', false), 'upstream_infra');
  assert.equal(classifyRuntimeErrorKind('rate limit exceeded', false), 'upstream_infra');
  assert.equal(classifyRuntimeErrorKind('authentication failed', false), 'upstream_infra');

  const raw = {
    output: '', status: 'error', state: {}, toolCalls: [],
    invariantsOk: false, invariantsChecked: false, infrastructureError: false,
    error: 'turn timeout',
  };
  const grade = gradeTask(timeoutTask, raw);
  assert.deepEqual(grade.failures, [
    'execution: turn timeout',
    'terminal status: error',
    'transcript invariants',
    'exact final answer',
  ]);
  const graded = { taskId: timeoutTask.id, trial: 0, ...raw, ...grade };
  const audited = auditPairedRegret(
    [{ taskId: timeoutTask.id, trial: 0, pass: true, failures: [], invariantsOk: true, status: 'idle', output: 'DONE' }],
    [graded],
    new Map([[timeoutTask.id, timeoutTask]]),
  );
  assert.equal(isInfraOrHarnessFailure(graded), false);
  assert.equal(audited.sessionAudits.candidate[0].classification, 'model_execution');
  assert.equal(audited.summary.regressions, 1);
  assert.equal(audited.summary.infraErrors, 0);
  assert.equal(audited.summary.unpaired, 0);

  const historical = summaryFor('model-transcript', {
    infrastructureError: false, reason: 'turn timeout', failures: ['transcript invariants'],
  });
  assert.equal(historical.regressions, 1);
  assert.equal(historical.infraErrors, 0);
  assert.equal(historical.unpaired, 0);
  assert.equal(auditSessionTrial({
    taskId: 'model-transcript', trial: 0, pass: false, infrastructureError: false,
    reason: 'turn timeout', failures: ['transcript invariants'],
  }).classification, 'model_execution');

  const step = summaryFor('step-timeout', {
    infrastructureError: false, invariantsOk: false, invariantsChecked: false,
    reason: 'model step timeout', failures: ['transcript invariants', 'exact final answer'],
  });
  assert.equal(step.regressions, 1);
  assert.equal(step.infraErrors, 0);
  const duration = summaryFor('max-duration', {
    infrastructureError: false, error: 'max turn duration exceeded', failures: ['exact final answer'],
  });
  assert.equal(duration.regressions, 1);
  assert.equal(duration.infraErrors, 0);
  assert.equal(duration.unpaired, 0);

  for (const [taskId, candidate] of [
    ['tools-hidden', { infrastructureError: false, failures: ['tools not offered'] }],
    ['upstream-503', { infrastructureError: false, error: 'provider returned HTTP 503' }],
    ['upstream-socket', { infrastructureError: false, error: 'socket hang up' }],
    ['upstream-rate', { infrastructureError: false, error: 'rate limit exceeded' }],
    ['upstream-auth', { infrastructureError: false, error: 'authentication failed' }],
    ['upstream-flag', { infrastructureError: true, error: 'upstream request timed out' }],
    ['corrupt-transcript', {
      infrastructureError: false, invariantsChecked: true, invariantsOk: false,
      error: 'transcript invariants failed: unmatched tool_call: abc',
      failures: ['transcript invariants'],
    }],
    ['checked-timeout', {
      infrastructureError: false, runtimeErrorKind: 'product_turn_timeout', error: 'turn timeout',
      invariantsChecked: true, invariantsOk: false, failures: ['transcript invariants'],
    }],
  ]) {
    const got = summaryFor(taskId, candidate);
    assert.equal(got.regressions, 0, taskId);
    assert.equal(got.infraErrors, 1, taskId);
    assert.equal(got.unpaired, 1, taskId);
    assert.equal(isInfraOrHarnessFailure({ taskId, pass: false, ...candidate }), true, taskId);
  }

  const hidden = summaryFor('tools-hidden', { failures: ['tools not offered'] });
  assert.equal(auditSessionTrial({
    taskId: 'tools-hidden', trial: 0, pass: false, failures: ['tools not offered'],
  }).classification, 'infra_error');
  assert.equal(hidden.regressions, 0);

  const unpaired = summaryFor('missing-side', null);
  assert.equal(unpaired.unpaired, 1);
  assert.equal(unpaired.infraErrors, 0);
  assert.equal(unpaired.regressions, 0);
});

test('quality-worker turn timeout at runSession is a product regression', { timeout: 60_000 }, t => {
  const dir = createTempDir(t, 'eval-turn-timeout-');
  const preload = join(dir, 'preload.mjs');
  const coreHref = pathToFileURL(join(root, 'packages/core/dist/exports/public.js')).href;
  writeFileSync(preload, `const core = await import(${JSON.stringify(coreHref)});\ncore.RawAgentRuntime.prototype.runSession = async function (id) {\n  core.assertTranscriptInvariants(this.getSessionMessages(id));\n  throw new Error('turn timeout');\n};\n`);
  const workspace = join(dir, 'ws');
  mkdirSync(workspace);
  const task = { ...timeoutTask, script: [{ text: 'DONE' }] };
  const input = join(dir, 'input.json');
  const out = join(dir, 'out.json');
  writeFileSync(input, JSON.stringify({
    task,
    variant: { repoRoot: root },
    model: {},
    limits: { maxModelCalls: 4, maxInputChars: 250000, timeoutMs: 20000, maxOutputTokens: 64 },
    workspace,
    simulation: true,
    trial: 0,
  }));
  const run = spawnSync(process.execPath, [
    '--import', pathToFileURL(preload).href,
    join(root, 'scripts/agent-eval/quality-worker.mjs'),
    input, out,
  ], {
    cwd: root,
    env: sanitizeScriptEnv({
      ...process.env,
      RAW_AGENT_AGENTS_SKILLS: '0',
      RAW_AGENT_E2E_ISOLATE: '1',
      RAW_AGENT_SELF_HEAL_AUTO_START: '0',
      RAW_AGENT_MODEL_PROVIDER: 'heuristic',
    }),
    encoding: 'utf8',
    timeout: 45_000,
  });
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  const worker = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(worker.error, 'turn timeout');
  assert.equal(worker.infrastructureError, false);
  assert.equal(worker.runtimeErrorKind, 'product_turn_timeout');
  assert.equal(worker.invariantsChecked, true);
  assert.equal(worker.invariantsOk, true);
  const grade = gradeTask(task, worker);
  assert.equal(grade.pass, false);
  assert.equal(grade.failures.includes('transcript invariants'), false);
  assert.equal(grade.failures.includes('execution: turn timeout'), true);
  const record = { caseId: task.id, trial: 0, ...worker, ...grade };
  const audited = auditPairedRegret(
    [{ caseId: task.id, trial: 0, pass: true, failures: [], invariantsOk: true, invariantsChecked: true, status: 'idle', output: 'DONE' }],
    [record],
    new Map([[task.id, task]]),
  );
  assert.equal(audited.sessionAudits.candidate[0].classification, 'model_execution');
  assert.equal(audited.summary.regressions, 1);
  assert.equal(audited.summary.infraErrors, 0);
  assert.equal(audited.summary.unpaired, 0);
});
