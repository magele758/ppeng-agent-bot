import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSessionImagePath } from '../src/session-image.ts';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

test('resolveSessionImagePath serves only that session image file', (t) => {
  const stateDir = createTempDir(t, 'session-image-');
  writeFileSync(join(stateDir, 'shot.jpg'), 'jpeg-bytes');
  const asset = {
    sessionId: 'sess-a',
    localRelPath: 'shot.jpg',
    mimeType: 'image/jpeg'
  };
  const ok = resolveSessionImagePath(stateDir, asset, 'sess-a');
  assert.equal(ok?.mimeType, 'image/jpeg');
  assert.equal(ok?.absPath, join(stateDir, 'shot.jpg'));
  assert.equal(resolveSessionImagePath(stateDir, asset, 'sess-b'), undefined);
  assert.equal(
    resolveSessionImagePath(stateDir, { ...asset, localRelPath: '../shot.jpg' }, 'sess-a'),
    undefined
  );
  assert.equal(
    resolveSessionImagePath(stateDir, { ...asset, localRelPath: 'missing.jpg' }, 'sess-a'),
    undefined
  );
  assert.equal(
    resolveSessionImagePath(stateDir, { ...asset, mimeType: 'text/html' }, 'sess-a'),
    undefined
  );
});

test('resolveSessionImagePath rejects a symlink that leaves the image directory', (t) => {
  const parent = createTempDir(t, 'session-image-link-');
  const stateDir = join(parent, 'images');
  mkdirSync(stateDir);
  const outside = join(parent, 'outside.jpg');
  writeFileSync(outside, 'secret-bytes');
  symlinkSync(outside, join(stateDir, 'shot.jpg'));
  assert.equal(
    resolveSessionImagePath(
      stateDir,
      { sessionId: 'sess-a', localRelPath: 'shot.jpg', mimeType: 'image/jpeg' },
      'sess-a'
    ),
    undefined
  );
});
