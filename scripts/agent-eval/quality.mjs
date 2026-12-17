/** Objective graders and paired, per-task reliability comparisons. No LLM self-grading. */
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gradeBotEvidence } from './bot-quality.mjs';

export const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const plainObject = value => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
function isValidToolPrefix(prefix) {
  if (!Array.isArray(prefix) || prefix.length === 0) return false;
  return prefix.every(step => {
    if (!plainObject(step)) return false;
    if (Object.keys(step).some(key => key !== 'name' && key !== 'input' && key !== 'ok')) return false;
    if (typeof step.name !== 'string' || step.name.length === 0) return false;
    if (Object.hasOwn(step, 'input') && !plainObject(step.input)) return false;
    if (Object.hasOwn(step, 'ok') && typeof step.ok !== 'boolean') return false;
    return true;
  });
}
export const DEFAULT_POLICY = {
  minCases: 30, minTrials: 3, minBaselinePassRate: 0.8,
  nonInferiorityMargin: 0.05, maxCategoryDrop: 0.05,
  maxTokenRatio: 1.2, maxLatencyRatio: 1.5, requireUsage: true
};

export function validateSuite(suite) {
  if (!Array.isArray(suite) || suite.length === 0) throw new Error('quality suite must be a non-empty array');
  const ids = new Set();
  for (const c of suite) {
    if (typeof c.id !== 'string' || !/^[a-z0-9_-]+$/.test(c.id) || ids.has(c.id)) throw new Error('case IDs must be unique safe strings');
    ids.add(c.id);
    assertCaseStability(c);
    if (!c.category || !Array.isArray(c.turns) || !c.turns.length || c.turns.some(x => typeof x !== 'string' || !x.trim())) throw new Error(`invalid task: ${c.id}`);
    if (!c.expected || !['exact', 'json', 'state'].some(key => Object.hasOwn(c.expected, key))) throw new Error(`case has no outcome grader: ${c.id}`);
    for (const key of Object.keys(c.expected)) {
      if (!['exact', 'json', 'state', 'requiredTools', 'forbiddenTools', 'maxToolCalls', 'status', 'botEvidence','observedTools','toolPrefix','rounds','currentGoalOnly'].includes(key)) throw new Error(`unknown grader ${key}`);
    }
    if (c.expected.rounds !== undefined && (!Array.isArray(c.expected.rounds) || c.expected.rounds.length !== c.turns.length || c.expected.rounds.some(answer => typeof answer !== 'string' || !answer.trim()))) throw new Error(`expected one answer per turn: ${c.id}`);
    if (c.expected.exact != null && typeof c.expected.exact !== 'string') throw new Error(`exact grader must be text: ${c.id}`);
    if (Object.hasOwn(c.expected, 'toolPrefix') && !isValidToolPrefix(c.expected.toolPrefix)) throw new Error(`invalid tool prefix: ${c.id}`);
  }
  return suite;
}

/** Opening calls must match name, and any declared input or ok. Calls after the prefix are allowed. */
export function gradeToolPrefix(prefix, calls) {
  const failures = [];
  const seen = Array.isArray(calls) ? calls : [];
  if (seen.length < prefix.length) failures.push('tool prefix short');
  for (let i = 0; i < prefix.length; i++) {
    const step = prefix[i];
    const call = seen[i];
    if (!call || call.name !== step.name) failures.push('tool prefix order');
    if (call && Object.hasOwn(step, 'input') && !isDeepStrictEqual(call.input, step.input)) failures.push('tool prefix input');
    if (call && Object.hasOwn(step, 'ok') && call.ok !== step.ok) failures.push('tool prefix result');
  }
  return failures;
}

/** Recorded prompt shapes that omit a needed tool invalidate the trial. Missing shapes are not graded. */
export function gradeOfferedTools(expected, trial) {
  const shapes = trial?.promptShapes;
  if (!Array.isArray(shapes) || shapes.length === 0) return [];
  const prefixNames = Array.isArray(expected.toolPrefix) ? expected.toolPrefix.map(step => step.name) : [];
  const needed = [...(expected.requiredTools ?? []), ...prefixNames];
  const offered = new Set(shapes.flatMap(shape => Array.isArray(shape?.tools) ? shape.tools : []));
  return needed.some(name => !offered.has(name)) ? ['tools not offered'] : [];
}

/** Accept folded messages: grade only the final assistant's text, never its reasoning. */
export function finalAssistantOutput(messages) {
  const assistant = messages.findLast(message => message.role === 'assistant');
  return assistant?.parts.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? '';
}

/** Drop one leading harness written-at line. The model was not asked to emit it. */
export function modelAnswer(output) {
  return String(output ?? '').replace(/^\[written \d{4}-\d{2}-\d{2} \d{2}:\d{2} [^\]\n]+\]\n?/, '').trim();
}

function gradeTurnAnswers(task, trial) {
  const failures = [];
  for (const [i, expected] of (task.expected.rounds ?? []).entries()) {
    if (modelAnswer(trial.rounds?.[i]) !== expected) failures.push(`turn ${i + 1} answer`);
    if (task.expected.currentGoalOnly && !trial.reviewGoals?.[i]?.every(goal => typeof goal === 'string' && goal && task.turns[i].includes(goal))) failures.push(`turn ${i + 1} review ownership`);
  }
  return failures;
}

function gradeCheck(failures, criteria, criterionId, kind, run) {
  const start = failures.length;
  run();
  const detail = failures.slice(start).join('; ');
  const row = { criterionId, passed: detail.length === 0, kind };
  if (detail) row.detail = detail;
  criteria.push(row);
}

export function gradeTask(task, trial) {
  const failures = [];
  const criteria = [];
  const e = task.expected;
  const answer = modelAnswer(trial.output);
  gradeCheck(failures, criteria, 'runtime_error', 'blocking', () => {
    if (trial.error) failures.push(`execution: ${trial.error}`);
  });
  gradeCheck(failures, criteria, 'infra_error', 'blocking', () => {
    if (trial.infrastructureError) failures.push('infrastructure failure');
  });
  gradeCheck(failures, criteria, 'terminal_state', 'semantic', () => {
    if (trial.status !== (e.status ?? 'idle')) failures.push(`terminal status: ${trial.status}`);
  });
  gradeCheck(failures, criteria, 'transcript_invariants', 'blocking', () => {
    if (trial.invariantsOk !== true) failures.push('transcript invariants');
  });
  if (Object.hasOwn(e, 'exact')) gradeCheck(failures, criteria, 'exact_answer', 'semantic', () => {
    if (answer !== e.exact) failures.push('exact final answer');
  });
  const turnStart = failures.length;
  failures.push(...gradeTurnAnswers(task, trial));
  const turnFailed = new Set(failures.slice(turnStart));
  for (const [i] of (e.rounds ?? []).entries()) {
    const answerLabel = `turn ${i + 1} answer`;
    const answerRow = { criterionId: `turn_answer:${i + 1}`, passed: !turnFailed.has(answerLabel), kind: 'semantic' };
    if (!answerRow.passed) answerRow.detail = answerLabel;
    criteria.push(answerRow);
    if (!e.currentGoalOnly) continue;
    const reviewLabel = `turn ${i + 1} review ownership`;
    const reviewRow = { criterionId: `turn_review:${i + 1}`, passed: !turnFailed.has(reviewLabel), kind: 'semantic' };
    if (!reviewRow.passed) reviewRow.detail = reviewLabel;
    criteria.push(reviewRow);
  }
  if (Object.hasOwn(e, 'json')) gradeCheck(failures, criteria, 'json_answer', 'semantic', () => {
    try { if (!isDeepStrictEqual(JSON.parse(answer), e.json)) failures.push('JSON final answer'); }
    catch { failures.push('invalid JSON final answer'); }
  });
  if (Object.hasOwn(e, 'state')) gradeCheck(failures, criteria, 'state_assertion', 'semantic', () => {
    if (!isDeepStrictEqual(trial.state, e.state)) failures.push('actual tool side effects');
  });
  const calls = trial.toolCalls ?? [];
  for (const observation of e.observedTools ?? []) gradeCheck(failures, criteria, `observed_tool:${observation.name}`, 'semantic', () => {
    if (!calls.some(call => Object.entries(observation).every(([key, value]) => isDeepStrictEqual(call[key], value)))) failures.push('missing recorded observation: ' + observation.name);
  });
  for (const name of e.requiredTools ?? []) gradeCheck(failures, criteria, `required_tool:${name}`, 'semantic', () => {
    if (!calls.some(c => c.name === name && c.ok === true)) failures.push(`missing successful tool: ${name}`);
  });
  for (const name of e.forbiddenTools ?? []) gradeCheck(failures, criteria, `forbidden_tool:${name}`, 'semantic', () => {
    if (calls.some(c => c.name === name)) failures.push(`forbidden tool: ${name}`);
  });
  if (e.maxToolCalls != null) gradeCheck(failures, criteria, 'max_tool_calls', 'semantic', () => {
    if (calls.length > e.maxToolCalls) failures.push('tool call budget');
  });
  if (e.botEvidence) gradeCheck(failures, criteria, 'bot_artifact', 'semantic', () => {
    failures.push(...gradeBotEvidence(e.botEvidence, trial.botEvidence).failures);
  });
  if (Array.isArray(e.toolPrefix)) gradeCheck(failures, criteria, 'tool_prefix', 'semantic', () => {
    failures.push(...gradeToolPrefix(e.toolPrefix, calls));
  });
  const offeredStart = failures.length;
  failures.push(...gradeOfferedTools(e, trial));
  if (Array.isArray(trial?.promptShapes) && trial.promptShapes.length > 0) {
    const offeredDetail = failures.slice(offeredStart).join('; ');
    const offered = { criterionId: 'tools_offered', passed: offeredDetail.length === 0, kind: 'blocking' };
    if (offeredDetail) offered.detail = offeredDetail;
    criteria.push(offered);
  }
  return { pass: failures.length === 0, failures, criteria };
}

const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

// Approximate normal CDF, inverted to choose Bonferroni-adjusted Wilson intervals.
function normalCdf(x) {
  const z = Math.abs(x), t = 1 / (1 + 0.2316419 * z);
  const p = 1 - Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI) * t *
    (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? p : 1 - p;
}
function normalQuantile(p) {
  let low = 0, high = 10;
  for (let i = 0; i < 80; i++) { const mid = (low + high) / 2; if (normalCdf(mid) < p) low = mid; else high = mid; }
  return (low + high) / 2;
}
function wilson(successes, total, z) {
  const p = successes / total, z2 = z * z, denominator = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denominator;
  const radius = z * Math.sqrt(p * (1 - p) / total + z2 / (4 * total * total)) / denominator;
  return [Math.max(0, center - radius), Math.min(1, center + radius)];
}

/** Repeats are NOT counted as independent tasks. Primary metric is pass-all-trials per case. */
export function pairedSummary(pairs, familyComparisons = 1) {
  if (!pairs.length) return null;
  const wins = pairs.filter(p => !p.baselineReliable && p.candidateReliable).length;
  const losses = pairs.filter(p => p.baselineReliable && !p.candidateReliable).length;
  const z = normalQuantile(1 - 0.05 / (4 * familyComparisons));
  const winCI = wilson(wins, pairs.length, z), lossCI = wilson(losses, pairs.length, z);
  return {
    tasks: pairs.length, wins, losses,
    baselinePassRate: mean(pairs.map(p => p.baselineRate)),
    candidatePassRate: mean(pairs.map(p => p.candidateRate)),
    baselineReliableRate: mean(pairs.map(p => Number(p.baselineReliable))),
    candidateReliableRate: mean(pairs.map(p => Number(p.candidateReliable))),
    reliabilityDelta: (wins - losses) / pairs.length,
    deltaInterval: [winCI[0] - lossCI[1], winCI[1] - lossCI[0]],
    intervalMethod: 'approximate Wilson-Bonferroni, task-level pass-all-trials; not a guarantee outside this suite'
  };
}

function checkedPolicy(overrides) {
  const policy = { ...DEFAULT_POLICY, ...overrides };
  for (const key of Object.keys(overrides)) if (!(key in DEFAULT_POLICY)) throw new Error(`unknown policy ${key}`);
  for (const key of ['minCases', 'minTrials']) if (!Number.isInteger(policy[key]) || policy[key] < 1) throw new Error(`invalid ${key}`);
  for (const key of ['minBaselinePassRate', 'nonInferiorityMargin', 'maxCategoryDrop']) if (!Number.isFinite(policy[key]) || policy[key] < 0 || policy[key] > 1) throw new Error(`invalid ${key}`);
  for (const key of ['maxTokenRatio', 'maxLatencyRatio']) if (!Number.isFinite(policy[key]) || policy[key] <= 0) throw new Error(`invalid ${key}`);
  if (typeof policy.requireUsage !== 'boolean') throw new Error('invalid requireUsage');
  return policy;
}

function recordKey(record) {
  return `${record.caseId}/${record.trial}/${record.variant}`;
}

function acceptedVariant(variant) {
  return variant === 'baseline' || variant === 'candidate';
}

function acceptedTrial(trial, trials) {
  return Number.isInteger(trial) && trial >= 0 && trial < trials;
}

function unknownCaseFaults(record, suiteIds) {
  if (suiteIds.has(record.caseId)) return [];
  return [`unknown case: ${record.caseId}`];
}

/** Variant, trial range, (caseId, variant, trial) uniqueness, and non-infra grade apply to every record. */
function structuralRecordFaults(record, trials, seen) {
  const key = recordKey(record);
  const duplicate = seen.has(key);
  seen.add(key);
  const faults = [];
  if (duplicate || !acceptedVariant(record.variant) || !acceptedTrial(record.trial, trials)) {
    faults.push(`invalid/duplicate record: ${key}`);
  }
  if (!record.infrastructureError && typeof record.pass !== 'boolean') {
    faults.push(`missing grade: ${key}`);
  }
  return faults;
}

/** Infrastructure and tool-offer faults stay on the gated report only. */
function gatedRecordFaults(record) {
  const key = recordKey(record);
  const faults = [];
  if (record.infrastructureError) faults.push(`infrastructure: ${key}`);
  if (typeof record.pass !== 'boolean') faults.push(`missing grade: ${key}`);
  if (Array.isArray(record.failures) && record.failures.includes('tools not offered')) faults.push(`tools not offered: ${key}`);
  return faults;
}

function suiteCaseIds(split) {
  const ids = new Set(split.gatedIds);
  for (const task of split.incubating) ids.add(task.id);
  return ids;
}

function collectRecordInvalid(records, split, trials) {
  const invalid = [];
  const seen = new Set();
  const suiteIds = suiteCaseIds(split);
  for (const record of records) {
    invalid.push(...unknownCaseFaults(record, suiteIds));
    invalid.push(...structuralRecordFaults(record, trials, seen));
  }
  for (const record of recordsForCases(records, split.gatedIds)) invalid.push(...gatedRecordFaults(record));
  return invalid;
}

function pairCase(task, records, trials) {
  const rows = records.filter(r => r.caseId === task.id);
  const baseline = rows.filter(r => r.variant === 'baseline'), candidate = rows.filter(r => r.variant === 'candidate');
  if (baseline.length !== trials || candidate.length !== trials) return { invalid: `missing trials: ${task.id}` };
  const b = baseline.filter(r => r.pass).length / trials, a = candidate.filter(r => r.pass).length / trials;
  const pair = { id: task.id, category: task.category, baselineRate: b, candidateRate: a, baselineReliable: b === 1, candidateReliable: a === 1 };
  if (!(task.critical && candidate.some(r => !r.pass))) return { pair };
  if (b === 1) return { pair, regression: `critical task regressed: ${task.id}` };
  return { pair, blocker: `critical task fails in the candidate (baseline also imperfect): ${task.id}` };
}

function sampleSizeFindings(suiteLength, trials, policy) {
  const uncertain = [];
  if (suiteLength < policy.minCases) uncertain.push(`only ${suiteLength} distinct tasks; need ${policy.minCases}`);
  if (trials < policy.minTrials) uncertain.push(`only ${trials} trials; need ${policy.minTrials}`);
  return uncertain;
}

function rateFindings(summary, byCategory, policy, counts) {
  const regressions = [], uncertain = [];
  if (summary && summary.baselinePassRate < policy.minBaselinePassRate) uncertain.push('baseline floor not met; first calibrate tasks/grader/model');
  if (summary && summary.candidatePassRate < summary.baselinePassRate - policy.nonInferiorityMargin) regressions.push('overall observed success rate regression');
  const fisher = fisherRegression(summary, counts);
  if (fisher) regressions.push(fisher);
  if (summary && summary.deltaInterval[0] < -policy.nonInferiorityMargin) uncertain.push('overall non-inferiority not established');
  for (const [category, s] of Object.entries(byCategory)) if (s) {
    if (s.candidatePassRate < s.baselinePassRate - policy.maxCategoryDrop) regressions.push(`category regression: ${category}`);
    if (s.deltaInterval[0] < -policy.maxCategoryDrop) uncertain.push(`category non-inferiority not established: ${category}`);
  }
  return { regressions, uncertain };
}

function metricBudgets(records, policy) {
  const metrics = {}, regressions = [], uncertain = [];
  for (const [field, cap] of [['tokens', policy.maxTokenRatio], ['durationMs', policy.maxLatencyRatio]]) {
    const b = records.filter(r => r.variant === 'baseline'), a = records.filter(r => r.variant === 'candidate');
    if (!records.length || records.some(r => !Number.isFinite(r[field]) || r[field] < 0)) {
      metrics[field] = { available: false };
      if (field !== 'tokens' || policy.requireUsage) uncertain.push(`missing ${field} telemetry`);
      continue;
    }
    const baseline = mean(b.map(r => r[field])), candidate = mean(a.map(r => r[field]));
    const ratio = baseline > 0 ? candidate / baseline : candidate === 0 ? 1 : null;
    metrics[field] = { available: true, baseline, candidate, ratio, cap };
    if (ratio == null || ratio > cap) regressions.push(`${field} budget regression`);
  }
  return { metrics, regressions, uncertain };
}

function qualityVerdict(summary, lists) {
  if (lists.invalid.length) return 'invalid';
  if (lists.regressions.length) return 'regressed';
  if (lists.blockers.length) return 'blocked';
  if (lists.uncertain.length) return 'inconclusive';
  if (summary.deltaInterval[0] > 0) return 'improved';
  return 'non_inferior';
}

export function compareQuality(suite, records, { trials, policy: overrides = {}, simulation = false } = {}) {
  validateSuite(suite);
  if (!Number.isInteger(trials) || trials < 1) throw new Error('trials must be a positive integer');
  const policy = checkedPolicy(overrides);
  const split = splitIncubating(suite);
  const gated = split.gated;
  const invalid = collectRecordInvalid(records, split, trials);
  const regressions = [], blockers = [], pairs = [];
  const gatedRecords = recordsForCases(records, split.gatedIds);
  for (const task of gated) {
    const row = pairCase(task, gatedRecords, trials);
    if (row.invalid) { invalid.push(row.invalid); continue; }
    pairs.push(row.pair);
    if (row.regression) regressions.push(row.regression);
    if (row.blocker) blockers.push(row.blocker);
  }
  const categories = [...new Set(gated.map(c => c.category))];
  const family = categories.length + 1;
  const summary = pairedSummary(pairs, family);
  const byCategory = Object.fromEntries(categories.map(category => [category, pairedSummary(pairs.filter(p => p.category === category), family)]));
  const rates = rateFindings(summary, byCategory, policy, pooledPassCounts(gatedRecords));
  const budget = metricBudgets(gatedRecords, policy);
  const uncertain = [...sampleSizeFindings(gated.length, trials, policy), ...rates.uncertain, ...budget.uncertain];
  regressions.push(...rates.regressions, ...budget.regressions);
  const verdict = qualityVerdict(summary, { invalid, regressions, blockers, uncertain });
  return { schemaVersion: 1, evaluationKind: simulation ? 'simulation' : 'live', verdict,
    promotionEligible: !simulation && ['improved', 'non_inferior'].includes(verdict),
    invalid, regressions, blockers, uncertain, policy, summary, byCategory, metrics: budget.metrics, pairs,
    incubating: incubatingStats(split.incubating, records, trials) };
}

const FLOOR_REPORTS = [
  'doc/eval-results/2026-11-04-session-regression-floor.json',
  'doc/eval-results/2026-11-04-session-capability-floor.json',
];
const DISCRETE_SCORES = [0, 33, 66, 100];
let floorCaseIds;

function assertCaseStability(task) {
  if (task.stability === undefined) return;
  if (task.stability === 'credible' || task.stability === 'incubating') return;
  throw new Error(`invalid stability: ${task.id}`);
}

/** Every id in the frozen session floors stays on the gate. Incubating cannot opt them out. */
export function frozenFloorCaseIds() {
  if (floorCaseIds) return floorCaseIds;
  const ids = new Set();
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  for (const relativePath of FLOOR_REPORTS) {
    const report = JSON.parse(readFileSync(resolve(root, relativePath), 'utf8'));
    for (const row of report.cases ?? []) if (typeof row.caseId === 'string') ids.add(row.caseId);
  }
  floorCaseIds = ids;
  return ids;
}

function isIncubating(task, floorIds) {
  return task.stability === 'incubating' && task.critical !== true && !floorIds.has(task.id);
}

function splitIncubating(suite) {
  const floorIds = frozenFloorCaseIds();
  const incubating = [];
  const gated = [];
  for (const task of suite) {
    if (isIncubating(task, floorIds)) incubating.push(task);
    else gated.push(task);
  }
  return { incubating, gated, gatedIds: new Set(gated.map(task => task.id)) };
}

function recordsForCases(records, ids) {
  return records.filter(record => ids.has(record.caseId));
}

function pooledPassCounts(records) {
  const tally = variant => {
    const rows = records.filter(record => record.variant === variant && typeof record.pass === 'boolean');
    return { pass: rows.filter(record => record.pass).length, total: rows.length };
  };
  const baseline = tally('baseline');
  const candidate = tally('candidate');
  return { basePass: baseline.pass, baseTotal: baseline.total, candPass: candidate.pass, candTotal: candidate.total };
}

function incubatingStats(tasks, records, trials) {
  const ids = tasks.map(task => task.id);
  const rows = recordsForCases(records, new Set(ids));
  const pairs = [];
  const issues = [];
  for (const task of tasks) {
    const row = pairCase(task, rows, trials);
    if (row.invalid) issues.push(row.invalid);
    else if (row.pair) pairs.push(row.pair);
  }
  return { tasks: ids.length, ids, pairs, issues, summary: pairedSummary(pairs, 1), excludedFromGate: true };
}

export const FISHER_REGRESSION = 'overall one-sided Fisher regression';

function logBinom(n, k) {
  if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
  const choose = Math.min(k, n - k);
  let sum = 0;
  for (let i = 1; i <= choose; i += 1) sum += Math.log(n - choose + i) - Math.log(i);
  return sum;
}

function logSumExp(logs) {
  let max = Number.NEGATIVE_INFINITY;
  for (const value of logs) if (value > max) max = value;
  if (max === Number.NEGATIVE_INFINITY) return 0;
  let sum = 0;
  for (const value of logs) sum += Math.exp(value - max);
  const probability = Math.exp(max) * sum;
  if (probability < 0) return 0;
  if (probability > 1) return 1;
  return probability;
}

function assertFisherCounts(basePass, baseTotal, candPass, candTotal) {
  const counts = [basePass, baseTotal, candPass, candTotal];
  if (counts.some(count => !Number.isInteger(count) || count < 0)) throw new Error('Fisher counts must be non-negative integers');
  if (basePass > baseTotal || candPass > candTotal) throw new Error('Fisher passes exceed totals');
}

/** One-sided Fisher exact p: candidate passes at or below the observed table, margins fixed. */
export function oneSidedFisherPValue(basePass, baseTotal, candPass, candTotal) {
  assertFisherCounts(basePass, baseTotal, candPass, candTotal);
  const total = baseTotal + candTotal;
  if (total === 0 || candTotal === 0) return 1;
  const passMargin = basePass + candPass;
  const lowest = Math.max(0, passMargin - baseTotal);
  const highest = Math.min(passMargin, candTotal);
  const logDenom = logBinom(total, candTotal);
  const logs = [];
  for (let passes = lowest; passes <= Math.min(highest, candPass); passes += 1) {
    logs.push(logBinom(passMargin, passes) + logBinom(total - passMargin, candTotal - passes) - logDenom);
  }
  return logSumExp(logs);
}

function fisherRegression(summary, counts) {
  if (!summary || !counts) return null;
  if (!(summary.candidatePassRate < summary.baselinePassRate)) return null;
  if (!(counts.baseTotal > 0 && counts.candTotal > 0)) return null;
  if (!(oneSidedFisherPValue(counts.basePass, counts.baseTotal, counts.candPass, counts.candTotal) < 0.05)) return null;
  return FISHER_REGRESSION;
}

/** True when live model-identity evidence is missing or inconsistent across required records. */
export function liveModelIdentityInvalid(suite, records) {
  const split = splitIncubating(suite);
  const checked = records.filter(record => split.gatedIds.has(record?.caseId) || !record?.infrastructureError);
  const liveModels = checked.map(record => record.model).filter(Boolean);
  return liveModels.length !== checked.length || new Set(liveModels.map(model => hash(model))).size !== 1;
}

/** A pull request fails when the paired report is invalid or a regression. A blocker does not. */
export function pullRequestEvalFailed(report) {
  return report?.verdict === 'regressed' || report?.verdict === 'invalid';
}

function discreteScore(passes) {
  if (!Number.isInteger(passes) || passes < 0 || passes > 3) return null;
  return DISCRETE_SCORES[passes];
}

function assertNightlyHistory(history) {
  if (!history || typeof history !== 'object' || Array.isArray(history)) throw new Error('nightly history must be an object');
  if (!Array.isArray(history.nights) || history.nights.length === 0) throw new Error('nightly history needs nights');
  for (const night of history.nights) {
    if (!night || typeof night.model !== 'string' || night.model.length === 0) throw new Error('each night needs a locked model name');
    if (!night.passes || typeof night.passes !== 'object' || Array.isArray(night.passes)) throw new Error('each night needs a passes map');
  }
}

function orderedNights(nights) {
  const dated = nights.every(night => typeof night.date === 'string' && night.date);
  if (!dated) return [...nights];
  return [...nights].sort((left, right) => left.date < right.date ? -1 : left.date > right.date ? 1 : 0);
}

function derivedCases(nights) {
  const ids = new Set();
  for (const night of nights) for (const id of Object.keys(night.passes)) ids.add(id);
  return [...ids].sort().map(id => ({ id }));
}

function caseRoster(history, nights, floorIds) {
  const listed = Array.isArray(history.cases) && history.cases.length > 0;
  const source = listed ? history.cases : derivedCases(nights);
  return source.map(item => ({
    id: item.id,
    floor: item.floor === true || floorIds.has(item.id),
    critical: item.critical === true,
  }));
}

function trailingPerfect(nights, caseId, lockedModel) {
  let streak = 0;
  for (let index = nights.length - 1; index >= 0; index -= 1) {
    const night = nights[index];
    if (night.model !== lockedModel || night.passes[caseId] !== 3) break;
    streak += 1;
  }
  return streak;
}

function windowPassRate(nights, caseId) {
  let passes = 0;
  for (const night of nights) {
    const value = night.passes[caseId];
    if (!Number.isInteger(value) || value < 0 || value > 3) return null;
    passes += value;
  }
  return passes / (nights.length * 3);
}

function contributionGate(nights, caseId, protectedCase) {
  if (protectedCase) return 'regression';
  const window = nights.slice(-6);
  if (window.length < 6) return 'uncertain';
  const latest = window[window.length - 1].passes[caseId];
  if (!Number.isInteger(latest) || latest < 2) return 'uncertain';
  const rate = windowPassRate(window, caseId);
  if (rate == null || rate < 0.8) return 'uncertain';
  return 'regression';
}

function evaluateCaseRow(item, nights, lockedModel) {
  if (typeof item.id !== 'string' || item.id.length === 0) throw new Error('case id required');
  const scores = nights.map(night => discreteScore(night.passes[item.id]));
  const promoted = trailingPerfect(nights, item.id, lockedModel) >= 7;
  const gate = contributionGate(nights, item.id, item.floor || item.critical);
  return {
    id: item.id,
    floor: item.floor,
    critical: item.critical,
    scores,
    stability: promoted ? 'credible' : 'incubating',
    gate,
  };
}

export function evaluateEvalCredibility(nightlyHistory) {
  assertNightlyHistory(nightlyHistory);
  const nights = orderedNights(nightlyHistory.nights);
  const lockedModel = typeof nightlyHistory.lockedModel === 'string' && nightlyHistory.lockedModel
    ? nightlyHistory.lockedModel
    : nights[nights.length - 1].model;
  const rows = caseRoster(nightlyHistory, nights, frozenFloorCaseIds()).map(item => evaluateCaseRow(item, nights, lockedModel));
  return {
    lockedModel,
    cases: rows,
    regressions: rows.filter(row => row.gate === 'regression').map(row => row.id),
    uncertain: rows.filter(row => row.gate === 'uncertain').map(row => row.id),
  };
}
