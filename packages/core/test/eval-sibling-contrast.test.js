import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSiblingContrast } from '../../../scripts/agent-eval/sibling-contrast.mjs';
import { screenPass1 } from '../../../scripts/agent-eval/pass1-screen.mjs';
import { sanitizeScriptEnv } from '../../../scripts/spawn-utils.mjs';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const task = {
  id: 'check-output', category: 'execution', turns: ['Check the output.'],
  expected: { exact: 'private-answer' }, script: [{ text: 'private-script' }],
  referenceAnswer: 'private-reference',
};
const legacyInfra = { infrastructureError: false, modelErrors: ['OpenAI stream failed 402'] };
const verify = { name: 'verify', input: { path: 'output' }, ok: true };
const write = { name: 'write', input: { path: 'output', content: 'updated' }, ok: true };

function rollout(trial, pass, toolCalls, extra = {}) {
  return { caseId: task.id, trial, variant: 'candidate', pass, toolCalls, ...extra };
}

test('[AC:rsibench-eval-maa#AC-2] run directory and JSON CLI isolate mixed cases, remove answers and separate infra', t => {
  const dir = createTempDir(t, 'sibling-contrast-');
  const records = [
    rollout(0, true, [verify, { name: 'read', input: { path: 'output' }, ok: false }], {
      variant: 'baseline', traceSummary: { countsByKind: { retry: 1, checked: 2, shared: 1 } },
    }),
    rollout(0, false, [verify, write], {
      traceSummary: { countsByKind: { retry: 3, edited: 1, shared: 1 } }, failures: ['private-grader'],
    }),
    rollout(1, false, [], { infrastructureError: true }),
    rollout(0, true, [], { caseId: 'healthy' }),
    rollout(1, false, [], { caseId: 'healthy', ...legacyInfra }),
    rollout(0, false, [], { caseId: 'failed' }),
  ];
  writeFileSync(join(dir, 'suite.json'), JSON.stringify([task, { id: 'healthy' }, { id: 'failed' }]));
  for (const record of records) {
    const { caseId, trial, variant } = record;
    writeFileSync(join(dir, `${caseId}-${trial}-${variant}.json`), JSON.stringify(record));
  }

  const report = buildSiblingContrast(dir);
  assert.deepEqual(report.mixedCases.map(row => row.caseId), [task.id]);
  assert.deepEqual(new Set(report.infraErrors.map(row => row.caseId)), new Set([task.id, 'healthy']));
  const [mixed] = report.mixedCases;
  assert.equal(mixed.task.id, task.id);
  assert.equal('expected' in mixed.task, false);
  assert.doesNotMatch(JSON.stringify(report), /private-/);
  assert.equal(mixed.pairs.length, 1);
  const [pair] = mixed.pairs;
  assert.equal(pair.pass.variant, 'baseline');
  assert.equal(pair.fail.variant, 'candidate');
  assert.equal(pair.firstDivergenceIndex, 1);
  assert.equal(pair.passTool.name, 'read');
  assert.equal(pair.passTool.ok, false);
  assert.match(pair.passTool.inputSummary, /path:string\(6\)/);
  assert.equal(pair.failTool.name, 'write');
  assert.equal(pair.failTool.ok, true);
  assert.match(pair.failTool.inputSummary, /content:string\(7\)/);
  assert.doesNotMatch(pair.failTool.inputSummary, /updated/);
  assert.deepEqual(pair.traceDelta, { retry: 2, checked: -2, edited: 1 });
  assert.equal(pair.fail.staleEvidenceSuspected, true);
  assert.equal(pair.staleEvidenceSuspected, true);

  const cli = fileURLToPath(new URL('../../../scripts/agent-eval/sibling-contrast.mjs', import.meta.url));
  const options = { encoding: 'utf8', env: sanitizeScriptEnv() };
  const stdout = execFileSync(process.execPath, [cli, '--run', dir, '--json'], options);
  assert.match(execFileSync(process.execPath, [cli, '--run', dir], options), /check-output/);
  assert.deepEqual(JSON.parse(stdout), report);
});

test('[AC:rsibench-eval-maa#AC-2] array aligns every pass/fail pair by full inputs, including prefixes and identical calls', () => {
  const common = 'x'.repeat(2048);
  const save = suffix => ({ name: 'save_result', input: { key: 'result', value: common + suffix }, ok: true });
  const records = [
    rollout(0, true, [verify, save('a')], { task }),
    rollout(1, true, [verify], { task }),
    rollout(2, false, [{ ...verify, toolCallId: 'other' }, save('b')], { task }),
    rollout(3, false, [verify, save('a')], { task }),
  ];
  const report = buildSiblingContrast(records);
  assert.doesNotMatch(JSON.stringify(report), /private-/);
  assert.deepEqual(buildSiblingContrast(records, { stripExpected: false }).mixedCases[0].task.expected, task.expected);
  const { pairs } = report.mixedCases[0];
  assert.deepEqual(pairs.map(p => `${p.pass.trial}:${p.fail.trial}`).sort(), ['0:2', '0:3', '1:2', '1:3']);
  for (const pair of pairs) {
    const identical = pair.pass.trial === 0 && pair.fail.trial === 3;
    assert.equal(pair.firstDivergenceIndex, identical ? null : 1);
    if (identical || pair.pass.trial === 1) assert.equal(pair.passTool, null);
    if (identical) assert.equal(pair.failTool, null);
    else assert.equal(pair.failTool.name, 'save_result');
  }
});

test('[AC:rsibench-eval-maa#AC-2] only successful verification establishes or refreshes evidence on either side', () => {
  const failedCheck = { ...verify, ok: false };
  const { pairs } = buildSiblingContrast([
    rollout(0, true, [verify, write, failedCheck]),
    rollout(1, true, [verify, write, verify]),
    rollout(2, false, [failedCheck, write]),
  ]).mixedCases[0];
  assert.equal(pairs.length, 2);
  for (const pair of pairs) {
    assert.equal(pair.pass.staleEvidenceSuspected, pair.pass.trial === 0);
    assert.equal(pair.fail.staleEvidenceSuspected, false);
    assert.equal(pair.staleEvidenceSuspected, pair.pass.trial === 0);
  }
});

test('[AC:rsibench-eval-maa#AC-2] reset and delete invalidate checks; argument order is immaterial but ok matters', () => {
  const bash = command => ({ name: 'bash', input: { command }, ok: true });
  const read = { name: 'read_file', input: { path: 'output', key: 'private-answer' }, ok: true };
  const failedRead = { ...read, input: { key: 'private-answer', path: 'output' }, ok: false };
  const report = buildSiblingContrast([
    rollout(0, true, [read, bash('git reset --hard && npm test')]),
    rollout(1, false, [{ ...failedRead, ok: true }, bash('npm test && git reset --hard')]),
    rollout(2, false, [failedRead, verify, { name: 'delete_file', ok: true }]),
  ]);
  assert.doesNotMatch(JSON.stringify(report), /private-answer/);
  for (const pair of report.mixedCases[0].pairs) {
    assert.equal(pair.firstDivergenceIndex, pair.fail.trial === 1 ? 1 : 0);
    assert.equal(pair.fail.staleEvidenceSuspected, true);
    assert.equal(pair.pass.staleEvidenceSuspected, false);
  }
});

test('[AC:rsibench-eval-maa#AC-3] two drops pass, three or more fail even with gains, and maxDrops is inclusive', () => {
  const incumbent = { a: 1, b: 1, c: 1, d: 1, gain: 0 };
  const candidate = new Map(Object.entries({ a: 0, b: 0, c: 1, d: 1, gain: 1 }));
  const two = screenPass1(incumbent, candidate);
  assert.equal(two.passed, true);
  assert.equal(two.dropCount, 2);
  assert.deepEqual([...two.droppedTaskIds].sort(), ['a', 'b']);
  assert.equal(screenPass1(incumbent, candidate, { maxDrops: 2 }).passed, false);
  candidate.set('c', 0);
  const three = screenPass1(incumbent, candidate);
  assert.equal(three.passed, false);
  assert.equal(three.reason, 'pass1_screening_failure');
  assert.equal(three.dropCount, 3);
  assert.deepEqual([...three.droppedTaskIds].sort(), ['a', 'b', 'c']);
  assert.equal(screenPass1(incumbent, candidate, { maxDrops: 4 }).passed, true);
  candidate.set('d', 0);
  assert.equal(screenPass1(incumbent, candidate).passed, false);
});

test('[AC:rsibench-eval-maa#AC-3] only matched clean first-round 1→0 scores count', () => {
  const incumbent = [
    { taskId: 'drop', score: 1 }, { taskId: 'unchanged', score: 0 },
    { taskId: 'partial-before', score: 0.5 }, { taskId: 'bad-before', pass: true, infrastructureError: true },
    ...['partial-after', 'missing', 'infra', 'legacy', 'later'].map(caseId => ({ caseId, trial: 0, pass: true })),
  ];
  const candidate = [
    { caseId: 'drop', trial: 0, pass: false }, { caseId: 'drop', trial: 1, pass: true },
    { caseId: 'later', trial: 0, pass: true }, { caseId: 'later', trial: 1, pass: false },
    { caseId: 'infra', pass: false, infrastructureError: true }, { caseId: 'legacy', pass: false, ...legacyInfra },
    { taskId: 'partial-after', score: 0.5 },
    ...['unchanged', 'partial-before', 'bad-before', 'new'].map(taskId => ({ taskId, score: 0 })),
  ];
  const result = screenPass1(incumbent, candidate);
  assert.equal(result.passed, true);
  assert.equal(result.dropCount, 1);
  assert.deepEqual(result.droppedTaskIds, ['drop']);
});
