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
    assert.equal(decision.mergedContent, `${yarn}；${secondPreference}；${role}`);
    assert.equal(decision.mergedContent.includes('更正：'), false);
  }
  const correction = '修正：前端工程师';
  assert.equal(semanticMerge.mergeSemanticFactContent(`${replyLanguage}；${role}`, correction), `${replyLanguage}；${frontend}`);
});

test('recognizes field labels and explicit shifts while keeping unrelated preferences', () => {
  assert.equal(semanticMerge.mergeSemanticFactContent('语言：中文', '语言: 英文'), '语言: 英文');
  assert.equal(semanticMerge.mergeSemanticFactContent('技术栈：Bun', '技术栈：Python'), '技术栈：Python');
  assert.equal(semanticMerge.mergeSemanticFactContent(packageManager, 'prefer yarn over pnpm'), 'prefer yarn over pnpm');
  assert.equal(semanticMerge.mergeSemanticFactContent(packageManager, '不再用 pnpm，改用 yarn'), '不再用 pnpm，改用 yarn');
  assert.equal(semanticMerge.mergeSemanticFactContent(packageManager, 'I switched to yarn'), 'I switched to yarn');
  assert.equal(semanticMerge.mergeSemanticFactContent(packageManager, `用户偏好：${replyLanguage}`), `${packageManager}；用户偏好：${replyLanguage}`);
  const correction = '更正：用户偏好从现在起使用英文';
  const corrected = semanticMerge.classifySemanticMerge(`${replyLanguage}；${role}`, correction);
  assert.equal(corrected.action, 'supersedes');
  assert.equal(corrected.reason, 'explicit_correction');
  assert.equal(corrected.mergedContent, `用户偏好从现在起使用英文；${role}`);
  assert.equal(corrected.mergedContent.includes('更正：'), false);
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
  let row = store.getEntryById(created.id);
  assert.equal(row.confidence, 'medium');
  assert.equal(row.source, 'dialogue_extract');

  assert.deepEqual(save(store, packageManager), { id: created.id, merged: true });
  row = store.getEntryById(created.id);
  assert.equal(row.confidence, 'high');
  assert.equal(row.source, 'dialogue_extract');
  const pinned = row;
  for (const source of ['dream', 'daydream', 'dialogue_extract', 'curator']) {
    assert.equal(save(store, yarn, { source }), null);
    assert.equal(save(store, `更正：${yarn}`, { source }), null);
    assert.equal(save(store, '现在用 yarn 管理依赖', { source }), null);
    assert.deepEqual(store.getEntryById(created.id), pinned);
  }
  assert.equal(store.search({ scope: 'user.memory', userId: 'user-1' }).length, 1);
});

test('explicit correction and shift can update a pinned multi-clause row', (t) => {
  const store = memoryStore(t);
  const created = save(store, `${packageManager}；${role}`, { source: 'user_explicit' });
  assert.ok(created);
  assert.equal(store.getEntryById(created.id).confidence, 'high');

  assert.deepEqual(save(store, `更正：${frontend}`, { source: 'user_explicit' }), { id: created.id, merged: true });
  assert.equal(store.getEntryById(created.id).value, `${packageManager}；${frontend}`);
  const shift = '现在用 yarn 管理依赖';
  assert.deepEqual(save(store, shift, { source: 'user' }), { id: created.id, merged: true });
  const updated = store.getEntryById(created.id);
  assert.equal(updated.value, `${shift}；${frontend}`);
  assert.equal(updated.confidence, 'high');
  assert.equal(updated.source, 'user');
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
  assert.equal(store.getEntryById(correction.id).value, english);
  assert.equal(store.getEntryById(correction.id).confidence, 'high');
  assert.equal(save(store, replyLanguage, { source: 'dream' }), null);
});

test('dream cannot rewrite a pinned user fact or keep the old user_explicit label', (t) => {
  const store = memoryStore(t);
  const created = save(store, replyLanguage, { source: 'user_explicit' });
  assert.ok(created);
  const pinned = store.getEntryById(created.id);
  assert.equal(pinned.confidence, 'high');
  assert.equal(pinned.source, 'user_explicit');
  for (const source of ['dream', 'daydream', 'curator', 'dialogue_extract']) {
    assert.equal(save(store, '现在用英文', { source }), null);
    assert.equal(save(store, '更正：现在用英文', { source }), null);
    assert.deepEqual(store.getEntryById(created.id), pinned);
  }
  assert.deepEqual(save(store, '现在用英文', { source: 'explicit_correction' }), { id: created.id, merged: true });
  const updated = store.getEntryById(created.id);
  assert.equal(updated.value, '现在用英文');
  assert.equal(updated.source, 'explicit_correction');
  assert.equal(updated.confidence, 'high');
});

test('contradictory publish schedules replace the clause instead of concatenating', (t) => {
  const friday = '用户偏好在每周五下午发布所有预览版本';
  const monday = '用户偏好在每周一上午发布所有预览版本';
  const decision = semanticMerge.classifySemanticMerge(friday, monday);
  assert.equal(decision.action, 'supersedes');
  assert.equal(decision.mergedContent, monday);
  assert.equal(decision.mergedContent.includes('周五'), false);

  const store = memoryStore(t);
  const created = save(store, friday);
  assert.ok(created);
  assert.deepEqual(save(store, monday), { id: created.id, merged: true });
  const row = store.getEntryById(created.id);
  assert.equal(row.value, monday);
  assert.equal(row.confidence, 'medium');
  assert.equal(store.search({ scope: 'user.memory', userId: 'user-1' }).length, 1);
});

test('an umbrella preference label does not delete a different topic and the correction prefix is not stored', (t) => {
  const theme = '用户偏好：使用深色主题';
  const incoming = '更正：用户偏好：使用 pnpm 管理依赖';
  const decision = semanticMerge.classifySemanticMerge(theme, incoming);
  assert.notEqual(decision.action, 'supersedes');
  assert.match(decision.mergedContent, /深色主题/);
  assert.match(decision.mergedContent, /pnpm/);
  assert.equal(decision.mergedContent.includes('更正：'), false);

  const named = semanticMerge.classifySemanticMerge('姓名：林明', '更正：姓名：林雨');
  assert.equal(named.action, 'supersedes');
  assert.equal(named.mergedContent, '姓名：林雨');
  assert.equal(named.reason, 'explicit_correction');

  const store = memoryStore(t);
  const created = save(store, theme);
  assert.ok(created);
  const saved = save(store, incoming);
  assert.ok(saved);
  const values = store.search({ scope: 'user.memory', userId: 'user-1' }).map((row) => row.value).join('\n');
  assert.match(values, /深色主题/);
  assert.match(values, /使用 pnpm 管理依赖/);
  assert.equal(values.includes('更正：'), false);
});

test('a truncated key cannot let a weak source replace or escalate a protected fact', (t) => {
  const store = memoryStore(t);
  const head = '甲'.repeat(32);
  const oldText = `${head}${'红'.repeat(40)}`;
  const nextText = `${head}${'蓝'.repeat(40)}`;
  assert.equal(oldText.length, nextText.length);
  const created = save(store, oldText, {
    source: 'user_explicit',
    importance: 0.4,
    sourceRefs: [{ sessionId: 'origin', messageId: 'pinned' }]
  });
  assert.ok(created);
  const pinned = store.getEntryById(created.id);
  assert.equal(pinned.confidence, 'high');
  assert.equal(pinned.importance, 0.4);
  for (const source of ['dream', 'daydream', 'curator']) {
    const written = save(store, nextText, {
      source,
      importance: 0.99,
      sourceRefs: [{ sessionId: 'weak', messageId: source }]
    });
    const row = store.getEntryById(created.id);
    assert.equal(row.value, oldText);
    assert.equal(row.importance, 0.4);
    assert.equal(row.source, 'user_explicit');
    assert.equal(row.confidence, 'high');
    assert.deepEqual(row.sourceRefs, pinned.sourceRefs);
    if (written) {
      assert.notEqual(written.id, created.id);
      const extra = store.getEntryById(written.id);
      assert.equal(extra.confidence, 'medium');
      assert.notEqual(extra.key, pinned.key);
      assert.equal(extra.value, nextText);
    }
  }
  for (const source of ['dream', 'daydream', 'curator']) {
    assert.deepEqual(save(store, oldText, {
      source,
      importance: 0.99,
      sourceRefs: [{ sessionId: 'weak', messageId: `dup-${source}` }]
    }), { id: created.id, merged: true });
    const row = store.getEntryById(created.id);
    assert.equal(row.importance, 0.4);
    assert.equal(row.value, oldText);
    assert.equal(row.source, 'user_explicit');
    assert.deepEqual(row.sourceRefs, pinned.sourceRefs);
  }
  const fresh = save(store, `更正：${'丙'.repeat(24)}发布记录保持独立`, { source: 'curator' });
  assert.ok(fresh);
  assert.equal(store.getEntryById(fresh.id).confidence, 'medium');
  assert.deepEqual(save(store, `更正：${'丙'.repeat(24)}发布记录保持独立`, { source: 'curator', importance: 0.99 }), { id: fresh.id, merged: true });
  assert.equal(store.getEntryById(fresh.id).confidence, 'medium');
});

test('a reworded contradictory preview schedule supersedes instead of appending', (t) => {
  const friday = '用户偏好在每周五下午发布所有预览版本';
  const monday = '用户偏好通常选择周一上午上线这些预览构建';
  const decision = semanticMerge.classifySemanticMerge(friday, monday);
  assert.equal(decision.action, 'supersedes');
  assert.equal(decision.mergedContent, monday);
  assert.equal(decision.mergedContent.includes('周五'), false);
  assert.equal(decision.mergedContent.includes('下午'), false);

  const store = memoryStore(t);
  const created = save(store, friday);
  assert.ok(created);
  assert.deepEqual(save(store, monday, { source: 'user_explicit' }), { id: created.id, merged: true });
  const row = store.getEntryById(created.id);
  assert.equal(row.value, monday);
  assert.equal(row.value.includes('周五'), false);
  assert.equal(row.value.includes('周一'), true);
  assert.equal(store.search({ scope: 'user.memory', userId: 'user-1' }).length, 1);

  const compatibleStore = memoryStore(t);
  const releaseRow = save(compatibleStore, friday, { source: 'dialogue_extract' });
  assert.ok(releaseRow);
  const archive = '用户偏好通常选择周一上午归档这些预览构建';
  const archiveDecision = semanticMerge.classifySemanticMerge(friday, archive);
  assert.notEqual(archiveDecision.action, 'supersedes');
  const archiveRow = save(compatibleStore, archive, { source: 'user_explicit' });
  assert.ok(archiveRow);
  assert.notEqual(archiveRow.id, releaseRow.id);
  const allRows = compatibleStore.search({ scope: 'user.memory', userId: 'user-1' });
  assert.equal(allRows.length, 2);
  assert.equal(compatibleStore.getEntryById(releaseRow.id).value, friday);
  assert.equal(compatibleStore.getEntryById(archiveRow.id).value, archive);
});

test('a correction about pnpm does not delete a dark-theme sentence that shares 管理', (t) => {
  const theme = '用户偏好：使用深色主题管理界面';
  const incoming = '更正：用户偏好：使用 pnpm 管理依赖';
  const decision = semanticMerge.classifySemanticMerge(theme, incoming);
  assert.notEqual(decision.action, 'supersedes');
  assert.match(decision.mergedContent, /深色主题/);
  assert.match(decision.mergedContent, /pnpm/);
  assert.equal(decision.mergedContent.includes('更正：'), false);

  const bare = semanticMerge.classifySemanticMerge('', incoming);
  assert.equal(bare.mergedContent.includes('更正：'), false);
  assert.match(bare.mergedContent, /pnpm/);

  const store = memoryStore(t);
  const created = save(store, theme);
  assert.ok(created);
  const saved = save(store, incoming);
  assert.ok(saved);
  const values = store.search({ scope: 'user.memory', userId: 'user-1' }).map((row) => row.value).join('\n');
  assert.match(values, /深色主题管理界面/);
  assert.match(values, /使用 pnpm 管理依赖/);
  assert.equal(values.includes('更正：'), false);

  const alone = memoryStore(t);
  const inserted = save(alone, incoming);
  assert.ok(inserted);
  assert.equal(alone.getEntryById(inserted.id).value.includes('更正：'), false);
  assert.match(alone.getEntryById(inserted.id).value, /pnpm/);
});

test('high lexical overlap without a clean slot replacement keeps the existing row', (t) => {
  const existing = '在发布所有预览版本之前需要设计测试和值班同学一起确认记录';
  const incoming = '在发布所有预览版本之前需要设计测试和值班同学一起确认清单';
  const decision = semanticMerge.classifySemanticMerge(existing, incoming);
  assert.equal(decision.action, 'conflict');
  assert.equal(decision.mergedContent, existing);
  assert.equal(decision.reason, 'ambiguous_overlap');

  const store = memoryStore(t);
  const created = save(store, existing);
  assert.ok(created);
  assert.equal(save(store, incoming), null);
  const row = store.getEntryById(created.id);
  assert.equal(row.value, existing);
  assert.equal(row.confidence, 'medium');
});
