import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

test('workspace build installs dependencies locally before compiling [AC:worktree-workspace-build#AC-1]', (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'build-workspace-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const worktree = join(fixture, 'worktree');
  const borrowedModules = join(fixture, 'other-checkout', 'node_modules');
  const bin = join(fixture, 'bin');
  mkdirSync(join(worktree, 'scripts/lib'), { recursive: true });
  mkdirSync(borrowedModules, { recursive: true });
  mkdirSync(bin);
  for (const file of ['scripts/build-workspace.mjs', 'scripts/lib/domains-manifest.mjs', 'domains.manifest.json']) {
    copyFileSync(join(import.meta.dirname, '../..', file), join(worktree, file));
  }
  writeFileSync(join(borrowedModules, '.modules.yaml'), 'other checkout\n');
  symlinkSync(borrowedModules, join(worktree, 'node_modules'), 'dir');

  writeFileSync(join(bin, 'pnpm'), `#!/bin/sh
set -eu
test ! -L node_modules
case "$*" in
  'install --frozen-lockfile --prefer-offline')
    mkdir -p node_modules
    touch node_modules/.modules.yaml
    printf 'install\\n' >> commands
    ;;
  'exec tsc -b '*)
    test -f node_modules/.modules.yaml
    printf 'build\\n' >> commands
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const build = () => execFileSync(process.execPath, [join(worktree, 'scripts/build-workspace.mjs')], {
    cwd: fixture,
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
  });

  build();
  build();

  assert.equal(readFileSync(join(worktree, 'commands'), 'utf8'), 'install\nbuild\nbuild\n');
  assert.ok(lstatSync(join(worktree, 'node_modules')).isDirectory());
  assert.deepEqual(readdirSync(borrowedModules), ['.modules.yaml']);
  assert.equal(readFileSync(join(borrowedModules, '.modules.yaml'), 'utf8'), 'other checkout\n');
});
