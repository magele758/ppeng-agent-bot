import test from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { parse } from 'yaml';
import { DESKTOP_CI_RUNNERS, desktopCiMatrix } from '../lib/desktop-targets.mjs';
test('mutation modules run independently and retain complete failure-gated baseline coverage [AC:ci-action-reliability#AC-6]', () => {
 const w = parse(readFileSync('.github/workflows/mutation.yml', 'utf8'));
 const config = JSON.parse(readFileSync('scripts/mutation/mutation.config.json', 'utf8'));
 const entries = w.jobs.mutate.strategy.matrix.include;
 const modules = entries.map(entry => entry.args.match(/--module (\S+)/)[1]);
 assert.ok(modules.every(module => !module.includes(',')), 'each module must be independently retryable');
 assert.deepEqual([...new Set(modules)].sort(), Object.keys(config.modules).sort());
 assert.equal(w.jobs.mutate.strategy['fail-fast'], false);
 assert.ok(w.jobs.gate.steps.some(step => step.run === 'test "$SHARDS" = success'));
 assert.ok(w.jobs.gate.steps.some(step => step.run?.includes('--merge coverage/mutation-shards') && !step.run.includes('--no-gate')));
});
test('quick gate executes Bot contracts and HTTP integration within its budget [AC:ci-action-reliability#AC-1]', () => {
 const source = readFileSync('scripts/ci/quick-gate.mjs', 'utf8');
 for (const file of ['bots.test.js', 'bot-goal-result-return.test.js', 'scripts/integration-test.mjs', 'ci-action-reliability.test.mjs', 'feed-window.test.ts']) assert.ok(source.includes(file), file);
 assert.match(source, /budgetMs=90000/);
});
test('full PR validation stays label opt-in; core paths auto-run Formal only [AC:ci-action-reliability#AC-3] [AC:ci-action-reliability#AC-9]', () => {
 const w = parse(readFileSync('.github/workflows/pr-release-gate.yml', 'utf8'));
 assert.ok(w.on.pull_request.types.includes('labeled'));
 assert.match(w.jobs.full.if, /contains\(github.event.pull_request.labels\.\*\.name, 'full-validation'\)/);
 assert.doesNotMatch(w.jobs.full.if, /needs\.detect\.outputs\.core/);
 assert.equal(w.jobs.full.needs, 'detect');
 assert.equal(w.jobs.full.uses, './.github/workflows/release-gate.yml');
 assert.doesNotMatch(w.jobs.full.if, /head_ref/);
 assert.equal(w.jobs.formal.needs, 'detect');
 assert.equal(w.jobs.formal.uses, './.github/workflows/formal-only.yml');
 assert.match(w.jobs.formal.if, /needs\.detect\.outputs\.core == 'true'/);
 assert.match(w.jobs.formal.if, /!contains\(github.event.pull_request.labels\.\*\.name, 'full-validation'\)/);
 assert.deepEqual(w.permissions, { contents: 'read' });
 assert.equal(w.jobs.detect.permissions, undefined);
 assert.match(w.jobs.detect.steps.map(s => s.run ?? '').join('\n'), /pr-release-paths\.mjs/);
});
test('release-gate reuses formal-only workflow [AC:ci-action-reliability#AC-9]', () => {
 const rg = parse(readFileSync('.github/workflows/release-gate.yml', 'utf8'));
 assert.equal(rg.jobs.formal.uses, './.github/workflows/formal-only.yml');
 const fo = parse(readFileSync('.github/workflows/formal-only.yml', 'utf8'));
 assert.ok(Object.hasOwn(fo.on, 'workflow_call'));
 assert.match(fo.jobs.formal.steps.map(s => s.run ?? '').join('\n'), /validation-lane\.mjs formal/);
});
test('HTTP regression still fails the cloud gate and dual-track browser E2E still runs [AC:ci-action-reliability#AC-4] [AC:ci-action-reliability#AC-5]', () => {
 const w = parse(readFileSync('.github/workflows/release-gate.yml', 'utf8'));
 const steps = w.jobs.browser.steps;
 const runs = steps.map(s => s.run ?? '').join('\n');
 assert.match(runs, /test:regression/);
 assert.match(runs, /test:integration/);
 assert.doesNotMatch(runs, /test:e2e|e2e-run\.mjs|e2e-suite\.mjs/);
 assert.equal(w.jobs.browser.strategy, undefined);
 assert.notEqual(w.jobs.browser['continue-on-error'], true);
 for (const step of steps) assert.notEqual(step['continue-on-error'], true);
 assert.ok(w.jobs['e2e-mocked'], 'release-gate must run mocked Playwright E2E');
 assert.ok(w.jobs['e2e-real'], 'release-gate must run sharded real Playwright E2E');
 const mocked = w.jobs['e2e-mocked'];
 const mockedRuns = mocked.steps.map(s => s.run ?? '').join('\n');
 assert.equal(mocked.name, 'Playwright E2E (mocked)');
 assert.match(mockedRuns, /node scripts\/e2e-run\.mjs --project=mocked --workers=2/);
 assert.ok(mocked.steps.some(s => s.uses?.startsWith('actions/download-artifact@') && s.with?.name === 'workspace-dist'));
 assert.doesNotMatch(mockedRuns, /build-workspace\.mjs/);
 assert.match(mockedRuns, /chromium/);
 assert.ok(mocked.steps.some(s => s.uses?.startsWith('actions/upload-artifact@') && s.with?.name === 'acceptance-results-e2e-mocked'));
 const real = w.jobs['e2e-real'];
 const realRuns = real.steps.map(s => s.run ?? '').join('\n');
 assert.match(String(real.name), /Playwright E2E \(real\)/);
 assert.equal(real.strategy['fail-fast'], false);
 assert.deepEqual(real.strategy.matrix.shard, [1, 2, 3]);
 assert.match(realRuns, /node scripts\/e2e-suite\.mjs --project=real --file-shard/);
 assert.ok(real.steps.some(s => s.uses?.startsWith('actions/download-artifact@') && s.with?.name === 'workspace-dist'));
 const acceptanceRuns = w.jobs.acceptance.steps.map(s => s.run ?? '').join('\n');
 assert.doesNotMatch(acceptanceRuns, /--omit-runners e2e/);
 const acceptanceNeeds = Array.isArray(w.jobs.acceptance.needs) ? w.jobs.acceptance.needs : [w.jobs.acceptance.needs];
 for (const job of ['e2e-mocked', 'e2e-real', 'mutation', 'tests', 'unit', 'formal', 'sdk', 'browser']) assert.ok(acceptanceNeeds.includes(job), job);
 const testsRuns = w.jobs.tests.steps.map(s => s.run ?? '').join('\n');
 assert.match(testsRuns, /pnpm-dev-start\.test\.mjs/);
 assert.ok(w.jobs.tests.steps.some(s => s.uses?.startsWith('actions/upload-artifact@') && s.with?.name === 'acceptance-results-smoke'));
});

const RETIRED_GH_RUNNERS = ['macos-12', 'macos-13', 'macos-14', 'ubuntu-20.04', 'windows-2019'];
const RETIRED_RUNNER_RE = new RegExp(
  `(?<![a-z0-9.])(${RETIRED_GH_RUNNERS.map(label => label.replaceAll('.', '\\.')).join('|')})(?![0-9.])`,
  'i',
);

function collectStrings(value) {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return Object.values(value).flatMap(collectStrings);
}

function findRetiredRunnerHits(sourceLabel, value) {
  const hits = [];
  for (const raw of collectStrings(value)) {
    const match = raw.match(RETIRED_RUNNER_RE);
    if (match) hits.push(`${sourceLabel}: "${raw}" (retired ${match[1]})`);
  }
  return hits;
}

function scanWorkflowJobs(fileName, jobs) {
  const hits = [];
  for (const [jobId, job] of Object.entries(jobs)) {
    hits.push(...findRetiredRunnerHits(`${fileName}#jobs.${jobId}.runs-on`, job?.['runs-on']));
    hits.push(...findRetiredRunnerHits(`${fileName}#jobs.${jobId}.strategy.matrix`, job?.strategy?.matrix));
  }
  return hits;
}

function scanDesktopTargets() {
  const hits = [];
  const runners = Object.entries(DESKTOP_CI_RUNNERS);
  assert.ok(runners.length > 0, 'expected DESKTOP_CI_RUNNERS entries');
  for (const [targetId, runner] of runners) {
    hits.push(...findRetiredRunnerHits(`DESKTOP_CI_RUNNERS[${targetId}].os`, runner?.os));
  }
  const matrix = desktopCiMatrix('all');
  assert.ok(matrix.length > 0, 'expected desktopCiMatrix("all") entries');
  for (const row of matrix) {
    hits.push(...findRetiredRunnerHits(`desktopCiMatrix('all')[${row.id}].os`, row?.os));
  }
  return hits;
}

test('workflows and desktop target matrix never reference retired GitHub Actions runners', () => {
  const workflowFiles = readdirSync('.github/workflows')
    .filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  assert.ok(workflowFiles.length > 0, 'expected workflow files under .github/workflows');
  const violations = [];
  for (const name of workflowFiles) {
    const workflow = parse(readFileSync(`.github/workflows/${name}`, 'utf8'));
    violations.push(...scanWorkflowJobs(name, workflow?.jobs ?? {}));
  }
  violations.push(...scanDesktopTargets());
  assert.deepEqual(violations, []);
});

test('quick gate enforces temp-dir cleanup contract and desktop runner target tests', () => {
  const source = readFileSync('scripts/ci/quick-gate.mjs', 'utf8');
  for (const file of ['scripts/test/create-temp-dir.test.mjs', 'scripts/desktop/test/targets.test.mjs']) {
    assert.ok(source.includes(file), `quick-gate.mjs missing ${file}`);
  }
});

const AFTER_CONTEXTS = new Set(['t', 'st', 'ctx']);
const RUNTIME_CLASSES = new Set(['RawAgentRuntime', 'SqliteStateStore']);
const TEMP_CREATORS = new Set(['mkdtemp', 'mkdtempSync']);

function visitSyntax(node, visit) {
  visit(node);
  ts.forEachChild(node, child => visitSyntax(child, visit));
}

function enclosingFunction(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent;
  }
}

function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
}

function expressionName(node) {
  return ts.isIdentifier(node) ? node.text : memberName(node);
}

function hookEffects(body) {
  const effects = { removes: false, closes: false };
  visitSyntax(body, node => {
    if (!ts.isCallExpression(node)) return;
    if (expressionName(node.expression) === 'rmSync') effects.removes = true;
    const name = memberName(node.expression);
    if (name === 'destroy' || name === 'close') effects.closes = true;
  });
  return effects;
}

function callbackDeclaration(statement, name) {
  if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
  if (!ts.isVariableStatement(statement)) return;
  return statement.declarationList.declarations.find(declaration => declaration.name.getText() === name)?.initializer;
}

function hookCallback(argument) {
  const value = ts.skipOuterExpressions(argument);
  if (!ts.isIdentifier(value)) return value;
  for (let scope = value.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      const declaration = callbackDeclaration(statement, value.text);
      if (declaration) return ts.skipOuterExpressions(declaration);
    }
  }
}

function afterHook(call) {
  if (memberName(call.expression) !== 'after') return;
  const receiver = call.expression.expression;
  if (!ts.isIdentifier(receiver) || !AFTER_CONTEXTS.has(receiver.text)) return;
  const [argument] = call.arguments;
  if (!argument) return;
  const callback = hookCallback(argument);
  if (!callback || !ts.isFunctionLike(callback) || !callback.body) return;
  return { scope: enclosingFunction(call), context: receiver.text, ...hookEffects(callback.body) };
}

function fixtureName(scope) {
  if (!scope) return;
  if (ts.isFunctionDeclaration(scope)) return scope.name?.text;
  if (ts.isVariableDeclaration(scope.parent)) return expressionName(scope.parent.name);
}

function hasTeardownHook(hooks, scope, context, cleanup) {
  return hooks.some(hook => hook !== cleanup && hook.closes && hook.scope === scope && hook.context === context);
}

function fixtureCallerHasTeardown({ scope, context }, calls, hooks) {
  const name = fixtureName(scope);
  if (!name) return false;
  const index = scope.parameters.findIndex(parameter => parameter.name.getText() === context);
  if (index < 0) return false;
  return calls.some(call => {
    if (!ts.isIdentifier(call.expression) || call.expression.text !== name) return false;
    const argument = call.arguments[index];
    if (!argument || !ts.isIdentifier(argument)) return false;
    return hasTeardownHook(hooks, enclosingFunction(call), argument.text);
  });
}

function hasFifoTempCleanup(file, source) {
  if (!/\b(?:RawAgentRuntime|SqliteStateStore)\b/.test(source)) return false;
  if (!/\bmkdtemp(?:Sync)?\b/.test(source) || !/\brmSync\b/.test(source)) return false;
  const calls = [];
  const runtimeScopes = new Set();
  let referencesRuntime = false;
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  visitSyntax(syntax, node => {
    if (ts.isCallExpression(node)) calls.push(node);
    if (ts.isIdentifier(node) && RUNTIME_CLASSES.has(node.text)) referencesRuntime = true;
    if (ts.isNewExpression(node) && RUNTIME_CLASSES.has(expressionName(node.expression))) {
      runtimeScopes.add(enclosingFunction(node));
    }
  });
  if (!referencesRuntime) return false;
  if (!calls.some(call => TEMP_CREATORS.has(expressionName(call.expression)))) return false;

  const hooks = calls.map(afterHook).filter(Boolean);
  return hooks.filter(hook => hook.removes).some(hook => {
    // An unrelated test or a sibling fixture may own a different temp directory.
    return (!hook.closes && runtimeScopes.has(hook.scope))
      || hasTeardownHook(hooks, hook.scope, hook.context, hook)
      || fixtureCallerHasTeardown(hook, calls, hooks);
  });
}

test('runtime and SQLite tests keep temp-dir removal out of FIFO after hooks', () => {
  const files = globSync('{packages,apps}/**/*.{test,spec}.*', {
    exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/coverage/**'],
    withFileTypes: true,
  }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  assert.ok(files.length > 0, 'expected test files under packages/ and apps/');
  const violations = files.filter(file => hasFifoTempCleanup(file, readFileSync(file, 'utf8'))).sort();
  assert.equal(violations.length, 0, [
    'FIFO temp-dir cleanup can remove state before runtime or SQLite teardown.',
    'Use createTempDir(t, prefix) from scripts/test/helpers/create-temp-dir.mjs and keep resource teardown in after hooks.',
    ...violations,
  ].join('\n'));
});
