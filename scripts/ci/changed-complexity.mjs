// Fail the quick gate when a touched function exceeds the CRAP complexity limit.
// Untouched functions keep their existing debt. Coverage is not required for non-
// console packages: at full coverage the CRAP score is the complexity.
// apps/web-console non-test TS/TSX sources are scored at 0% coverage (same as
// the full CRAP gate), so new or newly over-threshold functions with complexity
// >= 6 fail, and baseline-over functions that gain branches also fail.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { allowedCrap, collectFunctions, crapScore } from '../crap/crap-lib.mjs';
import {
  DiffTargetError,
  fileUnifiedDiff,
  listChangedFiles,
  listUntrackedFiles,
  normalizeRelPath,
  parseCliBase,
  readBaseFileText,
  readWorkingTreeFile,
  resolveDiffTarget,
} from './diff-target.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');

export const COMPLEXITY_LIMIT = 30;
export const WEB_CONSOLE_PREFIX = 'apps/web-console/';
const SOURCE = /\.(tsx|ts|mts|cts|jsx|js|mjs|cjs)$/;
const WEB_CONSOLE_SOURCE = /\.tsx?$/;
const WEB_CONSOLE_TEST = /\.(test|spec)\.tsx?$/;
const BASELINE_REL = 'scripts/crap/crap-baseline.json';
const ZERO_COVERAGE_MIN_COMPLEXITY = 6;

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

/** First parent of a merge commit is the base that was actually merged. */
export function comparisonBase(root, env = process.env) {
  return resolveDiffTarget(root, env)?.base ?? null;
}

/** Map qualified function name -> complexity for a source snapshot. */
export function functionComplexityByName(fileName, text) {
  const map = new Map();
  for (const fn of collectFunctions(fileName, text)) map.set(fn.name, fn.complexity);
  return map;
}

function snapshotOptions(options = {}) {
  return {
    limit: options.limit ?? COMPLEXITY_LIMIT,
    baselineMap: options.baselineMap ?? null,
    changedLines: options.changedLines ?? null,
  };
}

function isBackendCrapRoot(file) {
  if (file.startsWith('apps/daemon/src/') || file.startsWith('apps/cli/src/')) return true;
  return /^packages\/[^/]+\/src\//.test(file);
}

function isNonTestTs(file) {
  if (!/\.tsx?$/.test(file) || file.endsWith('.d.ts')) return false;
  if (/\.(test|spec)\.tsx?$/.test(file)) return false;
  const segments = file.split('/');
  return !segments.includes('__fixtures__') && !segments.some((seg) => seg.startsWith('.'));
}

function isCrapGateSource(file) {
  if (isWebConsoleCrapSource(file)) return true;
  return isBackendCrapRoot(file) && isNonTestTs(file);
}

function isPackagesCrapSource(file) {
  return /^packages\/[^/]+\/src\//.test(file) && isNonTestTs(file);
}

function isDaemonOrCliCrapSource(file) {
  if (!file.startsWith('apps/daemon/src/') && !file.startsWith('apps/cli/src/')) return false;
  return isNonTestTs(file);
}

function isInspectedSource(file) {
  const rel = normalizeRelPath(file);
  if (!SOURCE.test(rel)) return false;
  if (rel.includes('/dist/') || rel.includes('/node_modules/')) return false;
  return !rel.endsWith('.d.ts');
}

function fallbackOwned(fn) {
  return new Set([fn.line, ...fn.statementLines.map((line) => line + 1)]);
}

function functionIsTouched(changedLines, owned) {
  if (changedLines == null) return true;
  return intersects(owned, changedLines);
}

function alreadyHit(hits, fn) {
  return hits.some((row) => row.name === fn.name && row.line === fn.line);
}

function baselineEntry(baselineMap, file, name) {
  if (!baselineMap) return null;
  return baselineMap[`${file}::${name}`] ?? null;
}

function fileHasPositiveCoverage(file, baselineMap) {
  const prefix = `${file}::`;
  for (const [key, entry] of Object.entries(baselineMap)) {
    if (key.startsWith(prefix) && entry?.coverage > 0) return true;
  }
  return false;
}

function requiredCoveragePctFor(complexity, threshold = COMPLEXITY_LIMIT) {
  if (complexity <= 0) return 0;
  const room = threshold - complexity;
  if (room <= 0) return 100;
  const uncovered = Math.cbrt(room / (complexity * complexity));
  return Math.ceil((1 - uncovered) * 100);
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

function hardCapHit(file, fn, prior, limit) {
  return {
    file,
    name: fn.name,
    line: fn.line,
    complexity: fn.complexity,
    zeroCoverageCrap: prior ? zeroCoverageCrap(fn.complexity) : undefined,
    priorComplexity: prior?.get(fn.name) ?? undefined,
    rule: 'complexity-hard-cap',
  };
}

function pushHardCapHit(hits, ctx, fn, touched) {
  if (!touched || fn.complexity <= ctx.limit) return;
  if (alreadyHit(hits, fn)) return;
  hits.push(hardCapHit(ctx.file, fn, ctx.prior, ctx.limit));
}

function pushZeroCoverageGrowth(hits, ctx, fn, prior) {
  if (prior.coverage !== 0) return;
  if (!(fn.complexity > prior.complexity)) return;
  hits.push({
    file: ctx.file,
    name: fn.name,
    line: fn.line,
    complexity: fn.complexity,
    priorComplexity: prior.complexity,
    grewOnDebt: true,
    rule: 'baseline-zero-coverage-growth',
  });
}

function pushCrapProxyHit(hits, ctx, fn, prior) {
  if (!(prior.coverage > 0)) return;
  const proxy = crapScore(fn.complexity, prior.coverage);
  if (!(proxy > allowedCrap(prior.crap, prior.coverage))) return;
  hits.push({
    file: ctx.file,
    name: fn.name,
    line: fn.line,
    complexity: fn.complexity,
    priorComplexity: prior.complexity,
    rule: 'baseline-crap-proxy',
  });
}

function pushBaselineHits(hits, ctx, fn, touched) {
  if (!touched || !ctx.baselineMap) return;
  if (!isCrapGateSource(ctx.file)) return;
  const prior = baselineEntry(ctx.baselineMap, ctx.file, fn.name);
  if (!prior) return;
  pushZeroCoverageGrowth(hits, ctx, fn, prior);
  pushCrapProxyHit(hits, ctx, fn, prior);
}

function isNewUncoveredDaemonFn(ctx, fn) {
  if (!isDaemonOrCliCrapSource(ctx.file)) return false;
  if (!ctx.baselineMap || ctx.prior.has(fn.name)) return false;
  if (fn.complexity < ZERO_COVERAGE_MIN_COMPLEXITY) return false;
  return !fileHasPositiveCoverage(ctx.file, ctx.baselineMap);
}

function pushUncoveredNewHit(hits, ctx, fn) {
  if (!isNewUncoveredDaemonFn(ctx, fn)) return;
  hits.push({
    file: ctx.file,
    name: fn.name,
    line: fn.line,
    complexity: fn.complexity,
    rule: 'uncovered-file-new-function',
  });
}

function inPackageWarningBand(fn, limit) {
  return fn.complexity >= ZERO_COVERAGE_MIN_COMPLEXITY && fn.complexity <= limit;
}

function shouldWarnPackageFn(hits, ctx, fn, touched) {
  if (!touched || alreadyHit(hits, fn)) return false;
  if (!isPackagesCrapSource(ctx.file)) return false;
  return inPackageWarningBand(fn, ctx.limit);
}

function packageWarning(ctx, fn) {
  const requiredCoveragePct = requiredCoveragePctFor(fn.complexity, ctx.limit);
  return {
    file: ctx.file,
    name: fn.name,
    line: fn.line,
    complexity: fn.complexity,
    requiredCoveragePct,
    message: `${fn.complexity} ${ctx.file}:${fn.line} ${fn.name} needs >= ${requiredCoveragePct}% coverage to stay within CRAP ${ctx.limit}`,
  };
}

function pushPackageWarning(warnings, hits, ctx, fn, touched) {
  if (!shouldWarnPackageFn(hits, ctx, fn, touched)) return;
  warnings.push(packageWarning(ctx, fn));
}

function appendFunctionFindings(hits, warnings, ctx, fn, index) {
  const owned = ctx.ownSets[index] ?? fallbackOwned(fn);
  const touched = functionIsTouched(ctx.changedLines, owned);
  pushHardCapHit(hits, ctx, fn, touched);
  pushBaselineHits(hits, ctx, fn, touched);
  pushUncoveredNewHit(hits, ctx, fn);
  pushPackageWarning(warnings, hits, ctx, fn, touched);
}

/**
 * Score one source snapshot.
 * @returns {{ hits: object[], warnings: object[] }}
 */
export function evaluateSnapshot(file, nextText, priorText, options) {
  const { limit, baselineMap, changedLines } = snapshotOptions(options);
  const text = nextText ?? '';
  const fns = collectFunctions(file, text);
  const prior = functionComplexityByName(file, priorText ?? '');
  const ownSets = collectOwnLineSets(file, text);
  const hits = isWebConsoleCrapSource(file) ? webConsoleRatchetHits(file, fns, prior, limit) : [];
  const warnings = [];
  const ctx = { file, limit, baselineMap, changedLines, prior, ownSets };
  for (let index = 0; index < fns.length; index += 1) {
    appendFunctionFindings(hits, warnings, ctx, fns[index], index);
  }
  return { hits, warnings };
}

function parseBaselineFunctions(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw)?.functions ?? null;
  } catch {
    return null;
  }
}

function loadBaselineMap(root, base) {
  const fromGit = parseBaselineFunctions(readBaseFileText(root, base, BASELINE_REL));
  if (fromGit) return fromGit;
  return parseBaselineFunctions(readWorkingTreeFile(root, BASELINE_REL));
}

function changedLinesForRepoFile(root, spec, file, priorText, untracked) {
  if (untracked.has(file) || priorText == null) return null;
  return changedLineSet(fileUnifiedDiff(root, spec, file, 0));
}

function evaluateRepoFile(root, spec, file, untracked, baselineMap, limit) {
  const nextText = readWorkingTreeFile(root, file);
  if (nextText == null) return { hits: [], warnings: [] };
  const priorText = readBaseFileText(root, spec.base, file);
  const changedLines = changedLinesForRepoFile(root, spec, file, priorText, untracked);
  return evaluateSnapshot(file, nextText, priorText, { limit, baselineMap, changedLines });
}

function scoreChangedFiles(root, spec, files, untracked, baselineMap, limit) {
  const hits = [];
  const warnings = [];
  for (const file of files) {
    const result = evaluateRepoFile(root, spec, file, untracked, baselineMap, limit);
    hits.push(...result.hits);
    warnings.push(...result.warnings);
  }
  return { hits, warnings };
}

function collectComplexityFindings(root, env, limit, explicitBase = null) {
  const spec = resolveDiffTarget(root, env, explicitBase);
  if (!spec?.base) return { hits: [], warnings: [] };
  const baselineMap = loadBaselineMap(root, spec.base);
  const files = listChangedFiles(root, env, explicitBase).map(normalizeRelPath).filter(isInspectedSource);
  const untracked = new Set(listUntrackedFiles(root).map(normalizeRelPath));
  return scoreChangedFiles(root, spec, files, untracked, baselineMap, limit);
}

/**
 * Touched functions that fail the quick gate.
 * Non-console (and test files): touched function with complexity > 30.
 * web-console non-test TS/TSX: zero-coverage CRAP ratchet — new or newly over-threshold
 * functions with CRAP@0% > 30 (complexity >= 6) fail, baseline-over functions that grow
 * complexity fail, and touched functions over the hard cap (> 30) still fail.
 */
export function overComplexChanges(root, env = process.env, limit = COMPLEXITY_LIMIT) {
  return collectComplexityFindings(root, env, limit).hits;
}

function describeConsole(fn) {
  const crap = fn.zeroCoverageCrap ?? zeroCoverageCrap(fn.complexity);
  const grew = fn.grewOnDebt ? ` (grew from complexity ${fn.priorComplexity})` : '';
  return `${fn.complexity} crap@0%=${crap}${grew} ${fn.file}:${fn.line} ${fn.name}`;
}

function describeDefault(fn) {
  if (fn.rule && fn.rule !== 'complexity-hard-cap') {
    return `${fn.complexity} ${fn.file}:${fn.line} ${fn.name} [${fn.rule}]`;
  }
  return `${fn.complexity} ${fn.file}:${fn.line} ${fn.name}`;
}

function describe(fn) {
  if (fn.rule === 'web-console-zero-coverage') return describeConsole(fn);
  return describeDefault(fn);
}

function describeWarning(row) {
  return row.message ?? `${row.complexity} ${row.file}:${row.line} ${row.name} needs >= ${row.requiredCoveragePct}% coverage`;
}

function printWarnings(warnings) {
  for (const row of warnings) console.error(`[complexity] warning: ${describeWarning(row)}`);
}

function hitSummary(found) {
  const consoleHits = found.filter((fn) => fn.rule === 'web-console-zero-coverage').length;
  const hardHits = found.filter((fn) => fn.rule === 'complexity-hard-cap').length;
  const otherHits = found.length - consoleHits - hardHits;
  const parts = [];
  if (hardHits) parts.push(`${hardHits} over complexity ${COMPLEXITY_LIMIT}`);
  if (consoleHits) parts.push(`${consoleHits} web-console zero-coverage CRAP > ${COMPLEXITY_LIMIT}`);
  if (otherHits) parts.push(`${otherHits} baseline CRAP ratchet`);
  return parts.join('; ');
}

function failHits(found) {
  for (const fn of found) console.error(`[complexity] ${describe(fn)}`);
  console.error(`[complexity] ${found.length} touched function(s) fail the quick gate (${hitSummary(found)}). Split them; do not wait for full CRAP.`);
  process.exitCode = 1;
}

function isDiffTargetError(error) {
  return error instanceof DiffTargetError || error?.name === 'DiffTargetError';
}

function failDiffTarget(error) {
  console.error(`[complexity] ${error.message}`);
  process.exitCode = 1;
}

function runCli(root, env, argv) {
  const explicitBase = parseCliBase(argv);
  const { hits, warnings } = collectComplexityFindings(root, env, COMPLEXITY_LIMIT, explicitBase);
  printWarnings(warnings);
  if (!hits.length) {
    console.log(`[complexity] no touched function exceeds quick-gate limits (hard cap ${COMPLEXITY_LIMIT}; web-console zero-coverage CRAP > ${COMPLEXITY_LIMIT} ⇒ complexity > ${maxComplexityAtZeroCoverage()})`);
    return;
  }
  failHits(hits);
}

function main() {
  try {
    runCli(process.cwd(), process.env, process.argv.slice(2));
  } catch (error) {
    if (isDiffTargetError(error)) return failDiffTarget(error);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
