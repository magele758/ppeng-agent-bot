import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { MUTATIONS, CUTS } from './concurrency-mutations.mjs';

let config, instrumentedModules;
const distPath = file => file.replace('/src/', '/dist/').replace(/\.ts$/, '.js');

export function instrumentedFiles(mutation) {
  const files = new Set(CUTS.map(cut => cut.file));
  const mutant = MUTATIONS[mutation];
  if (mutant) files.add(mutant.file);
  return files;
}

export function cachePath(cacheDir, file) {
  return join(cacheDir, distPath(file));
}

export async function loadTypeScript() {
  const ts = await import('typescript');
  if (ts.version !== '5.9.3') throw new Error('TypeScript 5.9.3 required');
  return ts;
}

export function transpileConcurrencyModule(ts, { root, mutation }, file) {
  let source = readFileSync(join(root, file), 'utf8');
  const mutant = MUTATIONS[mutation];
  if (mutant?.file === file) {
    if (source.split(mutant.from).length !== 2) throw new Error('Concurrency mutation anchor drift');
    source = source.replace(mutant.from, mutant.to);
  }
  for (const cut of CUTS.filter(cut => cut.file === file)) {
    // Approval update and expiry share a guard. Observe both without changing either.
    const n = source.split(cut.from).length - 1;
    if (n < 1) throw new Error('Observation anchor drift');
    source = source.replaceAll(cut.from, cut.to);
  }
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
}

export function initialize(data) {
  config = data;
  instrumentedModules = new Map(Array.from(instrumentedFiles(config.mutation), file => [
    pathToFileURL(join(config.root, distPath(file))).href, file,
  ]));
}

export async function load(url, context, nextLoad) {
  const file = instrumentedModules.get(url);
  if (!file) return nextLoad(url, context);

  const source = config.cacheDir
    ? readFileSync(cachePath(config.cacheDir, file), 'utf8')
    : transpileConcurrencyModule(await loadTypeScript(), config, file);
  if (MUTATIONS[config.mutation]?.file === file) {
    process.stderr.write('CONCURRENCY_MUTATION_LOADED:' + config.mutation + '\n');
  }
  return { format: 'module', source, shortCircuit: true };
}
