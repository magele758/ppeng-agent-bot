import test from 'node:test';
import assert from 'node:assert/strict';
import { runParserFuzz } from '../ci/run-parser-fuzz.mjs';

test('五个解析器各 200 次确定性变异不破不变量且总耗时小于 5 秒 [AC:daemon-soak-and-parser-fuzz#AC-5]', async () => {
  const result = await runParserFuzz({ seed: 0xC0FFEE, iterations: 200 });
  assert.equal(result.ok, true, JSON.stringify(result.repro ?? result));
  assert.equal(result.rounds, 200);
  assert.ok(result.elapsedMs < 5000, `elapsed ${result.elapsedMs}ms`);
});
