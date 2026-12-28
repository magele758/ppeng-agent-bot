import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, gradeTask } from '../../../scripts/agent-eval/quality.mjs';
import { auditPairedRegret, auditSessionTrial } from '../../../scripts/agent-eval/failure-audit.mjs';
import {
  classifyRuntimeErrorKind,
  classifyTaskActivation,
  computeDirectionalRegret,
  isInfraOrHarnessFailure,
  isUpstreamInfraError,
  isUpstreamInfraErrorText,
  isUpstreamInfraStatus,
} from '../../../scripts/agent-eval/regret-diff.mjs';
import { sanitizeScriptEnv } from '../../../scripts/spawn-utils.mjs';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const timeoutTask = {
  id: 'product-turn-timeout',
  category: 'execution',
  turns: ['Say DONE'],
  expected: { exact: 'DONE' },
};
// Verbatim trial error from the e1c40fae evaluation that was graded as a product failure.
const BALANCE_EXHAUSTED_BODY = '{"error":{"code":null,"message":"Grok: Grok Build usage balance exhausted (HTTP 402)","param":null,"type":"api_error"}}';
const BALANCE_EXHAUSTED_ERROR = `OpenAI stream failed 402: ${BALANCE_EXHAUSTED_BODY}`;

function summaryFor(taskId, candidate, baseline = [{ taskId, trial: 0, pass: true, failures: [] }]) {
  return computeDirectionalRegret({
    baselineTrials: baseline,
    candidateTrials: candidate ? [{ taskId, trial: 0, pass: false, ...candidate }] : [],
  }).summary;
}

function activationTrial(taskId, pass, { systemHash = 'v1', promptSectionHashes = { policy: 'a', tools: 'b' }, ...overrides } = {}) {
  return {
    taskId, trial: 0, pass,
    promptShapes: [{ systemHash, promptSectionHashes }],
    traceSummary: { countsByKind: { read: 1, write: 1 } },
    toolCalls: [{ name: 'read' }, { name: 'write' }],
    ...overrides,
  };
}

test('prompt or trace changes suggest activation; tool sequence changes alone are collateral [AC:rsibench-eval-maa#AC-1]', () => {
  const baseline = [activationTrial('task', true)];
  const classify = overrides => classifyTaskActivation(baseline, [activationTrial('task', false, overrides)]).classification;
  assert.equal(classify({}), 'unactivated_noise');
  assert.equal(classify({ systemHash: 'v2' }), 'causal_candidate');
  assert.equal(classify({ promptSectionHashes: { policy: 'c', tools: 'b' } }), 'causal_candidate');
  assert.equal(classify({ traceSummary: { countsByKind: { read: 2, write: 1 } } }), 'causal_candidate');
  const changed = classifyTaskActivation(baseline, [activationTrial('task', false, {
    traceSummary: { countsByKind: { write: 3 } }, toolCalls: [{ name: 'write' }, { name: 'write' }],
  })]);
  assert.deepEqual(changed.traceDelta, { read: -1, write: 2 });
  assert.deepEqual(changed.toolDelta, { read: -1, write: 1 });
  assert.equal(changed.classification, 'causal_candidate');
  for (const names of [['read', 'edit'], ['write', 'read'], ['read', 'write', 'write']]) {
    assert.equal(classify({ toolCalls: names.map(name => ({ name })) }), 'collateral_side_effect', names.join(' → '));
  }
});

test('only nonempty score changes without exposure changes count as a control [AC:rsibench-eval-maa#AC-1]', () => {
  const baselineTrials = [activationTrial('flip', true)];
  const reordered = activationTrial('flip', false, {
    promptSectionHashes: { tools: 'b', policy: 'a' },
    traceSummary: { countsByKind: { write: 1, read: 1 } },
  });
  const infra = activationTrial('flip', false, { trial: 1, error: BALANCE_EXHAUSTED_ERROR, promptShapes: [] });
  const audit = computeDirectionalRegret({ baselineTrials, candidateTrials: [infra, reordered] }).activationAudit;
  assert.equal(audit.tasks[0].classification, 'unactivated_noise');
  assert.equal(audit.unactivatedRate, 1);
  assert.equal(audit.effectiveControl, true);
  const unchanged = computeDirectionalRegret({ baselineTrials, candidateTrials: [{ ...reordered, pass: true }, infra] });
  assert.deepEqual(unchanged.activationAudit.tasks, []);
  assert.equal(unchanged.activationAudit.effectiveControl, false);
});

test('activation tracks gradable rate changes independently of regret buckets [AC:rsibench-eval-maa#AC-1]', () => {
  const baselineTrials = [
    activationTrial('gain', false), activationTrial('gain', false, { trial: 1 }),
    activationTrial('drop', true, { criteria: [{ criterionId: 'answer', passed: true }] }),
    activationTrial('stable', true), activationTrial('infra', true),
  ];
  const candidateTrials = [
    activationTrial('gain', false), activationTrial('gain', true, { trial: 1 }),
    activationTrial('drop', false, { systemHash: 'v2', criteria: [{ criterionId: 'answer', passed: false }] }),
    activationTrial('stable', true, { toolCalls: [] }), activationTrial('infra', false, { error: BALANCE_EXHAUSTED_ERROR }),
  ];
  const { activationAudit, summary, tasks, criteria } = computeDirectionalRegret({ baselineTrials, candidateTrials });
  assert.deepEqual(activationAudit.tasks.map(({ taskId, direction, classification }) => [taskId, direction, classification]), [
    ['drop', 'regression', 'causal_candidate'],
    ['gain', 'improvement', 'unactivated_noise'],
  ]);
  assert.equal(activationAudit.unactivatedRate, 0.5);
  assert.equal(activationAudit.effectiveControl, false);
  assert.deepEqual(computeDirectionalRegret({
    baselineTrials: baselineTrials.slice().reverse(), candidateTrials: candidateTrials.slice().reverse(),
  }).activationAudit, activationAudit);
  assert.equal(summary.infraErrors, 1);
  assert.equal(summary.unpaired, 1);
  assert.equal(tasks.regressions[0].taskId, 'drop');
  assert.equal(tasks.gaps[0].rateAfter, 0.5);
  assert.equal(criteria.regressions[0].criterionId, 'answer');
});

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

/** Run one real quality-worker trial with `preloadSource` evaluated first (`core` is in scope). */
function runWorker(t, preloadSource, overrides = {}) {
  const dir = createTempDir(t, 'eval-worker-');
  const preload = join(dir, 'preload.mjs');
  const coreHref = pathToFileURL(join(root, 'packages/core/dist/exports/public.js')).href;
  writeFileSync(preload, `const core = await import(${JSON.stringify(coreHref)});\n${preloadSource}\n`);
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
    ...overrides,
  }));
  const run = spawnSync(process.execPath, [
    '--import', pathToFileURL(preload).href,
    join(root, 'scripts/agent-eval/quality-worker.mjs'),
    input, out,
  ], {
    cwd: root,
    env: {
      ...sanitizeScriptEnv({
        ...process.env,
        RAW_AGENT_AGENTS_SKILLS: '0',
        RAW_AGENT_E2E_ISOLATE: '1',
        RAW_AGENT_SELF_HEAL_AUTO_START: '0',
        RAW_AGENT_MODEL_PROVIDER: 'heuristic',
        RAW_AGENT_MODEL_MAX_RETRIES: '0',
      }),
      EVAL_TEST_API_KEY: 'offline-test-key',
    },
    encoding: 'utf8',
    timeout: 45_000,
  });
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  return { task, worker: JSON.parse(readFileSync(out, 'utf8')) };
}

function throwAtRunSession(message) {
  return `core.RawAgentRuntime.prototype.runSession = async function (id) {
  core.assertTranscriptInvariants(this.getSessionMessages(id));
  throw new Error(${JSON.stringify(message)});
};`;
}

function auditWorker(task, worker) {
  const grade = gradeTask(task, worker);
  const audited = auditPairedRegret(
    [{ caseId: task.id, trial: 0, pass: true, failures: [], invariantsOk: true, invariantsChecked: true, status: 'idle', output: 'DONE' }],
    [{ caseId: task.id, trial: 0, ...worker, ...grade }],
    new Map([[task.id, task]]),
  );
  return { grade, audited };
}

test('quality-worker turn timeout at runSession is a product regression', { timeout: 60_000 }, t => {
  const { task, worker } = runWorker(t, throwAtRunSession('turn timeout'));
  assert.equal(worker.error, 'turn timeout');
  assert.equal(worker.infrastructureError, false);
  assert.equal(worker.runtimeErrorKind, 'product_turn_timeout');
  assert.equal(worker.invariantsChecked, true);
  assert.equal(worker.invariantsOk, true);
  const { grade, audited } = auditWorker(task, worker);
  assert.equal(grade.pass, false);
  assert.equal(grade.failures.includes('transcript invariants'), false);
  assert.equal(grade.failures.includes('execution: turn timeout'), true);
  assert.equal(audited.sessionAudits.candidate[0].classification, 'model_execution');
  assert.equal(audited.summary.regressions, 1);
  assert.equal(audited.summary.infraErrors, 0);
  assert.equal(audited.summary.unpaired, 0);
});

test('HTTP 402, quota exhaustion and auth rejections are upstream infra, never product regressions', () => {
  for (const status of [401, 402, 403, 429, 500, 503]) assert.equal(isUpstreamInfraStatus(status), true, String(status));
  for (const status of [200, 400, 404, undefined]) assert.equal(isUpstreamInfraStatus(status), false, String(status));

  for (const error of [
    BALANCE_EXHAUSTED_ERROR,
    'provider returned HTTP 402',
    'status: 402',
    'OpenAI stream failed 401: {}',
    'Anthropic stream failed 402: {}',
    'Gemini stream failed 403: {}',
    'OpenAI stream failed 429: {}',
    'OpenAI stream failed 503: {}',
    'Gemini request failed 402: {}',
    'Remote adapter request failed with 402: {}',
    'Grok Build usage balance exhausted',
    'insufficient_quota',
    'quota_exhausted',
    'quota exhausted',
    'billing_hard_limit_reached',
    'Payment Required',
    'Your credit balance is too low to access the API',
    'OpenAI stream error: quota exceeded',
    'You exceeded your current quota, please check your plan and billing details',
    'OpenAI stream error (permission_denied): request denied',
    'OpenAI Responses stream error (403): request denied',
    'Anthropic stream error (authentication_error): bad key',
    'Anthropic stream error (billing_error): add funds',
    'Anthropic stream error (rate_limit_error): slow down',
    'Anthropic stream error (overloaded_error): Overloaded',
    'OpenAI stream error (server_error): try again',
  ]) {
    assert.equal(isUpstreamInfraErrorText(error), true, error);
    assert.equal(classifyRuntimeErrorKind(error, false), 'upstream_infra', error);
    // Older batches persisted infrastructureError=false next to these texts.
    const candidate = { infrastructureError: false, error, failures: [`execution: ${error}`, 'exact final answer'] };
    assert.equal(isInfraOrHarnessFailure({ taskId: 'upstream', pass: false, ...candidate }), true, error);
    const summary = summaryFor('upstream', candidate);
    assert.equal(summary.infraErrors, 1, error);
    assert.equal(summary.regressions, 0, error);
  }
});

test('product timeouts, HTTP 400/404 and ordinary assertions stay out of upstream infra', () => {
  for (const [error, kind] of [
    ['turn timeout', 'product_turn_timeout'],
    ['max turn duration exceeded', 'product_turn_timeout'],
    ['model step timeout', 'product_turn_timeout'],
    ['HTTP 400 Bad Request', 'runtime_error'],
    ['HTTP 404 Not Found', 'runtime_error'],
    ['OpenAI stream failed 400: {"error":{"message":"invalid tool schema"}}', 'runtime_error'],
    ['OpenAI stream failed 404: {"error":{"message":"model not found"}}', 'runtime_error'],
    ['OpenAI stream error (invalid_request_error): bad tool schema', 'runtime_error'],
    ['OpenAI stream error (context_length_exceeded): too long', 'runtime_error'],
    ['permission_denied: write is outside the workspace', 'runtime_error'],
    ['model call budget exhausted', 'runtime_error'],
    ['expected 402 rows, got 401', 'runtime_error'],
    ['saved quota 4 instead of 0', 'runtime_error'],
  ]) {
    assert.equal(isUpstreamInfraErrorText(error), false, error);
    assert.equal(classifyRuntimeErrorKind(error, false), kind, error);
    const candidate = { infrastructureError: false, error, failures: ['exact final answer'] };
    assert.equal(isInfraOrHarnessFailure({ taskId: 'product', pass: false, ...candidate }), false, error);
    const summary = summaryFor('product', candidate);
    assert.equal(summary.infraErrors, 0, error);
    assert.equal(summary.regressions, 1, error);
  }
  for (const value of [undefined, null, 402, {}]) assert.equal(isUpstreamInfraErrorText(value), false);
});

test('structured provider status and cause identify upstream infra when the message does not', () => {
  const denied = (fields, options) => Object.assign(new Error('request denied', options), fields);
  for (const [name, error] of [
    ['status', denied({ status: 403 })],
    ['statusCode string', denied({ statusCode: '402' })],
    ['code', denied({ code: 'insufficient_quota' })],
    ['type', denied({ type: 'permission_denied' })],
    ['response', denied({ response: { status: 503 } })],
    ['cause status', denied({}, { cause: { message: 'request denied', status: 403 } })],
    ['Gemini cause', denied({}, { cause: { code: 429, status: 'RESOURCE_EXHAUSTED' } })],
    ['nested cause', denied({}, { cause: denied({}, { cause: { error: { code: 401 } } }) })],
    ['cause text', denied({}, { cause: new Error('quota exceeded') })],
    ['string', 'OpenAI stream error: quota exceeded'],
  ]) assert.equal(isUpstreamInfraError(error), true, name);

  const cyclic = denied({ status: 400 });
  cyclic.cause = cyclic;
  for (const [name, error] of [
    ['cyclic 400', cyclic],
    ['invalid request', denied({ code: 'invalid_request_error' }, { cause: { type: 'invalid_request_error', status: 400 } })],
    ['not found', denied({ status: 404 })],
    ['provider business code', denied({}, { cause: { code: 1113 } })],
    ['turn timeout', new Error('turn timeout', { cause: new DOMException('aborted', 'TimeoutError') })],
    ['undefined', undefined],
  ]) assert.equal(isUpstreamInfraError(error), false, name);
});

test('grader assertion labels are not upstream evidence', () => {
  for (const label of [
    'missing successful tool: quota_exhausted',
    'forbidden tool: insufficient_quota',
    'missing recorded observation: rate_limit',
    'missing successful tool: set_timeout',
  ]) {
    for (const flags of [{}, { infrastructureError: false }]) {
      const summary = summaryFor('asserted', { ...flags, failures: [label] });
      assert.equal(summary.infraErrors, 0, label);
      assert.equal(summary.regressions, 1, label);
    }
  }
  // `execution:` repeats trial.error, so a record that kept only labels stays classifiable.
  const summary = summaryFor('labels-only', { failures: [`execution: ${BALANCE_EXHAUSTED_ERROR}`] });
  assert.equal(summary.infraErrors, 1);
  assert.equal(summary.regressions, 0);
});

function assertUpstreamWorker({ task, worker }) {
  assert.equal(worker.infrastructureError, true);
  assert.equal(worker.runtimeErrorKind, 'upstream_infra');
  const { grade, audited } = auditWorker(task, worker);
  assert.equal(grade.pass, false);
  assert.equal(audited.summary.regressions, 0);
  assert.equal(audited.summary.infraErrors, 1);
}

test('quality-worker flags a thrown HTTP 402 balance error as upstream infra', { timeout: 60_000 }, t => {
  const result = runWorker(t, throwAtRunSession(BALANCE_EXHAUSTED_ERROR));
  assert.equal(result.worker.error, BALANCE_EXHAUSTED_ERROR);
  assertUpstreamWorker(result);
});

const liveModel = {
  simulation: false,
  model: { provider: 'openai-compatible', name: 'offline', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: 'EVAL_TEST_API_KEY' },
};
const sse = (...events) => events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');

/** Replace the network under the real adapter: streamed turns get `stream`, completion judges get `judge`. */
function fakeFetch({ stream, judge = stream }) {
  return `globalThis.fetch = async (url, options) => {
  const reply = JSON.parse(options.body).stream ? ${JSON.stringify(stream)} : ${JSON.stringify(judge)};
  return new Response(reply.body, { status: reply.status, headers: { 'content-type': reply.status === 200 ? 'text/event-stream' : 'application/json' } });
};`;
}

test('quality-worker flags an HTTP 402 model response as upstream infra', { timeout: 60_000 }, t => {
  const result = runWorker(t, fakeFetch({ stream: { status: 402, body: BALANCE_EXHAUSTED_BODY } }), liveModel);
  assert.equal(result.worker.modelErrors[0], BALANCE_EXHAUSTED_ERROR);
  assertUpstreamWorker(result);
});

for (const [name, error, message] of [
  ['quota text', { message: 'quota exceeded' }, 'OpenAI stream error: quota exceeded'],
  ['permission_denied code', { code: 'permission_denied', message: 'request denied', status: 403 }, 'OpenAI stream error (permission_denied): request denied'],
  ['status-only cause', { message: 'request denied', status: 403 }, 'OpenAI stream error: request denied'],
]) {
  test(`quality-worker flags a mid-stream provider error as upstream infra: ${name}`, { timeout: 60_000 }, t => {
    const result = runWorker(t, fakeFetch({ stream: { status: 200, body: sse({ error }) } }), liveModel);
    assert.equal(result.worker.modelErrors[0], message);
    assertUpstreamWorker(result);
  });
}

for (const status of [402, 403]) {
  test(`quality-worker labels an HTTP ${status} swallowed by the fail-open completion judge`, { timeout: 60_000 }, t => {
    const result = runWorker(t, `${fakeFetch({
      stream: { status: 200, body: sse({ choices: [{ delta: { content: 'DONE' }, finish_reason: 'stop' }] }, '[DONE]') },
      judge: { status, body: '{"error":{"message":"request denied"}}' },
    })}
const runSession = core.RawAgentRuntime.prototype.runSession;
core.RawAgentRuntime.prototype.runSession = function (id, ...rest) {
  this.mergeSessionMetadata(id, { goalCondition: 'The answer is DONE' });
  return runSession.call(this, id, ...rest);
};`, liveModel);
    assert.equal(result.worker.error, undefined);
    assert.equal(result.worker.status, 'idle');
    assert.equal(result.worker.output, 'DONE');
    assert.match(result.worker.auxiliaryRequests[0].error, new RegExp(`\\b${status}\\b`));
    assertUpstreamWorker(result);
  });
}

test('quality-worker keeps a product authorization error out of upstream infra', { timeout: 60_000 }, t => {
  const { task, worker } = runWorker(t, `core.RawAgentRuntime.prototype.runSession = async () => {
  throw new core.AuthorizationError('session belongs to another user');
};`);
  assert.equal(worker.infrastructureError, false);
  assert.equal(worker.runtimeErrorKind, 'runtime_error');
  assert.equal(auditWorker(task, worker).audited.summary.regressions, 1);
});
