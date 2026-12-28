// Longest-processing-time-first unit sharding. Deterministic and disjoint: the same
// file list and weights always produce the same partition on every shard runner.
import os from 'node:os';

export const KNOWN_SLOW_MS = {
  // Unit lane on 4-vCPU GitHub-hosted runners (measured wall time).
  'scripts/test/mutation-schemata.test.mjs': 73900,
  'scripts/test/ci-partition-env-sealing.test.mjs': 59800,
  'scripts/test/bot-http-soak-faults.test.mjs': 55000,
  'scripts/test/ci-10x-sharding.test.mjs': 51600,
  'scripts/test/bot-http-soak-harness.test.mjs': 47000,
  'scripts/test/pnpm-dev-start.test.mjs': 32900,
  'scripts/test/eval-directional-regret.test.mjs': 26300,
  'scripts/test/ci-flake-health-deflake.test.mjs': 24500,
  'scripts/test/core-unit-scope.test.mjs': 21300,
  'scripts/test/harness-quality.test.mjs': 19700,
  'scripts/test/bot-migration-rollback.test.mjs': 15600,
  'packages/core/test/fd-lock.test.js': 12500,
  'scripts/test/release-workflow-policy.test.mjs': 11600,
  'scripts/test/ci-parallel-validation.test.mjs': 11100,
  'scripts/test/ci-10x-formal.test.mjs': 9400,
  'packages/core/test/routine-strict-precheck.test.js': 15800,
  'packages/core/test/routine-precheck.test.js': 15700,
  'scripts/test/sse-disconnect.test.mjs': 8800,
  'scripts/prd/prd-catalog-concurrency.test.mjs': 8700,
  'scripts/test/playwright-flaky-gate.test.mjs': 7700,
  'packages/core/test/bot-forever-chat.test.js': 8600,
  'packages/core/test/cancel-all-sessions.test.js': 8600,
  'packages/core/test/steer-tool-continuity.test.js': 9300,
  'scripts/test/dev-lab-process-cleanup.test.mjs': 7000,
  'scripts/test/dev-hooks.test.mjs': 6800,
  'packages/core/test/runtime.test.js': 6500,
  'apps/daemon/test/composer-hint.test.ts': 6000,
  'packages/core/test/model-fallback.test.js': 3000,
  'packages/core/test/upstream-replay.test.js': 3000,
  'packages/core/test/bot-goal-live-chain.test.js': 3000,
  // Ubuntu CI timings (previous 14-28s entries were polluted by host ~/.agents scans).
  'packages/core/test/bypass-skill-write.test.js': 1800,
  'packages/core/test/bot-scoped-skills.test.js': 1600,
  'packages/core/test/daydream-runtime.test.js': 1200,
  'packages/core/test/skill-capture-http.test.js': 500,
  // Formal lane. concurrency-verification is runtime-only after AC-13 moved out.
  'scripts/test/session-multiprocess-concurrency-verification.test.mjs': 228500,
  'scripts/test/session-lifecycle-verification.test.mjs': 119300,
  'scripts/test/session-restart-recovery-verification.test.mjs': 102900,
  'scripts/test/session-multiprocess-state-consistency.test.mjs': 64100,
  'scripts/test/session-multiprocess-concurrency-mutations-verification.test.mjs': 35000,
  'scripts/test/session-restart-recovery-fix.test.mjs': 19600,
  'scripts/test/tool-call-pairing-verification.test.mjs': 4000
};

export const DEFAULT_WEIGHT_MS = 500;

const weightOf = (file, weights) => {
  const w = weights?.[file];
  return Number.isFinite(w) && w >= 0 ? w : DEFAULT_WEIGHT_MS;
};

export function orderLongestFirst(files, weights = KNOWN_SLOW_MS) {
  return [...files].sort((a, b) => weightOf(b, weights) - weightOf(a, weights) || (a < b ? -1 : a > b ? 1 : 0));
}

export function parseShardSpec(raw) {
  const match = /^(\d+)\/(\d+)$/.exec(String(raw ?? '').trim());
  if (!match) throw new Error(`Invalid shard "${raw}": expected k/N with positive integers`);
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || count < 1 || index > count) {
    throw new Error(`Invalid shard "${raw}": require 1 <= k <= N`);
  }
  return { index, count };
}

function validateShard(files, shard) {
  const { index, count } = shard ?? {};
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || count < 1 || index > count) {
    throw new Error(`Invalid shard ${JSON.stringify(shard)}: require 1 <= index <= count`);
  }
  if (new Set(files).size !== files.length) throw new Error('Duplicate files in shard input');
  return { index, count };
}

function seedTotals(count, initialTotals) {
  if (!initialTotals) return new Array(count).fill(0);
  if (!Array.isArray(initialTotals) || initialTotals.length !== count) {
    throw new Error(`Invalid initialTotals: expected array of length ${count}`);
  }
  return initialTotals.map((value) => (Number.isFinite(value) && value >= 0 ? value : 0));
}

function assignLpt(files, buckets, totals, weights) {
  for (const file of orderLongestFirst(files, weights)) {
    let best = 0;
    for (let i = 1; i < totals.length; i++) if (totals[i] < totals[best]) best = i;
    buckets[best].push(file);
    totals[best] += weightOf(file, weights);
  }
}

export function shardFilesLpt(files, shard, weights = KNOWN_SLOW_MS, initialTotals) {
  const { index, count } = validateShard(files, shard);
  const totals = seedTotals(count, initialTotals);
  const buckets = Array.from({ length: count }, () => []);
  assignLpt(files, buckets, totals, weights);
  return orderLongestFirst(buckets[index - 1], weights);
}

const isInProcessPackageTest = (file) => file.startsWith('packages/') || file.startsWith('apps/');

/**
 * Lane-aware LPT sharding. For sharded formal lanes, spreads in-process package/app tests
 * one per shard per round so every shard records real repo V8 coverage in addition to
 * child-process verifier evidence.
 */
export function shardLaneFiles(lane, files, shard, weights = KNOWN_SLOW_MS) {
  const { index, count } = validateShard(files, shard);
  if (lane !== 'formal' || count === 1) return shardFilesLpt(files, shard, weights);
  const inProcess = files.filter(isInProcessPackageTest);
  const rest = files.filter((file) => !isInProcessPackageTest(file));
  const totals = new Array(count).fill(0);
  const buckets = Array.from({ length: count }, () => []);
  assignLpt(rest, buckets, totals, weights);
  const sortedInProcess = orderLongestFirst(inProcess, weights);
  for (let offset = 0; offset < sortedInProcess.length; offset += count) {
    const order = Array.from({ length: count }, (_, i) => i).sort((a, b) => totals[a] - totals[b] || a - b);
    const batch = sortedInProcess.slice(offset, offset + count);
    for (let j = 0; j < batch.length; j++) {
      const target = order[j];
      buckets[target].push(batch[j]);
      totals[target] += weightOf(batch[j], weights);
    }
  }
  return orderLongestFirst(buckets[index - 1], weights);
}

export function defaultTestConcurrency(override) {
  const n = typeof override === 'string' && /^\d+$/.test(override.trim()) ? Number(override) : override;
  if (Number.isSafeInteger(n) && n > 0) return n;
  return Math.max(2, Math.min(6, os.availableParallelism()));
}
