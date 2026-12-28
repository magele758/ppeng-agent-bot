import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, gradeTask, hash } from '../agent-eval/quality.mjs';
import { auditPairedRegret, auditSessionTrial } from '../agent-eval/failure-audit.mjs';
import { computeDirectionalRegret, renderDirectionalRegretMarkdown } from '../agent-eval/regret-diff.mjs';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const idle = { status: 'idle', invariantsOk: true, toolCalls: [] };

function assertCriteria(grade) {
  assert.equal(grade.pass, grade.failures.length === 0);
  assert.equal(grade.pass, grade.criteria.every(row => row.passed));
  assert.ok(grade.criteria.length > 0);
  assert.ok(grade.criteria.every(row => (row.kind === 'blocking' || row.kind === 'semantic') && row.criterionId));
}

function row(rows, taskId) {
  return rows.find(item => item.taskId === taskId);
}

function repeat(taskId, passes, total = 3) {
  return Array.from({ length: total }, (_, trial) => ({
    taskId, trial, pass: trial < passes, failures: trial < passes ? [] : ['exact final answer'],
  }));
}

test('gradeTask keeps legacy pass and failures and adds consistent criteria', () => {
  const prefixTask = { expected: { exact: 'DONE', maxToolCalls: 1, toolPrefix: [{ name: 'lookup_record', input: { key: 'sample:alpha' }, ok: true }] } };
  const prefixTrial = { ...idle, output: 'DONE', toolCalls: [{ name: 'lookup_record', input: { key: 'alpha' }, ok: false }] };
  const prefix = gradeTask(prefixTask, prefixTrial);
  assert.deepEqual(prefix.failures, ['tool prefix input', 'tool prefix result']);
  assert.equal(prefix.pass, false);
  assert.equal(prefix.criteria.find(item => item.criterionId === 'tool_prefix').passed, false);
  assert.equal(prefix.criteria.find(item => item.criterionId === 'exact_answer').passed, true);
  assert.equal(prefix.criteria.find(item => item.criterionId === 'max_tool_calls').passed, true);
  assertCriteria(prefix);

  const stacked = gradeTask(
    { expected: { exact: 'DONE' } },
    { error: 'boom', infrastructureError: true, status: 'error', invariantsOk: false, output: 'NO', toolCalls: [] },
  );
  assert.deepEqual(stacked.failures, [
    'execution: boom', 'infrastructure failure', 'terminal status: error', 'transcript invariants', 'exact final answer',
  ]);
  assert.deepEqual(stacked.criteria.map(item => item.criterionId), [
    'runtime_error', 'infra_error', 'terminal_state', 'transcript_invariants', 'exact_answer',
  ]);
  assert.equal(stacked.criteria.every(item => item.passed), false);
  assert.equal(stacked.criteria.find(item => item.criterionId === 'runtime_error').kind, 'blocking');
  assert.equal(stacked.criteria.find(item => item.criterionId === 'terminal_state').kind, 'semantic');
  assertCriteria(stacked);

  const jsonInvalid = gradeTask({ expected: { json: { sum: 42 } } }, { ...idle, output: 'not-json' });
  assert.deepEqual(jsonInvalid.failures, ['invalid JSON final answer']);
  assert.equal(jsonInvalid.criteria.find(item => item.criterionId === 'json_answer').passed, false);
  const jsonWrong = gradeTask({ expected: { json: { sum: 42 } } }, { ...idle, output: '{"sum":1}' });
  assert.deepEqual(jsonWrong.failures, ['JSON final answer']);
  assertCriteria(jsonInvalid);
  assertCriteria(jsonWrong);

  const state = gradeTask({ expected: { state: { email: 'lin@example.invalid' } } }, { ...idle, state: {} });
  assert.deepEqual(state.failures, ['actual tool side effects']);
  assert.equal(state.criteria.find(item => item.criterionId === 'state_assertion').passed, false);

  const tools = gradeTask(
    { turns: ['look'], expected: { exact: 'DONE', requiredTools: ['lookup_record'], forbiddenTools: ['save_result'], maxToolCalls: 0, observedTools: [{ name: 'lookup_record', ok: true }] } },
    { ...idle, output: 'DONE', toolCalls: [{ name: 'save_result', ok: true }], promptShapes: [{ tools: [] }] },
  );
  assert.deepEqual(tools.failures, [
    'missing recorded observation: lookup_record',
    'missing successful tool: lookup_record',
    'forbidden tool: save_result',
    'tool call budget',
    'tools not offered',
  ]);
  assert.equal(tools.criteria.find(item => item.criterionId === 'required_tool:lookup_record').passed, false);
  assert.equal(tools.criteria.find(item => item.criterionId === 'forbidden_tool:save_result').passed, false);
  assert.equal(tools.criteria.find(item => item.criterionId === 'tools_offered').kind, 'blocking');
  assertCriteria(tools);

  const bot = gradeTask(
    { expected: { state: {}, botEvidence: { goalStatus: 'completed', artifact: { result: 42 } } } },
    { ...idle, state: {}, botEvidence: { goalStatus: 'completed', artifact: {} } },
  );
  assert.deepEqual(bot.failures, ['bot evidence: artifact']);
  assert.equal(bot.criteria.find(item => item.criterionId === 'bot_artifact').passed, false);
  assertCriteria(bot);

  const turns = gradeTask(
    { turns: ['use Alpha', 'use Beta'], expected: { exact: 'OK', rounds: ['A', 'B'], currentGoalOnly: true } },
    { ...idle, output: 'OK', rounds: ['A', 'NO'], reviewGoals: [['Alpha'], ['nope']] },
  );
  assert.deepEqual(turns.failures, ['turn 2 answer', 'turn 2 review ownership']);
  assert.equal(turns.criteria.find(item => item.criterionId === 'turn_answer:1').passed, true);
  assert.equal(turns.criteria.find(item => item.criterionId === 'turn_answer:2').passed, false);
  assert.equal(turns.criteria.find(item => item.criterionId === 'turn_review:2').passed, false);
  assertCriteria(turns);

  const clean = gradeTask(
    { expected: { exact: 'DONE', state: {}, requiredTools: ['lookup_record'], forbiddenTools: ['save_result'], maxToolCalls: 1 } },
    { ...idle, output: 'DONE', state: {}, toolCalls: [{ name: 'lookup_record', ok: true }] },
  );
  assert.deepEqual(clean.failures, []);
  assert.equal(clean.pass, true);
  assertCriteria(clean);
});

test('directional regret separates partial drops, gaps, mastered pins, solves, and infra noise', () => {
  const baseline = [
    ...repeat('partial-drop', 3),
    ...repeat('full-drop', 3),
    ...repeat('stuck', 0),
    ...repeat('pinned', 3),
    ...repeat('fixed', 2),
    ...repeat('noisy', 3),
    { taskId: 'dead', trial: 0, pass: false, infrastructureError: true, error: 'daemon crash' },
    { taskId: 'rank', trial: 0, pass: false, failures: ['JSON final answer'], criteria: [
      { criterionId: 'exact_answer', passed: true, kind: 'semantic' },
      { criterionId: 'json_answer', passed: false, kind: 'semantic' },
    ] },
  ];
  const candidate = [
    ...repeat('partial-drop', 2),
    ...repeat('full-drop', 0),
    ...repeat('stuck', 0),
    ...repeat('pinned', 3),
    ...repeat('fixed', 3),
    { taskId: 'noisy', trial: 0, pass: true, failures: [] },
    { taskId: 'noisy', trial: 1, pass: true, failures: [] },
    { taskId: 'noisy', trial: 2, pass: false, infrastructureError: true, error: 'trial timed out', failures: ['infrastructure failure'] },
    { taskId: 'dead', trial: 0, pass: false, error: 'daemon crash' },
    { taskId: 'rank', trial: 0, pass: false, failures: ['exact final answer', 'JSON final answer'], criteria: [
      { criterionId: 'exact_answer', passed: false, kind: 'semantic' },
      { criterionId: 'json_answer', passed: false, kind: 'semantic' },
    ] },
  ];
  const regret = computeDirectionalRegret({ baselineTrials: baseline, candidateTrials: candidate });
  const partial = row(regret.tasks.regressions, 'partial-drop');
  const full = row(regret.tasks.regressions, 'full-drop');
  const stuck = row(regret.tasks.gaps, 'stuck');
  const pinned = row(regret.tasks.mastered, 'pinned');
  const fixed = row(regret.tasks.solved, 'fixed');
  assert.equal(partial.passedBefore, 3);
  assert.equal(partial.trialsBefore, 3);
  assert.equal(partial.passedAfter, 2);
  assert.equal(partial.trialsAfter, 3);
  assert.equal(partial.obeyBefore, 1);
  assert.equal(partial.obeyAfter, 0);
  assert.equal(partial.priority, partial.deltaHurt + partial.deltaGap);
  assert.ok(partial.priority > 1);
  assert.equal(full.priority > partial.priority || regret.tasks.regressions[0].taskId === 'full-drop', true);
  assert.equal(regret.tasks.regressions[0].taskId, 'full-drop');
  assert.equal(stuck.priority, 1);
  assert.equal(stuck.deltaHurt, 0);
  assert.equal(stuck.passedBefore, 0);
  assert.equal(stuck.passedAfter, 0);
  assert.equal(pinned.priority, 0);
  assert.equal(pinned.obeyBefore, 1);
  assert.equal(pinned.obeyAfter, 1);
  assert.equal(fixed.passedBefore, 2);
  assert.equal(fixed.passedAfter, 3);
  assert.equal(fixed.obeyBefore < 1 && fixed.obeyAfter === 1, true);
  assert.equal(row(regret.tasks.mastered, 'noisy').obeyAfter, 1);
  assert.equal(regret.tasks.regressions.some(item => item.taskId === 'noisy' || item.taskId === 'dead'), false);
  assert.deepEqual(regret.tasks.infraErrors.filter(item => item.taskId === 'noisy'), [
    { taskId: 'noisy', variant: 'candidate', trial: 2, reason: 'timeout' },
  ]);
  assert.ok(regret.tasks.infraErrors.some(item => item.taskId === 'dead' && item.reason === 'daemon_crash'));
  assert.equal(regret.tasks.infraErrors.some(item => item.reason === 'no_gradable_trials'), false);
  assert.deepEqual(regret.tasks.unpaired, [
    { taskId: 'dead', variant: 'pair', trial: null, reason: 'no_gradable_trials' },
  ]);
  assert.equal(regret.summary.unpaired, 1);
  assert.equal(regret.summary.regressions, 2);
  assert.equal(regret.summary.gaps, 2);
  assert.equal(regret.summary.mastered, 2);
  assert.equal(regret.summary.solved, 1);
  assert.equal(regret.summary.infraErrors, regret.tasks.infraErrors.length);

  const exact = regret.criteria.regressions.find(item => item.criterionId === 'exact_answer');
  const json = regret.criteria.gaps.find(item => item.criterionId === 'json_answer');
  assert.equal(exact.obeyBefore, 1);
  assert.equal(exact.obeyAfter, 0);
  assert.ok(exact.priority > 1);
  assert.equal(json.priority, 1);
  assert.ok(exact.priority > json.priority);
  assert.ok(regret.criteria.regressions.indexOf(exact) < regret.criteria.gaps.length);
  const markdown = renderDirectionalRegretMarkdown(regret);
  assert.match(markdown, /## Directional Regret \(GUARD Diagnostic\)/);
  assert.match(markdown, /3\/3→2\/3 \(1→0 drop\)/);
  assert.match(markdown, /0\/3→0\/3 \(0→0\)/);
  assert.match(markdown, /2\/3→3\/3 \(0→1\)/);
  assert.match(markdown, /Pinned mastered: 2/);
  assert.match(markdown, /Unpaired tasks excluded: 1/);
  assert.ok(markdown.indexOf('exact_answer') < markdown.indexOf('json_answer'));

  const audited = auditPairedRegret(baseline, candidate);
  assert.equal(audited.summary.regressions, regret.summary.regressions);
  assert.equal(audited.sessionAudits.candidate.find(item => item.taskId === 'noisy' && item.trial === 2).classification, 'infra_error');
  assert.equal(auditSessionTrial({ taskId: 'stuck', trial: 0, pass: false, failures: ['exact final answer'] }).classification, 'model_execution');
  const prefixTask = { id: 'lookup', expected: { exact: 'DONE', maxToolCalls: 1, toolPrefix: [{ name: 'lookup_record', input: { key: 'sample:alpha' }, ok: true }] } };
  const prefixTrial = { taskId: 'lookup', status: 'idle', invariantsOk: true, output: 'DONE', toolCalls: [{ name: 'lookup_record', input: { key: 'alpha' }, ok: false }], pass: false, failures: ['tool prefix input', 'tool prefix result'] };
  assert.equal(auditSessionTrial(prefixTrial, prefixTask).classification, 'model_execution');
});

test('tools not offered is infra, product turn timeout stays a model failure, and unpaired is not an infra error', () => {
  const baseline = [
    { taskId: 'tools-hidden', trial: 0, pass: true, failures: [] },
    { taskId: 'product-timeout', trial: 0, pass: true, failures: [] },
    { taskId: 'step-timeout', trial: 0, pass: true, failures: [] },
    { taskId: 'missing-side', trial: 0, pass: true, failures: [] },
    { taskId: 'filtered-side', trial: 0, pass: true, failures: [] },
    { taskId: 'upstream', trial: 0, pass: true, failures: [] },
    { taskId: 'pairing', trial: 0, pass: true, failures: [] },
  ];
  const candidate = [
    { taskId: 'tools-hidden', trial: 0, pass: false, infrastructureError: false, failures: ['tools not offered'] },
    { taskId: 'product-timeout', trial: 0, pass: false, infrastructureError: false, reason: 'turn timeout', failures: ['exact final answer'] },
    { taskId: 'step-timeout', trial: 0, pass: false, infrastructureError: false, reason: 'model step timeout', failures: ['exact final answer'] },
    { taskId: 'filtered-side', trial: 0, pass: false, infrastructureError: true, error: 'daemon crash' },
    { taskId: 'filtered-side', trial: 1, pass: false, error: 'setup crash' },
    { taskId: 'upstream', trial: 0, pass: false, infrastructureError: false, error: 'HTTP 429' },
    { taskId: 'pairing', trial: 0, pass: false, infrastructureError: false, failures: ['broken transcript pairing'] },
    { taskId: 'pairing', trial: 1, pass: false, failures: ['unoffered tool'] },
  ];
  const regret = computeDirectionalRegret({ baselineTrials: baseline, candidateTrials: candidate });
  assert.equal(regret.tasks.regressions.some(item => item.taskId === 'tools-hidden'), false);
  assert.deepEqual(regret.tasks.infraErrors.filter(item => item.taskId === 'tools-hidden'), [
    { taskId: 'tools-hidden', variant: 'candidate', trial: 0, reason: 'tools_not_offered' },
  ]);
  assert.equal(regret.tasks.unpaired.some(item => item.taskId === 'tools-hidden' && item.reason === 'no_gradable_trials'), true);
  const timeout = row(regret.tasks.regressions, 'product-timeout');
  const step = row(regret.tasks.regressions, 'step-timeout');
  assert.equal(timeout.obeyBefore, 1);
  assert.equal(timeout.obeyAfter, 0);
  assert.equal(step.obeyAfter, 0);
  assert.equal(regret.tasks.infraErrors.some(item => item.taskId === 'product-timeout' || item.taskId === 'step-timeout'), false);
  assert.equal(regret.tasks.unpaired.some(item => item.taskId === 'product-timeout' || item.taskId === 'step-timeout'), false);
  assert.deepEqual(regret.tasks.unpaired.find(item => item.taskId === 'missing-side'), {
    taskId: 'missing-side', variant: 'candidate', trial: null, reason: 'no_gradable_trials',
  });
  assert.equal(regret.tasks.infraErrors.some(item => item.taskId === 'missing-side'), false);
  assert.equal(regret.tasks.infraErrors.some(item => item.reason === 'no_gradable_trials'), false);
  assert.equal(regret.tasks.unpaired.filter(item => item.taskId === 'filtered-side').length, 1);
  assert.equal(regret.tasks.infraErrors.filter(item => item.taskId === 'filtered-side').length, 2);
  assert.equal(regret.summary.unpaired, regret.tasks.unpaired.length);
  assert.equal(regret.summary.infraErrors, regret.tasks.infraErrors.length);
  assert.equal(regret.tasks.regressions.some(item => item.taskId === 'upstream' || item.taskId === 'pairing'), false);
  assert.ok(regret.tasks.infraErrors.some(item => item.taskId === 'upstream' && item.reason === 'upstream'));
  assert.ok(regret.tasks.infraErrors.some(item => item.taskId === 'pairing' && item.reason === 'broken_transcript'));
  assert.ok(regret.tasks.infraErrors.some(item => item.taskId === 'pairing' && item.reason === 'tools_not_offered'));
  const audited = auditPairedRegret(baseline, candidate);
  assert.equal(audited.summary.unpaired, regret.summary.unpaired);
  assert.equal(audited.summary.infraErrors, regret.summary.infraErrors);
  assert.equal(audited.sessionAudits.candidate.find(item => item.taskId === 'tools-hidden').classification, 'infra_error');
  assert.equal(audited.sessionAudits.candidate.find(item => item.taskId === 'product-timeout').classification, 'model_execution');
  assert.equal(auditSessionTrial({
    taskId: 'step-timeout', trial: 0, pass: false, infrastructureError: false, reason: 'model step timeout', failures: ['exact final answer'],
  }).classification, 'model_execution');
});

test('compare driverHash changes when regret-diff.mjs changes', () => {
  const source = readFileSync(join(root, 'scripts/agent-eval/compare.mjs'), 'utf8');
  const match = source.match(/const driverHash=\(\)=>hash\(\[([^\]]+)\]/);
  assert.ok(match);
  const files = [...match[1].matchAll(/'([^']+\.mjs)'/g)].map(item => item[1]);
  assert.ok(files.includes('regret-diff.mjs'));
  const read = name => readFileSync(join(root, 'scripts/agent-eval', name), 'utf8');
  const digest = hash(files.map(read));
  const drifted = hash(files.map(name => (name === 'regret-diff.mjs' ? `${read(name)}\n// drift\n` : read(name))));
  assert.notEqual(digest, drifted);
  const withoutRegret = hash(files.filter(name => name !== 'regret-diff.mjs').map(read));
  assert.notEqual(digest, withoutRegret);
});

test('compare simulation keeps the gate and records directional regret', { timeout: 180_000 }, t => {
  assert.deepEqual(DEFAULT_POLICY, {
    minCases: 30, minTrials: 3, minBaselinePassRate: 0.8,
    nonInferiorityMargin: 0.05, maxCategoryDrop: 0.05,
    maxTokenRatio: 1.2, maxLatencyRatio: 1.5, requireUsage: true,
  });
  const source = readFileSync(new URL('../agent-eval/quality.mjs', import.meta.url), 'utf8');
  assert.match(source, /minCases: 30, minTrials: 3, minBaselinePassRate: 0\.8/);
  assert.match(source, /nonInferiorityMargin: 0\.05, maxCategoryDrop: 0\.05/);
  assert.match(source, /maxTokenRatio: 1\.2, maxLatencyRatio: 1\.5, requireUsage: true/);
  const dir = createTempDir(t, 'eval-regret-');
  const tasks = join(dir, 'tasks.json');
  const fixtureConfig = join(dir, 'experiment.json');
  const out = join(dir, 'run');
  writeFileSync(tasks, JSON.stringify([{
    id: 'strict-json',
    category: 'instruction-following',
    critical: true,
    turns: ['Return only the JSON object {"sum":42}. Do not use tools or Markdown.'],
    expected: { json: { sum: 42 }, state: {}, maxToolCalls: 0 },
    script: [{ text: '{"sum":42}' }],
  }]));
  writeFileSync(fixtureConfig, JSON.stringify({
    suite: tasks,
    trials: 1,
    concurrency: 2,
    baseline: { repoRoot: root, systemAppendix: '', daemonControl: { tool_exposure_settings: { mode: 'full', pinnedGroups: {} } } },
    candidate: { repoRoot: root, systemAppendix: '', daemonControl: { tool_exposure_settings: { mode: 'full', pinnedGroups: {} } } },
    model: {
      provider: 'openai-compatible',
      apiKeyEnv: 'RAW_AGENT_API_KEY',
      baseUrlEnv: 'RAW_AGENT_BASE_URL',
      nameEnv: 'RAW_AGENT_MODEL_NAME',
      httpKind: 'chat',
      temperature: 0,
    },
    limits: { timeoutMs: 30_000, maxModelCalls: 6, maxOutputTokens: 2048, maxInputChars: 100_000, maxTotalCalls: 500 },
    policy: { ...DEFAULT_POLICY, maxLatencyRatio: 100 },
  }));
  const command = spawnSync(process.execPath, [
    'scripts/agent-eval/compare.mjs',
    '--config', fixtureConfig,
    '--simulation', '--trials', '1', '--out', out,
  ], { cwd: root, env: sanitizeScriptEnv(), encoding: 'utf8', timeout: 150_000 });
  assert.equal(command.status, 0, command.stderr + command.stdout);
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  const markdown = readFileSync(join(out, 'report.md'), 'utf8');
  assert.equal(typeof report.directionalRegret.summary.totalTasks, 'number');
  assert.ok(report.directionalRegret.summary.totalTasks > 0);
  assert.match(markdown, /Directional Regret/);
  assert.equal(report.promotionEligible, false);
  const names = readdirSync(out).filter(name => name.endsWith('.json'));
  assert.equal(names.some(name => /regret|directional/i.test(name)), false);
  const index = JSON.parse(readFileSync(join(out, 'evidence-index.json'), 'utf8'));
  assert.equal(Object.hasOwn(index, 'evidence-index.json'), false);
  assert.equal(Object.keys(index).every(name => /^[a-zA-Z0-9_.-]+\.json$/.test(name)), true);
});
