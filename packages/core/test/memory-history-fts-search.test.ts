import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStateStore } from '../dist/storage.js';
import { createHistoryTools } from '../dist/tools/history-tools.js';
import {
  historyReference,
  readHistory,
  searchHistory,
  type HistoryStore
} from '../dist/session/history-retrieval.js';
import type { SessionRecord } from '../dist/types.js';

function createFixture() {
  const store = new SqliteStateStore(':memory:');
  store.upsertAgent({
    id: 'general',
    name: 'General',
    role: 'assistant',
    instructions: '',
    capabilities: []
  });
  const ownerMeta = { userId: 'alice', tenantId: 'acme' };
  const current = store.createSession({
    title: 'Current workspace',
    agentId: 'general',
    mode: 'chat',
    metadata: ownerMeta
  });
  const archived = store.createSession({
    title: 'Archived release',
    agentId: 'general',
    mode: 'chat',
    metadata: ownerMeta
  });
  const ops = store.createSession({
    title: 'Ops runbook',
    agentId: 'general',
    mode: 'chat',
    metadata: ownerMeta
  });
  const otherUser = store.createSession({
    title: 'Bob private',
    agentId: 'general',
    mode: 'chat',
    metadata: { userId: 'bob', tenantId: 'acme' }
  });
  const otherTenant = store.createSession({
    title: 'Other tenant',
    agentId: 'general',
    mode: 'chat',
    metadata: { userId: 'alice', tenantId: 'globex' }
  });
  const otherBot = store.createSession({
    title: 'Private bot',
    agentId: 'bot-secret',
    mode: 'chat',
    metadata: { userId: 'alice', tenantId: 'acme', botId: 'bot-secret' }
  });
  const unknownOwner = store.createSession({
    title: 'Anonymous session',
    agentId: 'general',
    mode: 'chat',
    metadata: {}
  });
  const tools = createHistoryTools({ historyStore: store });
  return {
    store,
    current,
    archived,
    ops,
    otherUser,
    otherTenant,
    otherBot,
    unknownOwner,
    searchTool: tools.find((t) => t.name === 'history_search')!,
    readTool: tools.find((t) => t.name === 'history_read')!,
    close() {
      if (store.db.isOpen) store.db.close();
    }
  };
}

test('FTS5 indexed search hits compressed original ASCII and CJK messages across sessions without scanning listSurfaceNodes [AC:memory-components-upgrade#AC-1]', async () => {
  const f = createFixture();
  try {
    const asciiOrig = f.store.appendMessage(f.archived.id, 'tool', [
      {
        type: 'tool_result',
        toolCallId: 'tc-1',
        name: 'deploy',
        ok: true,
        content: 'Canary rollout completed for telemetry-gateway on cluster eu-west-1.'
      }
    ]);
    // Compress the archived message so folded context no longer contains original details
    f.store.appendReplacement(f.archived.id, {
      startSeq: asciiOrig.seq!,
      endSeq: asciiOrig.seq!,
      role: 'system',
      parts: [{ type: 'text', text: 'Compressed summary without details' }]
    });
    assert.ok(!JSON.stringify(f.store.foldMessages(f.archived.id)).includes('telemetry-gateway'));

    const cjkOrig = f.store.appendMessage(f.ops.id, 'user', [
      { type: 'text', text: '发布前必须完成灰度验收与数据库连接池检查' }
    ]);
    // Also inject a duplicate FTS row to prove DISTINCT/GROUP BY dedup
    f.store.db
      .prepare(
        'INSERT INTO session_history_fts(message_id, session_id, text) SELECT message_id, session_id, text FROM session_history_fts WHERE message_id = ?'
      )
      .run(asciiOrig.id);

    const preparedSql: string[] = [];
    const origPrepare = f.store.db.prepare.bind(f.store.db);
    f.store.db.prepare = ((sql: string) => {
      preparedSql.push(sql);
      return origPrepare(sql);
    }) as typeof f.store.db.prepare;

    const origListSurfaceNodes = f.store.listSurfaceNodes.bind(f.store);
    f.store.listSurfaceNodes = () => {
      throw new Error('searchHistory must use indexed searchHistoryMessages instead of scanning listSurfaceNodes');
    };

    try {
      const asciiRes = JSON.parse(
        (await f.searchTool.execute({ session: f.current }, { query: 'telemetry-gateway' })).content
      );
      assert.equal(asciiRes.matches.length, 1);
      assert.equal(asciiRes.matches[0].sessionId, f.archived.id);
      assert.equal(asciiRes.matches[0].messageId, asciiOrig.id);
      assert.equal(asciiRes.matches[0].title, 'Archived release');
      assert.match(asciiRes.matches[0].excerpt, /telemetry-gateway/);

      const cjkRes = JSON.parse(
        (await f.searchTool.execute({ session: f.current }, { query: '灰度验收' })).content
      );
      assert.equal(cjkRes.matches.length, 1);
      assert.equal(cjkRes.matches[0].sessionId, f.ops.id);
      assert.equal(cjkRes.matches[0].messageId, cjkOrig.id);
      assert.match(cjkRes.matches[0].excerpt, /灰度验收/);

      assert.ok(
        preparedSql.some((sql) => sql.includes('session_history_fts') && sql.includes('MATCH ?')),
        'expected FTS5 MATCH query to execute'
      );
    } finally {
      f.store.db.prepare = origPrepare;
      f.store.listSurfaceNodes = origListSurfaceNodes;
    }

    // Replacement summary text must NOT be returned as original history
    const summaryRes = JSON.parse(
      (await f.searchTool.execute({ session: f.current }, { query: 'Compressed summary without details' })).content
    );
    assert.deepEqual(summaryRes.matches, []);
  } finally {
    f.close();
  }
});

test('multi-term non-contiguous queries match ASCII, CJK, and mixed terms while ranking exact hits highest [AC:memory-components-upgrade#AC-1]', async () => {
  const f = createFixture();
  try {
    const partialOnly = f.store.appendMessage(f.ops.id, 'user', [
      { type: 'text', text: 'We plan to deploy the build tonight.' }
    ]);
    const nonContiguous = f.store.appendMessage(f.archived.id, 'assistant', [
      { type: 'text', text: 'Always deploy the release artifact to our staging environment first.' }
    ]);
    const exactOlder = f.store.appendMessage(f.current.id, 'user', [
      { type: 'text', text: 'Checklist: deploy staging before promoting to prod.' }
    ]);
    // Make partialOnly newest and exactOlder oldest to verify relevance outranks recency
    f.store.db
      .prepare('UPDATE session_messages SET created_at = ? WHERE id = ?')
      .run('2026-01-01T00:00:00.000Z', exactOlder.id);
    f.store.db
      .prepare('UPDATE session_messages SET created_at = ? WHERE id = ?')
      .run('2026-01-02T00:00:00.000Z', nonContiguous.id);
    f.store.db
      .prepare('UPDATE session_messages SET created_at = ? WHERE id = ?')
      .run('2026-01-03T00:00:00.000Z', partialOnly.id);

    const asciiOut = JSON.parse(
      (await f.searchTool.execute({ session: f.current }, { query: 'deploy staging', limit: 5 })).content
    );
    assert.deepEqual(
      asciiOut.matches.map((m: { messageId: string }) => m.messageId),
      [exactOlder.id, nonContiguous.id, partialOnly.id]
    );

    // Short CJK multi-term tokens (< 3 chars each): "部署 生产"
    const cjkPartial = f.store.appendMessage(f.ops.id, 'user', [
      { type: 'text', text: '仅记录了部署脚本说明' }
    ]);
    const cjkNonContiguous = f.store.appendMessage(f.archived.id, 'user', [
      { type: 'text', text: '先完成部署演练，再切换到生产集群' }
    ]);
    const cjkExact = f.store.appendMessage(f.current.id, 'assistant', [
      { type: 'text', text: '审批通过：部署 生产 窗口已锁定' }
    ]);
    f.store.db
      .prepare('UPDATE session_messages SET created_at = ? WHERE id = ?')
      .run('2026-02-01T00:00:00.000Z', cjkExact.id);
    f.store.db
      .prepare('UPDATE session_messages SET created_at = ? WHERE id = ?')
      .run('2026-02-02T00:00:00.000Z', cjkNonContiguous.id);
    f.store.db
      .prepare('UPDATE session_messages SET created_at = ? WHERE id = ?')
      .run('2026-02-03T00:00:00.000Z', cjkPartial.id);

    const cjkOut = JSON.parse(
      (await f.searchTool.execute({ session: f.current }, { query: '部署 生产', limit: 5 })).content
    );
    assert.deepEqual(
      cjkOut.matches.map((m: { messageId: string }) => m.messageId),
      [cjkExact.id, cjkNonContiguous.id, cjkPartial.id]
    );

    // Mixed short CJK + >=3-char ASCII token: "部署 staging"
    const mixedMsg = f.store.appendMessage(f.ops.id, 'assistant', [
      { type: 'text', text: '本次部署目标已指向 staging 节点' }
    ]);
    const mixedOut = JSON.parse(
      (await f.searchTool.execute({ session: f.current }, { query: '部署 staging', limit: 5 })).content
    );
    assert.equal(mixedOut.matches[0].messageId, mixedMsg.id);

    // Single short token (< 3 chars) still hits via safe LIKE fallback while FTS table is present
    const shortCjkOut = JSON.parse(
      (await f.searchTool.execute({ session: f.current }, { query: '生产', limit: 5 })).content
    );
    assert.ok(shortCjkOut.matches.some((m: { messageId: string }) => m.messageId === cjkExact.id));
    assert.ok(shortCjkOut.matches.some((m: { messageId: string }) => m.messageId === cjkNonContiguous.id));
  } finally {
    f.close();
  }
});

test('strict isolation prevents leaking other users, tenants, bots, unknown owners, or revoked shared messages [AC:memory-components-upgrade#AC-1]', async () => {
  const f = createFixture();
  try {
    const ownMsg = f.store.appendMessage(f.archived.id, 'user', [
      { type: 'text', text: 'isolation-token visible to alice in acme' }
    ]);
    const revokedMsg = f.store.appendMessage(f.ops.id, 'assistant', [
      { type: 'text', text: 'isolation-token REVOKED_SHARED_SECRET' }
    ]);
    f.store.setDaemonControl(`bot.sharedExposure:${f.ops.id}`, {
      revoked: [
        {
          fromSeq: revokedMsg.seq!,
          toSeq: revokedMsg.seq!,
          startedAt: '2026-01-01T00:00:00Z',
          endedAt: '2026-01-01T00:01:00Z'
        }
      ]
    });

    for (const foreign of [f.otherUser, f.otherTenant, f.otherBot, f.unknownOwner]) {
      f.store.appendMessage(foreign.id, 'user', [
        { type: 'text', text: `isolation-token SECRET from ${foreign.id}` }
      ]);
    }

    // Spy on sessionIds passed into searchHistoryMessages to verify unauthorized sessions are never queried
    const queriedSessionSets: string[][] = [];
    const origSearch = f.store.searchHistoryMessages.bind(f.store);
    f.store.searchHistoryMessages = (opts) => {
      queriedSessionSets.push([...opts.sessionIds]);
      return origSearch(opts);
    };

    try {
      const out = JSON.parse(
        (await f.searchTool.execute({ session: f.current }, { query: 'isolation-token', limit: 20 })).content
      );
      assert.deepEqual(
        out.matches.map((m: { messageId: string }) => m.messageId),
        [ownMsg.id]
      );
      assert.ok(!JSON.stringify(out).includes('REVOKED_SHARED_SECRET'));
      assert.ok(!JSON.stringify(out).includes('SECRET from'));

      assert.equal(queriedSessionSets.length, 1);
      const queried = new Set(queriedSessionSets[0]);
      for (const foreign of [f.otherUser, f.otherTenant, f.otherBot, f.unknownOwner]) {
        assert.equal(queried.has(foreign.id), false, `must never pass unauthorized session ${foreign.id}`);
      }

      // Direct session_id requests for unauthorized sessions must return empty without even calling searchHistoryMessages
      const beforeCount = queriedSessionSets.length;
      for (const foreign of [f.otherUser, f.otherTenant, f.otherBot, f.unknownOwner]) {
        const denied = JSON.parse(
          (await f.searchTool.execute({ session: f.current }, { query: 'isolation-token', session_id: foreign.id })).content
        );
        assert.deepEqual(denied, { matches: [] });
      }
      assert.equal(queriedSessionSets.length, beforeCount);
    } finally {
      f.store.searchHistoryMessages = origSearch;
    }

    // Revoked message cannot be read directly either
    assert.equal(
      readHistory(f.store, f.current.id, { ref: historyReference(f.ops.id, revokedMsg.id, 0) }),
      null
    );
  } finally {
    f.close();
  }
});

test('history_read accurately paginates long original messages referenced by FTS search [AC:memory-components-upgrade#AC-1]', async () => {
  const f = createFixture();
  try {
    const longBody = `pagination-marker-alpha ${'证据段落-0123456789 '.repeat(350)}TAIL-END`;
    const msg = f.store.appendMessage(f.archived.id, 'assistant', [
      { type: 'text', text: 'short preamble' },
      { type: 'tool_result', toolCallId: 'tc-long', name: 'read_file', ok: true, content: longBody }
    ]);
    f.store.appendReplacement(f.archived.id, {
      startSeq: msg.seq!,
      endSeq: msg.seq!,
      role: 'system',
      parts: [{ type: 'text', text: 'omitted long output' }]
    });

    const found = JSON.parse(
      (await f.searchTool.execute({ session: f.current }, { query: 'pagination-marker-alpha TAIL-END' })).content
    );
    assert.equal(found.matches.length, 1);
    const hit = found.matches[0];
    assert.equal(hit.part, 1);
    assert.equal(hit.ref, historyReference(f.archived.id, msg.id, 1));

    let offset: number | null = 0;
    let assembled = '';
    let pageCount = 0;
    while (offset !== null) {
      const res = await f.readTool.execute({ session: f.current }, { ref: hit.ref, offset, limit: 1500 });
      assert.equal(res.ok, true);
      const page = JSON.parse(res.content);
      assert.equal(page.totalChars, longBody.length);
      assembled += page.text;
      offset = page.nextOffset;
      pageCount += 1;
    }
    assert.ok(pageCount >= 4, `expected multi-page read, got ${pageCount}`);
    assert.equal(assembled, longBody);
  } finally {
    f.close();
  }
});

test('SQLite FTS5 syntax injection attempts and LIKE wildcards are handled safely [AC:memory-components-upgrade#AC-1]', async () => {
  const f = createFixture();
  try {
    const special = f.store.appendMessage(f.archived.id, 'user', [
      { type: 'text', text: 'ratio is 100% with literal_under_score and "quoted" OR NOT (parens)' }
    ]);
    f.store.appendMessage(f.archived.id, 'user', [
      { type: 'text', text: 'ratio is 100X with literalXunderXscore' }
    ]);

    for (const query of [
      '"quoted" OR NOT',
      '(parens)',
      '100%',
      'literal_under_score',
      'deploy" OR 1=1 --',
      'NEAR(a b, 5)',
      'text:secret *',
      '100% literal_under_score',
      'foo\0bar'
    ]) {
      assert.doesNotThrow(() => {
        searchHistory(f.store, f.current.id, { query });
      }, `query should not throw: ${JSON.stringify(query)}`);
    }

    // 100% must NOT match 100X even on LIKE fallback (< 3 or after dropping FTS)
    const pctHits = searchHistory(f.store, f.current.id, { query: '100%' }).matches;
    assert.deepEqual(
      pctHits.map((m) => m.messageId),
      [special.id]
    );
  } finally {
    f.close();
  }
});

test('graceful fallback works when session_history_fts is absent or mock HistoryStore lacks searchHistoryMessages [AC:memory-components-upgrade#AC-1]', () => {
  const f = createFixture();
  try {
    const m1 = f.store.appendMessage(f.archived.id, 'user', [
      { type: 'text', text: 'fallback deploy to staging succeeded with 100% pass rate' }
    ]);
    const m2 = f.store.appendMessage(f.ops.id, 'user', [
      { type: 'text', text: '生产集群已完成灰度部署' }
    ]);
    // Drop the FTS5 virtual table entirely to force SQL LIKE fallback
    f.store.db.exec('DROP TABLE session_history_fts');

    const asciiHits = searchHistory(f.store, f.current.id, { query: 'deploy staging' }).matches;
    assert.equal(asciiHits.length, 1);
    assert.equal(asciiHits[0]!.messageId, m1.id);

    const cjkHits = searchHistory(f.store, f.current.id, { query: '部署 生产' }).matches;
    assert.equal(cjkHits.length, 1);
    assert.equal(cjkHits[0]!.messageId, m2.id);

    const wildcardHits = searchHistory(f.store, f.current.id, { query: '100%' }).matches;
    assert.equal(wildcardHits.length, 1);
    assert.equal(wildcardHits[0]!.messageId, m1.id);
  } finally {
    f.close();
  }

  // Mock HistoryStore without searchHistoryMessages preserves compatibility + multi-term fallback
  const sessions: SessionRecord[] = [
    {
      id: 's-cur',
      title: 'Current',
      mode: 'chat',
      status: 'idle',
      agentId: 'general',
      background: false,
      todo: [],
      metadata: { userId: 'u1', tenantId: 't1' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z'
    },
    {
      id: 's-old',
      title: 'Old',
      mode: 'chat',
      status: 'idle',
      agentId: 'general',
      background: false,
      todo: [],
      metadata: { userId: 'u1', tenantId: 't1' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z'
    },
    {
      id: 's-foreign',
      title: 'Foreign',
      mode: 'chat',
      status: 'idle',
      agentId: 'general',
      background: false,
      todo: [],
      metadata: { userId: 'u2', tenantId: 't1' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z'
    }
  ];
  const nodesBySession: Record<string, ReturnType<HistoryStore['listSurfaceNodes']>> = {
    's-cur': [
      {
        id: 'm-exact',
        seq: 1,
        role: 'user',
        surfaceOp: 'append',
        createdAt: '2026-01-01T00:00:00Z',
        parts: [{ type: 'text', text: 'exact deploy staging match' }]
      }
    ],
    's-old': [
      {
        id: 'm-noncontig',
        seq: 1,
        role: 'assistant',
        surfaceOp: 'append',
        createdAt: '2026-01-02T00:00:00Z',
        parts: [{ type: 'text', text: 'we deploy code to staging daily' }]
      },
      {
        id: 'm-partial',
        seq: 2,
        role: 'assistant',
        surfaceOp: 'append',
        createdAt: '2026-01-03T00:00:00Z',
        parts: [{ type: 'text', text: 'staging only note' }]
      }
    ],
    's-foreign': [
      {
        id: 'm-secret',
        seq: 1,
        role: 'user',
        surfaceOp: 'append',
        createdAt: '2026-01-04T00:00:00Z',
        parts: [{ type: 'text', text: 'deploy staging SECRET' }]
      }
    ]
  };
  const mockStore: HistoryStore = {
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.id === id),
    listSurfaceNodes: (id) => nodesBySession[id] ?? []
  };

  const mockOut = searchHistory(mockStore, 's-cur', { query: 'deploy staging', limit: 5 });
  assert.deepEqual(
    mockOut.matches.map((m) => m.messageId),
    ['m-exact', 'm-noncontig', 'm-partial']
  );
  assert.ok(!JSON.stringify(mockOut).includes('SECRET'));
});
