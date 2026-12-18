// Helpers for gate-health.mjs (unit-tested in scripts/test/gate-health-lib.test.mjs).
import fs from 'node:fs';
import path from 'node:path';

export const QUICK_CHECK = 'Quick gate';
export const GATE_CHECK = 'Release gate / Main release gate';
export const GATE_JOB_PREFIX = 'Release gate / ';
export const MERGE_REQUIRED_CHECKS = ['Quick gate', 'Core unit tests', 'Main full health'];
export const TRIGGER_EVENTS = ['push', 'pull_request', 'schedule', 'workflow_dispatch'];

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

/** main = push to the default branch, pr = pull_request, other = pushes to feature branches etc. */
export function runScope(run, mainBranch = 'main') {
  if (run.event === 'pull_request' || run.event === 'pull_request_target') return 'pr';
  if (run.event === 'push' && run.headBranch === mainBranch) return 'main';
  return 'other';
}

export function gateOutcome(conclusion) {
  if (conclusion === 'success') return 'pass';
  if (FAILED.has(conclusion)) return 'fail';
  if (conclusion == null) return 'missing';
  return 'neutral'; // cancelled (superseded by concurrency), skipped, …
}

/** Reduce one run + its jobs (GitHub jobs API shape) to what the report needs. */
export function summarizeRun(run, jobs, mainBranch = 'main', requiredCheck = GATE_CHECK) {
  const gateJobs = jobs.filter((j) => requiredCheck === QUICK_CHECK ? j.name === QUICK_CHECK : j.name.startsWith(GATE_JOB_PREFIX));
  const gate = gateJobs.find((j) => j.name === requiredCheck);
  const failedJobs = [];
  const failedSteps = [];
  for (const job of gateJobs) {
    if (job === gate || !FAILED.has(job.conclusion)) continue;
    failedJobs.push(job.name);
    for (const step of job.steps ?? []) {
      if (FAILED.has(step.conclusion)) failedSteps.push(`${job.name} › ${step.name}`);
    }
  }
  let outcome = gateOutcome(gate?.conclusion ?? null);
  // The aggregate job runs with if: always(), so a run superseded by concurrency still reports it as failed.
  if (outcome === 'fail' && run.conclusion === 'cancelled') outcome = 'neutral';
  return {
    id: run.databaseId,
    url: run.url,
    title: run.displayTitle,
    createdAt: run.createdAt,
    branch: run.headBranch,
    scope: runScope(run, mainBranch),
    gate: outcome,
    failedJobs,
    failedSteps
  };
}

function countBy(items) {
  const counts = new Map();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function emptyTally() {
  return { runs: 0, pass: 0, fail: 0, neutral: 0, missing: 0, passRate: null };
}

/** Pass rate = pass / (pass + fail); cancelled/skipped runs and runs without the gate job are excluded. */
export function aggregateRuns(summaries) {
  const byScope = { main: emptyTally(), pr: emptyTally(), other: emptyTally(), all: emptyTally() };
  for (const s of summaries) {
    for (const t of [byScope[s.scope], byScope.all]) {
      t.runs += 1;
      t[s.gate] += 1;
    }
  }
  for (const t of Object.values(byScope)) {
    t.passRate = t.pass + t.fail ? t.pass / (t.pass + t.fail) : null;
  }
  const failing = summaries.filter((s) => s.gate === 'fail');
  return {
    byScope,
    jobFailures: countBy(failing.flatMap((s) => s.failedJobs)),
    stepFailures: countBy(failing.flatMap((s) => s.failedSteps)),
    failedRuns: failing.map(({ id, url, title, scope, branch }) => ({ id, url, title, scope, branch }))
  };
}

/** Legacy `flaky-tests-*` plus current `validation-*-shard-*` lane artifacts. */
export function isFlakyArtifactName(name) {
  return typeof name === 'string' && (name.startsWith('flaky-tests-') || /^validation-.+-shard-/.test(name));
}

/** Old reports are top-level JSON. Shard artifacts keep the report under `flaky/`. */
export function isFlakyReportFile(artifactName, relativePath) {
  const rel = String(relativePath ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
  if (!rel.endsWith('.json')) return false;
  if (String(artifactName).startsWith('flaky-tests-')) return !rel.includes('/');
  if (isFlakyArtifactName(artifactName)) return /(^|\/)flaky\/[^/]+\.json$/.test(rel);
  return false;
}

export function listFlakyReportFiles(root, artifactName) {
  const found = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (isFlakyReportFile(artifactName, path.relative(root, abs))) {
        found.push(path.relative(root, abs).replaceAll('\\', '/'));
      }
    }
  };
  walk(root);
  found.sort();
  return found;
}

export function triggerEvent(run) {
  const event = run?.event;
  if (event === 'pull_request' || event === 'pull_request_target') return 'pull_request';
  if (TRIGGER_EVENTS.includes(event)) return event;
  return 'other';
}

function emptyCheckTally() {
  return { runs: 0, pass: 0, fail: 0, neutral: 0, missing: 0 };
}

function checkOutcome(jobs, name) {
  const job = (jobs ?? []).find((item) => item.name === name);
  return gateOutcome(job ? job.conclusion : null);
}

/** Tally the three merge checks separately for each trigger event. */
export function aggregateTriggerChecks(entries) {
  const byEvent = Object.fromEntries([...TRIGGER_EVENTS, 'other'].map((event) => [event, {
    runs: 0,
    checks: Object.fromEntries(MERGE_REQUIRED_CHECKS.map((name) => [name, emptyCheckTally()])),
  }]));
  for (const entry of entries) {
    const bucket = byEvent[triggerEvent(entry)];
    bucket.runs += 1;
    for (const name of MERGE_REQUIRED_CHECKS) {
      const tally = bucket.checks[name];
      tally.runs += 1;
      tally[entry.checks?.[name] ?? checkOutcome(entry.jobs, name)] += 1;
    }
  }
  return byEvent;
}

/**
 * `missing` = no parseable flaky report. `zero` = every parsed report has an empty flaky list.
 * A window that mixes those is `mixed`, not a real zero.
 */
export function classifyFlakyRuns(runs) {
  const byEvent = Object.fromEntries([...TRIGGER_EVENTS, 'other'].map((event) => [event, { missing: 0, zero: 0, flaky: 0 }]));
  let missingRuns = 0;
  let zeroRuns = 0;
  let flakyRuns = 0;
  for (const run of runs) {
    const usable = (run.reports ?? []).filter((report) => report && Array.isArray(report.flaky));
    let kind = 'missing';
    if (usable.length && usable.some((report) => report.flaky.length > 0)) kind = 'flaky';
    else if (usable.length) kind = 'zero';
    byEvent[triggerEvent(run)][kind] += 1;
    if (kind === 'missing') missingRuns += 1;
    else if (kind === 'zero') zeroRuns += 1;
    else flakyRuns += 1;
  }
  let evidence = 'missing';
  if (flakyRuns > 0) evidence = 'present';
  else if (zeroRuns > 0 && missingRuns === 0) evidence = 'zero';
  else if (zeroRuns > 0 && missingRuns > 0) evidence = 'mixed';
  return { evidence, missingRuns, zeroRuns, flakyRuns, byEvent };
}

/** Report-level evidence when per-run coverage was not attached. */
export function flakyEvidenceKind(summary) {
  if (!summary || summary.runsWithReports === 0) return 'missing';
  if ((summary.occurrences ?? 0) === 0) return 'zero';
  return 'present';
}

/** Merge retry-failed-tests.mjs JSON reports (one per artifact) into flaky statistics. */
export function summarizeFlaky(entries) {
  const flakyFiles = [];
  const flakyTests = [];
  let failedTwice = 0;
  const runs = new Set();
  const runsWithFlaky = new Set();
  for (const { runId, report } of entries) {
    if (!report || !Array.isArray(report.flaky)) continue;
    runs.add(runId);
    if (report.flaky.length) runsWithFlaky.add(runId);
    for (const g of report.flaky) {
      flakyFiles.push(g.file);
      for (const t of g.tests ?? []) flakyTests.push(`${g.file} › ${t.name}`);
    }
    if (report.retried) failedTwice += (report.failed ?? []).length;
  }
  return {
    runsWithReports: runs.size,
    runsWithFlaky: runsWithFlaky.size,
    occurrences: flakyFiles.length,
    failedTwice,
    byFile: countBy(flakyFiles),
    byTest: countBy(flakyTests)
  };
}

/**
 * Decide whether `main` requires the gate check. `protection` is the (admin-only) protection
 * endpoint result, `branch` the public branch summary, `rules` the public active-rules list.
 */
export function evaluateProtection({ protection, branch, rules, requiredCheck = GATE_CHECK }) {
  const contexts = new Set();
  let strict = null;
  let source;
  if (protection?.status === 200 && protection.body) {
    source = 'branch protection';
    const rsc = protection.body.required_status_checks;
    for (const c of rsc?.contexts ?? []) contexts.add(c);
    for (const c of rsc?.checks ?? []) contexts.add(c.context);
    strict = rsc?.strict ?? null;
  } else if (branch) {
    source = `branch summary (protection endpoint: HTTP ${protection?.status ?? 'n/a'})`;
    const rsc = branch.protection?.required_status_checks;
    for (const c of rsc?.contexts ?? []) contexts.add(c);
    for (const c of rsc?.checks ?? []) contexts.add(c.context);
  } else {
    source = `unavailable (protection endpoint: HTTP ${protection?.status ?? 'n/a'})`;
  }
  let rulesetRequires = false;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule.type !== 'required_status_checks') continue;
    for (const c of rule.parameters?.required_status_checks ?? []) {
      contexts.add(c.context);
      if (c.context === requiredCheck) rulesetRequires = true;
    }
    if (rule.parameters?.strict_required_status_checks_policy) strict = true;
  }
  if (Array.isArray(rules)) source += ' + rulesets';
  const known = protection?.status === 200 || Boolean(branch) || Array.isArray(rules);
  const required = contexts.has(requiredCheck);
  return {
    checkedContext: requiredCheck,
    status: required ? 'required' : known ? 'not-required' : 'unknown',
    source,
    protectedBranch: protection?.status === 200 ? true : branch ? Boolean(branch.protected) : null,
    viaRuleset: rulesetRequires,
    strict,
    requiredChecks: [...contexts].sort()
  };
}

function pct(rate) {
  return rate == null ? 'n/a' : `${(rate * 100).toFixed(1)}%`;
}

function renderTriggerChecks(byEvent) {
  const lines = ['', 'Required checks by trigger (Quick gate, Core unit tests, Main full health):'];
  for (const event of [...TRIGGER_EVENTS, 'other']) {
    const bucket = byEvent[event];
    lines.push(`  ${event}: ${bucket.runs} run(s)`);
    for (const name of MERGE_REQUIRED_CHECKS) {
      const tally = bucket.checks[name];
      lines.push(`    ${name}: pass ${tally.pass}, fail ${tally.fail}, missing ${tally.missing}, neutral ${tally.neutral}`);
    }
  }
  return lines;
}

function renderFlakyEvidence(flaky) {
  const kind = flaky.coverage?.evidence ?? flaky.evidence ?? flakyEvidenceKind(flaky);
  const lines = [`  evidence=${kind}`];
  if (kind === 'missing') {
    lines.push('  无制品/缺失: no parseable flaky report (not a real zero-flaky result)');
    return lines;
  }
  if (kind === 'zero') {
    lines.push('  真实 0 flaky: reports exist and every flaky list is empty');
    return lines;
  }
  if (kind === 'mixed') {
    lines.push('  无制品/缺失: some runs have no parseable flaky report');
    lines.push('  真实 0 flaky: other runs have reports and empty flaky lists');
    lines.push(`  missingRuns=${flaky.coverage?.missingRuns ?? 0} zeroRuns=${flaky.coverage?.zeroRuns ?? 0} flakyRuns=${flaky.coverage?.flakyRuns ?? 0}`);
    return lines;
  }
  if (flaky.coverage?.missingRuns) lines.push(`  无制品/缺失: ${flaky.coverage.missingRuns} run(s) had no parseable flaky report`);
  if (flaky.coverage?.zeroRuns) lines.push(`  真实 0 flaky: ${flaky.coverage.zeroRuns} run(s) reported an empty flaky list`);
  lines.push(
    `  ${flaky.occurrences} flaky file occurrence(s) in ${flaky.runsWithFlaky}/${flaky.runsWithReports} run(s) with reports; ${flaky.failedTwice} file(s) failed twice`
  );
  for (const item of flaky.byTest.slice(0, 10)) lines.push(`  ${item.count}× ${item.name}`);
  return lines;
}

function tallyLine(label, t) {
  return `  ${label.padEnd(6)} ${pct(t.passRate).padStart(6)}  (pass ${t.pass}, fail ${t.fail}, cancelled/skipped ${t.neutral}, no gate job ${t.missing}; ${t.runs} runs)`;
}

export function renderText(report) {
  const { meta, aggregate, flaky, protection } = report;
  const lines = [];
  lines.push(`Release gate health — ${meta.repo}, workflow ${meta.workflow}, last ${meta.runs} completed runs (${meta.from ?? '?'} … ${meta.to ?? '?'})`);
  lines.push('', `Pass rate of "${meta.check ?? GATE_CHECK}" (pass / (pass + fail)):`);
  for (const scope of ['main', 'pr', 'other', 'all']) lines.push(tallyLine(scope, aggregate.byScope[scope]));
  lines.push('', 'Most failing gate jobs:');
  lines.push(...(aggregate.jobFailures.length ? aggregate.jobFailures.map((j) => `  ${j.count}× ${j.name}`) : ['  (none)']));
  lines.push('', 'Most failing gate steps:');
  lines.push(...(aggregate.stepFailures.length ? aggregate.stepFailures.map((j) => `  ${j.count}× ${j.name}`) : ['  (none)']));
  if (aggregate.failedRuns.length) {
    lines.push('', 'Failed gate runs:');
    for (const r of aggregate.failedRuns) lines.push(`  [${r.scope}] ${r.branch}: ${r.title} — ${r.url}`);
  }
  lines.push('', 'Flaky unit tests (from flaky-tests-* and validation-*-shard-* artifacts):');
  if (!flaky) lines.push('  (artifact download skipped)');
  else lines.push(...renderFlakyEvidence(flaky));
  if (report.checksByEvent) lines.push(...renderTriggerChecks(report.checksByEvent));
  lines.push('', `Branch protection on ${meta.branch}:`);
  const req = { required: 'yes', 'not-required': 'NO', unknown: 'unknown' }[protection.status];
  lines.push(`  "${protection.checkedContext ?? GATE_CHECK}" required: ${req}${protection.viaRuleset ? ' (via ruleset)' : ''}`);
  lines.push(`  protected: ${protection.protectedBranch ?? 'unknown'}; up-to-date required: ${protection.strict ?? 'unknown'}`);
  lines.push(`  required checks: ${protection.requiredChecks.length ? protection.requiredChecks.join(', ') : '(none)'}`);
  lines.push('  merge required checks:');
  for (const name of MERGE_REQUIRED_CHECKS) {
    lines.push(`    ${name}: ${protection.requiredChecks.includes(name) ? 'required' : 'not-required'}`);
  }
  lines.push(`  source: ${protection.source}`);
  if (protection.status !== 'required') lines.push('  → see doc/CI.md「启用分支保护」');
  return lines.join('\n');
}
