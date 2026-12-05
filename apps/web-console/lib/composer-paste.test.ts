import test from 'node:test';
import assert from 'node:assert/strict';
import { forwardPastedFiles, pastedComposerFiles } from './composer-paste.ts';

const file = (name: string) => ({ name }) as unknown as File;
const item = (kind: string, f: File | null) => ({ kind, getAsFile: () => f });

test('粘贴截图：优先取 files，保持顺序', () => {
  const a = file('a.png');
  const b = file('b.png');
  assert.deepEqual(pastedComposerFiles({ files: [a, b], items: [item('file', file('x.png'))] }), [a, b]);
});

test('没有 files 时回退到 items，只取 kind=file 且非空', () => {
  const a = file('a.png');
  const data = { files: [], items: [item('string', null), item('file', a), item('file', null)] };
  assert.deepEqual(pastedComposerFiles(data), [a]);
});

test('纯文本粘贴或空数据返回空数组', () => {
  assert.deepEqual(pastedComposerFiles({ files: [], items: [item('string', null)] }), []);
  assert.deepEqual(pastedComposerFiles(null), []);
  assert.deepEqual(pastedComposerFiles(undefined), []);
  assert.deepEqual(pastedComposerFiles({}), []);
});

test('forwardPastedFiles 只在有文件时调用上传', () => {
  const calls: File[][] = [];
  const upload = (files: File[]) => calls.push(files);
  forwardPastedFiles({ files: [], items: [item('string', null)] }, upload);
  assert.equal(calls.length, 0);
  const a = file('a.png');
  forwardPastedFiles({ files: [a] }, upload);
  assert.deepEqual(calls, [[a]]);
});
