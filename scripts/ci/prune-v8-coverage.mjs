// In-lane V8 coverage pruner: drops source-map-cache (~60% of raw V8 bytes) and
// non-repo scripts (node_modules, node:internal) before sealing validation artifacts.
// Kept scripts are unchanged, so CRAP scores for repo sources stay identical.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCE_ROOTS = [
  ['packages', '*', 'src'],
  ['apps', 'daemon', 'src'],
  ['apps', 'cli', 'src'],
  ['apps', 'web-console'],
];

function underSourceRoot(file, resolvedRoot) {
  const rel = path.relative(resolvedRoot, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  return SOURCE_ROOTS.some((root) => {
    if (parts.length <= root.length) return false;
    return root.every((segment, index) => segment === '*' || parts[index] === segment);
  });
}

function sameDirectory(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return false;
  }
}

function tsxModuleDirectories(covDir) {
  const logical = path.resolve(covDir, 'tsx-modules');
  try {
    const real = path.join(fs.realpathSync(covDir), 'tsx-modules');
    if (real === logical) return [logical];
    return [logical, real];
  } catch {
    return [logical];
  }
}

function isTsxModuleScript(file, covDir) {
  if (!covDir || !file.endsWith('.cjs')) return false;
  const dir = path.dirname(file);
  return tsxModuleDirectories(covDir).some((root) => sameDirectory(dir, root));
}

function isRepoScript(file, resolvedRoot, covDir) {
  if (isTsxModuleScript(file, covDir)) return true;
  if (!file.startsWith(resolvedRoot + path.sep)) return false;
  if (file.includes(`${path.sep}node_modules${path.sep}`)) return false;
  if (file.includes(`${path.sep}dist${path.sep}`) && file.endsWith('.js')) return true;
  if (!underSourceRoot(file, resolvedRoot)) return false;
  if (!/\.tsx?$/.test(file) || file.endsWith('.d.ts')) return false;
  const base = path.basename(file);
  return !base.includes('.test.') && !base.includes('.spec.');
}

function keptScripts(data, resolvedRoot, covDir) {
  const scripts = Array.isArray(data?.result) ? data.result : [];
  const kept = [];
  for (const script of scripts) {
    if (!script || typeof script.url !== 'string' || !script.url.startsWith('file://')) continue;
    const file = fileURLToPath(script.url);
    if (isRepoScript(file, resolvedRoot, covDir)) kept.push(script);
  }
  return kept;
}

function readV8Entry(covDir, name, resolvedRoot) {
  const file = path.join(covDir, name);
  const before = fs.statSync(file).size;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { file, name, before, kept: keptScripts(data, resolvedRoot, covDir), truncated: false, error: null };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { file, name, before, kept: [], truncated: true, error };
    }
    throw error;
  }
}

export function pruneV8CoverageDir(covDir, root = ROOT) {
  const resolvedRoot = path.resolve(root);
  const names = fs.readdirSync(covDir).filter((name) => name.endsWith('.json'));
  const entries = names.map((name) => readV8Entry(covDir, name, resolvedRoot));
  const anyKept = entries.some((entry) => !entry.truncated && entry.kept.length > 0);
  if (!anyKept) {
    const failed = entries.find((entry) => entry.truncated);
    if (failed) throw failed.error;
  }
  let filesRemoved = 0;
  let truncatedRemoved = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  for (const entry of entries) {
    bytesBefore += entry.before;
    if (entry.truncated) {
      fs.unlinkSync(entry.file);
      filesRemoved += 1;
      truncatedRemoved += 1;
      console.warn(`[prune-v8-coverage] removed truncated V8 file: ${entry.name} (${entry.before} bytes)`);
      continue;
    }
    if (entry.kept.length === 0 && anyKept) {
      fs.unlinkSync(entry.file);
      filesRemoved += 1;
      continue;
    }
    fs.writeFileSync(entry.file, JSON.stringify({ result: entry.kept }));
    bytesAfter += fs.statSync(entry.file).size;
  }
  return { filesProcessed: entries.length, filesRemoved, truncatedRemoved, bytesBefore, bytesAfter };
}
