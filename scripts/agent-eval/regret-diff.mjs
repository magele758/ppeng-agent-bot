/** Paired directional regret. Infrastructure noise never enters obedience rates.

Obedience is pass-all on the non-infra trials of a task (or of one criterion):
1 only when every gradable trial passed. A 3/3→2/3 drop is a 1→0 reliability
regression, priority 2, above a persistent 0→0 gap at priority 1.

Harness and upstream failures share one classifier with the offline audit.
A product turn or model step timeout stays a model failure when the trial is
not flagged as infrastructure. An unchecked catch leaves invariantsOk false, so
gradeTask adds "transcript invariants" even when the transcript was never
judged corrupt; that label is not an infrastructure error. A check that ran
and failed still is. Tasks with no gradable side are unpaired, not
infrastructure errors.
*/
const HARNESS_LABELS = new Set([
  'tools not offered',
  'unoffered tool',
  'broken transcript pairing',
  'transcript invariants',
  'infrastructure failure',
]);

/** `execution:` repeats trial.error. Other grader labels quote tool names and answers, which prove nothing about the upstream. */
function isErrorLabel(label) {
  return typeof label === 'string' && (HARNESS_LABELS.has(label) || label.startsWith('execution: '));
}

function trialTexts(trial) {
  const parts = [];
  if (typeof trial.error === 'string') parts.push(trial.error);
  if (typeof trial.reason === 'string') parts.push(trial.reason);
  if (Array.isArray(trial.failures)) {
    for (const label of trial.failures) if (isErrorLabel(label)) parts.push(label);
  }
  return parts;
}

const PRODUCT_TURN_TIMEOUT_RE = /\bturn timeout\b|\bmax turn duration\b|\bmodel step timeout\b|\bstep timeout\b/i;
const UPSTREAM_TEXT_RE = /fetch failed|\bECONN\w*|\bENOTFOUND\b|\bEAI_AGAIN\b|\bHTTP[\s/]*(?:401|402|403|429|5\d\d)\b|\b429\b|\bstatus(?:Code)?[\s:=]+(?:401|402|403|429|5\d\d)\b|\b(?:stream|request) failed(?: with)? (?:401|402|403|429|5\d\d)\b|\bstream error \((?:401|402|403|429|5\d\d|authentication_error|unauthenticated|invalid_api_key|permission_denied|permission_error|billing_error|resource_exhausted|overloaded_error|api_error|(?:internal_)?server_error|service_unavailable(?:_error)?)\)|rate[_ -]?limit|socket hang up|\bUND_ERR_SOCKET\b|\bDNS\b|unauthorized|authentication failed|invalid api key|auth failure|usage balance exhausted|quota[_ -]?(?:exhausted|exceeded)|exceeded your current quota|insufficient[_ -]?quota|billing[_ -]?hard[_ -]?limit|payment required|credit balance/i;
const DAEMON_TEXT_RE = /daemon crash|setup crash|worker failed|cannot find module|requires explicit|outside configured model origin/i;
const HARNESS_TEXT_RE = /tools not offered|unoffered tool|broken transcript pairing|transcript invariants/i;
const HARNESS_TEXT_WITHOUT_INVARIANTS_RE = /tools not offered|unoffered tool|broken transcript pairing/i;

/** Upstream rejected the call: auth, exhausted balance or quota, rate limit, or a server fault. */
export function isUpstreamInfraStatus(status) {
  return [401, 402, 403, 429].includes(status) || status >= 500;
}

export function isUpstreamInfraErrorText(text) {
  return typeof text === 'string' && UPSTREAM_TEXT_RE.test(text);
}

/**
 * Same decision for a thrown model error. A failure inside a 200 stream keeps its status or code
 * on the error or a nested cause, so each one is read in the `stream error (code)` form.
 */
export function isUpstreamInfraError(error) {
  const nodes = [error];
  const seen = new Set();
  for (const node of nodes) {
    if (isUpstreamInfraErrorText(node)) return true;
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const codes = [node.status, node.statusCode, node.code, node.type];
    if (codes.some(code => isUpstreamInfraErrorText(`stream error (${code})`))) return true;
    nodes.push(node.message, node.cause, node.error, node.response);
  }
  return false;
}

function upstreamMarked(trial, blob = trialTexts(trial).join('\n')) {
  if (trial.infrastructureError === true || trial.infraError === true) return true;
  if (trial.runtimeErrorKind === 'upstream_infra') return true;
  return UPSTREAM_TEXT_RE.test(blob);
}

/** Worker catch label. Upstream markers outrank a product turn timeout phrase. */
export function classifyRuntimeErrorKind(message, infrastructureError = false) {
  const text = typeof message === 'string' ? message : '';
  if (infrastructureError === true || UPSTREAM_TEXT_RE.test(text)) return 'upstream_infra';
  if (PRODUCT_TURN_TIMEOUT_RE.test(text)) return 'product_turn_timeout';
  return 'runtime_error';
}

function productTurnTimeout(trial) {
  const blob = trialTexts(trial).join('\n');
  if (upstreamMarked(trial, blob)) return false;
  if (trial.runtimeErrorKind === 'product_turn_timeout') return true;
  return PRODUCT_TURN_TIMEOUT_RE.test(blob);
}

/** True when "transcript invariants" came from an unfinished timeout catch, not a failed check. */
function suppressUncheckedInvariantLabel(trial) {
  if (!productTurnTimeout(trial)) return false;
  return !(trial.invariantsChecked === true && trial.invariantsOk === false);
}

function harnessLabel(trial) {
  const labels = Array.isArray(trial.failures) ? trial.failures : [];
  const skipInvariant = suppressUncheckedInvariantLabel(trial);
  return labels.some(label => {
    if (typeof label !== 'string') return false;
    if (skipInvariant && label === 'transcript invariants') return false;
    return HARNESS_LABELS.has(label);
  });
}

/** Deterministic harness/upstream classification shared with failure-audit.mjs. */
export function isInfraOrHarnessFailure(trial) {
  if (!trial || typeof trial !== 'object') return false;
  if (trial.infrastructureError === true || trial.infraError === true) return true;
  if (trial.runtimeErrorKind === 'upstream_infra') return true;
  if (trial.classification === 'infra_error' || trial.classification === 'infrastructure') return true;
  const blob = trialTexts(trial).join('\n');
  if (harnessLabel(trial)) return true;
  const harnessText = suppressUncheckedInvariantLabel(trial) ? HARNESS_TEXT_WITHOUT_INVARIANTS_RE : HARNESS_TEXT_RE;
  if (harnessText.test(blob)) return true;
  if (DAEMON_TEXT_RE.test(blob)) return true;
  if (UPSTREAM_TEXT_RE.test(blob)) return true;
  if (productTurnTimeout(trial)) return false;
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
  if (/broken transcript pairing/i.test(blob) || (/transcript invariants/i.test(blob) && !suppressUncheckedInvariantLabel(trial))) return 'broken_transcript';
  if (DAEMON_TEXT_RE.test(blob)) return 'daemon_crash';
  if (UPSTREAM_TEXT_RE.test(blob) || trial.runtimeErrorKind === 'upstream_infra') return 'upstream';
  if (/timeout|timed out/i.test(blob) && !productTurnTimeout(trial)) return 'timeout';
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
