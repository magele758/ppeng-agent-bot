#!/usr/bin/env node
// Run an explicit list of Node test files in exact given order via `node:test`'s
// `run()`, avoiding `node --test`'s alphabetical re-sort so LPT longest-first
// scheduling is preserved while keeping spec/JUnit/failure-JSONL reporting.
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import failedTestsReporter from './failed-tests-reporter.mjs';

const VALUE_FLAGS = new Set([
  '--concurrency',
  '--test-concurrency',
  '--timeout',
  '--test-timeout',
  '--junit',
  '--failures',
]);

function parsePositiveInt(flag, raw) {
  if (!/^[1-9]\d*$/.test(String(raw ?? ''))) {
    throw new Error(`Invalid ${flag} "${raw ?? ''}": expected a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${flag} "${raw}": expected a positive integer`);
  }
  return value;
}

function parseNonEmptyPath(flag, raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`Invalid ${flag}: expected a non-empty file path`);
  }
  return raw;
}

function splitFlag(arg) {
  const eq = arg.indexOf('=');
  if (eq === -1) return { name: arg, inline: false, value: undefined };
  return { name: arg.slice(0, eq), inline: true, value: arg.slice(eq + 1) };
}

function applyOption(parsed, name, value) {
  if (name === '--concurrency' || name === '--test-concurrency') {
    parsed.concurrency = parsePositiveInt(name, value);
    return;
  }
  if (name === '--timeout' || name === '--test-timeout') {
    parsed.timeout = parsePositiveInt(name, value);
    return;
  }
  if (name === '--junit') {
    parsed.junit = parseNonEmptyPath(name, value);
    return;
  }
  if (name === '--failures') {
    parsed.failures = parseNonEmptyPath(name, value);
  }
}

export function parseOrderedTestArgs(argv) {
  const parsed = { concurrency: undefined, timeout: undefined, junit: undefined, failures: undefined, files: [] };
  let optionsEnded = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (optionsEnded) {
      parsed.files.push(arg);
      continue;
    }
    if (arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (!arg.startsWith('-')) {
      parsed.files.push(arg);
      continue;
    }
    const { name, inline, value } = splitFlag(arg);
    if (!VALUE_FLAGS.has(name)) throw new Error(`Unknown argument: ${arg}`);
    const raw = inline ? value : argv[++i];
    applyOption(parsed, name, raw);
  }
  if (parsed.files.length === 0) throw new Error('No test files specified');
  return parsed;
}

function waitForDrain(branch) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      branch.off('drain', onReady);
      branch.off('close', onReady);
      branch.off('error', onError);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    branch.once('drain', onReady);
    branch.once('close', onReady);
    branch.once('error', onError);
  });
}

function waitForStdoutDrain(stdout) {
  if (!stdout.writableNeedDrain) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      stdout.off('drain', done);
      stdout.off('close', done);
      resolve();
    };
    stdout.once('drain', done);
    stdout.once('close', done);
  });
}

function createSpecSink(stdout, SpecReporter) {
  const branch = new PassThrough({ objectMode: true });
  const reporter = new SpecReporter();
  const done = new Promise((resolve, reject) => {
    branch.once('error', reject);
    reporter.once('error', reject);
    reporter.once('end', () => waitForStdoutDrain(stdout).then(resolve, reject));
  });
  branch.pipe(reporter);
  reporter.pipe(stdout, { end: false });
  return { branch, done };
}

function createFileSink(filePath, reporterFn) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  const branch = new PassThrough({ objectMode: true });
  const dest = fs.createWriteStream(filePath);
  const done = pipeline(branch, reporterFn, dest);
  return { branch, done };
}

function isFailureEvent(event) {
  if (event.type === 'test:fail') return true;
  if (event.type !== 'test:summary') return false;
  const data = event.data;
  if (data?.success === false) return true;
  return (data?.counts?.failed ?? 0) > 0 || (data?.counts?.cancelled ?? 0) > 0;
}

async function fanOutEvent(sinks, event) {
  const drains = [];
  for (const { branch } of sinks) {
    if (branch.destroyed || branch.writableEnded) continue;
    if (!branch.write(event)) drains.push(waitForDrain(branch));
  }
  if (drains.length) await Promise.all(drains);
}

function endBranches(sinks) {
  for (const { branch } of sinks) {
    if (!branch.writableEnded && !branch.destroyed) branch.end();
  }
}

export async function runOrderedTests({
  files,
  concurrency,
  timeout,
  junit: junitPath,
  failures: failuresPath,
  stdout = process.stdout,
} = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('No test files specified');
  const [{ run }, { spec, junit }] = await Promise.all([
    import('node:test'),
    import('node:test/reporters'),
  ]);
  const sinks = [createSpecSink(stdout, spec)];
  if (junitPath) sinks.push(createFileSink(junitPath, junit));
  if (failuresPath) sinks.push(createFileSink(failuresPath, failedTestsReporter));
  const allDone = Promise.all(sinks.map((sink) => sink.done));
  allDone.catch(() => {});

  const runOptions = {
    files,
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  };

  let failed = false;
  let runError = null;
  try {
    const stream = run(runOptions);
    for await (const event of stream) {
      if (isFailureEvent(event)) failed = true;
      await fanOutEvent(sinks, event);
    }
  } catch (error) {
    failed = true;
    runError = error;
  } finally {
    endBranches(sinks);
  }

  try {
    await allDone;
  } catch (sinkError) {
    failed = true;
    if (!runError) runError = sinkError;
  }

  if (runError) throw runError;
  return { ok: !failed, exitCode: failed ? 1 : 0 };
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  const resolved = path.resolve(entry);
  if (import.meta.url === pathToFileURL(resolved).href) return true;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(resolved)).href;
  } catch {
    return false;
  }
}

async function runCli(argv) {
  // Avoid recursive child-context suppression when spawned from a parent `node --test`.
  delete process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_CHANNEL_FD;
  try {
    const options = parseOrderedTestArgs(argv);
    const { exitCode } = await runOrderedTests(options);
    process.exitCode = exitCode;
  } catch (error) {
    console.error(`[run-ordered-tests] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}

if (invokedDirectly()) {
  runCli(process.argv.slice(2));
}
