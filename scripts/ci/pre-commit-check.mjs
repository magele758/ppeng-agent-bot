#!/usr/bin/env node
// Staged-only developer gate. Reads index blobs, never dirty worktree edits.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { changedLineSet, evaluateSnapshot } from './changed-complexity.mjs';
import { checkAddedRawMkdtemp } from './temp-dir-guard.mjs';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const GIT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];
const SOURCE_RE = /\.(tsx|ts|mts|cts|jsx|js|mjs|cjs)$/;
const GATES = ['pairing', 'lifecycle', 'restart', 'concurrency'];
const SKILL_PATH = 'skills/agent-loop/SKILL.md';
const SKILL_COPY = 'packages/agent-loop/SKILL.md';
const LOOP_SRC = 'packages/agent-loop/src/';
const LOOP_PKG = 'packages/agent-loop/package.json';

const CONSOLE_GUIDE = 'web-console is scored at 0% coverage, so complexity >= 6 fails before commit (CRAP = C^2+C > 30). Split the new decision into a new function with complexity <= 5. Do not add a branch to a function that is already over the baseline. The quick gate runs: node scripts/ci/changed-complexity.mjs';
const HARD_GUIDE = 'split the function so complexity stays <= 30. Do not add a branch to a function that is already over the baseline. The quick gate runs: node scripts/ci/changed-complexity.mjs';
const TEMP_FOOTER = 'node:test t.after is FIFO — close SQLite before the temp dir is removed. Quick gate runs: node scripts/ci/temp-dir-guard.mjs';
const FORMAL_WHY = 'WHY: Quick gate and the "Review fingerprint preflight" step run `node scripts/ci/reviewed-verification-inputs.mjs`. It SHA-256s the UTF-8 file (not the git blob) and compares specs/formal/{pairing,lifecycle,restart,concurrency}-review.json. Any mismatch prints `<gate>: needs-review: <path>` and exits 1, so the long formal probes never start.';
const FORMAL_HOW = `HOW: Do not bulk-refresh hashes. For each path above:
  1. Read that gate's mapping step and the diff. Say whether pairing, lifecycle, restart, and concurrency invariants still hold.
  2. Recompute: node -e "const fs=require('fs');const c=require('crypto');process.stdout.write(c.createHash('sha256').update(fs.readFileSync(process.argv[1],'utf8')).digest('hex'))" -- <path>
  3. Update only that key in every manifest that lists the path. Append one sentence to reviewNote. Set reviewedAt to today. Leave older notes in place.
  4. Stage those review JSON files in this same commit.
  5. Re-run: node scripts/ci/reviewed-verification-inputs.mjs
A hash edit alone is not verification. Shared files belong to more than one manifest. The review JSON files themselves are not fingerprinted.`;
const PRD_GUIDE = `[pre-commit] doc/prd generated files are stale; run: node scripts/prd/build-catalog.mjs
Then stage the generated files (catalog.json, shipped/*.md, backlog/from-acceptance.md, current/skills.md, trace.json, trace.md, core-cases.md). Do not hand-edit them. core-cases.yaml stays hand-written.`;
const I18N_GUIDE = "[pre-commit] zh/en leaf keys diverged. Add the same key under apps/web-console/lib/i18n/messages/zh and messages/en. en/index.ts uses `satisfies Messages` (do not `as const` the namespace). User-visible strings go through t('namespace.key'). No RAW_AGENT_LANG.";
const SKILL_SURFACE = `[pre-commit] packages/agent-loop public surface changed but skills/agent-loop/SKILL.md is not staged.
AGENTS.md requires the skill to track API exports, mini/normal/full/max presets, and TurnKernelHost/IO. Update skills/agent-loop/SKILL.md, then run: node packages/agent-loop/scripts/sync-skill.mjs
Stage both skills/agent-loop/SKILL.md and packages/agent-loop/SKILL.md (the package build copies the first onto the second; consumer-docs.test.ts requires the bytes to match). Both paths are formal SHA-256 inputs, so section 4.3 applies to them too.
Package check after the commit: pnpm --dir packages/agent-loop run test && pnpm --dir packages/agent-loop run build`;
const SKILL_COPY_MSG = `[pre-commit] skills/agent-loop/SKILL.md is staged but packages/agent-loop/SKILL.md does not match it.
Run: node packages/agent-loop/scripts/sync-skill.mjs
Then git add skills/agent-loop/SKILL.md packages/agent-loop/SKILL.md. Do not copy the file inside the hook.`;
const SKILL_REMINDER = '[pre-commit] packages/agent-loop/src changed without an export-line change. Skill sync is not required for comments or unexported edits.';

const ownGitDirsCache = new Map();

function safeRealpath(target) {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function isInsideDir(child, parent) {
  if (!child || !parent) return false;
  const rel = relative(safeRealpath(parent), safeRealpath(child));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

function stripAllGitEnv(env) {
  const next = { ...env };
  for (const key of GIT_ENV_KEYS) delete next[key];
  return next;
}

function ownGitDirs(cwd) {
  const key = safeRealpath(cwd);
  if (ownGitDirsCache.has(key)) return ownGitDirsCache.get(key);
  const res = spawnSync('git', ['rev-parse', '--absolute-git-dir', '--git-common-dir'], {
    cwd,
    env: stripAllGitEnv(process.env),
    encoding: 'utf8',
  });
  const lines = (res.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const entry = res.status === 0 && lines.length >= 2
    ? { gitDir: safeRealpath(lines[0]), commonDir: safeRealpath(resolve(cwd, lines[1])) }
    : null;
  ownGitDirsCache.set(key, entry);
  return entry;
}

function isForeignGitPath(idxPath, dirs) {
  const real = safeRealpath(idxPath);
  if (isInsideDir(real, dirs.gitDir) || isInsideDir(real, dirs.commonDir)) return false;
  return /(?:^|\/)\.git(?:\/|$)/.test(real.replaceAll('\\', '/'));
}

function shouldKeepIndexFile(cwd, env) {
  if (!env?.GIT_INDEX_FILE) return false;
  const dirs = ownGitDirs(cwd);
  if (!dirs) return false;
  if (env.GIT_DIR && safeRealpath(resolve(cwd, env.GIT_DIR)) !== dirs.gitDir) return false;
  return !isForeignGitPath(resolve(cwd, env.GIT_INDEX_FILE), dirs);
}

function scrubGitEnv(env, cwd = '') {
  const next = stripAllGitEnv(env);
  if (cwd && shouldKeepIndexFile(cwd, env)) next.GIT_INDEX_FILE = resolve(cwd, env.GIT_INDEX_FILE);
  return next;
}

export function gitOutput(cwd, args, env = process.env) {
  const result = spawnSync('git', args, {
    cwd,
    env: scrubGitEnv(env, cwd),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export function readGitBlob(cwd, spec, env = process.env) {
  const result = spawnSync('git', ['show', '--no-textconv', spec], {
    cwd,
    env: scrubGitEnv(env, cwd),
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
  });
  if ((result.status ?? 1) !== 0) return null;
  return result.stdout ?? Buffer.alloc(0);
}

function isCi(env) {
  return env.CI === 'true' || env.CI === '1';
}

function nulSplit(text) {
  return text.split('\0').map((item) => item.trim()).filter(Boolean);
}

export function stagedNames(cwd, env = process.env) {
  const result = gitOutput(cwd, ['diff', '--cached', '--name-only', '--diff-filter=ACMRD', '-z'], env);
  if (result.status !== 0) return [];
  return nulSplit(result.stdout);
}

function isComplexitySource(file) {
  if (!SOURCE_RE.test(file)) return false;
  if (file.endsWith('.d.ts')) return false;
  if (file.includes('/dist/') || file.includes('/node_modules/')) return false;
  return true;
}

function isBinary(buf) {
  return Boolean(buf?.includes(0));
}

function verifiedRev(cwd, rev, env) {
  const result = gitOutput(cwd, ['rev-parse', '-q', '--verify', rev], env);
  if (result.status !== 0) return null;
  return result.stdout.trim() || null;
}

function sameBlob(left, right) {
  if (!left || !right) return false;
  return left.equals(right);
}

function skipMergeComplexity(cwd, file, indexBlob, env) {
  if (!verifiedRev(cwd, 'MERGE_HEAD', env)) return false;
  if (sameBlob(indexBlob, readGitBlob(cwd, `HEAD:${file}`, env))) return true;
  return sameBlob(indexBlob, readGitBlob(cwd, `MERGE_HEAD:${file}`, env));
}

function baselineMapFrom(cwd, rev, env) {
  if (!rev) return null;
  const blob = readGitBlob(cwd, `${rev}:scripts/crap/crap-baseline.json`, env);
  if (!blob) return null;
  try {
    return JSON.parse(blob.toString('utf8'))?.functions ?? null;
  } catch {
    return null;
  }
}

function cachedChangedLines(cwd, file, env) {
  const result = gitOutput(cwd, ['diff', '--cached', '--unified=0', '--no-color', '--no-ext-diff', '--', file], env);
  if (result.status !== 0) return null;
  return changedLineSet(result.stdout);
}

export function rangeChangedLines(cwd, base, tip, file, env = process.env) {
  const args = base
    ? ['diff', '--unified=0', '--no-color', '--no-ext-diff', base, tip, '--', file]
    : ['diff-tree', '--root', '--no-commit-id', '-U0', '--no-color', '-r', tip, '--', file];
  const result = gitOutput(cwd, args, env);
  if (result.status !== 0) return null;
  return changedLineSet(result.stdout);
}

function formatConsoleHit(prefix, fn) {
  const grew = fn.grewOnDebt ? ` (grew from complexity ${fn.priorComplexity})` : '';
  return `${prefix} complexity ${fn.complexity} crap@0%=${fn.zeroCoverageCrap}${grew} ${fn.file}:${fn.line} ${fn.name}`;
}

function formatPlainHit(prefix, fn) {
  const grew = fn.grewOnDebt ? ` (grew from complexity ${fn.priorComplexity})` : '';
  const rule = fn.rule && fn.rule !== 'complexity-hard-cap' ? ` [${fn.rule}]` : '';
  return `${prefix} complexity ${fn.complexity}${grew} ${fn.file}:${fn.line} ${fn.name}${rule}`;
}

function formatHit(prefix, fn) {
  if (fn.rule === 'web-console-zero-coverage') return formatConsoleHit(prefix, fn);
  return formatPlainHit(prefix, fn);
}

function complexityGuidance(prefix, hits) {
  const lines = [];
  if (hits.some((hit) => hit.rule === 'web-console-zero-coverage')) lines.push(`${prefix} ${CONSOLE_GUIDE}`);
  if (hits.some((hit) => hit.rule !== 'web-console-zero-coverage')) lines.push(`${prefix} ${HARD_GUIDE}`);
  return lines;
}

function warningLines(prefix, warnings) {
  return warnings.map((row) => {
    const message = row.message ?? `${row.complexity} ${row.file}:${row.line} ${row.name}`;
    return `${prefix} coverage warning: ${message}`;
  });
}

function scoreOneFile(ctx, file) {
  if (!isComplexitySource(file)) return null;
  const next = readGitBlob(ctx.cwd, ctx.nextSpec(file), ctx.env);
  if (!next || isBinary(next)) return null;
  if (ctx.mergeAware && skipMergeComplexity(ctx.cwd, file, next, ctx.env)) return null;
  const prior = readGitBlob(ctx.cwd, ctx.priorSpec(file), ctx.env);
  return evaluateSnapshot(file, next.toString('utf8'), prior ? prior.toString('utf8') : '', {
    limit: 30,
    baselineMap: ctx.baselineMap,
    changedLines: ctx.changedLinesFor(file),
  });
}

export function collectComplexityReport(ctx) {
  const hits = [];
  const warnings = [];
  const scoredCtx = { ...ctx, baselineMap: baselineMapFrom(ctx.cwd, ctx.baselineRev, ctx.env) };
  for (const file of ctx.files) {
    const scored = scoreOneFile(scoredCtx, file);
    if (!scored) continue;
    hits.push(...scored.hits);
    warnings.push(...scored.warnings);
  }
  return {
    failures: [...hits.map((hit) => formatHit(ctx.prefix, hit)), ...complexityGuidance(ctx.prefix, hits)],
    notes: warningLines(ctx.prefix, warnings),
  };
}

function indexComplexity(cwd, env, files) {
  return collectComplexityReport({
    cwd,
    env,
    files,
    prefix: '[pre-commit]',
    baselineRev: verifiedRev(cwd, 'HEAD', env),
    nextSpec: (file) => `:${file}`,
    priorSpec: (file) => `HEAD:${file}`,
    mergeAware: true,
    changedLinesFor: (file) => cachedChangedLines(cwd, file, env),
  });
}

export function collectTempDirFailures(diffText, prefix) {
  const violations = checkAddedRawMkdtemp(diffText ?? '');
  if (!violations.length) return [];
  const lines = [];
  for (const violation of violations) {
    lines.push(`${prefix} temp-dir ${violation.file}:${violation.line}: ${violation.reason}`);
    lines.push(`  ${violation.snippet}`);
  }
  lines.push(`${prefix} ${TEMP_FOOTER}`);
  return lines;
}

function cachedDiff(cwd, env) {
  const result = gitOutput(cwd, ['diff', '--cached', '--unified=3', '--no-color', '--no-ext-diff'], env);
  return result.status === 0 ? result.stdout : '';
}

export function rangeDiff(cwd, base, tip, env = process.env) {
  const args = base
    ? ['diff', '--unified=3', '--no-color', '--no-ext-diff', base, tip]
    : ['diff-tree', '--root', '--no-commit-id', '-U3', '--no-color', '-r', tip];
  const result = gitOutput(cwd, args, env);
  return result.status === 0 ? result.stdout : '';
}

function manifestRel(gate) {
  return `specs/formal/${gate}-review.json`;
}

function readUtf8(abs) {
  try {
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function blobUtf8(buf) {
  return buf ? buf.toString('utf8') : null;
}

function loadManifestText(cwd, gate, env, _staged, rev) {
  const rel = manifestRel(gate);
  if (rev) return blobUtf8(readGitBlob(cwd, `${rev}:${rel}`, env));
  return blobUtf8(readGitBlob(cwd, `:${rel}`, env));
}

function parseManifest(text) {
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return null;
    return data;
  } catch {
    return null;
  }
}

function manifestPaths(manifest) {
  const paths = new Set(Object.keys(manifest.sha256 ?? {}));
  for (const row of manifest.mapping ?? []) {
    for (const file of row.files ?? []) paths.add(file);
  }
  return paths;
}

function selectFormalPaths(manifest, ctx) {
  const keys = [...manifestPaths(manifest)];
  if (ctx.rev) return keys;
  return keys.filter((file) => ctx.files.has(file));
}

function gateMismatch(manifest, file, actual) {
  const expected = manifest.sha256?.[file];
  if (typeof expected !== 'string' || !expected) return true;
  return actual !== expected;
}

function utf8Hash(buf) {
  return createHash('sha256').update(buf.toString('utf8')).digest('hex');
}

function makeHasher(cwd, env, rev) {
  const cache = new Map();
  return (file) => {
    if (cache.has(file)) return cache.get(file);
    const spec = rev ? `${rev}:${file}` : `:${file}`;
    const blob = readGitBlob(cwd, spec, env);
    const hash = blob ? utf8Hash(blob) : null;
    cache.set(file, hash);
    return hash;
  };
}

function mismatchLines(manifest, ctx, gate, hashOf) {
  const lines = [];
  for (const file of selectFormalPaths(manifest, ctx)) {
    if (gateMismatch(manifest, file, hashOf(file))) lines.push(`  ${gate}: ${file}`);
  }
  return lines;
}

function mismatchesForGate(ctx, gate, hashOf) {
  const text = loadManifestText(ctx.cwd, gate, ctx.env, ctx.staged, ctx.rev);
  if (!text) return [];
  const manifest = parseManifest(text);
  if (!manifest) return [`  ${gate}: ${manifestRel(gate)} (invalid JSON)`];
  return mismatchLines(manifest, ctx, gate, hashOf);
}

export function collectFormalFailures(options) {
  const ctx = {
    cwd: options.cwd,
    env: options.env ?? process.env,
    files: options.files instanceof Set ? options.files : new Set(options.files ?? []),
    prefix: options.prefix,
    rev: options.rev ?? null,
    staged: options.staged ?? new Set(),
  };
  const hashOf = makeHasher(ctx.cwd, ctx.env, ctx.rev);
  const listed = [];
  for (const gate of GATES) listed.push(...mismatchesForGate(ctx, gate, hashOf));
  if (!listed.length) return [];
  return [`${ctx.prefix} formal fingerprint needs-review.`, ...listed, FORMAL_WHY, FORMAL_HOW];
}

function isPrdInput(file) {
  if (file === 'doc/prd/core-cases.yaml') return true;
  if (/^acceptance\/[^/]+\.ya?ml$/.test(file)) return true;
  return file.startsWith('skills/') && file.endsWith('/SKILL.md');
}

function commandDetail(result) {
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}\n${result.error?.message ?? ''}`.trim();
}

const I18N_WATCH_PATHS = ['apps/web-console/lib/i18n'];

function isCustomIndex(cwd, env) {
  if (!shouldKeepIndexFile(cwd, env)) return false;
  const dirs = ownGitDirs(cwd);
  if (!dirs) return false;
  return safeRealpath(resolve(cwd, env.GIT_INDEX_FILE)) !== safeRealpath(join(dirs.gitDir, 'index'));
}

function pathsDifferFromIndex(cwd, env, paths) {
  if (isCustomIndex(cwd, env)) return true;
  const diffArgs = paths.length ? ['diff', '--name-only', '--', ...paths] : ['diff', '--name-only'];
  const diff = gitOutput(cwd, diffArgs, env);
  if (diff.status === 0 && diff.stdout.trim()) return true;
  const untrackArgs = paths.length
    ? ['ls-files', '--others', '--exclude-standard', '--', ...paths]
    : ['ls-files', '--others', '--exclude-standard'];
  const untracked = gitOutput(cwd, untrackArgs, env);
  return untracked.status === 0 && Boolean(untracked.stdout.trim());
}

function linkIfPresent(from, to) {
  if (!existsSync(from) || existsSync(to)) return;
  try {
    symlinkSync(from, to);
  } catch {
    // Best-effort symlink for node_modules in ephemeral snapshot.
  }
}

function withIndexSnapshot(cwd, env, paths, body) {
  if (!pathsDifferFromIndex(cwd, env, paths)) return body(cwd);
  const snap = mkdtempSync(join(tmpdir(), 'ppeng-staged-snap-'));
  try {
    const out = gitOutput(cwd, ['checkout-index', '--all', '--force', `--prefix=${snap}/`], env);
    if (out.status !== 0) {
      return {
        status: 1,
        stdout: '',
        stderr: `[pre-commit] failed to materialize staged index snapshot: ${out.stderr.trim() || `exit ${out.status}`}`,
      };
    }
    linkIfPresent(join(cwd, 'node_modules'), join(snap, 'node_modules'));
    return body(snap);
  } finally {
    rmSync(snap, { recursive: true, force: true });
  }
}

function collectPrdFailures(cwd, env, files, spawn) {
  if (!files.some(isPrdInput)) return [];
  const fallbackScript = join(SCRIPT_DIR, '../prd/build-catalog.mjs');
  const result = withIndexSnapshot(cwd, env, [], (rootDir) => {
    const snapScript = join(rootDir, 'scripts/prd/build-catalog.mjs');
    const script = existsSync(snapScript) ? snapScript : fallbackScript;
    return spawn(process.execPath, [script, '--check', '--root', rootDir], {
      cwd: rootDir,
      env: stripAllGitEnv(env),
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
  });
  if ((result.status ?? 1) === 0) return [];
  const detail = commandDetail(result);
  const lines = [];
  if (detail) lines.push(detail);
  if (!detail.includes('doc/prd generated files are stale')) lines.push(PRD_GUIDE);
  else lines.push(PRD_GUIDE.split('\n').slice(1).join('\n'));
  return lines;
}

function collectI18nFailures(cwd, env, files, spawn) {
  if (!files.some((file) => file.startsWith('apps/web-console/lib/i18n/'))) return [];
  const tmpHelper = join(SCRIPT_DIR, 'test-tmpdir.mjs');
  const result = withIndexSnapshot(cwd, env, I18N_WATCH_PATHS, (rootDir) =>
    spawn(process.execPath, [
      '--experimental-strip-types',
      `--import=${tmpHelper}`,
      '--test',
      'apps/web-console/lib/i18n/messages.test.ts',
    ], {
      cwd: rootDir,
      env: stripAllGitEnv(env),
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    }),
  );
  if ((result.status ?? 1) === 0) return [];
  const detail = commandDetail(result);
  return [detail, I18N_GUIDE].filter(Boolean);
}

function isLoopTest(file) {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

function isLoopSrc(file) {
  return file.startsWith(LOOP_SRC) && !isLoopTest(file);
}

function diffText(cwd, env, file) {
  const result = gitOutput(cwd, ['diff', '--cached', '--unified=0', '--no-color', '--no-ext-diff', '--', file], env);
  return result.status === 0 ? result.stdout : '';
}

function isChangedDiffLine(line) {
  if (line.startsWith('+++') || line.startsWith('---')) return false;
  return line.startsWith('+') || line.startsWith('-');
}

function exportLineChanged(text) {
  for (const line of text.split('\n')) {
    if (!isChangedDiffLine(line)) continue;
    if (/^export\b/.test(line.slice(1).trim())) return true;
  }
  return false;
}

function srcExportChanged(cwd, env, srcFiles) {
  for (const file of srcFiles) {
    if (exportLineChanged(diffText(cwd, env, file))) return true;
  }
  return false;
}

function stableExports(buf) {
  if (!buf) return '';
  try {
    return JSON.stringify(JSON.parse(buf.toString('utf8')).exports ?? null);
  } catch {
    return buf.toString('utf8');
  }
}

function pkgExportChanged(cwd, env, staged) {
  if (!staged.has(LOOP_PKG)) return false;
  const next = readGitBlob(cwd, `:${LOOP_PKG}`, env);
  const prior = readGitBlob(cwd, `HEAD:${LOOP_PKG}`, env);
  return stableExports(next) !== stableExports(prior);
}

function exportDecision(cwd, env, files, staged) {
  const srcFiles = files.filter(isLoopSrc);
  const exportChanged = srcExportChanged(cwd, env, srcFiles) || pkgExportChanged(cwd, env, staged);
  return { fail: exportChanged, remind: srcFiles.length > 0 && !exportChanged };
}

function indexedOrWorktree(cwd, env, rel) {
  const indexed = readGitBlob(cwd, `:${rel}`, env);
  if (indexed) return indexed;
  try {
    return readFileSync(join(cwd, rel));
  } catch {
    return null;
  }
}

function pushCopyMismatch(cwd, env, staged, failures) {
  if (!staged.has(SKILL_PATH)) return;
  const source = readGitBlob(cwd, `:${SKILL_PATH}`, env);
  const copy = indexedOrWorktree(cwd, env, SKILL_COPY);
  if (!source || !copy || !source.equals(copy)) failures.push(SKILL_COPY_MSG);
}

export function collectSkillFailures(cwd, env, files) {
  const staged = new Set(files);
  const failures = [];
  const notes = [];
  pushCopyMismatch(cwd, env, staged, failures);
  const decision = exportDecision(cwd, env, files, staged);
  if (decision.fail && !staged.has(SKILL_PATH)) failures.push(SKILL_SURFACE);
  else if (decision.remind) notes.push(SKILL_REMINDER);
  return { failures, notes };
}

function emitReport(options, notes, failures) {
  if (options.silent) return;
  const note = options.note ?? console.log;
  const log = options.log ?? console.error;
  for (const line of notes) note(line);
  for (const line of failures) log(line);
}

export function runPreCommitCheck(options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const spawn = options.spawnSync ?? spawnSync;
  if (isCi(env)) {
    if (!options.silent) (options.note ?? console.log)('[pre-commit] skip in CI');
    return { ok: true, failures: [], notes: ['[pre-commit] skip in CI'] };
  }
  const files = options.files ?? stagedNames(cwd, env);
  if (!files.length) return { ok: true, failures: [], notes: [] };
  const complexity = indexComplexity(cwd, env, files);
  const skill = collectSkillFailures(cwd, env, files);
  const failures = [
    ...complexity.failures,
    ...collectTempDirFailures(cachedDiff(cwd, env), '[pre-commit]'),
    ...collectFormalFailures({
      cwd,
      env,
      files: new Set(files),
      prefix: '[pre-commit]',
      rev: null,
      staged: new Set(files),
    }),
    ...collectPrdFailures(cwd, env, files, spawn),
    ...collectI18nFailures(cwd, env, files, spawn),
    ...skill.failures,
  ];
  const notes = [...complexity.notes, ...skill.notes];
  emitReport(options, notes, failures);
  return { ok: failures.length === 0, failures, notes };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(entry).href === import.meta.url;
  }
}

if (isDirectRun()) {
  const result = runPreCommitCheck();
  if (!result.ok) process.exit(1);
}
