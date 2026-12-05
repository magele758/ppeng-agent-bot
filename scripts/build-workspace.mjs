#!/usr/bin/env node
/**
 * Compiles TypeScript workspace packages via `tsc -b`.
 * Domain package paths come from domains.manifest.json (no hardcoding).
 */
import { execSync } from 'node:child_process';
import { existsSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { domainPackagePaths, repoRoot } from './lib/domains-manifest.mjs';

function runPnpm(args) {
  const command = ['pnpm', ...args].join(' ');
  console.log(`[build-workspace] ${command}`);
  execSync(command, { cwd: repoRoot, stdio: 'inherit' });
}

const modulesDir = join(repoRoot, 'node_modules');
// pnpm's package links are tied to their checkout. Detach a borrowed root
// directory before installing so pnpm cannot write through the link.
if (lstatSync(modulesDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
  unlinkSync(modulesDir);
}
if (!existsSync(join(modulesDir, '.modules.yaml'))) {
  runPnpm(['install', '--frozen-lockfile', '--prefer-offline']);
}

const projects = [
  'packages/api-types',
  'packages/core',
  'packages/capability-gateway',
  ...domainPackagePaths(),
  'packages/daemon-client',
  'apps/daemon',
  'apps/cli',
];

runPnpm(['exec', 'tsc', '-b', ...projects]);
