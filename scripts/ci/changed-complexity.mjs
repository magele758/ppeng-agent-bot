// Fail the quick gate when a touched function exceeds the CRAP complexity limit.
// Untouched functions keep their existing debt. Coverage is not required for non-
// console packages: at full coverage the CRAP score is the complexity.
// apps/web-console is scored at 0% coverage (same as the full CRAP gate), so a
// touched function with complexity >= 6 already exceeds the threshold.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { collectFunctions, crapScore } from '../crap/crap-lib.mjs';
import { baseRevision, git } from './base-revision.mjs';

export const COMPLEXITY_LIMIT = 30;
export const WEB_CONSOLE_PREFIX = 'apps/web-console/';
const SOURCE = /\.(tsx|ts|mts|cts|jsx|js|mjs|cjs)$/;

/** Zero-coverage CRAP: C² × 1³ + C = C² + C. */
export function zeroCoverageCrap(complexity) {
  return crapScore(complexity, 0);
}

/** Max complexity that still has zero-coverage CRAP <= threshold (for 30: 5). */
export function maxComplexityAtZeroCoverage(threshold = COMPLEXITY_LIMIT) {
  let complexity = 1;
  while (zeroCoverageCrap(complexity + 1) <= threshold) complexity += 1;
  return complexity;
}

export function isWebConsolePath(file) {
  return file === 'apps/web-console' || file.startsWith(WEB_CONSOLE_PREFIX);
}

/** Complexity ceiling for a path: web-console uses the zero-coverage CRAP bound. */
export function complexityLimitFor(file, limit = COMPLEXITY_LIMIT) {
  return isWebConsolePath(file) ? maxComplexityAtZeroCoverage(limit) : limit;
}

/** 1-based new-file line numbers added or touched by a unified diff. */
export function changedLineSet(diffText) {
  const lines = new Set();
  let next = 0;
  let inHunk = false;
  for (const line of diffText.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      next = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith('\\')) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      lines.add(next);
      next += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      continue;
    } else {
      next += 1;
    }
  }
  return lines;
}

/** Functions over the limit whose body or signature intersects changedLines. Null means the whole file. */
export function overComplexTouched(fileName, text, changedLines, limit = complexityLimitFor(fileName)) {
  return collectFunctions(fileName, text).filter((fn) => {
    if (fn.complexity <= limit) return false;
    if (changedLines == null) return true;
    const owned = new Set([fn.line, ...fn.statementLines.map((line) => line + 1)]);
    for (const line of owned) if (changedLines.has(line)) return true;
    return false;
  });
}

function sourcePaths(root, base) {
  const names = git(root, ['diff', '--name-only', '--diff-filter=ACMR', base, 'HEAD']).split('\n').filter(Boolean);
  return names.filter((name) => SOURCE.test(name) && !name.includes('/dist/') && !name.includes('/node_modules/') && !name.endsWith('.d.ts'));
}

/** First parent of a merge commit is the base that was actually merged. */
export function comparisonBase(root, env = process.env) {
  try {
    const parents = git(root, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(/\s+/).slice(1);
    if (parents.length >= 2) return parents[0];
  } catch { /* A normal commit uses the event base. */ }
  return baseRevision(root, env);
}

function baseFileText(root, base, file) {
  try {
    return git(root, ['show', `${base}:${file}`]);
  } catch {
    return null;
  }
}

/** Map qualified function name -> complexity for a source snapshot. */
export function functionComplexityByName(fileName, text) {
  const map = new Map();
  for (const fn of collectFunctions(fileName, text)) map.set(fn.name, fn.complexity);
  return map;
}

/**
 * Touched functions that fail the quick gate.
 * Non-console: complexity > 30.
 * web-console: zero-coverage CRAP > 30 (complexity > 5). Also fails when a
 * baseline-over function gains complexity (add a branch to existing debt).
 */
export function overComplexChanges(root, env = process.env, limit = COMPLEXITY_LIMIT) {
  const base = comparisonBase(root, env);
  if (!base) return [];
  const found = [];
  for (const file of sourcePaths(root, base)) {
    let text;
    try { text = readFileSync(`${root}/${file}`, 'utf8'); } catch { continue; }
    const fileLimit = complexityLimitFor(file, limit);
    const diff = git(root, ['diff', '--unified=0', base, 'HEAD', '--', file]);
    const changed = changedLineSet(diff);
    const prior = isWebConsolePath(file)
      ? functionComplexityByName(file, baseFileText(root, base, file) ?? '')
      : null;
    for (const fn of overComplexTouched(file, text, changed, fileLimit)) {
      const priorComplexity = prior?.get(fn.name);
      const grewOnDebt = priorComplexity != null
        && zeroCoverageCrap(priorComplexity) > limit
        && fn.complexity > priorComplexity;
      found.push({
        file,
        name: fn.name,
        line: fn.line,
        complexity: fn.complexity,
        zeroCoverageCrap: isWebConsolePath(file) ? zeroCoverageCrap(fn.complexity) : undefined,
        priorComplexity: priorComplexity ?? undefined,
        grewOnDebt: grewOnDebt || undefined,
        rule: isWebConsolePath(file) ? 'web-console-zero-coverage' : 'complexity-hard-cap',
      });
    }
    // Baseline-over web-console functions that gained a branch: catch even if
    // the new complexity somehow sat at the hard-cap boundary (defensive).
    if (prior) {
      for (const fn of collectFunctions(file, text)) {
        const priorComplexity = prior.get(fn.name);
        if (priorComplexity == null) continue;
        if (!(zeroCoverageCrap(priorComplexity) > limit && fn.complexity > priorComplexity)) continue;
        const owned = new Set([fn.line, ...fn.statementLines.map((line) => line + 1)]);
        let touched = false;
        for (const line of owned) if (changed.has(line)) { touched = true; break; }
        if (!touched) continue;
        if (found.some((row) => row.file === file && row.name === fn.name && row.line === fn.line)) continue;
        found.push({
          file,
          name: fn.name,
          line: fn.line,
          complexity: fn.complexity,
          zeroCoverageCrap: zeroCoverageCrap(fn.complexity),
          priorComplexity,
          grewOnDebt: true,
          rule: 'web-console-zero-coverage',
        });
      }
    }
  }
  return found;
}

function describe(fn) {
  if (fn.rule === 'web-console-zero-coverage') {
    const crap = fn.zeroCoverageCrap ?? zeroCoverageCrap(fn.complexity);
    const grew = fn.grewOnDebt ? ` (grew from complexity ${fn.priorComplexity})` : '';
    return `${fn.complexity} crap@0%=${crap}${grew} ${fn.file}:${fn.line} ${fn.name}`;
  }
  return `${fn.complexity} ${fn.file}:${fn.line} ${fn.name}`;
}

function main() {
  const found = overComplexChanges(process.cwd());
  if (!found.length) {
    console.log(`[complexity] no touched function exceeds quick-gate limits (hard cap ${COMPLEXITY_LIMIT}; web-console zero-coverage CRAP > ${COMPLEXITY_LIMIT} ⇒ complexity > ${maxComplexityAtZeroCoverage()})`);
    return;
  }
  for (const fn of found) console.error(`[complexity] ${describe(fn)}`);
  const consoleHits = found.filter((fn) => fn.rule === 'web-console-zero-coverage').length;
  const hardHits = found.length - consoleHits;
  const parts = [];
  if (hardHits) parts.push(`${hardHits} over complexity ${COMPLEXITY_LIMIT}`);
  if (consoleHits) parts.push(`${consoleHits} web-console zero-coverage CRAP > ${COMPLEXITY_LIMIT}`);
  console.error(`[complexity] ${found.length} touched function(s) fail the quick gate (${parts.join('; ')}). Split them; do not wait for full CRAP.`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
