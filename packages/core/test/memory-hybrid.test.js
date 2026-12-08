import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { hybridRankIds, reciprocalRankFusion } from '../dist/memory/memory-hybrid.js';
import { hybridOrderMemories, recallProgressive } from '../dist/memory/memory-recall.js';

function tmpStore(t) {
  const dir = createTempDir(t, 'mem-hybrid-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => store.db.close());
  return store;
}

test('no embedding → hybrid equals lexical / FTS order', (t) => {
  assert.deepEqual(hybridRankIds({ lexicalIds: ['a', 'b', 'c'] }), ['a', 'b', 'c']);
  assert.deepEqual(hybridRankIds({ lexicalIds: ['a', 'b'], semanticIds: [] }), ['a', 'b']);

  const store = tmpStore(t);
  const am = store.agentMemory();
  am.set({
    scope: 'session.scratch',
    namespace: 'default',
    key: 'deploy-preview',
    value: 'preview deploy checklist',
    sessionId: 's1',
    importance: 0.9
  });
  am.set({
    scope: 'session.scratch',
    namespace: 'default',
    key: 'unrelated',
    value: 'lunch menu',
    sessionId: 's1',
    importance: 0.2
  });
  const sources = recallProgressive({
    store: am,
    query: 'deploy preview',
    sessionId: 's1'
  });
  assert.match(sources.working, /deploy-preview/);
  const idxDeploy = sources.working.indexOf('deploy-preview');
  const idxLunch = sources.working.indexOf('lunch menu');
  assert.ok(idxDeploy >= 0);
  assert.ok(idxLunch < 0 || idxDeploy < idxLunch);
});

test('RRF fusion order: semantic-only hit rises above lexical-only', () => {
  const fused = hybridRankIds({
    lexicalIds: ['a', 'b', 'c'],
    semanticIds: ['c']
  });
  assert.equal(fused[0], 'c');
  assert.deepEqual(fused.slice(1), ['a', 'b']);

  const rrf = reciprocalRankFusion([
    ['lex-first', 'shared'],
    ['sem-first', 'shared']
  ]);
  assert.equal(rrf[0].id, 'shared');
});

test('recallProgressive uses RRF when query embedding + stored vectors exist', (t) => {
  const store = tmpStore(t);
  const am = store.agentMemory();
  const lex = am.set({
    scope: 'session.long',
    namespace: 'default',
    key: 'alpha',
    value: 'deploy pipeline',
    sessionId: 's1',
    importance: 0.9
  });
  const sem = am.set({
    scope: 'session.long',
    namespace: 'default',
    key: 'omega',
    value: 'shipping notes',
    sessionId: 's1',
    importance: 0.1
  });
  const queryEmbedding = [1, 0];
  am.putEmbedding(sem.id, [1, 0]);

  const ranked = hybridOrderMemories(
    [lex, sem],
    'deploy',
    {
      queryEmbedding,
      embeddings: am.listEmbeddings([lex.id, sem.id])
    }
  );
  assert.equal(ranked[0].id, sem.id);

  const sources = recallProgressive({
    store: am,
    query: 'deploy',
    sessionId: 's1',
    queryEmbedding,
    embeddings: (id) => am.getEmbedding(id)
  });
  const first = sources.working.split('\n').find((line) => line.startsWith('- '));
  assert.ok(first && first.includes('omega'), `expected omega first, got ${first}`);
});

test('recallProgressive hides unpinned ptc.* and may show pinned ones', (t) => {
  const store = tmpStore(t);
  store.upsertSessionMemory({
    sessionId: 's1',
    scope: 'scratch',
    key: 'ptc.notes',
    value: 'secret notebook',
    source: 'ptc',
    metadata: { source: 'ptc', visibility: 'session', pin: false }
  });
  store.upsertSessionMemory({
    sessionId: 's1',
    scope: 'scratch',
    key: 'open-note',
    value: 'secret notebook visible',
    metadata: {}
  });
  const hidden = recallProgressive({
    store: store.agentMemory(),
    query: 'secret notebook',
    sessionId: 's1'
  });
  assert.ok(!hidden.working.includes('ptc.notes'));
  assert.match(hidden.working, /open-note/);

  store.upsertSessionMemory({
    sessionId: 's1',
    scope: 'scratch',
    key: 'ptc.notes',
    value: 'secret notebook',
    source: 'ptc',
    metadata: { source: 'ptc', visibility: 'session', pin: true }
  });
  const shown = recallProgressive({
    store: store.agentMemory(),
    query: 'secret notebook',
    sessionId: 's1'
  });
  assert.match(shown.working, /ptc.notes/);
  assert.match(shown.working, /secret notebook/);
});
