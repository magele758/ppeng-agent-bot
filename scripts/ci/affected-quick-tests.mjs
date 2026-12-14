// Fast affected contract-test runner for CSS, i18n, and dev-lab script changes.
// Discovers changed paths (including untracked) via diff-target, selects at most
// 8 existing tests, and runs them once. --dry-run prints the selection only.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import {
  listChangedFiles,
  normalizeRelPath,
  parseCliBase,
} from './diff-target.mjs';

export const MAX_AFFECTED_QUICK_TESTS = 8;
export const I18N_MESSAGES_TEST = 'apps/web-console/lib/i18n/messages.test.ts';
export const DEV_LAB_QUICK_TESTS = [
  'scripts/test/dev-lab-process-cleanup.test.mjs',
  'scripts/test/dev-lab-port-retry.test.mjs',
];

const CONSOLE_TEST_ROOTS = [
  'apps/web-console/lib',
  'apps/web-console/components',
  'apps/web-console/styles',
];
const CSS_REF_RE = /[A-Za-z0-9_./-]+\.css/g;
const I18N_PREFIX = 'apps/web-console/lib/i18n/';
const DEV_LAB_SCRIPT_RE = /^scripts\/dev-lab[^/]*\.mjs$/;
const SKIP_LINE = 'affected-quick-tests: skip (no affected contract tests)';

function pick(value, fallback) {
  if (value === undefined) return fallback;
  if (value === null) return fallback;
  return value;
}

function readText(absPath) {
  try {
    return readFileSync(absPath, 'utf8');
  } catch {
    return '';
  }
}

function walkFiles(dir, acc) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, acc);
    else acc.push(abs);
  }
  return acc;
}

function collectTestFiles(root, relDir, files) {
  for (const abs of walkFiles(join(root, relDir), [])) {
    const rel = normalizeRelPath(relative(root, abs));
    if (rel.endsWith('.test.ts')) files.push(rel);
  }
}

function listConsoleContractTests(root) {
  const files = [];
  for (const relDir of CONSOLE_TEST_ROOTS) collectTestFiles(root, relDir, files);
  return files;
}

function cssBasename(token) {
  const parts = String(token ?? '').split('/');
  return parts[parts.length - 1] ?? '';
}

function isConcreteCssToken(token) {
  const base = cssBasename(token);
  if (!base.endsWith('.css')) return false;
  const stem = base.slice(0, -4);
  if (!stem) return false;
  return !stem.startsWith('.');
}

/** CSS path/basename tokens mentioned in source. Generic `.css` stubs are ignored. */
export function cssRefsFromSource(source) {
  const refs = [];
  for (const match of String(source ?? '').matchAll(CSS_REF_RE)) {
    const token = match[0].replace(/^\.\//, '');
    if (isConcreteCssToken(token)) refs.push(token);
  }
  return refs;
}

function addIndexValue(index, key, value) {
  const bucket = index.get(key);
  if (bucket) {
    bucket.add(value);
    return;
  }
  index.set(key, new Set([value]));
}

function indexCssRef(index, testRel, token) {
  addIndexValue(index, token, testRel);
  const base = cssBasename(token);
  if (base !== token) addIndexValue(index, base, testRel);
}

/** Map CSS basename/relative path -> contract tests that mention that token. */
export function buildCssReverseIndex(root) {
  const index = new Map();
  for (const testRel of listConsoleContractTests(root)) {
    const source = readText(join(root, testRel));
    for (const token of cssRefsFromSource(source)) indexCssRef(index, testRel, token);
  }
  return index;
}

function addAll(target, items) {
  for (const item of items) target.add(item);
}

function lookupIndex(index, key) {
  if (!index) return [];
  return index.get(key) ?? [];
}

function cssHits(index, file) {
  const hits = new Set(lookupIndex(index, cssBasename(file)));
  addAll(hits, lookupIndex(index, file));
  if (file.startsWith('apps/web-console/')) {
    addAll(hits, lookupIndex(index, file.slice('apps/web-console/'.length)));
  }
  return hits;
}

function isI18nPath(file) {
  if (file === 'apps/web-console/lib/i18n') return true;
  return file.startsWith(I18N_PREFIX);
}

function isDevLabMappedPath(file) {
  if (file === 'scripts/port-utils.mjs') return true;
  return DEV_LAB_SCRIPT_RE.test(file);
}

function existingRel(root, rel) {
  if (!rel) return false;
  return existsSync(join(root, rel));
}

function existingMapped(root, paths) {
  return paths.filter((rel) => existingRel(root, rel));
}

function mappedTestsForFile(root, file, cssIndex) {
  const hits = [];
  if (file.endsWith('.css')) addAllHits(hits, cssHits(cssIndex, file));
  if (isI18nPath(file) && existingRel(root, I18N_MESSAGES_TEST)) hits.push(I18N_MESSAGES_TEST);
  if (isDevLabMappedPath(file)) hits.push(...existingMapped(root, DEV_LAB_QUICK_TESTS));
  return hits;
}

function addAllHits(hits, items) {
  for (const item of items) hits.push(item);
}

function shouldSkipPath(file, seen) {
  if (!file) return true;
  return seen.has(file);
}

function uniqueNormalized(changedFiles) {
  const out = [];
  const seen = new Set();
  for (const raw of changedFiles ?? []) {
    const file = normalizeRelPath(raw);
    if (shouldSkipPath(file, seen)) continue;
    seen.add(file);
    out.push(file);
  }
  return out;
}

function needsCssIndex(files) {
  return files.some((file) => file.endsWith('.css'));
}

function cssIndexFor(root, files, options) {
  if (!needsCssIndex(files)) return null;
  if (options.cssIndex) return options.cssIndex;
  return buildCssReverseIndex(root);
}

function capSelected(sorted, maxFiles, warn) {
  if (sorted.length <= maxFiles) return sorted;
  if (warn) warn(`affected-quick-tests: selected ${sorted.length} tests; keeping first ${maxFiles}`);
  return sorted.slice(0, maxFiles);
}

function existingSorted(root, selected) {
  return [...selected].filter((rel) => existingRel(root, rel)).sort();
}

/**
 * Repo-relative contract tests affected by `changedFiles`.
 * Stable sorted, missing files skipped, capped at 8.
 */
export function selectAffectedQuickTests(root, changedFiles, options = {}) {
  const files = uniqueNormalized(changedFiles);
  const cssIndex = cssIndexFor(root, files, options);
  const selected = new Set();
  for (const file of files) addAll(selected, mappedTestsForFile(root, file, cssIndex));
  const maxFiles = pick(options.maxFiles, MAX_AFFECTED_QUICK_TESTS);
  return capSelected(existingSorted(root, selected), maxFiles, options.warn);
}

export function affectedQuickTestArgs(files) {
  return ['--experimental-strip-types', '--import=./scripts/ci/test-tmpdir.mjs', '--test', ...files];
}

function resolveRunOpts(opts) {
  const argv = pick(opts.argv, []);
  return {
    root: pick(opts.root, process.cwd()),
    env: pick(opts.env, process.env),
    argv,
    dryRun: pick(opts.dryRun, argv.includes('--dry-run')),
    base: pick(opts.base, parseCliBase(argv)),
    log: pick(opts.log, console.log),
    warn: pick(opts.warn, console.warn),
    spawn: pick(opts.spawnSync, spawnSync),
    changedFiles: opts.changedFiles,
  };
}

function discoverChanged(resolved) {
  if (resolved.changedFiles) return resolved.changedFiles;
  return listChangedFiles(resolved.root, resolved.env, resolved.base);
}

function printSelected(log, files) {
  log(`affected-quick-tests: selected ${files.length}`);
  for (const file of files) log(file);
}

function spawnSelectedTests(resolved, files) {
  const result = resolved.spawn(process.execPath, affectedQuickTestArgs(files), {
    cwd: resolved.root,
    env: sanitizeScriptEnv(resolved.env),
    stdio: 'inherit',
  });
  return pick(result.status, 1);
}

/**
 * Discover changes, select tests, and run them once unless dry-run.
 * Throws when resolveDiffTarget/listChangedFiles cannot resolve the diff base.
 */
export function runAffectedQuickTests(opts = {}) {
  const resolved = resolveRunOpts(opts);
  const changed = discoverChanged(resolved);
  const files = selectAffectedQuickTests(resolved.root, changed, { warn: resolved.warn });
  if (!files.length) {
    resolved.log(SKIP_LINE);
    return { ok: true, skipped: true, files, exitCode: 0 };
  }
  printSelected(resolved.log, files);
  if (resolved.dryRun) return { ok: true, skipped: false, files, exitCode: 0, dryRun: true };
  const exitCode = spawnSelectedTests(resolved, files);
  return { ok: exitCode === 0, skipped: false, files, exitCode };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return pathToFileURL(resolve(entry)).href === import.meta.url;
}

function errorMessage(err) {
  if (err instanceof Error) return err.message;
  return String(err);
}

function main() {
  try {
    const result = runAffectedQuickTests({ argv: process.argv.slice(2) });
    if (!result.ok) process.exit(pick(result.exitCode, 1));
  } catch (err) {
    console.error(errorMessage(err));
    process.exit(1);
  }
}

if (isDirectRun()) main();
