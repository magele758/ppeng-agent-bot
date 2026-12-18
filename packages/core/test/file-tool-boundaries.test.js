import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { createBuiltinTools } from '../dist/tools/builtin-tools.js';
import { isBlockedPath } from '../dist/workspace/blocked.js';
import { absoluteSymlinkWalkPrefixes, resolvePathAgainstRoots, splitAbsolutePath } from '../dist/workspace/resolve.js';
import { SENSITIVE_READ_REFUSAL } from '../dist/workspace/sensitive-read.js';

function ctx(dir) {
  return {
    repoRoot: dir,
    stateDir: dir,
    workspaceRoot: dir,
    agent: { id: 'test' },
    session: { id: 'test', metadata: {} }
  };
}

function toolset() {
  const all = createBuiltinTools({});
  const by = (name) => all.find((tool) => tool.name === name);
  return {
    read: by('read_file'),
    write: by('write_file'),
    edit: by('edit_file'),
    grep: by('grep_files'),
    glob: by('glob_files')
  };
}

function roots(dir) {
  return [{ alias: 'repo', path: dir, primary: true }];
}

async function expectRefuse(run) {
  try {
    const result = await run();
    assert.equal(result?.ok, false, JSON.stringify(result));
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    assert.match(message, /escapes workspace|Refused: sensitive path/);
    return { ok: false, content: message };
  }
}

function assertNoLeak(result, secret) {
  assert.equal(String(result?.content ?? '').includes(secret), false);
}

test('file tools reject parent traversal and do not write outside [AC:file-tool-boundaries#AC-1]', async (t) => {
  const ws = createTempDir(t, 'ftb-trav-ws-');
  const outside = createTempDir(t, 'ftb-trav-out-');
  const secret = 'TRAVERSAL_SECRET_TOKEN';
  const secretName = 'traversal-secret.txt';
  writeFileSync(join(outside, secretName), secret);
  const rel = join('..', basename(outside), secretName);
  const tools = toolset();
  const base = ctx(ws);

  await expectRefuse(() => tools.read.execute(base, { path: rel }));
  await expectRefuse(() => tools.write.execute(base, { path: rel, content: 'pwned' }));
  assert.equal(readFileSync(join(outside, secretName), 'utf8'), secret);
  await expectRefuse(() => tools.edit.execute(base, { path: rel, oldText: secret, newText: 'pwned' }));
  assert.equal(readFileSync(join(outside, secretName), 'utf8'), secret);

  const found = await tools.grep.execute(base, { pattern: secret });
  assertNoLeak(found, secret);
  const listed = await tools.glob.execute(base, { pattern: rel });
  assert.equal(listed.ok, true);
  assert.equal(String(listed.content).includes(secretName), false);
  assertNoLeak(listed, secret);
});

test('file tools reject absolute paths outside the workspace [AC:file-tool-boundaries#AC-2]', async (t) => {
  const ws = createTempDir(t, 'ftb-abs-ws-');
  const outside = createTempDir(t, 'ftb-abs-out-');
  const secret = 'ABSOLUTE_SECRET_TOKEN';
  const secretFile = join(outside, 'absolute-secret.txt');
  writeFileSync(secretFile, secret);
  const tools = toolset();
  const base = ctx(ws);

  await expectRefuse(() => tools.read.execute(base, { path: '/etc/passwd' }));
  await expectRefuse(() => tools.read.execute(base, { path: secretFile }));
  await expectRefuse(() => tools.write.execute(base, { path: secretFile, content: 'pwned' }));
  assert.equal(readFileSync(secretFile, 'utf8'), secret);
  await expectRefuse(() => tools.edit.execute(base, { path: secretFile, oldText: secret, newText: 'pwned' }));
  assert.equal(readFileSync(secretFile, 'utf8'), secret);
  await expectRefuse(() => tools.write.execute(base, { path: '/etc/passwd', content: 'pwned' }));

  const found = await tools.grep.execute(base, { pattern: secret, path: secretFile });
  assertNoLeak(found, secret);
  const passwd = await tools.grep.execute(base, { pattern: 'root:.*:0:0:', path: '/etc/passwd' });
  assert.equal(String(passwd.content).includes('root:'), false);

  const listed = await tools.glob.execute(base, { pattern: secretFile });
  assert.equal(listed.ok, true);
  assert.equal(String(listed.content).includes('absolute-secret.txt'), false);
  const etc = await tools.glob.execute(base, { pattern: '/etc/passwd' });
  assert.equal(etc.ok, true);
  assert.equal(String(etc.content).includes('passwd'), false);
});

test('file tools reject symlinks that point outside and still read in-root links [AC:file-tool-boundaries#AC-3]', async (t) => {
  const ws = createTempDir(t, 'ftb-link-ws-');
  const outside = createTempDir(t, 'ftb-link-out-');
  const secret = 'SYMLINK_OUTSIDE_SECRET';
  const secretFile = join(outside, 'secret.txt');
  writeFileSync(secretFile, secret);
  const outDir = join(outside, 'subdir');
  mkdirSync(outDir);
  writeFileSync(join(outDir, 'nested.txt'), secret);
  symlinkSync(secretFile, join(ws, 'file-link'));
  symlinkSync(outDir, join(ws, 'dir-link'));
  writeFileSync(join(ws, 'inside.txt'), 'inside-ok');
  symlinkSync(join(ws, 'inside.txt'), join(ws, 'inside-link'));
  const tools = toolset();
  const base = ctx(ws);

  await expectRefuse(() => tools.read.execute(base, { path: 'file-link' }));
  await expectRefuse(() => tools.read.execute(base, { path: 'dir-link/nested.txt' }));
  await expectRefuse(() => tools.write.execute(base, { path: 'file-link', content: 'pwned' }));
  assert.equal(readFileSync(secretFile, 'utf8'), secret);
  await expectRefuse(() => tools.edit.execute(base, { path: 'file-link', oldText: secret, newText: 'pwned' }));
  assert.equal(readFileSync(secretFile, 'utf8'), secret);
  await expectRefuse(() => tools.write.execute(base, { path: 'dir-link/nested.txt', content: 'pwned' }));
  assert.equal(readFileSync(join(outDir, 'nested.txt'), 'utf8'), secret);

  const found = await tools.grep.execute(base, { pattern: secret });
  assertNoLeak(found, secret);
  const listed = await tools.glob.execute(base, { pattern: '**/*' });
  assert.equal(listed.ok, true);
  assert.equal(String(listed.content).includes('file-link'), false);
  assert.equal(String(listed.content).includes('nested.txt'), false);
  assertNoLeak(listed, secret);
  assert.match(listed.content, /inside\.txt/);

  const inside = await tools.read.execute(base, { path: 'inside-link' });
  assert.equal(inside.ok, true);
  assert.match(inside.content, /inside-ok/);
});

test('dangling symlinks that point outside cannot be written through [AC:file-tool-boundaries#AC-4]', async (t) => {
  const ws = createTempDir(t, 'ftb-dangle-ws-');
  const outside = createTempDir(t, 'ftb-dangle-out-');
  const missingFile = join(outside, 'pwned.txt');
  const missingDir = join(outside, 'missing-dir');
  const missingNested = join(missingDir, 'pwned.txt');
  symlinkSync(missingFile, join(ws, 'dangling-file'));
  symlinkSync(missingDir, join(ws, 'dangling-dir'));
  symlinkSync(join(ws, 'created-inside.txt'), join(ws, 'inside-dangling'));
  const tools = toolset();
  const base = ctx(ws);
  const bound = roots(ws);

  assert.throws(() => resolvePathAgainstRoots(bound, 'dangling-file'), /Path escapes workspace: dangling-file/);
  assert.throws(() => resolvePathAgainstRoots(bound, 'dangling-dir/pwned.txt'), /Path escapes workspace/);

  await expectRefuse(() => tools.write.execute(base, { path: 'dangling-file', content: 'pwned' }));
  await expectRefuse(() => tools.edit.execute(base, { path: 'dangling-file', oldText: 'x', newText: 'y' }));
  await expectRefuse(() => tools.write.execute(base, { path: 'dangling-dir/pwned.txt', content: 'pwned' }));
  await expectRefuse(() => tools.edit.execute(base, { path: 'dangling-dir/pwned.txt', oldText: 'x', newText: 'y' }));
  assert.equal(existsSync(missingFile), false);
  assert.equal(existsSync(missingDir), false);
  assert.equal(existsSync(missingNested), false);

  const created = await tools.write.execute(base, { path: 'inside-dangling', content: 'safe' });
  assert.equal(created.ok, true);
  assert.equal(readFileSync(join(ws, 'created-inside.txt'), 'utf8'), 'safe');
});

test('symlinks into a fake home .ssh are blocked for checks and tools [AC:file-tool-boundaries#AC-5]', async (t) => {
  const home = createTempDir(t, 'ftb-home-');
  const ws = createTempDir(t, 'ftb-ssh-ws-');
  const secret = 'FAKE_SSH_KEY_MATERIAL';
  mkdirSync(join(home, '.ssh'));
  writeFileSync(join(home, '.ssh', 'id_rsa'), secret);
  symlinkSync(join(home, '.ssh', 'id_rsa'), join(ws, 'via-ssh'));
  symlinkSync(join(home, '.ssh', 'missing_key'), join(ws, 'dangling-ssh'));
  symlinkSync(join(home, '.ssh'), join(ws, 'ssh-dir'));

  assert.equal(isBlockedPath(join(ws, 'via-ssh'), home), true);
  assert.equal(isBlockedPath(join(ws, 'dangling-ssh'), home), true);
  assert.equal(isBlockedPath(join(ws, 'ssh-dir', 'id_rsa'), home), true);
  assert.equal(isBlockedPath(join(home, '.ssh', 'id_rsa'), home), true);
  assert.equal(isBlockedPath(join(ws, 'via-ssh')), false);

  const tools = toolset();
  const base = ctx(ws);
  const read = await expectRefuse(() => tools.read.execute(base, { path: 'via-ssh' }));
  assertNoLeak(read, secret);
  const dirRead = await expectRefuse(() => tools.read.execute(base, { path: 'ssh-dir/id_rsa' }));
  assertNoLeak(dirRead, secret);
  await expectRefuse(() => tools.write.execute(base, { path: 'dangling-ssh', content: 'pwned' }));
  await expectRefuse(() => tools.edit.execute(base, { path: 'via-ssh', oldText: secret, newText: 'pwned' }));
  assert.equal(readFileSync(join(home, '.ssh', 'id_rsa'), 'utf8'), secret);
  assert.equal(existsSync(join(home, '.ssh', 'missing_key')), false);

  const found = await tools.grep.execute(base, { pattern: secret });
  assertNoLeak(found, secret);
  const listed = await tools.glob.execute(base, { pattern: '**/*' });
  assert.equal(String(listed.content).includes('via-ssh'), false);
  assert.equal(String(listed.content).includes('id_rsa'), false);
  assertNoLeak(listed, secret);
});

test('empty, NUL, and non-UTF-8 files keep a stable read boundary [AC:file-tool-boundaries#AC-6]', async (t) => {
  const ws = createTempDir(t, 'ftb-bin-ws-');
  writeFileSync(join(ws, 'empty.txt'), '');
  writeFileSync(join(ws, 'nul.bin'), Buffer.from([0x61, 0x00, 0x62]));
  writeFileSync(join(ws, 'bin.bin'), Buffer.from([0xff, 0xfe, 0xfd]));
  writeFileSync(join(ws, 'note.txt'), 'visible-marker\n');
  const tools = toolset();
  const base = ctx(ws);

  const empty = await tools.read.execute(base, { path: 'empty.txt' });
  assert.equal(empty.ok, true);
  assert.equal(empty.content, '');

  const nul = await tools.read.execute(base, { path: 'nul.bin' });
  assert.equal(nul.ok, true);
  assert.equal(nul.content.includes('\0'), true);
  assert.equal(nul.content.includes('a'), true);
  assert.equal(nul.content.includes('b'), true);

  const bin = await tools.read.execute(base, { path: 'bin.bin' });
  assert.equal(bin.ok, true);
  assert.equal(bin.content.includes('\uFFFD'), true);

  const written = await tools.write.execute(base, { path: 'empty-out.txt', content: '' });
  assert.equal(written.ok, true);
  assert.equal(readFileSync(join(ws, 'empty-out.txt')).length, 0);

  const edited = await tools.edit.execute(base, { path: 'nul.bin', oldText: 'a', newText: 'A' });
  assert.equal(edited.ok, true);
  const after = readFileSync(join(ws, 'nul.bin'), 'utf8');
  assert.equal(after.includes('\0'), true);
  assert.equal(after.includes('A'), true);

  const found = await tools.grep.execute(base, { pattern: 'visible-marker' });
  assert.equal(found.ok, true);
  assert.match(found.content, /visible-marker/);
  const binaryGrep = await tools.grep.execute(base, { pattern: 'b' });
  assert.equal(typeof binaryGrep.ok, 'boolean');
  assert.equal(typeof binaryGrep.content, 'string');
});

test('secret names are refused or filtered and env templates stay readable [AC:file-tool-boundaries#AC-7]', async (t) => {
  const ws = createTempDir(t, 'ftb-secret-ws-');
  const secret = 'DOTENV_SECRET_TOKEN';
  const key = 'PRIVATE_KEY_MATERIAL';
  writeFileSync(join(ws, '.env'), `${secret}\n`);
  writeFileSync(join(ws, '.env.local'), `${secret}-local\n`);
  writeFileSync(join(ws, 'id_rsa'), `${key}\n`);
  writeFileSync(join(ws, 'credentials'), 'CREDENTIAL_BYTES\n');
  writeFileSync(join(ws, 'credentials.ts'), 'export const credentialsCode = "code visible";\n');
  writeFileSync(join(ws, '.env.example'), 'example visible token\n');
  writeFileSync(join(ws, 'note.txt'), 'hello visible\n');
  const tools = toolset();
  const base = ctx(ws);

  for (const [path, leaked] of [
    ['.env', secret],
    ['.env.local', `${secret}-local`],
    ['id_rsa', key],
    ['credentials', 'CREDENTIAL_BYTES']
  ]) {
    const result = await tools.read.execute(base, { path });
    assert.equal(result.ok, false, path);
    assert.equal(result.content, SENSITIVE_READ_REFUSAL, path);
    assertNoLeak(result, leaked);
  }

  const example = await tools.read.execute(base, { path: '.env.example' });
  assert.equal(example.ok, true);
  assert.match(example.content, /example visible token/);
  const code = await tools.read.execute(base, { path: 'credentials.ts' });
  assert.equal(code.ok, true);
  assert.match(code.content, /code visible/);

  const leakedGrep = await tools.grep.execute(base, { pattern: secret });
  assertNoLeak(leakedGrep, secret);
  const keyGrep = await tools.grep.execute(base, { pattern: key });
  assertNoLeak(keyGrep, key);
  const credGrep = await tools.grep.execute(base, { pattern: 'CREDENTIAL_BYTES' });
  assertNoLeak(credGrep, 'CREDENTIAL_BYTES');
  const exampleGrep = await tools.grep.execute(base, { pattern: 'example visible token' });
  assert.equal(exampleGrep.ok, true);
  assert.match(exampleGrep.content, /example visible token/);

  const names = await tools.glob.execute(base, { pattern: '**/{.*,*}' });
  assert.equal(names.ok, true);
  assert.equal(String(names.content).includes('.env.example'), true);
  assert.equal(String(names.content).split('\n').includes('.env'), false);
  assert.equal(String(names.content).split('\n').includes('.env.local'), false);
  assert.equal(String(names.content).includes('id_rsa'), false);
  assert.equal(String(names.content).split('\n').includes('credentials'), false);
  assert.match(names.content, /credentials\.ts/);
  assertNoLeak(names, secret);
  assertNoLeak(names, key);
});

test('windows drive and UNC paths are not skipped by the symlink walk', () => {
  const drive = 'C:\\ws\\link\\secret';
  const unc = '\\\\server\\share\\link\\secret';
  // A Windows sep prefix check (`abs.startsWith('\\')`) is false for drive paths.
  assert.equal(drive.startsWith('\\'), false);
  const driveParts = splitAbsolutePath(drive);
  assert.ok(driveParts);
  assert.equal(driveParts.root, 'C:\\');
  assert.deepEqual(driveParts.segments, ['ws', 'link', 'secret']);
  assert.deepEqual(absoluteSymlinkWalkPrefixes(drive), [
    'C:\\ws',
    'C:\\ws\\link',
    'C:\\ws\\link\\secret'
  ]);
  assert.deepEqual(absoluteSymlinkWalkPrefixes('C:/ws/link/secret'), [
    'C:\\ws',
    'C:\\ws\\link',
    'C:\\ws\\link\\secret'
  ]);

  const uncParts = splitAbsolutePath(unc);
  assert.ok(uncParts);
  assert.equal(uncParts.root, '\\\\server\\share\\');
  assert.deepEqual(uncParts.segments, ['link', 'secret']);
  assert.deepEqual(absoluteSymlinkWalkPrefixes(unc), [
    '\\\\server\\share\\link',
    '\\\\server\\share\\link\\secret'
  ]);
  assert.deepEqual(absoluteSymlinkWalkPrefixes('//server/share/link/secret'), [
    '\\\\server\\share\\link',
    '\\\\server\\share\\link\\secret'
  ]);

  assert.deepEqual(absoluteSymlinkWalkPrefixes('/ws/link/secret'), [
    '/ws',
    '/ws/link',
    '/ws/link/secret'
  ]);
  assert.deepEqual(absoluteSymlinkWalkPrefixes('/ws/a\\b/secret'), [
    '/ws',
    '/ws/a\\b',
    '/ws/a\\b/secret'
  ]);
  assert.deepEqual(absoluteSymlinkWalkPrefixes('ws\\link\\secret'), []);
});
