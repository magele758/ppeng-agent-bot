import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../../packages/core/dist/storage.js';
import { measureColdOpenListHistory, thresholdExitCode } from '../bot-release/history-benchmark.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const soakScript = join(repoRoot, 'scripts/bot-release/session-leak-soak.mjs');

function childEnv() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return env;
}

function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: repoRoot, env: childEnv() });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function summaryFrom(stdout) {
  const line = stdout.split('\n').find((row) => row.includes('"kind":"summary"'));
  assert.ok(line, `missing summary JSON\n${stdout}`);
  return JSON.parse(line);
}

test('缺少垃圾回收入口时浸泡立刻失败并提示 --expose-gc [AC:daemon-soak-and-parser-fuzz#AC-1]', async () => {
  const result = await runNode([soakScript, '--sessions', '1', '--out', '/tmp/ppeng-soak-should-not-run']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--expose-gc/);
});

test('拒绝把浸泡结果写进 Git 跟踪目录 [AC:daemon-soak-and-parser-fuzz#AC-2]', async () => {
  const result = await runNode([
    '--expose-gc',
    soakScript,
    '--sessions', '1',
    '--out', join(repoRoot, 'scripts/bot-release')
  ]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /git-tracked/);
});

test('25 次会话加 5 次预热的浸泡报告结构完整且文件句柄不泄漏 [AC:daemon-soak-and-parser-fuzz#AC-2] [AC:daemon-soak-and-parser-fuzz#AC-7]', async (t) => {
  const out = createTempDir(t, 'session-leak-soak-');
  const result = await runNode([
    '--expose-gc',
    soakScript,
    '--sessions', '25',
    '--warmup', '5',
    '--sample-every', '5',
    '--record-heap-only',
    '--out', out
  ]);
  assert.equal(result.code, 0, result.stderr);
  const summary = summaryFrom(result.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.sessions, 25);
  assert.equal(summary.warmup, 5);
  assert.equal(summary.rssScope, process.platform === 'linux' ? 'tree' : 'self');
  assert.ok(Math.abs(summary.fdNet) <= 1);
  assert.ok(Math.abs(summary.sqliteUnclosedNet) <= 1);
  assert.equal(typeof summary.heapSlopeBytesPerSession, 'number');
  assert.equal(typeof summary.rssRatio, 'number');
  assert.equal(typeof summary.sqliteCloseCount, 'number');
  const lines = readFileSync(join(out, 'session-leak-soak.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(lines.some((line) => line.kind === 'sample' && line.phase === 'warmup' && typeof line.heapUsed === 'number' && typeof line.fdCount === 'number'));
  assert.equal(lines.at(-1).kind, 'summary');
}, { timeout: 180_000 });

test('重新打开历史库能计时首页，超门槛时失败码为 1 [AC:daemon-soak-and-parser-fuzz#AC-3]', (t) => {
  const dir = createTempDir(t, 'history-cold-');
  const dbPath = join(dir, 'history.sqlite');
  const store = new SqliteStateStore(dbPath);
  store.upsertAgent({ id: 'general', name: 'General', role: 'assistant', instructions: 'x', capabilities: [] });
  const session = store.createSession({ title: 'cold', mode: 'chat', agentId: 'general' });
  for (let n = 1; n <= 60; n += 1) store.appendMessage(session.id, 'user', [{ type: 'text', text: `m${n}` }]);
  store.db.close();
  const cold = measureColdOpenListHistory(dbPath, session.id);
  t.after(() => { try { cold.store.db.close(); } catch { /* already closed */ } });
  assert.equal(cold.messages, 50);
  assert.equal(Number.isFinite(cold.coldOpenListHistoryMs), true);
  assert.ok(cold.coldOpenListHistoryMs >= 0);
  assert.equal(thresholdExitCode(true), 0);
  assert.equal(thresholdExitCode(false), 1);
});

test('夜间工作流可定时或手动跑 200 次浸泡和 60 秒变异，失败上传复现输入 [AC:daemon-soak-and-parser-fuzz#AC-8]', () => {
  const workflow = readFileSync(join(repoRoot, '.github/workflows/soak-fuzz-nightly.yml'), 'utf8');
  assert.match(workflow, /workflow_dispatch/);
  assert.match(workflow, /cron:/);
  assert.match(workflow, /--sessions 200/);
  assert.match(workflow, /--duration-ms 60000/);
  assert.match(workflow, /upload-artifact/);
  assert.match(workflow, /failure\(\)/);
});
