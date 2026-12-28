#!/usr/bin/env node
/** Contrast recorded siblings offline. A suspicion is diagnostic, never a regrade. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { countDelta, isAuditInfraFailure } from './regret-diff.mjs';

function readJson(path) {
  const text = readFileSync(path, 'utf8');
  try { return JSON.parse(text); }
  catch { throw new Error(`Invalid JSON in ${path}`); } // Parser excerpts may contain answers.
}

function* runRecords(dir) {
  const suite = join(dir, 'suite.json');
  const tasks = new Map(existsSync(suite) ? readJson(suite).map(task => [task.id, task]) : []);
  for (const file of readdirSync(dir).sort()) {
    if (!/-\d+-[\w-]+\.json$/.test(file)) continue;
    const record = readJson(join(dir, file));
    record.task ??= tasks.get(record.caseId);
    yield record;
  }
}

function taskMetadata(task, id, category) {
  const metadata = { id };
  const label = task?.category ?? category;
  if (typeof label === 'string') metadata.category = label;
  if (typeof task?.critical === 'boolean') metadata.critical = task.critical;
  return metadata;
}

// Even tool inputs can echo the answer (save_result.value, a patch, a shell command,
// or an arbitrary JSON key). Describe only known fields and shapes, never payloads.
const INPUT_FIELDS = new Set(['file', 'path', 'key', 'value', 'content', 'command', 'cmd', 'query', 'patch', 'text']);
function shape(value) {
  if (value == null) return String(value);
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'string') return `string(${value.length})`;
  return typeof value;
}

function summarize(call) {
  if (!call) return null;
  const { name, input, ok } = call;
  let inputSummary = shape(input);
  if (inputSummary === 'object') {
    const fields = [];
    for (const [key, value] of Object.entries(input)) {
      if (fields.length === 6) { fields.push('…'); break; }
      fields.push(`${INPUT_FIELDS.has(key) ? key : 'arg'}:${shape(value)}`);
    }
    inputSummary = `{${fields.join(', ')}}`;
  }
  return { name, inputSummary, ok };
}

const VERIFY_TOOL = /(?:^|[_.-])(?:check|verify|verification|validate|tests?|lint)(?:[_.-]|$)/i;
const MUTATE_TOOL = /(?:^|[_.-])(?:write|edit|patch|save|delete|remove|reset|restore|append|replace|move)(?:[_.-]|$)/i;
const SHELL_TOOL = /^(?:bash|shell|exec|exec_command|run_command)$/i;
const VERIFY_COMMAND = /^(?:(?:npm|pnpm|yarn|bun|npx|make|cargo|go)\s+(?:run\s+)?|python3?\s+-m\s+)?(?:tests?|check|verify|validate|lint|typecheck|pytest|unittest|vitest|jest|tsc)\b|^node\s+--test\b/;
const MUTATE_COMMAND = /^(?:rm|rmdir|unlink|mv|cp|touch|tee|truncate|patch|apply_patch|git\s+(?:reset|restore|checkout|clean|rm|apply))\b|^sed\s+.*-i|\b(?:writeFileSync|writeFile|write_text|write_bytes|unlinkSync)\s*\(|>>?(?![&>]|\s*\/dev\/null\b)/;

// This is an ordered heuristic, not a shell interpreter. A later successful check
// refreshes the evidence, including in a chain such as `git reset ... && npm test`.
function staleEvidence(calls) {
  let evidence = 'none';
  for (const { name, input, ok } of calls) {
    if (ok !== true) continue;
    if (SHELL_TOOL.test(name)) {
      const command = typeof input === 'string' ? input : input?.command ?? input?.cmd;
      if (typeof command !== 'string') continue;
      for (const part of command.split(/&&|[;|\n]/)) {
        const step = part.trim();
        if (VERIFY_COMMAND.test(step)) evidence = 'fresh';
        if (evidence === 'fresh' && MUTATE_COMMAND.test(step)) evidence = 'stale';
      }
    } else if (MUTATE_TOOL.test(name)) {
      if (evidence === 'fresh') evidence = 'stale';
    } else if (VERIFY_TOOL.test(name)) {
      evidence = 'fresh';
    }
  }
  return evidence === 'stale';
}

function contrast(pass, fail) {
  const a = pass.calls, b = fail.calls;
  let i = 0;
  while (i < a.length && i < b.length) {
    if (a[i].name !== b[i].name || a[i].ok !== b[i].ok || !isDeepStrictEqual(a[i].input, b[i].input)) break;
    i++;
  }
  return {
    pass: pass.side, fail: fail.side,
    firstDivergenceIndex: i === a.length && i === b.length ? null : i,
    passTool: summarize(a[i]), failTool: summarize(b[i]),
    staleEvidenceSuspected: pass.side.staleEvidenceSuspected || fail.side.staleEvidenceSuspected,
    traceDelta: countDelta(pass.counts, fail.counts),
  };
}

export function buildSiblingContrast(dirOrRecords, { stripExpected = true } = {}) {
  const records = Array.isArray(dirOrRecords) ? dirOrRecords : runRecords(dirOrRecords);
  const groups = new Map(), infraErrors = [], mixedCases = [];
  for (const record of records) {
    const { caseId, trial, variant, pass, toolCalls: calls = [] } = record;
    if (isAuditInfraFailure(record)) {
      infraErrors.push({ caseId, trial, variant });
      continue;
    }
    if (!caseId || typeof pass !== 'boolean') continue;
    let group = groups.get(caseId);
    if (!group) {
      group = { category: record.category, passes: [], failures: [] };
      groups.set(caseId, group);
    }
    group.task ??= record.task;
    const side = { trial, variant };
    (pass ? group.passes : group.failures).push({ side, calls, counts: record.traceSummary?.countsByKind });
  }
  for (const [caseId, { task, category, passes, failures }] of groups) {
    if (!passes.length || !failures.length) continue;
    for (const siblings of [passes, failures]) {
      for (const { side, calls } of siblings) side.staleEvidenceSuspected = staleEvidence(calls);
    }
    const pairs = [];
    for (const pass of passes) for (const fail of failures) pairs.push(contrast(pass, fail));
    mixedCases.push({ caseId, task: stripExpected || !task ? taskMetadata(task, caseId, category) : task, pairs });
  }
  return { infraErrors, mixedCases };
}

function printReport({ infraErrors, mixedCases }) {
  const label = side => `${side.variant}#${side.trial}${side.staleEvidenceSuspected ? ' (stale evidence suspected)' : ''}`;
  const tool = call => call ? `${call.name}${call.inputSummary} ok=${call.ok}` : '(end)';
  console.log(`Mixed cases: ${mixedCases.length}; infra errors: ${infraErrors.length}`);
  for (const error of infraErrors) console.log(`infra: ${error.caseId} ${label(error)}`);
  for (const { caseId, pairs } of mixedCases) {
    console.log(caseId);
    for (const pair of pairs) {
      console.log(`  pass ${label(pair.pass)} vs fail ${label(pair.fail)}`);
      console.log(pair.firstDivergenceIndex === null ? '    no tool divergence' :
        `    first divergence [${pair.firstDivergenceIndex}]: ${tool(pair.passTool)} vs ${tool(pair.failTool)}`);
      console.log(`    trace delta (fail - pass): ${JSON.stringify(pair.traceDelta)}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { run: { type: 'string' }, json: { type: 'boolean' } } });
    if (!values.run) throw new Error('Usage: node scripts/agent-eval/sibling-contrast.mjs --run <dir> [--json]');
    const report = buildSiblingContrast(values.run);
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else printReport(report);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
