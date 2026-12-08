/** Paired directional regret. Infrastructure noise never enters obedience rates.

Obedience is pass-all on the non-infra trials of a task (or of one criterion):
1 only when every gradable trial passed. A 3/3→2/3 drop is a 1→0 reliability
regression, priority 2, above a persistent 0→0 gap at priority 1.

Harness and upstream failures share one classifier with the offline audit.
A product turn or model step timeout stays a model failure when the trial is
not flagged as infrastructure. Tasks with no gradable side are unpaired,
not infrastructure errors.
*/
const HARNESS_LABELS = new Set([
  'tools not offered',
  'unoffered tool',
  'broken transcript pairing',
  'transcript invariants',
  'infrastructure failure',
]);

function trialTexts(trial) {
  const parts = [];
  if (typeof trial.error === 'string') parts.push(trial.error);
  if (typeof trial.reason === 'string') parts.push(trial.reason);
  if (Array.isArray(trial.failures)) {
    for (const label of trial.failures) if (typeof label === 'string') parts.push(label);
  }
  return parts;
}

function isProductExecutionTimeout(trial) {
  if (trial.infrastructureError === true || trial.infraError === true) return false;
  return /\bturn timeout\b|\bmodel step timeout\b|\bstep timeout\b/i.test(trialTexts(trial).join('\n'));
}

/** Deterministic harness/upstream classification shared with failure-audit.mjs. */
export function isInfraOrHarnessFailure(trial) {
  if (!trial || typeof trial !== 'object') return false;
  if (trial.infrastructureError === true || trial.infraError === true) return true;
  if (trial.classification === 'infra_error' || trial.classification === 'infrastructure') return true;
  const labels = Array.isArray(trial.failures) ? trial.failures : [];
  if (labels.some(label => typeof label === 'string' && HARNESS_LABELS.has(label))) return true;
  const blob = trialTexts(trial).join('\n');
  if (/tools not offered|unoffered tool|broken transcript pairing|transcript invariants/i.test(blob)) return true;
  if (/daemon crash|setup crash|worker failed|cannot find module|requires explicit|outside configured model origin/i.test(blob)) return true;
  if (/fetch failed|\bECONN\w*|\bENOTFOUND\b|\bEAI_AGAIN\b|\bHTTP[\s/]*(?:429|5\d\d)\b|\b429\b|\bstatus(?:Code)?[\s:=]+(?:429|5\d\d)\b/i.test(blob)) return true;
  if (isProductExecutionTimeout(trial)) return false;
  if (trial.infrastructureError === false || trial.infraError === false) return false;
  return /timeout|timed out/i.test(blob);
}

export const isInfraError = isInfraOrHarnessFailure;

function taskIdOf(trial) {
  return trial.taskId ?? trial.caseId ?? trial.id ?? 'unknown';
}

function infraReason(trial) {
  const blob = trialTexts(trial).join('\n');
  if (/tools not offered|unoffered tool/i.test(blob)) return 'tools_not_offered';
  if (/broken transcript pairing|transcript invariants/i.test(blob)) return 'broken_transcript';
  if (/daemon crash|setup crash|worker failed|cannot find module|requires explicit|outside configured model origin/i.test(blob)) return 'daemon_crash';
  if (/fetch failed|\bECONN\w*|\bENOTFOUND\b|\bEAI_AGAIN\b|\bHTTP[\s/]*(?:429|5\d\d)\b|\b429\b|\bstatus(?:Code)?[\s:=]+(?:429|5\d\d)\b/i.test(blob)) return 'upstream';
  if (/timeout|timed out/i.test(blob) && !isProductExecutionTimeout(trial)) return 'timeout';
  return 'infra_error';
}

function groupByTask(trials) {
  const groups = new Map();
  for (const trial of trials ?? []) {
    const taskId = taskIdOf(trial);
    if (!groups.has(taskId)) groups.set(taskId, []);
    groups.get(taskId).push(trial);
  }
  return groups;
}

function obedience(flags) {
  if (!flags.length) return null;
  const passed = flags.filter(Boolean).length;
  const total = flags.length;
  return { passed, total, rate: passed / total, obey: passed === total ? 1 : 0 };
}

function trialObedience(trials) {
  return obedience(trials.filter(trial => !isInfraOrHarnessFailure(trial)).map(trial => trial.pass === true));
}

function criterionFlags(trials, criterionId) {
  const flags = [];
  for (const trial of trials) {
    if (isInfraOrHarnessFailure(trial)) continue;
    const rows = (trial.criteria ?? []).filter(row => row?.criterionId === criterionId);
    if (!rows.length) continue;
    flags.push(rows.every(row => row.passed === true));
  }
  return obedience(flags);
}

function criterionIds(left, right) {
  const ids = new Set();
  for (const trial of [...left, ...right]) {
    if (isInfraOrHarnessFailure(trial)) continue;
    for (const row of trial.criteria ?? []) if (typeof row?.criterionId === 'string') ids.add(row.criterionId);
  }
  return [...ids].sort();
}

function scorePair(before, after, identity) {
  const deltaHurt = Math.max(0, before.obey - after.obey);
  const deltaGap = Math.max(0, 1 - after.obey);
  const priority = deltaHurt + deltaGap;
  let bucket = 'gap';
  if (deltaHurt > 0) bucket = 'regression';
  else if (before.obey === 1 && after.obey === 1) bucket = 'mastered';
  else if (before.obey < 1 && after.obey === 1) bucket = 'solved';
  return {
    ...identity,
    obeyBefore: before.obey,
    obeyAfter: after.obey,
    deltaHurt,
    deltaGap,
    priority,
    passedBefore: before.passed,
    passedAfter: after.passed,
    trialsBefore: before.total,
    trialsAfter: after.total,
    rateBefore: before.rate,
    rateAfter: after.rate,
    bucket,
  };
}

function byPriority(a, b) {
  if (b.priority !== a.priority) return b.priority - a.priority;
  if (b.deltaHurt !== a.deltaHurt) return b.deltaHurt - a.deltaHurt;
  const dropA = (a.rateBefore ?? 0) - (a.rateAfter ?? 0);
  const dropB = (b.rateBefore ?? 0) - (b.rateAfter ?? 0);
  if (dropB !== dropA) return dropB - dropA;
  const task = String(a.taskId).localeCompare(String(b.taskId));
  if (task) return task;
  return String(a.criterionId ?? '').localeCompare(String(b.criterionId ?? ''));
}

function byName(a, b) {
  const task = String(a.taskId).localeCompare(String(b.taskId));
  if (task) return task;
  return String(a.criterionId ?? '').localeCompare(String(b.criterionId ?? ''));
}

function bucketize(rows) {
  const grouped = { regressions: [], gaps: [], mastered: [], solved: [] };
  for (const row of rows) grouped[row.bucket === 'regression' ? 'regressions' : row.bucket === 'gap' ? 'gaps' : row.bucket === 'mastered' ? 'mastered' : 'solved'].push(row);
  grouped.regressions.sort(byPriority);
  grouped.gaps.sort(byPriority);
  grouped.mastered.sort(byName);
  grouped.solved.sort(byName);
  return grouped;
}

export function computeDirectionalRegret({ baselineTrials = [], candidateTrials = [] } = {}) {
  const baseline = groupByTask(baselineTrials);
  const candidate = groupByTask(candidateTrials);
  const taskIds = [...new Set([...baseline.keys(), ...candidate.keys()])].sort();
  const infraErrors = [];
  const unpaired = [];
  const taskRows = [];
  const criterionRows = [];
  for (const taskId of taskIds) {
    const beforeTrials = baseline.get(taskId) ?? [];
    const afterTrials = candidate.get(taskId) ?? [];
    for (const trial of beforeTrials) if (isInfraOrHarnessFailure(trial)) infraErrors.push({ taskId, variant: 'baseline', trial: trial.trial ?? null, reason: infraReason(trial) });
    for (const trial of afterTrials) if (isInfraOrHarnessFailure(trial)) infraErrors.push({ taskId, variant: 'candidate', trial: trial.trial ?? null, reason: infraReason(trial) });
    const before = trialObedience(beforeTrials);
    const after = trialObedience(afterTrials);
    if (!before || !after) {
      const variant = !before && !after ? 'pair' : !before ? 'baseline' : 'candidate';
      unpaired.push({ taskId, variant, trial: null, reason: 'no_gradable_trials' });
      continue;
    }
    taskRows.push(scorePair(before, after, { taskId }));
    for (const criterionId of criterionIds(beforeTrials, afterTrials)) {
      const criterionBefore = criterionFlags(beforeTrials, criterionId);
      const criterionAfter = criterionFlags(afterTrials, criterionId);
      if (!criterionBefore || !criterionAfter) continue;
      criterionRows.push(scorePair(criterionBefore, criterionAfter, { taskId, criterionId }));
    }
  }
  const tasks = { ...bucketize(taskRows), infraErrors, unpaired };
  const criteria = bucketize(criterionRows);
  return {
    summary: {
      totalTasks: taskIds.length,
      regressions: tasks.regressions.length,
      gaps: tasks.gaps.length,
      mastered: tasks.mastered.length,
      solved: tasks.solved.length,
      infraErrors: infraErrors.length,
      unpaired: unpaired.length,
    },
    tasks,
    criteria,
  };
}

function formatNumber(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(3);
}

function formatRow(row, label) {
  const name = row.criterionId ? `\`${row.taskId}\` / \`${row.criterionId}\`` : `\`${row.taskId}\``;
  const counts = `${row.passedBefore}/${row.trialsBefore}→${row.passedAfter}/${row.trialsAfter}`;
  return `- ${name}: ${counts} (${label}), priority ${formatNumber(row.priority)}, hurt ${formatNumber(row.deltaHurt)}`;
}

function section(title, rows, label) {
  const lines = [`### ${title}`, ''];
  if (!rows.length) lines.push('- none');
  else lines.push(...rows.map(row => formatRow(row, label)));
  return lines;
}

export function renderDirectionalRegretMarkdown(regret) {
  const tasks = regret?.tasks ?? {};
  const criteria = regret?.criteria ?? {};
  const summary = regret?.summary ?? {};
  return [
    '## Directional Regret (GUARD Diagnostic)',
    '',
    'Infrastructure failures stay out of obedience rates.',
    '',
    ...section('Regressions (1→0 / drop)', tasks.regressions ?? [], '1→0 drop'),
    '',
    ...section('Persistent gaps (0→0)', tasks.gaps ?? [], '0→0'),
    '',
    ...section('Solved (0→1)', tasks.solved ?? [], '0→1'),
    '',
    '### Mastered (1→1)',
    '',
    `Pinned mastered: ${summary.mastered ?? 0}.`,
    '',
    ...section('Criterion regressions (1→0)', criteria.regressions ?? [], '1→0'),
    '',
    ...section('Criterion gaps (0→0)', criteria.gaps ?? [], '0→0'),
    '',
    `Infrastructure errors excluded: ${summary.infraErrors ?? 0}.`,
    `Unpaired tasks excluded: ${summary.unpaired ?? 0}.`,
    '',
  ].join('\n');
}
