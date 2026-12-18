#!/usr/bin/env node
/** Offline deflake diagnostic. Retries stay off. Never writes known-flaky.json. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DISCRETE_SCORES = [0, 33, 66, 100];

export function simulateDeflake({ caseId, runs, trials = 3 }) {
  if (typeof caseId !== 'string' || caseId.length === 0) throw new Error('case id required');
  if (!Number.isInteger(runs) || runs < 1) throw new Error('runs must be a positive integer');
  if (trials !== 3) throw new Error('deflake diagnostic uses 3 trials per run');
  const scores = [];
  let passSum = 0;
  for (let index = 0; index < runs; index += 1) {
    const passes = index % 4;
    passSum += passes;
    scores.push(DISCRETE_SCORES[passes]);
  }
  const distribution = { 0: 0, 33: 0, 66: 0, 100: 0 };
  for (const score of scores) distribution[score] += 1;
  return {
    caseId, runs, trials, retries: 0, simulation: true, scores, distribution,
    passRate: passSum / (runs * trials), wroteKnownFlaky: false,
  };
}

function parseArgs(argv) {
  const options = { trials: 3, simulation: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--simulation') options.simulation = true;
    else if (arg === '--case' && argv[index + 1]) options.caseId = argv[++index];
    else if (arg === '--runs' && argv[index + 1]) options.runs = Number(argv[++index]);
    else if (arg === '--trials' && argv[index + 1]) options.trials = Number(argv[++index]);
    else if (arg === '--out' && argv[index + 1]) options.out = argv[++index];
    else throw new Error(`Unknown/incomplete option ${arg}`);
  }
  return options;
}

function isCli() {
  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(resolve(entry)).href;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.simulation) {
    console.error('eval-deflake: pass --simulation for the offline diagnostic. Retries stay off and known-flaky.json is never written.');
    process.exit(2);
  }
  const report = simulateDeflake({ caseId: options.caseId, runs: options.runs, trials: options.trials });
  const text = JSON.stringify(report, null, 2);
  if (options.out) {
    mkdirSync(options.out, { recursive: true });
    writeFileSync(resolve(options.out, 'deflake.json'), text);
  }
  console.log(text);
}

if (isCli()) main();
