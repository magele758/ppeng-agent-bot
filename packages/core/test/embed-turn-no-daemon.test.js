/**
 * Phase 4: embed L3 turn kernel with a custom memory store.
 * No daemon listen, no RawAgentRuntime, no RAW_AGENT_AUTH_TOKEN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { createMemorySurfaceStore } from '../dist/session/index.js';
import { createEmbedTurnHost, runSessionKernel, runTurnKernel } from '../dist/turn/index.js';

const here = dirname(fileURLToPath(import.meta.url));

function listL3TempDirs() {
  try {
    return readdirSync(tmpdir()).filter((name) => name.startsWith('ppeng-l3-'));
  } catch {
    return [];
  }
}

class ScriptedAdapter {
  constructor(handler) {
    this.name = 'scripted';
    this.handler = handler;
    this.calls = [];
  }
  async runTurn(input) {
    this.calls.push(input);
    return this.handler(input, this.calls.length);
  }
  async summarizeMessages() {
    return 'summary';
  }
}

test('runTurnKernel works without daemon listen or RAW_AGENT_AUTH_TOKEN', async () => {
  const prev = process.env.RAW_AGENT_AUTH_TOKEN;
  delete process.env.RAW_AGENT_AUTH_TOKEN;

  const originalListen = net.Server.prototype.listen;
  let listenCalls = 0;
  net.Server.prototype.listen = function listenSpy(...args) {
    listenCalls += 1;
    return originalListen.apply(this, args);
  };

  const beforeL3 = new Set(listL3TempDirs());

  try {
    const store = createMemorySurfaceStore();
    const session = store.createSession({
      title: 'embed-turn',
      mode: 'chat',
      agentId: 'general'
    });
    store.appendMessage(session.id, 'user', [{ type: 'text', text: 'ping' }]);

    const echoTool = {
      name: 'echo',
      description: 'echo',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      approvalMode: 'never',
      sideEffectLevel: 'none',
      execute: async (_ctx, args) => ({ ok: true, content: String(args?.text ?? '') })
    };

    const adapter = new ScriptedAdapter((input) => {
      const hasToolResult = input.messages.some((m) =>
        m.parts.some((p) => p.type === 'tool_result')
      );
      if (!hasToolResult) {
        return {
          stopReason: 'tool_use',
          assistantParts: [
            {
              type: 'tool_call',
              toolCallId: 'echo1',
              name: 'echo',
              input: { text: 'hello-l3' }
            }
          ]
        };
      }
      return {
        stopReason: 'end',
        assistantParts: [{ type: 'text', text: 'done-l3' }]
      };
    });

    const record = await runTurnKernel({
      store,
      sessionId: session.id,
      model: adapter,
      tools: [echoTool]
    });

    assert.equal(record.status, 'idle');
    assert.equal(adapter.calls.length, 2);
    const folded = store.foldMessages(session.id);
    const texts = folded.flatMap((m) =>
      m.parts.flatMap((p) => {
        if (p.type === 'text') return [p.text];
        if (p.type === 'tool_result') return [p.content];
        return [];
      })
    );
    assert.ok(texts.includes('ping'));
    assert.ok(texts.includes('hello-l3'));
    assert.ok(texts.includes('done-l3'));
    assert.equal(process.env.RAW_AGENT_AUTH_TOKEN, undefined);
    assert.equal(listenCalls, 0);
    const leaked = listL3TempDirs().filter((name) => !beforeL3.has(name));
    assert.deepEqual(leaked, [], `unexpected ppeng-l3-* dirs left behind: ${leaked.join(', ')}`);
  } finally {
    net.Server.prototype.listen = originalListen;
    if (prev === undefined) delete process.env.RAW_AGENT_AUTH_TOKEN;
    else process.env.RAW_AGENT_AUTH_TOKEN = prev;
  }
});

test('createEmbedTurnHost cleans up self-created ppeng-l3-* temp dirs on dispose and preserves caller dirs', async (t) => {
  const beforeL3 = new Set(listL3TempDirs());
  const store = createMemorySurfaceStore();
  const session = store.createSession({
    title: 'embed-host-cleanup',
    mode: 'chat',
    agentId: 'general'
  });
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'hello' }]);

  const adapter = new ScriptedAdapter(() => ({
    stopReason: 'end',
    assistantParts: [{ type: 'text', text: 'ok-host' }]
  }));

  const host = createEmbedTurnHost({ store, model: adapter, tools: [] });
  const { repoRoot, stateDir } = host;
  assert.equal(existsSync(repoRoot), true);
  assert.equal(existsSync(stateDir), true);

  try {
    const record = await runSessionKernel(host, session.id);
    assert.equal(record.status, 'idle');
  } finally {
    host.dispose();
  }

  assert.equal(existsSync(repoRoot), false);
  assert.equal(existsSync(stateDir), false);
  // Idempotent repeat dispose must not throw.
  host.dispose();
  const leaked = listL3TempDirs().filter((name) => !beforeL3.has(name));
  assert.deepEqual(leaked, [], `unexpected ppeng-l3-* dirs left behind: ${leaked.join(', ')}`);

  // Caller-owned repoRoot / stateDir must NOT be removed by dispose().
  const callerRepo = createTempDir(t, 'embed-caller-repo-');
  const callerState = createTempDir(t, 'embed-caller-state-');
  const callerHost = createEmbedTurnHost({
    store,
    model: adapter,
    tools: [],
    repoRoot: callerRepo,
    stateDir: callerState
  });
  callerHost.dispose();
  assert.equal(existsSync(callerRepo), true);
  assert.equal(existsSync(callerState), true);
});

test('createEmbedTurnHost removes un-disposed default ppeng-l3-* dirs on process exit', () => {
  const sessionHref = pathToFileURL(join(here, '..', 'dist', 'session', 'index.js')).href;
  const turnHref = pathToFileURL(join(here, '..', 'dist', 'turn', 'index.js')).href;
  const script = `
    import { createMemorySurfaceStore } from ${JSON.stringify(sessionHref)};
    import { createEmbedTurnHost } from ${JSON.stringify(turnHref)};
    const store = createMemorySurfaceStore();
    const model = {
      name: 'stub',
      async runTurn() { return { stopReason: 'end', assistantParts: [] }; },
      async summarizeMessages() { return ''; }
    };
    const host = createEmbedTurnHost({ store, model });
    process.stdout.write(JSON.stringify({ repoRoot: host.repoRoot, stateDir: host.stateDir }));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: process.env,
    encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr);
  const { repoRoot, stateDir } = JSON.parse(result.stdout.trim());
  assert.equal(existsSync(repoRoot), false, repoRoot);
  assert.equal(existsSync(stateDir), false, stateDir);
});
