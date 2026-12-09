import { spawn } from 'node:child_process';

/** Each scenario owns its state directory; process generations inside it stay sequential. */
export async function runIndependentScenarios(cases, run, concurrency = 2) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError('Scenario concurrency must be a positive integer');
  if (concurrency > 2) return runPool(cases, run, concurrency);
  const results = [];
  for (let index = 0; index < cases.length; index += concurrency) {
    const pair = await Promise.allSettled(cases.slice(index, index + concurrency).map(run));
    const failed = pair.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    results.push(...pair.map(result => result.value));
  }
  return results;
}

/** Sliding pool: a failure stops new launches, active peers still finish cleanup, then it propagates once. */
async function runPool(cases, run, concurrency) {
  const results = new Array(cases.length);
  let next = 0, failure;
  const worker = async () => {
    while (!failure && next < cases.length) {
      const index = next++;
      try { results[index] = await run(cases[index]); }
      catch (error) { failure ??= { error }; }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(concurrency, cases.length) }, worker));
  if (failure) throw failure.error;
  return results;
}

/**
 * Non-blocking twin of spawnSync for probes that run side by side. The child stays
 * in the caller's process group, so an outer group kill still reaches it, and a
 * deadline sends SIGTERM so the probe can stop its own children.
 */
export function executeProcess(executable, args, { cwd, env, timeoutMs, maxBuffer, killGraceMs = 3000 }) {
  return new Promise(resolve => {
    const output = { stdout: [], stderr: [] }, size = { stdout: 0, stderr: 0 };
    let error, done = false, stopping = false, killTimer;
    const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const fail = reason => {
      error ??= reason;
      if (stopping) return;
      stopping = true;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, killGraceMs);
    };
    const timer = timeoutMs > 0 ? setTimeout(() => fail(Object.assign(new Error(`spawn ${executable} ETIMEDOUT`), { code: 'ETIMEDOUT' })), timeoutMs) : undefined;
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => {
      size[stream] += chunk.length;
      if (size[stream] > maxBuffer) return fail(Object.assign(new Error(`spawn ${executable} ENOBUFS`), { code: 'ENOBUFS' }));
      output[stream].push(chunk);
    });
    const finish = (status, signal) => {
      if (done) return;
      done = true; clearTimeout(timer); clearTimeout(killTimer);
      resolve({ pid: child.pid, status, signal, error, stdout: Buffer.concat(output.stdout).toString('utf8'), stderr: Buffer.concat(output.stderr).toString('utf8') });
    };
    child.once('error', spawnError => { error ??= spawnError; if (!child.pid) finish(null, null); });
    child.once('close', finish);
  });
}
