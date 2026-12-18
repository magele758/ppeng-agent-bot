import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { saveSemanticFact } from '../dist/memory/memory-writer.js';
import { recallProgressive, recallProgressiveAsync } from '../dist/memory/memory-recall.js';
import { defaultMemorySettings } from '../dist/memory/memory-settings.js';
import { memoryJournalDirectory } from '../dist/memory/memory-dreamer.js';
import {
  compactDeletionPrompt,
  invalidateMemoryProjection,
  redactPartsForDeletedFacts,
  sessionIdsForDeletedMemory
} from '../dist/memory/memory-projection.js';
import { workingLogPath } from '../dist/session/working-log.js';
import { compileTurnAppendix, workingLogAppendixOptions } from '../dist/session/context-compiler.js';

const SENTENCE = '用户喜欢简洁回答。';
const FACT_KEY = '用户喜欢简洁回答';
const KEEPER = 'keep-visible-anchor';

function openStore(t, prefix) {
  const dir = createTempDir(t, prefix);
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => store.db.close());
  store.upsertAgent({ id: 'general', name: 'General', role: 'assistant', instructions: '', capabilities: [] });
  return { dir, store };
}

function textOf(parts) {
  return (parts ?? []).filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n');
}

test('deleteAndSuppress returns factKey and sourceRefs and drops projections', (t) => {
  const { dir, store } = openStore(t, 'p0-memory-projection-');
  const session = store.createSession({
    title: 'p0',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'u1' }
  });
  const message = store.appendMessage(session.id, 'user', [{ type: 'text', text: SENTENCE }]);
  store.appendReplacement(session.id, {
    startSeq: message.seq,
    endSeq: message.seq,
    role: 'system',
    key: 'compact-summary',
    parts: [{ type: 'text', text: `${SENTENCE}\nref ${message.id}\n${KEEPER}` }]
  });
  store.db.prepare('UPDATE sessions SET summary = ? WHERE id = ?').run(`${SENTENCE}\n${KEEPER}`, session.id);

  const logPath = workingLogPath(dir, session.id);
  mkdirSync(join(logPath, '..'), { recursive: true });
  writeFileSync(logPath, `trail ${SENTENCE}\n${KEEPER}\n`, 'utf8');
  const dreamPath = join(memoryJournalDirectory(dir, 'u1'), `${new Date().toISOString().slice(0, 10)}.md`);
  mkdirSync(join(dreamPath, '..'), { recursive: true });
  writeFileSync(dreamPath, `dream ${SENTENCE}\n${KEEPER}\n`, 'utf8');

  const created = store.agentMemory().set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'preference:style',
    value: SENTENCE,
    userId: 'u1',
    importance: 0.8,
    confidence: 'high',
    sourceRefs: [{ sessionId: session.id, messageId: message.id }]
  });
  const deleted = store.agentMemory().deleteAndSuppress(created.id);
  assert.ok(deleted);
  assert.equal(deleted.factKey, FACT_KEY);
  assert.equal(deleted.sourceRefs[0].messageId, message.id);
  assert.equal(deleted.memory.value, SENTENCE);

  invalidateMemoryProjection(store, sessionIdsForDeletedMemory(deleted.memory), deleted.factKey, {
    stateDir: dir,
    sourceRefs: deleted.sourceRefs,
    deletedText: deleted.memory.value
  });

  const latest = [...store.listSurfaceNodes(session.id)].reverse().find((node) => node.key === 'compact-summary');
  const summary = textOf(latest.parts);
  assert.match(summary, /\[compact-summary:stale\]/);
  assert.match(summary, new RegExp(FACT_KEY));
  assert.equal(summary.includes(SENTENCE), false);
  assert.match(summary, new RegExp(KEEPER));
  const folded = textOf(store.foldMessages(session.id).find((row) => row.key === 'compact-summary')?.parts);
  assert.match(folded, /\[compact-summary:stale\]/);
  assert.equal(folded.includes(SENTENCE), false);

  const fresh = store.getSession(session.id);
  assert.equal(typeof fresh.metadata.promptCacheBustedAt, 'string');
  assert.equal(fresh.metadata.compactSummaryStale, true);
  assert.ok(fresh.metadata.deletedFactKeys.includes(FACT_KEY));
  assert.equal((fresh.summary ?? '').includes(SENTENCE), false);
  assert.match(fresh.summary ?? '', new RegExp(KEEPER));
  assert.equal(readFileSync(logPath, 'utf8').includes(SENTENCE), false);
  assert.match(readFileSync(logPath, 'utf8'), new RegExp(KEEPER));
  assert.equal(readFileSync(dreamPath, 'utf8').includes(SENTENCE), false);
  assert.match(readFileSync(dreamPath, 'utf8'), new RegExp(KEEPER));

  const prompt = compactDeletionPrompt(fresh.metadata);
  assert.equal(prompt.force, true);
  assert.match(prompt.note, new RegExp(FACT_KEY));
  assert.equal(prompt.note.includes(SENTENCE), false);
});

test('unresolved semantic conflict renders UNDETERMINED until an explicit correction supersedes', (t) => {
  const { store } = openStore(t, 'p0-memory-conflict-');
  const am = store.agentMemory();
  const existing = '在发布所有预览版本之前需要设计测试和值班同学一起确认记录';
  const incoming = '在发布所有预览版本之前需要设计测试和值班同学一起确认清单';
  const created = saveSemanticFact(am, { userId: 'user-1', category: 'preference', content: existing, source: 'dialogue_extract' });
  assert.ok(created);
  assert.equal(saveSemanticFact(am, { userId: 'user-1', category: 'preference', content: incoming, source: 'dialogue_extract' }), null);
  assert.equal(am.getEntryById(created.id).value, existing);
  const recalled = recallProgressive({ store: am, query: '确认记录', userId: 'user-1' });
  assert.match(`${recalled.core}\n${recalled.working}`, /UNDETERMINED/);

  const pinned = saveSemanticFact(am, {
    userId: 'user-2',
    category: 'preference',
    content: '用户偏好：使用 pnpm 管理依赖',
    source: 'user_explicit'
  });
  assert.ok(pinned);
  assert.equal(saveSemanticFact(am, {
    userId: 'user-2',
    category: 'preference',
    content: '用户偏好：使用 yarn 管理依赖',
    source: 'dialogue_extract'
  }), null);
  const open = recallProgressive({ store: am, query: 'pnpm', userId: 'user-2' });
  assert.match(`${open.core}\n${open.working}`, /UNDETERMINED/);
  const corrected = saveSemanticFact(am, {
    userId: 'user-2',
    category: 'preference',
    content: '更正：用户偏好：使用 yarn 管理依赖',
    source: 'user_explicit'
  });
  assert.deepEqual(corrected, { id: pinned.id, merged: true });
  const closed = recallProgressive({ store: am, query: 'yarn', userId: 'user-2' });
  const text = `${closed.core}\n${closed.working}`;
  assert.match(text, /yarn/);
  assert.equal(text.includes('[UNDETERMINED]'), false);
});

test('a failed working-log rewrite refuses that slot for the turn', (t) => {
  const { dir, store } = openStore(t, 'p0-memory-refuse-');
  const session = store.createSession({
    title: 'refuse',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'u1' }
  });
  const logPath = workingLogPath(dir, session.id);
  mkdirSync(logPath, { recursive: true });
  const deleted = store.agentMemory().deleteAndSuppress(store.agentMemory().set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'preference:style',
    value: SENTENCE,
    userId: 'u1',
    sessionId: session.id,
    importance: 0.8,
    confidence: 'high'
  }).id);
  assert.ok(deleted);
  const result = invalidateMemoryProjection(store, [session.id], deleted.factKey, {
    stateDir: dir,
    deletedText: SENTENCE
  });
  assert.ok(result.refusedSessionIds.includes(session.id));
  const fresh = store.getSession(session.id);
  assert.deepEqual(fresh.metadata.projectionInjectRefused, ['workingLog', 'workingFile']);
  assert.equal(workingLogAppendixOptions(store, fresh).exclude, true);
  const appendix = compileTurnAppendix({ store, session: fresh, stateDir: dir, query: SENTENCE });
  assert.equal(appendix.includes(SENTENCE), false);
});

test('redactPartsForDeletedFacts scrubs text, tool_result, and tool_output parts while preserving unrelated parts', () => {
  const parts = [
    { type: 'text', text: `${SENTENCE}\n${KEEPER}` },
    { type: 'text', text: KEEPER },
    { type: 'tool_result', content: `output ${SENTENCE}\n${KEEPER}` },
    { type: 'tool_result', content: KEEPER },
    { type: 'tool_output', content: `${SENTENCE}\n${KEEPER}` },
    { type: 'tool_call', content: SENTENCE },
    { type: 'image', url: 'https://example.invalid/a.png' }
  ];
  assert.deepEqual(redactPartsForDeletedFacts(parts, undefined), parts);

  const redacted = redactPartsForDeletedFacts(parts, { deletedFactKeys: [FACT_KEY] });
  assert.equal(redacted[0].text, KEEPER);
  assert.equal(redacted[1], parts[1]);
  assert.equal(redacted[2].content, KEEPER);
  assert.equal(redacted[3], parts[3]);
  assert.equal(redacted[4].content, KEEPER);
  assert.equal(redacted[5], parts[5]);
  assert.equal(redacted[6], parts[6]);
});

test('recallProgressiveAsync covers embedding unavailable, stored embeddings error, and hybrid fallback paths', async (t) => {
  const { store } = openStore(t, 'p0-recall-async-');
  const am = store.agentMemory();
  saveSemanticFact(am, { userId: 'u-async', category: 'preference', content: '用户喜欢喝手冲咖啡', source: 'user_explicit' });
  const settings = { ...defaultMemorySettings(), embeddingRecall: true, embeddingRecallMode: 'on' };

  const d1 = [];
  const r1 = await recallProgressiveAsync({
    store: am,
    query: '手冲咖啡',
    userId: 'u-async',
    settings,
    embedQuery: async () => { throw new Error('embed down'); },
    onDiagnostic: (diag) => d1.push(diag.code)
  });
  assert.ok(d1.includes('embedding_unavailable'));
  assert.match(`${r1.core}\n${r1.working}`, /手冲咖啡/);

  const d2 = [];
  const brokenListStore = Object.assign(Object.create(Object.getPrototypeOf(am)), am, {
    listEmbeddings() { throw new Error('embeddings db locked'); }
  });
  const r2 = await recallProgressiveAsync({
    store: brokenListStore,
    query: '手冲咖啡',
    userId: 'u-async',
    settings,
    embedQuery: async () => [0.5, 0.5],
    onDiagnostic: (diag) => d2.push(diag.code)
  });
  assert.ok(d2.includes('stored_embeddings_unavailable'));
  assert.match(`${r2.core}\n${r2.working}`, /手冲咖啡/);

  const d3 = [];
  let hybridFailedOnce = false;
  const brokenHybridStore = Object.assign(Object.create(Object.getPrototypeOf(am)), am, {
    listEmbeddings() { return []; },
    search(...args) {
      if (!hybridFailedOnce) {
        hybridFailedOnce = true;
        throw new Error('hybrid score crash');
      }
      return am.search(...args);
    }
  });
  const r3 = await recallProgressiveAsync({
    store: brokenHybridStore,
    query: '手冲咖啡',
    userId: 'u-async',
    settings,
    embedQuery: async () => [0.25, 0.75],
    onDiagnostic: (diag) => d3.push(diag.code)
  });
  assert.ok(d3.includes('stored_embeddings_unavailable'));
  assert.match(`${r3.core}\n${r3.working}`, /手冲咖啡/);
});
