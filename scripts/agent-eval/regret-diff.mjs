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

/** Old workers sometimes recorded the upstream failure only in modelErrors. Keep historical grading unchanged. */
export function isAuditInfraFailure(trial) {
  return isInfraOrHarnessFailure(trial) || (trial.error != null && isUpstreamInfraError(trial.error))
    || (Array.isArray(trial.modelErrors) && trial.modelErrors.some(isUpstreamInfraError));
}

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

/** Sparse signed counts, always second side minus first side. */
export function countDelta(before = {}, after = {}) {
  const changes = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const delta = (Object.hasOwn(after, key) ? after[key] : 0) - (Object.hasOwn(before, key) ? before[key] : 0);
    if (delta !== 0) changes.push([key, delta]);
  }
  return Object.fromEntries(changes);
}

function meanCounts(counts, trials) {
  return Object.fromEntries(Array.from(counts, ([key, count]) => [key, count / trials]));
}

// Repeating an unchanged system prompt for another tool turn isn't a mechanism change.
// Compare means per gradable rollout, not raw totals inflated by missing/infra trials.
function exposures(trials) {
  const systems = new Set(), sections = new Set();
  const traces = new Map(), tools = new Map(), sequences = new Map();
  for (const trial of trials) {
    if (Array.isArray(trial.promptShapes)) {
      for (const shape of trial.promptShapes) {
        if (shape?.systemHash) systems.add(shape.systemHash);
        const hashes = shape?.promptSectionHashes;
        if (hashes && Object.keys(hashes).length) sections.add(JSON.stringify(Object.entries(hashes).sort()));
      }
    }
    for (const [kind, count] of Object.entries(trial.traceSummary?.countsByKind ?? {})) {
      traces.set(kind, (traces.get(kind) ?? 0) + count);
    }
    const calls = Array.isArray(trial.toolCalls) ? trial.toolCalls : [];
    const names = calls.map(call => typeof call === 'string' ? call : call?.name);
    for (const name of names) tools.set(name, (tools.get(name) ?? 0) + 1);
    const sequence = JSON.stringify(names);
    sequences.set(sequence, (sequences.get(sequence) ?? 0) + 1);
  }
  return { systems, sections, traces: meanCounts(traces, trials.length), tools: meanCounts(tools, trials.length),
    sequences: meanCounts(sequences, trials.length) };
}

function differentSets(left, right) {
  if (left.size !== right.size) return true;
  for (const key of left) if (!right.has(key)) return true;
  return false;
}

function compareExposure(baseline, candidate) {
  const before = exposures(baseline), after = exposures(candidate);
  const systemHashChanged = differentSets(before.systems, after.systems);
  const promptSectionHashesChanged = differentSets(before.sections, after.sections);
  const traceDelta = countDelta(before.traces, after.traces);
  const toolDelta = countDelta(before.tools, after.tools);
  const toolSequenceChanged = Object.keys(countDelta(before.sequences, after.sequences)).length > 0;
  let classification = 'unactivated_noise';
  if (systemHashChanged || promptSectionHashesChanged || Object.keys(traceDelta).length) classification = 'causal_candidate';
  else if (toolSequenceChanged) classification = 'collateral_side_effect';
  return { classification, systemHashChanged, promptSectionHashesChanged, traceDelta, toolDelta, toolSequenceChanged };
}

function auditSide(trials) {
  const gradable = [];
  let passes = 0;
  for (const trial of trials) {
    if (isAuditInfraFailure(trial)) continue;
    gradable.push(trial);
    if (trial.pass === true) passes++;
  }
  return { gradable, rate: gradable.length ? passes / gradable.length : null };
}

/** One task, never an inference from score, answers or grader labels. No comparable evidence => null. */
export function classifyTaskActivation(baselineTrials, candidateTrials) {
  const before = auditSide(baselineTrials), after = auditSide(candidateTrials);
  return before.rate === null || after.rate === null ? null : compareExposure(before.gradable, after.gradable);
}

function auditChange(taskId, beforeTrials, afterTrials) {
  const before = auditSide(beforeTrials), after = auditSide(afterTrials);
  if (before.rate === null || after.rate === null || before.rate === after.rate) return null;
  const direction = after.rate > before.rate ? 'improvement' : 'regression';
  return { taskId, direction, rateBefore: before.rate, rateAfter: after.rate, ...compareExposure(before.gradable, after.gradable) };
}

function activationSummary(tasks) {
  const counts = { causal_candidate: 0, collateral_side_effect: 0, unactivated_noise: 0 };
  for (const task of tasks) counts[task.classification]++;
  const unactivatedRate = tasks.length ? counts.unactivated_noise / tasks.length : 0;
  return { tasks, counts, unactivatedRate, effectiveControl: unactivatedRate === 1 };
}

export function computeDirectionalRegret({ baselineTrials = [], candidateTrials = [] } = {}) {
  const baseline = groupByTask(baselineTrials);
  const candidate = groupByTask(candidateTrials);
  const taskIds = [...new Set([...baseline.keys(), ...candidate.keys()])].sort();
  const infraErrors = [];
  const unpaired = [];
  const taskRows = [];
  const criterionRows = [];
  const activations = [];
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
    const activation = auditChange(taskId, beforeTrials, afterTrials);
    if (activation) activations.push(activation);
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
    activationAudit: activationSummary(activations),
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
