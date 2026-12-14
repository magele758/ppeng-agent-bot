export const MAX_PAIRED_CONCURRENCY = 16;

function arrayLength(value, fallback = 0) {
  return Array.isArray(value) ? value.length : fallback;
}

/** Deterministic static complexity estimate so multi-turn/multi-tool tasks start early. */
export function taskScheduleWeight(task) {
  const turns = arrayLength(task?.turns, 1);
  const toolSteps = Math.max(
    arrayLength(task?.expected?.toolPrefix),
    arrayLength(task?.expected?.requiredTools),
  );
  const retries = task?.transientFailures ? Object.keys(task.transientFailures).length : 0;
  const contextBonus = task?.contextSeed ? 2 : 0;
  return turns * 2 + toolSteps + retries + contextBonus;
}

function buildPairedQueue(suite, trials) {
  const order = suite
    .map((task, index) => ({ index, weight: taskScheduleWeight(task) }))
    .sort((a, b) => (b.weight - a.weight) || (a.index - b.index));
  const pairs = [];
  for (const { index } of order) {
    for (let trial = 0; trial < trials; trial++) {
      pairs.push({ trial, index });
    }
  }
  return pairs;
}

/**
 * One lane executes both variants of a (task, trial) pair sequentially in alternating order.
 * All (task, trial) pairs share one bounded queue ordered heaviest-first so slow stragglers
 * in one repetition never block idle lanes from advancing to subsequent repetitions.
 */
export async function runPairedTasks(suite, { trials, concurrency = 1, baselineOnly = false }, run) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_PAIRED_CONCURRENCY) {
    throw Error(`concurrency must be 1..${MAX_PAIRED_CONCURRENCY}`);
  }
  const pairs = buildPairedQueue(suite, trials);
  let next = 0;
  const lanes = Array.from({ length: Math.min(concurrency, pairs.length) }, async () => {
    while (next < pairs.length) {
      const { trial, index } = pairs[next++];
      const labels = baselineOnly
        ? ['baseline']
        : (trial + index) % 2
          ? ['candidate', 'baseline']
          : ['baseline', 'candidate'];
      for (const label of labels) await run(suite[index], trial, label);
    }
  });
  // Do not clean up other active workers if a lane fails.
  const results = await Promise.allSettled(lanes);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}
