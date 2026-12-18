// Flag child_process spawn/exec in production TS that does not pass a
// sanitizeSpawnEnv-built env and is not an allowlisted low-level wrapper.
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

export const SPAWN_APIS = ['spawn', 'spawnSync', 'exec', 'execFile', 'execFileSync', 'execSync', 'fork'];
const SPAWN_SET = new Set(SPAWN_APIS);
const CP_MODULES = new Set(['node:child_process', 'child_process']);

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

/** Low-level wrappers whose call sites cannot spell sanitizeSpawnEnv. */
export const RAW_SPAWN_ALLOWLIST = [
  {
    file: 'packages/core/src/sandbox/os-sandbox.ts',
    reason: '沙箱执行原语。SandboxManager.execute 进入系统沙箱前已经调用 sanitizeSpawnEnv，runSandboxChild 只接收这份环境（以参数展开传给 spawn，调用点不再次写出净化函数）。同文件的 spawnSync 只探测 sandbox-exec 与 bwrap 是否可用，参数固定，不执行用户命令。',
  },
  {
    file: 'packages/core/src/sandbox/process-tree.ts',
    reason: '进程树回收原语。只在 Windows 上用固定参数调用 taskkill 结束已经启动的子进程树，不接受外部命令，也不组装业务环境。',
  },
  {
    file: 'packages/core/src/cron/routine-precheck.ts',
    reason: '例行预检的隔离启动器。真正执行脚本的 spawn 使用 precheckChildEnv（内部调用 sanitizeSpawnEnv）产生的环境；spawnSync 只探测 unshare 是否可用，参数固定。',
  },
  {
    file: 'apps/daemon/src/evolution-api.ts',
    reason: '演进观测的只读 git 封装。用固定参数执行 git worktree list --porcelain 读取工作树列表，现有调用没有传入 env。这不是通用命令入口。',
  },
  {
    file: 'apps/desktop/src/launch-utils.ts',
    reason: 'Electron 桌面受控启动器。spawnElectronNode 只启动本应用可执行文件和指定脚本，环境由调用方经 electronNodeEnv 传入（强制 ELECTRON_RUN_AS_NODE，并丢弃非字符串项），不是通用 shell。',
  },
];

const ALLOWED = new Set(RAW_SPAWN_ALLOWLIST.map((entry) => entry.file));

function normalizeFile(fileName) {
  return fileName.replaceAll('\\', '/').replace(/^\.\//, '');
}

function isAllowlisted(fileName) {
  return ALLOWED.has(normalizeFile(fileName));
}

function skipDir(name) {
  return name === 'node_modules' || name === 'dist' || name === 'coverage';
}

function isProductionFile(name) {
  if (!/\.tsx?$/.test(name) || name.endsWith('.d.ts')) return false;
  return !/\.(test|spec)\.tsx?$/.test(name);
}

function walkSources(dir, root, files) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skipDir(entry.name)) walkSources(join(dir, entry.name), root, files);
      continue;
    }
    if (!entry.isFile() || !isProductionFile(entry.name)) continue;
    files.push(relative(root, join(dir, entry.name)).split(sep).join('/'));
  }
}

function isTestConfigModule(name) {
  return /^(?:vitest|playwright|jest)\.config\./.test(name);
}

function isWebProductionFile(name) {
  if (!isProductionFile(name)) return false;
  return !isTestConfigModule(name);
}

function skipWebDir(name) {
  return skipDir(name) || name === '.next' || name === 'test-utils' || name === 'e2e';
}

function walkWebSources(dir, root, files) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skipWebDir(entry.name)) walkWebSources(join(dir, entry.name), root, files);
      continue;
    }
    if (!entry.isFile() || !isWebProductionFile(entry.name)) continue;
    files.push(relative(root, join(dir, entry.name)).split(sep).join('/'));
  }
}

function collectWebConsoleSources(root, files) {
  const base = join(root, 'apps', 'web-console');
  if (!existsSync(base)) return;
  for (const dir of ['app', 'components', 'lib']) walkWebSources(join(base, dir), root, files);
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isFile() || !isWebProductionFile(entry.name)) continue;
    files.push(relative(root, join(base, entry.name)).split(sep).join('/'));
  }
}

export function listProductionSources(root) {
  const files = [];
  for (const top of ['packages', 'apps']) {
    const topDir = join(root, top);
    if (!existsSync(topDir)) continue;
    for (const name of readdirSync(topDir)) {
      walkSources(join(topDir, name, 'src'), root, files);
    }
  }
  collectWebConsoleSources(root, files);
  return files.sort();
}

function scriptKind(fileName) {
  return fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

function parse(fileName, text) {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
}

function unwrapExpr(expr) {
  let current = expr;
  while (current && (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isParenthesizedExpression(current) || ts.isTypeAssertionExpression(current) || ts.isNonNullExpression(current))) {
    current = current.expression;
  }
  return current;
}

function calleeName(node) {
  const expr = unwrapExpr(node.expression ?? node);
  return expr && ts.isIdentifier(expr) ? expr.text : null;
}

function hasExport(node) {
  return Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword));
}

function propertyName(prop) {
  const name = prop.name;
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return null;
}

function walkOwn(fn, visitNode) {
  const walk = (node) => {
    if (node !== fn && ts.isFunctionLike(node)) return;
    visitNode(node);
    ts.forEachChild(node, walk);
  };
  walk(fn);
}

function visitCalls(root, visitCall) {
  const walk = (node) => {
    if (ts.isCallExpression(node)) visitCall(node);
    ts.forEachChild(node, walk);
  };
  walk(root);
}

function declaredName(fn) {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  let current = fn;
  while (current.parent && isWrapper(current.parent) && current.parent.expression === current) current = current.parent;
  if (ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name) && current.parent.initializer === current) {
    return current.parent.name.text;
  }
  return null;
}

function isWrapper(node) {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node);
}

function callsKnownName(fn, names) {
  let found = false;
  walkOwn(fn, (node) => {
    if (found || !ts.isCallExpression(node)) return;
    const name = calleeName(node);
    if (name && names.has(name)) found = true;
  });
  return found;
}

function returnsValue(fn) {
  let found = false;
  walkOwn(fn, (node) => {
    if (!found && ts.isReturnStatement(node) && node.expression) found = true;
  });
  return found;
}

function collectFunctions(root) {
  const fns = [];
  const walk = (node) => {
    if (ts.isFunctionLike(node) && node.body) fns.push(node);
    ts.forEachChild(node, walk);
  };
  walk(root);
  return fns;
}

function collectImports(sf, model) {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    noteSanitizerImport(clause, stmt.moduleSpecifier.text, model);
    if (!CP_MODULES.has(stmt.moduleSpecifier.text)) continue;
    if (clause.name) model.namespaces.add(clause.name.text);
    noteChildProcessBindings(clause.namedBindings, model);
  }
}

function noteSanitizerImport(clause, specifier, model) {
  const named = clause.namedBindings;
  if (!named || !ts.isNamedImports(named)) return;
  const isProcessTree = /(?:^|\/)process-tree(?:\.[cm]?[jt]s)?$/.test(specifier);
  for (const element of named.elements) {
    if (element.isTypeOnly) continue;
    const imported = (element.propertyName ?? element.name).text;
    if (imported === 'sanitizeSpawnEnv') model.sanitizers.add(element.name.text);
    if (isProcessTree && imported === 'treeKillSpawnOptions') model.envFreeSpreads.add(element.name.text);
  }
}

function noteChildProcessBindings(bindings, model) {
  if (!bindings) return;
  if (ts.isNamespaceImport(bindings)) {
    model.namespaces.add(bindings.name.text);
    return;
  }
  if (!ts.isNamedImports(bindings)) return;
  for (const element of bindings.elements) {
    if (element.isTypeOnly) continue;
    const imported = (element.propertyName ?? element.name).text;
    if (SPAWN_SET.has(imported)) model.spawnLocals.set(element.name.text, imported);
  }
}

function addSanitizers(sf, model) {
  model.sanitizers.add('sanitizeSpawnEnv');
  const fns = collectFunctions(sf);
  let grew = true;
  while (grew) {
    grew = false;
    for (const fn of fns) {
      const name = declaredName(fn);
      if (!name || model.sanitizers.has(name)) continue;
      if (!callsKnownName(fn, model.sanitizers) || !returnsValue(fn)) continue;
      model.sanitizers.add(name);
      grew = true;
    }
  }
}

function findVar(statements, name, usePos) {
  let found = null;
  for (const stmt of statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== name) continue;
      if (decl.name.end > usePos) continue;
      found = decl;
    }
  }
  return found;
}

function resolveBinding(ident) {
  const name = ident.text;
  const usePos = ident.getStart();
  let current = ident.parent;
  while (current) {
    if (ts.isBlock(current) || ts.isSourceFile(current) || ts.isModuleBlock(current)) {
      const decl = findVar(current.statements, name, usePos);
      if (decl) return { kind: 'var', initializer: decl.initializer ?? null, name };
    }
    const param = paramOf(current, name);
    if (param) return param;
    current = current.parent;
  }
  return null;
}

function paramOf(node, name) {
  if (!ts.isFunctionLike(node)) return null;
  for (const param of node.parameters) {
    if (ts.isIdentifier(param.name) && param.name.text === name) {
      return { kind: 'param', fn: node, name, param };
    }
  }
  return null;
}

function isNamespace(ident, model) {
  if (!model.namespaces.has(ident.text)) return false;
  return !resolveBinding(ident);
}

function spawnApiOfValue(expr, model, seen = new Set()) {
  const value = unwrapExpr(expr);
  if (!value || seen.has(value)) return null;
  seen.add(value);
  const named = apiFromName(value, model, seen);
  if (named) return named;
  if (!ts.isIdentifier(value)) return null;
  const binding = resolveBinding(value);
  if (!binding) return model.spawnLocals.get(value.text) ?? null;
  if (binding.kind === 'param') return model.spawnParams.get(binding.param) ?? null;
  if (!binding.initializer) return null;
  return spawnApiOfValue(binding.initializer, model, seen);
}

function apiFromName(value, model, seen) {
  if (ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) && ts.isIdentifier(value.name)) {
    if (!SPAWN_SET.has(value.name.text) || !isNamespace(value.expression, model)) return null;
    return value.name.text;
  }
  if (ts.isCallExpression(value) && calleeName(value) === 'promisify' && value.arguments[0]) {
    return spawnApiOfValue(value.arguments[0], model, seen);
  }
  if (ts.isBinaryExpression(value) && isOr(value.operatorToken.kind)) {
    return spawnApiOfValue(value.left, model, seen) || spawnApiOfValue(value.right, model, seen);
  }
  if (ts.isConditionalExpression(value)) {
    return spawnApiOfValue(value.whenTrue, model, seen) || spawnApiOfValue(value.whenFalse, model, seen);
  }
  return null;
}

function isOr(kind) {
  return kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken;
}

function functionByName(name, sf) {
  let found = null;
  const walk = (node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = node;
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  if (found) return found;
  return functionFromBinding(name, sf);
}

function functionFromBinding(name, sf) {
  let found = null;
  const walk = (node) => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      const init = unwrapExpr(node.initializer);
      if (ts.isFunctionLike(init)) found = init;
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return found;
}

function bindSpawnParams(sf, model) {
  let grew = true;
  while (grew) {
    grew = false;
    visitCalls(sf, (call) => {
      const label = calleeName(call);
      if (!label) return;
      const fn = functionByName(label, sf);
      if (!fn) return;
      grew = markSpawnParams(call, fn, model) || grew;
    });
  }
}

function markSpawnParams(call, fn, model) {
  let grew = false;
  const limit = Math.min(call.arguments.length, fn.parameters.length);
  for (let index = 0; index < limit; index += 1) {
    const api = spawnApiOfValue(call.arguments[index], model);
    const param = fn.parameters[index];
    if (!api || model.spawnParams.get(param) === api) continue;
    model.spawnParams.set(param, api);
    grew = true;
  }
  return grew;
}

function isSanitizedExpr(expr, model, seen = new Set()) {
  const value = unwrapExpr(expr);
  if (!value || seen.has(value)) return false;
  seen.add(value);
  if (ts.isCallExpression(value)) {
    const name = calleeName(value);
    return Boolean(name && model.sanitizers.has(name));
  }
  if (ts.isIdentifier(value)) return sanitizedIdent(value, model, seen);
  if (!ts.isConditionalExpression(value)) return false;
  return isSanitizedExpr(value.whenTrue, model, seen) && isSanitizedExpr(value.whenFalse, model, seen);
}

function sanitizedIdent(ident, model, seen) {
  const binding = resolveBinding(ident);
  if (!binding || binding.kind !== 'var' || !binding.initializer) return false;
  return isSanitizedExpr(binding.initializer, model, seen);
}

function asObjectLiteral(expr, seen = new Set()) {
  const value = unwrapExpr(expr);
  if (!value || seen.has(value)) return null;
  seen.add(value);
  if (ts.isObjectLiteralExpression(value)) return value;
  if (!ts.isIdentifier(value)) return null;
  const binding = resolveBinding(value);
  if (binding?.kind !== 'var' || !binding.initializer) return null;
  return asObjectLiteral(binding.initializer, seen);
}

function isEnvFreeSpread(expr, model) {
  const inner = unwrapExpr(expr);
  if (!inner || !ts.isCallExpression(inner)) return false;
  const name = calleeName(inner);
  return Boolean(name && model.envFreeSpreads.has(name));
}

function objectEnvState(object, model, seen = new Set()) {
  if (seen.has(object)) return 'absent';
  seen.add(object);
  let state = 'absent';
  for (const prop of object.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      if (propertyName(prop) !== 'env') continue;
      const value = ts.isShorthandPropertyAssignment(prop) ? prop.name : prop.initializer;
      state = isSanitizedExpr(value, model) ? 'sanitized' : 'unsanitized';
      continue;
    }
    if (!ts.isSpreadAssignment(prop)) continue;
    if (isEnvFreeSpread(prop.expression, model)) continue;
    const spread = asObjectLiteral(prop.expression);
    if (!spread) {
      if (state === 'sanitized') state = 'unsanitized';
      continue;
    }
    const nested = objectEnvState(spread, model, new Set(seen));
    if (nested !== 'absent') state = nested;
  }
  return state;
}

function objectHasSanitizedEnv(object, model, seen = new Set()) {
  return objectEnvState(object, model, seen) === 'sanitized';
}

function callHasSanitizedEnv(call, model) {
  for (const arg of call.arguments) {
    const object = asObjectLiteral(arg);
    if (object && objectHasSanitizedEnv(object, model)) return true;
  }
  return false;
}

function enclosingFunction(node) {
  let current = node.parent;
  while (current) {
    if (ts.isFunctionLike(current)) return current;
    current = current.parent;
  }
  return null;
}

function functionLabel(fn) {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  let current = lift(fn);
  if (ts.isBinaryExpression(current.parent) && (current.parent.left === current || current.parent.right === current)) {
    current = lift(current.parent);
  }
  if (ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name) && current.parent.initializer === current) {
    return current.parent.name.text;
  }
  return null;
}

function lift(node) {
  let current = node;
  while (current.parent && isWrapper(current.parent)) current = current.parent;
  return current;
}

function exportedNames(sf) {
  const names = new Set();
  for (const stmt of sf.statements) noteExported(stmt, names);
  return names;
}

function noteExported(stmt, names) {
  if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && hasExport(stmt) && stmt.name) {
    names.add(stmt.name.text);
  }
  if (ts.isVariableStatement(stmt) && hasExport(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
    }
  }
  if (!ts.isExportDeclaration(stmt) || !stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) return;
  for (const element of stmt.exportClause.elements) names.add((element.propertyName ?? element.name).text);
}

function isExportedFunction(fn, names) {
  if (ts.isFunctionDeclaration(fn) && (hasExport(fn) || (fn.name && names.has(fn.name.text)))) return true;
  const label = functionLabel(fn);
  return Boolean(label && names.has(label));
}

function mentionsValue(expr, names) {
  let found = false;
  const walk = (node) => {
    if (found || ts.isFunctionLike(node) || ts.isTypeNode(node)) return;
    if (ts.isPropertyAccessExpression(node) || ts.isPropertyAccessChain?.(node)) {
      walk(node.expression);
      return;
    }
    if (ts.isIdentifier(node) && names.has(node.text)) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  if (expr) walk(expr);
  return found;
}

function aliasNames(label, sf) {
  const names = new Set([label]);
  const decls = [];
  const walk = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) decls.push(node);
    ts.forEachChild(node, walk);
  };
  walk(sf);
  let grew = true;
  while (grew) {
    grew = false;
    for (const decl of decls) {
      if (names.has(decl.name.text) || !mentionsValue(decl.initializer, names)) continue;
      names.add(decl.name.text);
      grew = true;
    }
  }
  return names;
}

function isInside(node, fn) {
  let current = node;
  while (current) {
    if (current === fn) return true;
    current = current.parent;
  }
  return false;
}

function callsNamed(names, sf, fn) {
  const calls = [];
  visitCalls(sf, (call) => {
    const label = calleeName(call);
    if (!label || !names.has(label) || isInside(call, fn)) return;
    calls.push(call);
  });
  return calls;
}

function callersPass(fn, index, accept, model, exported) {
  const label = functionLabel(fn);
  if (!label || isExportedFunction(fn, exported)) return false;
  const calls = callsNamed(aliasNames(label, fn.getSourceFile()), fn.getSourceFile(), fn);
  if (calls.length === 0) return false;
  return calls.every((call) => {
    const arg = call.arguments[index];
    return Boolean(arg && accept(arg, model));
  });
}

function argIsSafeOptions(arg, model) {
  const object = asObjectLiteral(arg);
  return Boolean(object && objectHasSanitizedEnv(object, model));
}

function paramIndex(fn, name) {
  for (let index = 0; index < fn.parameters.length; index += 1) {
    const param = fn.parameters[index];
    if (ts.isIdentifier(param.name) && param.name.text === name) return index;
  }
  return -1;
}

function paramBinding(expr, fn) {
  const value = unwrapExpr(expr);
  if (!value || !ts.isIdentifier(value)) return null;
  const binding = resolveBinding(value);
  if (!binding || binding.kind !== 'param' || binding.fn !== fn) return null;
  return binding.name;
}

function forwardedWholeOptions(call, fn, model, exported) {
  for (const arg of call.arguments) {
    const name = paramBinding(arg, fn);
    const index = name ? paramIndex(fn, name) : -1;
    if (index >= 0 && callersPass(fn, index, argIsSafeOptions, model, exported)) return true;
  }
  return false;
}

function forwardedEnvProperty(call, fn, model, exported) {
  for (const arg of call.arguments) {
    const object = asObjectLiteral(arg);
    if (!object) continue;
    if (forwardedObjectEnvIsSafe(object, fn, model, exported)) return true;
  }
  return false;
}

function forwardedObjectEnvIsSafe(object, fn, model, exported) {
  let safe = false;
  for (const prop of object.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      if (propertyName(prop) !== 'env') continue;
      const value = ts.isShorthandPropertyAssignment(prop) ? prop.name : prop.initializer;
      if (isSanitizedExpr(value, model)) {
        safe = true;
      } else {
        const index = paramIndex(fn, paramBinding(value, fn) ?? '');
        safe = index >= 0 && callersPass(fn, index, isSanitizedExpr, model, exported);
      }
      continue;
    }
    if (!ts.isSpreadAssignment(prop) || isEnvFreeSpread(prop.expression, model)) continue;
    const name = paramBinding(prop.expression, fn);
    const index = name ? paramIndex(fn, name) : -1;
    if (index >= 0) {
      safe = callersPass(fn, index, argIsSafeOptions, model, exported);
      continue;
    }
    const spread = asObjectLiteral(prop.expression);
    const nested = spread ? objectEnvState(spread, model) : 'unsanitized';
    if (nested === 'sanitized') safe = true;
    else if (nested === 'unsanitized') safe = false;
  }
  return safe;
}

function forwardedCallIsSanitized(call, fn, model, exported) {
  if (forwardedWholeOptions(call, fn, model, exported)) return true;
  return forwardedEnvProperty(call, fn, model, exported);
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function collectViolations(sf, model, fileName) {
  const exported = exportedNames(sf);
  const violations = [];
  visitCalls(sf, (call) => {
    const api = spawnApiOfValue(call.expression, model);
    if (!api || callHasSanitizedEnv(call, model)) return;
    const fn = enclosingFunction(call);
    if (fn && forwardedCallIsSanitized(call, fn, model, exported)) return;
    violations.push({ file: normalizeFile(fileName), line: lineOf(sf, call), api });
  });
  return violations;
}

function buildModel(sf) {
  const model = {
    spawnLocals: new Map(),
    namespaces: new Set(),
    sanitizers: new Set(),
    envFreeSpreads: new Set(),
    spawnParams: new Map(),
  };
  collectImports(sf, model);
  addSanitizers(sf, model);
  bindSpawnParams(sf, model);
  return model;
}

export function analyzeSource(text, fileName) {
  if (isAllowlisted(fileName) || !text.includes('child_process')) return [];
  const sf = parse(fileName, text);
  return collectViolations(sf, buildModel(sf), fileName);
}

export function scanProduction(root = REPO_ROOT) {
  const violations = [];
  for (const file of listProductionSources(root)) {
    violations.push(...analyzeSource(readFileSync(join(root, file), 'utf8'), file));
  }
  return violations;
}

function report(violations) {
  for (const item of violations) {
    console.error(`[check-raw-spawn] ${item.file}:${item.line}: raw ${item.api} without sanitizeSpawnEnv env`);
  }
  console.error(`[check-raw-spawn] ${violations.length} violation(s). Pass env from sanitizeSpawnEnv, or record the low-level file and reason in RAW_SPAWN_ALLOWLIST.`);
  process.exitCode = 1;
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
  const violations = scanProduction(REPO_ROOT);
  if (violations.length > 0) report(violations);
  else console.log('[check-raw-spawn] no raw child_process calls in production sources');
}
