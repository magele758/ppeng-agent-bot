import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinSkills } from '../dist/skills/builtin-skills.js';
import { runSkillEval } from '../dist/skills/skill-eval.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

test('fast skill-eval contract asserts builtin routing outcomes', async () => {
  const spec = JSON.parse(readFileSync(join(repoRoot, 'scripts/agent-eval/cases/fast/skill-eval-run.json'), 'utf8'));
  assert.equal(spec.checks.bodyEquals['summary.passedCases'], 5);
  assert.equal(spec.checks.bodyEquals['summary.passRate'], 1);
  assert.equal(spec.checks.bodyEquals['summary.top1Precision'], 0.8);
  const summary = await runSkillEval({ skills: builtinSkills, mode: 'hybrid', topK: 5 });
  assert.equal(summary.totalCases, 5);
  assert.equal(summary.passedCases, spec.checks.bodyEquals['summary.passedCases']);
  assert.equal(summary.passRate, spec.checks.bodyEquals['summary.passRate']);
  assert.equal(summary.top1Precision, spec.checks.bodyEquals['summary.top1Precision']);
  const negative = summary.details.find((detail) => detail.testCase.id === 'fixed-negative-unrelated');
  assert.equal(negative.passed, true);
  assert.notEqual(negative.rank, 1);
});
