import test from 'node:test';
import assert from 'node:assert/strict';
import { compareAgainstBaseline, filterIqrOutliers } from '../lab-performance/iqr-baseline.mjs';

test('样本不足 5 个时拒绝做 IQR [AC:daemon-soak-and-parser-fuzz#AC-4]', () => {
  assert.throws(() => filterIqrOutliers([1, 2, 3, 4]), /IQR/);
  assert.throws(() => filterIqrOutliers([1, 2, 3, 4]), /5/);
  assert.throws(() => filterIqrOutliers([]), /IQR/);
});

test('四分位距滤掉离群点后取中位数 [AC:daemon-soak-and-parser-fuzz#AC-4]', () => {
  assert.equal(filterIqrOutliers([1, 1, 1, 1, 100]), 1);
  assert.equal(filterIqrOutliers([1, 2, 3, 4, 5]), 3);
});

test('和基线比较默认容差是 15% [AC:daemon-soak-and-parser-fuzz#AC-4]', () => {
  assert.equal(compareAgainstBaseline(100, 100).ok, true);
  assert.equal(compareAgainstBaseline(110, 100).ok, true);
  assert.equal(compareAgainstBaseline(115, 100).ok, true);
  assert.equal(compareAgainstBaseline(120, 100).ok, false);
  assert.equal(compareAgainstBaseline(110, 100, 0.05).ok, false);
  assert.equal(compareAgainstBaseline(115, 100).tolerance, 0.15);
  const missing = compareAgainstBaseline(1, Number.NaN);
  assert.equal(missing.ok, false);
  assert.equal(missing.ratio, null);
});
