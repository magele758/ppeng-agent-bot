import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '../dist/storage.js';
import { TeamDagExecutor } from '../dist/teams/executor.js';
import { defaultTeamsDagSettings } from '../dist/teams/settings.js';
import { sessionTeammateFinished } from '../dist/runtime/scheduler-host.js';
import { McpManager } from '../dist/mcp/mcp-manager.js';
import { httpJson } from '../../agent-stock/dist/util.js';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function teamHarness(dir, sqlite, session, extras = {}) {
  const plans = sqlite.teams();
  const executor = new TeamDagExecutor({
    store: plans,
    settings: () => defaultTeamsDagSettings(),
    stateDir: dir,
    sourceRoot: dir,
    listSessions: () => [session],
    getSession: (id) => (id === session.id ? session : undefined),
    createTeammateSession: () => session,
    createTask: (input) => ({ id: `task-${String(input.title).slice(0, 8)}` }),
    bindWorkspaceForTask: async () => undefined,
    createMail: () => {},
    runSession: async () => {},
    enqueueSchedulerWake: () => {},
    sessionTeammateFinished: () => true,
    ...extras
  });
  return { plans, executor };
}

async function settleOneTask(executor, plans) {
  const created = await executor.createPlan({
    objective: 'Write report',
    tasks: [{ id: 'a', title: 'A', role: 'worker', dependsOn: [] }]
  });
  executor.start(created.plan.id);
  await executor.tick();
  await executor.tick();
  return plans.get(created.plan.id);
}

test('Teams advanceFinished fails a teammate stopped by repeat_detection or tool_loop [AC:semantic-tool-repeat-guard#AC-6]', async () => {
  const dir = tempDir('team-abort-');
  const sqlite = new SqliteStateStore(join(dir, 'state.db'));
  try {
    for (const reason of ['repeat_detection', 'tool_loop']) {
      const session = {
        id: `member-${reason}`,
        agentId: 'worker',
        status: 'idle',
        metadata: { outcome: { kind: 'idle', reason } }
      };
      const { plans, executor } = teamHarness(dir, sqlite, session);
      const plan = await settleOneTask(executor, plans);
      assert.equal(plan.tasks[0].status, 'failed');
      assert.equal(plan.tasks[0].error, reason);
      assert.notEqual(plan.tasks[0].reviewPassed, true);
      assert.equal(plan.status, 'failed');
    }

    const done = {
      id: 'member-end',
      agentId: 'worker',
      status: 'idle',
      metadata: { outcome: { kind: 'idle', reason: 'end' } }
    };
    const success = teamHarness(dir, sqlite, done);
    const finished = await settleOneTask(success.executor, success.plans);
    assert.equal(finished.tasks[0].status, 'done');
    assert.equal(finished.tasks[0].reviewPassed, true);
  } finally {
    sqlite.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Teams advanceFinished fails an idle teammate whose last system line is a recovery stop [AC:semantic-tool-repeat-guard#AC-6]', async () => {
  const dir = tempDir('team-recovery-');
  const sqlite = new SqliteStateStore(join(dir, 'state.db'));
  try {
    const session = sqlite.createSession({
      title: 'teammate',
      mode: 'teammate',
      agentId: 'general',
      background: true,
      metadata: {}
    });
    sqlite.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'still looping' }]);
    sqlite.appendMessage(session.id, 'system', [{ type: 'text', text: '[recovery] Stopped: same tool-call content' }]);
    const plans = sqlite.teams();
    const executor = new TeamDagExecutor({
      store: plans,
      settings: () => defaultTeamsDagSettings(),
      stateDir: dir,
      sourceRoot: dir,
      listSessions: () => sqlite.listSessions(),
      getSession: (id) => sqlite.getSession(id),
      createTeammateSession: () => sqlite.getSession(session.id),
      createTask: (input) => ({ id: `task-${String(input.title).slice(0, 8)}` }),
      bindWorkspaceForTask: async () => undefined,
      createMail: () => {},
      runSession: async () => {},
      enqueueSchedulerWake: () => {},
      listMessages: (id) => sqlite.listMessages(id),
      sessionTeammateFinished: (id) => sessionTeammateFinished(sqlite, id)
    });
    const plan = await settleOneTask(executor, plans);
    assert.equal(sessionTeammateFinished(sqlite, session.id), true);
    assert.equal(plan.tasks[0].status, 'failed');
    assert.equal(plan.tasks[0].error, 'recovery_stopped');
    assert.notEqual(plan.tasks[0].reviewPassed, true);
    const stored = sqlite.getSession(session.id);
    assert.equal(stored.metadata.outcome.reason, 'recovery_stopped');
  } finally {
    sqlite.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Stock HTTP 200 Alpha Vantage Note and Information return ok false [AC:semantic-tool-repeat-guard#AC-6]', async () => {
  const original = globalThis.fetch;
  const bodies = [
    { Note: 'Thank you for using Alpha Vantage! Please consider spreading out your free API requests.' },
    { Information: 'The API key is invalid or has been throttled.' },
    { 'Error Message': 'Invalid API call.' },
    { 'Global Quote': { '01. symbol': 'AAPL', '05. price': '1.00' } }
  ];
  try {
    for (const body of bodies) {
      globalThis.fetch = async () => new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
      const result = await httpJson({ url: 'https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=AAPL' });
      const limited = 'Note' in body || 'Information' in body || 'Error Message' in body;
      assert.equal(result.ok, !limited);
      assert.match(result.content, limited ? /Alpha Vantage|Invalid API call|throttled/ : /AAPL/);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test('mcp_list_resources returns ok false when resources/list fails [AC:semantic-tool-repeat-guard#AC-6]', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const method = String(init?.method ?? 'GET').toUpperCase();
    if (method === 'GET') return new Response('Method Not Allowed', { status: 405 });
    const msg = JSON.parse(String(init?.body ?? '{}'));
    const json = (id, payload, error) => new Response(JSON.stringify({
      jsonrpc: '2.0',
      id,
      ...(error ? { error } : { result: payload })
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (msg.method === 'initialize') {
      return json(msg.id, {
        protocolVersion: '2025-11-25',
        capabilities: {},
        serverInfo: { name: 'mock', version: '0' }
      });
    }
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (msg.method === 'resources/list') {
      return json(msg.id, null, { code: -32601, message: 'Method not found' });
    }
    return new Response('unexpected', { status: 500 });
  };
  try {
    const deps = {
      stateDir: '/tmp/test-state',
      tools: [],
      env: { RAW_AGENT_MCP_URLS: 'http://127.0.0.1:9/mcp' },
      log: { warn() {}, info() {}, debug() {}, error() {} }
    };
    const mgr = new McpManager(deps);
    await mgr.ensureLoaded('s');
    const list = deps.tools.find((tool) => tool.name === 'mcp_list_resources');
    const listed = await list.execute({}, { server: 0 });
    assert.equal(listed.ok, false);
    assert.match(listed.content, /Method not found/);
    await mgr.destroy();
  } finally {
    globalThis.fetch = original;
  }
});
