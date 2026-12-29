import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteStateStore } from '../../../packages/core/dist/storage.js';
import { sessionListSummary } from '../dist/session-list-summary.js';
import { sseSend } from '../dist/http-utils.js';
import { withAgentsEtag } from '../dist/app.js';
import { botWorkRoutes } from '../dist/routes/bot-work.js';
import { skillProposalRoutes } from '../dist/routes/skill-proposals.js';
import { miscRoutes } from '../dist/routes/misc.js';

function responseCapture() {
  const headers: Record<string, string> = {};
  let body = '';
  const response = {
    statusCode: 200,
    setHeader(key: string, value: string) {
      headers[key.toLowerCase()] = value;
    },
    end(value = '') {
      body = value;
    },
  };
  return { response, read: () => ({ status: response.statusCode, headers, body }) };
}

test('sessionListSummary keeps bounded modelRef and modelOverride while stripping run logs [AC:live-console-perf-and-ux#AC-1]', () => {
  const summary = sessionListSummary({
    id: 'sess-1',
    title: 'Lite chat',
    mode: 'chat',
    status: 'idle',
    agentId: 'general',
    metadata: {
      botId: 'bot-1',
      canonicalBotChat: true,
      modelRef: { providerId: 'prov-1', modelId: 'qwen-35b', extra: 'drop-me' },
      modelOverride: { providerId: 'prov-2', modelId: 'pinned-model' },
      eventLog: 'x'.repeat(50_000),
      stepCheckpoints: [{ step: 1, blob: 'y'.repeat(20_000) }],
    },
  });
  assert.deepEqual(summary.metadata.modelRef, { providerId: 'prov-1', modelId: 'qwen-35b' });
  assert.deepEqual(summary.metadata.modelOverride, { providerId: 'prov-2', modelId: 'pinned-model' });
  assert.equal('eventLog' in summary.metadata, false);
  assert.equal('stepCheckpoints' in summary.metadata, false);
});

test('GET /api/bot-work/default strips eventLog and stepCheckpoints without mutating stored session [AC:live-console-perf-and-ux#AC-2]', async () => {
  const store = new SqliteStateStore(':memory:');
  try {
    const runtime = {
      store,
      getSession: (id: string) => store.getSession(id),
      runSession: async () => {},
      cancelSession: async () => {},
      isSessionRunning: () => false,
      hasUnconfirmedEffects: () => false,
    };
    const route = botWorkRoutes(runtime as never).find((r) => r.method === 'GET' && r.pattern === '/api/bot-work/default')!;
    const cap = responseCapture();
    await route.handler({
      auth: { isolate: false, labProxy: false, user: null },
      response: cap.response,
    } as never);
    const body = JSON.parse(cap.read().body) as { sessionId: string; session: { metadata?: Record<string, unknown> } };
    // Attach run logs to whichever canonical session ensureSuperBot picked and re-read.
    const picked = store.getSession(body.sessionId)!;
    store.updateSession(picked.id, {
      metadata: {
        ...picked.metadata,
        eventLog: [{ type: 'step', payload: 'z'.repeat(10_000) }],
        stepCheckpoints: [{ id: 'cp-1', snapshot: 'w'.repeat(10_000) }],
      },
    });
    const cap2 = responseCapture();
    await route.handler({
      auth: { isolate: false, labProxy: false, user: null },
      response: cap2.response,
    } as never);
    const second = JSON.parse(cap2.read().body) as { session: { metadata?: Record<string, unknown> } };
    assert.equal('eventLog' in (second.session.metadata ?? {}), false);
    assert.equal('stepCheckpoints' in (second.session.metadata ?? {}), false);
    // Stored session still keeps its original run logs intact.
    assert.ok(Array.isArray(store.getSession(picked.id)?.metadata?.eventLog));

    // SSE session/result frames also strip internal run logs.
    const frames: string[] = [];
    const sseResp = { destroyed: false, writableEnded: false, write(chunk: string) { frames.push(chunk); } };
    sseSend(sseResp as never, 'session', { session: store.getSession(picked.id) });
    sseSend(sseResp as never, 'result', { session: store.getSession(picked.id), latestAssistant: 'ok' });
    assert.equal(frames.length, 2);
    for (const frame of frames) {
      assert.equal(frame.includes('eventLog'), false);
      assert.equal(frame.includes('stepCheckpoints'), false);
    }
  } finally {
    store.db.close();
  }
});

test('GET /api/bots/:id/skills supports summary view, ETag 304, and on-demand skill content; GET /api/agents emits ETag 304 [AC:live-console-perf-and-ux#AC-3]', async () => {
  const values = new Map<string, unknown>();
  const skills = [
    {
      id: 'sk-1',
      name: 'deep-check',
      description: 'desc',
      content: '# Full Skill Body\n' + 'line\n'.repeat(200),
      promptFragment: 'giant prompt fragment '.repeat(100),
      revision: 'rev-1',
      sharedBotIds: [],
      canManage: false,
    },
  ];
  const store = {
    getBot: (id: string) => (id === 'bot-1' ? { canonicalSessionId: 'sess-1' } : undefined),
    getDaemonControl: (key: string) => values.get(key),
    setDaemonControl: (key: string, value: unknown) => values.set(key, value),
  };
  const runtime = {
    store,
    listSessions: () => [],
    skillManagement: { catalog: async () => skills, listForBot: () => [] },
    promptBuilder: { skillsForSession: async () => skills, getAllowedSkills: () => undefined },
  };
  const route = skillProposalRoutes(runtime as never).find(
    (r) => r.method === 'GET' && r.pattern === '/api/bots/:id/skills',
  )!;

  const callSkills = async (query: string, etag?: string) => {
    const cap = responseCapture();
    await route.handler({
      requireParam: () => 'bot-1',
      request: { headers: etag ? { 'if-none-match': etag } : {} },
      url: new URL(`http://local/api/bots/bot-1/skills${query}`),
      response: cap.response,
    } as never);
    return cap.read();
  };

  const summary = await callSkills('?view=summary');
  assert.equal(summary.status, 200);
  assert.ok(summary.headers.etag, 'summary response must include ETag');
  const parsed = JSON.parse(summary.body) as { skills: Array<Record<string, unknown>> };
  assert.equal(parsed.skills[0]?.content, undefined);
  assert.equal(parsed.skills[0]?.promptFragment, undefined);
  assert.equal(parsed.skills[0]?.hasContent, true);

  const notModified = await callSkills('?view=summary', summary.headers.etag);
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body, '');

  const contentRes = await callSkills('?skillId=sk-1');
  assert.equal(contentRes.status, 200);
  const contentBody = JSON.parse(contentRes.body) as { skill: { id: string; content: string } };
  assert.equal(contentBody.skill.id, 'sk-1');
  assert.match(contentBody.skill.content, /# Full Skill Body/);

  // GET /api/agents ETag 304 and invalidation on change
  let agents = [{ id: 'general', name: 'General', role: 'general', instructions: 'hello' }];
  const fakeRuntime = {
    ensureBuiltinAgentsSynced: () => {},
    listAgents: () => agents,
  };
  const agentsRoute = withAgentsEtag(miscRoutes(fakeRuntime as never), fakeRuntime).find(
    (r) => r.method === 'GET' && r.pattern === '/api/agents',
  )!;
  const callAgents = async (etag?: string) => {
    const cap = responseCapture();
    await agentsRoute.handler({
      request: { headers: etag ? { 'if-none-match': etag } : {} },
      response: cap.response,
    } as never);
    return cap.read();
  };
  const a1 = await callAgents();
  assert.equal(a1.status, 200);
  assert.ok(a1.headers.etag, 'GET /api/agents must emit ETag');
  const a2 = await callAgents(a1.headers.etag);
  assert.equal(a2.status, 304);
  agents = [...agents, { id: 'coder', name: 'Coder', role: 'coder', instructions: 'code' }];
  const a3 = await callAgents(a1.headers.etag);
  assert.equal(a3.status, 200);
  assert.notEqual(a3.headers.etag, a1.headers.etag);
});
