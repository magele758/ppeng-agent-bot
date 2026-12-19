import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

/**
 * Poll until `dev-lab.ports.json` appears or the child exits.
 * Throws an assertion with elapsed ms, expected ports path, and recent process output on timeout.
 */
export async function waitForPortsFile({
  portsFile,
  child,
  readOutput,
  attempts = 180,
  intervalMs = 500,
}) {
  const startedAt = performance.now();
  for (let i = 0; i < attempts; i += 1) {
    if (child.exitCode !== null) throw new Error(readOutput().slice(-4000));
    if (existsSync(portsFile)) {
      const ports = JSON.parse(readFileSync(portsFile, 'utf8'));
      assert.ok(ports, readOutput().slice(-4000));
      return ports;
    }
    await delay(intervalMs);
  }
  const elapsedMs = Math.round(performance.now() - startedAt);
  assert.fail(`Timed out after ${elapsedMs} ms waiting for ${portsFile}\n${readOutput().slice(-4000)}`);
}

function asDirPrefix(dirPath) {
  const href = pathToFileURL(dirPath).href;
  return href.endsWith('/') ? href : `${href}/`;
}

function fixtureUrlPrefixes(fixtureDir) {
  const prefixes = new Set([asDirPrefix(fixtureDir)]);
  try {
    prefixes.add(asDirPrefix(resolve(dirname(fixtureDir), readlinkSync(fixtureDir))));
  } catch {
    /* fixture directory is not a symlink */
  }
  try {
    prefixes.add(asDirPrefix(realpathSync(fixtureDir)));
  } catch {
    /* fixture directory may already be removed */
  }
  return [...prefixes];
}

function decodeQuotedFragment(rawValue) {
  try {
    return JSON.parse(`"${rawValue}"`);
  } catch {
    return rawValue;
  }
}

function extractReportUrls(raw) {
  try {
    const parsed = JSON.parse(raw);
    return (parsed.result ?? [])
      .map((script) => (typeof script?.url === 'string' ? script.url : ''))
      .filter(Boolean);
  } catch {
    // A child killed mid-flush can leave truncated V8 JSON, even before the closing quote.
    const urls = [];
    for (const match of raw.matchAll(/"url"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/g)) {
      urls.push(decodeQuotedFragment(match[1]));
    }
    return urls;
  }
}

function leakedFixtureUrls(coverageDir, fixtureDir) {
  const prefixes = fixtureUrlPrefixes(fixtureDir);
  const leaked = [];
  for (const name of readdirSync(coverageDir)) {
    if (!name.endsWith('.json')) continue;
    let raw;
    try {
      raw = readFileSync(join(coverageDir, name), 'utf8');
    } catch {
      continue;
    }
    for (const url of extractReportUrls(raw)) {
      if (prefixes.some((prefix) => url.startsWith(prefix))) leaked.push(url);
    }
  }
  return leaked;
}

/**
 * When the parent test process records V8 coverage, verify that no coverage report
 * in `coverageDir` recorded scripts executed from inside `fixtureDir`.
 */
export function assertNoFixtureCoverageReports(coverageDir, fixtureDir) {
  if (!coverageDir || !existsSync(coverageDir)) return;
  const leaked = leakedFixtureUrls(coverageDir, fixtureDir);
  assert.deepEqual(
    leaked,
    [],
    `Expected zero V8 coverage entries for temporary fixture ${fixtureDir}, found ${leaked.length}`,
  );
}
