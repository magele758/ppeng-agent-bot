import test from 'node:test';
import assert from 'node:assert/strict';
import { decideFromGitHub, shouldRunFullValidation } from '../ci/full-validation-should-run.mjs';

test('non-schedule events always run full validation [AC:ci-fast-and-bihourly-gates#AC-11]', () => {
  assert.equal(shouldRunFullValidation({ eventName: 'push', sha: 'abc' }).should_run, true);
  assert.equal(shouldRunFullValidation({ eventName: 'workflow_dispatch', sha: 'abc' }).should_run, true);
});

test('schedule skips when the same SHA already has a green push or executed schedule run [AC:ci-fast-and-bihourly-gates#AC-3]', () => {
  const skipPush = shouldRunFullValidation({
    eventName: 'schedule',
    sha: 'sha1',
    runs: [{ id: 10, head_sha: 'sha1', event: 'push', status: 'completed', conclusion: 'success' }],
  });
  assert.equal(skipPush.should_run, false);
  assert.equal(skipPush.matched_run_id, '10');

  const skipSched = shouldRunFullValidation({
    eventName: 'schedule',
    sha: 'sha1',
    runs: [{ id: 11, head_sha: 'sha1', event: 'schedule', status: 'completed', conclusion: 'success', release_gate_ran: true }],
  });
  assert.equal(skipSched.should_run, false);
});

test('schedule runs when previous run was skipped, failed, or for another SHA [AC:ci-fast-and-bihourly-gates#AC-3]', () => {
  const runs = [
    { id: 1, head_sha: 'other', event: 'push', status: 'completed', conclusion: 'success' },
    { id: 2, head_sha: 'sha1', event: 'push', status: 'completed', conclusion: 'failure' },
    { id: 3, head_sha: 'sha1', event: 'schedule', status: 'completed', conclusion: 'success', release_gate_ran: false },
  ];
  assert.equal(shouldRunFullValidation({ eventName: 'schedule', sha: 'sha1', runs }).should_run, true);
});

test('decideFromGitHub fails open on API errors and checks scheduled job conclusions', async () => {
  const fallback = await decideFromGitHub({
    eventName: 'schedule',
    sha: 'sha1',
    repository: 'o/r',
    fetchImpl: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(fallback.should_run, true);
  assert.match(fallback.reason, /api_fallback/);

  const skippedOnly = await decideFromGitHub({
    eventName: 'schedule',
    sha: 'sha1',
    repository: 'o/r',
    fetchImpl: async (url) => {
      if (url.includes('/jobs')) return { jobs: [{ name: 'Release gate / Main release gate', conclusion: 'skipped' }] };
      return { workflow_runs: [{ id: 42, head_sha: 'sha1', event: 'schedule', status: 'completed', conclusion: 'success' }] };
    },
  });
  assert.equal(skippedOnly.should_run, true);
});
