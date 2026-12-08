/** Offline evidence audit. Never changes the suite, recorded calls, or grades. */
import { isDeepStrictEqual } from 'node:util';
import { gradeTask } from './quality.mjs';
import { computeDirectionalRegret, isInfraError } from './regret-diff.mjs';

function firstToolMismatch(expected, calls) {
  for (const [index, step] of (expected.toolPrefix ?? []).entries()) {
    const actual = calls[index] ?? null;
    const differs = Object.entries(step).some(([key, value]) => !isDeepStrictEqual(actual?.[key], value));
    if (differs) return { index, expected: step, actual };
  }
  return null;
}

function classification(trial, grade) {
  const sameLabels = isDeepStrictEqual([...(trial.failures ?? [])].sort(), [...grade.failures].sort());
  if (trial.pass !== grade.pass || !sameLabels) return 'grading_discrepancy';
  const harnessFailure = grade.failures.some(label => ['tools not offered', 'transcript invariants'].includes(label));
  if (trial.infrastructureError || trial.error || harnessFailure) return 'infrastructure';
  return grade.pass ? 'pass' : 'model_execution';
}

export function auditTrial(task, trial) {
  const grade = gradeTask(task, trial);
  const answerFailures = new Set(['exact final answer', 'JSON final answer', 'invalid JSON final answer']);
  const hasAnswerOracle = Object.hasOwn(task.expected, 'exact') || Object.hasOwn(task.expected, 'json');
  return {
    classification: classification(trial, grade),
    pass: grade.pass,
    failures: grade.failures,
    finalAnswerCorrect: hasAnswerOracle ? !grade.failures.some(failure => answerFailures.has(failure)) : null,
    firstToolMismatch: firstToolMismatch(task.expected, trial.toolCalls ?? []),
  };
}

function taskIdOf(trial, task) {
  return trial.taskId ?? trial.caseId ?? task?.id ?? null;
}

/** Classify one recorded trial. Infrastructure noise is `infra_error`, not a model miss. */
export function auditSessionTrial(trial, task) {
  const taskId = taskIdOf(trial, task);
  const trialIndex = trial.trial ?? null;
  if (isInfraError(trial)) {
    return { taskId, trial: trialIndex, classification: 'infra_error', pass: false, failures: [...(trial.failures ?? [])], infraError: true };
  }
  if (task) return { taskId, trial: trialIndex, ...auditTrial(task, trial) };
  const failures = [...(trial.failures ?? [])];
  const harnessFailure = failures.some(label => label === 'tools not offered' || label === 'transcript invariants');
  let classification = 'model_execution';
  if (trial.pass === true && failures.length === 0) classification = 'pass';
  else if (trial.pass === true) classification = 'grading_discrepancy';
  else if (harnessFailure) classification = 'infrastructure';
  return { taskId, trial: trialIndex, classification, pass: trial.pass === true, failures };
}

/** Pair baseline and candidate trials: per-trial class plus directional regret. */
export function auditPairedRegret(baselineTrials, candidateTrials, tasksById) {
  const lookup = trial => {
    if (!tasksById) return undefined;
    const id = taskIdOf(trial);
    return tasksById.get?.(id) ?? tasksById[id];
  };
  return {
    ...computeDirectionalRegret({ baselineTrials, candidateTrials }),
    sessionAudits: {
      baseline: (baselineTrials ?? []).map(trial => auditSessionTrial(trial, lookup(trial))),
      candidate: (candidateTrials ?? []).map(trial => auditSessionTrial(trial, lookup(trial))),
    },
  };
}
