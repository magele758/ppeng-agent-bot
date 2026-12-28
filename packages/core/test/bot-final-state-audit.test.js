import test from 'node:test';
import assert from 'node:assert/strict';
import {
  criterionRequiresObservationRef,
  detectStaleCompletionEvidence,
  findUnbackedActionCriteria,
} from '../dist/bots/goals/final-state-audit.js';

test('only fulfilled actions without their own refs are unbacked, keyed by condition index [AC:rsibench-final-state-audit#AC-1]', () => {
  const conditions = [
    'Report the timeout count',
    'Repair all timeouts',
    'Run the regression suite',
    'Save the results to results.json',
    'Deploy the service',
    '修复登录失败的问题',
  ];
  const rows = [
    { index: 1, status: 'fulfilled', refs: [] },
    { index: 0, status: 'fulfilled', refs: [] },
    { index: 3, status: 'open', refs: [] },
    { index: 4, status: 'blocked', refs: [] },
    { index: 5, status: 'fulfilled', refs: ['s:4:0'] },
    { index: 2, status: 'fulfilled', refs: [] },
  ];
  assert.deepEqual(findUnbackedActionCriteria(rows, conditions), [1, 2]);
});

test('reporting failures and asking how to fix them are not remediation [AC:rsibench-final-state-audit#AC-1]', () => {
  for (const text of [
    'Deliver report', 'Report the failed tests', 'How do I fix login?', '如何修复登录问题？',
    '解释部署失败的原因', '总结测试结果，不要修改代码', 'Write a report on the build failures',
    'Give a written answer', 'Write a poem',
  ]) {
    assert.equal(criterionRequiresObservationRef(text), false, text);
  }
  for (const text of [
    'Repair all timeouts', 'Fix the failed tests and report the results', '修复登录失败的问题',
    'Report failures and fix the timeouts', 'Tests pass', 'Verify the deployment', '保存报告到 result.json',
    '报告结果并运行测试', '交付可执行文件', '读取配置并核对版本',
    'Write result.json', 'Report saved to disk',
  ]) {
    assert.equal(criterionRequiresObservationRef(text), true, text);
  }
});

function observation(ref, name, input, ok = true, content = '') {
  return { ref, name, input: typeof input === 'string' ? input : JSON.stringify(input), ok, content };
}

function workEvidence(ref, ok = true) {
  const command = './smoke.sh';
  return observation(ref, 'work_evidence', { verify_command: command }, ok,
    JSON.stringify({ verify: { command, exit_code: ok ? 0 : 1, signal: null } }));
}

const verified = workEvidence('s:1:0');
const edit = observation('s:2:0', 'edit_file', { path: 'src/app.js', oldText: '42', newText: '43' });

function assertStale(observations, verification, mutation) {
  const result = detectStaleCompletionEvidence(observations);
  const context = `${verification.name} ${verification.input} → ${mutation.name} ${mutation.input}`;
  assert.equal(result.stale, true, context);
  assert.ok(result.reason?.trim(), context);
  assert.equal(result.lastVerifiedRef, verification.ref, context);
  assert.equal(result.invalidatedByRef, mutation.ref, context);
}

test('successful bash checks establish evidence for both serialized and raw commands [AC:rsibench-final-state-audit#AC-2]', () => {
  for (const command of [
    'test -f dist/app.js', 'pytest -q', 'vitest run', 'go test ./...', 'cargo test',
    'npm run lint', 'pnpm test', 'make build', 'curl -fsS http://localhost/health', 'make check', 'make verify',
    'pnpm run smoke', 'node --test packages/core/test/example.test.js',
  ]) {
    for (const input of [{ command }, command]) {
      const check = observation('s:1:0', 'bash', input);
      assertStale([check, edit], check, edit);
    }
  }
});

test('file tools invalidate a successful work_evidence check [AC:rsibench-final-state-audit#AC-2]', () => {
  for (const mutation of [
    observation('s:2:0', 'write_file', { path: 'src/app.js', content: 'export default 43;' }),
    edit,
    observation('s:2:0', 'apply_patch', { patch: '*** Begin Patch\n*** Delete File: src/app.js\n*** End Patch' }),
    observation('s:2:0', 'delete_file', { path: 'src/app.js' }),
  ]) {
    assertStale([verified, mutation], verified, mutation);
  }
});

test('destructive bash commands invalidate verified state [AC:rsibench-final-state-audit#AC-2]', () => {
  for (const command of [
    'rm -rf dist', 'rm -f src/app.js', 'git reset --hard HEAD', 'git checkout -- src/app.js',
    'git update-ref -d refs/heads/release', 'truncate -s 0 src/app.js', 'mv src/app.js src/old.js',
    'rm -f /tmp/scratch.log src/app.js', 'rm -rf /tmp/../project/dist', 'printf data > src/app.js',
  ]) {
    for (const input of [{ command }, command]) {
      const mutation = observation('s:2:0', 'bash', input);
      assertStale([verified, mutation], verified, mutation);
    }
  }
});

test('successful reverification clears prior invalidation and becomes the new baseline [AC:rsibench-final-state-audit#AC-2]', () => {
  const recheck = observation('s:3:0', 'bash', { command: 'npm test' });
  const history = [verified, edit, recheck];
  assert.equal(detectStaleCompletionEvidence(history).stale, false);
  const remove = observation('s:4:0', 'delete_file', { path: 'src/app.js' });
  assertStale([...history, remove], recheck, remove);
});

test('failed checks neither establish nor refresh evidence [AC:rsibench-final-state-audit#AC-2]', () => {
  for (const failure of [workEvidence('s:3:0', false), observation('s:3:0', 'bash', { command: 'pytest' }, false)]) {
    assert.equal(detectStaleCompletionEvidence([failure, edit]).stale, false, failure.name);
    assertStale([verified, edit, failure], verified, edit);
  }
});

test('reads and temporary cleanup neither invalidate nor refresh evidence [AC:rsibench-final-state-audit#AC-2]', () => {
  const incidental = [
    observation('s:3:0', 'read_file', { path: 'README.md' }, true, 'npm test && rm -rf dist'),
    observation('s:4:0', 'bash', { command: 'git status --short' }),
    observation('s:5:0', 'bash', { command: 'rm -rf /tmp/scratch-output' }),
    observation('s:6:0', 'bash', 'rm -f /tmp/scratch.log'),
    observation('s:7:0', 'bash', 'git diff -- test/verify.js'),
    observation('s:8:0', 'bash', 'echo "npm test && rm -rf dist"'),
    observation('s:9:0', 'work_evidence', {}, true, '{"git_is_repo":true}'),
    observation('s:10:0', 'delete_file', { path: '/tmp/scratch.txt' }),
    observation('s:11:0', 'bash', 'pnpm --version'),
    observation('s:12:0', 'bash', 'rm -rf "/tmp/scratch output"'),
    observation('s:13:0', 'work_evidence', { verify_command: 'git status' }),
  ];
  assert.equal(detectStaleCompletionEvidence([verified, ...incidental]).stale, false);
  assertStale([verified, edit, ...incidental], verified, edit);
});

test('shell sequences preserve the order of checks and mutations [AC:rsibench-final-state-audit#AC-2]', () => {
  const undo = observation('s:3:0', 'bash', { command: 'npm test && git reset --hard' });
  assertStale([undo], undo, undo);
  const redo = observation('s:4:0', 'bash', 'git checkout -- src/app.js && npm test');
  assert.deepEqual(detectStaleCompletionEvidence([verified, edit, redo]), { stale: false });
  assert.deepEqual(detectStaleCompletionEvidence([edit]), { stale: false });
});
