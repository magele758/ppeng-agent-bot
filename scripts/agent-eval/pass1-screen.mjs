import { isAuditInfraFailure } from './regret-diff.mjs';

function taskIdsAtScore(input, target) {
  const ids = new Set();
  const records = Array.isArray(input);
  const entries = records || input instanceof Map ? input.entries() : Object.entries(input);
  for (const [key, result] of entries) {
    const id = records ? result?.taskId ?? result?.caseId ?? result?.id : key;
    if (id == null || id === '') continue;
    // Never substitute a later trial for a missing or failed first attempt.
    let score = result;
    if (result && typeof result === 'object') {
      if (result.trial !== undefined && result.trial !== 0) continue;
      if (isAuditInfraFailure(result)) continue;
      score = result.score ?? result.pass;
    }
    if (score === target || score === Boolean(target)) ids.add(id);
  }
  return ids;
}

/** RSIBench B.3: gains cannot offset tasks that went from 1 to 0. */
export function screenPass1(incumbentPass1, candidatePass1, { maxDrops = 3 } = {}) {
  const wins = taskIdsAtScore(incumbentPass1, 1);
  const losses = taskIdsAtScore(candidatePass1, 0);
  const droppedTaskIds = [];
  for (const id of wins) {
    if (losses.has(id)) droppedTaskIds.push(id);
  }
  droppedTaskIds.sort();
  const dropCount = droppedTaskIds.length;
  const result = { passed: dropCount < maxDrops, droppedTaskIds, dropCount };
  if (!result.passed) result.reason = 'pass1_screening_failure';
  return result;
}
