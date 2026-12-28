import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
  DESKTOP_TARGETS,
  desktopCiMatrix,
  desktopTargetFromPackTag,
  electronBuilderArgs,
  resolveDesktopCiTarget,
  electronBuilderBinCandidates,
  normalizeDesktopArtifactName,
  parseDesktopTarget,
  resolveElectronBuilderBin
} from '../../lib/desktop-targets.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('desktop-v tags select all or a single target without creating a release', () => {
  assert.equal(desktopTargetFromPackTag('desktop-v0.1.0'), 'all');
  assert.equal(desktopTargetFromPackTag('desktop-v0.1.0-mac-arm64'), 'mac-arm64');
  assert.equal(desktopTargetFromPackTag('v0.1.0'), 'all');
  assert.equal(resolveDesktopCiTarget({ target: 'linux-x64', tagName: 'desktop-v1-mac-arm64' }), 'linux-x64');
  assert.equal(resolveDesktopCiTarget({ target: 'all', tagName: 'desktop-v1-win-x64' }), 'all');
});

test('desktopCiMatrix filters workflow_dispatch target without job-level matrix if', () => {
  assert.equal(desktopCiMatrix('all').length, 3);
  assert.deepEqual(desktopCiMatrix('linux-x64'), [
    { id: 'linux-x64', platform: 'linux', arch: 'x64', os: 'ubuntu-latest', node_arch: 'x64' }
  ]);
  assert.throws(() => desktopCiMatrix('solaris-x64'), /unknown desktop target/);
  assert.throws(() => desktopCiMatrix('mac-x64'), /unknown desktop target/);
});

test('desktop matrix ships Apple Silicon macOS and Linux, not Windows [AC:no-windows-desktop-pack#AC-1]', () => {
  assert.deepEqual(
    DESKTOP_TARGETS.map((row) => row.id).sort(),
    ['linux-arm64', 'linux-x64', 'mac-arm64']
  );
  const mac = desktopCiMatrix('mac-arm64');
  assert.deepEqual(mac, [
    { id: 'mac-arm64', platform: 'mac', arch: 'arm64', os: 'macos-15', node_arch: 'arm64' }
  ]);
  assert.equal(desktopCiMatrix('all').some((row) => row.platform === 'win'), false);
  assert.throws(() => desktopCiMatrix('win-x64'), /unknown desktop target/);
  assert.throws(() => desktopCiMatrix('win-arm64'), /unknown desktop target/);
});

test('desktop workflow does not schedule Intel Mac or Windows packs [AC:no-windows-desktop-pack#AC-1]', () => {
  const workflow = readFileSync(join(repoRoot, '.github/workflows/desktop.yml'), 'utf8');
  assert.doesNotMatch(workflow, /^\s+- mac-x64\s*$/m);
  assert.doesNotMatch(workflow, /^\s+- win-x64\s*$/m);
  assert.doesNotMatch(workflow, /^\s+- win-arm64\s*$/m);
  assert.doesNotMatch(workflow, /^\s*(runs-on|os):\s*['"]?macos-13\b/m);
  assert.match(workflow, /darwin x64/);
  assert.match(workflow, /不要加回 mac-x64/);
  assert.match(workflow, /不要加回 win-x64/);
  assert.match(workflow, /- mac-arm64/);
});

test('desktop workflow and matrix do not use retired macos-13 or macos-14 runners', () => {
  const workflow = readFileSync(join(repoRoot, '.github/workflows/desktop.yml'), 'utf8');
  const executable = workflow
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  assert.doesNotMatch(executable, /macos-1[34]\b/);
  for (const row of desktopCiMatrix('all')) {
    assert.notEqual(row.os, 'macos-13');
    assert.notEqual(row.os, 'macos-14');
  }
});

test('desktop workflow runs the desktop unit tests before it builds an installer', () => {
  const { steps } = parse(readFileSync(join(repoRoot, '.github/workflows/desktop.yml'), 'utf8')).jobs.pack;
  const install = steps.findIndex((step) => step.run?.startsWith('pnpm install'));
  const tests = steps.findIndex((step) => step.run === 'node --experimental-strip-types --test apps/desktop/src/*.test.ts');
  const build = steps.findIndex((step) => step.run?.includes('scripts/build-desktop.mjs'));
  assert.ok(install >= 0 && install < tests && tests < build, `install ${install}, tests ${tests}, build ${build}`);
  assert.equal(steps[tests].if, undefined);
  assert.notEqual(steps[tests]['continue-on-error'], true);
});

test('v* tags publish a release; desktop-v* tags only pack', () => {
  const workflow = parse(readFileSync(join(repoRoot, '.github/workflows/desktop.yml'), 'utf8'));
  assert.deepEqual(workflow.on.push.tags, ['v*', 'desktop-v*']);
  const { release, pack } = workflow.jobs;
  assert.equal(pack.if, undefined, 'both tag families pack');
  assert.equal(release.needs, 'pack');
  const condition = /^\$\{\{ github\.ref_type == 'tag' && startsWith\(github\.ref_name, '([^']+)'\) \}\}$/.exec(release.if);
  assert.ok(condition, `unexpected release condition: ${release.if}`);
  const publishes = (tag) => tag.startsWith(condition[1]);
  assert.equal(publishes('v0.1.0'), true);
  assert.equal(publishes('desktop-v0.1.0'), false);
  assert.equal(publishes('desktop-v0.1.0-mac-arm64'), false);
  assert.ok(release.steps.some((step) => step.uses?.startsWith('softprops/action-gh-release')));
  assert.ok(!pack.steps.some((step) => step.uses?.startsWith('softprops/action-gh-release')));
});

test('parseDesktopTarget accepts amd64 alias and electron-builder flags', () => {
  const linuxAmd = parseDesktopTarget({ platform: 'linux', arch: 'amd64' });
  assert.deepEqual(linuxAmd, { id: 'linux-x64', platform: 'linux', arch: 'x64' });
  assert.deepEqual(electronBuilderArgs(linuxAmd), ['--linux', '--x64', '--publish', 'never']);
  assert.throws(() => parseDesktopTarget({ platform: 'windows', arch: 'aarch64' }), /unknown desktop target win-arm64/);
  assert.throws(() => parseDesktopTarget({ platform: 'solaris', arch: 'x64' }), /unknown desktop platform/);
  assert.throws(() => parseDesktopTarget({ platform: 'mac', arch: 'x64' }), /mac-x64/);
});

test('electron-builder bin resolution includes workspace-hoisted path', () => {
  const desktopDir = join(repoRoot, 'apps', 'desktop');
  const linuxBins = electronBuilderBinCandidates(desktopDir, repoRoot, 'linux');
  assert.equal(linuxBins[0], join(desktopDir, 'node_modules', '.bin', 'electron-builder'));
  assert.equal(linuxBins[1], join(repoRoot, 'node_modules', '.bin', 'electron-builder'));
  const winBins = electronBuilderBinCandidates(desktopDir, repoRoot, 'win32');
  assert.ok(winBins.every((path) => path.endsWith('electron-builder.cmd')));
  assert.ok(existsSync(resolveElectronBuilderBin(desktopDir, repoRoot)));
});

test('electron-builder config leaves arch to CLI flags', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'apps', 'desktop', 'package.json'), 'utf8'));
  assert.deepEqual(pkg.build.mac.target, ['dmg']);
  assert.deepEqual(pkg.build.win.target, ['nsis']);
  assert.deepEqual(pkg.build.linux.target, ['AppImage']);
});

test('normalizeDesktopArtifactName maps linux AppImage x86_64 to x64', () => {
  assert.equal(
    normalizeDesktopArtifactName('RawAgent-0.1.0-linux-x86_64.AppImage', { id: 'linux-x64', platform: 'linux', arch: 'x64' }),
    'RawAgent-0.1.0-linux-x64.AppImage'
  );
  assert.equal(
    normalizeDesktopArtifactName('RawAgent-0.1.0-linux-arm64.AppImage', { id: 'linux-arm64', platform: 'linux', arch: 'arm64' }),
    'RawAgent-0.1.0-linux-arm64.AppImage'
  );
});
