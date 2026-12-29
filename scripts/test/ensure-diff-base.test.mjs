import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { createTempDir } from './helpers/create-temp-dir.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepoWithCommits(root, count) {
  const bare = join(root, 'origin.git');
  const seed = join(root, 'seed');
  mkdirSync(bare, { recursive: true });
  mkdirSync(seed, { recursive: true });
  git(bare, ['init', '--bare', '-b', 'main']);
  git(seed, ['init', '-b', 'main']);
  git(seed, ['config', 'user.email', 'ci@example.test']);
  git(seed, ['config', 'user.name', 'CI Test']);
  git(seed, ['remote', 'add', 'origin', bare]);
  const shas = [];
  for (let i = 1; i <= count; i += 1) {
    mkdirSync(join(seed, 'acceptance'), { recursive: true });
    writeFileSync(join(seed, 'acceptance', `spec-${i}.yaml`), `id: spec-${i}\n`, 'utf8');
    writeFileSync(join(seed, 'file.txt'), `v${i}\n`, 'utf8');
    git(seed, ['add', '.']);
    git(seed, ['commit', '-m', `commit ${i}`]);
    shas.push(git(seed, ['rev-parse', 'HEAD']));
  }
  git(seed, ['push', '-u', 'origin', 'main']);
  return { bare, shas };
}

test('Quick gate uses shallow no-tag checkout with on-demand base fetch and retries transient fetch errors [AC:ci-quick-gate-checkout-resilience#AC-1]', async (t) => {
  const { ensureDiffBase, resolveRequestedBase } = await import('../ci/ensure-diff-base.mjs');

  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const quick = ci.jobs.quick;
  assert.equal(quick['timeout-minutes'], 2);
  const checkout = quick.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.ok(checkout, 'Quick gate must have actions/checkout step');
  assert.equal(checkout.with?.['fetch-depth'], 2);
  assert.equal(checkout.with?.['fetch-tags'], false);
  const baseStep = quick.steps.find((s) => String(s.run ?? '').includes('scripts/ci/ensure-diff-base.mjs'));
  assert.ok(baseStep, 'Quick gate must run ensure-diff-base.mjs after shallow checkout');
  assert.equal(baseStep.env?.CI_PUSH_BEFORE, '${{ github.event.before }}');
  assert.equal(baseStep.env?.CI_PR_BASE_SHA, '${{ github.event.pull_request.base.sha }}');

  assert.equal(resolveRequestedBase({ GITHUB_EVENT_NAME: 'push', CI_PUSH_BEFORE: '0000000000000000000000000000000000000000' }), null);
  assert.equal(resolveRequestedBase({ GITHUB_EVENT_NAME: 'push', CI_PUSH_BEFORE: 'abc1234' }), 'abc1234');
  assert.equal(resolveRequestedBase({ GITHUB_EVENT_NAME: 'pull_request', CI_PR_BASE_SHA: 'def5678' }), 'def5678');

  const dir = createTempDir(t, 'ensure-diff-base-');
  const { bare, shas } = initRepoWithCommits(dir, 5);
  const clone = join(dir, 'shallow');
  git(dir, ['clone', '--depth', '2', '--no-tags', `file://${bare}`, clone]);

  // 1) Parent commit (shas[3]) is already local under depth=2 -> zero fetch needed.
  const alreadyPresent = ensureDiffBase({
    cwd: clone,
    env: { GITHUB_EVENT_NAME: 'push', CI_PUSH_BEFORE: shas[3] },
  });
  assert.equal(alreadyPresent.status, 'present');
  assert.equal(alreadyPresent.base, shas[3]);
  assert.equal(alreadyPresent.attempts, 0);

  // 2) Older commit (shas[0]) is absent under depth=2 -> fetched on demand so diff & git show work locally.
  const fetched = ensureDiffBase({
    cwd: clone,
    env: { GITHUB_EVENT_NAME: 'push', CI_PUSH_BEFORE: shas[0] },
  });
  assert.equal(fetched.status, 'fetched');
  assert.equal(fetched.base, shas[0]);
  assert.equal(fetched.attempts, 1);
  assert.equal(git(clone, ['show', `${shas[0]}:file.txt`]), 'v1');
  assert.match(git(clone, ['diff', '--name-only', shas[0], 'HEAD']), /acceptance\/spec-5\.yaml/);

  // 3) Transient fetch failure retries and succeeds on a later attempt.
  let calls = 0;
  const retried = ensureDiffBase({
    cwd: clone,
    env: { GITHUB_EVENT_NAME: 'pull_request', CI_PR_BASE_SHA: shas[1] },
    maxAttempts: 3,
    retryDelayMs: 0,
    runGit: (cwd, args) => {
      if (args[0] === 'fetch') {
        calls += 1;
        if (calls === 1) return { status: 128, stdout: '', stderr: 'transient timeout' };
      }
      return spawnSync('git', args, { cwd, encoding: 'utf8' });
    },
  });
  assert.equal(retried.status, 'fetched');
  assert.equal(retried.attempts, 2);
  assert.equal(git(clone, ['show', `${shas[1]}:file.txt`]), 'v2');
});

test('Preserve quick result only runs after Bounded quick verification actually executed and job was not cancelled [AC:ci-quick-gate-checkout-resilience#AC-2]', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const steps = ci.jobs.quick.steps;
  const verify = steps.find((s) => String(s.run ?? '').includes('scripts/ci/quick-gate.mjs'));
  const upload = steps.find((s) => s.uses?.startsWith('actions/upload-artifact@') && s.with?.name === 'quick-gate-evidence');
  assert.ok(verify?.id, 'Bounded quick verification must declare a step id');
  assert.ok(upload, 'Quick gate must retain quick-gate-evidence upload step');
  assert.equal(upload.with['if-no-files-found'], 'error');
  const cond = String(upload.if ?? '');
  assert.match(cond, /!cancelled\(\)/);
  assert.match(cond, new RegExp(`steps\\.${verify.id}\\.outcome == 'success'`));
  assert.match(cond, new RegExp(`steps\\.${verify.id}\\.outcome == 'failure'`));
});
