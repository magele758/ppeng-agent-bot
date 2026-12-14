import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pairedRunner from '../agent-eval/paired-runner.mjs';
import { DEFAULT_POLICY } from '../agent-eval/quality.mjs';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('slow trial-0 straggler does not stall idle lanes from starting trial 1 and keeps strict per-pair alternation [AC:eval-paired-throughput#AC-1]', async () => {
  const suite = [{ id: 'slow' }, { id: 'fast' }];
  let releaseSlow;
  const slowGate = new Promise((resolveGate) => { releaseSlow = resolveGate; });
  const events = [];
  let fastTrial1Seen = false;

  const done = pairedRunner.runPairedTasks(suite, { trials: 2, concurrency: 2 }, async (task, trial, label) => {
    events.push({ event: 'start', id: task.id, trial, label });
    if (task.id === 'slow' && trial === 0 && label === 'baseline') {
      await slowGate;
    } else {
      await new Promise((r) => setTimeout(r, 2));
      if (task.id === 'fast' && trial === 1) {
        fastTrial1Seen = true;
        releaseSlow();
      }
    }
    events.push({ event: 'end', id: task.id, trial, label });
  });

  await Promise.race([
    done,
    new Promise((_, reject) => setTimeout(() => {
      releaseSlow?.();
      reject(new Error('inter-trial barrier deadlocked while waiting for slow trial-0 task'));
    }, 1500)),
  ]);

  assert.equal(fastTrial1Seen, true, 'idle lane should advance to trial 1 without waiting for slow trial-0 straggler');
  for (let trial = 0; trial < 2; trial++) {
    for (let index = 0; index < suite.length; index++) {
      const id = suite[index].id;
      const starts = events.filter((e) => e.event === 'start' && e.id === id && e.trial === trial).map((e) => e.label);
      const ends = events.filter((e) => e.event === 'end' && e.id === id && e.trial === trial).map((e) => e.label);
      const expected = (trial + index) % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate'];
      assert.deepEqual(starts, expected);
      assert.deepEqual(ends, expected);
      const firstEnd = events.findIndex((e) => e.event === 'end' && e.id === id && e.trial === trial && e.label === expected[0]);
      const secondStart = events.findIndex((e) => e.event === 'start' && e.id === id && e.trial === trial && e.label === expected[1]);
      assert.ok(firstEnd >= 0 && secondStart > firstEnd, `${id}#${trial} variants must run sequentially`);
    }
  }
});

test('heavier multi-turn and multi-tool tasks are scheduled ahead of lightweight tasks across trials [AC:eval-paired-throughput#AC-2]', async () => {
  const suite = [
    { id: 'light-0', turns: ['reply OK'], expected: { exact: 'OK' } },
    { id: 'medium-1', turns: ['lookup and save'], expected: { exact: 'OK', toolPrefix: [{ name: 'a' }, { name: 'b' }] } },
    { id: 'heavy-2', turns: ['turn 1', 'turn 2'], contextSeed: { compact: true }, expected: { exact: 'OK', toolPrefix: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] } },
  ];
  const launchOrder = [];
  await pairedRunner.runPairedTasks(suite, { trials: 2, concurrency: 1 }, async (task, trial, label) => {
    launchOrder.push(`${task.id}#${trial}:${label}`);
  });

  // Heavy task trials launch first, medium second, light last; original index governs alternation.
  assert.deepEqual(launchOrder, [
    'heavy-2#0:baseline', 'heavy-2#0:candidate',
    'heavy-2#1:candidate', 'heavy-2#1:baseline',
    'medium-1#0:candidate', 'medium-1#0:baseline',
    'medium-1#1:baseline', 'medium-1#1:candidate',
    'light-0#0:baseline', 'light-0#0:candidate',
    'light-0#1:candidate', 'light-0#1:baseline',
  ]);
});

test('bounded concurrency ceiling supports up to 16 and compare.mjs honors --concurrency [AC:eval-paired-throughput#AC-3]', { timeout: 30_000 }, async (t) => {
  assert.equal(pairedRunner.MAX_PAIRED_CONCURRENCY, 16);
  const suite = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}` }));
  let active = 0;
  let peak = 0;
  await pairedRunner.runPairedTasks(suite, { trials: 1, concurrency: 12 }, async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
  });
  assert.equal(peak, 12);

  for (const invalid of [0, -1, 1.5, 17, 50]) {
    await assert.rejects(() => pairedRunner.runPairedTasks(suite, { trials: 1, concurrency: invalid }, async () => {}));
  }

  const dir = createTempDir(t, 'eval-concurrency-cli-');
  const tasks = join(dir, 'tasks.json');
  const config = join(dir, 'experiment.json');
  const out = join(dir, 'out');
  writeFileSync(tasks, JSON.stringify([
    { id: 'c1', category: 'format', turns: ['Reply OK'], expected: { exact: 'OK' }, script: [{ text: 'OK' }] },
    { id: 'c2', category: 'format', turns: ['Reply OK'], expected: { exact: 'OK' }, script: [{ text: 'OK' }] },
  ]));
  writeFileSync(config, JSON.stringify({
    suite: tasks,
    trials: 1,
    concurrency: 1,
    baseline: { repoRoot: root },
    candidate: { repoRoot: root },
    model: { provider: 'openai-compatible' },
    policy: { maxLatencyRatio: 100 },
    limits: { timeoutMs: 10_000 },
  }));

  const okRun = spawnSync(process.execPath, [
    'scripts/agent-eval/compare.mjs', '--config', config, '--simulation', '--concurrency', '8', '--out', out,
  ], { cwd: root, env: sanitizeScriptEnv(), encoding: 'utf8', timeout: 25_000 });
  assert.equal(okRun.status, 0, okRun.stderr + okRun.stdout);
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.concurrency, 8);

  const badRun = spawnSync(process.execPath, [
    'scripts/agent-eval/compare.mjs', '--config', config, '--simulation', '--concurrency', '17', '--out', join(dir, 'bad'),
  ], { cwd: root, env: sanitizeScriptEnv(), encoding: 'utf8', timeout: 15_000 });
  assert.notEqual(badRun.status, 0);
});

test('session experiment configs use bounded high concurrency without weakening trials or policy [AC:eval-paired-throughput#AC-4]', () => {
  for (const name of ['session-regression.json', 'session-capability.json']) {
    const cfg = JSON.parse(readFileSync(join(root, 'scripts/agent-eval/experiments', name), 'utf8'));
    assert.ok(Number.isInteger(cfg.concurrency) && cfg.concurrency >= 8 && cfg.concurrency <= 16, `${name} concurrency=${cfg.concurrency}`);
    assert.equal(cfg.trials, 3, `${name} trials`);
    assert.deepEqual(cfg.policy, DEFAULT_POLICY, `${name} policy must match DEFAULT_POLICY`);
    assert.equal(cfg.baseline.daemonControl.tool_exposure_settings.mode, 'full');
    assert.equal(cfg.candidate.daemonControl.tool_exposure_settings.mode, 'full');
  }
  const starter = JSON.parse(readFileSync(join(root, 'scripts/agent-eval/experiments/starter.json'), 'utf8'));
  assert.ok(Number.isInteger(starter.concurrency) && starter.concurrency >= 4 && starter.concurrency <= 16);
  assert.deepEqual(starter.policy, DEFAULT_POLICY);
});
