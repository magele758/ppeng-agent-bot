import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { translate } from '../lib/i18n/t.ts';
import { zh } from '../lib/i18n/messages/zh/index.ts';

const MISS = Symbol('tsx-stub-miss');
const MAP_MARKER = '//# sourceMappingURL=';
const INLINE_MAP_PREFIX = `${MAP_MARKER}data:application/json;base64,`;
const localRequire = createRequire(import.meta.url);
const repoRoot = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
const cacheUid = process.getuid?.();
const defaultCacheName = `ppeng-tsx-transpile-cache-v1-${cacheUid ?? 'user'}`;
const { version: typescriptVersion } = localRequire('typescript/package.json') as { version: string };
const loaderVersionHash = hash(JSON.stringify([typescriptVersion, readFileSync(new URL(import.meta.url), 'utf8')]));
const { createTempDir } = localRequire('../../../scripts/test/helpers/create-temp-dir.mjs') as {
  createTempDir: (t: { after(fn: () => void): void }, prefix?: string) => string;
};
const defaultReact: unknown = localRequire('react');
const defaultJsx: unknown = localRequire('react/jsx-runtime');

type NodeModuleLike = {
  filename: string;
  exports: Record<string, unknown>;
  _compile: (source: string, filename: string) => unknown;
};

type ExtensionHook = (this: unknown, module: NodeModuleLike, filename: string) => void;

const Module = nodeModule as unknown as {
  prototype: { require: (this: NodeModuleLike, id: string) => unknown };
  _extensions: Record<string, ExtensionHook>;
};

type I18nVars = Record<string, string | number>;
type StubFn = (id: string) => unknown;

export interface TsxLoaderOptions {
  webRoot: string;
  react?: unknown;
  jsxRuntime?: unknown;
  i18n?: unknown;
  stub?: StubFn;
}

export interface TsxModuleLoader {
  load(file: string): Record<string, unknown>;
  directory(): string;
}

interface LoaderState {
  id: string;
  webRoot: string;
  react: unknown;
  jsxRuntime: unknown;
  i18n: unknown;
  stub?: StubFn;
  diskCacheDir?: string;
  cache: Map<string, Record<string, unknown>>;
}

const resolvers = new Map<string, (id: string) => unknown>();
const exportsByCompiled = new Map<string, Record<string, unknown>>();
let compileDir: string | null = null;
let hooksInstalled = false;
let loaderSerial = 0;
let originalRequire: (this: NodeModuleLike, id: string) => unknown = Module.prototype.require;
let originalJs: ExtensionHook = Module._extensions['.js'];

function nextLoaderId(): string {
  loaderSerial += 1;
  return String(loaderSerial);
}

function translateKey(messages: unknown, key: string, vars?: I18nVars): string {
  return translate(messages as never, key, vars);
}

function i18nApi(messages: unknown) {
  return {
    locale: 'zh' as const,
    messages,
    setLocale: () => undefined,
    t: (key: string, vars?: I18nVars) => translateKey(messages, key, vars),
  };
}

function defaultI18nModule() {
  return { useI18n: () => i18nApi(zh) };
}

const sharedI18n = defaultI18nModule();

function exitCleanupTarget(): { after(fn: () => void): void } {
  return { after: (fn) => process.once('exit', fn) };
}

function prepareCompileDir(): string {
  const cov = process.env.NODE_V8_COVERAGE;
  if (cov) return path.join(cov, 'tsx-modules');
  return createTempDir(exitCleanupTarget(), 'web-tsx-');
}

function ensureCompileDir(): string {
  if (compileDir) return compileDir;
  const dir = prepareCompileDir();
  mkdirSync(dir, { recursive: true });
  compileDir = realpathSync(dir);
  return compileDir;
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function shortHash(text: string): string {
  return hash(text).slice(0, 16);
}

function isWithin(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function realpathWithMissingSuffix(directory: string): string {
  try {
    return realpathSync(directory);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return path.join(realpathWithMissingSuffix(path.dirname(directory)), path.basename(directory));
  }
}

function allowedCacheLocation(tempRoot: string, dir: string): boolean {
  return dir !== tempRoot && isWithin(tempRoot, dir) && !isWithin(repoRoot, dir);
}

function isPrivateCacheDir(dir: string): boolean {
  const info = statSync(dir);
  if (!info.isDirectory()) return false;
  if (cacheUid === undefined) return true;
  // Cache output is executable. A directory already in shared temp must be private too.
  return info.uid === cacheUid && (info.mode & 0o077) === 0;
}

function prepareCacheDir(): string | undefined {
  const tempRoot = realpathSync(tmpdir());
  const configured = process.env.PPENG_TSX_CACHE_DIR || path.join(tempRoot, defaultCacheName);
  const dir = realpathWithMissingSuffix(path.resolve(configured));
  if (!allowedCacheLocation(tempRoot, dir)) return undefined;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return isPrivateCacheDir(dir) ? dir : undefined;
}

function resolveCacheDir(): string | undefined {
  try {
    return prepareCacheDir();
  } catch {
    return undefined;
  }
}

function cacheEntryPath(dir: string, sourcePath: string, source: string): string {
  const key = hash(JSON.stringify([hash(source), sourcePath, loaderVersionHash]));
  return path.join(dir, `${key}.cache`);
}

function readCachedOutput(file: string): string | undefined {
  try {
    const entry = readFileSync(file, 'utf8');
    const lineBreak = entry.indexOf('\n');
    const output = entry.slice(lineBreak + 1);
    const lastLine = output.slice(output.lastIndexOf('\n') + 1);
    if (!lastLine.startsWith(INLINE_MAP_PREFIX)) return undefined;
    if (entry.slice(0, lineBreak) !== hash(output)) return undefined;
    return output;
  } catch {
    return undefined;
  }
}

function writeCachedOutput(file: string, output: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${hash(output)}\n${output}`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch {
    removeTemp(tmp);
  }
}

function compileSource(sourcePath: string, source: string): string {
  // A warm process defers loading the compiler until the first cache miss.
  const ts: typeof import('typescript') = localRequire('typescript');
  const { outputText } = ts.transpileModule(source, {
    fileName: sourcePath,
    compilerOptions: {
      inlineSourceMap: true,
      inlineSources: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  return withAbsoluteSource(outputText, sourcePath);
}

function transpileFile(sourcePath: string, diskCacheDir?: string): string {
  const source = readFileSync(sourcePath, 'utf8');
  if (!diskCacheDir) return compileSource(sourcePath, source);
  const file = cacheEntryPath(diskCacheDir, sourcePath, source);
  const cached = readCachedOutput(file);
  if (cached !== undefined) return cached;
  const output = compileSource(sourcePath, source);
  writeCachedOutput(file, output);
  return output;
}

function mapPayload(text: string): string | null {
  const at = text.lastIndexOf(MAP_MARKER);
  if (at < 0) return null;
  const spec = text.slice(at + MAP_MARKER.length).trim();
  const comma = spec.indexOf(',');
  if (comma < 0) return null;
  return spec.slice(comma + 1).split(/\s/)[0];
}

function withAbsoluteSource(text: string, sourcePath: string): string {
  const payload = mapPayload(text);
  if (!payload) throw new Error(`missing inline source map for ${sourcePath}`);
  const map = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as { sources?: string[] };
  map.sources = [sourcePath];
  const encoded = Buffer.from(JSON.stringify(map)).toString('base64');
  const at = text.lastIndexOf(MAP_MARKER);
  return `${text.slice(0, at)}${INLINE_MAP_PREFIX}${encoded}`;
}

function compiledBundleName(sourcePath: string, compiled: string, loaderId: string): string {
  const base = path.basename(sourcePath, path.extname(sourcePath));
  // Content hash stops cross-process truncation; loader id keeps each stub realm on its own module.
  return `${base}-${shortHash(compiled)}-${shortHash(loaderId)}.cjs`;
}

function ownedTempPath(dest: string, loaderId: string, sourcePath: string): string {
  return `${dest}.${process.pid}.${shortHash(loaderId + ':' + sourcePath)}.tmp`;
}

function removeTemp(tmp: string): void {
  try {
    unlinkSync(tmp);
  } catch {
    return;
  }
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

function writeExclusive(tmp: string, compiled: string): boolean {
  try {
    writeFileSync(tmp, compiled, { flag: 'wx' });
    return true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    removeTemp(tmp);
    return false;
  }
}

function finishPublish(tmp: string, dest: string): string {
  if (existsSync(dest)) {
    removeTemp(tmp);
    return dest;
  }
  try {
    renameSync(tmp, dest);
  } catch (error) {
    removeTemp(tmp);
    if (!existsSync(dest)) throw error;
  }
  return dest;
}

function publishCompiled(dest: string, compiled: string, loaderId: string, sourcePath: string): string {
  if (existsSync(dest)) return dest;
  const tmp = ownedTempPath(dest, loaderId, sourcePath);
  if (!writeExclusive(tmp, compiled)) {
    if (existsSync(dest)) return dest;
    throw new Error(`failed to publish compiled module ${dest}`);
  }
  return finishPublish(tmp, dest);
}

function emitOwned(sourcePath: string, loaderId: string, diskCacheDir?: string): string {
  const compiled = transpileFile(sourcePath, diskCacheDir);
  const dest = path.join(ensureCompileDir(), compiledBundleName(sourcePath, compiled, loaderId));
  return publishCompiled(dest, compiled, loaderId, sourcePath);
}

function isLoadable(candidate: string): boolean {
  return existsSync(candidate) && !candidate.endsWith('.css');
}

function candidatePaths(request: string): string[] {
  return [
    request,
    `${request}.ts`,
    `${request}.tsx`,
    `${request}.js`,
    path.join(request, 'index.ts'),
    path.join(request, 'index.tsx'),
  ];
}

function resolveExisting(request: string): string {
  const hit = candidatePaths(request).find(isLoadable);
  if (!hit) throw new Error(`Cannot resolve ${request}`);
  return hit;
}

function ownedRequire(this: NodeModuleLike, id: string): unknown {
  const resolve = resolvers.get(this.filename);
  if (!resolve) return originalRequire.call(this, id);
  return resolve(id);
}

function loadOwnedJs(this: unknown, module: NodeModuleLike, filename: string): void {
  const preset = exportsByCompiled.get(filename);
  if (!preset) return originalJs.call(this, module, filename);
  module.exports = preset;
  module._compile(readFileSync(filename, 'utf8'), filename);
}

function installRequireHook(): void {
  originalRequire = Module.prototype.require;
  Module.prototype.require = ownedRequire;
}

function installExtensionHook(): void {
  originalJs = Module._extensions['.js'];
  Module._extensions['.js'] = loadOwnedJs;
}

function installHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  installRequireHook();
  installExtensionHook();
}

function callStub(state: LoaderState, id: string): unknown {
  if (!state.stub) return undefined;
  return state.stub(id);
}

function reactStub(id: string, state: LoaderState): unknown {
  if (id === 'react') return state.react;
  if (id === 'react/jsx-runtime') return state.jsxRuntime;
  if (id === 'react/jsx-dev-runtime') return state.jsxRuntime;
  return MISS;
}

function styleOrI18nStub(id: string, state: LoaderState): unknown {
  if (id.endsWith('.css')) return {};
  if (id === '@/lib/i18n') return state.i18n;
  if (id.startsWith('@/lib/i18n/')) return state.i18n;
  return MISS;
}

function builtinStub(id: string, state: LoaderState): unknown {
  const react = reactStub(id, state);
  if (react !== MISS) return react;
  const other = styleOrI18nStub(id, state);
  if (other !== MISS) return other;
  return undefined;
}

function aliasFile(webRoot: string, id: string): string {
  return path.join(webRoot, id.slice(2));
}

function relativeFile(fromSource: string, id: string): string {
  return path.resolve(path.dirname(fromSource), id);
}

function packageRequire(fromSource: string, id: string): unknown {
  return createRequire(fromSource)(id);
}

function resolvePathOrPackage(id: string, fromSource: string, state: LoaderState): unknown {
  if (id.startsWith('@/')) return loadSource(aliasFile(state.webRoot, id), state);
  if (id.startsWith('.')) return loadSource(relativeFile(fromSource, id), state);
  return packageRequire(fromSource, id);
}

function resolveRequest(id: string, fromSource: string, state: LoaderState): unknown {
  const stubbed = callStub(state, id);
  if (stubbed !== undefined) return stubbed;
  const builtin = builtinStub(id, state);
  if (builtin !== undefined) return builtin;
  return resolvePathOrPackage(id, fromSource, state);
}

function executeCompiled(resolved: string, state: LoaderState): Record<string, unknown> {
  const exportsObj: Record<string, unknown> = {};
  state.cache.set(resolved, exportsObj);
  const compiled = emitOwned(resolved, state.id, state.diskCacheDir);
  exportsByCompiled.set(compiled, exportsObj);
  resolvers.set(compiled, (id: string) => resolveRequest(id, resolved, state));
  installHooks();
  createRequire(compiled)(compiled);
  return exportsObj;
}

function loadSource(file: string, state: LoaderState): Record<string, unknown> {
  const resolved = resolveExisting(path.resolve(file));
  const cached = state.cache.get(resolved);
  if (cached) return cached;
  if (resolved.endsWith('.css')) return {};
  return executeCompiled(resolved, state);
}

function createState(options: TsxLoaderOptions): LoaderState {
  return {
    id: nextLoaderId(),
    webRoot: options.webRoot,
    react: options.react ?? defaultReact,
    jsxRuntime: options.jsxRuntime ?? defaultJsx,
    i18n: options.i18n ?? sharedI18n,
    stub: options.stub,
    diskCacheDir: resolveCacheDir(),
    cache: new Map(),
  };
}

export function createTsxModuleLoader(options: TsxLoaderOptions): TsxModuleLoader {
  const state = createState(options);
  return {
    load: (file: string) => loadSource(file, state),
    directory: () => ensureCompileDir(),
  };
}
