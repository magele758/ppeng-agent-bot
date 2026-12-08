import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  httpStatusFromError,
  RawAgentRuntime,
  recordSessionA2uiDraft,
  ResourceOwnerStore,
  validateAndBoundA2uiAction
} from '@ppeng/agent-core';
import { Router } from '../dist/routing.js';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { sessionsRoutes } from '../dist/routes/sessions.js';

async function boot(t) {
  const dir = createTempDir(t, 'a2ui-action-draft-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: {
      name: 'a2ui-action-draft',
      async runTurn() {
        return { stopReason: 'end' as const, assistantParts: [] };
      },
      async summarizeMessages() {
        return '';
      }
    }
  });
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: new ResourceOwnerStore(runtime.store.db) }),
    readBody: async (request) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      return text ? JSON.parse(text) : {};
    }
  }).addAll(sessionsRoutes(runtime));
  const server = createServer((request, response) => {
    void router
      .dispatch(request, response, new URL(request.url ?? '/', 'http://localhost'))
      .then((found) => {
        if (!found) {
          response.statusCode = 404;
          response.end();
        }
      })
      .catch((error: unknown) => {
        response.statusCode = httpStatusFromError(error);
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const root = `http://127.0.0.1:${address.port}`;
  const session = runtime.store.createSession({ title: 'a2ui', mode: 'chat', agentId: 'general', metadata: {} });

  async function call(method: string, path: string, body?: unknown) {
    const res = await fetch(root + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    return { status: res.status, data: (text ? JSON.parse(text) : {}) as Record<string, any> };
  }

  return {
    runtime,
    session,
    call,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('草稿 PUT 经 core 写入会话元数据并返回 revision [AC:a2ui-drafts-snapshots-charts#AC-1]', async (t) => {
  const h = await boot(t);
  try {
    const input = { surfaceId: 's1', dataRevision: 2, dataModel: { title: '未提交' } };
    const res = await h.call('PUT', `/api/sessions/${h.session.id}/a2ui/draft`, input);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { ok: true, surfaceId: 's1', dataRevision: 2 });
    const actual = h.runtime.getSession(h.session.id)?.metadata as Record<string, any>;
    assert.equal(actual?.a2uiDrafts?.s1?.dataRevision, 2);
    assert.deepEqual(actual?.a2uiDrafts?.s1?.dataModel, { title: '未提交' });
    assert.equal(typeof actual?.a2uiDrafts?.s1?.updatedAt, 'string');
  } finally {
    await h.close();
  }
});

test('草稿缺 surfaceId 或 dataRevision 非整数返回 400 且不改元数据 [AC:a2ui-drafts-snapshots-charts#AC-1]', async (t) => {
  const h = await boot(t);
  try {
    const path = `/api/sessions/${h.session.id}/a2ui/draft`;
    assert.equal((await h.call('PUT', path, { dataRevision: 1, dataModel: {} })).status, 400);
    assert.equal((await h.call('PUT', path, { surfaceId: 's1', dataRevision: 'x', dataModel: {} })).status, 400);
    assert.equal((await h.call('PUT', path, { surfaceId: 's1', dataRevision: 1.5, dataModel: {} })).status, 400);
    assert.deepEqual(h.runtime.getSession(h.session.id)?.metadata, {});
  } finally {
    await h.close();
  }
});

test('动作入库为 [a2ui:action name] 前缀并带 label 与表单快照 [AC:a2ui-drafts-snapshots-charts#AC-2]', async (t) => {
  const h = await boot(t);
  try {
    const body = {
      surfaceId: 's1',
      name: 'todo.save',
      label: '保存',
      context: { id: 1 },
      formState: { title: '买菜' },
      autoRun: false
    };
    const res = await h.call('POST', `/api/sessions/${h.session.id}/a2ui/action`, body);
    assert.equal(res.status, 200);
    const bounded = validateAndBoundA2uiAction({
      session: h.session,
      messages: [],
      body
    });
    const messages = h.runtime.getSessionMessages(h.session.id);
    const text = JSON.stringify(messages.at(-1)?.parts);
    assert.ok(text.includes('[a2ui:action todo.save] '), text);
    assert.partialDeepStrictEqual(h.runtime.getSession(h.session.id)?.metadata, bounded.nextMetadata);
  } finally {
    await h.close();
  }
});

test('动作缺 surfaceId/name 返回 400 且不产生用户消息 [AC:a2ui-drafts-snapshots-charts#AC-2]', async (t) => {
  const h = await boot(t);
  try {
    const path = `/api/sessions/${h.session.id}/a2ui/action`;
    const before = h.runtime.getSessionMessages(h.session.id).length;
    assert.equal((await h.call('POST', path, { surfaceId: 's1', autoRun: false })).status, 400);
    assert.equal((await h.call('POST', path, { name: 'x', autoRun: false })).status, 400);
    assert.equal(h.runtime.getSessionMessages(h.session.id).length, before);
  } finally {
    await h.close();
  }
});

test('草稿与动作对不存在的会话返回 404 [AC:a2ui-drafts-snapshots-charts#AC-1]', async (t) => {
  const h = await boot(t);
  try {
    const put = await h.call('PUT', '/api/sessions/nope/a2ui/draft', { surfaceId: 's', dataRevision: 0, dataModel: {} });
    assert.equal(put.status, 404);
    const post = await h.call('POST', '/api/sessions/nope/a2ui/action', { surfaceId: 's', name: 'a' });
    assert.equal(post.status, 404);
  } finally {
    await h.close();
  }
});

test('并发草稿 PUT 不丢失彼此更新且拒绝非对象 dataModel [AC:a2ui-drafts-snapshots-charts#AC-1]', async (t) => {
  const h = await boot(t);
  try {
    const path = `/api/sessions/${h.session.id}/a2ui/draft`;
    assert.equal((await h.call('PUT', path, { surfaceId: 's1', dataRevision: 0, dataModel: ['bad'] })).status, 400);
    const [r1, r2] = await Promise.all([
      h.call('PUT', path, { surfaceId: 's1', dataRevision: 0, dataModel: { a: 1 } }),
      h.call('PUT', path, { surfaceId: 's2', dataRevision: 0, dataModel: { b: 2 } })
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const drafts = (h.runtime.getSession(h.session.id)?.metadata as Record<string, any>)?.a2uiDrafts;
    assert.deepEqual(drafts?.s1?.dataModel, { a: 1 });
    assert.deepEqual(drafts?.s2?.dataModel, { b: 2 });
  } finally {
    await h.close();
  }
});

test('动作提交推进 revision 后迟到的旧草稿 PUT 不回滚已提交值 [AC:a2ui-drafts-snapshots-charts#AC-1]', async (t) => {
  const h = await boot(t);
  try {
    h.runtime.store.appendMessage(h.session.id, 'tool', [
      {
        type: 'surface_update',
        surfaceId: 's1',
        catalogId: 'https://ppeng.dev/agent-core/a2ui/v1',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 's1', catalogId: 'https://ppeng.dev/agent-core/v1' } },
          {
            version: 'v0.9',
            updateComponents: {
              surfaceId: 's1',
              components: [{ id: 'btn', component: 'Button', child: 'lbl', action: { event: { name: 'todo.save' } } }]
            }
          },
          { version: 'v0.9', updateDataModel: { surfaceId: 's1', value: { title: '初值' } } }
        ]
      }
    ]);
    const act = await h.call('POST', `/api/sessions/${h.session.id}/a2ui/action`, {
      surfaceId: 's1',
      name: 'todo.save',
      formState: { title: '已提交' },
      autoRun: false
    });
    assert.equal(act.status, 200);
    const lateDraft = await h.call('PUT', `/api/sessions/${h.session.id}/a2ui/draft`, {
      surfaceId: 's1',
      dataRevision: 1,
      dataModel: { title: '迟到旧草稿' }
    });
    assert.equal(lateDraft.status, 200);
    const meta = h.runtime.getSession(h.session.id)?.metadata as Record<string, any>;
    assert.equal(meta?.a2uiDrafts?.s1, undefined);
    assert.equal(meta?.a2uiSurfaces?.s1?.dataRevision, 2);
    assert.deepEqual(meta?.a2uiSurfaces?.s1?.dataModel, { title: '已提交' });

    // Simulated sendUserMessage admission failure rolls back SAVEPOINT (preserving draft and revision)
    await h.call('PUT', `/api/sessions/${h.session.id}/a2ui/draft`, {
      surfaceId: 's1',
      dataRevision: 2,
      dataModel: { title: '新草稿' }
    });
    const origSend = h.runtime.sendUserMessage.bind(h.runtime);
    h.runtime.sendUserMessage = () => {
      throw new Error('simulated admission failure');
    };
    try {
      const failed = await h.call('POST', `/api/sessions/${h.session.id}/a2ui/action`, {
        surfaceId: 's1',
        name: 'todo.save',
        formState: { title: '未入库提交' },
        autoRun: false
      });
      assert.equal(failed.status, 500);
    } finally {
      h.runtime.sendUserMessage = origSend;
    }
    const afterFail = h.runtime.getSession(h.session.id)?.metadata as Record<string, any>;
    assert.equal(afterFail?.a2uiSurfaces?.s1?.dataRevision, 2);
    assert.deepEqual(afterFail?.a2uiDrafts?.s1?.dataModel, { title: '新草稿' });

    // GET /api/sessions/:id/a2ui/draft reads persisted draft and authoritative surface snapshot
    const getDraft = await h.call('GET', `/api/sessions/${h.session.id}/a2ui/draft?surfaceId=s1`);
    assert.equal(getDraft.status, 200);
    assert.deepEqual(getDraft.data?.draft?.dataModel, { title: '新草稿' });
    assert.equal(getDraft.data?.surface?.dataRevision, 2);
    assert.deepEqual(getDraft.data?.surface?.dataModel, { title: '已提交' });

    // Future/speculative draft ahead of current revision is ignored and never overlays a later authoritative revision
    const futureDraft = await h.call('PUT', `/api/sessions/${h.session.id}/a2ui/draft`, {
      surfaceId: 's1',
      dataRevision: 3,
      dataModel: { title: '超前投机草稿' }
    });
    assert.equal(futureDraft.status, 200);
    h.runtime.store.appendMessage(h.session.id, 'tool', [
      {
        type: 'surface_update',
        surfaceId: 's1',
        messages: [{ version: 'v0.9', updateDataModel: { surfaceId: 's1', value: { title: '权威v3' } } }]
      }
    ]);
    const rev3Read = await h.call('GET', `/api/sessions/${h.session.id}/a2ui/draft?surfaceId=s1`);
    assert.equal(rev3Read.data?.surface?.dataRevision, 3);
    assert.deepEqual(rev3Read.data?.surface?.dataModel, { title: '权威v3' });
    assert.notEqual(rev3Read.data?.draft?.dataRevision, 3);

    // Recreating surface s1 advances generation to 1 and rejects generation-less (implied gen 0) actions
    h.runtime.store.appendMessage(h.session.id, 'tool', [
      {
        type: 'surface_update',
        surfaceId: 's1',
        messages: [
          { version: 'v0.9', deleteSurface: { surfaceId: 's1' } },
          { version: 'v0.9', createSurface: { surfaceId: 's1', catalogId: 'https://ppeng.dev/agent-core/a2ui/v1' } },
          {
            version: 'v0.9',
            updateComponents: {
              surfaceId: 's1',
              components: [{ id: 'root', component: 'Button', label: '保存', action: { event: { name: 'todo.save' } } }]
            }
          }
        ]
      }
    ]);
    const genlessStale = await h.call('POST', `/api/sessions/${h.session.id}/a2ui/action`, {
      surfaceId: 's1',
      name: 'todo.save',
      formState: { title: '旧世代无generation请求' },
      autoRun: false
    });
    assert.equal(genlessStale.status, 400);
    const gen1Ok = await h.call('POST', `/api/sessions/${h.session.id}/a2ui/action`, {
      surfaceId: 's1',
      name: 'todo.save',
      generation: 1,
      formState: { title: '新世代合法提交' },
      autoRun: false
    });
    assert.equal(gen1Ok.status, 200);
    assert.equal(gen1Ok.data?.committedSurface?.dataRevision, 1);
    assert.equal(gen1Ok.data?.committedSurface?.generation, 1);
  } finally {
    await h.close();
  }
});

test('POST /a2ui/action 返回当次事务自己的 committedSurface (rev 2/3) 及运行后的 latestSurface (rev 4)，并支持含 "] {" 的动作名 [AC:a2ui-drafts-snapshots-charts#AC-1] [AC:a2ui-drafts-snapshots-charts#AC-2]', async (t) => {
  const dir = createTempDir(t, 'a2ui-action-commitrev-');
  let releaseFirstTurn: (() => void) | undefined;
  const firstTurnStarted = new Promise<void>((resolve) => {
    let notified = false;
    const runtime = new RawAgentRuntime({
      repoRoot: dir,
      stateDir: join(dir, 'state'),
      modelAdapter: {
        name: 'a2ui-commitrev',
        async runTurn(input) {
          if (!notified) {
            notified = true;
            resolve();
            await new Promise<void>((r) => {
              releaseFirstTurn = r;
            });
            runtime.store.appendMessage(input.sessionId, 'tool', [
              {
                type: 'surface_update',
                surfaceId: 's-race',
                messages: [{ version: 'v0.9', updateDataModel: { surfaceId: 's-race', value: { step: 'assistant-rev4' } } }]
              }
            ]);
          }
          return { stopReason: 'end' as const, assistantParts: [] };
        },
        async summarizeMessages() {
          return '';
        }
      }
    });
    (globalThis as Record<string, unknown>).__testCommitRevRt = runtime;
  });
  const runtime = (globalThis as Record<string, unknown>).__testCommitRevRt as RawAgentRuntime;
  delete (globalThis as Record<string, unknown>).__testCommitRevRt;

  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: new ResourceOwnerStore(runtime.store.db) }),
    readBody: async (request) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      return text ? JSON.parse(text) : {};
    }
  }).addAll(sessionsRoutes(runtime));
  const server = createServer((request, response) => {
    void router
      .dispatch(request, response, new URL(request.url ?? '/', 'http://localhost'))
      .then((found) => {
        if (!found) {
          response.statusCode = 404;
          response.end();
        }
      })
      .catch((error: unknown) => {
        response.statusCode = httpStatusFromError(error);
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const root = `http://127.0.0.1:${address.port}`;
  const session = runtime.store.createSession({ title: 'race', mode: 'chat', agentId: 'general', metadata: {} });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${root}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  try {
    runtime.store.appendMessage(session.id, 'tool', [
      {
        type: 'surface_update',
        surfaceId: 's-race',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 's-race', catalogId: 'https://ppeng.dev/agent-core/a2ui/v1' } },
          {
            version: 'v0.9',
            updateComponents: {
              surfaceId: 's-race',
              components: [{ id: 'root', component: 'Button', label: '提交', action: { event: { name: 'choice] {ok}' } } }]
            }
          },
          { version: 'v0.9', updateDataModel: { surfaceId: 's-race', value: { step: 'v1' } } }
        ]
      }
    ]);

    // Click #1 commits rev 2, then pauses inside runHumanSession
    const req1Promise = call('POST', `/api/sessions/${session.id}/a2ui/action`, {
      surfaceId: 's-race',
      name: 'choice] {ok}',
      label: '提交',
      formState: { step: 'click1-rev2' },
      autoRun: true
    });
    await firstTurnStarted;

    // Click #2 commits rev 3 while Click #1 is still awaiting runHumanSession
    const req2 = await call('POST', `/api/sessions/${session.id}/a2ui/action`, {
      surfaceId: 's-race',
      name: 'choice] {ok}',
      label: '提交',
      formState: { step: 'click2-rev3' },
      autoRun: false
    });
    assert.equal(req2.status, 200);
    assert.equal(req2.data?.committedSurface?.dataRevision, 3);
    assert.deepEqual(req2.data?.committedSurface?.dataModel, { step: 'click2-rev3' });

    // Now assistant turn finishes and appends rev 4 before Click #1's HTTP response returns
    releaseFirstTurn?.();
    const req1 = await req1Promise;
    assert.equal(req1.status, 200);
    // Click #1's committedSurface MUST report rev 2 (its own transaction commit!), NOT rev 4!
    assert.equal(req1.data?.committedSurface?.dataRevision, 2);
    assert.deepEqual(req1.data?.committedSurface?.dataModel, { step: 'click1-rev2' });
    // While latestSurface reports the post-run authoritative rev 4!
    assert.equal(req1.data?.latestSurface?.dataRevision, 4);
    assert.deepEqual(req1.data?.latestSurface?.dataModel, { step: 'assistant-rev4' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('稀疏 $a2uiArray 膨胀炸弹与非法索引在 draft PUT 与 action POST 均返回 400 且不污染会话状态 [AC:a2ui-drafts-snapshots-charts#AC-2]', async (t) => {
  const h = await boot(t);
  try {
    h.runtime.store.appendMessage(h.session.id, 'tool', [
      {
        type: 'surface_update',
        surfaceId: 's-bomb',
        catalogId: 'https://ppeng.dev/agent-core/a2ui/v1',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 's-bomb', catalogId: 'https://ppeng.dev/agent-core/a2ui/v1' } },
          {
            version: 'v0.9',
            updateComponents: {
              surfaceId: 's-bomb',
              components: [{ id: 'btn', component: 'Button', child: 'lbl', action: { event: { name: 'todo.save' } } }]
            }
          },
          { version: 'v0.9', updateDataModel: { surfaceId: 's-bomb', value: { items: ['seed'] } } }
        ]
      }
    ]);

    const bombPayloads = [
      { items: { $a2uiArray: { length: 100_000_000, '0': 'x' } } },
      { items: { $a2uiArray: { length: 5000, '0': 'x' } } },
      { items: { $a2uiArray: { length: -1 } } },
      { items: { $a2uiArray: { length: 2, '5': 'oob' } } },
      {
        grid: {
          $a2uiArray: {
            length: 40,
            '0': { $a2uiArray: { length: 40, '0': 'nested-bomb' } }
          }
        }
      }
    ];

    for (const badModel of bombPayloads) {
      const putRes = await h.call('PUT', `/api/sessions/${h.session.id}/a2ui/draft`, {
        surfaceId: 's-bomb',
        dataRevision: 1,
        dataModel: badModel
      });
      assert.equal(putRes.status, 400);

      const postFormRes = await h.call('POST', `/api/sessions/${h.session.id}/a2ui/action`, {
        surfaceId: 's-bomb',
        name: 'todo.save',
        formState: badModel,
        autoRun: false
      });
      assert.equal(postFormRes.status, 400);

      const postDataRes = await h.call('POST', `/api/sessions/${h.session.id}/a2ui/action`, {
        surfaceId: 's-bomb',
        name: 'todo.save',
        dataModel: badModel,
        autoRun: false
      });
      assert.equal(postDataRes.status, 400);
    }

    const meta = h.runtime.getSession(h.session.id)?.metadata as Record<string, any>;
    assert.equal(meta?.a2uiDrafts?.['s-bomb'], undefined);
    assert.equal(meta?.a2uiSurfaces?.['s-bomb'], undefined);
    assert.equal(h.runtime.getSessionMessages(h.session.id).length, 1);
  } finally {
    await h.close();
  }
});

test('GET /a2ui/draft 与 POST /a2ui/action 完整保留根数组 dataModel ([1, 2, 3]) [AC:a2ui-drafts-snapshots-charts#AC-1] [AC:a2ui-drafts-snapshots-charts#AC-4]', async (t) => {
  const h = await boot(t);
  try {
    h.runtime.store.appendMessage(h.session.id, 'tool', [
      {
        type: 'surface_update',
        surfaceId: 's-root-arr',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 's-root-arr', catalogId: 'https://ppeng.dev/agent-core/a2ui/v1' } },
          {
            version: 'v0.9',
            updateComponents: {
              surfaceId: 's-root-arr',
              components: [
                { id: 'root', component: 'Column', children: ['chart', 'btn'] },
                { id: 'chart', component: 'ChartCard', kind: 'line', data: { path: '/' } },
                { id: 'btn', component: 'Button', text: '刷新', action: { event: { name: 'chart.refresh' } } }
              ]
            }
          },
          { version: 'v0.9', updateDataModel: { surfaceId: 's-root-arr', value: [1, 2, 3] } }
        ]
      }
    ]);

    const read1 = await h.call('GET', `/api/sessions/${h.session.id}/a2ui/draft?surfaceId=s-root-arr`);
    assert.equal(read1.status, 200);
    assert.ok(Array.isArray(read1.data?.surface?.dataModel));
    assert.deepEqual(read1.data?.surface?.dataModel, [1, 2, 3]);

    const actRes = await h.call('POST', `/api/sessions/${h.session.id}/a2ui/action`, {
      surfaceId: 's-root-arr',
      name: 'chart.refresh',
      label: '刷新',
      formState: {},
      autoRun: false
    });
    assert.equal(actRes.status, 200);
    assert.deepEqual(actRes.data?.committedSurface?.dataModel, [1, 2, 3]);
    assert.deepEqual(actRes.data?.latestSurface?.dataModel, [1, 2, 3]);
  } finally {
    await h.close();
  }
});
