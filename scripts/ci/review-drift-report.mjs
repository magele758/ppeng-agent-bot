// Cheap Formal review-drift report: fingerprints only, no pnpm install required.
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkReview } from '../formal/pairing-verifier.mjs';
import { checkLifecycleReview } from '../formal/lifecycle-verifier.mjs';
import { checkRestartReview } from '../formal/restart-verifier.mjs';
import { checkConcurrencyReview } from '../formal/concurrency-verifier.mjs';

export const REVIEW_GATES = ['pairing', 'lifecycle', 'restart', 'concurrency'];

const CHECKS = {
  pairing: checkReview,
  lifecycle: checkLifecycleReview,
  restart: checkRestartReview,
  concurrency: checkConcurrencyReview,
};

export function collectReviewReports(checks = CHECKS) {
  const reports = {};
  for (const gate of REVIEW_GATES) reports[gate] = checks[gate]();
  return reports;
}

export function statusLine(name, report) {
  const changed = report.changed ?? [];
  return `${name}: ${report.status}${changed.length ? ': ' + changed.join(', ') : ''}`;
}

export function formatAnnotation(path, gate) {
  return `::error file=${path},title=Formal review drift (${gate})::${path} needs review for ${gate}`;
}

export function formatAnnotations(reports) {
  const lines = [];
  for (const gate of REVIEW_GATES) {
    const changed = reports[gate]?.changed ?? [];
    for (const path of changed) lines.push(formatAnnotation(path, gate));
  }
  return lines;
}

export function hasDrift(reports) {
  return REVIEW_GATES.some((gate) => reports[gate]?.status !== 'reviewed');
}

export function formatMarkdownTable(reports) {
  const rows = ['| Gate | Files | Status |', '| --- | --- | --- |'];
  for (const gate of REVIEW_GATES) {
    const report = reports[gate] ?? { status: 'needs-review', changed: [] };
    const files = (report.changed ?? []).join(', ') || '—';
    rows.push(`| ${gate} | ${files} | ${report.status} |`);
  }
  return rows.join('\n');
}

export function formatRemediation() {
  return [
    '## Formal review drift',
    '',
    'Fingerprints drifted. Read the matching `skills/verify-*/SKILL.md` mapping, re-review the changed files, then update only those reviewed paths in the matching `specs/formal/*-review.json` sha256.',
    'Do not bulk-refresh hashes.',
  ].join('\n');
}

export function formatReviewDriftSummary(reports) {
  const parts = [formatMarkdownTable(reports)];
  const annotations = formatAnnotations(reports);
  if (annotations.length) parts.unshift(annotations.join('\n'), '');
  if (hasDrift(reports)) parts.push('', formatRemediation());
  return `${parts.join('\n')}\n`;
}

function writeLines(lines, write) {
  for (const line of lines) write(line);
}

function appendSummary(path, text, appendFile) {
  if (!path) return;
  appendFile(path, text);
}

export function emitReviewedVerificationInputs(reports, options = {}) {
  const env = options.env ?? process.env;
  const write = options.write ?? ((line) => console.log(line));
  const appendFile = options.appendFile ?? appendFileSync;
  writeLines(REVIEW_GATES.map((gate) => statusLine(gate, reports[gate])), write);
  if (env.GITHUB_ACTIONS === 'true') {
    writeLines(formatAnnotations(reports), write);
    if (hasDrift(reports)) appendSummary(env.GITHUB_STEP_SUMMARY, `${formatRemediation()}\n`, appendFile);
  }
  return hasDrift(reports) ? 1 : 0;
}

export function emitReviewDriftReport(reports, options = {}) {
  const env = options.env ?? process.env;
  const write = options.write ?? ((line) => console.log(line));
  const appendFile = options.appendFile ?? appendFileSync;
  writeLines(REVIEW_GATES.map((gate) => statusLine(gate, reports[gate])), write);
  if (env.GITHUB_ACTIONS === 'true') writeLines(formatAnnotations(reports), write);
  appendSummary(env.GITHUB_STEP_SUMMARY, formatReviewDriftSummary(reports), appendFile);
  return hasDrift(reports) ? 1 : 0;
}

function isDirectRun() {
  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectRun()) {
  process.exitCode = emitReviewDriftReport(collectReviewReports());
}
