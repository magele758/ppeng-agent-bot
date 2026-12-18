import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, existsSync, cpSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { withVerificationEvidence, canonicalArtifactBytes } from '../ci/verification-evidence.mjs';
import { runIndependentScenarios, executeProcess } from '../formal/independent-scenarios.mjs';
import * as concurrency from '../formal/concurrency-verifier.mjs';
import * as restart from '../formal/restart-verifier.mjs';
import * as lifecycle from '../formal/lifecycle-verifier.mjs';

const STAT_CACHE = '.stat-cache-v1.dat';
// Formal shards point this at events-shard-N.jsonl. These cases assert the default events.jsonl contract.
delete process.env.CI_VERIFICATION_EVENTS_FILE;
const module = fileURLToPath(new URL('../ci/verification-evidence.mjs', import.meta.url));
const pass = () => ({ status: 'pass', completed: true, scenarios: [{ name: 'real-probe', status: 'pass' }] });
const settle = () => new Promise(resolve => setTimeout(resolve, 2200));
const tick = () => new Promise(resolve => setImmediate(resolve));

// Whole seconds survive utimes exactly, so an edit can restore every stat field except ctime.
const past = Math.floor(Date.now() / 1000) - 3600;
const rewrite = (file, contents) => { writeFileSync(file, contents); utimesSync(file, past, past); };
const statKey = file => { const s = statSync(file, { bigint: true }); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; };

function fixture(t) {
  const root = createTempDir(t, 'ci-10x-formal-');
  const files = { source: join(root, 'input.txt'), build: join(root, 'packages', 'core', 'dist', 'runtime.js'), dependency: join(root, 'node_modules', 'dependency', 'index.js') };
  writeFileSync(join(root, '.gitignore'), 'dist/\nnode_modules/\n');
  for (const file of Object.values(files)) { mkdirSync(join(file, '..'), { recursive: true }); rewrite(file, 'good'); }
  for (const args of [['init', '-q'], ['add', 'input.txt']]) {
    const result = spawnSync('git', args, { cwd: root, env: sanitizeScriptEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  return { files, context: { root, directory: join(root, '.git', 'evidence'), kind: 'runtime', runId: 'candidate-attempt', environment: { PATH: '/controlled/tools' } } };
}
const events = directory => readFileSync(join(directory, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).type);
/** A separate process sees only the persisted stat cache, never this process's memory. */
function consumeInFreshProcess(context) {
  const script = `import{withVerificationEvidence}from ${JSON.stringify(module)};let calls=0;await withVerificationEvidence(${JSON.stringify(context)},()=>{calls++;return {status:'pass',completed:true,scenarios:[{name:'real-probe',status:'pass'}]};});process.stdout.write(String(calls));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: sanitizeScriptEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return Number(result.stdout);
}

test('per-run TEMP/TMP never split formal evidence identity while PATH still invalidates it [AC:ci-gate-10x-speedup#AC-3]', async t => {
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, PATH: process.env.PATH };
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  for (const [name, verifier] of Object.entries({ concurrency, restart, lifecycle })) {
    const { context } = fixture(t); let calls = 0;
    const execute = async () => { calls++; return pass(); };
    const consume = () => withVerificationEvidence({ ...context, environment: verifier.evidenceEnv() }, execute);
    process.env.PATH = saved.PATH;
    process.env.TEMP = process.env.TMP = join(context.root, `formal-lane-${name}-a`);
    const first = await consume();
    process.env.TEMP = process.env.TMP = join(context.root, `formal-regression-${name}-b`);
    assert.deepEqual(await consume(), first);
    assert.equal(calls, 1, `${name}: a different temporary directory must reuse verified evidence`);
    assert.deepEqual(events(context.directory), ['execute', 'reuse']);
    process.env.PATH = `${saved.PATH}${delimiter}/different/tools`;
    await consume();
    assert.equal(calls, 2, `${name}: a different PATH must execute a fresh probe`);
    assert.deepEqual(Object.keys(verifier.evidenceEnv()).filter(key => /^(TEMP|TMP|CI_VERIFICATION_)/.test(key)), []);
    // Evidence identity wiring: every evidence call of the verifier is keyed by evidenceEnv, never by the child env.
    const source = readFileSync(new URL(`../formal/${name}-verifier.mjs`, import.meta.url), 'utf8');
    const keys = [...source.matchAll(/environment\s*:\s*(\w+)\(\)/g)].map(match => match[1]);
    assert.equal(keys.length, source.split('withVerificationEvidence(').length - 1);
    assert.deepEqual([...new Set(keys)], ['evidenceEnv']);
  }
});

test('settled stat cache stays outside JSON evidence and still invalidates on any source, dist or dependency byte change [AC:ci-gate-10x-speedup#AC-3]', async t => {
  const { context, files } = fixture(t); let calls = 0;
  const execute = () => { calls++; return Object.values(files).every(file => readFileSync(file, 'utf8') === 'good') ? pass() : { status: 'fail', completed: true }; };
  await settle();
  await withVerificationEvidence(context, execute);
  const names = readdirSync(context.directory);
  assert.ok(names.includes(STAT_CACHE));
  assert.deepEqual(names.filter(name => name.endsWith('.json')).map(name => /^runtime-[a-f0-9]{64}\.json$/.test(name)), [true]);
  const cache = readFileSync(join(context.directory, STAT_CACHE), 'utf8');
  for (const file of Object.values(files)) assert.ok(cache.includes(JSON.stringify(file)), `settled ${file} is cached`);

  // Same inode, size and mtime, and settled again: only the ctime change can reveal the edit.
  rewrite(files.dependency, 'evil');
  await settle();
  assert.equal((await withVerificationEvidence(context, execute)).status, 'fail');
  assert.equal(calls, 2);

  // A file still inside the timestamp window is never served from the cache, even by a matching entry.
  rewrite(files.dependency, 'good');
  const copy = `${context.directory}-copy`;
  cpSync(context.directory, copy, { recursive: true });
  const record = JSON.parse(readFileSync(join(copy, STAT_CACHE), 'utf8'));
  record.entries = [...record.entries.filter(([file]) => file !== files.dependency), [files.dependency, statKey(files.dependency), '0'.repeat(64)]];
  writeFileSync(join(copy, STAT_CACHE), JSON.stringify(record));
  assert.equal((await withVerificationEvidence({ ...context, directory: copy }, execute)).status, 'pass');
  assert.equal(calls, 2, 'fresh bytes reproduce the verified identity instead of the matching cache entry');

  // Fresh same-size edits are read immediately, whether they are source, dist or installed dependency.
  for (const file of [files.source, files.build, files.dependency]) {
    rewrite(file, 'evil');
    assert.equal((await withVerificationEvidence(context, execute)).status, 'fail', file);
    rewrite(file, 'good');
  }
  assert.equal(calls, 5);
  assert.equal((await withVerificationEvidence(context, execute)).status, 'pass');
  assert.equal(calls, 5, 'restored bytes produce the original identity again');
  assert.equal(readdirSync(context.directory).filter(name => name.endsWith('.json')).length, 1);
});

test('persisted stat cache is consulted by fresh processes, tolerates corruption, and keeps identity deterministic [AC:ci-gate-10x-speedup#AC-3]', async t => {
  const { context, files } = fixture(t);
  await settle();
  assert.equal(consumeInFreshProcess(context), 1);
  assert.equal(consumeInFreshProcess(context), 0, 'warm cache reproduces the cold identity');
  const path = join(context.directory, STAT_CACHE);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  const entry = record.entries.find(([file]) => file === files.dependency);
  assert.ok(entry);
  entry[2] = '0'.repeat(64);
  writeFileSync(path, JSON.stringify(record));
  assert.equal(consumeInFreshProcess(context), 1, 'a fresh process uses persisted stat entries');
  writeFileSync(path, 'not a cache');
  assert.equal(consumeInFreshProcess(context), 0, 'corrupt cache is recomputed from bytes');
  rmSync(path);
  assert.equal(consumeInFreshProcess(context), 0, 'missing cache is recomputed from bytes');
  assert.ok(existsSync(path));
});

test('sliding scenario pool keeps inventory order, bounded overlap and immediate refill [AC:ci-gate-10x-speedup#AC-3]', async () => {
  const releases = [], started = [];
  let active = 0, peak = 0;
  const pending = runIndependentScenarios([0, 1, 2, 3, 4, 5, 6], async item => {
    started.push(item);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => { releases[item] = resolve; });
    active--;
    return { item };
  }, 3);
  assert.deepEqual(started, [0, 1, 2]);
  releases[1](); await tick();
  assert.deepEqual(started, [0, 1, 2, 3], 'a finished slot refills without waiting for its batch');
  releases[3](); await tick();
  assert.deepEqual(started, [0, 1, 2, 3, 4]);
  releases[0](); releases[2](); await tick();
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6]);
  for (const item of [6, 4, 5]) releases[item]();
  assert.deepEqual(await pending, [0, 1, 2, 3, 4, 5, 6].map(item => ({ item })));
  assert.equal(peak, 3);
  assert.equal(active, 0);
  await assert.rejects(runIndependentScenarios([0], async item => item, 0), RangeError);
});

test('sliding pool failure stops launches, waits for active peer cleanup and propagates the first error without retry [AC:ci-gate-10x-speedup#AC-3]', async () => {
  const failure = new Error('startup failed'), started = [], release = [];
  let cleaned = 0;
  const pending = runIndependentScenarios([0, 1, 2, 3, 4, 5], async item => {
    started.push(item);
    if (item === 1) throw failure;
    await new Promise(resolve => { release[item] = resolve; });
    cleaned++;
    if (item === 2) throw new Error('later failure');
  }, 3);
  const rejected = assert.rejects(pending, error => error === failure && cleaned === 2);
  await tick();
  assert.deepEqual(started, [0, 1, 2]);
  release[0](); await tick();
  assert.deepEqual(started, [0, 1, 2], 'no new scenario starts after a failure');
  release[2]();
  await rejected;
  assert.deepEqual(started, [0, 1, 2]);
});

test('async probe execution overlaps real processes and keeps spawnSync exit, timeout and buffer semantics [AC:ci-gate-10x-speedup#AC-3]', async t => {
  const dir = createTempDir(t, 'ci-10x-process-');
  const options = { cwd: dir, env: sanitizeScriptEnv(), timeoutMs: 20000, maxBuffer: 1e6 };
  const rendezvous = (mine, peer) => `const fs=require('fs');fs.writeFileSync(${JSON.stringify(join(dir, mine))},'');const end=Date.now()+15000;(function wait(){if(fs.existsSync(${JSON.stringify(join(dir, peer))}))process.exit(0);if(Date.now()>end)process.exit(3);setTimeout(wait,10);})();`;
  const both = await Promise.all([executeProcess(process.execPath, ['-e', rendezvous('a', 'b')], options), executeProcess(process.execPath, ['-e', rendezvous('b', 'a')], options)]);
  assert.deepEqual(both.map(r => r.status), [0, 0], 'each probe observed its concurrently running peer');

  const exited = await executeProcess(process.execPath, ['-e', "process.stdout.write('out');process.stderr.write('err');process.exitCode=3"], options);
  assert.deepEqual([exited.status, exited.signal, exited.error, exited.stdout, exited.stderr], [3, null, undefined, 'out', 'err']);
  const timedOut = await executeProcess(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { ...options, timeoutMs: 200 });
  assert.deepEqual([timedOut.error?.code, timedOut.signal, timedOut.status], ['ETIMEDOUT', 'SIGTERM', null]);
  const stubborn = await executeProcess(process.execPath, ['-e', "process.on('SIGTERM',()=>process.stdout.write('trapped'));setTimeout(()=>{},60000)"], { ...options, timeoutMs: 500, killGraceMs: 100 });
  assert.deepEqual([stubborn.error?.code, stubborn.signal, stubborn.status, stubborn.stdout], ['ETIMEDOUT', 'SIGKILL', null, 'trapped']);
  const flooded = await executeProcess(process.execPath, ['-e', "process.stdout.write('x'.repeat(5000))"], { ...options, maxBuffer: 100 });
  assert.equal(flooded.error?.code, 'ENOBUFS');
  const missing = await executeProcess(join(dir, 'missing-node'), [], options);
  assert.deepEqual([missing.error?.code, missing.status], ['ENOENT', null]);
});

test('pnpm ephemeral install timestamps and hoistedDependencies key order do not break cross-runner evidence reuse while 1-byte dependency edits still invalidate [AC:ci-gate-formal-sharding#AC-3]', async t => {
  const { files, context } = fixture(t);
  const modulesYaml = join(context.root, 'node_modules', '.modules.yaml');
  const wsState = join(context.root, 'node_modules', '.pnpm-workspace-state-v1.json');
  writeFileSync(modulesYaml, '{\n  "hoistedDependencies": { "a@1.0.0": { "a": "private" }, "b@2.0.0": { "b": "private" } },\n  "prunedAt": "Wed, 09 Dec 2026 08:18:04 GMT",\n  "virtualStoreDir": ".pnpm"\n}\n');
  writeFileSync(wsState, '{\n  "lastValidatedTimestamp": 1796804284767,\n  "projects": { "/repo": { "name": "app", "version": "0.1.0" } }\n}\n');

  let calls = 0;
  await withVerificationEvidence(context, () => { calls++; return pass(); });
  assert.equal(calls, 1);

  // Simulate a second runner whose pnpm install finished at a later wall-clock time and wrote hoistedDependencies in a different async key order.
  writeFileSync(modulesYaml, '{\n  "hoistedDependencies": { "b@2.0.0": { "b": "private" }, "a@1.0.0": { "a": "private" } },\n  "prunedAt": "Thu, 10 Dec 2026 14:22:59 GMT",\n  "virtualStoreDir": ".pnpm"\n}\n');
  writeFileSync(wsState, '{\n  "lastValidatedTimestamp": 1796912579999,\n  "projects": { "/repo": { "version": "0.1.0", "name": "app" } }\n}\n');
  assert.equal(consumeInFreshProcess(context), 0, 'fresh runner with only different pnpm timestamps or key order must reuse evidence');
  assert.equal(events(context.directory).at(-1), 'reuse');

  // Changing any non-timestamp field or hoist value in .modules.yaml must invalidate.
  writeFileSync(modulesYaml, '{\n  "hoistedDependencies": { "b@2.0.0": { "b": "public" }, "a@1.0.0": { "a": "private" } },\n  "prunedAt": "Thu, 10 Dec 2026 14:22:59 GMT",\n  "virtualStoreDir": ".pnpm"\n}\n');
  assert.equal(consumeInFreshProcess(context), 1, 'hoist scope change in .modules.yaml must invalidate');

  writeFileSync(modulesYaml, '{\n  "hoistedDependencies": { "a@1.0.1": { "a": "private" }, "b@2.0.0": { "b": "private" } },\n  "prunedAt": "Thu, 10 Dec 2026 14:22:59 GMT",\n  "virtualStoreDir": ".pnpm"\n}\n');
  assert.equal(consumeInFreshProcess(context), 1, 'dependency version change in .modules.yaml must invalidate');

  // Changing 1 byte in an installed dependency file must still invalidate.
  writeFileSync(files.dependency, 'tampered');
  assert.equal(consumeInFreshProcess(context), 1, '1-byte dependency edit must invalidate');

  // Unrelated files are returned verbatim without stripping timestamps or reordering keys.
  const raw = Buffer.from('{"prunedAt":"2026","lastValidatedTimestamp":123}');
  assert.equal(canonicalArtifactBytes(join(context.root, 'packages/core/dist/app.js'), raw), raw);
});
