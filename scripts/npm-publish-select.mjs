#!/usr/bin/env node
/** Decide whether this GitHub event should publish. Does not call npm. */
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shouldPublishNpm, tagMismatchMessage, versionRequiredByRef } from './publish-npm-lib.mjs';

function envFlag(value) {
  return value === true || value === 'true' || value === '1';
}

function publicVersions(root) {
  return Object.fromEntries(['api-types', 'agent-loop'].map((name) => [
    name,
    JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8')).version,
  ]));
}

function dispatchBumpBlocked(eventName, dryRun, versionType) {
  return eventName === 'workflow_dispatch' && !envFlag(dryRun) && versionType !== 'republish';
}

function dispatchBumpMessage() {
  return [
    'Manual patch/minor/major cannot push to protected main (GH006).',
    'Bump versions in a pull request, then publish by pushing an npm-v* tag:',
    '  1. node scripts/bump-public-packages.mjs <type>',
    '  2. open a PR, merge it',
    '  3. git tag npm-v<ver> && git push origin npm-v<ver>',
    'Do not git push origin HEAD:main from this workflow.',
    'Use dry_run true to preview the bump, or version_type republish to publish already committed versions.',
  ].join('\n');
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function refField(primary, fallback) {
  return process.env[primary] || process.env[fallback] || '';
}

const eventName = process.env.GITHUB_EVENT_NAME ?? '';
const refType = refField('NPM_PUBLISH_REF_TYPE', 'GITHUB_REF_TYPE');
const refName = refField('NPM_PUBLISH_REF_NAME', 'GITHUB_REF_NAME');
const expected = versionRequiredByRef(refType, refName);
if (expected != null) {
  const mismatch = tagMismatchMessage(expected, publicVersions(process.cwd()));
  if (mismatch) fail(mismatch);
}

const publish = shouldPublishNpm({
  eventName,
  prerelease: process.env.NPM_PUBLISH_PRERELEASE ?? '',
  tagName: process.env.NPM_PUBLISH_TAG ?? '',
  refType,
  refName,
});
if (publish && dispatchBumpBlocked(eventName, process.env.NPM_PUBLISH_DRY_RUN, process.env.NPM_PUBLISH_VERSION_TYPE ?? '')) {
  fail(dispatchBumpMessage());
}

const line = `publish=${publish ? 'true' : 'false'}`;
console.log(line);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
