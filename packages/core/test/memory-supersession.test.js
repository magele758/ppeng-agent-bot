import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import * as semanticMerge from '../dist/memory/memory-semantic-merge.js';
import { saveSemanticFact } from '../dist/memory/memory-writer.js';

const packageManager = '用户偏好：使用 pnpm 管理依赖';
const yarn = '用户偏好：使用 yarn 管理依赖';
const replyLanguage = '回复用中文';
const english = '回复用英文';
const role = '后端工程师';
const frontend = '前端工程师';

function memoryStore(t) {
  const dir = createTempDir(t, 'memory-supersession-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => store.db.close());
  return store.agentMemory();
}

function save(store, content, extra = {}) {
  return saveSemanticFact(store, { userId: 'user-1', category: 'preference', content, ...extra });
}

test('conflicting values supersede through the semantic writer', (t) => {
  const store = memoryStore(t);
  const pairs = [[packageManager, yarn], [replyLanguage, english], [role, frontend]];
  for (const [index, [existing, incoming]] of pairs.entries()) {
    assert.equal(semanticMerge.mergeSemanticFactContent(existing, incoming), incoming);
    const scope = { userId: `user-${index}`, source: 'dialogue_extract' };
    const created = save(store, existing, scope);
    assert.ok(created);
    assert.deepEqual(save(store, incoming, scope), { id: created.id, merged: true });
    const rows = store.search({ scope: 'user.memory', userId: scope.userId });
    assert.deepEqual(rows.map(({ value, confidence }) => ({ value, confidence })), [
      { value: incoming, confidence: 'medium' }
    ]);
  }
});

test('reports the replaced clause and preserves unrelated clauses', () => {
  const secondPreference = `用户偏好：${replyLanguage}`;
  for (const incoming of [`更正：${yarn}`, yarn]) {
    const decision = semanticMerge.classifySemanticMerge(`${packageManager}；${secondPreference}；${role}`, incoming);
    assert.equal(decision.action, 'supersedes');
    assert.equal(decision.replacedClause, packageManager);
    assert.equal(decision.mergedContent, `${incoming}；${secondPreference}；${role}`);
  }
  const correction = '修正：前端工程师';
  assert.equal(semanticMerge.mergeSemanticFactContent(`${replyLanguage}；${role}`, correction), `${replyLanguage}；${correction}`);
});

test('recognizes field labels and explicit shifts while keeping unrelated preferences', () => {
  assert.equal(semanticMerge.mergeSemanticFactContent('语言：中文', '语言: 英文'), '语言: 英文');
  assert.equal(semanticMerge.mergeSemanticFactContent('技术栈：Bun', '技术栈：Python'), '技术栈：Python');
  assert.equal(semanticMerge.mergeSemanticFactContent(packageManager, 'prefer yarn over pnpm'), 'prefer yarn over pnpm');
  assert.equal(semanticMerge.mergeSemanticFactContent(packageManager, '不再用 pnpm，改用 yarn'), '不再用 pnpm，改用 yarn');
  assert.equal(semanticMerge.mergeSemanticFactContent(packageManager, 'I switched to yarn'), 'I switched to yarn');
  assert.equal(semanticMerge.mergeSemanticFactContent(packageManager, `用户偏好：${replyLanguage}`), `${packageManager}；用户偏好：${replyLanguage}`);
  const correction = '更正：用户偏好从现在起使用英文';
  assert.equal(semanticMerge.mergeSemanticFactContent(`${replyLanguage}；${role}`, correction), `${correction}；${role}`);
  assert.equal(semanticMerge.mergeSemanticFactContent('https://example.com/a', 'https://example.com/b'), 'https://example.com/a；https://example.com/b');
});

test('cleans an older row that already contains the superseded value', () => {
  const decision = semanticMerge.classifySemanticMerge(`${packageManager}；${yarn}；${role}`, yarn);
  assert.equal(decision.action, 'supersedes');
  assert.equal(decision.replacedClause, packageManager);
  assert.equal(decision.mergedContent, `${yarn}；${role}`);
});

test('a correction prefers the specific slot and preserves a row with an unclear target', () => {
  const incoming = `更正：${yarn}`;
  const hit = semanticMerge.findSimilarSemanticFact({
    content: incoming,
    category: 'preference',
    candidates: [
      { id: 'theme', content: '用户偏好：使用深色主题' },
      { id: 'package-manager', content: packageManager }
    ]
  });
  assert.equal(hit?.id, 'package-manager');

  const existing = `${replyLanguage}；${role}`;
  const unclear = semanticMerge.classifySemanticMerge(existing, '更正：主要在杭州工作');
  assert.equal(unclear.action, 'conflict');
  assert.equal(unclear.mergedContent, existing);
});

test('confirmation pins the same row and weaker sources cannot overwrite it', (t) => {
  const store = memoryStore(t);
  const created = save(store, packageManager);
  assert.ok(created);
  assert.equal(store.getEntryById(created.id).confidence, 'medium');

  assert.deepEqual(save(store, packageManager, { source: 'dream', sessionId: 'later-session' }), { id: created.id, merged: true });
  const pinned = store.getEntryById(created.id);
  assert.equal(pinned.confidence, 'high');
  assert.equal(pinned.source, 'dialogue_extract');
  for (const source of ['dream', 'dialogue_extract', 'curator']) {
    assert.equal(save(store, yarn, { source }), null);
    assert.deepEqual(store.getEntryById(created.id), pinned);
  }
  assert.equal(store.search({ scope: 'user.memory', userId: 'user-1' }).length, 1);
});

test('explicit correction and shift can update a pinned multi-clause row', (t) => {
  const store = memoryStore(t);
  const created = save(store, `${packageManager}；${role}`, { source: 'user_explicit' });
  assert.ok(created);
  assert.equal(store.getEntryById(created.id).confidence, 'high');

  assert.deepEqual(save(store, `更正：${frontend}`), { id: created.id, merged: true });
  assert.equal(store.getEntryById(created.id).value, `${packageManager}；更正：${frontend}`);
  const shift = '现在用 yarn 管理依赖';
  assert.deepEqual(save(store, shift), { id: created.id, merged: true });
  const updated = store.getEntryById(created.id);
  assert.equal(updated.value, `${shift}；更正：${frontend}`);
  assert.equal(updated.confidence, 'high');
  assert.equal(updated.source, 'user_explicit');
});

test('a shift in one clause does not authorize a second implicit overwrite', (t) => {
  const store = memoryStore(t);
  const created = save(store, `${packageManager}；${role}`, { source: 'user_explicit' });
  assert.ok(created);
  const pinned = store.getEntryById(created.id);
  assert.equal(save(store, `现在用 yarn 管理依赖；${frontend}`, { source: 'dialogue_extract' }), null);
  assert.deepEqual(store.getEntryById(created.id), pinned);
  assert.deepEqual(save(store, frontend, { source: 'explicit_correction' }), { id: created.id, merged: true });
  assert.equal(store.getEntryById(created.id).value, `${packageManager}；${frontend}`);
});

test('a refined fact and a new explicit correction pin their rows', (t) => {
  const store = memoryStore(t);
  const named = save(store, '用户姓名是张三');
  assert.ok(named);
  const expanded = '用户姓名是张三，就职于 Acme';
  assert.deepEqual(save(store, expanded), { id: named.id, merged: true });
  assert.equal(store.getEntryById(named.id).confidence, 'high');
  assert.equal(store.getEntryById(named.id).value, expanded);

  const correction = save(store, `Correction: ${english}`);
  assert.ok(correction);
  assert.equal(store.getEntryById(correction.id).confidence, 'high');
  assert.equal(save(store, replyLanguage, { source: 'dream' }), null);
});
