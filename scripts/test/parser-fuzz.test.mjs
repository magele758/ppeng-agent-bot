import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveFuzzSeed, runParserFuzz } from '../ci/run-parser-fuzz.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const CLI = fileURLToPath(new URL('../ci/run-parser-fuzz.mjs', import.meta.url));

function checksModule(t, body) {
  const file = join(createTempDir(t, 'parser-fuzz-checks-'), 'checks.mjs');
  writeFileSync(file, `export default {\n${body}\n};\n`);
  return pathToFileURL(file).href;
}

test('五个解析器各 200 次确定性变异不破不变量且总耗时小于 5 秒 [AC:daemon-soak-and-parser-fuzz#AC-5]', async () => {
  const result = await runParserFuzz({ seed: 0xC0FFEE, iterations: 200 });
  assert.equal(result.ok, true, JSON.stringify(result.repro ?? result));
  assert.equal(result.rounds, 200);
  assert.ok(result.elapsedMs < 5000, `elapsed ${result.elapsedMs}ms`);
});

test('同一种子重放出同一轮同一输入，换种子得到不同输入 [AC:daemon-soak-and-parser-fuzz#AC-5]', async (t) => {
  const module = checksModule(t, `  renderMarkdown(input) {
    return input.length > 60 ? { ok: false, parser: 'renderMarkdown', input, error: 'long input' } : { ok: true };
  }`);
  const [first, replay, other] = await Promise.all(
    [7, 7, 8].map((seed) => runParserFuzz({ seed, iterations: 5000, checksModule: module })),
  );
  assert.equal(first.ok, false);
  assert.equal(first.repro.seed, 7);
  assert.deepEqual(replay.repro, first.repro);
  assert.equal(other.ok, false);
  assert.notEqual(other.repro.input, first.repro.input);
});

test('解析器同步死循环时 worker 被强制终止并留下可重放的输入 [AC:daemon-soak-and-parser-fuzz#AC-5]', { timeout: 60_000 }, async (t) => {
  const module = checksModule(t, `  matchCommandHardline(command) {
    while (command === 'rm -rf /') { /* never yields */ }
    return { ok: true };
  }`);
  const reproPath = join(createTempDir(t, 'parser-fuzz-repro-'), 'nested', 'repro.json');
  // durationMs alone could never stop this: the loop does not return to the deadline check.
  const [hung, replay] = await Promise.all([
    runParserFuzz({ seed: 42, durationMs: 60_000, checksModule: module, reproPath }),
    runParserFuzz({ seed: 42, iterations: 100_000, checksModule: module }),
  ]);
  assert.equal(hung.ok, false);
  assert.equal(hung.repro.parser, 'matchCommandHardline');
  assert.equal(hung.repro.input, 'rm -rf /');
  assert.match(hung.repro.error, /hung > 1000ms, worker terminated/);
  assert.ok(hung.elapsedMs < 30_000, `elapsed ${hung.elapsedMs}ms`);
  assert.deepEqual(replay.repro, hung.repro);
  assert.deepEqual(JSON.parse(readFileSync(reproPath, 'utf8')), hung.repro);
});

test('worker 在解析途中退出算失败，加载不起来则直接报错', async (t) => {
  const exits = await runParserFuzz({ checksModule: checksModule(t, '  feedSseBuffer() { process.exit(3); }') });
  assert.equal(exits.ok, false);
  assert.equal(exits.repro.parser, 'feedSseBuffer');
  assert.match(exits.repro.error, /exited with code 3/);
  await assert.rejects(runParserFuzz({ checksModule: checksModule(t, '  not valid js') }), /worker did not start/);
});

test('显式种子原样使用，省略时取运行编号或当前时间', () => {
  assert.equal(resolveFuzzSeed('20261218', { runId: '99', now: 5 }), 20261218);
  assert.equal(resolveFuzzSeed('0', { runId: '99', now: 5 }), 0);
  assert.equal(resolveFuzzSeed('12345678901'), 12345678901 >>> 0);
  assert.equal(resolveFuzzSeed(undefined, { runId: '12345678901', now: 5 }), 12345678901 >>> 0);
  assert.equal(resolveFuzzSeed(undefined, { runId: '', now: 1_798_000_000_000 }), 1_798_000_000_000 >>> 0);
  for (const bad of ['', 'abc', '-1', '1.5']) assert.throws(() => resolveFuzzSeed(bad), /--seed must be/);
});

test('命令行省略 --seed 时先打印所用种子，夜间工作流每次运行换种子', () => {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', CLI, '--iterations', '5'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_RUN_ID: '12345678901' },
  });
  assert.equal(result.status, 0, result.stderr);
  const seed = 12345678901 >>> 0;
  assert.match(result.stderr, new RegExp(`\\[parser-fuzz\\] seed ${seed};`));
  assert.equal(JSON.parse(result.stdout).seed, seed);
  const workflow = readFileSync(new URL('../../.github/workflows/soak-fuzz-nightly.yml', import.meta.url), 'utf8');
  assert.match(workflow, /run-parser-fuzz\.mjs --duration-ms 60000 --seed \$\{\{ github\.run_id \}\}/);
});
