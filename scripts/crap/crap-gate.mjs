#!/usr/bin/env node
/**
 * CRAP release gate.
 *
 *   pnpm run test:crap                     run unit + agent-loop vitest with coverage, then gate
 *   pnpm run test:crap --preflight      check runner/provider resolution without running tests
 *   pnpm run test:crap --update-baseline  accept the current debt as the new baseline
 *   node scripts/crap/crap-gate.mjs --node-cov <dir> --vitest-cov <coverage-final.json>
 *                                         reuse coverage collected by an earlier CI step
 *
 * Exit codes: 0 pass, 1 gate failed, 2 could not compute (e.g. a test suite failed).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBin, sanitizeScriptEnv } from '../spawn-utils.mjs';
import { attachIsolatedTmp } from '../ci/test-tmpdir.mjs';
import { resolveCoverageToolchain } from './coverage-toolchain.mjs';
import {
  DEFAULT_THRESHOLD,
  allowedCrap,
  buildBaseline,
  collectFunctions,
  coveredLinesFromIstanbul,
  coveredSourceLines,
  decodeMappings,
  evaluateGate,
  paintV8Functions,
  scoreFunctions,
} from './crap-lib.mjs';

import { baseRevision, git, compareBaselines } from '../ci/base-revision.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_PATH = path.join(ROOT, 'scripts/crap/crap-baseline.json');
const SOURCE_ROOTS = ['packages/*/src', 'apps/daemon/src', 'apps/cli/src', 'apps/web-console'];

function parseArgs(argv) {
  const args = { threshold: DEFAULT_THRESHOLD, out: path.join(ROOT, 'coverage/crap'), update: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--update-baseline') args.update = true;
    else if (a === '--preflight') args.preflight = true;
    else if (a === '--node-cov') args.nodeCov = path.resolve(argv[++i]);
    else if (a === '--vitest-cov') args.vitestCov = path.resolve(argv[++i]);
    else if (a === '--threshold') args.threshold = Number(argv[++i]);
    else if (a === '--out') args.out = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isFinite(args.threshold) || args.threshold <= 0) throw new Error('--threshold must be a positive number');
  return args;
}

function run(cmd, cmdArgs, opts) {
  console.log(`[crap] $ ${cmd} ${cmdArgs.join(' ')}`);
  const res = spawnSync(cmd, cmdArgs, {
    stdio: 'inherit', ...opts, env: sanitizeScriptEnv(opts?.env ?? process.env)
  });
  if (res.status !== 0) {
    console.error(`[crap] command failed (exit ${res.status}); coverage would be incomplete, aborting.`);
    process.exit(2);
  }
}

function collectNodeCoverage(tmp, env) {
  const dir = path.join(tmp, 'v8');
  run(resolveBin('pnpm'), ['run', 'test:unit'], { cwd: ROOT, env: { ...env, NODE_V8_COVERAGE: dir } });
  return dir;
}

function collectVitestCoverage(tmp, cli, env) {
  const dir = path.join(tmp, 'vitest');
  run(
    process.execPath,
    [
      cli, 'run',
      '--coverage.enabled', '--coverage.provider=v8', '--coverage.reporter=json',
      `--coverage.reportsDirectory=${dir}`,
    ],
    { cwd: path.join(ROOT, 'packages/agent-loop'), env },
  );
  return path.join(dir, 'coverage-final.json');
}

export function listSourceFiles() {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== '__fixtures__' && !e.name.startsWith('.') && e.name !== 'dist') walk(p);
      } else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) {
        files.push(p);
      }
    }
  };
  for (const pattern of SOURCE_ROOTS) {
    const [head, tail] = pattern.split('/*/');
    const bases = tail
      ? fs.readdirSync(path.join(ROOT, head)).map((d) => path.join(ROOT, head, d, tail))
      : [path.join(ROOT, pattern)];
    for (const base of bases) if (fs.existsSync(base)) walk(base);
  }
  return files.sort();
}

function addLines(map, file, lines) {
  let set = map.get(file);
  if (!set) map.set(file, (set = new Set()));
  for (const l of lines) set.add(l);
}

function linesFromPaint(text, paint) {
  const lines = new Set();
  let line = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) line++;
    else if (paint[i] && c !== 32 && c !== 9 && c !== 13) lines.add(line);
  }
  return lines;
}

function isNodeModulePath(file) {
  return file.includes(`${path.sep}node_modules${path.sep}`);
}

function isDistScript(file) {
  return file.includes(`${path.sep}dist${path.sep}`) && file.endsWith('.js');
}

function isRepoSourceScript(file, sourceSet) {
  return file.startsWith(ROOT) && sourceSet.has(file);
}

function isRepoDistScript(file) {
  return file.startsWith(ROOT) && isDistScript(file);
}

function acceptKnownScript(file, sourceSet) {
  if (isRepoSourceScript(file, sourceSet)) return true;
  return isRepoDistScript(file);
}

function acceptCompiledScript(file) {
  if (file.endsWith('.cjs')) return true;
  if (file.startsWith(ROOT)) return false;
  return file.endsWith('.js');
}

function acceptCoverageScript(file, sourceSet) {
  if (isNodeModulePath(file)) return false;
  if (acceptKnownScript(file, sourceSet)) return true;
  return acceptCompiledScript(file);
}

function scriptFile(script) {
  const url = script?.url;
  if (typeof url !== 'string') return '';
  if (!url.startsWith('file://')) return '';
  return fileURLToPath(url);
}

function mergePaint(prev, paint) {
  for (let i = 0; i < paint.length; i++) prev[i] |= paint[i];
}

function tsxModuleFallback(covDir, file) {
  if (!file.endsWith('.cjs')) return '';
  const normalized = file.replaceAll('\\', '/');
  if (!normalized.includes('/tsx-modules/')) return '';
  return path.join(covDir, 'tsx-modules', path.basename(file));
}

function locateCoverageScript(file, covDir) {
  if (fs.existsSync(file)) return file;
  const fallback = tsxModuleFallback(covDir, file);
  if (fallback && fs.existsSync(fallback)) return fallback;
  return '';
}

function rememberScript(paints, texts, script, file, covDir) {
  if (!texts.has(file)) {
    const located = locateCoverageScript(file, covDir);
    if (!located) return;
    texts.set(file, fs.readFileSync(located, 'utf8'));
  }
  const paint = paintV8Functions(script.functions, texts.get(file).length);
  const prev = paints.get(file);
  if (!prev) paints.set(file, paint);
  else mergePaint(prev, paint);
}

function absorbCoverageFile(paints, texts, covDir, name, sourceSet) {
  if (!name.endsWith('.json')) return;
  const data = JSON.parse(fs.readFileSync(path.join(covDir, name), 'utf8'));
  for (const script of data.result ?? []) {
    const file = scriptFile(script);
    if (!file || file.includes(`${path.sep}node_modules${path.sep}`)) continue;
    if (!acceptCoverageScript(file, sourceSet)) continue;
    rememberScript(paints, texts, script, file, covDir);
  }
}

function inlineMapSpec(text) {
  const marker = 'sourceMappingURL=';
  const at = text.lastIndexOf(marker);
  if (at < 0) return '';
  return text.slice(at + marker.length).trim().split(/\s/)[0].replace(/\*\/$/, '');
}

function decodeJsonBase64(payload) {
  try {
    return JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function parseInlineMap(spec) {
  if (!spec.startsWith('data:application/json')) return null;
  const comma = spec.indexOf(',');
  if (comma < 0) return null;
  return decodeJsonBase64(spec.slice(comma + 1));
}

function readInlineSourceMap(text) {
  return parseInlineMap(inlineMapSpec(text));
}

function sidecarSourceMap(file) {
  const mapPath = `${file}.map`;
  if (!fs.existsSync(mapPath)) return null;
  return { map: JSON.parse(fs.readFileSync(mapPath, 'utf8')), mapDir: path.dirname(mapPath) };
}

function sourceMapFor(file, text) {
  const inline = readInlineSourceMap(text);
  if (inline && inline.mappings) return { map: inline, mapDir: path.dirname(file) };
  return sidecarSourceMap(file);
}

function resolveMappedSource(mapDir, map, source) {
  if (!source) return '';
  if (source.startsWith('file://')) return fileURLToPath(source);
  return path.resolve(path.resolve(mapDir, map.sourceRoot ?? ''), source);
}

function realpathInSet(sourceSet, candidate) {
  try {
    const real = fs.realpathSync(candidate);
    if (sourceSet.has(real)) return real;
  } catch {
    return null;
  }
  return null;
}

function webConsoleRel(candidate) {
  const markers = [
    `${path.sep}apps${path.sep}web-console${path.sep}`,
    '/apps/web-console/',
    '\\apps\\web-console\\',
  ];
  for (const marker of markers) {
    const at = candidate.lastIndexOf(marker);
    if (at >= 0) return candidate.slice(at + marker.length);
  }
  return '';
}

function mappedWebConsole(sourceSet, candidate) {
  const rel = webConsoleRel(candidate);
  if (!rel) return null;
  const local = path.join(ROOT, 'apps', 'web-console', ...rel.split(/[/\\]/));
  if (sourceSet.has(local)) return local;
  return realpathInSet(sourceSet, local);
}

function canonicalSource(sourceSet, candidate) {
  if (!candidate) return null;
  if (sourceSet.has(candidate)) return candidate;
  return realpathInSet(sourceSet, candidate) ?? mappedWebConsole(sourceSet, candidate);
}

function mapSourceAt(map, idx) {
  const sources = map.sources;
  if (!sources) return '';
  return sources[idx] || '';
}

function recordSourceLines(covered, found, idx, lines, sourceSet) {
  const abs = resolveMappedSource(found.mapDir, found.map, mapSourceAt(found.map, idx));
  const src = canonicalSource(sourceSet, abs);
  if (src) addLines(covered, src, lines);
}

function recordMappedLines(covered, found, text, paint, sourceSet) {
  let decoded;
  try {
    decoded = decodeMappings(found.map.mappings || '');
  } catch {
    return;
  }
  const bySource = coveredSourceLines(text, paint, decoded);
  for (const [idx, lines] of bySource) recordSourceLines(covered, found, idx, lines, sourceSet);
}

function applyGeneratedCoverage(covered, file, text, paint, sourceSet) {
  const found = sourceMapFor(file, text);
  if (!found) return;
  recordMappedLines(covered, found, text, paint, sourceSet);
}

function paintToCovered(paints, texts, sourceSet) {
  const covered = new Map();
  for (const [file, paint] of paints) {
    const text = texts.get(file);
    if (sourceSet.has(file)) addLines(covered, file, linesFromPaint(text, paint));
    else applyGeneratedCoverage(covered, file, text, paint, sourceSet);
  }
  return covered;
}

/** Merges every process' V8 coverage, then maps dist JS and inline-mapped bundles back to TS source lines. */
export function nodeCoveredLines(covDir, sourceSet) {
  const paints = new Map();
  const texts = new Map();
  for (const name of fs.readdirSync(covDir)) absorbCoverageFile(paints, texts, covDir, name, sourceSet);
  return paintToCovered(paints, texts, sourceSet);
}

/** One `git cat-file --batch` round trip. `.trimEnd()` matches `git show`. */
function readBlobs(rev, files) {
  if (files.length === 0) return [];
  const result = spawnSync('git', ['cat-file', '--batch'], {
    cwd: ROOT,
    input: files.map((file) => `${rev}:${file}\n`).join(''),
    maxBuffer: 1 << 30,
    env: sanitizeScriptEnv(),
  });
  if (result.error || result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8').trim() : '';
    throw new Error(`git cat-file --batch: ${stderr || result.error?.message || result.status}`);
  }
  const buf = result.stdout;
  const texts = [];
  let offset = 0;
  for (const file of files) {
    const newline = buf.indexOf(0x0a, offset);
    if (newline < 0) throw new Error(`git cat-file --batch: truncated header for ${file}`);
    const header = buf.toString('utf8', offset, newline);
    if (header.endsWith(' missing')) throw new Error(`git cat-file --batch: ${header}`);
    const size = Number(header.split(' ')[2]);
    if (!Number.isInteger(size) || size < 0) throw new Error(`git cat-file --batch: bad header for ${file}: ${header}`);
    offset = newline + 1;
    const end = offset + size;
    if (end > buf.length) throw new Error(`git cat-file --batch: truncated blob for ${file}`);
    texts.push(buf.toString('utf8', offset, end).trimEnd());
    offset = end;
    if (buf[offset] !== 0x0a) throw new Error(`git cat-file --batch: missing trailer for ${file}`);
    offset += 1;
  }
  if (offset !== buf.length) throw new Error('git cat-file --batch: trailing bytes');
  return texts;
}

function fmtPct(cov) {
  return `${Math.round(cov * 100)}%`;
}

function tableRows(rows, withBaseline) {
  return rows
    .map((r) => {
      const base = withBaseline ? ` | ${r.baselineCrap} (≤ ${Math.round(allowedCrap(r.baselineCrap, r.baselineCoverage) * 10) / 10})` : '';
      return `| ${r.crap} | ${r.complexity} | ${fmtPct(r.coverage)}${base} | \`${r.file}:${r.line}\` \`${r.name}\` |`;
    })
    .join('\n');
}

function renderMarkdown(result, rows, args, metadata) {
  const lines = [];
  lines.push(`## CRAP gate: ${result.pass ? 'PASS' : 'FAIL'}`);
  lines.push('');
  lines.push(`Runtime: Node ${metadata.node} (${metadata.platform}/${metadata.arch}); ` +
    `Vitest ${metadata.vitest}; coverage-v8 ${metadata.coverageV8}.`, '');
  lines.push(
    `Threshold ${args.threshold}. Functions scored: ${rows.length}. ` +
      `Over threshold: ${result.debtCount} (all baselined unless listed below).`,
  );
  if (result.newViolations.length) {
    lines.push('', `### New functions over threshold (${result.newViolations.length})`, '');
    lines.push('Add tests (raise coverage) or split the function (lower complexity).', '');
    lines.push('| CRAP | complexity | coverage | function |', '|---:|---:|---:|---|');
    lines.push(tableRows(result.newViolations, false));
  }
  if (result.regressions.length) {
    lines.push('', `### Baselined functions that got worse (${result.regressions.length})`, '');
    lines.push('| CRAP | complexity | coverage | baseline (allowed) | function |', '|---:|---:|---:|---:|---|');
    lines.push(tableRows(result.regressions, true));
  }
  if (result.improved.length) {
    lines.push(
      '',
      `${result.improved.length} baselined function(s) improved or were removed; ` +
        'run `pnpm run test:crap --update-baseline` to lock in the gain.',
    );
  }
  const worst = [...rows].sort((a, b) => b.crap - a.crap).slice(0, 15);
  lines.push('', '<details><summary>Top 15 riskiest functions</summary>', '');
  lines.push('| CRAP | complexity | coverage | function |', '|---:|---:|---:|---|');
  lines.push(tableRows(worst, false));
  lines.push('', '</details>', '');
  return lines.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const toolchain = resolveCoverageToolchain(ROOT);
  console.log(`[crap] toolchain ${JSON.stringify(toolchain.metadata)}`);
  if (args.preflight) return;
  const base = baseRevision(ROOT);
  if (!base) throw new Error('CRAP gate requires a Git base revision');
  const baseline = JSON.parse(git(ROOT, ['show', base + ':scripts/crap/crap-baseline.json']));
  // Bootstrap newly scanned web code from the BASE tree, never from candidate scores.
  const baseWeb = git(ROOT, ['ls-tree', '-r', '--name-only', base, '--', 'apps/web-console']).split('\n')
    .filter(f => /\.tsx?$/.test(f) && !/\.(test|spec)\.tsx?$/.test(f) && !f.endsWith('.d.ts'));
  const baseSources = readBlobs(base, baseWeb);
  for (let i = 0; i < baseWeb.length; i++) {
    const file = baseWeb[i];
    const source = baseSources[i];
    const debt = buildBaseline(scoreFunctions(file, collectFunctions(file, source)), baseline.threshold);
    for (const [key, entry] of Object.entries(debt.functions)) baseline.functions[key] ??= entry;
  }
  const local = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const relaxations = compareBaselines(baseline, local);
  if (args.threshold > baseline.threshold) relaxations.push('CRAP threshold exceeds base threshold');
  if (relaxations.length) throw new Error(relaxations.join('\n'));

  // `run()` calls process.exit(2) on a failed suite, which skips `finally`.
  // The exit hook still deletes the coverage dir (hundreds of MB of V8 JSON).
  let crapTmp;
  let isolatedCleanup = () => {};
  let tempsCleaned = false;
  const cleanupTemps = () => {
    if (tempsCleaned) return;
    tempsCleaned = true;
    if (crapTmp) {
      try { fs.rmSync(crapTmp, { recursive: true, force: true }); } catch { /* best-effort */ }
      crapTmp = undefined;
    }
    const finish = isolatedCleanup;
    isolatedCleanup = () => {};
    try { finish(); } catch { /* best-effort */ }
  };
  let signaled = false;
  const onSignal = (code) => {
    if (signaled) return;
    signaled = true;
    cleanupTemps();
    process.exit(code);
  };
  process.on('exit', cleanupTemps);
  process.on('SIGINT', () => onSignal(130));
  process.on('SIGTERM', () => onSignal(143));
  process.on('SIGHUP', () => onSignal(129));

  let exitCode = 1;
  try {
    crapTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crap-'));
    let childEnv = sanitizeScriptEnv();
    if (!args.nodeCov || !args.vitestCov) {
      // Own the signals here so SIGINT also removes `crap-*`, not only ppeng-t-*.
      const isolated = attachIsolatedTmp(childEnv, { registerSignals: false });
      isolatedCleanup = typeof isolated.cleanup === 'function' ? isolated.cleanup : () => {};
      childEnv = isolated.env ?? childEnv;
    }
    const nodeCov = args.nodeCov ?? collectNodeCoverage(crapTmp, childEnv);
    const vitestCov = args.vitestCov ?? collectVitestCoverage(crapTmp, toolchain.cli, childEnv);
    if (!fs.existsSync(nodeCov)) throw new Error(`node coverage dir not found: ${nodeCov}`);
    if (!fs.existsSync(vitestCov)) throw new Error(`vitest coverage file not found: ${vitestCov}`);

    const sources = listSourceFiles();
    const sourceSet = new Set(sources);
    const covered = nodeCoveredLines(nodeCov, sourceSet);
    const vitest = JSON.parse(fs.readFileSync(vitestCov, 'utf8'));
    for (const [file, fileCov] of Object.entries(vitest)) {
      if (sourceSet.has(file)) addLines(covered, file, coveredLinesFromIstanbul(fileCov));
    }

    const rows = [];
    for (const abs of sources) {
      const rel = path.relative(ROOT, abs).split(path.sep).join('/');
      const fns = collectFunctions(abs, fs.readFileSync(abs, 'utf8'));
      rows.push(...scoreFunctions(rel, fns, covered.get(abs)));
    }

    fs.mkdirSync(args.out, { recursive: true });
    if (args.update) {
      const baseline = buildBaseline(rows, args.threshold);
      fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
      console.log(`[crap] baseline updated: ${Object.keys(baseline.functions).length} function(s) over ${args.threshold}`);
    }
    const result = evaluateGate(rows, baseline, args.threshold);
    const metadata = {
      ...toolchain.metadata,
      generatedAt: new Date().toISOString(),
      coverageMode: args.nodeCov || args.vitestCov ? 'reused' : 'fresh'
    };
    const md = renderMarkdown(result, rows, args, metadata);
    fs.writeFileSync(path.join(args.out, 'crap-report.json'), JSON.stringify({ metadata, result, rows }, null, 2));
    fs.writeFileSync(path.join(args.out, 'crap-summary.md'), md);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
    console.log(md);
    console.log(`[crap] report: ${path.relative(ROOT, args.out)}/crap-report.json`);
    exitCode = result.pass ? 0 : 1;
  } finally {
    cleanupTemps();
  }
  process.exit(exitCode);
}

function sameFile(left, right) {
  try {
    return fs.realpathSync(left) === fs.realpathSync(path.resolve(right));
  } catch {
    return false;
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return sameFile(fileURLToPath(import.meta.url), entry);
}

if (isDirectRun()) {
  try {
    main();
  } catch (err) {
    console.error(`[crap] ${err instanceof Error ? err.stack : err}`);
    process.exit(2);
  }
}
