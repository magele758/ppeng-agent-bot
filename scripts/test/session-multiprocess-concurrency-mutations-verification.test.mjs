import test from 'node:test';
import assert from 'node:assert/strict';

const lib = () => import('../formal/concurrency-verifier.mjs');

test('three real source faults add new failures and restore [AC:session-multiprocess-concurrency-verification#AC-13]', async () => {
  const r=await (await lib()).verifyConcurrencyMutations();
  assert.equal(r.status,'pass',JSON.stringify(r)); assert.equal(r.restored,true);
  assert.deepEqual(r.mutants.map(m=>m.name),['ownership','stale','approval']);
  assert.ok(r.mutants.every(m=>m.loaded && m.killed && m.counterexample && m.before!==m.after && m.sourceUnchanged));
});
