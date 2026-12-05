// Fail the quick gate when a touched function exceeds the CRAP complexity limit.
// Untouched functions keep their existing debt. Coverage is not required for non-
// console packages: at full coverage the CRAP score is the complexity.
// apps/web-console non-test TS/TSX sources are scored at 0% coverage (same as
// the full CRAP gate), so new or newly over-threshold functions with complexity
// >= 6 fail, and baseline-over functions that gain branches also fail.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { collectFunctions, crapScore } from '../crap/crap-lib.mjs';
import { baseRevision, git } from './base-revision.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');

export const COMPLEXITY_LIMIT = 30;
export const WEB_CONSOLE_PREFIX = 'apps/web-console/';
const SOURCE = /\.(tsx|ts|mts|cts|jsx|js|mjs|cjs)$/;
const WEB_CONSOLE_SOURCE = /\.tsx?$/;
const WEB_CONSOLE_TEST = /\.(test|spec)\.tsx?$/;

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

/** Matches crap-gate.mjs web-console source scope (non-test TS/TSX outside dot-dirs and __fixtures__). */
export function isWebConsoleCrapSource(file) {
  if (!isWebConsolePath(file)) return false;
  if (!WEB_CONSOLE_SOURCE.test(file) || WEB_CONSOLE_TEST.test(file) || file.endsWith('.d.ts')) return false;
  const segments = file.split('/');
  return !segments.includes('__fixtures__') && !segments.some((seg) => seg.startsWith('.'));
}

/** Complexity ceiling for a path: web-console CRAP sources use the zero-coverage CRAP bound. */
export function complexityLimitFor(file, limit = COMPLEXITY_LIMIT) {
  return isWebConsoleCrapSource(file) ? maxComplexityAtZeroCoverage(limit) : limit;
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

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function addTokenSpan(lines, node, sourceFile) {
  const from = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const to = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  for (let line = from; line <= to; line += 1) lines.add(line);
}

function ownLineSet(fnNode, sourceFile) {
  const lines = new Set();
  const visit = (node) => {
    if (node !== fnNode && (isFunctionLike(node) || ts.isClassLike(node))) return;
    const children = node.getChildren(sourceFile);
    if (!children.length) {
      addTokenSpan(lines, node, sourceFile);
      return;
    }
    for (const child of children) visit(child);
  };
  visit(fnNode);
  return lines;
}

function collectOwnLineSets(fileName, text) {
  const kind = /\.[cm]?tsx?$/.test(fileName) ? (fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS) : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const sets = [];
  const visit = (node) => {
    if (isFunctionLike(node) && node.body) sets.push(ownLineSet(node, sourceFile));
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return sets;
}

function intersects(lines, changedLines) {
  for (const line of lines) if (changedLines.has(line)) return true;
  return false;
}

/** Functions over the limit whose signature or body (excluding nested functions) intersects changedLines. Null means the whole file. */
export function overComplexTouched(fileName, text, changedLines, limit = complexityLimitFor(fileName)) {
  const fns = collectFunctions(fileName, text);
  if (!fns.some((fn) => fn.complexity > limit)) return [];
  if (changedLines == null) return fns.filter((fn) => fn.complexity > limit);
  const ownSets = collectOwnLineSets(fileName, text);
  return fns.filter((fn, index) => {
    if (fn.complexity <= limit) return false;
    const owned = ownSets[index] ?? new Set([fn.line, ...fn.statementLines.map((line) => line + 1)]);
    return intersects(owned, changedLines);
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

function webConsoleRatchetHits(file, fns, prior, limit) {
  const hits = [];
  for (const fn of fns) {
    const crap = zeroCoverageCrap(fn.complexity);
    if (crap <= limit) continue;
    const priorComplexity = prior.get(fn.name);
    const priorOver = priorComplexity != null && zeroCoverageCrap(priorComplexity) > limit;
    if (priorOver && fn.complexity <= priorComplexity) continue;
    hits.push({
      file,
      name: fn.name,
      line: fn.line,
      complexity: fn.complexity,
      zeroCoverageCrap: crap,
      priorComplexity: priorComplexity ?? undefined,
      grewOnDebt: priorOver || undefined,
      rule: 'web-console-zero-coverage',
    });
  }
  return hits;
}

function hardCapHits(file, text, changed, limit, prior) {
  return overComplexTouched(file, text, changed, limit).map((fn) => ({
    file,
    name: fn.name,
    line: fn.line,
    complexity: fn.complexity,
    zeroCoverageCrap: prior ? zeroCoverageCrap(fn.complexity) : undefined,
    priorComplexity: prior?.get(fn.name) ?? undefined,
    rule: 'complexity-hard-cap',
  }));
}

function evaluateChangedFile(root, base, file, limit) {
  let text;
  try { text = readFileSync(`${root}/${file}`, 'utf8'); } catch { return []; }
  const diff = git(root, ['diff', '--unified=0', base, 'HEAD', '--', file]);
  const changed = changedLineSet(diff);
  if (!isWebConsoleCrapSource(file)) return hardCapHits(file, text, changed, limit, null);

  const prior = functionComplexityByName(file, baseFileText(root, base, file) ?? '');
  const found = webConsoleRatchetHits(file, collectFunctions(file, text), prior, limit);
  const seen = new Set(found.map((row) => `${row.name}:${row.line}`));
  for (const row of hardCapHits(file, text, changed, limit, prior)) {
    if (!seen.has(`${row.name}:${row.line}`)) found.push(row);
  }
  return found;
}

/**
 * Touched functions that fail the quick gate.
 * Non-console (and test files): touched function with complexity > 30.
 * web-console non-test TS/TSX: zero-coverage CRAP ratchet — new or newly over-threshold
 * functions with CRAP@0% > 30 (complexity >= 6) fail, baseline-over functions that grow
 * complexity fail, and touched functions over the hard cap (> 30) still fail.
 */
export function overComplexChanges(root, env = process.env, limit = COMPLEXITY_LIMIT) {
  const base = comparisonBase(root, env);
  if (!base) return [];
  const found = [];
  for (const file of sourcePaths(root, base)) {
    found.push(...evaluateChangedFile(root, base, file, limit));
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
